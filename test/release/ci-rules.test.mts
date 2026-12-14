// The CI rules that pick release branches must match release-X.Y.Z exactly: an unanchored /^release-/ also matched
// branches like release-branch-hyphen, which then got a branch pipeline with the full scans and a failing version job.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ci = readFileSync(fileURLToPath(new URL('../../.gitlab-ci.yml', import.meta.url)), 'utf8');

test('every CI rule on a release branch matches release-X.Y.Z exactly', () => {
  const rules = ci.match(/\$CI_COMMIT_BRANCH =~ \/\^release[^/]*\/[^\s]*/g) ?? [];
  assert.ok(rules.length > 0, 'found the release-branch rules');
  const loose = rules.filter((rule) => !rule.startsWith('$CI_COMMIT_BRANCH =~ /^release-\\d+\\.\\d+\\.\\d+$/'));
  assert.deepEqual(loose, []);
});
