import { test } from 'node:test';
import assert from 'node:assert/strict';
import { flush, markShown, reconcileFile, renameFile } from '../../plugins/blackduck/scripts/lib/tracking.mts';
import type { Issue, Tracked } from '../../plugins/blackduck/scripts/lib/types.mts';

const T0 = '2026-10-20T22:00:00.000Z';
const T1 = '2026-10-20T22:05:00.000Z';
const F = '/work/app/a.js';

const issue = (over: Partial<Issue> = {}): Issue => ({
  id: 'os_cmd_injection_core_javascript',
  fingerprint: 'fp1',
  title: 'OS Command Injection',
  severity: 'critical',
  cwe: ['78'],
  file: F,
  startLine: 38,
  endLine: 43,
  message: 'message',
  remediation: 'remediation',
  ...over,
});

const shown = (over: Partial<Issue> = {}, file = F): Tracked => markShown({}, [{ file, issue: issue(over) }], T0);

test('markShown starts tracking an issue as a pending attempt with zero tries', () => {
  const tracked = shown();
  assert.deepEqual(tracked.fp1, {
    file: F,
    id: 'os_cmd_injection_core_javascript',
    severity: 'critical',
    cwe: ['78'],
    line: 38,
    firstReportedAt: T0,
    tries: 0,
    pending: true,
  });
});

test('markShown on a tracked issue keeps its tries and first time, and re-arms the attempt', () => {
  const before = { fp1: { ...shown().fp1, tries: 1, pending: false } };
  const after = markShown(before, [{ file: F, issue: issue({ startLine: 41, endLine: 46 }) }], T1);
  assert.equal(after.fp1.tries, 1);
  assert.equal(after.fp1.firstReportedAt, T0);
  assert.equal(after.fp1.pending, true);
  assert.equal(after.fp1.line, 41);
});

test('markShown does not mutate its input', () => {
  const before = shown();
  const snapshot = JSON.stringify(before);
  markShown(before, [{ file: F, issue: issue({ fingerprint: 'fp2' }) }], T1);
  assert.equal(JSON.stringify(before), snapshot);
});

test('markShown tracks two issues with the same check and range separately', () => {
  const tracked = markShown(
    {},
    [
      { file: F, issue: issue({ fingerprint: 'a' }) },
      { file: F, issue: issue({ fingerprint: 'b' }) },
    ],
    T0,
  );
  assert.deepEqual(Object.keys(tracked).sort(), ['a', 'b']);
});

test('reconcileFile: asked once and now absent is fixed after 1 try', () => {
  const { tracked, outcomes } = reconcileFile(shown(), F, [], T1);
  assert.deepEqual(tracked, {});
  assert.equal(outcomes.length, 1);
  assert.deepEqual(
    {
      o: outcomes[0].outcome,
      tries: outcomes[0].tries,
      fp: outcomes[0].fingerprint,
      resolvedAt: outcomes[0].resolvedAt,
      firstReportedAt: outcomes[0].firstReportedAt,
    },
    { o: 'fixed', tries: 1, fp: 'fp1', resolvedAt: T1, firstReportedAt: T0 },
  );
});

test('reconcileFile: asked twice and now absent is fixed after 2 tries', () => {
  const first = reconcileFile(shown(), F, [issue()], T1); // still there after request 1
  assert.equal(first.tracked.fp1.tries, 1);
  assert.deepEqual(first.outcomes, []);
  const asked = markShown(first.tracked, [{ file: F, issue: issue() }], T1);
  const second = reconcileFile(asked, F, [], T1);
  assert.equal(second.outcomes[0].outcome, 'fixed');
  assert.equal(second.outcomes[0].tries, 2);
});

test('reconcileFile: a pending issue that is still present counts a try and stays open', () => {
  const { tracked, outcomes } = reconcileFile(shown(), F, [issue({ startLine: 40, endLine: 45 })], T1);
  assert.deepEqual(outcomes, []);
  assert.equal(tracked.fp1.tries, 1);
  assert.equal(tracked.fp1.pending, false);
  assert.equal(tracked.fp1.line, 40);
});

test('reconcileFile: an issue that only moved to another line is not fixed', () => {
  const { tracked, outcomes } = reconcileFile(shown(), F, [issue({ startLine: 80, endLine: 85 })], T1);
  assert.deepEqual(outcomes, []);
  assert.ok(tracked.fp1);
});

test('reconcileFile: an open issue that is not pending is left alone when still present', () => {
  const open = { fp1: { ...shown().fp1, tries: 2, pending: false } };
  const { tracked, outcomes } = reconcileFile(open, F, [issue()], T1);
  assert.deepEqual(outcomes, []);
  assert.equal(tracked.fp1.tries, 2);
});

test('reconcileFile: an open issue that is not pending is fixed, with unchanged tries, once absent', () => {
  const open = { fp1: { ...shown().fp1, tries: 2, pending: false } };
  const { tracked, outcomes } = reconcileFile(open, F, [], T1);
  assert.deepEqual(tracked, {});
  assert.equal(outcomes[0].outcome, 'fixed');
  assert.equal(outcomes[0].tries, 2);
});

test('reconcileFile only touches issues of the scanned file', () => {
  const other = markShown(shown(), [{ file: '/work/app/b.js', issue: issue({ fingerprint: 'fp2' }) }], T0);
  const { tracked, outcomes } = reconcileFile(other, F, [], T1);
  assert.deepEqual(
    outcomes.map((o) => o.fingerprint),
    ['fp1'],
  );
  assert.ok(tracked.fp2);
  assert.equal(tracked.fp2.pending, true);
});

test('reconcileFile does not mutate its input', () => {
  const before = shown();
  const snapshot = JSON.stringify(before);
  reconcileFile(before, F, [], T1);
  assert.equal(JSON.stringify(before), snapshot);
});

test('flush reports every remaining issue as unresolved with its tries and empties tracking', () => {
  const open = { fp1: { ...shown().fp1, tries: 3, pending: false } };
  const { tracked, outcomes } = flush(open, T1);
  assert.deepEqual(tracked, {});
  assert.equal(outcomes.length, 1);
  assert.deepEqual(
    { o: outcomes[0].outcome, tries: outcomes[0].tries, resolvedAt: outcomes[0].resolvedAt },
    { o: 'unresolved', tries: 3, resolvedAt: T1 },
  );
});

test('flush after a failed check reports pending attempts as unverified and others as unresolved', () => {
  const mixed = {
    fp1: { ...shown().fp1, tries: 1, pending: true },
    fp2: { ...shown({ fingerprint: 'fp2' }).fp2, tries: 2, pending: false },
  };
  const { outcomes } = flush(mixed, T1, { failed: true });
  const by = Object.fromEntries(outcomes.map((o) => [o.fingerprint, o]));
  assert.equal(by.fp1.outcome, 'unverified');
  assert.equal(by.fp1.tries, 1); // the unchecked attempt is not counted
  assert.equal(by.fp2.outcome, 'unresolved');
  assert.equal(by.fp2.tries, 2);
});

test('flush with a file flushes only that file', () => {
  const two = markShown(shown(), [{ file: '/work/app/b.js', issue: issue({ fingerprint: 'fp2' }) }], T0);
  const { tracked, outcomes } = flush(two, T1, { file: F, failed: true });
  assert.deepEqual(
    outcomes.map((o) => o.fingerprint),
    ['fp1'],
  );
  assert.deepEqual(Object.keys(tracked), ['fp2']);
});

test('flush of nothing is a no-op', () => {
  assert.deepEqual(flush({}, T1), { tracked: {}, outcomes: [] });
});

test("renameFile retargets only the renamed file's records", () => {
  const G = '/work/app/b.js';
  const before = markShown(shown(), [{ file: G, issue: issue({ fingerprint: 'fp2' }) }], T0);
  const snapshot = JSON.stringify(before);
  const after = renameFile(before, F, '/work/app/c.js');
  assert.equal(after.fp1.file, '/work/app/c.js');
  assert.equal(after.fp2.file, G);
  assert.equal(after.fp1.id, before.fp1.id);
  assert.equal(JSON.stringify(before), snapshot);
});
