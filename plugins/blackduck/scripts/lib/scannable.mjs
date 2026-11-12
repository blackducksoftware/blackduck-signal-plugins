// @ts-check
import { access, realpath, stat } from 'node:fs/promises';
import { constants } from 'node:fs';

/** @typedef {import('./types.mjs').Scannability} Scannability */

/**
 * Rejects a file Sigma cannot be given: missing, unreadable or empty. Sigma's own skip rules
 * are left to Sigma. Reports the real path because Sigma does not follow a file symlink and
 * names every issue by its real path.
 * @param {string} file
 * @returns {Promise<Scannability>}
 */
export async function classify(file) {
  let realPath;
  try {
    realPath = await realpath(file);
  } catch {
    return { scannable: false, reason: 'missing' };
  }
  let info;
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
