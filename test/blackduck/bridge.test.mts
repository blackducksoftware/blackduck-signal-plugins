import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import {
  blackduckHome,
  cacheDir,
  findBridge,
  findWorkflow,
  mcpHome,
  platformSuffix,
  runStage,
} from '../../plugins/blackduck/scripts/lib/bridge.mts';
import { fakeBridge, readCalls } from './fake-bridge.mts';

const scratch = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

test(`bridge: blackduckHome honours BLACKDUCK_HOME and ignores blank and \${…} values`, () => {
  assert.equal(mcpHome({ BLACKDUCK_HOME: '/x' }), '/x/mcp');
  assert.equal(mcpHome({ BLACKDUCK_HOME: ' /x ' }), '/x/mcp');
  const fallback = join(homedir(), '.blackduck', 'mcp');
  for (const v of [undefined, '', '  ', `\${user_config.blackduck_home}`]) {
    assert.equal(mcpHome({ BLACKDUCK_HOME: v }), fallback, String(v));
  }
  assert.equal(blackduckHome({}), join(homedir(), '.blackduck'));
  assert.equal(cacheDir({ BLACKDUCK_HOME: '/x' }), '/x/mcp/innerloop');
  assert.equal(cacheDir({ BLACKDUCK_HOME: '/x', BLACKDUCK_MCP_BRIDGE_CACHE_DIR: '/c' }), '/c');
});

test('bridge: findBridge reads .bridge-version and the platform folder, and lists what it looked at', async () => {
  const home = scratch('bd-bridge-home-');
  const env = { BLACKDUCK_HOME: home };
  const dir = join(home, 'mcp', 'bridge');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '.bridge-version'), '3.0.199\n');
  const exe = join(
    dir,
    `bridge-cli-thin-client-3.0.199-${platformSuffix()}`,
    process.platform === 'win32' ? 'bridge-cli.exe' : 'bridge-cli',
  );

  assert.deepEqual(await findBridge(env), { missing: [join(dir, '.bridge-version'), exe] });

  mkdirSync(join(exe, '..'), { recursive: true });
  writeFileSync(exe, '');
  assert.deepEqual(await findBridge(env), { path: exe, version: '3.0.199' });

  const other = join(home, 'my-bridge');
  writeFileSync(other, '');
  assert.deepEqual(await findBridge({ ...env, BLACKDUCK_MCP_BRIDGE_PATH: other }), {
    path: other,
    version: 'override',
  });
  assert.deepEqual(await findBridge({ ...env, BLACKDUCK_MCP_BRIDGE_PATH: join(home, 'nope') }), {
    missing: [join(home, 'nope')],
  });
  assert.deepEqual(await findBridge({ BLACKDUCK_HOME: scratch('bd-bridge-empty-') }).then((r) => 'missing' in r), true);
});

test('bridge: findWorkflow picks the highest complete version numerically', async () => {
  const cache = scratch('bd-bridge-cache-');
  const env = { BLACKDUCK_MCP_BRIDGE_CACHE_DIR: cache };
  const versions = join(cache, 'workflows', 'sigma-execution', 'versions');
  for (const v of ['0.0.9', '0.0.11', '0.0.12']) mkdirSync(join(versions, v), { recursive: true });
  writeFileSync(join(versions, '0.0.9', 'workflow.json'), '{}');
  writeFileSync(join(versions, '0.0.11', 'workflow.json'), '{}');
  assert.equal(await findWorkflow(env, 'sigma-execution'), 'sigma-execution@0.0.11');
  assert.equal(await findWorkflow(env, 'polaris-install-tools'), null);
});

test('bridge: runStage passes the token only in the environment and removes its home', async () => {
  const dir = scratch('bd-bridge-run-');
  const token = 'tok-SECRET-123';
  const env = { BLACKDUCK_MCP_BRIDGE_CACHE_DIR: '/cache', POLARIS_ACCESS_TOKEN: token, PATH: process.env.PATH };
  for (const code of [0, 2]) {
    const bridge = fakeBridge(dir, { code, out: '{"data":{"sigma":{"exitCode":0}}}', stdout: 'hello' });
    const run = await runStage(
      bridge.path,
      'polaris-install-tools@0.0.17',
      { polaris: { serverUrl: 'u' } },
      {
        env,
        timeoutMs: 10_000,
        scratchRoot: scratch('bd-bridge-root-'),
        secretEnv: { BRIDGE_polaris_accessToken: token },
      },
    );
    assert.equal(run.exit, code);
    assert.equal(run.stdout, 'hello');
    assert.deepEqual(run.out, { data: { sigma: { exitCode: 0 } } });
    const call = readCalls(bridge.calls).at(-1);
    assert.ok(call);
    assert.equal(call.token, token);
    assert.equal(call.polarisToken, null, 'POLARIS_ACCESS_TOKEN is not passed on');
    assert.equal(call.cache, '/cache');
    assert.equal(call.inputMode, 0o600);
    assert.deepEqual(JSON.parse(call.input), { data: { polaris: { serverUrl: 'u' } } });
    assert.ok(!call.argv.join(' ').includes(token));
    assert.ok(!call.input.includes(token));
    assert.deepEqual(call.argv.slice(0, 2), ['--stage', 'polaris-install-tools@0.0.17']);
    assert.equal(existsSync(join(call.home, '..')), false, 'temp folder removed');
  }
});

test('bridge: runStage drops every inherited BRIDGE_ key, in any letter case', async () => {
  const bridge = fakeBridge(scratch('bd-bridge-keys-'), { out: '{"data":{}}' });
  const inherited = {
    BRIDGE_POLARIS_ONBOARDING: 'true',
    BRIDGE_PROJECT_DIRECTORY: '/',
    BRIDGE_POLARIS_ACCESSTOKEN: 'inherited-secret',
    bridge_polaris_accesstoken: 'inherited-secret',
    BRIDGE_polaris_accessToken: 'inherited-secret',
    POLARIS_ACCESS_TOKEN: 'inherited-secret',
    PATH: process.env.PATH,
  };
  const token = 'tok-SECRET-123';
  const scratchRoot = scratch('bd-bridge-root-');
  await runStage(
    bridge.path,
    's@1',
    {},
    { env: inherited, timeoutMs: 10_000, scratchRoot, secretEnv: { BRIDGE_polaris_accessToken: token } },
  );
  const install = readCalls(bridge.calls).at(-1);
  assert.ok(install);
  assert.deepEqual(install.bridgeKeys, ['BRIDGE_CACHE_DIR', 'BRIDGE_polaris_accessToken']);
  assert.equal(install.token, token);
  assert.equal(install.polarisToken, null);

  await runStage(bridge.path, 's@1', {}, { env: inherited, timeoutMs: 10_000, scratchRoot });
  const scan = readCalls(bridge.calls).at(-1);
  assert.ok(scan);
  assert.deepEqual(scan.bridgeKeys, ['BRIDGE_CACHE_DIR']);
  assert.equal(scan.token, null);
});

test('bridge: runStage reports a timeout', async () => {
  const bridge = fakeBridge(scratch('bd-bridge-slow-'), { sleepMs: 5_000 });
  const run = await runStage(
    bridge.path,
    's@1',
    {},
    { env: {}, timeoutMs: 200, scratchRoot: scratch('bd-bridge-root-') },
  );
  assert.equal(run.timedOut, true);
  assert.notEqual(run.exit, 0);
});

test('bridge: runStage makes its folder under scratchRoot and removes it', async () => {
  const scratchRoot = scratch('bd-bridge-root-');
  const leftovers = () => readdirSync(scratchRoot).filter((n) => n.startsWith('tmp-'));
  for (const code of [0, 1]) {
    const bridge = fakeBridge(scratch('bd-bridge-scratch-'), { code, out: '{"data":{}}' });
    const run = await runStage(bridge.path, 's@1', {}, { env: {}, timeoutMs: 10_000, scratchRoot });
    assert.equal(run.exit, code);
    const call = readCalls(bridge.calls).at(-1);
    assert.ok(call);
    const folder = dirname(call.home);
    assert.equal(dirname(folder), scratchRoot);
    assert.ok(basename(folder).startsWith('tmp-'));
    assert.equal(dirname(call.argv[call.argv.indexOf('--input') + 1]), folder);
    assert.deepEqual(leftovers(), [], `exit ${code}`);
  }
});
