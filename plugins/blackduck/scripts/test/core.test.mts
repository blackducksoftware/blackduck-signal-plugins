import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beginWindow, decide, endWindow, openWorkspace, recordContentChange, type Workspace } from '../lib/core.mts';
import { listEdits, recordEdit, storeDir } from '../lib/state.mts';
import { logEnv } from './helpers/log-env.mts';
import type { Issue, ScanResult } from '../lib/types.mts';

const scripts = join(dirname(fileURLToPath(import.meta.url)), '..');

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

const lines = (n: number) => Array.from({ length: n }, (_, i) => `line${i + 1}\n`).join('');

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

function repo(content = lines(10)): { root: string; base: string; file: string; ws: Workspace } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'bd-core-ws-')));
  const base = mkdtempSync(join(tmpdir(), 'bd-core-state-'));
  const file = join(root, 'app.js');
  writeFileSync(file, content);
  git(root, 'init', '-q');
  git(root, 'config', 'user.name', 'Test');
  git(root, 'config', 'user.email', 'test@example.com');
  git(root, 'config', 'commit.gpgsign', 'false');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'init');
  return { root, base, file, ws: openWorkspace(root, 'S1', { base, env: logEnv().env }) };
}

const sigma = (found: (path: string) => number[]) => ({
  now: Date.now,
  runSigmaBatch: async (paths: string[]): Promise<ScanResult> => ({
    status: 'ok',
    issues: paths.flatMap((p) => found(p).map((l) => ({ ...issue(l), file: p }))),
  }),
});

const rangesOf = async (ws: Workspace, file: string) => (await listEdits(ws.key, ws.base)).find((e) => e.file === file)?.ranges;

const CORE = [
  'lib/core.mts', 'lib/git-snapshot.mts', 'lib/ranges.mts', 'lib/state.mts', 'lib/tracking.mts', 'lib/lock.mts',
  'lib/scannable.mts', 'lib/manifests.mts', 'lib/manifest-snapshot.mts', 'lib/types.mts',
];
const HOST_NAMES =
  /tool_name|tool_input|tool_response|structuredPatch|tool_use_id|session_id|hook_event_name|originalFile|CLAUDE_PROJECT_DIR|PatchHunk|HookInput|BLACKDUCK_SAST_DISABLE_GIT_SCAN/;

test('the core names no host payload field', () => {
  for (const rel of CORE) {
    const text = readFileSync(join(scripts, rel), 'utf8');
    const hit = text.match(HOST_NAMES);
    assert.equal(hit, null, `${rel} names ${hit?.[0]}`);
  }
});

test('the core alone records two windows and decides', async () => {
  const { root, file, ws } = repo();
  assert.ok(!Object.keys(ws.env).some((k) => k.startsWith('CLAUDE_')));
  await beginWindow(ws, 'w1');
  writeFileSync(file, lines(10).replace('line5\n', 'edited5\n'));
  await endWindow(ws, 'w1');
  await beginWindow(ws, 'w2');
  writeFileSync(file, `a\nb\nc\n${readFileSync(file, 'utf8')}`);
  await endWindow(ws, 'w2');
  assert.deepEqual(await rangesOf(ws, file), [{ start: 1, end: 3 }, { start: 8, end: 8 }]);

  const blocked = await decide(ws, sigma(() => [8]), root);
  assert.ok('decision' in blocked && blocked.decision === 'block');
  assert.match(blocked.reason, /app\.js:8/);

  const allowed = await decide(ws, sigma(() => [5]), root);
  assert.ok('notes' in allowed);
});

test('an unreadable base blob gives a whole-file range', async () => {
  const { file, ws } = repo();
  await recordEdit(ws.key, file, [{ start: 2, end: 2 }], ws.base, '0123456789abcdef0123456789abcdef01234567');
  await beginWindow(ws, 'w1');
  writeFileSync(file, lines(10).replace('line7\n', 'edited7\n'));
  await endWindow(ws, 'w1');
  assert.deepEqual(await rangesOf(ws, file), [{ start: 1, end: Number.MAX_SAFE_INTEGER }]);
});

test('a record written during the scan survives an allowing Stop', async () => {
  const { root, file, ws } = repo();
  const other = join(root, 'b.js');
  writeFileSync(other, lines(4));
  const before = lines(10);
  writeFileSync(file, before.replace('line2\n', 'edited2\n'));
  await recordContentChange(ws, file, before, readFileSync(file, 'utf8'));

  // The scan records b.js while it runs and finds nothing: a.js goes, b.js stays.
  let midScan = async () => {
    writeFileSync(other, lines(4).replace('line3\n', 'edited3\n'));
    await recordContentChange(ws, other, lines(4), readFileSync(other, 'utf8'));
  };
  const allowed = await decide(ws, { now: Date.now, runSigmaBatch: async () => (await midScan(), { status: 'ok', issues: [] }) }, root);
  assert.ok('notes' in allowed);
  assert.equal(await rangesOf(ws, file), undefined);
  assert.deepEqual(await rangesOf(ws, other), [{ start: 3, end: 3 }]);

  const blocked = await decide(ws, sigma((p) => (p === other ? [3] : [])), root);
  assert.ok('decision' in blocked);

  // A record rewritten mid-scan is not the one that was listed, so it is kept.
  const { root: root2, file: file2, ws: ws2 } = repo();
  writeFileSync(file2, before.replace('line2\n', 'edited2\n'));
  await recordContentChange(ws2, file2, before, readFileSync(file2, 'utf8'));
  midScan = async () => {
    const was = readFileSync(file2, 'utf8');
    writeFileSync(file2, was.replace('line6\n', 'edited6\n'));
    await recordContentChange(ws2, file2, was, readFileSync(file2, 'utf8'));
  };
  await decide(ws2, { now: Date.now, runSigmaBatch: async () => (await midScan(), { status: 'ok', issues: [] }) }, root2);
  assert.deepEqual(await rangesOf(ws2, file2), [{ start: 2, end: 2 }, { start: 6, end: 6 }]);
  assert.ok(storeDir(ws2.key, ws2.base));
});

// ---- coverage from Sigma's console ----
import type { Coverage } from '../lib/types.mts';

/** A workspace (no git) with `names` recorded as fully edited, and a Sigma stub reporting `coverage`. */
async function covered(names: string[], found: (path: string) => number[], coverage: (paths: string[]) => Partial<Coverage>) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'bd-cov-ws-')));
  const base = mkdtempSync(join(tmpdir(), 'bd-cov-state-'));
  const ws = openWorkspace(root, 'S1', { base, env: logEnv().env, git: false });
  const files = names.map((n) => join(root, n));
  for (const f of files) {
    writeFileSync(f, lines(4));
    await recordEdit(ws.key, f, [{ start: 1, end: 4 }], base);
  }
  let calls = 0;
  const deps = {
    now: Date.now,
    runSigmaBatch: async (paths: string[]): Promise<ScanResult> => {
      calls += 1;
      return {
        status: 'ok',
        issues: paths.flatMap((p) => found(p).map((l) => ({ ...issue(l), file: p }))),
        coverage: { requested: paths.length, identified: paths.length, missing: [], unsafe: [], ...coverage(paths) },
      };
    },
  };
  return { root, ws, files, deps, calls: () => calls };
}

const noteOf = (d: Awaited<ReturnType<typeof decide>>) => ('notes' in d ? d.notes.join('\n') : d.reason);

test('core: coverage marks missing and unconfirmed files as not analysed', async () => {
  // Sigma warned c.js is missing and counted 1 of the 2 others: b.js, with no finding, is unconfirmed.
  const c = await covered(['a.js', 'b.js', 'c.js'], (p) => (p.endsWith('a.js') ? [2] : []), (paths) => ({
    missing: paths.filter((p) => p.endsWith('c.js')),
    identified: 1,
  }));
  const first = await decide(c.ws, c.deps, c.root);
  assert.ok('decision' in first && first.decision === 'block');
  assert.match(first.reason, /a\.js:2/);
  assert.match(first.reason, /c\.js \(Sigma did not scan it\)/);
  assert.match(first.reason, /b\.js \(Sigma's file count does not confirm it was scanned\)/);
  const marked = await listEdits(c.ws.key, c.ws.base);
  assert.equal(marked.find((e) => e.file === c.files[1])?.warned, 'coverage unconfirmed');
  assert.equal(marked.find((e) => e.file === c.files[2])?.warned, 'not scanned');

  // Next Stop: the two warned files are not reported again.
  const second = await decide(c.ws, c.deps, c.root);
  assert.doesNotMatch(noteOf(second), /did not scan it|does not confirm/);
});

test('core: a full count confirms clean files', async () => {
  const c = await covered(['a.js', 'b.js', 'c.js'], () => [], () => ({ identified: 3 }));
  const out = await decide(c.ws, c.deps, c.root);
  assert.deepEqual('notes' in out ? out.notes : out, []);
  assert.deepEqual(await listEdits(c.ws.key, c.ws.base), [], 'records removed as for any clean scan');
});

test('core: a count above the request adds the extra-files note', async () => {
  const c = await covered(['a.js', 'b.js', 'c.js'], () => [], () => ({ identified: 7 }));
  const out = await decide(c.ws, c.deps, c.root);
  assert.deepEqual('notes' in out ? out.notes : out, ['Black Duck Sigma analysed 7 files for 3 requested.']);
});

test('core: the no-Sigma note names where the hook looked, what failed and how to install', async () => {
  const c = await covered(['a.js'], () => [], () => ({}));
  const deps = {
    now: Date.now,
    runSigmaBatch: async (): Promise<ScanResult> => ({
      status: 'no_sigma',
      missing: ['/h/.blackduck/mcp/bridge/.bridge-version', '/h/.blackduck/mcp/innerloop/workflows/sigma-execution'],
      failures: ['Black Duck MCP Bridge CLI not found'],
    }),
  };
  const out = await decide(c.ws, deps, c.root);
  assert.ok('notes' in out);
  const text = out.notes.join('\n');
  assert.match(text, /Black Duck Sigma is not available, so edited code was not scanned\./);
  assert.match(text, /Looked in: \/h\/\.blackduck\/mcp\/bridge\/\.bridge-version, \/h\/\.blackduck\/mcp\/innerloop\/workflows\/sigma-execution\./);
  assert.match(text, /Failed: Black Duck MCP Bridge CLI not found\./);
  assert.match(text, /run scan once in this workspace/);
  assert.doesNotMatch(text, /\/scan/);
  assert.match(text, /set BLACKDUCK_SIGMA_PATH to the binary/);
  assert.match(text, /a\.js \(Sigma not available\)/);
});

test('core: an unsafe path is reported, not passed as clean', async () => {
  const c = await covered(['a.js', 'b.js'], () => [], (paths) => ({ requested: 1, identified: 1, unsafe: paths.filter((p) => p.endsWith('b.js')) }));
  const out = await decide(c.ws, c.deps, c.root);
  assert.match(noteOf(out), /b\.js \(path contains a character the scan cannot pass\)/);
  assert.doesNotMatch(noteOf(out), /a\.js/);
});
