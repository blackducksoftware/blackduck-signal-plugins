import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const SIGMA_PATH = '/Users/luisp/.blackduck/bridge/tools/sigma/2026.9.1/sigma';
const DEFAULT_TIMEOUT_MS = 60_000;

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

function exec(file, args, timeoutMs) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, _stdout, stderr) =>
      resolve({ err, stderr: String(stderr ?? '') }),
    );
  });
}

// Scans one file. Always resolves: { status: 'ok', issues } | 'not_found' | 'timeout' | 'error' + detail.
export async function runSigma(filePath, { sigmaPath = SIGMA_PATH, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const outDir = await mkdtemp(join(tmpdir(), 'bd-sigma-'));
  const outFile = join(outDir, 'result.json');
  try {
    const { err, stderr } = await exec(
      sigmaPath,
      ['analyze', '--make-paths-absolute', '-o', outFile, filePath],
      timeoutMs,
    );
    if (err?.code === 'ENOENT') return { status: 'not_found' };
    if (err?.killed) return { status: 'timeout' };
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
      return { status: 'error', detail: e.message };
    }
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
}
