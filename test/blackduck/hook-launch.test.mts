import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { optionVar, PLUGIN_OPTIONS } from '../../plugins/blackduck/scripts/lib/plugin-options.mts';
import { scanFixture } from './fake-bridge.mts';
import { runHook } from './helpers/hook-process.mts';

const pluginRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'plugins', 'blackduck');

test('the hook starts through the hooks.json command with no stderr, and logs in the Black Duck home', () => {
  const { hooks }: { hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>> } = JSON.parse(
    readFileSync(join(pluginRoot, 'hooks', 'hooks.json'), 'utf8'),
  );
  const commands = Object.values(hooks)
    .flat()
    .flatMap((entry) => entry.hooks.map((h) => h.command));
  assert.equal(commands.length, 5);
  assert.equal(new Set(commands).size, 1, 'all five hook entries use the same command');
  assert.equal(hooks.UserPromptSubmit, undefined, 'no hook process runs on a prompt');

  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'bd-launch-cwd-')));
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'bd-launch-tmp-')));
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'bd-launch-home-')));
  const input = { hook_event_name: 'SessionStart', source: 'startup', session_id: 'launch-test', cwd };

  const launch = (root: string) => {
    const command = commands[0].replaceAll(`\${CLAUDE_PLUGIN_ROOT}`, root);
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

const optionFor = (envName: string) => optionVar(PLUGIN_OPTIONS.find((o) => o.env === envName)!.key);
const SERVER_OPTION = optionFor('POLARIS_SERVER_URL');
const TOKEN_OPTION = optionFor('POLARIS_ACCESS_TOKEN');

test('a hook process reads the server URL from the plugin option, not the shell', async () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'bd-opt-cwd-')));
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'bd-opt-home-')));
  await runHook(
    { hook_event_name: 'SessionStart', source: 'startup', session_id: 'opt-test', cwd },
    {
      BLACKDUCK_HOME: home,
      BLACKDUCK_SIGMA_PATH: process.execPath,
      [SERVER_OPTION]: 'https://plugin.example',
      POLARIS_SERVER_URL: 'https://shell.example',
    },
  );
  const log = readFileSync(join(home, 'hook', 'logs', 'no-project', 'hook.log'), 'utf8');
  assert.match(log, /session start .* server=https:\/\/plugin\.example$/m);
  assert.ok(!log.includes('shell.example'));
});

test("the hook's git children see no Polaris name and no plugin option name", async () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'bd-opt-repo-')));
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'bd-opt-home-')));
  const probeDir = realpathSync(mkdtempSync(join(tmpdir(), 'bd-opt-probe-')));
  const record = join(probeDir, 'git-env.jsonl');
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const probe = join(probeDir, 'git');
  writeFileSync(
    probe,
    `#!${process.execPath}
const { appendFileSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
appendFileSync(${JSON.stringify(record)}, JSON.stringify(process.env) + '\\n');
const run = spawnSync(${JSON.stringify(realGit)}, process.argv.slice(2), { stdio: 'inherit' });
process.exit(run.status ?? 1);
`,
  );
  chmodSync(probe, 0o755);
  for (const args of [
    ['init', '-q'],
    ['config', 'user.name', 'T'],
    ['config', 'user.email', 't@example.com'],
  ])
    execFileSync(realGit, args, { cwd });
  writeFileSync(join(cwd, 'app.js'), 'one\n');

  await runHook(
    { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'B1', session_id: 'opt-git', cwd },
    {
      BLACKDUCK_HOME: home,
      BLACKDUCK_SIGMA_PATH: process.execPath,
      [SERVER_OPTION]: 'https://plugin.example',
      [TOKEN_OPTION]: 'plugin-token',
      POLARIS_ACCESS_TOKEN: 'shell-secret',
    },
    `${probeDir}:${process.env.PATH}`,
  );
  const seen: Record<string, string>[] = readFileSync(record, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.ok(seen.length > 0, 'the probe git ran');
  for (const env of seen) {
    for (const { key, env: name } of PLUGIN_OPTIONS) {
      assert.equal(env[name], undefined, `${name} reached git`);
      assert.equal(env[optionVar(key)], undefined, `${optionVar(key)} reached git`);
    }
    assert.deepEqual(
      Object.keys(env).filter((name) => name.startsWith('CLAUDE_PLUGIN_OPTION_') || name.startsWith('POLARIS_')),
      [],
    );
  }
});

test('a hook process redacts a shell token it dropped, in a raw DEBUG line', async () => {
  const shellToken = 'SHELLTOK-7d1e9b';
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'bd-redact-ws-')));
  const fx = scanFixture({ console: `Sigma saw ${shellToken}\n` });
  const env = {
    ...fx.env,
    BLACKDUCK_HOOK_LOG_LEVEL: 'debug',
    [SERVER_OPTION]: 'https://plugin.example',
    POLARIS_ACCESS_TOKEN: shellToken,
  };
  const file = join(cwd, 'app.js');
  writeFileSync(file, 'line1\nline2\n');
  const base = { cwd, session_id: 'opt-redact', prompt_id: 'p1' };
  await runHook(
    {
      ...base,
      hook_event_name: 'PostToolUse',
      tool_name: 'Write',
      tool_input: { file_path: file, content: 'line1\nline2\n' },
    },
    env,
  );
  await runHook({ ...base, hook_event_name: 'Stop' }, env);
  const logs = join(fx.home, 'hook', 'logs');
  const files = readdirSync(logs, { recursive: true, withFileTypes: true }).filter((e) => e.isFile());
  const text = files.map((e) => readFileSync(join(e.parentPath, e.name), 'utf8')).join('\n');
  assert.ok(text.includes('Sigma console stdout'), 'the raw DEBUG line was written');
  assert.ok(text.includes('<redacted:POLARIS_ACCESS_TOKEN>'));
  assert.ok(!text.includes(shellToken), 'the shell value is in a log');
});
