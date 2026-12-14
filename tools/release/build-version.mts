// Prints the version that names an Artifactory build zip.
// Release branches give X.Y.Z-build.<count>. The default branch gives <next minor after the highest final tag>-dev.<count>
// (0.1.0-dev.<count> before the first release), so a main build sorts above the release it comes after.
// With --scan it prints the version the shared scan and SBOM jobs record (version.txt, Black Duck's version name):
// X.Y.Z on a release branch, main-<count>-<7-character hash> on the default branch. The default branch's has no release
// number on purpose: the SBOM job takes every Black Duck version whose name contains the release number, so
// 0.3.0-dev.38 would end up in the 0.3.0 release's SBOM. Release numbers can still contain each other (0.3.0 is in
// 10.3.0); accepted, as releases that far apart are years away.
// Usage: node tools/release/build-version.mts [--scan]   (reads CI_COMMIT_BRANCH and CI_DEFAULT_BRANCH)
import { git } from './git.mts';
import { isMain } from './is-main.mts';
import { compareSemver, parseFinalTag, parseReleaseBranch } from './semver.mts';

export interface BuildVersionInput {
  branch: string;
  defaultBranch: string;
  tags: string[];
  /** First-parent commit count of HEAD. */
  count: number;
}

export interface ScanVersionInput {
  branch: string;
  defaultBranch: string;
  /** First-parent commit count of HEAD. */
  count: number;
  /** HEAD's full commit hash. */
  sha: string;
}

export function buildVersion({ branch, defaultBranch, tags, count }: BuildVersionInput): string {
  if (branch === defaultBranch) {
    const finals = tags.map(parseFinalTag).filter((v): v is string => v !== null);
    const highest = finals.length > 0 ? finals.reduce((a, b) => (compareSemver(a, b) >= 0 ? a : b)) : undefined;
    if (!highest) return `0.1.0-dev.${count}`;
    const [major, minor] = highest.split('.').map(Number);
    return `${major}.${minor! + 1}.0-dev.${count}`;
  }
  if (branch.startsWith('release-')) {
    const version = parseReleaseBranch(branch);
    if (!version) throw new Error(`Release branch ${branch} must be named release-X.Y.Z`);
    return `${version}-build.${count}`;
  }
  throw new Error(`Cannot version branch ${branch}: expected ${defaultBranch} or release-X.Y.Z`);
}

/** The version the scan and SBOM jobs record: X.Y.Z on a release branch, main-<count>-<short hash> on the default. */
export function scanVersion({ branch, defaultBranch, count, sha }: ScanVersionInput): string {
  if (branch === defaultBranch) return `main-${count}-${sha.slice(0, 7)}`;
  if (branch.startsWith('release-')) {
    const version = parseReleaseBranch(branch);
    if (!version) throw new Error(`Release branch ${branch} must be named release-X.Y.Z`);
    return version;
  }
  throw new Error(`Cannot version branch ${branch}: expected ${defaultBranch} or release-X.Y.Z`);
}

if (isMain(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length === 1 && args[0] !== '--scan')) {
    console.error('usage: node tools/release/build-version.mts [--scan]');
    process.exit(2);
  }
  try {
    const branch = process.env.CI_COMMIT_BRANCH;
    const defaultBranch = process.env.CI_DEFAULT_BRANCH;
    if (!branch || !defaultBranch) throw new Error('CI_COMMIT_BRANCH and CI_DEFAULT_BRANCH must be set');
    const cwd = process.cwd();
    const count = Number(await git(cwd, 'rev-list', '--count', '--first-parent', 'HEAD'));
    if (args[0] === '--scan') {
      console.log(scanVersion({ branch, defaultBranch, count, sha: await git(cwd, 'rev-parse', 'HEAD') }));
    } else {
      const tags = (await git(cwd, 'tag', '--list')).split('\n').filter(Boolean);
      console.log(buildVersion({ branch, defaultBranch, tags, count }));
    }
  } catch (error) {
    console.error((error as Error).message);
    process.exit(1);
  }
}
