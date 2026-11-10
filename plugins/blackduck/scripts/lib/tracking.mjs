// @ts-check
// Pure bookkeeping for issues shown to Claude. `tracked` maps fingerprint -> record and is never mutated.
//   pending: Claude was just asked to fix it and the attempt has not been checked by a scan yet.
//   tries:   fix attempts that a scan has checked.

/** @typedef {import('./types.mjs').Tracked} Tracked */
/** @typedef {import('./types.mjs').Outcome} Outcome */

/**
 * @param {string} fingerprint
 * @param {import('./types.mjs').TrackedRecord} record
 * @param {Outcome['outcome']} kind
 * @param {number} tries
 * @param {string} at
 * @returns {Outcome}
 */
const outcome = (fingerprint, record, kind, tries, at) => ({
  fingerprint,
  outcome: kind,
  tries,
  file: record.file,
  id: record.id,
  severity: record.severity,
  cwe: record.cwe,
  line: record.line,
  firstReportedAt: record.firstReportedAt,
  resolvedAt: at,
});

// An issue was just shown to Claude (a blocking Stop): start or re-arm an attempt.
/**
 * @param {Tracked} tracked
 * @param {Array<{ file: string, issue: import('./types.mjs').Issue }>} shown
 * @param {string} now
 * @returns {Tracked}
 */
export function markShown(tracked, shown, now) {
  const next = { ...tracked };
  for (const { file, issue } of shown) {
    const prev = next[issue.fingerprint];
    next[issue.fingerprint] = {
      file,
      id: issue.id,
      severity: issue.severity,
      cwe: issue.cwe,
      line: issue.startLine,
      firstReportedAt: prev?.firstReportedAt ?? now,
      tries: prev?.tries ?? 0,
      pending: true,
    };
  }
  return next;
}

// A scan of `file` returned `scanIssues` (every issue Sigma found, unfiltered). "Fixed" means absent.
/**
 * @param {Tracked} tracked
 * @param {string} file
 * @param {import('./types.mjs').Issue[]} scanIssues
 * @param {string} now
 * @returns {{ tracked: Tracked, outcomes: Outcome[] }}
 */
export function reconcileFile(tracked, file, scanIssues, now) {
  const present = new Map(scanIssues.map((i) => [i.fingerprint, i]));
  /** @type {Tracked} */
  const next = {};
  /** @type {Outcome[]} */
  const outcomes = [];
  for (const [fingerprint, record] of Object.entries(tracked)) {
    if (record.file !== file) {
      next[fingerprint] = record;
      continue;
    }
    const tries = record.tries + (record.pending ? 1 : 0);
    const still = present.get(fingerprint);
    if (!still) {
      outcomes.push(outcome(fingerprint, record, 'fixed', tries, now));
    } else {
      next[fingerprint] = { ...record, tries, pending: false, line: still.startLine };
    }
  }
  return { tracked: next, outcomes };
}

// Tracking ends. With `failed`, a pending attempt was never checked, so it is unverified and not counted.
/**
 * @param {Tracked} tracked
 * @param {string} now
 * @param {{ file?: string, failed?: boolean }} [options]
 * @returns {{ tracked: Tracked, outcomes: Outcome[] }}
 */
export function flush(tracked, now, { file, failed = false } = {}) {
  /** @type {Tracked} */
  const next = {};
  /** @type {Outcome[]} */
  const outcomes = [];
  for (const [fingerprint, record] of Object.entries(tracked)) {
    if (file && record.file !== file) {
      next[fingerprint] = record;
      continue;
    }
    if (failed && record.pending) outcomes.push(outcome(fingerprint, record, 'unverified', record.tries, now));
    else outcomes.push(outcome(fingerprint, record, 'unresolved', record.tries, now));
  }
  return { tracked: next, outcomes };
}
