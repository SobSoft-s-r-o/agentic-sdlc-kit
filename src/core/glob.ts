/** A glob pattern the kit does not support, or cannot make sense of. The message says why. */
export class GlobError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GlobError';
  }
}

/** Characters that never appear in a supported pattern: braces and character classes are out of scope. */
const UNSUPPORTED_CHARS = ['{', '}', '[', ']'] as const;

const REGEX_META = /[.*+?^${}()|[\]\\]/g;

/** Turns one path segment into a regex source: `*` is any run of non-`/` characters, `?` one. */
function segmentSource(segment: string): string {
  let source = '';
  for (const ch of segment) {
    if (ch === '*') source += '[^/]*';
    else if (ch === '?') source += '[^/]';
    else source += ch.replace(REGEX_META, '\\$&');
  }
  return source;
}

/**
 * Compiles a repository-relative glob into a path predicate. `**` as a whole segment matches any
 * number of segments, none included (a trailing `/**` needs at least one more segment, so `src/**`
 * does not match `src` itself); `*` matches any characters except `/`; `?` one character except
 * `/`. Matching is case-sensitive and a leading dot is an ordinary character. Everything else
 * (negation, a leading or trailing `/`, an empty segment, backslashes, braces, character classes,
 * `**` inside a segment) is a GlobError, so a pattern never silently means something other than
 * what it says, or matches nothing.
 */
export function compileGlob(pattern: string): (path: string) => boolean {
  if (pattern === '') throw new GlobError('the pattern is empty');
  if (pattern.startsWith('!')) throw new GlobError('negation with a leading "!" is not supported');
  if (pattern.startsWith('/')) {
    throw new GlobError('a pattern is relative to the repository root and cannot start with "/"');
  }
  if (pattern.endsWith('/')) {
    throw new GlobError(`a trailing "/" matches nothing, write "${pattern}**" to match everything inside`);
  }
  if (pattern.includes('//')) {
    throw new GlobError(
      `an empty path segment ("//") matches nothing, write "${pattern.replace(/\/{2,}/g, '/')}"`,
    );
  }
  if (pattern.includes('\\')) throw new GlobError('a backslash is not supported, separate segments with "/"');
  for (const ch of UNSUPPORTED_CHARS) {
    if (pattern.includes(ch)) {
      throw new GlobError(`"${ch}" is not supported (no brace or character-class syntax)`);
    }
  }

  const segments = pattern.split('/');
  let source = '';
  segments.forEach((segment, i) => {
    const last = i === segments.length - 1;
    if (segment === '**') {
      // A leading or inner `**/` also swallows its own slash, so it can match no segment at all.
      source += last ? (i === 0 ? '.*' : '.+') : '(?:.*/)?';
      return;
    }
    if (segment.includes('**')) throw new GlobError('"**" must be a whole path segment');
    source += segmentSource(segment);
    if (!last) source += '/';
  });

  const regex = new RegExp(`^${source}$`);
  return path => regex.test(path);
}

/** True when `path` matches at least one of the patterns; throws a GlobError for a bad pattern. */
export function matchesAny(patterns: readonly string[], path: string): boolean {
  return patterns.some(pattern => compileGlob(pattern)(path));
}
