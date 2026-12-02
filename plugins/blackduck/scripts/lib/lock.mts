import { mkdir, open, rm, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

/** The part of a hook logger a lock needs. */
export type LockLogger = { warn(msg: string): Promise<void>; debug(msg: string): Promise<void> };
export type LockOptions = { staleMs?: number; timeoutMs?: number; logger?: LockLogger };

const STALE_MS = 10_000;
const TIMEOUT_MS = 5_000;

const jitter = () => 5 + Math.floor(Math.random() * 46);

/**
 * Runs `fn` holding `path + '.lock'` (an exclusive create). Not re-entrant: code that holds a lock must not ask for it again.
 * A lock older than `staleMs` is taken over when it can be removed; after `timeoutMs` `fn` runs unlocked, since a lost
 * update beats a hung hook.
 */
export async function withLock<T>(path: string, fn: () => Promise<T>, opts: LockOptions = {}): Promise<T> {
  const lock = `${path}.lock`;
  const staleMs = opts.staleMs ?? STALE_MS;
  const timeoutMs = opts.timeoutMs ?? TIMEOUT_MS;
  const started = Date.now();
  const deadline = started + timeoutMs;
  let held = false;
  // Set at the first contention: a wait is time spent behind another holder, not the time to create the folder.
  let contendedAt: number | null = null;
  await mkdir(dirname(lock), { recursive: true }).catch(() => {});
  for (;;) {
    try {
      await (await open(lock, 'wx')).close();
      held = true;
      break;
    } catch (err) {
      // Anything but contention (a read-only folder, say) cannot be waited out.
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
        await opts.logger?.warn(
          `lock unavailable on ${path} (${(err as NodeJS.ErrnoException).code ?? 'unknown'}); ran unlocked`,
        );
        break;
      }
      contendedAt ??= Date.now();
    }
    const mtime = await stat(lock).then(
      (s) => s.mtimeMs,
      () => null,
    );
    // A stale lock that cannot be removed (read-only folder, a directory) is waited on like a held one.
    const cleared =
      mtime !== null &&
      Date.now() - mtime > staleMs &&
      (await rm(lock, { force: true }).then(
        () => true,
        () => false,
      ));
    if (cleared) await opts.logger?.debug(`stale lock taken over on ${path}`);
    if (Date.now() >= deadline) {
      await opts.logger?.warn(`lock timeout on ${path} after ${Date.now() - started} ms; ran unlocked`);
      break;
    }
    if (!cleared) await sleep(jitter());
  }
  if (held && contendedAt !== null) await opts.logger?.debug(`lock waited ${Date.now() - contendedAt} ms on ${path}`);
  try {
    return await fn();
  } finally {
    if (held) await rm(lock, { force: true }).catch(() => {});
  }
}
