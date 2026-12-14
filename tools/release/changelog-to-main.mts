// After a release, opens a merge request to main that brings the release's CHANGELOG.md section over: finishing
// changes only the release branch, so main still lists the released entries under [Unreleased]. Only CHANGELOG.md
// changes; the release commit's plugin.json version never reaches main.
// Usage: node tools/release/changelog-to-main.mts vX.Y.Z   (in CI, as the release bot; see .gitlab-ci.yml)
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git } from './git.mts';
import { isMain } from './is-main.mts';
import { ReleaseError } from './preflight.mts';
import { compareSemver, parseFinalTag } from './semver.mts';

export const CHANGELOG_BRANCH_PREFIX = 'changelog/';
const CHANGELOG = 'CHANGELOG.md';

const eolOf = (text: string) => (text.includes('\r\n') ? '\r\n' : '\n');
const isSection = (line: string) => /^## /.test(line);
const isLinkReference = (line: string) => /^\[[^\]]+\]: /.test(line);
const isEntry = (line: string) => /^\s*[-*] /.test(line);
const headingOf = (version: string) => `## [${version}]`;
const isHeadingFor = (line: string, version: string) =>
  line === headingOf(version) || line.startsWith(`${headingOf(version)} `);

/** Index of the line that ends the section whose heading is at `heading`: the next `## ` heading or link reference. */
function sectionEnd(lines: string[], heading: number): number {
  const end = lines.findIndex((line, i) => i > heading && (isSection(line) || isLinkReference(line)));
  return end < 0 ? lines.length : end;
}

/** Drops blank lines at both ends. */
function trimBlank(lines: string[]): string[] {
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start]!.trim() === '') start++;
  while (end > start && lines[end - 1]!.trim() === '') end--;
  return lines.slice(start, end);
}

/** Drops `### ` headings left with no entries under them. */
function dropEmptySubsections(lines: string[]): string[] {
  return lines.filter((line, i) => {
    if (!/^### /.test(line)) return true;
    const next = lines.slice(i + 1).find((l) => l.trim() !== '');
    return next !== undefined && !/^### /.test(next);
  });
}

/**
 * main's CHANGELOG.md with the release's section brought over from the release commit's: the section goes below
 * [Unreleased], in version order among the other releases, and the entries it lists are removed from [Unreleased].
 * Entries that differ (added on main after the branch was cut, or reworded on the release branch) stay. Unchanged
 * when main already has the section.
 */
export function changelogForMain(mainText: string, releasedText: string, version: string): string {
  const released = releasedText.split(/\r?\n/);
  const start = released.findIndex((line) => isHeadingFor(line, version));
  if (start < 0) throw new ReleaseError(`The release's CHANGELOG.md has no ${headingOf(version)} section`);
  const section = trimBlank(released.slice(start, sectionEnd(released, start)));
  const entries = new Set(section.filter(isEntry).map((line) => line.trim()));

  const eol = eolOf(mainText);
  const lines = mainText.split(eol);
  if (lines.some((line) => isHeadingFor(line, version))) return mainText;
  const unreleased = lines.findIndex((line) => /^## \[Unreleased\]/i.test(line));
  if (unreleased < 0) throw new ReleaseError("main's CHANGELOG.md has no ## [Unreleased] section");
  const unreleasedEnd = sectionEnd(lines, unreleased);
  const kept = trimBlank(
    dropEmptySubsections(lines.slice(unreleased + 1, unreleasedEnd).filter((line) => !entries.has(line.trim()))),
  );

  // Before the first older release, or else before the link references, or else at the end.
  const rest = lines.slice(unreleasedEnd);
  let at = rest.findIndex((line) => {
    const listed = /^## \[(\d+\.\d+\.\d+)\]/.exec(line)?.[1];
    return listed !== undefined && compareSemver(listed, version) < 0;
  });
  if (at < 0) at = rest.findIndex(isLinkReference);
  const before = trimBlank(at < 0 ? rest : rest.slice(0, at));
  const after = at < 0 ? [] : rest.slice(at);

  return [
    ...lines.slice(0, unreleased + 1),
    ...(kept.length ? kept : []),
    '',
    ...(before.length ? [...before, ''] : []),
    ...section,
    '',
    ...(after.length ? after : []),
  ].join(eol);
}

/** The GitLab merge requests this needs: an open one from a branch, and a new one to main. */
export interface MergeRequests {
  /** The web URL of the open merge request from `branch`, if there is one. */
  findOpen(branch: string): Promise<string | undefined>;
  /** Opens a merge request from `branch` to main and returns its web URL. */
  create(mr: { branch: string; title: string; description: string }): Promise<string>;
}

export type ChangelogResult = { action: 'none' } | { action: 'opened' | 'updated'; branch: string; url: string };

/**
 * In a clone whose origin is pushable: commits main's CHANGELOG.md with the release's section brought over on
 * changelog/X.Y.Z (from origin/main, force-pushed, so a retry starts from the newest main) and opens a merge request
 * to main, or keeps the one already open. Does nothing when main already has the section.
 */
export async function changelogToMain(opts: {
  cwd: string;
  tag: string;
  mergeRequests: MergeRequests;
  log?: (line: string) => void;
}): Promise<ChangelogResult> {
  const { cwd, tag, mergeRequests, log = () => {} } = opts;
  const version = parseFinalTag(tag);
  if (!version) throw new ReleaseError(`${tag} is not a release tag (vX.Y.Z)`);
  await git(cwd, 'fetch', '-q', '--force', 'origin', 'main', `+refs/tags/${tag}:refs/tags/${tag}`);
  const main = await git(cwd, 'rev-parse', 'FETCH_HEAD');
  const releasedText = await git(cwd, 'show', `${tag}:${CHANGELOG}`);
  const branch = `${CHANGELOG_BRANCH_PREFIX}${version}`;
  // Read from the checkout, not `git show`, which drops the file's last line ending.
  await git(cwd, 'checkout', '-q', '--force', '-B', branch, main);
  const path = join(await git(cwd, 'rev-parse', '--show-toplevel'), CHANGELOG);
  const mainText = readFileSync(path, 'utf8');
  const text = changelogForMain(mainText, releasedText, version);
  if (text === mainText) {
    log(`main's ${CHANGELOG} already has the ${version} section; nothing to do`);
    return { action: 'none' };
  }
  writeFileSync(path, text);
  await git(cwd, 'commit', '-q', '-m', `Changelog: ${version} released`, '--', CHANGELOG);
  // --no-follow-tags: every tag reaches GitHub. The branch is this job's own, so a retry replaces it.
  await git(cwd, 'push', '-q', '--force', '--no-follow-tags', 'origin', `HEAD:refs/heads/${branch}`);
  log(`push: ${branch}`);

  const open = await mergeRequests.findOpen(branch);
  if (open) {
    log(`Updated the open merge request: ${open}`);
    return { action: 'updated', branch, url: open };
  }
  const url = await mergeRequests.create({
    branch,
    title: `Changelog: ${version} released`,
    description:
      `Brings the \`[${version}]\` section of \`${CHANGELOG}\` from the release commit (\`${tag}\`) to main, and ` +
      `removes its entries from \`[Unreleased]\`. Opened by the release pipeline.\n\n` +
      `Check before merging: entries reworded on the release branch, and anything merged to main after the release ` +
      `branch was cut, stay under \`[Unreleased]\`; fix them here if needed. Only \`${CHANGELOG}\` changes.`,
  });
  log(`Opened a merge request: ${url}`);
  return { action: 'opened', branch, url };
}

/**
 * Merge requests through the GitLab API (CI_API_V4_URL, CI_PROJECT_ID), as CHANGELOG_GITLAB_TOKEN's account: the
 * job sets it to the group's GITLAB_TOKEN (svc-cloudops-dev), whose merge request pipelines can read the CI templates
 * the project includes, or else the release bot's token.
 */
export function gitlabMergeRequests(env: NodeJS.ProcessEnv): MergeRequests {
  const { CI_API_V4_URL: api, CI_PROJECT_ID: project, CHANGELOG_GITLAB_TOKEN: token } = env;
  if (!api || !project || !token) {
    throw new ReleaseError(
      'CI_API_V4_URL, CI_PROJECT_ID and CHANGELOG_GITLAB_TOKEN must be set (run in the release job)',
    );
  }
  const call = async (method: string, path: string, body?: object) => {
    const response = await fetch(`${api}/projects/${encodeURIComponent(project)}/${path}`, {
      method,
      headers: { 'PRIVATE-TOKEN': token, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok)
      throw new ReleaseError(`GitLab ${method} ${path}: HTTP ${response.status} ${await response.text()}`);
    return response.json();
  };
  return {
    async findOpen(branch) {
      const found = (await call(
        'GET',
        `merge_requests?state=opened&target_branch=main&source_branch=${encodeURIComponent(branch)}`,
      )) as Array<{ web_url: string }>;
      return found[0]?.web_url;
    },
    async create({ branch, title, description }) {
      const created = (await call('POST', 'merge_requests', {
        source_branch: branch,
        target_branch: 'main',
        title,
        description,
        remove_source_branch: true,
      })) as { web_url: string };
      return created.web_url;
    },
  };
}

if (isMain(import.meta.url)) {
  const [tag, ...rest] = process.argv.slice(2);
  if (!tag || rest.length > 0) {
    console.error('usage: node tools/release/changelog-to-main.mts vX.Y.Z');
    process.exit(2);
  }
  try {
    await changelogToMain({
      cwd: process.cwd(),
      tag,
      mergeRequests: gitlabMergeRequests(process.env),
      log: console.log,
    });
  } catch (error) {
    if (!(error instanceof ReleaseError)) throw error;
    console.error(error.message);
    process.exit(1);
  }
}
