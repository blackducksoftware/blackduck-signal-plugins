// Moves the release-only `stable` forward to a final tag, never force-pushing.
// Usage: node tools/release/promote.mts vX.Y.Z   (in a clone whose origin is pushable)
import { git } from './git.mts';
import { isMain } from './is-main.mts';
import { compareSemver, parseFinalTag } from './semver.mts';

export const PLUGIN_JSON = 'plugins/blackduck/.claude-plugin/plugin.json';

export class PromoteError extends Error {}

export interface PromoteOptions {
  cwd: string;
  tag: string;
  remote?: string;
  target?: string;
  /** Push options for the push to target; the CLI sends ci.skip (a pipeline the release bot starts would fail). */
  pushOptions?: string[];
  /** Test hook: runs right after the fetch, before stable is compared or pushed. */
  onFetched?: () => Promise<void>;
}

export interface PromoteResult {
  action: 'created' | 'fast-forward' | 'merge' | 'skipped';
  version: string;
}

/** The plugin.json version at a revision; undefined when the file or its version is absent or unreadable. */
async function versionAt(cwd: string, rev: string): Promise<string | undefined> {
  try {
    const version = JSON.parse(await git(cwd, 'show', `${rev}:${PLUGIN_JSON}`)).version;
    return typeof version === 'string' ? version : undefined;
  } catch {
    return undefined;
  }
}

/** Fetches the target branch; returns false when the remote has none. */
async function fetchTarget(cwd: string, remote: string, target: string): Promise<boolean> {
  try {
    await git(cwd, 'fetch', '--force', remote, `+refs/heads/${target}:refs/remotes/${remote}/${target}`);
    return true;
  } catch (error) {
    if (/couldn't find remote ref/i.test(String(error))) return false;
    throw error;
  }
}

export async function promote(opts: PromoteOptions): Promise<PromoteResult> {
  const { cwd, tag, remote = 'origin', target = 'stable' } = opts;
  const version = parseFinalTag(tag);
  if (!version) throw new PromoteError(`${tag} is not a final tag (expected vX.Y.Z)`);

  const releaseBranch = `release-${version}`;
  try {
    await git(
      cwd,
      'fetch',
      '--force',
      '--tags',
      remote,
      `+refs/heads/${releaseBranch}:refs/remotes/${remote}/${releaseBranch}`,
    );
  } catch (error) {
    throw new PromoteError(`Cannot fetch ${releaseBranch} from ${remote}: ${(error as Error).message}`);
  }
  const hasTarget = await fetchTarget(cwd, remote, target);
  await opts.onFetched?.();

  // Full ref names throughout, so a tag or branch named like a remote-tracking ref (origin/stable) cannot win.
  const tagRef = `refs/tags/${tag}`;
  const tagCommit = await git(cwd, 'rev-parse', `${tagRef}^{commit}`).catch(() => {
    throw new PromoteError(`Tag ${tag} does not exist`);
  });
  const releaseHead = await git(cwd, 'rev-parse', `refs/remotes/${remote}/${releaseBranch}`);
  if (tagCommit !== releaseHead) throw new PromoteError(`${tag} is not the head of ${releaseBranch}`);

  const tagVersion = await versionAt(cwd, tagRef);
  if (tagVersion !== version) {
    throw new PromoteError(`${PLUGIN_JSON} at ${tag} has version ${tagVersion ?? '(none)'}, expected ${version}`);
  }

  // --no-follow-tags: with push.followTags set, git would also publish local tags, and every tag reaches GitHub.
  const options = (opts.pushOptions ?? []).flatMap((option) => ['-o', option]);
  const push = (sha: string) => git(cwd, 'push', '--no-follow-tags', ...options, remote, `${sha}:refs/heads/${target}`);
  const targetRef = `refs/remotes/${remote}/${target}`;

  if (!hasTarget) {
    await push(tagCommit);
    return { action: 'created', version };
  }

  const targetVersion = (await versionAt(cwd, targetRef)) ?? '0.0.0';
  if (compareSemver(version, targetVersion) <= 0) return { action: 'skipped', version };

  let action: PromoteResult['action'];
  const isAncestor = await git(cwd, 'merge-base', '--is-ancestor', targetRef, tagCommit).then(
    () => true,
    () => false,
  );
  if (isAncestor) {
    await push(tagCommit);
    action = 'fast-forward';
  } else {
    const merged = await git(
      cwd,
      'commit-tree',
      `${tagRef}^{tree}`,
      '-p',
      tagCommit,
      '-p',
      targetRef,
      '-m',
      `Promote ${tag} to ${target}`,
    );
    await push(merged);
    action = 'merge';
  }

  await fetchTarget(cwd, remote, target);
  const [actual, expected] = await Promise.all([
    git(cwd, 'rev-parse', `${targetRef}^{tree}`),
    git(cwd, 'rev-parse', `${tagRef}^{tree}`),
  ]);
  if (actual !== expected) throw new PromoteError(`${target} does not match the tree of ${tag} after promotion`);
  return { action, version };
}

if (isMain(import.meta.url)) {
  const tag = process.argv[2];
  if (!tag) {
    console.error('usage: node tools/release/promote.mts <tag>');
    process.exit(1);
  }
  try {
    const { action, version } = await promote({ cwd: process.cwd(), tag, pushOptions: ['ci.skip'] });
    console.log(`promote: ${action} ${version}`);
  } catch (error) {
    if (!(error instanceof PromoteError)) throw error;
    console.error(error.message);
    process.exit(1);
  }
}
