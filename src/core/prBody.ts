/** `Related to #1` or `Related to #1, #2`, optionally as a bullet; closing keywords never match. */
const RELATED_LINE = /^[ \t]*(?:[-*][ \t]+)?related[ \t]+to[ \t]+(#\d+(?:[ \t]*,[ \t]*#\d+)*)/gim;
/** Any `Scope:` line, optionally as a bullet, whatever follows the colon. */
const SCOPE_LINE = /^[ \t]*(?:[-*][ \t]+)?scope[ \t]*:(.*)$/gim;
const SCOPE_VALUE = /^[ \t]*(partial|final)\b/i;
const TARGETS_LINE = /^[ \t]*(?:[-*][ \t]+)?targets[ \t]*:(.*)$/gim;

/**
 * A line that looks like a fence: a run of three or more backticks or tildes after any spaces or tabs and any
 * container prefixes (`- `, `* `, `+ `, `1. `, `1) `, `>`). Whether it really opens one is decided by `FENCE_OPEN`.
 */
const FENCE_LOOK = /^[ \t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+|>[ \t]*)*(`{3,}|~{3,})/;
/**
 * A line that opens a fenced code block in the plainest form: 0 to 3 spaces, no tab and no prefix before the run of
 * backticks or tildes. The rest is the info string. The `s` flag lets `.` match a Unicode line separator, which is
 * only text to a Markdown reader.
 */
const FENCE_OPEN = /^( {0,3})(`{3,}|~{3,})(.*)$/s;
/** A line that can close a fence: 0 to 3 spaces and no tab, a run of backticks or tildes, and nothing else but spaces or tabs. */
const FENCE_CLOSE = /^( {0,3})(`{3,}|~{3,})[ \t]*$/;
/** A line that starts, after 0 to 3 spaces, like raw HTML (`<`) or a link reference definition (`[`). */
const HTML_OR_LINK_START = /^ {0,3}[<[]/;
const BLANK = /^[ \t]*$/;

/**
 * The lines of `text` that a control line can come from, as one string. It is a scan with one state, simpler than
 * Markdown on purpose, and it errs to one side only: when it cannot be sure that a line is plain text as GitHub
 * renders it, it ignores that line and everything after it (the state `hidden`, which is final). A real line that
 * is hidden makes the kit say that the PR is not linked or has no target. A forged line read out of a code block or
 * a comment would be the failure to prevent.
 *
 * The states are plain, in a fence, in a comment and hidden. In plain state a line is checked in this order:
 * 1. A comment: of a line that holds `<!--` only the text before it can be a control line. A comment ends at the
 *    first `-->` that starts two or more characters after the start of `<!--` (`<!-->` and `<!--->` are complete).
 *    Closed on the line: the rest of the line is ignored and the state stays plain. A comment that is not closed on
 *    its line starts a comment state when `<!--` is the first thing on the line, and hides the rest otherwise.
 * 2. A fence-looking line (`FENCE_LOOK`) opens a fence only when it has 0 to 3 spaces and no tab and no container
 *    prefix before the fence characters, when a backtick fence has no other backtick on the line, and when no line
 *    since the last blank line starts like raw HTML or a link reference definition (that can make GitHub read the
 *    fence line as text). Otherwise the rest is hidden.
 * 3. Any other line is plain and may carry a control line.
 * A fence is closed by a line of the same character, at least as long and indented at least as much as the opener
 * (`FENCE_CLOSE`); a line that is not blank and is indented less than an indented opener hides the rest, since the
 * fence may sit in a list item that the line ends. A comment state ends at a line that holds `-->`, and the rest of
 * that line is ignored. A fence or a comment that is never closed runs to the end. Pure string work: the body is
 * only looked at, never run.
 */
function outsideFencesAndComments(text: string): string {
  const lines: string[] = [];
  let fence: { char: string; length: number; indent: number } | undefined;
  let inComment = false;
  /** A line since the last blank line (or the start of the body) starts like raw HTML or a link reference. */
  let htmlAbove: boolean = false;

  for (const line of text.split('\n')) {
    const above: boolean = htmlAbove;
    htmlAbove = !BLANK.test(line) && (above || HTML_OR_LINK_START.test(line));

    if (fence !== undefined) {
      const close = FENCE_CLOSE.exec(line);
      if (close !== null && close[1]!.length >= fence.indent && close[2]![0] === fence.char && close[2]!.length >= fence.length) {
        fence = undefined;
      } else if (!BLANK.test(line) && /^ */.exec(line)![0].length < fence.indent) {
        break;
      }
      continue;
    }
    if (inComment) {
      if (line.includes('-->')) inComment = false;
      continue;
    }

    const comment = line.indexOf('<!--');
    if (comment >= 0) {
      lines.push(line.slice(0, comment));
      let start = comment;
      for (;;) {
        const end = line.indexOf('-->', start + 2);
        if (end < 0) {
          if (start === 0) inComment = true;
          else return lines.join('\n');
          break;
        }
        const next = line.indexOf('<!--', end + 3);
        if (next < 0) break;
        start = next;
      }
      continue;
    }

    if (FENCE_LOOK.test(line)) {
      const opening = FENCE_OPEN.exec(line);
      if (opening === null || above || (opening[2]![0] === '`' && opening[3]!.includes('`'))) break;
      fence = { char: opening[2]![0]!, length: opening[2]!.length, indent: opening[1]!.length };
      continue;
    }

    lines.push(line);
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
