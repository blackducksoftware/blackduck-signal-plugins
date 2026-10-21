import { appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const logPath = (base = tmpdir()) => join(base, 'blackduck-sigma.log');

// Opt-in (BLACKDUCK_SAST_DEBUG=1). One line per entry; a logging failure must never break the hook.
export async function debugLog(env, message, base = tmpdir()) {
  const flag = env?.BLACKDUCK_SAST_DEBUG;
  if (!flag || flag === '0') return;
  try {
    const line = `${new Date().toISOString()} ${String(message).replace(/\s*\n\s*/g, ' ')}\n`;
    await appendFile(logPath(base), line);
  } catch {
    /* ignore */
  }
}
