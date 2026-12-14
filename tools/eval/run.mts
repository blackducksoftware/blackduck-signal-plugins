// Runs the skill eval suite (evals/blackduck/) against the plugin (plugins/blackduck/).
// `claude plugin eval` reads cases only from inside the plugin root, and the suite must not ship with the plugin, so
// this stages a throwaway copy of the plugin with the suite inside it, runs the evals there, and copies the results
// (scores and the HTML report) back to evals/blackduck/results/.
// Usage: npm run eval [-- <more claude plugin eval options>]
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from '../release/is-main.mts';

export const PLUGIN = join('plugins', 'blackduck');
export const SUITE = join('evals', 'blackduck');
const RESULTS = 'results';

/**
 * Copies the plugin into `stage` and the suite into the copy's evals/, leaving out earlier results and any evals/ left
 * in the plugin folder from before the suite moved. Returns the staged plugin folder.
 */
export function stageSuite(root: string, stage: string): string {
  const plugin = join(stage, 'blackduck');
  const source = join(root, PLUGIN);
  cpSync(source, plugin, { recursive: true, filter: (path) => relative(source, path).split(sep)[0] !== 'evals' });
  const suite = join(root, SUITE);
  cpSync(suite, join(plugin, 'evals'), {
    recursive: true,
    filter: (path) => relative(suite, path).split(sep)[0] !== RESULTS,
  });
  return plugin;
}

/** Copies the staged run's results into the suite's results/ (each run is its own timestamped folder). */
export function collectResults(plugin: string, root: string): string[] {
  const from = join(plugin, 'evals', RESULTS);
  if (!existsSync(from)) return [];
  const to = join(root, SUITE, RESULTS);
  mkdirSync(to, { recursive: true });
  const runs = readdirSync(from);
  for (const run of runs) cpSync(join(from, run), join(to, run), { recursive: true });
  return runs.map((run) => join(SUITE, RESULTS, run));
}

/**
 * The `claude plugin eval` arguments for a staged plugin. The pins and grants are explained in CONTRIBUTING.md
 * ("Skill evals"); the Read grant names the staged copy, which is where the session reads the plugin's files from.
 */
export function evalArgs(plugin: string, extra: string[]): string[] {
  return [
    'plugin',
    'eval',
    plugin,
    '--model',
    'claude-sonnet-5-5',
    '--judge-model',
    'claude-haiku-5-5',
    '--scaffold',
    '--trust-plugin',
    '--ablation',
    'none',
    '--no-publish',
    '--allow-tools',
    `Read(/${plugin}/**)`,
    'Bash(git diff *)',
    'Bash(git ls-files *)',
    ...extra,
  ];
}

if (isMain(import.meta.url)) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  // The real path: the session's Read grant must match the paths it sees (macOS's temp folder is behind a symlink).
  const stage = realpathSync(mkdtempSync(join(tmpdir(), 'blackduck-eval-')));
  let code = 1;
  try {
    const plugin = stageSuite(root, stage);
    code = await new Promise<number>((resolve, reject) => {
      const child = spawn('claude', evalArgs(plugin, process.argv.slice(2)), { stdio: 'inherit' });
      child.on('error', reject);
      child.on('close', (exit) => resolve(exit ?? 1));
    });
    for (const run of collectResults(plugin, root)) console.log(`Results: ${run}`);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
  process.exit(code);
}
