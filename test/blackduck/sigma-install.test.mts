import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { platformSuffix } from '../../plugins/blackduck/scripts/lib/bridge.mts';
import { stateRoot } from '../../plugins/blackduck/scripts/lib/state.mts';
import { snapshot, takeOverStale, withInstallLock } from '../../plugins/blackduck/scripts/lib/install-lock.mts';
import {
  defaultKey,
  defaultSigmaNote,
  installLockPath,
  installSigma,
  readScanLink,
  recordKey,
  recordPath,
  resolveSigma,
  scanLinkPath,
} from '../../plugins/blackduck/scripts/lib/sigma-install.mts';
import type { Env } from '../../plugins/blackduck/scripts/lib/types.mts';
import { INSTALL_FLAG, installMain, startInstall } from '../../plugins/blackduck/scripts/sast-hook.mts';
import { fakeBridge, readCalls } from './fake-bridge.mts';
import { captureLogger, type CaptureLogger } from './helpers/capture-logger.mts';
import { hookScript, runHook, runNode } from './helpers/hook-process.mts';
import { logEnv } from './helpers/log-env.mts';

const scratch = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));
const TOKEN = 'tok-SECRET-456';
const LINK = { applicationName: 'app', projectName: 'proj', username: 'jdoe' };

type Fixture = {
  env: Env;
  root: string;
  home: string;
  sigma: string;
  bridge: ReturnType<typeof fakeBridge>;
  logger: CaptureLogger;
};

/** A fake Sigma that prints `sigma <version>`, or `sigma leaked` if it inherited a token or a BRIDGE_ key. */
const sigmaScript = (version: string) => `#!${process.execPath}
const leaked = Object.keys(process.env).some((k) => k === 'POLARIS_ACCESS_TOKEN' || /^BRIDGE_/i.test(k));
console.log(leaked ? 'sigma leaked' : 'sigma ${version}');
`;

/**
 * An MCP home with a Bridge, the install workflow, a /scan link for `root`, and a fake Bridge that reports `sigma`:
 * an empty file under a version folder, or with `prints` an executable under `x` that prints that version.
 */
function setup(
  opts: {
    code?: number;
    stdout?: string;
    sleepMs?: number;
    link?: boolean;
    workflow?: boolean | string;
    noFile?: boolean;
    prints?: string;
  } = {},
): Fixture {
  const home = scratch('bd-inst-home-');
  const root = scratch('bd-inst-ws-');
  const sigma = join(home, 'tools', 'sigma', opts.prints ? 'x' : '2026.9.1', 'sigma');
  mkdirSync(join(sigma, '..'), { recursive: true });
  writeFileSync(sigma, opts.prints ? sigmaScript(opts.prints) : '');
  if (opts.prints) chmodSync(sigma, 0o755);
  const env: Env = { BLACKDUCK_HOME: home, POLARIS_SERVER_URL: 'https://polaris.example', POLARIS_ACCESS_TOKEN: TOKEN };
  const bridgeDir = join(home, 'mcp', 'bridge', `bridge-cli-thin-client-3.0.199-${platformSuffix()}`);
  mkdirSync(bridgeDir, { recursive: true });
  writeFileSync(join(home, 'mcp', 'bridge', '.bridge-version'), '3.0.199');
  const out = JSON.stringify({ data: { sigma: { execution: { path: opts.noFile ? join(home, 'nope') : sigma } } } });
  const bridge = fakeBridge(bridgeDir, {
    code: opts.code ?? 0,
    out,
    stdout: opts.stdout ?? '',
    sleepMs: opts.sleepMs ?? 0,
  });
  if (opts.workflow !== false) cacheInstallTools(home, typeof opts.workflow === 'string' ? opts.workflow : '0.0.22');
  const fx = { env, root, home, sigma, bridge, logger: captureLogger() };
  if (opts.link !== false) link(fx);
  return fx;
}

function cacheInstallTools(home: string, version: string) {
  const wf = join(home, 'mcp', 'innerloop', 'workflows', 'polaris-install-tools', 'versions', version);
  mkdirSync(wf, { recursive: true });
  writeFileSync(join(wf, 'workflow.json'), '{}');
}

function link(fx: { env: Env; root: string }) {
  const name = fx.root
    .split('/')
    .pop()!
    .replace(/[^A-Za-z0-9._-]/g, '_');
  const hash = createHash('sha256').update(fx.root).digest('hex').slice(0, 16);
  const dir = join(fx.env.BLACKDUCK_HOME!, 'mcp', 'projects', `${name}-${hash}`, 'polaris');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'polaris-init-state.json'), JSON.stringify(LINK));
}

const records = (
  env: Env,
): Record<string, { path?: string; version?: string; default?: boolean; failed: { detail: string } }> =>
  JSON.parse(readFileSync(recordPath(env), 'utf8'));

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
  assert.deepEqual(await readScanLink(env, root), {
    applicationName: 'app',
    projectName: 'proj',
    branchName: 'bdagent_jdoe',
  });

  const alias = join(scratch('bd-link-alias-'), 'alias');
  symlinkSync(root, alias);
  assert.equal(await scanLinkPath(env, alias), expected);
});

test("sigma-install: installSigma sends the link's application and project, with no version, onboarding or branch", async () => {
  const fx = setup({ stdout: 'x\nBeginning download for sigma (115MB)\ny\n' });
  const result = await installSigma(fx.env, fx.root, fx.logger);
  assert.deepEqual(result, { ok: true, path: fx.sigma, version: '2026.9.1', downloaded: true });

  const [call] = readCalls(fx.bridge.calls);
  assert.equal(call.argv[1], 'polaris-install-tools@0.0.22');
  const { data } = JSON.parse(call.input);
  assert.deepEqual(data, {
    polaris: {
      serverUrl: 'https://polaris.example',
      application: { name: 'app' },
      project: { name: 'proj' },
      core: { install: { tools: ['sigma'] } },
    },
  });
  assert.doesNotMatch(call.input, /version|toolIds|onboarding|branch|accessToken/);
  assert.equal(call.token, TOKEN);
  const folder = dirname(call.home);
  assert.equal(dirname(folder), stateRoot(fx.env));
  assert.ok(basename(folder).startsWith('tmp-'));
  assert.deepEqual(
    readdirSync(stateRoot(fx.env)).filter((n) => n.startsWith('tmp-')),
    [],
  );

  const key = recordKey('https://polaris.example', { ...LINK, branchName: '' });
  assert.equal(records(fx.env)[key].path, fx.sigma);
  assert.equal(records(fx.env)[key].version, '2026.9.1');

  const again = setup({ stdout: '"Sigma" tool is already installed...\n' });
  assert.deepEqual(await installSigma(again.env, again.root), {
    ok: true,
    path: again.sigma,
    version: '2026.9.1',
    downloaded: false,
  });

  for (const text of [readFileSync(recordPath(fx.env), 'utf8'), fx.logger.text(), call.argv.join(' ')])
    assert.ok(!text.includes(TOKEN));
  assert.match(fx.logger.text(), /^INFO Sigma install: installed .* version 2026\.9\.1 \(downloaded\) in \d+ ms$/m);
});

test('sigma-install: installSigma reports missing prerequisites without calling Bridge', async () => {
  const cases: Array<[string, (fx: Fixture) => void, RegExp]> = [
    ['no URL', (fx) => delete fx.env.POLARIS_SERVER_URL, /server URL plugin setting/],
    ['no token', (fx) => (fx.env.POLARIS_ACCESS_TOKEN = '  '), /access token plugin setting/],
    [
      'no Bridge',
      (fx) => writeFileSync(join(fx.home, 'mcp', 'bridge', '.bridge-version'), '9.9.9'),
      /Bridge CLI not found/,
    ],
    ['no workflow', () => {}, /polaris-install-tools workflow/],
    ['old workflow', () => {}, /polaris-install-tools 0\.0\.17 is too old: the hook needs 0\.0\.22 or later/],
  ];
  for (const [name, change, failure] of cases) {
    const fx = setup({
      link: false,
      workflow: name === 'no workflow' ? false : name === 'old workflow' ? '0.0.17' : true,
    });
    change(fx);
    const result = await installSigma(fx.env, fx.root, fx.logger);
    assert.equal(result.ok, false, name);
    if (result.ok) continue;
    assert.match(result.failures.join('; '), failure, name);
    if (name === 'no Bridge') assert.ok(result.missing.some((p) => p.includes('bridge-cli-thin-client-9.9.9')));
    if (name === 'no workflow')
      assert.ok(result.missing.some((p) => p.endsWith(join('workflows', 'polaris-install-tools'))));
    if (name === 'old workflow')
      assert.ok(result.missing.some((p) => p.endsWith(join('polaris-install-tools', 'versions', '0.0.17'))));
    assert.deepEqual(readCalls(fx.bridge.calls), [], `${name}: Bridge never ran`);
  }

  // The highest cached version is the one run, and it is the one checked.
  const both = setup({ link: false });
  cacheInstallTools(both.home, '0.0.17');
  assert.equal((await installSigma(both.env, both.root)).ok, true);
  assert.equal(readCalls(both.bridge.calls)[0].argv[1], 'polaris-install-tools@0.0.22');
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

  // Three installs started together over a dead-PID lock never overlap, and leave no lock, guard or aside file.
  const crowd = setup({ sleepMs: 300 });
  const crowdLock = `${installLockPath(crowd.env)}.lock`;
  const gone = spawn(process.execPath, ['-e', '']);
  await new Promise((r) => gone.on('exit', r));
  mkdirSync(join(crowd.home, 'hook'), { recursive: true });
  writeFileSync(crowdLock, JSON.stringify({ pid: gone.pid, startedAt: new Date().toISOString() }));
  const all = await Promise.all(
    [1, 2, 3].map(() => installSigma(crowd.env, crowd.root, undefined, { lock: { pollMs: 20, timeoutMs: 10_000 } })),
  );
  assert.deepEqual(
    all.map((r) => r.ok),
    [true, true, true],
  );
  const runs = readCalls(crowd.bridge.calls).sort((p, q) => p.start - q.start);
  assert.equal(runs.length, 3);
  for (let i = 1; i < runs.length; i++)
    assert.ok(runs[i - 1].end <= runs[i].start, `runs overlap: ${JSON.stringify(runs)}`);
  assert.deepEqual(
    hookFiles(crowd).filter((f) => /\.lock|\.takeover|\.stale-/.test(f)),
    [],
  );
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
  assert.ok(Object.values(records(fx.env)).some((r) => r.path === fx.sigma));
});

test('sigma-install: resolveSigma honours BLACKDUCK_SIGMA_PATH without installing', async () => {
  const fx = setup();
  assert.deepEqual(await resolveSigma({ ...fx.env, BLACKDUCK_SIGMA_PATH: fx.sigma }, fx.root), {
    path: fx.sigma,
    source: 'override',
  });
  const gone = join(fx.home, 'nope');
  const missing = await resolveSigma({ ...fx.env, BLACKDUCK_SIGMA_PATH: gone }, fx.root);
  assert.ok('missing' in missing && missing.missing[0] === gone);
  assert.deepEqual(readCalls(fx.bridge.calls), []);
});

test('sigma-install: resolveSigma uses the recorded Sigma without calling Bridge', async () => {
  const fx = setup();
  assert.equal((await installSigma(fx.env, fx.root)).ok, true);
  assert.equal(readCalls(fx.bridge.calls).length, 1);
  assert.deepEqual(await resolveSigma(fx.env, fx.root), { path: fx.sigma, version: '2026.9.1', source: 'installed' });
  assert.deepEqual(await resolveSigma(fx.env, fx.root), { path: fx.sigma, version: '2026.9.1', source: 'installed' });
  assert.equal(readCalls(fx.bridge.calls).length, 1, 'record reused, no Bridge call from resolveSigma');
});

test('sigma-install: resolveSigma falls back to the recorded Sigma when the install fails', async () => {
  const fx = setup();
  assert.equal((await installSigma(fx.env, fx.root)).ok, true);
  const failing = fakeBridge(join(fx.bridge.path, '..'), {
    code: 2,
    out: '{"data":{}}',
    stdout: 'ERROR: Adapter failed\n',
  });
  assert.equal((await installSigma(fx.env, fx.root)).ok, false);

  const fell = await resolveSigma(fx.env, fx.root, fx.logger);
  assert.equal('source' in fell && fell.source, 'fallback');
  assert.ok(
    'warning' in fell &&
      fell.warning.includes('could not be confirmed with Polaris (ERROR: Adapter failed)') &&
      fell.warning.includes('2026.9.1'),
  );
  assert.equal('path' in fell && fell.path, fx.sigma);
  assert.match(
    fx.logger.text(),
    /^WARN Sigma fallback: using last installed Sigma .* version 2026\.9\.1; latest install failed$/m,
  );
  assert.match(fx.logger.text(), /^DEBUG Sigma install failure detail: ERROR: Adapter failed$/m);
  assert.ok(
    Object.values(records(fx.env)).some((r) => r.path === fx.sigma),
    'record kept',
  );
  assert.equal(readCalls(failing.calls).length, 2);

  // A failed install that recorded no Sigma: resolveSigma names the failure and never calls Bridge.
  const none = setup({ code: 2, stdout: 'ERROR: offline\n' });
  assert.equal((await installSigma(none.env, none.root)).ok, false);
  const calls = readCalls(none.bridge.calls).length;
  const result = await resolveSigma(none.env, none.root);
  assert.ok('missing' in result);
  assert.match(result.failures.join(), /the last Sigma install failed: ERROR: offline/);
  assert.equal(readCalls(none.bridge.calls).length, calls);
});

// ---- the Stop-time wait ----

const hookFiles = (fx: Fixture) => (existsSync(join(fx.home, 'hook')) ? readdirSync(join(fx.home, 'hook')) : []);
const hasMarker = (fx: Fixture) => hookFiles(fx).some((f) => f.endsWith('.pending'));
const until = async (cond: () => boolean) => {
  const deadline = Date.now() + 5_000;
  while (!cond() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
  assert.ok(cond(), 'condition reached');
};
const FAST = { pollMs: 20 };

test('sigma-install: resolveSigma waits for a running install only up to waitMs', async () => {
  const slow = setup({ sleepMs: 2_000 });
  const running = installSigma(slow.env, slow.root);
  await until(() => hasMarker(slow));
  const t0 = Date.now();
  const pending = await resolveSigma(slow.env, slow.root, undefined, { waitMs: 300, ...FAST });
  assert.ok('pending' in pending && pending.pending === 'installing');
  assert.ok(Date.now() - t0 < 1_000);
  await running;
  assert.equal('source' in (await resolveSigma(slow.env, slow.root)) && 'installed', 'installed');

  const quick = setup({ sleepMs: 200 });
  const finishing = installSigma(quick.env, quick.root);
  await until(() => hasMarker(quick));
  const t1 = Date.now();
  const got = await resolveSigma(quick.env, quick.root, undefined, { waitMs: 1_000, ...FAST });
  assert.deepEqual(got, { path: quick.sigma, version: '2026.9.1', source: 'installed' });
  assert.ok(Date.now() - t1 < 1_000);
  await finishing;
});

test('sigma-install: resolveSigma reports each not-ready case without calling Bridge or waiting', async () => {
  const opts = { waitMs: 5_000, ...FAST };
  const timed = async (fx: Fixture, env: Env = fx.env) => {
    const t = Date.now();
    const res = await resolveSigma(env, fx.root, undefined, opts);
    assert.ok(Date.now() - t < 500, 'no wait');
    assert.deepEqual(readCalls(fx.bridge.calls), [], 'no Bridge call');
    return res;
  };
  const linked = await timed(setup());
  assert.ok('pending' in linked && linked.pending === 'not_installed');
  const unlinked = await timed(setup({ link: false }));
  assert.ok('pending' in unlinked && unlinked.pending === 'not_installed');

  const failing = setup({ code: 2, stdout: 'ERROR: offline\n' });
  assert.equal((await installSigma(failing.env, failing.root)).ok, false);
  const calls = readCalls(failing.bridge.calls).length;
  const failed = await resolveSigma(failing.env, failing.root, undefined, opts);
  assert.ok('missing' in failed && /the last Sigma install failed/.test(failed.failures.join()));
  assert.equal(readCalls(failing.bridge.calls).length, calls);

  const noUrl = setup();
  delete noUrl.env.POLARIS_SERVER_URL;
  const missing = await timed(noUrl);
  assert.ok('missing' in missing && /server URL plugin setting/.test(missing.failures.join()));
});

test("sigma-install: only this workspace's live install marker counts as installing", async () => {
  const fx = setup();
  const opts = { waitMs: 5_000, ...FAST };
  // The shared install lock is held by a live process, but no marker names this workspace's key.
  const live = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)']);
  try {
    mkdirSync(join(fx.home, 'hook'), { recursive: true });
    writeFileSync(
      `${installLockPath(fx.env)}.lock`,
      JSON.stringify({ pid: live.pid, startedAt: new Date().toISOString() }),
    );
    const t = Date.now();
    const res = await resolveSigma(fx.env, fx.root, undefined, opts);
    assert.ok('pending' in res && res.pending === 'not_installed');
    assert.ok(Date.now() - t < 500);

    // A marker holding a dead PID is not a running install.
    const dead = spawn(process.execPath, ['-e', '']);
    await new Promise((r) => dead.on('exit', r));
    const key = recordKey('https://polaris.example', { ...LINK, branchName: '' });
    writeFileSync(
      join(fx.home, 'hook', `sigma-install-${key}.pending`),
      JSON.stringify({ pid: dead.pid, startedAt: new Date().toISOString() }),
    );
    const t2 = Date.now();
    const res2 = await resolveSigma(fx.env, fx.root, undefined, opts);
    assert.ok('pending' in res2 && res2.pending === 'not_installed');
    assert.ok(Date.now() - t2 < 500);
  } finally {
    live.kill();
  }

  const ok = setup();
  assert.equal((await installSigma(ok.env, ok.root)).ok, true);
  assert.equal(hasMarker(ok), false, 'removed after a successful install');
  const bad = setup({ code: 2 });
  assert.equal((await installSigma(bad.env, bad.root)).ok, false);
  assert.equal(hasMarker(bad), false, 'removed after a failed install');
});

// ---- an unlinked workspace ----

test('sigma-install: an unlinked workspace uses the per-server default key', async () => {
  const fx = setup({ link: false });
  const url = 'https://polaris.example';
  assert.equal(await readScanLink(fx.env, fx.root), null);
  const other = scratch('bd-inst-ws2-');
  // Two unlinked roots share one record entry: an install from one serves the other.
  assert.equal((await installSigma(fx.env, fx.root)).ok, true);
  assert.deepEqual(await resolveSigma(fx.env, other), { path: fx.sigma, version: '2026.9.1', source: 'installed' });
  assert.deepEqual(Object.keys(records(fx.env)), [defaultKey(url)]);

  const linkedKey = recordKey(url, { ...LINK, branchName: '' });
  assert.notEqual(linkedKey, defaultKey(url));
  assert.notEqual(defaultKey(url), defaultKey('https://other.example'));
});

test('sigma-install: the DEBUG bridge line names only the server origin', async () => {
  for (const [url, shown] of [
    ['https://u:pw@polaris.example/api?x=1', 'https://polaris.example'],
    ['polaris.example', 'invalid'],
  ]) {
    const fx = setup();
    fx.env.POLARIS_SERVER_URL = url;
    await installSigma(fx.env, fx.root, fx.logger);
    const line = fx.logger.messages('DEBUG').find((m) => m.startsWith('Sigma install: bridge '));
    assert.match(line ?? '', new RegExp(` stage \\S+ server ${shown.replaceAll('.', '\\.')}$`), url);
    assert.doesNotMatch(fx.logger.text(), /u:pw|\/api\?x=1/, url);
  }
});

test('sigma-install: an unlinked install sends only the URL and the tool list and is accepted on exit 0', async () => {
  const fx = setup({ link: false, stdout: 'Beginning download for sigma (115MB)\n' });
  const res = await installSigma(fx.env, fx.root, fx.logger);
  assert.deepEqual(res, { ok: true, path: fx.sigma, version: '2026.9.1', downloaded: true });
  const [call] = readCalls(fx.bridge.calls);
  assert.deepEqual(JSON.parse(call.input).data, {
    polaris: { serverUrl: 'https://polaris.example', core: { install: { tools: ['sigma'] } } },
  });
  assert.doesNotMatch(call.input, /accessToken|application|project|branch|onboarding|sastRapid/);
  assert.equal(call.token, TOKEN);
  assert.deepEqual(records(fx.env)[defaultKey('https://polaris.example')].default, true);
  assert.equal(records(fx.env)[defaultKey('https://polaris.example')].version, '2026.9.1');
  assert.match(fx.logger.text(), /Sigma install: mode default \(no \/scan link\)/);
  assert.doesNotMatch(fx.logger.text(), /accepted/);
});

test('sigma-install: an install is accepted only on exit 0 with an existing Sigma path, linked or not', async () => {
  const key = recordKey('https://polaris.example', { ...LINK, branchName: '' });
  for (const linked of [true, false]) {
    const name = linked ? 'linked' : 'unlinked';
    const stored = (fx: Fixture) => Object.values(records(fx.env)).some((r) => r.path !== undefined);

    const exit2 = setup({ link: linked, code: 2 });
    const a = await installSigma(exit2.env, exit2.root);
    assert.ok(!a.ok && a.failures.join() === 'polaris-install-tools exited 2', name);
    assert.equal(stored(exit2), false, `${name}: no record path is written`);
    if (linked) assert.equal(records(exit2.env)[key].path, undefined);

    const gone = setup({ link: linked, noFile: true });
    assert.equal((await installSigma(gone.env, gone.root)).ok, false, `${name}: no file at the path`);

    const bare = setup({ link: linked });
    fakeBridge(join(bare.bridge.path, '..'), { out: '{"data":{}}' });
    assert.equal((await installSigma(bare.env, bare.root)).ok, false, `${name}: no sigma in out.json`);

    const slow = setup({ link: linked, sleepMs: 500 });
    assert.equal(
      (await installSigma(slow.env, slow.root, undefined, { timeoutMs: 100 })).ok,
      false,
      `${name}: timed out`,
    );
  }
});

test('sigma-install: the installed version comes from sigma --version, else the version folder', async () => {
  const fx = setup({ prints: '2026.9.2', stdout: 'Beginning download for sigma\n' });
  fx.env.BRIDGE_polaris_accessToken = 'inherited-secret';
  const result = await installSigma(fx.env, fx.root, fx.logger);
  assert.deepEqual(result, { ok: true, path: fx.sigma, version: '2026.9.2', downloaded: true });
  const key = recordKey('https://polaris.example', { ...LINK, branchName: '' });
  assert.equal(records(fx.env)[key].version, '2026.9.2');
  assert.match(fx.logger.text(), /version 2026\.9\.2/);

  const open = setup({ link: false, prints: '2026.9.2' });
  assert.equal((await installSigma(open.env, open.root)).ok, true);
  assert.match((await defaultSigmaNote(open.env, open.root)) ?? '', /default recommended Sigma 2026\.9\.2\./);

  const plain = setup();
  assert.deepEqual(await installSigma(plain.env, plain.root), {
    ok: true,
    path: plain.sigma,
    version: '2026.9.1',
    downloaded: false,
  });
  assert.notEqual(records(plain.env)[key].version, 'unknown');
});

test('sigma-install: a failed install records its first ERROR line', async () => {
  const stdout = [
    'INFO: start',
    "[Polaris Install Tools] ERROR: install_tools: sigma: request failed: '401 Unauthorized'",
    'ERROR: Adapter failed: exit status 1',
    '',
  ].join('\n');
  const fx = setup({ code: 2, stdout });
  const result = await installSigma(fx.env, fx.root, fx.logger);
  assert.ok(!result.ok);
  assert.deepEqual(result.ok ? [] : result.failures, ['polaris-install-tools exited 2']);
  assert.ok(!result.ok && result.detail?.includes('Adapter failed'), 'the returned detail keeps the tail');
  const key = recordKey('https://polaris.example', { ...LINK, branchName: '' });
  assert.equal(
    records(fx.env)[key].failed.detail,
    "[Polaris Install Tools] ERROR: install_tools: sigma: request failed: '401 Unauthorized'",
  );
  const resolved = await resolveSigma(fx.env, fx.root, undefined, FAST);
  assert.ok('missing' in resolved);
  assert.equal(
    resolved.failures.join(),
    "the last Sigma install failed: [Polaris Install Tools] ERROR: install_tools: sigma: request failed: '401 Unauthorized'",
  );
  assert.doesNotMatch(resolved.failures.join(), /Adapter failed/);

  const quiet = setup({ code: 2, stdout: 'starting\nconnection lost\n' });
  await installSigma(quiet.env, quiet.root);
  assert.equal(records(quiet.env)[key].failed.detail, 'connection lost');
});

test('sigma-install: resolveSigma scans an unlinked workspace with the default Sigma and a newly linked one gets not_installed', async () => {
  const fx = setup({ link: false });
  assert.equal((await installSigma(fx.env, fx.root)).ok, true);
  const calls = readCalls(fx.bridge.calls).length;
  assert.deepEqual(await resolveSigma(fx.env, fx.root), { path: fx.sigma, version: '2026.9.1', source: 'installed' });

  link(fx);
  const t = Date.now();
  const res = await resolveSigma(fx.env, fx.root, undefined, { waitMs: 5_000, ...FAST });
  assert.ok('pending' in res && res.pending === 'not_installed');
  assert.ok(Date.now() - t < 500);
  assert.equal(readCalls(fx.bridge.calls).length, calls, 'no Bridge call');
  assert.ok(records(fx.env)[defaultKey('https://polaris.example')].path, 'the default entry remains');
});

// ---- install record, marker age, redaction and takeover ----

test('sigma-install: an unreadable install record counts as no record and the next install rewrites it', async () => {
  for (const bad of ['{"a":', '[]', '"x"', 'null']) {
    const fx = setup();
    mkdirSync(join(fx.home, 'hook'), { recursive: true });
    writeFileSync(recordPath(fx.env), bad);
    const got = await resolveSigma(fx.env, fx.root, fx.logger, FAST);
    assert.deepEqual(got, { pending: 'not_installed', waitedMs: (got as { waitedMs: number }).waitedMs }, bad);
    assert.ok(
      fx.logger.entries.some((e) => e.level === 'WARN' && e.msg === 'Sigma install record unreadable, ignored'),
    );
    assert.equal((await installSigma(fx.env, fx.root, fx.logger)).ok, true);
    const rec = records(fx.env)[
      recordKey('https://polaris.example', { applicationName: 'app', projectName: 'proj', branchName: 'bdagent_jdoe' })
    ];
    assert.equal(rec.path, fx.sigma);
  }
});

test("sigma-install: the install marker's age starts when the install lock is taken", async () => {
  const fx = setup({ sleepMs: 200 });
  const lock = `${installLockPath(fx.env)}.lock`;
  mkdirSync(join(fx.home, 'hook'), { recursive: true });
  const helper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)']);
  try {
    writeFileSync(lock, JSON.stringify({ pid: helper.pid, startedAt: new Date().toISOString() }));
    const markerFile = () => join(fx.home, 'hook', hookFiles(fx).find((f) => f.endsWith('.pending'))!);
    const startedAt = () => Date.parse(JSON.parse(readFileSync(markerFile(), 'utf8')).startedAt);
    const running = installSigma(fx.env, fx.root, undefined, { lock: { pollMs: 20, timeoutMs: 5_000 } });
    await until(() => hasMarker(fx));
    const queued = startedAt();
    await new Promise((r) => setTimeout(r, 300));
    const released = Date.now();
    unlinkSync(lock);
    await until(() => readCalls(fx.bridge.calls).length > 0 || startedAt() > queued);
    assert.ok(startedAt() > queued, 'refreshed after the lock was taken');
    assert.ok(startedAt() >= released - 5, 'no earlier than the release');
    assert.equal((await running).ok, true);
    assert.equal(hasMarker(fx), false);
  } finally {
    helper.kill();
  }
});

test('sigma-install: a failed install redacts signed URLs and masked tokens', async () => {
  const stdout =
    'GET https://tool-download.example/sigma?Expires=1&KeyName=k&Signature=abcDEF123_-\npolaris.accessToken = ****wxyz\n';
  const fx = setup({ code: 2, stdout, noFile: true });
  const result = await installSigma(fx.env, fx.root, fx.logger);
  assert.equal(result.ok, false);
  const key = recordKey('https://polaris.example', {
    applicationName: 'app',
    projectName: 'proj',
    branchName: 'bdagent_jdoe',
  });
  const resolved = await resolveSigma(fx.env, fx.root, fx.logger, FAST);
  const texts = [fx.logger.text(), records(fx.env)[key].failed.detail, JSON.stringify(resolved)];
  for (const t of texts) {
    assert.ok(!t.includes('abcDEF123'), t);
    assert.ok(!t.includes('wxyz'), t);
  }
  assert.match(texts[0], /Signature=<redacted>/);
  assert.match(texts[2], /the last Sigma install failed/);
});

test('sigma-install: a stale-lock takeover never removes a lock it did not check', async () => {
  const dir = scratch('bd-takeover-');
  const lock = join(dir, 'l.lock');
  const dead = spawn(process.execPath, ['-e', '']);
  await new Promise((r) => dead.on('exit', r));
  writeFileSync(lock, JSON.stringify({ pid: dead.pid, startedAt: new Date().toISOString() }));
  const old = (await snapshot(lock))!;

  // Replaced by a live holder's new file (a new inode): not ours to take.
  const live = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)']);
  try {
    const liveContent = JSON.stringify({ pid: live.pid, startedAt: new Date().toISOString() });
    unlinkSync(lock);
    writeFileSync(lock, liveContent);
    assert.equal(await takeOverStale(lock, old), 'not-stale');
    assert.equal(readFileSync(lock, 'utf8'), liveContent);
    assert.deepEqual(readdirSync(dir), ['l.lock']);
  } finally {
    live.kill();
  }

  // Still the stale file: taken, and the path is free.
  unlinkSync(lock);
  writeFileSync(lock, JSON.stringify({ pid: dead.pid, startedAt: new Date().toISOString() }));
  assert.equal(await takeOverStale(lock, (await snapshot(lock))!), 'taken');
  assert.deepEqual(readdirSync(dir), []);
});

// ---- log levels ----

test('sigma-install: the outcome is INFO on success and ERROR on failure, and a waiter names the outcome', async () => {
  // Downloaded, then already installed.
  const first = setup({ stdout: 'x\nBeginning download for sigma (115MB)\ny\n' });
  await installSigma(first.env, first.root, first.logger);
  assert.deepEqual(
    first.logger.entries.filter((e) => e.level === 'INFO').map((e) => e.msg.replace(/ in \d+ ms/, '')),
    [`Sigma install: installed ${first.sigma} version 2026.9.1 (downloaded)`],
  );
  const again = setup({ stdout: '"Sigma" tool is already installed...\n' });
  await installSigma(again.env, again.root, again.logger);
  assert.match(again.logger.messages('INFO')[0]!, /\(already installed\) in \d+ ms$/);

  // A failed install: ERROR with the exit and no output, the output tail at DEBUG.
  const fail = setup({ code: 1, stdout: 'Adapter exploded SEEDTAIL\n', noFile: true });
  assert.equal((await installSigma(fail.env, fail.root, fail.logger)).ok, false);
  assert.deepEqual(fail.logger.messages('ERROR'), ['Sigma install failed: polaris-install-tools exited 1']);
  assert.deepEqual(
    fail.logger.messages('DEBUG').filter((m) => m.startsWith('Sigma install output:')),
    ['Sigma install output:\nAdapter exploded SEEDTAIL'],
  );
  assert.ok(!fail.logger.entries.some((e) => e.level !== 'DEBUG' && e.msg.includes('SEEDTAIL')));

  // A cached workflow below the minimum: skipped at WARN, and Bridge never runs.
  const old = setup({ workflow: '0.0.17' });
  await installSigma(old.env, old.root, old.logger);
  assert.deepEqual(old.logger.messages('WARN'), [
    'Sigma install skipped: polaris-install-tools 0.0.17 is too old: the hook needs 0.0.22 or later',
  ]);
  assert.deepEqual(readCalls(old.bridge.calls), []);

  // Exit 2 is a failure: ERROR with the exit and no suffix, the cause in the record and the output at DEBUG only.
  const exit2 = setup({ code: 2, stdout: 'ERROR cause-xyz\n' });
  assert.equal((await installSigma(exit2.env, exit2.root, exit2.logger)).ok, false);
  assert.deepEqual(exit2.logger.messages('ERROR'), ['Sigma install failed: polaris-install-tools exited 2']);
  assert.doesNotMatch(exit2.logger.text(), /\(Sigma exit/);
  assert.equal(
    records(exit2.env)[recordKey('https://polaris.example', { ...LINK, branchName: '' })].failed.detail,
    'ERROR cause-xyz',
  );
  assert.ok(!exit2.logger.entries.some((e) => e.level !== 'DEBUG' && e.msg.includes('cause-xyz')));
  assert.ok(
    exit2.logger.messages('DEBUG').some((m) => m.startsWith('Sigma install output:') && m.includes('cause-xyz')),
  );

  // A lock that is never released: the install is not run.
  const locked = setup();
  mkdirSync(join(locked.home, 'hook'), { recursive: true });
  const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)']);
  try {
    writeFileSync(
      `${installLockPath(locked.env)}.lock`,
      JSON.stringify({ pid: holder.pid, startedAt: new Date().toISOString() }),
    );
    const res = await installSigma(locked.env, locked.root, locked.logger, { lock: { pollMs: 20, timeoutMs: 150 } });
    assert.equal(res.ok, false);
    assert.deepEqual(locked.logger.messages('ERROR'), [
      `Sigma install failed: timed out waiting for ${installLockPath(locked.env)}.lock`,
    ]);
  } finally {
    holder.kill();
  }

  // No credentials: skipped, at WARN.
  const bare = setup();
  delete bare.env.POLARIS_SERVER_URL;
  await installSigma(bare.env, bare.root, bare.logger);
  assert.deepEqual(bare.logger.messages('WARN'), [
    'Sigma install skipped: the Polaris server URL plugin setting is not configured; if the settings are set, update Claude Code to the latest version and restart it',
  ]);

  // A session that waits for another session's install names what it got, in its own log.
  const slow = setup({ sleepMs: 300 });
  const running = installSigma(slow.env, slow.root);
  await until(() => hasMarker(slow));
  const waiter = captureLogger();
  assert.equal('source' in (await resolveSigma(slow.env, slow.root, waiter, { waitMs: 3_000, ...FAST })), true);
  await running;
  assert.match(waiter.messages('INFO').at(-1)!, /^waited \d+ ms for the Sigma install: installed 2026\.9\.1$/);

  const broken = setup({ code: 2, sleepMs: 300 });
  const failing = installSigma(broken.env, broken.root);
  await until(() => hasMarker(broken));
  const failedWait = captureLogger();
  const got = await resolveSigma(broken.env, broken.root, failedWait, { waitMs: 3_000, ...FAST });
  await failing;
  assert.ok('missing' in got);
  assert.match(failedWait.messages('INFO').at(-1)!, /^waited \d+ ms for the Sigma install: failed$/);

  const still = setup({ sleepMs: 1_500 });
  const long = installSigma(still.env, still.root);
  await until(() => hasMarker(still));
  const stillWait = captureLogger();
  assert.ok('pending' in (await resolveSigma(still.env, still.root, stillWait, { waitMs: 100, ...FAST })));
  assert.match(stillWait.messages('INFO').at(-1)!, /^waited \d+ ms for the Sigma install: still installing$/);
  await long;
});

test('sigma-install: the background install writes its crash and a missing root at ERROR, to the session log set', async () => {
  const seed = 'SEEDCRASH-77';
  const { env, read } = logEnv({ BLACKDUCK_HOOK_LOG_LEVEL: 'info' });
  const root = scratch('bd-instmain-ws-');
  const boom = async (): Promise<never> => Promise.reject(new Error(`boom ${seed}`));
  await installMain(root, 'S1', { env, installSigma: boom });
  for (const file of ['hook.log', 'hook-error.log']) {
    const lines = read('no-project', file).split('\n');
    const at = lines.findIndex((l) =>
      l.endsWith('[ERROR] session=S1 turn=- agent=install Sigma install crashed: Error'),
    );
    assert.ok(at >= 0, file);
    assert.match(lines[at + 1]!, /\[ERROR\] session=S1 turn=- agent=install at .*\.mts:\d+:\d+/, file);
    assert.ok(!lines.some((l) => l.includes(seed)), `${file}: no message text`);
  }

  const debug = logEnv({ BLACKDUCK_HOOK_LOG_LEVEL: 'debug' });
  await installMain(root, 'S1', { env: debug.env, installSigma: boom });
  assert.match(
    debug.read('no-project'),
    new RegExp(`\\[DEBUG\\] session=S1 turn=- agent=install error message: boom ${seed}$`, 'm'),
  );

  const none = logEnv();
  await installMain(undefined, 'S1', { env: none.env });
  for (const file of ['hook.log', 'hook-error.log']) {
    assert.match(
      none.read('no-project', file),
      /\[ERROR\] session=S1 turn=- agent=install Sigma install not run: no workspace root given\n/,
      file,
    );
  }
});

test('the install run keeps the renamed settings and passes the token to Bridge only as a secret', async () => {
  const fx = setup();
  await runNode(hookScript, [INSTALL_FLAG, fx.root, 'S1'], { env: fx.env });

  const [call] = readCalls(fx.bridge.calls);
  assert.ok(call, 'the install reached Bridge, so it kept the settings');
  assert.equal(call.token, TOKEN);
  assert.equal(call.polarisToken, null);
  const logs = join(fx.home, 'hook', 'logs');
  const files = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)],
    );
  for (const file of files(logs)) {
    const text = readFileSync(file, 'utf8');
    assert.ok(!text.includes(TOKEN), `${file} holds the token`);
    assert.ok(!text.includes('plugin setting is not configured'), `${file} reports missing settings`);
  }
});

test('a hook run from plugin options only gives the detached install the plugin token, as a secret and under no option name', async () => {
  const fx = setup();
  const env: Env = {
    BLACKDUCK_HOME: fx.home,
    CLAUDE_PLUGIN_OPTION_POLARIS_SERVER_URL: 'https://polaris.example',
    CLAUDE_PLUGIN_OPTION_POLARIS_ACCESS_TOKEN: TOKEN,
    POLARIS_ACCESS_TOKEN: 'shell-secret',
  };
  await runHook({ hook_event_name: 'SessionStart', source: 'startup', session_id: 'S1', cwd: fx.root }, env);

  const deadline = Date.now() + 20_000;
  while (readCalls(fx.bridge.calls).length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  const [call] = readCalls(fx.bridge.calls);
  assert.ok(call, 'the detached install reached Bridge');
  assert.equal(call.token, TOKEN);
  assert.equal(call.polarisToken, null);
  assert.deepEqual(call.optionKeys, []);
});
