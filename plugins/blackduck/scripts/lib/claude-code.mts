// Claude Code adapter: maps a hook payload to core calls, and the core's decision back to hook output.
import { realpath, readFile } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { sanitize } from './bridge.mts';
import { debugLog } from './debug-log.mts';
import {
  beginWindow, decide, endWindow, isCodeFile, markBackground, openWorkspace, recordBaseContent, recordContentChange,
  recordSearchedChange, spans, usesGit, type Running, type RunningTask, type Workspace,
} from './core.mts';
import { isManifestFile } from './manifests.mts';
import { mergeRanges, rangesForEdit, rangesForWrite } from './ranges.mts';
import { clearSession, pruneStale, recordManifest, STALE_STATE_MS } from './state.mts';
import type { Env, HookDeps, Hunk, Range } from './types.mts';

/** A Claude Code `structuredPatch` entry: a hunk with context lines. */
export type PatchHunk = Hunk & { lines: string[] };

/** Hook payload from Claude Code. */
export type HookInput = {
  hook_event_name?: string;
  tool_name?: string;
  tool_input?: { file_path?: string; content?: string; new_string?: string; command?: string };
  cwd: string;
  session_id?: string;
  tool_use_id?: string;
  tool_response?: { type?: string; structuredPatch?: unknown; originalFile?: unknown; backgroundTaskId?: unknown };
  source?: string;
  agent_id?: string;
  /** Stop and SubagentStop: the tasks in flight, each with `id`, `type`, `status` and `command`. */
  background_tasks?: Array<{ id?: unknown; type?: unknown; status?: unknown; command?: unknown }>;
};

export type HookOutput = { decision?: 'block'; reason?: string; systemMessage?: string };

export const SESSION_BANNER = 'Black Duck: this session is protected. Platform security guardrails have been injected, and your changes are scanned for security issues.';
export const GIT_SCAN_OFF = 'Git scanning is off (BLACKDUCK_SAST_DISABLE_GIT_SCAN): changes made by shell commands are not scanned; only Edit and Write changes are.';

export const gitScanDisabled = (env: Env) =>
  ['1', 'true'].includes(String(env.BLACKDUCK_SAST_DISABLE_GIT_SCAN ?? '').toLowerCase());

const real = (path: string) => realpath(path).catch(() => resolve(path));

/** The project folder where the session started; `cwd` follows `cd`, so it is only the fallback. */
export const workspaceRoot = (input: HookInput, env: Env) => real(env.CLAUDE_PROJECT_DIR || input.cwd);

async function workspace(input: HookInput, deps: HookDeps, event: string): Promise<Workspace> {
  const root = await workspaceRoot(input, deps.env);
  const prefix = `${event} session=${input.session_id ?? '-'}`;
  return openWorkspace(root, input.session_id, {
    base: deps.base,
    env: deps.env,
    git: !gitScanDisabled(deps.env),
    log: (msg) => debugLog(deps.env, `${prefix} ${msg}`, deps.base),
  });
}

/** Splits context-bearing hunks into zero-context hunks, plus the new-side lines they wrote. */
export function hunksFromPatch(patch: PatchHunk[]): { hunks: Hunk[]; ranges: Range[] } {
  const hunks: Hunk[] = [];
  const written: Range[] = [];
  for (const { oldStart, newStart, lines } of patch) {
    let o = oldStart;
    let n = newStart;
    let run: Hunk | null = null;
    // git's convention for an empty side: the start is the line before the gap.
    const close = () => {
      if (!run) return;
      if (run.oldLines === 0) run.oldStart -= 1;
      if (run.newLines === 0) run.newStart -= 1;
      hunks.push(run);
      run = null;
    };
    for (const line of lines) {
      const mark = line[0];
      if (mark === '\\') continue;
      if (mark === '-' || mark === '+') {
        run ??= { oldStart: o, oldLines: 0, newStart: n, newLines: 0 };
        if (mark === '-') {
          run.oldLines += 1;
          o += 1;
        } else {
          run.newLines += 1;
          written.push({ start: n, end: n });
          n += 1;
        }
      } else {
        close();
        o += 1;
        n += 1;
      }
    }
    close();
  }
  return { hunks, ranges: mergeRanges(written) };
}

const startOk = (v: unknown) => Number.isInteger(v) && (v as number) >= 0;

/** True for a non-empty patch whose every entry has integer starts and a list of marked lines. */
export function isValidPatch(patch: unknown): patch is PatchHunk[] {
  return (
    Array.isArray(patch) &&
    patch.length > 0 &&
    patch.every(
      (h) =>
        h &&
        typeof h === 'object' &&
        startOk(h.oldStart) &&
        startOk(h.newStart) &&
        Array.isArray(h.lines) &&
        h.lines.every((l: unknown) => typeof l === 'string' && l.length > 0 && ' -+\\'.includes(l[0]!)),
    )
  );
}

async function onSessionStart(input: HookInput, deps: HookDeps): Promise<HookOutput> {
  const ws = await workspace(input, deps, 'SessionStart');
  const cleared = input.source === 'startup' || input.source === 'clear';
  if (cleared) await clearSession(ws.key, deps.base);
  await pruneStale(STALE_STATE_MS, deps.base);
  await ws.log(`source=${input.source ?? '-'} ${cleared ? 'cleared own state' : 'kept state'}, pruned stale`);
  if (sanitize(deps.env.BLACKDUCK_SIGMA_PATH)) {
    await ws.log('Sigma install skipped: BLACKDUCK_SIGMA_PATH is set');
  } else {
    // Not awaited: a cold install takes about 16 s.
    deps.startInstall(ws.root);
    await ws.log('Sigma install started in the background');
  }
  const note = await deps.sigmaNote(ws.root).catch(async (err) => {
    await ws.log(`sigma note failed: ${err instanceof Error ? err.message : err}`);
    return null;
  });
  return { systemMessage: [SESSION_BANNER, note, ws.git ? null : GIT_SCAN_OFF].filter(Boolean).join(' ') };
}

const windowId = (input: HookInput) => input.tool_use_id ?? 'none';

/** The strings a window keeps so a later Stop can tell whose it is and whether its command is still running. */
function windowMeta(input: HookInput): Record<string, string> {
  const meta: Record<string, string> = {};
  if (input.session_id) meta.session = input.session_id;
  if (input.agent_id) meta.agent = input.agent_id;
  return meta;
}

async function onBashPre(input: HookInput, deps: HookDeps): Promise<HookOutput> {
  const ws = await workspace(input, deps, 'PreToolUse');
  await beginWindow({ ...ws, log: (m) => ws.log(`Bash ${m}`) }, windowId(input), windowMeta(input));
  return {};
}

// Also runs for PostToolUseFailure: a command that exits non-zero has still changed files.
async function onBashPost(input: HookInput, deps: HookDeps): Promise<HookOutput> {
  const ws = await workspace(input, deps, 'PostToolUse');
  const log = { ...ws, log: (m: string) => ws.log(`Bash ${m}`) };
  const task = input.tool_response?.backgroundTaskId;
  if (typeof task === 'string' && task !== '') {
    const meta: Record<string, string> = { background: task };
    if (typeof input.tool_input?.command === 'string') meta.command = input.tool_input.command;
    await markBackground(log, windowId(input), meta);
    return {};
  }
  await endWindow(log, windowId(input));
  return {};
}

/** Maps a Stop payload's `background_tasks` to the core's list of running tasks. */
export function runningTasks(input: HookInput): Running {
  const list = input.background_tasks;
  if (!Array.isArray(list)) return { known: false, tasks: [] };
  const tasks: RunningTask[] = [];
  for (const t of list) {
    if (!t || typeof t !== 'object' || typeof t.id !== 'string') continue;
    // A task listed as finished is not running, whatever the host keeps listing.
    if (typeof t.status === 'string' && t.status !== 'running') continue;
    tasks.push({ id: t.id, type: typeof t.type === 'string' ? t.type : '', ...(typeof t.command === 'string' ? { command: t.command } : {}) });
  }
  return { known: true, tasks };
}

async function onEditWrite(input: HookInput, deps: HookDeps): Promise<HookOutput> {
  const { tool_name: tool, tool_input: args = {}, cwd } = input;
  const ws = await workspace(input, deps, 'PostToolUse');
  const log = ws.log;
  if (tool !== 'Edit' && tool !== 'Write') return log(`skipped: tool ${tool}`).then(() => ({}));
  if (!args.file_path) return log(`skipped: ${tool} without file_path`).then(() => ({}));
  const file = await real(isAbsolute(args.file_path) ? args.file_path : resolve(cwd, args.file_path));
  if (isManifestFile(file)) {
    await recordManifest(ws.key, file, deps.base);
    return log(`${file} is a dependency file; noted for the stop notice`).then(() => ({}));
  }
  if (!isCodeFile(file)) return log(`skipped: ${file} is not a code file`).then(() => ({}));

  const after = await readFile(file, 'utf8').catch(() => null);
  const response = input.tool_response ?? {};
  const original = typeof response.originalFile === 'string' ? response.originalFile : null;
  const patch = response.structuredPatch;
  const done = (ranges: Range[], how: string) => log(`${tool} ${file} recorded ${spans(ranges) || 'no new lines'} (${how})`).then(() => ({}));

  if (isValidPatch(patch)) {
    const { hunks, ranges } = hunksFromPatch(patch);
    // The patch alone sets the ranges; the original only checks the record's base version.
    await recordContentChange(ws, file, original, after ?? '', { hunks, added: ranges });
    return done(ranges, 'ranges from patch');
  }
  if (Array.isArray(patch) && patch.length > 0) await log(`${tool} ${file} patch shape not recognised`);

  const git = await usesGit(ws);
  if (git && after !== null) {
    if (original !== null && (await recordContentChange(ws, file, original, after))) {
      return log(`${tool} ${file} recorded (ranges from git diff)`).then(() => ({}));
    }
    const baseContent = original === null ? await recordBaseContent(ws, file) : null;
    if (baseContent !== null && (await recordContentChange(ws, file, baseContent, after))) {
      return log(`${tool} ${file} recorded (ranges from git diff (record base))`).then(() => ({}));
    }
  }

  let ranges;
  if (tool === 'Write') {
    ranges = rangesForWrite(args.content ?? '');
  } else {
    if (after === null) return log(`skipped: cannot read ${file}`).then(() => ({}));
    ranges = rangesForEdit(after, args.new_string ?? '');
  }
  if (ranges.length === 0) return log(`skipped: ${tool} ${file} has no changed lines to track`).then(() => ({}));
  await recordSearchedChange(ws, file, ranges, after);
  return done(ranges, 'ranges from content search');
}

async function onStop(input: HookInput, deps: HookDeps): Promise<HookOutput> {
  const ws = await workspace(input, deps, 'Stop');
  const decision = await decide(ws, { runSigmaBatch: deps.runSigmaBatch, now: deps.now }, input.cwd, runningTasks(input));
  if ('decision' in decision) return { decision: 'block', reason: decision.reason };
  return decision.notes.length ? { systemMessage: decision.notes.join('\n') } : {};
}

export function dispatch(input: HookInput, deps: HookDeps): Promise<HookOutput> {
  switch (input.hook_event_name) {
    case 'SessionStart':
      return onSessionStart(input, deps);
    case 'PreToolUse':
      return input.tool_name === 'Bash' ? onBashPre(input, deps) : Promise.resolve({});
    case 'PostToolUse':
      return input.tool_name === 'Bash' ? onBashPost(input, deps) : onEditWrite(input, deps);
    case 'PostToolUseFailure':
      return input.tool_name === 'Bash' ? onBashPost(input, deps) : Promise.resolve({});
    case 'Stop':
      return onStop(input, deps);
    default:
      return Promise.resolve({});
  }
}
