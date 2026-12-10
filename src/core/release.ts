/**
 * The text work of a batched release: reading and writing the version file, choosing the next
 * version, and moving the changelog's `[Unreleased]` entries under the new version. Everything here
 * takes text and returns text; the commands read and write the files.
 */

/** A release version, `x.y.z`: three whole numbers. Pre-release and build suffixes are not release versions. */
const VERSION = /^\d+\.\d+\.\d+$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** The name a release milestone has: `v` and a version. Any other milestone is not one, and is never renamed or closed by the kit. */
export const RELEASE_MILESTONE = /^v\d+\.\d+\.\d+$/;

/** Longest value an error message repeats, so a version file that holds a whole document stays readable. */
const SHOWN = 80;

/** A problem with a version, a version file or a changelog; the message says what and where. */
export class ReleaseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReleaseError';
  }
}

const shown = (value: string): string => (value.length > SHOWN ? `${value.slice(0, SHOWN)}...` : value);

const isPackageJson = (file: string): boolean => file.split(/[\\/]/).pop() === 'package.json';

/** The `version` of a package.json text, as written: it is not checked to be `x.y.z` here. */
function packageJsonVersion(file: string, text: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new ReleaseError(`${file} is not valid JSON: ${(err as Error).message}`);
  }
  const version =
    typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as { version?: unknown }).version
      : undefined;
  if (typeof version !== 'string') throw new ReleaseError(`${file} has no "version" string`);
  return version;
}

/**
 * The version a version file holds: the `version` of a `package.json`, or for any other file its
 * whole text, trimmed. It must be `x.y.z`.
 */
export function readVersion(file: string, text: string): string {
  const version = isPackageJson(file) ? packageJsonVersion(file, text) : text.trim();
  if (!VERSION.test(version)) throw new ReleaseError(`${file}: version "${shown(version)}" is not x.y.z`);
  return version;
}

/** The index of the quote that closes the string opened at `open`, or the text's length when it never closes. */
function closingQuote(text: string, open: number): number {
  let at = open + 1;
  while (at < text.length) {
    if (text[at] === '\\') at += 2;
    else if (text[at] === '"') return at;
    else at += 1;
  }
  return text.length;
}

/**
 * Where the text of the string value of `key` sits in a JSON object, as `[start, end)` between the
 * quotes. Only a key of the top-level object counts, and when a key is repeated the last one does, as
 * `JSON.parse` has it. The text is scanned, not parsed, so nothing else in it changes.
 */
function topLevelStringValue(text: string, key: string): { start: number; end: number } | undefined {
  const colonAndQuote = /\s*:\s*"/y;
  let found: { start: number; end: number } | undefined;
  let depth = 0;
  let at = 0;
  while (at < text.length) {
    const char = text[at];
    if (char === '"') {
      const close = closingQuote(text, at);
      if (depth === 1 && text.slice(at + 1, close) === key) {
        colonAndQuote.lastIndex = close + 1;
        if (colonAndQuote.test(text)) {
          const start = colonAndQuote.lastIndex;
          const end = closingQuote(text, start - 1);
          found = { start, end };
          at = end + 1;
          continue;
        }
      }
      at = close + 1;
      continue;
    }
    if (char === '{' || char === '[') depth += 1;
    else if (char === '}' || char === ']') depth -= 1;
    at += 1;
  }
  return found;
}

/**
 * The version file's text with `version` in it. A package.json keeps its formatting: only the value
 * of its top-level `"version"` changes. Any other file becomes the version, with the whitespace
 * around the old one (its final newline) as it was. A file whose current version cannot be read is
 * refused, so nothing is written to a file that is not what it should be.
 */
export function writeVersion(file: string, text: string, version: string): string {
  if (!VERSION.test(version)) throw new ReleaseError(`${file}: version "${shown(version)}" is not x.y.z`);
  const current = readVersion(file, text);
  if (!isPackageJson(file)) {
    const start = text.indexOf(current);
    return text.slice(0, start) + version + text.slice(start + current.length);
  }
  const value = topLevelStringValue(text, 'version');
  if (value === undefined) throw new ReleaseError(`${file} has no "version" string`);
  return text.slice(0, value.start) + version + text.slice(value.end);
}

type Version = [bigint, bigint, bigint];

/** Numbers are compared as numbers, however many digits they have. */
const parseVersion = (value: string): Version | undefined =>
  VERSION.test(value) ? (value.split('.').map(part => BigInt(part)) as Version) : undefined;

const formatVersion = (version: Version): string => version.join('.');

const compareVersions = (a: Version, b: Version): number => {
  for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return a[i] > b[i] ? 1 : -1;
  return 0;
};

/** Whether `version` is a valid `x.y.z` above `than` (also `x.y.z`); numbers compare as numbers. */
export function versionAbove(version: string, than: string): boolean {
  const [a, b] = [parseVersion(version), parseVersion(than)];
  return a !== undefined && b !== undefined && compareVersions(a, b) > 0;
}

/**
 * The version a release gets. A feature makes it a minor bump; any other type, a bugfix included, a
 * patch. The highest bump of the types wins. A major version is only ever set by `override`, which
 * must be a valid version above `current`. `reason` is one short line for the plan.
 */
export function nextVersion(
  current: string,
  types: string[],
  override?: string,
): { version: string; reason: string } {
  const from = parseVersion(current);
  if (from === undefined) throw new ReleaseError(`current version "${shown(current)}" is not x.y.z`);

  if (override !== undefined) {
    const to = parseVersion(override);
    if (to === undefined) throw new ReleaseError(`version "${shown(override)}" is not x.y.z`);
    if (compareVersions(to, from) <= 0) {
      throw new ReleaseError(`version ${formatVersion(to)} must be greater than ${formatVersion(from)}`);
    }
    return { version: formatVersion(to), reason: 'set with --release-version' };
  }

  if (types.length === 0) throw new ReleaseError('no task type to base a version bump on');
  const [major, minor, patch] = from;
  if (types.includes('feature')) {
    return { version: formatVersion([major, minor + 1n, 0n]), reason: 'minor: a feature is included' };
  }
  const kinds = [...new Set(types)].join(', ');
  return { version: formatVersion([major, minor, patch + 1n]), reason: `patch: no feature (${kinds})` };
}

/** A task that goes into the release, as the changelog names it. */
export interface ChangelogMember {
  issue: number;
  title: string;
  type: string;
}

export interface ChangelogInput {
  /** The new version, `x.y.z`. */
  version: string;
  /** The release date, `YYYY-MM-DD`. */
  date: string;
  /** Used only when `[Unreleased]` and the version's own section are both empty. */
  members: ChangelogMember[];
  /** The changelog's name in error messages; `CHANGELOG.md` when left out. */
  file?: string;
}

/** A section of the changelog: the line of its `## ` heading, up to but not including `end`. */
interface Section {
  start: number;
  end: number;
}

const UNRELEASED_HEADING = /^##[ \t]+\[unreleased\][ \t]*$/i;
/** A link reference definition, `[1.0.0]: https://...`: how Keep a Changelog files end. */
const LINK_DEFINITION = /^ {0,3}\[[^\]]+\]:[ \t]*\S/;

/** The lines that are `## ` headings, not counting those inside a fenced code block. */
function levelTwoHeadings(lines: string[]): number[] {
  const headings: number[] = [];
  let fence: string | undefined;
  lines.forEach((line, index) => {
    const opening = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (opening !== null) {
      const char = opening[1][0];
      if (fence === undefined) fence = char;
      else if (fence === char) fence = undefined;
      return;
    }
    if (fence === undefined && /^##(?=[ \t]|$)/.test(line)) headings.push(index);
  });
  return headings;
}

/** Where the link references at the end of the file start; the end of the file when there are none. */
function footerStart(lines: string[]): number {
  let start = lines.length;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (LINK_DEFINITION.test(lines[index])) start = index;
    else if (lines[index].trim() !== '') break;
  }
  return start;
}

/** The first section whose heading `matches`. A section ends at the next heading or at the link references. */
function findSection(lines: string[], matches: (heading: string) => boolean): Section | undefined {
  const headings = levelTwoHeadings(lines);
  const found = headings.findIndex(index => matches(lines[index]));
  if (found < 0) return undefined;
  return { start: headings[found], end: Math.min(headings[found + 1] ?? lines.length, footerStart(lines)) };
}

/** The lines of a section under its heading, without the blank lines at its edges. */
function bodyOf(lines: string[], section: Section): string[] {
  const body = lines.slice(section.start + 1, section.end);
  while (body.length > 0 && body[0].trim() === '') body.shift();
  while (body.length > 0 && body[body.length - 1].trim() === '') body.pop();
  return body;
}

/** A body has entries when it has a non-blank line that is not a `###` heading: empty `### Added` / `### Fixed` headings alone are no text. */
const hasEntries = (body: string[]): boolean => body.some(line => line.trim() !== '' && !/^ {0,3}###(?=[ \t]|$)/.test(line));

/** One entry per member: features under `### Added`, every other type under `### Fixed`, in the order given. */
function generatedBody(members: ChangelogMember[]): string[] {
  const entry = (member: ChangelogMember): string => `- ${member.title.replace(/\s+/g, ' ').trim()} (#${member.issue})`;
  const groups: [string, ChangelogMember[]][] = [
    ['### Added', members.filter(member => member.type === 'feature')],
    ['### Fixed', members.filter(member => member.type !== 'feature')],
  ];
  const lines: string[] = [];
  for (const [heading, group] of groups) {
    if (group.length === 0) continue;
    if (lines.length > 0) lines.push('');
    lines.push(heading, '', ...group.map(entry));
  }
  return lines;
}

/**
 * The changelog with the entries of `## [Unreleased]` under `## [<version>] - <date>`, and an empty
 * `## [Unreleased]` above it.
 * - What goes under the version is the text of `[Unreleased]`; when that is empty (blank, or only empty
 *   `###` headings), the text of the version's own section if it has one (so a second run changes nothing and hand-written entries
 *   are never replaced by titles); else entries made from the titles of `members`.
 * - A `## [<version>]` section that already exists is replaced: the text above takes its place.
 * - A changelog with no `## [Unreleased]` heading is refused and nothing is written.
 * - Lines end as they ended in the file (CRLF stays CRLF). The text above the heading, the other
 *   sections and the link references at the end of the file are kept as they are.
 */
export function rebuildChangelog(text: string, input: ChangelogInput): string {
  const file = input.file ?? 'CHANGELOG.md';
  if (!VERSION.test(input.version)) throw new ReleaseError(`version "${shown(input.version)}" is not x.y.z`);
  if (!DATE.test(input.date)) throw new ReleaseError(`date "${shown(input.date)}" is not YYYY-MM-DD`);

  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  let lines = text.split(/\r\n|\n/);

  const unreleased = findSection(lines, heading => UNRELEASED_HEADING.test(heading));
  if (unreleased === undefined) throw new ReleaseError(`${file} has no "## [Unreleased]" section`);
  const unreleasedBody = bodyOf(lines, unreleased);

  const versionHeading = new RegExp(`^##[ \\t]+\\[${input.version.replace(/\./g, '\\.')}\\](?:[ \\t].*)?$`);
  const existing = findSection(lines, heading => versionHeading.test(heading));
  const existingBody = existing === undefined ? [] : bodyOf(lines, existing);
  if (existing !== undefined) lines = [...lines.slice(0, existing.start), ...lines.slice(existing.end)];

  const body = hasEntries(unreleasedBody)
    ? unreleasedBody
    : hasEntries(existingBody)
      ? existingBody
      : generatedBody(input.members);

  // The two sections never overlap, so the heading is still there after the version's section went.
  const at = findSection(lines, heading => UNRELEASED_HEADING.test(heading)) as Section;
  const before = lines.slice(0, at.start);
  const after = lines.slice(at.end);
  return [
    ...before,
    '## [Unreleased]',
    '',
    `## [${input.version}] - ${input.date}`,
    ...(body.length > 0 ? ['', ...body] : []),
    ...(after.length > 0 ? ['', ...after] : ['']),
  ].join(eol);
}
