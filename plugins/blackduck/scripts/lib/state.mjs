import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mergeRanges } from './ranges.mjs';

const sha = (s) => createHash('sha256').update(s).digest('hex');

const DIR_PREFIX = 'blackduck-sigma-';

// State is keyed by workspace plus Claude session, so concurrent sessions in one directory stay apart.
// Without a session id it falls back to the workspace alone.
export function scopeKey(workspace, sessionId) {
  return sessionId ? `${workspace}\u0000${sessionId}` : workspace;
}

// One file per edited file, so parallel hooks never share a file.
export function stateDir(workspace, base = tmpdir()) {
  return join(base, `${DIR_PREFIX}${sha(workspace).slice(0, 8)}`);
}

const editsDir = (workspace, base) => join(stateDir(workspace, base), 'edits');
const manifestsDir = (workspace, base) => join(stateDir(workspace, base), 'manifests');
const snapshotsDir = (workspace, base) => join(stateDir(workspace, base), 'snapshots');
const cyclesFile = (workspace, base) => join(stateDir(workspace, base), 'stop-cycles');
const trackedFile = (workspace, base) => join(stateDir(workspace, base), 'tracked.json');

async function writeAtomic(path, data) {
  const tmp = `${path}.${randomUUID()}.tmp`;
  await writeFile(tmp, data);
  await rename(tmp, path);
}

const readJson = async (path) => {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return null;
  }
};

const editPath = (workspace, file, base) => join(editsDir(workspace, base), `${sha(file).slice(0, 16)}.json`);

export async function recordEdit(workspace, file, ranges, base = tmpdir()) {
  const dir = editsDir(workspace, base);
  await mkdir(dir, { recursive: true });
  const path = editPath(workspace, file, base);
  const existing = await readJson(path);
  const merged = mergeRanges([...(existing?.ranges ?? []), ...ranges]);
  await writeAtomic(path, JSON.stringify({ file, ranges: merged }));
}

export async function removeEdit(workspace, file, base = tmpdir()) {
  await rm(editPath(workspace, file, base), { force: true });
}

export async function listEdits(workspace, base = tmpdir()) {
  let names;
  try {
    names = await readdir(editsDir(workspace, base));
  } catch {
    return [];
  }
  const edits = [];
  for (const name of names.filter((n) => n.endsWith('.json'))) {
    const edit = await readJson(join(editsDir(workspace, base), name));
    if (edit && typeof edit.file === 'string' && Array.isArray(edit.ranges)) edits.push(edit);
  }
  return edits;
}

// Dependency files Claude changed. Only the path is kept; the file itself is never scanned.
export async function recordManifest(workspace, file, base = tmpdir()) {
  await mkdir(manifestsDir(workspace, base), { recursive: true });
  const path = join(manifestsDir(workspace, base), `${sha(file).slice(0, 16)}.json`);
  await writeAtomic(path, JSON.stringify({ file }));
}

// Manifest hashes taken before a Bash command, keyed by its tool use id. Taken once, after the command.
export async function saveBashSnapshot(workspace, toolUseId, snapshot, base = tmpdir()) {
  await mkdir(snapshotsDir(workspace, base), { recursive: true });
  await writeAtomic(join(snapshotsDir(workspace, base), `${sha(toolUseId).slice(0, 16)}.json`), JSON.stringify(snapshot));
}

export async function takeBashSnapshot(workspace, toolUseId, base = tmpdir()) {
  const path = join(snapshotsDir(workspace, base), `${sha(toolUseId).slice(0, 16)}.json`);
  const snapshot = await readJson(path);
  await rm(path, { force: true });
  return snapshot && typeof snapshot === 'object' ? snapshot : null;
}

export async function clearManifests(workspace, base = tmpdir()) {
  await rm(manifestsDir(workspace, base), { recursive: true, force: true });
}

export async function listManifests(workspace, base = tmpdir()) {
  let names;
  try {
    names = await readdir(manifestsDir(workspace, base));
  } catch {
    return [];
  }
  const files = [];
  for (const name of names.filter((n) => n.endsWith('.json'))) {
    const manifest = await readJson(join(manifestsDir(workspace, base), name));
    if (typeof manifest?.file === 'string') files.push(manifest.file);
  }
  return files.sort();
}

export async function getStopCycles(workspace, base = tmpdir()) {
  const n = Number.parseInt(await readFile(cyclesFile(workspace, base), 'utf8').catch(() => '0'), 10);
  return Number.isNaN(n) ? 0 : n;
}

export async function bumpStopCycles(workspace, base = tmpdir()) {
  const next = (await getStopCycles(workspace, base)) + 1;
  await mkdir(stateDir(workspace, base), { recursive: true });
  await writeAtomic(cyclesFile(workspace, base), String(next));
  return next;
}

// Issues shown to Claude and awaiting an outcome (see tracking.mjs). Lives and dies with the session folder.
export async function loadTracked(workspace, base = tmpdir()) {
  const tracked = await readJson(trackedFile(workspace, base));
  return tracked && typeof tracked === 'object' && !Array.isArray(tracked) ? tracked : {};
}

export async function saveTracked(workspace, tracked, base = tmpdir()) {
  await mkdir(stateDir(workspace, base), { recursive: true });
  await writeAtomic(trackedFile(workspace, base), JSON.stringify(tracked));
}

export async function clearState(workspace, base = tmpdir()) {
  await rm(stateDir(workspace, base), { recursive: true, force: true });
}

const mtimeMs = (path) => stat(path).then((s) => s.mtimeMs, () => 0);

// Removes state folders untouched for maxAgeMs (abandoned by crashed or finished sessions).
export async function pruneStale(maxAgeMs, base = tmpdir()) {
  let names;
  try {
    names = await readdir(base);
  } catch {
    return;
  }
  const cutoff = Date.now() - maxAgeMs;
  for (const name of names.filter((n) => n.startsWith(DIR_PREFIX))) {
    const dir = join(base, name);
    // Recording an edit changes edits/, manifests/ or snapshots/, not the top folder, so check all of them.
    const newest = Math.max(
      await mtimeMs(dir),
      await mtimeMs(join(dir, 'edits')),
      await mtimeMs(join(dir, 'manifests')),
      await mtimeMs(join(dir, 'snapshots')),
    );
    if (newest < cutoff) await rm(dir, { recursive: true, force: true });
  }
}
