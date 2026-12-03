// Scans through Bridge's sigma-execution workflow, with the Sigma that resolveSigma finds.
import { access, readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { findBridge, requireWorkflow, runStage } from './bridge.mts';
import { noLogger, type Logger } from './log.mts';
import { makeScratch } from './scratch.mts';
import { LAST_INSTALL_FAILED, resolveSigma } from './sigma-install.mts';
import { stateRoot } from './state.mts';
import type { Coverage, Env, Issue, ScanResult } from './types.mts';

const DEFAULT_TIMEOUT_MS = 60_000;
const STAGE = 'sigma-execution';
/** The first version that appends no directory to the scan when `project.directory` is unset. */
export const MIN_SIGMA_EXECUTION = '0.0.13';

// `result` is Sigma's JSON output; the issues list is checked below.
export function parseResult(result: unknown): Issue[] {
  const issues = (result as { issues?: { issues?: unknown } } | null)?.issues?.issues;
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
      const count = Number(
        row
          .split('│')
          .filter((c) => c.trim())
          .at(-1)
          ?.trim(),
      );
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

/**
 * Bridge splits `sigma.args` itself and passes each quoted path on unchanged, except that it turns every `\` into `/`
 * (Bridge 3.0.199, sigma-execution 0.0.13; probes 2026-12-03). A `"` ends the quoted path and Bridge fails. Off Windows
 * a `\` belongs to the file name, so the `/` would name a different file.
 */
export const unsafePath = (path: string, platform: string = process.platform): boolean =>
  path.includes('"') || (platform !== 'win32' && path.includes('\\'));

/**
 * One key for every form of a Windows path that Sigma may write: `\\?\C:\…`, `\\?\UNC\server\share\…`, `C:\…` or `C:/…`, in
 * any case. Elsewhere the path itself.
 */
export function pathKey(path: string, platform: string = process.platform): string {
  if (platform !== 'win32') return path;
  return path
    .replace(/^\\\\\?\\UNC\\/i, '\\\\')
    .replace(/^\\\\\?\\/, '')
    .replaceAll('\\', '/')
    .toLowerCase();
}

const tail = (text: string, n: number) => text.trimEnd().split('\n').slice(-n).join('\n');

export type SigmaBatchOptions = {
  timeoutMs?: number;
  env?: Env;
  workspaceRoot?: string;
  /** The event's logger: one INFO, WARN or ERROR summary per call, and Sigma's own output at raw DEBUG. */
  log?: Logger;
  /** How long to wait for an install for this workspace that is still running; the wait comes out of `timeoutMs`. */
  installWaitMs?: number;
  /** The OS the paths belong to; `process.platform` unless a test sets one. */
  platform?: string;
};

type Ran = { bridgeExit?: number | null; sigmaExit?: unknown; identified?: number | null };

/**
 * Scans many files in one sigma-execution run. Always resolves: { status: 'ok', issues, coverage } |
 * 'no_sigma' | 'installing' | 'not_installed' | 'crash' | 'not_found' | 'timeout' | 'error'. Issue and missing paths are the
 * given paths where Sigma's path matches one (`pathKey`), else Sigma's own.
 */
export async function runSigmaBatch(paths: string[], opts: SigmaBatchOptions = {}): Promise<ScanResult> {
  const {
    timeoutMs = DEFAULT_TIMEOUT_MS,
    env = process.env,
    workspaceRoot = process.cwd(),
    log: logger = noLogger,
    installWaitMs = 0,
    platform = process.platform,
  } = opts;
  const unsafe = paths.filter((p) => unsafePath(p, platform));
  const safe = paths.filter((p) => !unsafePath(p, platform));
  // Sigma reports the paths it canonicalised; each one is returned as the path it was given, which the caller matches on.
  const given = new Map<string, string>();
  for (const p of safe) if (!given.has(pathKey(p, platform))) given.set(pathKey(p, platform), p);
  const asGiven = (p: string) => given.get(pathKey(p, platform)) ?? p;
  const coverage: Coverage = { requested: safe.length, identified: null, missing: [], unsafe };
  // With no paths Sigma scans its working directory, so an empty list is never passed.
  if (safe.length === 0) return { status: 'ok', issues: [], coverage: { ...coverage, identified: 0 } };

  const started = Date.now();
  const sigma = await resolveSigma(env, workspaceRoot, logger, { waitMs: installWaitMs });
  const waitedMs = Date.now() - started;
  // The detail of a failed install is Bridge's text, so the entries above DEBUG name the failure without it.
  const notRun = async (
    status: string,
    level: 'info' | 'warn' | 'error',
    failures?: string[],
    installDetail?: string,
  ) => {
    const shown = failures?.map((f) =>
      installDetail !== undefined && f.startsWith(LAST_INSTALL_FAILED) ? LAST_INSTALL_FAILED : f,
    );
    await logger[level](`Sigma scan: not run, status=${status}${shown?.length ? ` (${shown.join('; ')})` : ''}`);
    if (installDetail !== undefined) await logger.debug(`Sigma install failure detail: ${installDetail}`);
  };
  if ('pending' in sigma) {
    await notRun(sigma.pending, sigma.pending === 'installing' ? 'info' : 'warn');
    return { status: sigma.pending };
  }
  if ('missing' in sigma) {
    await notRun('no_sigma', 'error', sigma.failures, sigma.installDetail);
    return { status: 'no_sigma', missing: sigma.missing, failures: sigma.failures };
  }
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
  if ('missing' in bridge || 'missing' in workflow) {
    await notRun('no_sigma', 'error', failures);
    return { status: 'no_sigma', missing, failures };
  }
  const { stage } = workflow;

  // One summary for every way a run can end.
  const finish = async (result: ScanResult, ran: Ran = {}): Promise<ScanResult> => {
    const exit = (v: unknown) => (typeof v === 'number' ? String(v) : '-');
    const level = result.status === 'ok' ? 'info' : result.status === 'not_found' ? 'error' : 'warn';
    const found = result.status === 'ok' ? String(result.issues.length) : '-';
    await logger[level](
      `Sigma scan: sigma=${sigma.path} source=${sigma.source} given=${safe.length} scanned=${ran.identified ?? '?'} findings=${found} ` +
        `exit=${exit(ran.bridgeExit)}/${exit(ran.sigmaExit)} status=${result.status} in ${Date.now() - started} ms`,
    );
    return result;
  };

  const outDir = await makeScratch(stateRoot(env));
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
    await logger.debug(
      `Sigma batch: ${sigma.path} source ${sigma.source} stage ${stage} requested ${safe.length} timeout ${scanTimeoutMs}`,
    );
    let output = { stdout: '', stderr: '' };
    const run = await runStage(bridge.path, stage, data, {
      env,
      timeoutMs: scanTimeoutMs,
      scratchRoot: stateRoot(env),
      log: (m) => logger.debug(`Sigma ${m}`),
      readHome: async (home) => {
        output = await readConsole(home);
      },
    });
    // Sigma's own output is the one place code may appear, and only here at DEBUG.
    await logger.debug(`Sigma console stdout:\n${output.stdout || '(none)'}`, { raw: true });
    if (output.stderr) await logger.debug(`Sigma console stderr:\n${output.stderr}`, { raw: true });
    const exitCode = (run.out as { data?: { sigma?: { exitCode?: unknown } } } | null)?.data?.sigma?.exitCode;
    const ran: Ran = { bridgeExit: run.exit, sigmaExit: exitCode };
    if (run.timedOut) return finish({ status: 'timeout' }, ran);

    const hasResult = await exists(resultFile);
    if (run.exit !== 0) {
      if (exitCode === undefined && /fork\/exec .*: no such file or directory/.test(run.stdout))
        return finish({ status: 'not_found' }, ran);
      // Bridge reports a Sigma killed by a signal as exit code -1.
      if (!hasResult && typeof exitCode === 'number' && (exitCode < 0 || exitCode >= 128)) {
        // The crash message is the last stderr line, so keep the tail.
        return finish({ status: 'crash', detail: tail(output.stderr || run.stdout, 3).slice(-500) }, ran);
      }
      const why = tail(output.stderr || run.stderr || run.stdout, 3).slice(-500);
      return finish(
        { status: 'error', detail: `${STAGE} exited ${run.exit ?? '-'} (Sigma exit ${exitCode ?? '-'}): ${why}` },
        ran,
      );
    }

    let raw: string;
    try {
      raw = await readFile(resultFile, 'utf8');
    } catch {
      return finish({ status: 'error', detail: 'sigma produced no output file' }, ran);
    }
    await logger.debug(`Sigma result:\n${raw}`, { raw: true });
    let issues: Issue[];
    try {
      issues = parseResult(JSON.parse(raw)).map((i) => ({ ...i, file: asGiven(i.file) }));
    } catch (e) {
      return finish({ status: 'error', detail: e instanceof Error ? e.message : String(e) }, ran);
    }
    const seen = parseConsole(output.stdout);
    const result: ScanResult = {
      status: 'ok',
      issues,
      coverage: { ...coverage, ...seen, missing: seen.missing.map(asGiven) },
    };
    return finish(sigma.source === 'fallback' ? { ...result, warning: sigma.warning } : result, {
      ...ran,
      identified: seen.identified,
    });
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
}
