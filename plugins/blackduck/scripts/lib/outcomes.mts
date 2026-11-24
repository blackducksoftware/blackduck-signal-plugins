import { appendFile, mkdir } from 'node:fs/promises';
import { dirname, isAbsolute, relative, sep } from 'node:path';
import type { Env, Outcome } from './types.mts';

// BLACKDUCK_SAST_OUTCOMES_FILE must be an absolute path; anything else turns the outcome feed off.
export function outcomesPath(env: Env | undefined): string | null {
  const value = String(env?.BLACKDUCK_SAST_OUTCOMES_FILE ?? '').trim();
  return value && isAbsolute(value) ? value : null;
}

const within = (workspace: string, file: string) => {
  const rel = relative(workspace, file);
  return rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel.split(sep).join('/') : file;
};

// One JSON line per issue outcome. Holds no code or Sigma text. A failure here must never break the hook.
export async function writeOutcomes(
  env: Env | undefined,
  outcomes: Outcome[],
  { sessionId, workspace }: { sessionId?: string; workspace: string },
): Promise<void> {
  const path = outcomesPath(env);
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
