import { access, realpath, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import type { Scannability } from './types.mts';

/**
 * Rejects a file Sigma cannot be given: missing, unreadable or empty. Sigma's own skip rules
 * are left to Sigma. Reports the real path because Sigma does not follow a file symlink and
 * names every issue by its real path.
 */
export async function classify(file: string): Promise<Scannability> {
  let realPath: string;
  try {
    realPath = await realpath(file);
  } catch {
    return { scannable: false, reason: 'missing' };
  }
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(realPath);
    await access(realPath, constants.R_OK);
  } catch {
    return { scannable: false, reason: 'unreadable' };
  }
  if (!info.isFile()) return { scannable: false, reason: 'unreadable' };
  if (info.size === 0) return { scannable: false, reason: 'empty' };
  return { scannable: true, realPath };
}
