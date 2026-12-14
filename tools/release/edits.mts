// Text edits made by the release commit. Both work line by line and keep the file's line ending (LF or CRLF).
import { isDeepStrictEqual } from 'node:util';
import { ReleaseError } from './preflight.mts';

const eolOf = (text: string) => (text.includes('\r\n') ? '\r\n' : '\n');

/**
 * Sets the top-level "version" in plugin.json, replacing its line (keeping its indent and trailing comma, if any) or
 * inserting one after "description" (moving the comma onto description when it was the last key); other lines are
 * untouched. Throws a ReleaseError unless the result parses to the input with only "version" set.
 */
export function setPluginVersion(text: string, version: string): string {
  let original: unknown;
  try {
    original = JSON.parse(text);
  } catch (error) {
    throw new ReleaseError(`plugin.json is not valid JSON: ${(error as Error).message}`);
  }
  const eol = eolOf(text);
  const lines = text.split(eol);
  // Top-level keys share the indent of the first key line; nested objects are indented further.
  const indent = lines.map((l) => /^(\s*)"[^"]*"\s*:/.exec(l)?.[1]).find((i) => i !== undefined);
  if (indent === undefined) throw new ReleaseError('plugin.json has no key lines to set "version" in');
  const key = (name: string) => new RegExp(`^${indent}"${name}"\\s*:`);
  const entry = `${indent}"version": ${JSON.stringify(version)}`;
  const existing = lines.findIndex((l) => key('version').test(l));
  if (existing >= 0) {
    lines[existing] = `${entry}${/,\s*$/.test(lines[existing]!) ? ',' : ''}`;
  } else {
    const description = lines.findIndex((l) => key('description').test(l));
    if (description < 0) throw new ReleaseError('plugin.json has no "description" line to put "version" after');
    const last = !/,\s*$/.test(lines[description]!);
    if (last) lines[description] = `${lines[description]!.trimEnd()},`;
    lines.splice(description + 1, 0, last ? entry : `${entry},`);
  }
  const result = lines.join(eol);
  const failed = (detail: string) =>
    new ReleaseError(
      `Setting "version" in plugin.json did not give valid JSON with version ${version} (${detail}); ` +
        `its layout is not one the line edit handles: put "version" on its own line by hand`,
    );
  let edited: unknown;
  try {
    edited = JSON.parse(result);
  } catch (error) {
    throw failed((error as Error).message);
  }
  if (!isDeepStrictEqual(edited, { ...(original as object), version })) throw failed('other keys changed');
  return result;
}

const isSection = (line: string) => /^## /.test(line);
const isLinkReference = (line: string) => /^\[[^\]]+\]: /.test(line);

/** Index of the line that ends the section whose heading is at `heading`: the next `## ` heading or link reference. */
function sectionEnd(lines: string[], heading: number): number {
  const end = lines.findIndex((line, i) => i > heading && (isSection(line) || isLinkReference(line)));
  return end < 0 ? lines.length : end;
}

/** Drops blank lines at both ends. */
function trimBlank(lines: string[]): string[] {
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start]!.trim() === '') start++;
  while (end > start && lines[end - 1]!.trim() === '') end--;
  return lines.slice(start, end);
}

/** Lines before the first `### ` heading, and each subsection's entries by heading, in order. */
function subsections(body: string[]): { preamble: string[]; groups: Map<string, string[]> } {
  const groups = new Map<string, string[]>();
  const preamble: string[] = [];
  let current = preamble;
  for (const line of body) {
    if (/^### /.test(line)) {
      current = groups.get(line) ?? [];
      groups.set(line, current);
    } else {
      current.push(line);
    }
  }
  return { preamble, groups };
}

/** Unreleased entries merged into an existing section: same-named subsections are combined, new entries first. */
function mergeSections(unreleased: string[], existing: string[]): string[] {
  const a = subsections(unreleased);
  const b = subsections(existing);
  const blocks: string[][] = [];
  const preamble = trimBlank([...trimBlank(a.preamble), ...trimBlank(b.preamble)]);
  if (preamble.length) blocks.push(preamble);
  for (const heading of new Set([...a.groups.keys(), ...b.groups.keys()])) {
    const entries = [...trimBlank(a.groups.get(heading) ?? []), ...trimBlank(b.groups.get(heading) ?? [])];
    blocks.push([heading, ...entries]);
  }
  return blocks.flatMap((block, i) => (i === 0 ? block : ['', ...block]));
}

/**
 * Moves the [Unreleased] entries under `## [version] - date`, leaving an empty [Unreleased] above it. A section
 * already headed [version] is merged into the new one and re-dated. Link references at the bottom are untouched.
 */
export function releaseChangelog(text: string, version: string, date: string): string {
  const eol = eolOf(text);
  const lines = text.split(eol);
  const unreleased = lines.findIndex((line) => /^## \[Unreleased\]/i.test(line));
  if (unreleased < 0) throw new ReleaseError('CHANGELOG.md has no ## [Unreleased] section');
  const unreleasedEnd = sectionEnd(lines, unreleased);
  const entries = trimBlank(lines.slice(unreleased + 1, unreleasedEnd));
  if (!entries.some((line) => line.trim() !== '' && !/^### /.test(line))) {
    throw new ReleaseError('The ## [Unreleased] section of CHANGELOG.md is empty; add the changes in this release');
  }

  let rest = lines.slice(unreleasedEnd);
  let body = entries;
  const heading = `## [${version}]`;
  const existing = rest.findIndex((line) => line === heading || line.startsWith(`${heading} `));
  if (existing >= 0) {
    const end = sectionEnd(rest, existing);
    body = mergeSections(entries, trimBlank(rest.slice(existing + 1, end)));
    rest = [...rest.slice(0, existing), ...rest.slice(end)];
  }

  return [
    ...lines.slice(0, unreleased + 1),
    '',
    `${heading} - ${date}`,
    ...body,
    ...(rest.length ? ['', ...rest] : ['']), // a blank line before what follows, or the final line ending
  ].join(eol);
}
