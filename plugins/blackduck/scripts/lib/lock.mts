import { mkdir, open, rm, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

export type LockOptions = { staleMs?: number; timeoutMs?: number; log?: (msg: string) => Promise<void> };

const STALE_MS = 10_000;
const TIMEOUT_MS = 5_000;

const jitter = () => 5 + Math.floor(Math.random() * 46);

/**
 * Runs `fn` holding `path + '.lock'` (an exclusive create). Not re-entrant: code that holds a lock must not ask for it again.
 * A lock older than `staleMs` is taken over; after `timeoutMs` `fn` runs unlocked, since a lost update beats a hung hook.
 */
export async function withLock<T>(path: string, fn: () => Promise<T>, opts: LockOptions = {}): Promise<T> {
  const lock = `${path}.lock`;
  const staleMs = opts.staleMs ?? STALE_MS;
  const deadline = Date.now() + (opts.timeoutMs ?? TIMEOUT_MS);
  let held = false;
  await mkdir(dirname(lock), { recursive: true }).catch(() => {});
  for (;;) {
    try {
      await (await open(lock, 'wx')).close();
      held = true;
      break;
    } catch (err) {
      // Anything but contention (a read-only folder, say) cannot be waited out.
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
        await opts.log?.(`lock unavailable on ${path}`);
        break;
      }
    }
    const mtime = await stat(lock).then((s) => s.mtimeMs, () => null);
    if (mtime !== null && Date.now() - mtime > staleMs) {
      await rm(lock, { force: true });
      continue;
    }
    if (Date.now() >= deadline) {
      await opts.log?.(`lock timeout on ${path}`);
      break;
    }
    await sleep(jitter());
  }
  try {
    return await fn();
  } finally {
    if (held) await rm(lock, { force: true }).catch(() => {});
  }
}
