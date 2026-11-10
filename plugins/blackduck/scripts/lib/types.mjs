// Shared JSDoc types, checked by `npm run typecheck`. No runtime code.
export {};

/** @typedef {{ start: number, end: number }} Range 1-based, inclusive line range. */

/**
 * @typedef {object} Issue One Sigma finding, as returned by `parseResult`.
 * @property {string} id
 * @property {string} fingerprint
 * @property {string} title
 * @property {string} severity
 * @property {Array<string | number>} cwe
 * @property {string} file
 * @property {number} startLine
 * @property {number} endLine
 * @property {string} message
 * @property {string} remediation
 */

/** @typedef {{ status: 'not_found' } | { status: 'timeout' } | { status: 'crash', detail?: string } | { status: 'error', detail?: string }} ScanFailure */

/** @typedef {{ status: 'ok', issues: Issue[] } | ScanFailure} ScanResult */

/**
 * @typedef {object} EditRecord An edited file and the lines changed in it.
 * @property {string} file
 * @property {Range[]} ranges
 * @property {NotAnalysedReason} [warned] Set once the file was reported as not analysed; a new edit clears it.
 */

/**
 * @typedef {object} TrackedRecord An issue shown to Claude and awaiting an outcome.
 * @property {string} file
 * @property {string} id
 * @property {string} severity
 * @property {Array<string | number>} cwe
 * @property {number} line
 * @property {string} firstReportedAt
 * @property {number} tries
 * @property {boolean} pending
 */

/** @typedef {Record<string, TrackedRecord>} Tracked Keyed by issue fingerprint. */

/**
 * @typedef {object} Outcome One logged issue outcome.
 * @property {string} fingerprint
 * @property {'fixed' | 'unresolved' | 'unverified'} outcome
 * @property {number} tries
 * @property {string} file
 * @property {string} id
 * @property {string} severity
 * @property {Array<string | number>} cwe
 * @property {number} line
 * @property {string} firstReportedAt
 * @property {string} resolvedAt
 */

/**
 * @typedef {object} HookInput Hook payload from Claude Code.
 * @property {string} [hook_event_name]
 * @property {string} [tool_name]
 * @property {{ file_path?: string, content?: string, new_string?: string }} [tool_input]
 * @property {string} cwd
 * @property {string} [session_id]
 * @property {string} [tool_use_id]
 * @property {string} [source]
 */

/** @typedef {{ decision?: 'block', reason?: string, systemMessage?: string }} HookOutput */

/** @typedef {Record<string, string | undefined>} Env */

/**
 * @typedef {object} HookDeps Injectable dependencies of `handle`.
 * @property {string} [base] State directory; defaults to the OS temp dir.
 * @property {Env} env
 * @property {typeof import('./sigma.mjs').runSigmaBatch} runSigmaBatch
 * @property {() => number} now Clock in milliseconds, for the scan deadline.
 */

/** @typedef {'missing' | 'unreadable' | 'empty' | 'vendored' | 'too large' | 'test file'} NotScannableReason */

/** @typedef {{ scannable: true, realPath: string } | { scannable: false, reason: NotScannableReason }} Scannability */

/**
 * @typedef {NotScannableReason | ScanFailure['status'] | 'out of time'} NotAnalysedReason Why a recorded file was
 * not analysed: skipped before the call, lost to a failed call, or left over when the scan deadline passed.
 */

/** @typedef {{ file: string, reason: NotAnalysedReason, detail?: string }} NotAnalysed */
