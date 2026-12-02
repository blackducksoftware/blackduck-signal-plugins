// Per-session turn record, kept beside the log sets so a resumed session never reuses a turn number.
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { withLock, type LockLogger } from './lock.mts';
import { logsRoot } from './log.mts';
import type { Env } from './types.mts';

export type TurnState = {
  /** Last turn number given, 0 before the first. */
  turn: number;
  /** A turn is in progress. */
  open: boolean;
  /** `prompt_id` of the open turn, when known. */
  promptId?: string;
  /** ISO time the open turn started. */
  startedAt?: string;
  /** A Stop blocked during the open turn. */
  blocked?: boolean;
  /** Stops seen in the open turn. */
  stops?: number;
  /** Files with a scan result, summed over the open turn's Stops. */
  scanned?: number;
  /** Files not analysed (not counting those waiting for the install), summed over the open turn's Stops. */
  notAnalysed?: number;
  /** Name of the log set the session last wrote to. */
  set?: string;
  project?: { server: string; application: string; project: string } | null;
};

/** One INFO entry a transition writes; `turn` is the turn it belongs to, absent for none. */
export type TurnEntry = { turn?: number; message: string };

/** `agent`: the event comes from a subagent, whose `prompt_id` may be an earlier prompt's. */
export type TurnEvent = { event: string; promptId?: string; source?: string; agent?: boolean };

const sha16 = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 16);
const ignore = () => {};
const YEAR_MS = 365 * 24 * 3600 * 1000;

export const sessionsDir = (env: Env) => join(logsRoot(env), 'sessions');
export const turnPath = (env: Env, session: string) => join(sessionsDir(env), `${sha16(session)}.json`);

async function readTurn(file: string): Promise<TurnState> {
  try {
    const doc = JSON.parse(await readFile(file, 'utf8'));
    if (doc && typeof doc === 'object' && Number.isInteger(doc.turn) && doc.turn >= 0)
      return { ...doc, open: doc.open === true };
  } catch {
    // Missing or unreadable: start over.
  }
  return { turn: 0, open: false };
}

/**
 * Read-modify-write of the session's turn record under a lock. After the wait ceiling it proceeds unlocked:
 * a repeated turn number is acceptable, a hung hook is not. `after` runs before the lock is released, so entries it
 * writes keep the order of the transitions.
 */
export async function updateTurn<T>(
  env: Env,
  session: string,
  fn: (s: TurnState) => { next: TurnState; result: T },
  opts: { lockWaitMs?: number; logger?: LockLogger; after?: (result: T) => Promise<void> } = {},
): Promise<T> {
  const file = turnPath(env, session);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 }).catch(ignore);
  return withLock(
    file,
    async () => {
      const { next, result } = fn(await readTurn(file));
      const tmp = `${file}.${randomUUID()}.tmp`;
      await writeFile(tmp, JSON.stringify(next), { mode: 0o600 })
        .then(() => rename(tmp, file))
        .catch(() => rm(tmp, { force: true }).catch(ignore));
      if (opts.after) await opts.after(result).catch(ignore);
      return result;
    },
    { timeoutMs: opts.lockWaitMs ?? 1_000, staleMs: 5_000, logger: opts.logger },
  );
}

const closed = (s: TurnState): TurnState => ({ turn: s.turn, open: false, set: s.set, project: s.project });

/** The transitions at the start of an event: closes a turn left open where the event says it ended, and opens the event's turn. */
export function startEvent(s: TurnState, ev: TurnEvent): { next: TurnState; entries: TurnEntry[]; turn?: number } {
  let next: TurnState = { ...s };
  const entries: TurnEntry[] = [];
  const close = (why: string) => {
    entries.push({ turn: next.turn, message: `turn ${next.turn} ended without outcome (${why})` });
    next = closed(next);
  };
  const open = () => {
    next = {
      ...closed(next),
      turn: next.turn + 1,
      open: true,
      promptId: ev.promptId,
      startedAt: new Date().toISOString(),
      stops: 0,
      scanned: 0,
      notAnalysed: 0,
    };
    entries.push({ turn: next.turn, message: `turn ${next.turn} started (prompt ${ev.promptId ?? '-'})` });
  };

  if (ev.event === 'SessionStart') {
    if (next.open) close(`no Stop before session ${ev.source ?? '-'}`);
    return { next, entries };
  }
  if (!next.open) {
    open();
  } else if (!ev.agent && ev.promptId && next.promptId && ev.promptId !== next.promptId) {
    // A subagent event never splits a turn: a background one can outlive its prompt.
    close('no Stop before the next turn');
    open();
  } else if (!ev.agent && ev.promptId && !next.promptId) {
    next.promptId = ev.promptId;
  }
  return { next, entries, turn: next.turn };
}

/** What one Stop found: `scanned` and `notAnalysed` add up over a turn, `findings` and `deferred` are the last Stop's. */
export type StopStats = { scanned: number; findings: number; notAnalysed: number; deferred: number; capped: boolean };

/** The end of a Stop: a block keeps the turn open, a let-through Stop closes it with the turn's totals. */
export function endStop(s: TurnState, blocked: boolean, stats: StopStats): { next: TurnState; entries: TurnEntry[] } {
  if (!s.open) return { next: s, entries: [] };
  const stops = (s.stops ?? 0) + 1;
  const scanned = (s.scanned ?? 0) + stats.scanned;
  const notAnalysed = (s.notAnalysed ?? 0) + stats.notAnalysed;
  if (blocked) return { next: { ...s, blocked: true, stops, scanned, notAnalysed }, entries: [] };
  const totals = `scanned=${scanned} findings=${stats.findings} not_analysed=${notAnalysed} deferred=${stats.deferred}${stats.capped ? ' round cap reached' : ''}`;
  const message = `turn ${s.turn} ended: stops=${stops} blocked=${s.blocked ? 'yes' : 'no'} ${totals}`;
  return { next: closed(s), entries: [{ turn: s.turn, message }] };
}

/** Removes turn records not written for `maxIdleMs`. Never rejects. */
export async function removeIdleSessions(env: Env, maxIdleMs = YEAR_MS, now: () => number = Date.now): Promise<void> {
  try {
    const dir = sessionsDir(env);
    for (const name of await readdir(dir)) {
      if (!/^[0-9a-f]{16}\.json$/.test(name)) continue;
      const path = join(dir, name);
      const mtime = await stat(path).then(
        (s) => s.mtimeMs,
        () => null,
      );
      if (mtime !== null && now() - mtime > maxIdleMs) await rm(path, { force: true }).catch(ignore);
    }
  } catch {
    /* no sessions folder yet, or unreadable */
  }
}
