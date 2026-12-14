// Live: needs the Black Duck MCP's Bridge with polaris-install-tools 0.0.22 or later cached, and POLARIS_SERVER_URL
// and POLARIS_ACCESS_TOKEN. Installs the Polaris default Sigma into a scratch HOME, so ~/.blackduck is only read.
// Run by `npm run test:live`, not by CI.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  cacheDir,
  compareVersions,
  findBridge,
  findWorkflow,
  sanitize,
} from '../../plugins/blackduck/scripts/lib/bridge.mts';
import { installSigma, MIN_INSTALL_TOOLS } from '../../plugins/blackduck/scripts/lib/sigma-install.mts';
import type { Env } from '../../plugins/blackduck/scripts/lib/types.mts';
import { captureLogger } from './helpers/capture-logger.mts';

async function skipReason(): Promise<string | null> {
  const env = process.env;
  if (!sanitize(env.POLARIS_SERVER_URL) || !sanitize(env.POLARIS_ACCESS_TOKEN))
    return 'POLARIS_SERVER_URL and POLARIS_ACCESS_TOKEN not set';
  if ('missing' in (await findBridge(env))) return 'no Black Duck MCP Bridge';
  const stage = await findWorkflow(env, 'polaris-install-tools');
  if (!stage) return 'polaris-install-tools not in the MCP cache';
  const cached = stage.split('@')[1];
  if (compareVersions(cached, MIN_INSTALL_TOOLS) < 0)
    return `cached polaris-install-tools ${cached} is older than ${MIN_INSTALL_TOOLS}`;
  return null;
}

const reason = await skipReason();

test('install-live: polaris-install-tools installs and then reuses Sigma', {
  skip: reason ?? false,
  timeout: 900_000,
}, async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'bd-install-live-')));
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'bd-install-live-ws-')));
  const bridge = await findBridge(process.env);
  if ('missing' in bridge) return;
  // The MCP's Bridge and cache by override; Bridge's tools (under HOME) and the install record in scratch.
  const hookHome: Env = {
    ...process.env,
    HOME: home,
    BLACKDUCK_HOME: join(home, '.blackduck'),
    BLACKDUCK_MCP_BRIDGE_PATH: bridge.path,
    BLACKDUCK_MCP_BRIDGE_CACHE_DIR: cacheDir(process.env),
  };
  const log = captureLogger();
  const first = await installSigma(hookHome, root, log);
  assert.equal(first.ok, true, log.text());
  if (!first.ok) return;
  assert.match(log.text(), /Sigma install: mode default \(no \/scan link\)/);
  assert.notEqual(first.version, 'unknown');
  assert.equal(
    execFileSync(first.path, ['--version'], { encoding: 'utf8' }).match(/^sigma\s+(\S+)/m)?.[1],
    first.version,
  );

  const second = await installSigma(hookHome, root, log);
  assert.equal(second.ok && second.downloaded, false, 'second run reuses Sigma');
  assert.equal(second.ok && second.path, first.path);

  const both = await Promise.all([installSigma(hookHome, root), installSigma(hookHome, root)]);
  assert.ok(
    both.every((r) => r.ok),
    JSON.stringify(both),
  );
});
