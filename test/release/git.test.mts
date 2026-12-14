import assert from 'node:assert/strict';
import { devNull } from 'node:os';
import { afterEach, test } from 'node:test';
import { git } from '../../tools/release/git.mts';
import { cloneOf, GITLAB_HOST, GITLAB_PROJECT, makeRemote, useGitlabOrigin } from './helpers/repo.mts';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

const LEAKS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_COMMON_DIR'];

test('git runs in the C locale and ignores repository variables leaked from a git hook', async (t) => {
  const r = await makeRemote();
  cleanups.push(r.cleanup);
  const saved = { ...process.env };
  t.after(() => {
    for (const name of [...LEAKS, 'LC_ALL', 'LANG']) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });
  for (const name of LEAKS) process.env[name] = '/nonexistent/leaked';
  process.env.LC_ALL = 'de_DE.UTF-8';
  process.env.LANG = 'de_DE.UTF-8';

  // A shell alias prints the environment git passes on; work is found from cwd, not from the leaked GIT_DIR.
  const env = (await git(r.work, '-c', 'alias.env=!env', 'env')).split('\n');
  assert.ok(env.includes('LC_ALL=C'), 'LC_ALL=C');
  for (const name of LEAKS) assert.ok(!env.some((line) => line.startsWith(`${name}=/nonexistent`)), name);
});

test('the test helpers keep the developer git config and git hook variables out of the tests', async () => {
  assert.equal(process.env.GIT_CONFIG_GLOBAL, devNull);
  assert.equal(process.env.GIT_CONFIG_NOSYSTEM, '1');
  for (const name of ['GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT']) assert.equal(process.env[name], undefined, name);
  const r = await makeRemote();
  cleanups.push(r.cleanup);
  assert.equal(await git(r.work, 'config', '--get', 'commit.gpgsign'), 'false');
  assert.equal(await git(r.work, 'config', '--get', 'tag.gpgsign'), 'false');
  const clone = await cloneOf(r.remote);
  assert.equal(await git(clone, 'config', '--get', 'commit.gpgsign'), 'false');
  assert.equal(await git(clone, 'config', '--get', 'tag.gpgsign'), 'false');
  await useGitlabOrigin(clone, r.remote);
  assert.equal(await git(clone, 'config', '--get', 'remote.origin.url'), `git@${GITLAB_HOST}:${GITLAB_PROJECT}.git`);
  assert.match(GITLAB_HOST, /\.invalid$/, 'a host that never resolves');
  assert.equal(await git(clone, 'config', '--get', 'remote.origin.pushurl'), r.remote);
});
