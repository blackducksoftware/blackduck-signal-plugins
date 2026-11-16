import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hunksFromPatch, mergeRanges, overlaps, rangesForEdit, rangesForWrite, shiftRanges } from '../lib/ranges.mts';

test('rangesForWrite marks every line of the file', () => {
  assert.deepEqual(rangesForWrite('a\nb\nc\n'), [{ start: 1, end: 3 }]);
  assert.deepEqual(rangesForWrite('a\nb\nc'), [{ start: 1, end: 3 }]);
});

test('rangesForWrite of an empty file marks nothing', () => {
  assert.deepEqual(rangesForWrite(''), []);
});

test('rangesForEdit finds a single-line replacement', () => {
  const content = 'one\ntwo\nTHREE\nfour\n';
  assert.deepEqual(rangesForEdit(content, 'THREE'), [{ start: 3, end: 3 }]);
});

test('rangesForEdit spans every line of a multi-line replacement', () => {
  const content = 'one\nA\nB\nC\nfive\n';
  assert.deepEqual(rangesForEdit(content, 'A\nB\nC'), [{ start: 2, end: 4 }]);
});

test('rangesForEdit does not count a trailing newline as an extra line', () => {
  const content = 'one\nA\nB\nfour\n';
  assert.deepEqual(rangesForEdit(content, 'A\nB\n'), [{ start: 2, end: 3 }]);
});

test('rangesForEdit marks every occurrence when the text appears more than once', () => {
  const content = 'x = 1\ny\nx = 1\n';
  assert.deepEqual(rangesForEdit(content, 'x = 1'), [
    { start: 1, end: 1 },
    { start: 3, end: 3 },
  ]);
});

test('rangesForEdit returns nothing for an empty replacement (pure deletion)', () => {
  assert.deepEqual(rangesForEdit('a\nb\n', ''), []);
});

test('rangesForEdit returns nothing when the text is not in the file', () => {
  assert.deepEqual(rangesForEdit('a\nb\n', 'zzz'), []);
});

test('mergeRanges sorts and merges overlapping and adjacent ranges', () => {
  assert.deepEqual(
    mergeRanges([
      { start: 10, end: 12 },
      { start: 1, end: 3 },
      { start: 3, end: 5 },
      { start: 6, end: 6 },
    ]),
    [
      { start: 1, end: 6 },
      { start: 10, end: 12 },
    ],
  );
});

test('overlaps is true when an issue range touches an edited range', () => {
  const ranges = [{ start: 10, end: 12 }];
  assert.equal(overlaps({ startLine: 12, endLine: 20 }, ranges), true); // starts on last edited line
  assert.equal(overlaps({ startLine: 5, endLine: 10 }, ranges), true); // ends on first edited line
  assert.equal(overlaps({ startLine: 1, endLine: 30 }, ranges), true); // contains the edit
  assert.equal(overlaps({ startLine: 11, endLine: 11 }, ranges), true); // inside
});

test('overlaps is false when the issue is outside every edited range', () => {
  const ranges = [{ start: 10, end: 12 }, { start: 20, end: 22 }];
  assert.equal(overlaps({ startLine: 13, endLine: 19 }, ranges), false);
  assert.equal(overlaps({ startLine: 1, endLine: 9 }, ranges), false);
  assert.equal(overlaps({ startLine: 1, endLine: 5 }, []), false);
});

test('hunksFromPatch splits context hunks and finds added lines', () => {
  const single = hunksFromPatch([
    { oldStart: 18, oldLines: 7, newStart: 18, newLines: 7, lines: [' a', ' b', ' c', '-old', '+new', ' d', ' e', ' f'] },
  ]);
  assert.deepEqual(single.hunks, [{ oldStart: 21, oldLines: 1, newStart: 21, newLines: 1 }]);
  assert.deepEqual(single.ranges, [{ start: 21, end: 21 }]);

  const two = hunksFromPatch([
    { oldStart: 1, oldLines: 8, newStart: 1, newLines: 9, lines: [' a', '-b', '+B', ' c', ' d', ' e', '+extra', ' f', ' g', '\\ No newline at end of file'] },
  ]);
  assert.deepEqual(two.hunks, [
    { oldStart: 2, oldLines: 1, newStart: 2, newLines: 1 },
    { oldStart: 5, oldLines: 0, newStart: 6, newLines: 1 },
  ]);
  assert.deepEqual(two.ranges, [{ start: 2, end: 2 }, { start: 6, end: 6 }]);

  const insertion = hunksFromPatch([
    { oldStart: 7, oldLines: 6, newStart: 7, newLines: 8, lines: [' a', ' b', ' c', '+x', '+y', ' d', ' e', ' f'] },
  ]);
  assert.deepEqual(insertion.hunks, [{ oldStart: 9, oldLines: 0, newStart: 10, newLines: 2 }]);
  assert.deepEqual(insertion.ranges, [{ start: 10, end: 11 }]);

  const deletion = hunksFromPatch([
    { oldStart: 1, oldLines: 7, newStart: 1, newLines: 5, lines: [' a', ' b', '-c', '-d', ' e', ' f', ' g'] },
  ]);
  assert.deepEqual(deletion.hunks, [{ oldStart: 3, oldLines: 2, newStart: 2, newLines: 0 }]);
  assert.deepEqual(deletion.ranges, []);
});

test('shiftRanges moves, keeps and drops lines', () => {
  const r = (start: number, end: number) => ({ start, end });
  const insertAt10 = { oldStart: 9, oldLines: 0, newStart: 10, newLines: 10 };
  assert.deepEqual(shiftRanges([r(50, 52)], [insertAt10]), [r(60, 62)]);
  assert.deepEqual(shiftRanges([r(50, 52)], [{ oldStart: 60, oldLines: 0, newStart: 61, newLines: 10 }]), [r(50, 52)]);
  assert.deepEqual(shiftRanges([r(50, 52)], [{ oldStart: 51, oldLines: 1, newStart: 51, newLines: 1 }]), [r(50, 50), r(52, 52)]);
  assert.deepEqual(shiftRanges([r(50, 52)], [insertAt10, { oldStart: 51, oldLines: 1, newStart: 61, newLines: 1 }]), [r(60, 60), r(62, 62)]);
  assert.deepEqual(shiftRanges([r(50, 52)], [{ oldStart: 5, oldLines: 5, newStart: 4, newLines: 0 }]), [r(45, 47)]);
  assert.deepEqual(shiftRanges([r(1, Number.MAX_SAFE_INTEGER)], [insertAt10]), [r(1, 9), r(20, Number.MAX_SAFE_INTEGER)]);
  assert.deepEqual(shiftRanges([r(5, 5)], [{ oldStart: 5, oldLines: 1, newStart: 5, newLines: 0 }]), []);
  assert.deepEqual(shiftRanges([r(3, 3)], [{ oldStart: 3, oldLines: 0, newStart: 4, newLines: 2 }]), [r(3, 3)]);
  assert.deepEqual(shiftRanges([r(4, 4)], [{ oldStart: 3, oldLines: 0, newStart: 4, newLines: 2 }]), [r(6, 6)]);
});
