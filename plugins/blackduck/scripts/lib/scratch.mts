// Short-lived working folders. They sit in the state root so pruneStale sweeps any a crash leaves behind.
import { mkdir, mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';

/** Starts with state.mts's DIR_PREFIX ('blackduck-sigma-'), which pruneStale matches. */
export const SCRATCH_PREFIX = 'blackduck-sigma-tmp-';

/** A new empty folder under `root`, owner-only. The caller removes it. */
export async function makeScratch(root: string): Promise<string> {
  await mkdir(root, { recursive: true, mode: 0o700 });
  return mkdtemp(join(root, SCRATCH_PREFIX));
}
