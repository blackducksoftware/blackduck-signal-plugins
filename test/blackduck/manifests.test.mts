import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handle } from '../../plugins/blackduck/scripts/sast-hook.mts';
import { isManifestFile } from '../../plugins/blackduck/scripts/lib/manifests.mts';
import { snapshotManifests } from '../../plugins/blackduck/scripts/lib/manifest-snapshot.mts';
import { listEdits, listManifests } from '../../plugins/blackduck/scripts/lib/state.mts';
import { logEnv } from './helpers/log-env.mts';
import type { HookInput } from '../../plugins/blackduck/scripts/lib/claude-code.mts';
import type { HookDeps, Issue, ScanResult } from '../../plugins/blackduck/scripts/lib/types.mts';

const issue = (over: Partial<Issue> = {}): Issue => ({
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

function setup(): {
  cwd: string;
  base: string;
  file: string;
  deps: Partial<HookDeps>;
  scans: string[];
  setResult: (r: ScanResult) => ScanResult;
} {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'bd-manifest-ws-')));
  const base = mkdtempSync(join(tmpdir(), 'bd-manifest-state-'));
  const file = join(cwd, 'app.js');
  writeFileSync(file, 'line1\nline2\nline3\nline4\n');
  const scans: string[] = [];
  let result: ScanResult = { status: 'ok', issues: [] };
  const deps: Partial<HookDeps> = {
    base,
    env: logEnv().env,
    runSigmaBatch: async (paths) => {
      scans.push(...paths);
      return result.status === 'ok'
        ? { status: 'ok', issues: result.issues.map((i) => ({ ...i, file: paths[0] })) }
        : result;
    },
  };
  return { cwd, base, file, deps, scans, setResult: (r) => (result = r) };
}

type Setup = ReturnType<typeof setup>;
// Real tool inputs carry fields HookInput does not list (old_string, command), so the parameter is open.
const post = (
  cwd: string,
  tool_name: string,
  tool_input: HookInput['tool_input'] & Record<string, unknown>,
): HookInput => ({
  hook_event_name: 'PostToolUse',
  cwd,
  tool_name,
  tool_input,
});
const stop = (cwd: string): HookInput => ({ hook_event_name: 'Stop', cwd });
const edit = (t: Setup, file = join(t.cwd, 'package.json')) =>
  handle(post(t.cwd, 'Edit', { file_path: file, old_string: 'a', new_string: 'b' }), t.deps);

test('isManifestFile matches listed names and lockfile suffixes', () => {
  for (const name of [
    'package.json',
    'yarn.lock',
    'requirements.txt',
    'go.sum',
    'Cargo.lock',
    'App.csproj',
    'x.fsproj',
    'x.vbproj',
    'pom.xml',
  ]) {
    assert.equal(isManifestFile(join('/repo', name)), true, name);
  }
  for (const name of ['package.jsonx', 'app.js', 'README.md', 'csproj.txt', 'lockfile.md']) {
    assert.equal(isManifestFile(join('/repo', name)), false, name);
  }
});

test('isManifestFile matches the added dependency files', async () => {
  for (const name of [
    'Directory.Packages.props',
    'Directory.Build.props',
    'bun.lockb',
    'deno.json',
    'conanfile.txt',
    'vcpkg.json',
    'environment.yml',
    'requirements-dev.txt',
    'requirements_test.txt',
    'foo.gemspec',
  ]) {
    assert.equal(isManifestFile(join('/repo', name)), true, name);
  }
  for (const name of [
    'requirements.md',
    'requirements.txt.bak',
    'conanfile.py',
    'Dockerfile',
    'requirements/base.txt',
  ]) {
    assert.equal(isManifestFile(join('/repo', name)), false, name);
  }

  const t = setup();
  await handle(
    post(t.cwd, 'Edit', { file_path: join(t.cwd, 'requirements-dev.txt'), old_string: 'a', new_string: 'b' }),
    t.deps,
  );
  assert.deepEqual(await listManifests(t.cwd, t.base), [join(t.cwd, 'requirements-dev.txt')]);
  assert.deepEqual(await listEdits(t.cwd, t.base), []);
  const out = await handle(stop(t.cwd), t.deps);
  assert.match(out.systemMessage!, /requirements-dev\.txt/);
  assert.deepEqual(t.scans, []);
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
  assert.match(out.systemMessage!, /dependency files changed \(package\.json\)/);
  assert.match(out.systemMessage!, /Third-party components were not analyzed/);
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
  assert.match(out.systemMessage!, /\(a\/package\.json, b\/yarn\.lock, c\/go\.mod, d\/Gemfile, e\/pom\.xml \+1 more\)/);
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
  assert.match(allowed.systemMessage!, /package\.json/);
});

test('the round-cap message and the notice are both shown', async () => {
  const t = setup();
  await edit(t);
  await handle(post(t.cwd, 'Edit', { file_path: t.file, old_string: 'x', new_string: 'line2' }), t.deps);
  t.setResult({ status: 'ok', issues: [issue()] });
  for (let i = 0; i < 3; i++) await handle(stop(t.cwd), t.deps);

  const out = await handle(stop(t.cwd), t.deps);
  assert.match(out.systemMessage!, /still unresolved after 3 rounds/);
  assert.match(out.systemMessage!, /package\.json/);
});

const bash = (cwd: string, extra: Partial<HookInput> = {}): HookInput => ({
  ...post(cwd, 'Bash', { command: 'npm install' }),
  tool_use_id: 'T1',
  ...extra,
});
const preBash = (cwd: string, extra: Partial<HookInput> = {}): HookInput => ({
  ...post(cwd, 'Bash', { command: 'npm install' }),
  hook_event_name: 'PreToolUse',
  tool_use_id: 'T1',
  ...extra,
});

test('a Bash command that edits a manifest is recorded and the stop is noticed', async () => {
  const t = setup();
  const pkg = join(t.cwd, 'package.json');
  writeFileSync(pkg, '{"dependencies":{"minimist":"1.2.5"}}');
  await handle(preBash(t.cwd), t.deps);
  writeFileSync(pkg, '{"dependencies":{"minimist":"1.2.8"}}');
  assert.deepEqual(await handle(bash(t.cwd), t.deps), {});
  assert.deepEqual(await listManifests(t.cwd, t.base), [pkg]);
  const out = await handle(stop(t.cwd), t.deps);
  assert.equal(out.decision, undefined);
  assert.match(out.systemMessage!, /package\.json/);
});

test('a Bash command that creates a lockfile is recorded', async () => {
  const t = setup();
  await handle(preBash(t.cwd), t.deps);
  writeFileSync(join(t.cwd, 'yarn.lock'), 'new');
  await handle(bash(t.cwd), t.deps);
  assert.deepEqual(await listManifests(t.cwd, t.base), [join(t.cwd, 'yarn.lock')]);
});

test('a Bash command that changes no manifest records nothing', async () => {
  const t = setup();
  writeFileSync(join(t.cwd, 'package.json'), '{}');
  await handle(preBash(t.cwd), t.deps);
  await handle(bash(t.cwd), t.deps);
  assert.deepEqual(await listManifests(t.cwd, t.base), []);
});

test('a Bash command that changes only code files records no manifest', async () => {
  const t = setup();
  await handle(preBash(t.cwd), t.deps);
  writeFileSync(t.file, 'changed by sed\n');
  await handle(bash(t.cwd), t.deps);
  assert.deepEqual(await listManifests(t.cwd, t.base), []);
});

test('PostToolUse for Bash without a matching PreToolUse records nothing', async () => {
  const t = setup();
  writeFileSync(join(t.cwd, 'package.json'), '{}');
  assert.deepEqual(await handle(bash(t.cwd), t.deps), {});
  assert.deepEqual(await listManifests(t.cwd, t.base), []);
});

test('the snapshot is consumed, so a second PostToolUse does not record again', async () => {
  const t = setup();
  await handle(preBash(t.cwd), t.deps);
  writeFileSync(join(t.cwd, 'package.json'), '{"a":1}');
  await handle(bash(t.cwd), t.deps);
  await handle(bash(t.cwd), t.deps);
  assert.deepEqual(await listManifests(t.cwd, t.base), [join(t.cwd, 'package.json')]);
});

test('changedManifests reports changed, created, and deleted paths only', async () => {
  const { changedManifests } = await import('../../plugins/blackduck/scripts/lib/manifest-snapshot.mts');
  assert.deepEqual(changedManifests({ a: 'h1', b: 'h2', c: 'h3' }, { a: 'h1', b: 'h9', d: 'h4' }), ['b', 'c', 'd']);
  assert.deepEqual(changedManifests({ a: 'h1' }, { a: 'h1' }), []);
});

test('the tree walk skips virtualenv and cache folders', async () => {
  const t = setup();
  const skipped = ['venv', '.venv', 'lib/python3.12/site-packages', '__pycache__', '.tox/py312', '.mypy_cache'];
  for (const dir of skipped) {
    mkdirSync(join(t.cwd, dir), { recursive: true });
    writeFileSync(join(t.cwd, dir, 'setup.py'), 'x');
    writeFileSync(join(t.cwd, dir, 'x.lock'), 'x');
  }
  mkdirSync(join(t.cwd, 'env'), { recursive: true });
  writeFileSync(join(t.cwd, 'env', 'package.json'), '{}');
  mkdirSync(join(t.cwd, 'src'), { recursive: true });
  writeFileSync(join(t.cwd, 'src', 'requirements.txt'), 'x');

  const { manifests, listing } = await snapshotManifests(t.cwd, { git: false });
  assert.equal(listing, 'walk');
  const paths = Object.keys(manifests);
  for (const dir of skipped) {
    assert.equal(
      paths.some((p) => p.startsWith(`${join(t.cwd, dir)}/`)),
      false,
      dir,
    );
  }
  assert.ok(paths.includes(join(t.cwd, 'env', 'package.json')));
  assert.ok(paths.includes(join(t.cwd, 'src', 'requirements.txt')));

  const bashT = setup();
  mkdirSync(join(bashT.cwd, '.venv', 'lib'), { recursive: true });
  mkdirSync(join(bashT.cwd, 'src'), { recursive: true });
  await handle(preBash(bashT.cwd), bashT.deps);
  writeFileSync(join(bashT.cwd, '.venv', 'lib', 'setup.py'), 'x');
  writeFileSync(join(bashT.cwd, 'src', 'requirements.txt'), 'x');
  await handle(bash(bashT.cwd), bashT.deps);
  assert.deepEqual(await listManifests(bashT.cwd, bashT.base), [join(bashT.cwd, 'src', 'requirements.txt')]);
  const out = await handle(stop(bashT.cwd), bashT.deps);
  assert.match(out.systemMessage!, /src\/requirements\.txt/);
  assert.doesNotMatch(out.systemMessage!, /\.venv/);
});
