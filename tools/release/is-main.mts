import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/**
 * True when the module at importMetaUrl is the script node was started with. argv[1] is resolved through symlinks,
 * as node does for the module itself, so a symlinked path still runs the CLI instead of silently doing nothing.
 */
export function isMain(importMetaUrl: string): boolean {
  const script = process.argv[1];
  if (!script) return false;
  try {
    return pathToFileURL(realpathSync(script)).href === importMetaUrl;
  } catch {
    return false;
  }
}
