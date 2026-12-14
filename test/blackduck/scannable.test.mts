import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classify } from '../../plugins/blackduck/scripts/lib/scannable.mts';

let root: string;

before(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'scannable-')));
});

after(() => {
  rmSync(root, { recursive: true, force: true });
});

/** Writes a small code file under `root`, creating parent directories. */
function put(relPath: string, content = 'x = 1;\n') {
  const full = join(root, relPath);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, content);
  return full;
}

test('classify accepts a normal file and resolves symlinks to the real path', async () => {
  const file = put('ok/a.js');
  assert.deepEqual(await classify(file), { scannable: true, realPath: realpathSync(file) });

  const link = join(root, 'ok', 'link.js');
  symlinkSync(file, link);
  assert.deepEqual(await classify(link), { scannable: true, realPath: realpathSync(file) });
});

test('classify reports missing, dangling-symlink, unreadable, directory and empty files', async (t) => {
  assert.deepEqual(await classify(join(root, 'nope', 'missing.js')), { scannable: false, reason: 'missing' });

  const dangling = join(root, 'dangling.js');
  symlinkSync(join(root, 'gone.js'), dangling);
  assert.deepEqual(await classify(dangling), { scannable: false, reason: 'missing' });

  const dir = join(root, 'a-directory');
  mkdirSync(dir);
  assert.deepEqual(await classify(dir), { scannable: false, reason: 'unreadable' });

  assert.deepEqual(await classify(put('empty.js', '')), { scannable: false, reason: 'empty' });

  if (process.getuid?.() === 0) {
    t.diagnostic('running as root: chmod 000 file stays readable, skipping the unreadable case');
    return;
  }
  const locked = put('locked.js');
  chmodSync(locked, 0o000);
  try {
    assert.deepEqual(await classify(locked), { scannable: false, reason: 'unreadable' });
  } finally {
    chmodSync(locked, 0o644);
  }
});
