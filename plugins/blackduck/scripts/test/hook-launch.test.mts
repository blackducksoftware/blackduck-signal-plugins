import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const pluginRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

test('the hook starts through the hooks.json command with no stderr, and logs in the Black Duck home', () => {
  const { hooks }: { hooks: Record<string, Array<{ hooks: Array<{ command: string; timeout?: number; statusMessage?: string }> }>> } = JSON.parse(
    readFileSync(join(pluginRoot, 'hooks', 'hooks.json'), 'utf8'),
  );
  const commands = Object.values(hooks)
    .flat()
    .flatMap((entry) => entry.hooks.map((h) => h.command));
  assert.equal(commands.length, 6);
  assert.equal(new Set(commands).size, 1, 'all six hook entries use the same command');
  const prompt = hooks.UserPromptSubmit?.flatMap((entry) => entry.hooks) ?? [];
  assert.equal(prompt.length, 1);
  assert.equal(prompt[0]!.timeout, 10);
  assert.equal(prompt[0]!.statusMessage, undefined, 'no status message on each prompt');

  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'bd-launch-cwd-')));
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'bd-launch-tmp-')));
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'bd-launch-home-')));
  const input = { hook_event_name: 'SessionStart', source: 'startup', session_id: 'launch-test', cwd };

  const launch = (root: string) => {
    const command = commands[0].replaceAll('${CLAUDE_PLUGIN_ROOT}', root);
    const run = spawnSync('/bin/sh', ['-c', command], {
      cwd,
      input: JSON.stringify(input),
      encoding: 'utf8',
      // A set override keeps SessionStart from starting a real Sigma install.
      env: {
        ...process.env,
        TMPDIR: tmp,
        BLACKDUCK_HOME: home,
        BLACKDUCK_SIGMA_PATH: process.execPath,
        PATH: `${dirname(process.execPath)}:${process.env.PATH}`,
      },
    });
    assert.equal(run.status, 0);
    assert.equal(run.stderr, '');
    assert.equal(typeof JSON.parse(run.stdout).systemMessage, 'string');
    assert.ok(existsSync(join(home, 'hook', 'logs', 'no-project', 'hook.log')), 'hook.log in the Black Duck home');
  };

  launch(pluginRoot);

  // The link directory is not resolved, so the symlink stays in the path the hook is launched through.
  const linkDir = mkdtempSync(join(tmpdir(), 'bd-launch-link-'));
  const linkedRoot = join(linkDir, 'blackduck');
  symlinkSync(pluginRoot, linkedRoot);
  launch(linkedRoot);
});
