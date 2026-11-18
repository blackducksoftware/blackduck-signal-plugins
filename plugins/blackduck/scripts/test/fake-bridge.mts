// Test helper: a stand-in for bridge-cli that records each call.
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type FakeBridgeOptions = { code?: number; out?: string; stdout?: string; sleepMs?: number };

/** Writes `bridge-cli` into `dir`: it records argv, token variables, cache dir and input, writes `out` to `--out`, and exits `code`. */
export function fakeBridge(dir: string, { code = 0, out = '{"data":{}}', stdout = '', sleepMs = 0 }: FakeBridgeOptions = {}) {
  const calls = join(dir, 'calls.jsonl');
  const path = join(dir, 'bridge-cli');
  writeFileSync(
    path,
    `#!${process.execPath}
const fs = require('node:fs');
const a = process.argv.slice(2);
const at = (f) => a[a.indexOf(f) + 1];
const start = Date.now();
setTimeout(() => {
  fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ argv: a, start, end: Date.now(),
    token: process.env.BRIDGE_polaris_accessToken ?? null, polarisToken: process.env.POLARIS_ACCESS_TOKEN ?? null,
    cache: process.env.BRIDGE_CACHE_DIR ?? null, input: fs.readFileSync(at('--input'), 'utf8'),
    inputMode: fs.statSync(at('--input')).mode & 0o777, home: at('--home') }) + '\\n');
  fs.writeFileSync(at('--out'), ${JSON.stringify(out)});
  process.stdout.write(${JSON.stringify(stdout)});
  process.exit(${code});
}, ${sleepMs});
`,
  );
  chmodSync(path, 0o755);
  return { path, calls };
}

export const readCalls = (calls: string): any[] =>
  existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
