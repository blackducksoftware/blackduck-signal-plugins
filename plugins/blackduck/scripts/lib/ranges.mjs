// @ts-check
// Line ranges are 1-based and inclusive: { start, end }.

/** @typedef {import('./types.mjs').Range} Range */

/**
 * @param {string} content
 * @param {number} index
 */
const lineOf = (content, index) => content.slice(0, index).split('\n').length;

/**
 * @param {string} content
 * @returns {Range[]}
 */
export function rangesForWrite(content) {
  if (content === '') return [];
  const lines = content.split('\n');
  const count = content.endsWith('\n') ? lines.length - 1 : lines.length;
  return [{ start: 1, end: count }];
}

// Every occurrence of newString is marked, so a repeated or replace_all edit is covered (conservative).
/**
 * @param {string} content
 * @param {string} newString
 * @returns {Range[]}
 */
export function rangesForEdit(content, newString) {
  if (!newString) return [];
  const trimmed = newString.endsWith('\n') ? newString.slice(0, -1) : newString;
  const span = newString.split('\n').length - (newString.endsWith('\n') ? 1 : 0);
  /** @type {Range[]} */
  const ranges = [];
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

/**
 * @param {Range[]} ranges
 * @returns {Range[]}
 */
export function mergeRanges(ranges) {
  const sorted = [...ranges].sort((a, b) => a.start - b.start);
  /** @type {Range[]} */
  const merged = [];
  for (const r of sorted) {
    const last = merged.at(-1);
    if (last && r.start <= last.end + 1) last.end = Math.max(last.end, r.end);
    else merged.push({ ...r });
  }
  return merged;
}

/**
 * @param {{ startLine: number, endLine: number }} issue
 * @param {Range[]} ranges
 */
export function overlaps(issue, ranges) {
  return ranges.some((r) => issue.startLine <= r.end && issue.endLine >= r.start);
}
