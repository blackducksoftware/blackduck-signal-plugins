import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classify, MAX_SCAN_BYTES } from '../lib/scannable.mts';

let root;

before(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'scannable-')));
});

after(() => {
  rmSync(root, { recursive: true, force: true });
});

/** Writes a small code file under `root`, creating parent directories. */
function put(relPath, content = 'x = 1;\n') {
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

test('classify reports vendored files by exact real-path segment only', async () => {
  const vendored = [put('p1/vendor/x.js'), put('p2/a/node_modules/b/x.js')];
  for (const file of vendored) {
    assert.deepEqual(await classify(file), { scannable: false, reason: 'vendored' }, file);
  }

  const linkedDir = join(root, 'p3-link');
  symlinkSync(join(root, 'p1', 'vendor'), linkedDir);
  assert.deepEqual(await classify(join(linkedDir, 'x.js')), { scannable: false, reason: 'vendored' });

  for (const rel of ['p4/Vendor/x.js', 'p5/myvendor/x.js', 'p6/third_party/x.js']) {
    const file = put(rel);
    assert.deepEqual(await classify(file), { scannable: true, realPath: realpathSync(file) }, rel);
  }
});

test('classify reports files Sigma silently skips by size and test name', async () => {
  const big = put('size/big.js');
  truncateSync(big, MAX_SCAN_BYTES);
  assert.deepEqual(await classify(big), { scannable: false, reason: 'too large' });
  truncateSync(big, MAX_SCAN_BYTES - 1);
  assert.deepEqual(await classify(big), { scannable: true, realPath: realpathSync(big) });

  for (const name of ['a.test.js', 'a_spec.ts', 'a-test.jsx', 'x.integration.test.mjs', 'h_test.go']) {
    assert.deepEqual(await classify(put(`skipped/${name}`)), { scannable: false, reason: 'test file' }, name);
  }
  for (const name of ['a.Test.js', 'test.js', 'a.test.d.ts', 'a.tests.ts', 'test_a.py', 'XTest.java']) {
    const file = put(`analysed/${name}`);
    assert.deepEqual(await classify(file), { scannable: true, realPath: realpathSync(file) }, name);
  }
});
