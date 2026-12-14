import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { handle } from '../../plugins/blackduck/scripts/sast-hook.mts';
import type { Level, LogContext, Logger } from '../../plugins/blackduck/scripts/lib/log.mts';
import {
  endStop,
  removeIdleSessions,
  sessionsDir,
  startEvent,
  turnPath,
  updateTurn,
  type TurnEntry,
  type TurnEvent,
  type TurnState,
} from '../../plugins/blackduck/scripts/lib/turn.mts';
import { runHook, runNode } from './helpers/hook-process.mts';
import { logEnv, readLogs } from './helpers/log-env.mts';

const LINE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \[(\w+)\] session=\S+ turn=(\S+) agent=\S+ (.*)$/;
const linesOf = (home: string) => readLogs(home).split('\n').filter(Boolean);
function parse(line: string): { level: string; turn: string; msg: string } {
  const m = LINE.exec(line);
  assert.ok(m, `prefixed line: ${line}`);
  return { level: m[1]!, turn: m[2]!, msg: m[3]! };
}

type Captured = { level: Level; ctx: LogContext; msg: string };

function capturing(out: Captured[], ctx: LogContext = {}): Logger {
  const at = (level: Level) => async (msg: string) => void out.push({ level, ctx, msg });
  return {
    set: { kind: 'none' },
    error: at('ERROR'),
    warn: at('WARN'),
    info: at('INFO'),
    debug: at('DEBUG'),
    enabled: () => true,
    with: (more) => capturing(out, { ...ctx, ...more }),
    moveTo: () => capturing(out, ctx),
  };
}

const write = async (logger: Logger, entries: TurnEntry[]) => {
  for (const { turn, message } of entries) await logger.with({ turn }).info(message);
};

test('turn: transitions open, keep and close turns as the table says', async () => {
  const { env } = logEnv();
  const session = 'S1';
  const out: Captured[] = [];
  const logger = capturing(out, { session });
  const event = async (ev: TurnEvent) => {
    const r = await updateTurn(env, session, (s) => {
      const step = startEvent(s, ev);
      return { next: step.next, result: step };
    });
    await write(logger, r.entries);
    return r;
  };
  const stopEnd = async (blocked: boolean) => {
    const entries = await updateTurn(env, session, (s) => {
      const r = endStop(s, blocked, { scanned: 1, findings: 0, notAnalysed: 0, deferred: 0, capped: false });
      return { next: r.next, result: r.entries };
    });
    await write(logger, entries);
  };
  const state = () => updateTurn<TurnState>(env, session, (s) => ({ next: s, result: s }));
  const all: string[] = [];
  const take = () => {
    const taken = out.splice(0).map((c) => `${c.level} turn=${c.ctx.turn ?? '-'} ${c.msg}`);
    all.push(...taken);
    return taken;
  };

  // SessionStart with no open turn: nothing to close, and no turn of its own.
  assert.equal((await event({ event: 'SessionStart', source: 'startup' })).turn, undefined);
  assert.deepEqual(take(), []);
  assert.equal((await state()).open, false);

  // The first event with no open turn opens one, with its prompt.
  assert.equal((await event({ event: 'PostToolUse', promptId: 'p1' })).turn, 1);
  assert.deepEqual(take(), ['INFO turn=1 turn 1 started (prompt p1)']);
  assert.deepEqual(
    { ...(await state()), startedAt: undefined },
    { turn: 1, open: true, promptId: 'p1', startedAt: undefined, stops: 0, scanned: 0, notAnalysed: 0 },
  );

  // Another event of the same prompt stays in the turn.
  assert.equal((await event({ event: 'PostToolUse', promptId: 'p1' })).turn, 1);
  assert.deepEqual(take(), []);

  // A blocked Stop keeps the turn open; the let-through re-check closes it.
  await event({ event: 'Stop', promptId: 'p1' });
  await stopEnd(true);
  assert.deepEqual(take(), []);
  const blocked = await state();
  assert.equal(blocked.open, true);
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.stops, 1);
  assert.equal(blocked.scanned, 1);
  assert.equal((await event({ event: 'Stop', promptId: 'p1' })).turn, 1);
  await stopEnd(false);
  assert.deepEqual(take(), [
    'INFO turn=1 turn 1 ended: stops=2 blocked=yes scanned=2 findings=0 not_analysed=0 deferred=0',
  ]);
  assert.equal((await state()).open, false);

  // The first event after a let-through Stop opens the next turn.
  assert.equal((await event({ event: 'PreToolUse', promptId: 'p2' })).turn, 2);
  assert.deepEqual(take(), ['INFO turn=2 turn 2 started (prompt p2)']);

  // A new prompt_id on an open turn closes it and opens the next.
  assert.equal((await event({ event: 'PostToolUse', promptId: 'p3' })).turn, 3);
  assert.deepEqual(take(), [
    'INFO turn=2 turn 2 ended without outcome (no Stop before the next turn)',
    'INFO turn=3 turn 3 started (prompt p3)',
  ]);
  assert.equal((await state()).promptId, 'p3');

  // A subagent event with another prompt_id joins the open turn and leaves its prompt alone.
  assert.equal((await event({ event: 'PostToolUse', promptId: 'p1', agent: true })).turn, 3);
  assert.deepEqual(take(), []);
  assert.equal((await state()).promptId, 'p3');

  // SessionStart with a turn open closes it; the session start has no turn.
  assert.equal((await event({ event: 'SessionStart', source: 'resume' })).turn, undefined);
  assert.deepEqual(take(), ['INFO turn=3 turn 3 ended without outcome (no Stop before session resume)']);
  assert.deepEqual(await state(), { turn: 3, open: false });

  // An event with no prompt_id opens a turn with none; only a main-agent event's prompt_id is adopted.
  await event({ event: 'Stop' });
  assert.deepEqual(take(), ['INFO turn=4 turn 4 started (prompt -)']);
  await event({ event: 'PostToolUse', promptId: 'p5', agent: true });
  assert.equal((await state()).promptId, undefined);
  await event({ event: 'PostToolUse', promptId: 'p5' });
  assert.equal((await state()).promptId, 'p5');
  assert.deepEqual(take(), []);
  await stopEnd(false);
  assert.deepEqual(take(), [
    'INFO turn=4 turn 4 ended: stops=1 blocked=no scanned=1 findings=0 not_analysed=0 deferred=0',
  ]);

  for (const line of all) assert.doesNotMatch(line, /without a prompt|next prompt|prompt changed/);
});

const turnModule = new URL('../../plugins/blackduck/scripts/lib/turn.mts', import.meta.url).href;

test('turn: turn numbers persist across processes and a missing or corrupt file starts at zero', async () => {
  const { env, home } = logEnv();
  const script = join(mkdtempSync(join(tmpdir(), 'bd-turn-run-')), 'open.mts');
  writeFileSync(
    script,
    `import { randomUUID } from 'node:crypto';
import { startEvent, updateTurn } from ${JSON.stringify(turnModule)};
const [home, session] = process.argv.slice(2);
const turn = await updateTurn({ BLACKDUCK_HOME: home }, session, (s) => {
  const r = startEvent(s, { event: 'PostToolUse', promptId: randomUUID() });
  return { next: r.next, result: r.turn };
});
process.stdout.write(String(turn));
`,
  );
  const open = () =>
    spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', script, home, 'S1'], { encoding: 'utf8' })
      .stdout;
  assert.deepEqual([open(), open(), open()], ['1', '2', '3']);

  // Each call carries a new prompt_id, so each opens a turn.
  const prompt = (session: string) =>
    updateTurn(env, session, (s) => {
      const r = startEvent(s, { event: 'PostToolUse', promptId: randomUUID() });
      return { next: r.next, result: r.turn };
    });
  const garbage = turnPath(env, 'S2');
  mkdirSync(dirname(garbage), { recursive: true });
  writeFileSync(garbage, '{not json');
  assert.equal(await prompt('S2'), 1, 'a corrupt record reads as turn 0');
  assert.equal(await prompt('S3'), 1, 'a missing record reads as turn 0');

  const both = await Promise.all([prompt('S4'), prompt('S4')]);
  assert.deepEqual([...both].sort(), [1, 2]);

  await lockEntriesCarryTheTurn();
  await idleRecordsAreRemoved();
});

/** The turn lock's own WARN and DEBUG entries carry the event's turn and follow its start. */
async function lockEntriesCarryTheTurn() {
  const { env, home } = logEnv({ BLACKDUCK_HOOK_LOG_LEVEL: 'debug' });
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'bd-turn-ws-')));
  const childEnv = { ...env, TMPDIR: mkdtempSync(join(tmpdir(), 'bd-turn-tmp-')) };
  const session = 'S-lock';
  const event = (more: object) => ({ hook_event_name: 'SessionStart', cwd: root, session_id: session, ...more });
  const write = (name: string) => {
    const file = join(root, name);
    writeFileSync(file, 'a\nb\n');
    return event({
      hook_event_name: 'PostToolUse',
      tool_name: 'Write',
      tool_input: { file_path: file, content: 'a\nb\n' },
      prompt_id: 'p1',
    });
  };

  const base = mkdtempSync(join(tmpdir(), 'bd-turn-state-'));
  await handle(event({ source: 'startup' }), { base, env, startInstall: () => {}, sigmaNote: async () => null });
  const sessionLines = linesOf(home).length;
  await Promise.all([runHook(write('a.js'), childEnv), runHook(write('b.js'), childEnv)]);

  // A holder keeps the turn lock fresh for 2 s, past the 1 s wait ceiling.
  const lock = `${turnPath(env, session)}.lock`;
  writeFileSync(lock, '');
  const holder = join(mkdtempSync(join(tmpdir(), 'bd-turn-hold-')), 'hold.mts');
  writeFileSync(
    holder,
    `import { rmSync, utimesSync } from 'node:fs';
const lock = process.argv[2];
const timer = setInterval(() => utimesSync(lock, new Date(), new Date()), 50);
setTimeout(() => { clearInterval(timer); rmSync(lock, { force: true }); }, 2000);
`,
  );
  const held = runNode(holder, [lock]);
  await runHook(write('c.js'), childEnv);
  await held;

  const lines = linesOf(home).map(parse);
  for (const l of lines.slice(sessionLines)) assert.notEqual(l.turn, '-', l.msg);
  const started = lines.findIndex((l) => l.msg === 'turn 1 started (prompt p1)');
  const timeout = lines.findIndex(
    (l) =>
      l.level === 'WARN' && /^lock timeout on .*\/sessions\/[0-9a-f]{16}\.json after \d+ ms; ran unlocked$/.test(l.msg),
  );
  assert.ok(started >= 0 && timeout > started, 'the timeout WARN follows the turn start');
  assert.equal(lines[timeout]!.turn, '1');
  for (const l of lines.filter((x) => x.level === 'DEBUG' && /lock waited|stale lock taken over/.test(x.msg))) {
    assert.match(l.msg, /^PostToolUse: /, l.msg);
  }
}

/** Only turn records idle for more than a year go. */
async function idleRecordsAreRemoved() {
  const { env } = logEnv();
  const dir = sessionsDir(env);
  mkdirSync(dir, { recursive: true });
  const day = 24 * 3600 * 1000;
  const aged = (name: string, days: number) => {
    const path = join(dir, name);
    writeFileSync(path, '{}');
    const at = new Date(Date.now() - days * day);
    utimesSync(path, at, at);
    return path;
  };
  const old = aged('0123456789abcdef.json', 366);
  const recent = aged('fedcba9876543210.json', 364);
  const other = aged('notes.json', 400);
  await removeIdleSessions(env);
  assert.deepEqual([existsSync(old), existsSync(recent), existsSync(other)], [false, true, true]);
}
