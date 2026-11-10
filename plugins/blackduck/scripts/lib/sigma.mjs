// @ts-check
import { execFile } from 'node:child_process';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const SIGMA_PATH = '/Users/luisp/.blackduck/bridge/tools/sigma/2026.9.1/sigma';
const DEFAULT_TIMEOUT_MS = 60_000;

/**
 * @param {any} result Sigma's JSON output; unchecked, so it is validated below.
 * @returns {import('./types.mjs').Issue[]}
 */
export function parseResult(result) {
  const issues = result?.issues?.issues;
  if (!Array.isArray(issues)) {
    throw new Error('Unexpected sigma output: missing issues.issues');
  }
  return issues.map((issue) => ({
    id: issue.check_id,
    fingerprint: issue.fingerprint,
    title: issue.summary,
    severity: String(issue.severity?.level ?? 'info').toLowerCase(),
    cwe: issue.taxonomies?.cwe ?? [],
    file: issue.filepath,
    startLine: issue.location.start.line,
    endLine: issue.location.end.line,
    message: issue.desc,
    remediation: issue.remediation,
  }));
}

/**
 * @param {string} file
 * @param {string[]} args
 * @param {number} timeoutMs
 * @returns {Promise<{ err: import('node:child_process').ExecFileException | null, stderr: string }>}
 */
function exec(file, args, timeoutMs) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, _stdout, stderr) =>
      resolve({ err, stderr: String(stderr ?? '') }),
    );
  });
}

/**
 * @param {string} path
 * @returns {Promise<boolean>}
 */
const exists = (path) =>
  access(path).then(
    () => true,
    () => false,
  );

// Scans many files in one call. Always resolves: { status: 'ok', issues } | 'crash' + detail |
// 'not_found' | 'timeout' | 'error' + detail. Issue paths are Sigma's absolute real paths.
/**
 * @param {string[]} paths
 * @param {{ sigmaPath?: string, timeoutMs?: number }} [options]
 * @returns {Promise<import('./types.mjs').ScanResult>}
 */
export async function runSigmaBatch(paths, { sigmaPath = SIGMA_PATH, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const outDir = await mkdtemp(join(tmpdir(), 'bd-sigma-'));
  const outFile = join(outDir, 'result.json');
  try {
    const { err, stderr } = await exec(
      sigmaPath,
      ['analyze', '--make-paths-absolute', '-o', outFile, ...paths],
      timeoutMs,
    );
    if (err?.code === 'ENOENT') return { status: 'not_found' };
    // Before the crash check: a timeout kill also carries signal SIGTERM.
    if (err?.killed) return { status: 'timeout' };
    if (err?.code === 'E2BIG') return { status: 'error', detail: `too many files for one Sigma call (${paths.length})` };
    if (err && !(await exists(outFile)) && (err.signal || (typeof err.code === 'number' && err.code >= 128))) {
      // The crash message is the last stderr line, so keep the tail.
      return { status: 'crash', detail: (stderr || err.message).slice(-500) };
    }
    if (err) return { status: 'error', detail: (stderr || err.message).slice(0, 500) };

    let raw;
    try {
      raw = await readFile(outFile, 'utf8');
    } catch {
      return { status: 'error', detail: 'sigma produced no output file' };
    }
    try {
      return { status: 'ok', issues: parseResult(JSON.parse(raw)) };
    } catch (e) {
      return { status: 'error', detail: e instanceof Error ? e.message : String(e) };
    }
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
}

/**
 * @param {string} filePath
 * @param {{ sigmaPath?: string, timeoutMs?: number }} [options]
 * @returns {Promise<import('./types.mjs').ScanResult>}
 */
export const runSigma = (filePath, options) => runSigmaBatch([filePath], options);
