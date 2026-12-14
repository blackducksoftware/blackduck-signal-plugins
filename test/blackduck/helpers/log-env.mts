// Test helper: a temp Black Duck home for every harness, so no test writes the developer's ~/.blackduck, and readers for its hook log.
import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Env } from '../../../plugins/blackduck/scripts/lib/types.mts';

/** `hook.log` of one log set, or of every set in name order, joined; '' when there is none. */
export function readLogs(home: string, set?: string, file = 'hook.log'): string {
  const root = join(home, 'hook', 'logs');
  const sets = set
    ? [set]
    : existsSync(root)
      ? readdirSync(root)
          .filter((n) => n !== 'sessions')
          .sort()
      : [];
  return sets
    .map((s) => join(root, s, file))
    .filter((p) => existsSync(p))
    .map((p) => readFileSync(p, 'utf8'))
    .join('');
}

export function logEnv(extra: Env = {}): {
  env: Env;
  home: string;
  read(set?: string, file?: string): string;
  lines(set?: string, file?: string): string[];
} {
  const home = mkdtempSync(join(tmpdir(), 'bd-log-home-'));
  const read = (set?: string, file?: string) => readLogs(home, set, file);
  return {
    env: { ...extra, BLACKDUCK_HOME: home },
    home,
    read,
    lines: (set?: string, file?: string) => read(set, file).split('\n').filter(Boolean),
  };
}
