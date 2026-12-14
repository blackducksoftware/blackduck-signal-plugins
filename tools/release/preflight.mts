// Checks release:finish makes first: glab is installed and logged in, and the user (or the release bot) is a
// Maintainer.
import { spawn } from 'node:child_process';
import { git } from './git.mts';

export type Run = (cmd: string, args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;

export class ReleaseError extends Error {}

/**
 * Token variables glab sends in place of its stored login, for every host. One exported for another GitLab (or the
 * sig-desktop group's GITLAB_TOKEN in CI) would make glab act as someone else, so glab never sees them.
 */
const GLAB_TOKEN_VARIABLES = ['GITLAB_TOKEN', 'GITLAB_ACCESS_TOKEN', 'OAUTH_TOKEN'];

/** Spawns cmd directly (no shell, so the same on every OS); a missing command exits 127, as in a POSIX shell. */
export const defaultRun: Run = (cmd, args) =>
  new Promise((resolve, reject) => {
    const env = { ...process.env };
    if (cmd === 'glab') for (const name of GLAB_TOKEN_VARIABLES) delete env[name];
    const child = spawn(cmd, args, { env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (error: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      if (error.code === 'ENOENT') resolve({ code: 127, stdout: '', stderr: error.message });
      else reject(error);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });

export function installHint(platform: NodeJS.Platform): string {
  if (platform === 'darwin') return 'brew install glab';
  if (platform === 'win32') return 'winget install glab.glab (or: scoop install glab)';
  return 'your package manager, or https://gitlab.com/gitlab-org/cli#installation';
}

/** Host and project path from an origin URL: git@host:group/proj.git, ssh://git@host[:port]/group/proj.git or https://host/group/proj.git. */
export function gitlabRemote(url: string): { host: string; project: string } {
  const scp = /^[^@/\s]+@([^:/\s]+):([^\s]+?)(?:\.git)?\/?$/.exec(url);
  if (scp && !url.includes('://')) return { host: scp[1]!, project: scp[2]! };
  try {
    const parsed = new URL(url);
    const project = parsed.pathname
      .replace(/^\/+/, '')
      .replace(/\/+$/, '')
      .replace(/\.git$/, '');
    if (['ssh:', 'https:', 'http:'].includes(parsed.protocol) && parsed.hostname && project.includes('/')) {
      return { host: parsed.hostname, project };
    }
  } catch {
    // not a URL; fall through
  }
  throw new ReleaseError(`Cannot read a GitLab host and project from the origin URL: ${url}`);
}

export async function checkGlab(run: Run, host: string): Promise<void> {
  const login = `glab auth login --hostname ${host}`;
  const version = await run('glab', ['--version']);
  if (version.code !== 0) {
    throw new ReleaseError(
      `glab (the GitLab CLI) is required. Install it: ${installHint(process.platform)}, then run: ${login}`,
    );
  }
  const status = await run('glab', ['auth', 'status', '--hostname', host]);
  if (status.code !== 0) {
    const said = (status.stderr.trim() || status.stdout.trim()).split('\n').slice(0, 5).join('\n');
    throw new ReleaseError(`glab is not logged in to ${host}. Run: ${login}${said ? `\nglab says:\n${said}` : ''}`);
  }
}

const MAINTAINER = 40;

const output = (result: { stdout: string; stderr: string }) => result.stderr.trim() || result.stdout.trim();

/**
 * Refuses unless the logged-in user's effective access to the project (members/all: direct, or inherited from a
 * group) is Maintainer or above. Not being a member at all (404) is refused the same way.
 */
export async function checkMaintainer(run: Run, host: string, project: string): Promise<void> {
  const user = await run('glab', ['api', '--hostname', host, 'user']);
  if (user.code !== 0) throw new ReleaseError(`Cannot read your GitLab user on ${host}: ${output(user)}`);
  const { id } = JSON.parse(user.stdout);
  const member = await run('glab', [
    'api',
    '--hostname',
    host,
    `projects/${encodeURIComponent(project)}/members/all/${id}`,
  ]);
  // glab api exits 1 on any non-2xx answer and ends its stderr message with "(HTTP <status>)".
  const notMember = member.code !== 0 && /\(HTTP 404\)/.test(member.stderr);
  if (member.code !== 0 && !notMember) {
    throw new ReleaseError(`Cannot read your access to ${project} on ${host}: ${output(member)}`);
  }
  const level = notMember ? 0 : (JSON.parse(member.stdout).access_level ?? 0);
  if (level < MAINTAINER) {
    throw new ReleaseError(
      `Releasing needs Maintainer access to ${project} on ${host} (pushing the release commit and creating the protected tag, for which you must also be allowed to create tags: see "Creating a tag by hand" in CONTRIBUTING.md).`,
    );
  }
}

function tryGitlabRemote(url: string): { host: string; project: string } | undefined {
  try {
    return gitlabRemote(url);
  } catch {
    return undefined;
  }
}

/**
 * The test suites set this: their origin is configured as a GitLab URL that url.<base>.insteadOf rewrites to a local
 * repository. Never set it for a real release.
 */
export const ALLOW_REWRITTEN_ORIGIN = 'BLACKDUCK_RELEASE_TEST_REWRITTEN_ORIGIN';

/**
 * The GitLab project origin's git traffic goes to. The glab calls (Maintainer check, pipelines) go to the project
 * named here, and git fetches and pushes go to `git remote get-url [--push] origin`, after any url.insteadOf,
 * pushInsteadOf or pushurl. Both must be the same GitLab project, or finish could check and tag one place while
 * pushing to another (a local mirror, say).
 */
async function originProject(cwd: string, env: NodeJS.ProcessEnv): Promise<{ host: string; project: string }> {
  const fetchUrl = await git(cwd, 'remote', 'get-url', 'origin').catch(() => {
    throw new ReleaseError('This repository has no origin remote.');
  });
  const pushUrl = await git(cwd, 'remote', 'get-url', '--push', 'origin');
  const fetched = tryGitlabRemote(fetchUrl);
  const pushed = tryGitlabRemote(pushUrl);
  if (fetched && pushed && fetched.host === pushed.host && fetched.project === pushed.project) return fetched;
  if (env[ALLOW_REWRITTEN_ORIGIN] === '1') {
    const configured = tryGitlabRemote(await git(cwd, 'config', '--get', 'remote.origin.url').catch(() => ''));
    if (configured) return configured;
  }
  throw new ReleaseError(
    `origin must fetch from and push to the same GitLab project, but it fetches from ${fetchUrl} and pushes to ` +
      `${pushUrl}. A url.<base>.insteadOf or pushInsteadOf rule, or a pushurl, sends git somewhere other than the ` +
      `project the release is checked and tagged in: remove it for this clone, or release from a plain clone.`,
  );
}

/** Runs every check release:finish needs first, and returns the GitLab host and project of origin. */
export async function preflight(
  cwd: string,
  run: Run,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ host: string; project: string }> {
  const { host, project } = await originProject(cwd, env);
  await checkGlab(run, host);
  await checkMaintainer(run, host, project);
  return { host, project };
}

/**
 * Fetches origin's tags and the given refspecs. Without -q, so git reports refused tags on stderr: a local tag that
 * differs from origin's is refused ("would clobber existing tag"), and is named in the ReleaseError. A refspec whose
 * branch origin does not have gives `missing`.
 */
export async function fetchOrigin(cwd: string, refspecs: string[], missing: string): Promise<void> {
  try {
    await git(cwd, 'fetch', '--tags', 'origin', ...refspecs);
  } catch (error) {
    const message = (error as Error).message;
    const clobbered = [...message.matchAll(/\[rejected\]\s+(\S+)\s+->\s+\S+\s+\(would clobber existing tag\)/g)];
    for (const [, tag] of clobbered) {
      throw new ReleaseError(
        `Your local tag ${tag} differs from origin's. Origin's tags are the released ones: delete yours ` +
          `(git tag -d ${tag}) and run again.`,
      );
    }
    if (/couldn't find remote ref/i.test(message)) throw new ReleaseError(missing);
    throw new ReleaseError(`Cannot fetch from origin: ${message}`);
  }
}
