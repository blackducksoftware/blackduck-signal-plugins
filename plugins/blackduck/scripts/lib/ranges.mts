// Line ranges are 1-based and inclusive: { start, end }.
import type { Hunk, Range } from './types.mts';

const lineOf = (content: string, index: number) => content.slice(0, index).split('\n').length;

export function rangesForWrite(content: string): Range[] {
  if (content === '') return [];
  const lines = content.split('\n');
  const count = content.endsWith('\n') ? lines.length - 1 : lines.length;
  return [{ start: 1, end: count }];
}

// Every occurrence of newString is marked, so a repeated or replace_all edit is covered (conservative).
export function rangesForEdit(content: string, newString: string): Range[] {
  if (!newString) return [];
  const trimmed = newString.endsWith('\n') ? newString.slice(0, -1) : newString;
  const span = newString.split('\n').length - (newString.endsWith('\n') ? 1 : 0);
  const ranges: Range[] = [];
  let from = 0;
  for (;;) {
    const at = content.indexOf(newString, from);
    if (at === -1) break;
    const start = lineOf(content, at);
    ranges.push({ start, end: start + Math.max(span, 1) - 1 });
    from = at + Math.max(trimmed.length, 1);
  }
  return ranges;
}

export function mergeRanges(ranges: Range[]): Range[] {
  const sorted = [...ranges].sort((a, b) => a.start - b.start);
  const merged: Range[] = [];
  for (const r of sorted) {
    const last = merged.at(-1);
    if (last && r.start <= last.end + 1) last.end = Math.max(last.end, r.end);
    else merged.push({ ...r });
  }
  return merged;
}

/** New-side lines written by zero-context hunks. */
export const addedLines = (hunks: Hunk[]): Range[] =>
  mergeRanges(
    hunks.filter((h) => h.newLines > 0).map((h) => ({ start: h.newStart, end: h.newStart + h.newLines - 1 })),
  );

/** Moves 1-based ranges recorded on the old file onto the new file. `hunks` are zero-context, old-side ascending, non-overlapping. */
export function shiftRanges(ranges: Range[], hunks: Hunk[]): Range[] {
  const shifted: Range[] = [];
  for (const { start, end } of ranges) {
    let cur = start;
    let delta = 0;
    const emit = (from: number, to: number) => {
      shifted.push({ start: from + delta, end: to === Number.MAX_SAFE_INTEGER ? to : to + delta });
    };
    for (const h of hunks) {
      if (cur > end) break;
      // `last` is the final old line the hunk covers; an insertion sits after `oldStart`.
      const last = h.oldLines > 0 ? h.oldStart + h.oldLines - 1 : h.oldStart;
      if (last >= cur) {
        const above = h.oldLines > 0 ? h.oldStart - 1 : h.oldStart;
        if (above >= cur) emit(cur, Math.min(end, above));
        cur = last + 1;
      }
      delta += h.newLines - h.oldLines;
    }
    if (cur <= end) emit(cur, end);
  }
  return mergeRanges(shifted);
}

export function overlaps(issue: { startLine: number; endLine: number }, ranges: Range[]) {
  return ranges.some((r) => issue.startLine <= r.end && issue.endLine >= r.start);
}
