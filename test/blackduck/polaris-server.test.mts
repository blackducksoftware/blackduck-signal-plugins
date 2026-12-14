// The Black Duck MCP serves the Polaris lookup tools itself, so the plugin must not configure or point the
// model at any other Polaris MCP server. An eval cannot check this (its session loads only the plugin's
// servers), so the skill text and the server config are checked here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const PLUGIN = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'plugins', 'blackduck');

/** Text that names another Polaris server or its tools. */
const OTHER_SERVER = [
  /\bPolaris(?: findings| issue)? MCP\b/i,
  /mcp__(?:plugin_[a-z0-9_-]+_)?polaris/i,
  /polaris-issue-management/i,
  /separately configured/i,
];

/** The instructions the model reads: every Markdown file in the plugin except the eval suite. */
function instructionFiles(dir = PLUGIN): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'evals' || entry.name === 'node_modules') continue;
      files.push(...instructionFiles(path));
    } else if (entry.name.endsWith('.md')) {
      files.push(path);
    }
  }
  return files;
}

test('the skills and references are found', () => {
  const names = instructionFiles().map((f) => relative(PLUGIN, f));
  assert.ok(names.includes(join('skills', 'scan', 'SKILL.md')), names.join(', '));
  assert.ok(names.includes(join('skills', 'fetch', 'SKILL.md')), names.join(', '));
});

test('no skill or reference names another Polaris MCP server or its tools', () => {
  const found: string[] = [];
  for (const file of instructionFiles()) {
    readFileSync(file, 'utf8')
      .split('\n')
      .forEach((line, i) => {
        if (OTHER_SERVER.some((re) => re.test(line))) {
          found.push(`${relative(PLUGIN, file)}:${i + 1}: ${line.trim()}`);
        }
      });
  }
  assert.deepEqual(found, [], `Polaris lookups go through the Black Duck MCP:\n${found.join('\n')}`);
});

test('the plugin configures only the black-duck MCP server', () => {
  const config = JSON.parse(readFileSync(join(PLUGIN, '.mcp.json'), 'utf8'));
  assert.deepEqual(Object.keys(config.mcpServers), ['black-duck']);
});
