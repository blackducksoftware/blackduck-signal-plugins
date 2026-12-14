// Prints the version that names an Artifactory build zip.
// Release branches give X.Y.Z-build.<count>. The default branch gives <next minor after the highest final tag>-dev.<count>
// (0.1.0-dev.<count> before the first release), so a main build sorts above the release it comes after.
// Usage: node tools/release/build-version.mts   (reads CI_COMMIT_BRANCH and CI_DEFAULT_BRANCH)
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

export function buildVersion({ branch, defaultBranch, tags, count }: BuildVersionInput): string {
  if (branch === defaultBranch) {
    const finals = tags.map(parseFinalTag).filter((v): v is string => v !== null);
    const highest = finals.length > 0 ? finals.reduce((a, b) => (compareSemver(a, b) >= 0 ? a : b)) : undefined;
    if (!highest) return `0.1.0-dev.${count}`;
    const [major, minor] = highest.split('.').map(Number);
    return `${major}.${minor! + 1}.0-dev.${count}`;
  }
  if (branch.startsWith('release/')) {
    const version = parseReleaseBranch(branch);
    if (!version) throw new Error(`Release branch ${branch} must be named release/X.Y.Z`);
    return `${version}-build.${count}`;
  }
  throw new Error(`Cannot version branch ${branch}: expected ${defaultBranch} or release/X.Y.Z`);
}

if (isMain(import.meta.url)) {
  try {
    const branch = process.env.CI_COMMIT_BRANCH;
    const defaultBranch = process.env.CI_DEFAULT_BRANCH;
    if (!branch || !defaultBranch) throw new Error('CI_COMMIT_BRANCH and CI_DEFAULT_BRANCH must be set');
    const cwd = process.cwd();
    const tags = (await git(cwd, 'tag', '--list')).split('\n').filter(Boolean);
    const count = Number(await git(cwd, 'rev-list', '--count', '--first-parent', 'HEAD'));
    console.log(buildVersion({ branch, defaultBranch, tags, count }));
  } catch (error) {
    console.error((error as Error).message);
    process.exit(1);
  }
}
