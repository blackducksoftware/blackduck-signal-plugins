import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { platformSuffix } from '../lib/bridge.mts';
import { withInstallLock } from '../lib/install-lock.mts';
import { installLockPath, installSigma, readScanLink, recordKey, recordPath, resolveSigma, scanLinkPath } from '../lib/sigma-install.mts';
import type { Env } from '../lib/types.mts';
import { startInstall } from '../sast-hook.mts';
import { fakeBridge, readCalls } from './fake-bridge.mts';

const scratch = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));
const TOKEN = 'tok-SECRET-456';
const LINK = { applicationName: 'app', projectName: 'proj', username: 'jdoe' };

type Fixture = { env: Env; root: string; home: string; sigma: string; bridge: ReturnType<typeof fakeBridge>; log: string[]; logger: (m: string) => Promise<void> };

/** An MCP home with a Bridge, the install workflow, a /scan link for `root`, and a fake Bridge that reports `sigma`. */
function setup(opts: { code?: number; stdout?: string; sleepMs?: number; link?: boolean; workflow?: boolean } = {}): Fixture {
  const home = scratch('bd-inst-home-');
  const root = scratch('bd-inst-ws-');
  const sigma = join(home, 'tools', 'sigma', '2026.9.1', 'sigma');
  mkdirSync(join(sigma, '..'), { recursive: true });
  writeFileSync(sigma, '');
  const env: Env = { BLACKDUCK_HOME: home, POLARIS_SERVER_URL: 'https://polaris.example', POLARIS_ACCESS_TOKEN: TOKEN };
  const bridgeDir = join(home, 'mcp', 'bridge', `bridge-cli-thin-client-3.0.199-${platformSuffix()}`);
  mkdirSync(bridgeDir, { recursive: true });
  writeFileSync(join(home, 'mcp', 'bridge', '.bridge-version'), '3.0.199');
  const out = JSON.stringify({ data: { sigma: { execution: { path: sigma }, id: 'sigma:2026.9.1', exitCode: 0 } } });
  const bridge = fakeBridge(bridgeDir, { code: opts.code ?? 0, out, stdout: opts.stdout ?? '', sleepMs: opts.sleepMs ?? 0 });
  if (opts.workflow !== false) {
    const wf = join(home, 'mcp', 'innerloop', 'workflows', 'polaris-install-tools', 'versions', '0.0.17');
    mkdirSync(wf, { recursive: true });
    writeFileSync(join(wf, 'workflow.json'), '{}');
  }
  const log: string[] = [];
  const fx = { env, root, home, sigma, bridge, log, logger: async (m: string) => void log.push(m) };
  if (opts.link !== false) link(fx);
  return fx;
}

function link(fx: { env: Env; root: string }) {
  const name = fx.root.split('/').pop()!.replace(/[^A-Za-z0-9._-]/g, '_');
  const hash = createHash('sha256').update(fx.root).digest('hex').slice(0, 16);
  const dir = join(fx.env.BLACKDUCK_HOME!, 'mcp', 'projects', `${name}-${hash}`, 'polaris');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'polaris-init-state.json'), JSON.stringify(LINK));
}

const records = (env: Env) => JSON.parse(readFileSync(recordPath(env), 'utf8'));

test('sigma-install: readScanLink finds the MCP link file by real path and builds the bdagent_ branch', async () => {
  const home = scratch('bd-link-home-');
  const parent = scratch('bd-link-ws-');
  const root = join(parent, 'My Proj');
  mkdirSync(root);
  const env = { BLACKDUCK_HOME: home };
  const hash = createHash('sha256').update(root).digest('hex').slice(0, 16);
  const expected = join(home, 'mcp', 'projects', `My_Proj-${hash}`, 'polaris', 'polaris-init-state.json');
  assert.equal(await scanLinkPath(env, root), expected);
  assert.equal(await readScanLink(env, root), null);

  mkdirSync(join(expected, '..'), { recursive: true });
  writeFileSync(expected, JSON.stringify({ ...LINK, applicationId: 'x' }));
  assert.deepEqual(await readScanLink(env, root), { applicationName: 'app', projectName: 'proj', branchName: 'bdagent_jdoe' });

  const alias = join(scratch('bd-link-alias-'), 'alias');
  symlinkSync(root, alias);
  assert.equal(await scanLinkPath(env, alias), expected);
});

test('sigma-install: installSigma sends no version, onboarding true and the link names', async () => {
  const fx = setup({ stdout: 'x\nBeginning download for sigma (115MB)\ny\n' });
  const result = await installSigma(fx.env, fx.root, fx.logger);
  assert.deepEqual(result, { ok: true, path: fx.sigma, version: '2026.9.1', downloaded: true });

  const [call] = readCalls(fx.bridge.calls);
  assert.equal(call.argv[1], 'polaris-install-tools@0.0.17');
  const { data } = JSON.parse(call.input);
  assert.deepEqual(data, {
    polaris: {
      serverUrl: 'https://polaris.example',
      application: { name: 'app' },
      project: { name: 'proj' },
      branch: { name: 'bdagent_jdoe' },
      onboarding: true,
      core: { install: { tools: ['sigma'] } },
    },
  });
  assert.doesNotMatch(call.input, /version|toolIds/);
  assert.equal(call.token, TOKEN);

  const key = recordKey('https://polaris.example', { ...LINK, branchName: '' });
  assert.equal(records(fx.env)[key].path, fx.sigma);
  assert.equal(records(fx.env)[key].version, '2026.9.1');

  const again = setup({ stdout: '"Sigma" tool is already installed...\n' });
  assert.deepEqual(await installSigma(again.env, again.root), { ok: true, path: again.sigma, version: '2026.9.1', downloaded: false });

  for (const text of [readFileSync(recordPath(fx.env), 'utf8'), fx.log.join('\n'), call.argv.join(' ')]) assert.ok(!text.includes(TOKEN));
  assert.match(fx.log.join('\n'), /installed .* version 2026\.9\.1 \(downloaded\)/);
});

test('sigma-install: installSigma reports missing prerequisites without calling Bridge', async () => {
  const cases: Array<[string, (fx: Fixture) => void, RegExp]> = [
    ['no URL', (fx) => delete fx.env.POLARIS_SERVER_URL, /POLARIS_SERVER_URL/],
    ['no token', (fx) => (fx.env.POLARIS_ACCESS_TOKEN = '  '), /POLARIS_ACCESS_TOKEN/],
    ['no link', () => {}, /\/scan/],
    ['no Bridge', (fx) => writeFileSync(join(fx.home, 'mcp', 'bridge', '.bridge-version'), '9.9.9'), /Bridge CLI not found/],
    ['no workflow', () => {}, /polaris-install-tools workflow/],
  ];
  for (const [name, change, failure] of cases) {
    const fx = setup({ link: name !== 'no link', workflow: name !== 'no workflow' });
    change(fx);
    const result = await installSigma(fx.env, fx.root, fx.logger);
    assert.equal(result.ok, false, name);
    if (result.ok) continue;
    assert.match(result.failures.join('; '), failure, name);
    if (name === 'no link') assert.ok(result.missing.some((p) => p.endsWith('polaris-init-state.json')));
    if (name === 'no Bridge') assert.ok(result.missing.some((p) => p.includes('bridge-cli-thin-client-9.9.9')));
    if (name === 'no workflow') assert.ok(result.missing.some((p) => p.endsWith(join('workflows', 'polaris-install-tools'))));
    assert.deepEqual(readCalls(fx.bridge.calls), [], `${name}: Bridge never ran`);
  }
});

test('sigma-install: two concurrent installs serialise on the install lock', async () => {
  const fx = setup({ sleepMs: 300 });
  const [a, b] = await Promise.all([installSigma(fx.env, fx.root), installSigma(fx.env, fx.root)]);
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  const [x, y] = readCalls(fx.bridge.calls).sort((p, q) => p.start - q.start);
  assert.ok(x.end <= y.start, `runs overlap: ${JSON.stringify([x, y])}`);

  // A lock left by a dead process is taken over.
  const lock = `${installLockPath(fx.env)}.lock`;
  const dead = spawn(process.execPath, ['-e', '']);
  await new Promise((r) => dead.on('exit', r));
  writeFileSync(lock, JSON.stringify({ pid: dead.pid, startedAt: new Date().toISOString() }));
  assert.equal((await installSigma(fx.env, fx.root, undefined, { lock: { pollMs: 20, timeoutMs: 2_000 } })).ok, true);
  assert.equal(existsSync(lock), false);

  // A live, young lock is waited on, and the waiter gives up without installing unlocked.
  const live = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)']);
  try {
    writeFileSync(lock, JSON.stringify({ pid: live.pid, startedAt: new Date().toISOString() }));
    const before = readCalls(fx.bridge.calls).length;
    const waited = await installSigma(fx.env, fx.root, undefined, { lock: { pollMs: 20, timeoutMs: 300 } });
    assert.equal(waited.ok, false);
    assert.match(!waited.ok ? waited.failures.join() : '', /timed out waiting/);
    assert.equal(readCalls(fx.bridge.calls).length, before);
    assert.ok(existsSync(lock), 'the live lock is left alone');
  } finally {
    live.kill();
  }
});

test('sigma-install: withInstallLock removes only its own lock', async () => {
  const path = join(scratch('bd-lock-'), 'l');
  const result = await withInstallLock(path, async () => {
    writeFileSync(`${path}.lock`, JSON.stringify({ pid: process.pid + 1, startedAt: new Date().toISOString() }));
    return 1;
  });
  assert.deepEqual(result, { locked: true, value: 1 });
  assert.equal(existsSync(`${path}.lock`), true);
});

test('sigma-install: the detached install child returns at once and writes the record later', async () => {
  const fx = setup({ sleepMs: 1_000 });
  const saved = { ...process.env };
  Object.assign(process.env, fx.env);
  const started = Date.now();
  try {
    startInstall(fx.root);
  } finally {
    for (const k of Object.keys(fx.env)) if (saved[k] === undefined) delete process.env[k];
    Object.assign(process.env, saved);
  }
  assert.ok(Date.now() - started < 500, 'startInstall does not wait');
  assert.equal(existsSync(recordPath(fx.env)), false);
  const deadline = Date.now() + 20_000;
  while (!existsSync(recordPath(fx.env)) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  assert.ok(Object.values(records(fx.env)).some((r: any) => r.path === fx.sigma));
});

test('sigma-install: resolveSigma honours BLACKDUCK_SIGMA_PATH without installing', async () => {
  const fx = setup();
  assert.deepEqual(await resolveSigma({ ...fx.env, BLACKDUCK_SIGMA_PATH: fx.sigma }, fx.root), { path: fx.sigma, source: 'override' });
  const gone = join(fx.home, 'nope');
  const missing = await resolveSigma({ ...fx.env, BLACKDUCK_SIGMA_PATH: gone }, fx.root);
  assert.ok('missing' in missing && missing.missing[0] === gone);
  assert.deepEqual(readCalls(fx.bridge.calls), []);
});

test('sigma-install: resolveSigma uses the recorded Sigma, and installs when there is none', async () => {
  const fx = setup();
  assert.deepEqual(await resolveSigma(fx.env, fx.root), { path: fx.sigma, version: '2026.9.1', source: 'installed' });
  assert.equal(readCalls(fx.bridge.calls).length, 1, 'foreground install with no record');
  assert.deepEqual(await resolveSigma(fx.env, fx.root), { path: fx.sigma, version: '2026.9.1', source: 'installed' });
  assert.equal(readCalls(fx.bridge.calls).length, 1, 'record reused, no second install');
});

test('sigma-install: resolveSigma falls back to the recorded Sigma when the install fails', async () => {
  const fx = setup();
  assert.equal((await installSigma(fx.env, fx.root)).ok, true);
  const failing = fakeBridge(join(fx.bridge.path, '..'), { code: 2, out: '{"data":{"sigma":{"exitCode":59}}}', stdout: 'ERROR: Adapter failed\n' });
  assert.equal((await installSigma(fx.env, fx.root)).ok, false);

  const fell = await resolveSigma(fx.env, fx.root, fx.logger);
  assert.equal('source' in fell && fell.source, 'fallback');
  assert.ok('warning' in fell && fell.warning.includes('could not be confirmed with Polaris (ERROR: Adapter failed)') && fell.warning.includes('2026.9.1'));
  assert.equal('path' in fell && fell.path, fx.sigma);
  assert.match(fx.log.join('\n'), /using last installed Sigma/);
  assert.ok(Object.values(records(fx.env)).some((r: any) => r.path === fx.sigma), 'record kept');
  assert.equal(readCalls(failing.calls).length, 2);

  const none = setup({ code: 2, stdout: 'ERROR: offline\n' });
  const result = await resolveSigma(none.env, none.root);
  assert.ok('missing' in result);
  assert.match(result.failures.join(), /polaris-install-tools exited 2/);
});
