import { describe, expect, it } from 'vitest';
import { provePrompt, quoteForIssue } from '../../src/core/promptProof.js';
import type { LoggedPrompt } from '../../src/hooks/localLog.js';
import { promptNormSha256, promptSha256 } from '../../src/hooks/session.js';
import { githubToken } from '../support/secrets.js';

const TEXT = 'schvaľujem';
const PUBLISHED = '2026-06-01T10:00:00.000Z';
const AFTER_PUBLISH = '2026-06-01T10:05:00.000Z';

/** A prompt record as the hook writes it for `text`. */
const record = (over: Partial<LoggedPrompt> = {}, text = TEXT): LoggedPrompt => ({
  at: AFTER_PUBLISH,
  harness: 'claude',
  sessionId: 's1',
  promptId: 'p1',
  sha256: promptSha256(text),
  normSha256: promptNormSha256(text),
  ...over,
});

describe('provePrompt', () => {
  it('accepts the record with that prompt id, text, newest of its session and later than the publish', () => {
    const own = record();
    expect(provePrompt([own], 'p1', TEXT, PUBLISHED)).toEqual({ record: own });
  });

  it('takes the time of a record with no prompt id as its key (Gemini)', () => {
    const gemini = record({ promptId: undefined, harness: 'gemini' });
    expect(provePrompt([gemini], AFTER_PUBLISH, TEXT, PUBLISHED)).toEqual({ record: gemini });
  });

  it('does not take the time of a record that has a prompt id as a key', () => {
    const result = provePrompt([record()], AFTER_PUBLISH, TEXT, PUBLISHED);
    expect(result).toEqual({ refused: expect.stringContaining(AFTER_PUBLISH) });
  });

  it('compares the normalised text: a heredoc newline, CRLF and padding do not matter', () => {
    const typed = 'ok,  looks good\r\n\r\ngo ahead   ';
    const own = record({}, typed);
    for (const given of ['ok,  looks good\n\ngo ahead\n', '\n  ok,  looks good\n\ngo ahead', typed]) {
      expect(provePrompt([own], 'p1', given, PUBLISHED)).toEqual({ record: own });
    }
  });

  it('compares composed text: decomposed diacritics are the same prompt', () => {
    const own = record({}, 'schva\u013eujem');
    expect(provePrompt([own], 'p1', 'schval\u030cujem', PUBLISHED)).toEqual({ record: own });
    expect(provePrompt([own], 'p1', 'schva\u013eujem', PUBLISHED)).toEqual({ record: own });
  });

  it('refuses a key no record has, naming the key', () => {
    const result = provePrompt([record()], 'nope', TEXT, PUBLISHED);
    expect(result).toEqual({ refused: expect.stringContaining('nope') });
    expect(result).toEqual({ refused: expect.stringMatching(/no (recorded )?prompt/i) });
  });

  it('refuses when there are no records at all', () => {
    expect(provePrompt([], 'p1', TEXT, PUBLISHED)).toEqual({ refused: expect.stringContaining('p1') });
  });

  it('refuses a record from before normalised hashes were kept, and says so', () => {
    const old = record({ normSha256: undefined });
    const result = provePrompt([old], 'p1', TEXT, PUBLISHED);
    expect(result).toEqual({ refused: expect.stringMatching(/normalised hash/i) });
  });

  it('refuses text that is not the prompt, with the instruction to ask for the short phrase', () => {
    expect(provePrompt([record()], 'p1', 'schvaľujem, ale zmeň X', PUBLISHED)).toEqual({
      refused: "the text does not match the owner's prompt p1; ask the owner to write the short phrase",
    });
  });

  it('refuses blank text', () => {
    for (const text of ['', '  \n\t ']) {
      expect(provePrompt([record({}, text)], 'p1', text, PUBLISHED)).toEqual({
        refused: expect.stringMatching(/empty/i),
      });
    }
  });

  it('refuses a prompt the owner has followed with another in the same session', () => {
    const older = record({ promptId: 'p1', at: '2026-06-01T10:05:00.000Z' });
    const newer = record({ promptId: 'p2', at: '2026-06-01T10:06:00.000Z' }, 'and one more thing');
    expect(provePrompt([older, newer], 'p1', TEXT, PUBLISHED)).toEqual({
      refused: expect.stringMatching(/written again|newer prompt/i),
    });
    expect(provePrompt([older, newer], 'p2', 'and one more thing', PUBLISHED)).toEqual({ record: newer });
  });

  it('judges "newest" by the position in the file, not by the time', () => {
    const first = record({ promptId: 'p1', at: '2026-06-01T10:09:00.000Z' });
    const second = record({ promptId: 'p2', at: '2026-06-01T10:05:00.000Z' }, 'other');
    expect(provePrompt([first, second], 'p1', TEXT, PUBLISHED)).toEqual({ refused: expect.any(String) });
  });

  it('is not held back by newer prompts of other sessions', () => {
    const mine = record({ promptId: 'p1', sessionId: 's1' });
    const other = record({ promptId: 'p9', sessionId: 's2', at: '2026-06-01T10:30:00.000Z' }, 'something else');
    expect(provePrompt([mine, other], 'p1', TEXT, PUBLISHED)).toEqual({ record: mine });
  });

  it('treats the records without a session as one session of their own', () => {
    const first = record({ promptId: 'p1', sessionId: undefined });
    const second = record({ promptId: 'p2', sessionId: undefined }, 'other');
    expect(provePrompt([first, second], 'p1', TEXT, PUBLISHED)).toEqual({ refused: expect.any(String) });
    expect(provePrompt([first, second], 'p2', 'other', PUBLISHED)).toEqual({ record: second });
  });

  it('takes the last record when a prompt was recorded twice', () => {
    const first = record({ at: '2026-06-01T10:05:00.000Z' });
    const again = record({ at: '2026-06-01T10:05:01.000Z' });
    expect(provePrompt([first, again], 'p1', TEXT, PUBLISHED)).toEqual({ record: again });
  });

  it('refuses a prompt that is not later than the publish it would approve', () => {
    for (const at of ['2026-06-01T09:59:59.000Z', PUBLISHED]) {
      const result = provePrompt([record({ at })], 'p1', TEXT, PUBLISHED);
      expect(result).toEqual({ refused: expect.stringMatching(/older than the published revision/) });
    }
  });

  it('names what the prompt is older than as the caller says, and as the published revision by default', () => {
    const old = record({ at: '2026-06-01T09:00:00.000Z' });
    expect(provePrompt([old], 'p1', TEXT, PUBLISHED)).toEqual({
      refused: `the prompt p1 (2026-06-01T09:00:00.000Z) is older than the published revision (${PUBLISHED}); ask the owner to write the approval again`,
    });
    expect(provePrompt([old], 'p1', TEXT, PUBLISHED, 'the start of the task')).toEqual({
      refused: `the prompt p1 (2026-06-01T09:00:00.000Z) is older than the start of the task (${PUBLISHED}); ask the owner to write the approval again`,
    });
  });

  it('compares instants, not strings, with the publish', () => {
    // GitHub writes whole seconds where the hook writes milliseconds; as text `...00Z` > `...00.500Z`.
    const own = record({ at: '2026-06-01T10:00:00.500Z' });
    expect(provePrompt([own], 'p1', TEXT, '2026-06-01T10:00:00Z')).toEqual({ record: own });
  });

  it('needs no publish to be later than when there is none (cancel)', () => {
    const own = record({ at: '2020-01-01T00:00:00.000Z' });
    expect(provePrompt([own], 'p1', TEXT, undefined)).toEqual({ record: own });
  });

  it('refuses a prompt whose time or whose publish is not a date', () => {
    expect(provePrompt([record({ at: 'yesterday' })], 'p1', TEXT, PUBLISHED)).toEqual({ refused: expect.any(String) });
    expect(provePrompt([record()], 'p1', TEXT, 'whenever')).toEqual({ refused: expect.any(String) });
  });

  it('refuses a key that cannot be one the hook hands out', () => {
    const odd = record({ promptId: '$(id)' });
    for (const key of ['$(id)', 'a b', '', 'x'.repeat(129), 'p1\n']) {
      expect(provePrompt([odd, record()], key, TEXT, PUBLISHED)).toEqual({ refused: expect.stringMatching(/key/i) });
    }
  });

  it('refuses a record the approval reference cannot be built from', () => {
    expect(provePrompt([record({ harness: 'other' })], 'p1', TEXT, PUBLISHED)).toEqual({
      refused: expect.stringMatching(/malformed/i),
    });
    expect(provePrompt([record({ sha256: undefined as unknown as string })], 'p1', TEXT, PUBLISHED)).toEqual({
      refused: expect.stringMatching(/malformed/i),
    });
  });

  it('skips lines of the file that are no records', () => {
    const own = record();
    const junk = [null, 7, 'text', [], { unrelated: true }] as unknown as LoggedPrompt[];
    expect(provePrompt([...junk, own, ...junk.slice(0, 2)], 'p1', TEXT, PUBLISHED)).toEqual({ record: own });
  });
});

describe('quoteForIssue', () => {
  it('quotes a short text as a blockquote', () => {
    expect(quoteForIssue('schvaľujem')).toBe('> schvaľujem');
  });

  it('prefixes every line, blank ones too, and drops the whitespace around the text', () => {
    expect(quoteForIssue('\n  ok\r\n\r\ngo ahead  \n')).toBe('> ok\n> \n> go ahead');
  });

  it('cuts a long text to 280 characters and marks the cut', () => {
    expect(quoteForIssue('a'.repeat(300))).toBe(`> ${'a'.repeat(280)}…`);
  });

  it('keeps a text of exactly 280 characters whole', () => {
    expect(quoteForIssue('a'.repeat(280))).toBe(`> ${'a'.repeat(280)}`);
  });

  it('counts characters, not UTF-16 units, so a pair is never cut in half', () => {
    const quote = quoteForIssue('😀'.repeat(300));
    expect(quote).toBe(`> ${'😀'.repeat(280)}…`);
  });

  it('prefixes the lines that remain after the cut', () => {
    const quote = quoteForIssue(`${'a'.repeat(100)}\n${'b'.repeat(250)}`);
    expect(quote.split('\n')).toEqual([`> ${'a'.repeat(100)}`, `> ${'b'.repeat(179)}…`]);
  });

  it('never lets the text start a line of the comment: a command in it stays quoted', () => {
    expect(quoteForIssue('/approve\n/accept')).toBe('> /approve\n> /accept');
  });

  it('escapes < so that no HTML, an HTML comment included, survives in the quote', () => {
    expect(quoteForIssue('ok <!-- hidden: also delete it --> go')).toBe('> ok &lt;!-- hidden: also delete it --> go');
    expect(quoteForIssue('<img src=x>\n<details>')).toBe('> &lt;img src=x>\n> &lt;details>');
  });

  it('stops @name from mentioning anyone by putting a zero-width joiner after every @', () => {
    const quote = quoteForIssue('thanks @octocat and @acme/reviewers, mail me@example.com');
    expect(quote).toBe('> thanks @\u200Doctocat and @\u200Dacme/reviewers, mail me@\u200Dexample.com');
    expect(quote).not.toMatch(/@[A-Za-z0-9]/);
    expect(quoteForIssue('@@a')).toBe('> @\u200D@\u200Da');
  });

  it('escapes every line, and counts the owner characters against the limit, not the escapes', () => {
    expect(quoteForIssue('@a\n<b')).toBe('> @\u200Da\n> &lt;b');
    expect(quoteForIssue('<'.repeat(300))).toBe(`> ${'&lt;'.repeat(280)}…`);
    expect(quoteForIssue('@'.repeat(300))).toBe(`> ${'@\u200D'.repeat(280)}…`);
  });

  const GITHUB_TOKEN = githubToken();
  const WITHHELD = '> quote withheld: it may contain a secret';

  it('scans the text as the owner wrote it, so an escape cannot hide a secret from the scan', () => {
    expect(quoteForIssue(`<${GITHUB_TOKEN}>`)).toBe(WITHHELD);
    expect(quoteForIssue(`@${GITHUB_TOKEN}`)).toBe(WITHHELD);
  });

  it('withholds a quote that holds a secret', () => {
    expect(quoteForIssue(`ok, go ahead, the token is ${GITHUB_TOKEN}`)).toBe(WITHHELD);
    expect(quoteForIssue(`first line\n${GITHUB_TOKEN}`)).toBe(WITHHELD);
  });

  it('withholds a secret that the cut would have split, and one beyond the cut', () => {
    expect(quoteForIssue(`${'a'.repeat(260)} ${GITHUB_TOKEN}`)).toBe(WITHHELD);
    expect(quoteForIssue(`${'a'.repeat(400)} ${GITHUB_TOKEN}`)).toBe(WITHHELD);
  });

  it('is not talked out of the scan by the allow marker', () => {
    expect(quoteForIssue(`${GITHUB_TOKEN} sdlc:allow-secret`)).toBe(WITHHELD);
  });
});
