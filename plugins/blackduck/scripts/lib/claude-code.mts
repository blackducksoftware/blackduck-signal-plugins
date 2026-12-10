// Claude Code adapter: maps a hook payload to core calls, and the core's decision back to hook output.
import { realpath, readFile } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { sanitize, serverOrigin } from './bridge.mts';
import {
  beginWindow,
  decide,
  endWindow,
  isCodeFile,
  markBackground,
  openWorkspace,
  recordBaseContent,
  recordContentChange,
  recordSearchedChange,
  spans,
  usesGit,
  type Running,
  type RunningTask,
  type Workspace,
} from './core.mts';
import {
  addRedactedSecret,
  createLogger,
  errorSummary,
  removeIdleSets,
  setName,
  type Logger,
  type LogSet,
} from './log.mts';
import { isManifestFile } from './manifests.mts';
import { optionVar, PLUGIN_OPTIONS } from './plugin-options.mts';
import { mergeRanges, rangesForEdit, rangesForWrite } from './ranges.mts';
import { readScanLink, type ScanLink } from './sigma-install.mts';
import { checkStateRoot, clearSession, pruneStale, recordManifest, STALE_STATE_MS } from './state.mts';
import type { LockLogger } from './lock.mts';
import { endStop, removeIdleSessions, startEvent, updateTurn, type TurnEntry, type TurnState } from './turn.mts';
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
  agent_type?: string;
  /** Absent until the first user input. */
  prompt_id?: string;
  /** Stop: true when Claude continues because a Stop hook blocked. */
  stop_hook_active?: boolean;
  /** Stop and SubagentStop: the tasks in flight, each with `id`, `type`, `status` and `command`. */
  background_tasks?: Array<{ id?: unknown; type?: unknown; status?: unknown; command?: unknown }>;
};

export type HookOutput = { decision?: 'block'; reason?: string; systemMessage?: string };

export const SESSION_BANNER = "Black Duck: this session's changes are scanned for security vulnerabilities.";
export const GIT_SCAN_OFF =
  'Git scanning is off (BLACKDUCK_SAST_DISABLE_GIT_SCAN): changes made by shell commands are not scanned; only Edit and Write changes are.';

export const stateNotWritable = (dir: string, code: string) =>
  `Black Duck: the hook cannot write its state folder ${dir} (${code}), so changes in this session are not scanned.`;
export const stopNotScanned = (dir: string, code: string) =>
  `Black Duck: changes in this turn were not scanned: the hook cannot write its state folder ${dir} (${code}).`;

/**
 * Renames the plugin settings onto the names the libraries read, in place. They are the only source: a shell value
 * never survives. The option names are removed, so no child process sees the token under them.
 */
export function applyPluginOptions(env: Env): void {
  for (const { key, env: name, sensitive } of PLUGIN_OPTIONS) {
    const option = optionVar(key);
    const value = sanitize(env[option]);
    // The dropped shell value and the option value stay redacted in this process. The detached install is a new
    // process and does not inherit that list; its env no longer holds the dropped value either.
    if (sensitive) {
      addRedactedSecret(name, env[name]);
      addRedactedSecret(name, env[option]);
    }
    delete env[name];
    delete env[option];
    if (value !== undefined) env[name] = value;
  }
}

export const gitScanDisabled = (env: Env) =>
  ['1', 'true'].includes(String(env.BLACKDUCK_SAST_DISABLE_GIT_SCAN ?? '').toLowerCase());

const real = (path: string) => realpath(path).catch(() => resolve(path));

/** The project folder where the session started; `cwd` follows `cd`, so it is only the fallback. */
export const workspaceRoot = (input: HookInput, env: Env) => real(env.CLAUDE_PROJECT_DIR || input.cwd);

async function workspace(input: HookInput, deps: HookDeps, logger: Logger): Promise<Workspace> {
  const root = await workspaceRoot(input, deps.env);
  return openWorkspace(root, input.session_id, {
    base: deps.base,
    env: deps.env,
    git: !gitScanDisabled(deps.env),
    logger,
  });
}

/** The log set of a /scan link: one per server, application and project, or `no-project` without a link or server URL. */
export function logSetFor(env: Env, link: ScanLink | null): LogSet {
  const server = sanitize(env.POLARIS_SERVER_URL);
  return link && server
    ? { kind: 'project', server, application: link.applicationName, project: link.projectName }
    : { kind: 'none' };
}

const describeSet = (set: LogSet) =>
  set.kind === 'project' ? `project ${set.application}/${set.project} on ${serverOrigin(set.server)}` : 'no project';

/** Adds `<Event>: ` to DEBUG messages only, so DEBUG lines of concurrent events can be told apart. */
function eventLogger(logger: Logger, event: string): Logger {
  return {
    set: logger.set,
    error: (msg) => logger.error(msg),
    warn: (msg) => logger.warn(msg),
    info: (msg) => logger.info(msg),
    debug: (msg, opts) => logger.debug(`${event}: ${msg}`, opts),
    enabled: (level) => logger.enabled(level),
    with: (ctx) => eventLogger(logger.with(ctx), event),
    moveTo: (set) => eventLogger(logger.moveTo(set), event),
  };
}

const writeEntries = async (logger: Logger, entries: TurnEntry[]) => {
  for (const { turn, message } of entries) await logger.with({ turn }).info(message);
};

/**
 * The event's logger: the log set of the /scan link read now, bound to the session, turn and agent. Runs the turn
 * transitions and logs a log set switch in both sets, under the turn lock. Never throws.
 */
async function openLog(input: HookInput, deps: HookDeps, event: string): Promise<{ logger: Logger; turn?: number }> {
  const { env } = deps;
  const session = input.session_id || undefined;
  const ctx = { session, agent: input.agent_id ? `${input.agent_type ?? 'subagent'}(${input.agent_id})` : 'main' };
  // The turn lock's own entries wait until the turn is known, and follow the turn's start.
  const held: { level: 'warn' | 'debug'; msg: string }[] = [];
  const buffer: LockLogger = {
    warn: async (msg) => void held.push({ level: 'warn', msg }),
    debug: async (msg) => void held.push({ level: 'debug', msg }),
  };
  const flush = async (logger: Logger) => {
    for (const { level, msg } of held.splice(0)) await logger[level](msg);
  };
  try {
    const set = logSetFor(env, await readScanLink(env, await workspaceRoot(input, env)));
    const base = createLogger(env, set, ctx, deps.logOptions);
    if (!session) return { logger: eventLogger(base, event) };
    const name = setName(set);
    const project =
      set.kind === 'project' ? { server: set.server, application: set.application, project: set.project } : null;
    const step = await updateTurn(
      env,
      session,
      (s) => {
        const r = startEvent(s, {
          event,
          promptId: input.prompt_id,
          source: input.source,
          agent: Boolean(input.agent_id),
        });
        const from = s.set !== undefined && s.set !== name ? { name: s.set, set: previousSet(s) } : null;
        return { next: { ...r.next, set: name, project }, result: { ...r, from } };
      },
      {
        logger: buffer,
        after: async (r) => {
          const logger = base.with({ turn: r.turn });
          await writeEntries(base, r.entries);
          if (r.from) {
            await logger
              .moveTo(r.from.set)
              .info(`log set changed from ${r.from.name} to ${name} (${describeSet(set)})`);
            await logger.info(`log set changed from ${r.from.name} to ${name}`);
          }
          await flush(eventLogger(logger, event));
        },
      },
    );
    return { logger: eventLogger(base.with({ turn: step.turn }), event), turn: step.turn };
  } catch {
    const fallback = eventLogger(createLogger(env, { kind: 'none' }, ctx, deps.logOptions), event);
    await flush(fallback);
    return { logger: fallback };
  }
}

const previousSet = (s: TurnState): LogSet => (s.project ? { kind: 'project', ...s.project } : { kind: 'none' });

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

async function onSessionStart(input: HookInput, deps: HookDeps, logger: Logger): Promise<HookOutput> {
  const ws = await workspace(input, deps, logger);
  const root = await checkStateRoot(ws.base, { chmod: true });
  const set = logger.set;
  const url = sanitize(deps.env.POLARIS_SERVER_URL);
  const project = set.kind === 'project' ? `${set.application}/${set.project}` : 'none';
  await logger.info(
    `session start source=${input.source ?? '-'} workspace=${ws.root} project=${project} server=${url ? serverOrigin(url) : '-'}`,
  );
  // Not awaited: a year-long sweep, once per session start.
  void removeIdleSets(deps.env);
  void removeIdleSessions(deps.env);
  if (root.ok) {
    const cleared = input.source === 'startup' || input.source === 'clear';
    if (cleared) await clearSession(ws.key, ws.base);
    await pruneStale(STALE_STATE_MS, ws.base);
    await logger.debug(`source=${input.source ?? '-'} ${cleared ? 'cleared own state' : 'kept state'}, pruned stale`);
  } else {
    await logger.error(`state folder not writable (${root.code}): ${ws.base}`);
  }
  if (sanitize(deps.env.BLACKDUCK_SIGMA_PATH)) {
    await logger.info('Sigma install skipped: BLACKDUCK_SIGMA_PATH is set');
  } else {
    // Not awaited: a cold install takes about 16 s.
    deps.startInstall(ws.root, input.session_id);
    await logger.info('Sigma install started in the background');
  }
  const note = await deps.sigmaNote(ws.root).catch(async (err) => {
    await logger.warn(`sigma note failed: ${errorSummary(err)}`);
    await logger.debug(`error message: ${errorMessage(err)}`);
    return null;
  });
  return {
    systemMessage: [
      SESSION_BANNER,
      root.ok ? null : stateNotWritable(ws.base, root.code),
      note,
      ws.git ? null : GIT_SCAN_OFF,
    ]
      .filter(Boolean)
      .join(' '),
  };
}

const windowId = (input: HookInput) => input.tool_use_id ?? 'none';

/** The strings a window keeps so a later Stop can tell whose it is and whether its command is still running. */
function windowMeta(input: HookInput): Record<string, string> {
  const meta: Record<string, string> = {};
  if (input.session_id) meta.session = input.session_id;
  if (input.agent_id) meta.agent = input.agent_id;
  return meta;
}

async function onBashPre(input: HookInput, deps: HookDeps, logger: Logger): Promise<HookOutput> {
  const ws = await workspace(input, deps, logger);
  await beginWindow(ws, windowId(input), windowMeta(input));
  return {};
}

// Also runs for PostToolUseFailure: a command that exits non-zero has still changed files.
async function onBashPost(input: HookInput, deps: HookDeps, logger: Logger): Promise<HookOutput> {
  const ws = await workspace(input, deps, logger);
  const task = input.tool_response?.backgroundTaskId;
  if (typeof task === 'string' && task !== '') {
    const meta: Record<string, string> = { background: task };
    if (typeof input.tool_input?.command === 'string') meta.command = input.tool_input.command;
    await markBackground(ws, windowId(input), meta);
    return {};
  }
  await endWindow(ws, windowId(input));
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
    tasks.push({
      id: t.id,
      type: typeof t.type === 'string' ? t.type : '',
      ...(typeof t.command === 'string' ? { command: t.command } : {}),
    });
  }
  return { known: true, tasks };
}

async function onEditWrite(input: HookInput, deps: HookDeps, logger: Logger): Promise<HookOutput> {
  const { tool_name: tool, tool_input: args = {}, cwd } = input;
  const ws = await workspace(input, deps, logger);
  // One INFO result per event: `<tool> <file|->: …`. The file is `-` when the event names none.
  const result = async (file: string, text: string): Promise<HookOutput> => {
    await logger.info(`${tool ?? '-'} ${file}: ${text}`);
    return {};
  };
  if (tool !== 'Edit' && tool !== 'Write') return result('-', `skipped (tool ${tool ?? '-'})`);
  if (!args.file_path) return result('-', 'skipped (no file_path)');
  const file = await real(isAbsolute(args.file_path) ? args.file_path : resolve(cwd, args.file_path));
  if (isManifestFile(file)) {
    await recordManifest(ws.key, file, ws.base);
    return result(file, 'dependency file noted');
  }
  if (!isCodeFile(file)) return result(file, 'skipped (not a code file)');

  const after = await readFile(file, 'utf8').catch(() => null);
  const response = input.tool_response ?? {};
  const original = typeof response.originalFile === 'string' ? response.originalFile : null;
  const patch = response.structuredPatch;
  const done = async (ranges: Range[], how: string) => {
    await logger.debug(`${tool} ${file}: ranges ${spans(ranges) || 'none'}`);
    return result(file, `recorded (${how})`);
  };

  if (isValidPatch(patch)) {
    const { hunks, ranges } = hunksFromPatch(patch);
    // The patch alone sets the ranges; the original only checks the record's base version.
    await recordContentChange(ws, file, original, after ?? '', { hunks, added: ranges });
    return done(ranges, 'ranges from patch');
  }
  if (Array.isArray(patch) && patch.length > 0) await logger.debug(`${tool} ${file}: patch shape not recognised`);

  const git = await usesGit(ws);
  if (git && after !== null) {
    if (original !== null && (await recordContentChange(ws, file, original, after))) {
      return result(file, 'recorded (ranges from git diff)');
    }
    const baseContent = original === null ? await recordBaseContent(ws, file) : null;
    if (baseContent !== null && (await recordContentChange(ws, file, baseContent, after))) {
      return result(file, 'recorded (ranges from git diff (record base))');
    }
  }

  let ranges: Range[];
  if (tool === 'Write') {
    ranges = rangesForWrite(args.content ?? '');
  } else {
    if (after === null) return result(file, 'skipped (cannot read)');
    ranges = rangesForEdit(after, args.new_string ?? '');
  }
  if (ranges.length === 0) return result(file, 'skipped (no changed lines)');
  await recordSearchedChange(ws, file, ranges, after);
  return done(ranges, 'ranges from content search');
}

async function onStop(input: HookInput, deps: HookDeps, logger: Logger): Promise<HookOutput> {
  const ws = await workspace(input, deps, logger);
  await logger.debug(`stop (continuation: ${input.stop_hook_active === true})`);
  const root = await checkStateRoot(ws.base);
  if (!root.ok) {
    await logger.error(`state folder not writable (${root.code}): ${ws.base}; Stop not scanned`);
    if (input.session_id) {
      const none = { scanned: 0, findings: 0, notAnalysed: 0, deferred: 0, capped: false };
      await updateTurn(
        deps.env,
        input.session_id,
        (state) => {
          const r = endStop(state, false, none);
          return { next: r.next, result: r.entries };
        },
        { logger, after: (entries) => writeEntries(logger, entries) },
      ).catch(() => {});
    }
    return { systemMessage: stopNotScanned(ws.base, root.code) };
  }
  const runSigmaBatch: HookDeps['runSigmaBatch'] = (paths, opts) => deps.runSigmaBatch(paths, { ...opts, log: logger });
  const decision = await decide(ws, { runSigmaBatch, now: deps.now }, input.cwd, runningTasks(input));
  const blocked = 'decision' in decision;
  if (input.session_id) {
    // The turn end is written under the turn lock, so it precedes the next turn's start.
    await updateTurn(
      deps.env,
      input.session_id,
      (state) => {
        const r = endStop(state, blocked, decision.summary);
        return { next: r.next, result: r.entries };
      },
      { logger, after: (entries) => writeEntries(logger, entries) },
    ).catch(() => {});
  }
  if ('decision' in decision) return { decision: 'block', reason: decision.reason };
  return decision.notes.length ? { systemMessage: decision.notes.join('\n') } : {};
}

type Handler = (input: HookInput, deps: HookDeps, logger: Logger) => Promise<HookOutput>;

function handlerFor(input: HookInput): Handler | null {
  switch (input.hook_event_name) {
    case 'SessionStart':
      return onSessionStart;
    case 'PreToolUse':
      return input.tool_name === 'Bash' ? onBashPre : null;
    case 'PostToolUse':
      return input.tool_name === 'Bash' ? onBashPost : onEditWrite;
    case 'PostToolUseFailure':
      return input.tool_name === 'Bash' ? onBashPost : null;
    case 'Stop':
      return onStop;
    default:
      return null;
  }
}

/** Runs the event's handler. A throw is logged to the event's log set, then rethrown unchanged. */
export async function dispatch(input: HookInput, deps: HookDeps): Promise<HookOutput> {
  const handler = handlerFor(input);
  if (!handler) return {};
  const { logger } = await openLog(input, deps, input.hook_event_name!);
  try {
    return await handler(input, deps, logger);
  } catch (err) {
    await logger.error(`unexpected error: ${errorSummary(err)}`);
    await logger.debug(`error message: ${errorMessage(err)}`);
    throw err;
  }
}

/** The error's free text, for DEBUG only. Never throws. */
export function errorMessage(err: unknown): string {
  try {
    return err instanceof Error ? err.message : String(err);
  } catch {
    return 'unknown';
  }
}
