import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { handle, INSTALL_FLAG, startInstall } from '../sast-hook.mts';
import { platformSuffix } from '../lib/bridge.mts';
import { serverOrigin, SESSION_BANNER, type HookInput } from '../lib/claude-code.mts';
import { setName } from '../lib/log.mts';
import { scanLinkPath } from '../lib/sigma-install.mts';
import type { Env, HookDeps, Issue } from '../lib/types.mts';
import { fakeBridge } from './fake-bridge.mts';
import { logEnv, readLogs } from './helpers/log-env.mts';

const SESSION = 'S1';
const hookScript = join(dirname(fileURLToPath(import.meta.url)), '..', 'sast-hook.mts');

const issue = (file: string, line: number): Issue => ({
  id: 'rule',
  fingerprint: `fp-${line}`,
  title: 'Finding',
  severity: 'critical',
  cwe: ['78'],
  file,
  startLine: line,
  endLine: line,
  message: 'Bad.',
  remediation: 'Fix.',
});

type Line = { level: string; session: string; turn: string; agent: string; msg: string };

const LINE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \[(\w+)\] session=(\S+) turn=(\S+) agent=(\S+) (.*)$/;
function parse(text: string): Line[] {
  return text
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      const m = LINE.exec(l);
      assert.ok(m, `prefixed line: ${l}`);
      return { level: m[1]!, session: m[2]!, turn: m[3]!, agent: m[4]!, msg: m[5]! };
    });
}

/** A non-git workspace, a temp Black Duck home logging at DEBUG, and a Sigma stub whose findings the test sets. */
function setup(extra: Env = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'bd-life-ws-')));
  const base = mkdtempSync(join(tmpdir(), 'bd-life-state-'));
  const logs = logEnv({ BLACKDUCK_HOOK_LOG_LEVEL: 'debug', ...extra });
  let lines: number[] = [];
  const deps: Partial<HookDeps> = {
    base,
    env: logs.env,
    startInstall: () => {},
    sigmaNote: async () => null,
    runSigmaBatch: async (paths) => ({ status: 'ok', issues: lines.map((l) => issue(paths[0]!, l)) }),
  };
  const event = (name: string, more: Partial<HookInput> = {}): HookInput => ({ hook_event_name: name, cwd: root, session_id: SESSION, ...more });
  // Writes the file and returns its PostToolUse Write event.
  const write = (name: string, more: Partial<HookInput> = {}): HookInput => {
    const file = join(root, name);
    const content = 'line1\nline2\nline3\n';
    writeFileSync(file, content);
    return event('PostToolUse', { tool_name: 'Write', tool_input: { file_path: file, content }, ...more });
  };
  return { root, logs, deps, event, write, findings: (l: number[]) => (lines = l), lines: () => parse(logs.read()) };
}

const sets = (home: string) => readdirSync(join(home, 'hook', 'logs')).filter((n) => n !== 'sessions').sort();

test('lifecycle: a prompt turn with an edit and a let-through Stop reads start to end in one log set', async () => {
  const c = setup();
  await handle(c.event('SessionStart', { source: 'startup' }), c.deps);
  await handle(c.event('UserPromptSubmit', { prompt_id: 'p1' }), c.deps);
  await handle(c.write('app.js', { prompt_id: 'p1' }), c.deps);
  assert.deepEqual(await handle(c.event('Stop', { prompt_id: 'p1' }), c.deps), {});

  assert.deepEqual(sets(c.logs.home), ['no-project']);
  const lines = c.lines();
  const info = lines.filter((l) => l.level === 'INFO').map((l) => l.msg);
  assert.match(info[0]!, /^session start source=startup workspace=\S+ project=none server=-$/);
  const started = info.indexOf('turn 1 started (prompt p1)');
  assert.ok(started > 0, 'the turn starts after the session start');
  assert.ok(info.findIndex((m) => m.startsWith('Write ')) > started, 'the edit result is inside the turn');
  assert.match(info.at(-1)!,/^turn 1 ended: stops=1 blocked=no scanned=1 findings=0 not_analysed=0 deferred=0$/);
  const fromStart = (l: Line) => l.msg.startsWith('session start') || l.msg.startsWith('SessionStart: ') || l.msg.startsWith('Sigma install ');
  for (const l of lines) assert.equal(l.turn, fromStart(l) ? '-' : '1', l.msg);
  for (const l of lines) assert.equal(l.session, SESSION);
});

test('lifecycle: a blocked Stop and its re-check are one turn', async () => {
  const c = setup();
  await handle(c.event('UserPromptSubmit', { prompt_id: 'p1' }), c.deps);
  await handle(c.write('app.js', { prompt_id: 'p1' }), c.deps);
  c.findings([2]);
  assert.equal((await handle(c.event('Stop', { prompt_id: 'p1', stop_hook_active: false }), c.deps)).decision, 'block');
  c.findings([]);
  assert.equal((await handle(c.event('Stop', { prompt_id: 'p1', stop_hook_active: true }), c.deps)).decision, undefined);

  const lines = c.lines();
  for (const l of lines.filter((x) => x.msg.startsWith('Stop: '))) assert.equal(l.turn, '1', l.msg);
  assert.ok(lines.some((l) => l.msg === 'Stop: stop (continuation: false)'));
  assert.ok(lines.some((l) => l.msg === 'Stop: stop (continuation: true)'));
  const ended = lines.filter((l) => /^turn \d+ ended/.test(l.msg));
  assert.deepEqual(
    ended.map((l) => `${l.turn} ${l.msg}`),
    ['1 turn 1 ended: stops=2 blocked=yes scanned=2 findings=0 not_analysed=0 deferred=0'],
  );
  assert.ok(!lines.some((l) => l.msg.includes('prompt changed')));
});

test('lifecycle: a turn without a prompt, and an interrupted turn, are opened and closed', async () => {
  const c = setup();
  await handle(c.write('app.js'), c.deps);
  let lines = c.lines();
  assert.equal(lines[0]!.msg, 'turn 1 started without a prompt (first event: PostToolUse)', 'before the event’s other entries');
  assert.ok(lines.slice(1).length > 0 && lines.slice(1).every((l) => l.msg.startsWith('PostToolUse: ') || /^Write \S+: /.test(l.msg)));

  const at = (msg: string) => c.lines().findIndex((l) => l.msg === msg);
  await handle(c.event('UserPromptSubmit', { prompt_id: 'p2' }), c.deps);
  assert.ok(at('turn 1 ended without outcome (no Stop before the next prompt)') >= 0);
  assert.ok(at('turn 1 ended without outcome (no Stop before the next prompt)') < at('turn 2 started (prompt p2)'));

  await handle(c.event('SessionStart', { source: 'resume' }), c.deps);
  assert.ok(at('turn 2 ended without outcome (no Stop before session resume)') >= 0);

  await handle(c.event('UserPromptSubmit', { prompt_id: 'p3' }), c.deps);
  await handle(c.event('SessionStart', { source: 'compact' }), c.deps);
  await handle(c.write('app.js', { prompt_id: 'p3' }), c.deps);
  lines = c.lines();
  const closedAt = at('turn 3 ended without outcome (no Stop before session compact)');
  const openedAt = at('turn 4 started without a prompt (first event: PostToolUse)');
  assert.ok(closedAt >= 0 && openedAt > closedAt);
  assert.equal(lines[closedAt]!.turn, '3');
  assert.equal(lines[openedAt]!.turn, '4');
});

test('lifecycle: subagent entries name the agent', async () => {
  const c = setup();
  const sub = { agent_id: 'a1', agent_type: 'Explore', prompt_id: 'p1' };
  await handle(c.event('UserPromptSubmit', { prompt_id: 'p1' }), c.deps);
  await handle(c.write('a.js', { prompt_id: 'p1' }), c.deps);
  await handle(c.write('b.js', sub), c.deps);
  assert.deepEqual(await handle(c.event('SubagentStop', sub), c.deps), {});
  await handle(c.write('c.js', { prompt_id: 'p1' }), c.deps);

  const lines = c.lines();
  const about = (name: string) => lines.filter((l) => l.msg.includes(`/${name}: `));
  for (const name of ['a.js', 'b.js', 'c.js']) assert.ok(about(name).length > 0, name);
  for (const l of [...about('a.js'), ...about('c.js')]) assert.equal(l.agent, 'main', l.msg);
  for (const l of about('b.js')) assert.equal(l.agent, 'Explore(a1)', l.msg);
  for (const l of lines) assert.equal(l.turn, '1', l.msg);
  assert.equal(lines.filter((l) => l.msg.startsWith('turn 1 started')).length, 1);
  assert.ok(!lines.some((l) => l.msg.includes('prompt changed')));
});

const SERVER = 'https://polaris.example';
const PROJECT_SET = setName({ kind: 'project', server: SERVER, application: 'app', project: 'proj' });

async function link(env: Env, root: string) {
  const file = await scanLinkPath(env, root);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ applicationName: 'app', projectName: 'proj', username: 'jdoe' }));
}

test("lifecycle: entries go to the linked project's log set, and a link switch is logged in both", async () => {
  const shared = setup({ POLARIS_SERVER_URL: SERVER });
  const { env, home } = shared.logs;
  const ws = () => realpathSync(mkdtempSync(join(tmpdir(), 'bd-life-ws-')));
  const prompt = (root: string, session: string) =>
    handle({ hook_event_name: 'UserPromptSubmit', cwd: root, session_id: session, prompt_id: 'p1' }, shared.deps);
  const [a, b, unlinked] = [ws(), ws(), ws()];
  await link(env, a);
  await link(env, b);
  await prompt(a, 'SA');
  await prompt(b, 'SB');
  await prompt(unlinked, 'SC');
  assert.deepEqual(sets(home), [PROJECT_SET, 'no-project'].sort());
  assert.deepEqual([...new Set(parse(readLogs(home, PROJECT_SET)).map((l) => l.session))].sort(), ['SA', 'SB']);
  assert.deepEqual([...new Set(parse(readLogs(home, 'no-project')).map((l) => l.session))], ['SC']);

  const c = setup({ POLARIS_SERVER_URL: SERVER });
  await handle(c.event('UserPromptSubmit', { prompt_id: 'p1' }), c.deps);
  assert.deepEqual(sets(c.logs.home), ['no-project']);
  await link(c.logs.env, c.root);
  await handle(c.write('app.js', { prompt_id: 'p1' }), c.deps);
  const before = parse(c.logs.read('no-project'));
  const after = parse(c.logs.read(PROJECT_SET));
  assert.equal(before.at(-1)!.msg, `log set changed from no-project to ${PROJECT_SET} (project app/proj on ${SERVER})`);
  assert.equal(before.at(-1)!.turn, '1');
  assert.equal(after[0]!.msg, `log set changed from no-project to ${PROJECT_SET}`);
  assert.ok(after.some((l) => l.msg.startsWith('PostToolUse: Write ')), 'the event’s entries are in the project set');
  assert.ok(!before.some((l) => l.msg.startsWith('PostToolUse: ')), 'and not in no-project');

  await handle(c.event('Stop', { prompt_id: 'p1' }), c.deps);
  assert.equal(parse(c.logs.read('no-project')).length, before.length, 'later entries go to the project set only');
  assert.ok(parse(c.logs.read(PROJECT_SET)).some((l) => l.msg.startsWith('turn 1 ended')));
  assert.equal(parse(c.logs.read(PROJECT_SET)).filter((l) => l.msg.startsWith('log set changed')).length, 1, 'one switch');
});

test("lifecycle: the background install logs to its session's log set", async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'bd-life-home-')));
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'bd-life-ws-')));
  const sigma = join(home, 'tools', 'sigma', '2026.9.1', 'sigma');
  mkdirSync(dirname(sigma), { recursive: true });
  writeFileSync(sigma, '');
  const bridgeDir = join(home, 'mcp', 'bridge', `bridge-cli-thin-client-3.0.199-${platformSuffix()}`);
  mkdirSync(bridgeDir, { recursive: true });
  writeFileSync(join(home, 'mcp', 'bridge', '.bridge-version'), '3.0.199');
  const wf = join(home, 'mcp', 'innerloop', 'workflows', 'polaris-install-tools', 'versions', '0.0.17');
  mkdirSync(wf, { recursive: true });
  writeFileSync(join(wf, 'workflow.json'), '{}');
  fakeBridge(bridgeDir, { out: JSON.stringify({ data: { sigma: { execution: { path: sigma }, id: 'sigma:2026.9.1', exitCode: 0 } } }) });
  const env: Env = { BLACKDUCK_HOME: home, POLARIS_SERVER_URL: SERVER, POLARIS_ACCESS_TOKEN: 'tok-SECRET-321', BLACKDUCK_HOOK_LOG_LEVEL: 'debug' };
  await link(env, root);

  const run = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', hookScript, INSTALL_FLAG, root, 'S1'], {
    encoding: 'utf8',
    env: { ...env, PATH: process.env.PATH },
  });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(sets(home), [PROJECT_SET]);
  const lines = parse(readLogs(home, PROJECT_SET));
  assert.ok(lines.some((l) => l.level === 'INFO' && /^Sigma install: installed /.test(l.msg)), lines.map((l) => l.msg).join('\n'));
  for (const l of lines) {
    assert.deepEqual([l.session, l.turn, l.agent], ['S1', '-', 'install'], l.msg);
    assert.match(l.msg, /^Sigma install/);
  }

  const spawned: string[][] = [];
  startInstall('/work', 'S1', (_cmd, args) => {
    spawned.push(args);
    return { on: () => {}, unref: () => {} };
  });
  assert.deepEqual(spawned[0]!.slice(2), [INSTALL_FLAG, '/work', 'S1']);
  assert.equal(spawned[0]![4], 'S1', 'the session is argv[4] of the install process');

  const c = setup();
  const started: Array<[string, string | undefined]> = [];
  await handle(c.event('SessionStart', { source: 'startup' }), { ...c.deps, startInstall: (r, s) => void started.push([r, s]) });
  assert.deepEqual(started, [[c.root, SESSION]]);
});

test('lifecycle: unreadable input and a crash are logged at ERROR without a session', async () => {
  const { env, home } = logEnv({ BLACKDUCK_HOOK_LOG_LEVEL: 'debug' });
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'bd-life-cwd-')));
  const run = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', hookScript], {
    cwd,
    input: '{not json',
    encoding: 'utf8',
    env: { ...env, PATH: process.env.PATH },
  });
  assert.equal(run.status, 0);
  assert.equal(run.stdout, '{}\n');
  assert.match(run.stderr, /^\[blackduck-sast\] SyntaxError: [^\n]*\n(\s+at [^\n]+\n)+$/);
  const unreadable = '[ERROR] session=- turn=- agent=- hook input unreadable (SyntaxError, 9 bytes)';
  assert.ok(readLogs(home, 'no-project').includes(unreadable));
  assert.ok(readLogs(home, 'no-project', 'hook-error.log').includes(unreadable));
  assert.match(readLogs(home, 'no-project'), /\[DEBUG\] session=- turn=- agent=- hook input parse error: /);
  assert.doesNotMatch(readLogs(home, 'no-project', 'hook-error.log'), /parse error/);

  const c = setup();
  await handle(c.write('app.js'), c.deps);
  const boom = new Error('boom');
  await assert.rejects(handle(c.event('Stop'), { ...c.deps, runSigmaBatch: async () => Promise.reject(boom) }), (err) => err === boom);
  for (const file of ['hook.log', 'hook-error.log']) {
    const lines = readLogs(c.logs.home, 'no-project', file).split('\n');
    const at = lines.findIndex((l) => l.endsWith('[ERROR] session=S1 turn=1 agent=main unexpected error: Error'));
    assert.ok(at >= 0, file);
    assert.match(lines[at + 1]!, /\[ERROR\] session=S1 turn=1 agent=main at .*\.mts:\d+:\d+/, file);
    assert.ok(!lines.filter((l) => l.includes('[ERROR]')).some((l) => l.includes('boom')), `${file}: no message at ERROR`);
  }
  assert.match(c.logs.read('no-project'), /\[DEBUG\] session=S1 turn=1 agent=main Stop: error message: boom$/m);
});

test('lifecycle: a malformed server URL is logged as invalid and leaves the session start output alone', async () => {
  assert.equal(serverOrigin('https://p.example/x?y=1'), 'https://p.example');
  for (const bad of ['polaris.example', 'polaris.example:443', '', 'u:pw@host']) assert.equal(serverOrigin(bad), 'invalid', bad);

  const c = setup({ POLARIS_SERVER_URL: 'polaris.example', BLACKDUCK_HOOK_LOG_LEVEL: 'info' });
  const roots: string[] = [];
  const out = await handle(c.event('SessionStart', { source: 'startup' }), {
    ...c.deps,
    startInstall: (root) => void roots.push(root),
    sigmaNote: async () => 'NOTE',
  });
  assert.equal(out.systemMessage, `${SESSION_BANNER} NOTE`);
  assert.deepEqual(roots, [c.root]);
  const start = c.lines().filter((l) => l.msg.startsWith('session start '));
  assert.equal(start.length, 1);
  assert.match(start[0]!.msg, / server=invalid$/);
  assert.doesNotMatch(c.logs.read(), /polaris\.example/);
});
