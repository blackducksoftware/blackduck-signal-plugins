// Installs the plugin the way a user does, into a throwaway Claude Code config, and checks that it is installed,
// enabled and (when given) at the expected version. Nothing in your own Claude Code config is touched.
// Usage: npm run smoke:install -- <source> [expected-version]
//   <source>: anything `claude plugin marketplace add` takes: ./ (this checkout), owner/repo (GitHub), a git URL#ref.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { isMain } from './is-main.mts';

export const PLUGIN_ID = 'blackduck@blackduck';

export class SmokeError extends Error {}

export type Runner = (
  cmd: string,
  args: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv },
) => Promise<{ code: number; stdout: string; stderr: string }>;

/** Spawns cmd directly (no shell); a missing command exits 127. */
const defaultRunner: Runner = (cmd, args, { cwd, env }) =>
  new Promise((done, fail) => {
    const child = spawn(cmd, args, { cwd, env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (error: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      if (error.code === 'ENOENT') done({ code: 127, stdout: '', stderr: error.message });
      else fail(error);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      done({ code: code ?? 1, stdout, stderr });
    });
  });

/**
 * Checks `claude plugin list --json` output: the plugin is listed, enabled, and at `expected` when given (main has
 * no version, so Claude Code names that install after its commit and nothing is expected). Returns the version.
 */
export function checkInstalled(listJson: string, expected?: string): string {
  let plugins: unknown;
  try {
    plugins = JSON.parse(listJson);
  } catch {
    throw new SmokeError(`claude plugin list --json did not print JSON: ${listJson.trim().slice(0, 200)}`);
  }
  if (!Array.isArray(plugins)) throw new SmokeError('claude plugin list --json did not print a list');
  const plugin = plugins.find((p: { id?: unknown }) => p?.id === PLUGIN_ID) as
    | { version?: unknown; enabled?: unknown }
    | undefined;
  if (!plugin) throw new SmokeError(`${PLUGIN_ID} is not installed`);
  if (plugin.enabled !== true) throw new SmokeError(`${PLUGIN_ID} is installed but not enabled`);
  const version = typeof plugin.version === 'string' ? plugin.version : '(no version)';
  if (expected !== undefined && version !== expected) {
    throw new SmokeError(`${PLUGIN_ID} is version ${version}, expected ${expected}`);
  }
  return version;
}

export function parseSmokeArgs(args: string[]): { source: string; expected: string | undefined } | undefined {
  const [source, expected, ...rest] = args;
  if (!source || source.startsWith('-') || rest.length > 0) return undefined;
  if (expected !== undefined && !/^\d+\.\d+\.\d+$/.test(expected)) return undefined;
  return { source, expected };
}

export async function smokeInstall(opts: {
  source: string;
  expected?: string;
  run?: Runner;
}): Promise<{ version: string }> {
  const { expected, run = defaultRunner } = opts;
  // The commands run in a temp folder, so a local folder must be passed as an absolute path.
  const source = existsSync(opts.source) ? resolve(opts.source) : opts.source;
  const cwd = mkdtempSync(join(tmpdir(), 'smoke-install-'));
  try {
    const configDir = join(cwd, 'cfg');
    mkdirSync(configDir);
    const env = { ...process.env, CLAUDE_CONFIG_DIR: configDir };
    const claude = async (...args: string[]) => {
      const result = await run('claude', args, { cwd, env });
      if (result.code === 127) {
        throw new SmokeError('The Claude Code CLI (claude) is required: npm install -g @anthropic-ai/claude-code');
      }
      if (result.code !== 0) {
        throw new SmokeError(
          `claude ${args.join(' ')} failed: ${(result.stderr.trim() || result.stdout.trim()).slice(0, 2000)}`,
        );
      }
      return result.stdout;
    };
    await claude('plugin', 'marketplace', 'add', source);
    await claude('plugin', 'install', PLUGIN_ID);
    return { version: checkInstalled(await claude('plugin', 'list', '--json'), expected) };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

if (isMain(import.meta.url)) {
  const parsed = parseSmokeArgs(process.argv.slice(2));
  if (!parsed) {
    console.error('usage: npm run smoke:install -- <source> [expected X.Y.Z]');
    process.exit(1);
  }
  try {
    const { version } = await smokeInstall(parsed);
    console.log(`smoke:install: ${PLUGIN_ID} ${version} installed and enabled from ${parsed.source}`);
  } catch (error) {
    if (!(error instanceof SmokeError)) throw error;
    console.error(`smoke:install: ${error.message}`);
    process.exit(1);
  }
}
