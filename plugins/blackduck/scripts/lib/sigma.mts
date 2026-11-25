// Scans through Bridge's sigma-execution workflow, with the Sigma that resolveSigma finds.
import { access, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findBridge, requireWorkflow, runStage } from './bridge.mts';
import { resolveSigma } from './sigma-install.mts';
import type { Coverage, Env, Issue, ScanResult } from './types.mts';

const DEFAULT_TIMEOUT_MS = 60_000;
const STAGE = 'sigma-execution';
/** The first version that appends no directory to the scan when `project.directory` is unset. */
export const MIN_SIGMA_EXECUTION = '0.0.13';

type Log = (msg: string) => Promise<void>;
const noLog: Log = async () => {};

// `result` is Sigma's JSON output; unchecked, so it is validated below.
export function parseResult(result: any): Issue[] {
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

const MISSING_LINE = /WARNING: No such file or directory \(os error 2\): (.+)$/;

/**
 * Sigma's console output: the input paths it warned were missing, and the total of its `Identified`
 * table (files analysed per language). Null when Sigma printed no such table.
 */
export function parseConsole(stdout: string): { missing: string[]; identified: number | null } {
  const lines = stdout.split(/\r?\n/);
  const missing = lines.flatMap((l) => l.match(MISSING_LINE)?.[1]?.trim() ?? []);
  const at = lines.findIndex((l) => l.trim() === 'Identified');
  if (at < 0) return { missing, identified: null };
  let identified = 0;
  let inTable = false;
  // Only the first table after the heading: with findings, an issue table follows that must not be summed.
  for (const line of lines.slice(at + 1)) {
    const row = line.trim();
    if (row.startsWith('│') || row.startsWith('├')) {
      inTable = true;
      const count = Number(row.split('│').filter((c) => c.trim()).at(-1)?.trim());
      if (row.startsWith('│') && Number.isInteger(count)) identified += count;
    } else if (inTable) {
      break;
    }
  }
  return { missing, identified };
}

const exists = (path: string): Promise<boolean> =>
  access(path).then(
    () => true,
    () => false,
  );

/** The newest console files Bridge saved for Sigma under its home. */
async function readConsole(home: string): Promise<{ stdout: string; stderr: string }> {
  const dir = join(home, 'sigma_execution');
  const names = (await readdir(dir).catch(() => [] as string[])).sort();
  const read = (suffix: string) => {
    const name = names.filter((n) => n.endsWith(suffix)).at(-1);
    return name ? readFile(join(dir, name), 'utf8').catch(() => '') : Promise.resolve('');
  };
  return { stdout: await read('-stdout'), stderr: await read('-stderr') };
}

/** Bridge appends `sigma.args` unescaped, so a path holding any of these cannot be quoted safely. */
const UNSAFE = /["\\\n\r]|\$\{/;

const tail = (text: string, n: number) => text.trimEnd().split('\n').slice(-n).join('\n');

export type SigmaBatchOptions = {
  timeoutMs?: number;
  env?: Env;
  workspaceRoot?: string;
  log?: Log;
  /** How long to wait for an install for this workspace that is still running; the wait comes out of `timeoutMs`. */
  installWaitMs?: number;
};

/**
 * Scans many files in one sigma-execution run. Always resolves: { status: 'ok', issues, coverage } |
 * 'no_sigma' | 'installing' | 'not_installed' | 'crash' | 'not_found' | 'timeout' | 'error'. Issue paths are Sigma's absolute real paths.
 */
export async function runSigmaBatch(paths: string[], opts: SigmaBatchOptions = {}): Promise<ScanResult> {
  const { timeoutMs = DEFAULT_TIMEOUT_MS, env = process.env, workspaceRoot = process.cwd(), log = noLog, installWaitMs = 0 } = opts;
  const unsafe = paths.filter((p) => UNSAFE.test(p));
  const safe = paths.filter((p) => !UNSAFE.test(p));
  const coverage: Coverage = { requested: safe.length, identified: null, missing: [], unsafe };
  // With no paths Sigma scans its working directory, so an empty list is never passed.
  if (safe.length === 0) return { status: 'ok', issues: [], coverage: { ...coverage, identified: 0 } };

  const resolveStart = Date.now();
  const sigma = await resolveSigma(env, workspaceRoot, log, { waitMs: installWaitMs });
  const waitedMs = Date.now() - resolveStart;
  if ('pending' in sigma) return { status: sigma.pending };
  if ('missing' in sigma) return { status: 'no_sigma', missing: sigma.missing, failures: sigma.failures };
  const bridge = await findBridge(env);
  const workflow = await requireWorkflow(env, STAGE, MIN_SIGMA_EXECUTION);
  const missing: string[] = [];
  const failures: string[] = [];
  if ('missing' in bridge) {
    missing.push(...bridge.missing);
    failures.push('Black Duck MCP Bridge CLI not found');
  }
  if ('missing' in workflow) {
    missing.push(workflow.missing);
    failures.push(workflow.failure);
  }
  if ('missing' in bridge || 'missing' in workflow) return { status: 'no_sigma', missing, failures };
  const { stage } = workflow;

  const outDir = await mkdtemp(join(tmpdir(), 'bd-sigma-'));
  const resultFile = join(outDir, 'result.json');
  try {
    const data = {
      sigma: {
        execution: { path: sigma.path },
        result: { format: 'json', filePath: resultFile },
        args: ['--make-paths-absolute', ...safe.map((p) => `"${p}"`)].join(' '),
      },
    };
    const scanTimeoutMs = Math.max(1, timeoutMs - waitedMs);
    await log(`sigma ${sigma.path} source ${sigma.source} stage ${stage} requested ${safe.length} timeout ${scanTimeoutMs}`);
    let output = { stdout: '', stderr: '' };
    const run = await runStage(bridge.path, stage, data, {
      env,
      timeoutMs: scanTimeoutMs,
      log,
      readHome: async (home) => void (output = await readConsole(home)),
    });
    await log(`console ${output.stdout || '(none)'}`);
    if (run.timedOut) return { status: 'timeout' };

    const exitCode = run.out?.data?.sigma?.exitCode;
    const hasResult = await exists(resultFile);
    if (run.exit !== 0) {
      if (exitCode === undefined && /fork\/exec .*: no such file or directory/.test(run.stdout)) return { status: 'not_found' };
      // Bridge reports a Sigma killed by a signal as exit code -1.
      if (!hasResult && typeof exitCode === 'number' && (exitCode < 0 || exitCode >= 128)) {
        // The crash message is the last stderr line, so keep the tail.
        return { status: 'crash', detail: tail(output.stderr || run.stdout, 3).slice(-500) };
      }
      const why = tail(output.stderr || run.stderr || run.stdout, 3).slice(-500);
      return { status: 'error', detail: `${STAGE} exited ${run.exit ?? '-'} (Sigma exit ${exitCode ?? '-'}): ${why}` };
    }

    let raw;
    try {
      raw = await readFile(resultFile, 'utf8');
    } catch {
      return { status: 'error', detail: 'sigma produced no output file' };
    }
    await log(`result ${raw}`);
    let issues: Issue[];
    try {
      issues = parseResult(JSON.parse(raw));
    } catch (e) {
      return { status: 'error', detail: e instanceof Error ? e.message : String(e) };
    }
    const seen = parseConsole(output.stdout);
    const result: ScanResult = { status: 'ok', issues, coverage: { ...coverage, ...seen } };
    return sigma.source === 'fallback' ? { ...result, warning: sigma.warning } : result;
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
}
