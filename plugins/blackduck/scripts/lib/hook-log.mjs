// @ts-check
import { appendFile, mkdir } from 'node:fs/promises';
import { dirname, isAbsolute, relative } from 'node:path';

// BLACKDUCK_AGENTIC_HOOK_LOG must be an absolute path; anything else disables the log.
/**
 * @param {import('./types.mjs').Env | undefined} env
 * @returns {string | null}
 */
export function hookLogPath(env) {
  const value = String(env?.BLACKDUCK_AGENTIC_HOOK_LOG ?? '').trim();
  return value && isAbsolute(value) ? value : null;
}

/**
 * @param {string} workspace
 * @param {string} file
 */
const within = (workspace, file) => {
  const rel = relative(workspace, file);
  return rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel : file;
};

// One JSON line per issue outcome. Holds no code or Sigma text. A failure here must never break the hook.
/**
 * @param {import('./types.mjs').Env | undefined} env
 * @param {import('./types.mjs').Outcome[]} outcomes
 * @param {{ sessionId?: string, workspace: string }} context
 * @returns {Promise<void>}
 */
export async function writeOutcomes(env, outcomes, { sessionId, workspace }) {
  const path = hookLogPath(env);
  if (!path || outcomes.length === 0) return;
  try {
    const ts = new Date().toISOString();
    const lines = outcomes.map((o) =>
      JSON.stringify({
        ts,
        session_id: sessionId ?? null,
        workspace,
        file: within(workspace, o.file),
        check_id: o.id,
        fingerprint: o.fingerprint,
        severity: o.severity,
        cwe: o.cwe,
        line: o.line,
        outcome: o.outcome,
        tries: o.tries,
        first_reported_at: o.firstReportedAt,
        resolved_at: o.resolvedAt,
      }),
    );
    await mkdir(dirname(path), { recursive: true });
    await appendFile(path, `${lines.join('\n')}\n`);
  } catch {
    /* ignore */
  }
}
