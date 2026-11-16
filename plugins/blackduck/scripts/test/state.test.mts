import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stateDir, recordEdit, listEdits, clearState, bumpStopCycles, getStopCycles } from '../lib/state.mts';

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
  await recordEdit('/work/a', '/work/a/x.js', [{ start: 5, end: 6 }, { start: 20, end: 20 }], b);
  assert.deepEqual(await listEdits('/work/a', b), [
    { file: '/work/a/x.js', ranges: [{ start: 3, end: 6 }, { start: 20, end: 20 }] },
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

test('clearState removes edits and resets stop cycles', async () => {
  const b = base();
  await recordEdit('/work/a', '/work/a/x.js', [{ start: 1, end: 1 }], b);
  await bumpStopCycles('/work/a', b);
  await clearState('/work/a', b);
  assert.deepEqual(await listEdits('/work/a', b), []);
  assert.equal(await getStopCycles('/work/a', b), 0);
  assert.equal(existsSync(stateDir('/work/a', b)), false);
});

test('clearState on a workspace with no state does not throw', async () => {
  await clearState('/work/never', base());
});

test('listEdits skips a corrupt state file instead of throwing', async () => {
  const { writeFileSync, mkdirSync } = await import('node:fs');
  const b = base();
  await recordEdit('/work/a', '/work/a/ok.js', [{ start: 1, end: 1 }], b);
  mkdirSync(join(stateDir('/work/a', b), 'edits'), { recursive: true });
  writeFileSync(join(stateDir('/work/a', b), 'edits', 'bad.json'), '{not json');
  assert.deepEqual((await listEdits('/work/a', b)).map((e) => e.file), ['/work/a/ok.js']);
});

import { removeEdit } from '../lib/state.mts';

test('removeEdit drops one file and keeps the others', async () => {
  const b = base();
  await recordEdit('/work/a', '/work/a/x.js', [{ start: 1, end: 1 }], b);
  await recordEdit('/work/a', '/work/a/y.js', [{ start: 2, end: 2 }], b);
  await removeEdit('/work/a', '/work/a/x.js', b);
  assert.deepEqual((await listEdits('/work/a', b)).map((e) => e.file), ['/work/a/y.js']);
});

test('removeEdit on an unknown file does not throw', async () => {
  await removeEdit('/work/a', '/work/a/never.js', base());
});

import { scopeKey, pruneStale } from '../lib/state.mts';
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

import { loadTracked, saveTracked } from '../lib/state.mts';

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

test('clearState also removes tracked issues', async () => {
  const b = base();
  // @ts-expect-error a partial record: only removal by clearState matters here
  await saveTracked('/work/a', { fp1: { tries: 1 } }, b);
  await clearState('/work/a', b);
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
  const { markWarned } = await import('../lib/state.mts');
  const b = base();
  await recordEdit('/work/a', '/work/a/x.js', [{ start: 1, end: 2 }], b);
  await markWarned('/work/a', '/work/a/x.js', 'empty', b);
  assert.deepEqual(await listEdits('/work/a', b), [{ file: '/work/a/x.js', ranges: [{ start: 1, end: 2 }], warned: 'empty' }]);
  await recordEdit('/work/a', '/work/a/x.js', [{ start: 5, end: 5 }], b);
  assert.deepEqual(await listEdits('/work/a', b), [{ file: '/work/a/x.js', ranges: [{ start: 1, end: 2 }, { start: 5, end: 5 }] }]);
  await markWarned('/work/a', '/work/a/unknown.js', 'missing', b);
  assert.equal((await listEdits('/work/a', b)).length, 1);
});

test('moveEdit merges into the new path and removes the old', async () => {
  const { moveEdit } = await import('../lib/state.mts');
  const b = base();
  await recordEdit('/work/a', '/work/a/old.js', [{ start: 3, end: 4 }], b);
  await recordEdit('/work/a', '/work/a/new.js', [{ start: 5, end: 5 }, { start: 9, end: 9 }], b);
  assert.equal(await moveEdit('/work/a', '/work/a/old.js', '/work/a/new.js', b), true);
  assert.deepEqual(await listEdits('/work/a', b), [
    { file: '/work/a/new.js', ranges: [{ start: 3, end: 5 }, { start: 9, end: 9 }] },
  ]);
});

test('moveEdit returns false and writes nothing when the old path has no record', async () => {
  const { moveEdit } = await import('../lib/state.mts');
  const b = base();
  assert.equal(await moveEdit('/work/a', '/work/a/old.js', '/work/a/new.js', b), false);
  assert.deepEqual(await listEdits('/work/a', b), []);
});
