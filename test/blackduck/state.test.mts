import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs, { chmodSync, mkdirSync, mkdtempSync, existsSync, readdirSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { captureLogger } from './helpers/capture-logger.mts';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import {
  stateDir,
  storeDir,
  recordEdit,
  listEdits,
  clearSession,
  bumpStopCycles,
  getStopCycles,
  stateRoot,
  checkStateRoot,
  writeEditUnlocked,
  STATE_PREFIXES,
  listWindows,
} from '../../plugins/blackduck/scripts/lib/state.mts';

const base = () => mkdtempSync(join(tmpdir(), 'bd-state-test-'));

test('stateDir is stable per workspace and differs between workspaces', () => {
  const b = base();
  assert.equal(stateDir('/work/a', b), stateDir('/work/a', b));
  assert.notEqual(stateDir('/work/a', b), stateDir('/work/b', b));
});

test('listEdits is empty before anything is recorded', async () => {
  assert.deepEqual(await listEdits('/work/a', base()), []);
});

test('recordEdit then listEdits returns the file with its ranges', async () => {
  const b = base();
  await recordEdit('/work/a', '/work/a/x.js', [{ start: 3, end: 4 }], b);
  assert.deepEqual(await listEdits('/work/a', b), [{ file: '/work/a/x.js', ranges: [{ start: 3, end: 4 }] }]);
});

test('recordEdit merges ranges for the same file', async () => {
  const b = base();
  await recordEdit('/work/a', '/work/a/x.js', [{ start: 3, end: 4 }], b);
  await recordEdit(
    '/work/a',
    '/work/a/x.js',
    [
      { start: 5, end: 6 },
      { start: 20, end: 20 },
    ],
    b,
  );
  assert.deepEqual(await listEdits('/work/a', b), [
    {
      file: '/work/a/x.js',
      ranges: [
        { start: 3, end: 6 },
        { start: 20, end: 20 },
      ],
    },
  ]);
});

test('recordEdit keeps different files separate', async () => {
  const b = base();
  await recordEdit('/work/a', '/work/a/x.js', [{ start: 1, end: 1 }], b);
  await recordEdit('/work/a', '/work/a/y.js', [{ start: 2, end: 2 }], b);
  const files = (await listEdits('/work/a', b)).map((e) => e.file).sort();
  assert.deepEqual(files, ['/work/a/x.js', '/work/a/y.js']);
});

test('concurrent recordEdit calls for different files lose nothing', async () => {
  const b = base();
  await Promise.all(
    Array.from({ length: 20 }, (_, i) => recordEdit('/work/a', `/work/a/f${i}.js`, [{ start: 1, end: 1 }], b)),
  );
  assert.equal((await listEdits('/work/a', b)).length, 20);
});

test('state for another workspace is not visible', async () => {
  const b = base();
  await recordEdit('/work/a', '/work/a/x.js', [{ start: 1, end: 1 }], b);
  assert.deepEqual(await listEdits('/work/b', b), []);
});

test('stop cycles start at 0 and count up', async () => {
  const b = base();
  assert.equal(await getStopCycles('/work/a', b), 0);
  assert.equal(await bumpStopCycles('/work/a', b), 1);
  assert.equal(await bumpStopCycles('/work/a', b), 2);
  assert.equal(await getStopCycles('/work/a', b), 2);
});

test('clearSession removes edits and resets stop cycles but keeps the object store', async () => {
  const { mkdirSync } = await import('node:fs');
  const b = base();
  await recordEdit('/work/a', '/work/a/x.js', [{ start: 1, end: 1 }], b);
  await bumpStopCycles('/work/a', b);
  mkdirSync(storeDir('/work/a', b), { recursive: true });
  await clearSession('/work/a', b);
  assert.deepEqual(await listEdits('/work/a', b), []);
  assert.equal(await getStopCycles('/work/a', b), 0);
  assert.equal(existsSync(storeDir('/work/a', b)), true);
});

test('clearSession on a workspace with no state does not throw', async () => {
  await clearSession('/work/never', base());
});

test('listEdits skips a corrupt state file instead of throwing', async () => {
  const { writeFileSync, mkdirSync } = await import('node:fs');
  const b = base();
  await recordEdit('/work/a', '/work/a/ok.js', [{ start: 1, end: 1 }], b);
  mkdirSync(join(stateDir('/work/a', b), 'edits'), { recursive: true });
  writeFileSync(join(stateDir('/work/a', b), 'edits', 'bad.json'), '{not json');
  assert.deepEqual(
    (await listEdits('/work/a', b)).map((e) => e.file),
    ['/work/a/ok.js'],
  );
});

import { removeEdit } from '../../plugins/blackduck/scripts/lib/state.mts';

test('removeEdit drops one file and keeps the others', async () => {
  const b = base();
  await recordEdit('/work/a', '/work/a/x.js', [{ start: 1, end: 1 }], b);
  await recordEdit('/work/a', '/work/a/y.js', [{ start: 2, end: 2 }], b);
  await removeEdit('/work/a', '/work/a/x.js', b);
  assert.deepEqual(
    (await listEdits('/work/a', b)).map((e) => e.file),
    ['/work/a/y.js'],
  );
});

test('removeEdit on an unknown file does not throw', async () => {
  await removeEdit('/work/a', '/work/a/never.js', base());
});

import { scopeKey, pruneStale } from '../../plugins/blackduck/scripts/lib/state.mts';
import { utimesSync } from 'node:fs';

test('scopeKey differs per session in the same workspace', () => {
  assert.notEqual(scopeKey('/work/a', 's1'), scopeKey('/work/a', 's2'));
  assert.notEqual(scopeKey('/work/a', 's1'), scopeKey('/work/b', 's1'));
});

test('scopeKey falls back to the workspace when there is no session id', () => {
  assert.equal(scopeKey('/work/a', undefined), '/work/a');
  assert.equal(scopeKey('/work/a', ''), '/work/a');
});

test('state recorded under one session key is invisible to another', async () => {
  const b = base();
  await recordEdit(scopeKey('/work/a', 's1'), '/work/a/x.js', [{ start: 1, end: 1 }], b);
  assert.deepEqual(await listEdits(scopeKey('/work/a', 's2'), b), []);
  assert.equal((await listEdits(scopeKey('/work/a', 's1'), b)).length, 1);
});

test('pruneStale removes old state folders and keeps recent ones', async () => {
  const b = base();
  await recordEdit('old', '/w/x.js', [{ start: 1, end: 1 }], b);
  await recordEdit('fresh', '/w/y.js', [{ start: 1, end: 1 }], b);
  const past = new Date(Date.now() - 3 * 24 * 3600 * 1000);
  utimesSync(join(stateDir('old', b), 'edits'), past, past);
  utimesSync(stateDir('old', b), past, past);
  await pruneStale(24 * 3600 * 1000, b);
  assert.equal(existsSync(stateDir('old', b)), false);
  assert.equal(existsSync(stateDir('fresh', b)), true);
});

test('pruneStale keeps a folder whose top level is old but was edited recently', async () => {
  const b = base();
  await recordEdit('busy', '/w/x.js', [{ start: 1, end: 1 }], b);
  const past = new Date(Date.now() - 3 * 24 * 3600 * 1000);
  utimesSync(stateDir('busy', b), past, past); // edits/ stays fresh
  await pruneStale(24 * 3600 * 1000, b);
  assert.equal(existsSync(stateDir('busy', b)), true);
});

test('pruneStale ignores unrelated folders in the base directory', async () => {
  const { mkdirSync } = await import('node:fs');
  const b = base();
  mkdirSync(join(b, 'something-else'));
  const past = new Date(Date.now() - 3 * 24 * 3600 * 1000);
  utimesSync(join(b, 'something-else'), past, past);
  await pruneStale(1000, b);
  assert.equal(existsSync(join(b, 'something-else')), true);
});

import { loadTracked, saveTracked } from '../../plugins/blackduck/scripts/lib/state.mts';

test('loadTracked is empty before anything is saved', async () => {
  assert.deepEqual(await loadTracked('/work/a', base()), {});
});

test('saveTracked then loadTracked round-trips', async () => {
  const b = base();
  const tracked = { fp1: { file: '/w/x.js', tries: 1, pending: true } };
  // @ts-expect-error a partial record: the round trip does not depend on the full shape
  await saveTracked('/work/a', tracked, b);
  assert.deepEqual(await loadTracked('/work/a', b), tracked);
});

test('tracked issues are isolated per scope key', async () => {
  const b = base();
  // @ts-expect-error a partial record: only the scope key matters here
  await saveTracked(scopeKey('/work/a', 's1'), { fp1: { tries: 1 } }, b);
  assert.deepEqual(await loadTracked(scopeKey('/work/a', 's2'), b), {});
});

test('clearSession also removes tracked issues', async () => {
  const b = base();
  // @ts-expect-error a partial record: only removal by clearSession matters here
  await saveTracked('/work/a', { fp1: { tries: 1 } }, b);
  await clearSession('/work/a', b);
  assert.deepEqual(await loadTracked('/work/a', b), {});
});

test('loadTracked returns empty for a corrupt file instead of throwing', async () => {
  const { writeFileSync, mkdirSync } = await import('node:fs');
  const b = base();
  mkdirSync(stateDir('/work/a', b), { recursive: true });
  writeFileSync(join(stateDir('/work/a', b), 'tracked.json'), '{oops');
  assert.deepEqual(await loadTracked('/work/a', b), {});
});

test('markWarned marks an edit and a new recordEdit clears it', async () => {
  const { markWarned } = await import('../../plugins/blackduck/scripts/lib/state.mts');
  const b = base();
  await recordEdit('/work/a', '/work/a/x.js', [{ start: 1, end: 2 }], b);
  await markWarned('/work/a', '/work/a/x.js', 'empty', b);
  assert.deepEqual(await listEdits('/work/a', b), [
    { file: '/work/a/x.js', ranges: [{ start: 1, end: 2 }], warned: 'empty' },
  ]);
  await recordEdit('/work/a', '/work/a/x.js', [{ start: 5, end: 5 }], b);
  assert.deepEqual(await listEdits('/work/a', b), [
    {
      file: '/work/a/x.js',
      ranges: [
        { start: 1, end: 2 },
        { start: 5, end: 5 },
      ],
    },
  ]);
  await markWarned('/work/a', '/work/a/unknown.js', 'missing', b);
  assert.equal((await listEdits('/work/a', b)).length, 1);
});

test('moveEdit merges into the new path and removes the old', async () => {
  const { moveEdit } = await import('../../plugins/blackduck/scripts/lib/state.mts');
  const b = base();
  await recordEdit('/work/a', '/work/a/old.js', [{ start: 3, end: 4 }], b);
  await recordEdit(
    '/work/a',
    '/work/a/new.js',
    [
      { start: 5, end: 5 },
      { start: 9, end: 9 },
    ],
    b,
  );
  assert.equal(await moveEdit('/work/a', '/work/a/old.js', '/work/a/new.js', b), true);
  assert.deepEqual(await listEdits('/work/a', b), [
    {
      file: '/work/a/new.js',
      ranges: [
        { start: 3, end: 5 },
        { start: 9, end: 9 },
      ],
    },
  ]);
});

test('moveEdit returns false and writes nothing when the old path has no record', async () => {
  const { moveEdit } = await import('../../plugins/blackduck/scripts/lib/state.mts');
  const b = base();
  assert.equal(await moveEdit('/work/a', '/work/a/old.js', '/work/a/new.js', b), false);
  assert.deepEqual(await listEdits('/work/a', b), []);
});

// ---- locks ----
import { spawn } from 'node:child_process';
import { statSync, writeFileSync as writeText, mkdirSync as makeDir } from 'node:fs';
import { withLock } from '../../plugins/blackduck/scripts/lib/lock.mts';
import {
  editPath,
  moveEdit as moveRecord,
  recordChange,
  updateTracked,
} from '../../plugins/blackduck/scripts/lib/state.mts';

const stateModule = new URL('../../plugins/blackduck/scripts/lib/state.mts', import.meta.url).href;

// Runs `body` in a separate Node process with `state` bound to the state module.
const child = (body: string) =>
  new Promise<void>((done, fail) => {
    const p = spawn(
      process.execPath,
      [
        '--disable-warning=ExperimentalWarning',
        '--input-type=module',
        '-e',
        `const state = await import(${JSON.stringify(stateModule)}); ${body}`,
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    );
    let err = '';
    p.stderr.on('data', (d) => (err += d));
    p.on('exit', (code) => (code === 0 ? done() : fail(new Error(`child exited ${code}: ${err}`))));
  });

test('parallel recording keeps every range', async () => {
  const b = base();
  const file = '/work/a/x.js';
  await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      child(
        `await state.recordChange('/work/a', ${JSON.stringify(file)}, [], [{ start: ${i * 2 + 1}, end: ${i * 2 + 1} }], ${JSON.stringify(b)});`,
      ),
    ),
  );
  const [record] = await listEdits('/work/a', b);
  assert.equal(record!.ranges.length, 20);

  for (let round = 0; round < 5; round++) {
    const m = base();
    await recordEdit('/work/a', '/work/a/from.js', [{ start: 1, end: 1 }], m);
    await Promise.all([
      child(`await state.moveEdit('/work/a', '/work/a/from.js', '/work/a/to.js', ${JSON.stringify(m)});`),
      child(`await state.recordEdit('/work/a', '/work/a/from.js', [{ start: 9, end: 9 }], ${JSON.stringify(m)});`),
    ]);
    const kept = (await listEdits('/work/a', m)).flatMap((e) => e.ranges.map((r) => r.start)).sort((x, y) => x - y);
    assert.deepEqual(kept, [1, 9], `round ${round}: no range lost`);
  }

  const t = base();
  await Promise.all([
    child(`await state.updateTracked('/work/a', (t) => ({ ...t, one: { file: 'x' } }), ${JSON.stringify(t)});`),
    child(`await state.updateTracked('/work/a', (t) => ({ ...t, two: { file: 'y' } }), ${JSON.stringify(t)});`),
  ]);
  assert.deepEqual(Object.keys(await loadTracked('/work/a', t)).sort(), ['one', 'two']);
});

test('a stale lock is taken over and a held lock times out', async () => {
  const b = base();
  const logger = captureLogger();
  const path = editPath('/work/a', '/work/a/x.js', b);
  makeDir(join(path, '..'), { recursive: true });
  writeText(`${path}.lock`, '');
  const old = new Date(Date.now() - 11_000);
  utimesSync(`${path}.lock`, old, old);
  await recordChange('/work/a', '/work/a/x.js', [], [{ start: 1, end: 1 }], b, undefined, logger);
  assert.equal((await listEdits('/work/a', b)).length, 1);
  assert.equal(existsSync(`${path}.lock`), false);
  assert.ok(logger.entries.some((e) => e.level === 'DEBUG' && e.msg === `stale lock taken over on ${path}`));

  writeText(`${path}.lock`, '');
  const started = Date.now();
  await withLock(path, async () => {}, { timeoutMs: 200, logger });
  assert.ok(Date.now() - started >= 200);
  assert.ok(
    logger.entries.some(
      (e) => e.level === 'WARN' && new RegExp(`^lock timeout on ${path} after \\d+ ms; ran unlocked$`).test(e.msg),
    ),
  );
  assert.ok(statSync(`${path}.lock`), 'a lock it did not take is left in place');

  // moveEdit holds both locks and calls only unlocked bodies, so it never waits on itself.
  const m = base();
  const quiet = captureLogger();
  await recordEdit('/work/a', '/work/a/from.js', [{ start: 3, end: 3 }], m);
  const t0 = Date.now();
  await moveRecord('/work/a', '/work/a/from.js', '/work/a/to.js', m, quiet);
  assert.ok(Date.now() - t0 < 1000, `moveEdit took ${Date.now() - t0} ms`);
  assert.deepEqual(
    (await listEdits('/work/a', m)).map((e) => e.file),
    ['/work/a/to.js'],
  );
  assert.deepEqual(quiet.messages('WARN'), [], 'no contention, no WARN');
});

test('state: a lock fault in a state function is logged at WARN', async () => {
  const m = base();
  await recordEdit('/work/a', '/work/a/from.js', [{ start: 3, end: 3 }], m);
  // A live holder that refreshes the lock's mtime, so it is never taken over as stale, for longer than the default wait.
  const lock = `${editPath('/work/a', '/work/a/to.js', m)}.lock`;
  makeDir(join(lock, '..'), { recursive: true });
  const holder = spawn(
    process.execPath,
    [
      '-e',
      `const fs=require('fs');const l=${JSON.stringify(lock)};fs.writeFileSync(l,'');const t=setInterval(()=>{const n=new Date();fs.utimesSync(l,n,n)},500);setTimeout(()=>{clearInterval(t);fs.rmSync(l,{force:true})},7000)`,
    ],
    { stdio: 'ignore' },
  );
  try {
    await new Promise((r) => setTimeout(r, 300));
    const logger = captureLogger();
    await moveRecord('/work/a', '/work/a/from.js', '/work/a/to.js', m, logger);
    assert.deepEqual(
      (await listEdits('/work/a', m)).map((e) => e.file),
      ['/work/a/to.js'],
      'it ran unlocked and completed',
    );
    const warns = logger.messages('WARN');
    assert.equal(warns.length, 1);
    assert.ok(warns[0]!.startsWith(`lock timeout on ${lock.slice(0, -'.lock'.length)} after `), warns[0]);
    assert.match(warns[0]!, / after \d+ ms; ran unlocked$/);
  } finally {
    holder.kill();
  }
});

test('state: a lock that cannot be created is logged at WARN with the error code', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bd-lock-ro-'));
  writeFileSync(join(dir, 'locked'), ''); // a file where the lock's folder should be: fails as root too
  const path = join(dir, 'locked', 'record.json');
  const logger = captureLogger();
  assert.equal(await withLock(path, async () => 'ran', { logger }), 'ran');
  assert.deepEqual(logger.messages('WARN'), [`lock unavailable on ${path} (ENOTDIR); ran unlocked`]);
});

test('lock: a stale lock that cannot be removed is waited on like a held one, then the work runs unlocked', async (t) => {
  const old = new Date(Date.now() - 15_000);
  const timeoutWarn = (path: string) => new RegExp(`^lock timeout on ${path} after \\d+ ms; ran unlocked$`);
  const unremovable = async (path: string, lock: string) => {
    const logger = captureLogger();
    let runs = 0;
    const started = Date.now();
    assert.equal(
      await withLock(
        path,
        async () => {
          runs += 1;
          return 'ran';
        },
        { timeoutMs: 300, logger },
      ),
      'ran',
    );
    assert.ok(Date.now() - started < 300 + 1000, `${Date.now() - started} ms`);
    assert.equal(runs, 1);
    assert.equal(logger.messages('WARN').length, 1);
    assert.match(logger.messages('WARN')[0]!, timeoutWarn(path));
    assert.ok(!logger.messages('DEBUG').some((m) => m.startsWith('stale lock taken over')));
    assert.ok(existsSync(lock), 'the lock is left in place');
  };

  if (process.getuid?.() !== 0) {
    const dir = join(base(), 'locked');
    makeDir(dir);
    const path = join(dir, 'record.json');
    writeText(`${path}.lock`, '');
    utimesSync(`${path}.lock`, old, old);
    chmodSync(dir, 0o500);
    try {
      await unremovable(path, `${path}.lock`);
    } finally {
      chmodSync(dir, 0o700);
    }
  }

  const asDir = join(base(), 'record.json');
  makeDir(`${asDir}.lock`);
  utimesSync(`${asDir}.lock`, old, old);
  await unremovable(asDir, `${asDir}.lock`);
  assert.ok(statSync(`${asDir}.lock`).isDirectory());

  await t.test('a state function waits out its default timeout and records the edit', { timeout: 10_000 }, async () => {
    const b = base();
    const path = editPath('/work/a', '/work/a/x.js', b);
    makeDir(`${path}.lock`, { recursive: true });
    utimesSync(`${path}.lock`, old, old);
    const logger = captureLogger();
    await recordEdit('/work/a', '/work/a/x.js', [{ start: 1, end: 1 }], b, undefined, logger);
    assert.deepEqual(await listEdits('/work/a', b), [{ file: '/work/a/x.js', ranges: [{ start: 1, end: 1 }] }]);
    assert.match(logger.messages('WARN').join('\n'), timeoutWarn(path));
  });

  // A stale lock that can be removed is still taken over, and the work runs locked.
  const removable = join(base(), 'record.json');
  writeText(`${removable}.lock`, '');
  utimesSync(`${removable}.lock`, old, old);
  const logger = captureLogger();
  let lockedDuring = false;
  await withLock(
    removable,
    async () => {
      lockedDuring = existsSync(`${removable}.lock`);
    },
    {
      timeoutMs: 300,
      logger,
    },
  );
  assert.ok(lockedDuring, 'the lock exists while the work runs');
  assert.equal(existsSync(`${removable}.lock`), false);
  assert.ok(logger.messages('DEBUG').includes(`stale lock taken over on ${removable}`));
});

test('updateTracked is a locked load-modify-save', async () => {
  const b = base();
  await updateTracked('/work/a', () => ({ fp: { file: 'f' } }) as never, b);
  assert.deepEqual(Object.keys(await loadTracked('/work/a', b)), ['fp']);
});

test('stateRoot resolves under the Black Duck home', () => {
  assert.equal(stateRoot({ BLACKDUCK_HOME: '/h' }), join('/h', 'hook', 'state'));
  const fallback = join(homedir(), '.blackduck', 'hook', 'state');
  for (const v of [undefined, '', '  ', `\${user_config.blackduck_home}`])
    assert.equal(stateRoot({ BLACKDUCK_HOME: v }), fallback, String(v));
});

test('pruneStale removes old entries of each kind and nothing else', async () => {
  const b = base();
  const past = new Date(Date.now() - 3 * 24 * 3600 * 1000);
  const folders = ['ws-0123abcd', 'bash-0123456789abcdef', 'tmp-AbC123'];
  const probe = 'probe-0b1c2d3e.tmp';
  const make = (name: string, old: boolean) => {
    if (name.endsWith('.tmp') || name.endsWith('.txt')) writeFileSync(join(b, name), 'x');
    else mkdirSync(join(b, name));
    if (old) utimesSync(join(b, name), past, past);
  };
  for (const name of [...folders, probe]) make(name, true);
  const recent = [...folders, probe].map((n) => n.replace(/^(\w+-)/, '$1new-'));
  for (const name of recent) make(name, false);
  const unrelated = ['other', 'notes.txt', 'blackduck-sigma-0123abcd'];
  for (const name of unrelated) make(name, true);

  await pruneStale(24 * 3600 * 1000, b);
  assert.deepEqual(readdirSync(b).sort(), [...recent, ...unrelated].sort());

  const samples = [...folders, probe];
  for (const sample of samples) assert.equal(STATE_PREFIXES.filter((p) => sample.startsWith(p)).length, 1, sample);
  for (const p of STATE_PREFIXES)
    for (const q of STATE_PREFIXES) if (p !== q) assert.ok(!p.startsWith(q), `${p} starts with ${q}`);

  const w = base();
  for (const name of ['bash-0123456789abcdef', 'ws-0123abcd', 'tmp-AbC123']) {
    mkdirSync(join(w, name));
    writeFileSync(join(w, name, 'pre.json'), JSON.stringify({ root: '/r', tree: null }));
  }
  const windows = await listWindows(w);
  assert.deepEqual(
    windows.map((win) => basename(win.dir)),
    ['bash-0123456789abcdef'],
  );
});

test('checkStateRoot reports whether the root can be written', async () => {
  const parent = base();
  const root = join(parent, 'state');
  assert.deepEqual(await checkStateRoot(root), { ok: true });
  assert.ok(existsSync(root));
  if (process.platform !== 'win32') assert.equal(statSync(root).mode & 0o077, 0);
  assert.deepEqual(readdirSync(root), []);

  const blocked = join(parent, 'blocked');
  writeFileSync(blocked, 'a file');
  const failed = await checkStateRoot(blocked);
  assert.equal(failed.ok, false);
  assert.ok(!failed.ok && failed.code.length > 0);

  const calls: string[] = [];
  const reject = (name: string) => async () => {
    calls.push(name);
    throw Object.assign(new Error(name), { code: 'EACCES' });
  };
  const rmMock = mock.method(fs.promises, 'rm', reject('rm'));
  const chmodMock = mock.method(fs.promises, 'chmod', reject('chmod'));
  syncBuiltinESMExports();
  try {
    assert.deepEqual(await checkStateRoot(root, { chmod: true }), { ok: true });
  } finally {
    rmMock.mock.restore();
    chmodMock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(calls.sort(), ['chmod', 'rm']);
  const [probe] = readdirSync(root);
  assert.ok(probe!.startsWith('probe-'));
  assert.ok(statSync(join(root, probe!)).size > 0);
});

test('a failed state write leaves no temporary file', async () => {
  const b = base();
  const record = (file: string) => ({ file, ranges: [{ start: 1, end: 2 }] });
  await writeEditUnlocked('/work/a', record('/work/a/kept.js'), b);
  mkdirSync(editPath('/work/a', '/work/a/x.js', b), { recursive: true });
  await assert.rejects(writeEditUnlocked('/work/a', record('/work/a/x.js'), b));
  const dir = join(stateDir('/work/a', b), 'edits');
  assert.deepEqual(
    readdirSync(dir).filter((n) => n.endsWith('.tmp')),
    [],
  );
  assert.deepEqual(await listEdits('/work/a', b), [record('/work/a/kept.js')]);
});
