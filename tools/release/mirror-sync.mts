// After stable moves, makes sure the GitHub push mirror sends it. GitLab runs a push mirror on each push, but ignores
// pushes that come within a few minutes of its last run: the release tag's push starts a run, and stable moves about
// half a minute later, so without this GitHub keeps the previous release until something else is pushed.
// Usage: node tools/release/mirror-sync.mts   (in CI: CI_API_V4_URL, CI_PROJECT_ID and RELEASE_GITLAB_TOKEN)
import { isMain } from './is-main.mts';
import { ReleaseError } from './preflight.mts';

/** A push mirror as GitLab's remote_mirrors API shows it. */
export interface Mirror {
  id: number;
  url: string;
  enabled: boolean;
  mirror_branch_regex: string | null;
  update_status: string;
  last_update_started_at: string | null;
  last_successful_update_at: string | null;
  last_error: string | null;
}

export interface MirrorApi {
  list(): Promise<Mirror[]>;
  /** Asks GitLab to run the mirror now. GitLab ignores it if the mirror ran too recently. */
  sync(id: number): Promise<void>;
}

const POLL_MS = 15_000;
const ASK_EVERY_MS = 30_000;

/** Whether the mirror sends `stable`: no branch filter, or a filter that matches it. */
const sendsStable = (mirror: Mirror) =>
  mirror.enabled && (!mirror.mirror_branch_regex || new RegExp(mirror.mirror_branch_regex).test('stable'));

const time = (iso: string | null) => (iso ? Date.parse(iso) : Number.NEGATIVE_INFINITY);

/**
 * Runs every enabled push mirror that sends stable and waits until each has finished a successful run that started
 * after this call. Asks again every 30 seconds while GitLab ignores the request. Fails on a mirror error, or after
 * `timeoutMs` (default 10 minutes).
 */
export async function syncMirrors(opts: {
  api: MirrorApi;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
  timeoutMs?: number;
}): Promise<void> {
  const { api, now = Date.now, log = () => {}, timeoutMs = 600_000 } = opts;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const since = now();
  const pending = new Map((await api.list()).filter(sendsStable).map((m) => [m.id, m.url]));
  if (pending.size === 0) throw new ReleaseError('No enabled push mirror sends stable; nothing to update');
  const asked = new Map<number, number>();

  while (true) {
    for (const mirror of await api.list()) {
      if (!pending.has(mirror.id)) continue;
      const startedSince = time(mirror.last_update_started_at) >= since;
      if (mirror.update_status !== 'started' && time(mirror.last_successful_update_at) >= since) {
        log(`mirror ${mirror.url}: updated at ${mirror.last_successful_update_at}`);
        pending.delete(mirror.id);
      } else if (startedSince && mirror.update_status === 'failed') {
        throw new ReleaseError(`The push mirror ${mirror.url} failed: ${mirror.last_error ?? 'no error given'}`);
      } else if (!['started', 'scheduled'].includes(mirror.update_status)) {
        const last = asked.get(mirror.id);
        if (last === undefined || now() - last >= ASK_EVERY_MS) {
          await api.sync(mirror.id);
          asked.set(mirror.id, now());
          if (last === undefined) log(`mirror ${mirror.url}: update requested`);
        }
      }
    }
    if (pending.size === 0) return;
    if (now() - since >= timeoutMs) {
      throw new ReleaseError(
        `The push mirror ${[...pending.values()].join(', ')} was not updated within ${Math.round(timeoutMs / 60_000)} ` +
          'minutes. In GitLab, Settings, Repository, Mirroring repositories, use Update now, or run this job again.',
      );
    }
    await sleep(POLL_MS);
  }
}

/** The remote_mirrors API, as the release bot (CI_API_V4_URL, CI_PROJECT_ID, RELEASE_GITLAB_TOKEN). */
export function gitlabMirrors(env: NodeJS.ProcessEnv): MirrorApi {
  const { CI_API_V4_URL: api, CI_PROJECT_ID: project, RELEASE_GITLAB_TOKEN: token } = env;
  if (!api || !project || !token) {
    throw new ReleaseError(
      'CI_API_V4_URL, CI_PROJECT_ID and RELEASE_GITLAB_TOKEN must be set (run in the release job)',
    );
  }
  const call = async (method: string, path: string) => {
    const response = await fetch(`${api}/projects/${encodeURIComponent(project)}/${path}`, {
      method,
      headers: { 'PRIVATE-TOKEN': token },
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok)
      throw new ReleaseError(`GitLab ${method} ${path}: HTTP ${response.status} ${await response.text()}`);
    return response;
  };
  return {
    list: async () => (await (await call('GET', 'remote_mirrors')).json()) as Mirror[],
    sync: async (id) => {
      await call('POST', `remote_mirrors/${id}/sync`);
    },
  };
}

if (isMain(import.meta.url)) {
  try {
    await syncMirrors({ api: gitlabMirrors(process.env), log: console.log });
  } catch (error) {
    if (!(error instanceof ReleaseError)) throw error;
    console.error(error.message);
    process.exit(1);
  }
}
