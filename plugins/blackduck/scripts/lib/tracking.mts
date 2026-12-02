// Pure bookkeeping for issues shown to Claude. `tracked` maps fingerprint -> record and is never mutated.
//   pending: Claude was just asked to fix it and the attempt has not been checked by a scan yet.
//   tries:   fix attempts that a scan has checked.
import type { Issue, Outcome, Tracked, TrackedRecord } from './types.mts';

const outcome = (
  fingerprint: string,
  record: TrackedRecord,
  kind: Outcome['outcome'],
  tries: number,
  at: string,
): Outcome => ({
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
export function markShown(tracked: Tracked, shown: Array<{ file: string; issue: Issue }>, now: string): Tracked {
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

// A recorded file was renamed: its tracked issues follow it, so they are reconciled under the new path.
export function renameFile(tracked: Tracked, from: string, to: string): Tracked {
  const next: Tracked = {};
  for (const [fingerprint, record] of Object.entries(tracked)) {
    next[fingerprint] = record.file === from ? { ...record, file: to } : record;
  }
  return next;
}

// A scan of `file` returned `scanIssues` (every issue Sigma found, unfiltered). "Fixed" means absent.
export function reconcileFile(
  tracked: Tracked,
  file: string,
  scanIssues: Issue[],
  now: string,
): { tracked: Tracked; outcomes: Outcome[] } {
  const present = new Map(scanIssues.map((i) => [i.fingerprint, i]));
  const next: Tracked = {};
  const outcomes: Outcome[] = [];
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
export function flush(
  tracked: Tracked,
  now: string,
  { file, failed = false }: { file?: string; failed?: boolean } = {},
): { tracked: Tracked; outcomes: Outcome[] } {
  const next: Tracked = {};
  const outcomes: Outcome[] = [];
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
