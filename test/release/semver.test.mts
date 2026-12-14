import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareSemver, parseFinalTag, parseReleaseBranch } from '../../tools/release/semver.mts';

test('parseFinalTag accepts only vX.Y.Z', () => {
  assert.equal(parseFinalTag('v1.2.3'), '1.2.3');
  for (const t of ['1.2.3', 'v1.2', 'v1.2.3-rc1', 'v1.2.3.4', 'vx.y.z']) assert.equal(parseFinalTag(t), null, t);
});

test('parseReleaseBranch accepts only release-X.Y.Z', () => {
  assert.equal(parseReleaseBranch('release-1.2.3'), '1.2.3');
  for (const b of [
    'release/1.2.3',
    'release-1.2',
    'release-1.2.3.4',
    'release-foo',
    'Release-1.2.3',
    'release-1.2.3-rc1',
    'main',
    'releases-1.0.0',
  ]) {
    assert.equal(parseReleaseBranch(b), null, b);
  }
});

test('compareSemver is numeric', () => {
  assert.ok(compareSemver('1.10.0', '1.9.9') > 0);
  assert.ok(compareSemver('1.0.0', '1.0.1') < 0);
  assert.equal(compareSemver('2.0.0', '2.0.0'), 0);
});
