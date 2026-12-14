import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { outcomesPath, writeOutcomes } from '../../plugins/blackduck/scripts/lib/outcomes.mts';
import type { Outcome } from '../../plugins/blackduck/scripts/lib/types.mts';

const dir = () => mkdtempSync(join(tmpdir(), 'bd-hooklog-test-'));

const outcome = (over: Partial<Outcome> & Record<string, unknown> = {}): Outcome => ({
  fingerprint: 'fp1',
  outcome: 'fixed',
  tries: 2,
  file: '/work/app/backend/server.js',
  id: 'os_cmd_injection_core_javascript',
  severity: 'critical',
  cwe: ['78'],
  line: 38,
  firstReportedAt: '2026-10-20T22:00:00.000Z',
  resolvedAt: '2026-10-20T22:05:00.000Z',
  ...over,
});
const ctx = { sessionId: 'S1', workspace: '/work/app' };

test('outcomes: outcomesPath accepts only an absolute BLACKDUCK_SAST_OUTCOMES_FILE', () => {
  assert.equal(outcomesPath({ BLACKDUCK_SAST_OUTCOMES_FILE: '/tmp/x.jsonl' }), '/tmp/x.jsonl');
  assert.equal(outcomesPath({}), null);
  assert.equal(outcomesPath({ BLACKDUCK_SAST_OUTCOMES_FILE: '' }), null);
  assert.equal(outcomesPath({ BLACKDUCK_SAST_OUTCOMES_FILE: '   ' }), null);
  assert.equal(outcomesPath({ BLACKDUCK_SAST_OUTCOMES_FILE: 'relative/x.jsonl' }), null);
});

test('writeOutcomes writes nothing when the env var is not usable', async () => {
  const d = dir();
  await writeOutcomes({}, [outcome()], ctx);
  await writeOutcomes({ BLACKDUCK_SAST_OUTCOMES_FILE: 'x.jsonl' }, [outcome()], ctx);
  assert.deepEqual(existsSync(join(d, 'x.jsonl')), false);
});

test('writeOutcomes appends one JSON line per outcome with the documented fields', async () => {
  const path = join(dir(), 'out.jsonl');
  await writeOutcomes({ BLACKDUCK_SAST_OUTCOMES_FILE: path }, [outcome()], ctx);
  const lines = readFileSync(path, 'utf8').trim().split('\n');
  assert.equal(lines.length, 1);
  assert.deepEqual(JSON.parse(lines[0]), {
    ts: JSON.parse(lines[0]).ts,
    session_id: 'S1',
    workspace: '/work/app',
    file: 'backend/server.js',
    check_id: 'os_cmd_injection_core_javascript',
    fingerprint: 'fp1',
    severity: 'critical',
    cwe: ['78'],
    line: 38,
    outcome: 'fixed',
    tries: 2,
    first_reported_at: '2026-10-20T22:00:00.000Z',
    resolved_at: '2026-10-20T22:05:00.000Z',
  });
  assert.match(JSON.parse(lines[0]).ts, /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/);
});

test('writeOutcomes appends to an existing file and keeps earlier lines', async () => {
  const path = join(dir(), 'out.jsonl');
  const env = { BLACKDUCK_SAST_OUTCOMES_FILE: path };
  await writeOutcomes(env, [outcome({ fingerprint: 'a' })], ctx);
  await writeOutcomes(env, [outcome({ fingerprint: 'b' }), outcome({ fingerprint: 'c' })], ctx);
  const lines = readFileSync(path, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  assert.deepEqual(
    lines.map((l) => l.fingerprint),
    ['a', 'b', 'c'],
  );
});

test('writeOutcomes creates a missing parent directory', async () => {
  const path = join(dir(), 'nested', 'deeper', 'out.jsonl');
  await writeOutcomes({ BLACKDUCK_SAST_OUTCOMES_FILE: path }, [outcome()], ctx);
  assert.equal(existsSync(path), true);
});

test('writeOutcomes keeps a file outside the workspace as an absolute path', async () => {
  const path = join(dir(), 'out.jsonl');
  await writeOutcomes({ BLACKDUCK_SAST_OUTCOMES_FILE: path }, [outcome({ file: '/elsewhere/x.js' })], ctx);
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).file, '/elsewhere/x.js');
});

test('writeOutcomes logs neither code nor sigma description text', async () => {
  const path = join(dir(), 'out.jsonl');
  await writeOutcomes(
    { BLACKDUCK_SAST_OUTCOMES_FILE: path },
    [outcome({ message: 'SECRET', remediation: 'SECRET' })],
    ctx,
  );
  assert.doesNotMatch(readFileSync(path, 'utf8'), /SECRET/);
});

test('writeOutcomes never throws when the path cannot be written', async () => {
  const d = dir();
  mkdirSync(join(d, 'adir'));
  await writeOutcomes({ BLACKDUCK_SAST_OUTCOMES_FILE: join(d, 'adir') }, [outcome()], ctx); // a directory
  const blocker = join(d, 'not-a-dir');
  writeFileSync(blocker, ''); // a regular file where the parent directory should be
  await writeOutcomes({ BLACKDUCK_SAST_OUTCOMES_FILE: join(blocker, 'sub', 'x.jsonl') }, [outcome()], ctx);
});

test('writeOutcomes with no outcomes does not create the file', async () => {
  const path = join(dir(), 'out.jsonl');
  await writeOutcomes({ BLACKDUCK_SAST_OUTCOMES_FILE: path }, [], ctx);
  assert.equal(existsSync(path), false);
});
