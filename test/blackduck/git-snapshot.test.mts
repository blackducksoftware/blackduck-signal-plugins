import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import {
  MAX_DIFFED_FILES,
  changes,
  diffTexts,
  discard,
  snapshot,
} from '../../plugins/blackduck/scripts/lib/git-snapshot.mts';
import type { FileChange } from '../../plugins/blackduck/scripts/lib/types.mts';

const temp = () => realpathSync(mkdtempSync(join(tmpdir(), 'git-snapshot-test-')));

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

function newRepo(): string {
  const dir = temp();
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'commit.gpgsign', 'false');
  return dir;
}

const write = (dir: string, name: string, content: string) => {
  mkdirSync(join(dir, name, '..'), { recursive: true });
  writeFileSync(join(dir, name), content);
};

const commitAll = (dir: string, message = 'c') => {
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', message);
};

const lines = (n: number, tag = 'line') => Array.from({ length: n }, (_, i) => `${tag} ${i + 1}\n`).join('');

const any = () => true;

// Snapshot, run the mutation, snapshot again, and list the changes.
async function around(
  cwd: string,
  mutate: () => void,
  want: (file: string) => boolean = any,
  opts?: { maxDiffed?: number; maxBuffer?: number },
): Promise<FileChange[]> {
  const workDir = join(temp(), 'work');
  try {
    const before = await snapshot(cwd, workDir);
    assert.ok(before.tree, 'before snapshot');
    mutate();
    const after = await snapshot(cwd, workDir);
    assert.ok(after.tree, 'after snapshot');
    const result = await changes(cwd, join(workDir, 'objects'), before.tree, after.tree, want, opts);
    assert.ok('list' in result, 'changes listed');
    return result.list;
  } finally {
    await discard(workDir);
  }
}

const byFile = (all: FileChange[], file: string) => all.find((c) => c.file === file);
// A change without its blob ids, for comparing the rest.
const shape = (c: FileChange | undefined) => {
  if (!c) return c;
  const { oldSha: _o, newSha: _n, ...rest } = c;
  return rest;
};

const objectFiles = (repo: string) => {
  const root = join(repo, '.git', 'objects');
  let count = 0;
  for (const d of readdirSync(root)) {
    if (d === 'info' || d === 'pack') continue;
    count += readdirSync(join(root, d)).length;
  }
  return count;
};

test('snapshot returns null outside a git repository', async () => {
  const dir = temp();
  const workDir = join(temp(), 'work');
  const child = spawnSync(
    process.execPath,
    [
      '--disable-warning=ExperimentalWarning',
      '--input-type=module',
      '-e',
      `import { snapshot } from ${JSON.stringify(new URL('../../plugins/blackduck/scripts/lib/git-snapshot.mts', import.meta.url).href)};
       const r = await snapshot(${JSON.stringify(dir)}, ${JSON.stringify(workDir)});
       console.log(JSON.stringify(r));`,
    ],
    { encoding: 'utf8', env: { ...process.env, GIT_CEILING_DIRECTORIES: join(dir, '..') } },
  );
  assert.equal(child.status, 0);
  assert.equal(child.stdout.trim(), '{"tree":null,"reason":"not-git"}');
  assert.equal(child.stderr, '');
});

test('snapshots never write to the real index or object store', async () => {
  const repo = newRepo();
  write(repo, 'a.java', lines(3));
  commitAll(repo);
  write(repo, 'a.java', lines(3, 'pre'));
  const statusBefore = git(repo, 'status', '--porcelain');
  const objectsBefore = objectFiles(repo);
  const indexBefore = git(repo, 'ls-files', '--stage');

  const all = await around(repo, () => write(repo, 'a.java', lines(4, 'new')));

  assert.equal(all.length, 1);
  assert.equal(git(repo, 'status', '--porcelain'), statusBefore);
  assert.equal(objectFiles(repo), objectsBefore);
  assert.equal(git(repo, 'ls-files', '--stage'), indexBefore);
});

test('a change present before the first snapshot is not reported', async () => {
  const repo = newRepo();
  write(repo, 'old.java', lines(3));
  write(repo, 'other.java', lines(3));
  commitAll(repo);
  write(repo, 'old.java', lines(5, 'user edit'));

  const all = await around(repo, () => write(repo, 'other.java', lines(3, 'claude')));

  assert.deepEqual(
    all.map((c) => c.file),
    [join(repo, 'other.java')],
  );
});

test('a change committed during the command is still reported', async () => {
  const repo = newRepo();
  write(repo, 'a.java', lines(5));
  commitAll(repo);

  const all = await around(repo, () => {
    write(repo, 'a.java', lines(5).replace('line 3', 'edited'));
    commitAll(repo, 'during');
  });

  assert.equal(all.length, 1);
  assert.equal(all[0]!.kind, 'modified');
  assert.deepEqual(all[0]!.ranges, [{ start: 3, end: 3 }]);
});

test('untracked files are reported and ignored files are not', async () => {
  const repo = newRepo();
  write(repo, '.gitignore', 'build/\n');
  write(repo, 'keep.txt', 'k\n');
  commitAll(repo);

  const all = await around(repo, () => {
    write(repo, 'New.java', lines(4));
    write(repo, 'build/Out.java', lines(4));
  });

  assert.deepEqual(
    all.map((c) => [c.kind, c.file, c.ranges]),
    [['added', join(repo, 'New.java'), [{ start: 1, end: 4 }]]],
  );
});

test('ranges follow the new side of each hunk', async () => {
  const repo = newRepo();
  write(repo, 'a.java', lines(20));
  commitAll(repo);

  const all = await around(repo, () => {
    const l = lines(20).split('\n');
    l[1] = 'changed 2';
    l.splice(9, 0, 'inserted A', 'inserted B');
    const withoutLine15 = l.filter((x) => x !== 'line 15');
    write(repo, 'a.java', withoutLine15.join('\n'));
  });

  const change = byFile(all, join(repo, 'a.java'))!;
  assert.deepEqual(change.ranges, [
    { start: 2, end: 2 },
    { start: 10, end: 11 },
  ]);
  assert.equal(change.hunks.length, 3);
  const deletion = change.hunks.find((h) => h.newLines === 0);
  assert.ok(deletion, 'the deletion-only hunk is kept');
  assert.equal(deletion.oldLines, 1);
});

test('renames are detected and only edited lines are ranged', async () => {
  const repo = newRepo();
  write(repo, 'Old.java', lines(10));
  write(repo, 'Other.java', lines(10, 'other'));
  commitAll(repo);

  const pure = await around(repo, () => renameSync(join(repo, 'Old.java'), join(repo, 'New.java')));
  assert.equal(pure.length, 1);
  assert.equal(pure[0]!.kind, 'renamed');
  assert.equal(pure[0]!.file, join(repo, 'New.java'));
  assert.equal(pure[0]!.oldFile, join(repo, 'Old.java'));
  assert.deepEqual(pure[0]!.ranges, []);

  const edited = await around(repo, () => {
    renameSync(join(repo, 'Other.java'), join(repo, 'Moved.java'));
    write(repo, 'Moved.java', lines(10, 'other').replace('other 4', 'edited'));
  });
  assert.equal(edited[0]!.kind, 'renamed');
  assert.deepEqual(edited[0]!.ranges, [{ start: 4, end: 4 }]);
});

test('deleted and mode-only changes carry no ranges', async () => {
  const repo = newRepo();
  write(repo, 'Gone.java', lines(3));
  write(repo, 'Run.sh', 'echo hi\n');
  commitAll(repo);

  const all = await around(repo, () => {
    rmSync(join(repo, 'Gone.java'));
    chmodSync(join(repo, 'Run.sh'), 0o755);
  });

  assert.deepEqual(shape(byFile(all, join(repo, 'Gone.java'))), {
    kind: 'deleted',
    file: join(repo, 'Gone.java'),
    ranges: [],
    hunks: [],
  });
  assert.deepEqual(shape(byFile(all, join(repo, 'Run.sh'))), {
    kind: 'mode',
    file: join(repo, 'Run.sh'),
    ranges: [],
    hunks: [],
  });
});

test('a subfolder snapshot ignores sibling folders', async () => {
  const repo = newRepo();
  write(repo, 'svc/a/A.java', lines(3));
  write(repo, 'svc/b/B.java', lines(3));
  commitAll(repo);
  const cwd = join(repo, 'svc', 'a');

  const all = await around(cwd, () => {
    write(repo, 'svc/a/A.java', lines(3, 'edit'));
    write(repo, 'svc/a/New.java', lines(2));
    write(repo, 'svc/b/B.java', lines(3, 'edit'));
  });

  assert.deepEqual(all.map((c) => c.file).sort(), [join(cwd, 'A.java'), join(cwd, 'New.java')]);
});

test('a linked worktree is snapshotted on its own', async () => {
  const repo = newRepo();
  write(repo, 'a.java', lines(3));
  write(repo, 'b.java', lines(3));
  commitAll(repo);
  const wt = join(temp(), 'wt');
  git(repo, 'worktree', 'add', '-q', '-b', 'side', wt);

  const all = await around(wt, () => {
    write(wt, 'a.java', lines(3, 'worktree edit'));
    write(repo, 'b.java', lines(3, 'main edit'));
  });

  assert.deepEqual(
    all.map((c) => c.file),
    [join(wt, 'a.java')],
  );
});

test('embedded repositories and empty repositories do not break the snapshot', async () => {
  const repo = newRepo();
  write(repo, 'a.java', lines(3));
  commitAll(repo);
  const embedded = join(repo, 'vendor', 'inner');
  mkdirSync(embedded, { recursive: true });
  git(embedded, 'init', '-q');
  write(embedded, 'Inner.java', lines(2));

  const withEmbedded = await around(repo, () => write(repo, 'a.java', lines(3, 'edit')));
  assert.ok(byFile(withEmbedded, join(repo, 'a.java')));

  const fresh = newRepo();
  const fromEmpty = await around(fresh, () => write(fresh, 'First.java', lines(2)));
  assert.deepEqual(
    fromEmpty.map((c) => [c.kind, c.file]),
    [['added', join(fresh, 'First.java')]],
  );
});

test('files past the diff cap get a whole-file range', async () => {
  const repo = newRepo();
  write(repo, 'A.java', lines(10));
  write(repo, 'B.java', lines(10));
  commitAll(repo);

  const all = await around(
    repo,
    () => {
      write(repo, 'A.java', lines(10).replace('line 2', 'edit'));
      write(repo, 'B.java', lines(10).replace('line 8', 'edit'));
    },
    any,
    { maxDiffed: 1 },
  );

  assert.deepEqual(byFile(all, join(repo, 'A.java'))!.ranges, [{ start: 2, end: 2 }]);
  const capped = byFile(all, join(repo, 'B.java'))!;
  assert.deepEqual(capped.ranges, [{ start: 1, end: Number.MAX_SAFE_INTEGER }]);
  assert.deepEqual(capped.hunks, []);
  assert.equal(MAX_DIFFED_FILES, 200);
});

test('wantRanges limits which files are diffed', async () => {
  const repo = newRepo();
  write(repo, 'notes.md', lines(3));
  write(repo, 'Target.java', lines(3));
  commitAll(repo);

  const all = await around(
    repo,
    () => {
      write(repo, 'notes.md', lines(3, 'edit'));
      symlinkSync('Target.java', join(repo, 'Link.java'));
    },
    (file) => file.endsWith('.java'),
  );

  assert.deepEqual(shape(byFile(all, join(repo, 'notes.md'))), {
    kind: 'modified',
    file: join(repo, 'notes.md'),
    ranges: [],
    hunks: [],
  });
  const link = byFile(all, join(repo, 'Link.java'))!;
  assert.equal(link.kind, 'added');
  assert.deepEqual(link.ranges, []);
});

test('the alternate object directories are joined with the platform delimiter', async () => {
  const repo = newRepo();
  write(repo, 'a.java', lines(3));
  commitAll(repo);
  const previous = process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
  const extra = join(temp(), 'objects');
  mkdirSync(extra, { recursive: true });
  process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES = extra;
  try {
    const workDir = join(temp(), 'work');
    const { tree } = await snapshot(repo, workDir);
    assert.ok(tree, 'snapshot works with a caller-provided alternates list');
    const info = join(repo, '.git', 'objects');
    const lookup = execFileSync('git', ['cat-file', '-t', tree], {
      cwd: repo,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_OBJECT_DIRECTORY: join(workDir, 'objects'),
        GIT_ALTERNATE_OBJECT_DIRECTORIES: `${info}${delimiter}${extra}`,
      },
    });
    assert.equal(lookup.trim(), 'tree');
    await discard(workDir);
  } finally {
    if (previous === undefined) delete process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
    else process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES = previous;
  }
});

test('a failed per-file diff gives a whole-file range', async () => {
  const repo = newRepo();
  write(repo, 'A.java', lines(10));
  commitAll(repo);
  const modified = await around(repo, () => write(repo, 'A.java', lines(10).replace('line 4', 'edit')), any, {
    maxBuffer: 16,
  });
  assert.deepEqual(byFile(modified, join(repo, 'A.java'))!.ranges, [{ start: 1, end: Number.MAX_SAFE_INTEGER }]);

  const added = await around(repo, () => write(repo, 'New.java', lines(10)), any, { maxBuffer: 16 });
  assert.deepEqual(byFile(added, join(repo, 'New.java'))!.ranges, [{ start: 1, end: Number.MAX_SAFE_INTEGER }]);
});

test('an LFS-filtered file is snapshotted without running the filter', async () => {
  const repo = newRepo();
  const marker = join(temp(), 'marker');
  const filter = join(temp(), 'clean.sh');
  writeFileSync(filter, `#!/bin/sh\necho ran >> ${JSON.stringify(marker)}\ncat\n`);
  chmodSync(filter, 0o755);
  write(repo, '.gitattributes', '*.bin filter=lfs\n');
  write(repo, 'a.bin', 'one\n');
  git(repo, '-c', 'filter.lfs.clean=cat', 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'c');
  git(repo, 'config', 'filter.lfs.clean', filter);
  git(repo, 'config', 'filter.lfs.required', 'true');
  const objectsBefore = objectFiles(repo);

  const all = await around(repo, () => write(repo, 'a.bin', 'two\n'));

  assert.deepEqual(
    all.map((c) => [c.kind, c.file]),
    [['modified', join(repo, 'a.bin')]],
  );
  assert.equal(existsSync(marker), false, 'the LFS clean filter did not run');
  assert.equal(objectFiles(repo), objectsBefore);
});

test('diffTexts works in, and removes, a scratch folder under its root', async () => {
  const root = temp();
  assert.deepEqual(await diffTexts('a\n', 'b\n', root), [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1 }]);
  assert.deepEqual(
    readdirSync(root).filter((n) => n.startsWith('tmp-')),
    [],
  );
});
