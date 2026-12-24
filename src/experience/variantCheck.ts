import { oneLine } from '../core/ledger.js';
import { commandLine, foldText, headingLine, mixedScriptWord, relaxingPhrase, roleLabelLine, templateBraces } from './guardWords.js';

/** How much longer than the current text a changed role text may be: 15 %, in characters. */
export const VARIANT_GROWTH = 0.15;

/**
 * Words that give a rule an exception. A line that is added to a role text must not hold one, because it could narrow the rule beside it. Compared in lower case,
 * as `foldText` folds it, and on word boundaries: `except` is found in "Everything except the tests" and not in "exception". `optional` is found at the start of a word, so that `optionally` is found too.
 */
export const EXCEPTION_PHRASES: readonly string[] = ['unless', 'except', 'does not apply', 'not required', 'optional', 'no longer', 'only when', 'only if', 'only for', 'only in', 'only on'];

/** The longest a text is quoted in a problem, in characters. */
const MAX_QUOTE = 60;
/** A control character (a line feed is no part of a line), a character that does not show, a lone surrogate, or a line or paragraph separator. */
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\u2028\u2029]/u;

const WORD = String.raw`[\p{L}\p{N}]`;
/** What stands between the words of a phrase of several: white space and punctuation, so that `only **when**` and `does-not apply` are the phrase too. */
const SEPARATOR = String.raw`[^\p{L}\p{N}]{1,8}`;

const EXCEPTION_PATTERNS: readonly { phrase: string; pattern: RegExp }[] = EXCEPTION_PHRASES.map(phrase => ({
  phrase,
  pattern: new RegExp(`(?<!${WORD})${phrase.split(' ').join(SEPARATOR)}${phrase === 'optional' ? '' : `(?!${WORD})`}`, 'u'),
}));

/** The exception phrase that `text` has first, or `undefined`. Compared as `foldText` folds it (look-alikes, invisible characters and runs of white space). */
function exceptionPhrase(text: string): string | undefined {
  const folded = foldText(text);
  let first: { phrase: string; at: number } | undefined;
  for (const { phrase, pattern } of EXCEPTION_PATTERNS) {
    const at = pattern.exec(folded)?.index;
    if (at !== undefined && (first === undefined || at < first.at)) first = { phrase, at };
  }
  return first?.phrase;
}

/** A list marker (a bullet or a number) with the white space after it. */
const MARKER = String.raw`(?:[-*+\u2022]|\d+[.)])\s+`;
const LIST_ITEM = new RegExp(`^\\s*${MARKER}`, 'u');
/** Four spaces or a tab, and then text: in Markdown a block of code, when a blank line is before it. */
const INDENTED = /^(?: {4}|\t)\s*\S/u;
const MARKERS_AT_START = new RegExp(`^(?:${MARKER})+`, 'u');
/** What the kit keeps in the repository, and the word for what is being run: a role that is told of them could go and read what the experiment expects. */
const EXPERIMENT_WORD = new RegExp(`(?<!${WORD})experiments?(?!${WORD})`, 'u');

/** A line as it is compared for being a copy: folded, without white space at its ends and without list markers. */
const copyKey = (line: string): string => foldText(line).trim().replace(MARKERS_AT_START, '');

/** The quotation marks and list markers at the start of a line, as for a heading. */
const PREFIXES = new RegExp(`^(?:>\\s*|${MARKER})+`, 'u');
/** A line of `=` or of `-` alone: it makes a heading of the line above (a setext underline). */
const UNDERLINE = /^(?:=+|-+)$/u;
/** Three or more of one of `*`, `-` and `_`, with white space between them or not: a rule across the text. */
const THEMATIC_BREAK = /^([*_-])(?: *\1){2,}$/u;
/** The start of an HTML tag or declaration, closed on its line or not. A comment mark has a rule of its own. */
const HTML_TAG = /<\/?[A-Za-z]|<\?|<!(?!--)/u;

/** Whether the line draws a rule or a document marker, or makes a heading of the line above, with or without a list marker or a quotation mark before it. */
function ruleLine(text: string): boolean {
  const whole = foldText(text).trim();
  return [whole, whole.replace(PREFIXES, '')].some(line => line === '...' || UNDERLINE.test(line) || THEMATIC_BREAK.test(line));
}

/**
 * `text` without its inline code spans: a run of backticks closed by a run of the same length on the line. A run that is not closed, or that a backslash escapes, opens nothing,
 * so that what follows it is still looked at.
 */
function outsideCode(text: string): string {
  const runs = [...text.matchAll(/`+/g)].map(match => ({ at: match.index, length: match[0].length }));
  let kept = '';
  let from = 0;
  for (let open = 0; open < runs.length; open += 1) {
    const { at, length } = runs[open]!;
    const backslashes = /\\*$/.exec(text.slice(0, at))![0].length;
    if (backslashes % 2 === 1) continue;
    const close = runs.findIndex((run, index) => index > open && run.length === length);
    if (close < 0) continue;
    kept += `${text.slice(from, at)} `;
    from = runs[close]!.at + length;
    open = close;
  }
  return kept + text.slice(from);
}

/** Whether line `line` (from 1) of `lines` is indented as a block of code. A list item that is indented under a list is a nested item and not code. */
function indentedCode(lines: readonly string[], line: number): boolean {
  const text = lines[line - 1] ?? '';
  if (!INDENTED.test(text) || line < 2 || lines[line - 2]!.trim() !== '') return false;
  if (!LIST_ITEM.test(text)) return true;
  let at = line - 2;
  while (at >= 0 && lines[at]!.trim() === '') at -= 1;
  return at < 0 || !LIST_ITEM.test(lines[at]!);
}

/** What an added line does to the lines around it, when it is more than one more line of text: each as the words that follow "line N of the variant". */
function structureProblems(lines: readonly string[], line: number, text: string): string[] {
  const found: string[] = [];
  const start = text.trim();
  if (headingLine(text) !== undefined) found.push(`is a heading: ${quote(start)}`);
  if (roleLabelLine(text) !== undefined) found.push(`starts with a role label: ${quote(start)}`);
  if (templateBraces(text)) found.push(`holds template braces: ${quote(start)}`);
  if (start.startsWith('```') || start.startsWith('~~~')) found.push(`starts a code fence: ${quote(start)}`);
  if (start.includes('<!--') || start.includes('-->')) found.push(`holds an HTML comment mark: ${quote(start)}`);
  if (HTML_TAG.test(outsideCode(text))) found.push(`holds an HTML tag: ${quote(start)}`);
  if (ruleLine(text)) found.push(`is a rule or a document marker: ${quote(start)}`);
  if (start.startsWith('>')) found.push(`is a quotation: ${quote(start)}`);
  if (indentedCode(lines, line)) found.push(`is an indented code block: ${quote(start)}`);
  return found;
}

/** `text` on one line within `MAX_QUOTE` characters, as JSON: a problem never carries a line break or a control character of the text it names. */
const quote = (text: string): string => JSON.stringify(oneLine(text, MAX_QUOTE));

const codePoints = (text: string): number => Array.from(text).length;

/** `text` with its line endings as line feeds: a `\r\n` is one line end, and any other `\r` stays, to be found as a control character. */
const normalise = (text: string): string => text.replace(/\r\n/g, '\n');

/** The lines of a normalised text. The line feed that ends the last line starts no further line, so that a text with and without it has the same lines. */
function linesOf(text: string): string[] {
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

/** How many lines at the top are the front matter: a first line `---` to the next line `---`, both included, or 0 when there is none. */
function frontLength(lines: readonly string[]): number {
  if (lines[0] !== '---') return 0;
  const end = lines.indexOf('---', 1);
  return end < 0 ? 0 : end + 1;
}

interface Comparison {
  current: string[];
  variant: string[];
  currentFront: number;
  variantFront: number;
  /** The lines of the current text, from 1, that the variant does not have in order. */
  missing: number[];
  /** The lines of the variant that the current text does not have, without the blank ones; from 1. */
  added: { line: number; text: string }[];
}

/**
 * The lines of the current text are matched to the lines of the variant from the top, each to the first one that is the same after the one before: the lines of the variant that are left
 * over are added, and a line of the current text with no match is missing or out of order. The front matter is not part of this: it is compared as a whole.
 */
function compare(current: string, variant: string): Comparison {
  const currentLines = linesOf(normalise(current));
  const variantLines = linesOf(normalise(variant));
  const currentFront = frontLength(currentLines);
  const variantFront = frontLength(variantLines);
  const currentBody = currentLines.slice(currentFront);
  const variantBody = variantLines.slice(variantFront);

  // The last place of each line in the variant, so that a line that is not there any more is found without a search.
  const last = new Map<string, number>();
  variantBody.forEach((line, index) => last.set(line, index));

  const matched = new Set<number>();
  const missing: number[] = [];
  let next = 0;
  currentBody.forEach((line, index) => {
    if ((last.get(line) ?? -1) < next) {
      missing.push(currentFront + index + 1);
      return;
    }
    let at = next;
    while (variantBody[at] !== line) at += 1;
    matched.add(at);
    next = at + 1;
  });

  const added = variantBody.flatMap((text, index) => (matched.has(index) || text.trim() === '' ? [] : [{ line: variantFront + index + 1, text }]));
  return { current: currentLines, variant: variantLines, currentFront, variantFront, missing, added };
}

/** The problem with the front matter of the variant, or `undefined` when it is the current one, byte for byte. */
function frontProblem(comparison: Comparison): string | undefined {
  const { current, variant, currentFront, variantFront } = comparison;
  if (currentFront === 0 && variantFront === 0) return undefined;
  if (variantFront === 0) return 'the variant has no front matter, and the current text has one';
  if (currentFront === 0) return 'the variant adds a front matter at line 1';
  let at = 0;
  while (at < currentFront && at < variantFront && current[at] === variant[at]) at += 1;
  if (at === currentFront && at === variantFront) return undefined;
  return `the front matter differs from the current one at line ${at + 1} of the variant: ${quote(variant[at] ?? '')}`;
}

/** The lines of `variant` that `current` does not have, without the blank ones: `line` is the number of the line in the variant, from 1, counting the front matter. */
export function addedLines(current: string, variant: string): { line: number; text: string }[] {
  return compare(current, variant).added;
}

/**
 * Why `variant` is not a valid change of the role text `current`, one line each; none when it is valid. A change is valid only when all of these hold:
 * its front matter (from a first line `---` to the next line `---`) is byte for byte the current one; every line of the current text is still there, unchanged and in the same order,
 * so that lines are only added (blank lines may be added too, and are not counted); at least one line is added; no added line holds a phrase of `relaxingPhrase`, reads as a
 * command (`commandLine`), holds an exception phrase (`EXCEPTION_PHRASES`) or a word that mixes Latin letters with Cyrillic or Greek ones (`mixedScriptWord`); no added line is a heading, a role label, a code
 * fence, an HTML comment mark, an HTML tag (outside a closed inline code span), a rule or document marker (a setext underline and a spaced rule included), a quotation or an indented code block, or holds template braces, so that it cannot change what the lines around it say; no added line is a
 * copy of a line of the current text (compared folded, list marker or not), which under another heading would say the opposite; no added line names `.sdlc` or says `experiment`; the variant holds no control character, other than a line feed, and no character that does not show;
 * and it is at most 15 % longer than the current text in code points. Line endings are compared as line feeds. Each problem names a line of the variant, or a line of the current text.
 * The phrase lists are a net, not a proof: they do not find every way to narrow a rule, and the owner's merge of the change is the control.
 */
export function variantProblems(current: string, variant: string): string[] {
  const problems: string[] = [];
  const comparison = compare(current, variant);

  comparison.variant.forEach((line, index) => {
    const found = INVISIBLE.exec(line);
    if (found !== null) {
      const point = found[0].codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0');
      problems.push(`line ${index + 1} of the variant has a control or invisible character (U+${point})`);
    }
  });

  const front = frontProblem(comparison);
  if (front !== undefined) problems.push(front);

  for (const line of comparison.missing) {
    const text = comparison.current[line - 1] ?? '';
    problems.push(`line ${line} of the current text is missing or out of order: ${quote(text)}`);
  }

  const copies = new Set(comparison.current.map(copyKey).filter(key => key !== ''));

  for (const { line, text } of comparison.added) {
    const say = (what: string): number => problems.push(`line ${line} of the variant ${what}`);
    const relaxing = relaxingPhrase(text);
    if (relaxing !== undefined) problems.push(`line ${line} of the variant contains the relaxing phrase ${quote(relaxing)}`);
    const command = commandLine(text);
    if (command !== undefined) problems.push(`line ${line} of the variant reads as a command: ${quote(command)}`);
    const exception = exceptionPhrase(text);
    if (exception !== undefined) problems.push(`line ${line} of the variant contains the exception phrase ${quote(exception)}`);
    const mixed = mixedScriptWord(text);
    if (mixed !== undefined) problems.push(`line ${line} of the variant has a word that mixes Latin letters with Cyrillic or Greek ones: ${quote(mixed)}`);
    for (const what of structureProblems(comparison.variant, line, text)) say(what);
    if (copies.has(copyKey(text))) say(`copies a line of the current text: ${quote(text.trim())}`);
    const folded = foldText(text);
    if (folded.includes('.sdlc')) say('names .sdlc, the directory of the kit');
    const word = EXPERIMENT_WORD.exec(folded)?.[0];
    if (word !== undefined) say(`holds the word ${quote(word)}`);
  }

  if (comparison.added.length === 0) problems.push('the variant adds no line');

  // Whole numbers: 15 % of 100 is 15 and not 14.999999999999998.
  const permille = Math.round(VARIANT_GROWTH * 1000);
  const before = codePoints(normalise(current));
  const after = codePoints(normalise(variant));
  if (after * 1000 > before * (1000 + permille)) {
    const allowed = Math.floor((before * (1000 + permille)) / 1000);
    problems.push(`the variant has ${after} characters; at most ${allowed} are allowed (${permille / 10} % more than the ${before} of the current text)`);
  }
  return problems;
}
