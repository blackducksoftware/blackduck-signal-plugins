// @ts-check
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mergeRanges } from './ranges.mjs';

/** @typedef {import('./types.mjs').Range} Range */

/** @param {string} s */
const sha = (s) => createHash('sha256').update(s).digest('hex');

const DIR_PREFIX = 'blackduck-sigma-';

// State is keyed by workspace plus Claude session, so concurrent sessions in one directory stay apart.
// Without a session id it falls back to the workspace alone.
/**
 * @param {string} workspace
 * @param {string} [sessionId]
 * @returns {string}
 */
export function scopeKey(workspace, sessionId) {
  return sessionId ? `${workspace}\u0000${sessionId}` : workspace;
}

// One file per edited file, so parallel hooks never share a file.
/**
 * @param {string} workspace
 * @param {string} [base]
 * @returns {string}
 */
export function stateDir(workspace, base = tmpdir()) {
  return join(base, `${DIR_PREFIX}${sha(workspace).slice(0, 8)}`);
}

/** @param {string} workspace @param {string} [base] */
const editsDir = (workspace, base) => join(stateDir(workspace, base), 'edits');
/** @param {string} workspace @param {string} [base] */
const manifestsDir = (workspace, base) => join(stateDir(workspace, base), 'manifests');
/** @param {string} workspace @param {string} [base] */
const snapshotsDir = (workspace, base) => join(stateDir(workspace, base), 'snapshots');
/** @param {string} workspace @param {string} [base] */
const cyclesFile = (workspace, base) => join(stateDir(workspace, base), 'stop-cycles');
/** @param {string} workspace @param {string} [base] */
const trackedFile = (workspace, base) => join(stateDir(workspace, base), 'tracked.json');

/**
 * @param {string} path
 * @param {string} data
 */
async function writeAtomic(path, data) {
  const tmp = `${path}.${randomUUID()}.tmp`;
  await writeFile(tmp, data);
  await rename(tmp, path);
}

/**
 * @param {string} path
 * @returns {Promise<any>} Parsed file contents; unchecked, callers validate the shape.
 */
const readJson = async (path) => {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return null;
  }
};

/** @param {string} workspace @param {string} file @param {string} [base] */
const editPath = (workspace, file, base) => join(editsDir(workspace, base), `${sha(file).slice(0, 16)}.json`);

/**
 * @param {string} workspace
 * @param {string} file
 * @param {Range[]} ranges
 * @param {string} [base]
 * @returns {Promise<void>}
 */
export async function recordEdit(workspace, file, ranges, base = tmpdir()) {
  const dir = editsDir(workspace, base);
  await mkdir(dir, { recursive: true });
  const path = editPath(workspace, file, base);
  const existing = await readJson(path);
  const merged = mergeRanges([...(existing?.ranges ?? []), ...ranges]);
  await writeAtomic(path, JSON.stringify({ file, ranges: merged }));
}

/**
 * @param {string} workspace
 * @param {string} file
 * @param {string} [base]
 * @returns {Promise<void>}
 */
export async function removeEdit(workspace, file, base = tmpdir()) {
  await rm(editPath(workspace, file, base), { force: true });
}

/**
 * @param {string} workspace
 * @param {string} [base]
 * @returns {Promise<import('./types.mjs').EditRecord[]>}
 */
export async function listEdits(workspace, base = tmpdir()) {
  let names;
  try {
    names = await readdir(editsDir(workspace, base));
  } catch {
    return [];
  }
  /** @type {import('./types.mjs').EditRecord[]} */
  const edits = [];
  for (const name of names.filter((n) => n.endsWith('.json'))) {
    const edit = await readJson(join(editsDir(workspace, base), name));
    if (edit && typeof edit.file === 'string' && Array.isArray(edit.ranges)) edits.push(edit);
  }
  return edits;
}

// Marks a recorded file as already reported not analysed, so later Stops skip it until it is edited again.
/**
 * @param {string} workspace
 * @param {string} file
 * @param {import('./types.mjs').NotAnalysedReason} reason
 * @param {string} [base]
 * @returns {Promise<void>}
 */
export async function markWarned(workspace, file, reason, base = tmpdir()) {
  const path = editPath(workspace, file, base);
  const existing = await readJson(path);
  if (!existing || !Array.isArray(existing.ranges)) return;
  await writeAtomic(path, JSON.stringify({ file, ranges: existing.ranges, warned: reason }));
}

// Dependency files Claude changed. Only the path is kept; the file itself is never scanned.
/**
 * @param {string} workspace
 * @param {string} file
 * @param {string} [base]
 * @returns {Promise<void>}
 */
export async function recordManifest(workspace, file, base = tmpdir()) {
  await mkdir(manifestsDir(workspace, base), { recursive: true });
  const path = join(manifestsDir(workspace, base), `${sha(file).slice(0, 16)}.json`);
  await writeAtomic(path, JSON.stringify({ file }));
}

// Manifest hashes taken before a Bash command, keyed by its tool use id. Taken once, after the command.
/**
 * @param {string} workspace
 * @param {string} toolUseId
 * @param {Record<string, string | null>} snapshot
 * @param {string} [base]
 * @returns {Promise<void>}
 */
export async function saveBashSnapshot(workspace, toolUseId, snapshot, base = tmpdir()) {
  await mkdir(snapshotsDir(workspace, base), { recursive: true });
  await writeAtomic(join(snapshotsDir(workspace, base), `${sha(toolUseId).slice(0, 16)}.json`), JSON.stringify(snapshot));
}

/**
 * @param {string} workspace
 * @param {string} toolUseId
 * @param {string} [base]
 * @returns {Promise<Record<string, string | null> | null>}
 */
export async function takeBashSnapshot(workspace, toolUseId, base = tmpdir()) {
  const path = join(snapshotsDir(workspace, base), `${sha(toolUseId).slice(0, 16)}.json`);
  const snapshot = await readJson(path);
  await rm(path, { force: true });
  return snapshot && typeof snapshot === 'object' ? snapshot : null;
}

/** @param {string} workspace @param {string} [base] @returns {Promise<void>} */
export async function clearManifests(workspace, base = tmpdir()) {
  await rm(manifestsDir(workspace, base), { recursive: true, force: true });
}

/** @param {string} workspace @param {string} [base] @returns {Promise<string[]>} */
export async function listManifests(workspace, base = tmpdir()) {
  let names;
  try {
    names = await readdir(manifestsDir(workspace, base));
  } catch {
    return [];
  }
  /** @type {string[]} */
  const files = [];
  for (const name of names.filter((n) => n.endsWith('.json'))) {
    const manifest = await readJson(join(manifestsDir(workspace, base), name));
    if (typeof manifest?.file === 'string') files.push(manifest.file);
  }
  return files.sort();
}

/** @param {string} workspace @param {string} [base] @returns {Promise<number>} */
export async function getStopCycles(workspace, base = tmpdir()) {
  const n = Number.parseInt(await readFile(cyclesFile(workspace, base), 'utf8').catch(() => '0'), 10);
  return Number.isNaN(n) ? 0 : n;
}

/** @param {string} workspace @param {string} [base] @returns {Promise<number>} */
export async function bumpStopCycles(workspace, base = tmpdir()) {
  const next = (await getStopCycles(workspace, base)) + 1;
  await mkdir(stateDir(workspace, base), { recursive: true });
  await writeAtomic(cyclesFile(workspace, base), String(next));
  return next;
}

// Issues shown to Claude and awaiting an outcome (see tracking.mjs). Lives and dies with the session folder.
/** @param {string} workspace @param {string} [base] @returns {Promise<import('./types.mjs').Tracked>} */
export async function loadTracked(workspace, base = tmpdir()) {
  const tracked = await readJson(trackedFile(workspace, base));
  return tracked && typeof tracked === 'object' && !Array.isArray(tracked) ? tracked : {};
}

/**
 * @param {string} workspace
 * @param {import('./types.mjs').Tracked} tracked
 * @param {string} [base]
 * @returns {Promise<void>}
 */
export async function saveTracked(workspace, tracked, base = tmpdir()) {
  await mkdir(stateDir(workspace, base), { recursive: true });
  await writeAtomic(trackedFile(workspace, base), JSON.stringify(tracked));
}

/** @param {string} workspace @param {string} [base] @returns {Promise<void>} */
export async function clearState(workspace, base = tmpdir()) {
  await rm(stateDir(workspace, base), { recursive: true, force: true });
}

/** @param {string} path */
const mtimeMs = (path) => stat(path).then((s) => s.mtimeMs, () => 0);

// Removes state folders untouched for maxAgeMs (abandoned by crashed or finished sessions).
/** @param {number} maxAgeMs @param {string} [base] @returns {Promise<void>} */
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
