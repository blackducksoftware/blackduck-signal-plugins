import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { parseResult } from '../lib/sigma.mts';

const fixture = (name: string) =>
  JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'fixtures', name), 'utf8'));

test('parseResult returns no issues for a clean result', () => {
  assert.deepEqual(parseResult(fixture('clean.json')), []);
});

test('parseResult normalizes an issue with a taint trace', () => {
  const [issue] = parseResult(fixture('multi.json'));
  assert.deepEqual(issue, {
    id: 'os_cmd_injection_core_javascript',
    fingerprint: '61a56aab140d6088eba43e8cf55c7747',
    title: 'OS Command Injection',
    severity: 'critical',
    cwe: ['78'],
    file: '/work/app/server.js',
    startLine: 38,
    endLine: 43,
    message:
      'The software constructs all or part of an OS command using externally-influenced input from an upstream component, but it does not neutralize or incorrectly neutralizes special elements that could modify the intended OS command when it is sent to a downstream component.',
    remediation:
      'Ensure that external-influenced data cannot modify the intent of the OS command. Sanitize the data before using it inside a sensitive function call. If possible, use a safer library or API call instead.',
  });
});

test('parseResult accepts issues that have no events field', () => {
  const issues = parseResult(fixture('multi.json'));
  const info = issues.find((i) => i.id === 'cors_configured_globally_express_cors');
  assert.equal(info!.severity, 'info');
  assert.equal(info!.startLine, 17);
  assert.equal(info!.endLine, 17);
});

test('parseResult keeps two issues that share the same range', () => {
  const dupes = parseResult(fixture('multi.json')).filter(
    (i) => i.id === 'sensitive_data_leak_core_javascript',
  );
  assert.equal(dupes.length, 2);
  assert.deepEqual(
    dupes.map((i) => [i.startLine, i.endLine]),
    [[69, 76], [69, 76]],
  );
});

test('parseResult gives every issue a distinct fingerprint, including same-range duplicates', () => {
  const fps = parseResult(fixture('multi.json')).map((i) => i.fingerprint);
  assert.ok(fps.every((f) => typeof f === 'string' && f.length > 0));
  assert.equal(new Set(fps).size, fps.length);
});

test('parseResult throws a clear error when the result has no issues list', () => {
  assert.throws(() => parseResult({ revision: '1.4.0' }), /unexpected sigma output/i);
});

// ---- runSigma ----
import { runSigma, runSigmaBatch, SIGMA_PATH } from '../lib/sigma.mts';
import { mkdtempSync, writeFileSync, chmodSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';

const tmp = () => mkdtempSync(join(tmpdir(), 'bd-sigma-test-'));

// A stand-in for the sigma binary: writes `body` to the path after -o, or exits as told.
function fakeSigma(script: string) {
  const dir = tmp();
  const path = join(dir, 'sigma');
  writeFileSync(path, `#!/bin/sh\n${script}\n`);
  chmodSync(path, 0o755);
  return path;
}

test('runSigma reports not_found when the binary does not exist', async () => {
  const res = await runSigma('/tmp/x.js', { sigmaPath: '/nonexistent/sigma' });
  assert.deepEqual(res, { status: 'not_found' });
});

test('runSigma passes the documented arguments and parses the output file', async () => {
  const fixtureDir = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
  const sigmaPath = fakeSigma(
    // $1=analyze $2=--make-paths-absolute $3=-o $4=<out> $5=<file>
    `[ "$1 $2 $3" = "analyze --make-paths-absolute -o" ] || exit 9\n` +
      `[ "$5" = "/work/app/a.js" ] || exit 8\n` +
      `cp "${fixtureDir}/multi.json" "$4"`,
  );
  const res = await runSigma('/work/app/a.js', { sigmaPath });
  assert.equal(res.status, 'ok');
  assert.equal(res.issues.length, 4);
});

test('runSigma reports error with detail when sigma exits non-zero', async () => {
  const sigmaPath = fakeSigma('echo boom >&2; exit 3');
  const res = await runSigma('/tmp/x.js', { sigmaPath });
  assert.equal(res.status, 'error');
  assert.match(res.detail!, /boom/);
});

test('runSigma reports error when sigma writes no output file', async () => {
  const sigmaPath = fakeSigma('exit 0');
  const res = await runSigma('/tmp/x.js', { sigmaPath });
  assert.equal(res.status, 'error');
  assert.match(res.detail!, /no output/i);
});

test('runSigma reports timeout when sigma runs too long', async () => {
  const sigmaPath = fakeSigma('sleep 5');
  const res = await runSigma('/tmp/x.js', { sigmaPath, timeoutMs: 200 });
  assert.equal(res.status, 'timeout');
});

test('runSigmaBatch passes every path to one sigma call', async () => {
  const fixtureDir = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
  const logFile = join(tmp(), 'calls.log');
  const sigmaPath = fakeSigma(
    `echo "$# $*" >> "${logFile}"\n` + `cp "${fixtureDir}/multi.json" "$4"`,
  );
  const res = await runSigmaBatch(['/work/a.js', '/work/b.py', '/work/c.go'], { sigmaPath });
  assert.equal(res.status, 'ok');
  assert.equal(res.issues.length, 4);
  const calls = readFileSync(logFile, 'utf8').trim().split('\n');
  assert.equal(calls.length, 1);
  const [argc, ...args] = calls[0].split(' ');
  assert.equal(argc, '7');
  assert.equal(args.slice(0, 3).join(' '), 'analyze --make-paths-absolute -o');
  assert.deepEqual(args.slice(4), ['/work/a.js', '/work/b.py', '/work/c.go']);
});

test('runSigmaBatch reports crash for a signal exit with no output', async () => {
  const sigmaPath = fakeSigma('kill -ABRT $$');
  const res = await runSigmaBatch(['/tmp/x.js'], { sigmaPath });
  assert.equal(res.status, 'crash');
});

test('runSigmaBatch reports crash for exit code 134 with no output', async () => {
  const sigmaPath = fakeSigma('echo "fatal runtime error: stack overflow, aborting" >&2; exit 134');
  const res = await runSigmaBatch(['/tmp/x.js'], { sigmaPath });
  assert.equal(res.status, 'crash');
  assert.match(res.detail!, /stack overflow/);
});

test('runSigmaBatch reports error, not crash, for exit 3 or for exit 134 that wrote output', async () => {
  const plain = await runSigmaBatch(['/tmp/x.js'], { sigmaPath: fakeSigma('exit 3') });
  assert.equal(plain.status, 'error');
  const wroteOutput = await runSigmaBatch(['/tmp/x.js'], { sigmaPath: fakeSigma('echo "{}" > "$4"; exit 134') });
  assert.equal(wroteOutput.status, 'error');
});

test('runSigmaBatch reports timeout, not crash, when killed by its timeout', async () => {
  const sigmaPath = fakeSigma('sleep 5');
  const res = await runSigmaBatch(['/tmp/x.js'], { sigmaPath, timeoutMs: 200 });
  assert.equal(res.status, 'timeout');
});

test('runSigma removes its temporary output directory', async () => {
  const before = readdirSync(tmpdir()).filter((n) => n.startsWith('bd-sigma-'));
  const sigmaPath = fakeSigma('exit 3');
  await runSigma('/tmp/x.js', { sigmaPath });
  const after = readdirSync(tmpdir()).filter((n) => n.startsWith('bd-sigma-'));
  assert.deepEqual(after.filter((n) => !before.includes(n) && !n.startsWith('bd-sigma-test-')), []);
});

const liveSigmaPath = process.env.BLACKDUCK_SIGMA_TEST_PATH ?? SIGMA_PATH;

test('runSigma finds the command injection in a real vulnerable file', { skip: !existsSync(liveSigmaPath) }, async () => {
  const dir = tmp();
  const file = join(dir, 'vuln.js');
  writeFileSync(
    file,
    'const { exec } = require("child_process");\nconst express = require("express");\nconst app = express();\n' +
      'app.get("/run/:cmd", (req, res) => {\n  const command = req.params.cmd;\n  exec(command, (err, out) => res.send(out));\n});\n',
  );
  const res = await runSigma(file, { sigmaPath: liveSigmaPath });
  assert.equal(res.status, 'ok');
  const inj = res.issues.find((i) => i.id === 'os_cmd_injection_core_javascript');
  assert.ok(inj, 'expected an os_cmd_injection issue');
  assert.equal(inj.severity, 'critical');
  assert.equal(inj.startLine, 6);
});
