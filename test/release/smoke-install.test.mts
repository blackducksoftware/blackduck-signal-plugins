import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import {
  checkInstalled,
  parseSmokeArgs,
  type Runner,
  SmokeError,
  smokeInstall,
} from '../../tools/release/smoke-install.mts';

type Result = { code: number; stdout: string; stderr: string };
const ok = (stdout = ''): Result => ({ code: 0, stdout, stderr: '' });

const entry = (fields: Record<string, unknown>) => ({ id: 'blackduck@blackduck', scope: 'user', ...fields });
const list = (...entries: object[]) =>
  JSON.stringify([...entries, { id: 'other@builtin', version: 'unknown', scope: 'user', enabled: true }]);

/** A fake claude CLI: answers each subcommand (by its first words) and records the calls with their cwd and env. */
function fakeClaude(answers: Partial<Record<'add' | 'install' | 'list', Result>> = {}) {
  const calls: Array<{ cmd: string; args: string[]; cwd: string; configDir: string | undefined }> = [];
  const run: Runner = async (cmd, args, { cwd, env }) => {
    calls.push({ cmd, args, cwd, configDir: env.CLAUDE_CONFIG_DIR });
    const line = args.join(' ');
    if (line.startsWith('plugin marketplace add ')) return answers.add ?? ok();
    if (line === 'plugin install blackduck@blackduck') return answers.install ?? ok();
    if (line === 'plugin list --json') return answers.list ?? ok(list(entry({ version: '0.1.1', enabled: true })));
    return { code: 1, stdout: '', stderr: `unexpected claude ${line}` };
  };
  return { run, calls };
}

test('checkInstalled accepts the plugin installed and enabled, at the expected version when one is given', () => {
  const json = list(entry({ version: '0.1.1', enabled: true }));
  assert.equal(checkInstalled(json, '0.1.1'), '0.1.1');
  assert.equal(checkInstalled(json), '0.1.1');
  // main has no version, so Claude Code names the install after the commit.
  assert.equal(checkInstalled(list(entry({ version: 'bbe18b61dde0', enabled: true }))), 'bbe18b61dde0');
  assert.equal(checkInstalled(list(entry({ enabled: true }))), '(no version)');
});

test('checkInstalled refuses a missing, disabled or wrong-version plugin, and output that is not a JSON list', () => {
  const refuses = (json: string, expected: string | undefined, message: RegExp) =>
    assert.throws(
      () => checkInstalled(json, expected),
      (error: Error) => {
        assert.ok(error instanceof SmokeError);
        assert.match(error.message, message);
        return true;
      },
    );
  refuses(list(), undefined, /blackduck@blackduck is not installed/);
  refuses(
    list(entry({ version: '0.1.1', enabled: false })),
    undefined,
    /blackduck@blackduck is installed but not enabled/,
  );
  refuses(
    list(entry({ version: '0.1.0', enabled: true })),
    '0.1.1',
    /blackduck@blackduck is version 0\.1\.0, expected 0\.1\.1/,
  );
  refuses('Installed plugins: none', undefined, /claude plugin list --json did not print JSON/);
  refuses('{}', undefined, /claude plugin list --json did not print a list/);
});

test('smokeInstall adds the marketplace, installs and lists in a throwaway config, then removes it', async () => {
  const claude = fakeClaude();
  const result = await smokeInstall({ source: 'owner/repo', expected: '0.1.1', run: claude.run });
  assert.deepEqual(result, { version: '0.1.1' });
  assert.deepEqual(
    claude.calls.map((c) => [c.cmd, ...c.args].join(' ')),
    [
      'claude plugin marketplace add owner/repo',
      'claude plugin install blackduck@blackduck',
      'claude plugin list --json',
    ],
  );
  const [first] = claude.calls;
  assert.ok(first!.configDir, 'CLAUDE_CONFIG_DIR set');
  assert.equal(first!.configDir, join(first!.cwd, 'cfg'));
  assert.ok(claude.calls.every((c) => c.cwd === first!.cwd && c.configDir === first!.configDir));
  assert.ok(!existsSync(first!.cwd), 'temp folder removed');
});

test('smokeInstall passes a local folder as an absolute path, since it runs elsewhere', async () => {
  const claude = fakeClaude();
  await smokeInstall({ source: './', run: claude.run });
  assert.equal(claude.calls[0]!.args.at(-1), resolve('./'));
  await smokeInstall({ source: 'git@host.invalid:group/repo.git#stable', run: claude.run });
  assert.equal(claude.calls[3]!.args.at(-1), 'git@host.invalid:group/repo.git#stable');
});

test('smokeInstall reports a failing step with its output, and still removes the temp folder', async () => {
  for (const [answers, message] of [
    [
      { add: { code: 1, stdout: '', stderr: 'Failed to clone' } },
      /claude plugin marketplace add .* failed: Failed to clone/,
    ],
    [
      { install: { code: 1, stdout: 'Plugin not found', stderr: '' } },
      /claude plugin install blackduck@blackduck failed: Plugin not found/,
    ],
    [{ add: { code: 127, stdout: '', stderr: 'spawn claude ENOENT' } }, /Claude Code CLI \(claude\) is required/],
  ] as const) {
    const claude = fakeClaude(answers);
    await assert.rejects(smokeInstall({ source: 'owner/repo', run: claude.run }), (error: Error) => {
      assert.ok(error instanceof SmokeError);
      assert.match(error.message, message);
      return true;
    });
    assert.ok(!existsSync(claude.calls[0]!.cwd), 'temp folder removed');
  }
});

test('parseSmokeArgs takes a source and an optional X.Y.Z', () => {
  assert.deepEqual(parseSmokeArgs(['./']), { source: './', expected: undefined });
  assert.deepEqual(parseSmokeArgs(['owner/repo', '1.2.3']), { source: 'owner/repo', expected: '1.2.3' });
  for (const args of [[], ['owner/repo', 'latest'], ['a', '1.2.3', 'b'], ['--help']]) {
    assert.equal(parseSmokeArgs(args), undefined, args.join(' '));
  }
});
