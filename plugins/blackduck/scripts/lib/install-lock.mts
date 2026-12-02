import { randomUUID } from 'node:crypto';
import { mkdir, open, readdir, rename, rm, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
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

export type LockSnapshot = { dev: bigint; ino: bigint; mtimeMs: number; content: string };

/** The lock's identity, mtime and content, read through one handle so they describe the same file. Null when it is gone. */
export async function snapshot(lock: string): Promise<LockSnapshot | null> {
  const fh = await open(lock, 'r').catch(() => null);
  if (!fh) return null;
  try {
    const st = await fh.stat({ bigint: true });
    return { dev: st.dev, ino: st.ino, mtimeMs: Number(st.mtimeMs), content: await fh.readFile('utf8') };
  } catch {
    return null;
  } finally {
    await fh.close().catch(() => {});
  }
}

const sameFile = (a: { dev: bigint; ino: bigint }, b: { dev: bigint; ino: bigint }) =>
  a.dev === b.dev && a.ino === b.ino;

/** Stale when the holder's process is dead or the file is older than `maxAgeMs`. */
function judge(snap: LockSnapshot, maxAgeMs: number): boolean {
  let pid: unknown;
  let startedAt = snap.mtimeMs;
  try {
    const doc = JSON.parse(snap.content);
    pid = doc.pid;
    if (typeof doc.startedAt === 'string' && !Number.isNaN(Date.parse(doc.startedAt)))
      startedAt = Date.parse(doc.startedAt);
  } catch {
    // A half-written lock: judge it by age alone.
  }
  if (Date.now() - startedAt > maxAgeMs) return true;
  return typeof pid === 'number' && Number.isInteger(pid) && pid > 0 && !alive(pid);
}

/** A lock or marker file is stale when its process is dead or it is older than `maxAgeMs`; a missing file is not stale. */
export async function isStale(lock: string, maxAgeMs: number = MAX_AGE_MS): Promise<boolean> {
  const snap = await snapshot(lock);
  return snap !== null && judge(snap, maxAgeMs);
}

const GUARD_MAX_AGE_MS = 30_000;
const RELEASE_WAIT_MS = 2_000;
const aside = (lock: string) => `${lock}.stale-${process.pid}-${randomUUID()}`;

/** Deletes `.stale-` files an earlier takeover left behind once they are older than `maxAgeMs`. */
async function sweepAside(lock: string, maxAgeMs: number): Promise<void> {
  const prefix = `${basename(lock)}.stale-`;
  const names = await readdir(dirname(lock)).catch(() => [] as string[]);
  for (const name of names.filter((n) => n.startsWith(prefix))) {
    const file = join(dirname(lock), name);
    const mtime = await stat(file).then(
      (s) => s.mtimeMs,
      () => null,
    );
    if (mtime !== null && Date.now() - mtime > maxAgeMs) await rm(file, { force: true }).catch(() => {});
  }
}

type Guard = { release: () => Promise<void> };

/** Takes `<lock>.takeover`. Null when another process holds it; a guard a crash left behind is cleared first. */
async function takeGuard(lock: string): Promise<Guard | null> {
  const path = `${lock}.takeover`;
  try {
    const fh = await open(path, 'wx');
    let id: { dev: bigint; ino: bigint };
    try {
      id = await fh.stat({ bigint: true });
      await fh.writeFile(JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
    } finally {
      await fh.close();
    }
    return {
      release: async () => {
        const now = await stat(path, { bigint: true }).catch(() => null);
        if (now && sameFile(now, id)) await rm(path, { force: true }).catch(() => {});
      },
    };
  } catch {
    const old = await snapshot(path);
    if (old && judge(old, GUARD_MAX_AGE_MS)) {
      const moved = aside(path);
      if (
        await rename(path, moved).then(
          () => true,
          () => false,
        )
      ) {
        const st = await stat(moved, { bigint: true }).catch(() => null);
        if (st && sameFile(st, old)) await rm(moved, { force: true }).catch(() => {});
      }
    }
    return null;
  }
}

/**
 * Removes `lock` if it is still the file `snap` described and is still stale, under the `<lock>.takeover`
 * guard so two waiters cannot remove each other's new lock. `taken`: the path is free; `not-stale`: the lock
 * changed or went; `busy`: another waiter holds the guard, or a lock this call had not checked was moved aside.
 */
export async function takeOverStale(
  lock: string,
  snap: LockSnapshot,
  maxAgeMs: number = MAX_AGE_MS,
): Promise<'taken' | 'not-stale' | 'busy'> {
  const guard = await takeGuard(lock);
  if (!guard) return 'busy';
  try {
    await sweepAside(lock, maxAgeMs);
    const now = await snapshot(lock);
    if (!now || !sameFile(now, snap) || !judge(now, maxAgeMs)) return 'not-stale';
    const moved = aside(lock);
    try {
      await rename(lock, moved);
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'not-stale' : 'busy';
    }
    const st = await stat(moved, { bigint: true }).catch(() => null);
    if (st && sameFile(st, snap)) {
      await rm(moved, { force: true }).catch(() => {});
      return 'taken';
    }
    // The file moved was never checked and may be live; it stays under its aside name.
    return 'busy';
  } finally {
    await guard.release();
  }
}

/** Removes the lock only if it still holds this process's PID and the file this call created. */
async function releaseLock(lock: string, id: { dev: bigint; ino: bigint }): Promise<void> {
  const until = Date.now() + RELEASE_WAIT_MS;
  let guard = await takeGuard(lock);
  while (!guard && Date.now() < until) {
    await sleep(20);
    guard = await takeGuard(lock);
  }
  // No guard in time: leave the lock to go stale rather than remove it unchecked.
  if (!guard) return;
  try {
    const now = await snapshot(lock);
    let pid: unknown;
    try {
      pid = JSON.parse(now?.content ?? '').pid;
    } catch {
      // Not ours.
    }
    if (now && pid === process.pid && sameFile(now, id)) await rm(lock, { force: true }).catch(() => {});
  } finally {
    await guard.release();
  }
}

/**
 * Runs `fn` holding `<path>.lock`. Unlike `withLock`, a waiter never runs `fn` unlocked: on timeout it
 * returns `{ locked: false }`. A lock whose PID is dead, or older than `maxAgeMs`, is taken over.
 */
export async function withInstallLock<T>(
  path: string,
  fn: () => Promise<T>,
  opts: InstallLockOptions = {},
): Promise<{ locked: true; value: T } | { locked: false; reason: string; summary: string }> {
  const lock = `${path}.lock`;
  const maxAgeMs = opts.maxAgeMs ?? MAX_AGE_MS;
  const deadline = Date.now() + (opts.timeoutMs ?? TIMEOUT_MS);
  await mkdir(dirname(lock), { recursive: true }).catch(() => {});
  let id: { dev: bigint; ino: bigint };
  for (;;) {
    try {
      const fh = await open(lock, 'wx');
      try {
        id = await fh.stat({ bigint: true });
        await fh.writeFile(JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
      } finally {
        await fh.close();
      }
      break;
    } catch (err) {
      // `summary` is the reason without the error's own text, which is free text a log must not carry above DEBUG.
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
        return {
          locked: false,
          reason: `cannot create ${lock}: ${(err as Error).message}`,
          summary: `cannot create ${lock}`,
        };
      }
    }
    const snap = await snapshot(lock);
    if (!snap) continue;
    if (judge(snap, maxAgeMs)) {
      const taken = await takeOverStale(lock, snap, maxAgeMs);
      if (taken === 'taken' || (taken === 'not-stale' && Date.now() < deadline)) continue;
    }
    if (Date.now() >= deadline)
      return { locked: false, reason: `timed out waiting for ${lock}`, summary: `timed out waiting for ${lock}` };
    await sleep(opts.pollMs ?? POLL_MS);
  }
  try {
    return { locked: true, value: await fn() };
  } finally {
    await releaseLock(lock, id);
  }
}
