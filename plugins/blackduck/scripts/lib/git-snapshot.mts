import { execFile } from 'node:child_process';
import { copyFile, mkdir, rm, stat } from 'node:fs/promises';
import { delimiter, join, resolve } from 'node:path';
import { mergeRanges, rangesForWrite } from './ranges.mts';
import type { FileChange, Hunk, Range } from './types.mts';

export const MAX_DIFFED_FILES = 200;

const MAX_PARALLEL_GIT = 8;
const WHOLE_FILE: Range = { start: 1, end: Number.MAX_SAFE_INTEGER };
const REGULAR_FILE_MODES = new Set(['100644', '100755']);

type GitResult = { ok: boolean; stdout: string };

// Never throws and never writes to this process's stderr: callers treat a failed git call as "no answer".
function git(args: string[], cwd: string, env?: NodeJS.ProcessEnv): Promise<GitResult> {
  return new Promise((done) => {
    execFile(
      'git',
      args,
      { cwd, env: env ?? process.env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
      (err, stdout) => done({ ok: !err, stdout }),
    );
  });
}

// The real index and object store, resolved against cwd because --git-path may print relative paths.
async function realGitPaths(cwd: string): Promise<{ index: string; objects: string } | null> {
  const { ok, stdout } = await git(['rev-parse', '--git-path', 'index', '--git-path', 'objects'], cwd);
  const [index, objects] = stdout.split('\n');
  if (!ok || !index || !objects) return null;
  return { index: resolve(cwd, index), objects: resolve(cwd, objects) };
}

function privateEnv(workDir: string, realObjects: string): NodeJS.ProcessEnv {
  const alternates = process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
  return {
    ...process.env,
    GIT_INDEX_FILE: join(workDir, 'index'),
    GIT_OBJECT_DIRECTORY: join(workDir, 'objects'),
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

// Writes a tree of cwd and below (ignored files excluded) into a private index and object store under workDir.
export async function snapshot(cwd: string, workDir: string): Promise<string | null> {
  const real = await realGitPaths(cwd);
  if (!real) return null;
  try {
    await mkdir(join(workDir, 'objects'), { recursive: true });
    if (!(await exists(join(workDir, 'index'))) && (await exists(real.index))) {
      await copyFile(real.index, join(workDir, 'index'));
    }
  } catch {
    return null;
  }
  const env = privateEnv(workDir, real.objects);
  // --ignore-errors exits 1 after skipping an embedded repository with no commit, yet the tree is complete.
  await git(['add', '-A', '--ignore-errors', '--', '.'], cwd, env);
  const tree = await git(['write-tree'], cwd, env);
  const id = tree.stdout.trim();
  return tree.ok && id ? id : null;
}

export async function discard(workDir: string): Promise<void> {
  await rm(workDir, { recursive: true, force: true }).catch(() => {});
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

const rangesOfHunks = (hunks: Hunk[]): Range[] =>
  mergeRanges(hunks.filter((h) => h.newLines > 0).map((h) => ({ start: h.newStart, end: h.newStart + h.newLines - 1 })));

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    for (let i = next++; i < items.length; i = next++) out[i] = await fn(items[i]!);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

// Files changed between two snapshots of the same workDir, with new-side line ranges where wantRanges accepts the file.
export async function changes(
  cwd: string,
  workDir: string,
  before: string,
  after: string,
  wantRanges: (file: string) => boolean,
  { maxDiffed = MAX_DIFFED_FILES }: { maxDiffed?: number } = {},
): Promise<FileChange[]> {
  const real = await realGitPaths(cwd);
  if (!real) return [];
  const env = privateEnv(workDir, real.objects);
  const raw = await git(['diff-tree', '-r', '-M', '-z', '--raw', '--relative', before, after], cwd, env);
  if (!raw.ok) return [];

  const result: FileChange[] = [];
  const toRange: Array<{ change: FileChange; entry: RawEntry; whole: boolean }> = [];
  for (const entry of parseRaw(raw.stdout)) {
    const kind = kindOf(entry);
    if (!kind) continue;
    const file = resolve(cwd, entry.paths.at(-1)!);
    const change: FileChange = { kind, file, ranges: [], hunks: [] };
    if (kind === 'renamed') change.oldFile = resolve(cwd, entry.paths[0]!);
    result.push(change);
    const wants = kind === 'added' || kind === 'modified' || kind === 'renamed';
    if (wants && REGULAR_FILE_MODES.has(entry.newMode) && wantRanges(file)) {
      toRange.push({ change, entry, whole: toRange.length >= maxDiffed });
    }
  }

  await mapLimit(toRange, MAX_PARALLEL_GIT, async ({ change, entry, whole }) => {
    if (whole) {
      change.ranges = [{ ...WHOLE_FILE }];
    } else if (change.kind === 'added') {
      const blob = await git(['cat-file', '-p', entry.newSha], cwd, env);
      if (blob.ok) change.ranges = rangesForWrite(blob.stdout);
    } else if (entry.oldSha !== entry.newSha) {
      const diff = await git(
        ['diff', '-U0', '--no-ext-diff', '--no-textconv', '--no-color', entry.oldSha, entry.newSha],
        cwd,
        env,
      );
      if (!diff.ok) return;
      change.hunks = parseHunks(diff.stdout);
      if (change.hunks.length > 0) change.ranges = rangesOfHunks(change.hunks);
      else if (/^Binary files /m.test(diff.stdout)) change.ranges = [{ ...WHOLE_FILE }];
    }
  });
  return result;
}
