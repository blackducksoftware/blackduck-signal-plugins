// Test helper: a stand-in for bridge-cli that records each call.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { platformSuffix } from '../../plugins/blackduck/scripts/lib/bridge.mts';
import type { Env } from '../../plugins/blackduck/scripts/lib/types.mts';

export type FakeBridgeOptions = {
  code?: number;
  out?: string;
  stdout?: string;
  sleepMs?: number;
  /** Written to the input's `sigma.result.filePath`, as Sigma's JSON result. */
  result?: string;
  /** Written to `<home>/sigma_execution/<timestamp>-stdout` and `-stderr`, as Bridge saves Sigma's console. */
  console?: string;
  consoleErr?: string;
};

/** Writes `bridge-cli` into `dir`: it records argv, token variables, plugin option names, every BRIDGE_* key, cache dir and input, writes `out` to `--out`, and exits `code`. */
export function fakeBridge(dir: string, opts: FakeBridgeOptions = {}) {
  const { code = 0, out = '{"data":{}}', stdout = '', sleepMs = 0 } = opts;
  const calls = join(dir, 'calls.jsonl');
  const path = join(dir, 'bridge-cli');
  writeFileSync(
    path,
    `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const a = process.argv.slice(2);
const at = (f) => a[a.indexOf(f) + 1];
const start = Date.now();
setTimeout(() => {
  const input = fs.readFileSync(at('--input'), 'utf8');
  fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ argv: a, start, end: Date.now(),
    token: process.env.BRIDGE_polaris_accessToken ?? null, polarisToken: process.env.POLARIS_ACCESS_TOKEN ?? null,
    cache: process.env.BRIDGE_CACHE_DIR ?? null, input,
    bridgeKeys: Object.keys(process.env).filter((k) => /^BRIDGE_/i.test(k)).sort(),
    optionKeys: Object.keys(process.env).filter((k) => k.startsWith('CLAUDE_PLUGIN_OPTION_')).sort(),
    inputMode: fs.statSync(at('--input')).mode & 0o777, home: at('--home') }) + '\\n');
  const result = ${JSON.stringify(opts.result ?? null)};
  if (result !== null) fs.writeFileSync(JSON.parse(input).data.sigma.result.filePath, result);
  const consoleText = ${JSON.stringify(opts.console ?? null)};
  if (consoleText !== null) {
    const dir = path.join(at('--home'), 'sigma_execution');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '2026_Nov_18_14.59.06-stdout'), consoleText);
    fs.writeFileSync(path.join(dir, '2026_Nov_18_14.59.06-stderr'), ${JSON.stringify(opts.consoleErr ?? '')});
  }
  fs.writeFileSync(at('--out'), ${JSON.stringify(out)});
  process.stdout.write(${JSON.stringify(stdout)});
  process.exit(${code});
}, ${sleepMs});
`,
  );
  chmodSync(path, 0o755);
  return { path, calls };
}

type BridgeCall = {
  argv: string[];
  start: number;
  end: number;
  token: string | null;
  polarisToken: string | null;
  cache: string | null;
  input: string;
  bridgeKeys: string[];
  optionKeys: string[];
  inputMode: number;
  home: string;
};

export const readCalls = (calls: string): BridgeCall[] =>
  existsSync(calls)
    ? readFileSync(calls, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l))
    : [];

/**
 * A Black Duck home whose MCP holds a fake Bridge and the `sigma-execution` workflow, plus a Sigma file
 * named by `BLACKDUCK_SIGMA_PATH`, so `runSigmaBatch` scans through the fake with no install.
 */
export function scanFixture(opts: FakeBridgeOptions & { workflow?: boolean } = {}) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'bd-scan-home-')));
  const sigma = join(home, 'tools', 'sigma', '2026.9.1', 'sigma');
  mkdirSync(join(sigma, '..'), { recursive: true });
  writeFileSync(sigma, '');
  const bridgeDir = join(home, 'mcp', 'bridge', `bridge-cli-thin-client-3.0.199-${platformSuffix()}`);
  mkdirSync(bridgeDir, { recursive: true });
  writeFileSync(join(home, 'mcp', 'bridge', '.bridge-version'), '3.0.199');
  if (opts.workflow !== false) {
    const wf = join(home, 'mcp', 'innerloop', 'workflows', 'sigma-execution', 'versions', '0.0.13');
    mkdirSync(wf, { recursive: true });
    writeFileSync(join(wf, 'workflow.json'), '{}');
  }
  const out = opts.out ?? JSON.stringify({ data: { sigma: { exitCode: opts.code ?? 0 } } });
  const bridge = fakeBridge(bridgeDir, { ...opts, out });
  const env: Env = { BLACKDUCK_HOME: home, BLACKDUCK_SIGMA_PATH: sigma };
  return { home, sigma, bridge, env };
}
