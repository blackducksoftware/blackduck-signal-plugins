import assert from 'node:assert/strict';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { git } from '../../tools/release/git.mts';
import { PLUGIN_JSON, PromoteError, promote } from '../../tools/release/promote.mts';
import { cloneOf, makeRemote, type Remote, pluginJson } from './helpers/repo.mts';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

async function setup(): Promise<Remote> {
  const r = await makeRemote();
  cleanups.push(r.cleanup);
  return r;
}

const remoteStable = (remote: string) => git(remote, 'rev-parse', '--verify', '-q', 'stable').catch(() => null);
const release = (version?: string) => ({ [PLUGIN_JSON]: pluginJson(version) });

/** Branch `name` from `base` in work, commit a release at `version`, tag it, push both. */
async function cutRelease(r: Remote, base: string, version: string, tag = `v${version}`): Promise<string> {
  await git(r.work, 'checkout', '-q', '-B', `release/${version}`, base);
  const sha = await r.commit(release(version), `Release ${version}`);
  await git(r.work, 'tag', tag);
  await git(r.work, 'push', '-q', 'origin', `release/${version}`, tag);
  return sha;
}

async function pushStable(r: Remote, sha: string) {
  await git(r.work, 'push', '-q', 'origin', `${sha}:refs/heads/stable`);
}

test('creates stable when it does not exist', async () => {
  const r = await setup();
  const base = await r.commit(release(), 'main');
  const tagged = await cutRelease(r, base, '1.0.0');
  const result = await promote({ cwd: await cloneOf(r.remote), tag: 'v1.0.0' });
  assert.deepEqual(result, { action: 'created', version: '1.0.0' });
  assert.equal(await remoteStable(r.remote), tagged);
});

test('fast-forwards when the release descends from stable', async () => {
  const r = await setup();
  const a = await r.commit(release('0.1.0'), 'A');
  await pushStable(r, a);
  const tagged = await cutRelease(r, a, '1.0.0');
  const result = await promote({ cwd: await cloneOf(r.remote), tag: 'v1.0.0' });
  assert.equal(result.action, 'fast-forward');
  assert.equal(await remoteStable(r.remote), tagged);
  await git(r.remote, 'merge-base', '--is-ancestor', a, 'stable');
});

test('merges with ours when the release does not descend from stable', async () => {
  const r = await setup();
  const b = await r.commit(release(), 'B');
  const m = await r.commit(release('1.0.0'), 'M');
  await pushStable(r, m);
  const tagged = await cutRelease(r, b, '1.1.0');
  const result = await promote({ cwd: await cloneOf(r.remote), tag: 'v1.1.0' });
  assert.deepEqual(result, { action: 'merge', version: '1.1.0' });
  assert.equal(await git(r.remote, 'rev-parse', 'stable^{tree}'), await git(r.remote, 'rev-parse', 'v1.1.0^{tree}'));
  assert.equal(await git(r.remote, 'show', '-s', '--format=%P', 'stable'), `${tagged} ${m}`);
  assert.equal(await git(r.remote, 'show', '-s', '--format=%s', 'stable'), 'Promote v1.1.0 to stable');
  await git(r.remote, 'merge-base', '--is-ancestor', m, 'stable');
});

test('skips when stable already holds this version', async () => {
  const r = await setup();
  const base = await r.commit(release(), 'main');
  await cutRelease(r, base, '1.0.0');
  const cwd = await cloneOf(r.remote);
  await promote({ cwd, tag: 'v1.0.0' });
  const before = await remoteStable(r.remote);
  const result = await promote({ cwd, tag: 'v1.0.0' });
  assert.equal(result.action, 'skipped');
  assert.equal(await remoteStable(r.remote), before);
});

test('skips a patch to an older release', async () => {
  const r = await setup();
  const base = await r.commit(release(), 'main');
  const m = await cutRelease(r, base, '1.2.0');
  await pushStable(r, m);
  await cutRelease(r, base, '1.1.5');
  const result = await promote({ cwd: await cloneOf(r.remote), tag: 'v1.1.5' });
  assert.equal(result.action, 'skipped');
  assert.equal(await remoteStable(r.remote), m);
});

test('treats a stable without version as 0.0.0', async () => {
  const r = await setup();
  const a = await r.commit(release(), 'A');
  await pushStable(r, a);
  await cutRelease(r, a, '1.0.0');
  const result = await promote({ cwd: await cloneOf(r.remote), tag: 'v1.0.0' });
  assert.equal(result.action, 'fast-forward');
});

test('refuses a non-final tag', async () => {
  const r = await setup();
  const base = await r.commit(release(), 'main');
  await cutRelease(r, base, '1.0.0', 'v1.0.0-rc1');
  await assert.rejects(promote({ cwd: await cloneOf(r.remote), tag: 'v1.0.0-rc1' }), PromoteError);
  assert.equal(await remoteStable(r.remote), null);
});

test('refuses when the tag is not the head of release/X.Y.Z', async () => {
  const r = await setup();
  const base = await r.commit(release(), 'main');
  await cutRelease(r, base, '1.0.0');
  await r.commit({ 'extra.txt': 'more' }, 'later');
  await git(r.work, 'push', '-q', 'origin', 'release/1.0.0');
  await assert.rejects(promote({ cwd: await cloneOf(r.remote), tag: 'v1.0.0' }), (e) => {
    assert.ok(e instanceof PromoteError);
    assert.match(e.message, /head of release\/1\.0\.0/);
    return true;
  });
  assert.equal(await remoteStable(r.remote), null);
});

test('refuses when release/X.Y.Z does not exist', async () => {
  const r = await setup();
  await r.commit(release('1.0.0'), 'orphan release');
  await git(r.work, 'tag', 'v1.0.0');
  await git(r.work, 'push', '-q', 'origin', 'v1.0.0');
  await assert.rejects(promote({ cwd: await cloneOf(r.remote), tag: 'v1.0.0' }), PromoteError);
  assert.equal(await remoteStable(r.remote), null);
});

test('refuses when plugin.json version does not match the tag', async () => {
  const r = await setup();
  const base = await r.commit(release(), 'main');
  await git(r.work, 'checkout', '-q', '-B', 'release/1.0.0', base);
  await r.commit(release('0.9.0'), 'Release 0.9.0');
  await git(r.work, 'tag', 'v1.0.0');
  await git(r.work, 'push', '-q', 'origin', 'release/1.0.0', 'v1.0.0');
  await assert.rejects(promote({ cwd: await cloneOf(r.remote), tag: 'v1.0.0' }), (e) => {
    assert.ok(e instanceof PromoteError);
    assert.match(e.message, /1\.0\.0/);
    return true;
  });
  assert.equal(await remoteStable(r.remote), null);
});

test('fails without changing stable when stable moved during promotion', async () => {
  const r = await setup();
  const a = await r.commit(release('0.1.0'), 'A');
  await pushStable(r, a);
  await cutRelease(r, a, '1.0.0');
  await git(r.work, 'checkout', '-q', '-B', 'other', a);
  let moved = '';
  await assert.rejects(
    promote({
      cwd: await cloneOf(r.remote),
      tag: 'v1.0.0',
      onFetched: async () => {
        moved = await r.commit({ 'other.txt': 'x' }, 'someone else');
        await pushStable(r, moved);
      },
    }),
  );
  assert.equal(await remoteStable(r.remote), moved);
});

test('tags named like the remote-tracking refs do not change the result', async () => {
  const r = await setup();
  const a = await r.commit(release('0.1.0'), 'A');
  await pushStable(r, a);
  const tagged = await cutRelease(r, a, '1.0.0');
  // Unqualified, origin/stable and origin/release/1.0.0 would resolve to these tags before the remote-tracking refs.
  await git(r.work, 'checkout', '-q', '-B', 'decoy', a);
  await r.commit(release('9.9.9'), 'decoy');
  await git(r.work, 'tag', 'origin/stable');
  await git(r.work, 'tag', 'origin/release/1.0.0');
  await git(r.work, 'push', '-q', 'origin', 'refs/tags/origin/stable', 'refs/tags/origin/release/1.0.0');
  const result = await promote({ cwd: await cloneOf(r.remote), tag: 'v1.0.0' });
  assert.deepEqual(result, { action: 'fast-forward', version: '1.0.0' });
  assert.equal(await remoteStable(r.remote), tagged);
});

test('sends the given push options with the push to stable', async () => {
  const r = await setup();
  await git(r.remote, 'config', 'receive.advertisePushOptions', 'true');
  const log = join(r.remote, '..', 'push-options.log');
  writeFileSync(log, '');
  const hook = join(r.remote, 'hooks', 'pre-receive');
  writeFileSync(
    hook,
    `#!/bin/sh\nwhile read old new ref; do echo "$ref \${GIT_PUSH_OPTION_0:-none}" >> '${log}'; done\n`,
  );
  chmodSync(hook, 0o755);
  const base = await r.commit(release(), 'main');
  await cutRelease(r, base, '1.0.0');
  writeFileSync(log, '');
  await promote({ cwd: await cloneOf(r.remote), tag: 'v1.0.0', pushOptions: ['ci.skip'] });
  assert.equal(readFileSync(log, 'utf8').trim(), 'refs/heads/stable ci.skip');
});
