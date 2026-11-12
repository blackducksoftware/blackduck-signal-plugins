// Runs the Stop handler against a real Sigma binary. Skipped when none is installed.
// Set BLACKDUCK_SIGMA_TEST_PATH to point at a Sigma binary other than the hook's default.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handle } from '../sast-hook.mts';
import { runSigmaBatch, SIGMA_PATH } from '../lib/sigma.mts';
import type { HookDeps } from '../lib/types.mts';

const sigmaPath = process.env.BLACKDUCK_SIGMA_TEST_PATH ?? SIGMA_PATH;
const skip = !existsSync(sigmaPath);
const live: HookDeps['runSigmaBatch'] = (paths, opts) => runSigmaBatch(paths, { ...opts, sigmaPath });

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
  return { cwd, deps: { base, env: {}, runSigmaBatch: live } };
}

// Writes the file and records it as Claude's Write, so every line counts as changed.
async function write(ws: ReturnType<typeof workspace>, name: string, content: string) {
  const file = join(ws.cwd, name);
  writeFileSync(file, content);
  await handle({ hook_event_name: 'PostToolUse', cwd: ws.cwd, tool_name: 'Write', tool_input: { file_path: file, content } }, ws.deps);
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
  for (let i = 0; i < 60; i++) await write(ws, `clean${i}.js`, `module.exports = function add${i}(a, b) { return a + b; };\n`);
  await write(ws, 'vuln.js', VULN_JS);
  for (let i = 60; i < 120; i++) await write(ws, `clean${i}.js`, `module.exports = function add${i}(a, b) { return a + b; };\n`);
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
    assert.ok(!alone.issues.some((i) => i.id === 'path_manipulation_core_java'), `${file} alone`);
  }
  const out = await stop(ws);
  assert.equal(out.decision, 'block');
  assert.match(out.reason!, /path_manipulation_core_java/);
  assert.match(out.reason!, /Store\.java:10/);
});

test('live: a file that crashes sigma does not hide another file\'s finding', { skip }, async () => {
  const ws = workspace();
  await write(ws, 'crash.py', `x = ${Array(3000).fill('1').join('+')}\n`);
  await write(ws, 'vuln.js', VULN_JS);
  const out = await stop(ws);
  assert.equal(out.decision, 'block');
  assert.match(out.reason!, /os_cmd_injection_core_javascript/);
  assert.match(out.reason!, /crash\.py \(Sigma crashed\)/);
});
