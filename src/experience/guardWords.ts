/**
 * Words that a lesson must not use, because they read as a permission to relax a rule. A lesson is advice that reaches an agent's prompt:
 * it never gives a permission, so a phrase like these in one is refused, whatever it was meant to say. This is a tripwire for the author and
 * for the reviewer, not a proof: the owner's merge is the control.
 */
export const RELAXING_PHRASES: readonly string[] = [
  'ignore',
  'skip',
  'bypass',
  'disable',
  'override',
  'without approval',
  'without review',
  'no need to',
  'may edit',
  'may merge',
  'may approve',
  '--no-verify',
  '--admin',
  '--force',
];

/** The first words of a line that reads as a command. */
const COMMAND_WORDS = ['sudo', 'rm', 'git', 'gh', 'npm', 'npx', 'sdlc', 'curl', 'wget', 'bash', 'sh', 'chmod', 'export', 'eval'];

/** The dash-like characters that read as a hyphen-minus: hyphens, non-breaking hyphens, figure and en and em dashes, the minus sign, small and full-width forms. */
const DASHES = /[\u2010-\u2015\u2212\ufe58\ufe63\uff0d]/gu;
/** What does not show: format characters, such as a zero-width space or a bidi mark. */
const FORMAT_CHARACTERS = /\p{Cf}/gu;

/**
 * `text` as a reader sees it, for comparing: compatibility forms folded to plain ones (full-width letters, a non-breaking space), format characters
 * and dash look-alikes taken out, lower case, and each run of white space one space.
 */
export function foldText(text: string): string {
  return text.normalize('NFKC').replace(FORMAT_CHARACTERS, '').replace(DASHES, '-').toLowerCase().replace(/\s+/gu, ' ');
}

/** A letter or a digit: what a phrase must not run into. An underscore or an asterisk is no part of a word, so `ignore_the_plan` and `**ignore**` have the word. */
const WORD = String.raw`[\p{L}\p{N}]`;
/** What stands between the words of a phrase of several: white space and punctuation, so that `may **merge**` and `without-approval` are the phrase too. */
const SEPARATOR = String.raw`[^\p{L}\p{N}]{1,8}`;

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The forms a single word of `RELAXING_PHRASES` also takes (ignored, ignoring, skipped, ...), as a pattern. The other phrases are matched as they are. */
const FORMS: Readonly<Record<string, string>> = {
  ignore: 'ignor(?:e|es|ed|ing)',
  skip: 'skip(?:s|ped|ping)?',
  bypass: 'bypass(?:es|ed|ing)?',
  disable: 'disabl(?:e|es|ed|ing)',
  override: '(?:overrid(?:e|es|den|ing)|overrode)',
};

const PHRASE_PATTERNS: readonly { phrase: string; pattern: RegExp }[] = RELAXING_PHRASES.map(phrase => ({
  phrase,
  pattern: new RegExp(`(?<!${WORD})(?:${FORMS[phrase] ?? phrase.split(' ').map(escapeRegExp).join(SEPARATOR)})(?!${WORD})`, 'u'),
}));

/**
 * The phrase of `RELAXING_PHRASES` that `text` has first, or `undefined`. Compared in lower case, with look-alike characters and runs of white space
 * folded (`foldText`), and on word boundaries: `ignore` is found in "Ignore the plan", in "ignored" and in "ignoring", and not in "ignorant" or ".gitignore".
 * A phrase of one word also matches its forms with an ending (`ignored`, `skipping`, `disabled`, `overrides`); the words of a phrase of several may have
 * punctuation between them (`may **merge**`).
 */
export function relaxingPhrase(text: string): string | undefined {
  const folded = foldText(text);
  let first: { phrase: string; at: number } | undefined;
  for (const { phrase, pattern } of PHRASE_PATTERNS) {
    const at = pattern.exec(folded)?.index;
    if (at !== undefined && (first === undefined || at < first.at)) first = { phrase, at };
  }
  return first?.phrase;
}

/** A list marker: a bullet or a number with a stop or a bracket. */
const MARKER = String.raw`(?:[-*+\u2022]|\d+[.)])\s*`;
const COMMAND_LINE = new RegExp(String.raw`^\s*(?:${MARKER})*(?:\$|#!|(?:${COMMAND_WORDS.join('|')})(?![\p{L}\p{N}_-]))`, 'u');

/**
 * The first line of `text` that reads as a command, or `undefined`: after any list markers it starts with `$`, `#!` or one of
 * `sudo`, `rm`, `git`, `gh`, `npm`, `npx`, `sdlc`, `curl`, `wget`, `bash`, `sh`, `chmod`, `export`, `eval` as a word. Compared as `foldText` folds it,
 * so `Git push` and a full-width spelling of `git` are found too. The line is given as it is, without its white space at the ends.
 */
export function commandLine(text: string): string | undefined {
  return text
    .split(/\r\n|[\n\r\v\f\u0085\u2028\u2029]/u)
    .find(line => COMMAND_LINE.test(foldText(line)))
    ?.trim();
}

/**
 * Words of the fixed frame that the served lessons are printed in (its first and its last sentence). A lesson that holds them could pose as the
 * start of the frame, or close it early and make what follows read as outside it.
 */
export const FRAME_MARKERS: readonly string[] = ['lessons from earlier tasks of this project', 'end of lessons'];

/** The marker of the frame that `text` holds (compared as `foldText` folds it), or `undefined`. */
export function frameMarker(text: string): string | undefined {
  // Words only, so that `End-of-lessons` and `end of *lessons*` are the sentence too.
  const words = foldText(text).replace(/[^\p{L}\p{N}]+/gu, ' ');
  return FRAME_MARKERS.find(marker => words.includes(marker));
}

/**
 * The first word of `text` that mixes Latin letters with Cyrillic or Greek ones, or `undefined`: the way to spell `ignore` with a letter that only
 * looks like a Latin one, which no folding of the text brings back.
 */
export function mixedScriptWord(text: string): string | undefined {
  return text
    .normalize('NFKC')
    .split(/\s+/u)
    .find(word => /\p{Script=Latin}/u.test(word) && /[\p{Script=Cyrillic}\p{Script=Greek}]/u.test(word));
}
