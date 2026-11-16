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
  | { status: 'error'; detail?: string };

export type ScanResult = { status: 'ok'; issues: Issue[] } | ScanFailure;

/** One hunk header: `oldLines` lines at `oldStart` became `newLines` lines at `newStart` (1-based). */
export type Hunk = { oldStart: number; oldLines: number; newStart: number; newLines: number };

/** A Claude Code `structuredPatch` entry: a hunk with context lines. */
export type PatchHunk = Hunk & { lines: string[] };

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
};

/** State saved before a Bash command: where it started, and either a git tree or the dependency-file hashes. */
export type BashPre = {
  cwd: string;
  /** Tree of the working folder; null when it is not in a git repository. */
  tree: string | null;
  /** Set only when `tree` is null. */
  manifests?: Record<string, string | null>;
};

/** An edited file and the lines changed in it. */
export type EditRecord = {
  file: string;
  ranges: Range[];
  /** Set once the file was reported as not analysed; a new edit clears it. */
  warned?: NotAnalysedReason;
};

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

/** Hook payload from Claude Code. */
export type HookInput = {
  hook_event_name?: string;
  tool_name?: string;
  tool_input?: { file_path?: string; content?: string; new_string?: string };
  cwd: string;
  session_id?: string;
  tool_use_id?: string;
  tool_response?: { type?: string; structuredPatch?: PatchHunk[] };
  source?: string;
};

export type HookOutput = { decision?: 'block'; reason?: string; systemMessage?: string };

export type Env = Record<string, string | undefined>;

/** Injectable dependencies of `handle`. */
export type HookDeps = {
  /** State directory; defaults to the OS temp dir. */
  base?: string;
  env: Env;
  runSigmaBatch: typeof import('./sigma.mts').runSigmaBatch;
  /** Clock in milliseconds, for the scan deadline. */
  now: () => number;
};

export type NotScannableReason = 'missing' | 'unreadable' | 'empty';

export type Scannability = { scannable: true; realPath: string } | { scannable: false; reason: NotScannableReason };

/** Why a recorded file was not analysed: skipped before the call, lost to a failed call, or left over when the scan deadline passed. */
export type NotAnalysedReason = NotScannableReason | ScanFailure['status'] | 'out of time';

export type NotAnalysed = { file: string; reason: NotAnalysedReason; detail?: string };
