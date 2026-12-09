// Host-neutral detection core: command windows diffed from git snapshots, content changes ranged against the
// record's base version, and the Stop decision. It never sees a host payload; an adapter maps one to these calls.
import { extname, join, relative } from 'node:path';
import { classify } from './scannable.mts';
import { markShown, reconcileFile } from './tracking.mts';
import { overlaps } from './ranges.mts';
import {
  bumpStopCycles,
  getStopCycles,
  listFailures,
  listManifests,
  loadTracked,
  markWarned,
  removeFailures,
  removeIfUnchanged,
  removeManifests,
  resetStopCycles,
} from './state.mts';
import type {
  Coverage,
  Issue,
  NotAnalysed,
  NotAnalysedReason,
  ScanFailure,
  ScanResult,
  WorkspaceFailure,
} from './types.mts';

export type RunSigmaBatch = (
  paths: string[],
  opts?: { timeoutMs?: number; installWaitMs?: number },
) => Promise<ScanResult>;
import {
  blobId,
  changes,
  diffBlobs,
  diffTexts,
  discard,
  hasBlob,
  hashBlob,
  isGitWorkspace,
  readBlob,
  snapshot,
  WHOLE_FILE,
} from './git-snapshot.mts';
import { outcomesPath, writeOutcomes } from './outcomes.mts';
import { isManifestFile } from './manifests.mts';
import { changedManifests, snapshotManifests } from './manifest-snapshot.mts';
import { addedLines, rangesForWrite, shiftRanges, mergeRanges } from './ranges.mts';
import {
  bashDir,
  claimBashPre,
  listWindows,
  lockEdit,
  moveEdit,
  readEditUnlocked,
  recordChangeUnlocked,
  recordEditUnlocked,
  recordFailure,
  recordManifest,
  removeEdit,
  saveBashPre,
  scopeKey,
  STALE_STATE_MS,
  stateRoot,
  storeDir,
  takeBashPre,
  updateBashPre,
  updateTracked,
  writeEditUnlocked,
  listEdits,
} from './state.mts';
import { flush, renameFile } from './tracking.mts';
import type { EditRecord, Env, FileChange, Hunk, Outcome, Range, Tracked, WindowPre } from './types.mts';
import { noLogger, type Logger } from './log.mts';

export type Workspace = {
  /** The project folder: snapshots are rooted here and state is keyed on it. */
  root: string;
  key: string;
  session?: string;
  /** State root; `stateRoot(env)` unless a test sets one. */
  base: string;
  env: Env;
  /** False: treat the root as a non-git folder (no snapshot, no blob store, no recovery). */
  git: boolean;
  /** The event's logger. */
  logger: Logger;
};

export function openWorkspace(
  root: string,
  session: string | undefined,
  opts: { base?: string; env: Env; git?: boolean; logger?: Logger },
): Workspace {
  return {
    root,
    key: scopeKey(root, session),
    session,
    base: opts.base ?? stateRoot(opts.env),
    env: opts.env,
    git: opts.git ?? true,
    logger: opts.logger ?? noLogger,
  };
}

const CODE_EXTENSIONS = new Set([
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.ts',
  '.tsx',
  '.py',
  '.java',
  '.kt',
  '.kts',
  '.go',
  '.rb',
  '.php',
  '.cs',
  '.swift',
  '.m',
  '.mm',
  '.scala',
  '.rs',
  '.c',
  '.cpp',
  '.cc',
  '.h',
  '.hpp',
  '.dart',
]);

export const isCodeFile = (file: string) => CODE_EXTENSIONS.has(extname(file).toLowerCase());

// A manifest such as setup.py is noted, never scanned.
const wantRanges = (file: string) => isCodeFile(file) && !isManifestFile(file);

export const spans = (ranges: Range[]) => ranges.map((r) => `${r.start}-${r.end}`).join(',');

const store = (ws: Workspace) => storeDir(ws.key, ws.base);

const repoCache = new WeakMap<Workspace, Promise<boolean>>();
/** True when git is on for this workspace and its root is inside a repository. */
export function usesGit(ws: Workspace): Promise<boolean> {
  if (!ws.git) return Promise.resolve(false);
  let known = repoCache.get(ws);
  if (!known) {
    known = isGitWorkspace(ws.root);
    repoCache.set(ws, known);
  }
  return known;
}

// ---- command windows ----

/** Start a command window: snapshot the root and save its before-state under `id`. */
export async function beginWindow(ws: Workspace, id: string, meta?: Record<string, string>): Promise<void> {
  const dir = bashDir(ws.session, id, ws.base);
  const extra = { id, ...(meta ? { meta } : {}) };
  if (!ws.git) {
    const { manifests, listing } = await snapshotManifests(ws.root, { git: false });
    await saveBashPre(dir, { root: ws.root, tree: null, manifests, listing, ...extra });
    await ws.logger.info(`Bash ${id}: window opened (dependency listing: git scanning off)`);
    return;
  }
  const snap = await snapshot(ws.root, join(dir, 'git'), store(ws));
  if (snap.reason === undefined) {
    await saveBashPre(dir, { root: ws.root, tree: snap.tree, ...extra });
    await ws.logger.info(`Bash ${id}: window opened (git snapshot)`);
    return;
  }
  const detail = snap.reason === 'failed' ? snap.detail : null;
  const failed = detail === null ? {} : { failed: detail };
  const { manifests, listing } = await snapshotManifests(ws.root);
  await saveBashPre(dir, { root: ws.root, tree: null, manifests, listing, ...failed, ...extra });
  if (detail !== null) {
    await ws.logger.warn(`Bash ${id}: git snapshot failed; dependency files compared by listing`);
    await ws.logger.debug(`Bash ${id}: git snapshot failure detail: ${detail}`);
  } else {
    await ws.logger.info(`Bash ${id}: window opened (dependency listing: not a git workspace)`);
  }
}

/** End a window: snapshot again, diff, record every change, then discard the window. Each event follows the git-scan switch as it is when it runs. */
export async function endWindow(ws: Workspace, id: string): Promise<void> {
  const dir = bashDir(ws.session, id, ws.base);
  // Whoever claims the window records it; a Stop recovering the same window finds nothing left.
  const pre = await claimBashPre(dir, ws.logger);
  if (!pre) {
    await ws.logger.info(`Bash ${id}: no window to close`);
    return;
  }
  try {
    await settleWindow(ws, dir, id, pre);
  } finally {
    await discard(dir);
  }
}

/** The window belongs to where it was opened: a cd inside the command can move the caller's root. */
const windowWorkspace = (ws: Workspace, pre: WindowPre): Workspace =>
  pre.root === ws.root ? ws : { ...ws, root: pre.root, key: scopeKey(pre.root, ws.session) };

/** Diffs a claimed window's before-state against now and records it. Returns the number of changed files. */
async function settleWindow(ws: Workspace, dir: string, id: string, pre: WindowPre): Promise<number> {
  const at = windowWorkspace(ws, pre);
  // Each event follows the switch as it is now: with it on, no git process runs, so a git-opened window is dropped.
  if (!at.git && (pre.tree !== null || pre.listing !== 'walk')) {
    await at.logger.info(`Bash ${id}: git scanning disabled; window discarded unchecked`);
    return 0;
  }
  if (pre.tree === null) {
    await endWithoutTree(at, id, pre);
    return 0;
  }
  const after = await snapshot(at.root, join(dir, 'git'), store(at));
  if (after.reason !== undefined) {
    await failWindow(at, id, after.reason === 'failed' ? after.detail : 'no longer a git repository');
    return 0;
  }
  const diff = await changes(at.root, store(at), pre.tree, after.tree, wantRanges);
  if ('failed' in diff) {
    await failWindow(at, id, diff.failed);
    return 0;
  }
  await recordFromDiff(at, id, diff.list);
  return diff.list.length;
}

/**
 * A background command's Post fires at launch, so its window stays open: the folder keeps the before-tree and the
 * changes wait for a Stop after the command ends. A window with no tree has nothing to diff later and ends at once.
 */
export async function markBackground(ws: Workspace, id: string, meta: Record<string, string>): Promise<void> {
  const dir = bashDir(ws.session, id, ws.base);
  const pre = await takeBashPre(dir);
  if (pre && pre.tree === null) {
    await endWindow(ws, id);
    return;
  }
  const marked = await updateBashPre(
    dir,
    async (current) => ({ ...current, meta: { ...current.meta, ...meta } }),
    ws.logger,
  );
  await ws.logger.info(
    marked
      ? `Bash ${id}: running in background; changes deferred to the Stop after it ends`
      : `Bash ${id}: no window to close`,
  );
}

// ---- recovery at Stop ----

export type RunningTask = { id: string; type: string; command?: string };
/** `known` is false when the host did not say which tasks are running. */
export type Running = { known: boolean; tasks: RunningTask[] };

const RECOVERY_RESERVE_MS = 10_000; // recovery starts no new window with less than this left of the scan deadline

const stillRunning = (pre: WindowPre, { tasks }: Running) =>
  tasks.some(
    (t) =>
      (pre.meta?.background !== undefined && t.id === pre.meta.background) ||
      (t.type === 'shell' && pre.meta?.command !== undefined && t.command === pre.meta.command),
  );

type Plan = { dir: string; pre: WindowPre; label: 'background' | 'cancelled' | 'span' };

/** This session's windows in this root that need work now, and how many wait for a running background command. */
async function planRecovery(ws: Workspace, running: Running): Promise<{ plans: Plan[]; waiting: number }> {
  const plans: Plan[] = [];
  let waiting = 0;
  for (const { dir, pre, ageMs } of await listWindows(ws.base)) {
    if (pre.root !== ws.root || pre.meta?.session !== ws.session) continue;
    if (ageMs > STALE_STATE_MS) {
      await discard(dir);
      continue;
    }
    if (pre.meta?.background !== undefined) {
      if (!running.known) plans.push({ dir, pre, label: 'span' });
      else if (stillRunning(pre, running)) {
        waiting += 1;
        await ws.logger.info(`Bash ${pre.id ?? dir}: still running; deferred to a later Stop`);
      } else plans.push({ dir, pre, label: 'background' });
    } else if (pre.meta?.agent !== undefined && running.known && running.tasks.some((t) => t.type === 'subagent')) {
      // The subagent's own Post is still to come.
    } else {
      plans.push({ dir, pre, label: 'cancelled' });
    }
  }
  return { plans, waiting };
}

/**
 * Records the changes of windows whose Post never came (a cancelled command) or will not come (a background command that
 * ended), and defers a background command that is still running. Returns how many windows are waiting.
 */
async function recoverWindows(
  ws: Workspace,
  running: Running,
  { now, t0 }: { now: () => number; t0: number },
): Promise<number> {
  const { plans, waiting } = await planRecovery(ws, running);
  for (const [i, { dir, pre, label }] of plans.entries()) {
    if (t0 + SCAN_DEADLINE_MS - now() < RECOVERY_RESERVE_MS) {
      await ws.logger.info(`recovery deferred: ${plans.length - i} window(s) left for the next Stop`);
      break;
    }
    const id = pre.id ?? dir;
    if (label === 'span') {
      // Whether the command ended is unknown: take what changed since the last Stop and move the window's start up.
      let count = 0;
      await updateBashPre(
        dir,
        async (current) => {
          const at = windowWorkspace(ws, current);
          const after = current.tree === null ? null : await snapshot(at.root, join(dir, 'git'), store(at));
          if (!after || after.reason !== undefined || current.tree === null) return null;
          const diff = await changes(at.root, store(at), current.tree, after.tree, wantRanges);
          if ('failed' in diff) {
            await failWindow(at, id, diff.failed);
            return null;
          }
          await recordFromDiff(at, id, diff.list);
          count = diff.list.length;
          return { ...current, tree: after.tree };
        },
        ws.logger,
      );
      await ws.logger.info(`recovered background command ${id} so far: ${count} file(s)`);
      continue;
    }
    // The first to claim the window records it: a Post arriving during this Stop finds nothing left.
    const claimed = await claimBashPre(dir, ws.logger);
    if (!claimed) continue;
    try {
      const count = await settleWindow(ws, dir, id, claimed);
      await ws.logger.info(`recovered ${label} command ${id}: ${count} file(s)`);
    } finally {
      await discard(dir);
    }
  }
  return waiting;
}

async function endWithoutTree(ws: Workspace, id: string, pre: WindowPre): Promise<void> {
  // Both sides come from the same listing, so a file deeper than the walk never reads as created or deleted.
  const { manifests } = await snapshotManifests(pre.root, { git: pre.listing !== 'walk' });
  const changed = changedManifests(pre.manifests ?? {}, manifests);
  for (const file of changed) await recordManifest(ws.key, file, ws.base);
  if (pre.failed) await failWindow(ws, id, pre.failed);
  await ws.logger.info(`Bash ${id}: changed ${changed.length} file(s): 0 code recorded, ${changed.length} dependency`);
  if (changed.length) await ws.logger.debug(`Bash ${id}: changed dependency files: ${changed.join(', ')}`);
}

async function failWindow(ws: Workspace, id: string, detail: string): Promise<void> {
  await recordFailure(ws.key, { name: id, root: ws.root, detail }, ws.base);
  await ws.logger.warn(`git snapshot failed for command ${id}`);
  await ws.logger.debug(`git snapshot failure detail: ${detail}`);
}

// ---- recording ----

/** Shifts `existing` onto a file whose new content is blob `newSha`, when the record's base is not the change's old side. */
async function shiftFromBase(ws: Workspace, existing: EditRecord, newSha: string): Promise<Range[]> {
  if (existing.base && (await hasBlob(ws.root, store(ws), existing.base))) {
    const hunks = await diffBlobs(ws.root, store(ws), existing.base, newSha);
    if (hunks) return shiftRanges(existing.ranges, hunks);
    await ws.logger.warn(`${existing.file} diff failed; whole file`);
    return [{ ...WHOLE_FILE }];
  }
  await ws.logger.warn(`${existing.file} base version unavailable; whole file`);
  return [{ ...WHOLE_FILE }];
}

/** Records the changes between two snapshots: dependency files, renames, deletes and code ranges. */
async function recordFromDiff(ws: Workspace, id: string, list: FileChange[]): Promise<void> {
  const { key, base, env, logger } = ws;
  const tracking = outcomesPath(env) !== null;
  const renames: Array<[string, string]> = [];
  const outcomes: Outcome[] = [];
  const deleted: string[] = [];
  let code = 0;
  let dependency = 0;
  for (const change of list) {
    const { kind, file, oldFile, ranges, hunks, oldSha, newSha } = change;
    if (isManifestFile(file) || (oldFile && isManifestFile(oldFile))) {
      await recordManifest(key, file, base);
      dependency += 1;
    }
    if (kind === 'renamed' && oldFile && (await moveEdit(key, oldFile, file, base, logger))) {
      renames.push([oldFile, file]);
      await logger.debug(`${oldFile} renamed to ${file}; record moved`);
    }
    if (kind === 'deleted' && (await listEdits(key, base)).some((e) => e.file === file)) {
      // A deliberate delete is not a scan failure: drop the record so Stop reports nothing missing.
      deleted.push(file);
      await removeEdit(key, file, base, logger);
      await logger.debug(`${file} deleted; record dropped`);
    }
    if (change.diffFailed) await logger.warn(`${file} diff failed; whole file`);
    if (kind === 'modified' || kind === 'renamed') {
      await lockEdit(
        key,
        file,
        async () => {
          const existing = await readEditUnlocked(key, file, base);
          if (!existing || existing.base === oldSha) {
            // Shifts the file's earlier ranges through this change's hunks, even when it wrote no new lines.
            await recordChangeUnlocked(key, file, hunks, ranges, base, newSha);
            return;
          }
          const shifted = await shiftFromBase(ws, existing, newSha);
          await writeEditUnlocked(key, { file, ranges: mergeRanges([...shifted, ...ranges]), base: newSha }, base);
        },
        base,
        logger,
      );
    } else if (kind === 'added' && ranges.length > 0) {
      await lockEdit(key, file, () => recordEditUnlocked(key, file, ranges, base, newSha), base, logger);
    }
    if (ranges.length > 0) {
      await logger.debug(`${file} recorded ${spans(ranges)}`);
      code += 1;
    }
  }
  if (tracking && (renames.length || deleted.length)) {
    await updateTracked(
      key,
      (tracked: Tracked) => {
        let next = tracked;
        for (const [from, to] of renames) next = renameFile(next, from, to);
        for (const file of deleted) {
          const settled = flush(next, new Date().toISOString(), { file, failed: true });
          next = settled.tracked;
          outcomes.push(...settled.outcomes);
        }
        return next;
      },
      base,
      logger,
    );
    await writeOutcomes(env, outcomes, { sessionId: ws.session, workspace: ws.root });
  }
  await logger.info(`Bash ${id}: changed ${list.length} file(s): ${code} code recorded, ${dependency} dependency`);
}

/** The id of `content` as a snapshot of `file` would give it: written to the session store in a git workspace. */
async function blobOf(ws: Workspace, file: string, content: string): Promise<string> {
  if (await usesGit(ws)) return (await hashBlob(ws.root, store(ws), file, content)) ?? blobId(content);
  return blobId(content);
}

/**
 * One file changed from `before` (null: created) to `after`. `hint` is optional pre-computed hunks and added lines.
 * False when no ranges could be computed (no hint and no diff), so the caller can range the change another way.
 */
export async function recordContentChange(
  ws: Workspace,
  file: string,
  before: string | null,
  after: string,
  hint?: { hunks: Hunk[]; added: Range[] },
): Promise<boolean> {
  const { key, base } = ws;
  let own: { hunks: Hunk[]; added: Range[] } | null = hint ?? null;
  if (!own && before === null) own = { hunks: [], added: rangesForWrite(after) };
  if (!own) {
    const hunks = await diffTexts(before ?? '', after, ws.base);
    if (!hunks) return false;
    own = { hunks, added: addedLines(hunks) };
  }
  const change = own;
  const git = await usesGit(ws);
  await lockEdit(
    key,
    file,
    async () => {
      const existing = await readEditUnlocked(key, file, base);
      const afterId = await blobOf(ws, file, after);
      if (!existing) {
        if (change.added.length > 0) await writeEditUnlocked(key, { file, ranges: change.added, base: afterId }, base);
        return;
      }
      const beforeId = before === null ? null : await blobOf(ws, file, before);
      let earlier: Range[];
      if (existing.base && existing.base === beforeId) {
        earlier = shiftRanges(existing.ranges, change.hunks);
      } else if (git) {
        earlier = await shiftFromBase(ws, existing, afterId);
      } else {
        await ws.logger.debug(`${file} base version unchecked (not a git workspace)`);
        earlier = shiftRanges(existing.ranges, change.hunks);
      }
      await writeEditUnlocked(key, { file, ranges: mergeRanges([...earlier, ...change.added]), base: afterId }, base);
    },
    base,
    ws.logger,
  );
  return true;
}

/** Records `ranges` found by searching the file's content; `after` sets the record's base version. */
export async function recordSearchedChange(
  ws: Workspace,
  file: string,
  ranges: Range[],
  after: string | null,
): Promise<void> {
  const blob = after === null ? undefined : await blobOf(ws, file, after);
  await lockEdit(ws.key, file, () => recordEditUnlocked(ws.key, file, ranges, ws.base, blob), ws.base, ws.logger);
}

// ---- the Stop decision ----

const MAX_STOP_CYCLES = 3;
const BATCH_TIMEOUT_MS = 120_000; // per Sigma call; worst measured batch 71.9 s
const SCAN_DEADLINE_MS = 150_000; // all Sigma calls in one Stop; below the 180 s Stop timeout in hooks.json
const INSTALL_WAIT_MS = 30_000; // longest a Stop waits for a running Sigma install
const INSTALL_RESERVE_MS = 90_000; // the wait never reaches into this much of the scan deadline: a batch needs it (worst measured 71.9 s)
const MIN_CALL_MS = 1_000; // do not start a call with less left (Sigma start-up ~0.55 s)
const NOT_ANALYSED_SHOWN = 5;
const DEFAULT_MIN_SEVERITY = 'low';
const SEVERITY_RANK = { info: 0, low: 1, medium: 2, high: 3, critical: 4 };

const rank = (severity: string) => SEVERITY_RANK[severity as keyof typeof SEVERITY_RANK] ?? SEVERITY_RANK.medium;

function minSeverity(env: Env) {
  const wanted = String(env.BLACKDUCK_SAST_MIN_SEVERITY ?? '').toLowerCase();
  return wanted in SEVERITY_RANK ? wanted : DEFAULT_MIN_SEVERITY;
}

// Opt-in (BLACKDUCK_SAST_SCAN_WHOLE_FILE=1): report findings anywhere in an edited file, not just on changed lines.
const wholeFile = (env: Env) => ['1', 'true'].includes(String(env.BLACKDUCK_SAST_SCAN_WHOLE_FILE ?? '').toLowerCase());

const cell = (text: unknown) =>
  String(text ?? '')
    .replace(/\s*\n\s*/g, ' ')
    .replaceAll('|', '\\|')
    .trim()
    .slice(0, 200);

function buildReason(findings: Array<{ file: string; issue: Issue }>, cwd: string, all: boolean): string {
  const rows = findings.map(({ file, issue }) => {
    const cwe = issue.cwe.map((c) => `CWE-${c}`).join(', ');
    const where = `${relative(cwd, file) || file}:${issue.startLine}`;
    return `| ${[issue.severity, issue.id, cwe, where, issue.title, issue.message, issue.remediation].map(cell).join(' | ')} |`;
  });
  return [
    'SECURITY ISSUES DETECTED by Black Duck Sigma in code you just wrote or modified.',
    '',
    '| Severity | ID | CWE | Location | Title | Description | Remediation |',
    '|---|---|---|---|---|---|---|',
    ...rows,
    '',
    all
      ? 'Fix these issues, including ones outside the lines you changed.'
      : 'Fix these issues. Do NOT fix pre-existing issues on lines you did not change.',
    'After fixing, the security scan will run again automatically.',
  ].join('\n');
}

// Compile-time exhaustiveness: a switch that misses a case passes a non-never value here and fails typecheck.
function unreachable(value: never): never {
  throw new Error(`unhandled case: ${JSON.stringify(value)}`);
}

function failureNote(scan: ScanFailure): string {
  switch (scan.status) {
    case 'not_found':
      return 'Black Duck Sigma was not found, so edited code was not scanned. Check the Sigma install path.';
    case 'timeout':
      return 'Black Duck Sigma timed out; the edited files were not checked.';
    case 'crash':
      return 'Black Duck Sigma crashed; the edited files were not checked.';
    case 'error':
      return `Black Duck Sigma failed: ${scan.detail ?? 'unknown error'}`;
    case 'installing':
      return 'Black Duck Sigma is still installing; edited files will be scanned at the next stop.';
    case 'not_installed':
      return 'Black Duck Sigma is not installed for this workspace yet, so edited code was not scanned. Start a new session to install it.';
    case 'no_sigma':
      return [
        'Black Duck Sigma is not available, so edited code was not scanned.',
        `Looked in: ${scan.missing.join(', ') || 'nothing'}.`,
        `Failed: ${scan.failures.join('; ') || 'unknown'}.`,
        'To fix: run scan once in this workspace so the Black Duck server can link it and install its Bridge workflows, and keep the Polaris server URL and access token settings of the Black Duck plugin configured; or install Sigma yourself and set BLACKDUCK_SIGMA_PATH to the binary.',
      ].join('\n');
    default:
      return unreachable(scan);
  }
}

function reasonLabel({ reason, detail }: NotAnalysed): string {
  switch (reason) {
    case 'missing':
    case 'unreadable':
    case 'empty':
      return reason;
    case 'crash':
      return 'Sigma crashed';
    case 'timeout':
      return 'Sigma timed out';
    case 'out of time':
      return 'scan time limit reached';
    case 'not_found':
      return 'Sigma not found';
    case 'error':
      return detail ? `Sigma error: ${detail}` : 'Sigma error';
    case 'no_sigma':
      return 'Sigma not available';
    case 'installing':
      return 'Sigma still installing';
    case 'not_installed':
      return 'Sigma not installed';
    case 'not scanned':
      return 'Sigma did not scan it';
    case 'coverage unconfirmed':
      return "Sigma's file count does not confirm it was scanned";
    case 'unsafe path':
      return 'path contains a character the scan cannot pass';
    default:
      return unreachable(reason);
  }
}

// `failure` is a failure of the first call, which left every file unscanned.
function notAnalysedNote(notAnalysed: NotAnalysed[], cwd: string, failure: ScanFailure | null): string | null {
  if (notAnalysed.length === 0) return null;
  // The files are scanned at the next Stop, so there is nothing to list.
  if (failure?.status === 'installing') return failureNote(failure);
  const names = notAnalysed
    .slice(0, NOT_ANALYSED_SHOWN)
    .map((n) => `${relative(cwd, n.file) || n.file} (${reasonLabel(n)})`);
  const more = notAnalysed.length > NOT_ANALYSED_SHOWN ? `, … +${notAnalysed.length - NOT_ANALYSED_SHOWN} more` : '';
  const list = `Black Duck Sigma did not analyse ${notAnalysed.length} edited file(s), so they were not checked for security issues: ${names.join(', ')}${more}.`;
  return failure ? `${failureNote(failure)} ${list}` : list;
}

function snapshotFailureNote(failures: WorkspaceFailure[]): string | null {
  if (failures.length === 0) return null;
  const details = [...new Set(failures.map((f) => f.detail))].join('; ');
  return `Black Duck: changes made by ${failures.length} shell command(s) could not be checked (git snapshot failed: ${details}).`;
}

const installing = (notAnalysed: NotAnalysed[]) =>
  new Set(notAnalysed.filter((n) => n.reason === 'installing').map((n) => n.file));

type ScanDeps = { runSigmaBatch: RunSigmaBatch; now: () => number };

/**
 * Classifies the recorded files, scans the scannable ones in one Sigma call, and bisects a crashing
 * call until each crashing file is isolated, within the scan deadline. Results are keyed by recorded path.
 */
async function scanEdits(
  edits: EditRecord[],
  { runSigmaBatch, now, t0, logger }: ScanDeps & { t0: number; logger: Logger },
): Promise<{
  results: Map<string, Issue[]>;
  notAnalysed: NotAnalysed[];
  failure: ScanFailure | null;
  extra: string[];
}> {
  const results = new Map<string, Issue[]>();
  const notAnalysed: NotAnalysed[] = [];
  // One-line notes for the user, each given once per Stop.
  const extra = new Set<string>();
  // Several recorded paths can resolve to one real file; it is scanned once and the result shared.
  const recordedByReal = new Map<string, string[]>();
  const skip = async (entry: NotAnalysed) => {
    notAnalysed.push(entry);
    // The log never carries Sigma's detail: it is written once per call at DEBUG, not once per file.
    const message = `${entry.file} not analysed: ${reasonLabel({ ...entry, detail: undefined })}`;
    await (entry.reason === 'installing' ? logger.info(message) : logger.warn(message));
  };

  for (const { file, ranges, warned } of edits) {
    if (warned) continue;
    const verdict = await classify(file);
    if (!verdict.scannable) {
      await skip({ file, reason: verdict.reason });
      continue;
    }
    await logger.debug(`scanning ${file} ranges ${spans(ranges)}`);
    recordedByReal.set(verdict.realPath, [...(recordedByReal.get(verdict.realPath) ?? []), file]);
  }

  let failure: ScanFailure | null = null;
  const fail = async (group: string[], reason: NotAnalysed['reason'], detail?: string) => {
    for (const real of group) for (const file of recordedByReal.get(real) ?? []) await skip({ file, reason, detail });
  };
  const queue = recordedByReal.size ? [[...recordedByReal.keys()]] : [];
  let call = 0;
  for (let group = queue.shift(); group; group = queue.shift()) {
    const left = t0 + SCAN_DEADLINE_MS - now();
    if (left < MIN_CALL_MS) {
      await fail(group, 'out of time');
      continue;
    }
    call += 1;
    const started = now();
    // Only the first call waits for an install, and never into the reserve the scan itself needs.
    const installWaitMs = call === 1 ? Math.max(0, Math.min(INSTALL_WAIT_MS, left - INSTALL_RESERVE_MS)) : 0;
    const scan = await runSigmaBatch(group, { timeoutMs: Math.min(BATCH_TIMEOUT_MS, left), installWaitMs });
    await logger.debug(`sigma call ${call}: ${group.length} file(s) -> ${scan.status} in ${now() - started} ms`);
    if (scan.status === 'ok') {
      if (scan.warning) extra.add(scan.warning);
      const byReal = new Map<string, Issue[]>(group.map((real) => [real, []]));
      for (const issue of scan.issues) {
        const bucket = byReal.get(issue.file);
        if (bucket) bucket.push(issue);
        else await logger.warn(`sigma reported an issue for an unrecorded file: ${issue.file}`);
      }
      const uncovered = await coverageGaps(group, byReal, scan.coverage, extra, logger);
      for (const [real, issues] of byReal) {
        const gap = uncovered.get(real);
        if (gap) await fail([real], gap);
        else for (const file of recordedByReal.get(real) ?? []) results.set(file, issues);
      }
      continue;
    }
    // The detail is Sigma's or Bridge's text: DEBUG only, once per failing call.
    if (scan.status === 'crash' && scan.detail) await logger.debug(`sigma crash: ${scan.detail}`);
    // Only a crash is caused by an input file, so only a crash is worth retrying on a subset.
    if (scan.status === 'crash' && group.length > 1) {
      await logger.debug(`sigma crashed on ${group.length} files; splitting`);
      const mid = Math.ceil(group.length / 2);
      queue.push(group.slice(0, mid), group.slice(mid));
      continue;
    }
    if (scan.status === 'error') await logger.debug(`sigma error: ${scan.detail}`);
    // A failed first call left every file unscanned: the note leads with it once, so the per-file labels stay short.
    if (call === 1 && scan.status !== 'crash') failure = scan;
    await fail(group, scan.status, scan.status === 'error' && !failure ? scan.detail : undefined);
  }
  return { results, notAnalysed, failure, extra: [...extra] };
}

/**
 * The files of one call that Sigma's console does not confirm it analysed. A file with a finding is covered;
 * one Sigma warned is missing is not scanned; when Sigma counted fewer files than it was given (less the
 * missing ones), every file without a finding is unconfirmed. A higher count adds a note.
 */
async function coverageGaps(
  group: string[],
  byReal: Map<string, Issue[]>,
  coverage: Coverage | undefined,
  extra: Set<string>,
  logger: Logger,
): Promise<Map<string, NotAnalysedReason>> {
  const gaps = new Map<string, NotAnalysedReason>();
  if (!coverage) return gaps;
  for (const real of coverage.unsafe) gaps.set(real, 'unsafe path');
  const missing = new Set(coverage.missing);
  for (const real of group) if (missing.has(real)) gaps.set(real, 'not scanned');
  const expected = coverage.requested - group.filter((real) => missing.has(real)).length;
  const identified = coverage.identified ?? 0;
  if (identified < expected) {
    for (const real of group) if (!gaps.has(real) && !byReal.get(real)?.length) gaps.set(real, 'coverage unconfirmed');
  } else if (identified > expected) {
    extra.add(`Black Duck Sigma analysed ${identified} files for ${coverage.requested} requested.`);
    await logger.warn(`sigma analysed ${identified} files for ${coverage.requested} requested`);
  }
  return gaps;
}

const nowIso = () => new Date().toISOString();
export const CAP_MESSAGE = `Black Duck Sigma: security issues in edited code are still unresolved after ${MAX_STOP_CYCLES} rounds; allowing stop.`;

const MANIFESTS_SHOWN = 5;
// Dependency changes are informational only: they are never a reason to block the stop.
function manifestNotice(files: string[], cwd: string): string | null {
  if (files.length === 0) return null;
  const names = files.slice(0, MANIFESTS_SHOWN).map((f) => relative(cwd, f) || f);
  const more = files.length > MANIFESTS_SHOWN ? ` +${files.length - MANIFESTS_SHOWN} more` : '';
  return `Black Duck: dependency files changed (${names.join(', ')}${more}). Third-party components were not analyzed. You can run a SCA scan or review them yourself.`;
}

const notes = (...parts: Array<string | null | undefined>) => parts.filter(Boolean) as string[];

/**
 * The counts a Stop reports for its turn. `scanned` is the files with a scan result, `findings` the findings on changed
 * lines at or above the severity floor (found, whether or not the Stop shows them), `notAnalysed` the files without a result
 * except those waiting for the install, and `deferred` the files and commands whose scan waits for a later Stop.
 */
export type StopSummary = { scanned: number; findings: number; notAnalysed: number; deferred: number; capped: boolean };

export type Decision = ({ decision: 'block'; reason: string } | { notes: string[] }) & { summary: StopSummary };

// Applies decide's own changes to the tracked issues on top of whatever was written since it loaded them.
function mergeTracked(loaded: Tracked, mine: Tracked): (current: Tracked) => Tracked {
  return (current) => {
    const next = { ...current };
    for (const fp of Object.keys(loaded)) if (!(fp in mine)) delete next[fp];
    for (const [fp, record] of Object.entries(mine)) if (loaded[fp] !== record) next[fp] = record;
    return next;
  };
}

/** The Stop decision: scan the records, return a block and reason, or notes. `displayDir` only shapes paths in text. */
export async function decide(ws: Workspace, deps: ScanDeps, displayDir: string, running?: Running): Promise<Decision> {
  const { key, base, env, logger } = ws;
  const t0 = deps.now();
  let waiting = 0;
  if (ws.git) waiting = await recoverWindows(ws, running ?? { known: false, tasks: [] }, { now: deps.now, t0 });
  else await logger.debug('recovery skipped: git scanning disabled');
  const deferred =
    waiting > 0
      ? `Black Duck: ${waiting} background command(s) still running; their changes will be scanned when they finish.`
      : null;
  // Files that only wait for the install count as deferred, not as not analysed: the next Stop scans them.
  const summary = (
    scan: { results: Map<string, Issue[]>; notAnalysed: NotAnalysed[] } | null,
    findings: number,
    capped: boolean,
  ): StopSummary => {
    const waitingForInstall = scan ? installing(scan.notAnalysed).size : 0;
    return {
      scanned: scan?.results.size ?? 0,
      findings,
      notAnalysed: scan ? scan.notAnalysed.filter((n) => n.reason !== 'installing').length : 0,
      deferred: waiting + waitingForInstall,
      capped,
    };
  };
  const cycles = await getStopCycles(key, base);
  // Outcome tracking (BLACKDUCK_SAST_OUTCOMES_FILE) is entirely skipped when the feed is off.
  const tracking = outcomesPath(env) !== null;
  const loaded: Tracked = tracking ? await loadTracked(key, base) : {};
  let tracked = loaded;
  const outcomes: Outcome[] = [];
  const settle = (result: { tracked: Tracked; outcomes: Outcome[] }) => {
    tracked = result.tracked;
    outcomes.push(...result.outcomes);
  };
  const record = () => writeOutcomes(env, outcomes, { sessionId: ws.session, workspace: ws.root });

  const edits = await listEdits(key, base);
  const manifests = await listManifests(key, base);
  const failures = await listFailures(key, base);
  const dependencyNote = manifestNotice(manifests, displayDir);
  const gitNote = snapshotFailureNote(failures);

  // Every allowing path removes only what it listed and reported; anything written meanwhile is for the next Stop.
  // `keep` are files left unscanned only because Sigma is still installing: the next Stop scans them.
  const allow = async (keep: Set<string> = new Set()) => {
    for (const edit of edits) if (!keep.has(edit.file)) await removeIfUnchanged(key, edit, base, logger);
    await removeFailures(key, failures, base);
    await removeManifests(key, manifests, base);
    if (tracking) await updateTracked(key, mergeTracked(loaded, tracked), base, logger);
    await resetStopCycles(key, base, logger);
  };

  // The Stop's one INFO result, written on every return path. `round` is the one this Stop is, 3 at most.
  const report = (decision: 'allow' | 'block', s: StopSummary, round: number) =>
    logger.info(
      `Stop: decision=${decision} files=${edits.length} scanned=${s.scanned} findings=${s.findings} not_analysed=${s.notAnalysed} ` +
        `deferred=${s.deferred} round=${round}/${MAX_STOP_CYCLES}${s.capped ? ' cap reached' : ''}` +
        `${failures.length ? ` git snapshot failures=${failures.length}` : ''}${manifests.length ? ` dependency files=${manifests.length}` : ''}`,
    );
  const floor = rank(minSeverity(env));
  const all = wholeFile(env);
  const reportable = (issues: Issue[], ranges: Range[]) =>
    issues.filter((i) => rank(i.severity) >= floor && (all || overlaps(i, ranges)));
  const round = Math.min(cycles + 1, MAX_STOP_CYCLES);

  if (edits.length === 0) {
    await allow();
    const s = summary(null, 0, false);
    await report('allow', s, round);
    return { notes: notes(gitNote, dependencyNote, deferred), summary: s };
  }

  if (cycles >= MAX_STOP_CYCLES) {
    if (!tracking) {
      // No scan runs: nothing is scanned and no finding is known.
      await allow();
      const s = summary(null, 0, true);
      await report('allow', s, round);
      return { notes: notes(CAP_MESSAGE, gitNote, dependencyNote, deferred), summary: s };
    }
    // One last scan, only so the third attempt can be judged fixed or unresolved.
    const scanned = await scanEdits(edits, { ...deps, t0, logger });
    for (const [file, issues] of scanned.results) settle(reconcileFile(tracked, file, issues, nowIso()));
    const keep = installing(scanned.notAnalysed);
    for (const { file } of scanned.notAnalysed)
      if (!keep.has(file)) settle(flush(tracked, nowIso(), { file, failed: true }));
    settle(flush(tracked, nowIso()));
    await record();
    await allow(keep);
    await logger.debug(`round cap reached; final check logged ${outcomes.length} outcome(s)`);
    const capNote = outcomes.some((o) => o.outcome === 'unresolved') ? CAP_MESSAGE : null;
    const found = edits.reduce(
      (n, { file, ranges }) => n + reportable(scanned.results.get(file) ?? [], ranges).length,
      0,
    );
    const s = summary(scanned, found, true);
    await report('allow', s, round);
    return {
      notes: notes(
        capNote,
        notAnalysedNote(scanned.notAnalysed, displayDir, scanned.failure),
        ...scanned.extra,
        gitNote,
        dependencyNote,
        deferred,
      ),
      summary: s,
    };
  }

  const scanned = await scanEdits(edits, { ...deps, t0, logger });
  const findings: Array<{ file: string; issue: Issue }> = [];
  for (const edit of edits) {
    const { file, ranges } = edit;
    const issues = scanned.results.get(file);
    if (!issues) continue;
    // "Fixed" is judged on everything Sigma returned, before any line or severity filtering.
    if (tracking) settle(reconcileFile(tracked, file, issues, nowIso()));
    const mine = reportable(issues, ranges);
    await logger.debug(
      `${file}: ${issues.length} issues from sigma, ${mine.length} reported (${all ? 'anywhere in file' : 'on changed lines'}, severity >= ${minSeverity(env)})`,
    );
    // A file with a tracked issue that merely moved stays on the list so it is rescanned.
    const stillTracked = Object.values(tracked).some((r) => r.file === file);
    if (mine.length === 0 && !stillTracked) await removeIfUnchanged(key, edit, base, logger);
    else findings.push(...mine.map((issue) => ({ file, issue })));
  }
  // A file that was not analysed stays recorded but is marked, so it is not reported again until edited again.
  const keep = installing(scanned.notAnalysed);
  for (const { file, reason } of scanned.notAnalysed) {
    if (reason === 'installing') continue;
    if (tracking) settle(flush(tracked, nowIso(), { file, failed: true }));
    await markWarned(key, file, reason, base, logger);
  }
  const note = notAnalysedNote(scanned.notAnalysed, displayDir, scanned.failure);

  if (findings.length === 0) {
    if (tracking) settle(flush(tracked, nowIso()));
    await record();
    await allow(keep);
    const s = summary(scanned, 0, false);
    await report('allow', s, round);
    return { notes: notes(note, ...scanned.extra, gitNote, dependencyNote, deferred), summary: s };
  }
  if (tracking) {
    tracked = markShown(tracked, findings, nowIso());
    await updateTracked(key, mergeTracked(loaded, tracked), base, logger);
  }
  await record();
  const blockRound = await bumpStopCycles(key, base, logger);
  const s = summary(scanned, findings.length, false);
  await report('block', s, blockRound);
  const reason = [buildReason(findings, displayDir, all), ...notes(note, ...scanned.extra, gitNote, deferred)].join(
    '\n\n',
  );
  return { decision: 'block', reason, summary: s };
}

/** The content of the record's base version, when it is readable from the session store. */
export async function recordBaseContent(ws: Workspace, file: string): Promise<string | null> {
  if (!(await usesGit(ws))) return null;
  const existing = await readEditUnlocked(ws.key, file, ws.base);
  return existing?.base ? readBlob(ws.root, store(ws), existing.base) : null;
}
