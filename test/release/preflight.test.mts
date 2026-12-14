import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  checkGlab,
  checkMaintainer,
  defaultRun,
  gitlabRemote,
  installHint,
  ReleaseError,
  type Run,
} from '../../tools/release/preflight.mts';

const H = 'gitlab.example.invalid';
const PROJECT = 'sig-desktop/claude-code-plugin';

/** A fake Run answering each `cmd args…` line from the table; anything else exits 1. */
function fakeRun(answers: Record<string, { code?: number; stdout?: string; stderr?: string }>): Run {
  return async (cmd, args) => {
    const answer = answers[[cmd, ...args].join(' ')];
    if (!answer) return { code: 1, stdout: '', stderr: `unexpected: ${cmd} ${args.join(' ')}` };
    return { code: answer.code ?? 0, stdout: answer.stdout ?? '', stderr: answer.stderr ?? '' };
  };
}

const glabOk = {
  'glab --version': { stdout: 'glab 1.115.0' },
  [`glab auth status --hostname ${H}`]: {},
};
const userApi = `glab api --hostname ${H} user`;
const memberApi = `glab api --hostname ${H} projects/${encodeURIComponent(PROJECT)}/members/all/7`;
const me = { [userApi]: { stdout: '{"id":7,"username":"me"}' } };
const NOT_MAINTAINER = `Releasing needs Maintainer access to ${PROJECT} on ${H} (pushing the release commit and creating the protected tag, for which you must also be allowed to create tags: see "Creating a tag by hand" in CONTRIBUTING.md).`;

test('glab missing', async () => {
  const run = fakeRun({ 'glab --version': { code: 127 } });
  await assert.rejects(checkGlab(run, H), (error: Error) => {
    assert.ok(error instanceof ReleaseError);
    assert.equal(
      error.message,
      `glab (the GitLab CLI) is required. Install it: ${installHint(process.platform)}, then run: glab auth login --hostname ${H}`,
    );
    return true;
  });
});

test('installHint per OS', () => {
  assert.match(installHint('darwin'), /brew install glab/);
  assert.match(installHint('win32'), /winget/);
  assert.match(installHint('linux'), /https:\/\/gitlab\.com\/gitlab-org\/cli/);
});

test('default Run reports a missing command as 127', async () => {
  const result = await defaultRun('definitely-not-a-command-xyz', ['--version']);
  assert.equal(result.code, 127);
});

test('glab not logged in', async () => {
  const run = fakeRun({ 'glab --version': {}, [`glab auth status --hostname ${H}`]: { code: 1 } });
  await assert.rejects(checkGlab(run, H), (error: Error) => {
    assert.ok(error instanceof ReleaseError);
    assert.equal(error.message, `glab is not logged in to ${H}. Run: glab auth login --hostname ${H}`);
    return true;
  });
});

test('glab ready', async () => {
  await checkGlab(fakeRun(glabOk), H);
});

test('not a Maintainer', async () => {
  const run = fakeRun({ ...me, [memberApi]: { stdout: '{"id":7,"access_level":30}' } });
  await assert.rejects(checkMaintainer(run, H, PROJECT), (error: Error) => {
    assert.ok(error instanceof ReleaseError);
    assert.equal(error.message, NOT_MAINTAINER);
    return true;
  });
});

test('Maintainer or Owner, directly or inherited from a group (members/all gives the effective level)', async () => {
  for (const level of [40, 50]) {
    await checkMaintainer(fakeRun({ ...me, [memberApi]: { stdout: `{"id":7,"access_level":${level}}` } }), H, PROJECT);
  }
});

test('not a member at all', async () => {
  const run = fakeRun({
    ...me,
    [memberApi]: { code: 1, stdout: '{"message":"404 Not found"}', stderr: 'glab: 404 Not found (HTTP 404)' },
  });
  await assert.rejects(checkMaintainer(run, H, PROJECT), (error: Error) => {
    assert.ok(error instanceof ReleaseError);
    assert.equal(error.message, NOT_MAINTAINER);
    return true;
  });
});

test('membership not readable', async () => {
  const run = fakeRun({
    ...me,
    [memberApi]: {
      code: 1,
      stdout: '{"message":"500 Internal Server Error"}',
      stderr: 'glab: 500 Internal Server Error (HTTP 500)',
    },
  });
  await assert.rejects(checkMaintainer(run, H, PROJECT), (error: Error) => {
    assert.ok(error instanceof ReleaseError);
    assert.match(error.message, /^Cannot read your access to .* \(HTTP 500\)$/);
    return true;
  });
});

test('user not readable', async () => {
  const run = fakeRun({ [userApi]: { code: 1, stderr: 'glab: 401 Unauthorized (HTTP 401)' } });
  await assert.rejects(checkMaintainer(run, H, PROJECT), (error: Error) => {
    assert.ok(error instanceof ReleaseError);
    assert.match(error.message, /Cannot read your GitLab user on gitlab\.example\.invalid: .*HTTP 401/);
    return true;
  });
});

test('gitlabRemote parses ssh, ssh://port and https', () => {
  const expected = { host: H, project: PROJECT };
  assert.deepEqual(gitlabRemote(`git@${H}:${PROJECT}.git`), expected);
  assert.deepEqual(gitlabRemote(`ssh://git@${H}:2222/${PROJECT}.git`), expected);
  assert.deepEqual(gitlabRemote(`https://${H}/${PROJECT}.git`), expected);
});

test('gitlabRemote refuses a URL it cannot read', () => {
  assert.throws(() => gitlabRemote('/tmp/remote.git'), ReleaseError);
});

test('default Run hides token variables from glab, which would use them in place of its own login', async (t) => {
  if (process.platform === 'win32') {
    t.skip('uses a POSIX shell script as glab');
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), 'fake-glab-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = join(dir, 'glab');
  const shellVar = (name: string) => `[$${'{'}${name}}]`;
  const names = ['GITLAB_TOKEN', 'GITLAB_ACCESS_TOKEN', 'OAUTH_TOKEN', 'KEEP_ME'];
  writeFileSync(script, `#!/bin/sh\necho "${names.map(shellVar).join('')}"\n`);
  chmodSync(script, 0o755);
  const saved = { ...process.env };
  t.after(() => {
    process.env = saved;
  });
  Object.assign(process.env, {
    PATH: `${dir}:${process.env.PATH}`,
    GITLAB_TOKEN: 'a',
    GITLAB_ACCESS_TOKEN: 'b',
    OAUTH_TOKEN: 'c',
    KEEP_ME: 'd',
  });
  assert.equal((await defaultRun('glab', [])).stdout.trim(), '[][][][d]');
});

test('glab not logged in: the error repeats what glab said', async () => {
  const run: Run = async (_cmd, args) =>
    args[0] === '--version'
      ? { code: 0, stdout: 'glab 1.133.0', stderr: '' }
      : { code: 1, stdout: '', stderr: 'x gitlab.example: token from GITLAB_TOKEN is invalid' };
  await assert.rejects(
    checkGlab(run, 'gitlab.example'),
    /not logged in.*glab says:\nx gitlab\.example: token from GITLAB_TOKEN/s,
  );
});
