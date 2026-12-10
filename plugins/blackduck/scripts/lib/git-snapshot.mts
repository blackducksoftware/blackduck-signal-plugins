import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { delimiter, join, resolve } from 'node:path';
import { optionVar, PLUGIN_OPTIONS } from './plugin-options.mts';
import { mergeRanges, rangesForWrite } from './ranges.mts';
import { makeScratch } from './scratch.mts';
import type { FileChange, Hunk, Range } from './types.mts';

export const MAX_DIFFED_FILES = 200;

const MAX_PARALLEL_GIT = 8;
const MAX_BUFFER = 64 * 1024 * 1024;
export const WHOLE_FILE: Range = { start: 1, end: Number.MAX_SAFE_INTEGER };
const REGULAR_FILE_MODES = new Set(['100644', '100755']);
// The LFS filters would cache every changed LFS file in the real .git/lfs; other filters still run.
const LFS_OFF = [
  '-c',
  'filter.lfs.clean=',
  '-c',
  'filter.lfs.process=',
  '-c',
  'filter.lfs.smudge=',
  '-c',
  'filter.lfs.required=false',
];
const DIFF_FLAGS = ['--no-ext-diff', '--no-textconv', '--no-color'];

type GitResult = { ok: boolean; code: number | null; stdout: string; stderr: string };

let spawnSpy: ((args: string[]) => void) | null = null;

/** Test hook: `fn` sees the arguments of every git process spawned until the returned function is called. */
export function watchGit(fn: (args: string[]) => void): () => void {
  spawnSpy = fn;
  return () => {
    if (spawnSpy === fn) spawnSpy = null;
  };
}

/** Lets other modules that spawn git themselves report the process to `watchGit`. */
export function noteGitSpawn(args: string[]): void {
  spawnSpy?.(args);
}

/** `process.env` without the plugin settings: git, and any filter or hook it runs, never needs the token. */
export function gitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const { key, env: name } of PLUGIN_OPTIONS) {
    delete env[name];
    delete env[optionVar(key)];
  }
  return env;
}

// Never throws and never writes to this process's stderr: every caller decides what a failure means.
function git(args: string[], cwd: string, env?: NodeJS.ProcessEnv, maxBuffer = MAX_BUFFER): Promise<GitResult> {
  spawnSpy?.(args);
  return new Promise((done) => {
    execFile('git', args, { cwd, env: env ?? gitEnv(), encoding: 'utf8', maxBuffer }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === 'number' ? err.code : null) : 0;
      done({ ok: !err, code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
  });
}

const firstLine = (text: string) => text.trim().split('\n')[0] || 'unknown error';

// The real index and object store, resolved against cwd because --git-path may print relative paths.
async function realGitPaths(cwd: string): Promise<{ index: string; objects: string } | null> {
  const { ok, stdout } = await git(['rev-parse', '--git-path', 'index', '--git-path', 'objects'], cwd);
  const [index, objects] = stdout.split('\n');
  if (!ok || !index || !objects) return null;
  return { index: resolve(cwd, index), objects: resolve(cwd, objects) };
}

function privateEnv(store: string, realObjects: string, index?: string): NodeJS.ProcessEnv {
  const alternates = process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
  return {
    ...gitEnv(),
    ...(index ? { GIT_INDEX_FILE: index } : {}),
    GIT_OBJECT_DIRECTORY: store,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: alternates ? `${realObjects}${delimiter}${alternates}` : realObjects,
    GIT_OPTIONAL_LOCKS: '0',
    LC_ALL: 'C',
  };
}

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

/** True when `cwd` is inside a git repository. */
export const isGitWorkspace = async (cwd: string) => (await realGitPaths(cwd)) !== null;

export type SnapshotResult =
  | { tree: string; reason?: undefined }
  | { tree: null; reason: 'not-git' }
  | { tree: null; reason: 'failed'; detail: string };

/**
 * Writes a tree of cwd and below (ignored files excluded) using a private index in `indexDir`
 * and the object store `store`, with the repository's objects as alternates.
 */
export async function snapshot(
  cwd: string,
  indexDir: string,
  store: string = join(indexDir, 'objects'),
): Promise<SnapshotResult> {
  const real = await realGitPaths(cwd);
  if (!real) return { tree: null, reason: 'not-git' };
  const index = join(indexDir, 'index');
  try {
    await mkdir(store, { recursive: true });
    await mkdir(indexDir, { recursive: true });
    if (!(await exists(index)) && (await exists(real.index))) await copyFile(real.index, index);
  } catch (err) {
    return { tree: null, reason: 'failed', detail: err instanceof Error ? err.message : String(err) };
  }
  const env = privateEnv(store, real.objects, index);
  // --ignore-errors exits 1 after skipping an embedded repository with no commit, yet the tree is complete.
  const add = await git([...LFS_OFF, 'add', '-A', '--ignore-errors', '--', '.'], cwd, env);
  const tree = await git([...LFS_OFF, 'write-tree'], cwd, env);
  const id = tree.stdout.trim();
  if (tree.ok && id) return { tree: id };
  return { tree: null, reason: 'failed', detail: firstLine(tree.stderr || add.stderr) };
}

export async function discard(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true }).catch(() => {});
}

/** The git blob id of `content`, computed in-process (no repository needed). */
export function blobId(content: string): string {
  const bytes = Buffer.from(content, 'utf8');
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

/** Writes `content` as a blob into `store`, filtered like a snapshot of `file`, so ids match. Null on failure. */
export async function hashBlob(cwd: string, store: string, file: string, content: string): Promise<string | null> {
  const real = await realGitPaths(cwd);
  if (!real) return null;
  await mkdir(store, { recursive: true }).catch(() => {});
  const env = privateEnv(store, real.objects);
  const id = await new Promise<string | null>((done) => {
    spawnSpy?.([...LFS_OFF, 'hash-object', '-w', '--stdin', `--path=${file}`]);
    const child = execFile(
      'git',
      [...LFS_OFF, 'hash-object', '-w', '--stdin', `--path=${file}`],
      { cwd, env, encoding: 'utf8', maxBuffer: MAX_BUFFER },
      (err, stdout) => done(err ? null : String(stdout).trim() || null),
    );
    child.stdin?.on('error', () => {});
    child.stdin?.end(content);
  });
  return id;
}

/** True when blob `sha` is readable from `store` or the repository. */
export async function hasBlob(cwd: string, store: string, sha: string): Promise<boolean> {
  const real = await realGitPaths(cwd);
  if (!real) return false;
  return (await git(['cat-file', '-e', `${sha}^{blob}`], cwd, privateEnv(store, real.objects))).ok;
}

/** The content of blob `sha`, or null when it is not readable. */
export async function readBlob(cwd: string, store: string, sha: string): Promise<string | null> {
  const real = await realGitPaths(cwd);
  if (!real) return null;
  const blob = await git(['cat-file', 'blob', sha], cwd, privateEnv(store, real.objects));
  return blob.ok ? blob.stdout : null;
}

function parseHunks(diff: string): Hunk[] {
  const hunks: Hunk[] = [];
  for (const m of diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
    hunks.push({
      oldStart: Number(m[1]),
      oldLines: m[2] === undefined ? 1 : Number(m[2]),
      newStart: Number(m[3]),
      newLines: m[4] === undefined ? 1 : Number(m[4]),
    });
  }
  return hunks;
}

/** Zero-context hunks from blob `a` to blob `b`. Null when either is unreadable or the diff fails. */
export async function diffBlobs(cwd: string, store: string, a: string, b: string): Promise<Hunk[] | null> {
  const real = await realGitPaths(cwd);
  if (!real) return null;
  const diff = await git(['diff', '-U0', ...DIFF_FLAGS, a, b], cwd, privateEnv(store, real.objects));
  return diff.ok ? parseHunks(diff.stdout) : null;
}

/** Zero-context hunks from `before` to `after`. Needs the git binary, not a repository. Null on failure. */
export async function diffTexts(before: string, after: string, scratchRoot: string): Promise<Hunk[] | null> {
  let dir: string | null = null;
  try {
    dir = await makeScratch(scratchRoot);
    await writeFile(join(dir, 'a'), before);
    await writeFile(join(dir, 'b'), after);
    const diff = await git(['diff', '--no-index', '-U0', ...DIFF_FLAGS, '--', 'a', 'b'], dir);
    // --no-index exits 1 when the files differ.
    return diff.code === 0 || diff.code === 1 ? parseHunks(diff.stdout) : null;
  } catch {
    return null;
  } finally {
    if (dir) await discard(dir);
  }
}

type RawEntry = { status: string; oldMode: string; newMode: string; oldSha: string; newSha: string; paths: string[] };

function parseRaw(stdout: string): RawEntry[] {
  const tokens = stdout.split('\0');
  const entries: RawEntry[] = [];
  for (let i = 0; i < tokens.length; ) {
    const meta = tokens[i++]!;
    if (!meta.startsWith(':')) continue;
    const [oldMode, newMode, oldSha, newSha, status] = meta.slice(1).split(' ');
    if (!oldMode || !newMode || !oldSha || !newSha || !status) continue;
    const pathCount = status[0] === 'R' || status[0] === 'C' ? 2 : 1;
    const paths = tokens.slice(i, i + pathCount);
    i += pathCount;
    if (paths.length === pathCount && paths.every(Boolean)) {
      entries.push({ status, oldMode, newMode, oldSha, newSha, paths });
    }
  }
  return entries;
}

function kindOf(e: RawEntry): FileChange['kind'] | null {
  switch (e.status[0]) {
    case 'A':
      return 'added';
    case 'D':
      return 'deleted';
    case 'R':
      return 'renamed';
    case 'T':
      return 'modified';
    case 'M':
      return e.oldSha === e.newSha ? 'mode' : 'modified';
    default:
      return null;
  }
}

const rangesOfHunks = (hunks: Hunk[]): Range[] =>
  mergeRanges(
    hunks.filter((h) => h.newLines > 0).map((h) => ({ start: h.newStart, end: h.newStart + h.newLines - 1 })),
  );

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    for (let i = next++; i < items.length; i = next++) out[i] = await fn(items[i]!);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

export type ChangesResult = { list: FileChange[] } | { failed: string };

/**
 * Files changed between two trees in `store`, with new-side line ranges where wantRanges accepts the file.
 * `maxBuffer` (tests only) limits the per-file diff and cat-file output, not the tree listing.
 */
export async function changes(
  cwd: string,
  store: string,
  before: string,
  after: string,
  wantRanges: (file: string) => boolean,
  { maxDiffed = MAX_DIFFED_FILES, maxBuffer = MAX_BUFFER }: { maxDiffed?: number; maxBuffer?: number } = {},
): Promise<ChangesResult> {
  const real = await realGitPaths(cwd);
  if (!real) return { failed: 'not a git repository' };
  const env = privateEnv(store, real.objects);
  const raw = await git(['diff-tree', '-r', '-M', '-z', '--raw', '--relative', before, after], cwd, env);
  if (!raw.ok) return { failed: firstLine(raw.stderr) };

  const list: FileChange[] = [];
  const toRange: Array<{ change: FileChange; entry: RawEntry; whole: boolean }> = [];
  for (const entry of parseRaw(raw.stdout)) {
    const kind = kindOf(entry);
    if (!kind) continue;
    const file = resolve(cwd, entry.paths.at(-1)!);
    const change: FileChange = { kind, file, ranges: [], hunks: [], oldSha: entry.oldSha, newSha: entry.newSha };
    if (kind === 'renamed') change.oldFile = resolve(cwd, entry.paths[0]!);
    list.push(change);
    const wants = kind === 'added' || kind === 'modified' || kind === 'renamed';
    if (wants && REGULAR_FILE_MODES.has(entry.newMode) && wantRanges(file)) {
      toRange.push({ change, entry, whole: toRange.length >= maxDiffed });
    }
  }

  await mapLimit(toRange, MAX_PARALLEL_GIT, async ({ change, entry, whole }) => {
    if (whole) {
      change.ranges = [{ ...WHOLE_FILE }];
    } else if (change.kind === 'added') {
      const blob = await git(['cat-file', '-p', entry.newSha], cwd, env, maxBuffer);
      // A failed read must still give a range: the whole file is the conservative answer.
      change.ranges = blob.ok ? rangesForWrite(blob.stdout) : [{ ...WHOLE_FILE }];
      if (!blob.ok) change.diffFailed = true;
    } else if (entry.oldSha !== entry.newSha) {
      const diff = await git(['diff', '-U0', ...DIFF_FLAGS, entry.oldSha, entry.newSha], cwd, env, maxBuffer);
      if (!diff.ok) {
        change.ranges = [{ ...WHOLE_FILE }];
        change.diffFailed = true;
        return;
      }
      change.hunks = parseHunks(diff.stdout);
      if (change.hunks.length > 0) change.ranges = rangesOfHunks(change.hunks);
      else if (/^Binary files /m.test(diff.stdout)) change.ranges = [{ ...WHOLE_FILE }];
    }
  });
  return { list };
}
