// Shared types. No runtime code.

/** 1-based, inclusive line range. */
export type Range = { start: number; end: number };

/** One Sigma finding, as returned by `parseResult`. */
export type Issue = {
  id: string;
  fingerprint: string;
  title: string;
  severity: string;
  cwe: Array<string | number>;
  file: string;
  startLine: number;
  endLine: number;
  message: string;
  remediation: string;
};

export type ScanFailure =
  | { status: 'not_found' }
  | { status: 'timeout' }
  | { status: 'crash'; detail?: string }
  | { status: 'error'; detail?: string }
  /** No Sigma could be found or installed: the paths looked at and what failed. */
  | { status: 'no_sigma'; missing: string[]; failures: string[] }
  /** An install for this workspace is still running past the wait the Stop allowed. */
  | { status: 'installing' }
  /** Nothing is installed or installing for this workspace, although an install could run. */
  | { status: 'not_installed' };

/**
 * What one Sigma call covered. `requested` counts the paths passed; `identified` is Sigma's own count of
 * analysed files (null when it printed none); `missing` are paths Sigma warned do not exist; `unsafe` are
 * paths kept out of the call because they cannot be passed safely.
 */
export type Coverage = { requested: number; identified: number | null; missing: string[]; unsafe: string[] };

/** `coverage` is absent only from callers that cannot report it; `warning` is a one-line note for the user. */
export type ScanResult = { status: 'ok'; issues: Issue[]; coverage?: Coverage; warning?: string } | ScanFailure;

/** One hunk header: `oldLines` lines at `oldStart` became `newLines` lines at `newStart` (1-based). */
export type Hunk = { oldStart: number; oldLines: number; newStart: number; newLines: number };

/** One file changed between two snapshots. Paths are absolute. */
export type FileChange = {
  kind: 'added' | 'modified' | 'renamed' | 'deleted' | 'mode';
  file: string;
  /** Renames only: the path before the rename. */
  oldFile?: string;
  /** New-side changed lines; empty for deleted, mode-only and pure renames, and for files `wantRanges` rejects. */
  ranges: Range[];
  /** The `-U0` hunk headers the ranges came from, for shifting earlier ranges. Empty when no diff ran. */
  hunks: Hunk[];
  /** Blob ids of the two sides, as `diff-tree` reports them (all zeros for a missing side). */
  oldSha: string;
  newSha: string;
  /** Set when the per-file diff or read failed and `ranges` is the whole file. */
  diffFailed?: boolean;
};

/** State saved when a command window opens: where it started, and either a git tree or the dependency-file hashes. */
export type WindowPre = {
  /** The window's id, as its caller named it. */
  id?: string;
  root: string;
  /** Tree of the working folder; null outside a repository, when the snapshot failed, or with git scanning off. */
  tree: string | null;
  /** Set only when `tree` is null. */
  manifests?: Record<string, string | null>;
  /** Which listing found `manifests`; absent on windows written by older builds. */
  listing?: 'git' | 'walk';
  /** Set when the snapshot failed inside a repository. */
  failed?: string;
  /** Strings from the caller, plus the session that opened the window. */
  meta?: Record<string, string>;
};

/** An edited file and the lines changed in it. */
export type EditRecord = {
  file: string;
  ranges: Range[];
  /** Git blob id of the content `ranges` refer to. Absent on records written by older builds. */
  base?: string;
  /** Set once the file was reported as not analysed; a new edit clears it. */
  warned?: NotAnalysedReason;
};

/** A command window whose changes could not be checked because git failed inside the repository. */
export type WorkspaceFailure = { name: string; root: string; detail: string };

/** An issue shown to Claude and awaiting an outcome. */
export type TrackedRecord = {
  file: string;
  id: string;
  severity: string;
  cwe: Array<string | number>;
  line: number;
  firstReportedAt: string;
  tries: number;
  pending: boolean;
};

/** Keyed by issue fingerprint. */
export type Tracked = Record<string, TrackedRecord>;

/** One logged issue outcome. */
export type Outcome = {
  fingerprint: string;
  outcome: 'fixed' | 'unresolved' | 'unverified';
  tries: number;
  file: string;
  id: string;
  severity: string;
  cwe: Array<string | number>;
  line: number;
  firstReportedAt: string;
  resolvedAt: string;
};

export type Env = Record<string, string | undefined>;

/** The result of one Sigma install. `missing` lists paths looked at; `failures` says what failed. */
export type InstallOutcome =
  | { ok: true; path: string; version: string; downloaded: boolean }
  | { ok: false; exit?: number | null; detail?: string; missing: string[]; failures: string[] };

/** The Sigma a scan uses, or where the hook looked and what failed. */
export type SigmaResolution =
  | { path: string; source: 'override' }
  | { path: string; version: string; source: 'installed' }
  | { path: string; version: string; source: 'fallback'; warning: string }
  /** `installDetail` is the failed install's recorded detail, which `failures` also quotes; a log keeps it at DEBUG. */
  | { missing: string[]; failures: string[]; installDetail?: string }
  | { pending: 'installing' | 'not_installed'; waitedMs: number };

/** Injectable dependencies of `handle`. */
export type HookDeps = {
  /** State root; `stateRoot(env)` when unset. Only tests set it. */
  base?: string;
  env: Env;
  runSigmaBatch: typeof import('./sigma.mts').runSigmaBatch;
  /** Clock in milliseconds, for the scan deadline. */
  now: () => number;
  /** Starts a Sigma install for the workspace root without waiting for it; its entries go under `session`. */
  startInstall: (root: string, session?: string) => void;
  /** The SessionStart sentence about the Polaris default Sigma for an unlinked workspace, or null. */
  sigmaNote: (root: string) => Promise<string | null>;
  /** Hook log writer options; only tests set them. */
  logOptions?: import('./log.mts').LogOptions;
};

export type NotScannableReason = 'missing' | 'unreadable' | 'empty';

export type Scannability = { scannable: true; realPath: string } | { scannable: false; reason: NotScannableReason };

/** Why a recorded file was not analysed: skipped before the call, lost to a failed call, or left over when the scan deadline passed. */
export type NotAnalysedReason =
  | NotScannableReason
  | ScanFailure['status']
  | 'out of time'
  | 'not scanned'
  | 'coverage unconfirmed'
  | 'unsafe path';

export type NotAnalysed = { file: string; reason: NotAnalysedReason; detail?: string };
