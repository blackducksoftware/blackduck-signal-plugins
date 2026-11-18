#!/usr/bin/env node
// Black Duck Sigma SAST hook. PostToolUse records what Claude changed; Stop scans those files
// with the local Sigma CLI and blocks while Claude's own changes still carry findings.
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { dispatch, type HookInput, type HookOutput } from './lib/claude-code.mts';
import { runSigmaBatch as defaultRunSigmaBatch } from './lib/sigma.mts';
import type { HookDeps } from './lib/types.mts';

export async function handle(input: HookInput, deps: Partial<HookDeps> = {}): Promise<HookOutput> {
  return dispatch(input, {
    base: deps.base,
    env: deps.env ?? process.env,
    runSigmaBatch: deps.runSigmaBatch ?? defaultRunSigmaBatch,
    now: deps.now ?? Date.now,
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

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) await main();
