import { mkdir, open, readFile, rm, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

export type InstallLockOptions = { timeoutMs?: number; pollMs?: number; maxAgeMs?: number };

const TIMEOUT_MS = 10 * 60_000;
const POLL_MS = 500;
const MAX_AGE_MS = 10 * 60_000;

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists but belongs to someone else.
    return (err as NodeJS.ErrnoException).code !== 'ESRCH';
  }
};

async function isStale(lock: string, maxAgeMs: number): Promise<boolean> {
  const [content, mtime] = await Promise.all([
    readFile(lock, 'utf8').catch(() => null),
    stat(lock).then((s) => s.mtimeMs, () => null),
  ]);
  if (content === null || mtime === null) return false;
  let pid: unknown;
  let startedAt = mtime;
  try {
    const doc = JSON.parse(content);
    pid = doc.pid;
    if (typeof doc.startedAt === 'string' && !Number.isNaN(Date.parse(doc.startedAt))) startedAt = Date.parse(doc.startedAt);
  } catch {
    // A half-written lock: judge it by age alone.
  }
  if (Date.now() - startedAt > maxAgeMs) return true;
  return typeof pid === 'number' && Number.isInteger(pid) && pid > 0 && !alive(pid);
}

/**
 * Runs `fn` holding `<path>.lock`. Unlike `withLock`, a waiter never runs `fn` unlocked: on timeout it
 * returns `{ locked: false }`. A lock whose PID is dead, or older than `maxAgeMs`, is taken over.
 */
export async function withInstallLock<T>(
  path: string,
  fn: () => Promise<T>,
  opts: InstallLockOptions = {},
): Promise<{ locked: true; value: T } | { locked: false; reason: string }> {
  const lock = `${path}.lock`;
  const deadline = Date.now() + (opts.timeoutMs ?? TIMEOUT_MS);
  await mkdir(dirname(lock), { recursive: true }).catch(() => {});
  for (;;) {
    try {
      const fh = await open(lock, 'wx');
      try {
        await fh.writeFile(JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
      } finally {
        await fh.close();
      }
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') return { locked: false, reason: `cannot create ${lock}: ${(err as Error).message}` };
    }
    if (await isStale(lock, opts.maxAgeMs ?? MAX_AGE_MS)) {
      await rm(lock, { force: true });
      continue;
    }
    if (Date.now() >= deadline) return { locked: false, reason: `timed out waiting for ${lock}` };
    await sleep(opts.pollMs ?? POLL_MS);
  }
  try {
    return { locked: true, value: await fn() };
  } finally {
    // Remove only our own lock: a waiter may have taken it over as stale.
    const doc = await readFile(lock, 'utf8').then((s) => JSON.parse(s), () => null);
    if (doc?.pid === process.pid) await rm(lock, { force: true }).catch(() => {});
  }
}

/** Waits until no live install holds `<path>.lock`, or `timeoutMs` passes. True when free. */
export async function waitForInstallLock(path: string, timeoutMs: number, opts: InstallLockOptions = {}): Promise<boolean> {
  const lock = `${path}.lock`;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const present = await stat(lock).then(() => true, () => false);
    if (!present || (await isStale(lock, opts.maxAgeMs ?? MAX_AGE_MS))) return true;
    if (Date.now() >= deadline) return false;
    await sleep(opts.pollMs ?? POLL_MS);
  }
}
