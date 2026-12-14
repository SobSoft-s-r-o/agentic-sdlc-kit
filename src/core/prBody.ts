/** `Related to #1` or `Related to #1, #2`, optionally as a bullet; closing keywords never match. */
const RELATED_LINE = /^[ \t]*(?:[-*][ \t]+)?related[ \t]+to[ \t]+(#\d+(?:[ \t]*,[ \t]*#\d+)*)/gim;
/** Any `Scope:` line, optionally as a bullet, whatever follows the colon. */
const SCOPE_LINE = /^[ \t]*(?:[-*][ \t]+)?scope[ \t]*:(.*)$/gim;
const SCOPE_VALUE = /^[ \t]*(partial|final)\b/i;
const TARGETS_LINE = /^[ \t]*(?:[-*][ \t]+)?targets[ \t]*:(.*)$/gim;

/**
 * A line that opens a fenced code block: a run of three or more backticks or tildes, after any
 * indentation and any list markers (`- `, `1. `), since a list item can start with the fence. The
 * rest of the line is the info string, which may not hold a backtick when the fence is made of them
 * (` ```a``` ` is inline code). The `s` flag lets `.` match a Unicode line separator, which is only text to a Markdown reader.
 */
const FENCE_OPEN = /^[ \t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*(`{3,}|~{3,})(.*)$/s;
/** A line that can close a fence: a run of backticks or tildes with nothing after it. */
const FENCE_CLOSE = /^[ \t]*(`{3,}|~{3,})[ \t]*$/;

/**
 * Whether an HTML comment is still open at the end of `text`. `open` says whether one was open at its start. A
 * comment ends at `-->`; `<!-->` and `<!--->` are complete, empty comments, so the end is looked for from the `--`.
 */
function commentOpenAfter(text: string, open: boolean): boolean {
  let rest = text;
  let inside = open;
  for (;;) {
    if (inside) {
      const end = rest.indexOf('-->');
      if (end < 0) return true;
      rest = rest.slice(end + 3);
      inside = false;
      continue;
    }
    const start = rest.indexOf('<!--');
    if (start < 0) return false;
    const end = rest.indexOf('-->', start + 2);
    if (end < 0) return true;
    rest = rest.slice(end + 3);
  }
}

/**
 * The lines of `text` that a control line can come from: the ones outside fenced code blocks and HTML comments,
 * which a reader of the rendered PR body sees as lines of text. A fence is closed by a run of the same character
 * that is at least as long as the one that opened it, and an HTML comment ends at `-->`; either one that is never
 * closed runs to the end of the text. Inside a fence a `<!--` is only text, and inside a comment a fence marker is
 * only text. A control line must start its own line as written, so of a line that holds a comment only the text
 * before the comment is kept: the text after it is not a control line, and neither is the rest of a line that a
 * comment from an earlier line ends on. Pure string work: the body is only looked at, never run.
 */
function outsideFencesAndComments(text: string): string {
  const lines: string[] = [];
  let fence: string | undefined;
  let inComment = false;

  for (const line of text.split('\n')) {
    if (fence !== undefined) {
      const close = FENCE_CLOSE.exec(line)?.[1];
      if (close?.[0] === fence[0] && close.length >= fence.length) fence = undefined;
      continue;
    }
    if (inComment) {
      inComment = commentOpenAfter(line, true);
      continue;
    }

    const opening = FENCE_OPEN.exec(line);
    if (opening !== null && !(opening[1]![0] === '`' && opening[2]!.includes('`'))) {
      fence = opening[1];
      continue;
    }

    const comment = line.indexOf('<!--');
    lines.push(comment < 0 ? line : line.slice(0, comment));
    if (comment >= 0) inComment = commentOpenAfter(line.slice(comment), false);
  }
  return lines.join('\n');
}

export interface PrBodyInfo {
  issues: number[];
  scope: 'partial' | 'final';
  /** False when a `Scope:` line is present but none has a recognised value (scope then defaults to `final`). */
  scopeRecognized: boolean;
  targets: string[];
}

/**
 * Reads the PR body conventions: `Related to #<issue>` links, `Scope: partial|final` and an
 * optional `Targets: web, api` list. Keys are case-insensitive and must start a line (after an
 * optional `-`/`*` bullet for `Related to` and `Scope`); mentions inside a sentence are ignored.
 * A scope value only needs to start with `partial` or `final`, so `Scope: partial.` and
 * `Scope: partial (docs only)` count. The first recognised `Scope` line wins. Scope defaults to
 * `final` when absent or unrecognised; `scopeRecognized` tells the caller which of those it was.
 * `Targets` lines are merged. Only lines outside fenced code blocks and HTML comments count
 * (`outsideFencesAndComments`): a line a reader of the rendered body does not see as a line of text
 * cannot set the scope, the targets or the issue.
 */
export function parsePrBody(body: string): PrBodyInfo {
  const text = outsideFencesAndComments(body.replace(/\r\n?/g, '\n'));

  const issues = new Set<number>();
  for (const [, list] of text.matchAll(RELATED_LINE)) {
    for (const [number] of list.matchAll(/\d+/g)) issues.add(Number(number));
  }

  const scopeValues = [...text.matchAll(SCOPE_LINE)].map(([, value]) => SCOPE_VALUE.exec(value)?.[1]);
  const recognized = scopeValues.find(value => value !== undefined);
  const scope = recognized?.toLowerCase() === 'partial' ? 'partial' : 'final';
  const scopeRecognized = scopeValues.length === 0 || recognized !== undefined;

  const targets = new Set<string>();
  for (const [, list] of text.matchAll(TARGETS_LINE)) {
    for (const part of list.split(',')) {
      const target = part.trim().toLowerCase();
      if (target) targets.add(target);
    }
  }

  return { issues: [...issues], scope, scopeRecognized, targets: [...targets] };
}
