// Version and ref-name rules for releases: final tags are vX.Y.Z, release branches release/X.Y.Z.

/** 'v1.2.3' gives '1.2.3'; anything else (including -rcN) gives null. */
export function parseFinalTag(tag: string): string | null {
  return /^v(\d+\.\d+\.\d+)$/.exec(tag)?.[1] ?? null;
}

/** 'release/1.2.3' gives '1.2.3'; anything else gives null. */
export function parseReleaseBranch(branch: string): string | null {
  return /^release\/(\d+\.\d+\.\d+)$/.exec(branch)?.[1] ?? null;
}

/** Negative, zero or positive as a is older than, equal to or newer than b; both are X.Y.Z. */
export function compareSemver(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}
