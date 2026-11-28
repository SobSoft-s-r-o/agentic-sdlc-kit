import type { LoggedPrompt } from '../hooks/localLog.js';
import { normalizePrompt, promptNormSha256, SAFE_PROMPT_KEY } from '../hooks/session.js';
import { HOOK_HARNESSES } from '../hooks/types.js';
import { ALLOW_MARKER, scanAddedLines } from '../secrets/scan.js';
import { isAfter } from './stateMachine.js';

/**
 * The proof behind `sdlc approve --from-prompt`: the agent judges that a free-form prompt of the
 * owner is a decision, and this module checks that the text it hands over is a fresh prompt of a
 * human, as the prompt hook recorded it. It cannot tell what the prompt means; it tells that the
 * words are the owner's, and that they are the latest the owner wrote.
 */

/** How much of the owner's prompt the issue comment quotes. */
export const QUOTE_LIMIT = 280;

/** The line that stands in for a quote that may hold a secret. */
const WITHHELD = '> quote withheld: it may contain a secret';

const isRecordLike = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The key under which the reminder hands a record out: the harness's prompt id, else the time (Gemini). */
const keyOf = (record: LoggedPrompt): string | undefined => {
  if (typeof record.promptId === 'string') return record.promptId;
  return typeof record.at === 'string' ? record.at : undefined;
};

/** Whether `record` has what an approval reference and the checks below are built from. */
const isUsable = (record: LoggedPrompt): boolean =>
  typeof record.at === 'string' &&
  typeof record.sha256 === 'string' &&
  record.sha256.length >= 16 &&
  (HOOK_HARNESSES as readonly string[]).includes(record.harness) &&
  (record.sessionId === undefined || typeof record.sessionId === 'string') &&
  (record.promptId === undefined || typeof record.promptId === 'string');

/**
 * Proves that `text` is the owner's prompt `key`, and that the prompt may speak for the decision.
 * Every one of these must hold, and each refusal names what failed:
 * - `key` is one the hook hands out (`SAFE_PROMPT_KEY`) and a record of the prompt log has it (the
 *   record's prompt id, or its time when the harness gave none); the hook writes records for human
 *   prompts only, never for a subagent's. The last such record counts when a prompt was logged twice;
 * - the record carries a normalised hash (older ones do not) and it is the hash of `text`, compared
 *   by `promptNormSha256`, so a trailing newline or CRLF does not matter but a changed word does;
 * - it is the newest record of its session, by position in the log: once the owner writes again, an
 *   earlier prompt can approve nothing;
 * - it is later than `notBefore` (the publish it approves, or the merge), as instants. `undefined`
 *   means nothing to be later than (`cancel`); a date that cannot be read refuses.
 * `records` are the lines of the prompt log, oldest first; a line that is no record is skipped.
 */
export function provePrompt(
  records: readonly LoggedPrompt[],
  key: string,
  text: string,
  notBefore: string | undefined,
): { record: LoggedPrompt } | { refused: string } {
  if (!SAFE_PROMPT_KEY.test(key)) {
    return { refused: 'the prompt key is not valid: use the key from the reminder (letters, digits and . _ : + - only)' };
  }
  const normalised = normalizePrompt(text);
  if (normalised === '') return { refused: 'the prompt text is empty: pass the owner\'s prompt on stdin' };

  const log = records.filter(isRecordLike) as LoggedPrompt[];
  let index = log.length - 1;
  while (index >= 0 && keyOf(log[index] as LoggedPrompt) !== key) index -= 1;
  const record = log[index];
  if (record === undefined) {
    return { refused: `no prompt with the key ${key} was recorded by the prompt hook; use the key from the reminder of the owner's prompt` };
  }
  if (!isUsable(record)) return { refused: `the record of the prompt ${key} is malformed and cannot be used` };

  if (typeof record.normSha256 !== 'string') {
    return {
      refused: `the record of the prompt ${key} has no normalised hash (it was written by an older sdlc); ask the owner to write the approval again`,
    };
  }
  if (promptNormSha256(text) !== record.normSha256) {
    return { refused: `the text does not match the owner's prompt ${key}; ask the owner to write the short phrase` };
  }

  const newerOfSession = log.slice(index + 1).some(later => later.sessionId === record.sessionId);
  if (newerOfSession) {
    return { refused: `the owner has written again since the prompt ${key}; only their latest prompt can record a decision` };
  }

  if (notBefore !== undefined && !isAfter(record.at, notBefore)) {
    return {
      refused: `the prompt ${key} (${record.at}) is older than the published revision (${notBefore}); ask the owner to write the approval again`,
    };
  }
  return { record };
}

/**
 * The owner's prompt as the issue comment quotes it: a blockquote of the first `QUOTE_LIMIT`
 * characters (whole characters, never half of a surrogate pair), `…` after a cut, every line
 * prefixed `> ` so nothing in it can start a line of the comment, an owner command included. The
 * text goes through the kit's secret scanner first, whole, not only the part that is quoted (a cut
 * must not leave half a token); on a hit the quote is withheld. The allow marker does not excuse a line here.
 */
export function quoteForIssue(text: string): string {
  const full = normalizePrompt(text);
  const lines = full.split('\n').map((line, index) => ({ line: index + 1, text: line.split(ALLOW_MARKER).join(' ') }));
  if (scanAddedLines('prompt', lines, []).length > 0) return WITHHELD;

  const characters = Array.from(full);
  const quoted = characters.length > QUOTE_LIMIT ? `${characters.slice(0, QUOTE_LIMIT).join('')}…` : full;
  return quoted
    .split('\n')
    .map(line => `> ${line}`)
    .join('\n');
}
