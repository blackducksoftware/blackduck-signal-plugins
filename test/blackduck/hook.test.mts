import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { handle } from '../../plugins/blackduck/scripts/sast-hook.mts';
import { platformSuffix } from '../../plugins/blackduck/scripts/lib/bridge.mts';
import { installSigma } from '../../plugins/blackduck/scripts/lib/sigma-install.mts';
import { fakeBridge } from './fake-bridge.mts';
import { logEnv, readLogs } from './helpers/log-env.mts';
import { listEdits as listRecords, getStopCycles, scopeKey } from '../../plugins/blackduck/scripts/lib/state.mts';

// Records without their base version, which these tests do not compare.
const listEdits = async (key: string, base: string) =>
  (await listRecords(key, base)).map(({ base: _, ...rest }) => rest);
import type { HookInput, HookOutput, PatchHunk } from '../../plugins/blackduck/scripts/lib/claude-code.mts';
import type { HookDeps, Issue, ScanResult } from '../../plugins/blackduck/scripts/lib/types.mts';

type SigmaOpts = Parameters<HookDeps['runSigmaBatch']>[1];
type Batch = (paths: string[], opts?: SigmaOpts) => ScanResult | Promise<ScanResult>;
type PerFile = (path: string) => ScanResult;
type Harness = {
  cwd: string;
  base: string;
  /** The temp Black Duck home the hook logs to. */
  home: string;
  file: string;
  deps: Partial<HookDeps>;
  scans: string[];
  calls: Array<{ paths: string[]; opts?: SigmaOpts }>;
  setResult: (r: ScanResult | PerFile) => ScanResult | PerFile;
  setBatch: (fn: Batch) => Batch;
};

const issue = (over: Partial<Issue> = {}): Issue => ({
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

// The stub stands in for one batch Sigma call. An object result applies to the whole call (issues
// without a file go to the first path); a function result is asked once per path, and the first
// non-ok answer fails the whole call. setBatch(fn(paths, opts)) takes over the call entirely.
function setup(content = 'line1\nline2\nline3\nline4\n'): Harness {
  // Real paths, so recorded paths equal the real paths Sigma reports (macOS tmpdir is a symlink).
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'bd-hook-ws-')));
  const base = mkdtempSync(join(tmpdir(), 'bd-hook-state-'));
  const file = join(cwd, 'app.js');
  writeFileSync(file, content);
  const scans: string[] = [];
  const calls: Harness['calls'] = [];
  let result: ScanResult | PerFile = { status: 'ok', issues: [] };
  let batch: Batch | null = null;
  const { env, home } = logEnv();
  const deps: Partial<HookDeps> = {
    base,
    env,
    startInstall: () => {},
    sigmaNote: async () => null,
    runSigmaBatch: async (paths, opts) => {
      calls.push({ paths, opts });
      scans.push(...paths);
      if (batch) return batch(paths, opts);
      if (typeof result === 'function') {
        const issues: Issue[] = [];
        for (const p of paths) {
          const r = result(p);
          if (r.status !== 'ok') return r;
          issues.push(...r.issues.map((i) => ({ ...i, file: p })));
        }
        return { status: 'ok', issues };
      }
      if (result.status !== 'ok') return result;
      return { status: 'ok', issues: result.issues.map((i) => (i.file ? i : { ...i, file: paths[0] })) };
    },
  };
  return { cwd, base, home, file, deps, scans, calls, setResult: (r) => (result = r), setBatch: (fn) => (batch = fn) };
}

// Writes a file on disk and records it through PostToolUse Write (every line counts as changed).
const written = async (t: Harness, rel: string, content = 'line1\nline2\nline3\nline4\n', deps = t.deps) => {
  const file = join(t.cwd, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
  await handle(
    { hook_event_name: 'PostToolUse', cwd: t.cwd, tool_name: 'Write', tool_input: { file_path: file, content } },
    deps,
  );
  return file;
};

// Real tool inputs carry fields HookInput does not list (old_string, command), so the parameter is open.
const post = (
  cwd: string,
  tool_name: string,
  tool_input: HookInput['tool_input'] & Record<string, unknown>,
): HookInput => ({
  hook_event_name: 'PostToolUse',
  cwd,
  tool_name,
  tool_input,
});
const stop = (cwd: string, extra: Partial<HookInput> & Record<string, unknown> = {}): HookInput => ({
  hook_event_name: 'Stop',
  cwd,
  ...extra,
});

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
    assert.match(out.systemMessage!, /^Black Duck: this session's changes are scanned/);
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
  assert.match(out.reason!, /os_cmd_injection_core_javascript/);
  assert.match(out.reason!, /CWE-78/);
  assert.match(out.reason!, /app\.js/);
  assert.match(out.reason!, /Sanitize the input\./);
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
  assert.match(out.reason!, /new_one/);
  assert.doesNotMatch(out.reason!, /old_one/);
});

test('BLACKDUCK_SAST_SCAN_WHOLE_FILE reports findings outside the changed lines', async () => {
  const issues = [
    issue({ id: 'new_one', startLine: 2, endLine: 2 }),
    issue({ id: 'old_one', startLine: 4, endLine: 4 }),
  ];
  const t = setup();
  await handle(post(t.cwd, 'Edit', { file_path: t.file, new_string: 'line2' }), t.deps);
  t.setResult({ status: 'ok', issues });
  const out = await handle(stop(t.cwd), { ...t.deps, env: { ...t.deps.env, BLACKDUCK_SAST_SCAN_WHOLE_FILE: '1' } });
  assert.match(out.reason!, /new_one/);
  assert.match(out.reason!, /old_one/);
  assert.match(out.reason!, /outside the lines you changed/);

  const u = setup();
  await handle(post(u.cwd, 'Edit', { file_path: u.file, new_string: 'line2' }), u.deps);
  u.setResult({ status: 'ok', issues });
  const off = await handle(stop(u.cwd), { ...u.deps, env: { ...u.deps.env, BLACKDUCK_SAST_SCAN_WHOLE_FILE: '0' } });
  assert.doesNotMatch(off.reason!, /old_one/);
});

test('whole-file mode blocks when the only finding is pre-existing', async () => {
  const t = setup();
  await handle(post(t.cwd, 'Edit', { file_path: t.file, new_string: 'line2' }), t.deps);
  t.setResult({ status: 'ok', issues: [issue({ startLine: 4, endLine: 4 })] });
  const out = await handle(stop(t.cwd), { ...t.deps, env: { ...t.deps.env, BLACKDUCK_SAST_SCAN_WHOLE_FILE: 'true' } });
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
  assert.deepEqual(
    await handle(stop(t.cwd), { ...t.deps, env: { ...t.deps.env, BLACKDUCK_SAST_MIN_SEVERITY: 'high' } }),
    {},
  );

  const u = setup();
  await handle(post(u.cwd, 'Edit', { file_path: u.file, new_string: 'line2' }), u.deps);
  u.setResult({ status: 'ok', issues: [issue({ severity: 'info' })] });
  const out = await handle(stop(u.cwd), { ...u.deps, env: { ...u.deps.env, BLACKDUCK_SAST_MIN_SEVERITY: 'info' } });
  assert.equal(out.decision, 'block');
});

test('an unrecognised severity floor falls back to the default', async () => {
  const t = setup();
  await handle(post(t.cwd, 'Edit', { file_path: t.file, new_string: 'line2' }), t.deps);
  t.setResult({ status: 'ok', issues: [issue({ severity: 'low' })] });
  const out = await handle(stop(t.cwd), { ...t.deps, env: { ...t.deps.env, BLACKDUCK_SAST_MIN_SEVERITY: 'banana' } });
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
  assert.match(out.systemMessage!, /still has|unresolved|3/i);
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
  assert.match(out.systemMessage!, /sigma/i);
  assert.match(out.systemMessage!, /not found/i);
  assert.deepEqual(await listEdits(t.cwd, t.base), []);
});

test('Stop with a sigma error or timeout warns without blocking', async () => {
  const t = setup();
  await handle(post(t.cwd, 'Edit', { file_path: t.file, new_string: 'line2' }), t.deps);
  t.setResult({ status: 'error', detail: 'license expired' });
  const out = await handle(stop(t.cwd), t.deps);
  assert.equal(out.decision, undefined);
  assert.match(out.systemMessage!, /license expired/);

  const u = setup();
  await handle(post(u.cwd, 'Edit', { file_path: u.file, new_string: 'line2' }), u.deps);
  u.setResult({ status: 'timeout' });
  assert.match((await handle(stop(u.cwd), u.deps)).systemMessage!, /timed out/i);
});

test('Stop skips files that no longer exist', async () => {
  const t = setup();
  await handle(post(t.cwd, 'Edit', { file_path: t.file, new_string: 'line2' }), t.deps);
  rmSync(t.file);
  const out = await handle(stop(t.cwd), t.deps);
  assert.equal(out.decision, undefined);
  assert.match(out.systemMessage!, /app\.js \(missing\)/);
  assert.deepEqual(t.scans, []);
  assert.deepEqual(await listEdits(t.cwd, t.base), []);
});

test('Stop table cells cannot be broken by pipes or newlines in sigma text', async () => {
  const t = setup();
  await handle(post(t.cwd, 'Edit', { file_path: t.file, new_string: 'line2' }), t.deps);
  t.setResult({ status: 'ok', issues: [issue({ title: 'a | b\nc', message: 'x | y\nz' })] });
  const out = await handle(stop(t.cwd), t.deps);
  const row = out.reason!.split('\n').find((l) => l.includes('os_cmd_injection_core_javascript'));
  assert.equal(row!.split(/(?<!\\)\|/).length, 9); // 7 columns -> 9 segments around the pipes
});

test('an unknown hook event prints nothing special', async () => {
  const t = setup();
  assert.deepEqual(await handle({ hook_event_name: 'Notification', cwd: t.cwd }, t.deps), {});
});

test('two sessions in the same workspace keep separate edits and stop counters', async () => {
  const t = setup();
  const withSession = (e: HookInput, s: string): HookInput => ({ ...e, session_id: s });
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
  const withSession = (e: HookInput, s: string): HookInput => ({ ...e, session_id: s });
  await handle(withSession(post(t.cwd, 'Write', { file_path: t.file, content: 'a\n' }), 'A'), t.deps);
  await handle({ hook_event_name: 'SessionStart', cwd: t.cwd, source: 'startup', session_id: 'B' }, t.deps);
  const aKey = scopeKey(t.cwd, 'A');
  assert.equal((await listEdits(aKey, t.base)).length, 1);
});

// ---- debug logging ----
import { readFileSync as readLog, existsSync as logExists } from 'node:fs';

const logged = (t: Harness) => readLogs(t.home);
const debugDeps = (t: Harness): Partial<HookDeps> => ({
  ...t.deps,
  env: { ...t.deps.env, BLACKDUCK_HOOK_LOG_LEVEL: 'debug' },
});

test('the default level writes no DEBUG entries', async () => {
  const t = setup();
  await handle({ ...post(t.cwd, 'Write', { file_path: t.file, content: 'a\n' }), session_id: 'S1' }, t.deps);
  assert.match(logged(t), /\[INFO\] session=S1 turn=1 /, 'INFO entries are written');
  assert.doesNotMatch(logged(t), /\[DEBUG\]/);
});

test('debug log shows the ranges recorded by PostToolUse', async () => {
  const t = setup();
  await handle({ ...post(t.cwd, 'Edit', { file_path: t.file, new_string: 'line3' }), session_id: 'S1' }, debugDeps(t));
  const log = logged(t);
  assert.match(log, /PostToolUse/);
  assert.match(log, /session=S1/);
  assert.match(log, /Edit/);
  assert.match(log, /app\.js/);
  assert.match(log, /PostToolUse: Edit \S+app\.js: ranges 3-3/);
});

test('debug log explains why an edit was ignored', async () => {
  const t = setup();
  await handle(post(t.cwd, 'Write', { file_path: join(t.cwd, 'README.md'), content: 'x' }), debugDeps(t));
  assert.match(logged(t), /skipped.*not a code file/i);

  await handle(post(t.cwd, 'Bash', { command: 'ls' }), debugDeps(t));
  assert.match(logged(t), /Bash \S+: no window to close/);

  await handle(post(t.cwd, 'Edit', { file_path: t.file, new_string: 'not in file' }), debugDeps(t));
  assert.match(logged(t), /skipped.*no changed lines/i);
});

test('debug log shows the Stop scan and its outcome', async () => {
  const t = setup();
  await handle(post(t.cwd, 'Edit', { file_path: t.file, new_string: 'line2' }), t.deps);
  t.setResult({
    status: 'ok',
    issues: [
      issue({ startLine: 2, endLine: 2 }),
      issue({ id: 'old', startLine: 4, endLine: 4 }),
      issue({ id: 'noise', severity: 'info' }),
    ],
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
  assert.match(logged(t), /Stop: decision=allow files=0 scanned=0 findings=0 /);

  await handle(post(t.cwd, 'Edit', { file_path: t.file, new_string: 'line2' }), t.deps);
  t.setResult({ status: 'error', detail: 'license expired' });
  await handle(stop(t.cwd), debugDeps(t));
  assert.match(logged(t), /sigma error.*license expired/i);

  await handle(post(t.cwd, 'Edit', { file_path: t.file, new_string: 'line2' }), t.deps);
  t.setResult({ status: 'ok', issues: [issue()] });
  for (let i = 0; i < 3; i++) await handle(stop(t.cwd), t.deps);
  await handle(stop(t.cwd), debugDeps(t));
  assert.match(
    logged(t),
    /Stop: decision=allow files=1 scanned=0 findings=0 not_analysed=0 deferred=0 round=3\/3 cap reached/,
  );
});

test('debug log records SessionStart cleanup', async () => {
  const t = setup();
  await handle({ hook_event_name: 'SessionStart', cwd: t.cwd, source: 'startup', session_id: 'S9' }, debugDeps(t));
  assert.match(logged(t), /SessionStart/);
  assert.match(logged(t), /source=startup/);
});

// ---- outcome feed (BLACKDUCK_SAST_OUTCOMES_FILE) ----
type OutcomeDeps = { deps: Partial<HookDeps> };
type LoggedOutcome = {
  ts: string;
  session_id: string | null;
  workspace: string;
  file: string;
  check_id: string;
  fingerprint: string;
  severity: string;
  cwe: Array<string | number>;
  line: number;
  outcome: string;
  tries: number;
  first_reported_at: string;
  resolved_at: string;
};
const outcomeDeps = (t: Harness): OutcomeDeps & { path: string } => {
  const path = join(mkdtempSync(join(tmpdir(), 'bd-outcome-')), 'out.jsonl');
  return { path, deps: { ...t.deps, env: { ...t.deps.env, BLACKDUCK_SAST_OUTCOMES_FILE: path } } };
};
const outcomes = (path: string): LoggedOutcome[] =>
  logExists(path)
    ? readLog(path, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];
const edited = (t: Harness, d: OutcomeDeps, file = t.file, sid = 'S1') =>
  handle({ ...post(t.cwd, 'Edit', { file_path: file, new_string: 'line2' }), session_id: sid }, d.deps);
const stopped = (t: Harness, d: OutcomeDeps, sid = 'S1') => handle({ ...stop(t.cwd), session_id: sid }, d.deps);
const present = (over: Partial<Issue> = {}): ScanResult => ({
  status: 'ok',
  issues: [issue({ startLine: 2, endLine: 2, ...over })],
});
const gone: ScanResult = { status: 'ok', issues: [] };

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
  assert.deepEqual(
    outcomes(d.path).map((o) => [o.outcome, o.tries]),
    [['fixed', 2]],
  );
});

test('outcome log: still present after the third request -> unresolved with 3 tries', async () => {
  const t = setup();
  const d = outcomeDeps(t);
  await edited(t, d);
  t.setResult(present());
  for (let i = 0; i < 3; i++) await stopped(t, d);
  const out = await stopped(t, d); // 4th stop: checks the third attempt, then gives up
  assert.equal(out.decision, undefined);
  assert.match(out.systemMessage!, /unresolved/i);
  assert.equal(t.scans.length, 4);
  assert.deepEqual(
    outcomes(d.path).map((o) => [o.outcome, o.tries]),
    [['unresolved', 3]],
  );
});

test('outcome log: fixed by the third attempt is credited, and the stop is allowed quietly', async () => {
  const t = setup();
  const d = outcomeDeps(t);
  await edited(t, d);
  t.setResult(present());
  for (let i = 0; i < 3; i++) await stopped(t, d);
  t.setResult(gone);
  assert.deepEqual(await stopped(t, d), {});
  assert.deepEqual(
    outcomes(d.path).map((o) => [o.outcome, o.tries]),
    [['fixed', 3]],
  );
});

test('outcome log: a sigma failure while an attempt is pending is unverified and not counted', async () => {
  const t = setup();
  const d = outcomeDeps(t);
  await edited(t, d);
  t.setResult(present());
  await stopped(t, d);
  t.setResult({ status: 'error', detail: 'license expired' });
  const out = await stopped(t, d);
  assert.match(out.systemMessage!, /license expired/);
  assert.deepEqual(
    outcomes(d.path).map((o) => [o.outcome, o.tries]),
    [['unverified', 0]],
  );
});

test('outcome log: a file deleted while an attempt is pending is unverified', async () => {
  const t = setup();
  const d = outcomeDeps(t);
  await edited(t, d);
  t.setResult(present());
  await stopped(t, d);
  rmSync(t.file);
  const out = await stopped(t, d);
  assert.equal(out.decision, undefined);
  assert.match(out.systemMessage!, /app\.js \(missing\)/);
  assert.deepEqual(
    outcomes(d.path).map((o) => [o.outcome, o.tries]),
    [['unverified', 0]],
  );
});

test('outcome log: an issue that only moved is not fixed; it is unresolved when watching ends', async () => {
  const t = setup();
  const d = outcomeDeps(t);
  await edited(t, d);
  t.setResult(present());
  await stopped(t, d);
  t.setResult(present({ startLine: 4, endLine: 4 })); // same fingerprint, shifted outside the edited lines
  assert.deepEqual(await stopped(t, d), {});
  assert.deepEqual(
    outcomes(d.path).map((o) => [o.outcome, o.tries, o.line]),
    [['unresolved', 1, 4]],
  );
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
  assert.deepEqual(
    outcomes(d.path)
      .map((o) => o.fingerprint)
      .sort(),
    ['fpA', 'fpB'],
  );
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
  assert.deepEqual(
    outcomes(d.path)
      .map((o) => o.session_id)
      .sort(),
    ['A', 'B'],
  );
});

test('outcome log: off, unusable, or unwritable never changes what the hook returns', async () => {
  const run = async (mk: (t: Harness) => OutcomeDeps) => {
    const t = setup();
    const d = mk(t);
    await edited(t, d);
    t.setResult(present());
    const out = await stopped(t, d);
    return { out, t };
  };
  const off = await run((t) => ({ deps: t.deps }));
  const relative = await run((t) => ({
    deps: { ...t.deps, env: { ...t.deps.env, BLACKDUCK_SAST_OUTCOMES_FILE: 'rel/out.jsonl' } },
  }));
  const dir = mkdtempSync(join(tmpdir(), 'bd-outcome-dir-'));
  const unwritable = await run((t) => ({
    deps: { ...t.deps, env: { ...t.deps.env, BLACKDUCK_SAST_OUTCOMES_FILE: dir } },
  }));
  const strip = ({ out }: { out: HookOutput }) => out.reason!.replaceAll(/\/[^ |]*bd-hook-ws-\w+/g, '<ws>');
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

// ---- batch scanning ----
const ok = (issues: Issue[] = []): ScanResult => ({ status: 'ok', issues });
const at = (file: string, over: Partial<Issue> = {}) => issue({ file, fingerprint: `fp-${file}`, ...over });

test('Stop scans every recorded file with one sigma call', async () => {
  const t = setup();
  const files = [await written(t, 'a.js'), await written(t, 'b.py'), await written(t, 'c.go')];
  assert.deepEqual(await handle(stop(t.cwd), t.deps), {});
  assert.equal(t.calls.length, 1);
  assert.deepEqual([...t.calls[0].paths].sort(), [...files].sort());
  assert.equal(t.calls[0].opts!.timeoutMs, 120000);
});

test('a batch result is filtered per file by its own changed lines and severity', async () => {
  const t = setup();
  const a = join(t.cwd, 'a.js');
  const b = join(t.cwd, 'b.js');
  for (const f of [a, b]) writeFileSync(f, 'line1\nline2\nline3\nline4\n');
  await handle(post(t.cwd, 'Edit', { file_path: a, new_string: 'line2' }), t.deps);
  await handle(post(t.cwd, 'Edit', { file_path: b, new_string: 'line3' }), t.deps);
  t.setBatch(() =>
    ok([
      at(a, { startLine: 2 }),
      at(b, { startLine: 2 }),
      at(a, { fingerprint: 'fp-info', id: 'noise', severity: 'info', startLine: 2 }),
    ]),
  );
  const out = await handle(stop(t.cwd), t.deps);
  assert.equal(out.decision, 'block');
  assert.match(out.reason!, /a\.js:2/);
  assert.doesNotMatch(out.reason!, /b\.js/);
  assert.doesNotMatch(out.reason!, /noise/);
});

test('outcome log from a batch equals the log from single-file calls', async () => {
  // Per round: f1 fixed after one try, f2 moves off its changed line (so it is not shown again) then
  // is fixed, f3 is never fixed.
  const plan: Record<string, Array<number | null>> = {
    'f1.js': [2, null, null, null],
    'f2.js': [2, 4, null, null],
    'f3.js': [2, 2, 2, 2],
  };
  const run = async (singleFileOnly: boolean) => {
    const t = setup();
    const d = outcomeDeps(t);
    const files: Record<string, string> = {};
    for (const name of Object.keys(plan)) {
      files[name] = join(t.cwd, name);
      writeFileSync(files[name], 'line1\nline2\nline3\nline4\n');
      await edited(t, d, files[name]);
    }
    let round = 0;
    t.setBatch((paths) => {
      if (singleFileOnly && paths.length > 1) return { status: 'crash', detail: 'stack overflow' };
      const issues: Issue[] = [];
      for (const [name, lines] of Object.entries(plan)) {
        if (paths.includes(files[name]) && lines[round] !== null)
          issues.push(at(files[name], { fingerprint: name, startLine: lines[round]!, endLine: lines[round]! }));
      }
      return ok(issues);
    });
    for (; round < 4; round++) await stopped(t, d);
    return { log: outcomes(d.path), calls: t.calls.length };
  };
  const strip = (log: LoggedOutcome[]) =>
    log
      .map(({ ts, workspace, first_reported_at, resolved_at, ...rest }) => rest)
      .sort((x, y) => x.fingerprint.localeCompare(y.fingerprint));
  const batch = await run(false);
  const single = await run(true);
  assert.ok(batch.log.length > 0);
  assert.ok(single.calls > batch.calls, 'the crashing stub must force single-file calls');
  assert.deepEqual(strip(batch.log), strip(single.log));
  assert.deepEqual(
    strip(batch.log).map((o) => [o.fingerprint, o.outcome, o.tries]),
    [
      ['f1.js', 'fixed', 1],
      ['f2.js', 'fixed', 1],
      ['f3.js', 'unresolved', 3],
    ],
  );
});

test('outcome log: a file not analysed flushes only its own pending attempts', async () => {
  const t = setup();
  const d = outcomeDeps(t);
  const a = join(t.cwd, 'a.js');
  const b = join(t.cwd, 'b.js');
  for (const f of [a, b]) {
    writeFileSync(f, 'line1\nline2\nline3\nline4\n');
    await edited(t, d, f);
  }
  t.setBatch((paths) => ok(paths.map((p) => at(p))));
  assert.equal((await stopped(t, d)).decision, 'block');
  writeFileSync(a, '');
  t.setBatch(() => ok());
  const out = await stopped(t, d);
  assert.equal(out.decision, undefined);
  assert.match(out.systemMessage!, /a\.js \(empty\)/);
  const by = outcomes(d.path)
    .map((o) => [o.file, o.outcome, o.tries])
    .sort();
  assert.deepEqual(by, [
    ['a.js', 'unverified', 0],
    ['b.js', 'fixed', 1],
  ]);
});

test('a crashing file is isolated by bisection and the others are still reported', async () => {
  const t = setup();
  const names = ['a.js', 'b.js', 'c.js', 'd.js', 'bad.py'];
  const files: Record<string, string> = {};
  for (const n of names) files[n] = await written(t, n);
  const okCalls: string[] = [];
  t.setBatch((paths) => {
    if (paths.includes(files['bad.py'])) return { status: 'crash', detail: 'stack overflow' };
    okCalls.push(...paths);
    return ok(paths.includes(files['a.js']) ? [at(files['a.js'])] : []);
  });
  const out = await handle(stop(t.cwd), t.deps);
  assert.equal(out.decision, 'block');
  assert.match(out.reason!, /a\.js:2/);
  assert.match(out.reason!, /bad\.py \(Sigma crashed\)/);
  assert.ok(t.calls.length <= 7, `${t.calls.length} calls`);
  for (const n of names.filter((x) => x !== 'bad.py')) assert.ok(okCalls.includes(files[n]), `${n} scanned`);
});

test('a timeout, missing sigma, or error is not retried and lists every file', async () => {
  const cases: Array<[ScanResult, RegExp]> = [
    [{ status: 'timeout' }, /timed out/],
    [{ status: 'not_found' }, /not found/],
    [{ status: 'error', detail: 'license expired' }, /license expired/],
  ];
  for (const [result, pattern] of cases) {
    const t = setup();
    await written(t, 'a.js');
    await written(t, 'b.js');
    t.setBatch(() => result);
    const out = await handle(stop(t.cwd), t.deps);
    assert.equal(t.calls.length, 1, result.status);
    assert.equal(out.decision, undefined);
    assert.match(out.systemMessage!, pattern);
    assert.match(out.systemMessage!, /a\.js/);
    assert.match(out.systemMessage!, /b\.js/);
  }
});

test('crash retries stop at the scan deadline', async () => {
  const t = setup();
  for (let i = 0; i < 8; i++) await written(t, `f${i}.js`);
  let clock = 0;
  const lefts: number[] = [];
  t.setBatch((paths, opts) => {
    const left = 150000 - clock;
    lefts.push(left);
    assert.ok(opts!.timeoutMs! <= left, `timeout ${opts!.timeoutMs} exceeds ${left} ms left`);
    clock += 40000;
    return paths.length >= 2 ? { status: 'crash' } : ok();
  });
  const out = await handle(stop(t.cwd), { ...t.deps, now: () => clock });
  assert.ok(
    lefts.every((l) => l >= 1000),
    `calls started with ${lefts.join(', ')} ms left`,
  );
  assert.ok(t.calls.length < 7, `${t.calls.length} calls`);
  assert.equal(out.decision, undefined);
  assert.match(out.systemMessage!, /scan time limit reached/);
  assert.match(out.systemMessage!, /did not analyse 8 edited file/);
});

test('files sigma would skip are reported, never scanned, never clean', async () => {
  const t = setup();
  const empty = await written(t, 'empty.js');
  writeFileSync(empty, '');
  rmSync(await written(t, 'gone.js'));
  const okFile = await written(t, 'ok.js');
  const out = await handle(stop(t.cwd), t.deps);
  assert.deepEqual(t.scans, [okFile]);
  assert.equal(out.decision, undefined);
  assert.match(out.systemMessage!, /did not analyse 2 edited file/);
  assert.match(out.systemMessage!, /empty\.js \(empty\)/);
  assert.match(out.systemMessage!, /gone\.js \(missing\)/);
});

test('the not-analysed note is capped and uses reason or systemMessage', async () => {
  const withSeven = async (finding: boolean) => {
    const t = setup();
    for (let i = 0; i < 7; i++) writeFileSync(await written(t, `e${i}.js`), '');
    await handle(post(t.cwd, 'Edit', { file_path: t.file, new_string: 'line2' }), t.deps);
    t.setResult(ok(finding ? [issue()] : []));
    return handle(stop(t.cwd), t.deps);
  };
  const blocked = await withSeven(true);
  assert.equal(blocked.decision, 'block');
  assert.equal(blocked.systemMessage, undefined);
  assert.match(blocked.reason!, /did not analyse 7 edited file/);
  assert.equal((blocked.reason!.match(/\(empty\)/g) ?? []).length, 5);
  assert.match(blocked.reason!, /\+2 more/);

  const allowed = await withSeven(false);
  assert.equal(allowed.decision, undefined);
  assert.equal(allowed.reason, undefined);
  assert.equal((allowed as Record<string, unknown>).hookSpecificOutput, undefined);
  assert.match(allowed.systemMessage!, /did not analyse 7 edited file/);
  assert.match(allowed.systemMessage!, /\+2 more/);
});

test('a not-analysed file is not reported again until it is edited again', async () => {
  const t = setup();
  const x = await written(t, 'x.js');
  writeFileSync(x, '');
  const y = await written(t, 'y.js');
  t.setBatch((paths) => ok(paths.includes(y) ? [at(y)] : []));
  const r1 = await handle(stop(t.cwd), debugDeps(t));
  assert.equal(r1.decision, 'block');
  assert.match(r1.reason!, /x\.js \(empty\)/);

  const r2 = await handle(stop(t.cwd), debugDeps(t));
  assert.equal(r2.decision, 'block');
  assert.doesNotMatch(r2.reason!, /x\.js/);
  assert.equal((logged(t).match(/x\.js not analysed/g) ?? []).length, 1, 'x.js is not classified again');
  assert.ok(!t.scans.includes(x));

  await written(t, 'x.js', 'const fixed = 1;\n');
  await handle(stop(t.cwd), t.deps);
  assert.deepEqual(t.calls.at(-1)!.paths.sort(), [x, y].sort());
});

test('the round-cap final check scans in one call and reconciles per file', async () => {
  const t = setup();
  const d = outcomeDeps(t);
  const a = join(t.cwd, 'a.js');
  const b = join(t.cwd, 'b.js');
  for (const f of [a, b]) {
    writeFileSync(f, 'line1\nline2\nline3\nline4\n');
    await edited(t, d, f);
  }
  let round = 0;
  t.setBatch((paths) => ok(paths.filter((p) => p === b || round < 3).map((p) => at(p))));
  for (; round < 3; round++) assert.equal((await stopped(t, d)).decision, 'block');
  const out = await stopped(t, d);
  assert.equal(out.decision, undefined);
  assert.equal(t.calls.length, 4);
  assert.deepEqual(t.calls[3].paths.sort(), [a, b].sort());
  assert.deepEqual(
    outcomes(d.path)
      .map((o) => [o.file, o.outcome])
      .sort(),
    [
      ['a.js', 'fixed'],
      ['b.js', 'unresolved'],
    ],
  );
});

test('a file edited through a symlink is recorded, scanned and reported under its real path', async () => {
  const t = setup();
  const real = join(t.cwd, 'real', 'a.js');
  mkdirSync(dirname(real));
  writeFileSync(real, 'line1\nline2\nline3\nline4\n');
  symlinkSync(join(t.cwd, 'real'), join(t.cwd, 'link'));
  const viaLink = join(t.cwd, 'link', 'a.js');
  await handle(post(t.cwd, 'Edit', { file_path: viaLink, new_string: 'line2' }), t.deps);
  assert.deepEqual(
    (await listEdits(t.cwd, t.base)).map((e) => e.file),
    [real],
  );
  t.setBatch((paths) => ok(paths.includes(real) ? [at(real)] : []));
  const out = await handle(stop(t.cwd), t.deps);
  assert.deepEqual(t.calls[0].paths, [real]);
  assert.equal(out.decision, 'block');
  assert.match(out.reason!, /real\/a\.js:2/);
});

// ---- ranges follow later changes ----
const numbered = (n: number) => Array.from({ length: n }, (_, i) => `l${i + 1}\n`).join('');

// An Edit result as Claude Code reports it: `structuredPatch` with context lines around the change.
const patched = (cwd: string, file: string, patch: PatchHunk[], newString = 'x'): HookInput => ({
  ...post(cwd, 'Edit', { file_path: file, new_string: newString }),
  tool_response: { structuredPatch: patch },
});
const replaceLine = (line: number, text: string): PatchHunk[] => [
  {
    oldStart: line - 3,
    oldLines: 7,
    newStart: line - 3,
    newLines: 7,
    lines: [
      ` l${line - 3}`,
      ` l${line - 2}`,
      ` l${line - 1}`,
      `-l${line}`,
      `+${text}`,
      ` l${line + 1}`,
      ` l${line + 2}`,
      ` l${line + 3}`,
    ],
  },
];
const insertAfter = (line: number, count: number): PatchHunk[] => [
  {
    oldStart: line - 2,
    oldLines: 6,
    newStart: line - 2,
    newLines: 6 + count,
    lines: [
      ` l${line - 2}`,
      ` l${line - 1}`,
      ` l${line}`,
      ...Array.from({ length: count }, (_, i) => `+new${i + 1}`),
      ` l${line + 1}`,
      ` l${line + 2}`,
      ` l${line + 3}`,
    ],
  },
];

test('an Edit above an earlier Edit shifts its range', async () => {
  const t = setup(numbered(70));
  await handle(patched(t.cwd, t.file, replaceLine(50, 'changed50')), t.deps);
  await handle(patched(t.cwd, t.file, insertAfter(9, 10)), t.deps);
  assert.deepEqual(await listEdits(t.cwd, t.base), [
    {
      file: t.file,
      ranges: [
        { start: 10, end: 19 },
        { start: 60, end: 60 },
      ],
    },
  ]);

  t.setResult({
    status: 'ok',
    issues: [
      issue({ fingerprint: 'at50', id: 'old_one', startLine: 50, endLine: 50 }),
      issue({ fingerprint: 'at60', id: 'new_one', startLine: 60, endLine: 60 }),
    ],
  });
  const out = await handle(stop(t.cwd), t.deps);
  assert.equal(out.decision, 'block');
  assert.match(out.reason!, /new_one/);
  assert.doesNotMatch(out.reason!, /old_one/);
});

test('an Edit records only its changed lines, not other matches', async () => {
  const t = setup('l1\nx = 1\nl3\nl4\nl5\nl6\nx = 1\nl8\nl9\nl10\n');
  await handle(patched(t.cwd, t.file, replaceLine(7, 'x = 1'), 'x = 1'), t.deps);
  assert.deepEqual(await listEdits(t.cwd, t.base), [{ file: t.file, ranges: [{ start: 7, end: 7 }] }]);
});

test('a deletion-only Edit shifts earlier ranges', async () => {
  const t = setup(numbered(30));
  await handle(patched(t.cwd, t.file, replaceLine(20, 'changed20')), t.deps);
  const removeTwo: PatchHunk[] = [
    { oldStart: 1, oldLines: 7, newStart: 1, newLines: 5, lines: [' l1', ' l2', '-l3', '-l4', ' l5', ' l6', ' l7'] },
  ];
  await handle(patched(t.cwd, t.file, removeTwo, ''), t.deps);
  assert.deepEqual(await listEdits(t.cwd, t.base), [{ file: t.file, ranges: [{ start: 18, end: 18 }] }]);
});

test('Edit and Write without a patch fall back to content search', async () => {
  const t = setup('l1\nx = 1\nl3\nx = 1\n');
  await handle(post(t.cwd, 'Edit', { file_path: t.file, new_string: 'x = 1' }), t.deps);
  assert.deepEqual(await listEdits(t.cwd, t.base), [
    {
      file: t.file,
      ranges: [
        { start: 2, end: 2 },
        { start: 4, end: 4 },
      ],
    },
  ]);

  const created = join(t.cwd, 'new.js');
  const create: HookInput = {
    ...post(t.cwd, 'Write', { file_path: created, content: 'a\nb\nc\n' }),
    tool_response: { type: 'create', structuredPatch: [] },
  };
  await handle(create, t.deps);
  assert.deepEqual((await listEdits(t.cwd, t.base)).find((e) => e.file === created)?.ranges, [{ start: 1, end: 3 }]);

  // A reshaped patch takes the same fallback, logs why, and never throws or writes to stderr.
  const stderr: string[] = [];
  const write = process.stderr.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    for (const structuredPatch of [
      [{ oldStart: 1, newStart: 1 }],
      [{ oldStart: '1', newStart: 1, lines: ['+x = 1'] }],
    ]) {
      const m = setup('l1\nx = 1\nl3\nx = 1\n');
      const out = await handle(
        { ...post(m.cwd, 'Edit', { file_path: m.file, new_string: 'x = 1' }), tool_response: { structuredPatch } },
        debugDeps(m),
      );
      assert.deepEqual(out, {});
      assert.deepEqual(await listEdits(m.cwd, m.base), [
        {
          file: m.file,
          ranges: [
            { start: 2, end: 2 },
            { start: 4, end: 4 },
          ],
        },
      ]);
      assert.match(logged(m), /patch shape not recognised/);
    }
  } finally {
    process.stderr.write = write;
  }
  assert.deepEqual(stderr, []);
});

// ---- the default scan: Sigma through a fake Bridge ----
import { recordKey, recordPath, scanLinkPath } from '../../plugins/blackduck/scripts/lib/sigma-install.mts';
import { scanFixture } from './fake-bridge.mts';

const CONSOLE = `"\${sigma.execution.path}" analyze\nSigma version : 2026.9.1\n\nIdentified\n\n│File Type │Occurrences│\n├──────────┼───────────┤\n│JavaScript│          1│\n\n\nFound 1 issues in 1 second\n`;

/** The default runSigmaBatch, scanning `t.file` through a fake Bridge that reports one finding on line 2. */
function bridged(t: Harness) {
  const result = JSON.stringify({
    issues: {
      issues: [
        {
          check_id: 'os_cmd_injection_core_javascript',
          fingerprint: 'fp1',
          summary: 'OS Command Injection',
          severity: { level: 'CRITICAL' },
          taxonomies: { cwe: ['78'] },
          filepath: t.file,
          location: { start: { line: 2 }, end: { line: 2 } },
          desc: 'Tainted data reaches an OS command.',
          remediation: 'Sanitize the input.',
        },
      ],
    },
  });
  const fx = scanFixture({ result, console: CONSOLE });
  const { runSigmaBatch: _, ...deps } = t.deps;
  return { fx, deps };
}

test('hook: a fallback Sigma adds the unconfirmed-version note', async () => {
  const t = setup();
  const { fx, deps } = bridged(t);
  // Linked workspace whose recorded Sigma had a failed reinstall: resolveSigma falls back to it.
  const env = { BLACKDUCK_HOME: fx.home, POLARIS_SERVER_URL: 'https://polaris.example' };
  const link = await scanLinkPath(env, t.cwd);
  mkdirSync(dirname(link), { recursive: true });
  writeFileSync(link, JSON.stringify({ applicationName: 'app', projectName: 'proj', username: 'jdoe' }));
  const key = recordKey(env.POLARIS_SERVER_URL, {
    applicationName: 'app',
    projectName: 'proj',
    branchName: 'bdagent_jdoe',
  });
  mkdirSync(dirname(recordPath(env)), { recursive: true });
  writeFileSync(
    recordPath(env),
    JSON.stringify({ [key]: { path: fx.sigma, version: '2026.9.1', failed: { at: 'x', detail: 'offline' } } }),
  );
  const live = { ...deps, env };
  await handle(post(t.cwd, 'Edit', { file_path: t.file, new_string: 'line2' }), live);
  const out = await handle(stop(t.cwd), live);
  assert.equal(out.decision, 'block', 'the finding still blocks');
  assert.match(out.reason!, /os_cmd_injection_core_javascript/);
  assert.match(
    out.reason!,
    /Black Duck: the Sigma version could not be confirmed with Polaris \(offline\); scanned with the last installed Sigma 2026\.9\.1\./,
  );
});

test('hook: the debug log holds the Sigma path, console output and result JSON', async () => {
  const t = setup();
  const { fx, deps } = bridged(t);
  const live = {
    ...deps,
    env: { ...fx.env, BLACKDUCK_HOOK_LOG_LEVEL: 'debug', POLARIS_ACCESS_TOKEN: 'tok-SECRET-789' },
  };
  await handle(post(t.cwd, 'Edit', { file_path: t.file, new_string: 'line2' }), live);
  const out = await handle(stop(t.cwd), live);
  assert.equal(out.decision, 'block');
  const text = readLogs(fx.home);
  const log = text.split('\n');
  const line = (re: RegExp) => log.filter((l) => re.test(l));
  assert.equal(
    line(
      new RegExp(
        `Stop: Sigma batch: ${fx.sigma.replaceAll('.', '\\.')} source override stage sigma-execution@0\\.0\\.13 requested 1`,
      ),
    ).length,
    1,
  );
  assert.equal(
    line(
      /\[INFO\] session=- turn=- agent=main Sigma scan: sigma=\S+ source=override given=1 scanned=1 findings=1 exit=0\/0 status=ok in \d+ ms$/,
    ).length,
    1,
  );
  // Each line of the console output is its own prefixed log line.
  const prefixed = /^\S+ \S+ \[DEBUG\] session=- turn=- agent=main /;
  for (const re of [
    /Stop: Sigma console stdout:$/,
    /Identified$/,
    /│JavaScript│ +1│$/,
    /Found 1 issues in 1 second$/,
  ]) {
    const found = line(re);
    assert.equal(found.length, 1, String(re));
    assert.match(found[0]!, prefixed, String(re));
  }
  // The result follows its heading on lines of its own, in full.
  const heading = log.findIndex((l) => /Stop: Sigma result:$/.test(l));
  assert.ok(heading >= 0, 'result heading');
  assert.match(
    log[heading + 1]!,
    /^\S+ \S+ \[DEBUG\] session=- turn=- agent=main \{"issues":\{"issues":\[\{"check_id":"os_cmd_injection_core_javascript"/,
  );
  assert.doesNotMatch(text, /tok-SECRET-789/);
});

// ---- Sigma still installing, or not installed ----

const STILL_INSTALLING = 'Black Duck Sigma is still installing; edited files will be scanned at the next stop.';

test('core: only the first Sigma call may wait, and never into the scan reserve', async () => {
  const waits = async (clock: (call: number) => number, crashAfter = 0) => {
    const t = setup();
    for (let i = 0; i < 4; i++) await written(t, `w${i}.js`);
    const seen: Array<number | undefined> = [];
    t.setBatch((paths, opts) => {
      seen.push(opts?.installWaitMs);
      return crashAfter && seen.length <= crashAfter && paths.length > 1 ? { status: 'crash' } : ok();
    });
    let ticks = 0;
    await handle(stop(t.cwd), { ...t.deps, now: () => clock(ticks++) });
    return seen;
  };
  // Time left of the 150 s deadline when the first call starts: now() is 0 for the deadline start, then `used`.
  const after = (used: number) => (i: number) => (i === 0 ? 0 : used);
  assert.deepEqual(await waits(after(0)), [30_000]);
  assert.deepEqual(await waits(after(50_000)), [10_000]);
  assert.deepEqual(await waits(after(60_000)), [0]);
  assert.deepEqual(await waits(after(100_000)), [0]);
  const split = await waits(after(0), 1);
  assert.equal(split[0], 30_000);
  assert.ok(split.length > 1 && split.slice(1).every((w) => w === 0), `later calls wait 0: ${split.join()}`);
});

test('hook: a Stop while Sigma is installing keeps the edited files for the next Stop', async () => {
  const t = setup();
  const d = outcomeDeps(t);
  const file = await written(t, 'a.js');
  t.setBatch(() => ({ status: 'installing' }));
  const first = await handle(stop(t.cwd), d.deps);
  assert.equal(first.decision, undefined);
  assert.equal(first.systemMessage, STILL_INSTALLING);
  const kept = await listEdits(t.cwd, t.base);
  assert.equal(kept.length, 1);
  assert.equal(kept[0]!.file, file);
  assert.equal('warned' in kept[0]!, false, 'not marked warned');
  assert.deepEqual(outcomes(d.path), [], 'no outcome logged');

  t.setBatch((paths) => ok([at(paths[0]!)]));
  const second = await handle(stop(t.cwd), d.deps);
  assert.equal(second.decision, 'block');
  assert.match(second.reason!, /a\.js:2/);
});

test('hook: a workspace with no Sigma installed gets the restart note and its files are dropped', async () => {
  const t = setup();
  await written(t, 'a.js');
  t.setBatch(() => ({ status: 'not_installed' }));
  const out = await handle(stop(t.cwd), t.deps);
  assert.equal(out.decision, undefined);
  assert.match(out.systemMessage!, /Start a new session to install it\./);
  assert.doesNotMatch(out.systemMessage!, /\/clear|\/compact/);
  assert.match(out.systemMessage!, /a\.js \(Sigma not installed\)/);
  assert.deepEqual(await listEdits(t.cwd, t.base), []);
  t.calls.length = 0;
  await handle(stop(t.cwd), t.deps);
  assert.equal(t.calls.length, 0, 'the dropped file is not scanned again');
});

test('hook: a Stop with an install sleeping past the bound returns within it', async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'bd-bound-home-')));
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'bd-bound-ws-')));
  const base = mkdtempSync(join(tmpdir(), 'bd-bound-state-'));
  const sigma = join(home, 'tools', 'sigma', '2026.9.1', 'sigma');
  mkdirSync(join(sigma, '..'), { recursive: true });
  writeFileSync(sigma, '');
  const bridgeDir = join(home, 'mcp', 'bridge', `bridge-cli-thin-client-3.0.199-${platformSuffix()}`);
  mkdirSync(bridgeDir, { recursive: true });
  writeFileSync(join(home, 'mcp', 'bridge', '.bridge-version'), '3.0.199');
  const wf = join(home, 'mcp', 'innerloop', 'workflows', 'polaris-install-tools', 'versions', '0.0.22');
  mkdirSync(wf, { recursive: true });
  writeFileSync(join(wf, 'workflow.json'), '{}');
  fakeBridge(bridgeDir, { sleepMs: 4_000, out: JSON.stringify({ data: { sigma: { execution: { path: sigma } } } }) });
  const env = { BLACKDUCK_HOME: home, POLARIS_SERVER_URL: 'https://polaris.example', POLARIS_ACCESS_TOKEN: 'tok' };
  const linkHash = createHash('sha256').update(root).digest('hex').slice(0, 16);
  const linkDir = join(
    home,
    'mcp',
    'projects',
    `${root
      .split('/')
      .pop()!
      .replace(/[^A-Za-z0-9._-]/g, '_')}-${linkHash}`,
    'polaris',
  );
  mkdirSync(linkDir, { recursive: true });
  writeFileSync(
    join(linkDir, 'polaris-init-state.json'),
    JSON.stringify({ applicationName: 'app', projectName: 'proj', username: 'jdoe' }),
  );

  const deps: Partial<HookDeps> = { base, env, startInstall: () => {}, sigmaNote: async () => null };
  const file = join(root, 'a.js');
  writeFileSync(file, 'line1\nline2\n');
  await handle(
    {
      hook_event_name: 'PostToolUse',
      cwd: root,
      tool_name: 'Write',
      tool_input: { file_path: file, content: 'line1\nline2\n' },
    },
    deps,
  );

  const install = installSigma(env, root);
  const hookDir = join(home, 'hook');
  for (let i = 0; i < 500 && !(existsSync(hookDir) && readdirSync(hookDir).some((f) => f.endsWith('.pending'))); i++)
    await new Promise((r) => setTimeout(r, 10));
  let calls = 0;
  // 150 s deadline less 58.5 s used leaves 91.5 s: the wait is 1.5 s.
  const clock = () => (calls++ === 0 ? 0 : 58_500);
  const started = Date.now();
  const out = await handle(stop(root), { ...deps, now: clock });
  assert.ok(Date.now() - started < 3_000, `took ${Date.now() - started} ms`);
  assert.equal(out.systemMessage, STILL_INSTALLING);
  assert.equal((await listEdits(root, base)).length, 1, 'the edit record remains');
  await install;
});
