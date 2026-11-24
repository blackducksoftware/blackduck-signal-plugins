import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { createLogger, formatEntry, logsRoot, minLevel, NO_PROJECT, redact, removeIdleSets, setDir, setName, settleLogs, type LogSet } from '../lib/log.mts';

const PREFIX = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \[(ERROR|WARN|INFO|DEBUG)\] session=\S+ turn=\S+ agent=\S+ /;
const logModule = new URL('../lib/log.mts', import.meta.url).href;
const PROJECT: LogSet = { kind: 'project', server: 'https://polaris.example.com', application: 'App', project: 'Proj' };
const NONE: LogSet = { kind: 'none' };

const home = () => mkdtempSync(join(tmpdir(), 'bd-log-'));
const envFor = (h: string, extra: Record<string, string> = {}) => ({ BLACKDUCK_HOME: h, ...extra });
const read = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8') : '');
const linesOf = (text: string) => text.split('\n').filter(Boolean);
const isRoot = process.getuid?.() === 0;

/** Gunzipped rotated files in name order, then the live file: the target's whole history, oldest first. */
function history(dir: string, base: string): string {
  const gz = readdirSync(dir).filter((n) => n.startsWith(`${base}.`) && n.endsWith('.log.gz')).sort();
  return gz.map((n) => gunzipSync(readFileSync(join(dir, n))).toString('utf8')).join('') + read(join(dir, `${base}.log`));
}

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
  for (const env of [{ BLACKDUCK_HOME: '/x' }, {}, { BLACKDUCK_HOME: '  ' }]) {
    assert.ok(!setDir(env, named).startsWith(tmpdir()), setDir(env, named));
  }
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
  assert.equal(formatEntry(at, 'WARN', {}, 'x\n'), '2026-11-24 14:03:07 [WARN] session=- turn=- agent=- x\n2026-11-24 14:03:07 [WARN] session=- turn=- agent=- \n');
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
    [{ BLACKDUCK_SAST_DEBUG: '1' }, ['ERROR', 'WARN', 'INFO']],
  ];
  for (const [extra, expected] of cases) {
    const h = home();
    const env = envFor(h, extra);
    const log = createLogger(env, NONE);
    await log.error('e');
    await log.warn('w');
    await log.info('i');
    await log.debug('d');
    const written: (string | undefined)[] = linesOf(read(join(setDir(env, NONE), 'hook.log'))).map((l) => /\[(\w+)\]/.exec(l)?.[1]);
    assert.deepEqual(written, expected, JSON.stringify(extra));
    for (const level of ['ERROR', 'WARN', 'INFO', 'DEBUG'] as const) assert.equal(log.enabled(level), expected.includes(level), `${JSON.stringify(extra)} ${level}`);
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
  assert.deepEqual(linesOf(read(join(dir, 'hook.log'))).map((l) => l.split(' ').at(-1)), ['broke', 'degraded', 'fine']);
});

test('log: redact removes credentials, and raw DEBUG keeps only Sigma\'s text', async () => {
  const env = { POLARIS_ACCESS_TOKEN: 'tok-SECRET-789', GIT_AUTHOR_NAME: 'Visible Person', SHORT_TOKEN: 'abc' };
  const cases: [string, string][] = [
    ['token tok-SECRET-789 here', 'tok-SECRET-789'],
    ['https://h/x?Signature=SIG123abc&b=1', 'SIG123abc'],
    ['masked ****TAIL99', 'TAIL99'],
    ['git clone https://user:PASSW0RD@host/repo', 'PASSW0RD'],
    ['-H "Authorization: Bearer BEARER.tok_1"', 'BEARER.tok_1'],
    ['curl https://h/?access_token=AT1&refresh_token=RT1&Password=PW1&api-key=AK1&client_secret=CS1', 'AT1|RT1|PW1|AK1|CS1'],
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
  assert.match(lines.filter((l) => l.includes('[INFO]')).at(-1)!, /Signature=<redacted> <redacted:POLARIS_ACCESS_TOKEN>$/);
  assert.match(lines.at(-1)!, /\[WARN\] .* \*\*\*\*$/);
});

test('log: the main and error logs rotate by size, compress and keep five', async () => {
  const h = home();
  const env = envFor(h);
  const at = new Date(2026, 0, 2, 3, 4, 5);
  const opts = { now: () => at, rotateBytes: 1024 };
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
  for (const [set, base] of [[PROJECT, 'hook'], [NONE, 'hook-error']] as const) {
    const dir = setDir(env, set);
    const names = readdirSync(dir);
    assert.deepEqual(names.filter((n) => /\.(lock|tmp|gzipping)$/.test(n)), []);
    assert.ok(statSync(join(dir, `${base}.log`)).size <= 1024, base);
    const gz = names.filter((n) => n.startsWith(`${base}.`) && n.endsWith('.log.gz'));
    assert.equal(gz.length, 5, base);
    const tags = linesOf(history(dir, base)).map((l) => Number(l.split(' ').at(-1)!.slice(0, 4)));
    const last = tags.at(-1)!;
    assert.equal(last, 199);
    assert.deepEqual(tags, Array.from({ length: tags.length }, (_, k) => last - tags.length + 1 + k), base);
  }
});

test('log: an entry larger than the rotation size goes whole to a file of its own', async () => {
  const h = home();
  const env = envFor(h);
  const dir = setDir(env, NONE);
  mkdirSync(dir, { recursive: true });
  const existing = 'y'.repeat(299) + '\n';
  writeFileSync(join(dir, 'hook.log'), existing);
  const log = createLogger(env, NONE, {}, { rotateBytes: 1024 });
  const big = Array.from({ length: 50 }, (_, i) => `row${i} ${'z'.repeat(100)}`).join('\n');
  await log.info(big);
  await settleLogs();
  assert.equal(read(join(dir, 'hook.log')), existing);
  const gz = readdirSync(dir).filter((n) => n.endsWith('.log.gz'));
  assert.equal(gz.length, 1);
  const text = gunzipSync(readFileSync(join(dir, gz[0]))).toString('utf8');
  assert.deepEqual(linesOf(text).map((l) => l.replace(PREFIX, '')), big.split('\n'));
});

function runWriter(script: string, args: string[]): Promise<void> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', script, ...args]);
    let err = '';
    child.stderr.on('data', (d) => (err += d));
    child.on('exit', (code) => (code === 0 && !err ? done() : fail(new Error(`exit ${code}: ${err}`))));
  });
}

async function concurrentRun(keep: number): Promise<{ dir: string; text: string; gz: string[] }> {
  const h = home();
  const script = join(h, 'writer.mts');
  writeFileSync(
    script,
    `import { createLogger } from ${JSON.stringify(logModule)};
const [home, id, keep] = process.argv.slice(2);
const log = createLogger({ BLACKDUCK_HOME: home }, { kind: 'none' }, { session: id }, { rotateBytes: 16 * 1024, keep: Number(keep) });
for (let n = 0; n < 400; n++) log.info(\`\${id}-\${n} \${'q'.repeat(40)}\`);
`,
  );
  await Promise.all(Array.from({ length: 8 }, (_, i) => runWriter(script, [h, `p${i}`, String(keep)])));
  const dir = setDir(envFor(h), NONE);
  const gz = readdirSync(dir).filter((n) => n.endsWith('.log.gz'));
  return { dir, text: history(dir, 'hook'), gz };
}

test('log: concurrent writers across rotations lose, split and merge nothing', async () => {
  const { dir, text, gz } = await concurrentRun(1000);
  assert.ok(gz.length > 1, 'rotation happened');
  const lines = linesOf(text);
  for (const line of lines) assert.match(line, new RegExp(PREFIX.source + String.raw`p\d-\d+ q{40}$`));
  const tags = lines.map((l) => l.split(' ').at(-2)!);
  assert.equal(new Set(tags).size, tags.length, 'no duplicates');
  assert.equal(tags.length, 8 * 400, 'none lost');
  assert.deepEqual(readdirSync(dir).filter((n) => !/^hook\.log$|^hook\.\d{8}-\d{6}-\d{3}-\d+-[0-9a-f]{4}\.log\.gz$/.test(n)), []);

  const pruned = await concurrentRun(5);
  assert.ok(pruned.gz.length <= 5, String(pruned.gz.length));
  for (const n of pruned.gz) gunzipSync(readFileSync(join(pruned.dir, n)));
});

test('log: a held lock delays an entry by at most the wait ceiling, and a stale lock is taken over', async () => {
  const h = home();
  const env = envFor(h);
  const dir = setDir(env, NONE);
  mkdirSync(dir, { recursive: true });
  const lock = join(dir, 'hook.log.lock');
  writeFileSync(lock, '');
  const fresh = setInterval(() => utimesSync(lock, new Date(), new Date()), 50);
  try {
    const started = Date.now();
    await createLogger(env, NONE, {}, { lockWaitMs: 300 }).info('held');
    const took = Date.now() - started;
    assert.ok(took >= 290 && took < 400, `${took} ms`);
    assert.match(read(join(dir, 'hook.log')), /held$/m);
    assert.ok(existsSync(lock), 'another writer\'s lock is left alone');
  } finally {
    clearInterval(fresh);
  }
  const old = new Date(Date.now() - 6_000);
  utimesSync(lock, old, old);
  await createLogger(env, NONE).info('stale');
  assert.match(read(join(dir, 'hook.log')), /stale$/m);
  assert.ok(!existsSync(lock));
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
    writeFileSync(join(dir, 'hook.log'), 'v'.repeat(189) + '\n');
    const log = createLogger(envFor(h), NONE, {}, { rotateBytes: 200 });
    await log.info(`entry 0 ${'w'.repeat(60)}`);
    assert.ok(statSync(join(dir, 'hook.log')).size > 200, 'the failed rotation left the entry in the live file');
    for (let i = 1; i < 5; i++) await log.info(`entry ${i} ${'w'.repeat(60)}`);
    await log.info('w'.repeat(500));
    await settleLogs();
    t.mock.restoreAll();
    const written = linesOf(history(dir, 'hook')).filter((l) => PREFIX.test(l)).map((l) => l.replace(PREFIX, '').split(' ').slice(0, 2).join(' '));
    assert.deepEqual(written.sort(), [...Array.from({ length: 5 }, (_, i) => `entry ${i}`), 'w'.repeat(500)].sort());
  } finally {
    process.off('unhandledRejection', onRejection);
  }
  assert.deepEqual(rejections, []);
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
  const log = createLogger(env, PROJECT, {}, { rotateBytes: 300 });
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

test('log: one process\'s entries appear in the order it called them', async () => {
  const h = home();
  const env = envFor(h);
  const log = createLogger(env, NONE, { turn: 1 });
  const child = log.with({ turn: 2 });
  let last: Promise<void> = Promise.resolve();
  for (let i = 0; i < 200; i++) last = (i % 2 ? child : log).info(`n${i}`);
  await last;
  const lines = linesOf(read(join(setDir(env, NONE), 'hook.log')));
  assert.deepEqual(lines.map((l) => l.split(' ').at(-1)), Array.from({ length: 200 }, (_, i) => `n${i}`));
  assert.deepEqual(lines.slice(0, 2).map((l) => /turn=(\d)/.exec(l)?.[1]), ['1', '2']);
});
