import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const readJson = (path: string) => JSON.parse(readFileSync(join(root, path), 'utf8'));

const marketplace = readJson('.claude-plugin/marketplace.json');
const pluginJson = readJson('plugins/blackduck/.claude-plugin/plugin.json');
const tracked: string[] = execFileSync('git', ['ls-files', 'plugins/blackduck'], { cwd: root, encoding: 'utf8' })
  .split('\n')
  .filter(Boolean);

test('marketplace is named blackduck and lists the plugin folder', () => {
  assert.equal(marketplace.name, 'blackduck');
  assert.deepEqual(
    marketplace.plugins.map((p: { name: string; source: string }) => [p.name, p.source]),
    [['blackduck', './plugins/blackduck']],
  );
});

test('plugin.json name matches the marketplace entry', () => assert.equal(pluginJson.name, 'blackduck'));

test('plugin.json version, when present, is X.Y.Z', () => {
  if ('version' in pluginJson) assert.match(pluginJson.version, /^\d+\.\d+\.\d+$/);
});

// Tests and the eval suite live outside the plugin folder (evals/blackduck/; npm run eval stages a copy of the plugin
// with the suite inside it), so users never install them.
test('plugin folder has no tests or evals', () =>
  assert.deepEqual(
    tracked.filter((f) => /\/(test|evals)\//.test(f) || /\.(test|live)\.m?[jt]s$/.test(f)),
    [],
  ));

test('every plugin file is within the directory size limit', () => {
  const big = tracked.filter((f) => statSync(join(root, f)).size > 262144);
  assert.deepEqual(big, []);
});

test('plugin folder has at most 512 files and no symlinks', () => {
  assert.ok(tracked.length <= 512);
  assert.deepEqual(
    tracked.filter((f) => lstatSync(join(root, f)).isSymbolicLink()),
    [],
  );
});

test('plugin README has at least 40 words', () => {
  const words = readFileSync(join(root, 'plugins/blackduck/README.md'), 'utf8').split(/\s+/).filter(Boolean);
  assert.ok(words.length >= 40);
});
