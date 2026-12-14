import assert from 'node:assert/strict';
import { test } from 'node:test';
import { releaseChangelog, setPluginVersion } from '../../tools/release/edits.mts';
import { ReleaseError } from '../../tools/release/preflight.mts';

// Fixed fixtures, not the repo's files: on a release commit those have a version and an empty [Unreleased].
const withoutVersion = [
  '{',
  '  "$schema": "https://json.schemastore.org/claude-code-plugin-manifest.json",',
  '  "name": "blackduck",',
  '  "displayName": "Black Duck",',
  '  "description": "Black Duck Claude plugin with SCA and SAST scanning.",',
  '  "author": {',
  '    "name": "Black Duck Software, Inc.",',
  '    "version": "nested, not the plugin version"',
  '  },',
  '  "license": "Apache-2.0"',
  '}',
  '',
].join('\n');
const withVersion = [
  '{',
  '  "name": "blackduck",',
  '  "description": "Black Duck Claude plugin with SCA and SAST scanning.",',
  '  "version": "0.1.0",',
  '  "license": "Apache-2.0"',
  '}',
  '',
].join('\n');

test('fixtures: one plugin.json without a version, one with', () => {
  assert.equal(JSON.parse(withoutVersion).version, undefined);
  assert.equal(JSON.parse(withVersion).version, '0.1.0');
});

test('setPluginVersion replaces an existing version line', () =>
  assert.equal(setPluginVersion(withVersion, '1.0.0'), withVersion.replace('"0.1.0"', '"1.0.0"')));

test('setPluginVersion inserts after description when absent, keeping other lines byte-identical', () => {
  const out = setPluginVersion(withoutVersion, '1.0.0');
  assert.equal(out.replace('  "version": "1.0.0",\n', ''), withoutVersion);
  assert.equal(JSON.parse(out).version, '1.0.0');
  assert.equal(JSON.parse(out).author.version, 'nested, not the plugin version');
});

test('setPluginVersion replaces a version that is the last key (no trailing comma)', () => {
  const text = '{\n  "name": "blackduck",\n  "description": "d",\n  "version": "0.1.0"\n}\n';
  assert.equal(
    setPluginVersion(text, '1.0.0'),
    '{\n  "name": "blackduck",\n  "description": "d",\n  "version": "1.0.0"\n}\n',
  );
});

test('setPluginVersion replaces a version line with another indent', () => {
  const text = '{\n    "name": "blackduck",\n    "version": "0.1.0",\n    "description": "d"\n}\n';
  assert.equal(setPluginVersion(text, '1.0.0'), text.replace('0.1.0', '1.0.0'));
});

test('setPluginVersion inserts after a description that is the last key', () => {
  const text = '{\n  "name": "blackduck",\n  "description": "d"\n}\n';
  const out = setPluginVersion(text, '1.0.0');
  assert.equal(out, '{\n  "name": "blackduck",\n  "description": "d",\n  "version": "1.0.0"\n}\n');
});

test('setPluginVersion throws a ReleaseError when the result would not be valid JSON with that version', () => {
  // The input is valid JSON; the line edit is what fails, and the message says so.
  const editFailed = (error: Error) => {
    assert.ok(error instanceof ReleaseError);
    assert.match(error.message, /^Setting "version" in plugin\.json did not give valid JSON with version 1\.0\.0/);
    return true;
  };
  assert.throws(() => setPluginVersion('{\n  "name": "blackduck",\n  "description": "d"}\n', '1.0.0'), editFailed);
  assert.throws(() => setPluginVersion('{"name":"blackduck","description":"d"}\n', '1.0.0'), /no key lines/);
  assert.throws(() => setPluginVersion('{\n  "name": "blackduck"\n}\n', '1.0.0'), ReleaseError);
});

test('setPluginVersion says when plugin.json itself is not valid JSON', () => {
  assert.throws(
    () => setPluginVersion('{\n  "name": "blackduck",\n  "description": "d",\n}\n', '1.0.0'),
    (error: Error) => {
      assert.ok(error instanceof ReleaseError);
      assert.match(error.message, /^plugin\.json is not valid JSON: /);
      return true;
    },
  );
});

test('releaseChangelog moves Unreleased into the version heading', () => {
  const out = releaseChangelog(
    '# Changelog\n\n## [Unreleased]\n### Added\n- x\n\n## [1.0.0] - 2026-10-07\n',
    '1.1.0',
    '2026-12-10',
  );
  assert.match(out, /## \[Unreleased\]\n\n## \[1\.1\.0\] - 2026-12-10\n### Added\n- x\n/);
  assert.match(out, /- x\n\n## \[1\.0\.0\] - 2026-10-07\n$/);
});

test('edits keep CRLF line endings', () => {
  const crlf = withoutVersion.replace(/\n/g, '\r\n');
  const out = setPluginVersion(crlf, '1.0.0');
  assert.ok(!/[^\r]\n/.test(out), 'no bare LF introduced');
  assert.equal(JSON.parse(out).version, '1.0.0');
  assert.equal(out.replace('  "version": "1.0.0",\r\n', ''), crlf);
  const last = setPluginVersion('{\r\n  "description": "d"\r\n}\r\n', '1.0.0');
  assert.equal(last, '{\r\n  "description": "d",\r\n  "version": "1.0.0"\r\n}\r\n');
  const log = releaseChangelog('## [Unreleased]\r\n- x\r\n', '1.1.0', '2026-12-10');
  assert.ok(!/[^\r]\n/.test(log));
  assert.equal(log, '## [Unreleased]\r\n\r\n## [1.1.0] - 2026-12-10\r\n- x\r\n');
});

test('releaseChangelog refuses an empty Unreleased section', () =>
  assert.throws(() => releaseChangelog('## [Unreleased]\n\n## [1.0.0] - 2026-10-07\n', '1.1.0', 'd'), /Unreleased/));

test('releaseChangelog refuses an Unreleased section with only subsection headings', () =>
  assert.throws(() => releaseChangelog('## [Unreleased]\n### Added\n\n## [1.0.0] - x\n', '1.1.0', 'd'), /Unreleased/));

test('releaseChangelog refuses a changelog without an Unreleased section', () =>
  assert.throws(() => releaseChangelog('# Changelog\n', '1.1.0', 'd'), /Unreleased/));

test('releaseChangelog replaces an existing heading for the same version', () => {
  const text = [
    '# Changelog',
    '',
    '## [Unreleased]',
    '### Changed',
    '- c',
    '',
    '### Added',
    '- new',
    '',
    '## [1.0.0] - 2026-10-07',
    '### Added',
    '- old',
    '',
    '### Features',
    '- f',
    '',
    '[Unreleased]: https://example.com/compare/v1.0.0...HEAD',
    '[1.0.0]: https://example.com/releases/tag/v1.0.0',
  ].join('\n');
  const out = releaseChangelog(text, '1.0.0', '2026-12-10');
  assert.equal(
    out,
    [
      '# Changelog',
      '',
      '## [Unreleased]',
      '',
      '## [1.0.0] - 2026-12-10',
      '### Changed',
      '- c',
      '',
      '### Added',
      '- new',
      '- old',
      '',
      '### Features',
      '- f',
      '',
      '[Unreleased]: https://example.com/compare/v1.0.0...HEAD',
      '[1.0.0]: https://example.com/releases/tag/v1.0.0',
    ].join('\n'),
  );
});

test('releaseChangelog leaves older sections and link-reference lines byte-for-byte', () => {
  const older = [
    '## [1.0.0] - 2026-10-07',
    '### Added',
    '- Initial release',
    '',
    '## [0.9.0] - 2026-09-01',
    '### Fixed',
    '- an old fix',
    '',
    '[Unreleased]: https://example.com/compare/v1.0.0...HEAD',
    '[1.0.0]: https://example.com/releases/tag/v1.0.0',
    '[0.9.0]: https://example.com/releases/tag/v0.9.0',
    '',
  ].join('\n');
  const text = `# Changelog\n\n## [Unreleased]\n### Fixed\n- a fix\n\n${older}`;
  const out = releaseChangelog(text, '1.1.0', '2026-12-10');
  assert.equal(out, `# Changelog\n\n## [Unreleased]\n\n## [1.1.0] - 2026-12-10\n### Fixed\n- a fix\n\n${older}`);
});
