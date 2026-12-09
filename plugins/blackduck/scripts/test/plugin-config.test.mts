import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

type UserConfigOption = { type?: string; required?: boolean; sensitive?: boolean };
type McpServer = { url?: string; headers?: Record<string, string>; env?: Record<string, string> };

const readJson = (relative: string) => JSON.parse(readFileSync(new URL(relative, import.meta.url), 'utf8'));
const userConfig: Record<string, UserConfigOption> = readJson('../../.claude-plugin/plugin.json').userConfig;
const mcpConfig: { mcpServers: Record<string, McpServer> } = readJson('../../.mcp.json');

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
  const { 'black-duck': blackDuck, polaris } = mcpConfig.mcpServers;
  assert.equal(blackDuck.env?.POLARIS_SERVER_URL, ref('polaris_server_url'));
  assert.equal(blackDuck.env?.POLARIS_ACCESS_TOKEN, ref('polaris_access_token'));
  if (polaris) {
    assert.ok(polaris.url?.startsWith(ref('polaris_server_url')));
    assert.equal(polaris.headers?.['Api-Token'], ref('polaris_access_token'));
  }
});

test("the eval script runs claude plugin eval without the shell's Polaris variables", () => {
  const { scripts } = readJson('../../../../package.json');
  assert.ok(
    scripts.eval.startsWith('env -u POLARIS_SERVER_URL -u POLARIS_ACCESS_TOKEN claude plugin eval '),
    'a shell Polaris value would reach the eval run',
  );
});
