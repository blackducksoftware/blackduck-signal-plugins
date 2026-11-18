import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beginWindow, decide, endWindow, openWorkspace, recordContentChange, type Workspace } from '../lib/core.mts';
import { listEdits, recordEdit, storeDir } from '../lib/state.mts';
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
  return { root, base, file, ws: openWorkspace(root, 'S1', { base, env: {} }) };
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
