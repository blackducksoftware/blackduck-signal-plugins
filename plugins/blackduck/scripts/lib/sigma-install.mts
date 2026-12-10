// Obtains Sigma through Bridge's polaris-install-tools, for the Polaris project /scan linked or, before
// that, the Polaris default recommended Sigma, and records where it went so each Stop can scan with it.
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { basename, dirname, join, resolve } from 'node:path';
import {
  blackduckHome,
  findBridge,
  mcpHome,
  requireWorkflow,
  runStage,
  sanitize,
  serverOrigin,
  type BridgeLookup,
  type StageRun,
} from './bridge.mts';
import { isStale, withInstallLock, type InstallLockOptions } from './install-lock.mts';
import { noLogger, type Logger } from './log.mts';
import { stateRoot } from './state.mts';
import type { Env, InstallOutcome, SigmaResolution } from './types.mts';

/** The start of the no-Sigma failure that quotes the failed install's detail; a log writes this alone above DEBUG. */
export const LAST_INSTALL_FAILED = 'the last Sigma install failed';

export type ScanLink = { applicationName: string; projectName: string; branchName: string };

export type InstallOptions = { timeoutMs?: number; lock?: InstallLockOptions };

const INSTALL_TIMEOUT_MS = 300_000;
const VERSION_TIMEOUT_MS = 10_000;
const DOWNLOAD_MARK = 'Beginning download for sigma';
export const MIN_INSTALL_TOOLS = '0.0.22';

const sha16 = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 16);
const isFile = (path: string) =>
  stat(path).then(
    (s) => s.isFile(),
    () => false,
  );

export async function scanLinkPath(env: Env, workspaceRoot: string): Promise<string> {
  const canonical = await realpath(resolve(workspaceRoot)).catch(() => resolve(workspaceRoot));
  const name = basename(canonical).replace(/[^A-Za-z0-9._-]/g, '_');
  return join(mcpHome(env), 'projects', `${name}-${sha16(canonical)}`, 'polaris', 'polaris-init-state.json');
}

/** The application and project /scan linked this workspace to, or null before /scan has run. */
export async function readScanLink(env: Env, workspaceRoot: string): Promise<ScanLink | null> {
  const doc = await readFile(await scanLinkPath(env, workspaceRoot), 'utf8').then(
    (s) => JSON.parse(s),
    () => null,
  );
  const { applicationName, projectName, username } = doc ?? {};
  if (![applicationName, projectName, username].every((v) => typeof v === 'string' && v !== '')) return null;
  return { applicationName, projectName, branchName: `bdagent_${username}` };
}

const hookDir = (env: Env) => join(blackduckHome(env), 'hook');
export const recordPath = (env: Env) => join(hookDir(env), 'sigma.json');
export const installLockPath = (env: Env) => join(hookDir(env), 'sigma-install');

export const recordKey = (serverUrl: string, link: ScanLink) =>
  sha16(`${serverUrl}\n${link.applicationName}\n${link.projectName}`);

export const DEFAULT_KEY_TOKEN = '(polaris-default)';
/** One record entry per server, shared by every workspace with no /scan link. */
export const defaultKey = (serverUrl: string) => sha16(`${serverUrl}\n${DEFAULT_KEY_TOKEN}`);

/** Written while an install for one record key runs, so a Stop can tell whose install it would wait for. */
const markerPath = (env: Env, key: string) => join(hookDir(env), `sigma-install-${key}.pending`);

/** `failed` is set by an install that failed after this Sigma was installed; the path is kept for the fallback. */
type InstallRecord = {
  path?: string;
  version?: string;
  installedAt?: string;
  /** Set on the entry shared by workspaces with no /scan link. */
  default?: boolean;
  failed?: { at: string; detail: string };
};

/** A missing, truncated or non-object record file is no record; `logger` is told when the file exists but is unusable. */
const readRecords = async (env: Env, logger: Logger = noLogger): Promise<Record<string, InstallRecord>> => {
  const text = await readFile(recordPath(env), 'utf8').catch(() => null);
  if (text === null) return {};
  try {
    const v = JSON.parse(text);
    if (v && typeof v === 'object' && !Array.isArray(v)) return v;
  } catch {
    // Falls through to the log line below.
  }
  await logger.warn('Sigma install record unreadable, ignored');
  return {};
};

/** Not locked against other writers: callers hold the install lock. */
async function writeRecord(
  env: Env,
  key: string,
  update: (old: InstallRecord) => InstallRecord,
  logger: Logger = noLogger,
): Promise<void> {
  await mkdir(hookDir(env), { recursive: true });
  const all = await readRecords(env, logger);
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

/** Signed download URLs and the masked token tails Bridge prints must not reach the log, the record or a Stop note. */
const redact = (text: string) =>
  text.replace(/Signature=[^&\s"'<>]*/g, 'Signature=<redacted>').replace(/\*{3,}\S*/g, '****');

const tail = (text: string, n = 20) => redact(text).trimEnd().split('\n').slice(-n).join('\n');

/** The first line Bridge flagged as an error, which names the cause where the last line is only `Adapter failed`. */
const firstError = (text: string) =>
  redact(text)
    .split('\n')
    .find((l) => /\bERROR\b/.test(l))
    ?.trim();

type Prerequisites = {
  serverUrl: string | undefined;
  token: string | undefined;
  /** Null before /scan has linked the workspace: the Polaris default Sigma is then installed. */
  link: ScanLink | null;
  /** Null only when the URL is missing, which is itself a failure. */
  key: string | null;
  bridge: BridgeLookup;
  stage: string | null;
  missing: string[];
  failures: string[];
};

/** What an install needs and what the workspace's record key is. A missing /scan link is not a failure. */
async function prerequisites(env: Env, workspaceRoot: string): Promise<Prerequisites> {
  const serverUrl = sanitize(env.POLARIS_SERVER_URL);
  const token = sanitize(env.POLARIS_ACCESS_TOKEN);
  const link = await readScanLink(env, workspaceRoot);
  const missing: string[] = [];
  const failures: string[] = [];
  if (!serverUrl) failures.push('the Polaris server URL plugin setting is not configured');
  if (!token) failures.push('the Polaris access token plugin setting is not configured');
  const bridge = await findBridge(env);
  if ('missing' in bridge) {
    missing.push(...bridge.missing);
    failures.push('Black Duck MCP Bridge CLI not found');
  }
  const workflow = await requireWorkflow(env, 'polaris-install-tools', MIN_INSTALL_TOOLS);
  if ('missing' in workflow) {
    missing.push(workflow.missing);
    failures.push(workflow.failure);
  }
  if (!serverUrl || !token)
    failures.push('if the settings are set, update Claude Code to the latest version and restart it');
  const stage = 'stage' in workflow ? workflow.stage : null;
  const key = serverUrl ? (link ? recordKey(serverUrl, link) : defaultKey(serverUrl)) : null;
  return { serverUrl, token, link, key, bridge, stage, missing, failures };
}

/** The URL and the tool list install the Polaris recommended Sigma; the names, when linked, only select the project's. */
function installInput(serverUrl: string, link: ScanLink | null) {
  const core = { install: { tools: ['sigma'] } };
  if (link)
    return {
      polaris: { serverUrl, application: { name: link.applicationName }, project: { name: link.projectName }, core },
    };
  return { polaris: { serverUrl, core } };
}

/** Sigma prints `sigma <version>`; the folder Bridge installs into (`…/sigma/<version>/sigma`) is the fallback. */
async function sigmaVersion(path: string, env: Env): Promise<string> {
  const clean: Record<string, string | undefined> = { ...env };
  for (const k of Object.keys(clean)) if (/^BRIDGE_/i.test(k)) delete clean[k];
  delete clean.POLARIS_ACCESS_TOKEN;
  const printed = await new Promise<string>((done) => {
    execFile(path, ['--version'], { timeout: VERSION_TIMEOUT_MS, env: clean }, (err, stdout) =>
      done(err ? '' : String(stdout)),
    );
  });
  return printed.match(/^sigma\s+(\S+)/m)?.[1] ?? basename(dirname(path));
}

/** The Sigma a finished run installed, or null: exit 0, not timed out, and a path that names a file. */
async function installedSigma(run: StageRun, env: Env): Promise<{ path: string; version: string } | null> {
  const path = (run.out as { data?: { sigma?: { execution?: { path?: unknown } } } } | null)?.data?.sigma?.execution
    ?.path;
  if (run.exit !== 0 || run.timedOut || typeof path !== 'string' || !(await isFile(path))) return null;
  return { path, version: await sigmaVersion(path, env) };
}

async function writeMarker(env: Env, key: string): Promise<string> {
  const path = markerPath(env, key);
  await mkdir(hookDir(env), { recursive: true });
  await writeFile(path, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })).catch(() => {});
  return path;
}

async function removeMarker(path: string): Promise<void> {
  // Remove only our own marker, as the lock does.
  const doc = await readFile(path, 'utf8').then(
    (s) => JSON.parse(s),
    () => null,
  );
  if (doc?.pid === process.pid) await rm(path, { force: true }).catch(() => {});
}

export async function installSigma(
  env: Env,
  workspaceRoot: string,
  logger: Logger = noLogger,
  opts: InstallOptions = {},
): Promise<InstallOutcome> {
  const { serverUrl, token, link, key, bridge, stage, missing, failures } = await prerequisites(env, workspaceRoot);
  if (!serverUrl || !token || !key || 'missing' in bridge || !stage) {
    await logger.warn(`Sigma install skipped: ${failures.join('; ')}`);
    return { ok: false, missing, failures };
  }

  const data = installInput(serverUrl, link);
  const started = Date.now();
  const marker = await writeMarker(env, key);
  try {
    const locked = await withInstallLock(
      installLockPath(env),
      async (): Promise<InstallOutcome> => {
        // The marker's age should measure this install, not the wait for the lock.
        await writeMarker(env, key);
        await logger.debug(
          `Sigma install: bridge ${bridge.path} (${bridge.version}) stage ${stage} server ${serverOrigin(serverUrl)}`,
        );
        await logger.debug(
          link
            ? `Sigma install: mode linked ${link.applicationName}/${link.projectName}`
            : 'Sigma install: mode default (no /scan link)',
        );
        const timeoutMs = opts.timeoutMs ?? INSTALL_TIMEOUT_MS;
        const run = await runStage(bridge.path, stage, data, {
          env,
          timeoutMs,
          scratchRoot: stateRoot(env),
          secretEnv: { BRIDGE_polaris_accessToken: token },
        });
        const found = await installedSigma(run, env);
        if (found) {
          const { path, version } = found;
          const downloaded = run.stdout.includes(DOWNLOAD_MARK);
          await writeRecord(
            env,
            key,
            () => ({ path, version, installedAt: new Date().toISOString(), ...(link ? {} : { default: true }) }),
            logger,
          );
          await logger.info(
            `Sigma install: installed ${path} version ${version} (${downloaded ? 'downloaded' : 'already installed'}) in ${Date.now() - started} ms`,
          );
          return { ok: true, path, version, downloaded };
        }
        const output = run.stdout || run.stderr;
        const detail = run.timedOut ? `timed out after ${timeoutMs} ms` : tail(output);
        const cause = run.timedOut ? detail : (firstError(output) ?? tail(output, 1));
        await writeRecord(
          env,
          key,
          (old) => ({ ...old, failed: { at: new Date().toISOString(), detail: cause } }),
          logger,
        );
        const failure = `polaris-install-tools exited ${run.exit ?? '-'}${run.timedOut ? ' (timeout)' : ''}`;
        // The output tail is Bridge's text: DEBUG only.
        await logger.error(`Sigma install failed: ${failure}`);
        await logger.debug(`Sigma install output:\n${detail}`);
        return { ok: false, exit: run.exit, detail, missing, failures: [failure] };
      },
      opts.lock,
    );
    if (locked.locked) return locked.value;
    await logger.error(`Sigma install failed: ${locked.summary}`);
    if (locked.summary !== locked.reason) await logger.debug(`error message: ${locked.reason}`);
    return { ok: false, missing, failures: [locked.reason] };
  } finally {
    await removeMarker(marker);
  }
}

type Usable = InstallRecord & { path: string };

async function usableRecord(env: Env, key: string, logger: Logger = noLogger): Promise<Usable | null> {
  const rec = (await readRecords(env, logger))[key];
  return rec && typeof rec.path === 'string' && (await isFile(rec.path)) ? (rec as Usable) : null;
}

const fallback = (rec: Usable, why: string): SigmaResolution => ({
  path: rec.path,
  version: rec.version ?? 'unknown',
  source: 'fallback',
  warning: `Black Duck: the Sigma version could not be confirmed with Polaris (${why}); scanned with the last installed Sigma ${rec.version ?? 'unknown'}.`,
});

export type ResolveOptions = { waitMs?: number; pollMs?: number; maxAgeMs?: number };

/**
 * The Sigma a Stop scans with: the override or the recorded install (the last good one when the latest install
 * failed). It never installs: a SessionStart install still running is waited for at most `waitMs`.
 */
export async function resolveSigma(
  env: Env,
  workspaceRoot: string,
  logger: Logger = noLogger,
  opts: ResolveOptions = {},
): Promise<SigmaResolution> {
  const override = sanitize(env.BLACKDUCK_SIGMA_PATH);
  if (override) {
    if (await isFile(override)) return { path: override, source: 'override' };
    return { missing: [override], failures: ['BLACKDUCK_SIGMA_PATH does not name a file'] };
  }
  const { waitMs = 0, pollMs = 500, maxAgeMs } = opts;
  const pre = await prerequisites(env, workspaceRoot);
  const key = pre.key;
  const fromRecord = async (): Promise<SigmaResolution | null> => {
    const rec = key ? await usableRecord(env, key, logger) : null;
    if (!rec) return null;
    if (!rec.failed) return { path: rec.path, version: rec.version ?? 'unknown', source: 'installed' };
    await logger.warn(
      `Sigma fallback: using last installed Sigma ${rec.path} version ${rec.version ?? 'unknown'}; latest install failed`,
    );
    await logger.debug(`Sigma install failure detail: ${rec.failed.detail}`);
    return fallback(rec, rec.failed.detail);
  };
  const first = await fromRecord();
  if (first) return first;
  if (pre.failures.length > 0 || !key) return { missing: pre.missing, failures: pre.failures };

  const marker = markerPath(env, key);
  const running = async () =>
    (await stat(marker).then(
      () => true,
      () => false,
    )) && !(await isStale(marker, maxAgeMs));
  const started = Date.now();
  // The outcome of a wait is logged where the wait ends, so the line names what the waiter got.
  let waited = false;
  const waitedFor = (outcome: string) =>
    waited ? logger.info(`waited ${Date.now() - started} ms for the Sigma install: ${outcome}`) : Promise.resolve();
  const installed = (rec: SigmaResolution) => `installed ${'version' in rec ? rec.version : 'unknown'}`;
  if (await running()) {
    waited = true;
    let timedOut = false;
    for (;;) {
      const rec = await fromRecord();
      if (rec) {
        await waitedFor(installed(rec));
        return rec;
      }
      if (!(await running())) break;
      const left = waitMs - (Date.now() - started);
      if (left <= 0) {
        timedOut = true;
        break;
      }
      await sleep(Math.min(pollMs, left));
    }
    if (timedOut) {
      await waitedFor('still installing');
      return { pending: 'installing', waitedMs: Date.now() - started };
    }
  }
  // An install may have written its record and removed its marker since the reads above.
  const late = await fromRecord();
  if (late) {
    await waitedFor(installed(late));
    return late;
  }
  const waitedMs = Date.now() - started;
  const failed = (await readRecords(env, logger))[key]?.failed;
  if (failed) {
    await waitedFor('failed');
    return { missing: [], failures: [`${LAST_INSTALL_FAILED}: ${failed.detail}`], installDetail: failed.detail };
  }
  await waitedFor('not installed');
  await logger.warn('Sigma not installed for this workspace');
  return { pending: 'not_installed', waitedMs };
}

/**
 * The SessionStart sentence for a workspace with no /scan link and the credentials an install needs: the hook
 * is using the Polaris default recommended Sigma. Reads files only; null when it does not apply.
 */
export async function defaultSigmaNote(env: Env, workspaceRoot: string): Promise<string | null> {
  if (sanitize(env.BLACKDUCK_SIGMA_PATH)) return null;
  const serverUrl = sanitize(env.POLARIS_SERVER_URL);
  if (!serverUrl || !sanitize(env.POLARIS_ACCESS_TOKEN)) return null;
  if (await readScanLink(env, workspaceRoot)) return null;
  const rec = await usableRecord(env, defaultKey(serverUrl));
  const version = rec?.default && rec.version ? ` ${rec.version}` : '';
  return `This workspace is not linked to a Polaris project, so the hook is using the Polaris default recommended Sigma${version}. Run /scan to link it.`;
}
