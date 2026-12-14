// Seeds a credential, the environment's token and a code snippet into every source the hook log must keep out of
// INFO, WARN and ERROR, runs one session through the hook, and reads every log back. The hook never receives the
// prompt: no event it registers carries it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { handle, INSTALL_FLAG, installMain } from '../../plugins/blackduck/scripts/sast-hook.mts';
import type { HookInput } from '../../plugins/blackduck/scripts/lib/claude-code.mts';
import type { Env, HookDeps } from '../../plugins/blackduck/scripts/lib/types.mts';
import { fakeBridge, scanFixture } from './fake-bridge.mts';

const CRED = 'SEEDCRED-9f3a71c2e5b4'; // a token shape no redaction rule names
const ENVCRED = 'tok-SEEDENV-4c8d2a';
const CODE = 'seededSnippet_eval(userInput)';

const hookScript = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'plugins',
  'blackduck',
  'scripts',
  'sast-hook.mts',
);
const SESSION = 'S1';

const noHooksInstall: Partial<HookDeps> = { startInstall: () => {} };

// What Sigma prints: an `Identified` table that confirms the file, then lines that quote the seeds.
const CONSOLE = [
  'Identified',
  '',
  '│File Type │Occurrences│',
  '├──────────┼───────────┤',
  '│JavaScript│          1│',
  '',
  `leaked ${CRED} near ${CODE}`,
  '',
].join('\n');

/** Sigma's JSON result with one finding whose text quotes the code and the credential. */
const result = (file: string) =>
  JSON.stringify({
    issues: {
      issues: [
        {
          check_id: 'seeded_rule',
          fingerprint: 'fp-seeded',
          summary: `title ${CODE} ${CRED}`,
          severity: { level: 'Critical' },
          taxonomies: { cwe: ['78'] },
          filepath: file,
          location: { start: { line: 1 }, end: { line: 1 } },
          desc: `desc ${CODE} ${CRED}`,
          remediation: `fix ${CODE} ${CRED}`,
        },
      ],
    },
  });

const exit = (sigma: number) => JSON.stringify({ data: { sigma: { exitCode: sigma } } });

/** Every log line, its level, the entry it belongs to and that entry's kind. */
type Row = { level: string; message: string; kind: string | null; text: string };

const PREFIX = /^(\S+ \S+ \[(\w+)\] session=\S+ turn=\S+ agent=\S+) (.*)$/;
// The entry kinds that may quote seeds at DEBUG: Sigma's own output, and error free text.
const ALLOWED =
  /^(?:\w+: )?(Sigma console |Sigma result:|error message:|hook input parse error:|sigma error:|sigma crash:|Sigma install output:|Sigma install failure detail:)/;
// The first line of every other entry the hook writes. A line that is neither must continue the entry directly before
// it, which its identical line prefix shows.
const STARTER =
  /^(?:\w+: )?(?:Sigma (?:batch|run|install|bridge|scan|fallback)\b|sigma |lock |stale lock|scanning |stop \(|source=|recovery |round cap|git snapshot|Bash |turn |log set|session start|waited |\/\S|(?:Edit|Write) |unexpected error|hook input unreadable|not analysed|\S+ not analysed)/;

function rows(text: string): Row[] {
  const out: Row[] = [];
  let kind: string | null = null;
  let previous = '';
  for (const text_ of text.split('\n').filter(Boolean)) {
    const m = PREFIX.exec(text_);
    assert.ok(m, `prefixed line: ${text_}`);
    const [, prefix, level, message] = m as unknown as [string, string, string, string];
    // INFO, WARN and ERROR entries are never continuations of a DEBUG entry.
    const allowed = ALLOWED.exec(message);
    if (level !== 'DEBUG' || allowed) kind = allowed ? allowed[1]!.replace(/:$/, '').trim() : null;
    else if (STARTER.test(message)) kind = null;
    else assert.equal(prefix, previous, `a DEBUG line that starts no listed entry and continues none: ${text_}`);
    out.push({ level, message, kind: level === 'DEBUG' ? kind : null, text: text_ });
    previous = prefix;
  }
  return out;
}

function allLogs(home: string): string {
  const root = join(home, 'hook', 'logs');
  return readdirSync(root)
    .filter((n) => n !== 'sessions')
    .sort()
    .map((set) => readFileSync(join(root, set, 'hook.log'), 'utf8'))
    .join('');
}

test('content safety: seeded credentials, code and prompt text stay out of INFO, WARN and ERROR', {
  timeout: 120_000,
}, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'bd-safe-ws-')));
  const base = mkdtempSync(join(tmpdir(), 'bd-safe-state-'));
  const file = (name: string) => join(root, name);
  const fx = scanFixture({ result: result(file('app.js')), console: CONSOLE, consoleErr: `stderr ${CRED} ${CODE}\n` });
  const bridgeDir = dirname(fx.bridge.path);
  const wf = join(fx.home, 'mcp', 'innerloop', 'workflows', 'polaris-install-tools', 'versions', '0.0.22');
  mkdirSync(wf, { recursive: true });
  writeFileSync(join(wf, 'workflow.json'), '{}');

  const env: Env = {
    BLACKDUCK_HOME: fx.home,
    BLACKDUCK_HOOK_LOG_LEVEL: 'debug',
    BLACKDUCK_SIGMA_PATH: fx.sigma,
    POLARIS_ACCESS_TOKEN: ENVCRED,
    POLARIS_SERVER_URL: 'https://polaris.example',
  };
  const deps = (more: Partial<HookDeps> = {}, over: Env = {}): Partial<HookDeps> => ({
    base,
    env: { ...env, ...over },
    ...noHooksInstall,
    sigmaNote: async () => null,
    ...more,
  });
  const ev = (name: string, more: Partial<HookInput> = {}): HookInput => ({
    hook_event_name: name,
    cwd: root,
    session_id: SESSION,
    ...more,
  });
  const write = (name: string, content: string): HookInput => {
    writeFileSync(file(name), content);
    return ev('PostToolUse', {
      tool_name: 'Write',
      tool_input: { file_path: file(name), content },
      tool_response: { type: 'create', content } as HookInput['tool_response'],
    });
  };
  const bridge = (opts: Parameters<typeof fakeBridge>[1]) => fakeBridge(bridgeDir, opts);
  const sigmaOk = {
    result: result(file('app.js')),
    console: CONSOLE,
    consoleErr: `stderr ${CRED} ${CODE}\n`,
    out: exit(0),
  };

  // Hook input: a Bash command and its output, and a Write, each holding the seeds.
  await handle(ev('SessionStart', { source: 'startup' }), deps());
  const command = `curl -H "Authorization: Bearer ${CRED}" https://u:${CRED}@h/x?token=${CRED} # ${CODE}`;
  await handle(ev('PreToolUse', { tool_name: 'Bash', tool_use_id: 'B1', tool_input: { command } }), deps());
  await handle(
    ev('PostToolUse', {
      tool_name: 'Bash',
      tool_use_id: 'B1',
      tool_input: { command },
      tool_response: { output: `${CRED} ${CODE}` } as HookInput['tool_response'],
    }),
    deps(),
  );
  await handle(write('app.js', `${CODE}\nconst k = '${CRED}';\n`), deps());

  // Sigma output and result: a finding that quotes the seeds blocks the Stop.
  bridge(sigmaOk);
  assert.equal((await handle(ev('Stop'), deps())).decision, 'block');

  // Sigma and Bridge failure output: an error and a crash, each on a file edited since.
  bridge({
    code: 2,
    out: exit(3),
    console: '',
    consoleErr: `fatal ${CRED} ${CODE}\n`,
    stdout: `bridge ${CRED} ${CODE}\n`,
  });
  await handle(write('err.js', 'a\n'), deps());
  await handle(ev('Stop'), deps());
  bridge({ code: 2, out: exit(-1), console: '', consoleErr: `thread overflow ${CRED} ${CODE}\n` });
  await handle(write('crash.js', 'a\n'), deps());
  await handle(ev('Stop'), deps());

  // Error messages and stack traces: a throw at Stop, an unreadable input, a failing note and a crashing install.
  const boomText = `boom ${CRED} ${CODE}`;
  await handle(write('boom.js', 'a\n'), deps());
  // A multi-line message whose second line looks like a stack frame.
  const framed = new Error(`boom ${CRED}\n    at ${CODE}`);
  await assert.rejects(handle(ev('Stop'), deps({ runSigmaBatch: async () => Promise.reject(framed) })), /boom/);
  const unreadable = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', hookScript], {
    cwd: root,
    input: `{"x": "${CRED} ${CODE}`,
    encoding: 'utf8',
    env: { ...env, PATH: process.env.PATH },
  });
  assert.equal(unreadable.status, 0);
  await handle(
    ev('SessionStart', { source: 'resume' }),
    deps({ sigmaNote: async () => Promise.reject(new Error(boomText)) }),
  );
  await installMain(root, SESSION, { env, installSigma: async () => Promise.reject(new Error(boomText)) });

  // Bridge output: the install fails with the seeds in its output, the first ERROR line (the record's failure detail) carries
  // two of them and the last line none, and the next Stop finds no Sigma and no earlier good one.
  const noSigma: Env = { ...env };
  delete noSigma.BLACKDUCK_SIGMA_PATH;
  bridge({
    code: 1,
    out: '{"data":{}}',
    stdout: `${[
      `GET https://dl.example/sigma?Signature=${CRED}`,
      `polaris.accessToken = ****${CRED}`,
      `ERROR install ${CRED} ${CODE}`,
      `token ${ENVCRED}`,
      `code ${CODE}`,
      'Adapter failed',
    ].join('\n')}\n`,
  });
  const install = spawnSync(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', hookScript, INSTALL_FLAG, root, SESSION],
    {
      encoding: 'utf8',
      env: { ...noSigma, PATH: process.env.PATH },
    },
  );
  assert.equal(install.status, 0, install.stderr);
  await handle(write('late.js', 'a\n'), deps({}, { BLACKDUCK_SIGMA_PATH: '' }));
  await handle(ev('Stop'), deps({}, { BLACKDUCK_SIGMA_PATH: '' }));

  const all = rows(allLogs(fx.home));
  const errors = rows(
    readdirSync(join(fx.home, 'hook', 'logs'))
      .filter((n) => n !== 'sessions')
      .map((set) => readFileSync(join(fx.home, 'hook', 'logs', set, 'hook-error.log'), 'utf8'))
      .join(''),
  );
  assert.ok(all.length > 50, 'a full session was logged');

  // (a) No INFO, WARN or ERROR line holds a seed.
  for (const r of all.filter((x) => x.level !== 'DEBUG')) {
    for (const seed of [CRED, ENVCRED, CODE])
      assert.ok(!r.text.includes(seed), `${r.level} line holds ${seed}: ${r.text}`);
  }
  for (const r of errors)
    for (const seed of [CRED, ENVCRED, CODE])
      assert.ok(!r.text.includes(seed), `hook-error.log holds ${seed}: ${r.text}`);

  // (b) The environment's token is in no line at any level.
  for (const r of all) assert.ok(!r.text.includes(ENVCRED), `a line holds the environment token: ${r.text}`);

  // (c) The credential is in DEBUG lines of Sigma's output and the error free text only.
  for (const r of all.filter((x) => x.text.includes(CRED))) {
    assert.equal(r.level, 'DEBUG', r.text);
    assert.ok(r.kind, `an entry that may hold the credential: ${r.text}`);
  }

  // (d) Positive controls: the seeds reached the log where they are allowed.
  const holding = (kind: string, ...seeds: string[]) =>
    all.some((r) => r.kind === kind && seeds.every((s) => r.text.includes(s)));
  const consoleText = all.filter((r) => r.kind === 'Sigma console');
  assert.ok(
    consoleText.some((r) => r.text.includes(CRED)) && consoleText.some((r) => r.text.includes(CODE)),
    'Sigma console holds both seeds',
  );
  assert.ok(holding('Sigma result', CRED, CODE), 'Sigma result holds both seeds');
  for (const kind of [
    'error message',
    'sigma error',
    'sigma crash',
    'Sigma install output',
    'Sigma install failure detail',
  ]) {
    assert.ok(holding(kind, CRED), `${kind} holds the credential, which survives redaction as a bare token`);
  }
  assert.ok(
    !all.some((r) => /Signature=SEEDCRED|\*\*\*\*SEEDCRED/.test(r.text)),
    'masked and signed forms are redacted',
  );

  const has = (level: string, re: RegExp) => all.some((r) => r.level === level && re.test(r.message));
  assert.ok(has('INFO', /^Bash B1: window opened \(/), 'the Bash window line');
  assert.ok(has('INFO', /^Write \S+app\.js: recorded \(/), 'the Write result line');
  assert.ok(has('ERROR', /^Sigma install failed: polaris-install-tools exited 1$/), 'the install failure');
  assert.ok(has('ERROR', /^unexpected error: Error$/), 'the unexpected throw');
  assert.ok(has('ERROR', /^hook input unreadable \(SyntaxError, \d+ bytes\)$/), 'the unreadable input');
  assert.ok(has('ERROR', /^Sigma install crashed: Error$/), 'the crashing install');
  assert.ok(has('WARN', /^\S+err\.js not analysed: Sigma error$/), 'the error run');
  assert.ok(has('WARN', /^\S+crash\.js not analysed: Sigma crashed$/), 'the crash run');
  assert.ok(
    has('ERROR', /^Sigma scan: not run, status=no_sigma \(the last Sigma install failed\)$/),
    'no Sigma after the failed install',
  );
});
