#!/usr/bin/env node
// @ts-check
// Black Duck Sigma SAST hook. PostToolUse records what Claude edited; Stop scans those files
// with the local Sigma CLI and blocks while Claude's own changes still carry findings.
import { access, readFile } from 'node:fs/promises';
import { isAbsolute, extname, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { debugLog } from './lib/debug-log.mjs';
import { hookLogPath, writeOutcomes } from './lib/hook-log.mjs';
import { isManifestFile } from './lib/manifests.mjs';
import { changedManifests, snapshotManifests } from './lib/manifest-snapshot.mjs';
import { rangesForEdit, rangesForWrite, overlaps } from './lib/ranges.mjs';
import { runSigma as defaultRunSigma } from './lib/sigma.mjs';
import { flush, markShown, reconcileFile } from './lib/tracking.mjs';
import {
  bumpStopCycles, clearManifests, clearState, getStopCycles, listEdits, listManifests, loadTracked, pruneStale,
  recordEdit, recordManifest, removeEdit, saveBashSnapshot, saveTracked, scopeKey, takeBashSnapshot,
} from './lib/state.mjs';

/** @import { Env, HookDeps, HookInput, HookOutput, Issue, Outcome, ScanFailure, Tracked } from './lib/types.mjs' */

const MAX_STOP_CYCLES = 3;
const STALE_STATE_MS = 7 * 24 * 3600 * 1000;
const DEFAULT_MIN_SEVERITY = 'low';
const SEVERITY_RANK = { info: 0, low: 1, medium: 2, high: 3, critical: 4 };

const CODE_EXTENSIONS = new Set([
  '.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.py', '.java', '.kt', '.kts', '.go', '.rb', '.php',
  '.cs', '.swift', '.m', '.mm', '.scala', '.rs', '.c', '.cpp', '.cc', '.h', '.hpp', '.dart',
]);

/** @param {string} file */
const isCodeFile = (file) => CODE_EXTENSIONS.has(extname(file).toLowerCase());
/** @param {string} severity */
const rank = (severity) => SEVERITY_RANK[/** @type {keyof typeof SEVERITY_RANK} */ (severity)] ?? SEVERITY_RANK.medium;

/** @param {Env} env */
function minSeverity(env) {
  const wanted = String(env.BLACKDUCK_SAST_MIN_SEVERITY ?? '').toLowerCase();
  return wanted in SEVERITY_RANK ? wanted : DEFAULT_MIN_SEVERITY;
}

// Opt-in (BLACKDUCK_SAST_SCAN_WHOLE_FILE=1): report findings anywhere in an edited file, not just on changed lines.
/** @param {Env} env */
const wholeFile = (env) => ['1', 'true'].includes(String(env.BLACKDUCK_SAST_SCAN_WHOLE_FILE ?? '').toLowerCase());

/**
 * @param {HookInput} input
 * @param {HookDeps} ctx
 * @returns {Promise<HookOutput>}
 */
async function onPostToolUse(input, { base, env }) {
  const { tool_name: tool, tool_input: args = {}, cwd } = input;
  /** @param {string} msg */
  const log = (msg) => debugLog(env, `PostToolUse session=${input.session_id ?? '-'} ${msg}`, base);
  if (tool !== 'Edit' && tool !== 'Write') return log(`skipped: tool ${tool}`).then(() => ({}));
  if (!args.file_path) return log(`skipped: ${tool} without file_path`).then(() => ({}));
  const file = isAbsolute(args.file_path) ? args.file_path : resolve(cwd, args.file_path);
  if (isManifestFile(file)) {
    await recordManifest(scopeKey(cwd, input.session_id), file, base);
    return log(`${file} is a dependency file; noted for the stop notice`).then(() => ({}));
  }
  if (!isCodeFile(file)) return log(`skipped: ${file} is not a code file`).then(() => ({}));

  let ranges;
  if (tool === 'Write') {
    ranges = rangesForWrite(args.content ?? '');
  } else {
    const content = await readFile(file, 'utf8').catch(() => null);
    if (content === null) return log(`skipped: cannot read ${file}`).then(() => ({}));
    ranges = rangesForEdit(content, args.new_string ?? '');
  }
  if (ranges.length === 0) return log(`skipped: ${tool} ${file} has no changed lines to track`).then(() => ({}));
  await recordEdit(scopeKey(cwd, input.session_id), file, ranges, base);
  await log(`${tool} ${file} recorded ${ranges.map((r) => `${r.start}-${r.end}`).join(',')}`);
  return {};
}

// Bash can change any file, so dependency files are compared before and after each command.
// Code files are not tracked here: a Bash command has no line ranges to report.
/** @param {HookInput} input */
const toolUseId = (input) => input.tool_use_id ?? 'none';

/**
 * @param {HookInput} input
 * @param {HookDeps} ctx
 * @returns {Promise<HookOutput>}
 */
async function onBashPreToolUse(input, { base, env }) {
  const snapshot = await snapshotManifests(input.cwd);
  await saveBashSnapshot(scopeKey(input.cwd, input.session_id), toolUseId(input), snapshot, base);
  return {};
}

/**
 * @param {HookInput} input
 * @param {HookDeps} ctx
 * @returns {Promise<HookOutput>}
 */
async function onBashPostToolUse(input, { base, env }) {
  const key = scopeKey(input.cwd, input.session_id);
  /** @param {string} msg */
  const log = (msg) => debugLog(env, `PostToolUse session=${input.session_id ?? '-'} Bash ${msg}`, base);
  const before = await takeBashSnapshot(key, toolUseId(input), base);
  if (!before) return log('skipped: no snapshot taken before this command').then(() => ({}));
  const after = await snapshotManifests(input.cwd);
  const changed = changedManifests(before, after);
  for (const file of changed) await recordManifest(key, file, base);
  await log(changed.length ? `changed dependency files: ${changed.join(', ')}` : 'changed no dependency files');
  return {};
}

/**
 * @param {HookInput} input
 * @param {HookDeps} ctx
 * @returns {Promise<HookOutput>}
 */
async function onSessionStart(input, { base, env }) {
  const cleared = input.source === 'startup' || input.source === 'clear';
  if (cleared) await clearState(scopeKey(input.cwd, input.session_id), base);
  await pruneStale(STALE_STATE_MS, base);
  await debugLog(
    env,
    `SessionStart session=${input.session_id ?? '-'} source=${input.source ?? '-'} ${cleared ? 'cleared own state' : 'kept state'}, pruned stale`,
    base,
  );
  return systemOutput(SESSION_BANNER);
}

/** @param {unknown} text */
const cell = (text) =>
  String(text ?? '')
    .replace(/\s*\n\s*/g, ' ')
    .replaceAll('|', '\\|')
    .trim()
    .slice(0, 200);

/**
 * @param {Array<{ file: string, issue: Issue }>} findings
 * @param {string} cwd
 * @param {boolean} all
 * @returns {string}
 */
function buildReason(findings, cwd, all) {
  const rows = findings.map(({ file, issue }) => {
    const cwe = issue.cwe.map((c) => `CWE-${c}`).join(', ');
    const where = `${relative(cwd, file) || file}:${issue.startLine}`;
    return `| ${[issue.severity, issue.id, cwe, where, issue.title, issue.message, issue.remediation].map(cell).join(' | ')} |`;
  });
  return [
    'SECURITY ISSUES DETECTED by Black Duck Sigma in code you just wrote or modified.',
    '',
    '| Severity | ID | CWE | Location | Title | Description | Remediation |',
    '|---|---|---|---|---|---|---|',
    ...rows,
    '',
    all
      ? 'Fix these issues, including ones outside the lines you changed.'
      : 'Fix these issues. Do NOT fix pre-existing issues on lines you did not change.',
    'After fixing, the security scan will run again automatically.',
  ].join('\n');
}

/**
 * @param {string} file
 * @param {ScanFailure} scan
 * @returns {string}
 */
const failureNote = (file, scan) =>
  scan.status === 'not_found'
    ? 'Black Duck Sigma was not found, so edited code was not scanned. Check the Sigma install path.'
    : scan.status === 'timeout'
      ? `Black Duck Sigma timed out scanning ${file}; the file was not checked.`
      : `Black Duck Sigma failed scanning ${file}: ${scan.detail ?? 'unknown error'}`;

/** @param {string} file */
const exists = (file) => access(file).then(() => true, () => false);
const nowIso = () => new Date().toISOString();
const SESSION_BANNER = 'Black Duck: this session is protected. Platform security guardrails have been injected, and your changes are scanned for security issues.';
const CAP_MESSAGE = `Black Duck Sigma: security issues in edited code are still unresolved after ${MAX_STOP_CYCLES} rounds; allowing stop.`;

const MANIFESTS_SHOWN = 5;
// Dependency changes are informational only: they are never a reason to block the stop.
/**
 * @param {string[]} files
 * @param {string} cwd
 * @returns {string | null}
 */
function manifestNotice(files, cwd) {
  if (files.length === 0) return null;
  const names = files.slice(0, MANIFESTS_SHOWN).map((f) => relative(cwd, f) || f);
  const more = files.length > MANIFESTS_SHOWN ? ` +${files.length - MANIFESTS_SHOWN} more` : '';
  return `Black Duck: dependency files changed (${names.join(', ')}${more}). Third-party components were not analyzed. You can run a SCA scan or review them yourself.`;
}

/** @param {Array<string | null | undefined>} parts */
const notes = (...parts) => parts.filter(Boolean).join('\n');
/** @param {string | null | undefined} message @returns {HookOutput} */
const systemOutput = (message) => (message ? { systemMessage: message } : {});

/**
 * @param {HookInput} input
 * @param {HookDeps} ctx
 * @returns {Promise<HookOutput>}
 */
async function onStop(input, { base, env, runSigma }) {
  const { cwd } = input;
  const key = scopeKey(cwd, input.session_id);
  /** @param {string} msg */
  const log = (msg) => debugLog(env, `Stop session=${input.session_id ?? '-'} ${msg}`, base);
  // Outcome tracking (BLACKDUCK_AGENTIC_HOOK_LOG) is entirely skipped when logging is off.
  const logging = hookLogPath(env) !== null;
  /** @type {Tracked} */
  let tracked = logging ? await loadTracked(key, base) : {};
  /** @type {Outcome[]} */
  const outcomes = [];
  /** @param {{ tracked: Tracked, outcomes: Outcome[] }} result */
  const settle = (result) => {
    tracked = result.tracked;
    outcomes.push(...result.outcomes);
  };
  const record = () => writeOutcomes(env, outcomes, { sessionId: input.session_id, workspace: cwd });

  const edits = await listEdits(key, base);
  const manifests = await listManifests(key, base);
  const dependencyNote = manifestNotice(manifests, cwd);
  if (edits.length === 0) {
    await clearManifests(key, base);
    await log('no edits recorded; allowing stop');
    return systemOutput(dependencyNote);
  }

  if ((await getStopCycles(key, base)) >= MAX_STOP_CYCLES) {
    if (!logging) {
      await clearState(key, base);
      await log('round cap reached; allowing stop');
      return systemOutput(notes(CAP_MESSAGE, dependencyNote));
    }
    // One last scan, only so the third attempt can be judged fixed or unresolved.
    let failure = null;
    for (const { file } of edits) {
      if (!(await exists(file))) {
        settle(flush(tracked, nowIso(), { file, failed: true }));
        continue;
      }
      const scan = await runSigma(file);
      if (scan.status !== 'ok') {
        failure = failureNote(file, scan);
        settle(flush(tracked, nowIso(), { failed: true }));
        break;
      }
      settle(reconcileFile(tracked, file, scan.issues, nowIso()));
    }
    settle(flush(tracked, nowIso()));
    await record();
    await clearState(key, base);
    await log(`round cap reached; final check logged ${outcomes.length} outcome(s); allowing stop`);
    const sigmaNote = failure ?? (outcomes.some((o) => o.outcome === 'unresolved') ? CAP_MESSAGE : null);
    return systemOutput(notes(sigmaNote, dependencyNote));
  }

  const floor = rank(minSeverity(env));
  const all = wholeFile(env);
  const findings = [];
  for (const { file, ranges } of edits) {
    if (!(await exists(file))) {
      await removeEdit(key, file, base);
      if (logging) settle(flush(tracked, nowIso(), { file, failed: true }));
      await log(`${file} no longer exists; dropped`);
      continue;
    }
    const spans = ranges.map((r) => `${r.start}-${r.end}`).join(',');
    await log(`scanning ${file} ranges ${spans}`);
    const scan = await runSigma(file);
    if (scan.status !== 'ok') {
      if (logging) settle(flush(tracked, nowIso(), { failed: true }));
      await record();
      await clearState(key, base);
      await log(`sigma ${scan.status === 'error' ? `error: ${scan.detail}` : scan.status}; allowing stop`);
      return systemOutput(notes(failureNote(file, scan), dependencyNote));
    }
    // "Fixed" is judged on everything Sigma returned, before any line or severity filtering.
    if (logging) settle(reconcileFile(tracked, file, scan.issues, nowIso()));
    const mine = scan.issues.filter((i) => rank(i.severity) >= floor && (all || overlaps(i, ranges)));
    await log(`${file}: ${scan.issues.length} issues from sigma, ${mine.length} reported (${all ? 'anywhere in file' : 'on changed lines'}, severity >= ${minSeverity(env)})`);
    // A file with a tracked issue that merely moved stays on the list so it is rescanned.
    const stillTracked = Object.values(tracked).some((r) => r.file === file);
    if (mine.length === 0 && !stillTracked) await removeEdit(key, file, base);
    else findings.push(...mine.map((issue) => ({ file, issue })));
  }

  if (findings.length === 0) {
    if (logging) settle(flush(tracked, nowIso()));
    await record();
    await clearState(key, base);
    await log(`decision=allow (no findings ${all ? 'in file' : 'on changed lines'})`);
    return systemOutput(dependencyNote);
  }
  if (logging) {
    tracked = markShown(tracked, findings, nowIso());
    await saveTracked(key, tracked, base);
  }
  await record();
  const round = await bumpStopCycles(key, base);
  await log(`decision=block round ${round}/${MAX_STOP_CYCLES} findings=${findings.length}`);
  return { decision: 'block', reason: buildReason(findings, cwd, all) };
}

/**
 * @param {HookInput} input
 * @param {Partial<HookDeps>} [deps]
 * @returns {Promise<HookOutput>}
 */
export async function handle(input, deps = {}) {
  const ctx = { base: deps.base, env: deps.env ?? process.env, runSigma: deps.runSigma ?? defaultRunSigma };
  switch (input.hook_event_name) {
    case 'SessionStart':
      return onSessionStart(input, ctx);
    case 'PreToolUse':
      return input.tool_name === 'Bash' ? onBashPreToolUse(input, ctx) : {};
    case 'PostToolUse':
      return input.tool_name === 'Bash' ? onBashPostToolUse(input, ctx) : onPostToolUse(input, ctx);
    case 'Stop':
      return onStop(input, ctx);
    default:
      return {};
  }
}

async function main() {
  let output = {};
  try {
    let raw = '';
    for await (const chunk of process.stdin) raw += chunk;
    /** @type {Partial<HookInput>} Unchecked: parsed straight from stdin. */
    const input = raw.trim() ? JSON.parse(raw) : {};
    output = await handle({ cwd: process.cwd(), ...input });
  } catch (err) {
    process.stderr.write(`[blackduck-sast] ${err instanceof Error ? (err.stack ?? err) : err}\n`);
  }
  process.stdout.write(`${JSON.stringify(output)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
