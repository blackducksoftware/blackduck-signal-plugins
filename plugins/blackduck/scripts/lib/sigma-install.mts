// Obtains Sigma through Bridge's polaris-install-tools for the Polaris project /scan linked, and
// records where it went so each Stop can scan with it.
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { blackduckHome, cacheDir, findBridge, findWorkflow, mcpHome, runStage, sanitize } from './bridge.mts';
import { waitForInstallLock, withInstallLock, type InstallLockOptions } from './install-lock.mts';
import type { Env, InstallOutcome, SigmaResolution } from './types.mts';

type Log = (msg: string) => Promise<void>;

export type ScanLink = { applicationName: string; projectName: string; branchName: string };

export type InstallOptions = { timeoutMs?: number; lock?: InstallLockOptions };

const INSTALL_TIMEOUT_MS = 300_000;
const STOP_WAIT_MS = 60_000;
const DOWNLOAD_MARK = 'Beginning download for sigma';

const sha16 = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 16);
const isFile = (path: string) => stat(path).then((s) => s.isFile(), () => false);
const noLog: Log = async () => {};

export async function scanLinkPath(env: Env, workspaceRoot: string): Promise<string> {
  const canonical = await realpath(resolve(workspaceRoot)).catch(() => resolve(workspaceRoot));
  const name = basename(canonical).replace(/[^A-Za-z0-9._-]/g, '_');
  return join(mcpHome(env), 'projects', `${name}-${sha16(canonical)}`, 'polaris', 'polaris-init-state.json');
}

/** The application and project /scan linked this workspace to, or null before /scan has run. */
export async function readScanLink(env: Env, workspaceRoot: string): Promise<ScanLink | null> {
  const doc = await readFile(await scanLinkPath(env, workspaceRoot), 'utf8').then((s) => JSON.parse(s), () => null);
  const { applicationName, projectName, username } = doc ?? {};
  if (![applicationName, projectName, username].every((v) => typeof v === 'string' && v !== '')) return null;
  return { applicationName, projectName, branchName: `bdagent_${username}` };
}

const hookDir = (env: Env) => join(blackduckHome(env), 'hook');
export const recordPath = (env: Env) => join(hookDir(env), 'sigma.json');
export const installLockPath = (env: Env) => join(hookDir(env), 'sigma-install');

export const recordKey = (serverUrl: string, link: ScanLink) =>
  sha16(`${serverUrl}\n${link.applicationName}\n${link.projectName}`);

/** `failed` is set by an install that failed after this Sigma was installed; the path is kept for the fallback. */
type InstallRecord = { path?: string; version?: string; installedAt?: string; failed?: { at: string; detail: string } };

const readRecords = (env: Env): Promise<Record<string, InstallRecord>> =>
  readFile(recordPath(env), 'utf8').then((s) => JSON.parse(s) ?? {}, () => ({}));

/** Not locked against other writers: callers hold the install lock. */
async function writeRecord(env: Env, key: string, update: (old: InstallRecord) => InstallRecord): Promise<void> {
  await mkdir(hookDir(env), { recursive: true });
  const all = await readRecords(env);
  all[key] = update(all[key] ?? {});
  const tmp = `${recordPath(env)}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(all, null, 2));
    await rename(tmp, recordPath(env));
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}

const tail = (text: string, n = 20) => text.trimEnd().split('\n').slice(-n).join('\n');

/** The record key for this workspace, or why there is none. */
async function target(env: Env, workspaceRoot: string) {
  const serverUrl = sanitize(env.POLARIS_SERVER_URL);
  const token = sanitize(env.POLARIS_ACCESS_TOKEN);
  const link = await readScanLink(env, workspaceRoot);
  return { serverUrl, token, link, key: serverUrl && link ? recordKey(serverUrl, link) : null };
}

export async function installSigma(env: Env, workspaceRoot: string, log: Log = noLog, opts: InstallOptions = {}): Promise<InstallOutcome> {
  const { serverUrl, token, link, key } = await target(env, workspaceRoot);
  const missing: string[] = [];
  const failures: string[] = [];
  if (!serverUrl) failures.push('POLARIS_SERVER_URL is not set');
  if (!token) failures.push('POLARIS_ACCESS_TOKEN is not set');
  if (!link) {
    missing.push(await scanLinkPath(env, workspaceRoot));
    failures.push('this workspace is not linked to a Polaris project (run /scan)');
  }
  const bridge = await findBridge(env);
  if ('missing' in bridge) {
    missing.push(...bridge.missing);
    failures.push('Black Duck MCP Bridge CLI not found');
  }
  const stage = await findWorkflow(env, 'polaris-install-tools');
  if (!stage) {
    missing.push(join(cacheDir(env), 'workflows', 'polaris-install-tools'));
    failures.push('polaris-install-tools workflow not installed by the Black Duck MCP');
  }
  if (!serverUrl || !token || !link || !key || 'missing' in bridge || !stage) {
    await log(`install skipped: ${failures.join('; ')}`);
    return { ok: false, missing, failures };
  }

  const data = {
    polaris: {
      serverUrl,
      application: { name: link.applicationName },
      project: { name: link.projectName },
      branch: { name: link.branchName },
      onboarding: true,
      core: { install: { tools: ['sigma'] } },
    },
  };
  const started = Date.now();
  const locked = await withInstallLock(
    installLockPath(env),
    async (): Promise<InstallOutcome> => {
      await log(`bridge ${bridge.path} (${bridge.version}) stage ${stage} server ${serverUrl}`);
      const timeoutMs = opts.timeoutMs ?? INSTALL_TIMEOUT_MS;
      const run = await runStage(bridge.path, stage, data, { env, timeoutMs, secretEnv: { BRIDGE_polaris_accessToken: token } });
      const sigma = run.out?.data?.sigma;
      const path = sigma?.execution?.path;
      if (run.exit === 0 && typeof path === 'string' && (await isFile(path))) {
        const version = typeof sigma.id === 'string' ? sigma.id.replace(/^sigma:/, '') : 'unknown';
        const downloaded = run.stdout.includes(DOWNLOAD_MARK);
        await writeRecord(env, key, () => ({ path, version, installedAt: new Date().toISOString() }));
        await log(`installed ${path} version ${version} (${downloaded ? 'downloaded' : 'already installed'}) in ${Date.now() - started} ms`);
        return { ok: true, path, version, downloaded };
      }
      const detail = run.timedOut ? `timed out after ${timeoutMs} ms` : tail(run.stdout || run.stderr);
      await writeRecord(env, key, (old) => ({ ...old, failed: { at: new Date().toISOString(), detail: tail(detail, 1) } }));
      await log(`install failed exit ${run.exit ?? '-'}: ${detail}`);
      return { ok: false, exit: run.exit, detail, missing, failures: [`polaris-install-tools exited ${run.exit ?? '-'}${run.timedOut ? ' (timeout)' : ''}`] };
    },
    opts.lock,
  );
  if (locked.locked) return locked.value;
  await log(`install failed: ${locked.reason}`);
  return { ok: false, missing, failures: [locked.reason] };
}

async function recorded(env: Env, workspaceRoot: string): Promise<(InstallRecord & { path: string }) | null> {
  const { key } = await target(env, workspaceRoot);
  if (!key) return null;
  const rec = (await readRecords(env))[key];
  return rec && typeof rec.path === 'string' && (await isFile(rec.path)) ? (rec as InstallRecord & { path: string }) : null;
}

const fallback = (rec: InstallRecord & { path: string }, why: string): SigmaResolution => ({
  path: rec.path,
  version: rec.version ?? 'unknown',
  source: 'fallback',
  warning: `Black Duck: the Sigma version could not be confirmed with Polaris (${why}); scanned with the last installed Sigma ${rec.version ?? 'unknown'}.`,
});

/** The Sigma a Stop scans with: the override, the recorded install, a fresh install, or the last good one. */
export async function resolveSigma(env: Env, workspaceRoot: string, log: Log = noLog, opts: InstallOptions & { waitMs?: number } = {}): Promise<SigmaResolution> {
  const override = sanitize(env.BLACKDUCK_SIGMA_PATH);
  if (override) {
    if (await isFile(override)) return { path: override, source: 'override' };
    return { missing: [override], failures: ['BLACKDUCK_SIGMA_PATH does not name a file'] };
  }
  // A SessionStart install still running finishes first.
  await waitForInstallLock(installLockPath(env), opts.waitMs ?? STOP_WAIT_MS, opts.lock);
  const rec = await recorded(env, workspaceRoot);
  if (rec && !rec.failed) return { path: rec.path, version: rec.version ?? 'unknown', source: 'installed' };
  if (rec?.failed) {
    await log(`using last installed Sigma ${rec.path}`);
    return fallback(rec, rec.failed.detail);
  }

  const outcome = await installSigma(env, workspaceRoot, log, opts);
  if (outcome.ok) return { path: outcome.path, version: outcome.version, source: 'installed' };
  const last = await recorded(env, workspaceRoot);
  if (last) {
    await log(`using last installed Sigma ${last.path}`);
    return fallback(last, outcome.detail ? tail(outcome.detail, 1) : outcome.failures.join('; '));
  }
  return { missing: outcome.missing, failures: outcome.failures };
}
