import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { debugLog, logPath } from '../lib/debug-log.mts';

const base = () => mkdtempSync(join(tmpdir(), 'bd-log-test-'));

test('debugLog writes nothing unless BLACKDUCK_SAST_DEBUG is set', async () => {
  const b = base();
  await debugLog({}, 'hello', b);
  await debugLog({ BLACKDUCK_SAST_DEBUG: '0' }, 'hello', b);
  await debugLog({ BLACKDUCK_SAST_DEBUG: '' }, 'hello', b);
  assert.equal(existsSync(logPath(b)), false);
});

test('debugLog appends timestamped lines when BLACKDUCK_SAST_DEBUG=1', async () => {
  const b = base();
  const env = { BLACKDUCK_SAST_DEBUG: '1' };
  await debugLog(env, 'first', b);
  await debugLog(env, 'second', b);
  const lines = readFileSync(logPath(b), 'utf8').trim().split('\n');
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^\d{4}-\d{2}-\d{2}T[\d:.]+Z first$/);
  assert.match(lines[1], / second$/);
});

test('debugLog keeps each entry on one line', async () => {
  const b = base();
  await debugLog({ BLACKDUCK_SAST_DEBUG: '1' }, 'a\nb', b);
  assert.equal(readFileSync(logPath(b), 'utf8').trim().split('\n').length, 1);
});

test('debugLog never throws when the log cannot be written', async () => {
  const b = base();
  mkdirSync(logPath(b)); // a directory where the file should be
  await debugLog({ BLACKDUCK_SAST_DEBUG: '1' }, 'x', b);
});

test('the log file name does not look like a state folder', () => {
  assert.equal(logPath('/t').split('/').pop()!.startsWith('blackduck-sigma-'), false);
});
