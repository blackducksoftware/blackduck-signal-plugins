import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gitEnv } from '../../plugins/blackduck/scripts/lib/git-snapshot.mts';
import { optionVar, PLUGIN_OPTIONS } from '../../plugins/blackduck/scripts/lib/plugin-options.mts';

type UserConfigOption = { type?: string; required?: boolean; sensitive?: boolean };
type McpServer = { env?: Record<string, string> };

const readJson = (relative: string) => JSON.parse(readFileSync(new URL(relative, import.meta.url), 'utf8'));
const userConfig: Record<string, UserConfigOption> = readJson(
  '../../plugins/blackduck/.claude-plugin/plugin.json',
).userConfig;
const mcpConfig: { mcpServers: Record<string, McpServer> } = readJson('../../plugins/blackduck/.mcp.json');

const ref = (key: string) => `\${user_config.${key}}`;

function strings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (value && typeof value === 'object') return Object.values(value).flatMap(strings);
  return [];
}

test('userConfig declares the Polaris server URL and a required, sensitive access token', () => {
  assert.deepEqual(Object.keys(userConfig).sort(), ['polaris_access_token', 'polaris_server_url']);
  for (const option of Object.values(userConfig)) {
    assert.equal(option.type, 'string');
    assert.equal(option.required, true);
  }
  assert.equal(userConfig.polaris_access_token.sensitive, true);
  assert.notEqual(userConfig.polaris_server_url.sensitive, true);
});

test('every user_config reference in .mcp.json names a declared option', () => {
  const references = strings(mcpConfig).flatMap((text) =>
    [...text.matchAll(/\$\{user_config\.([^}]*)\}/g)].map((match) => match[1]),
  );
  assert.ok(references.length > 0);
  for (const key of references) assert.ok(key in userConfig, `${key} is not declared in userConfig`);
});

test('.mcp.json takes the Polaris URL and token only from user_config', () => {
  assert.deepEqual(Object.keys(mcpConfig.mcpServers), ['black-duck']);
  const blackDuck = mcpConfig.mcpServers['black-duck'];
  assert.equal(blackDuck.env?.POLARIS_SERVER_URL, ref('polaris_server_url'));
  assert.equal(blackDuck.env?.POLARIS_ACCESS_TOKEN, ref('polaris_access_token'));
});

test('every userConfig option is in the option table and kept out of git env', () => {
  assert.deepEqual(Object.keys(userConfig).sort(), PLUGIN_OPTIONS.map((o) => o.key).sort());
  for (const { key, sensitive } of PLUGIN_OPTIONS) assert.equal(userConfig[key]?.sensitive === true, sensitive, key);

  const names = PLUGIN_OPTIONS.flatMap(({ key, env }) => [env, optionVar(key)]);
  const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  try {
    for (const name of names) process.env[name] = 'value-for-test';
    const env = gitEnv();
    for (const name of names) assert.equal(env[name], undefined, `${name} reached git`);
    assert.equal(env.PATH, process.env.PATH);
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});
