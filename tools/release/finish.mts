// Finishes the release on the current release-X.Y.Z branch: commit, push, tag vX.Y.Z.
// Each step is skipped when already done, so a failed run can simply be run again.
// Usage: npm run release:finish, or the release branch pipeline's manual finish_release job (GITLAB_CI=true).
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { releaseChangelog, setPluginVersion } from './edits.mts';
import { git } from './git.mts';
import { isMain } from './is-main.mts';
import { defaultRun, fetchOrigin, preflight, ReleaseError, type Run } from './preflight.mts';
import { PLUGIN_JSON } from './promote.mts';
import { compareSemver, parseFinalTag, parseReleaseBranch } from './semver.mts';

const CHANGELOG = 'CHANGELOG.md';

export interface FinishOptions {
  cwd: string;
  run: Run;
  /** Release date, YYYY-MM-DD in the user's local time. */
  today: string;
  /** Progress lines; the CLI prints them. */
  log?: (line: string) => void;
  /**
   * Set when finish runs as the finish_release job of a release branch pipeline. That job `needs` the pipeline's
   * checks, so they have passed and the pipelines API is not asked (the pipeline is still running: it is running this
   * job). Instead the commit being released must be the one the pipeline ran for. The checkout is detached, so the
   * branch comes from here. The tag is pushed with ci.skip, because this pipeline promotes it next; the tag's own
   * pipeline would promote it a second time.
   */
  pipeline?: { branch: string; sha: string };
}

/** True when rev is the release commit for version: subject `Release <version>` and plugin.json at that version. */
async function isReleaseCommit(cwd: string, rev: string, version: string): Promise<boolean> {
  // --no-show-signature: with log.showSignature set, the signature check would be printed above the subject.
  if ((await git(cwd, 'log', '-1', '--no-show-signature', '--format=%s', rev)) !== `Release ${version}`) return false;
  try {
    return JSON.parse(await git(cwd, 'show', `${rev}:${PLUGIN_JSON}`)).version === version;
  } catch {
    return false;
  }
}

/** The commit a tag on origin points at, or undefined when origin has no such tag. */
async function remoteTagCommit(cwd: string, tag: string): Promise<string | undefined> {
  const out = await git(cwd, 'ls-remote', '--tags', 'origin', `refs/tags/${tag}`, `refs/tags/${tag}^{}`);
  const refs = new Map(
    out
      .split('\n')
      .filter(Boolean)
      .map((line) => line.split('\t').reverse() as [string, string]),
  );
  return refs.get(`refs/tags/${tag}^{}`) ?? refs.get(`refs/tags/${tag}`);
}

/** The release tags (vX.Y.Z) on origin, with the commits they point at. Local tags are not trusted: one may be stale. */
async function originReleaseTags(cwd: string): Promise<Array<{ tag: string; version: string; commit: string }>> {
  const out = await git(cwd, 'ls-remote', '--tags', 'origin', 'refs/tags/v*');
  const commits = new Map<string, string>();
  for (const line of out.split('\n').filter(Boolean)) {
    const [sha, ref] = line.split('\t') as [string, string];
    const peeled = ref.endsWith('^{}');
    const name = ref.replace(/^refs\/tags\//, '').replace(/\^\{\}$/, '');
    // An annotated tag is listed twice; its peeled line (^{}) is the commit.
    if (peeled || !commits.has(name)) commits.set(name, sha);
  }
  return [...commits].flatMap(([tag, commit]) => {
    const version = parseFinalTag(tag);
    return version ? [{ tag, version, commit }] : [];
  });
}

/** True when commit `ancestor` is in the history of `rev`. */
const isAncestor = (cwd: string, ancestor: string, rev: string) =>
  git(cwd, 'merge-base', '--is-ancestor', ancestor, rev).then(
    () => true,
    () => false,
  );

/**
 * Refuses a release branch cut from the wrong place, however it was created (by hand in GitLab, say). `releasing` is
 * the commit being released. Release commits exist only on release branches and stable, never on main, which tells
 * the cases apart:
 * - a patch release X.Y.Z (Z > 0) patches vX.Y.(Z-1), so it must be cut from that tag (or its release branch) and
 *   contain it. One cut from main does not, and would ship unreleased work from main. It must also contain no later
 *   release: one cut from stable after a newer release would ship that release's work under the older number;
 * - a minor or major release X.Y.0 is cut from main: it must be above every release and contain none of them.
 * The release tags are read from origin, so a stale or local-only tag cannot pass or block a release.
 */
async function checkBase(cwd: string, branch: string, version: string, releasing: string): Promise<void> {
  const [major, minor, patch] = version.split('.').map(Number) as [number, number, number];
  // This release's own tag, left by an earlier run, is already known to be on the release commit.
  const tags = (await originReleaseTags(cwd))
    .filter((t) => t.version !== version)
    .sort((a, b) => compareSemver(a.version, b.version));
  const contained = async (commit: string) => isAncestor(cwd, commit, releasing);
  if (patch > 0) {
    const previous = `v${major}.${minor}.${patch - 1}`;
    const base = tags.find((t) => t.tag === previous);
    if (!base) {
      throw new ReleaseError(`${branch} is a patch release of ${previous}, which is not on origin`);
    }
    if (!(await contained(base.commit))) {
      throw new ReleaseError(
        `${branch} is a patch release, so it must be created from the tag ${previous}, not from main or another ` +
          `branch. Delete ${branch} and create it again from ${previous}.`,
      );
    }
    for (const later of tags.filter((t) => compareSemver(t.version, version) > 0)) {
      if (await contained(later.commit)) {
        throw new ReleaseError(
          `${branch} contains the later release ${later.tag}, so it would ship ${later.version} under ${version}: ` +
            `it was cut from stable or a newer release. Delete ${branch} and create it again from ${previous}.`,
        );
      }
    }
    return;
  }
  const highest = tags.at(-1);
  if (highest && compareSemver(version, highest.version) <= 0) {
    throw new ReleaseError(
      `${version} must be above the highest release, ${highest.tag}. To patch an earlier release, create ` +
        `release-X.Y.Z with Z above 0 from its tag.`,
    );
  }
  for (const { tag, commit } of tags) {
    if (await contained(commit)) {
      throw new ReleaseError(
        `${branch} contains the release ${tag}: a ${major}.${minor}.0 release is created from main, not from a ` +
          `release tag or branch. Delete ${branch} and create it again from main.`,
      );
    }
  }
}

/**
 * The jobs whose success a release needs: the checks, the install smoke test, the Artifactory build testers used, and
 * the shared templates' full scans (Polaris SAST and SCA, Black Duck SCA), so every release is scanned. A scan succeeds
 * when it ran, whatever it found. finish_release itself, and anything after it, is not among them, so a failed
 * finish_release job does not stop the local fallback.
 */
export const REQUIRED_JOBS = [
  'validate_plugin',
  'type_check',
  'test_suite',
  'smoke_install',
  'publish_to_artifactory',
  'polaris_sast_full_scan',
  'polaris_sca_full_scan',
  'blackduck_sca_service_scan',
];

/**
 * Refuses unless the required jobs passed in the latest pipeline for sha on the release branch. sha is the commit being
 * released (the branch head before the release commit): the release commit's own pipeline starts only when it is
 * pushed. The jobs are judged, not the pipeline's status, which is "manual" while finish_release waits and "failed"
 * once it has failed, whatever the checks did.
 */
async function checkPipeline(run: Run, host: string, project: string, branch: string, sha: string): Promise<void> {
  const api = `projects/${encodeURIComponent(project)}`;
  const read = async (path: string) => {
    const result = await run('glab', ['api', '--hostname', host, path]);
    if (result.code !== 0) {
      throw new ReleaseError(`Cannot read the pipelines of ${branch}: ${result.stderr.trim() || result.stdout.trim()}`);
    }
    return JSON.parse(result.stdout);
  };
  const [latest] = (await read(`${api}/pipelines?ref=${encodeURIComponent(branch)}&sha=${sha}&per_page=1`)) as Array<{
    id: number;
    web_url?: string;
  }>;
  const rule = 'The release branch pipeline must pass before release:finish.';
  const short = sha.slice(0, 12);
  if (!latest) {
    throw new ReleaseError(
      `No pipeline has run for ${short} on ${branch}. ${rule} Push the branch, or run a pipeline for it, and wait.`,
    );
  }
  // Without include_retried, each job's latest attempt only.
  const jobs = (await read(`${api}/pipelines/${latest.id}/jobs?per_page=100`)) as Array<{
    name: string;
    status: string;
  }>;
  const status = new Map(jobs.map((job) => [job.name, job.status]));
  const notPassed = REQUIRED_JOBS.filter((name) => status.get(name) !== 'success').map(
    (name) => `${name} ${status.get(name) ?? 'missing'}`,
  );
  if (notPassed.length > 0) {
    throw new ReleaseError(
      `The pipeline for ${short} on ${branch}${latest.web_url ? ` (${latest.web_url})` : ''} has not passed: ` +
        `${notPassed.join(', ')}. ${rule} Wait for it, or fix the branch or retry the jobs, then run release:finish again.`,
    );
  }
}

export async function finish(opts: FinishOptions): Promise<{ version: string; steps: string[] }> {
  const { cwd, run, today, log = () => {}, pipeline } = opts;
  const { host, project } = await preflight(cwd, run);

  const branch = pipeline?.branch ?? (await git(cwd, 'rev-parse', '--abbrev-ref', 'HEAD'));
  const version = parseReleaseBranch(branch);
  if (!version) throw new ReleaseError(`Not on a release branch (release-X.Y.Z): you are on ${branch}`);
  if ((await git(cwd, 'status', '--porcelain', '--untracked-files=no')) !== '') {
    throw new ReleaseError('The working tree has uncommitted changes; commit or stash them first');
  }
  // Fetched by name: a single-branch or shallow clone does not fetch other branches on its own.
  const remoteRef = `refs/remotes/origin/${branch}`;
  await fetchOrigin(
    cwd,
    [`+refs/heads/${branch}:${remoteRef}`],
    `${branch} is not on origin; create it in GitLab from main (a patch release: from the previous release tag)`,
  );
  const remoteHead = await git(cwd, 'rev-parse', '--verify', '-q', remoteRef);
  let current = await git(cwd, 'rev-parse', 'HEAD');
  if (
    pipeline &&
    current !== remoteHead &&
    (await isReleaseCommit(cwd, remoteRef, version)) &&
    (await git(cwd, 'rev-parse', `${remoteRef}^`)) === current
  ) {
    // A retried finish_release job: an earlier attempt pushed the release commit. Carry on from it.
    await git(cwd, 'checkout', '-q', '--detach', remoteHead);
    current = remoteHead;
  }
  const released = await isReleaseCommit(cwd, 'HEAD', version);
  const isAheadByRelease =
    released && (await git(cwd, 'rev-parse', '--verify', '-q', 'HEAD^').catch(() => '')) === remoteHead;
  if (current !== remoteHead && !isAheadByRelease) {
    throw new ReleaseError(
      pipeline
        ? `${branch} has moved on since this pipeline started (origin is at ${remoteHead.slice(0, 12)}); ` +
            `run finish_release in the newest pipeline of ${branch}`
        : `${branch} differs from origin/${branch}; run git pull --rebase (or push your commits) so they match`,
    );
  }

  // Commits pushed on top of an earlier run's release commit are not part of this version: refuse rather than release
  // them under it (the changelog's [Unreleased] is empty by then anyway).
  if (!released) {
    const earlier = (
      await git(cwd, 'log', '--first-parent', '--format=%H', '--fixed-strings', `--grep=Release ${version}`, 'HEAD')
    )
      .split('\n')
      .filter(Boolean);
    for (const sha of earlier) {
      if (await isReleaseCommit(cwd, sha, version)) {
        throw new ReleaseError(
          `${branch} already has its Release ${version} commit (${sha.slice(0, 12)}), with commits after it. Those ` +
            `commits are not part of ${version}: remove them from ${branch} (they belong in the next patch release), ` +
            `then run release:finish again.`,
        );
      }
    }
  }

  // An existing tag is only acceptable from an earlier run: on the release commit, which HEAD already is.
  // Anything else is refused now, before the commit, push and tag change anything.
  const tag = `v${version}`;
  const onOrigin = await remoteTagCommit(cwd, tag);
  if (onOrigin !== undefined && !(released && onOrigin === current)) {
    throw new ReleaseError(`${tag} already exists on origin at ${onOrigin}, not at the release commit of ${branch}`);
  }
  const local = await git(cwd, 'rev-parse', '--verify', '-q', `refs/tags/${tag}^{commit}`).catch(() => undefined);
  if (local !== undefined && !(released && local === current)) {
    throw new ReleaseError(`A local tag ${tag} points at ${local}, not at the release commit; delete it first`);
  }

  // Checked before anything is written. On a resumed run HEAD is the release commit, so its parent is checked.
  const releasing = released ? await git(cwd, 'rev-parse', 'HEAD^') : current;
  await checkBase(cwd, branch, version, releasing);
  if (!pipeline) {
    await checkPipeline(run, host, project, branch, releasing);
  } else if (releasing !== pipeline.sha) {
    throw new ReleaseError(
      `This pipeline ran for ${pipeline.sha.slice(0, 12)}, but ${branch} would release ${releasing.slice(0, 12)}; ` +
        `run finish_release in the newest pipeline of ${branch}`,
    );
  }

  const steps: string[] = [];

  if (!released) {
    const root = await git(cwd, 'rev-parse', '--show-toplevel');
    const pluginPath = join(root, PLUGIN_JSON);
    const changelogPath = join(root, CHANGELOG);
    // Every check and edit is done before any file is written, so a refusal leaves the tree as it was.
    const plugin = setPluginVersion(readFileSync(pluginPath, 'utf8'), version);
    const changelog = releaseChangelog(readFileSync(changelogPath, 'utf8'), version, today);
    const paths = [pluginPath, changelogPath];
    writeFileSync(pluginPath, plugin);
    writeFileSync(changelogPath, changelog);
    try {
      await git(cwd, 'commit', '-q', '-m', `Release ${version}`, '--', ...paths);
    } catch (error) {
      // A hook or signing failure: put the files back so the tree is clean for the next run.
      await git(cwd, 'checkout', '--', ...paths);
      throw new ReleaseError(`Could not commit Release ${version}: ${(error as Error).message}`);
    }
    steps.push('commit');
    log(`commit: Release ${version}`);
  }

  // In the pipeline, pushes carry ci.skip: this pipeline promotes the tag next, and pipelines the release bot starts
  // fail anyway (it cannot read the CI templates the project includes). Locally, the tag's pipeline promotes it.
  const skipPipeline = pipeline ? ['-o', 'ci.skip'] : [];
  const head = await git(cwd, 'rev-parse', 'HEAD');
  if ((await git(cwd, 'rev-parse', remoteRef)) !== head) {
    // --no-follow-tags: with push.followTags set, git would also publish local tags, and every tag reaches GitHub.
    await git(cwd, 'push', '-q', '--no-follow-tags', ...skipPipeline, 'origin', `HEAD:refs/heads/${branch}`);
    steps.push('push');
    log(`push: ${branch}`);
  }

  // Checked above: any tag that exists already points at head.
  if (onOrigin === undefined) {
    if (local === undefined) await git(cwd, 'tag', '-a', tag, '-m', `Release ${version}`);
    await git(cwd, 'push', '-q', '--no-follow-tags', ...skipPipeline, 'origin', `refs/tags/${tag}`);
    steps.push('tag');
    log(`tag: ${tag}`);
  }

  log(
    pipeline
      ? `Tagged ${tag}. This pipeline promotes it to stable next.`
      : `Tagged ${tag}. CI will promote it to stable: https://${host}/${project}/-/pipelines`,
  );
  log(`Next: open an MR to main with the [${version}] CHANGELOG section (see CONTRIBUTING.md "After a release").`);
  return { version, steps };
}

/** Today's date as YYYY-MM-DD in local time (toISOString would give the UTC date). */
function localDate(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** The branch and commit of the GitLab pipeline running finish, or undefined outside GitLab CI. */
export function ciPipeline(env: NodeJS.ProcessEnv): FinishOptions['pipeline'] {
  if (env.GITLAB_CI !== 'true') return undefined;
  const branch = env.CI_COMMIT_BRANCH;
  const sha = env.CI_COMMIT_SHA;
  if (!branch || !sha) throw new ReleaseError('In GitLab CI, release:finish runs only in a release branch pipeline');
  return { branch, sha };
}

if (isMain(import.meta.url)) {
  if (process.argv.length > 2) {
    console.error('usage: npm run release:finish (it takes no arguments)');
    process.exit(1);
  }
  try {
    const pipeline = ciPipeline(process.env);
    await finish({
      cwd: process.cwd(),
      run: defaultRun,
      today: localDate(),
      log: console.log,
      pipeline,
    });
  } catch (error) {
    if (!(error instanceof ReleaseError)) throw error;
    console.error(error.message);
    process.exit(1);
  }
}
