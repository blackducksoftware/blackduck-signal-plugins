import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { isManifestFile } from './manifests.mts';

const run = promisify(execFile);
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'target', 'vendor']);
const MAX_WALK_DEPTH = 6;

// Tracked and untracked files that git does not ignore, across the whole repository.
async function gitFiles(cwd: string): Promise<string[]> {
  const { stdout: top } = await run('git', ['-C', cwd, 'rev-parse', '--show-toplevel']);
  const root = top.trim();
  const { stdout } = await run('git', ['-C', root, 'ls-files', '-co', '--exclude-standard', '-z'], {
    maxBuffer: 64 * 1024 * 1024,
  });
  return stdout.split('\0').filter(Boolean).map((f) => join(root, f));
}

// Outside a git repository: walk the tree, skipping dependency and build folders.
async function walk(dir: string, depth = 0): Promise<string[]> {
  if (depth > MAX_WALK_DEPTH) return [];
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const files: string[] = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) files.push(...(await walk(path, depth + 1)));
    } else if (entry.isFile()) {
      files.push(path);
    }
  }
  return files;
}

const listFiles = (cwd: string) => gitFiles(cwd).catch(() => walk(cwd));

// A missing or unreadable file hashes to null, so creating or deleting one counts as a change.
const hash = (path: string) =>
  readFile(path).then((bytes) => createHash('sha256').update(bytes).digest('hex'), () => null);

// Maps each manifest path under cwd to a hash of its contents.
export async function snapshotManifests(cwd: string): Promise<Record<string, string | null>> {
  const manifests = (await listFiles(cwd)).filter(isManifestFile);
  const entries = await Promise.all(manifests.map(async (path) => [path, await hash(path)] as const));
  return Object.fromEntries(entries);
}

// Paths whose contents were created, changed, or deleted between two snapshots.
export function changedManifests(before: Record<string, string | null>, after: Record<string, string | null>): string[] {
  const paths = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...paths].filter((path) => before[path] !== after[path]).sort();
}
