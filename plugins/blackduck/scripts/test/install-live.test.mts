// Live: needs the Black Duck MCP's Bridge with polaris-install-tools cached, a /scan link for
// BLACKDUCK_INSTALL_TEST_ROOT (default: the current folder), and POLARIS_SERVER_URL and
// POLARIS_ACCESS_TOKEN. Sigma and the install record go under a scratch HOME; ~/.blackduck is only read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { cacheDir, findBridge, findWorkflow, sanitize } from '../lib/bridge.mts';
import { installSigma, readScanLink, scanLinkPath } from '../lib/sigma-install.mts';
import type { Env } from '../lib/types.mts';
import { captureLogger } from './helpers/capture-logger.mts';

const root = process.env.BLACKDUCK_INSTALL_TEST_ROOT ?? process.cwd();

async function skipReason(): Promise<string | null> {
  const env = process.env;
  if (!sanitize(env.POLARIS_SERVER_URL) || !sanitize(env.POLARIS_ACCESS_TOKEN)) return 'POLARIS_SERVER_URL and POLARIS_ACCESS_TOKEN not set';
  if ('missing' in (await findBridge(env))) return 'no Black Duck MCP Bridge';
  if (!(await findWorkflow(env, 'polaris-install-tools'))) return 'polaris-install-tools not in the MCP cache';
  if (!(await readScanLink(env, root))) return `no /scan link for ${root}`;
  return null;
}

const reason = await skipReason();

test('install-live: polaris-install-tools installs and then reuses Sigma', { skip: reason ?? false, timeout: 900_000 }, async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'bd-install-live-')));
  const bridge = await findBridge(process.env);
  if ('missing' in bridge) return;
  // The MCP's Bridge and cache by override; Bridge's tools (under HOME), the link and the record in scratch.
  const hookHome: Env = {
    ...process.env,
    HOME: home,
    BLACKDUCK_HOME: join(home, '.blackduck'),
    BLACKDUCK_MCP_BRIDGE_PATH: bridge.path,
    BLACKDUCK_MCP_BRIDGE_CACHE_DIR: cacheDir(process.env),
  };
  const link = await scanLinkPath(hookHome, root);
  mkdirSync(dirname(link), { recursive: true });
  copyFileSync(await scanLinkPath(process.env, root), link);
  const log = captureLogger();
  const first = await installSigma(hookHome, root, log);
  assert.equal(first.ok, true, log.text());
  if (!first.ok) return;
  assert.match(execFileSync(first.path, ['--version'], { encoding: 'utf8' }), new RegExp(first.version.replaceAll('.', '\\.')));

  const second = await installSigma(hookHome, root, log);
  assert.equal(second.ok && second.downloaded, false, 'second run reuses Sigma');
  assert.equal(second.ok && second.path, first.path);

  const both = await Promise.all([installSigma(hookHome, root), installSigma(hookHome, root)]);
  assert.ok(both.every((r) => r.ok), JSON.stringify(both));
});
