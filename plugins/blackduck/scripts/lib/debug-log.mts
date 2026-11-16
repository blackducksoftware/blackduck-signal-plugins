import { appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Env } from './types.mts';

export const logPath = (base: string = tmpdir()) => join(base, 'blackduck-sigma.log');

// Opt-in (BLACKDUCK_SAST_DEBUG=1). One line per entry; a logging failure must never break the hook.
export async function debugLog(env: Env | undefined, message: unknown, base: string = tmpdir()): Promise<void> {
  const flag = env?.BLACKDUCK_SAST_DEBUG;
  if (!flag || flag === '0') return;
  try {
    const line = `${new Date().toISOString()} ${String(message).replace(/\s*\n\s*/g, ' ')}\n`;
    await appendFile(logPath(base), line);
  } catch {
    /* ignore */
  }
}
