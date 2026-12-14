import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  beginWindow,
  decide,
  endWindow,
  openWorkspace,
  recordContentChange,
  type Workspace,
} from '../../plugins/blackduck/scripts/lib/core.mts';
import { listEdits, recordEdit, stateRoot, storeDir } from '../../plugins/blackduck/scripts/lib/state.mts';
import { captureLogger } from './helpers/capture-logger.mts';
import { logEnv } from './helpers/log-env.mts';
import type { Issue, ScanResult } from '../../plugins/blackduck/scripts/lib/types.mts';

const scripts = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'plugins', 'blackduck', 'scripts');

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

const rangesOf = async (ws: Workspace, file: string) =>
  (await listEdits(ws.key, ws.base)).find((e) => e.file === file)?.ranges;

const CORE = [
  'lib/core.mts',
  'lib/git-snapshot.mts',
  'lib/ranges.mts',
  'lib/state.mts',
  'lib/tracking.mts',
  'lib/lock.mts',
  'lib/scannable.mts',
  'lib/manifests.mts',
  'lib/manifest-snapshot.mts',
  'lib/types.mts',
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
  assert.deepEqual(await rangesOf(ws, file), [
    { start: 1, end: 3 },
    { start: 8, end: 8 },
  ]);

  const blocked = await decide(
    ws,
    sigma(() => [8]),
    root,
  );
  assert.ok('decision' in blocked && blocked.decision === 'block');
  assert.match(blocked.reason, /app\.js:8/);

  const allowed = await decide(
    ws,
    sigma(() => [5]),
    root,
  );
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
  const allowed = await decide(
    ws,
    {
      now: Date.now,
      runSigmaBatch: async () => {
        await midScan();
        return { status: 'ok', issues: [] };
      },
    },
    root,
  );
  assert.ok('notes' in allowed);
  assert.equal(await rangesOf(ws, file), undefined);
  assert.deepEqual(await rangesOf(ws, other), [{ start: 3, end: 3 }]);

  const blocked = await decide(
    ws,
    sigma((p) => (p === other ? [3] : [])),
    root,
  );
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
  await decide(
    ws2,
    {
      now: Date.now,
      runSigmaBatch: async () => {
        await midScan();
        return { status: 'ok', issues: [] };
      },
    },
    root2,
  );
  assert.deepEqual(await rangesOf(ws2, file2), [
    { start: 2, end: 2 },
    { start: 6, end: 6 },
  ]);
  assert.ok(storeDir(ws2.key, ws2.base));
});

// ---- coverage from Sigma's console ----
import type { Coverage } from '../../plugins/blackduck/scripts/lib/types.mts';

/** A workspace (no git) with `names` recorded as fully edited, and a Sigma stub reporting `coverage`. */
async function covered(
  names: string[],
  found: (path: string) => number[],
  coverage: (paths: string[]) => Partial<Coverage>,
) {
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
  const c = await covered(
    ['a.js', 'b.js', 'c.js'],
    (p) => (p.endsWith('a.js') ? [2] : []),
    (paths) => ({
      missing: paths.filter((p) => p.endsWith('c.js')),
      identified: 1,
    }),
  );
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
  const c = await covered(
    ['a.js', 'b.js', 'c.js'],
    () => [],
    () => ({ identified: 3 }),
  );
  const out = await decide(c.ws, c.deps, c.root);
  assert.deepEqual('notes' in out ? out.notes : out, []);
  assert.deepEqual(await listEdits(c.ws.key, c.ws.base), [], 'records removed as for any clean scan');
});

test('core: a count above the request adds the extra-files note', async () => {
  const c = await covered(
    ['a.js', 'b.js', 'c.js'],
    () => [],
    () => ({ identified: 7 }),
  );
  const out = await decide(c.ws, c.deps, c.root);
  assert.deepEqual('notes' in out ? out.notes : out, ['Black Duck Sigma analysed 7 files for 3 requested.']);
});

test('core: the no-Sigma note names where the hook looked, what failed and how to install', async () => {
  const c = await covered(
    ['a.js'],
    () => [],
    () => ({}),
  );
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
  assert.match(
    text,
    /Looked in: \/h\/\.blackduck\/mcp\/bridge\/\.bridge-version, \/h\/\.blackduck\/mcp\/innerloop\/workflows\/sigma-execution\./,
  );
  assert.match(text, /Failed: Black Duck MCP Bridge CLI not found\./);
  assert.match(text, /run scan once in this workspace/);
  assert.doesNotMatch(text, /\/scan/);
  assert.match(text, /set BLACKDUCK_SIGMA_PATH to the binary/);
  assert.match(text, /a\.js \(Sigma not available\)/);
});

test('core: an unsafe path is reported, not passed as clean', async () => {
  const c = await covered(
    ['a.js', 'b.js'],
    () => [],
    (paths) => ({ requested: 1, identified: 1, unsafe: paths.filter((p) => p.endsWith('b.js')) }),
  );
  const out = await decide(c.ws, c.deps, c.root);
  assert.match(noteOf(out), /b\.js \(path contains a character the scan cannot pass\)/);
  assert.doesNotMatch(noteOf(out), /a\.js/);
});

// ---- log levels and the Stop result ----

/** A workspace of recorded files whose Sigma answer the test sets; entries go to a capturing logger. */
async function logged(names: string[], answer: (paths: string[]) => ScanResult, env: Record<string, string> = {}) {
  const c = await covered(
    names,
    () => [],
    () => ({}),
  );
  const logger = captureLogger();
  const ws = { ...c.ws, env: { ...c.ws.env, ...env }, logger };
  const deps = { now: Date.now, runSigmaBatch: async (paths: string[]): Promise<ScanResult> => answer(paths) };
  return { ...c, ws, logger, deps };
}

const stopLine = (logger: ReturnType<typeof captureLogger>) =>
  logger.messages('INFO').filter((m) => m.startsWith('Stop: '));

test('core: an uncovered file and an unrecorded issue are WARN', async () => {
  const gap = await logged(['a.js', 'b.js', 'c.js'], (paths) => ({
    status: 'ok',
    issues: [],
    coverage: { requested: paths.length, identified: 1, missing: paths.filter((p) => p.endsWith('c.js')), unsafe: [] },
  }));
  await decide(gap.ws, gap.deps, gap.root);
  assert.ok(
    gap.logger.entries.some(
      (e) => e.level === 'WARN' && e.msg === `${gap.files[2]} not analysed: Sigma did not scan it`,
    ),
  );
  assert.ok(
    gap.logger.entries.some(
      (e) =>
        e.level === 'WARN' &&
        e.msg === `${gap.files[1]} not analysed: Sigma's file count does not confirm it was scanned`,
    ),
  );

  const extra = await logged(['a.js', 'b.js'], (paths) => ({
    status: 'ok',
    issues: [],
    coverage: { requested: paths.length, identified: 3, missing: [], unsafe: [] },
  }));
  await decide(extra.ws, extra.deps, extra.root);
  assert.deepEqual(extra.logger.messages('WARN'), ['sigma analysed 3 files for 2 requested']);

  const stray = await logged(['a.js'], () => ({ status: 'ok', issues: [{ ...issue(2), file: '/elsewhere/x.js' }] }));
  await decide(stray.ws, stray.deps, stray.root);
  assert.ok(
    stray.logger.entries.some(
      (e) => e.level === 'WARN' && e.msg === 'sigma reported an issue for an unrecorded file: /elsewhere/x.js',
    ),
  );
});

test('core: a failed call is WARN with the label alone, and its detail is one DEBUG entry per call', async () => {
  const seed = 'SEEDDETAIL-42';
  const err = await logged(['a.js', 'b.js'], () => ({ status: 'error', detail: `exited 3: ${seed}` }));
  const note = await decide(err.ws, err.deps, err.root);
  assert.deepEqual(err.logger.messages('WARN').sort(), [
    `${err.files[0]} not analysed: Sigma error`,
    `${err.files[1]} not analysed: Sigma error`,
  ]);
  assert.deepEqual(
    err.logger.messages('DEBUG').filter((m) => m.startsWith('sigma error:')),
    [`sigma error: exited 3: ${seed}`],
    'once per call, not per file',
  );
  assert.match(
    noteOf(note),
    new RegExp(`Black Duck Sigma failed: exited 3: ${seed}`),
    'the note to Claude is unchanged',
  );
  assert.ok(!err.logger.entries.some((e) => e.level !== 'DEBUG' && e.msg.includes(seed)));

  // A crash on two files splits: each call that crashes writes its detail, and the file isolated last is not analysed.
  const crash = await logged(['a.js', 'b.js'], () => ({ status: 'crash', detail: `stack ${seed}` }));
  await decide(crash.ws, crash.deps, crash.root);
  assert.deepEqual(crash.logger.messages('WARN').sort(), [
    `${crash.files[0]} not analysed: Sigma crashed`,
    `${crash.files[1]} not analysed: Sigma crashed`,
  ]);
  assert.equal(
    crash.logger.messages('DEBUG').filter((m) => m === `sigma crash: stack ${seed}`).length,
    3,
    'the pair, then each file',
  );
  assert.ok(!crash.logger.entries.some((e) => e.level !== 'DEBUG' && e.msg.includes(seed)));
});

test('core: every Stop returns its numbers and writes one INFO result', async () => {
  // Nothing recorded.
  const none = await logged([], () => ({ status: 'ok', issues: [] }));
  const empty = await decide(none.ws, none.deps, none.root);
  assert.deepEqual(empty.summary, { scanned: 0, findings: 0, notAnalysed: 0, deferred: 0, capped: false });
  assert.deepEqual(stopLine(none.logger), [
    'Stop: decision=allow files=0 scanned=0 findings=0 not_analysed=0 deferred=0 round=1/3',
  ]);

  // Two files scanned, one with a finding: block, then allow after the fix.
  const two = await logged(['a.js', 'b.js'], (paths) => ({
    status: 'ok',
    issues: paths.slice(0, 1).map((p) => ({ ...issue(2), file: p })),
  }));
  const blocked = await decide(two.ws, two.deps, two.root);
  assert.deepEqual(blocked.summary, { scanned: 2, findings: 1, notAnalysed: 0, deferred: 0, capped: false });
  assert.deepEqual(stopLine(two.logger), [
    'Stop: decision=block files=2 scanned=2 findings=1 not_analysed=0 deferred=0 round=1/3',
  ]);

  // A file Sigma could not analyse counts as not analysed, and a file that waits for the install as deferred.
  const failed = await logged(['a.js'], () => ({ status: 'timeout' }));
  assert.deepEqual((await decide(failed.ws, failed.deps, failed.root)).summary, {
    scanned: 0,
    findings: 0,
    notAnalysed: 1,
    deferred: 0,
    capped: false,
  });
  assert.deepEqual(stopLine(failed.logger), [
    'Stop: decision=allow files=1 scanned=0 findings=0 not_analysed=1 deferred=0 round=1/3',
  ]);
  const waiting = await logged(['a.js', 'b.js'], () => ({ status: 'installing' }));
  assert.deepEqual((await decide(waiting.ws, waiting.deps, waiting.root)).summary, {
    scanned: 0,
    findings: 0,
    notAnalysed: 0,
    deferred: 2,
    capped: false,
  });
  assert.ok(
    waiting.logger.entries.some(
      (e) => e.level === 'INFO' && e.msg === `${waiting.files[0]} not analysed: Sigma still installing`,
    ),
  );
  assert.deepEqual(stopLine(waiting.logger), [
    'Stop: decision=allow files=2 scanned=0 findings=0 not_analysed=0 deferred=2 round=1/3',
  ]);
});

test('core: the Stop that reaches the round cap reports its numbers whether or not outcomes are tracked', async () => {
  const finding = (paths: string[]): ScanResult => ({
    status: 'ok',
    issues: paths.map((p) => ({ ...issue(2), file: p })),
  });
  const rounds = async (env: Record<string, string>) => {
    const c = await logged(['a.js', 'b.js'], finding, env);
    for (let i = 0; i < 3; i++) assert.ok('decision' in (await decide(c.ws, c.deps, c.root)));
    const capped = await decide(c.ws, c.deps, c.root);
    return { capped, lines: stopLine(c.logger) };
  };

  // No outcome feed: the cap allows with no scan, so nothing is scanned and no finding is known.
  const off = await rounds({});
  assert.deepEqual(off.capped.summary, { scanned: 0, findings: 0, notAnalysed: 0, deferred: 0, capped: true });
  assert.deepEqual(
    off.lines.slice(0, 3).map((l) => l.replace(/ files.*round=/, ' round=')),
    ['Stop: decision=block round=1/3', 'Stop: decision=block round=2/3', 'Stop: decision=block round=3/3'],
  );
  assert.equal(
    off.lines[3],
    'Stop: decision=allow files=2 scanned=0 findings=0 not_analysed=0 deferred=0 round=3/3 cap reached',
  );

  // With the feed the cap makes one last scan, so its files and findings are counted.
  const feed = join(mkdtempSync(join(tmpdir(), 'bd-core-feed-')), 'outcomes.jsonl');
  const on = await rounds({ BLACKDUCK_SAST_OUTCOMES_FILE: feed });
  assert.deepEqual(on.capped.summary, { scanned: 2, findings: 2, notAnalysed: 0, deferred: 0, capped: true });
  assert.equal(
    on.lines[3],
    'Stop: decision=allow files=2 scanned=2 findings=2 not_analysed=0 deferred=0 round=3/3 cap reached',
  );
});

test('openWorkspace defaults base to the state root', () => {
  const { env } = logEnv();
  assert.equal(openWorkspace('/w', 'S1', { env }).base, stateRoot(env));
  assert.equal(openWorkspace('/w', 'S1', { env, base: '/b' }).base, '/b');
});
