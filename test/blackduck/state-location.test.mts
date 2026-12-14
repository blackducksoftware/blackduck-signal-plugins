import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stateRoot } from '../../plugins/blackduck/scripts/lib/state.mts';
import { readCalls, scanFixture } from './fake-bridge.mts';
import { runHook } from './helpers/hook-process.mts';

const scratch = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

function gitWorkspace(): { root: string; app: string; other: string } {
  const root = scratch('bd-loc-ws-');
  writeFileSync(join(root, 'app.js'), 'line1\nline2\nline3\n');
  writeFileSync(join(root, 'other.js'), 'one\n');
  git(root, 'init', '-q');
  git(root, 'config', 'user.name', 'Test');
  git(root, 'config', 'user.email', 'test@example.com');
  git(root, 'config', 'commit.gpgsign', 'false');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'init');
  return { root, app: join(root, 'app.js'), other: join(root, 'other.js') };
}

test('a whole session writes nothing to the OS temp folder', async () => {
  const fx = scanFixture();
  const tmp = scratch('bd-loc-tmp-');
  const env = { ...fx.env, TMPDIR: tmp, TEMP: tmp, TMP: tmp };
  const ws = gitWorkspace();
  const event = (name: string, more: object = {}) => ({
    hook_event_name: name,
    cwd: ws.root,
    session_id: 'S1',
    ...more,
  });
  const bash = (name: string) => event(name, { tool_name: 'Bash', tool_use_id: 'B1' });

  await runHook(event('SessionStart', { source: 'startup' }), env);
  await runHook(bash('PreToolUse'), env);
  writeFileSync(ws.other, 'one\ntwo\n');
  await runHook(bash('PostToolUse'), env);
  writeFileSync(ws.app, 'line1\nchanged\nline3\n');
  await runHook(
    event('PostToolUse', {
      tool_name: 'Edit',
      tool_input: { file_path: ws.app, new_string: 'changed' },
      tool_response: { originalFile: 'line1\nline2\nline3\n' },
    }),
    env,
  );
  await runHook(event('Stop'), env);

  assert.deepEqual(readdirSync(tmp), []);
  const root = stateRoot(env);
  const entries = readdirSync(root);
  const workspaces = entries.filter((n) => /^ws-[0-9a-f]{8}$/.test(n));
  assert.equal(workspaces.length, 1, entries.join(', '));
  assert.ok(existsSync(join(root, workspaces[0]!, 'objects')));
  assert.deepEqual(
    entries.filter((n) => n.startsWith('tmp-') || n.startsWith('probe-')),
    [],
  );
  assert.ok(readCalls(fx.bridge.calls).length > 0, 'the scan ran through the fake Bridge');
});

test('the state root is owner-only', { skip: process.platform === 'win32' }, async () => {
  const start = { hook_event_name: 'SessionStart', cwd: scratch('bd-loc-ws-'), session_id: 'S1', source: 'startup' };

  const fresh = scratch('bd-loc-home-');
  await runHook(start, { BLACKDUCK_HOME: fresh });
  assert.equal(statSync(stateRoot({ BLACKDUCK_HOME: fresh })).mode & 0o077, 0);

  const open = scratch('bd-loc-home-');
  const root = stateRoot({ BLACKDUCK_HOME: open });
  mkdirSync(root, { recursive: true });
  chmodSync(root, 0o755);
  await runHook(start, { BLACKDUCK_HOME: open });
  assert.equal(statSync(root).mode & 0o777, 0o700);
});
