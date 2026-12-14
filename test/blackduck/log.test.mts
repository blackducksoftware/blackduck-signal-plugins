import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import {
  createLogger,
  formatEntry,
  logsRoot,
  minLevel,
  NO_PROJECT,
  redact,
  removeIdleSets,
  setDir,
  setName,
  settleLogs,
  type LogSet,
} from '../../plugins/blackduck/scripts/lib/log.mts';

const PREFIX = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \[(ERROR|WARN|INFO|DEBUG)\] session=\S+ turn=\S+ agent=\S+ /;
const logModule = new URL('../../plugins/blackduck/scripts/lib/log.mts', import.meta.url).href;
const PROJECT: LogSet = { kind: 'project', server: 'https://polaris.example.com', application: 'App', project: 'Proj' };
const NONE: LogSet = { kind: 'none' };

const home = () => mkdtempSync(join(tmpdir(), 'bd-log-'));
const envFor = (h: string, extra: Record<string, string> = {}) => ({ BLACKDUCK_HOME: h, ...extra });
const read = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8') : '');
const linesOf = (text: string) => text.split('\n').filter(Boolean);
const isRoot = process.getuid?.() === 0;

const rotatedLog = (base: string) => new RegExp(String.raw`^${base}\.\d{8}-\d{6}-\d{3}-\d+-[0-9a-f]{4}\.log$`);
const rotatedGz = (base: string) => new RegExp(String.raw`^${base}\.\d{8}-\d{6}-\d{3}-\d+-[0-9a-f]{4}\.log\.gz$`);

/** Rotated files, gunzipped or not yet compressed, in name order, then the live file: the target's whole history, oldest first. */
function history(dir: string, base: string): string {
  const rotated = readdirSync(dir)
    .filter((n) => rotatedLog(base).test(n) || rotatedGz(base).test(n))
    .sort();
  const text = (n: string) =>
    (n.endsWith('.gz') ? gunzipSync(readFileSync(join(dir, n))) : readFileSync(join(dir, n))).toString('utf8');
  return rotated.map(text).join('') + read(join(dir, `${base}.log`));
}

/** The `<stamp>` a file rotated at `ms` would carry. */
const stampAt = (ms: number) =>
  `${new Date(ms).toISOString().replace(/[-:]/g, '').replace('T', '-').replace('.', '-').replace('Z', '')}-1-abcd`;

test('log: log set folders sit under the Black Duck home and are named from server, application and project', () => {
  const named: LogSet = { kind: 'project', server: 'https://a.example', application: 'My App', project: 'a/b' };
  assert.equal(setDir({ BLACKDUCK_HOME: '/x' }, NONE), join('/x', 'hook', 'logs', 'no-project'));
  assert.equal(logsRoot({}), join(homedir(), '.blackduck', 'hook', 'logs'));
  assert.equal(logsRoot({ BLACKDUCK_HOME: '  ' }), join(homedir(), '.blackduck', 'hook', 'logs'));
  assert.match(setName(named), /^My_App--a_b--[0-9a-f]{16}$/);
  assert.equal(setName(named), setName({ ...named }));
  assert.notEqual(setName(named), setName({ ...named, server: 'https://b.example' }));
  const long = setName({ ...named, application: 'x'.repeat(60) });
  assert.equal(long.split('--')[0], 'x'.repeat(40));
  assert.equal(setName(NONE), NO_PROJECT);
  assert.notEqual(setName({ ...named, application: 'no', project: 'project' }), NO_PROJECT);
  assert.match(setName({ ...named, application: '', project: '' }), /^_--_--[0-9a-f]{16}$/);
});

test('log: every line carries the prefix, also for a message with line breaks', async () => {
  const h = home();
  const at = new Date(2026, 10, 24, 14, 3, 7);
  const log = createLogger(envFor(h), NONE, { session: 's1', turn: 2, agent: 'main' }, { now: () => at });
  await log.info('a\nb\r\nc');
  await log.with({ session: undefined, turn: undefined, agent: undefined }).info('bare');
  await log.with({ agent: 'my agent(a1)' }).info('spaced');
  const lines = linesOf(read(join(setDir(envFor(h), NONE), 'hook.log')));
  assert.deepEqual(lines, [
    '2026-11-24 14:03:07 [INFO] session=s1 turn=2 agent=main a',
    '2026-11-24 14:03:07 [INFO] session=s1 turn=2 agent=main b',
    '2026-11-24 14:03:07 [INFO] session=s1 turn=2 agent=main c',
    '2026-11-24 14:03:07 [INFO] session=- turn=- agent=- bare',
    '2026-11-24 14:03:07 [INFO] session=s1 turn=2 agent=my_agent(a1) spaced',
  ]);
  for (const line of lines) assert.match(line, PREFIX);
  // A lone carriage return is a line break too, so it cannot rewrite the start of a line on a terminal.
  const cr = home();
  await createLogger(envFor(cr), NONE, { session: 's1', turn: 2, agent: 'main' }, { now: () => at }).info('a\rb');
  assert.deepEqual(linesOf(read(join(setDir(envFor(cr), NONE), 'hook.log'))), [
    '2026-11-24 14:03:07 [INFO] session=s1 turn=2 agent=main a',
    '2026-11-24 14:03:07 [INFO] session=s1 turn=2 agent=main b',
  ]);
  assert.equal(
    formatEntry(at, 'WARN', {}, 'x\n'),
    '2026-11-24 14:03:07 [WARN] session=- turn=- agent=- x\n2026-11-24 14:03:07 [WARN] session=- turn=- agent=- \n',
  );
});

test('log: the minimum level comes from BLACKDUCK_HOOK_LOG_LEVEL and defaults to INFO', async () => {
  const cases: [Record<string, string>, string[]][] = [
    [{}, ['ERROR', 'WARN', 'INFO']],
    [{ BLACKDUCK_HOOK_LOG_LEVEL: 'debug' }, ['ERROR', 'WARN', 'INFO', 'DEBUG']],
    [{ BLACKDUCK_HOOK_LOG_LEVEL: ' DEBUG ' }, ['ERROR', 'WARN', 'INFO', 'DEBUG']],
    [{ BLACKDUCK_HOOK_LOG_LEVEL: 'error' }, ['ERROR']],
    [{ BLACKDUCK_HOOK_LOG_LEVEL: 'Warn' }, ['ERROR', 'WARN']],
    [{ BLACKDUCK_HOOK_LOG_LEVEL: 'verbose' }, ['ERROR', 'WARN', 'INFO']],
    [{ BLACKDUCK_HOOK_LOG_LEVEL: '' }, ['ERROR', 'WARN', 'INFO']],
  ];
  for (const [extra, expected] of cases) {
    const h = home();
    const env = envFor(h, extra);
    const log = createLogger(env, NONE);
    await log.error('e');
    await log.warn('w');
    await log.info('i');
    await log.debug('d');
    const written: (string | undefined)[] = linesOf(read(join(setDir(env, NONE), 'hook.log'))).map(
      (l) => /\[(\w+)\]/.exec(l)?.[1],
    );
    assert.deepEqual(written, expected, JSON.stringify(extra));
    for (const level of ['ERROR', 'WARN', 'INFO', 'DEBUG'] as const)
      assert.equal(log.enabled(level), expected.includes(level), `${JSON.stringify(extra)} ${level}`);
    assert.equal(minLevel(env), expected.at(-1));
  }
});

test('log: ERROR entries are also written to the error-only log', async () => {
  const h = home();
  const log = createLogger(envFor(h), PROJECT);
  await log.error('broke');
  await log.warn('degraded');
  await log.info('fine');
  const dir = setDir(envFor(h), PROJECT);
  const errors = linesOf(read(join(dir, 'hook-error.log')));
  assert.equal(errors.length, 1);
  assert.match(errors[0], /\[ERROR\] .* broke$/);
  assert.deepEqual(
    linesOf(read(join(dir, 'hook.log'))).map((l) => l.split(' ').at(-1)),
    ['broke', 'degraded', 'fine'],
  );
});

test("log: redact removes credentials, and raw DEBUG keeps only Sigma's text", async () => {
  const env = { POLARIS_ACCESS_TOKEN: 'tok-SECRET-789', GIT_AUTHOR_NAME: 'Visible Person', SHORT_TOKEN: 'abc' };
  const cases: [string, string][] = [
    ['token tok-SECRET-789 here', 'tok-SECRET-789'],
    ['https://h/x?Signature=SIG123abc&b=1', 'SIG123abc'],
    ['masked ****TAIL99', 'TAIL99'],
    ['git clone https://user:PASSW0RD@host/repo', 'PASSW0RD'],
    ['-H "Authorization: Bearer BEARER.tok_1"', 'BEARER.tok_1'],
    [
      'curl https://h/?access_token=AT1&refresh_token=RT1&Password=PW1&api-key=AK1&client_secret=CS1',
      'AT1|RT1|PW1|AK1|CS1',
    ],
    ['Api-Token: APITOK1 x-api-key:XAK1', 'APITOK1|XAK1'],
  ];
  for (const [input, secrets] of cases) {
    const out = redact(input, env);
    for (const secret of secrets.split('|')) assert.ok(!out.includes(secret), `${input} -> ${out}`);
  }
  assert.equal(redact('tok-SECRET-789', env), '<redacted:POLARIS_ACCESS_TOKEN>');
  assert.equal(redact('Visible Person abc', env), 'Visible Person abc');

  const h = home();
  const log = createLogger(envFor(h, { ...env, BLACKDUCK_HOOK_LOG_LEVEL: 'debug' }), NONE);
  for (const [input] of cases) await log.info(input);
  await log.debug('Signature=abc tok-SECRET-789', { raw: true });
  type Loose = (msg: string, opts: { raw: boolean }) => Promise<void>;
  await (log.info as Loose)('Signature=abc tok-SECRET-789', { raw: true });
  await (log.warn as Loose)('****masked', { raw: true });
  const lines = linesOf(read(join(setDir(envFor(h), NONE), 'hook.log')));
  const all = lines.join('\n');
  for (const [, secrets] of cases) for (const secret of secrets.split('|')) assert.ok(!all.includes(secret), secret);
  const debug = lines.filter((l) => l.includes('[DEBUG]'));
  assert.equal(debug.length, 1);
  assert.match(debug[0], /Signature=abc <redacted:POLARIS_ACCESS_TOKEN>$/);
  assert.match(
    lines.filter((l) => l.includes('[INFO]')).at(-1)!,
    /Signature=<redacted> <redacted:POLARIS_ACCESS_TOKEN>$/,
  );
  assert.match(lines.at(-1)!, /\[WARN\] .* \*\*\*\*$/);
});

test('log: the main and error logs rotate by size, compress and keep five', async () => {
  const h = home();
  const env = envFor(h);
  const at = new Date(2026, 0, 2, 3, 4, 5);
  const opts = { now: () => at, rotateBytes: 1024, settleMs: 0 };
  // INFO only into one set for the main log; ERROR only into another, whose error log then holds just those.
  const info = createLogger(env, PROJECT, { session: 's' }, opts);
  const error = createLogger(env, NONE, { session: 's' }, opts);
  const prefixBytes = Buffer.byteLength(formatEntry(at, 'ERROR', { session: 's' }, ''));
  const body = (i: number) => `${String(i).padStart(4, '0')}${'x'.repeat(100 - prefixBytes - 4)}`;
  for (let i = 0; i < 200; i++) {
    await info.info(body(i));
    await error.error(body(i));
  }
  await settleLogs();
  for (const [set, base] of [
    [PROJECT, 'hook'],
    [NONE, 'hook-error'],
  ] as const) {
    const dir = setDir(env, set);
    const names = readdirSync(dir);
    assert.deepEqual(
      names.filter((n) => /\.(lock|tmp|gzipping)$/.test(n)),
      [],
    );
    assert.ok(statSync(join(dir, `${base}.log`)).size <= 1024, base);
    const gz = names.filter((n) => n.startsWith(`${base}.`) && n.endsWith('.log.gz'));
    assert.equal(gz.length, 5, base);
    const tags = linesOf(history(dir, base)).map((l) => Number(l.split(' ').at(-1)!.slice(0, 4)));
    const last = tags.at(-1)!;
    assert.equal(last, 199);
    assert.deepEqual(
      tags,
      Array.from({ length: tags.length }, (_, k) => last - tags.length + 1 + k),
      base,
    );
  }

  // A rotated file is compressed only once its rotation and its last write have settled.
  const s = home();
  const sdir = setDir(envFor(s), NONE);
  const names = (re: RegExp) => readdirSync(sdir).filter((n) => re.test(n));
  const young = createLogger(envFor(s), NONE, {}, { rotateBytes: 500, settleMs: 60_000 });
  await young.info('a'.repeat(300));
  await young.info('b'.repeat(300));
  await settleLogs();
  assert.equal(names(rotatedLog('hook')).length, 1, 'rotated but not yet settled');
  assert.deepEqual(names(rotatedGz('hook')), []);
  await createLogger(envFor(s), NONE, {}, { rotateBytes: 500, settleMs: 0 }).info('c');
  await settleLogs();
  assert.deepEqual(names(rotatedLog('hook')), []);
  assert.equal(names(rotatedGz('hook')).length, 1, 'a later writer compresses it on its first write');
  assert.match(history(sdir, 'hook'), /a{300}\n.*b{300}\n.* c\n$/);

  // Both the stamp and the mtime must be old: an old mtime alone, or an old stamp alone, is not settled.
  const p = home();
  const pdir = setDir(envFor(p), NONE);
  mkdirSync(pdir, { recursive: true });
  const hour = 3600 * 1000;
  const oldMtime = join(pdir, `hook.${stampAt(Date.now())}.log`);
  const oldStamp = join(pdir, `hook.${stampAt(Date.now() - hour)}.log`);
  writeFileSync(oldMtime, 'old mtime\n');
  writeFileSync(oldStamp, 'old stamp\n');
  utimesSync(oldMtime, new Date(Date.now() - hour), new Date(Date.now() - hour));
  await createLogger(envFor(p), NONE, {}, { settleMs: 60_000 }).info('x');
  await settleLogs();
  assert.ok(existsSync(oldMtime) && existsSync(oldStamp), 'neither has settled');
  assert.deepEqual(
    readdirSync(pdir).filter((n) => n.endsWith('.gz')),
    [],
  );
  await createLogger(envFor(p), NONE, {}, { settleMs: 0 }).info('y');
  await settleLogs();
  assert.equal(readdirSync(pdir).filter((n) => rotatedGz('hook').test(n)).length, 2, 'both are compressible names');
});

test('log: an entry larger than the rotation size goes whole to a file of its own', async () => {
  const h = home();
  const env = envFor(h);
  const dir = setDir(env, NONE);
  mkdirSync(dir, { recursive: true });
  const existing = `${'y'.repeat(299)}\n`;
  writeFileSync(join(dir, 'hook.log'), existing);
  const log = createLogger(env, NONE, {}, { rotateBytes: 1024, settleMs: 0 });
  const big = Array.from({ length: 50 }, (_, i) => `row${i} ${'z'.repeat(100)}`).join('\n');
  await log.info(big);
  await settleLogs();
  assert.equal(read(join(dir, 'hook.log')), existing);
  const gz = readdirSync(dir).filter((n) => n.endsWith('.log.gz'));
  assert.equal(gz.length, 1);
  const text = gunzipSync(readFileSync(join(dir, gz[0]))).toString('utf8');
  assert.deepEqual(
    linesOf(text).map((l) => l.replace(PREFIX, '')),
    big.split('\n'),
  );
});

/** Runs a script in its own Node process, so a lock timeout there leaves this process's state alone; resolves its stdout. */
function runNode(script: string, args: string[]): Promise<string> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', script, ...args]);
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('exit', (code) => (code === 0 && !err ? done(out) : fail(new Error(`exit ${code}: ${err}`))));
  });
}

type RunOptions = { keep: number; lockWaitMs?: number; settleMs: number; paceMs?: number };

async function concurrentRun(opts: RunOptions): Promise<{ dir: string; text: string; gz: string[]; logs: string[] }> {
  const h = home();
  const script = join(h, 'writer.mts');
  writeFileSync(
    script,
    `import { setTimeout as sleep } from 'node:timers/promises';
import { createLogger } from ${JSON.stringify(logModule)};
const [home, id, opts] = process.argv.slice(2);
const { paceMs = 0, ...logOpts } = JSON.parse(opts);
const log = createLogger({ BLACKDUCK_HOME: home }, { kind: 'none' }, { session: id }, { rotateBytes: 16 * 1024, ...logOpts });
for (let n = 0; n < 400; n++) {
  log.info(\`\${id}-\${n} \${'q'.repeat(40)}\`);
  if (paceMs && n % 50 === 49) await sleep(paceMs);
}
`,
  );
  await Promise.all(Array.from({ length: 8 }, (_, i) => runNode(script, [h, `p${i}`, JSON.stringify(opts)])));
  const dir = setDir(envFor(h), NONE);
  const names = readdirSync(dir);
  return {
    dir,
    text: history(dir, 'hook'),
    gz: names.filter((n) => rotatedGz('hook').test(n)),
    logs: names.filter((n) => rotatedLog('hook').test(n)),
  };
}

function assertEveryTagOnce(text: string): void {
  const lines = linesOf(text);
  for (const line of lines) assert.match(line, new RegExp(PREFIX.source + String.raw`p\d-\d+ q{40}$`));
  const tags = lines.map((l) => l.split(' ').at(-2)!);
  assert.equal(new Set(tags).size, tags.length, 'no duplicates');
  assert.equal(tags.length, 8 * 400, 'none lost');
}

test('log: concurrent writers across rotations lose, split and merge nothing', async (t) => {
  // A short settle time, so files rotated during the run are compressed while the run goes on.
  const run = await concurrentRun({ keep: 1000, settleMs: 100 });
  assert.ok(run.gz.length > 0 && run.gz.length + run.logs.length > 1, 'rotation and compression happened');
  assertEveryTagOnce(run.text);
  const leftover = (n: string) => !(n === 'hook.log' || rotatedLog('hook').test(n) || rotatedGz('hook').test(n));
  assert.deepEqual(readdirSync(run.dir).filter(leftover), []);
  for (const n of run.gz) gunzipSync(readFileSync(join(run.dir, n)));

  const pruned = await concurrentRun({ keep: 5, settleMs: 100 });
  assert.ok(pruned.gz.length > 0 && pruned.gz.length <= 5, String(pruned.gz.length));
  for (const n of pruned.gz) gunzipSync(readFileSync(join(pruned.dir, n)));

  // A tiny wait ceiling: writers give up on the lock and append unlocked while others rotate and compress.
  // Paced so the run outlasts the settle time, or nothing would be compressed during it.
  const unlocked = await concurrentRun({ keep: 1000, lockWaitMs: 2, settleMs: 500, paceMs: 150 });
  assert.ok(unlocked.gz.length > 0, 'compression ran during the unlocked appends');
  assertEveryTagOnce(unlocked.text);
  assert.deepEqual(readdirSync(unlocked.dir).filter(leftover), []);
  for (const n of unlocked.gz) gunzipSync(readFileSync(join(unlocked.dir, n)));
  t.diagnostic(
    `rotated files: ${run.gz.length} gz + ${run.logs.length} pending; unlocked run ${unlocked.gz.length} gz + ${unlocked.logs.length} pending`,
  );
});

/** Runs `body` in a child process with `env`, `dir` (the no-project set, created), `hold(name)` and `keepFresh(paths)` in scope. */
async function lockCase(body: string): Promise<{ dir: string; out: string }> {
  const h = home();
  const script = join(h, 'case.mts');
  writeFileSync(
    script,
    `import { createLogger, setDir } from ${JSON.stringify(logModule)};
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const env = { BLACKDUCK_HOME: process.argv[2] };
const NONE = { kind: 'none' };
const dir = setDir(env, NONE);
mkdirSync(dir, { recursive: true });
const hold = (name) => { const p = join(dir, name); writeFileSync(p, ''); return p; };
const keepFresh = (paths) => setInterval(() => { for (const p of paths) utimesSync(p, new Date(), new Date()); }, 50);
${body}
`,
  );
  const out = await runNode(script, [h]);
  return { dir: setDir(envFor(h), NONE), out };
}

test('log: a held lock delays an entry by at most the wait ceiling, and a stale lock is taken over', async () => {
  const held = await lockCase(`
const timer = keepFresh([hold('hook.log.lock')]);
const started = Date.now();
await createLogger(env, NONE, {}, { lockWaitMs: 300, staleLockMs: 5000 }).info('held');
console.log(Date.now() - started);
clearInterval(timer);
`);
  const took = Number(held.out);
  assert.ok(took >= 290 && took < 1300, `${took} ms`);
  assert.match(read(join(held.dir, 'hook.log')), /held$/m);
  assert.ok(existsSync(join(held.dir, 'hook.log.lock')), "another writer's lock is left alone");

  // After the first timeout no entry waits again, on either file.
  const many = await lockCase(`
const timer = keepFresh([hold('hook.log.lock'), hold('hook-error.log.lock')]);
const log = createLogger(env, NONE, {}, { lockWaitMs: 300, staleLockMs: 5000 });
const started = Date.now();
for (let i = 0; i < 20; i++) await log.info('entry ' + i);
await log.error('failed');
console.log(Date.now() - started);
clearInterval(timer);
`);
  const total = Number(many.out);
  assert.ok(total >= 290 && total < 1300, `${total} ms for 21 entries`);
  const main = linesOf(read(join(many.dir, 'hook.log')));
  assert.deepEqual(
    main.map((l) => l.replace(PREFIX, '')),
    [...Array.from({ length: 20 }, (_, i) => `entry ${i}`), 'failed'],
  );
  assert.deepEqual(
    linesOf(read(join(many.dir, 'hook-error.log'))).map((l) => l.replace(PREFIX, '')),
    ['failed'],
  );

  const stale = await lockCase(`
const lock = hold('hook.log.lock');
const old = new Date(Date.now() - 6000);
utimesSync(lock, old, old);
await createLogger(env, NONE).info('stale');
`);
  assert.match(read(join(stale.dir, 'hook.log')), /stale$/m);
  assert.ok(!existsSync(join(stale.dir, 'hook.log.lock')));
});

test('log: no failure to write, rotate or compress reaches the caller', async (t) => {
  const rejections: unknown[] = [];
  const onRejection = (r: unknown) => rejections.push(r);
  process.on('unhandledRejection', onRejection);
  try {
    const fileHome = join(home(), 'home-file');
    writeFileSync(fileHome, '');
    const asFile = createLogger(envFor(fileHome), NONE);
    await asFile.error('x');
    await removeIdleSets(envFor(fileHome));

    if (!isRoot) {
      const h = home();
      const dir = setDir(envFor(h), NONE);
      mkdirSync(dir, { recursive: true });
      chmodSync(dir, 0o500);
      await createLogger(envFor(h), NONE).error('read-only');
      chmodSync(dir, 0o700);
      await createLogger(envFor(h), NONE).info('after');
      assert.match(read(join(dir, 'hook.log')), /after$/m);
    }

    // A frozen clock and random source pin the rotation stamp, so a directory can sit where the rotated file would go.
    const h = home();
    const dir = setDir(envFor(h), NONE);
    const frozen = Date.UTC(2099, 0, 2, 3, 4, 5, 6);
    t.mock.method(Date, 'now', () => frozen);
    t.mock.method(Math, 'random', () => 0);
    mkdirSync(join(dir, `hook.20990102-030405-006-${process.pid}-0000.log`), { recursive: true });
    const leftover = join(dir, 'hook.20000101-000000-000-1-abcd.log.1.gzipping');
    mkdirSync(leftover);
    utimesSync(leftover, new Date(0), new Date(0));
    writeFileSync(join(dir, 'hook.log'), `${'v'.repeat(189)}\n`);
    const log = createLogger(envFor(h), NONE, {}, { rotateBytes: 200, settleMs: 0 });
    await log.info(`entry 0 ${'w'.repeat(60)}`);
    assert.ok(statSync(join(dir, 'hook.log')).size > 200, 'the failed rotation left the entry in the live file');
    for (let i = 1; i < 5; i++) await log.info(`entry ${i} ${'w'.repeat(60)}`);
    await log.info('w'.repeat(500));
    await settleLogs();
    t.mock.restoreAll();
    const written = linesOf(history(dir, 'hook'))
      .filter((l) => PREFIX.test(l))
      .map((l) => l.replace(PREFIX, '').split(' ').slice(0, 2).join(' '));
    assert.deepEqual(written.sort(), [...Array.from({ length: 5 }, (_, i) => `entry ${i}`), 'w'.repeat(500)].sort());
  } finally {
    process.off('unhandledRejection', onRejection);
  }
  assert.deepEqual(rejections, []);

  // A stale lock that cannot be removed is waited on like a held one, then the entry goes on unlocked.
  // Each child has a kill timer, so an endless wait fails the test instead of hanging the suite.
  const timed = (setup: string, after = '') => `
setTimeout(() => process.exit(2), 30000).unref();
${setup}
const started = Date.now();
await createLogger(env, NONE, {}, { lockWaitMs: 300, staleLockMs: 5000 }).info('x');
console.log(Date.now() - started);
${after}
`;
  const old = `const old = new Date(Date.now() - 6000);`;
  if (!isRoot) {
    const readOnly = await lockCase(
      timed(
        `${old}
const lock = hold('hook.log.lock');
utimesSync(lock, old, old);
const { chmodSync } = await import('node:fs');
chmodSync(dir, 0o500);`,
        `chmodSync(dir, 0o700);`,
      ),
    );
    assert.ok(Number(readOnly.out) < 300 + 1000, `read-only set folder: ${readOnly.out} ms`);
    assert.ok(existsSync(join(readOnly.dir, 'hook.log.lock')));
  }
  const asDir = await lockCase(
    timed(`${old}
const lock = join(dir, 'hook.log.lock');
mkdirSync(lock);
utimesSync(lock, old, old);`),
  );
  assert.ok(Number(asDir.out) < 300 + 1000, `directory lock: ${asDir.out} ms`);
  assert.match(read(join(asDir.dir, 'hook.log')), /x$/m);
  assert.ok(statSync(join(asDir.dir, 'hook.log.lock')).isDirectory(), 'the directory is left in place');
});

test('log: log sets idle for a year are removed, and nothing else is', async () => {
  const h = home();
  const env = envFor(h);
  const root = logsRoot(env);
  const day = 24 * 3600 * 1000;
  const age = (path: string, days: number) => {
    const t = new Date(Date.now() - days * day);
    utimesSync(path, t, t);
  };
  const folder = (name: string, days: number) => {
    const dir = join(root, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'hook.log'), 'x\n');
    age(join(dir, 'hook.log'), days);
    age(dir, days);
  };
  folder('no-project', 366);
  folder('A--B--0123456789abcdef', 366);
  folder('C--D--fedcba9876543210', 364);
  folder('notes', 400);
  writeFileSync(join(root, 'readme.txt'), 'x');
  age(join(root, 'readme.txt'), 400);
  writeFileSync(join(h, 'hook', 'sigma.json'), '{}');
  age(join(h, 'hook', 'sigma.json'), 400);
  await removeIdleSets(env);
  assert.deepEqual(readdirSync(root).sort(), ['C--D--fedcba9876543210', 'notes', 'readme.txt']);
  assert.ok(existsSync(join(h, 'hook', 'sigma.json')));
});

test('log: log files are owner-only', { skip: process.platform === 'win32' }, async () => {
  const h = home();
  const env = envFor(h);
  const log = createLogger(env, PROJECT, {}, { rotateBytes: 300, settleMs: 0 });
  await log.error('e'.repeat(100));
  await log.error('e'.repeat(250));
  await settleLogs();
  const dir = setDir(env, PROJECT);
  const mode = (p: string) => statSync(p).mode & 0o777;
  assert.equal(mode(dir), 0o700);
  assert.equal(mode(join(dir, 'hook.log')), 0o600);
  assert.equal(mode(join(dir, 'hook-error.log')), 0o600);
  const gz = readdirSync(dir).filter((n) => n.endsWith('.log.gz'));
  assert.ok(gz.length >= 1);
  for (const n of gz) assert.equal(mode(join(dir, n)), 0o600, n);
});

test("log: one process's entries appear in the order it called them", async () => {
  const h = home();
  const env = envFor(h);
  const log = createLogger(env, NONE, { turn: 1 });
  const child = log.with({ turn: 2 });
  let last: Promise<void> = Promise.resolve();
  for (let i = 0; i < 200; i++) last = (i % 2 ? child : log).info(`n${i}`);
  await last;
  const lines = linesOf(read(join(setDir(env, NONE), 'hook.log')));
  assert.deepEqual(
    lines.map((l) => l.split(' ').at(-1)),
    Array.from({ length: 200 }, (_, i) => `n${i}`),
  );
  assert.deepEqual(
    lines.slice(0, 2).map((l) => /turn=(\d)/.exec(l)?.[1]),
    ['1', '2'],
  );
});
