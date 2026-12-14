// Runs the Stop handler against a real Sigma through the Black Duck MCP's Bridge and its sigma-execution
// workflow. Sigma is BLACKDUCK_SIGMA_TEST_PATH, else the one the hook would resolve; skipped without either.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handle } from '../../plugins/blackduck/scripts/sast-hook.mts';
import { findBridge, findWorkflow, sanitize } from '../../plugins/blackduck/scripts/lib/bridge.mts';
import { runSigmaBatch } from '../../plugins/blackduck/scripts/lib/sigma.mts';
import { resolveSigma } from '../../plugins/blackduck/scripts/lib/sigma-install.mts';
import type { Env, HookDeps } from '../../plugins/blackduck/scripts/lib/types.mts';
import { logEnv } from './helpers/log-env.mts';

async function liveSigma(): Promise<{ env: Env } | { skip: string }> {
  if ('missing' in (await findBridge(process.env))) return { skip: 'no Black Duck MCP Bridge' };
  if (!(await findWorkflow(process.env, 'sigma-execution'))) return { skip: 'sigma-execution not in the MCP cache' };
  const pinned = sanitize(process.env.BLACKDUCK_SIGMA_TEST_PATH);
  if (pinned) return { env: { ...process.env, BLACKDUCK_SIGMA_PATH: pinned } };
  const { BLACKDUCK_SIGMA_PATH: _, ...env } = process.env;
  const resolved = await resolveSigma(env, realpathSync(mkdtempSync(join(tmpdir(), 'bd-live-ws-'))));
  return 'path' in resolved ? { env: { ...env, BLACKDUCK_SIGMA_PATH: resolved.path } } : { skip: 'no Sigma resolved' };
}

const found = await liveSigma();
const skip = 'skip' in found ? found.skip : false;
const env = 'env' in found ? found.env : {};
const live: HookDeps['runSigmaBatch'] = (paths, opts) => runSigmaBatch(paths, { ...opts, env });

const VULN_JS =
  'const { exec } = require("child_process");\nconst express = require("express");\nconst app = express();\n' +
  'app.get("/run/:cmd", (req, res) => {\n  const command = req.params.cmd;\n  exec(command, (err, out) => res.send(out));\n});\n';

// A controller passes a request parameter to another class, which opens a file with it.
// Neither file shows the path manipulation on its own.
const CTL_JAVA = `package scan.scenarios;

import org.springframework.stereotype.Controller;
import org.springframework.web.bind.annotation.RequestMapping;
import javax.servlet.http.HttpServletResponse;

@Controller
public class Ctl {
    @RequestMapping("download")
    public void download(String fileName, HttpServletResponse response) throws Exception {
        Store.open(fileName.trim()).transferTo(response.getOutputStream());
    }
}
`;
const STORE_JAVA = `package scan.scenarios;

import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;

public class Store {
    public static InputStream open(String name) throws IOException {
        return new FileInputStream(new File("file/" + name));
    }
}
`;

function workspace(): { cwd: string; deps: Partial<HookDeps> } {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'bd-live-ws-')));
  const base = mkdtempSync(join(tmpdir(), 'bd-live-state-'));
  return { cwd, deps: { base, env: logEnv().env, runSigmaBatch: live, startInstall: () => {} } };
}

// Writes the file and records it as Claude's Write, so every line counts as changed.
async function write(ws: ReturnType<typeof workspace>, name: string, content: string) {
  const file = join(ws.cwd, name);
  writeFileSync(file, content);
  await handle(
    { hook_event_name: 'PostToolUse', cwd: ws.cwd, tool_name: 'Write', tool_input: { file_path: file, content } },
    ws.deps,
  );
  return file;
}

const stop = (ws: ReturnType<typeof workspace>) => handle({ hook_event_name: 'Stop', cwd: ws.cwd }, ws.deps);

test('live: a vulnerable file inside a 121-file batch is reported', { skip }, async () => {
  const ws = workspace();
  let calls = 0;
  ws.deps.runSigmaBatch = (paths, opts) => {
    calls += 1;
    return live(paths, opts);
  };
  for (let i = 0; i < 60; i++)
    await write(ws, `clean${i}.js`, `module.exports = function add${i}(a, b) { return a + b; };\n`);
  await write(ws, 'vuln.js', VULN_JS);
  for (let i = 60; i < 120; i++)
    await write(ws, `clean${i}.js`, `module.exports = function add${i}(a, b) { return a + b; };\n`);
  const out = await stop(ws);
  assert.equal(calls, 1);
  assert.equal(out.decision, 'block');
  assert.match(out.reason!, /os_cmd_injection_core_javascript/);
  assert.match(out.reason!, /vuln\.js:6/);
});

test('live: a data flow across two files edited in one turn is found', { skip }, async () => {
  const ws = workspace();
  const ctl = await write(ws, 'Ctl.java', CTL_JAVA);
  const store = await write(ws, 'Store.java', STORE_JAVA);
  for (const file of [ctl, store]) {
    const alone = await live([file], {});
    assert.equal(alone.status, 'ok');
    assert.ok(
      alone.status === 'ok' && !alone.issues.some((i) => i.id === 'path_manipulation_core_java'),
      `${file} alone`,
    );
  }
  const out = await stop(ws);
  assert.equal(out.decision, 'block');
  assert.match(out.reason!, /path_manipulation_core_java/);
  assert.match(out.reason!, /Store\.java:10/);
});

test("live: a file that crashes sigma does not hide another file's finding", { skip }, async () => {
  const ws = workspace();
  await write(ws, 'crash.py', `x = ${Array(3000).fill('1').join('+')}\n`);
  await write(ws, 'vuln.js', VULN_JS);
  const out = await stop(ws);
  assert.equal(out.decision, 'block');
  assert.match(out.reason!, /os_cmd_injection_core_javascript/);
  assert.match(out.reason!, /crash\.py \(Sigma crashed\)/);
});
