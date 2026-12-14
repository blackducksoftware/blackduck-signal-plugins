import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import {
  CHANGELOG_BRANCH_PREFIX,
  changelogForMain,
  changelogToMain,
  type MergeRequests,
} from '../../tools/release/changelog-to-main.mts';
import { git } from '../../tools/release/git.mts';
import { cloneOf, makeRemote, type Remote } from './helpers/repo.mts';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

const HEADER = ['# Changelog', '', 'All notable changes.', ''];
const doc = (...lines: string[]) => [...HEADER, ...lines, ''].join('\n');

/** main's changelog before 0.2.0: two unreleased entries, then 0.1.1. */
const MAIN = doc(
  '## [Unreleased]',
  '### Changed',
  '- Settings moved to /plugin',
  '### Removed',
  '- The polaris server',
  '',
  '## [0.1.1] - 2026-12-10',
  '### Fixed',
  '- README install steps',
);

/** The release commit's changelog for 0.2.0: the same entries, moved under [0.2.0]. */
const RELEASED = doc(
  '## [Unreleased]',
  '',
  '## [0.2.0] - 2026-12-15',
  '### Changed',
  '- Settings moved to /plugin',
  '### Removed',
  '- The polaris server',
  '',
  '## [0.1.1] - 2026-12-10',
  '### Fixed',
  '- README install steps',
);

test('changelogForMain moves the released entries under the release section, below an empty [Unreleased]', () => {
  assert.equal(
    changelogForMain(MAIN, RELEASED, '0.2.0'),
    doc(
      '## [Unreleased]',
      '',
      '## [0.2.0] - 2026-12-15',
      '### Changed',
      '- Settings moved to /plugin',
      '### Removed',
      '- The polaris server',
      '',
      '## [0.1.1] - 2026-12-10',
      '### Fixed',
      '- README install steps',
    ),
  );
});

test('changelogForMain keeps entries merged to main after the release branch was cut', () => {
  const main = MAIN.replace('### Removed\n', '### Added\n- Something newer on main\n\n### Removed\n');
  assert.equal(
    changelogForMain(main, RELEASED, '0.2.0'),
    doc(
      '## [Unreleased]',
      '### Added',
      '- Something newer on main',
      '',
      '## [0.2.0] - 2026-12-15',
      '### Changed',
      '- Settings moved to /plugin',
      '### Removed',
      '- The polaris server',
      '',
      '## [0.1.1] - 2026-12-10',
      '### Fixed',
      '- README install steps',
    ),
  );
});

test('changelogForMain keeps an entry that was reworded on the release branch, for the reviewer', () => {
  const released = RELEASED.replace('- The polaris server', '- The separate polaris server');
  const result = changelogForMain(MAIN, released, '0.2.0');
  assert.match(result, /## \[Unreleased\]\n### Removed\n- The polaris server\n\n## \[0\.2\.0\]/);
  assert.match(result, /## \[0\.2\.0\] - 2026-12-15\n[\s\S]*- The separate polaris server/);
});

test('changelogForMain puts a patch of an older release in version order', () => {
  const main = doc(
    '## [Unreleased]',
    '### Fixed',
    '- The hotfix, also on main',
    '- Newer work',
    '',
    '## [0.3.0] - 2026-12-20',
    '### Added',
    '- Three',
    '',
    '## [0.2.0] - 2026-12-15',
    '### Added',
    '- Two',
  );
  const released = doc(
    '## [Unreleased]',
    '',
    '## [0.2.1] - 2026-12-22',
    '### Fixed',
    '- The hotfix, also on main',
    '',
    '## [0.2.0] - 2026-12-15',
    '### Added',
    '- Two',
  );
  assert.equal(
    changelogForMain(main, released, '0.2.1'),
    doc(
      '## [Unreleased]',
      '### Fixed',
      '- Newer work',
      '',
      '## [0.3.0] - 2026-12-20',
      '### Added',
      '- Three',
      '',
      '## [0.2.1] - 2026-12-22',
      '### Fixed',
      '- The hotfix, also on main',
      '',
      '## [0.2.0] - 2026-12-15',
      '### Added',
      '- Two',
    ),
  );
});

test('changelogForMain puts the section above link references when no older release is listed', () => {
  const main = `${doc('## [Unreleased]', '### Added', '- First')}\n[0.1.0]: https://example.com/v0.1.0\n`;
  const released = doc('## [Unreleased]', '', '## [0.1.0] - 2026-12-01', '### Added', '- First');
  assert.equal(
    changelogForMain(main, released, '0.1.0'),
    `${doc('## [Unreleased]', '', '## [0.1.0] - 2026-12-01', '### Added', '- First')}\n[0.1.0]: https://example.com/v0.1.0\n`,
  );
});

test('changelogForMain leaves a changelog that already has the release section unchanged', () => {
  const done = changelogForMain(MAIN, RELEASED, '0.2.0');
  assert.equal(changelogForMain(done, RELEASED, '0.2.0'), done);
});

test('changelogForMain keeps CRLF line endings', () => {
  const crlf = (text: string) => text.replaceAll('\n', '\r\n');
  assert.equal(changelogForMain(crlf(MAIN), RELEASED, '0.2.0'), crlf(changelogForMain(MAIN, RELEASED, '0.2.0')));
});

test('changelogForMain refuses a release changelog without the release section, or a main without [Unreleased]', () => {
  assert.throws(() => changelogForMain(MAIN, RELEASED, '0.3.0'), /has no ## \[0\.3\.0\] section/);
  assert.throws(() => changelogForMain(doc('## [0.1.1]'), RELEASED, '0.2.0'), /no ## \[Unreleased\] section/);
});

/** Merge requests as GitLab would see them; records what was asked. */
function fakeMergeRequests(open: Record<string, string> = {}) {
  const created: Array<{ branch: string; title: string; description: string }> = [];
  const api: MergeRequests = {
    async findOpen(branch) {
      return open[branch];
    },
    async create(mr) {
      created.push(mr);
      open[mr.branch] = `https://gitlab.example/mr/${created.length}`;
      return open[mr.branch]!;
    },
  };
  return { api, created };
}

/** A remote with main (MAIN) and the tag v0.2.0 on a release commit (RELEASED), and a CI-like clone. */
async function released(): Promise<{ r: Remote; clone: string }> {
  const r = await makeRemote();
  cleanups.push(r.cleanup);
  const base = await r.commit({ 'CHANGELOG.md': MAIN }, 'main');
  await git(r.work, 'push', '-q', 'origin', 'main');
  await git(r.work, 'checkout', '-q', '-b', 'release-0.2.0', base);
  await r.commit({ 'CHANGELOG.md': RELEASED }, 'Release 0.2.0');
  await git(r.work, 'tag', 'v0.2.0');
  await git(r.work, 'push', '-q', 'origin', 'release-0.2.0', 'v0.2.0');
  return { r, clone: await cloneOf(r.remote) };
}

test('changelogToMain pushes a branch from main with only CHANGELOG.md changed, and opens a merge request', async () => {
  const { r, clone } = await released();
  const { api, created } = fakeMergeRequests();
  const result = await changelogToMain({ cwd: clone, tag: 'v0.2.0', mergeRequests: api });

  const branch = `${CHANGELOG_BRANCH_PREFIX}0.2.0`;
  assert.deepEqual(result, { action: 'opened', branch, url: 'https://gitlab.example/mr/1' });
  assert.equal(
    await git(r.remote, 'show', `${branch}:CHANGELOG.md`),
    changelogForMain(MAIN, RELEASED, '0.2.0').trimEnd(),
  );
  assert.equal(await git(r.remote, 'rev-parse', `${branch}^`), await git(r.remote, 'rev-parse', 'main'));
  assert.equal(await git(r.remote, 'diff', '--name-only', 'main', branch), 'CHANGELOG.md');
  assert.equal(created.length, 1);
  assert.equal(created[0]!.branch, branch);
  assert.equal(created[0]!.title, 'Changelog: 0.2.0 released');
  assert.match(created[0]!.description, /v0\.2\.0/);
});

test('changelogToMain run again updates the branch and keeps the open merge request', async () => {
  const { r, clone } = await released();
  const { api, created } = fakeMergeRequests();
  await changelogToMain({ cwd: clone, tag: 'v0.2.0', mergeRequests: api });
  // main moves on before the job is retried
  await git(r.work, 'checkout', '-q', 'main');
  await r.commit({ 'README.md': 'newer' }, 'newer main');
  await git(r.work, 'push', '-q', 'origin', 'main');

  const result = await changelogToMain({ cwd: clone, tag: 'v0.2.0', mergeRequests: api });
  const branch = `${CHANGELOG_BRANCH_PREFIX}0.2.0`;
  assert.deepEqual(result, { action: 'updated', branch, url: 'https://gitlab.example/mr/1' });
  assert.equal(created.length, 1);
  assert.equal(await git(r.remote, 'rev-parse', `${branch}^`), await git(r.remote, 'rev-parse', 'main'));
});

test('changelogToMain does nothing when main already has the release section', async () => {
  const { r, clone } = await released();
  await git(r.work, 'checkout', '-q', 'main');
  await r.commit({ 'CHANGELOG.md': changelogForMain(MAIN, RELEASED, '0.2.0') }, 'changelog by hand');
  await git(r.work, 'push', '-q', 'origin', 'main');
  const { api, created } = fakeMergeRequests();
  const result = await changelogToMain({ cwd: clone, tag: 'v0.2.0', mergeRequests: api });
  assert.deepEqual(result, { action: 'none' });
  assert.equal(created.length, 0);
  assert.equal(
    await git(r.remote, 'rev-parse', '--verify', '-q', `${CHANGELOG_BRANCH_PREFIX}0.2.0`).catch(() => ''),
    '',
  );
});

test('changelogToMain refuses a tag that is not a final release tag', async () => {
  const { clone } = await released();
  await assert.rejects(
    changelogToMain({ cwd: clone, tag: 'v0.2.0-rc1', mergeRequests: fakeMergeRequests().api }),
    /not a release tag/,
  );
});
