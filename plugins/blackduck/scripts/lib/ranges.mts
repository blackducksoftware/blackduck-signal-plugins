// Line ranges are 1-based and inclusive: { start, end }.
import type { Range } from './types.mts';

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

export function overlaps(issue: { startLine: number; endLine: number }, ranges: Range[]) {
  return ranges.some((r) => issue.startLine <= r.end && issue.endLine >= r.start);
}
