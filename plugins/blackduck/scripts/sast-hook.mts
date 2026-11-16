#!/usr/bin/env node
// Black Duck Sigma SAST hook. PostToolUse records what Claude edited; Stop scans those files
// with the local Sigma CLI and blocks while Claude's own changes still carry findings.
import { realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { isAbsolute, extname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { debugLog } from './lib/debug-log.mts';
import { changes, discard, snapshot } from './lib/git-snapshot.mts';
import { hookLogPath, writeOutcomes } from './lib/hook-log.mts';
import { isManifestFile } from './lib/manifests.mts';
import { changedManifests, snapshotManifests } from './lib/manifest-snapshot.mts';
import { hunksFromPatch, rangesForEdit, rangesForWrite, overlaps } from './lib/ranges.mts';
import { classify } from './lib/scannable.mts';
import { runSigmaBatch as defaultRunSigmaBatch } from './lib/sigma.mts';
import { flush, markShown, reconcileFile, renameFile } from './lib/tracking.mts';
import {
  bashDir, bumpStopCycles, clearManifests, clearState, getStopCycles, listEdits, listManifests, loadTracked, markWarned,
  moveEdit, pruneStale, recordChange, recordEdit, recordManifest, removeEdit, saveBashPre, saveTracked, scopeKey, takeBashPre,
} from './lib/state.mts';
import type {
  EditRecord, Env, FileChange, HookDeps, HookInput, HookOutput, Issue, NotAnalysed, Outcome, Range, ScanFailure, Tracked,
} from './lib/types.mts';

const MAX_STOP_CYCLES = 3;
const BATCH_TIMEOUT_MS = 120_000; // per Sigma call; worst measured batch 71.9 s
const SCAN_DEADLINE_MS = 150_000; // all Sigma calls in one Stop; below the 180 s Stop timeout in hooks.json
const MIN_CALL_MS = 1_000; // do not start a call with less left (Sigma start-up ~0.55 s)
const NOT_ANALYSED_SHOWN = 5;
const STALE_STATE_MS = 7 * 24 * 3600 * 1000;
const DEFAULT_MIN_SEVERITY = 'low';
const SEVERITY_RANK = { info: 0, low: 1, medium: 2, high: 3, critical: 4 };

const CODE_EXTENSIONS = new Set([
  '.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.py', '.java', '.kt', '.kts', '.go', '.rb', '.php',
  '.cs', '.swift', '.m', '.mm', '.scala', '.rs', '.c', '.cpp', '.cc', '.h', '.hpp', '.dart',
]);

const isCodeFile = (file: string) => CODE_EXTENSIONS.has(extname(file).toLowerCase());
const rank = (severity: string) => SEVERITY_RANK[severity as keyof typeof SEVERITY_RANK] ?? SEVERITY_RANK.medium;

function minSeverity(env: Env) {
  const wanted = String(env.BLACKDUCK_SAST_MIN_SEVERITY ?? '').toLowerCase();
  return wanted in SEVERITY_RANK ? wanted : DEFAULT_MIN_SEVERITY;
}

// Opt-in (BLACKDUCK_SAST_SCAN_WHOLE_FILE=1): report findings anywhere in an edited file, not just on changed lines.
const wholeFile = (env: Env) => ['1', 'true'].includes(String(env.BLACKDUCK_SAST_SCAN_WHOLE_FILE ?? '').toLowerCase());

async function onPostToolUse(input: HookInput, { base, env }: HookDeps): Promise<HookOutput> {
  const { tool_name: tool, tool_input: args = {}, cwd } = input;
  const log = (msg: string) => debugLog(env, `PostToolUse session=${input.session_id ?? '-'} ${msg}`, base);
  if (tool !== 'Edit' && tool !== 'Write') return log(`skipped: tool ${tool}`).then(() => ({}));
  if (!args.file_path) return log(`skipped: ${tool} without file_path`).then(() => ({}));
  const file = isAbsolute(args.file_path) ? args.file_path : resolve(cwd, args.file_path);
  if (isManifestFile(file)) {
    await recordManifest(scopeKey(cwd, input.session_id), file, base);
    return log(`${file} is a dependency file; noted for the stop notice`).then(() => ({}));
  }
  if (!isCodeFile(file)) return log(`skipped: ${file} is not a code file`).then(() => ({}));

  const key = scopeKey(cwd, input.session_id);
  const patch = input.tool_response?.structuredPatch;
  if (Array.isArray(patch) && patch.length > 0) {
    const { hunks, ranges } = hunksFromPatch(patch);
    await recordChange(key, file, hunks, ranges, base);
    return log(`${tool} ${file} recorded ${spans(ranges) || 'no new lines'} (ranges from patch)`).then(() => ({}));
  }

  let ranges;
  if (tool === 'Write') {
    ranges = rangesForWrite(args.content ?? '');
  } else {
    const content = await readFile(file, 'utf8').catch(() => null);
    if (content === null) return log(`skipped: cannot read ${file}`).then(() => ({}));
    ranges = rangesForEdit(content, args.new_string ?? '');
  }
  if (ranges.length === 0) return log(`skipped: ${tool} ${file} has no changed lines to track`).then(() => ({}));
  await recordEdit(key, file, ranges, base);
  await log(`${tool} ${file} recorded ${spans(ranges)} (ranges from content search)`);
  return {};
}

// Bash can change any file. In a git workspace the working folder is snapshotted before and after each
// command; the changed code lines are recorded like an Edit and changed dependency files are noted.
// Outside git only dependency files are compared, by a tree walk.
const toolUseId = (input: HookInput) => input.tool_use_id ?? 'none';

// A manifest such as setup.py is noted, never scanned.
const wantRanges = (file: string) => isCodeFile(file) && !isManifestFile(file);

const spans = (ranges: Range[]) => ranges.map((r) => `${r.start}-${r.end}`).join(',');

async function onBashPreToolUse(input: HookInput, { base, env }: HookDeps): Promise<HookOutput> {
  const dir = bashDir(input.session_id, toolUseId(input), base);
  const tree = await snapshot(input.cwd, join(dir, 'git'));
  await saveBashPre(dir, tree ? { cwd: input.cwd, tree } : { cwd: input.cwd, tree, manifests: await snapshotManifests(input.cwd) });
  await debugLog(
    env,
    `PreToolUse session=${input.session_id ?? '-'} Bash ${tree ? 'pre: git snapshot' : 'pre: not a git workspace; dependency files compared by tree walk'}`,
    base,
  );
  return {};
}

// Also runs for PostToolUseFailure: a command that exits non-zero has still changed files.
async function onBashPostToolUse(input: HookInput, { base, env }: HookDeps): Promise<HookOutput> {
  const log = (msg: string) => debugLog(env, `PostToolUse session=${input.session_id ?? '-'} Bash ${msg}`, base);
  const dir = bashDir(input.session_id, toolUseId(input), base);
  const pre = await takeBashPre(dir);
  if (!pre) {
    await discard(dir);
    return log('skipped: no snapshot taken before this command').then(() => ({}));
  }
  // `cd` inside the command moves input.cwd; the workspace is where the command started.
  const key = scopeKey(pre.cwd, input.session_id);
  try {
    if (pre.tree === null) {
      const changed = changedManifests(pre.manifests ?? {}, await snapshotManifests(pre.cwd));
      for (const file of changed) await recordManifest(key, file, base);
      await log(changed.length ? `changed dependency files: ${changed.join(', ')}` : 'changed no dependency files');
      return {};
    }
    const workDir = join(dir, 'git');
    const after = await snapshot(pre.cwd, workDir);
    if (!after) return log('skipped: no git snapshot after this command').then(() => ({}));
    const list = await changes(pre.cwd, workDir, pre.tree, after, wantRanges);
    await recordBashChanges(list, key, { sessionId: input.session_id, workspace: pre.cwd }, { base, env }, log);
    return {};
  } finally {
    await discard(dir);
  }
}

async function recordBashChanges(
  list: FileChange[],
  key: string,
  { sessionId, workspace }: { sessionId?: string; workspace: string },
  { base, env }: Pick<HookDeps, 'base' | 'env'>,
  log: (msg: string) => Promise<void>,
): Promise<void> {
  const logging = hookLogPath(env) !== null;
  let tracked: Tracked = logging ? await loadTracked(key, base) : {};
  const original = tracked;
  const outcomes: Outcome[] = [];
  let code = 0;
  let dependency = 0;
  for (const { kind, file, oldFile, ranges, hunks } of list) {
    if (isManifestFile(file) || (oldFile && isManifestFile(oldFile))) {
      await recordManifest(key, file, base);
      dependency += 1;
    }
    if (kind === 'renamed' && oldFile && (await moveEdit(key, oldFile, file, base))) {
      tracked = renameFile(tracked, oldFile, file);
      await log(`${oldFile} renamed to ${file}; record moved`);
    }
    if (kind === 'deleted' && (await listEdits(key, base)).some((e) => e.file === file)) {
      // A deliberate delete is not a scan failure: drop the record so Stop reports nothing missing.
      const settled = flush(tracked, nowIso(), { file, failed: true });
      tracked = settled.tracked;
      outcomes.push(...settled.outcomes);
      await removeEdit(key, file, base);
      await log(`${file} deleted; record dropped`);
    }
    if (kind === 'modified' || kind === 'renamed') {
      // Shifts the file's earlier ranges through this change's hunks, even when it wrote no new lines.
      await recordChange(key, file, hunks, ranges, base);
    } else if (ranges.length > 0) {
      await recordEdit(key, file, ranges, base);
    }
    if (ranges.length > 0) {
      await log(`${file} recorded ${spans(ranges)}`);
      code += 1;
    }
  }
  if (logging) {
    if (tracked !== original) await saveTracked(key, tracked, base);
    await writeOutcomes(env, outcomes, { sessionId, workspace });
  }
  await log(`changed ${list.length} file(s): ${code} code recorded, ${dependency} dependency`);
}

async function onSessionStart(input: HookInput, { base, env }: HookDeps): Promise<HookOutput> {
  const cleared = input.source === 'startup' || input.source === 'clear';
  if (cleared) await clearState(scopeKey(input.cwd, input.session_id), base);
  await pruneStale(STALE_STATE_MS, base);
  await debugLog(
    env,
    `SessionStart session=${input.session_id ?? '-'} source=${input.source ?? '-'} ${cleared ? 'cleared own state' : 'kept state'}, pruned stale`,
    base,
  );
  return systemOutput(SESSION_BANNER);
}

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
    default:
      return unreachable(reason);
  }
}

// `failure` is a failure of the first call, which left every file unscanned.
function notAnalysedNote(notAnalysed: NotAnalysed[], cwd: string, failure: ScanFailure | null): string | null {
  if (notAnalysed.length === 0) return null;
  const names = notAnalysed.slice(0, NOT_ANALYSED_SHOWN).map((n) => `${relative(cwd, n.file) || n.file} (${reasonLabel(n)})`);
  const more = notAnalysed.length > NOT_ANALYSED_SHOWN ? `, … +${notAnalysed.length - NOT_ANALYSED_SHOWN} more` : '';
  const list = `Black Duck Sigma did not analyse ${notAnalysed.length} edited file(s), so they were not checked for security issues: ${names.join(', ')}${more}.`;
  return failure ? `${failureNote(failure)} ${list}` : list;
}

/**
 * Classifies the recorded files, scans the scannable ones in one Sigma call, and bisects a crashing
 * call until each crashing file is isolated, within the scan deadline. Results are keyed by recorded path.
 */
async function scanEdits(
  edits: EditRecord[],
  { runSigmaBatch, now, t0, log }: { runSigmaBatch: HookDeps['runSigmaBatch']; now: () => number; t0: number; log: (msg: string) => Promise<void> },
): Promise<{ results: Map<string, Issue[]>; notAnalysed: NotAnalysed[]; skippedWarned: string[]; failure: ScanFailure | null }> {
  const results = new Map<string, Issue[]>();
  const notAnalysed: NotAnalysed[] = [];
  const skippedWarned: string[] = [];
  // Several recorded paths can resolve to one real file; it is scanned once and the result shared.
  const recordedByReal = new Map<string, string[]>();
  const skip = async (entry: NotAnalysed) => {
    notAnalysed.push(entry);
    await log(`${entry.file} not analysed: ${reasonLabel(entry)}`);
  };

  for (const { file, ranges, warned } of edits) {
    if (warned) {
      skippedWarned.push(file);
      continue;
    }
    const verdict = await classify(file);
    if (!verdict.scannable) {
      await skip({ file, reason: verdict.reason });
      continue;
    }
    await log(`scanning ${file} ranges ${ranges.map((r) => `${r.start}-${r.end}`).join(',')}`);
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
    const scan = await runSigmaBatch(group, { timeoutMs: Math.min(BATCH_TIMEOUT_MS, left) });
    await log(`sigma call ${call}: ${group.length} file(s) -> ${scan.status} in ${now() - started} ms`);
    if (scan.status === 'ok') {
      const byReal = new Map<string, Issue[]>(group.map((real) => [real, []]));
      for (const issue of scan.issues) {
        const bucket = byReal.get(issue.file);
        if (bucket) bucket.push(issue);
        else await log(`sigma reported an issue for an unrecorded file: ${issue.file}`);
      }
      for (const [real, issues] of byReal) for (const file of recordedByReal.get(real) ?? []) results.set(file, issues);
      continue;
    }
    // Only a crash is caused by an input file, so only a crash is worth retrying on a subset.
    if (scan.status === 'crash' && group.length > 1) {
      await log(`sigma crashed on ${group.length} files; splitting`);
      const mid = Math.ceil(group.length / 2);
      queue.push(group.slice(0, mid), group.slice(mid));
      continue;
    }
    if (scan.status === 'error') await log(`sigma error: ${scan.detail}`);
    // A failed first call left every file unscanned: the note leads with it once, so the per-file labels stay short.
    if (call === 1 && scan.status !== 'crash') failure = scan;
    await fail(group, scan.status, scan.status === 'error' && !failure ? scan.detail : undefined);
  }
  return { results, notAnalysed, skippedWarned, failure };
}

const nowIso = () => new Date().toISOString();
const SESSION_BANNER = 'Black Duck: this session is protected. Platform security guardrails have been injected, and your changes are scanned for security issues.';
const CAP_MESSAGE = `Black Duck Sigma: security issues in edited code are still unresolved after ${MAX_STOP_CYCLES} rounds; allowing stop.`;

const MANIFESTS_SHOWN = 5;
// Dependency changes are informational only: they are never a reason to block the stop.
function manifestNotice(files: string[], cwd: string): string | null {
  if (files.length === 0) return null;
  const names = files.slice(0, MANIFESTS_SHOWN).map((f) => relative(cwd, f) || f);
  const more = files.length > MANIFESTS_SHOWN ? ` +${files.length - MANIFESTS_SHOWN} more` : '';
  return `Black Duck: dependency files changed (${names.join(', ')}${more}). Third-party components were not analyzed. You can run a SCA scan or review them yourself.`;
}

const notes = (...parts: Array<string | null | undefined>) => parts.filter(Boolean).join('\n');
const systemOutput = (message: string | null | undefined): HookOutput => (message ? { systemMessage: message } : {});

async function onStop(input: HookInput, { base, env, runSigmaBatch, now }: HookDeps): Promise<HookOutput> {
  const t0 = now();
  const { cwd } = input;
  const key = scopeKey(cwd, input.session_id);
  const log = (msg: string) => debugLog(env, `Stop session=${input.session_id ?? '-'} ${msg}`, base);
  // Outcome tracking (BLACKDUCK_AGENTIC_HOOK_LOG) is entirely skipped when logging is off.
  const logging = hookLogPath(env) !== null;
  let tracked: Tracked = logging ? await loadTracked(key, base) : {};
  const outcomes: Outcome[] = [];
  const settle = (result: { tracked: Tracked; outcomes: Outcome[] }) => {
    tracked = result.tracked;
    outcomes.push(...result.outcomes);
  };
  const record = () => writeOutcomes(env, outcomes, { sessionId: input.session_id, workspace: cwd });

  const edits = await listEdits(key, base);
  const manifests = await listManifests(key, base);
  const dependencyNote = manifestNotice(manifests, cwd);
  if (edits.length === 0) {
    await clearManifests(key, base);
    await log('no edits recorded; allowing stop');
    return systemOutput(dependencyNote);
  }

  if ((await getStopCycles(key, base)) >= MAX_STOP_CYCLES) {
    if (!logging) {
      await clearState(key, base);
      await log('round cap reached; allowing stop');
      return systemOutput(notes(CAP_MESSAGE, dependencyNote));
    }
    // One last scan, only so the third attempt can be judged fixed or unresolved.
    const scanned = await scanEdits(edits, { runSigmaBatch, now, t0, log });
    for (const [file, issues] of scanned.results) settle(reconcileFile(tracked, file, issues, nowIso()));
    for (const { file } of scanned.notAnalysed) settle(flush(tracked, nowIso(), { file, failed: true }));
    settle(flush(tracked, nowIso()));
    await record();
    await clearState(key, base);
    await log(`round cap reached; final check logged ${outcomes.length} outcome(s); allowing stop`);
    const capNote = outcomes.some((o) => o.outcome === 'unresolved') ? CAP_MESSAGE : null;
    return systemOutput(notes(capNote, notAnalysedNote(scanned.notAnalysed, cwd, scanned.failure), dependencyNote));
  }

  const floor = rank(minSeverity(env));
  const all = wholeFile(env);
  const scanned = await scanEdits(edits, { runSigmaBatch, now, t0, log });
  const findings: Array<{ file: string; issue: Issue }> = [];
  for (const { file, ranges } of edits) {
    const issues = scanned.results.get(file);
    if (!issues) continue;
    // "Fixed" is judged on everything Sigma returned, before any line or severity filtering.
    if (logging) settle(reconcileFile(tracked, file, issues, nowIso()));
    const mine = issues.filter((i) => rank(i.severity) >= floor && (all || overlaps(i, ranges)));
    await log(`${file}: ${issues.length} issues from sigma, ${mine.length} reported (${all ? 'anywhere in file' : 'on changed lines'}, severity >= ${minSeverity(env)})`);
    // A file with a tracked issue that merely moved stays on the list so it is rescanned.
    const stillTracked = Object.values(tracked).some((r) => r.file === file);
    if (mine.length === 0 && !stillTracked) await removeEdit(key, file, base);
    else findings.push(...mine.map((issue) => ({ file, issue })));
  }
  // A file that was not analysed stays recorded but is marked, so it is not reported again until edited again.
  for (const { file, reason } of scanned.notAnalysed) {
    if (logging) settle(flush(tracked, nowIso(), { file, failed: true }));
    await markWarned(key, file, reason, base);
  }
  const note = notAnalysedNote(scanned.notAnalysed, cwd, scanned.failure);

  if (findings.length === 0) {
    if (logging) settle(flush(tracked, nowIso()));
    await record();
    await clearState(key, base);
    await log(`decision=allow (no findings ${all ? 'in file' : 'on changed lines'})`);
    return systemOutput(notes(note, dependencyNote));
  }
  if (logging) {
    tracked = markShown(tracked, findings, nowIso());
    await saveTracked(key, tracked, base);
  }
  await record();
  const round = await bumpStopCycles(key, base);
  await log(`decision=block round ${round}/${MAX_STOP_CYCLES} findings=${findings.length}`);
  const reason = buildReason(findings, cwd, all);
  return { decision: 'block', reason: note ? `${reason}\n\n${note}` : reason };
}

export async function handle(input: HookInput, deps: Partial<HookDeps> = {}): Promise<HookOutput> {
  const ctx: HookDeps = {
    base: deps.base,
    env: deps.env ?? process.env,
    runSigmaBatch: deps.runSigmaBatch ?? defaultRunSigmaBatch,
    now: deps.now ?? Date.now,
  };
  switch (input.hook_event_name) {
    case 'SessionStart':
      return onSessionStart(input, ctx);
    case 'PreToolUse':
      return input.tool_name === 'Bash' ? onBashPreToolUse(input, ctx) : {};
    case 'PostToolUse':
      return input.tool_name === 'Bash' ? onBashPostToolUse(input, ctx) : onPostToolUse(input, ctx);
    case 'PostToolUseFailure':
      return input.tool_name === 'Bash' ? onBashPostToolUse(input, ctx) : {};
    case 'Stop':
      return onStop(input, ctx);
    default:
      return {};
  }
}

async function main() {
  let output = {};
  try {
    let raw = '';
    for await (const chunk of process.stdin) raw += chunk;
    // Unchecked: parsed straight from stdin.
    const input: Partial<HookInput> = raw.trim() ? JSON.parse(raw) : {};
    output = await handle({ cwd: process.cwd(), ...input });
  } catch (err) {
    process.stderr.write(`[blackduck-sast] ${err instanceof Error ? (err.stack ?? err) : err}\n`);
  }
  process.stdout.write(`${JSON.stringify(output)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) await main();
