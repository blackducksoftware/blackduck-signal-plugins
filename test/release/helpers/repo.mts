import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { git } from '../../../tools/release/git.mts';

export interface Remote {
  /** The bare repository, standing in for GitLab. */
  remote: string;
  /** A clone the test builds history in. */
  work: string;
  /** Writes files into work, commits them on the current branch, and returns the sha. */
  commit(files: Record<string, string>, msg: string): Promise<string>;
  cleanup(): void;
}

// Tests run git with no global or system config, so the developer's settings (signing, url rewrites such as
// pushInsteadOf, hooks paths) cannot change what the tests do or where they push. The release tools' own git()
// drops the repository variables a git hook leaks (GIT_DIR and the like); the config passed with `git -c` from an
// enclosing git command is dropped here. Each test file runs in its own process, so this only affects the tests.
process.env.GIT_CONFIG_GLOBAL = devNull;
// useGitlabOrigin below rewrites a GitLab origin URL to a local repository, which finish otherwise refuses.
process.env.BLACKDUCK_RELEASE_TEST_REWRITTEN_ORIGIN = '1';
process.env.GIT_CONFIG_NOSYSTEM = '1';
for (const name of Object.keys(process.env)) {
  if (name === 'GIT_CONFIG_PARAMETERS' || name === 'GIT_CONFIG_COUNT' || /^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(name)) {
    delete process.env[name];
  }
}

/** Repository settings every test repository gets: an identity, and no signing. */
async function configure(repo: string): Promise<void> {
  for (const [key, value] of [
    ['user.name', 'Test'],
    ['user.email', 'test@example.com'],
    ['commit.gpgsign', 'false'],
    ['tag.gpgSign', 'false'],
  ]) {
    await git(repo, 'config', key!, value!);
  }
}

export const pluginJson = (version?: string) => JSON.stringify({ name: 'blackduck', ...(version ? { version } : {}) });

export async function makeRemote(): Promise<Remote> {
  const root = mkdtempSync(join(tmpdir(), 'release-'));
  const remote = join(root, 'remote.git');
  const work = join(root, 'work');
  await git(root, 'init', '-q', '--bare', '-b', 'main', remote);
  await git(root, 'init', '-q', '-b', 'main', work);
  await configure(work);
  await git(work, 'remote', 'add', 'origin', remote);
  return {
    remote,
    work,
    async commit(files, msg) {
      for (const [path, content] of Object.entries(files)) {
        const full = join(work, path);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, content);
        await git(work, 'add', path);
      }
      await git(work, 'commit', '-q', '--allow-empty', '-m', msg);
      return git(work, 'rev-parse', 'HEAD');
    },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

/**
 * A fresh clone of the remote, as a CI job has. Its user is set so promote can create commits.
 * It lives beside the remote, so the remote's cleanup removes it too.
 */
export async function cloneOf(remote: string): Promise<string> {
  const dir = mkdtempSync(join(dirname(remote), 'clone-'));
  await git(dir, 'clone', '-q', remote, 'clone');
  const clone = join(dir, 'clone');
  await configure(clone);
  return clone;
}

/** A host that never resolves (.invalid, RFC 2606), so no rewrite or mistake can reach a real server. */
export const GITLAB_HOST = 'gitlab.example.invalid';
export const GITLAB_PROJECT = 'sig-desktop/claude-code-plugin';

/**
 * Points the clone's origin at a GitLab-style URL like a Maintainer's, while git still fetches from the local bare
 * remote (through url.<remote>.insteadOf) and pushes to it (through remote.origin.pushurl).
 */
export async function useGitlabOrigin(clone: string, remote: string): Promise<void> {
  const url = `git@${GITLAB_HOST}:${GITLAB_PROJECT}.git`;
  await git(clone, 'remote', 'set-url', 'origin', url);
  await git(clone, 'remote', 'set-url', '--push', 'origin', remote);
  await git(clone, 'config', `url.${remote}.insteadOf`, url);
}
