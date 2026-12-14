// Test helper: runs a script in its own Node process, so per-process state (the log writer's give-up flag) starts fresh.
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Env } from '../../../plugins/blackduck/scripts/lib/types.mts';

export const hookScript = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  'plugins',
  'blackduck',
  'scripts',
  'sast-hook.mts',
);

/**
 * Runs `script` with `args`, `stdin` and `env` (plus PATH, the parent's unless `path` is given). Rejects on a non-zero exit, on stderr output, or after
 * 30 s, so an endless wait fails the test instead of hanging the suite.
 */
export function runNode(
  script: string,
  args: string[],
  { env = {}, stdin = '', path = process.env.PATH }: { env?: Env; stdin?: string; path?: string } = {},
): Promise<string> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', script, ...args], {
      env: { ...env, PATH: path },
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      if (code === 0 && !err) done(out);
      else fail(new Error(`exit ${code ?? signal}: ${err}`));
    });
    child.stdin.end(stdin);
  });
}

/** One hook event through `sast-hook.mts`, as Claude Code runs it; resolves the hook's stdout. */
export const runHook = (input: object, env: Env, path?: string) =>
  runNode(hookScript, [], { env, stdin: JSON.stringify(input), path });
