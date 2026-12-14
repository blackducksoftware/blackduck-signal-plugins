import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { parseResult } from '../../plugins/blackduck/scripts/lib/sigma.mts';

const fixtureText = (name: string) =>
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'fixtures', name), 'utf8');
const fixture = (name: string) => JSON.parse(fixtureText(name));

test('parseResult returns no issues for a clean result', () => {
  assert.deepEqual(parseResult(fixture('clean.json')), []);
});

test('parseResult normalizes an issue with a taint trace', () => {
  const [issue] = parseResult(fixture('multi.json'));
  assert.deepEqual(issue, {
    id: 'os_cmd_injection_core_javascript',
    fingerprint: '61a56aab140d6088eba43e8cf55c7747',
    title: 'OS Command Injection',
    severity: 'critical',
    cwe: ['78'],
    file: '/work/app/server.js',
    startLine: 38,
    endLine: 43,
    message:
      'The software constructs all or part of an OS command using externally-influenced input from an upstream component, but it does not neutralize or incorrectly neutralizes special elements that could modify the intended OS command when it is sent to a downstream component.',
    remediation:
      'Ensure that external-influenced data cannot modify the intent of the OS command. Sanitize the data before using it inside a sensitive function call. If possible, use a safer library or API call instead.',
  });
});

test('parseResult accepts issues that have no events field', () => {
  const issues = parseResult(fixture('multi.json'));
  const info = issues.find((i) => i.id === 'cors_configured_globally_express_cors');
  assert.equal(info!.severity, 'info');
  assert.equal(info!.startLine, 17);
  assert.equal(info!.endLine, 17);
});

test('parseResult keeps two issues that share the same range', () => {
  const dupes = parseResult(fixture('multi.json')).filter((i) => i.id === 'sensitive_data_leak_core_javascript');
  assert.equal(dupes.length, 2);
  assert.deepEqual(
    dupes.map((i) => [i.startLine, i.endLine]),
    [
      [69, 76],
      [69, 76],
    ],
  );
});

test('parseResult gives every issue a distinct fingerprint, including same-range duplicates', () => {
  const fps = parseResult(fixture('multi.json')).map((i) => i.fingerprint);
  assert.ok(fps.every((f) => typeof f === 'string' && f.length > 0));
  assert.equal(new Set(fps).size, fps.length);
});

test('parseResult throws a clear error when the result has no issues list', () => {
  assert.throws(() => parseResult({ revision: '1.4.0' }), /unexpected sigma output/i);
});

// ---- parseConsole ----
import { parseConsole, runSigmaBatch, unsafePath } from '../../plugins/blackduck/scripts/lib/sigma.mts';

test('sigma: parseConsole reads missing paths and the Identified total from real captures', () => {
  assert.deepEqual(parseConsole(fixtureText('sigma-stdout-missing.txt')), {
    missing: ['/work/src/gone.js'],
    identified: 1,
  });
  // The issue table that follows the Identified one is not summed.
  assert.deepEqual(parseConsole(fixtureText('sigma-stdout-findings.txt')), { missing: [], identified: 2 });
  assert.deepEqual(parseConsole(fixtureText('sigma-stdout-clean.txt')), { missing: [], identified: 2 });
  assert.deepEqual(parseConsole(fixtureText('sigma-stdout-none.txt')), {
    missing: ['/work/src/gone.js'],
    identified: null,
  });
  assert.deepEqual(parseConsole('No files were scanned\n'), { missing: [], identified: null });
  // Bridge's own log echoes the console with a prefix on each line.
  const echoed = fixtureText('sigma-stdout-clean.txt')
    .split('\n')
    .map((l) => `2026-11-18 14:59:07.4970 MST [Sigma Execution] INFO: ${l}`)
    .join('\n');
  assert.equal(parseConsole(echoed).identified, null, 'the saved console file, not the prefixed Bridge log, is parsed');
});

// ---- runSigmaBatch through sigma-execution ----
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { recordKey, recordPath, scanLinkPath } from '../../plugins/blackduck/scripts/lib/sigma-install.mts';
import { readCalls, scanFixture } from './fake-bridge.mts';
import { captureLogger } from './helpers/capture-logger.mts';
import { logEnv } from './helpers/log-env.mts';
import { createLogger } from '../../plugins/blackduck/scripts/lib/log.mts';
import type { Env } from '../../plugins/blackduck/scripts/lib/types.mts';

const RESULT = fixtureText('multi.json');
const input = (calls: string) => JSON.parse(readCalls(calls)[0].input).data;

test('sigma: runSigmaBatch builds the sigma-execution input with quoted paths and no project key', async () => {
  const fx = scanFixture({ result: RESULT, console: fixtureText('sigma-stdout-clean.txt') });
  const env = { ...fx.env, POLARIS_ACCESS_TOKEN: 'tok-SECRET', BRIDGE_polaris_accessToken: 'tok-SECRET' };
  const res = await runSigmaBatch(['/work/a.js', '/work/b c.js'], { env, workspaceRoot: '/work' });
  assert.equal(res.status, 'ok');
  assert.equal(res.issues.length, 4);
  const [call] = readCalls(fx.bridge.calls);
  assert.equal(call.argv[call.argv.indexOf('--stage') + 1], 'sigma-execution@0.0.13');
  const data = input(fx.bridge.calls);
  assert.deepEqual(Object.keys(data), ['sigma']);
  assert.equal(data.sigma.args, '--make-paths-absolute "/work/a.js" "/work/b c.js"');
  assert.equal(data.sigma.execution.path, fx.sigma);
  assert.equal(data.sigma.result.format, 'json');
  assert.equal(call.token, null);
  assert.equal(call.polarisToken, null);
  assert.ok(!call.input.includes('tok-SECRET'));
  assert.deepEqual(res.coverage, { requested: 2, identified: 2, missing: [], unsafe: [] });
});

test('sigma: runSigmaBatch makes no call for an empty list', async () => {
  const fx = scanFixture({ result: RESULT });
  const res = await runSigmaBatch([], { env: fx.env });
  assert.deepEqual(res, {
    status: 'ok',
    issues: [],
    coverage: { requested: 0, identified: 0, missing: [], unsafe: [] },
  });
  assert.equal(readCalls(fx.bridge.calls).length, 0);
});

test('sigma: unsafePath refuses a double quote everywhere and a backslash off Windows', () => {
  for (const platform of ['linux', 'darwin']) {
    assert.equal(unsafePath('/w/q"uote.js', platform), true, platform);
    assert.equal(unsafePath('/w/back\\slash.js', platform), true, platform);
  }
  assert.equal(unsafePath('C:\\w\\q"uote.js', 'win32'), true);
  assert.equal(unsafePath('C:\\w\\a.js', 'win32'), false);
  assert.equal(unsafePath('\\\\srv\\share\\a.js', 'win32'), false);
  for (const platform of ['linux', 'darwin', 'win32']) {
    for (const path of [
      `/w/\${x}.js`,
      '/w/new\nline.js',
      '/w/cr\ra.js',
      '/w/$HOME/a.js',
      '/w/%USERPROFILE%/a.js',
      "/w/a&b;c'd`e/f.js",
    ]) {
      assert.equal(unsafePath(path, platform), false, `${platform} ${JSON.stringify(path)}`);
    }
  }
});

test('sigma: runSigmaBatch keeps out only the paths Bridge would break', async () => {
  const fx = scanFixture({ result: fixtureText('clean.json'), console: fixtureText('sigma-stdout-missing.txt') });
  const unsafe = ['/work/q"uote.js', '/work/back\\slash.js'];
  const passed = ['/work/ok.js', `/work/\${x}.js`, '/work/new\nline.js'];
  const res = await runSigmaBatch(['/work/ok.js', unsafe[0], unsafe[1], passed[1], passed[2]], {
    env: fx.env,
    platform: 'linux',
  });
  assert.equal(res.status, 'ok');
  assert.equal(input(fx.bridge.calls).sigma.args, `--make-paths-absolute ${passed.map((p) => `"${p}"`).join(' ')}`);
  assert.deepEqual(res.coverage?.unsafe, unsafe);
  assert.equal(res.coverage?.requested, 3);

  const none = scanFixture({ result: RESULT });
  const onlyUnsafe = await runSigmaBatch(unsafe, { env: none.env, platform: 'linux' });
  assert.equal(onlyUnsafe.status, 'ok');
  assert.deepEqual(onlyUnsafe.coverage?.unsafe, unsafe);
  assert.equal(readCalls(none.bridge.calls).length, 0, 'no call when every path is unsafe');
});

test('sigma: on Windows, runSigmaBatch passes backslash paths to Bridge', async () => {
  const fx = scanFixture({ result: fixtureText('clean.json'), console: fixtureText('sigma-stdout-clean.txt') });
  const res = await runSigmaBatch(['C:\\w\\a.js', 'C:\\w\\b c.js', 'C:\\w\\q"uote.js'], {
    env: fx.env,
    platform: 'win32',
  });
  assert.equal(res.status, 'ok');
  assert.equal(input(fx.bridge.calls).sigma.args, '--make-paths-absolute "C:\\w\\a.js" "C:\\w\\b c.js"');
  assert.deepEqual(res.coverage?.unsafe, ['C:\\w\\q"uote.js']);
  assert.equal(res.coverage?.requested, 2);
});

test('sigma: on Windows, the paths Sigma reports map back to the given paths', async () => {
  const sigmaPaths = [
    '\\\\?\\C:\\w\\a.js',
    'c:/w/b.js',
    'C:\\W\\C.JS',
    '\\\\?\\UNC\\srv\\share\\d.js',
    'C:\\w\\other.js',
  ];
  const template = fixture('multi.json');
  template.issues.issues = sigmaPaths.map((filepath, n) => ({
    ...template.issues.issues[0],
    filepath,
    fingerprint: `f${n}`,
  }));
  // The line is the form MISSING_LINE reads; Sigma's wording on Windows has not been observed.
  const consoleText = `[2026-11-18 21:59:07 (ThreadId(001)|RayonId(None))] WARNING: No such file or directory (os error 2): \\\\?\\C:\\w\\gone.js\n`;
  const given = ['C:\\w\\a.js', 'C:\\w\\b.js', 'C:\\w\\c.js', 'C:\\w\\gone.js', '\\\\srv\\share\\d.js'];

  const win = scanFixture({ result: JSON.stringify(template), console: consoleText });
  const res = await runSigmaBatch(given, { env: win.env, platform: 'win32' });
  assert.equal(res.status, 'ok');
  assert.deepEqual(
    res.issues.map((i) => i.file),
    ['C:\\w\\a.js', 'C:\\w\\b.js', 'C:\\w\\c.js', '\\\\srv\\share\\d.js', 'C:\\w\\other.js'],
  );
  assert.deepEqual(res.coverage?.missing, ['C:\\w\\gone.js']);

  const linux = scanFixture({ result: JSON.stringify(template), console: consoleText });
  const asWritten = await runSigmaBatch(['C:/w/a.js', 'C:/w/gone.js'], { env: linux.env, platform: 'linux' });
  assert.equal(asWritten.status, 'ok');
  assert.deepEqual(
    asWritten.issues.map((i) => i.file),
    sigmaPaths,
  );
  assert.deepEqual(asWritten.coverage?.missing, ['\\\\?\\C:\\w\\gone.js']);
});

// The shapes below were observed with Bridge's sigma-execution 0.0.13: a Sigma killed by a signal is
// reported as exit code -1, any other failure as its own code; Bridge itself exits 2 in both cases.
const failed = (exitCode?: number) => JSON.stringify({ data: { sigma: exitCode === undefined ? {} : { exitCode } } });

test('sigma: runSigmaBatch maps Bridge results to scan statuses', async () => {
  const noSigma = scanFixture();
  const gone = join(noSigma.home, 'nope', 'sigma');
  const res1 = await runSigmaBatch(['/work/a.js'], { env: { ...noSigma.env, BLACKDUCK_SIGMA_PATH: gone } });
  assert.deepEqual(res1, {
    status: 'no_sigma',
    missing: [gone],
    failures: ['BLACKDUCK_SIGMA_PATH does not name a file'],
  });
  assert.equal(readCalls(noSigma.bridge.calls).length, 0);

  const noWorkflow = scanFixture({ workflow: false });
  const res2 = await runSigmaBatch(['/work/a.js'], { env: noWorkflow.env });
  assert.equal(res2.status, 'no_sigma');
  assert.ok(
    res2.status === 'no_sigma' &&
      res2.missing.some((m) => m.endsWith(join('innerloop', 'workflows', 'sigma-execution'))),
  );
  assert.ok(
    res2.status === 'no_sigma' &&
      res2.failures.includes('sigma-execution workflow not installed by the Black Duck MCP'),
  );
  assert.equal(readCalls(noWorkflow.bridge.calls).length, 0);

  const old = scanFixture({ workflow: false });
  const oldDir = join(old.home, 'mcp', 'innerloop', 'workflows', 'sigma-execution', 'versions', '0.0.12');
  mkdirSync(oldDir, { recursive: true });
  writeFileSync(join(oldDir, 'workflow.json'), '{}');
  const res2b = await runSigmaBatch(['/work/a.js'], { env: old.env });
  assert.equal(res2b.status, 'no_sigma');
  assert.ok(
    res2b.status === 'no_sigma' &&
      res2b.failures.includes('sigma-execution 0.0.12 is too old: the hook needs 0.0.13 or later'),
  );
  assert.ok(
    res2b.status === 'no_sigma' && res2b.missing.some((m) => m.endsWith(join('sigma-execution', 'versions', '0.0.12'))),
  );
  assert.equal(readCalls(old.bridge.calls).length, 0);

  const slow = scanFixture({ sleepMs: 5_000 });
  assert.equal((await runSigmaBatch(['/work/a.js'], { env: slow.env, timeoutMs: 300 })).status, 'timeout');

  const noResult = scanFixture();
  const res4 = await runSigmaBatch(['/work/a.js'], { env: noResult.env });
  assert.equal(res4.status, 'error');
  assert.match(res4.status === 'error' ? res4.detail! : '', /no output file/);

  const stack = "thread 'σ-0000' (8225308) has overflowed its stack\nfatal runtime error: stack overflow, aborting\n";
  const signal = scanFixture({ code: 2, out: failed(-1), console: '', consoleErr: stack });
  const res5 = await runSigmaBatch(['/work/a.js'], { env: signal.env });
  assert.equal(res5.status, 'crash');
  assert.match(res5.status === 'crash' ? res5.detail! : '', /stack overflow/);
  const abort = scanFixture({ code: 2, out: failed(134) });
  assert.equal((await runSigmaBatch(['/work/a.js'], { env: abort.env })).status, 'crash');

  const plain = scanFixture({ code: 2, out: failed(3), consoleErr: 'boom\n', console: '' });
  const res6 = await runSigmaBatch(['/work/a.js'], { env: plain.env });
  assert.equal(res6.status, 'error');
  assert.match(res6.status === 'error' ? res6.detail! : '', /Sigma exit 3.*boom/s);
  const wrote = scanFixture({ code: 2, out: failed(134), result: '{}' });
  assert.equal(
    (await runSigmaBatch(['/work/a.js'], { env: wrote.env })).status,
    'error',
    'a result file means Sigma did not crash',
  );

  const enoent = scanFixture({
    code: 2,
    out: failed(),
    stdout: 'ERROR: Adapter failed: error running command: fork/exec /x/sigma: no such file or directory\n',
  });
  assert.deepEqual(await runSigmaBatch(['/work/a.js'], { env: enoent.env }), { status: 'not_found' });

  // No override and nothing recorded: not installed, with no sigma-execution call.
  const bare = scanFixture();
  const env = { BLACKDUCK_HOME: bare.home, POLARIS_SERVER_URL: 'https://polaris.example', POLARIS_ACCESS_TOKEN: 'tok' };
  const wf = join(bare.home, 'mcp', 'innerloop', 'workflows', 'polaris-install-tools', 'versions', '0.0.22');
  mkdirSync(wf, { recursive: true });
  writeFileSync(join(wf, 'workflow.json'), '{}');
  assert.deepEqual(await runSigmaBatch(['/work/a.js'], { env, workspaceRoot: bare.home }), { status: 'not_installed' });
  assert.equal(readCalls(bare.bridge.calls).length, 0);
});

test('sigma: runSigmaBatch carries the fallback warning and removes its temporary folders', async () => {
  const fx = scanFixture({ result: RESULT, console: fixtureText('sigma-stdout-findings.txt') });
  const override = await runSigmaBatch(['/work/a.js'], { env: fx.env });
  assert.equal(override.status === 'ok' && override.warning, undefined, 'no warning for an override Sigma');

  // A recorded Sigma whose last install failed: resolveSigma falls back to it.
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'bd-scan-ws-')));
  const env = { BLACKDUCK_HOME: fx.home, POLARIS_SERVER_URL: 'https://polaris.example' };
  const linkFile = await scanLinkPath(env, root);
  mkdirSync(dirname(linkFile), { recursive: true });
  writeFileSync(linkFile, JSON.stringify({ applicationName: 'app', projectName: 'proj', username: 'jdoe' }));
  const key = recordKey(env.POLARIS_SERVER_URL, {
    applicationName: 'app',
    projectName: 'proj',
    branchName: 'bdagent_jdoe',
  });
  mkdirSync(dirname(recordPath(env)), { recursive: true });
  writeFileSync(
    recordPath(env),
    JSON.stringify({ [key]: { path: fx.sigma, version: '2026.9.1', failed: { at: 'x', detail: 'offline' } } }),
  );
  const res = await runSigmaBatch(['/work/a.js'], { env, workspaceRoot: root });
  assert.equal(res.status, 'ok');
  assert.equal(
    res.status === 'ok' && res.warning,
    'Black Duck: the Sigma version could not be confirmed with Polaris (offline); scanned with the last installed Sigma 2026.9.1.',
  );

  // Per call, not a tmpdir listing: other test files run alongside and create their own folders.
  for (const call of readCalls(fx.bridge.calls)) {
    assert.ok(!existsSync(dirname(JSON.parse(call.input).data.sigma.result.filePath)), 'result folder removed');
    assert.ok(!existsSync(dirname(call.home)), 'Bridge home removed');
  }
});

// ---- Sigma still installing, or not installed ----
import { defaultKey } from '../../plugins/blackduck/scripts/lib/sigma-install.mts';

const URL = 'https://polaris.example';

/** A fixture with no override: Sigma is resolved from the install record, so the install workflow must exist. */
function installFixture(opts: Parameters<typeof scanFixture>[0] = {}) {
  const fx = scanFixture(opts);
  const wf = join(fx.home, 'mcp', 'innerloop', 'workflows', 'polaris-install-tools', 'versions', '0.0.22');
  mkdirSync(wf, { recursive: true });
  writeFileSync(join(wf, 'workflow.json'), '{}');
  const env = { BLACKDUCK_HOME: fx.home, POLARIS_SERVER_URL: URL, POLARIS_ACCESS_TOKEN: 'tok' };
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'bd-scan-ws-')));
  const hook = join(fx.home, 'hook');
  const marker = join(hook, `sigma-install-${defaultKey(URL)}.pending`);
  const record = () => {
    mkdirSync(hook, { recursive: true });
    writeFileSync(
      recordPath(env),
      JSON.stringify({ [defaultKey(URL)]: { path: fx.sigma, version: '2026.9.1', default: true } }),
    );
  };
  const running = () => {
    mkdirSync(hook, { recursive: true });
    writeFileSync(marker, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
  };
  return { ...fx, env, root, marker, record, running };
}

test('sigma: runSigmaBatch maps a pending Sigma and takes the wait out of the scan timeout', async () => {
  const none = installFixture();
  const notInstalled = await runSigmaBatch(['/work/a.js'], {
    env: none.env,
    workspaceRoot: none.root,
    installWaitMs: 5_000,
  });
  assert.deepEqual(notInstalled, { status: 'not_installed' });

  const slow = installFixture({ result: RESULT, console: fixtureText('sigma-stdout-clean.txt') });
  slow.running();
  const started = Date.now();
  const installing = await runSigmaBatch(['/work/a.js'], {
    env: slow.env,
    workspaceRoot: slow.root,
    installWaitMs: 300,
  });
  assert.deepEqual(installing, { status: 'installing' });
  assert.ok(Date.now() - started < 1_500);
  assert.equal(readCalls(slow.bridge.calls).length, 0, 'no sigma-execution call');

  const fast = installFixture({ result: RESULT, console: fixtureText('sigma-stdout-clean.txt') });
  fast.running();
  setTimeout(() => {
    fast.record();
    rmSync(fast.marker, { force: true });
  }, 300);
  const logger = captureLogger();
  const res = await runSigmaBatch(['/work/a.js'], {
    env: fast.env,
    workspaceRoot: fast.root,
    installWaitMs: 1_000,
    timeoutMs: 10_000,
    log: logger,
  });
  assert.equal(res.status, 'ok');
  const timeout = Number(logger.text().match(/requested 1 timeout (\d+)/)?.[1]);
  assert.ok(timeout <= 9_800 && timeout >= 9_000, `timeout ${timeout} is timeoutMs minus the wait`);
});

// ---- the scan summary and the log levels ----

/** A logger that writes to a fresh log home, so a test reads back what a hook would have written. */
const fileLogger = (level: string, extra: Env = {}) => {
  const logs = logEnv({ BLACKDUCK_HOOK_LOG_LEVEL: level, ...extra });
  return { logger: createLogger(logs.env, { kind: 'none' }), logs };
};
const message = (line: string) => line.replace(/^\S+ \S+ \[\w+\] session=\S+ turn=\S+ agent=\S+ /, '');

test('sigma: each call writes one summary, and the full console and result at DEBUG', async () => {
  const token = 'tok-SECRET-456';
  const fx = scanFixture({ result: RESULT, console: fixtureText('sigma-stdout-findings.txt') });
  const info = fileLogger('info', { POLARIS_ACCESS_TOKEN: token });
  assert.equal((await runSigmaBatch(['/work/a.js'], { env: fx.env, log: info.logger })).status, 'ok');
  const lines = info.logs.lines();
  const summary = lines.filter((l) => message(l).startsWith('Sigma scan: '));
  assert.equal(summary.length, 1);
  assert.equal(lines.length, 1, 'nothing but the summary at INFO');
  assert.match(summary[0]!, /\[INFO\] /);
  assert.match(
    message(summary[0]!),
    new RegExp(
      `^Sigma scan: sigma=${fx.sigma.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} source=override given=1 scanned=2 findings=4 exit=0/0 status=ok in \\d+ ms$`,
    ),
  );

  const debug = fileLogger('debug', { POLARIS_ACCESS_TOKEN: token });
  await runSigmaBatch(['/work/a.js'], { env: fx.env, log: debug.logger });
  const text = debug.logs.read();
  const kept = new Set(debug.logs.lines().map(message));
  const console = fixtureText('sigma-stdout-findings.txt').split('\n');
  for (const row of console.filter((l) => l.startsWith('│')))
    assert.ok(kept.has(row), `console row on its own prefixed line: ${row}`);
  for (const row of RESULT.trimEnd().split('\n')) assert.ok(kept.has(row), `result line in full: ${row}`);
  assert.ok(!text.includes(token));
});

test('sigma: failed scans are WARN or ERROR with the status, and the detail stays at DEBUG', async () => {
  const levelOf = (lines: string[]) =>
    lines.find((l) => message(l).startsWith('Sigma scan: '))?.match(/\[(\w+)\]/)?.[1];
  const stack = "thread 'σ-0000' has overflowed its stack\nfatal runtime error: stack overflow, aborting\n";
  const cases: Array<[string, ReturnType<typeof scanFixture>, 'WARN' | 'ERROR', string, { timeoutMs?: number }?]> = [
    ['crash', scanFixture({ code: 2, out: failed(-1), console: '', consoleErr: stack }), 'WARN', 'status=crash'],
    ['timeout', scanFixture({ sleepMs: 5_000 }), 'WARN', 'status=timeout', { timeoutMs: 300 }],
    [
      'error',
      scanFixture({ code: 2, out: failed(3), console: '', consoleErr: 'boom SEEDSTDERR\n' }),
      'WARN',
      'status=error',
    ],
    [
      'not found',
      scanFixture({
        code: 2,
        out: failed(),
        stdout: 'ERROR: Adapter failed: error running command: fork/exec /x/sigma: no such file or directory\n',
      }),
      'ERROR',
      'status=not_found',
    ],
    ['no bridge workflow', scanFixture({ workflow: false }), 'ERROR', 'Sigma scan: not run, status=no_sigma'],
  ];
  for (const [name, fx, level, wording, opts] of cases) {
    const { logger, logs } = fileLogger('debug');
    await runSigmaBatch(['/work/a.js'], { env: fx.env, log: logger, ...opts });
    const lines = logs.lines();
    assert.equal(levelOf(lines), level, name);
    assert.ok(
      lines.some((l) => l.includes(wording)),
      `${name}: ${wording}`,
    );
    const errors = logs.read(undefined, 'hook-error.log');
    assert.equal(errors.includes(wording), level === 'ERROR', `${name}: hook-error.log`);
  }

  // A cached sigma-execution below the minimum: one ERROR naming it, no scan summary, and no Bridge call.
  const old = scanFixture({ workflow: false });
  const oldDir = join(old.home, 'mcp', 'innerloop', 'workflows', 'sigma-execution', 'versions', '0.0.12');
  mkdirSync(oldDir, { recursive: true });
  writeFileSync(join(oldDir, 'workflow.json'), '{}');
  const oldLog = captureLogger();
  assert.equal((await runSigmaBatch(['/work/a.js'], { env: old.env, log: oldLog })).status, 'no_sigma');
  assert.deepEqual(oldLog.messages('ERROR'), [
    'Sigma scan: not run, status=no_sigma (sigma-execution 0.0.12 is too old: the hook needs 0.0.13 or later)',
  ]);
  assert.ok(!oldLog.messages().some((m) => m.startsWith('Sigma scan: sigma=')));
  assert.equal(readCalls(old.bridge.calls).length, 0);

  // Sigma's stderr is quoted only by the DEBUG console entry, never by an INFO, WARN or ERROR line.
  const err = scanFixture({ code: 2, out: failed(3), console: '', consoleErr: 'boom SEEDSTDERR\n' });
  const { logger, logs } = fileLogger('debug');
  await runSigmaBatch(['/work/a.js'], { env: err.env, log: logger });
  const lines = logs.lines();
  assert.ok(lines.some((l) => l.includes('[DEBUG]') && l.includes('SEEDSTDERR')));
  assert.ok(!lines.some((l) => /\[(INFO|WARN|ERROR)\]/.test(l) && l.includes('SEEDSTDERR')));
});
