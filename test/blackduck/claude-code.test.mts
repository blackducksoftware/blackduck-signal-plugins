import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handle } from '../../plugins/blackduck/scripts/sast-hook.mts';
import {
  GIT_SCAN_OFF,
  SESSION_BANNER,
  applyPluginOptions,
  hunksFromPatch,
  stateNotWritable,
  stopNotScanned,
  type HookInput,
  type PatchHunk,
} from '../../plugins/blackduck/scripts/lib/claude-code.mts';
import { watchGit } from '../../plugins/blackduck/scripts/lib/git-snapshot.mts';
import { redact } from '../../plugins/blackduck/scripts/lib/log.mts';
import { optionVar, PLUGIN_OPTIONS } from '../../plugins/blackduck/scripts/lib/plugin-options.mts';
import { logEnv } from './helpers/log-env.mts';
import {
  bashDir,
  listEdits,
  listManifests,
  saveBashPre,
  scopeKey,
  storeDir,
  takeBashPre,
} from '../../plugins/blackduck/scripts/lib/state.mts';
import type { Env, HookDeps, Issue, ScanResult } from '../../plugins/blackduck/scripts/lib/types.mts';

const SESSION = 'S1';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

const issue = (line: number): Issue => ({
  id: 'os_cmd_injection_core_javascript',
  fingerprint: `fp${line}`,
  title: 'OS Command Injection',
  severity: 'critical',
  cwe: ['78'],
  file: '',
  startLine: line,
  endLine: line,
  message: 'Tainted data reaches an OS command.',
  remediation: 'Sanitize the input.',
});

type Ctx = {
  root: string;
  base: string;
  deps: Partial<HookDeps>;
  setIssues: (lines: number[]) => void;
  log: () => string;
};

function setup({ repo = true, env = {} as Env, content = 'line1\nline2\nline3\nline4\n' } = {}): Ctx {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'bd-cc-ws-')));
  const base = mkdtempSync(join(tmpdir(), 'bd-cc-state-'));
  writeFileSync(join(root, 'app.js'), content);
  writeFileSync(join(root, 'package.json'), '{}');
  if (repo) {
    git(root, 'init', '-q');
    git(root, 'config', 'user.name', 'Test');
    git(root, 'config', 'user.email', 'test@example.com');
    git(root, 'config', 'commit.gpgsign', 'false');
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'init');
  }
  let lines: number[] = [];
  const logs = logEnv({ BLACKDUCK_HOOK_LOG_LEVEL: 'debug', ...env });
  const deps: Partial<HookDeps> = {
    base,
    env: logs.env,
    startInstall: () => {},
    sigmaNote: async () => null,
    runSigmaBatch: async (paths): Promise<ScanResult> => ({
      status: 'ok',
      issues: lines.map((l) => ({ ...issue(l), file: paths[0]! })),
    }),
  };
  return { root, base, deps, setIssues: (l) => (lines = l), log: () => logs.read() };
}

const withEnv = (c: Ctx, env: Env): Partial<HookDeps> => ({ ...c.deps, env: { ...c.deps.env, ...env } });

const bash = (name: string, cwd: string, id = 'T1'): HookInput => ({
  hook_event_name: name,
  cwd,
  session_id: SESSION,
  tool_name: 'Bash',
  tool_use_id: id,
});
const stop = (cwd: string): HookInput => ({ hook_event_name: 'Stop', cwd, session_id: SESSION });

const edit = (cwd: string, file: string, newString: string, response?: HookInput['tool_response']): HookInput => ({
  hook_event_name: 'PostToolUse',
  cwd,
  session_id: SESSION,
  tool_name: 'Edit',
  tool_input: { file_path: file, new_string: newString },
  ...(response ? { tool_response: response } : {}),
});

const key = (c: Ctx) => scopeKey(c.root, SESSION);
const rangesOf = async (c: Ctx, file: string) => (await listEdits(key(c), c.base)).find((e) => e.file === file)?.ranges;

// Counts git processes by their subcommand while `fn` runs.
async function countGit(fn: () => Promise<unknown>): Promise<string[]> {
  const seen: string[] = [];
  const stopWatching = watchGit((args) =>
    seen.push(args.filter((a) => !a.startsWith('-') && !a.includes('=')).join(' ')),
  );
  try {
    await fn();
  } finally {
    stopWatching();
  }
  return seen;
}

const replaceLine2: PatchHunk[] = [
  { oldStart: 1, oldLines: 4, newStart: 1, newLines: 4, lines: [' line1', '-line2', '+changed', ' line3', ' line4'] },
];

test('hunksFromPatch splits context hunks and finds added lines', () => {
  const single = hunksFromPatch([
    {
      oldStart: 18,
      oldLines: 7,
      newStart: 18,
      newLines: 7,
      lines: [' a', ' b', ' c', '-old', '+new', ' d', ' e', ' f'],
    },
  ]);
  assert.deepEqual(single.hunks, [{ oldStart: 21, oldLines: 1, newStart: 21, newLines: 1 }]);
  assert.deepEqual(single.ranges, [{ start: 21, end: 21 }]);

  const two = hunksFromPatch([
    {
      oldStart: 1,
      oldLines: 8,
      newStart: 1,
      newLines: 9,
      lines: [' a', '-b', '+B', ' c', ' d', ' e', '+extra', ' f', ' g', '\\ No newline at end of file'],
    },
  ]);
  assert.deepEqual(two.hunks, [
    { oldStart: 2, oldLines: 1, newStart: 2, newLines: 1 },
    { oldStart: 5, oldLines: 0, newStart: 6, newLines: 1 },
  ]);
  assert.deepEqual(two.ranges, [
    { start: 2, end: 2 },
    { start: 6, end: 6 },
  ]);

  const insertion = hunksFromPatch([
    { oldStart: 7, oldLines: 6, newStart: 7, newLines: 8, lines: [' a', ' b', ' c', '+x', '+y', ' d', ' e', ' f'] },
  ]);
  assert.deepEqual(insertion.hunks, [{ oldStart: 9, oldLines: 0, newStart: 10, newLines: 2 }]);
  assert.deepEqual(insertion.ranges, [{ start: 10, end: 11 }]);

  const deletion = hunksFromPatch([
    { oldStart: 1, oldLines: 7, newStart: 1, newLines: 5, lines: [' a', ' b', '-c', '-d', ' e', ' f', ' g'] },
  ]);
  assert.deepEqual(deletion.hunks, [{ oldStart: 3, oldLines: 2, newStart: 2, newLines: 0 }]);
  assert.deepEqual(deletion.ranges, []);
});

const five = 'int a = 1;\nint b = 2;\nint c = 3;\nint d = 4;\nint y = 99;\n';
const fiveEdited = 'int a = 1;\nint y = 99;\nint c = 3;\nint d = 4;\nint y = 99;\n';

test('an Edit without a patch is ranged from the git diff', async () => {
  const c = setup({ content: five });
  const file = join(c.root, 'app.js');
  writeFileSync(file, fiveEdited);
  await handle(edit(c.root, file, 'int y = 99;', { originalFile: five }), c.deps);
  assert.deepEqual(await rangesOf(c, file), [{ start: 2, end: 2 }]);
  assert.match(c.log(), /ranges from git diff/);

  const plain = setup({ repo: false, content: five });
  const plainFile = join(plain.root, 'app.js');
  writeFileSync(plainFile, fiveEdited);
  await handle(edit(plain.root, plainFile, 'int y = 99;', { originalFile: five }), plain.deps);
  assert.deepEqual(await rangesOf(plain, plainFile), [
    { start: 2, end: 2 },
    { start: 5, end: 5 },
  ]);

  // A user's external diff tool must not replace the hunks the ranges come from.
  const ext = setup({ content: five });
  const extFile = join(ext.root, 'app.js');
  const tool = join(ext.base, 'ext-diff.sh');
  writeFileSync(tool, '#!/bin/sh\necho EXTERNAL\nexit 0\n');
  chmodSync(tool, 0o755);
  git(ext.root, 'config', 'diff.external', tool);
  writeFileSync(extFile, fiveEdited);
  await handle(edit(ext.root, extFile, 'int y = 99;', { originalFile: five }), ext.deps);
  assert.deepEqual(await rangesOf(ext, extFile), [{ start: 2, end: 2 }]);
});

test('a valid patch runs no git diff', async () => {
  const c = setup();
  const file = join(c.root, 'app.js');
  const first = 'line1\nchanged\nline3\nline4\n';
  writeFileSync(file, first);
  await handle(
    edit(c.root, file, 'changed', { structuredPatch: replaceLine2, originalFile: 'line1\nline2\nline3\nline4\n' }),
    c.deps,
  );

  const second = 'line1\nchanged\nline3\nagain\n';
  writeFileSync(file, second);
  const patch: PatchHunk[] = [
    { oldStart: 1, oldLines: 4, newStart: 1, newLines: 4, lines: [' line1', ' changed', ' line3', '-line4', '+again'] },
  ];
  const spawned = await countGit(() =>
    handle(edit(c.root, file, 'again', { structuredPatch: patch, originalFile: first }), c.deps),
  );
  assert.deepEqual(await rangesOf(c, file), [
    { start: 2, end: 2 },
    { start: 4, end: 4 },
  ]);
  assert.match(c.log(), /ranges from patch/);
  const verbs = spawned.map((s) => s.split(' ')[0]);
  assert.equal(verbs.filter((v) => v === 'diff').length, 0, `no git diff: ${spawned.join(' | ')}`);
  assert.ok(verbs.filter((v) => v === 'hash-object').length <= 2, `at most two hash-object: ${spawned.join(' | ')}`);
});

test('the git-scan switch turns off Bash code detection only', async () => {
  for (const value of ['1', 'TRUE', 'true']) {
    const c = setup({ env: { BLACKDUCK_SAST_DISABLE_GIT_SCAN: value } });
    const file = join(c.root, 'app.js');
    const deep = join(c.root, 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h');
    mkdirSync(deep, { recursive: true });
    writeFileSync(join(deep, 'package.json'), '{}');
    const dir = bashDir(SESSION, 'T1', c.base);
    let pre: Awaited<ReturnType<typeof takeBashPre>> = null;
    const spawnedByBash = await countGit(async () => {
      await handle(bash('PreToolUse', c.root), c.deps);
      pre = await takeBashPre(dir);
      await saveBashPre(dir, pre!);
      assert.ok(!existsSync(join(dir, 'git')), `${value}: no private index`);
      writeFileSync(file, 'line1\nchanged\nline3\nline4\n');
      writeFileSync(join(c.root, 'package.json'), '{"a":1}');
      writeFileSync(join(deep, 'package.json'), '{"deep":1}');
      await handle(bash('PostToolUse', c.root), c.deps);
    });
    assert.deepEqual(spawnedByBash, [], `${value}: no git process of any verb during Pre and Post`);
    assert.equal(pre!.tree, null, `${value}: window opened with no tree`);
    assert.equal(pre!.listing, 'walk', `${value}: dependency files listed by the tree walk`);
    assert.deepEqual(await listEdits(key(c), c.base), [], `${value}: Bash code change not recorded`);
    assert.deepEqual(await listManifests(key(c), c.base), [join(c.root, 'package.json')]);
    const out = await handle(stop(c.root), c.deps);
    assert.match(out.systemMessage ?? '', /package\.json/, `${value}: dependency change noted`);
    assert.doesNotMatch(out.systemMessage ?? '', /h\/package\.json/, `${value}: file deeper than the walk not noted`);
    assert.match(c.log(), /Bash \S+: window opened \(dependency listing: git scanning off\)/);

    const spawned = await countGit(async () => {
      await handle(
        edit(c.root, file, 'changed', { structuredPatch: replaceLine2, originalFile: 'line1\nline2\nline3\nline4\n' }),
        c.deps,
      );
      writeFileSync(file, 'line1\nchanged\nline3\nmore\n');
      await handle(edit(c.root, file, 'more', { originalFile: 'line1\nchanged\nline3\nline4\n' }), c.deps);
    });
    assert.match(c.log(), /ranges from patch/);
    assert.match(c.log(), /ranges from content search/);
    assert.deepEqual(await rangesOf(c, file), [
      { start: 2, end: 2 },
      { start: 4, end: 4 },
    ]);
    const verbs = spawned.map((s) => s.split(' ')[0]);
    assert.ok(!verbs.includes('diff') && !verbs.includes('hash-object'), `${value}: ${spawned.join(' | ')}`);
    assert.ok(!existsSync(storeDir(key(c), c.base)), `${value}: no session object store`);
  }

  // An Edit whose original content is not the recorded base spawns no git process with the switch on.
  const insertTop: PatchHunk[] = [
    { oldStart: 1, oldLines: 3, newStart: 1, newLines: 4, lines: ['+top', ' line1', ' changed', ' line3'] },
  ];
  const unseen = 'line1\nchanged!\nline3\nline4\n';
  for (const storeWritten of [false, true]) {
    const c = setup();
    const on = withEnv(c, { BLACKDUCK_SAST_DISABLE_GIT_SCAN: '1' });
    const file = join(c.root, 'app.js');
    writeFileSync(file, 'line1\nchanged\nline3\nline4\n');
    await handle(
      edit(c.root, file, 'changed', { structuredPatch: replaceLine2, originalFile: 'line1\nline2\nline3\nline4\n' }),
      storeWritten ? c.deps : on,
    );
    assert.equal(existsSync(storeDir(key(c), c.base)), storeWritten, `store written: ${storeWritten}`);
    assert.deepEqual(await rangesOf(c, file), [{ start: 2, end: 2 }]);

    writeFileSync(file, 'top\nline1\nchanged\nline3\nline4\n');
    const spawned = await countGit(() =>
      handle(edit(c.root, file, 'top', { structuredPatch: insertTop, originalFile: unseen }), on),
    );
    assert.deepEqual(spawned, [], `store written ${storeWritten}: no git process`);
    assert.match(c.log(), /base version unchecked \(not a git workspace\)/);
    assert.deepEqual(await rangesOf(c, file), [
      { start: 1, end: 1 },
      { start: 3, end: 3 },
    ]);
  }

  for (const value of [undefined, '', '0', 'false']) {
    const c = setup({ env: value === undefined ? {} : { BLACKDUCK_SAST_DISABLE_GIT_SCAN: value } });
    const file = join(c.root, 'app.js');
    await handle(bash('PreToolUse', c.root), c.deps);
    writeFileSync(file, 'line1\nchanged\nline3\nline4\n');
    await handle(bash('PostToolUse', c.root), c.deps);
    assert.deepEqual(
      await rangesOf(c, file),
      [{ start: 2, end: 2 }],
      `switch ${JSON.stringify(value)}: Bash change recorded`,
    );
  }
});

test('SessionStart announces that git scanning is off', async () => {
  const c = setup();
  const on = withEnv(c, { BLACKDUCK_SAST_DISABLE_GIT_SCAN: '1' });
  for (const source of ['startup', 'resume', 'clear', 'compact']) {
    const start: HookInput = { hook_event_name: 'SessionStart', cwd: c.root, session_id: SESSION, source };
    const out = await handle(start, on);
    assert.equal(out.systemMessage, `${SESSION_BANNER} ${GIT_SCAN_OFF}`);
    assert.ok(
      out.systemMessage!.endsWith(
        'Git scanning is off (BLACKDUCK_SAST_DISABLE_GIT_SCAN): changes made by shell commands are not scanned; only Edit and Write changes are.',
      ),
    );
    assert.equal((await handle(start, c.deps)).systemMessage, SESSION_BANNER);
  }

  const file = join(c.root, 'app.js');
  writeFileSync(file, 'line1\nchanged\nline3\nline4\n');
  await handle(edit(c.root, file, 'changed', { structuredPatch: replaceLine2 }), on);
  c.setIssues([2]);
  const out = await handle(stop(c.root), on);
  assert.equal(out.decision, 'block');
  assert.doesNotMatch(`${out.reason ?? ''}${out.systemMessage ?? ''}`, /BLACKDUCK_SAST_DISABLE_GIT_SCAN/);
});

test('SessionStart starts the Sigma install and does not wait for it', async () => {
  const c = setup();
  const roots: string[] = [];
  const startInstall = (root: string) => void roots.push(root);
  const start: HookInput = { hook_event_name: 'SessionStart', cwd: c.root, session_id: SESSION, source: 'startup' };
  const out = await handle(start, { ...c.deps, startInstall });
  assert.equal(out.systemMessage, SESSION_BANNER);
  assert.deepEqual(roots, [c.root]);
  assert.match(c.log(), /Sigma install started in the background/);

  const off = await handle(start, { ...withEnv(c, { BLACKDUCK_SIGMA_PATH: '/opt/sigma' }), startInstall });
  assert.equal(off.systemMessage, SESSION_BANNER);
  assert.deepEqual(roots, [c.root], 'not started with BLACKDUCK_SIGMA_PATH set');
  assert.match(c.log(), /Sigma install skipped: BLACKDUCK_SIGMA_PATH is set/);
});

test("a window's end follows the switch at its Post", async () => {
  // Pre off, Post on: discarded unchecked, no git process.
  {
    const c = setup();
    const on = withEnv(c, { BLACKDUCK_SAST_DISABLE_GIT_SCAN: '1' });
    const file = join(c.root, 'app.js');
    await handle(bash('PreToolUse', c.root, 'A'), c.deps);
    writeFileSync(file, 'line1\nchanged\nline3\nline4\n');
    writeFileSync(join(c.root, 'package.json'), '{"a":1}');
    const spawned = await countGit(() => handle(bash('PostToolUse', c.root, 'A'), on));
    assert.deepEqual(spawned, [], 'no git process during the Post');
    assert.deepEqual(await listEdits(key(c), c.base), []);
    assert.deepEqual(await listManifests(key(c), c.base), []);
    assert.ok(!existsSync(bashDir(SESSION, 'A', c.base)), 'window folder gone');
    assert.match(c.log(), /Bash A: git scanning disabled; window discarded unchecked/);
  }

  // Pre on, Post off: compared by the tree walk only.
  {
    const c = setup();
    const on = withEnv(c, { BLACKDUCK_SAST_DISABLE_GIT_SCAN: '1' });
    const file = join(c.root, 'app.js');
    await handle(bash('PreToolUse', c.root, 'B'), on);
    writeFileSync(file, 'line1\nchanged\nline3\nfour\n');
    writeFileSync(join(c.root, 'package.json'), '{"a":1}');
    const spawned = await countGit(() => handle(bash('PostToolUse', c.root, 'B'), c.deps));
    assert.deepEqual(spawned, [], 'no git process during the Post (no ls-files)');
    assert.equal(await rangesOf(c, file), undefined, 'no record for app.js');
    assert.deepEqual(await listManifests(key(c), c.base), [join(c.root, 'package.json')]);
    const out = await handle(stop(c.root), c.deps);
    assert.match(out.systemMessage ?? '', /package\.json/);
    assert.doesNotMatch(out.systemMessage ?? '', /git snapshot failed/);
  }
});

// ---- the SessionStart sentence about the Polaris default Sigma ----
import { createHash } from 'node:crypto';
import { defaultKey, defaultSigmaNote, recordPath } from '../../plugins/blackduck/scripts/lib/sigma-install.mts';

const DEFAULT_SENTENCE =
  'This workspace is not linked to a Polaris project, so the hook is using the Polaris default recommended Sigma';
const SERVER = 'https://polaris.example';

function noteFixture() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'bd-note-home-')));
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'bd-note-ws-')));
  const env: Env = { BLACKDUCK_HOME: home, POLARIS_SERVER_URL: SERVER, POLARIS_ACCESS_TOKEN: 'tok' };
  const sigma = join(home, 'sigma');
  writeFileSync(sigma, '');
  const record = (version: string) => {
    mkdirSync(join(recordPath(env), '..'), { recursive: true });
    writeFileSync(recordPath(env), JSON.stringify({ [defaultKey(SERVER)]: { path: sigma, version, default: true } }));
  };
  const link = () => {
    const dir = join(
      home,
      'mcp',
      'projects',
      `${root
        .split('/')
        .pop()!
        .replace(/[^A-Za-z0-9._-]/g, '_')}-${createHash('sha256').update(root).digest('hex').slice(0, 16)}`,
      'polaris',
    );
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'polaris-init-state.json'),
      JSON.stringify({ applicationName: 'app', projectName: 'proj', username: 'jdoe' }),
    );
  };
  return { home, root, env, record, link };
}

test('SessionStart names the Polaris default recommended Sigma for an unlinked workspace', async () => {
  const fx = noteFixture();
  assert.equal(
    await defaultSigmaNote(fx.env, fx.root),
    `${DEFAULT_SENTENCE}. Run /scan to link it.`,
    'no entry yet: no version',
  );
  fx.record('2026.9.1');
  assert.equal(await defaultSigmaNote(fx.env, fx.root), `${DEFAULT_SENTENCE} 2026.9.1. Run /scan to link it.`);
  assert.equal(await defaultSigmaNote({ ...fx.env, BLACKDUCK_SIGMA_PATH: '/opt/sigma' }, fx.root), null);
  assert.equal(await defaultSigmaNote({ ...fx.env, POLARIS_ACCESS_TOKEN: ' ' }, fx.root), null);
  assert.equal(await defaultSigmaNote({ ...fx.env, POLARIS_SERVER_URL: undefined }, fx.root), null);
  fx.link();
  assert.equal(await defaultSigmaNote(fx.env, fx.root), null, 'a linked workspace');

  const c = setup({ env: { BLACKDUCK_SAST_DISABLE_GIT_SCAN: '1' } });
  const start: HookInput = { hook_event_name: 'SessionStart', cwd: c.root, session_id: SESSION, source: 'startup' };
  const sentence = `${DEFAULT_SENTENCE} 2026.9.1. Run /scan to link it.`;
  let started = 0;
  const base = {
    ...c.deps,
    startInstall: () => {
      started += 1;
    },
    sigmaNote: async () => sentence,
  };
  assert.equal((await handle(start, base)).systemMessage, `${SESSION_BANNER} ${sentence} ${GIT_SCAN_OFF}`);
  const git = setup();
  const gitStart: HookInput = { ...start, cwd: git.root };
  assert.equal(
    (await handle(gitStart, { ...git.deps, sigmaNote: async () => sentence })).systemMessage,
    `${SESSION_BANNER} ${sentence}`,
  );
  assert.equal(
    (await handle(gitStart, { ...git.deps, sigmaNote: async () => Promise.reject(new Error('boom')) })).systemMessage,
    SESSION_BANNER,
  );
  assert.equal(started, 1, 'startInstall is still called');
});

// ---- log levels ----

const ENTRY = /^\S+ \S+ \[(\w+)\] session=\S+ turn=\S+ agent=(\S+) (.*)$/;
const entries = (text: string) =>
  text
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      const m = ENTRY.exec(l);
      assert.ok(m, `prefixed line: ${l}`);
      return { level: m[1]!, msg: m[3]! };
    });

test('hook: each event writes one INFO result and keeps how-detail at DEBUG', async () => {
  const run = async (level: string) => {
    const c = setup({ env: { BLACKDUCK_HOOK_LOG_LEVEL: level } });
    const file = join(c.root, 'app.js');
    const notes = join(c.root, 'notes.md');
    writeFileSync(file, 'line1\nchanged\nline3\nline4\n');
    await handle(
      edit(c.root, file, 'changed', { structuredPatch: replaceLine2, originalFile: 'line1\nline2\nline3\nline4\n' }),
      c.deps,
    );
    writeFileSync(notes, 'x');
    await handle(
      {
        hook_event_name: 'PostToolUse',
        cwd: c.root,
        session_id: SESSION,
        tool_name: 'Write',
        tool_input: { file_path: notes, content: 'x' },
      },
      c.deps,
    );
    await handle(bash('PreToolUse', c.root, 'B1'), c.deps);
    writeFileSync(file, 'line1\nchanged\nline3\nchanged again\n');
    writeFileSync(join(c.root, 'package.json'), '{"a":1}');
    await handle(bash('PostToolUse', c.root, 'B1'), c.deps);
    return { c, file, notes, lines: entries(c.log()).map((e) => ({ ...e, msg: e.msg.replaceAll(c.root, 'ROOT') })) };
  };

  const info = await run('info');
  const results = info.lines.filter((l) => /^(Edit|Write|Bash) /.test(l.msg));
  assert.deepEqual(
    results.map((l) => l.msg.replace(/ \d+ ms/, '')),
    [
      'Edit ROOT/app.js: recorded (ranges from patch)',
      'Write ROOT/notes.md: skipped (not a code file)',
      'Bash B1: window opened (git snapshot)',
      'Bash B1: changed 2 file(s): 1 code recorded, 1 dependency',
    ],
  );
  assert.ok(results.every((l) => l.level === 'INFO'));
  assert.ok(!info.lines.some((l) => l.level === 'DEBUG'), 'no DEBUG line at the default level');
  assert.ok(!info.lines.some((l) => /\b\d+-\d+\b/.test(l.msg)), 'no range text at INFO');
  assert.ok(
    !info.lines.some((l) => /^(PostToolUse|PreToolUse|SessionStart|UserPromptSubmit|Stop): /.test(l.msg)),
    'INFO forms carry no event prefix',
  );

  const debug = await run('debug');
  const msgs = debug.lines.map((l) => l.msg);
  assert.ok(msgs.includes('PostToolUse: Edit ROOT/app.js: ranges 2-2'), msgs.join('\n'));
  assert.ok(msgs.includes('PostToolUse: ROOT/app.js recorded 4-4'), 'the Bash diff ranges are DEBUG');
  assert.ok(
    debug.lines
      .filter((l) => l.level === 'DEBUG')
      .every((l) => /^(PostToolUse|PreToolUse|Stop|SessionStart): /.test(l.msg)),
  );
});

test('hook: a Stop writes one result line and the turn end carries the totals', async () => {
  const c = setup({ env: { BLACKDUCK_HOOK_LOG_LEVEL: 'info' } });
  const file = join(c.root, 'app.js');
  const twoLines: PatchHunk[] = [
    { oldStart: 1, oldLines: 4, newStart: 1, newLines: 4, lines: [' line1', '-line2', '-line3', '+x', '+y', ' line4'] },
  ];
  writeFileSync(file, 'line1\nx\ny\nline4\n');
  await handle(edit(c.root, file, 'x', { structuredPatch: twoLines }), c.deps);
  c.setIssues([2, 3]);
  assert.equal((await handle(stop(c.root), c.deps)).decision, 'block');
  c.setIssues([]);
  assert.deepEqual(await handle(stop(c.root), c.deps), {});

  const info = entries(c.log())
    .filter((e) => e.level === 'INFO')
    .map((e) => e.msg);
  assert.deepEqual(
    info.filter((m) => m.startsWith('Stop: ')),
    [
      'Stop: decision=block files=1 scanned=1 findings=2 not_analysed=0 deferred=0 round=1/3',
      'Stop: decision=allow files=1 scanned=1 findings=0 not_analysed=0 deferred=0 round=2/3',
    ],
  );
  assert.deepEqual(
    info.filter((m) => m.startsWith('turn 1 ended')),
    ['turn 1 ended: stops=2 blocked=yes scanned=2 findings=0 not_analysed=0 deferred=0'],
  );

  // A background command still running defers its changes: the Stop reports it and the turn end carries it.
  const bg = setup({ env: { BLACKDUCK_HOOK_LOG_LEVEL: 'info' } });
  await handle(bash('PreToolUse', bg.root, 'BG'), bg.deps);
  const command = 'sleep 60';
  await handle(
    { ...bash('PostToolUse', bg.root, 'BG'), tool_input: { command }, tool_response: { backgroundTaskId: 'task1' } },
    bg.deps,
  );
  await handle(
    { ...stop(bg.root), background_tasks: [{ id: 'task1', type: 'shell', status: 'running', command }] },
    bg.deps,
  );
  const lines = entries(bg.log())
    .filter((e) => e.level === 'INFO')
    .map((e) => e.msg);
  assert.ok(
    lines.includes('Bash BG: running in background; changes deferred to the Stop after it ends'),
    lines.join('\n'),
  );
  assert.ok(
    lines.includes('Stop: decision=allow files=0 scanned=0 findings=0 not_analysed=0 deferred=1 round=1/3'),
    lines.join('\n'),
  );
  assert.equal(
    lines.filter((m) => m === 'Bash BG: still running; deferred to a later Stop').length,
    1,
    lines.join('\n'),
  );
  assert.ok(
    lines.some((m) => /^turn 1 ended: stops=1 blocked=no scanned=0 findings=0 not_analysed=0 deferred=1$/.test(m)),
    lines.join('\n'),
  );
});

test('SessionStart reports an unwritable state folder', async () => {
  const c = setup();
  const blocked = join(c.base, 'blocked');
  writeFileSync(blocked, 'a file');
  const deps = { ...c.deps, base: blocked };
  const out = await handle(
    { hook_event_name: 'SessionStart', cwd: c.root, session_id: SESSION, source: 'startup' },
    deps,
  );
  const error = entries(c.log()).find((e) => e.level === 'ERROR' && e.msg.startsWith('state folder not writable'));
  assert.ok(error, c.log());
  const code = /\((\w+)\)/.exec(error.msg)![1]!;
  assert.equal(out.systemMessage, `${SESSION_BANNER} ${stateNotWritable(blocked, code)}`);
  assert.equal(readFileSync(blocked, 'utf8'), 'a file');
});

test('Stop reports an unwritable state folder and does not scan', async () => {
  const c = setup({ env: { BLACKDUCK_HOOK_LOG_LEVEL: 'info' } });
  const file = join(c.root, 'app.js');
  writeFileSync(file, 'line1\nchanged\nline3\nline4\n');
  await handle(edit(c.root, file, 'changed', { structuredPatch: replaceLine2 }), c.deps);
  assert.equal((await listEdits(key(c), c.base)).length, 1);

  let scans = 0;
  const blocked = join(c.base, 'blocked');
  writeFileSync(blocked, 'a file');
  const deps: Partial<HookDeps> = {
    ...c.deps,
    base: blocked,
    runSigmaBatch: async () => {
      scans++;
      return { status: 'ok', issues: [] };
    },
  };
  const out = await handle(stop(c.root), deps);
  const error = entries(c.log()).find((e) => e.level === 'ERROR' && e.msg.includes('Stop not scanned'));
  assert.ok(error, c.log());
  const code = /\((\w+)\)/.exec(error.msg)![1]!;
  assert.deepEqual(out, { systemMessage: stopNotScanned(blocked, code) });
  assert.equal(scans, 0);
  const ended = entries(c.log())
    .map((e) => e.msg)
    .filter((m) => m.startsWith('turn 1 ended'));
  assert.equal(ended.length, 1);
  assert.match(ended[0]!, /scanned=0 /);
});

const optionFor = (envName: string) => optionVar(PLUGIN_OPTIONS.find((o) => o.env === envName)!.key);
const SERVER_OPTION = optionFor('POLARIS_SERVER_URL');
const TOKEN_OPTION = optionFor('POLARIS_ACCESS_TOKEN');

test('applyPluginOptions: a plugin option sets its POLARIS_* name, replacing a shell value', () => {
  const env: Env = {
    POLARIS_SERVER_URL: 'https://shell.example',
    POLARIS_ACCESS_TOKEN: 'shell-token',
    [SERVER_OPTION]: ' https://plugin.example ',
    [TOKEN_OPTION]: ' plugin-token ',
  };
  applyPluginOptions(env);
  assert.equal(env.POLARIS_SERVER_URL, 'https://plugin.example');
  assert.equal(env.POLARIS_ACCESS_TOKEN, 'plugin-token');
});

test('applyPluginOptions: an unset, blank or unfilled option leaves POLARIS_* unset even when the shell set it', () => {
  for (const value of [undefined, '', '   ', `\${user_config.polaris_server_url}`]) {
    const env: Env = { POLARIS_SERVER_URL: 'https://shell.example', POLARIS_ACCESS_TOKEN: 'shell-token' };
    if (value !== undefined) {
      env[SERVER_OPTION] = value;
      env[TOKEN_OPTION] = value;
    }
    applyPluginOptions(env);
    assert.ok(!('POLARIS_SERVER_URL' in env), `server with option ${JSON.stringify(value)}`);
    assert.ok(!('POLARIS_ACCESS_TOKEN' in env), `token with option ${JSON.stringify(value)}`);
  }
});

test('applyPluginOptions: the option names are removed whether or not they held a value', () => {
  for (const value of ['filled', '  ']) {
    const env: Env = { [SERVER_OPTION]: value, [TOKEN_OPTION]: value, PATH: '/bin', BLACKDUCK_HOME: '/home' };
    applyPluginOptions(env);
    assert.ok(!(SERVER_OPTION in env) && !(TOKEN_OPTION in env), `option names with ${JSON.stringify(value)}`);
    assert.equal(env.PATH, '/bin');
    assert.equal(env.BLACKDUCK_HOME, '/home');
  }
});

test('applyPluginOptions renames every userConfig key declared in plugin.json', () => {
  const { userConfig } = JSON.parse(
    readFileSync(new URL('../../plugins/blackduck/.claude-plugin/plugin.json', import.meta.url), 'utf8'),
  ) as { userConfig: Record<string, unknown> };
  for (const key of Object.keys(userConfig)) {
    const option = optionVar(key);
    const env: Env = { [option]: 'v' };
    applyPluginOptions(env);
    assert.ok(!(option in env), `${option} is still set`);
    assert.deepEqual(Object.values(env), ['v'], `${option} was not renamed to another name`);
  }
});

test('redact still removes a shell secret that applyPluginOptions dropped', () => {
  const shell = 'SHELLTOK-7d1e9b';
  const plugin = 'PLUGINTOK-42c8a0';
  const env: Env = { POLARIS_ACCESS_TOKEN: shell };
  assert.equal(redact(`x ${shell}`, env), 'x <redacted:POLARIS_ACCESS_TOKEN>');
  applyPluginOptions(env);
  assert.ok(!('POLARIS_ACCESS_TOKEN' in env));
  assert.equal(redact(`x ${shell}`, env), 'x <redacted:POLARIS_ACCESS_TOKEN>');

  const both: Env = { POLARIS_ACCESS_TOKEN: shell, [TOKEN_OPTION]: plugin };
  applyPluginOptions(both);
  assert.equal(
    redact(`a ${shell} b ${plugin}`, both),
    'a <redacted:POLARIS_ACCESS_TOKEN> b <redacted:POLARIS_ACCESS_TOKEN>',
  );
});
