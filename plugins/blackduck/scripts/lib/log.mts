// The hook's own log: one log set per linked Polaris project under the Black Duck home, with levels,
// redaction, size rotation with gzip, and a writer that never throws.
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { appendFile, mkdir, open, readdir, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { createGzip } from 'node:zlib';
import { blackduckHome } from './bridge.mts';
import type { Env } from './types.mts';

export type LogSet = { kind: 'project'; server: string; application: string; project: string } | { kind: 'none' };
export const NO_PROJECT = 'no-project';

// Same hash as the Sigma install record key, so a log set and its install record share one identity.
const sha16 = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 16);
const safe = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 40) || '_';

export function setName(set: LogSet): string {
  if (set.kind === 'none') return NO_PROJECT;
  return `${safe(set.application)}--${safe(set.project)}--${sha16(`${set.server}\n${set.application}\n${set.project}`)}`;
}
export const logsRoot = (env: Env) => join(blackduckHome(env), 'hook', 'logs');
export const setDir = (env: Env, set: LogSet) => join(logsRoot(env), setName(set));

export type Level = 'ERROR' | 'WARN' | 'INFO' | 'DEBUG';
const RANK: Record<Level, number> = { ERROR: 0, WARN: 1, INFO: 2, DEBUG: 3 };

/** BLACKDUCK_HOOK_LOG_LEVEL, case-insensitive; anything else, including unset, is INFO. */
export function minLevel(env: Env): Level {
  const value = String(env.BLACKDUCK_HOOK_LOG_LEVEL ?? '')
    .trim()
    .toUpperCase();
  return Object.hasOwn(RANK, value) ? (value as Level) : 'INFO';
}

export type LogContext = { session?: string; turn?: number; agent?: string };

const pad = (n: number, width = 2) => String(n).padStart(width, '0');
const localTime = (d: Date) =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
// One token per field: a subagent's type is its frontmatter name, which can hold spaces.
const field = (value: string | number | undefined) =>
  value === undefined || value === '' ? '-' : String(value).replace(/\s+/g, '_');

/** `YYYY-MM-DD HH:mm:ss [LEVEL] session=… turn=… agent=… message`, once per line of the message. */
export function formatEntry(at: Date, level: Level, ctx: LogContext, message: string): string {
  const prefix = `${localTime(at)} [${level}] session=${field(ctx.session)} turn=${field(ctx.turn)} agent=${field(ctx.agent)} `;
  return `${message
    .split(/\r\n|\r|\n/)
    .map((line) => prefix + line)
    .join('\n')}\n`;
}

const SECRET_NAME = /(^|_)(TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?|KEY|APIKEY|AUTH)(_|$)/i;
const PATTERNS: [RegExp, string][] = [
  [/Signature=[^&\s"'<>]*/g, 'Signature=<redacted>'],
  [/\*{3,}\S*/g, '****'],
  [/([a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+:[^/\s@]+@/gi, '$1<redacted>@'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer <redacted>'],
  [
    /\b(access_token|refresh_token|token|password|passwd|api[_-]?key|secret|client_secret)=([^&\s"']+)/gi,
    '$1=<redacted>',
  ],
  [/\b(api-token|authorization|x-api-key)\s*:\s*\S+/gi, '$1: <redacted>'],
];

type Secret = { name: string; value: string };
const MIN_SECRET_LENGTH = 8;

// Secrets that left the env but must stay redacted. Per process: the detached install is a new process and does not
// inherit it.
const extraSecrets: Secret[] = [];

/** Keeps a value redacted under `name` for the rest of this process, after it has been removed from the env. */
export function addRedactedSecret(name: string, raw: string | undefined): void {
  const value = raw?.trim() ?? '';
  if (value.length >= MIN_SECRET_LENGTH && !extraSecrets.some((s) => s.name === name && s.value === value)) {
    extraSecrets.push({ name, value });
  }
}

// Longest first, so a secret that contains another is replaced whole.
const envSecrets = (env: Env): Secret[] =>
  [
    ...Object.entries(env).flatMap(([name, raw]) => {
      const value = raw?.trim() ?? '';
      return SECRET_NAME.test(name) && value.length >= MIN_SECRET_LENGTH ? [{ name, value }] : [];
    }),
    ...extraSecrets,
  ].sort((a, b) => b.value.length - a.value.length);

function redactWith(text: string, secrets: Secret[], patterns: boolean): string {
  let out = text;
  for (const { name, value } of secrets) out = out.split(value).join(`<redacted:${name}>`);
  if (patterns) for (const [re, to] of PATTERNS) out = out.replace(re, to);
  return out;
}

/** Removes environment secret values and credential-shaped text. */
export const redact = (text: string, env: Env): string => redactWith(text, envSecrets(env), true);

export type LogOptions = {
  now?: () => Date;
  lockWaitMs?: number;
  staleLockMs?: number;
  rotateBytes?: number;
  keep?: number;
  settleMs?: number;
};
type WriteOptions = { lockWaitMs: number; staleLockMs: number; rotateBytes: number; keep: number; settleMs: number };

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const CLAIM_STALE_MS = 60_000;
const STAMP = String.raw`\d{8}-\d{6}-\d{3}-\d+-[0-9a-f]{4}`;
const ignore = () => {};

let lastStampMs = 0;
// UTC, and strictly increasing within a process, so one process's rotated files sort in the order it rotated them.
function stamp(): string {
  lastStampMs = Math.max(Date.now(), lastStampMs + 1);
  const d = new Date(lastStampMs);
  const date = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
  const time = `${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
  const hex = Math.floor(Math.random() * 0x10000)
    .toString(16)
    .padStart(4, '0');
  return `${date}-${time}-${pad(d.getUTCMilliseconds(), 3)}-${process.pid}-${hex}`;
}

/** The rotation time a rotated file's name carries, in ms; NaN when the name has no stamp. */
function stampTime(name: string): number {
  const m = /\.(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})-(\d{3})-/.exec(name);
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], +m[7]) : NaN;
}

const tryLock = (lock: string): Promise<'held' | 'busy' | 'failed'> =>
  open(lock, 'wx', FILE_MODE).then(
    (handle) => handle.close().then(() => 'held' as const),
    (err: NodeJS.ErrnoException) => (err.code === 'EEXIST' ? 'busy' : 'failed'),
  );

/** Removes the lock when it is older than `staleLockMs`; true only when it is gone, so one that cannot be removed is waited on. */
async function clearStale(lock: string, staleLockMs: number): Promise<boolean> {
  const mtime = await stat(lock).then(
    (s) => s.mtimeMs,
    () => null,
  );
  if (mtime === null || Date.now() - mtime <= staleLockMs) return false;
  return rm(lock, { force: true }).then(
    () => true,
    () => false,
  );
}

// Set by the first lock wait that times out. A hook process lives for one event, so it then pays the wait ceiling once, not per entry.
let gaveUp = false;

/** True when this call created the lock; false when it gave up after the wait ceiling or could not lock at all. */
async function takeLock(lock: string, o: WriteOptions): Promise<boolean> {
  if (gaveUp) {
    await clearStale(lock, o.staleLockMs);
    return (await tryLock(lock)) === 'held';
  }
  const deadline = Date.now() + o.lockWaitMs;
  for (;;) {
    const result = await tryLock(lock);
    if (result !== 'busy') return result === 'held';
    const cleared = await clearStale(lock, o.staleLockMs);
    // Checked after a takeover too, so the ceiling bounds the whole take.
    const left = deadline - Date.now();
    if (left <= 0) {
      gaveUp = true;
      return false;
    }
    if (!cleared) await sleep(Math.min(left, 5 + Math.floor(Math.random() * 21)));
  }
}

/** Appends one formatted entry to `<dir>/<base>.log`, rotating by size. True when it left a rotated file to compress. */
async function appendEntry(dir: string, base: string, text: string, o: WriteOptions): Promise<boolean> {
  const file = join(dir, `${base}.log`);
  const lock = `${file}.lock`;
  await mkdir(dir, { recursive: true, mode: DIR_MODE }).catch(ignore);
  const held = await takeLock(lock, o);
  try {
    if (!held) {
      await appendFile(file, text, { mode: FILE_MODE });
      return false;
    }
    const bytes = Buffer.byteLength(text);
    if (bytes > o.rotateBytes) {
      await writeFile(join(dir, `${base}.${stamp()}.log`), text, { mode: FILE_MODE, flag: 'wx' });
      return true;
    }
    const size = await stat(file).then(
      (s) => s.size,
      () => null,
    );
    const rotated =
      size !== null &&
      size + bytes > o.rotateBytes &&
      (await rename(file, join(dir, `${base}.${stamp()}.log`)).then(
        () => true,
        () => false,
      ));
    await appendFile(file, text, { mode: FILE_MODE });
    return rotated;
  } finally {
    if (held) await rm(lock, { force: true }).catch(ignore);
  }
}

/** Writes and, when needed, starts compression; a logger's first write per target also sweeps up files rotated too recently to compress then, and a crashed writer's leftovers. */
async function writeTarget(
  dir: string,
  base: string,
  text: string,
  o: WriteOptions,
  swept: Set<string>,
): Promise<void> {
  const rotated = await appendEntry(dir, base, text, o);
  const key = join(dir, base);
  if (rotated || !swept.has(key)) {
    swept.add(key);
    maintain(dir, base, o);
  }
}

const pending = new Set<Promise<void>>();

/** Resolves once every compression and prune this process started has finished. */
export async function settleLogs(): Promise<void> {
  while (pending.size) await Promise.all(pending);
}

function maintain(dir: string, base: string, o: WriteOptions): void {
  const job = compressRotated(dir, base, o.settleMs)
    .then(() => prune(dir, base, o.keep))
    .catch(ignore)
    .finally(() => pending.delete(job));
  pending.add(job);
}

/**
 * A writer past the lock wait can still be appending to a file just rotated under it, so a rotated file is compressed
 * only once both its rotation time and its last write are `settleMs` old.
 */
async function settled(path: string, name: string, settleMs: number): Promise<boolean> {
  if (settleMs <= 0) return true;
  const mtime = await stat(path).then(
    (s) => s.mtimeMs,
    () => null,
  );
  const now = Date.now();
  return mtime !== null && now - mtime >= settleMs && now - stampTime(name) >= settleMs;
}

async function compressRotated(dir: string, base: string, settleMs: number): Promise<void> {
  const rotated = new RegExp(`^${base}\\.${STAMP}\\.log$`);
  const leftover = new RegExp(`^(${base}\\.${STAMP}\\.log)\\.\\d+\\.gzipping$`);
  for (const name of await readdir(dir)) {
    let source: string;
    if (rotated.test(name)) {
      if (!(await settled(join(dir, name), name, settleMs))) continue;
      source = name;
    } else {
      const match = leftover.exec(name);
      if (!match) continue;
      const mtime = await stat(join(dir, name)).then(
        (s) => s.mtimeMs,
        () => null,
      );
      if (mtime === null || Date.now() - mtime <= CLAIM_STALE_MS) continue;
      source = match[1];
    }
    await compressOne(dir, name, source);
  }
}

async function compressOne(dir: string, name: string, source: string): Promise<void> {
  const claimed = join(dir, `${source}.${process.pid}.gzipping`);
  // The rename is the claim: whoever loses it gets ENOENT and moves on.
  if (
    !(await rename(join(dir, name), claimed).then(
      () => true,
      () => false,
    ))
  )
    return;
  // Fresh mtime, or another writer would take the file for a crash leftover while this one compresses it.
  await utimes(claimed, new Date(), new Date()).catch(ignore);
  const tmp = join(dir, `${source}.gz.${randomUUID()}.tmp`);
  try {
    await pipeline(createReadStream(claimed), createGzip(), createWriteStream(tmp, { mode: FILE_MODE }));
    await rename(tmp, join(dir, `${source}.gz`));
    await rm(claimed, { force: true });
  } catch {
    await rm(tmp, { force: true }).catch(ignore);
  }
}

async function prune(dir: string, base: string, keep: number): Promise<void> {
  const gz = new RegExp(`^${base}\\.${STAMP}\\.log\\.gz$`);
  const all = (await readdir(dir)).filter((n) => gz.test(n)).sort();
  for (const name of all.slice(0, Math.max(0, all.length - keep)))
    await rm(join(dir, name), { force: true }).catch(ignore);
}

export type Logger = {
  readonly set: LogSet;
  error(msg: string): Promise<void>;
  warn(msg: string): Promise<void>;
  info(msg: string): Promise<void>;
  debug(msg: string, opts?: { raw?: boolean }): Promise<void>;
  enabled(level: Level): boolean;
  /** Same files, extra context (turn, agent). */
  with(ctx: Partial<LogContext>): Logger;
  /** Same context, another log set. */
  moveTo(set: LogSet): Logger;
};

const DEFAULTS = { lockWaitMs: 1_000, staleLockMs: 5_000, rotateBytes: 20 * 1024 * 1024, keep: 5 };

type Shared = {
  env: Env;
  min: Level;
  secrets: Secret[];
  now: () => Date;
  write: WriteOptions;
  swept: Set<string>;
  chain: Promise<void>;
};

export function createLogger(env: Env, set: LogSet, ctx: LogContext = {}, opts: LogOptions = {}): Logger {
  const lockWaitMs = opts.lockWaitMs ?? DEFAULTS.lockWaitMs;
  const shared: Shared = {
    env,
    min: minLevel(env),
    secrets: envSecrets(env),
    now: opts.now ?? (() => new Date()),
    write: {
      lockWaitMs,
      staleLockMs: opts.staleLockMs ?? DEFAULTS.staleLockMs,
      rotateBytes: opts.rotateBytes ?? DEFAULTS.rotateBytes,
      keep: opts.keep ?? DEFAULTS.keep,
      settleMs: opts.settleMs ?? 2 * lockWaitMs,
    },
    swept: new Set(),
    chain: Promise.resolve(),
  };
  return bind(shared, set, { ...ctx });
}

function bind(shared: Shared, set: LogSet, ctx: LogContext): Logger {
  const enabled = (level: Level) => RANK[level] <= RANK[shared.min];
  const entry = (level: Level, msg: string, raw = false): Promise<void> => {
    try {
      if (!enabled(level)) return Promise.resolve();
      const at = shared.now();
      const text = formatEntry(at, level, ctx, redactWith(String(msg), shared.secrets, !(raw && level === 'DEBUG')));
      const dir = setDir(shared.env, set);
      const run = async () => {
        await writeTarget(dir, 'hook', text, shared.write, shared.swept).catch(ignore);
        if (level === 'ERROR') await writeTarget(dir, 'hook-error', text, shared.write, shared.swept).catch(ignore);
      };
      // One chain per process: entries reach the file in call order even when callers do not await.
      const next = shared.chain.then(run).catch(ignore);
      shared.chain = next;
      return next;
    } catch {
      return Promise.resolve();
    }
  };
  return {
    set,
    error: (msg) => entry('ERROR', msg),
    warn: (msg) => entry('WARN', msg),
    info: (msg) => entry('INFO', msg),
    debug: (msg, opts) => entry('DEBUG', msg, opts?.raw === true),
    enabled,
    with: (more) => bind(shared, set, { ...ctx, ...more }),
    moveTo: (other) => bind(shared, other, ctx),
  };
}

export const noLogger: Logger = {
  set: { kind: 'none' },
  error: async () => {},
  warn: async () => {},
  info: async () => {},
  debug: async () => {},
  enabled: () => false,
  with: () => noLogger,
  moveTo: () => noLogger,
};

/**
 * An error's name, its code when set, and its stack frames, one per line. Leaves out the message, which is free
 * text that can quote the hook input or the code. Never throws.
 */
export function errorSummary(err: unknown): string {
  try {
    if (!(err instanceof Error)) return typeof err;
    const code = (err as NodeJS.ErrnoException).code;
    // Frames only after the message: a message line that starts with "at " is part of the header, not a frame.
    const stack = String(err.stack ?? '');
    const header = String(err);
    const frame = (l: string) => /^\s+at /.test(l);
    const all = stack.split('\n');
    const body = stack.startsWith(header)
      ? stack.slice(header.length).split('\n')
      : all.slice(Math.max(0, all.findIndex(frame)));
    const frames = body.filter(frame).map((l) => l.trim());
    return [`${err.name}${code ? ` (${code})` : ''}`, ...frames].join('\n');
  } catch {
    return 'unknown';
  }
}

const SET_FOLDER = /^.+--[0-9a-f]{16}$/;

async function newestWrite(dir: string): Promise<number> {
  let newest = (await stat(dir)).mtimeMs;
  for (const name of await readdir(dir)) {
    const mtime = await stat(join(dir, name)).then(
      (s) => s.mtimeMs,
      () => 0,
    );
    newest = Math.max(newest, mtime);
  }
  return newest;
}

/** Removes log set folders not written for `maxIdleMs`; nothing else under the logs root is touched. */
export async function removeIdleSets(
  env: Env,
  maxIdleMs = 365 * 24 * 3600 * 1000,
  now: () => number = Date.now,
): Promise<void> {
  try {
    const root = logsRoot(env);
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !(entry.name === NO_PROJECT || SET_FOLDER.test(entry.name))) continue;
      const dir = join(root, entry.name);
      try {
        if (now() - (await newestWrite(dir)) > maxIdleMs) await rm(dir, { recursive: true, force: true });
      } catch {
        /* the next session start tries again */
      }
    }
  } catch {
    /* no logs root yet, or unreadable */
  }
}
