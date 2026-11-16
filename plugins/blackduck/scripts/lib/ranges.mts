// Line ranges are 1-based and inclusive: { start, end }.
import type { Hunk, PatchHunk, Range } from './types.mts';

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

/** Splits context-bearing hunks into zero-context hunks, plus the new-side lines they wrote. */
export function hunksFromPatch(patch: PatchHunk[]): { hunks: Hunk[]; ranges: Range[] } {
  const hunks: Hunk[] = [];
  const written: Range[] = [];
  for (const { oldStart, newStart, lines } of patch) {
    let o = oldStart;
    let n = newStart;
    let run: Hunk | null = null;
    // git's convention for an empty side: the start is the line before the gap.
    const close = () => {
      if (!run) return;
      if (run.oldLines === 0) run.oldStart -= 1;
      if (run.newLines === 0) run.newStart -= 1;
      hunks.push(run);
      run = null;
    };
    for (const line of lines) {
      const mark = line[0];
      if (mark === '\\') continue;
      if (mark === '-' || mark === '+') {
        run ??= { oldStart: o, oldLines: 0, newStart: n, newLines: 0 };
        if (mark === '-') {
          run.oldLines += 1;
          o += 1;
        } else {
          run.newLines += 1;
          written.push({ start: n, end: n });
          n += 1;
        }
      } else {
        close();
        o += 1;
        n += 1;
      }
    }
    close();
  }
  return { hunks, ranges: mergeRanges(written) };
}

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
