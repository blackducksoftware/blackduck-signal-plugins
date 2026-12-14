import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildVersion, scanVersion } from '../../tools/release/build-version.mts';
import { compareSemver } from '../../tools/release/semver.mts';

test('release branch builds use the branch version', () =>
  assert.equal(
    buildVersion({ branch: 'release-1.1.0', defaultBranch: 'main', tags: ['v1.0.0'], count: 42 }),
    '1.1.0-build.42',
  ));

test('default branch builds use the next minor after the highest final tag', () =>
  assert.equal(
    buildVersion({
      branch: 'main',
      defaultBranch: 'main',
      tags: ['v1.0.0', 'v1.10.0', 'v1.9.0', 'v2.0.0-rc1'],
      count: 7,
    }),
    '1.11.0-dev.7',
  ));

test('a default branch build sorts above the release it comes after, and a patch of it', () => {
  const dev = buildVersion({ branch: 'main', defaultBranch: 'main', tags: ['v1.2.0', 'v1.2.1'], count: 57 });
  assert.equal(dev, '1.3.0-dev.57');
  for (const release of ['1.2.0', '1.2.1']) assert.equal(compareSemver(dev, release), 1, release);
});

test('default branch falls back to 0.1.0 with no final tags', () =>
  assert.equal(buildVersion({ branch: 'main', defaultBranch: 'main', tags: ['v0.1.0-rc4'], count: 3 }), '0.1.0-dev.3'));

test('rejects a malformed release branch name', () =>
  assert.throws(
    () => buildVersion({ branch: 'release-1.2', defaultBranch: 'main', tags: [], count: 1 }),
    /release-X\.Y\.Z/,
  ));

test('rejects any other branch, including the old release/X.Y.Z form', () => {
  for (const branch of ['UD-1', 'release/1.1.0']) {
    assert.throws(
      () => buildVersion({ branch, defaultBranch: 'main', tags: [], count: 1 }),
      /Cannot version branch/,
      branch,
    );
  }
});

test('the CLI runs when started through a symlink', () => {
  const dir = mkdtempSync(join(tmpdir(), 'build-version-'));
  try {
    const link = join(dir, 'build-version.mts');
    symlinkSync(fileURLToPath(new URL('../../tools/release/build-version.mts', import.meta.url)), link);
    const out = execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', link], {
      cwd: fileURLToPath(new URL('../..', import.meta.url)),
      env: { ...process.env, CI_COMMIT_BRANCH: 'release-1.2.3', CI_DEFAULT_BRANCH: 'main' },
      encoding: 'utf8',
    });
    assert.match(out, /^1\.2\.3-build\.\d+\n$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('scanVersion is the release number on a release branch', () =>
  assert.equal(
    scanVersion({ branch: 'release-0.3.0', defaultBranch: 'main', count: 40, sha: 'a'.repeat(40) }),
    '0.3.0',
  ));

test('scanVersion on the default branch is main-<count>-<7-char hash>, with no release number', () => {
  const version = scanVersion({ branch: 'main', defaultBranch: 'main', count: 38, sha: '1a2b3c4d5e6f' });
  assert.equal(version, 'main-38-1a2b3c4');
  assert.doesNotMatch(version, /\d+\.\d+\.\d+/);
});

test('scanVersion rejects other branches and malformed release branches', () => {
  for (const branch of ['UD-1', 'release-1.2', 'release/1.2.3']) {
    assert.throws(
      () => scanVersion({ branch, defaultBranch: 'main', count: 1, sha: 'abcdef0' }),
      /Cannot version branch|must be named release-X\.Y\.Z/,
      branch,
    );
  }
});

/** Runs the CLI on this checkout as `branch`, with extra arguments; returns stdout, or the failure. */
function runCli(branch: string, ...args: string[]) {
  return spawnSync(
    process.execPath,
    [
      '--disable-warning=ExperimentalWarning',
      fileURLToPath(new URL('../../tools/release/build-version.mts', import.meta.url)),
      ...args,
    ],
    {
      cwd: fileURLToPath(new URL('../..', import.meta.url)),
      env: { ...process.env, CI_COMMIT_BRANCH: branch, CI_DEFAULT_BRANCH: 'main' },
      encoding: 'utf8',
    },
  );
}

test('the CLI prints the scan version with --scan and the build version without', () => {
  assert.equal(runCli('release-1.2.3', '--scan').stdout, '1.2.3\n');
  assert.match(runCli('release-1.2.3').stdout, /^1\.2\.3-build\.\d+\n$/);
  assert.match(runCli('main', '--scan').stdout, /^main-\d+-[0-9a-f]{7}\n$/);
});

test('the CLI refuses an unknown argument', () => {
  const result = runCli('main', '--bogus');
  assert.equal(result.status, 2);
  assert.match(result.stderr, /usage: node tools\/release\/build-version\.mts \[--scan\]/);
});
