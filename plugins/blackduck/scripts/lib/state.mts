import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mergeRanges, shiftRanges } from './ranges.mts';
import type { BashPre, EditRecord, Hunk, NotAnalysedReason, Range, Tracked } from './types.mts';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

const DIR_PREFIX = 'blackduck-sigma-';

// State is keyed by workspace plus Claude session, so concurrent sessions in one directory stay apart.
// Without a session id it falls back to the workspace alone.
export function scopeKey(workspace: string, sessionId?: string): string {
  return sessionId ? `${workspace}\u0000${sessionId}` : workspace;
}

// One file per edited file, so parallel hooks never share a file.
export function stateDir(workspace: string, base: string = tmpdir()): string {
  return join(base, `${DIR_PREFIX}${sha(workspace).slice(0, 8)}`);
}

const editsDir = (workspace: string, base?: string) => join(stateDir(workspace, base), 'edits');
const manifestsDir = (workspace: string, base?: string) => join(stateDir(workspace, base), 'manifests');
const cyclesFile = (workspace: string, base?: string) => join(stateDir(workspace, base), 'stop-cycles');
const trackedFile = (workspace: string, base?: string) => join(stateDir(workspace, base), 'tracked.json');

async function writeAtomic(path: string, data: string): Promise<void> {
  const tmp = `${path}.${randomUUID()}.tmp`;
  await writeFile(tmp, data);
  await rename(tmp, path);
}

// Parsed file contents; unchecked, callers validate the shape.
const readJson = async (path: string): Promise<any> => {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return null;
  }
};

const editPath = (workspace: string, file: string, base?: string) =>
  join(editsDir(workspace, base), `${sha(file).slice(0, 16)}.json`);

// Replaces the record, which also clears its `warned` mark.
async function writeEdit(workspace: string, file: string, ranges: Range[], base?: string): Promise<void> {
  await mkdir(editsDir(workspace, base), { recursive: true });
  await writeAtomic(editPath(workspace, file, base), JSON.stringify({ file, ranges }));
}

export async function recordEdit(
  workspace: string,
  file: string,
  ranges: Range[],
  base: string = tmpdir(),
): Promise<void> {
  const existing = await readJson(editPath(workspace, file, base));
  await writeEdit(workspace, file, mergeRanges([...(existing?.ranges ?? []), ...ranges]), base);
}

// A change to a recorded file: earlier ranges shift through its hunks, then the lines it wrote are added.
export async function recordChange(
  workspace: string,
  file: string,
  hunks: Hunk[],
  added: Range[],
  base: string = tmpdir(),
): Promise<void> {
  const existing = await readJson(editPath(workspace, file, base));
  const earlier: Range[] = Array.isArray(existing?.ranges) ? existing.ranges : [];
  if (earlier.length === 0 && added.length === 0) return;
  await writeEdit(workspace, file, mergeRanges([...shiftRanges(earlier, hunks), ...added]), base);
}

export async function removeEdit(workspace: string, file: string, base: string = tmpdir()): Promise<void> {
  await rm(editPath(workspace, file, base), { force: true });
}

export async function listEdits(workspace: string, base: string = tmpdir()): Promise<EditRecord[]> {
  let names;
  try {
    names = await readdir(editsDir(workspace, base));
  } catch {
    return [];
  }
  const edits: EditRecord[] = [];
  for (const name of names.filter((n) => n.endsWith('.json'))) {
    const edit = await readJson(join(editsDir(workspace, base), name));
    if (edit && typeof edit.file === 'string' && Array.isArray(edit.ranges)) edits.push(edit);
  }
  return edits;
}

// Marks a recorded file as already reported not analysed, so later Stops skip it until it is edited again.
export async function markWarned(
  workspace: string,
  file: string,
  reason: NotAnalysedReason,
  base: string = tmpdir(),
): Promise<void> {
  const path = editPath(workspace, file, base);
  const existing = await readJson(path);
  if (!existing || !Array.isArray(existing.ranges)) return;
  await writeAtomic(path, JSON.stringify({ file, ranges: existing.ranges, warned: reason }));
}

// Dependency files Claude changed. Only the path is kept; the file itself is never scanned.
export async function recordManifest(workspace: string, file: string, base: string = tmpdir()): Promise<void> {
  await mkdir(manifestsDir(workspace, base), { recursive: true });
  const path = join(manifestsDir(workspace, base), `${sha(file).slice(0, 16)}.json`);
  await writeAtomic(path, JSON.stringify({ file }));
}

// One folder per Bash command, keyed by session and tool use id only, so a `cd` inside the command does not lose it.
// It holds the before-state and the command's private git index and objects.
export function bashDir(sessionId: string | undefined, toolUseId: string, base: string = tmpdir()): string {
  return join(base, `${DIR_PREFIX}bash-${sha(`${sessionId ?? 'none'}\u0000${toolUseId}`).slice(0, 16)}`);
}

export async function saveBashPre(dir: string, pre: BashPre): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeAtomic(join(dir, 'pre.json'), JSON.stringify(pre));
}

// Null when absent or malformed. The folder is left for the caller to discard.
export async function takeBashPre(dir: string): Promise<BashPre | null> {
  const pre = await readJson(join(dir, 'pre.json'));
  return typeof pre?.cwd === 'string' && (pre.tree === null || typeof pre.tree === 'string') ? pre : null;
}

// A recorded file was renamed: its ranges move to the new path. False when `from` has no record.
export async function moveEdit(
  workspace: string,
  from: string,
  to: string,
  base: string = tmpdir(),
): Promise<boolean> {
  const existing = await readJson(editPath(workspace, from, base));
  if (!existing || !Array.isArray(existing.ranges)) return false;
  await recordEdit(workspace, to, existing.ranges, base);
  await removeEdit(workspace, from, base);
  return true;
}

export async function clearManifests(workspace: string, base: string = tmpdir()): Promise<void> {
  await rm(manifestsDir(workspace, base), { recursive: true, force: true });
}

export async function listManifests(workspace: string, base: string = tmpdir()): Promise<string[]> {
  let names;
  try {
    names = await readdir(manifestsDir(workspace, base));
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const name of names.filter((n) => n.endsWith('.json'))) {
    const manifest = await readJson(join(manifestsDir(workspace, base), name));
    if (typeof manifest?.file === 'string') files.push(manifest.file);
  }
  return files.sort();
}

export async function getStopCycles(workspace: string, base: string = tmpdir()): Promise<number> {
  const n = Number.parseInt(await readFile(cyclesFile(workspace, base), 'utf8').catch(() => '0'), 10);
  return Number.isNaN(n) ? 0 : n;
}

export async function bumpStopCycles(workspace: string, base: string = tmpdir()): Promise<number> {
  const next = (await getStopCycles(workspace, base)) + 1;
  await mkdir(stateDir(workspace, base), { recursive: true });
  await writeAtomic(cyclesFile(workspace, base), String(next));
  return next;
}

// Issues shown to Claude and awaiting an outcome (see tracking.mts). Lives and dies with the session folder.
export async function loadTracked(workspace: string, base: string = tmpdir()): Promise<Tracked> {
  const tracked = await readJson(trackedFile(workspace, base));
  return tracked && typeof tracked === 'object' && !Array.isArray(tracked) ? tracked : {};
}

export async function saveTracked(workspace: string, tracked: Tracked, base: string = tmpdir()): Promise<void> {
  await mkdir(stateDir(workspace, base), { recursive: true });
  await writeAtomic(trackedFile(workspace, base), JSON.stringify(tracked));
}

export async function clearState(workspace: string, base: string = tmpdir()): Promise<void> {
  await rm(stateDir(workspace, base), { recursive: true, force: true });
}

const mtimeMs = (path: string) => stat(path).then((s) => s.mtimeMs, () => 0);

// Removes state folders untouched for maxAgeMs (abandoned by crashed or finished sessions).
export async function pruneStale(maxAgeMs: number, base: string = tmpdir()): Promise<void> {
  let names;
  try {
    names = await readdir(base);
  } catch {
    return;
  }
  const cutoff = Date.now() - maxAgeMs;
  for (const name of names.filter((n) => n.startsWith(DIR_PREFIX))) {
    const dir = join(base, name);
    // Recording an edit changes edits/ or manifests/, not the top folder, so check all of them.
    const newest = Math.max(
      await mtimeMs(dir),
      await mtimeMs(join(dir, 'edits')),
      await mtimeMs(join(dir, 'manifests')),
    );
    if (newest < cutoff) await rm(dir, { recursive: true, force: true });
  }
}
