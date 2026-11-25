import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Level, LogContext, Logger } from '../lib/log.mts';
import { endStop, startEvent, turnPath, updateTurn, type TurnEntry, type TurnEvent, type TurnState } from '../lib/turn.mts';
import { logEnv } from './helpers/log-env.mts';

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
  const take = () => out.splice(0).map((c) => `${c.level} turn=${c.ctx.turn ?? '-'} ${c.msg}`);

  // SessionStart with no open turn: nothing to close, and no turn of its own.
  assert.equal((await event({ event: 'SessionStart', source: 'startup' })).turn, undefined);
  assert.deepEqual(take(), []);
  assert.equal((await state()).open, false);

  // UserPromptSubmit while closed opens the next turn with its prompt.
  assert.equal((await event({ event: 'UserPromptSubmit', promptId: 'p1' })).turn, 1);
  assert.deepEqual(take(), ['INFO turn=1 turn 1 started (prompt p1)']);
  assert.deepEqual({ ...(await state()), startedAt: undefined }, { turn: 1, open: true, promptId: 'p1', startedAt: undefined, stops: 0, scanned: 0, notAnalysed: 0 });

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
  assert.deepEqual(take(), ['INFO turn=1 turn 1 ended: stops=2 blocked=yes scanned=2 findings=0 not_analysed=0 deferred=0']);
  assert.equal((await state()).open, false);

  // Any other event while closed opens a turn without a prompt.
  assert.equal((await event({ event: 'PreToolUse', promptId: 'p2' })).turn, 2);
  assert.deepEqual(take(), ['INFO turn=2 turn 2 started without a prompt (first event: PreToolUse)']);

  // A changed prompt_id with no UserPromptSubmit closes the turn and opens the next.
  assert.equal((await event({ event: 'PostToolUse', promptId: 'p3' })).turn, 3);
  assert.deepEqual(take(), [
    'INFO turn=2 turn 2 ended without outcome (prompt changed)',
    'INFO turn=3 turn 3 started without a prompt (first event: PostToolUse)',
  ]);
  assert.equal((await state()).promptId, 'p3');

  // UserPromptSubmit with a turn open closes it first.
  await event({ event: 'UserPromptSubmit', promptId: 'p4' });
  assert.deepEqual(take(), ['INFO turn=3 turn 3 ended without outcome (no Stop before the next prompt)', 'INFO turn=4 turn 4 started (prompt p4)']);

  // SessionStart with a turn open closes it; the session start has no turn.
  assert.equal((await event({ event: 'SessionStart', source: 'resume' })).turn, undefined);
  assert.deepEqual(take(), ['INFO turn=4 turn 4 ended without outcome (no Stop before session resume)']);
  assert.deepEqual(await state(), { turn: 4, open: false });

  // A let-through Stop of a turn that never blocked.
  await event({ event: 'Stop' });
  assert.deepEqual(take(), ['INFO turn=5 turn 5 started without a prompt (first event: Stop)']);
  await stopEnd(false);
  assert.deepEqual(take(), ['INFO turn=5 turn 5 ended: stops=1 blocked=no scanned=1 findings=0 not_analysed=0 deferred=0']);
});

const turnModule = new URL('../lib/turn.mts', import.meta.url).href;

test('turn: turn numbers persist across processes and a missing or corrupt file starts at zero', async () => {
  const { env, home } = logEnv();
  const script = join(mkdtempSync(join(tmpdir(), 'bd-turn-run-')), 'open.mts');
  writeFileSync(
    script,
    `import { startEvent, updateTurn } from ${JSON.stringify(turnModule)};
const [home, session] = process.argv.slice(2);
const turn = await updateTurn({ BLACKDUCK_HOME: home }, session, (s) => {
  const r = startEvent(s, { event: 'UserPromptSubmit' });
  return { next: r.next, result: r.turn };
});
process.stdout.write(String(turn));
`,
  );
  const open = () => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', script, home, 'S1'], { encoding: 'utf8' }).stdout;
  assert.deepEqual([open(), open(), open()], ['1', '2', '3']);

  const prompt = (session: string) =>
    updateTurn(env, session, (s) => {
      const r = startEvent(s, { event: 'UserPromptSubmit' });
      return { next: r.next, result: r.turn };
    });
  const garbage = turnPath(env, 'S2');
  mkdirSync(dirname(garbage), { recursive: true });
  writeFileSync(garbage, '{not json');
  assert.equal(await prompt('S2'), 1, 'a corrupt record reads as turn 0');
  assert.equal(await prompt('S3'), 1, 'a missing record reads as turn 0');

  const both = await Promise.all([prompt('S4'), prompt('S4')]);
  assert.deepEqual([...both].sort(), [1, 2]);
});
