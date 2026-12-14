import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { handle } from '../../plugins/blackduck/scripts/sast-hook.mts';
import {
  bashDir,
  listEdits as listRecords,
  listManifests,
  scopeKey,
  takeBashPre,
} from '../../plugins/blackduck/scripts/lib/state.mts';
import { logEnv } from './helpers/log-env.mts';

// Records without their base version, which most tests here do not compare.
const listEdits = async (key: string, base: string) =>
  (await listRecords(key, base)).map(({ base: _, ...rest }) => rest);
import type { HookInput } from '../../plugins/blackduck/scripts/lib/claude-code.mts';
import type { HookDeps, Issue, ScanResult } from '../../plugins/blackduck/scripts/lib/types.mts';

const SESSION = 'S1';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

const issue = (over: Partial<Issue> = {}): Issue => ({
  id: 'os_cmd_injection_core_javascript',
  fingerprint: 'fp1',
  title: 'OS Command Injection',
  severity: 'critical',
  cwe: ['78'],
  file: '',
  startLine: 2,
  endLine: 2,
  message: 'Tainted data reaches an OS command.',
  remediation: 'Sanitize the input.',
  ...over,
});

const lines = (n: number) => Array.from({ length: n }, (_, i) => `line${i + 1}\n`).join('');

type Ctx = {
  root: string;
  base: string;
  deps: Partial<HookDeps>;
  scans: string[];
  setResult: (r: ScanResult) => void;
  withLog: () => { deps: Partial<HookDeps>; outcomes: () => Array<{ outcome: string; file: string }> };
};

// A throwaway folder (a git repository unless `repo` is false) holding a committed app.js, plus a stubbed Sigma.
function setup({ repo = true }: { repo?: boolean } = {}): Ctx {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'bd-bash-ws-')));
  const base = mkdtempSync(join(tmpdir(), 'bd-bash-state-'));
  writeFileSync(join(root, 'app.js'), lines(4));
  if (repo) {
    git(root, 'init', '-q');
    git(root, 'config', 'user.name', 'Test');
    git(root, 'config', 'user.email', 'test@example.com');
    git(root, 'config', 'commit.gpgsign', 'false');
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'init');
  }
  const scans: string[] = [];
  let result: ScanResult = { status: 'ok', issues: [] };
  const deps: Partial<HookDeps> = {
    base,
    env: logEnv().env,
    runSigmaBatch: async (paths) => {
      scans.push(...paths);
      if (result.status !== 'ok') return result;
      return { status: 'ok', issues: result.issues.map((i) => (i.file ? i : { ...i, file: paths[0]! })) };
    },
  };
  const withLog = () => {
    const path = join(mkdtempSync(join(tmpdir(), 'bd-bash-out-')), 'out.jsonl');
    return {
      deps: { ...deps, env: { ...deps.env, BLACKDUCK_SAST_OUTCOMES_FILE: path } },
      outcomes: () =>
        existsSync(path)
          ? readFileSync(path, 'utf8')
              .trim()
              .split('\n')
              .map((l) => JSON.parse(l))
          : [],
    };
  };
  return { root, base, deps, scans, setResult: (r) => (result = r), withLog };
}

const event = (name: string, cwd: string, toolUseId: string, tool = 'Bash'): HookInput => ({
  hook_event_name: name,
  cwd,
  session_id: SESSION,
  tool_name: tool,
  tool_use_id: toolUseId,
  tool_input: { command: 'sh -c ...' } as HookInput['tool_input'],
});

const pre = (cwd: string, id = 'T1') => event('PreToolUse', cwd, id);
const post = (cwd: string, id = 'T1') => event('PostToolUse', cwd, id);
const failed = (cwd: string, id = 'T1') => event('PostToolUseFailure', cwd, id);
const stop = (cwd: string): HookInput => ({ hook_event_name: 'Stop', cwd, session_id: SESSION });

const edit = (cwd: string, file: string, newString: string): HookInput => ({
  hook_event_name: 'PostToolUse',
  cwd,
  session_id: SESSION,
  tool_name: 'Edit',
  tool_input: { file_path: file, new_string: newString },
});

const key = (cwd: string) => scopeKey(cwd, SESSION);
const ranges = (c: Ctx, file: string) =>
  listEdits(key(c.root), c.base).then((all) => all.find((e) => e.file === file)?.ranges);

test('a code change made through Bash is recorded and blocks the stop', async () => {
  const c = setup();
  const file = join(c.root, 'app.js');
  await handle(pre(c.root), c.deps);
  writeFileSync(file, 'line1\nchanged\nline3\nline4\n');
  assert.deepEqual(await handle(post(c.root), c.deps), {});
  assert.deepEqual(await listEdits(key(c.root), c.base), [{ file, ranges: [{ start: 2, end: 2 }] }]);

  c.setResult({ status: 'ok', issues: [issue({ startLine: 2, endLine: 2 })] });
  const out = await handle(stop(c.root), c.deps);
  assert.equal(out.decision, 'block');
  assert.match(out.reason!, /app\.js:2/);
});

test("a failed Bash command's change is still recorded", async () => {
  const c = setup();
  const file = join(c.root, 'app.js');
  await handle(pre(c.root), c.deps);
  writeFileSync(file, 'line1\nchanged\nline3\nline4\n');
  await handle(failed(c.root), c.deps);
  assert.deepEqual(await ranges(c, file), [{ start: 2, end: 2 }]);
});

test('PostToolUseFailure without a Pre records nothing', async () => {
  const c = setup();
  writeFileSync(join(c.root, 'app.js'), 'line1\nchanged\nline3\nline4\n');
  assert.deepEqual(await handle(failed(c.root), c.deps), {});
  assert.deepEqual(await listEdits(key(c.root), c.base), []);
});

test('PostToolUseFailure for a tool other than Bash is ignored', async () => {
  const c = setup();
  assert.deepEqual(await handle(event('PostToolUseFailure', c.root, 'T1', 'Edit'), c.deps), {});
  assert.deepEqual(await listEdits(key(c.root), c.base), []);
});

test('a file changed by Edit and by Bash is scanned once', async () => {
  const c = setup();
  const file = join(c.root, 'app.js');
  writeFileSync(file, 'edited\nline2\nline3\nline4\n');
  await handle(edit(c.root, file, 'edited'), c.deps);
  git(c.root, 'add', '-A');
  git(c.root, 'commit', '-q', '-m', 'edited');

  await handle(pre(c.root), c.deps);
  writeFileSync(file, 'edited\nline2\nline3\nbash\n');
  await handle(post(c.root), c.deps);
  assert.deepEqual(await ranges(c, file), [
    { start: 1, end: 1 },
    { start: 4, end: 4 },
  ]);

  await handle(stop(c.root), c.deps);
  assert.deepEqual(c.scans, [file]);
});

test('dependency files changed by Bash are taken from the diff, within the folder', async () => {
  const c = setup();
  const a = join(c.root, 'svc', 'a');
  const b = join(c.root, 'svc', 'b');
  mkdirSync(a, { recursive: true });
  mkdirSync(b, { recursive: true });
  for (const dir of [a, b]) writeFileSync(join(dir, 'package.json'), '{}');
  writeFileSync(join(a, 'setup.py'), 'print(1)\n');
  git(c.root, 'add', '-A');
  git(c.root, 'commit', '-q', '-m', 'svc');

  await handle(pre(a), c.deps);
  const saved = await takeBashPre(bashDir(SESSION, 'T1', c.base));
  assert.equal(typeof saved?.tree, 'string');
  assert.equal(saved?.manifests, undefined, 'no manifest snapshot in a git workspace');

  writeFileSync(join(a, 'package.json'), '{"a":1}');
  writeFileSync(join(b, 'package.json'), '{"b":1}');
  writeFileSync(join(a, 'setup.py'), 'print(2)\n');
  await handle(post(a), c.deps);

  assert.deepEqual(await listManifests(key(a), c.base), [join(a, 'package.json'), join(a, 'setup.py')]);
  assert.deepEqual(await listEdits(key(a), c.base), []);
  const out = await handle(stop(a), c.deps);
  assert.match(out.systemMessage!, /package\.json/);
  assert.doesNotMatch(out.systemMessage!, /svc\/b|\.\.\/b/);
});

test('outside git, Bash changes only dependency files and Edit is unchanged', async () => {
  const c = setup({ repo: false });
  const file = join(c.root, 'app.js');
  const stderr: string[] = [];
  const write = process.stderr.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    await handle(pre(c.root), c.deps);
    writeFileSync(file, 'line1\nchanged\nline3\nline4\n');
    writeFileSync(join(c.root, 'package.json'), '{}');
    assert.deepEqual(await handle(post(c.root), c.deps), {});
    assert.deepEqual(await listEdits(key(c.root), c.base), []);
    assert.deepEqual(await listManifests(key(c.root), c.base), [join(c.root, 'package.json')]);

    await handle(edit(c.root, file, 'changed'), c.deps);
    assert.deepEqual(await ranges(c, file), [{ start: 2, end: 2 }]);
  } finally {
    process.stderr.write = write;
  }
  assert.deepEqual(stderr, []);
});

test('a cd inside the command keeps the before-state', async () => {
  const c = setup();
  const file = join(c.root, 'app.js');
  const sub = join(c.root, 'sub');
  mkdirSync(sub);
  await handle(pre(c.root), c.deps);
  writeFileSync(file, 'line1\nchanged\nline3\nline4\n');
  await handle(post(sub), c.deps);
  assert.deepEqual(await ranges(c, file), [{ start: 2, end: 2 }]);
  // The Stop arrives with the moved cwd and still finds the change.
  c.setResult({ status: 'ok', issues: [issue({ startLine: 2, endLine: 2 })] });
  const out = await handle(stop(sub), { ...c.deps, env: { ...c.deps.env, CLAUDE_PROJECT_DIR: c.root } });
  assert.equal(out.decision, 'block');
});

test('a cd keeps the workspace and the Stop finds the change', async () => {
  const c = setup();
  const env = { ...c.deps.env, CLAUDE_PROJECT_DIR: c.root };
  const deps = { ...c.deps, env };
  const sub = join(c.root, 'sub');
  const lib = join(c.root, 'lib');
  mkdirSync(sub);
  mkdirSync(lib);
  writeFileSync(join(sub, 'a.js'), lines(4));
  writeFileSync(join(lib, 'b.js'), lines(4));
  git(c.root, 'add', '-A');
  git(c.root, 'commit', '-q', '-m', 'dirs');

  await handle(pre(c.root), deps);
  writeFileSync(join(sub, 'a.js'), 'line1\nchanged\nline3\nline4\n');
  await handle(post(sub), deps);
  c.setResult({ status: 'ok', issues: [issue({ startLine: 2, endLine: 2 })] });
  assert.equal((await handle(stop(sub), deps)).decision, 'block');

  c.setResult({ status: 'ok', issues: [] });
  await handle(stop(sub), deps);
  await handle(pre(sub, 'T2'), deps);
  writeFileSync(join(lib, 'b.js'), 'line1\nline2\nchanged\nline4\n');
  await handle(post(sub, 'T2'), deps);
  assert.deepEqual(await ranges(c, join(lib, 'b.js')), [{ start: 3, end: 3 }]);

  // Without the variable, the key falls back to cwd.
  const d = setup();
  await handle(pre(join(d.root)), d.deps);
  writeFileSync(join(d.root, 'app.js'), 'line1\nchanged\nline3\nline4\n');
  await handle(post(d.root), d.deps);
  assert.equal((await listEdits(key(d.root), d.base)).length, 1);
});

test('overlapping Bash windows shift once', async () => {
  const c = setup();
  const file = join(c.root, 'app.js');
  writeFileSync(file, lines(10));
  git(c.root, 'commit', '-qam', 'ten');
  const tenEdited = lines(10).replace('line5\n', 'edited5\n');
  writeFileSync(file, tenEdited);
  const patch = [
    {
      oldStart: 2,
      oldLines: 7,
      newStart: 2,
      newLines: 7,
      lines: [' line2', ' line3', ' line4', '-line5', '+edited5', ' line6', ' line7', ' line8'],
    },
  ];
  await handle(
    { ...edit(c.root, file, 'edited5'), tool_response: { structuredPatch: patch, originalFile: lines(10) } },
    c.deps,
  );
  assert.deepEqual(await ranges(c, file), [{ start: 5, end: 5 }]);

  await handle(pre(c.root, 'A'), c.deps);
  await handle(pre(c.root, 'B'), c.deps);
  writeFileSync(file, `n1\nn2\nn3\n${tenEdited}`);
  await handle(post(c.root, 'B'), c.deps);
  await handle(post(c.root, 'A'), c.deps);
  assert.deepEqual(await ranges(c, file), [
    { start: 1, end: 3 },
    { start: 8, end: 8 },
  ]);
});

test('an Edit inside an open Bash window shifts once', async () => {
  const c = setup();
  const file = join(c.root, 'app.js');
  await handle(pre(c.root), c.deps);
  const original = lines(4);
  writeFileSync(file, `n1\nn2\n${original}`);
  const patch = [
    { oldStart: 1, oldLines: 3, newStart: 1, newLines: 5, lines: ['+n1', '+n2', ' line1', ' line2', ' line3'] },
  ];
  await handle(
    { ...edit(c.root, file, 'n1\nn2'), tool_response: { structuredPatch: patch, originalFile: original } },
    c.deps,
  );
  await handle(post(c.root), c.deps);
  assert.deepEqual(await ranges(c, file), [{ start: 1, end: 2 }]);
});

test('in-repo git failures are reported at Stop', async () => {
  const c = setup();
  const index = join(c.root, '.git', 'index');
  const good = readFileSync(index);
  writeFileSync(index, 'junk bytes, not an index');
  try {
    await handle(pre(c.root), c.deps);
  } finally {
    writeFileSync(index, good);
  }
  writeFileSync(join(c.root, 'app.js'), 'line1\nchanged\nline3\nline4\n');
  await handle(post(c.root), c.deps);
  assert.match((await handle(stop(c.root), c.deps)).systemMessage ?? '', /git snapshot failed/);
  assert.doesNotMatch((await handle(stop(c.root), c.deps)).systemMessage ?? '', /git snapshot failed/, 'reported once');

  // A diff-tree failure: the window's before-tree is replaced by an id that does not exist.
  const d = setup();
  await handle(pre(d.root), d.deps);
  const dir = bashDir(SESSION, 'T1', d.base);
  const saved = JSON.parse(readFileSync(join(dir, 'pre.json'), 'utf8'));
  writeFileSync(join(dir, 'pre.json'), JSON.stringify({ ...saved, tree: '0123456789abcdef0123456789abcdef01234567' }));
  writeFileSync(join(d.root, 'app.js'), 'line1\nchanged\nline3\nline4\n');
  await handle(post(d.root), d.deps);
  assert.match((await handle(stop(d.root), d.deps)).systemMessage ?? '', /git snapshot failed/);

  const n = setup({ repo: false });
  const stderr: string[] = [];
  const write = process.stderr.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    await handle(pre(n.root), n.deps);
    writeFileSync(join(n.root, 'app.js'), 'line1\nchanged\nline3\nline4\n');
    await handle(post(n.root), n.deps);
    assert.doesNotMatch((await handle(stop(n.root), n.deps)).systemMessage ?? '', /git snapshot failed/);
  } finally {
    process.stderr.write = write;
  }
  assert.deepEqual(stderr, []);
});

test('a rename moves the record and its tracked issue', async () => {
  const c = setup();
  const log = c.withLog();
  const a = join(c.root, 'app.js');
  const b = join(c.root, 'moved.js');
  await handle(edit(c.root, a, 'line2'), log.deps);
  c.setResult({ status: 'ok', issues: [issue({ startLine: 2, endLine: 2 })] });
  assert.equal((await handle(stop(c.root), log.deps)).decision, 'block');

  await handle(pre(c.root), log.deps);
  git(c.root, 'mv', 'app.js', 'moved.js');
  await handle(post(c.root), log.deps);
  assert.deepEqual(await listEdits(key(c.root), c.base), [{ file: b, ranges: [{ start: 2, end: 2 }] }]);

  c.setResult({ status: 'ok', issues: [] });
  await handle(stop(c.root), log.deps);
  assert.deepEqual(
    log.outcomes().map((o) => [o.outcome, o.file]),
    [['fixed', 'moved.js']],
  );
});

test('a pure rename of an unrecorded file records nothing', async () => {
  const c = setup();
  await handle(pre(c.root), c.deps);
  renameSync(join(c.root, 'app.js'), join(c.root, 'other.js'));
  await handle(post(c.root), c.deps);
  assert.deepEqual(await listEdits(key(c.root), c.base), []);
});

test('the per-command folder is removed after the command', async () => {
  const c = setup();
  const dir = bashDir(SESSION, 'T1', c.base);
  await handle(pre(c.root), c.deps);
  assert.ok(existsSync(dir));
  await handle(post(c.root), c.deps);
  assert.ok(!existsSync(dir), 'removed after success');

  await handle(pre(c.root, 'T2'), c.deps);
  assert.ok(existsSync(bashDir(SESSION, 'T2', c.base)));
  await handle(failed(c.root, 'T2'), c.deps);
  assert.ok(!existsSync(bashDir(SESSION, 'T2', c.base)), 'removed after failure');
});

test('hooks.json registers Bash before, after and on failure only', async () => {
  const pluginRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'plugins', 'blackduck');
  const { hooks }: { hooks: Record<string, Array<{ matcher?: string }>> } = JSON.parse(
    readFileSync(join(pluginRoot, 'hooks', 'hooks.json'), 'utf8'),
  );
  assert.deepEqual(
    hooks.PreToolUse!.map((e) => e.matcher),
    ['Bash'],
  );
  assert.deepEqual(
    hooks.PostToolUse!.map((e) => e.matcher),
    ['Edit|Write|Bash'],
  );
  assert.deepEqual(
    hooks.PostToolUseFailure!.map((e) => e.matcher),
    ['Bash'],
  );
  const matchers = Object.values(hooks)
    .flat()
    .map((e) => e.matcher ?? '');
  assert.ok(!matchers.some((m) => /MultiEdit|NotebookEdit/.test(m)));

  const c = setup();
  for (const tool of ['MultiEdit', 'NotebookEdit']) {
    const input: HookInput = { ...edit(c.root, join(c.root, 'app.js'), 'line2'), tool_name: tool };
    assert.deepEqual(await handle(input, c.deps), {});
  }
  assert.deepEqual(await listEdits(key(c.root), c.base), []);
});

test('a file deleted through Bash is dropped without a missing note', async () => {
  const c = setup();
  const log = c.withLog();
  const file = join(c.root, 'app.js');
  await handle(edit(c.root, file, 'line2'), log.deps);
  c.setResult({ status: 'ok', issues: [issue({ startLine: 2, endLine: 2 })] });
  assert.equal((await handle(stop(c.root), log.deps)).decision, 'block');

  await handle(pre(c.root), log.deps);
  rmSync(file);
  await handle(post(c.root), log.deps);
  assert.deepEqual(await listEdits(key(c.root), c.base), []);
  const out = await handle(stop(c.root), log.deps);
  assert.doesNotMatch(out.systemMessage ?? '', /did not analyse/);
  assert.deepEqual(
    log.outcomes().map((o) => o.outcome),
    ['unverified'],
  );
});

test('a file deleted without the Bash path seeing it is still reported missing', async () => {
  const c = setup();
  const file = join(c.root, 'app.js');
  await handle(edit(c.root, file, 'line2'), c.deps);
  rmSync(file);
  const out = await handle(stop(c.root), c.deps);
  assert.match(out.systemMessage!, /did not analyse 1 edited file/);
  assert.match(out.systemMessage!, /missing/);
});

test('a Bash insertion above an earlier Edit shifts its range', async () => {
  const c = setup();
  const file = join(c.root, 'app.js');
  await handle(
    {
      ...edit(c.root, file, 'line4'),
      tool_response: {
        structuredPatch: [
          {
            oldStart: 1,
            oldLines: 4,
            newStart: 1,
            newLines: 4,
            lines: [' line1', ' line2', ' line3', '-old', '+line4'],
          },
        ],
      },
    },
    c.deps,
  );
  assert.deepEqual(await ranges(c, file), [{ start: 4, end: 4 }]);

  await handle(pre(c.root), c.deps);
  writeFileSync(file, 'new1\nnew2\nnew3\nline1\nline2\nline3\nline4\n');
  await handle(post(c.root), c.deps);
  assert.deepEqual(await ranges(c, file), [
    { start: 1, end: 3 },
    { start: 7, end: 7 },
  ]);
});
