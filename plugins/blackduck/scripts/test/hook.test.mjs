import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handle } from '../sast-hook.mjs';
import { listEdits, getStopCycles, scopeKey } from '../lib/state.mjs';

const issue = (over = {}) => ({
  id: 'os_cmd_injection_core_javascript',
  fingerprint: 'fp1',
  title: 'OS Command Injection',
  severity: 'critical',
  cwe: ['78'],
  file: '',
  startLine: 2,
  endLine: 2,
  message: 'Tainted data reaches an OS command.',
  remediation: 'Sanitize the input.',
  ...over,
});

function setup(content = 'line1\nline2\nline3\nline4\n') {
  const cwd = mkdtempSync(join(tmpdir(), 'bd-hook-ws-'));
  const base = mkdtempSync(join(tmpdir(), 'bd-hook-state-'));
  const file = join(cwd, 'app.js');
  writeFileSync(file, content);
  const scans = [];
  let result = { status: 'ok', issues: [] };
  const deps = {
    base,
    env: {},
    runSigma: async (f) => {
      scans.push(f);
      return typeof result === 'function' ? result(f) : result;
    },
  };
  return { cwd, base, file, deps, scans, setResult: (r) => (result = r) };
}

const post = (cwd, tool_name, tool_input) => ({ hook_event_name: 'PostToolUse', cwd, tool_name, tool_input });
const stop = (cwd, extra = {}) => ({ hook_event_name: 'Stop', cwd, ...extra });

test('PostToolUse Write records the whole file as modified', async () => {
  const t = setup();
  const out = await handle(post(t.cwd, 'Write', { file_path: t.file, content: 'a\nb\nc\n' }), t.deps);
  assert.deepEqual(out, {});
  assert.deepEqual(await listEdits(t.cwd, t.base), [{ file: t.file, ranges: [{ start: 1, end: 3 }] }]);
});

test('PostToolUse Edit records the lines of new_string found on disk', async () => {
  const t = setup();
  await handle(post(t.cwd, 'Edit', { file_path: t.file, old_string: 'x', new_string: 'line3' }), t.deps);
  assert.deepEqual(await listEdits(t.cwd, t.base), [{ file: t.file, ranges: [{ start: 3, end: 3 }] }]);
});

test('PostToolUse ignores files that are not code', async () => {
  const t = setup();
  await handle(post(t.cwd, 'Write', { file_path: join(t.cwd, 'README.md'), content: 'hi' }), t.deps);
  assert.deepEqual(await listEdits(t.cwd, t.base), []);
});

test('PostToolUse ignores tools other than Edit and Write', async () => {
  const t = setup();
  await handle(post(t.cwd, 'Bash', { command: 'ls' }), t.deps);
  assert.deepEqual(await listEdits(t.cwd, t.base), []);
});

test('SessionStart clears state on startup but keeps it on resume', async () => {
  const t = setup();
  await handle(post(t.cwd, 'Write', { file_path: t.file, content: 'a\n' }), t.deps);
  await handle({ hook_event_name: 'SessionStart', cwd: t.cwd, source: 'resume' }, t.deps);
  assert.equal((await listEdits(t.cwd, t.base)).length, 1);
  await handle({ hook_event_name: 'SessionStart', cwd: t.cwd, source: 'startup' }, t.deps);
  assert.equal((await listEdits(t.cwd, t.base)).length, 0);
});

test('SessionStart shows the protection banner for every source', async () => {
  const t = setup();
  for (const source of ['startup', 'resume', 'clear', 'compact']) {
    const out = await handle({ hook_event_name: 'SessionStart', cwd: t.cwd, source }, t.deps);
    assert.match(out.systemMessage, /^Black Duck: this session is protected/);
  }
});

test('Stop with nothing edited allows the stop without scanning', async () => {
  const t = setup();
  assert.deepEqual(await handle(stop(t.cwd), t.deps), {});
  assert.deepEqual(t.scans, []);
});

test('Stop blocks with a finding that overlaps an edited line', async () => {
  const t = setup();
  await handle(post(t.cwd, 'Edit', { file_path: t.file, new_string: 'line2' }), t.deps);
  t.setResult({ status: 'ok', issues: [issue({ startLine: 2, endLine: 2 })] });
  const out = await handle(stop(t.cwd), t.deps);
  assert.equal(out.decision, 'block');
  assert.match(out.reason, /os_cmd_injection_core_javascript/);
  assert.match(out.reason, /CWE-78/);
  assert.match(out.reason, /app\.js/);
  assert.match(out.reason, /Sanitize the input\./);
  assert.deepEqual(t.scans, [t.file]);
});

test('Stop leaves out findings on lines Claude did not change', async () => {
  const t = setup();
  await handle(post(t.cwd, 'Edit', { file_path: t.file, new_string: 'line2' }), t.deps);
  t.setResult({
    status: 'ok',
    issues: [issue({ id: 'new_one', startLine: 2, endLine: 2 }), issue({ id: 'old_one', startLine: 4, endLine: 4 })],
  });
  const out = await handle(stop(t.cwd), t.deps);
  assert.match(out.reason, /new_one/);
  assert.doesNotMatch(out.reason, /old_one/);
});

test('BLACKDUCK_SAST_SCAN_WHOLE_FILE reports findings outside the changed lines', async () => {
  const issues = [issue({ id: 'new_one', startLine: 2, endLine: 2 }), issue({ id: 'old_one', startLine: 4, endLine: 4 })];
  const t = setup();
  await handle(post(t.cwd, 'Edit', { file_path: t.file, new_string: 'line2' }), t.deps);
  t.setResult({ status: 'ok', issues });
  const out = await handle(stop(t.cwd), { ...t.deps, env: { BLACKDUCK_SAST_SCAN_WHOLE_FILE: '1' } });
  assert.match(out.reason, /new_one/);
  assert.match(out.reason, /old_one/);
  assert.match(out.reason, /outside the lines you changed/);

  const u = setup();
  await handle(post(u.cwd, 'Edit', { file_path: u.file, new_string: 'line2' }), u.deps);
  u.setResult({ status: 'ok', issues });
  const off = await handle(stop(u.cwd), { ...u.deps, env: { BLACKDUCK_SAST_SCAN_WHOLE_FILE: '0' } });
  assert.doesNotMatch(off.reason, /old_one/);
});

test('whole-file mode blocks when the only finding is pre-existing', async () => {
  const t = setup();
  await handle(post(t.cwd, 'Edit', { file_path: t.file, new_string: 'line2' }), t.deps);
  t.setResult({ status: 'ok', issues: [issue({ startLine: 4, endLine: 4 })] });
  const out = await handle(stop(t.cwd), { ...t.deps, env: { BLACKDUCK_SAST_SCAN_WHOLE_FILE: 'true' } });
  assert.equal(out.decision, 'block');
});

test('Stop allows the stop and clears state when only pre-existing issues exist', async () => {
  const t = setup();
  await handle(post(t.cwd, 'Edit', { file_path: t.file, new_string: 'line2' }), t.deps);
  t.setResult({ status: 'ok', issues: [issue({ startLine: 4, endLine: 4 })] });
  assert.deepEqual(await handle(stop(t.cwd), t.deps), {});
  assert.deepEqual(await listEdits(t.cwd, t.base), []);
});

test('Stop drops info findings by default', async () => {
  const t = setup();
  await handle(post(t.cwd, 'Edit', { file_path: t.file, new_string: 'line2' }), t.deps);
  t.setResult({ status: 'ok', issues: [issue({ severity: 'info' })] });
  assert.deepEqual(await handle(stop(t.cwd), t.deps), {});
});

test('BLACKDUCK_SAST_MIN_SEVERITY raises or lowers the floor', async () => {
  const t = setup();
  await handle(post(t.cwd, 'Edit', { file_path: t.file, new_string: 'line2' }), t.deps);
  t.setResult({ status: 'ok', issues: [issue({ severity: 'medium' })] });
  assert.deepEqual(await handle(stop(t.cwd), { ...t.deps, env: { BLACKDUCK_SAST_MIN_SEVERITY: 'high' } }), {});

  const u = setup();
  await handle(post(u.cwd, 'Edit', { file_path: u.file, new_string: 'line2' }), u.deps);
  u.setResult({ status: 'ok', issues: [issue({ severity: 'info' })] });
  const out = await handle(stop(u.cwd), { ...u.deps, env: { BLACKDUCK_SAST_MIN_SEVERITY: 'info' } });
  assert.equal(out.decision, 'block');
});

test('an unrecognised severity floor falls back to the default', async () => {
  const t = setup();
  await handle(post(t.cwd, 'Edit', { file_path: t.file, new_string: 'line2' }), t.deps);
  t.setResult({ status: 'ok', issues: [issue({ severity: 'low' })] });
  const out = await handle(stop(t.cwd), { ...t.deps, env: { BLACKDUCK_SAST_MIN_SEVERITY: 'banana' } });
  assert.equal(out.decision, 'block');
});

test('Stop keeps edits and counts a cycle when it blocks, and rescans next time', async () => {
  const t = setup();
  await handle(post(t.cwd, 'Edit', { file_path: t.file, new_string: 'line2' }), t.deps);
  t.setResult({ status: 'ok', issues: [issue()] });
  await handle(stop(t.cwd), t.deps);
  assert.equal(await getStopCycles(t.cwd, t.base), 1);
  assert.equal((await listEdits(t.cwd, t.base)).length, 1);
  t.setResult({ status: 'ok', issues: [] }); // Claude fixed it
  assert.deepEqual(await handle(stop(t.cwd), t.deps), {});
  assert.equal(t.scans.length, 2);
  assert.deepEqual(await listEdits(t.cwd, t.base), []);
  assert.equal(await getStopCycles(t.cwd, t.base), 0);
});

test('Stop gives up after 3 blocking rounds and clears state', async () => {
  const t = setup();
  await handle(post(t.cwd, 'Edit', { file_path: t.file, new_string: 'line2' }), t.deps);
  t.setResult({ status: 'ok', issues: [issue()] });
  for (let i = 0; i < 3; i++) assert.equal((await handle(stop(t.cwd), t.deps)).decision, 'block');
  const out = await handle(stop(t.cwd), t.deps);
  assert.equal(out.decision, undefined);
  assert.match(out.systemMessage, /still has|unresolved|3/i);
  assert.deepEqual(await listEdits(t.cwd, t.base), []);
  assert.equal(t.scans.length, 3);
});

test('Stop does not stop re-verifying when stop_hook_active is set', async () => {
  const t = setup();
  await handle(post(t.cwd, 'Edit', { file_path: t.file, new_string: 'line2' }), t.deps);
  t.setResult({ status: 'ok', issues: [issue()] });
  const out = await handle(stop(t.cwd, { stop_hook_active: true }), t.deps);
  assert.equal(out.decision, 'block');
});

test('Stop with sigma missing warns without blocking and clears state', async () => {
  const t = setup();
  await handle(post(t.cwd, 'Edit', { file_path: t.file, new_string: 'line2' }), t.deps);
  t.setResult({ status: 'not_found' });
  const out = await handle(stop(t.cwd), t.deps);
  assert.equal(out.decision, undefined);
  assert.match(out.systemMessage, /sigma/i);
  assert.match(out.systemMessage, /not found/i);
  assert.deepEqual(await listEdits(t.cwd, t.base), []);
});

test('Stop with a sigma error or timeout warns without blocking', async () => {
  const t = setup();
  await handle(post(t.cwd, 'Edit', { file_path: t.file, new_string: 'line2' }), t.deps);
  t.setResult({ status: 'error', detail: 'license expired' });
  const out = await handle(stop(t.cwd), t.deps);
  assert.equal(out.decision, undefined);
  assert.match(out.systemMessage, /license expired/);

  const u = setup();
  await handle(post(u.cwd, 'Edit', { file_path: u.file, new_string: 'line2' }), u.deps);
  u.setResult({ status: 'timeout' });
  assert.match((await handle(stop(u.cwd), u.deps)).systemMessage, /timed out/i);
});

test('Stop skips files that no longer exist', async () => {
  const t = setup();
  await handle(post(t.cwd, 'Edit', { file_path: t.file, new_string: 'line2' }), t.deps);
  rmSync(t.file);
  assert.deepEqual(await handle(stop(t.cwd), t.deps), {});
  assert.deepEqual(t.scans, []);
  assert.deepEqual(await listEdits(t.cwd, t.base), []);
});

test('Stop table cells cannot be broken by pipes or newlines in sigma text', async () => {
  const t = setup();
  await handle(post(t.cwd, 'Edit', { file_path: t.file, new_string: 'line2' }), t.deps);
  t.setResult({ status: 'ok', issues: [issue({ title: 'a | b\nc', message: 'x | y\nz' })] });
  const out = await handle(stop(t.cwd), t.deps);
  const row = out.reason.split('\n').find((l) => l.includes('os_cmd_injection_core_javascript'));
  assert.equal(row.split(/(?<!\\)\|/).length, 9); // 7 columns -> 9 segments around the pipes
});

test('an unknown hook event prints nothing special', async () => {
  const t = setup();
  assert.deepEqual(await handle({ hook_event_name: 'Notification', cwd: t.cwd }, t.deps), {});
});

test('two sessions in the same workspace keep separate edits and stop counters', async () => {
  const t = setup();
  const withSession = (e, s) => ({ ...e, session_id: s });
  t.setResult({ status: 'ok', issues: [issue()] });
  await handle(withSession(post(t.cwd, 'Edit', { file_path: t.file, new_string: 'line2' }), 'A'), t.deps);

  // Session B has edited nothing, so its Stop must not scan or clear A's work.
  assert.deepEqual(await handle(withSession(stop(t.cwd), 'B'), t.deps), {});
  assert.deepEqual(t.scans, []);

  const out = await handle(withSession(stop(t.cwd), 'A'), t.deps);
  assert.equal(out.decision, 'block');
  assert.deepEqual(t.scans, [t.file]);
});

test('SessionStart startup clears only its own session and prunes stale folders', async () => {
  const t = setup();
  const withSession = (e, s) => ({ ...e, session_id: s });
  await handle(withSession(post(t.cwd, 'Write', { file_path: t.file, content: 'a\n' }), 'A'), t.deps);
  await handle({ hook_event_name: 'SessionStart', cwd: t.cwd, source: 'startup', session_id: 'B' }, t.deps);
  const aKey = scopeKey(t.cwd, 'A');
  assert.equal((await listEdits(aKey, t.base)).length, 1);
});

// ---- debug logging ----
import { readFileSync as readLog, existsSync as logExists } from 'node:fs';
import { logPath } from '../lib/debug-log.mjs';

const logged = (t) => (logExists(logPath(t.base)) ? readLog(logPath(t.base), 'utf8') : '');
const debugDeps = (t) => ({ ...t.deps, env: { BLACKDUCK_SAST_DEBUG: '1' } });

test('no log is written when debugging is off', async () => {
  const t = setup();
  await handle(post(t.cwd, 'Write', { file_path: t.file, content: 'a\n' }), t.deps);
  assert.equal(logged(t), '');
});

test('debug log shows the ranges recorded by PostToolUse', async () => {
  const t = setup();
  await handle({ ...post(t.cwd, 'Edit', { file_path: t.file, new_string: 'line3' }), session_id: 'S1' }, debugDeps(t));
  const log = logged(t);
  assert.match(log, /PostToolUse/);
  assert.match(log, /session=S1/);
  assert.match(log, /Edit/);
  assert.match(log, /app\.js/);
  assert.match(log, /recorded 3-3/);
});

test('debug log explains why an edit was ignored', async () => {
  const t = setup();
  await handle(post(t.cwd, 'Write', { file_path: join(t.cwd, 'README.md'), content: 'x' }), debugDeps(t));
  assert.match(logged(t), /skipped.*not a code file/i);

  await handle(post(t.cwd, 'Bash', { command: 'ls' }), debugDeps(t));
  assert.match(logged(t), /Bash skipped.*no snapshot/i);

  await handle(post(t.cwd, 'Edit', { file_path: t.file, new_string: 'not in file' }), debugDeps(t));
  assert.match(logged(t), /skipped.*no changed lines/i);
});

test('debug log shows the Stop scan and its outcome', async () => {
  const t = setup();
  await handle(post(t.cwd, 'Edit', { file_path: t.file, new_string: 'line2' }), t.deps);
  t.setResult({
    status: 'ok',
    issues: [issue({ startLine: 2, endLine: 2 }), issue({ id: 'old', startLine: 4, endLine: 4 }), issue({ id: 'noise', severity: 'info' })],
  });
  await handle(stop(t.cwd), debugDeps(t));
  const log = logged(t);
  assert.match(log, /Stop/);
  assert.match(log, /scanning .*app\.js.*ranges 2-2/);
  assert.match(log, /3 issues/);
  assert.match(log, /1 reported/);
  assert.match(log, /decision=block/);
});

test('debug log records a clean stop, a sigma failure, and the round cap', async () => {
  const t = setup();
  assert.deepEqual(await handle(stop(t.cwd), debugDeps(t)), {});
  assert.match(logged(t), /no edits recorded/i);

  await handle(post(t.cwd, 'Edit', { file_path: t.file, new_string: 'line2' }), t.deps);
  t.setResult({ status: 'error', detail: 'license expired' });
  await handle(stop(t.cwd), debugDeps(t));
  assert.match(logged(t), /sigma error.*license expired/i);

  await handle(post(t.cwd, 'Edit', { file_path: t.file, new_string: 'line2' }), t.deps);
  t.setResult({ status: 'ok', issues: [issue()] });
  for (let i = 0; i < 3; i++) await handle(stop(t.cwd), t.deps);
  await handle(stop(t.cwd), debugDeps(t));
  assert.match(logged(t), /round cap/i);
});

test('debug log records SessionStart cleanup', async () => {
  const t = setup();
  await handle({ hook_event_name: 'SessionStart', cwd: t.cwd, source: 'startup', session_id: 'S9' }, debugDeps(t));
  assert.match(logged(t), /SessionStart/);
  assert.match(logged(t), /source=startup/);
});

// ---- outcome log (BLACKDUCK_AGENTIC_HOOK_LOG) ----
const outcomeDeps = (t) => {
  const path = join(mkdtempSync(join(tmpdir(), 'bd-outcome-')), 'out.jsonl');
  return { path, deps: { ...t.deps, env: { BLACKDUCK_AGENTIC_HOOK_LOG: path } } };
};
const outcomes = (path) =>
  logExists(path) ? readLog(path, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
const edited = (t, d, file = t.file, sid = 'S1') =>
  handle({ ...post(t.cwd, 'Edit', { file_path: file, new_string: 'line2' }), session_id: sid }, d.deps);
const stopped = (t, d, sid = 'S1') => handle({ ...stop(t.cwd), session_id: sid }, d.deps);
const present = (over = {}) => ({ status: 'ok', issues: [issue({ startLine: 2, endLine: 2, ...over })] });
const gone = { status: 'ok', issues: [] };

test('outcome log: fixed after one request is logged fixed with 1 try, and only once resolved', async () => {
  const t = setup();
  const d = outcomeDeps(t);
  await edited(t, d);
  t.setResult(present());
  assert.equal((await stopped(t, d)).decision, 'block');
  assert.deepEqual(outcomes(d.path), []);
  t.setResult(gone);
  assert.deepEqual(await stopped(t, d), {});
  const all = outcomes(d.path);
  assert.equal(all.length, 1);
  const [o] = all;
  assert.equal(o.outcome, 'fixed');
  assert.equal(o.tries, 1);
  assert.equal(o.check_id, 'os_cmd_injection_core_javascript');
  assert.equal(o.fingerprint, 'fp1');
  assert.equal(o.file, 'app.js');
  assert.equal(o.session_id, 'S1');
  assert.equal(o.workspace, t.cwd);
  assert.equal(o.severity, 'critical');
  assert.deepEqual(o.cwe, ['78']);
  assert.ok(o.first_reported_at <= o.resolved_at);
});

test('outcome log: still present after the first request, gone after the second -> fixed, 2 tries', async () => {
  const t = setup();
  const d = outcomeDeps(t);
  await edited(t, d);
  t.setResult(present());
  await stopped(t, d);
  assert.equal((await stopped(t, d)).decision, 'block'); // Claude stopped again without fixing it
  assert.deepEqual(outcomes(d.path), []);
  t.setResult(gone);
  await stopped(t, d);
  assert.deepEqual(outcomes(d.path).map((o) => [o.outcome, o.tries]), [['fixed', 2]]);
});

test('outcome log: still present after the third request -> unresolved with 3 tries', async () => {
  const t = setup();
  const d = outcomeDeps(t);
  await edited(t, d);
  t.setResult(present());
  for (let i = 0; i < 3; i++) await stopped(t, d);
  const out = await stopped(t, d); // 4th stop: checks the third attempt, then gives up
  assert.equal(out.decision, undefined);
  assert.match(out.systemMessage, /unresolved/i);
  assert.equal(t.scans.length, 4);
  assert.deepEqual(outcomes(d.path).map((o) => [o.outcome, o.tries]), [['unresolved', 3]]);
});

test('outcome log: fixed by the third attempt is credited, and the stop is allowed quietly', async () => {
  const t = setup();
  const d = outcomeDeps(t);
  await edited(t, d);
  t.setResult(present());
  for (let i = 0; i < 3; i++) await stopped(t, d);
  t.setResult(gone);
  assert.deepEqual(await stopped(t, d), {});
  assert.deepEqual(outcomes(d.path).map((o) => [o.outcome, o.tries]), [['fixed', 3]]);
});

test('outcome log: a sigma failure while an attempt is pending is unverified and not counted', async () => {
  const t = setup();
  const d = outcomeDeps(t);
  await edited(t, d);
  t.setResult(present());
  await stopped(t, d);
  t.setResult({ status: 'error', detail: 'license expired' });
  const out = await stopped(t, d);
  assert.match(out.systemMessage, /license expired/);
  assert.deepEqual(outcomes(d.path).map((o) => [o.outcome, o.tries]), [['unverified', 0]]);
});

test('outcome log: a file deleted while an attempt is pending is unverified', async () => {
  const t = setup();
  const d = outcomeDeps(t);
  await edited(t, d);
  t.setResult(present());
  await stopped(t, d);
  rmSync(t.file);
  assert.deepEqual(await stopped(t, d), {});
  assert.deepEqual(outcomes(d.path).map((o) => [o.outcome, o.tries]), [['unverified', 0]]);
});

test('outcome log: an issue that only moved is not fixed; it is unresolved when watching ends', async () => {
  const t = setup();
  const d = outcomeDeps(t);
  await edited(t, d);
  t.setResult(present());
  await stopped(t, d);
  t.setResult(present({ startLine: 4, endLine: 4 })); // same fingerprint, shifted outside the edited lines
  assert.deepEqual(await stopped(t, d), {});
  assert.deepEqual(outcomes(d.path).map((o) => [o.outcome, o.tries, o.line]), [['unresolved', 1, 4]]);
});

test('outcome log: a moved issue keeps being rescanned while other files still block, and can be fixed', async () => {
  const t = setup();
  const d = outcomeDeps(t);
  const other = join(t.cwd, 'b.js');
  writeFileSync(other, 'line1\nline2\nline3\nline4\n');
  await edited(t, d);
  await edited(t, d, other);
  const byFile = { [t.file]: [present()], [other]: [present({ fingerprint: 'fpB', id: 'other_check' })] };
  t.setResult((f) => byFile[f][0]);
  assert.equal((await stopped(t, d)).decision, 'block');
  byFile[t.file] = [present({ startLine: 4, endLine: 4 })]; // moved out of range; b.js still has its issue
  assert.equal((await stopped(t, d)).decision, 'block');
  byFile[t.file] = [gone];
  byFile[other] = [gone];
  assert.deepEqual(await stopped(t, d), {});
  const by = Object.fromEntries(outcomes(d.path).map((o) => [o.fingerprint, o]));
  assert.deepEqual([by.fp1.outcome, by.fp1.tries], ['fixed', 1]);
  assert.deepEqual([by.fpB.outcome, by.fpB.tries], ['fixed', 2]);
});

test('outcome log: two issues with the same check and range are logged separately', async () => {
  const t = setup();
  const d = outcomeDeps(t);
  await edited(t, d);
  t.setResult({ status: 'ok', issues: [issue({ fingerprint: 'fpA' }), issue({ fingerprint: 'fpB' })] });
  await stopped(t, d);
  t.setResult(gone);
  await stopped(t, d);
  assert.deepEqual(outcomes(d.path).map((o) => o.fingerprint).sort(), ['fpA', 'fpB']);
});

test('outcome log: info-level and pre-existing issues are never logged', async () => {
  const t = setup();
  const d = outcomeDeps(t);
  await edited(t, d);
  t.setResult({
    status: 'ok',
    issues: [issue({ fingerprint: 'fpI', severity: 'info' }), issue({ fingerprint: 'fpO', startLine: 4, endLine: 4 })],
  });
  assert.deepEqual(await stopped(t, d), {});
  assert.deepEqual(outcomes(d.path), []);
});

test('outcome log: two sessions in one workspace log their own outcomes', async () => {
  const t = setup();
  const d = outcomeDeps(t);
  await edited(t, d, t.file, 'A');
  await edited(t, d, t.file, 'B');
  t.setResult(present());
  await stopped(t, d, 'A');
  await stopped(t, d, 'B');
  t.setResult(gone);
  await stopped(t, d, 'A');
  await stopped(t, d, 'B');
  assert.deepEqual(outcomes(d.path).map((o) => o.session_id).sort(), ['A', 'B']);
});

test('outcome log: off, unusable, or unwritable never changes what the hook returns', async () => {
  const run = async (mk) => {
    const t = setup();
    const d = mk(t);
    await edited(t, d);
    t.setResult(present());
    const out = await stopped(t, d);
    return { out, t };
  };
  const off = await run((t) => ({ deps: t.deps }));
  const relative = await run((t) => ({ deps: { ...t.deps, env: { BLACKDUCK_AGENTIC_HOOK_LOG: 'rel/out.jsonl' } } }));
  const dir = mkdtempSync(join(tmpdir(), 'bd-outcome-dir-'));
  const unwritable = await run((t) => ({ deps: { ...t.deps, env: { BLACKDUCK_AGENTIC_HOOK_LOG: dir } } }));
  const strip = ({ out }) => out.reason.replaceAll(/\/[^ |]*bd-hook-ws-\w+/g, '<ws>');
  assert.equal(strip(relative), strip(off));
  assert.equal(strip(unwritable), strip(off));
  assert.equal(off.t.scans.length, 1);
});

test('outcome log: when off, the round cap does not rescan (behaviour unchanged)', async () => {
  const t = setup();
  await edited(t, { deps: t.deps });
  t.setResult(present());
  for (let i = 0; i < 4; i++) await stopped(t, { deps: t.deps });
  assert.equal(t.scans.length, 3);
});
