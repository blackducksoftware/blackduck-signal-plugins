// Live: Bridge's released sigma-execution scans exactly the listed files. Needs the Black Duck MCP's
// Bridge with sigma-execution cached, and a Sigma (BLACKDUCK_SIGMA_TEST_PATH, else the one the hook resolves).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findBridge, findWorkflow, sanitize } from '../../plugins/blackduck/scripts/lib/bridge.mts';
import { runSigmaBatch } from '../../plugins/blackduck/scripts/lib/sigma.mts';
import { resolveSigma } from '../../plugins/blackduck/scripts/lib/sigma-install.mts';
import type { Env } from '../../plugins/blackduck/scripts/lib/types.mts';

async function liveEnv(): Promise<Env | string> {
  if ('missing' in (await findBridge(process.env))) return 'no Black Duck MCP Bridge';
  if (!(await findWorkflow(process.env, 'sigma-execution'))) return 'sigma-execution not in the MCP cache';
  const pinned = sanitize(process.env.BLACKDUCK_SIGMA_TEST_PATH);
  if (pinned) return { ...process.env, BLACKDUCK_SIGMA_PATH: pinned };
  const { BLACKDUCK_SIGMA_PATH: _, ...env } = process.env;
  const resolved = await resolveSigma(env, realpathSync(mkdtempSync(join(tmpdir(), 'bd-scanlive-ws-'))));
  return 'path' in resolved ? { ...env, BLACKDUCK_SIGMA_PATH: resolved.path } : 'no Sigma resolved';
}

const found = await liveEnv();
const skip = typeof found === 'string' ? found : false;
const env: Env = typeof found === 'string' ? {} : found;

const VULN_JS =
  'const { exec } = require("child_process");\nconst express = require("express");\nconst app = express();\n' +
  'app.get("/run/:cmd", (req, res) => {\n  const command = req.params.cmd;\n  exec(command, (err, out) => res.send(out));\n});\n';
const CLEAN_JS = 'module.exports = function add(a, b) { return a + b; };\n';

function project(files: Record<string, string>): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'bd-scanlive-')));
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
  return root;
}

const filesWithFindings = (issues: Array<{ file: string; id: string }>) =>
  [...new Set(issues.filter((i) => i.id === 'os_cmd_injection_core_javascript').map((i) => i.file))].sort();

// Run from the project folder: before Bridge stopped appending a directory, Sigma also scanned it.
async function inProject<T>(root: string, fn: () => Promise<T>): Promise<T> {
  const was = process.cwd();
  process.chdir(root);
  try {
    return await fn();
  } finally {
    process.chdir(was);
  }
}

test('scan-live: sigma-execution scans only the listed files', { skip, timeout: 300_000 }, async () => {
  const root = project({
    'a.js': VULN_JS,
    'sub dir/b.js': VULN_JS,
    'lib/c.js': VULN_JS,
    'unlisted.js': VULN_JS,
    'clean.js': CLEAN_JS,
  });
  const listed = ['a.js', 'sub dir/b.js', 'lib/c.js', 'clean.js'].map((r) => join(root, r));
  const res = await inProject(root, () => runSigmaBatch(listed, { env, workspaceRoot: root }));
  assert.equal(res.status, 'ok', JSON.stringify(res));
  if (res.status !== 'ok') return;
  assert.deepEqual(filesWithFindings(res.issues), listed.slice(0, 3).sort());
  assert.equal(res.coverage?.identified, 4, 'Sigma counted exactly the listed files');
  assert.deepEqual(res.coverage?.missing, []);
});

test('scan-live: a missing listed file is reported, never clean', { skip, timeout: 300_000 }, async () => {
  const root = project({ 'a.js': VULN_JS });
  const gone = join(root, 'gone.js');
  const res = await inProject(root, () => runSigmaBatch([join(root, 'a.js'), gone], { env, workspaceRoot: root }));
  assert.equal(res.status, 'ok', JSON.stringify(res));
  if (res.status !== 'ok') return;
  assert.deepEqual(filesWithFindings(res.issues), [join(root, 'a.js')]);
  assert.deepEqual(res.coverage?.missing, [gone]);
});
