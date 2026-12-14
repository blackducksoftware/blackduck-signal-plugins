import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ciPipeline, finish, REQUIRED_JOBS } from '../../tools/release/finish.mts';
import { git } from '../../tools/release/git.mts';
import { ReleaseError, type Run } from '../../tools/release/preflight.mts';
import { PLUGIN_JSON } from '../../tools/release/promote.mts';
import { cloneOf, GITLAB_HOST, GITLAB_PROJECT, makeRemote, type Remote, useGitlabOrigin } from './helpers/repo.mts';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

// A fixed plugin.json without a version, as on main (not the repo's own, which has one on a release commit).
const PLUGIN = [
  '{',
  '  "name": "blackduck",',
  '  "description": "Black Duck plugin.",',
  '  "license": "Apache-2.0"',
  '}',
  '',
].join('\n');
const CHANGELOG = [
  '# Changelog',
  '',
  '## [Unreleased]',
  '### Added',
  '- something new',
  '',
  '## [1.0.0] - 2026-10-07',
  '### Added',
  '- Initial release',
  '',
  '[1.0.0]: https://example.com/releases/tag/v1.0.0',
  '',
].join('\n');
const TODAY = '2026-12-10';
const ENC = encodeURIComponent(GITLAB_PROJECT);
type Result = { code: number; stdout: string; stderr: string };
const ok = (stdout = ''): Result => ({ code: 0, stdout, stderr: '' });
/** What glab api really does on a non-2xx answer: exit 1, the JSON body on stdout, the message on stderr. */
const httpError = (status: number, message: string): Result => ({
  code: 1,
  stdout: JSON.stringify({ message }),
  stderr: `glab: ${message} (HTTP ${status})`,
});

const pipelinesOf = (branch: string) =>
  `api --hostname ${GITLAB_HOST} projects/${ENC}/pipelines?ref=${encodeURIComponent(branch)}&sha=`;
/** The pipelines API answer for one commit: its latest pipeline (id 1), or none. */
const pipelines =
  (exists = true) =>
  (sha: string) =>
    ok(JSON.stringify(exists ? [{ id: 1, sha, ref: 'release-1.1.0', web_url: `https://ci/${sha}` }] : []));
/** The jobs API answer: every required job passed, except those given another status. */
const jobs = (overrides: Record<string, string> = {}) =>
  ok(
    JSON.stringify(
      Object.entries({ ...Object.fromEntries(REQUIRED_JOBS.map((name) => [name, 'success'])), ...overrides }).map(
        ([name, status]) => ({ name, status }),
      ),
    ),
  );

/**
 * A fake glab: answers preflight as a logged-in Maintainer, the release branch pipeline as passed (or `pipeline` and
 * `jobs`), and records every call.
 */
function fakeGlab(
  answers: {
    version?: Result;
    pipeline?: (sha: string) => Result;
    jobs?: Result;
    /** The release branch glab is asked about. */
    branch?: string;
  } = {},
) {
  const branch = answers.branch ?? 'release-1.1.0';
  const pipelinesQuery = pipelinesOf(branch);
  const calls: string[][] = [];
  const run: Run = async (cmd, args) => {
    assert.equal(cmd, 'glab');
    calls.push(args);
    const line = args.join(' ');
    if (line === '--version') return answers.version ?? ok('glab 1.115.0');
    if (line === `auth status --hostname ${GITLAB_HOST}`) return ok();
    if (line === `api --hostname ${GITLAB_HOST} user`) return ok('{"id":7,"username":"maintainer"}');
    if (line === `api --hostname ${GITLAB_HOST} projects/${ENC}/members/all/7`) return ok('{"id":7,"access_level":40}');
    if (line.startsWith(pipelinesQuery) && line.endsWith('&per_page=1')) {
      return (answers.pipeline ?? pipelines())(line.slice(pipelinesQuery.length, -'&per_page=1'.length));
    }
    if (line === `api --hostname ${GITLAB_HOST} projects/${ENC}/pipelines/1/jobs?per_page=100`) {
      return answers.jobs ?? jobs();
    }
    return { code: 1, stdout: '', stderr: `unexpected glab ${line}` };
  };
  /** The commits whose release branch pipeline was asked for. */
  const pipelineShas = () =>
    calls
      .map((args) => args.join(' '))
      .flatMap((line) => (line.startsWith(pipelinesQuery) ? [line.split('sha=')[1]!.split('&')[0]!] : []));
  return { run, calls, pipelineShas };
}

/** A remote with `main` (plugin.json without version, a changelog with Unreleased entries) and a Maintainer clone. */
async function setup(): Promise<{ r: Remote; clone: string }> {
  const r = await makeRemote();
  cleanups.push(r.cleanup);
  await r.commit({ [PLUGIN_JSON]: PLUGIN, 'CHANGELOG.md': CHANGELOG }, 'main');
  await git(r.work, 'push', '-q', 'origin', 'main');
  const clone = await cloneOf(r.remote);
  await useGitlabOrigin(clone, r.remote);
  return { r, clone };
}

const remoteRef = (r: Remote, ref: string) => git(r.remote, 'rev-parse', '--verify', '-q', ref).catch(() => null);
const remoteRefs = (r: Remote) => git(r.remote, 'for-each-ref', '--format=%(refname) %(objectname)');

/** Makes the remote refuse tag pushes until the returned function is called: a run that fails after its push. */
function rejectTags(r: Remote): () => void {
  const hook = join(r.remote, 'hooks', 'update');
  writeFileSync(hook, '#!/bin/sh\ncase "$1" in refs/tags/*) echo "tags refused" >&2; exit 1;; esac\n');
  chmodSync(hook, 0o755);
  return () => rmSync(hook);
}

/** Tags v1.0.0 on main's head and pushes it. */
async function tagOnRemote(r: Remote, tag: string) {
  await git(r.work, 'tag', tag);
  await git(r.work, 'push', '-q', 'origin', tag);
}

/** Creates release-<version> on origin at `from` (as GitLab's New branch does) and checks it out in clone. */
async function cutBranch(clone: string, version: string, from = 'refs/remotes/origin/main'): Promise<void> {
  const branch = `release-${version}`;
  await git(clone, 'fetch', '-q', '--tags', 'origin');
  await git(clone, 'push', '-q', 'origin', `${from}^{commit}:refs/heads/${branch}`);
  await git(clone, 'fetch', '-q', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`);
  await git(clone, 'checkout', '-q', '-b', branch, `refs/remotes/origin/${branch}`);
}

async function onReleaseBranch(): Promise<{ r: Remote; clone: string }> {
  const { r, clone } = await setup();
  await cutBranch(clone, '1.1.0');
  return { r, clone };
}

test('finish refuses off a release branch, with a dirty tree, or behind origin', async () => {
  const { r, clone } = await onReleaseBranch();
  const before = await remoteRefs(r);
  const glab = fakeGlab();

  await git(clone, 'checkout', '-q', 'main');
  await assert.rejects(finish({ cwd: clone, run: glab.run, today: TODAY }), /not on a release branch/i);

  await git(clone, 'checkout', '-q', 'release-1.1.0');
  writeFileSync(join(clone, 'CHANGELOG.md'), `${CHANGELOG}- local edit\n`);
  await assert.rejects(finish({ cwd: clone, run: glab.run, today: TODAY }), /uncommitted changes/);
  await git(clone, 'checkout', '--', 'CHANGELOG.md');

  await git(r.work, 'fetch', '-q', 'origin');
  await git(r.work, 'checkout', '-q', '-b', 'release-1.1.0', 'origin/release-1.1.0');
  await r.commit({ fix: 'x' }, 'fix on the release branch');
  await git(r.work, 'push', '-q', 'origin', 'release-1.1.0');
  const afterFix = await remoteRefs(r);
  assert.notEqual(afterFix, before);
  await assert.rejects(finish({ cwd: clone, run: glab.run, today: TODAY }), /differs from origin.*git pull --rebase/);

  assert.equal(await remoteRefs(r), afterFix);
});

test('finish commits, pushes and tags', async () => {
  const { r, clone } = await onReleaseBranch();
  const glab = fakeGlab();
  const lines: string[] = [];
  const result = await finish({
    cwd: clone,
    run: glab.run,
    today: TODAY,
    log: (line) => lines.push(line),
  });
  assert.deepEqual(result, { version: '1.1.0', steps: ['commit', 'push', 'tag'] });

  const head = await remoteRef(r, 'release-1.1.0');
  assert.equal(await git(r.remote, 'log', '-1', '--format=%s', 'release-1.1.0'), 'Release 1.1.0');
  assert.equal(JSON.parse(await git(r.remote, 'show', `release-1.1.0:${PLUGIN_JSON}`)).version, '1.1.0');
  assert.match(await git(r.remote, 'show', 'release-1.1.0:CHANGELOG.md'), /\n## \[1\.1\.0\] - 2026-12-10\n/);
  assert.ok(lines.includes('commit: Release 1.1.0'), lines.join('\n'));
  assert.equal(await git(r.remote, 'cat-file', '-t', 'v1.1.0'), 'tag');
  assert.equal(await git(r.remote, 'rev-parse', 'v1.1.0^{commit}'), head);
  assert.equal(
    await git(r.remote, 'for-each-ref', '--format=%(contents:subject)', 'refs/tags/v1.1.0'),
    'Release 1.1.0',
  );
  assert.equal(
    lines.at(-2),
    `Tagged v1.1.0. CI will promote it to stable: https://${GITLAB_HOST}/${GITLAB_PROJECT}/-/pipelines`,
  );
});

const REMINDER = 'Next: open an MR to main with the [1.1.0] CHANGELOG section (see CONTRIBUTING.md "After a release").';

test('finish reminds about the changelog MR to main, also when a rerun has nothing to do', async () => {
  const { clone } = await onReleaseBranch();
  const first: string[] = [];
  await finish({ cwd: clone, run: fakeGlab().run, today: TODAY, log: (line) => first.push(line) });
  assert.ok(first.includes(REMINDER), first.join('\n'));

  const again: string[] = [];
  await finish({
    cwd: clone,
    run: fakeGlab().run,
    today: TODAY,
    log: (line) => again.push(line),
  });
  assert.ok(again.includes(REMINDER), again.join('\n'));
});

test('finish resumes after a partial run', async () => {
  const { r, clone } = await onReleaseBranch();
  const allowTags = rejectTags(r);
  await assert.rejects(finish({ cwd: clone, run: fakeGlab().run, today: TODAY }), /tags refused/);
  allowTags();
  const pushed = await remoteRef(r, 'release-1.1.0');
  assert.equal(await git(clone, 'rev-parse', 'HEAD'), pushed);
  assert.equal(await remoteRef(r, 'v1.1.0'), null);

  const result = await finish({ cwd: clone, run: fakeGlab().run, today: TODAY });
  assert.deepEqual(result, { version: '1.1.0', steps: ['tag'] });
  assert.equal(await remoteRef(r, 'release-1.1.0'), pushed, 'no new commit');
  assert.equal(await git(r.remote, 'rev-parse', 'v1.1.0^{commit}'), pushed);
});

test('finish resumes a commit that was not pushed', async () => {
  const { r, clone } = await onReleaseBranch();
  const cut = await remoteRef(r, 'release-1.1.0');
  await git(clone, 'remote', 'set-url', '--push', 'origin', join(clone, 'no-such-remote.git'));
  await assert.rejects(finish({ cwd: clone, run: fakeGlab().run, today: TODAY }));
  assert.equal(await remoteRef(r, 'release-1.1.0'), cut);
  await git(clone, 'remote', 'set-url', '--push', 'origin', r.remote);

  const result = await finish({ cwd: clone, run: fakeGlab().run, today: TODAY });
  assert.deepEqual(result, { version: '1.1.0', steps: ['push', 'tag'] });
  assert.equal(await git(r.remote, 'rev-list', '--count', `${cut}..release-1.1.0`), '1');
});

test('finish refuses a tag that already exists on another commit before changing anything', async () => {
  const { r, clone } = await onReleaseBranch();
  await tagOnRemote(r, 'v1.1.0');
  const head = await git(clone, 'rev-parse', 'HEAD');
  const before = await remoteRefs(r);
  const glab = fakeGlab();
  await assert.rejects(finish({ cwd: clone, run: glab.run, today: TODAY }), /already exists on origin/);
  assert.equal(await remoteRefs(r), before, 'branch and tag on origin unchanged');
  assert.equal(await git(clone, 'rev-parse', 'HEAD'), head, 'no release commit');
});

test('finish refuses a local tag on another commit before changing anything', async () => {
  const { r, clone } = await onReleaseBranch();
  await git(clone, 'tag', 'v1.1.0');
  const head = await git(clone, 'rev-parse', 'HEAD');
  const before = await remoteRefs(r);
  const glab = fakeGlab();
  await assert.rejects(finish({ cwd: clone, run: glab.run, today: TODAY }), /local tag v1\.1\.0/);
  assert.equal(await remoteRefs(r), before);
  assert.equal(await git(clone, 'rev-parse', 'HEAD'), head);
  assert.ok(!glab.calls.some((args) => args.includes('POST')));
});

test('finish run again after it completed changes nothing', async () => {
  const { r, clone } = await onReleaseBranch();
  await finish({ cwd: clone, run: fakeGlab().run, today: TODAY });
  const before = await remoteRefs(r);
  const result = await finish({
    cwd: clone,
    run: fakeGlab().run,
    today: TODAY,
  });
  assert.deepEqual(result, { version: '1.1.0', steps: [] });
  assert.equal(await remoteRefs(r), before);
});

test('finish pushes a tag left behind locally by an earlier run', async () => {
  const { r, clone } = await onReleaseBranch();
  await git(clone, 'remote', 'set-url', '--push', 'origin', join(clone, 'no-such-remote.git'));
  await assert.rejects(finish({ cwd: clone, run: fakeGlab().run, today: TODAY }));
  await git(clone, 'remote', 'set-url', '--push', 'origin', r.remote);
  await git(clone, 'tag', '-a', 'v1.1.0', '-m', 'Release 1.1.0');

  const result = await finish({ cwd: clone, run: fakeGlab().run, today: TODAY });
  assert.deepEqual(result, { version: '1.1.0', steps: ['push', 'tag'] });
  assert.equal(await git(r.remote, 'rev-parse', 'v1.1.0^{commit}'), await remoteRef(r, 'release-1.1.0'));
});

test('finish ignores untracked files', async () => {
  const { r, clone } = await onReleaseBranch();
  writeFileSync(join(clone, 'notes.txt'), 'scratch\n');
  const result = await finish({ cwd: clone, run: fakeGlab().run, today: TODAY });
  assert.deepEqual(result.steps, ['commit', 'push', 'tag']);
  assert.equal(await git(r.remote, 'log', '-1', '--format=%s', 'release-1.1.0'), 'Release 1.1.0');
});

test('finish refuses a plugin.json it cannot set the version in, before writing or committing anything', async () => {
  const r = await makeRemote();
  cleanups.push(r.cleanup);
  await r.commit(
    {
      [PLUGIN_JSON]: '{\n  "name": "blackduck",\n  "description": "d"}\n',
      'CHANGELOG.md': CHANGELOG,
    },
    'main',
  );
  await git(r.work, 'push', '-q', 'origin', 'main');
  const clone = await cloneOf(r.remote);
  await useGitlabOrigin(clone, r.remote);
  await cutBranch(clone, '1.1.0');
  const head = await git(clone, 'rev-parse', 'HEAD');
  const before = await remoteRefs(r);
  const glab = fakeGlab();
  await assert.rejects(finish({ cwd: clone, run: glab.run, today: TODAY }), ReleaseError);
  assert.equal(await git(clone, 'rev-parse', 'HEAD'), head, 'no release commit');
  assert.equal(await git(clone, 'status', '--porcelain'), '', 'nothing written');
  assert.equal(await remoteRefs(r), before);
});

test('finish refuses until the shared full scans have succeeded, naming the scan, before writing anything', async () => {
  const checks = ['validate_plugin', 'type_check', 'test_suite', 'smoke_install', 'publish_to_artifactory'];
  const scans = ['polaris_sast_full_scan', 'polaris_sca_full_scan', 'blackduck_sca_service_scan'];
  const answer = (statuses: Record<string, string>) =>
    ok(JSON.stringify(Object.entries(statuses).map(([name, status]) => ({ name, status }))));
  const passed = Object.fromEntries([...checks, ...scans].map((name) => [name, 'success']));
  for (const [statuses, message] of [
    [{ ...passed, polaris_sast_full_scan: 'running' }, /polaris_sast_full_scan running/],
    [{ ...passed, polaris_sca_full_scan: 'failed' }, /polaris_sca_full_scan failed/],
    [
      Object.fromEntries(Object.entries(passed).filter(([name]) => name !== 'blackduck_sca_service_scan')),
      /blackduck_sca_service_scan missing/,
    ],
  ] as const) {
    const { r, clone } = await onReleaseBranch();
    const head = await git(clone, 'rev-parse', 'HEAD');
    const before = await remoteRefs(r);
    await assert.rejects(finish({ cwd: clone, run: fakeGlab({ jobs: answer(statuses) }).run, today: TODAY }), message);
    assert.equal(await git(clone, 'rev-parse', 'HEAD'), head, 'no release commit');
    assert.equal(await remoteRefs(r), before, 'nothing pushed or tagged');
  }
});

test('finish refuses unless the pipeline of the commit being released passed, before writing anything', async () => {
  for (const [answers, message] of [
    [
      { jobs: jobs({ test_suite: 'running' }) },
      /pipeline for [0-9a-f]{12} on release-1\.1\.0.*not passed: test_suite running/s,
    ],
    [{ jobs: jobs({ test_suite: 'failed' }) }, /https:\/\/ci\/.*test_suite failed.*must pass/s],
    [{ jobs: jobs({ publish_to_artifactory: 'canceled' }) }, /publish_to_artifactory canceled/],
    [{ jobs: ok(JSON.stringify([{ name: 'validate_plugin', status: 'success' }])) }, /type_check missing/],
    [{ pipeline: pipelines(false) }, /No pipeline has run for [0-9a-f]{12} on release-1\.1\.0/],
  ] as const) {
    const { r, clone } = await onReleaseBranch();
    const head = await git(clone, 'rev-parse', 'HEAD');
    const before = await remoteRefs(r);
    const glab = fakeGlab(answers);
    await assert.rejects(finish({ cwd: clone, run: glab.run, today: TODAY }), (error: Error) => {
      assert.ok(error instanceof ReleaseError);
      assert.match(error.message, message);
      return true;
    });
    assert.deepEqual(glab.pipelineShas(), [head]);
    assert.equal(await git(clone, 'rev-parse', 'HEAD'), head, 'no release commit');
    assert.equal(await git(clone, 'status', '--porcelain'), '', 'nothing written');
    assert.equal(await remoteRefs(r), before);
  }
});

test('finish refuses when it cannot read the pipelines', async () => {
  const { clone } = await onReleaseBranch();
  const glab = fakeGlab({ pipeline: () => httpError(403, '403 Forbidden') });
  await assert.rejects(finish({ cwd: clone, run: glab.run, today: TODAY }), /Cannot read the pipelines.*HTTP 403/);
});

test('finish checks the pipeline of the commit being released, not the release commit, when resuming', async () => {
  const { r, clone } = await onReleaseBranch();
  const cut = await git(clone, 'rev-parse', 'HEAD');
  const allowTags = rejectTags(r);
  await finish({ cwd: clone, run: fakeGlab().run, today: TODAY }).catch(() => {});
  allowTags();
  assert.notEqual(await git(clone, 'rev-parse', 'HEAD'), cut, 'release commit made');
  // Only the commit being released has a pipeline; the release commit's own has not been created.
  const glab = fakeGlab({ pipeline: (sha) => pipelines(sha === cut)(sha) });
  const result = await finish({ cwd: clone, run: glab.run, today: TODAY });
  assert.deepEqual(result.steps, ['tag']);
  assert.deepEqual(glab.pipelineShas(), [cut]);
});

test('finish restores plugin.json and CHANGELOG.md when the commit fails', async () => {
  const { r, clone } = await onReleaseBranch();
  const head = await git(clone, 'rev-parse', 'HEAD');
  const before = await remoteRefs(r);
  const hook = join(clone, '.git', 'hooks', 'pre-commit');
  writeFileSync(hook, '#!/bin/sh\necho "hook says no" >&2\nexit 1\n');
  chmodSync(hook, 0o755);
  const glab = fakeGlab();
  await assert.rejects(finish({ cwd: clone, run: glab.run, today: TODAY }), (error: Error) => {
    assert.ok(error instanceof ReleaseError);
    assert.match(error.message, /Could not commit Release 1\.1\.0.*hook says no/s);
    return true;
  });
  assert.equal(await git(clone, 'rev-parse', 'HEAD'), head, 'no release commit');
  assert.equal(await git(clone, 'status', '--porcelain'), '', 'files restored');
  assert.equal(await remoteRefs(r), before);
});

test('finish refuses when a local tag differs from origin, naming the tag', async () => {
  const { r, clone } = await onReleaseBranch();
  await git(r.work, 'tag', 'v1.0.0');
  await git(r.work, 'push', '-q', 'origin', 'v1.0.0');
  await git(clone, 'tag', 'v1.0.0', 'HEAD');
  await git(r.work, 'commit', '-q', '--allow-empty', '-m', 'retag');
  await git(r.work, 'push', '-q', '--force', 'origin', 'HEAD:refs/tags/v1.0.0');
  await assert.rejects(finish({ cwd: clone, run: fakeGlab().run, today: TODAY }), (error: Error) => {
    assert.ok(error instanceof ReleaseError);
    assert.match(error.message, /local tag v1\.0\.0 differs from origin/);
    return true;
  });
});

test('finish works in a single-branch clone that has not fetched the release branch', async () => {
  const { r } = await onReleaseBranch();
  const single = join(r.remote, '..', 'single');
  await git(r.work, 'clone', '-q', '--single-branch', '--branch', 'main', r.remote, single);
  await git(single, 'config', 'user.name', 'Test');
  await git(single, 'config', 'user.email', 'test@example.com');
  await useGitlabOrigin(single, r.remote);
  await git(single, 'fetch', '-q', 'origin', 'refs/heads/release-1.1.0');
  await git(single, 'checkout', '-q', '-b', 'release-1.1.0', 'FETCH_HEAD');
  const result = await finish({ cwd: single, run: fakeGlab().run, today: TODAY });
  assert.deepEqual(result.steps, ['commit', 'push', 'tag']);
});

test('finish resumes a signed release commit when git log shows signatures', async (t) => {
  const { r, clone } = await onReleaseBranch();
  const key = join(r.remote, '..', 'signing-key');
  try {
    await new Promise<void>((resolve, reject) =>
      execFile('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key], (error) =>
        error ? reject(error) : resolve(),
      ),
    );
  } catch {
    t.skip('ssh-keygen is not available');
    return;
  }
  for (const [k, v] of [
    ['gpg.format', 'ssh'],
    ['user.signingkey', key],
    ['commit.gpgsign', 'true'],
    ['log.showSignature', 'true'],
  ]) {
    await git(clone, 'config', k!, v!);
  }
  await git(clone, 'remote', 'set-url', '--push', 'origin', join(clone, 'no-such-remote.git'));
  await assert.rejects(finish({ cwd: clone, run: fakeGlab().run, today: TODAY }));
  await git(clone, 'remote', 'set-url', '--push', 'origin', r.remote);
  const result = await finish({ cwd: clone, run: fakeGlab().run, today: TODAY });
  assert.deepEqual(result.steps, ['push', 'tag']);
});

test('finish takes no arguments: any prints the usage before doing anything', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'finish-cli-'));
  cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
  const script = fileURLToPath(new URL('../../tools/release/finish.mts', import.meta.url));
  for (const arg of ['--help', '--dry-run', '1.1.0']) {
    const result = await new Promise<{ code: number | null; stderr: string }>((resolve) =>
      execFile(
        process.execPath,
        ['--disable-warning=ExperimentalWarning', script, arg],
        { cwd, env: { ...process.env, GIT_CEILING_DIRECTORIES: tmpdir() } },
        (error, _stdout, stderr) => resolve({ code: error ? (error.code as number) : 0, stderr }),
      ),
    );
    assert.equal(result.code, 1, arg);
    assert.equal(result.stderr.trim(), 'usage: npm run release:finish (it takes no arguments)', arg);
  }
});

test('finish runs preflight first', async () => {
  const { clone } = await onReleaseBranch();
  const head = await git(clone, 'rev-parse', 'HEAD');
  const glab = fakeGlab({ version: { code: 127, stdout: '', stderr: '' } });
  await assert.rejects(finish({ cwd: clone, run: glab.run, today: TODAY }), (error: Error) => {
    assert.ok(error instanceof ReleaseError);
    assert.match(error.message, /^glab \(the GitLab CLI\) is required\. Install it: /);
    return true;
  });
  assert.equal(await git(clone, 'rev-parse', 'HEAD'), head);
  assert.equal(await git(clone, 'status', '--porcelain'), '');
});

test('finish judges the required jobs, so a failed finish_release job does not stop the local fallback', async () => {
  const { clone } = await onReleaseBranch();
  const glab = fakeGlab({ jobs: jobs({ finish_release: 'failed', promote_to_stable: 'created' }) });
  const result = await finish({ cwd: clone, run: glab.run, today: TODAY });
  assert.deepEqual(result.steps, ['commit', 'push', 'tag']);
});

/**
 * A detached clone at origin's release branch head, as the finish_release job has, and a remote that accepts push
 * options and records them per pushed ref.
 */
async function inPipeline(r: Remote): Promise<{ job: string; sha: string; pushOptions: () => string }> {
  await git(r.remote, 'config', 'receive.advertisePushOptions', 'true');
  const log = join(r.remote, '..', 'push-options.log');
  writeFileSync(log, '');
  const hook = join(r.remote, 'hooks', 'pre-receive');
  writeFileSync(
    hook,
    [
      '#!/bin/sh',
      'while read old new ref; do',
      `  echo "$ref \${GIT_PUSH_OPTION_0:-none}" >> '${log}'`,
      'done',
      '',
    ].join('\n'),
  );
  chmodSync(hook, 0o755);
  const job = await cloneOf(r.remote);
  await useGitlabOrigin(job, r.remote);
  const sha = await git(r.remote, 'rev-parse', 'release-1.1.0');
  await git(job, 'fetch', '-q', 'origin', 'refs/heads/release-1.1.0');
  await git(job, 'checkout', '-q', '--detach', sha);
  return { job, sha, pushOptions: () => readFileSync(log, 'utf8') };
}

test('finish in the pipeline skips the pipelines API, releases the pipeline commit and tags with ci.skip', async () => {
  const { r } = await onReleaseBranch();
  const { job, sha, pushOptions } = await inPipeline(r);
  const glab = fakeGlab({ jobs: jobs({ test_suite: 'running' }) });
  const lines: string[] = [];
  const result = await finish({
    cwd: job,
    run: glab.run,
    today: TODAY,
    log: (line) => lines.push(line),
    pipeline: { branch: 'release-1.1.0', sha },
  });
  assert.deepEqual(result.steps, ['commit', 'push', 'tag']);
  assert.deepEqual(glab.pipelineShas(), [], 'pipelines API not asked');
  const head = await remoteRef(r, 'release-1.1.0');
  assert.equal(await git(r.remote, 'rev-parse', `${head}^`), sha);
  assert.equal(await git(r.remote, 'rev-parse', 'v1.1.0^{commit}'), head);
  // The release commit's push starts its own pipeline (validation); the tag's would promote a second time.
  assert.deepEqual(pushOptions().trim().split('\n'), ['refs/heads/release-1.1.0 ci.skip', 'refs/tags/v1.1.0 ci.skip']);
  assert.ok(lines.includes('Tagged v1.1.0. This pipeline promotes it to stable next.'), lines.join('\n'));
});

test('finish in the pipeline refuses when the branch moved on since the pipeline started', async () => {
  const { r } = await onReleaseBranch();
  const { job, sha } = await inPipeline(r);
  await git(r.work, 'fetch', '-q', 'origin');
  await git(r.work, 'checkout', '-q', '-b', 'release-1.1.0', 'origin/release-1.1.0');
  await r.commit({ fix: 'x' }, 'fix on the release branch');
  await git(r.work, 'push', '-q', 'origin', 'release-1.1.0');
  const before = await remoteRefs(r);
  const glab = fakeGlab();
  await assert.rejects(
    finish({ cwd: job, run: glab.run, today: TODAY, pipeline: { branch: 'release-1.1.0', sha } }),
    /release-1\.1\.0 has moved on since this pipeline started.*newest pipeline/,
  );
  assert.equal(await remoteRefs(r), before);
});

test('finish in the pipeline refuses a checkout that is not the pipeline commit', async () => {
  const { r } = await onReleaseBranch();
  const { job } = await inPipeline(r);
  const other = await git(r.remote, 'rev-parse', 'main');
  await assert.rejects(
    finish({
      cwd: job,
      run: fakeGlab().run,
      today: TODAY,
      pipeline: { branch: 'release-1.1.0', sha: `${other}x` },
    }),
    /This pipeline ran for .* but release-1\.1\.0 would release/,
  );
});

test('finish in a retried pipeline job carries on from the release commit an earlier attempt pushed', async () => {
  const { r } = await onReleaseBranch();
  const first = await inPipeline(r);
  const pipeline = { branch: 'release-1.1.0', sha: first.sha };
  await assert.rejects(
    (async () => {
      const allowTags = rejectTags(r);
      try {
        await finish({ cwd: first.job, run: fakeGlab().run, today: TODAY, pipeline });
      } finally {
        allowTags();
      }
    })(),
    /tags refused/,
  );
  const pushed = await remoteRef(r, 'release-1.1.0');
  assert.notEqual(pushed, first.sha, 'release commit pushed');

  // A retry starts from a fresh clone at the pipeline commit, behind origin by the release commit.
  const retry = await inPipeline(r);
  await git(retry.job, 'checkout', '-q', '--detach', first.sha);
  const result = await finish({ cwd: retry.job, run: fakeGlab().run, today: TODAY, pipeline });
  assert.deepEqual(result.steps, ['tag']);
  assert.equal(await remoteRef(r, 'release-1.1.0'), pushed, 'no second release commit');
  assert.equal(await git(r.remote, 'rev-parse', 'v1.1.0^{commit}'), pushed);
});

test('ciPipeline reads the branch and commit of a GitLab pipeline, and nothing outside one', () => {
  assert.equal(ciPipeline({}), undefined);
  assert.equal(ciPipeline({ GITLAB_CI: 'false', CI_COMMIT_BRANCH: 'release-1.1.0', CI_COMMIT_SHA: 'abc' }), undefined);
  assert.deepEqual(ciPipeline({ GITLAB_CI: 'true', CI_COMMIT_BRANCH: 'release-1.1.0', CI_COMMIT_SHA: 'abc' }), {
    branch: 'release-1.1.0',
    sha: 'abc',
  });
  assert.throws(
    () => ciPipeline({ GITLAB_CI: 'true', CI_COMMIT_TAG: 'v1.1.0', CI_COMMIT_SHA: 'abc' }),
    /release branch pipeline/,
  );
});

/** Makes a release commit on a branch off main, as a release branch has, tags it and pushes both. */
async function releaseOnRemote(r: Remote, version: string): Promise<string> {
  await git(r.work, 'checkout', '-q', '-B', `release-${version}`, 'main');
  const plugin = PLUGIN.replace('  "name": "blackduck",', `  "name": "blackduck",\n  "version": "${version}",`);
  const sha = await r.commit({ [PLUGIN_JSON]: plugin }, `Release ${version}`);
  await git(r.work, 'tag', '-a', `v${version}`, '-m', `Release ${version}`);
  await git(r.work, 'push', '-q', 'origin', `release-${version}`, `v${version}`);
  await git(r.work, 'checkout', '-q', 'main');
  return sha;
}

/** Asserts finish refuses with `message` and leaves origin untouched. */
async function refusesBase(r: Remote, clone: string, branch: string, message: RegExp): Promise<void> {
  const before = await remoteRefs(r);
  const glab = fakeGlab({ branch });
  await assert.rejects(finish({ cwd: clone, run: glab.run, today: TODAY }), (error: Error) => {
    assert.ok(error instanceof ReleaseError);
    assert.match(error.message, message);
    return true;
  });
  assert.equal(await remoteRefs(r), before);
  assert.deepEqual(glab.pipelineShas(), [], 'refused before asking about pipelines');
}

test('finish releases a patch release created from the previous release tag', async () => {
  const { r, clone } = await setup();
  await releaseOnRemote(r, '1.1.0');
  await cutBranch(clone, '1.1.1', 'refs/tags/v1.1.0');
  const result = await finish({
    cwd: clone,
    run: fakeGlab({ branch: 'release-1.1.1' }).run,
    today: TODAY,
  });
  assert.deepEqual(result.steps, ['commit', 'push', 'tag']);
});

test('finish refuses a patch release created from main, which would ship unreleased work', async () => {
  const { r, clone } = await setup();
  await releaseOnRemote(r, '1.1.0');
  await cutBranch(clone, '1.1.1');
  await refusesBase(r, clone, 'release-1.1.1', /patch release, so it must be created from the tag v1\.1\.0/);
});

test('finish refuses a patch release of a release that does not exist', async () => {
  const { r, clone } = await setup();
  await cutBranch(clone, '1.1.1');
  await refusesBase(r, clone, 'release-1.1.1', /patch release of v1\.1\.0, which is not on origin/);
});

test('finish refuses a minor release not above the highest release', async () => {
  const { r, clone } = await setup();
  await releaseOnRemote(r, '1.2.0');
  await cutBranch(clone, '1.1.0');
  await refusesBase(r, clone, 'release-1.1.0', /1\.1\.0 must be above the highest release, v1\.2\.0/);
});

test('finish refuses a minor release created from a release tag instead of main', async () => {
  const { r, clone } = await setup();
  await releaseOnRemote(r, '1.1.0');
  await cutBranch(clone, '1.2.0', 'refs/tags/v1.1.0');
  await refusesBase(r, clone, 'release-1.2.0', /release-1\.2\.0 contains the release v1\.1\.0.*created from main/s);
});

test('finish releases a minor release created from main after earlier releases', async () => {
  const { r, clone } = await setup();
  await releaseOnRemote(r, '1.1.0');
  await releaseOnRemote(r, '1.1.1');
  await cutBranch(clone, '1.2.0');
  const result = await finish({
    cwd: clone,
    run: fakeGlab({ branch: 'release-1.2.0' }).run,
    today: TODAY,
  });
  assert.deepEqual(result.steps, ['commit', 'push', 'tag']);
});

test('finish refuses a patch release cut from stable after a newer release, which would ship that release', async () => {
  const { r, clone } = await setup();
  await releaseOnRemote(r, '1.2.0');
  await releaseOnRemote(r, '1.3.0');
  // stable after promotion: a merge of both releases.
  await git(r.work, 'checkout', '-q', '-B', 'stable', 'v1.3.0');
  await git(r.work, 'merge', '-q', '--no-edit', '-s', 'ours', 'v1.2.0');
  await git(r.work, 'push', '-q', 'origin', 'stable');
  await git(r.work, 'checkout', '-q', 'main');
  await cutBranch(clone, '1.2.1', 'refs/remotes/origin/stable');
  await refusesBase(
    r,
    clone,
    'release-1.2.1',
    /contains the later release v1\.3\.0, so it would ship 1\.3\.0 under 1\.2\.1/,
  );
});

test('finish reads release tags from origin: a stale local tag neither blocks nor passes a release', async () => {
  const { clone } = await setup();
  // A tag deleted on origin, still in the clone: it must not count as the highest release.
  await git(clone, 'tag', 'v1.3.0', 'refs/remotes/origin/main');
  await cutBranch(clone, '1.2.0');
  const result = await finish({
    cwd: clone,
    run: fakeGlab({ branch: 'release-1.2.0' }).run,
    today: TODAY,
  });
  assert.deepEqual(result.steps, ['commit', 'push', 'tag']);

  // A local-only v1.2.0 on main must not let a patch release cut from main through.
  const second = await setup();
  await git(second.clone, 'tag', 'v1.2.0', 'refs/remotes/origin/main');
  await cutBranch(second.clone, '1.2.1');
  await refusesBase(second.r, second.clone, 'release-1.2.1', /patch release of v1\.2\.0, which is not on origin/);
});

test('finish refuses commits pushed after an earlier run made the release commit', async () => {
  const { r, clone } = await onReleaseBranch();
  const allowTags = rejectTags(r);
  await assert.rejects(finish({ cwd: clone, run: fakeGlab().run, today: TODAY }), /tags refused/);
  allowTags();
  await git(clone, 'commit', '-q', '--allow-empty', '-m', 'late fix');
  await git(clone, 'push', '-q', 'origin', 'HEAD:refs/heads/release-1.1.0');
  const before = await remoteRefs(r);
  await assert.rejects(
    finish({ cwd: clone, run: fakeGlab().run, today: TODAY }),
    /already has its Release 1\.1\.0 commit \([0-9a-f]{12}\), with commits after it.*not part of 1\.1\.0/s,
  );
  assert.equal(await remoteRefs(r), before);
});

test('finish never pushes other local tags, even with push.followTags', async () => {
  const { r, clone } = await onReleaseBranch();
  await git(clone, 'config', 'push.followTags', 'true');
  await git(clone, 'tag', '-a', 'v1.1.0-rc1', '-m', 'experiment', 'HEAD');
  await finish({ cwd: clone, run: fakeGlab().run, today: TODAY });
  assert.equal(await remoteRef(r, 'v1.1.0-rc1'), null);
  assert.notEqual(await remoteRef(r, 'v1.1.0'), null);
});

test('finish refuses an origin whose git traffic goes somewhere other than the GitLab project', async () => {
  const { clone } = await onReleaseBranch();
  const previous = process.env.BLACKDUCK_RELEASE_TEST_REWRITTEN_ORIGIN;
  delete process.env.BLACKDUCK_RELEASE_TEST_REWRITTEN_ORIGIN;
  try {
    await assert.rejects(
      finish({ cwd: clone, run: fakeGlab().run, today: TODAY }),
      /origin must fetch from and push to the same GitLab project.*insteadOf/s,
    );
  } finally {
    process.env.BLACKDUCK_RELEASE_TEST_REWRITTEN_ORIGIN = previous;
  }
});

test('the finish_release job needs the same jobs release:finish requires locally, without their artifacts', () => {
  const ci = readFileSync(fileURLToPath(new URL('../../.gitlab-ci.yml', import.meta.url)), 'utf8');
  const job = ci.slice(ci.indexOf('\nfinish_release:\n') + 1);
  const body = job.slice(0, job.search(/\n\S/)); // up to the next top-level key
  // The needs block: `  needs:` then `    - job: <name>` entries, each followed by `      artifacts: false`.
  const block = /\n {2}needs:\n((?: {4}.*\n)+)/.exec(`${body}\n`)?.[1] ?? '';
  const entries = block.split(/\n(?= {4}- )/).filter((entry) => entry.trim() !== '');
  assert.deepEqual(
    entries.map((entry) => /^ {4}- job: (\S+)/.exec(entry)?.[1]),
    REQUIRED_JOBS,
  );
  for (const entry of entries) assert.match(entry, /\n {6}artifacts: false/, entry);
});
