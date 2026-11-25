#!/usr/bin/env node
// Black Duck Sigma SAST hook. PostToolUse records what Claude changed; Stop scans those files
// with Sigma through Bridge and blocks while Claude's own changes still carry findings.
import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dispatch, workspaceRoot, type HookInput, type HookOutput } from './lib/claude-code.mts';
import { debugLog } from './lib/debug-log.mts';
import { runSigmaBatch as defaultRunSigmaBatch } from './lib/sigma.mts';
import { defaultSigmaNote, installSigma } from './lib/sigma-install.mts';
import type { HookDeps } from './lib/types.mts';

export const INSTALL_FLAG = '--install-sigma';

/** Runs this script detached with `--install-sigma <root>`, so the install outlives the hook. */
export function startInstall(root: string): void {
  try {
    const child = spawn(
      process.execPath,
      ['--disable-warning=ExperimentalWarning', fileURLToPath(import.meta.url), INSTALL_FLAG, root],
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
    defaultRunSigmaBatch(paths, {
      ...opts,
      env,
      workspaceRoot: await workspaceRoot(input, env),
      log: (msg) => debugLog(env, `Sigma ${msg}`, deps.base),
    });
  return dispatch(input, {
    base: deps.base,
    env,
    runSigmaBatch: deps.runSigmaBatch ?? scan,
    now: deps.now ?? Date.now,
    startInstall: deps.startInstall ?? startInstall,
    sigmaNote: deps.sigmaNote ?? ((root) => defaultSigmaNote(env, root)),
  });
}

async function main() {
  let output = {};
  try {
    let raw = '';
    for await (const chunk of process.stdin) raw += chunk;
    // Unchecked: parsed straight from stdin.
    const input: Partial<HookInput> = raw.trim() ? JSON.parse(raw) : {};
    output = await handle({ cwd: process.cwd(), ...input });
  } catch (err) {
    process.stderr.write(`[blackduck-sast] ${err instanceof Error ? (err.stack ?? err) : err}\n`);
  }
  process.stdout.write(`${JSON.stringify(output)}\n`);
}

async function installMain(root: string | undefined) {
  const log = (msg: string) => debugLog(process.env, `SigmaInstall ${msg}`);
  try {
    if (root) await installSigma(process.env, root, log);
    else await log('no workspace root given');
  } catch (err) {
    await log(`install crashed: ${err instanceof Error ? err.message : err}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  if (process.argv[2] === INSTALL_FLAG) await installMain(process.argv[3]);
  else await main();
}
