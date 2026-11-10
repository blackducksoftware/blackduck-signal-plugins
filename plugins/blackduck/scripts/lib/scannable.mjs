// @ts-check
import { access, realpath, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { basename, sep } from 'node:path';

/** @typedef {import('./types.mjs').Scannability} Scannability */

// Sigma 2026.9.1 skips files of this size or more, and prints nothing when it does.
export const MAX_SCAN_BYTES = 2 * 1024 * 1024;
const EXCLUDED_SEGMENTS = new Set(['vendor', 'node_modules']);
// Case-sensitive, like Sigma: `a.Test.js` and `test.js` are analysed.
const TEST_NAME = [/[._-](test|spec)\.(js|jsx|mjs|cjs|ts|tsx)$/, /_test\.go$/];

/**
 * Decides whether Sigma will really analyse a file. Sigma returns "Found 0 defects" for a file
 * it skips, so a skipped file must never be counted clean. Reports the real path because Sigma
 * does not follow a file symlink and names every issue by its real path.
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
  if (realPath.split(sep).some((s) => EXCLUDED_SEGMENTS.has(s))) return { scannable: false, reason: 'vendored' };
  if (info.size >= MAX_SCAN_BYTES) return { scannable: false, reason: 'too large' };
  if (TEST_NAME.some((re) => re.test(basename(realPath)))) return { scannable: false, reason: 'test file' };
  return { scannable: true, realPath };
}
