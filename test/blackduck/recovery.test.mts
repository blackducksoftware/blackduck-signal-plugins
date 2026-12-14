import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { handle } from '../../plugins/blackduck/scripts/sast-hook.mts';
import {
  bashDir,
  listEdits,
  listFailures,
  scopeKey,
  storeDir,
  writeEditUnlocked,
} from '../../plugins/blackduck/scripts/lib/state.mts';
import { logEnv } from './helpers/log-env.mts';
import type { HookInput } from '../../plugins/blackduck/scripts/lib/claude-code.mts';
import type { HookDeps, Issue, ScanResult } from '../../plugins/blackduck/scripts/lib/types.mts';

const SESSION = 'S1';
const hookModule = new URL('../../plugins/blackduck/scripts/sast-hook.mts', import.meta.url).href;

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

const issue = (file: string, line: number): Issue => ({
  id: 'rule',
  fingerprint: `fp-${file}-${line}`,
  title: 'Finding',
  severity: 'critical',
  cwe: ['78'],
  file,
  startLine: line,
  endLine: line,
  message: 'Bad.',
  remediation: 'Fix.',
});

const lines = (n: number) => Array.from({ length: n }, (_, i) => `line${i + 1}\n`).join('');

type Ctx = {
  root: string;
  base: string;
  deps: Partial<HookDeps>;
  /** Files Sigma was asked to scan, in order. */
  scans: string[];
  /** Findings the stub reports, by `file:line`. */
  findings: Set<string>;
  clock: { value: number };
  /** The temp Black Duck home the hook logs to, and its hook log. */
  home: string;
  log: () => string;
};

function setup(env: Record<string, string> = {}): Ctx {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'bd-rec-ws-')));
  const base = mkdtempSync(join(tmpdir(), 'bd-rec-state-'));
  writeFileSync(join(root, 'app.js'), lines(4));
  git(root, 'init', '-q');
  git(root, 'config', 'user.name', 'Test');
  git(root, 'config', 'user.email', 'test@example.com');
  git(root, 'config', 'commit.gpgsign', 'false');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'init');
  const scans: string[] = [];
  const findings = new Set<string>();
  const clock = { value: 1_000_000 };
  const runSigmaBatch = async (paths: string[]): Promise<ScanResult> => {
    scans.push(...paths);
    const issues = [...findings]
      .map((f) => ({ file: f.slice(0, f.lastIndexOf(':')), line: Number(f.slice(f.lastIndexOf(':') + 1)) }))
      .filter((f) => paths.includes(f.file))
      .map((f) => issue(f.file, f.line));
    return { status: 'ok', issues };
  };
  const logs = logEnv(env);
  return {
    root,
    base,
    deps: { base, env: logs.env, runSigmaBatch, now: () => clock.value },
    scans,
    findings,
    clock,
    home: logs.home,
    log: () => logs.read(),
  };
}

const key = (c: Ctx) => scopeKey(c.root, SESSION);
const ranges = async (c: Ctx, name: string) =>
  (await listEdits(key(c), c.base)).find((e) => e.file === join(c.root, name))?.ranges;
const folder = (c: Ctx, id: string) => bashDir(SESSION, id, c.base);

const pre = (c: Ctx, id: string, agent?: string): HookInput => ({
  hook_event_name: 'PreToolUse',
  cwd: c.root,
  session_id: SESSION,
  tool_name: 'Bash',
  tool_use_id: id,
  tool_input: { command: `run ${id}` },
  ...(agent ? { agent_id: agent } : {}),
});

const post = (c: Ctx, id: string, backgroundTaskId?: string): HookInput => ({
  ...pre(c, id),
  hook_event_name: 'PostToolUse',
  tool_response: backgroundTaskId ? { backgroundTaskId } : {},
});

const stop = (c: Ctx, tasks?: Array<Record<string, unknown>>): HookInput => ({
  hook_event_name: 'Stop',
  cwd: c.root,
  session_id: SESSION,
  ...(tasks ? { background_tasks: tasks } : {}),
});

const shell = (id: string, command: string) => ({ id, type: 'shell', status: 'running', command });

const write = (c: Ctx, name: string, text: string) => writeFileSync(join(c.root, name), text);
const append = (c: Ctx, name: string, text: string) => appendFileSync(join(c.root, name), text);

const DEFERRED = /1 background command\(s\) still running; their changes will be scanned when they finish/;

test("a cancelled command's change is recovered at the next Stop", async () => {
  const c = setup();
  await handle(pre(c, 'T1'), c.deps);
  write(c, 'ca.py', 'a = 1\nb = 2\n');
  assert.ok(existsSync(folder(c, 'T1')));
  c.findings.add(`${join(c.root, 'ca.py')}:1`);

  const out = await handle(stop(c), c.deps);
  assert.equal(out.decision, 'block');
  assert.match(out.reason!, /ca\.py:1/);
  assert.deepEqual(await ranges(c, 'ca.py'), [{ start: 1, end: 2 }]);
  assert.equal(existsSync(folder(c, 'T1')), false);

  const quiet = setup();
  await handle(pre(quiet, 'T1'), quiet.deps);
  assert.deepEqual(await handle(stop(quiet), quiet.deps), {});
  assert.deepEqual(await listEdits(key(quiet), quiet.base), []);
  assert.equal(existsSync(folder(quiet, 'T1')), false);
});

test('a running background command is deferred with a notice', async () => {
  const c = setup();
  await handle(pre(c, 'B1'), c.deps);
  await handle(post(c, 'B1', 'bx1'), c.deps);
  append(c, 'app.js', 'more1\nmore2\n');

  const out = await handle(stop(c, [shell('bx1', 'run B1')]), c.deps);
  assert.match(out.systemMessage!, DEFERRED);
  assert.deepEqual(await listEdits(key(c), c.base), []);
  assert.ok(existsSync(folder(c, 'B1')));
});

test('an ended background command is recorded once', async () => {
  const c = setup();
  write(c, 'bg.py', '');
  git(c.root, 'add', '-A');
  git(c.root, 'commit', '-q', '-m', 'bg');
  await handle(pre(c, 'B1'), c.deps);
  await handle(post(c, 'B1', 'bx1'), c.deps);
  append(c, 'bg.py', 'a1\na2\n');
  await handle(stop(c, [shell('bx1', 'run B1')]), c.deps);
  append(c, 'bg.py', 'a3\na4\na5\na6\n');

  c.findings.add(`${join(c.root, 'bg.py')}:1`);
  const out = await handle(stop(c, []), c.deps);
  assert.equal(out.decision, 'block');
  assert.deepEqual(await ranges(c, 'bg.py'), [{ start: 1, end: 6 }]);
  assert.equal(existsSync(folder(c, 'B1')), false);

  c.findings.clear();
  await handle(stop(c, []), c.deps);
  assert.deepEqual(await ranges(c, 'bg.py'), undefined);
  assert.deepEqual(await handle(stop(c, []), c.deps), {});
});

test('the deferral is selective', async () => {
  const c = setup();
  await handle(pre(c, 'B1'), c.deps);
  await handle(post(c, 'B1', 'bx1'), c.deps);
  append(c, 'app.js', 'more\n');
  write(c, 'b.py', 'x = 1\n');
  const b = join(c.root, 'b.py');
  await writeEditUnlocked(key(c), { file: b, ranges: [{ start: 1, end: 1 }] }, c.base);
  c.findings.add(`${b}:1`);

  const out = await handle(stop(c, [shell('bx1', 'run B1')]), c.deps);
  assert.equal(out.decision, 'block');
  assert.match(out.reason!, /b\.py:1/);
  assert.match(out.reason!, DEFERRED);
  assert.deepEqual(c.scans, [b]);
});

test('the background task is matched by command when ids differ', async () => {
  const c = setup();
  await handle(pre(c, 'B1'), c.deps);
  await handle(post(c, 'B1', 'bx1'), c.deps);
  append(c, 'app.js', 'more\n');
  const out = await handle(stop(c, [shell('other-id', 'run B1')]), c.deps);
  assert.match(out.systemMessage!, DEFERRED);
  assert.ok(existsSync(folder(c, 'B1')));
});

test('without background_tasks each Stop records only the new span', async () => {
  const c = setup();
  write(c, 'bg.py', '');
  git(c.root, 'add', '-A');
  git(c.root, 'commit', '-q', '-m', 'bg');
  await handle(pre(c, 'B1'), c.deps);
  await handle(post(c, 'B1', 'bx1'), c.deps);

  // A file that keeps its record only while Sigma reports a finding on it.
  c.findings.add(`${join(c.root, 'bg.py')}:1`);
  append(c, 'bg.py', 'a1\na2\n');
  await handle(stop(c), c.deps);
  assert.deepEqual(await ranges(c, 'bg.py'), [{ start: 1, end: 2 }]);

  append(c, 'bg.py', 'a3\na4\na5\na6\n');
  await handle(stop(c), c.deps);
  const kept = await ranges(c, 'bg.py');
  assert.deepEqual(kept, [{ start: 1, end: 6 }]);
  assert.ok(readFileSync(join(c.root, 'bg.py'), 'utf8').split('\n').length - 1 >= kept![0]!.end);
  assert.ok(existsSync(folder(c, 'B1')), 'the window stays until its command is known to have ended');
});

test("a subagent's in-flight window waits for its Post", async () => {
  const c = setup();
  await handle(pre(c, 'A1', 'agent-1'), c.deps);
  append(c, 'app.js', 'sub1\nsub2\n');
  const subagent = { id: 'sa1', type: 'subagent', status: 'running' };

  await handle(stop(c, [subagent]), c.deps);
  assert.ok(existsSync(folder(c, 'A1')));
  assert.deepEqual(await listEdits(key(c), c.base), []);

  c.findings.add(`${join(c.root, 'app.js')}:5`);
  await handle({ ...post(c, 'A1'), agent_id: 'agent-1' }, c.deps);
  assert.deepEqual(await ranges(c, 'app.js'), [{ start: 5, end: 6 }]);
  assert.equal(existsSync(folder(c, 'A1')), false);

  const d = setup();
  await handle(pre(d, 'A1', 'agent-1'), d.deps);
  append(d, 'app.js', 'sub1\nsub2\n');
  d.findings.add(`${join(d.root, 'app.js')}:5`);
  const out = await handle(stop(d, []), d.deps);
  assert.equal(out.decision, 'block');
  assert.deepEqual(await ranges(d, 'app.js'), [{ start: 5, end: 6 }]);
  assert.equal(existsSync(folder(d, 'A1')), false);
});

test("recovery takes only this session's windows in this root", async () => {
  const c = setup();
  const other = setup();
  await handle(pre(c, 'T1'), c.deps);
  append(c, 'app.js', 'mine\n');
  // Another session in the same state folder, and another root with the session's id.
  await handle({ ...pre(c, 'T2'), session_id: 'S2' }, c.deps);
  await handle({ ...pre(other, 'T3'), session_id: SESSION }, { ...other.deps, base: c.base });
  append(other, 'app.js', 'theirs\n');

  c.findings.add(`${join(c.root, 'app.js')}:5`);
  await handle(stop(c), c.deps);
  assert.deepEqual(await ranges(c, 'app.js'), [{ start: 5, end: 5 }]);
  assert.equal(existsSync(folder(c, 'T1')), false);
  assert.ok(existsSync(bashDir('S2', 'T2', c.base)), 'another session is untouched');
  assert.ok(existsSync(folder(c, 'T3')), 'another root is untouched');
});

const RECORDED = / changed 1 file\(s\): 1 code recorded/g;

test('a Post and a Stop record a racing window once in every order', async () => {
  for (const order of ['stop first', 'post first', 'post claims, stop runs, post records']) {
    const c = setup({ BLACKDUCK_HOOK_LOG_LEVEL: 'debug' });
    c.findings.add(`${join(c.root, 'app.js')}:5`);
    await handle(pre(c, 'T1'), c.deps);
    append(c, 'app.js', 'r1\nr2\n');

    let out: Awaited<ReturnType<typeof handle>>;
    if (order === 'stop first') {
      out = await handle(stop(c), c.deps);
      await handle(post(c, 'T1'), c.deps);
    } else if (order === 'post first') {
      await handle(post(c, 'T1'), c.deps);
      out = await handle(stop(c), c.deps);
    } else {
      // The state a Post's claim leaves on disk before it records the window.
      const claimed = join(folder(c, 'T1'), 'pre.json');
      const taken = join(folder(c, 'T1'), 'pre.taken.json');
      renameSync(claimed, taken);
      out = await handle(stop(c), c.deps);
      assert.deepEqual(out, {}, `${order}: nothing is recorded yet`);
      renameSync(taken, claimed);
      await handle(post(c, 'T1'), c.deps);
      out = await handle(stop(c), c.deps);
    }

    assert.equal(out.decision, 'block', order);
    assert.match(out.reason!, /app\.js:5/, order);
    assert.deepEqual(await ranges(c, 'app.js'), [{ start: 5, end: 6 }], order);
    assert.equal(c.log().match(RECORDED)?.length, 1, order);
    assert.equal(existsSync(folder(c, 'T1')), false, order);
    assert.deepEqual(await listFailures(key(c), c.base), [], order);
  }
});

test('a Post and a Stop racing on one window record it once', async () => {
  const c = setup({ BLACKDUCK_HOOK_LOG_LEVEL: 'debug' });
  await handle(pre(c, 'T1'), c.deps);
  append(c, 'app.js', 'r1\nr2\n');
  const script = join(mkdtempSync(join(tmpdir(), 'bd-rec-run-')), 'run.mts');
  writeFileSync(
    script,
    `import { handle } from ${JSON.stringify(hookModule)};
const [input, base, , home] = process.argv.slice(2);
const finding = {
  id: 'rule',
  fingerprint: 'fp-app-5',
  title: 'Finding',
  severity: 'critical',
  cwe: ['78'],
  file: process.argv[4],
  startLine: 5,
  endLine: 5,
  message: 'Bad.',
  remediation: 'Fix.',
};
const runSigmaBatch = async (paths) => ({ status: 'ok', issues: paths.includes(finding.file) ? [finding] : [] });
await handle(JSON.parse(input), { base, env: { BLACKDUCK_HOME: home, BLACKDUCK_HOOK_LOG_LEVEL: 'debug' }, now: Date.now, runSigmaBatch });
`,
  );
  const run = (input: HookInput) =>
    new Promise<string>((done, fail) => {
      const child = spawn(process.execPath, [
        '--disable-warning=ExperimentalWarning',
        script,
        JSON.stringify(input),
        c.base,
        join(c.root, 'app.js'),
        c.home,
      ]);
      let err = '';
      child.stderr.on('data', (d) => (err += d));
      child.on('exit', (code) => (code === 0 ? done(err) : fail(new Error(`exit ${code}: ${err}`))));
    });
  const errors = await Promise.all([run(post(c, 'T1')), run(stop(c))]);
  assert.deepEqual(errors, ['', '']);
  assert.deepEqual(await ranges(c, 'app.js'), [{ start: 5, end: 6 }]);
  assert.equal(c.log().match(RECORDED)?.length, 1);
  assert.equal(existsSync(folder(c, 'T1')), false);
  assert.deepEqual(await listFailures(key(c), c.base), []);
});

test('a background window survives an allowing Stop', async () => {
  for (const atCap of [false, true]) {
    const c = setup();
    write(c, 'bg.py', '');
    write(c, 'b.py', 'x = 1\n');
    git(c.root, 'add', '-A');
    git(c.root, 'commit', '-q', '-m', 'files');
    await handle(pre(c, 'B1'), c.deps);
    await handle(post(c, 'B1', 'bx1'), c.deps);
    append(c, 'bg.py', 'a1\na2\n');
    const b = join(c.root, 'b.py');
    await writeEditUnlocked(key(c), { file: b, ranges: [{ start: 1, end: 1 }] }, c.base);
    if (atCap) writeFileSync(join(dirname(storeDir(key(c), c.base)), 'stop-cycles'), '3');

    const out = await handle(stop(c, [shell('bx1', 'run B1')]), c.deps);
    assert.equal(out.decision, undefined);
    assert.match(out.systemMessage!, DEFERRED);
    assert.deepEqual(await ranges(c, 'b.py'), undefined);
    assert.ok(existsSync(storeDir(key(c), c.base)), 'the object store stays');

    append(c, 'bg.py', 'a3\na4\na5\na6\n');
    c.findings.add(`${join(c.root, 'bg.py')}:1`);
    const last = await handle(stop(c, []), c.deps);
    assert.equal(last.decision, 'block');
    assert.deepEqual(await ranges(c, 'bg.py'), [{ start: 1, end: 6 }]);
    assert.doesNotMatch(`${last.reason}${last.systemMessage}`, /git snapshot failed/);
    assert.equal(existsSync(folder(c, 'B1')), false);
  }
});

test('recovery stops before the scan deadline', async () => {
  const c = setup({ BLACKDUCK_HOOK_LOG_LEVEL: 'debug' });
  await handle(pre(c, 'T1'), c.deps);
  append(c, 'app.js', 'one\n');
  await handle(pre(c, 'T2'), c.deps);
  append(c, 'app.js', 'two\n');
  const dirs = [folder(c, 'T1'), folder(c, 'T2')];
  const clock = c.clock;
  // The first read is the Stop's t0 and the next is window one's check; every later read is past the reserve.
  let reads = 0;
  const jumping = { ...c.deps, now: () => (++reads > 2 ? clock.value + 145_000 : clock.value) };

  await handle(stop(c), jumping);
  assert.equal(dirs.filter((d) => existsSync(d)).length, 1, 'one window recovered, one left in place');
  assert.match(c.log(), /recovery deferred: 1 window\(s\) left for the next Stop/);

  await handle(stop(c), { ...c.deps, now: () => clock.value });
  assert.equal(
    dirs.some((d) => existsSync(d)),
    false,
  );
});

test('no recovery while git scanning is off', async () => {
  const c = setup();
  await handle(pre(c, 'T1'), c.deps);
  write(c, 'ca.py', 'a = 1\nb = 2\n');
  const b = join(c.root, 'b.py');
  write(c, 'b.py', 'x = 1\n');
  await writeEditUnlocked(key(c), { file: b, ranges: [{ start: 1, end: 1 }] }, c.base);
  c.findings.add(`${b}:1`);

  const off = { ...c.deps, env: { ...c.deps.env, BLACKDUCK_SAST_DISABLE_GIT_SCAN: '1' } };
  const out = await handle(stop(c), off);
  assert.equal(out.decision, 'block');
  assert.match(out.reason!, /b\.py:1/);
  assert.equal(await ranges(c, 'ca.py'), undefined);
  assert.ok(existsSync(folder(c, 'T1')));

  c.findings.clear();
  await handle(stop(c), c.deps);
  assert.equal(existsSync(folder(c, 'T1')), false);
});
