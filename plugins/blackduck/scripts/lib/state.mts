import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { blackduckHome } from './bridge.mts';
import { withLock, type LockLogger } from './lock.mts';
import { mergeRanges, shiftRanges } from './ranges.mts';
import { SCRATCH_PREFIX } from './scratch.mts';
import type {
  EditRecord,
  Env,
  Hunk,
  NotAnalysedReason,
  Range,
  Tracked,
  WindowPre,
  WorkspaceFailure,
} from './types.mts';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

const WS_PREFIX = 'ws-';
const BASH_PREFIX = 'bash-';
const PROBE_PREFIX = 'probe-';

/** Every entry the hook makes in the state root starts with one of these, and no prefix starts another. `pruneStale` removes nothing else. */
export const STATE_PREFIXES = [WS_PREFIX, BASH_PREFIX, SCRATCH_PREFIX, PROBE_PREFIX] as const;

const DIR_MODE = 0o700;

/** The hook's state root under the Black Duck home. Never the OS temp folder. */
export const stateRoot = (env: Env) => join(blackduckHome(env), 'hook', 'state');

/** State folders, and command windows, untouched for this long are abandoned. */
export const STALE_STATE_MS = 7 * 24 * 3600 * 1000;

// State is keyed by workspace plus session, so concurrent sessions in one directory stay apart.
// Without a session id it falls back to the workspace alone.
export function scopeKey(workspace: string, sessionId?: string): string {
  return sessionId ? `${workspace}\u0000${sessionId}` : workspace;
}

// One file per edited file, so parallel hooks never share a file.
export function stateDir(workspace: string, base: string): string {
  return join(base, `${WS_PREFIX}${sha(workspace).slice(0, 8)}`);
}

/** The session object store: snapshots and content blobs, kept until `pruneStale` removes the session folder. */
export const storeDir = (workspace: string, base: string) => join(stateDir(workspace, base), 'objects');

const editsDir = (workspace: string, base: string) => join(stateDir(workspace, base), 'edits');
const manifestsDir = (workspace: string, base: string) => join(stateDir(workspace, base), 'manifests');
const failuresDir = (workspace: string, base: string) => join(stateDir(workspace, base), 'failures');
const cyclesFile = (workspace: string, base: string) => join(stateDir(workspace, base), 'stop-cycles');
const trackedFile = (workspace: string, base: string) => join(stateDir(workspace, base), 'tracked.json');

async function writeAtomic(path: string, data: string): Promise<void> {
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, data);
    await rename(tmp, path);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

export type RootCheck = { ok: true } | { ok: false; code: string };

/**
 * Creates the root owner-only and writes and removes a small file in it. `chmod` re-applies the mode to an existing root.
 * Only a failed mkdir or write counts as not writable. Never throws.
 */
export async function checkStateRoot(base: string, opts: { chmod?: boolean } = {}): Promise<RootCheck> {
  const probe = join(base, `${PROBE_PREFIX}${randomUUID()}.tmp`);
  try {
    await mkdir(base, { recursive: true, mode: DIR_MODE });
    // A few bytes, not an empty file, so a full disk or exhausted quota fails the write more often.
    await writeFile(probe, 'probe');
  } catch (err) {
    await rm(probe, { force: true }).catch(() => {});
    return { ok: false, code: (err as NodeJS.ErrnoException)?.code ?? 'unknown' };
  }
  // Neither failure means the root cannot be written: pruneStale sweeps a leftover probe,
  // and a root owned by another user can still be writable.
  if (opts.chmod) await chmod(base, DIR_MODE).catch(() => {});
  await rm(probe, { force: true }).catch(() => {});
  return { ok: true };
}

// Parsed file contents; unchecked, callers validate the shape.
const readJson = async (path: string): Promise<unknown> => {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return null;
  }
};

export const editPath = (workspace: string, file: string, base: string) =>
  join(editsDir(workspace, base), `${sha(file).slice(0, 16)}.json`);

const isRecord = (r: unknown): r is EditRecord => {
  const record = r as Partial<EditRecord> | null;
  return Boolean(record && typeof record.file === 'string' && Array.isArray(record.ranges));
};

// ---- unlocked bodies: callers already hold the record's lock ----

export async function readEditUnlocked(workspace: string, file: string, base: string): Promise<EditRecord | null> {
  const record = await readJson(editPath(workspace, file, base));
  return isRecord(record) ? record : null;
}

/** Replaces the record, which also clears its `warned` mark. */
export async function writeEditUnlocked(workspace: string, record: EditRecord, base: string): Promise<void> {
  await mkdir(editsDir(workspace, base), { recursive: true, mode: DIR_MODE });
  const { file, ranges, base: blob } = record;
  await writeAtomic(
    editPath(workspace, file, base),
    JSON.stringify(blob ? { file, ranges, base: blob } : { file, ranges }),
  );
}

export async function recordEditUnlocked(
  workspace: string,
  file: string,
  ranges: Range[],
  base: string,
  blob?: string,
): Promise<void> {
  const existing = await readEditUnlocked(workspace, file, base);
  await writeEditUnlocked(
    workspace,
    { file, ranges: mergeRanges([...(existing?.ranges ?? []), ...ranges]), base: blob ?? existing?.base },
    base,
  );
}

export async function recordChangeUnlocked(
  workspace: string,
  file: string,
  hunks: Hunk[],
  added: Range[],
  base: string,
  blob?: string,
): Promise<void> {
  const existing = await readEditUnlocked(workspace, file, base);
  const earlier = existing?.ranges ?? [];
  if (earlier.length === 0 && added.length === 0) return;
  await writeEditUnlocked(
    workspace,
    { file, ranges: mergeRanges([...shiftRanges(earlier, hunks), ...added]), base: blob ?? existing?.base },
    base,
  );
}

export async function removeEditUnlocked(workspace: string, file: string, base: string): Promise<void> {
  await rm(editPath(workspace, file, base), { force: true });
}

// ---- locked wrappers ----

/** Runs `fn` holding the lock of `file`'s record. `fn` may call only unlocked bodies. */
export function lockEdit<T>(
  workspace: string,
  file: string,
  fn: () => Promise<T>,
  base: string,
  logger?: LockLogger,
): Promise<T> {
  return withLock(editPath(workspace, file, base), fn, { logger });
}

export function recordEdit(
  workspace: string,
  file: string,
  ranges: Range[],
  base: string,
  blob?: string,
  logger?: LockLogger,
): Promise<void> {
  return lockEdit(workspace, file, () => recordEditUnlocked(workspace, file, ranges, base, blob), base, logger);
}

// A change to a recorded file: earlier ranges shift through its hunks, then the lines it wrote are added.
export function recordChange(
  workspace: string,
  file: string,
  hunks: Hunk[],
  added: Range[],
  base: string,
  blob?: string,
  logger?: LockLogger,
): Promise<void> {
  return lockEdit(workspace, file, () => recordChangeUnlocked(workspace, file, hunks, added, base, blob), base, logger);
}

export function removeEdit(workspace: string, file: string, base: string, logger?: LockLogger): Promise<void> {
  return lockEdit(workspace, file, () => removeEditUnlocked(workspace, file, base), base, logger);
}

const sameRanges = (a: Range[], b: Range[]) =>
  a.length === b.length && a.every((r, i) => r.start === b[i]!.start && r.end === b[i]!.end);

/** Removes the record only if it still equals `listed` (same base and ranges). True when removed. */
export function removeIfUnchanged(
  workspace: string,
  listed: EditRecord,
  base: string,
  logger?: LockLogger,
): Promise<boolean> {
  return lockEdit(
    workspace,
    listed.file,
    async () => {
      const now = await readEditUnlocked(workspace, listed.file, base);
      if (!now || now.base !== listed.base || !sameRanges(now.ranges, listed.ranges)) return false;
      await removeEditUnlocked(workspace, listed.file, base);
      return true;
    },
    base,
    logger,
  );
}

export async function listEdits(workspace: string, base: string): Promise<EditRecord[]> {
  let names: string[];
  try {
    names = await readdir(editsDir(workspace, base));
  } catch {
    return [];
  }
  const edits: EditRecord[] = [];
  for (const name of names.filter((n) => n.endsWith('.json'))) {
    const edit = await readJson(join(editsDir(workspace, base), name));
    if (isRecord(edit)) edits.push(edit);
  }
  return edits;
}

// Marks a recorded file as already reported not analysed, so later Stops skip it until it is edited again.
export function markWarned(
  workspace: string,
  file: string,
  reason: NotAnalysedReason,
  base: string,
  logger?: LockLogger,
): Promise<void> {
  return lockEdit(
    workspace,
    file,
    async () => {
      const existing = await readEditUnlocked(workspace, file, base);
      if (!existing) return;
      await writeAtomic(editPath(workspace, file, base), JSON.stringify({ ...existing, warned: reason }));
    },
    base,
    logger,
  );
}

// A recorded file was renamed: its ranges and base move to the new path. False when `from` has no record.
export async function moveEdit(
  workspace: string,
  from: string,
  to: string,
  base: string,
  logger?: LockLogger,
): Promise<boolean> {
  // Both locks, in path order, so two moves cannot wait on each other.
  const [first, second] = [from, to].sort((a, b) =>
    editPath(workspace, a, base).localeCompare(editPath(workspace, b, base)),
  );
  return lockEdit(
    workspace,
    first!,
    () =>
      lockEdit(
        workspace,
        second!,
        async () => {
          const existing = await readEditUnlocked(workspace, from, base);
          if (!existing) return false;
          await recordEditUnlocked(workspace, to, existing.ranges, base, existing.base);
          await removeEditUnlocked(workspace, from, base);
          return true;
        },
        base,
        logger,
      ),
    base,
    logger,
  );
}

// ---- dependency files ----

const manifestPath = (workspace: string, file: string, base: string) =>
  join(manifestsDir(workspace, base), `${sha(file).slice(0, 16)}.json`);

// Dependency files changed. Only the path is kept; the file itself is never scanned.
export async function recordManifest(workspace: string, file: string, base: string): Promise<void> {
  await mkdir(manifestsDir(workspace, base), { recursive: true, mode: DIR_MODE });
  await writeAtomic(manifestPath(workspace, file, base), JSON.stringify({ file }));
}

export async function listManifests(workspace: string, base: string): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(manifestsDir(workspace, base));
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const name of names.filter((n) => n.endsWith('.json'))) {
    const manifest = (await readJson(join(manifestsDir(workspace, base), name))) as { file?: unknown } | null;
    if (typeof manifest?.file === 'string') files.push(manifest.file);
  }
  return files.sort();
}

/** Removes the named entries only; an entry added since they were listed stays. */
export async function removeManifests(workspace: string, files: string[], base: string): Promise<void> {
  for (const file of files) await rm(manifestPath(workspace, file, base), { force: true });
}

// ---- workspace failures ----

export async function recordFailure(workspace: string, failure: WorkspaceFailure, base: string): Promise<void> {
  await mkdir(failuresDir(workspace, base), { recursive: true, mode: DIR_MODE });
  const { root, detail } = failure;
  await writeAtomic(
    join(failuresDir(workspace, base), `${sha(failure.name).slice(0, 16)}.json`),
    JSON.stringify({ root, detail }),
  );
}

export async function listFailures(workspace: string, base: string): Promise<WorkspaceFailure[]> {
  let names: string[];
  try {
    names = await readdir(failuresDir(workspace, base));
  } catch {
    return [];
  }
  const failures: WorkspaceFailure[] = [];
  for (const name of names.filter((n) => n.endsWith('.json')).sort()) {
    const f = (await readJson(join(failuresDir(workspace, base), name))) as { detail?: unknown; root?: unknown } | null;
    if (typeof f?.detail === 'string') failures.push({ name, root: String(f.root ?? ''), detail: f.detail });
  }
  return failures;
}

/** Removes the listed failure files by their `name`. */
export async function removeFailures(workspace: string, failures: WorkspaceFailure[], base: string): Promise<void> {
  for (const { name } of failures) await rm(join(failuresDir(workspace, base), name), { force: true });
}

// ---- command windows ----

// One folder per command window, keyed by session and window id only, so a `cd` inside the command does not lose it.
// It holds the before-state and the window's private git index.
export function bashDir(sessionId: string | undefined, windowId: string, base: string): string {
  return join(base, `${BASH_PREFIX}${sha(`${sessionId ?? 'none'}\u0000${windowId}`).slice(0, 16)}`);
}

export async function saveBashPre(dir: string, pre: WindowPre): Promise<void> {
  await mkdir(dir, { recursive: true, mode: DIR_MODE });
  await writeAtomic(join(dir, 'pre.json'), JSON.stringify(pre));
}

const validPre = (value: unknown): value is WindowPre => {
  const pre = value as Partial<WindowPre> | null;
  return typeof pre?.root === 'string' && (pre.tree === null || typeof pre.tree === 'string');
};

// Null when absent or malformed. The folder is left for the caller to discard.
export async function takeBashPre(dir: string): Promise<WindowPre | null> {
  const pre = await readJson(join(dir, 'pre.json'));
  return validPre(pre) ? pre : null;
}

// A window is consumed by whoever renames its pre.json away while holding the window's lock.
const preLock = (dir: string) => join(dir, 'pre.json');

/** Consumes the window: the one caller that gets it records it. Null for everyone else. */
export async function claimBashPre(dir: string, logger?: LockLogger): Promise<WindowPre | null> {
  // No lock without a window: locking would recreate a folder another process just discarded.
  if (!(await takeBashPre(dir))) return null;
  return withLock(
    preLock(dir),
    async () => {
      const pre = await takeBashPre(dir);
      if (!pre) return null;
      await rename(join(dir, 'pre.json'), join(dir, 'pre.taken.json'));
      return pre;
    },
    { logger },
  );
}

/** A locked read-modify-write of a window's pre.json. `fn` returns the new state, or null to leave it. True when written. */
export async function updateBashPre(
  dir: string,
  fn: (pre: WindowPre) => Promise<WindowPre | null>,
  logger?: LockLogger,
): Promise<boolean> {
  if (!(await takeBashPre(dir))) return false;
  return withLock(
    preLock(dir),
    async () => {
      const pre = await takeBashPre(dir);
      const next = pre ? await fn(pre) : null;
      if (!next) return false;
      await writeAtomic(join(dir, 'pre.json'), JSON.stringify(next));
      return true;
    },
    { logger },
  );
}

/** Every command window on disk, with the age of its before-state. Windows of any session and root. */
export async function listWindows(base: string): Promise<Array<{ dir: string; pre: WindowPre; ageMs: number }>> {
  let names: string[];
  try {
    names = await readdir(base);
  } catch {
    return [];
  }
  const windows = [];
  for (const name of names.filter((n) => n.startsWith(BASH_PREFIX)).sort()) {
    const dir = join(base, name);
    const pre = await takeBashPre(dir);
    if (pre) windows.push({ dir, pre, ageMs: Date.now() - (await mtimeMs(join(dir, 'pre.json'))) });
  }
  return windows;
}

// ---- stop cycles and tracked issues ----

export async function getStopCycles(workspace: string, base: string): Promise<number> {
  const n = Number.parseInt(await readFile(cyclesFile(workspace, base), 'utf8').catch(() => '0'), 10);
  return Number.isNaN(n) ? 0 : n;
}

export function bumpStopCycles(workspace: string, base: string, logger?: LockLogger): Promise<number> {
  return withLock(
    cyclesFile(workspace, base),
    async () => {
      const next = (await getStopCycles(workspace, base)) + 1;
      await mkdir(stateDir(workspace, base), { recursive: true, mode: DIR_MODE });
      await writeAtomic(cyclesFile(workspace, base), String(next));
      return next;
    },
    { logger },
  );
}

export function resetStopCycles(workspace: string, base: string, logger?: LockLogger): Promise<void> {
  return withLock(cyclesFile(workspace, base), () => rm(cyclesFile(workspace, base), { force: true }), { logger });
}

// Issues shown to Claude and awaiting an outcome (see tracking.mts). Lives and dies with the session folder.
export async function loadTracked(workspace: string, base: string): Promise<Tracked> {
  const tracked = await readJson(trackedFile(workspace, base));
  return tracked && typeof tracked === 'object' && !Array.isArray(tracked) ? (tracked as Tracked) : {};
}

export async function saveTracked(workspace: string, tracked: Tracked, base: string): Promise<void> {
  await mkdir(stateDir(workspace, base), { recursive: true, mode: DIR_MODE });
  await writeAtomic(trackedFile(workspace, base), JSON.stringify(tracked));
}

/** A locked load-modify-save of the tracked issues. */
export function updateTracked(
  workspace: string,
  fn: (tracked: Tracked) => Tracked,
  base: string,
  logger?: LockLogger,
): Promise<Tracked> {
  return withLock(
    trackedFile(workspace, base),
    async () => {
      const next = fn(await loadTracked(workspace, base));
      await saveTracked(workspace, next, base);
      return next;
    },
    { logger },
  );
}

/** A new session: drops records, failures, dependency notes, tracked issues and the counter; keeps the object store. */
export async function clearSession(workspace: string, base: string): Promise<void> {
  for (const path of [editsDir(workspace, base), manifestsDir(workspace, base), failuresDir(workspace, base)]) {
    await rm(path, { recursive: true, force: true });
  }
  await rm(trackedFile(workspace, base), { force: true });
  await rm(cyclesFile(workspace, base), { force: true });
}

const mtimeMs = (path: string) =>
  stat(path).then(
    (s) => s.mtimeMs,
    () => 0,
  );

// Removes the hook's own entries (by STATE_PREFIXES) untouched for maxAgeMs: abandoned by crashed or finished sessions. Anything else in the root is kept.
export async function pruneStale(maxAgeMs: number, base: string): Promise<void> {
  let names: string[];
  try {
    names = await readdir(base);
  } catch {
    return;
  }
  const cutoff = Date.now() - maxAgeMs;
  for (const name of names.filter((n) => STATE_PREFIXES.some((p) => n.startsWith(p)))) {
    const dir = join(base, name);
    // Recording changes a subfolder, not the top folder, so check them too.
    const newest = Math.max(
      await mtimeMs(dir),
      await mtimeMs(join(dir, 'edits')),
      await mtimeMs(join(dir, 'manifests')),
      await mtimeMs(join(dir, 'objects')),
    );
    if (newest < cutoff) await rm(dir, { recursive: true, force: true });
  }
}
