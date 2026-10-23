import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handle } from '../sast-hook.mjs';
import { isManifestFile } from '../lib/manifests.mjs';
import { listManifests } from '../lib/state.mjs';

const issue = (over = {}) => ({
  id: 'os_cmd_injection_core_javascript',
  fingerprint: 'fp1',
  title: 'OS Command Injection',
  severity: 'critical',
  cwe: ['78'],
  file: '',
  startLine: 2,
  endLine: 2,
  message: 'Tainted data reaches an OS command.',
  remediation: 'Sanitize the input.',
  ...over,
});

function setup() {
  const cwd = mkdtempSync(join(tmpdir(), 'bd-manifest-ws-'));
  const base = mkdtempSync(join(tmpdir(), 'bd-manifest-state-'));
  const file = join(cwd, 'app.js');
  writeFileSync(file, 'line1\nline2\nline3\nline4\n');
  const scans = [];
  let result = { status: 'ok', issues: [] };
  const deps = {
    base,
    env: {},
    runSigma: async (f) => {
      scans.push(f);
      return result;
    },
  };
  return { cwd, base, file, deps, scans, setResult: (r) => (result = r) };
}

const post = (cwd, tool_name, tool_input) => ({ hook_event_name: 'PostToolUse', cwd, tool_name, tool_input });
const stop = (cwd) => ({ hook_event_name: 'Stop', cwd });
const edit = (t, file = join(t.cwd, 'package.json')) =>
  handle(post(t.cwd, 'Edit', { file_path: file, old_string: 'a', new_string: 'b' }), t.deps);

test('isManifestFile matches listed names and lockfile suffixes', () => {
  for (const name of ['package.json', 'yarn.lock', 'requirements.txt', 'go.sum', 'Cargo.lock', 'App.csproj', 'x.fsproj', 'x.vbproj', 'pom.xml']) {
    assert.equal(isManifestFile(join('/repo', name)), true, name);
  }
  for (const name of ['package.jsonx', 'app.js', 'README.md', 'csproj.txt', 'lockfile.md']) {
    assert.equal(isManifestFile(join('/repo', name)), false, name);
  }
});

test('an edited manifest is recorded and never scanned', async () => {
  const t = setup();
  assert.deepEqual(await edit(t), {});
  assert.deepEqual(await listManifests(t.cwd, t.base), [join(t.cwd, 'package.json')]);
  assert.deepEqual(t.scans, []);
});

test('a manifest-only session gets a notice at stop but is not blocked', async () => {
  const t = setup();
  await edit(t);
  const out = await handle(stop(t.cwd), t.deps);
  assert.equal(out.decision, undefined);
  assert.match(out.systemMessage, /dependency files changed \(package\.json\)/);
  assert.match(out.systemMessage, /Third-party components were not analyzed/);
  assert.deepEqual(t.scans, []);
});

test('the notice shows once: state is cleared after the stop', async () => {
  const t = setup();
  await edit(t);
  await handle(stop(t.cwd), t.deps);
  assert.deepEqual(await listManifests(t.cwd, t.base), []);
  assert.deepEqual(await handle(stop(t.cwd), t.deps), {});
});

test('the notice lists at most five files and counts the rest', async () => {
  const t = setup();
  for (const name of ['a/package.json', 'b/yarn.lock', 'c/go.mod', 'd/Gemfile', 'e/pom.xml', 'f/Cargo.toml']) {
    await edit(t, join(t.cwd, name));
  }
  const out = await handle(stop(t.cwd), t.deps);
  assert.match(out.systemMessage, /\(a\/package\.json, b\/yarn\.lock, c\/go\.mod, d\/Gemfile, e\/pom\.xml \+1 more\)/);
});

test('a code finding still blocks, and the notice waits until the stop is allowed', async () => {
  const t = setup();
  await edit(t);
  await handle(post(t.cwd, 'Edit', { file_path: t.file, old_string: 'x', new_string: 'line2' }), t.deps);
  t.setResult({ status: 'ok', issues: [issue()] });

  const blocked = await handle(stop(t.cwd), t.deps);
  assert.equal(blocked.decision, 'block');
  assert.equal(blocked.systemMessage, undefined);
  assert.equal((await listManifests(t.cwd, t.base)).length, 1);

  t.setResult({ status: 'ok', issues: [] });
  const allowed = await handle(stop(t.cwd), t.deps);
  assert.equal(allowed.decision, undefined);
  assert.match(allowed.systemMessage, /package\.json/);
});

test('the round-cap message and the notice are both shown', async () => {
  const t = setup();
  await edit(t);
  await handle(post(t.cwd, 'Edit', { file_path: t.file, old_string: 'x', new_string: 'line2' }), t.deps);
  t.setResult({ status: 'ok', issues: [issue()] });
  for (let i = 0; i < 3; i++) await handle(stop(t.cwd), t.deps);

  const out = await handle(stop(t.cwd), t.deps);
  assert.match(out.systemMessage, /still unresolved after 3 rounds/);
  assert.match(out.systemMessage, /package\.json/);
});
