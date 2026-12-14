import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { collectResults, evalArgs, PLUGIN, stageSuite, SUITE } from '../../tools/eval/run.mts';

const cleanups: string[] = [];
afterEach(() => {
  for (const dir of cleanups.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function write(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

function fixture(): { root: string; stage: string } {
  const root = mkdtempSync(join(tmpdir(), 'eval-root-'));
  const stage = mkdtempSync(join(tmpdir(), 'eval-stage-'));
  cleanups.push(root, stage);
  write(root, {
    [join(PLUGIN, 'skills', 'scan', 'SKILL.md')]: 'scan',
    [join(SUITE, 'scan-my-changes', 'case.yaml')]: 'case',
    [join(SUITE, 'mocks', 'black-duck', 'list_issues.json')]: '{}',
    [join(SUITE, 'results', 'old-run', 'report.html')]: 'old',
  });
  return { root, stage };
}

test('stageSuite copies the plugin with the suite as its evals/, without earlier results', () => {
  const { root, stage } = fixture();
  const plugin = stageSuite(root, stage);
  assert.equal(readFileSync(join(plugin, 'skills', 'scan', 'SKILL.md'), 'utf8'), 'scan');
  assert.equal(readFileSync(join(plugin, 'evals', 'scan-my-changes', 'case.yaml'), 'utf8'), 'case');
  assert.equal(readFileSync(join(plugin, 'evals', 'mocks', 'black-duck', 'list_issues.json'), 'utf8'), '{}');
  assert.ok(!existsSync(join(plugin, 'evals', 'results')), 'earlier results are not staged');
  assert.ok(!existsSync(join(root, PLUGIN, 'evals')), 'the real plugin folder is untouched');
});

test('collectResults copies a run back next to the earlier ones', () => {
  const { root, stage } = fixture();
  const plugin = stageSuite(root, stage);
  write(plugin, { [join('evals', 'results', '2026-12-10T23-00-00', 'report.html')]: 'new' });
  assert.deepEqual(collectResults(plugin, root), [join(SUITE, 'results', '2026-12-10T23-00-00')]);
  assert.deepEqual(readdirSync(join(root, SUITE, 'results')).sort(), ['2026-12-10T23-00-00', 'old-run']);
});

test('collectResults has nothing to copy when the run wrote no results', () => {
  const { root, stage } = fixture();
  assert.deepEqual(collectResults(stageSuite(root, stage), root), []);
});

test('evalArgs grants reading the staged plugin and passes extra options last', () => {
  const args = evalArgs('/tmp/x/blackduck', ['--case', 'scan-my-changes']);
  assert.deepEqual(args.slice(0, 3), ['plugin', 'eval', '/tmp/x/blackduck']);
  assert.ok(args.includes('Read(//tmp/x/blackduck/**)'));
  assert.deepEqual(args.slice(-2), ['--case', 'scan-my-changes']);
});

test('stageSuite leaves out an evals/ left in the plugin folder from before the suite moved', () => {
  const { root, stage } = fixture();
  write(join(root, PLUGIN), { [join('evals', 'results', 'stale-run', 'report.html')]: 'stale' });
  const plugin = stageSuite(root, stage);
  assert.ok(!existsSync(join(plugin, 'evals', 'results')), 'stale results are not staged');
  assert.equal(readFileSync(join(plugin, 'evals', 'scan-my-changes', 'case.yaml'), 'utf8'), 'case');
});

test('the repository keeps the suite out of the plugin folder', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  assert.ok(existsSync(join(root, SUITE, 'scan-my-changes', 'case.yaml')));
  // Tracked files only: an old local run may still have results in the (ignored) old folder.
  const tracked = execFileSync('git', ['ls-files', '--', join(PLUGIN, 'evals')], { cwd: root, encoding: 'utf8' });
  assert.equal(tracked, '');
});
