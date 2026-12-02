// The Black Duck MCP server's Bridge CLI and workflow cache, read in place. The layout is the MCP's:
// the hook never installs Bridge or its workflows.
import { execFile } from 'node:child_process';
import { readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { makeScratch } from './scratch.mts';
import type { Env } from './types.mts';

/** The value, trimmed; undefined when blank or an unfilled `${…}` placeholder. */
export function sanitize(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed || (trimmed.startsWith('${') && trimmed.endsWith('}'))) return undefined;
  return trimmed;
}

/** The URL's origin, or 'invalid'. Never throws. */
export function serverOrigin(url: string): string {
  try {
    const origin = new URL(url).origin;
    return origin === 'null' ? 'invalid' : origin;
  } catch {
    return 'invalid';
  }
}

export const blackduckHome = (env: Env) => sanitize(env.BLACKDUCK_HOME) ?? join(homedir(), '.blackduck');
export const mcpHome = (env: Env) => join(blackduckHome(env), 'mcp');
export const cacheDir = (env: Env) => sanitize(env.BLACKDUCK_MCP_BRIDGE_CACHE_DIR) ?? join(mcpHome(env), 'innerloop');

const PLATFORMS: Record<string, string> = {
  linux_x64: 'linux64',
  linux_arm64: 'linux_arm',
  darwin_x64: 'macosx',
  darwin_arm64: 'macos_arm',
  win32_x64: 'win64',
};

/** The MCP's folder suffix for this OS and CPU; undefined where the MCP ships no Bridge. */
export const platformSuffix = (platform: string = process.platform, arch: string = process.arch) =>
  PLATFORMS[`${platform}_${arch}`];

const isFile = (path: string) =>
  stat(path).then(
    (s) => s.isFile(),
    () => false,
  );

export type BridgeLookup = { path: string; version: string } | { missing: string[] };

export async function findBridge(env: Env): Promise<BridgeLookup> {
  const override = sanitize(env.BLACKDUCK_MCP_BRIDGE_PATH);
  if (override) return (await isFile(override)) ? { path: override, version: 'override' } : { missing: [override] };
  const dir = join(mcpHome(env), 'bridge');
  const versionFile = join(dir, '.bridge-version');
  const version = (await readFile(versionFile, 'utf8').catch(() => '')).trim();
  const suffix = platformSuffix();
  if (!version || !suffix) return { missing: [versionFile] };
  const exe = process.platform === 'win32' ? 'bridge-cli.exe' : 'bridge-cli';
  const path = join(dir, `bridge-cli-thin-client-${version}-${suffix}`, exe);
  return (await isFile(path)) ? { path, version } : { missing: [versionFile, path] };
}

/** Numeric, part by part: string order puts 0.0.9 above 0.0.11. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split('.');
  const pb = b.split('.');
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = Number(pa[i] ?? 0);
    const y = Number(pb[i] ?? 0);
    if (Number.isNaN(x) || Number.isNaN(y)) return (pa[i] ?? '').localeCompare(pb[i] ?? '');
    if (x !== y) return x - y;
  }
  return 0;
}

/** `<name>@<version>` for the highest cached version with a `workflow.json`, or null. */
export async function findWorkflow(env: Env, name: string): Promise<string | null> {
  const dir = join(cacheDir(env), 'workflows', name, 'versions');
  const versions = await readdir(dir).catch(() => [] as string[]);
  versions.sort(compareVersions).reverse();
  for (const v of versions) {
    if (await isFile(join(dir, v, 'workflow.json'))) return `${name}@${v}`;
  }
  return null;
}

/** The stage to run, `<name>@<version>`, for the highest cached version; an absent or older one is missing. */
export async function requireWorkflow(
  env: Env,
  name: string,
  min: string,
): Promise<{ stage: string } | { missing: string; failure: string }> {
  const stage = await findWorkflow(env, name);
  const dir = join(cacheDir(env), 'workflows', name);
  if (!stage) return { missing: dir, failure: `${name} workflow not installed by the Black Duck MCP` };
  const version = stage.slice(name.length + 1);
  if (compareVersions(version, min) < 0)
    return {
      missing: join(dir, 'versions', version),
      failure: `${name} ${version} is too old: the hook needs ${min} or later`,
    };
  return { stage };
}

export type StageRun = { exit: number | null; timedOut: boolean; stdout: string; stderr: string; out: unknown };

export type StageOptions = {
  env: Env;
  timeoutMs: number;
  /** Folder that holds the run's private home and input; the run's own subfolder is removed afterwards. */
  scratchRoot: string;
  /** Variables only the child sees, such as `BRIDGE_polaris_accessToken`. Never written to a file or argv. */
  secretEnv?: Record<string, string>;
  log?: (msg: string) => Promise<void>;
  /** Reads what the run left in its Bridge home, before the home is removed. */
  readHome?: (home: string) => Promise<void>;
};

/**
 * Removed from every child, so a secret reaches Bridge only through `secretEnv`. Every inherited `BRIDGE_*`
 * key goes too, in any letter case: Bridge reads them case-insensitively and each one is an input.
 */
const TOKEN_VARS = ['POLARIS_ACCESS_TOKEN'];
const BRIDGE_KEY = /^BRIDGE_/i;

/** Runs one Bridge stage in a private home that is removed afterwards. Always resolves. */
export async function runStage(bridge: string, stage: string, data: unknown, opts: StageOptions): Promise<StageRun> {
  const tmp = await makeScratch(opts.scratchRoot);
  try {
    const input = join(tmp, 'input.json');
    const outFile = join(tmp, 'out.json');
    await writeFile(input, JSON.stringify({ data }), { mode: 0o600 });
    const env: Record<string, string | undefined> = { ...opts.env };
    for (const k of Object.keys(env)) if (BRIDGE_KEY.test(k)) delete env[k];
    for (const v of TOKEN_VARS) delete env[v];
    env.BRIDGE_CACHE_DIR = cacheDir(opts.env);
    Object.assign(env, opts.secretEnv);
    const args = ['--stage', stage, '--home', join(tmp, 'home'), '--input', input, '--out', outFile];
    await opts.log?.(`run ${bridge} --stage ${stage}`);
    const run = await new Promise<Omit<StageRun, 'out'>>((resolve) => {
      execFile(bridge, args, { env, timeout: opts.timeoutMs, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
        const code = (err as { code?: unknown } | null)?.code;
        resolve({
          exit: err ? (typeof code === 'number' ? code : null) : 0,
          timedOut: Boolean(err?.killed),
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? '') || (err && typeof code !== 'number' ? err.message : ''),
        });
      });
    });
    const out = await readFile(outFile, 'utf8').then(
      (s) => JSON.parse(s),
      () => null,
    );
    await opts.readHome?.(join(tmp, 'home')).catch(() => {});
    return { ...run, out };
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}
