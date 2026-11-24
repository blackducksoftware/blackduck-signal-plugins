#!/usr/bin/env node
// Black Duck Sigma SAST hook. PostToolUse records what Claude changed; Stop scans those files
// with Sigma through Bridge and blocks while Claude's own changes still carry findings.
import { spawn, type SpawnOptions } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dispatch, errorMessage, logSetFor, workspaceRoot, type HookInput, type HookOutput } from './lib/claude-code.mts';
import { createLogger } from './lib/log.mts';
import { runSigmaBatch as defaultRunSigmaBatch } from './lib/sigma.mts';
import { defaultSigmaNote, installSigma, readScanLink } from './lib/sigma-install.mts';
import type { HookDeps } from './lib/types.mts';

export const INSTALL_FLAG = '--install-sigma';

type Spawn = (command: string, args: string[], options: SpawnOptions) => { on(event: 'error', fn: () => void): unknown; unref(): void };

/** Runs this script detached with `--install-sigma <root> <session>`, so the install outlives the hook. */
export function startInstall(root: string, session?: string, run: Spawn = spawn): void {
  try {
    const child = run(
      process.execPath,
      ['--disable-warning=ExperimentalWarning', fileURLToPath(import.meta.url), INSTALL_FLAG, root, session ?? ''],
      { detached: true, stdio: 'ignore', env: process.env },
    );
    child.on('error', () => {});
    child.unref();
  } catch {
    // The install is then missing; Stop reports it.
  }
}

export async function handle(input: HookInput, deps: Partial<HookDeps> = {}): Promise<HookOutput> {
  const env = deps.env ?? process.env;
  const scan: HookDeps['runSigmaBatch'] = async (paths, opts) =>
    defaultRunSigmaBatch(paths, { ...opts, env, workspaceRoot: await workspaceRoot(input, env) });
  return dispatch(input, {
    base: deps.base,
    env,
    runSigmaBatch: deps.runSigmaBatch ?? scan,
    now: deps.now ?? Date.now,
    startInstall: deps.startInstall ?? startInstall,
    sigmaNote: deps.sigmaNote ?? ((root) => defaultSigmaNote(env, root)),
    logOptions: deps.logOptions,
  });
}

const stderr = (err: unknown) => process.stderr.write(`[blackduck-sast] ${err instanceof Error ? (err.stack ?? err) : err}\n`);

async function main() {
  let raw = '';
  let input: Partial<HookInput>;
  try {
    for await (const chunk of process.stdin) raw += chunk;
    // Unchecked: parsed straight from stdin.
    input = raw.trim() ? JSON.parse(raw) : {};
  } catch (err) {
    stderr(err);
    // No session is known yet, so the entry goes to no-project.
    const logger = createLogger(process.env, { kind: 'none' }, {});
    const name = err instanceof Error ? err.name : typeof err;
    await logger.error(`hook input unreadable (${name}, ${Buffer.byteLength(raw)} bytes)`);
    await logger.debug(`hook input parse error: ${errorMessage(err)}`);
    process.stdout.write('{}\n');
    return;
  }
  let output = {};
  try {
    output = await handle({ cwd: process.cwd(), ...input });
  } catch (err) {
    // Already in the session's log: dispatch logs a handler's throw.
    stderr(err);
  }
  process.stdout.write(`${JSON.stringify(output)}\n`);
}

async function installMain(root: string | undefined, session: string | undefined) {
  const env = process.env;
  const link = root ? await readScanLink(env, root).catch(() => null) : null;
  // The install outlives the turn, so its entries carry the session but no turn.
  const logger = createLogger(env, logSetFor(env, link), { session: session || undefined, agent: 'install' });
  const log = (msg: string) => logger.debug(`SigmaInstall ${msg}`);
  try {
    if (root) await installSigma(env, root, log);
    else await log('no workspace root given');
  } catch (err) {
    await log(`install crashed: ${err instanceof Error ? err.message : err}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  if (process.argv[2] === INSTALL_FLAG) await installMain(process.argv[3], process.argv[4]);
  else await main();
}
