import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { handle, INSTALL_FLAG, startInstall } from '../../plugins/blackduck/scripts/sast-hook.mts';
import { platformSuffix, serverOrigin } from '../../plugins/blackduck/scripts/lib/bridge.mts';
import { SESSION_BANNER, type HookInput } from '../../plugins/blackduck/scripts/lib/claude-code.mts';
import { setName } from '../../plugins/blackduck/scripts/lib/log.mts';
import { scanLinkPath } from '../../plugins/blackduck/scripts/lib/sigma-install.mts';
import type { Env, HookDeps, Issue } from '../../plugins/blackduck/scripts/lib/types.mts';
import { fakeBridge } from './fake-bridge.mts';
import { runHook, runNode } from './helpers/hook-process.mts';
import { logEnv, readLogs } from './helpers/log-env.mts';

const SESSION = 'S1';
const hookScript = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'plugins',
  'blackduck',
  'scripts',
  'sast-hook.mts',
);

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
  const event = (name: string, more: Partial<HookInput> = {}): HookInput => ({
    hook_event_name: name,
    cwd: root,
    session_id: SESSION,
    ...more,
  });
  // Writes the file and returns its PostToolUse Write event.
  const write = (name: string, more: Partial<HookInput> = {}): HookInput => {
    const file = join(root, name);
    const content = 'line1\nline2\nline3\n';
    writeFileSync(file, content);
    return event('PostToolUse', { tool_name: 'Write', tool_input: { file_path: file, content }, ...more });
  };
  return { root, logs, deps, event, write, findings: (l: number[]) => (lines = l), lines: () => parse(logs.read()) };
}

const sets = (home: string) =>
  readdirSync(join(home, 'hook', 'logs'))
    .filter((n) => n !== 'sessions')
    .sort();

test('lifecycle: a prompt turn with an edit and a let-through Stop reads start to end in one log set', async () => {
  const c = setup();
  await handle(c.event('SessionStart', { source: 'startup' }), c.deps);
  await handle(c.write('app.js', { prompt_id: 'p1' }), c.deps);
  assert.deepEqual(await handle(c.event('Stop', { prompt_id: 'p1' }), c.deps), {});

  assert.deepEqual(sets(c.logs.home), ['no-project']);
  const lines = c.lines();
  const info = lines.filter((l) => l.level === 'INFO').map((l) => l.msg);
  assert.match(info[0]!, /^session start source=startup workspace=\S+ project=none server=-$/);
  const started = info.indexOf('turn 1 started (prompt p1)');
  assert.ok(started > 0, 'the turn starts after the session start');
  assert.ok(info.findIndex((m) => m.startsWith('Write ')) > started, 'the edit result is inside the turn');
  assert.match(info.at(-1)!, /^turn 1 ended: stops=1 blocked=no scanned=1 findings=0 not_analysed=0 deferred=0$/);
  const fromStart = (l: Line) =>
    l.msg.startsWith('session start') || l.msg.startsWith('SessionStart: ') || l.msg.startsWith('Sigma install ');
  for (const l of lines) assert.equal(l.turn, fromStart(l) ? '-' : '1', l.msg);
  for (const l of lines) assert.equal(l.session, SESSION);
});

test('lifecycle: a blocked Stop and its re-check are one turn', async () => {
  const c = setup();
  await handle(c.write('app.js', { prompt_id: 'p1' }), c.deps);
  c.findings([2]);
  assert.equal((await handle(c.event('Stop', { prompt_id: 'p1', stop_hook_active: false }), c.deps)).decision, 'block');
  c.findings([]);
  assert.equal(
    (await handle(c.event('Stop', { prompt_id: 'p1', stop_hook_active: true }), c.deps)).decision,
    undefined,
  );

  const lines = c.lines();
  for (const l of lines.filter((x) => x.msg.startsWith('Stop: '))) assert.equal(l.turn, '1', l.msg);
  assert.ok(lines.some((l) => l.msg === 'Stop: stop (continuation: false)'));
  assert.ok(lines.some((l) => l.msg === 'Stop: stop (continuation: true)'));
  const ended = lines.filter((l) => /^turn \d+ ended/.test(l.msg));
  assert.deepEqual(
    ended.map((l) => `${l.turn} ${l.msg}`),
    ['1 turn 1 ended: stops=2 blocked=yes scanned=2 findings=0 not_analysed=0 deferred=0'],
  );
  assert.ok(!lines.some((l) => l.msg.includes('ended without outcome')));
});

const RETIRED = /without a prompt|next prompt|prompt changed/;

test('lifecycle: a turn opens at its first event, and an interrupted turn is closed', async () => {
  const c = setup();
  await handle(c.write('app.js', { prompt_id: 'p1' }), c.deps);
  let lines = c.lines();
  assert.equal(lines[0]!.msg, 'turn 1 started (prompt p1)', 'before the event’s other entries');
  assert.ok(
    lines.slice(1).length > 0 &&
      lines.slice(1).every((l) => l.msg.startsWith('PostToolUse: ') || /^Write \S+: /.test(l.msg)),
  );

  const at = (msg: string) => c.lines().findIndex((l) => l.msg === msg);
  await handle(c.write('app.js', { prompt_id: 'p2' }), c.deps);
  assert.ok(at('turn 1 ended without outcome (no Stop before the next turn)') >= 0);
  assert.ok(at('turn 1 ended without outcome (no Stop before the next turn)') < at('turn 2 started (prompt p2)'));

  await handle(c.event('SessionStart', { source: 'resume' }), c.deps);
  assert.ok(at('turn 2 ended without outcome (no Stop before session resume)') >= 0);

  await handle(c.write('app.js', { prompt_id: 'p3' }), c.deps);
  assert.ok(at('turn 3 started (prompt p3)') >= 0);
  await handle(c.event('SessionStart', { source: 'compact' }), c.deps);
  await handle(c.write('app.js', { prompt_id: 'p3' }), c.deps);
  lines = c.lines();
  const closedAt = at('turn 3 ended without outcome (no Stop before session compact)');
  const openedAt = at('turn 4 started (prompt p3)');
  assert.ok(closedAt >= 0 && openedAt > closedAt);
  assert.equal(lines[closedAt]!.turn, '3');
  assert.equal(lines[openedAt]!.turn, '4');

  await handle(c.event('Stop', { prompt_id: 'p3' }), c.deps);
  await handle(c.write('app.js'), c.deps);
  assert.ok(
    at('turn 5 started (prompt -)') >
      at('turn 4 ended: stops=1 blocked=no scanned=1 findings=0 not_analysed=0 deferred=0'),
  );
  for (const l of c.lines()) assert.doesNotMatch(l.msg, RETIRED);

  // Two processes opening the same turn at once: its start is still its first line, and there is one.
  for (let round = 0; round < 5; round++) {
    const r = setup();
    await handle(r.write('app.js', { prompt_id: 'p1' }), r.deps);
    await handle(r.event('Stop', { prompt_id: 'p1' }), r.deps);
    const env = { ...r.logs.env, TMPDIR: mkdtempSync(join(tmpdir(), 'bd-life-tmp-')) };
    await Promise.all([
      runHook(r.write('a.js', { prompt_id: 'p2' }), env),
      runHook(r.write('b.js', { prompt_id: 'p2' }), env),
    ]);
    const second = r.lines().filter((l) => l.turn === '2');
    assert.equal(second[0]!.msg, 'turn 2 started (prompt p2)', `round ${round}`);
    assert.equal(second.filter((l) => l.msg.startsWith('turn 2 started')).length, 1, `round ${round}`);
    for (const l of r.lines()) assert.doesNotMatch(l.msg, RETIRED);
  }
});

test('lifecycle: subagent entries name the agent', async () => {
  const c = setup();
  const sub = { agent_id: 'a1', agent_type: 'Explore', prompt_id: 'p1' };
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
  assert.ok(!lines.some((l) => l.msg.includes('ended without outcome')));

  // A background subagent keeps working under the earlier prompt_id after the user's next prompt.
  const b = setup();
  const bg = { agent_id: 'bg1', agent_type: 'general-purpose', prompt_id: 'p1' };
  await handle(b.write('a.js', { prompt_id: 'p1' }), b.deps);
  await handle(b.event('Stop', { prompt_id: 'p1' }), b.deps);
  await handle(b.write('b.js', { prompt_id: 'p2' }), b.deps);
  await handle(b.write('c.js', bg), b.deps);
  await handle(b.write('d.js', { prompt_id: 'p2' }), b.deps);
  await handle(b.write('e.js', bg), b.deps);
  b.findings([2]);
  assert.equal((await handle(b.event('Stop', { prompt_id: 'p2' }), b.deps)).decision, 'block');
  b.findings([]);
  await handle(b.write('f.js', bg), b.deps);
  assert.equal(
    (await handle(b.event('Stop', { prompt_id: 'p2', stop_hook_active: true }), b.deps)).decision,
    undefined,
  );

  const all = b.lines();
  const from = all.findIndex((l) => l.msg === 'turn 2 started (prompt p2)');
  assert.ok(from >= 0);
  for (const l of all.slice(from)) assert.equal(l.turn, '2', l.msg);
  assert.ok(
    all.slice(from).some((l) => l.agent === 'general-purpose(bg1)'),
    'the subagent’s entries are in turn 2',
  );
  assert.equal(all.filter((l) => l.msg.startsWith('turn 2 started')).length, 1);
  assert.equal(all.filter((l) => /^turn 2 ended: stops=2 blocked=yes /.test(l.msg)).length, 1);
  assert.ok(!all.some((l) => l.msg.includes('ended without outcome')));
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
  // A Write of a file that is not code: an event that writes one result line and nothing else.
  const note = (root: string, session: string) => ({
    hook_event_name: 'PostToolUse',
    tool_name: 'Write',
    tool_input: { file_path: join(root, 'note') },
    cwd: root,
    session_id: session,
    prompt_id: 'p1',
  });
  const prompt = (root: string, session: string) => handle(note(root, session), shared.deps);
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
  await handle(note(c.root, SESSION), c.deps);
  assert.deepEqual(sets(c.logs.home), ['no-project']);
  await link(c.logs.env, c.root);
  await handle(c.write('app.js', { prompt_id: 'p1' }), c.deps);
  const before = parse(c.logs.read('no-project'));
  const after = parse(c.logs.read(PROJECT_SET));
  assert.equal(before.at(-1)!.msg, `log set changed from no-project to ${PROJECT_SET} (project app/proj on ${SERVER})`);
  assert.equal(before.at(-1)!.turn, '1');
  assert.equal(after[0]!.msg, `log set changed from no-project to ${PROJECT_SET}`);
  assert.ok(
    after.some((l) => l.msg.startsWith('PostToolUse: Write ')),
    'the event’s entries are in the project set',
  );
  assert.ok(!before.some((l) => l.msg.startsWith('PostToolUse: ')), 'and not in no-project');

  await handle(c.event('Stop', { prompt_id: 'p1' }), c.deps);
  assert.equal(parse(c.logs.read('no-project')).length, before.length, 'later entries go to the project set only');
  assert.ok(parse(c.logs.read(PROJECT_SET)).some((l) => l.msg.startsWith('turn 1 ended')));
  assert.equal(
    parse(c.logs.read(PROJECT_SET)).filter((l) => l.msg.startsWith('log set changed')).length,
    1,
    'one switch',
  );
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
  const wf = join(home, 'mcp', 'innerloop', 'workflows', 'polaris-install-tools', 'versions', '0.0.22');
  mkdirSync(wf, { recursive: true });
  writeFileSync(join(wf, 'workflow.json'), '{}');
  fakeBridge(bridgeDir, {
    out: JSON.stringify({ data: { sigma: { execution: { path: sigma }, id: 'sigma:2026.9.1', exitCode: 0 } } }),
  });
  const env: Env = {
    BLACKDUCK_HOME: home,
    POLARIS_SERVER_URL: SERVER,
    POLARIS_ACCESS_TOKEN: 'tok-SECRET-321',
    BLACKDUCK_HOOK_LOG_LEVEL: 'debug',
  };
  await link(env, root);

  const run = spawnSync(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', hookScript, INSTALL_FLAG, root, 'S1'],
    {
      encoding: 'utf8',
      env: { ...env, PATH: process.env.PATH },
    },
  );
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(sets(home), [PROJECT_SET]);
  const lines = parse(readLogs(home, PROJECT_SET));
  assert.ok(
    lines.some((l) => l.level === 'INFO' && /^Sigma install: installed /.test(l.msg)),
    lines.map((l) => l.msg).join('\n'),
  );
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
  await handle(c.event('SessionStart', { source: 'startup' }), {
    ...c.deps,
    startInstall: (r, s) => void started.push([r, s]),
  });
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
  await assert.rejects(
    handle(c.event('Stop'), { ...c.deps, runSigmaBatch: async () => Promise.reject(boom) }),
    (err) => err === boom,
  );
  for (const file of ['hook.log', 'hook-error.log']) {
    const lines = readLogs(c.logs.home, 'no-project', file).split('\n');
    const at = lines.findIndex((l) => l.endsWith('[ERROR] session=S1 turn=1 agent=main unexpected error: Error'));
    assert.ok(at >= 0, file);
    assert.match(lines[at + 1]!, /\[ERROR\] session=S1 turn=1 agent=main at .*\.mts:\d+:\d+/, file);
    assert.ok(
      !lines.filter((l) => l.includes('[ERROR]')).some((l) => l.includes('boom')),
      `${file}: no message at ERROR`,
    );
  }
  assert.match(c.logs.read('no-project'), /\[DEBUG\] session=S1 turn=1 agent=main Stop: error message: boom$/m);
});

test('lifecycle: a malformed server URL is logged as invalid and leaves the session start output alone', async () => {
  assert.equal(serverOrigin('https://p.example/x?y=1'), 'https://p.example');
  for (const bad of ['polaris.example', 'polaris.example:443', '', 'u:pw@host'])
    assert.equal(serverOrigin(bad), 'invalid', bad);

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

const isRoot = process.getuid?.() === 0;

test("lifecycle: the hook's outputs are the same when the log root cannot be written", async () => {
  // One process per run: the log writer gives up waiting once per process.
  const script = join(mkdtempSync(join(tmpdir(), 'bd-life-run-')), 'run.mts');
  writeFileSync(
    script,
    `import { chmodSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { handle } from ${JSON.stringify(new URL('../../plugins/blackduck/scripts/sast-hook.mts', import.meta.url).href)};
const [home, root, base, mode] = process.argv.slice(2);
const logs = join(home, 'hook', 'logs');
const set = join(logs, 'no-project');
if (mode === 'file') {
  mkdirSync(join(home, 'hook'), { recursive: true });
  writeFileSync(logs, '');
} else if (mode === 'read-only') {
  mkdirSync(set, { recursive: true });
  const lock = join(set, 'hook.log.lock');
  writeFileSync(lock, '');
  const old = new Date(Date.now() - 6000);
  utimesSync(lock, old, old);
  chmodSync(set, 0o500);
  chmodSync(logs, 0o500);
}
let lines = [];
const issue = (file, line) => ({ id: 'rule', fingerprint: 'fp-' + line, title: 'Finding', severity: 'critical', cwe: ['78'], file, startLine: line, endLine: line, message: 'Bad.', remediation: 'Fix.' });
const deps = {
  base,
  env: { BLACKDUCK_HOME: home },
  startInstall: () => {},
  sigmaNote: async () => null,
  runSigmaBatch: async (paths) => ({ status: 'ok', issues: lines.map((l) => issue(paths[0], l)) }),
};
const ev = (name, more = {}) => ({ hook_event_name: name, cwd: root, session_id: 'S-root', ...more });
const outputs = [];
const ms = [];
const step = async (input) => {
  const started = Date.now();
  outputs.push(await handle(input, deps));
  ms.push(Date.now() - started);
};
const file = join(root, 'app.js');
const content = 'line1\\nline2\\nline3\\n';
writeFileSync(file, content);
await step(ev('SessionStart', { source: 'startup' }));
await step(ev('PostToolUse', { tool_name: 'Write', tool_input: { file_path: file, content }, prompt_id: 'p1' }));
lines = [2];
await step(ev('Stop', { prompt_id: 'p1', stop_hook_active: false }));
lines = [];
await step(ev('Stop', { prompt_id: 'p1', stop_hook_active: true }));
if (mode === 'read-only') {
  chmodSync(logs, 0o700);
  chmodSync(set, 0o700);
}
console.log(JSON.stringify({ outputs: JSON.parse(JSON.stringify(outputs).replaceAll(root, '<root>')), ms }));
`,
  );
  const run = async (mode: string) => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'bd-life-home-')));
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'bd-life-ws-')));
    const base = mkdtempSync(join(tmpdir(), 'bd-life-state-'));
    return {
      home,
      ...(JSON.parse(await runNode(script, [home, root, base, mode])) as { outputs: unknown[]; ms: number[] }),
    };
  };
  const working = await run('working');
  assert.equal((working.outputs[2] as { decision?: string }).decision, 'block', 'the sequence blocks once');
  assert.match(readLogs(working.home, 'no-project'), /turn 1 ended: stops=2 blocked=yes/);
  for (const mode of isRoot ? ['file'] : ['file', 'read-only']) {
    const broken = await run(mode);
    assert.deepEqual(broken.outputs, working.outputs, mode);
    for (const [i, ms] of broken.ms.entries())
      assert.ok(ms - working.ms[i]! <= 2000, `${mode}: event ${i} took ${ms} ms against ${working.ms[i]} ms`);
  }
});
