import { describe, expect, it } from 'vitest';
import {
  buildOrigin,
  buildResolution,
  buildReview,
  buildRuling,
  buildServed,
  dropRepeats,
  eventKey,
  finalReviewProblem,
  FINDING_CATEGORIES,
  LEDGER_VERSION,
  LedgerError,
  LIMITS,
  ledgerEvents,
  linkProblems,
  mergeRecords,
  oneLine,
  pathProblem,
  readRecord,
  recordId,
  repeatedCategories,
  type FindingRecord,
  type LedgerRecord,
  type NewFinding,
  type Severity,
  type Verdict,
} from '../../src/core/ledger.js';
import { isLessonId } from '../../src/experience/lessonFile.js';

type ReviewInput = Parameters<typeof buildReview>[0];

const base = { issue: 7, at: '2026-12-14T10:00:00.000Z', head: 'a'.repeat(40) };
const finding = (severity: Severity, title = 'Retry drops the key'): NewFinding => ({ severity, title, paths: ['src/a.ts'], category: 'concurrency' });

/** A problem that starts with the name of the field, as in `paths[0] must be ...`. */
const aboutField = (field: string) => expect.stringMatching(new RegExp(`^${field.replace(/[[\]]/g, '\\$&')} `));

/** The problem of a record that must have been refused. */
function problemOf(value: unknown): string {
  const result = readRecord(value);
  if (!('problem' in result)) throw new Error('expected the record to be refused');
  return result.problem;
}

describe('LEDGER_VERSION', () => {
  it('is 1', () => {
    expect(LEDGER_VERSION).toBe(1);
  });
});

describe('buildReview', () => {
  it('builds a review with counts and one finding record per finding', () => {
    const { review, findings } = buildReview({ ...base, kind: 'final', verdict: 'changes', findings: [finding('critical'), finding('minor', 'Typo')] });
    expect(review).toMatchObject({ v: 1, type: 'review', issue: 7, kind: 'final', verdict: 'changes', source: 'live', counts: { critical: 1, important: 0, minor: 1 } });
    expect(review.id).toMatch(/^rev-[0-9a-f]{12}$/);
    expect(findings.map(f => [f.review, f.severity, f.head])).toEqual([[review.id, 'critical', base.head], [review.id, 'minor', base.head]]);
  });

  it('gives each finding record the task, the time and the fields of its finding', () => {
    const { review, findings } = buildReview({ ...base, kind: 'final', verdict: 'changes', findings: [finding('important', 'Retry drops the key')] });
    expect(findings).toEqual([
      {
        v: 1,
        id: expect.stringMatching(/^fnd-[0-9a-f]{12}$/),
        type: 'finding',
        issue: 7,
        at: base.at,
        head: base.head,
        source: 'live',
        review: review.id,
        severity: 'important',
        title: 'Retry drops the key',
        paths: ['src/a.ts'],
        category: 'concurrency',
      },
    ]);
  });

  it('gives two findings with the same text two ids', () => {
    const { findings } = buildReview({ ...base, kind: 'final', verdict: 'changes', findings: [finding('important'), finding('important')] });
    expect(new Set(findings.map(f => f.id)).size).toBe(2);
  });

  it('is deterministic: the same input gives the same ids', () => {
    const input: ReviewInput = { ...base, kind: 'task', step: '2', verdict: 'changes', pr: 12, findings: [finding('important'), finding('minor', 'Typo')] };
    const first = buildReview(input);
    const second = buildReview({ ...input, findings: [finding('important'), finding('minor', 'Typo')] });
    expect(second).toEqual(first);
    expect(second.review.id).toBe(first.review.id);
    expect(second.findings.map(f => f.id)).toEqual(first.findings.map(f => f.id));
  });

  it('gives another review id when what the id hashes changes', () => {
    const ids = [
      buildReview({ ...base, kind: 'final', verdict: 'pass' }),
      buildReview({ ...base, at: '2026-12-14T10:00:01.000Z', kind: 'final', verdict: 'pass' }),
      buildReview({ ...base, issue: 8, kind: 'final', verdict: 'pass' }),
      buildReview({ ...base, kind: 'external', verdict: 'pass' }),
      buildReview({ ...base, head: 'b'.repeat(40), kind: 'final', verdict: 'pass' }),
      buildReview({ ...base, kind: 'final', verdict: 'pass', pr: 3 }),
      buildReview({ ...base, kind: 'task', step: '1', verdict: 'pass' }),
      buildReview({ ...base, kind: 'final', verdict: 'pass', findings: [finding('minor')] }),
    ].map(built => built.review.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('leaves counts out when no findings were given', () => {
    expect(buildReview({ ...base, kind: 'final', verdict: 'changes' }).review.counts).toBeUndefined();
  });

  it('writes counts of zero when an empty findings list was given', () => {
    const { review, findings } = buildReview({ ...base, kind: 'final', verdict: 'pass', findings: [] });
    expect(review.counts).toEqual({ critical: 0, important: 0, minor: 0 });
    expect(findings).toEqual([]);
  });

  it('allows changes without a findings list: the counts are then unknown', () => {
    const { review } = buildReview({ ...base, kind: 'external', verdict: 'changes' });
    expect(review.verdict).toBe('changes');
    expect(review.counts).toBeUndefined();
  });

  it('allows a pass with minor findings', () => {
    const { review } = buildReview({ ...base, kind: 'final', verdict: 'pass', findings: [finding('minor')] });
    expect(review.counts).toEqual({ critical: 0, important: 0, minor: 1 });
  });

  it('writes the step of a task review and the optional fields, and leaves out what was not given', () => {
    const { review } = buildReview({ ...base, kind: 'task', step: '3', verdict: 'pass', reviewer: 'sdlc-reviewer', model: 'standard', tokens: 1200, pr: 9 });
    expect(review).toMatchObject({ kind: 'task', step: '3', reviewer: 'sdlc-reviewer', model: 'standard', tokens: 1200, pr: 9 });
    const bare = buildReview({ issue: 7, at: base.at, kind: 'final', verdict: 'pass' }).review;
    expect(Object.keys(bare).sort()).toEqual(['at', 'id', 'issue', 'kind', 'source', 'type', 'v', 'verdict']);
  });

  it.each<[Partial<ReviewInput>, string]>([
    [{ kind: 'final', verdict: 'pass', findings: [finding('important')] }, 'a pass has no critical or important finding'],
    [{ kind: 'final', verdict: 'pass', findings: [finding('critical')] }, 'a pass has no critical or important finding'],
    [{ kind: 'final', verdict: 'changes', findings: [finding('minor')] }, 'changes needs a critical or important finding'],
    [{ kind: 'final', verdict: 'changes', findings: [] }, 'changes needs a critical or important finding'],
    [{ kind: 'task', verdict: 'pass' }, '--kind task needs --step'],
    [{ kind: 'task', verdict: 'pass', step: '  ' }, '--kind task needs --step'],
    [{ kind: 'final', verdict: 'pass', step: '3' }, '--step is for --kind task'],
    [{ kind: 'external', verdict: 'pass', step: '3' }, '--step is for --kind task'],
  ])('refuses %o', (input, message) => {
    const attempt = () => buildReview({ ...base, ...input } as ReviewInput);
    expect(attempt).toThrow(message);
    expect(attempt).toThrow(LedgerError);
  });

  it('refuses more than 50 findings', () => {
    const many = (count: number) => Array.from({ length: count }, (_, index) => finding('minor', `Typo ${index}`));
    expect(() => buildReview({ ...base, kind: 'final', verdict: 'pass', findings: many(51) })).toThrow('at most 50 findings');
    expect(buildReview({ ...base, kind: 'final', verdict: 'pass', findings: many(50) }).findings).toHaveLength(LIMITS.findings);
  });

  it.each<[string, Partial<ReviewInput>, string]>([
    ['an issue that is not a whole number above 0', { issue: 0 }, 'issue'],
    ['an issue that is not a whole number', { issue: 1.5 }, 'issue'],
    ['a time that is not a date', { at: 'yesterday' }, 'at'],
    ['a head that is not a full sha', { head: 'abc' }, 'head'],
    ['a head with capital letters', { head: 'A'.repeat(40) }, 'head'],
    ['a negative token count', { tokens: -1 }, 'tokens'],
    ['a pr number of 0', { pr: 0 }, 'pr'],
    ['a kind that does not exist', { kind: 'gate' as never }, 'kind'],
    ['a verdict that does not exist', { verdict: 'maybe' as never }, 'verdict'],
  ])('refuses %s, naming the field', (_what, change, word) => {
    const attempt = () => buildReview({ ...base, kind: 'final', verdict: 'pass', ...change } as ReviewInput);
    expect(attempt).toThrow(LedgerError);
    expect(attempt).toThrow(word);
  });

  it.each<[string, NewFinding, string]>([
    ['an empty title', { ...finding('minor'), title: ' \n ' }, 'title'],
    ['a severity that does not exist', { ...finding('minor'), severity: 'huge' as never }, 'severity'],
    ['more than 20 paths', { ...finding('minor'), paths: Array.from({ length: 21 }, (_, index) => `src/${index}.ts`) }, 'paths'],
    ['an empty path', { ...finding('minor'), paths: [''] }, 'paths[0]'],
    ['a path of 301 characters', { ...finding('minor'), paths: ['x'.repeat(301)] }, 'paths[0]'],
    ['a path with a line break', { ...finding('minor'), paths: ['src/a.ts\nsrc/b.ts'] }, 'paths[0]'],
  ])('refuses a finding with %s, naming the finding and the field', (_what, bad, word) => {
    const attempt = () => buildReview({ ...base, kind: 'final', verdict: 'pass', findings: [finding('minor'), bad] });
    expect(attempt).toThrow(LedgerError);
    expect(attempt).toThrow('finding 2');
    expect(attempt).toThrow(word);
  });

  it('accepts 20 paths of 300 characters', () => {
    const paths = Array.from({ length: LIMITS.paths }, (_, index) => `${index}`.padEnd(LIMITS.path, 'x'));
    const { findings } = buildReview({ ...base, kind: 'final', verdict: 'pass', findings: [{ severity: 'minor', title: 'Long paths', paths }] });
    expect(findings[0]!.paths).toEqual(paths);
  });

  it('puts free text on one line within its limit, and drops what is empty after that', () => {
    const { review, findings } = buildReview({
      ...base,
      kind: 'task',
      step: ` 3\n${'x'.repeat(60)}`,
      verdict: 'changes',
      reviewer: '  sdlc\treviewer\u0000 ',
      model: 'm'.repeat(250),
      findings: [{ severity: 'important', title: `Two\r\nlines\u0007 ${'y'.repeat(200)}`, paths: ['src/a.ts'] }],
    });
    expect(review.step).toHaveLength(LIMITS.step);
    expect(review.step!.startsWith('3 xxx')).toBe(true);
    expect(review.step!.endsWith('…')).toBe(true);
    expect(review.reviewer).toBe('sdlc reviewer');
    expect(review.model).toHaveLength(LIMITS.by);
    expect(findings[0]!.title).toHaveLength(LIMITS.title);
    expect(findings[0]!.title.startsWith('Two lines yyy')).toBe(true);
    expect(findings[0]!.title.endsWith('…')).toBe(true);
    expect(findings[0]).not.toHaveProperty('category');
  });

  it('does not flatten a category: it is an identifier, and one that is not is refused', () => {
    const attempt = () => buildReview({ ...base, kind: 'final', verdict: 'pass', findings: [{ severity: 'minor', title: 'Typo', paths: [], category: ' test-\ngap ' }] });
    expect(attempt).toThrow(LedgerError);
    expect(attempt).toThrow('finding 1: category must be');
  });

  it('writes records that readRecord accepts as they are', () => {
    const { review, findings } = buildReview({ ...base, kind: 'task', step: '1', verdict: 'changes', findings: [finding('important'), finding('minor', 'Typo')] });
    for (const record of [review, ...findings]) expect(readRecord(record)).toEqual({ record });
  });
});

describe('oneLine', () => {
  it('flattens control characters and caps the length', () => {
    expect(oneLine('  a\r\n\tb\u0000c  ', 160)).toBe('a b c');
    expect(oneLine('x'.repeat(200), 160)).toHaveLength(160);
    expect(oneLine('x'.repeat(200), 160).endsWith('…')).toBe(true);
  });

  it('turns Unicode line and paragraph separators into a space', () => {
    expect(oneLine('a\u2028b\u2029c\u0085d', 160)).toBe('a b c d');
  });

  it('keeps text that fits, also at exactly the limit', () => {
    expect(oneLine('x'.repeat(160), 160)).toBe('x'.repeat(160));
    expect(oneLine('x'.repeat(161), 160)).toBe(`${'x'.repeat(159)}…`);
    expect(oneLine('short', 160)).toBe('short');
  });

  it('gives an empty string for text of white space only', () => {
    expect(oneLine(' \n\t\u0000 ', 160)).toBe('');
  });

  it('counts characters, not UTF-16 units, and does not cut one in half', () => {
    const cut = oneLine('😀'.repeat(10), 5);
    expect(Array.from(cut)).toEqual([...'😀'.repeat(4), '…']);
  });
});

describe('recordId', () => {
  it.each([
    ['review', 'rev'],
    ['finding', 'fnd'],
    ['resolution', 'res'],
    ['ruling', 'rul'],
    ['origin', 'org'],
  ] as const)('starts the id of a %s with %s- and ends in 12 hex digits', (type, prefix) => {
    expect(recordId(type, [1, 'x'])).toMatch(new RegExp(`^${prefix}-[0-9a-f]{12}$`));
  });

  it('is the same for the same content and differs for other content or another type', () => {
    expect(recordId('ruling', { text: 'a' })).toBe(recordId('ruling', { text: 'a' }));
    expect(recordId('ruling', { text: 'a' })).not.toBe(recordId('ruling', { text: 'b' }));
    expect(recordId('ruling', 'a').slice(4)).toBe(recordId('origin', 'a').slice(4));
    expect(recordId('ruling', 'a')).not.toBe(recordId('origin', 'a'));
  });

  it('hashes the JSON of the content: sha256, first 12 digits', () => {
    // The first 12 hex digits of sha256 of the text `["x"]`; fixed so that a change of the hash or of the text it covers is noticed.
    expect(recordId('review', ['x'])).toBe('rev-cd65ea2c2ad9');
  });

  it('does not throw for content that has no JSON: it hashes `null`', () => {
    expect(recordId('origin', undefined)).toBe('org-74234e98afe7');
    expect(recordId('origin', null)).toBe('org-74234e98afe7');
  });
});

describe('readRecord', () => {
  it('reads back what buildReview wrote, and drops unknown fields', () => {
    const { review } = buildReview({ ...base, kind: 'final', verdict: 'pass' });
    expect(readRecord({ ...review, extra: 1 })).toEqual({ record: review });
    expect(readRecord({ ...review, extra: 1 })).not.toHaveProperty('record.extra');
  });

  it.each([
    [{ v: 2 }, 'v'], [{ type: 'gate' }, 'unknown record type "gate"'], [{ issue: 0 }, 'issue'], [{ at: 'yesterday' }, 'at'],
    [{ verdict: 'maybe' }, 'verdict'], [{ head: 'abc' }, 'head'], [{ id: 'x'.repeat(65) }, 'id'], [{ source: 'guess' }, 'source'],
  ])('names the problem of %o', (change, word) => {
    const { review } = buildReview({ ...base, kind: 'final', verdict: 'pass' });
    expect(readRecord({ ...review, ...change })).toEqual({ problem: expect.stringContaining(word) });
  });

  it.each([
    [{ kind: 'gate' }, 'kind'], [{ issue: 1.5 }, 'issue'], [{ issue: '7' }, 'issue'], [{ at: 5 }, 'at'], [{ head: null }, 'head'],
    [{ head: 'A'.repeat(40) }, 'head'], [{ type: 5 }, 'type'], [{ type: undefined }, 'type'], [{ v: '1' }, 'v'], [{ id: '' }, 'id'],
    [{ step: 3 }, 'step'], [{ step: 'x'.repeat(41) }, 'step'], [{ reviewer: 'x'.repeat(201) }, 'reviewer'], [{ model: 'a\nb' }, 'model'],
    [{ tokens: -1 }, 'tokens'], [{ tokens: 1.5 }, 'tokens'], [{ pr: 0 }, 'pr'], [{ pr: '3' }, 'pr'],
    [{ counts: 3 }, 'counts'], [{ counts: [] }, 'counts'], [{ counts: null }, 'counts'], [{ counts: { fatal: 1 } }, 'counts'],
    [{ counts: { minor: -1 } }, 'counts'], [{ counts: { minor: 1.5 } }, 'counts'], [{ counts: { minor: '1' } }, 'counts'],
  ])('names the problem of a review with %o', (change, word) => {
    const { review } = buildReview({ ...base, kind: 'task', step: '1', verdict: 'pass', pr: 4, tokens: 10 });
    expect(readRecord({ ...review, ...change })).toEqual({ problem: aboutField(word) });
  });

  describe('the id', () => {
    const { review } = buildReview({ ...base, kind: 'final', verdict: 'pass' });
    it.each(['r1', 'f1', 'rev-0123456789ab', 'a', '7', 'x'.repeat(64), 'a.b_c:d-e', 'A1'])('accepts %j', id => {
      expect(readRecord({ ...review, id })).toEqual({ record: { ...review, id } });
    });
    it.each(['', ' ', 'rev 1', 'rev-1\n', 'rev-\u0001', 'rev-\u007f', '-rev', '.rev', '_rev', ':rev', 'rev/1', 'rév', 'x'.repeat(65), 'rev-1\u2028'])('refuses %j', id => {
      expect(readRecord({ ...review, id })).toEqual({ problem: aboutField('id') });
    });
  });

  it('reads a finding with severity unrated, a resolution, a ruling and an origin', () => {
    const at = '2026-12-14T10:00:00.000Z';
    const head = 'c'.repeat(40);
    const finding: LedgerRecord = { v: 1, id: 'fnd-0123456789ab', type: 'finding', issue: 7, at, head, source: 'backfill', review: 'rev-0123456789ab', severity: 'unrated', title: 'Thread title', paths: ['src/a.ts', 'src/b.ts'], category: 'seam', url: 'https://github.com/o/r/pull/3#discussion_r1' };
    const resolution: LedgerRecord = { v: 1, id: 'res-0123456789ab', type: 'resolution', issue: 7, at, source: 'live', finding: 'fnd-0123456789ab', status: 'fixed', by: 'sdlc-developer' };
    const ruling: LedgerRecord = { v: 1, id: 'rul-0123456789ab', type: 'ruling', issue: 7, at, head, source: 'live', text: 'Keep the queue as it is.', costIfWrong: 'medium', decidedBy: 'owner', step: '4' };
    const origin: LedgerRecord = { v: 1, id: 'org-0123456789ab', type: 'origin', issue: 7, at, source: 'live', causedBy: 5 };
    for (const record of [finding, resolution, ruling, origin]) expect(readRecord(record)).toEqual({ record });
    expect(readRecord({ ...origin, causedBy: 'unknown' })).toEqual({ record: { ...origin, causedBy: 'unknown' } });
    expect(readRecord({ ...origin, causedBy: 'none' })).toEqual({ record: { ...origin, causedBy: 'none' } });
  });

  it('reads a record without its optional fields, and does not add them', () => {
    const at = '2026-12-14T10:00:00.000Z';
    const read = readRecord({ v: 1, id: 'r1', type: 'finding', issue: 7, at, source: 'live', review: 'r0', severity: 'minor', title: 'T', paths: [] });
    expect(read).toEqual({ record: { v: 1, id: 'r1', type: 'finding', issue: 7, at, source: 'live', review: 'r0', severity: 'minor', title: 'T', paths: [] } });
    expect(Object.keys((read as { record: object }).record)).not.toContain('head');
    expect(Object.keys((read as { record: object }).record)).not.toContain('category');
  });

  it('accepts counts with any subset of the keys, also unrated', () => {
    const { review } = buildReview({ ...base, kind: 'external', verdict: 'changes' });
    expect(readRecord({ ...review, counts: {} })).toEqual({ record: { ...review, counts: {} } });
    expect(readRecord({ ...review, counts: { unrated: 3 } })).toEqual({ record: { ...review, counts: { unrated: 3 } } });
    expect(readRecord({ ...review, counts: { critical: 1, important: 0, minor: 0, unrated: 2 } })).toEqual({ record: { ...review, counts: { critical: 1, important: 0, minor: 0, unrated: 2 } } });
  });

  it('drops unknown fields of every record type, also fields of another type', () => {
    const at = '2026-12-14T10:00:00.000Z';
    const records = [
      { v: 1, id: 'fnd-0123456789ab', type: 'finding', issue: 7, at, source: 'live', review: 'r1', severity: 'minor', title: 'T', paths: [] },
      { v: 1, id: 'res-0123456789ab', type: 'resolution', issue: 7, at, source: 'live', finding: 'f1', status: 'fixed' },
      { v: 1, id: 'rul-0123456789ab', type: 'ruling', issue: 7, at, source: 'live', text: 'T', costIfWrong: 'low', decidedBy: 'agent' },
      { v: 1, id: 'org-0123456789ab', type: 'origin', issue: 7, at, source: 'live', causedBy: 5 },
    ];
    for (const record of records) {
      const result = readRecord({ ...record, why: 'x', nested: { a: 1 }, verdict: 'pass', counts: { minor: 1 } });
      expect(result).toEqual({ record });
      expect(Object.keys((result as { record: object }).record).sort()).toEqual(Object.keys(record).sort());
    }
  });

  it('does not let a __proto__ key of parsed JSON into the record or the prototype', () => {
    const parsed: unknown = JSON.parse('{"v":1,"id":"org-0123456789ab","type":"origin","issue":7,"at":"2026-12-14T10:00:00.000Z","source":"live","causedBy":5,"__proto__":{"polluted":true}}');
    const result = readRecord(parsed) as { record: object };
    expect(result.record).not.toHaveProperty('polluted');
    expect(Object.getPrototypeOf(result.record)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('refuses text that is over its limit, with a control character or with a line break, and does not rewrite it', () => {
    const { review, findings } = buildReview({ ...base, kind: 'final', verdict: 'changes', findings: [finding('critical')] });
    const record = findings[0]!;
    expect(problemOf({ ...record, title: 'two\nlines' })).toContain('title');
    expect(problemOf({ ...record, title: 'tab\there' })).toContain('title');
    expect(problemOf({ ...record, title: 'nul\u0000' })).toContain('title');
    expect(problemOf({ ...record, title: 'sep\u2028arator' })).toContain('title');
    expect(problemOf({ ...record, title: 'x'.repeat(LIMITS.title + 1) })).toContain('title');
    expect(problemOf({ ...record, title: '' })).toContain('title');
    expect(readRecord({ ...record, title: 'x'.repeat(LIMITS.title) })).toHaveProperty('record.title', 'x'.repeat(LIMITS.title));
    expect(readRecord({ ...record, title: '  padded  ' })).toHaveProperty('record.title', '  padded  ');
    expect(problemOf({ ...record, category: 'a\nb' })).toContain('category');
    expect(problemOf({ ...record, category: 'x'.repeat(LIMITS.step + 1) })).toContain('category');
    expect(problemOf({ ...record, url: 'https://x/\n' })).toContain('url');
    expect(problemOf({ ...record, url: 'javascript:alert(1)' })).toContain('url');
    expect(problemOf({ ...record, url: `https://x/${'y'.repeat(LIMITS.text)}` })).toContain('url');
    expect(problemOf({ ...review, reviewer: 'bob\r\nalice' })).toContain('reviewer');
  });

  it.each([
    [{ review: 'not an id' }, 'review'], [{ review: undefined }, 'review'], [{ severity: 'huge' }, 'severity'], [{ title: 5 }, 'title'],
    [{ paths: 'src/a.ts' }, 'paths'], [{ paths: [5] }, 'paths[0]'], [{ paths: [''] }, 'paths[0]'], [{ paths: ['a', 'b\nc'] }, 'paths[1]'],
    [{ paths: ['x'.repeat(LIMITS.path + 1)] }, 'paths[0]'], [{ paths: Array.from({ length: LIMITS.paths + 1 }, () => 'a') }, 'paths'],
    [{ category: 5 }, 'category'], [{ url: 5 }, 'url'],
  ])('names the problem of a finding with %o', (change, word) => {
    const finding = buildReview({ ...base, kind: 'final', verdict: 'changes', findings: [{ severity: 'critical', title: 'T', paths: ['a'] }] }).findings[0]!;
    expect(readRecord({ ...finding, ...change })).toEqual({ problem: aboutField(word) });
  });

  it.each([
    [{ finding: 'a b' }, 'finding'], [{ finding: undefined }, 'finding'], [{ status: 'ignored' }, 'status'], [{ by: 5 }, 'by'], [{ by: 'x'.repeat(LIMITS.by + 1) }, 'by'],
  ])('names the problem of a resolution with %o', (change, word) => {
    const resolution = { v: 1, id: 'res-0123456789ab', type: 'resolution', issue: 7, at: base.at, source: 'live', finding: 'f1', status: 'fixed' };
    expect(readRecord({ ...resolution, ...change })).toEqual({ problem: aboutField(word) });
  });

  it.each([
    [{ text: '' }, 'text'], [{ text: 'a\nb' }, 'text'], [{ text: 'x'.repeat(LIMITS.text + 1) }, 'text'], [{ text: undefined }, 'text'],
    [{ costIfWrong: 'huge' }, 'costIfWrong'], [{ decidedBy: 'committee' }, 'decidedBy'], [{ step: 'x'.repeat(LIMITS.step + 1) }, 'step'],
  ])('names the problem of a ruling with %o', (change, word) => {
    const ruling = { v: 1, id: 'rul-0123456789ab', type: 'ruling', issue: 7, at: base.at, source: 'live', text: 'T', costIfWrong: 'low', decidedBy: 'agent' };
    expect(readRecord({ ...ruling, ...change })).toEqual({ problem: aboutField(word) });
  });

  it.each([[0], [-1], [1.5], ['5'], ['maybe'], [null], [undefined]])('names the problem of an origin with causedBy %j', causedBy => {
    const origin = { v: 1, id: 'org-0123456789ab', type: 'origin', issue: 7, at: base.at, source: 'live' };
    expect(readRecord({ ...origin, causedBy })).toEqual({ problem: aboutField('causedBy') });
  });

  it.each<[string, unknown, string]>([
    ['null', null, 'a record must be an object'], ['undefined', undefined, 'a record must be an object'], ['a string', 'a string', 'a record must be an object'],
    ['an empty string', '', 'a record must be an object'], ['a number', 7, 'a record must be an object'], ['NaN', Number.NaN, 'a record must be an object'],
    ['true', true, 'a record must be an object'], ['an empty array', [], 'a record must be an object'], ['an array of a record', [{ v: 1 }], 'a record must be an object'],
    ['a function', () => 1, 'a record must be an object'], ['a symbol', Symbol('x'), 'a record must be an object'], ['a bigint', 5n, 'a record must be an object'],
    ['an empty object', {}, 'v must be 1'], ['a date', new Date(), 'v must be 1'],
  ])('gives a problem, and does not throw, for %s', (_what, input, problem) => {
    expect(readRecord(input)).toEqual({ problem });
  });

  it('gives a problem, and does not throw, for a value whose fields throw when read', () => {
    const hostile = Object.defineProperty({}, 'v', { get: () => { throw new Error('boom'); } });
    expect(readRecord(hostile)).toEqual({ problem: 'the record could not be read' });
  });

  it('does not echo a long or multi-line value in the problem', () => {
    const problem = problemOf({ v: 1, type: `bad\n${'x'.repeat(500)}` });
    expect(problem).not.toMatch(/[\r\n]/);
    expect(problem.length).toBeLessThan(120);
    expect(problem).toContain('unknown record type');
  });
});

describe('mergeRecords', () => {
  const at = (time: string) => `2026-12-14T${time}.000Z`;
  const review = (id: string, time: string, verdict: Verdict = 'pass') => ({ ...buildReview({ ...base, at: at(time), kind: 'final', verdict, ...(verdict === 'changes' && { findings: [finding('critical')] }) }).review, id });

  it('merges by id, first wins, ordered by time then id', () => {
    const a = review('rev-a', '10:00:00', 'pass');
    const b = review('rev-b', '09:00:00');
    const aAgain = review('rev-a', '10:00:00', 'changes');
    expect(mergeRecords([a, b], [aAgain])).toEqual([b, a]);
    expect(mergeRecords([a, b], [aAgain])[1]).toMatchObject({ id: 'rev-a', verdict: 'pass' });
  });

  it('keeps the first of an id also across lists, and merges any number of lists', () => {
    const first = review('rev-a', '10:00:00', 'pass');
    const second = review('rev-a', '11:00:00', 'changes');
    const other = review('rev-c', '08:00:00');
    expect(mergeRecords([], [first], [second, other], [first])).toEqual([other, first]);
    expect(mergeRecords()).toEqual([]);
    expect(mergeRecords([])).toEqual([]);
  });

  it('orders records of the same time by id', () => {
    const [x, y, z] = [review('rev-z', '10:00:00'), review('rev-a', '10:00:00'), review('rev-m', '10:00:00')];
    expect(mergeRecords([x, y, z]).map(record => record.id)).toEqual(['rev-a', 'rev-m', 'rev-z']);
    expect(mergeRecords([z], [y, x]).map(record => record.id)).toEqual(['rev-a', 'rev-m', 'rev-z']);
  });

  it('orders by the instant, also when the times are written with another offset', () => {
    const early = { ...review('rev-b', '10:00:00'), at: '2026-12-14T12:00:00.000+03:00' };
    const late = { ...review('rev-a', '10:00:00'), at: '2026-12-14T10:00:00.000Z' };
    expect(mergeRecords([late, early]).map(record => record.id)).toEqual(['rev-b', 'rev-a']);
  });

  it('does not change its input', () => {
    const list = [review('rev-b', '11:00:00'), review('rev-a', '09:00:00')];
    const copy = [...list];
    mergeRecords(list);
    expect(list).toEqual(copy);
  });
});

describe('repeatedCategories', () => {
  it('names a category that an earlier review of the task already had, never "other"', () => {
    const first = buildReview({ ...base, kind: 'task', step: '1', verdict: 'changes', findings: [finding('important')] });
    const second = buildReview({ ...base, at: '2026-12-14T11:00:00.000Z', kind: 'final', verdict: 'changes', findings: [finding('critical'), { ...finding('important'), category: 'other' }] });
    expect(repeatedCategories([first.review, ...first.findings], second.findings)).toEqual(['concurrency']);
  });

  it('does not name "other" even when an earlier finding had it', () => {
    const first = buildReview({ ...base, kind: 'task', step: '1', verdict: 'changes', findings: [{ ...finding('important'), category: 'other' }] });
    const second = buildReview({ ...base, at: '2026-12-14T11:00:00.000Z', kind: 'final', verdict: 'changes', findings: [{ ...finding('important'), category: 'other' }] });
    expect(repeatedCategories(first.findings, second.findings)).toEqual([]);
  });

  it('names each category once, in the order of the added findings', () => {
    const first = buildReview({ ...base, kind: 'task', step: '1', verdict: 'changes', findings: [finding('important'), { ...finding('minor'), category: 'seam' }] });
    const second = buildReview({
      ...base,
      at: '2026-12-14T11:00:00.000Z',
      kind: 'final',
      verdict: 'changes',
      findings: [{ ...finding('important'), category: 'seam' }, finding('critical'), { ...finding('minor'), category: 'seam' }, { ...finding('minor'), category: 'identity' }, { severity: 'minor', title: 'No category', paths: [] }],
    });
    expect(repeatedCategories(first.findings, second.findings)).toEqual(['seam', 'concurrency']);
  });

  it('is empty when nothing came earlier or nothing is added, and ignores earlier records that are not findings', () => {
    const first = buildReview({ ...base, kind: 'task', step: '1', verdict: 'changes', findings: [finding('important')] });
    const second = buildReview({ ...base, at: '2026-12-14T11:00:00.000Z', kind: 'final', verdict: 'changes', findings: [finding('critical')] });
    expect(repeatedCategories([], second.findings)).toEqual([]);
    expect(repeatedCategories(first.findings, [])).toEqual([]);
    expect(repeatedCategories([first.review], second.findings)).toEqual([]);
  });

  it('ignores the findings of another task', () => {
    const elsewhere = buildReview({ ...base, issue: 8, kind: 'task', step: '1', verdict: 'changes', findings: [finding('important')] });
    const here = buildReview({ ...base, at: '2026-12-14T11:00:00.000Z', kind: 'final', verdict: 'changes', findings: [finding('critical')] });
    expect(repeatedCategories(elsewhere.findings, here.findings)).toEqual([]);
  });

  it('does not count an earlier finding without a category', () => {
    const first = buildReview({ ...base, kind: 'task', step: '1', verdict: 'changes', findings: [{ severity: 'important', title: 'T', paths: [] }] });
    const second = buildReview({ ...base, at: '2026-12-14T11:00:00.000Z', kind: 'final', verdict: 'changes', findings: [finding('critical')] });
    expect(repeatedCategories(first.findings, second.findings)).toEqual([]);
  });
});

describe('finalReviewProblem', () => {
  const H = 'a'.repeat(40), OTHER = 'b'.repeat(40);
  const final = (verdict: Verdict, at: string, head = H) => buildReview({ issue: 7, at, head, kind: 'final', verdict, ...(verdict === 'changes' && { findings: [finding('critical')] }) }).review;
  it('is none without a final review of this head', () => {
    expect(finalReviewProblem([final('pass', '2026-12-14T10:00:00.000Z', OTHER)], H)).toEqual({ reason: 'none' });
  });
  it('is none for no records at all', () => {
    expect(finalReviewProblem([], H)).toEqual({ reason: 'none' });
  });
  it('is changes when the newest final review of the head asked for changes', () => {
    const late = final('changes', '2026-12-14T12:00:00.000Z');
    expect(finalReviewProblem([final('pass', '2026-12-14T10:00:00.000Z'), late], H)).toEqual({ reason: 'changes', record: late.id });
  });
  it('is undefined when the newest final review of the head passed', () => {
    const early = final('changes', '2026-12-14T10:00:00.000Z');
    const late = final('pass', '2026-12-14T12:00:00.000Z');
    expect(finalReviewProblem([early, late], H)).toBeUndefined();
    expect(finalReviewProblem([late, early], H)).toBeUndefined();
  });
  it('ignores task and external reviews', () => {
    const task = buildReview({ issue: 7, at: '2026-12-14T10:00:00.000Z', head: H, kind: 'task', step: '1', verdict: 'pass' });
    const external = buildReview({ issue: 7, at: '2026-12-14T11:00:00.000Z', head: H, kind: 'external', verdict: 'pass' });
    expect(finalReviewProblem([task.review, external.review], H)).toEqual({ reason: 'none' });
    const changes = final('changes', '2026-12-14T09:00:00.000Z');
    expect(finalReviewProblem([changes, task.review, external.review], H)).toEqual({ reason: 'changes', record: changes.id });
  });
  it('ignores records that are not reviews, and a final review without a head', () => {
    const { review, findings } = buildReview({ issue: 7, at: '2026-12-14T10:00:00.000Z', head: H, kind: 'final', verdict: 'changes', findings: [finding('critical')] });
    const headless = buildReview({ issue: 7, at: '2026-12-14T11:00:00.000Z', kind: 'final', verdict: 'pass' }).review;
    expect(finalReviewProblem([...findings, headless], H)).toEqual({ reason: 'none' });
    expect(finalReviewProblem([...findings, headless, review], H)).toEqual({ reason: 'changes', record: review.id });
  });
  it('takes the newest by time, then by id, whatever the order of the records', () => {
    const at = '2026-12-14T10:00:00.000Z';
    const pass = { ...final('pass', at), id: 'rev-aaaaaaaaaaaa' };
    const changes = { ...final('changes', at), id: 'rev-bbbbbbbbbbbb' };
    expect(finalReviewProblem([pass, changes], H)).toEqual({ reason: 'changes', record: changes.id });
    expect(finalReviewProblem([changes, pass], H)).toEqual({ reason: 'changes', record: changes.id });
    const laterPass = { ...pass, id: 'rev-cccccccccccc' };
    expect(finalReviewProblem([changes, laterPass], H)).toBeUndefined();
    expect(finalReviewProblem([laterPass, changes], H)).toBeUndefined();
  });
});

// Fix round 1 of the task review (R1 to R5) and of the owner's code review (O1 to O4).

describe('the time of a record (R1)', () => {
  const { review } = buildReview({ ...base, kind: 'final', verdict: 'pass' });

  it.each([
    'yesterday 5', 'x 1', '1', '2026-12-14', '2026-12-14T10:00:00', '2026-12-14T10:00:00.000', '2026-02-31T00:00:00Z', '2026-02-29T00:00:00Z',
    '2026-13-01T00:00:00Z', '2026-00-10T00:00:00Z', '2026-12-00T00:00:00Z', '2026-12-14T24:00:00Z', '2026-12-14T10:60:00Z', '2026-12-14T10:00:60Z',
    '2026-12-14 10:00:00Z', '2026-12-14T10:00Z', '2026-12-14T10:00:00.Z', '2026-12-14T10:00:00.1234567890Z', '2026-12-14T10:00:00+0300',
    '2026-12-14T10:00:00+03', '2026-12-14T10:00:00+24:00', '2026-12-14T10:00:00+03:60', '2026-12-14t10:00:00z', ' 2026-12-14T10:00:00Z',
    '2026-12-14T10:00:00Z\n', '+002026-12-14T10:00:00Z', 'Mon, 14 Dec 2026 10:00:00 GMT',
  ])('refuses %j in the reader and the writer', at => {
    expect(readRecord({ ...review, at })).toEqual({ problem: aboutField('at') });
    const attempt = () => buildReview({ ...base, at, kind: 'final', verdict: 'pass' });
    expect(attempt).toThrow(LedgerError);
    expect(attempt).toThrow('at must be');
  });

  it.each([
    '2026-12-14T10:00:00Z', '2026-12-14T10:00:00.1Z', '2026-12-14T10:00:00.123456789Z', '2026-12-14T13:00:00+03:00', '2026-12-14T05:00:00-05:00',
    '2028-02-29T00:00:00Z', '2000-02-29T00:00:00Z', '2026-12-14T23:59:59.999+23:59', '0001-01-01T00:00:00Z',
  ])('accepts %j in the reader and the writer', at => {
    expect(readRecord({ ...review, at })).toEqual({ record: { ...review, at } });
    expect(buildReview({ ...base, at, kind: 'final', verdict: 'pass' }).review.at).toBe(at);
  });

  it('orders by the instant, also below a millisecond', () => {
    const early = { ...review, id: 'rev-b', at: '2026-12-14T10:00:00.0001Z' };
    const late = { ...review, id: 'rev-a', at: '2026-12-14T10:00:00.0002Z' };
    expect(mergeRecords([late, early]).map(record => record.id)).toEqual(['rev-b', 'rev-a']);
    const same = { ...review, id: 'rev-c', at: '2026-12-14T10:00:00.000100000Z' };
    expect(mergeRecords([same, late, early]).map(record => record.id)).toEqual(['rev-b', 'rev-c', 'rev-a']);
  });

  it('takes the newest final review by the instant, whatever the offset it is written with', () => {
    const H = base.head;
    const changes = buildReview({ ...base, at: '2026-12-14T10:00:00Z', kind: 'final', verdict: 'changes', findings: [finding('critical')] }).review;
    // 12:30 at +03:00 is 09:30 UTC: earlier than the changes, although its text sorts later.
    const pass = buildReview({ ...base, at: '2026-12-14T12:30:00+03:00', kind: 'final', verdict: 'pass' }).review;
    expect(finalReviewProblem([pass, changes], H)).toEqual({ reason: 'changes', record: changes.id });
    expect(finalReviewProblem([changes, pass], H)).toEqual({ reason: 'changes', record: changes.id });
  });

  it('puts a record whose time cannot be read first, so it is never the newest', () => {
    const odd = { ...review, id: 'rev-z', at: 'not a time' };
    const good = { ...review, id: 'rev-a' };
    expect(mergeRecords([good, odd]).map(record => record.id)).toEqual(['rev-z', 'rev-a']);
    expect(mergeRecords([odd, good]).map(record => record.id)).toEqual(['rev-z', 'rev-a']);
    expect(finalReviewProblem([{ ...odd, verdict: 'changes' }, good], base.head)).toBeUndefined();
  });
});

describe('pathProblem (R2)', () => {
  it.each([
    '/Users/me/a.ts', '/', '~/b.ts', '~', '~user/a.ts', '\\server\\share\\a.ts', 'C:/x.ts', 'C:\\x.ts', 'c:x.ts', 'https://example.com/a.ts', 'file:a.ts',
    '..', '../a.ts', 'src/../../a.ts', 'src/..',
  ])('refuses %j as not relative to the repository root', path => {
    expect(pathProblem(path)).toBe('must be relative to the repository root');
  });

  it.each([
    ['', 'must not be empty'], ['x'.repeat(LIMITS.path + 1), `must be at most ${LIMITS.path} characters`], ['src\\a.ts', 'must not contain a backslash'],
    ['src/a\u202eb.ts', 'must not contain control or invisible characters'], ['src/a\u200bb.ts', 'must not contain control or invisible characters'],
    ['src/a\nb.ts', 'must not contain control or invisible characters'], ['src/a\u0000', 'must not contain control or invisible characters'],
    ['src/\ud800.ts', 'must not contain control or invisible characters'], ['a\u2028b', 'must not contain control or invisible characters'],
  ])('refuses %j: %s', (path, problem) => {
    expect(pathProblem(path)).toBe(problem);
  });

  it.each(['src/a.ts', 'a', '.github/workflows/ci.yml', 'src/a:b.ts', 'docs/..x/a.md', '...', 'src/.../a', 'a b.ts', './a.ts', 'x'.repeat(LIMITS.path), 'docs/ré.md'])(
    'accepts %j',
    path => {
      expect(pathProblem(path)).toBeUndefined();
    },
  );

  it('is the rule of the reader', () => {
    const record = buildReview({ ...base, kind: 'final', verdict: 'changes', findings: [finding('critical')] }).findings[0]!;
    expect(readRecord({ ...record, paths: ['src/a.ts', '/Users/me/a.ts'] })).toEqual({ problem: 'paths[1] must be relative to the repository root' });
    expect(readRecord({ ...record, paths: ['~/b.ts'] })).toEqual({ problem: 'paths[0] must be relative to the repository root' });
    expect(readRecord({ ...record, paths: ['C:\\a.ts'] })).toEqual({ problem: 'paths[0] must be relative to the repository root' });
    expect(readRecord({ ...record, paths: ['src/../../a.ts'] })).toEqual({ problem: 'paths[0] must be relative to the repository root' });
    expect(readRecord({ ...record, paths: ['src\\a.ts'] })).toEqual({ problem: 'paths[0] must not contain a backslash' });
  });

  it('is the rule of the writer', () => {
    const attempt = (path: string) => () => buildReview({ ...base, kind: 'final', verdict: 'pass', findings: [{ ...finding('minor'), paths: ['src/a.ts', path] }] });
    expect(attempt('/Users/me/a.ts')).toThrow(new LedgerError('finding 1: paths[1] must be relative to the repository root'));
    expect(attempt('~/b.ts')).toThrow(new LedgerError('finding 1: paths[1] must be relative to the repository root'));
    expect(attempt('../a.ts')).toThrow(new LedgerError('finding 1: paths[1] must be relative to the repository root'));
  });
});

describe('invisible characters (R3)', () => {
  it('oneLine removes format characters and lone surrogates', () => {
    expect(oneLine('a\u202eb\u200bc', 160)).toBe('abc');
    expect(oneLine('a\u2066b\u2069\u200d\u00ad\ufeffc', 160)).toBe('abc');
    expect(oneLine('a\ud800b\udc00c', 160)).toBe('abc');
    expect(oneLine('😀 kept', 160)).toBe('😀 kept');
  });

  it('oneLine leaves no space at the ends or twice where an invisible character stood', () => {
    expect(oneLine('\u200b a \u200b b \u202e', 160)).toBe('a b');
  });

  it('the writer writes titles without them', () => {
    const { findings } = buildReview({ ...base, kind: 'final', verdict: 'changes', findings: [{ ...finding('critical'), title: 'Re\u202etry\u200b drops' }] });
    expect(findings[0]!.title).toBe('Retry drops');
  });

  it.each(['a\u202eb', 'a\u200bb', '\ufeffa', 'a\u2066b', 'a\ud800b', 'a\udc00'])('the reader refuses text with %j, naming the field', text => {
    const { review, findings } = buildReview({ ...base, kind: 'final', verdict: 'changes', reviewer: 'r', findings: [finding('critical')] });
    expect(readRecord({ ...findings[0]!, title: text })).toEqual({ problem: aboutField('title') });
    expect(readRecord({ ...review, reviewer: text })).toEqual({ problem: aboutField('reviewer') });
    const ruling = { v: 1, id: 'rul-0123456789ab', type: 'ruling', issue: 7, at: base.at, source: 'live', text, costIfWrong: 'low', decidedBy: 'agent' };
    expect(readRecord(ruling)).toEqual({ problem: aboutField('text') });
  });
});

describe('severity in the writer (R4)', () => {
  it.each(['unrated', 'huge', undefined])('refuses a finding with severity %j, naming the allowed values', severity => {
    const attempt = () => buildReview({ ...base, kind: 'final', verdict: 'pass', findings: [finding('minor'), { ...finding('minor'), severity: severity as never }] });
    expect(attempt).toThrow(new LedgerError('finding 2: severity must be one of critical, important, minor'));
  });
});

describe('categories (R5)', () => {
  it.each(['x'.repeat(41), 'Concurrency', 'test gap', 'test_gap', ' seam', 'seam ', '-seam', 'seam-', 'a--b', 'test-\ngap', '', ' \n ', 'é'])(
    'refuses %j in the writer and the reader, without cutting it',
    category => {
      const attempt = () => buildReview({ ...base, kind: 'final', verdict: 'pass', findings: [{ ...finding('minor'), category }] });
      expect(attempt).toThrow(LedgerError);
      expect(attempt).toThrow('finding 1: category must be');
      const record = buildReview({ ...base, kind: 'final', verdict: 'pass', findings: [finding('minor')] }).findings[0]!;
      expect(readRecord({ ...record, category })).toEqual({ problem: aboutField('category') });
    },
  );

  it.each([...FINDING_CATEGORIES, 'x'.repeat(40), 'a', 'abc-123', 'my-team-rule'])('accepts %j in the writer and the reader', category => {
    const { findings } = buildReview({ ...base, kind: 'final', verdict: 'pass', findings: [{ ...finding('minor'), category }] });
    expect(findings[0]!.category).toBe(category);
    expect(readRecord(findings[0]!)).toEqual({ record: findings[0] });
  });
});

describe('a reconstructed review is never a current one (O1)', () => {
  const H = base.head;
  const final = (verdict: Verdict, at: string) => buildReview({ ...base, at, kind: 'final', verdict, ...(verdict === 'changes' && { findings: [finding('critical')] }) }).review;

  it('does not count a backfilled pass', () => {
    const backfill = { ...final('pass', '2026-12-14T10:00:00.000Z'), source: 'backfill' as const };
    expect(finalReviewProblem([backfill], H)).toEqual({ reason: 'none' });
  });

  it('does not count a backfilled pass that is newer than live changes', () => {
    const changes = final('changes', '2026-12-14T10:00:00.000Z');
    const backfill = { ...final('pass', '2026-12-14T12:00:00.000Z'), source: 'backfill' as const };
    expect(finalReviewProblem([changes, backfill], H)).toEqual({ reason: 'changes', record: changes.id });
  });

  it('does not count backfilled changes that are newer than a live pass', () => {
    const pass = final('pass', '2026-12-14T10:00:00.000Z');
    const backfill = { ...final('changes', '2026-12-14T12:00:00.000Z'), source: 'backfill' as const };
    expect(finalReviewProblem([pass, backfill], H)).toBeUndefined();
  });
});

describe('verdict and counts (O2)', () => {
  const review = (verdict: Verdict) => buildReview({ ...base, kind: 'external', verdict }).review;

  it.each<[Verdict, object]>([
    ['pass', { critical: 1 }], ['pass', { important: 2, minor: 0 }], ['pass', { critical: 0, important: 1, minor: 3, unrated: 1 }],
    ['changes', { critical: 0, important: 0 }], ['changes', { critical: 0, important: 0, minor: 3 }], ['changes', { critical: 0, important: 0, unrated: 0 }],
  ])('the reader refuses %s with counts %o, naming verdict', (verdict, counts) => {
    expect(readRecord({ ...review(verdict), counts })).toEqual({ problem: aboutField('verdict') });
  });

  it.each<[Verdict, object]>([
    ['pass', {}], ['pass', { critical: 0, important: 0, minor: 2 }], ['pass', { minor: 2, unrated: 4 }],
    ['changes', {}], ['changes', { critical: 0 }], ['changes', { important: 0, minor: 1 }], ['changes', { critical: 0, important: 0, unrated: 1 }],
    ['changes', { critical: 1, important: 0 }], ['changes', { unrated: 3 }],
  ])('the reader accepts %s with counts %o: absent or partial counts are unknown', (verdict, counts) => {
    expect(readRecord({ ...review(verdict), counts })).toEqual({ record: { ...review(verdict), counts } });
  });

  it('the writer refuses the same with the same rule', () => {
    expect(() => buildReview({ ...base, kind: 'final', verdict: 'pass', findings: [finding('important')] })).toThrow(/^verdict /);
    expect(() => buildReview({ ...base, kind: 'final', verdict: 'changes', findings: [] })).toThrow(/^verdict /);
  });
});

describe('the review id (O3)', () => {
  const input: ReviewInput = { ...base, kind: 'final', verdict: 'changes', reviewer: 'sdlc-final-reviewer', model: 'deep', findings: [finding('critical')] };

  it('differs for another reviewer', () => {
    const first = buildReview(input);
    const second = buildReview({ ...input, reviewer: 'external-bot' });
    expect(second.review.id).not.toBe(first.review.id);
    expect(second.findings[0]!.id).not.toBe(first.findings[0]!.id);
    expect(mergeRecords([first.review, ...first.findings], [second.review, ...second.findings])).toHaveLength(4);
  });

  it('differs for another model', () => {
    expect(buildReview({ ...input, model: 'standard' }).review.id).not.toBe(buildReview(input).review.id);
  });

  it('differs for another token count, and between a review with a token count and one without', () => {
    expect(buildReview({ ...input, tokens: 1200 }).review.id).not.toBe(buildReview({ ...input, tokens: 1300 }).review.id);
    expect(buildReview({ ...input, tokens: 0 }).review.id).not.toBe(buildReview(input).review.id);
  });

  it('differs between a review with a reviewer and one without', () => {
    const { reviewer: _reviewer, model: _model, ...bare } = input;
    expect(buildReview(bare).review.id).not.toBe(buildReview({ ...bare, reviewer: 'r' }).review.id);
    expect(buildReview(bare).review.id).not.toBe(buildReview({ ...bare, model: 'm' }).review.id);
  });
});

describe('forbidden values and data links (O4)', () => {
  const origin = { v: 1, id: 'org-0123456789ab', type: 'origin', issue: 7, at: base.at, source: 'live' };

  it('refuses an origin whose cause is the task itself', () => {
    expect(readRecord({ ...origin, causedBy: 7 })).toEqual({ problem: 'causedBy cannot be the task itself' });
    expect(readRecord({ ...origin, causedBy: 6 })).toEqual({ record: { ...origin, causedBy: 6 } });
  });

  describe('linkProblems', () => {
    const built = buildReview({ ...base, kind: 'final', verdict: 'changes', findings: [finding('critical'), finding('minor', 'Typo')] });
    const resolution = (id: string, finding: string, issue = 7): LedgerRecord => ({ v: 1, id, type: 'resolution', issue, at: base.at, source: 'live', finding, status: 'fixed' });

    it('finds nothing in what buildReview builds', () => {
      expect(linkProblems([built.review, ...built.findings])).toEqual([]);
      expect(linkProblems(built.findings, [built.review])).toEqual([]);
    });

    it('accepts a resolution of a finding the ledger already has', () => {
      expect(linkProblems([resolution('res-1', built.findings[1]!.id)], [built.review, ...built.findings])).toEqual([]);
    });

    it('names a finding whose review is missing, of another issue, or not a review', () => {
      const [first, second] = built.findings as [LedgerRecord & { type: 'finding' }, LedgerRecord & { type: 'finding' }];
      const orphan = { ...first, id: 'fnd-orphan', review: 'rev-missing' };
      const elsewhere = { ...second, id: 'fnd-elsewhere', issue: 8 };
      const onFinding = { ...first, id: 'fnd-on-finding', review: second.id };
      expect(linkProblems([built.review, orphan, elsewhere, onFinding], built.findings)).toEqual([
        { id: 'fnd-orphan', problem: 'review "rev-missing" is not a review of #7' },
        { id: 'fnd-elsewhere', problem: `review "${built.review.id}" is not a review of #8` },
        { id: 'fnd-on-finding', problem: `review "${second.id}" is not a review of #7` },
      ]);
    });

    it('names a resolution whose finding is missing, of another issue, or not a finding', () => {
      const records = [resolution('res-1', 'fnd-missing'), resolution('res-2', built.findings[0]!.id, 8), resolution('res-3', built.review.id), resolution('res-4', built.findings[0]!.id)];
      expect(linkProblems(records, [built.review, ...built.findings])).toEqual([
        { id: 'res-1', problem: 'finding "fnd-missing" is not a finding of #7' },
        { id: 'res-2', problem: `finding "${built.findings[0]!.id}" is not a finding of #8` },
        { id: 'res-3', problem: `finding "${built.review.id}" is not a finding of #7` },
      ]);
    });

    it('takes the links among the new records themselves, in any order, and ignores other record types', () => {
      const ruling: LedgerRecord = { v: 1, id: 'rul-1', type: 'ruling', issue: 7, at: base.at, source: 'live', text: 'T', costIfWrong: 'low', decidedBy: 'agent' };
      const org: LedgerRecord = { v: 1, id: 'org-1', type: 'origin', issue: 7, at: base.at, source: 'live', causedBy: 'none' };
      expect(linkProblems([resolution('res-1', built.findings[0]!.id), ...built.findings, built.review, ruling, org])).toEqual([]);
      expect(linkProblems([])).toEqual([]);
    });
  });
});

describe('repeats, sources and the builders (#59)', () => {
  const f1: NewFinding = { severity: 'important', title: 'Lost update when two writers flush', paths: ['src/a.ts'], category: 'concurrency' };
  const f2: NewFinding = { severity: 'important', title: 'Empty input is not refused', paths: ['src/a.ts'], category: 'boundary' };
  const at = (time: string) => `2026-12-14T${time}.000Z`;
  const head = 'a'.repeat(40);
  const reviewInput: ReviewInput = { issue: 7, at: at('10:00:00'), head, kind: 'task', verdict: 'changes', step: 's1', findings: [f1] };
  const a = buildReview(reviewInput);
  const b = buildReview({ ...reviewInput, at: at('10:05:00') });
  const c = buildReview({ ...reviewInput, at: at('10:05:00'), findings: [f2] });
  const keyOf = (built: { review: LedgerRecord; findings: FindingRecord[] }) => eventKey(built.review, built.findings);

  describe('eventKey', () => {
    it('gives the same key to one review recorded at two times, and another key when a finding differs', () => {
      expect(a.review.id).not.toBe(b.review.id);
      expect(eventKey(a.review, a.findings)).toBe(eventKey(b.review, b.findings));
      expect(eventKey(a.review, a.findings)).not.toBe(eventKey(c.review, c.findings));
    });

    it('is a digest: one line of hex digits', () => {
      expect(keyOf(a)).toMatch(/^[0-9a-f]{64}$/);
    });

    it('does not cover the ids of the findings', () => {
      expect(a.findings[0]!.id).not.toBe(b.findings[0]!.id);
      expect(eventKey(a.review, a.findings)).toBe(eventKey(a.review, [{ ...a.findings[0]!, id: 'fnd-other' }]));
    });

    it('does not depend on the order of the findings', () => {
      const one = buildReview({ ...reviewInput, findings: [f1, f2] });
      const other = buildReview({ ...reviewInput, findings: [f2, f1] });
      expect(one.findings.map(found => found.title)).not.toEqual(other.findings.map(found => found.title));
      expect(keyOf(one)).toBe(keyOf(other));
      expect(eventKey(one.review, [...one.findings].reverse())).toBe(keyOf(one));
    });

    it('does not depend on the order of findings that share a title', () => {
      const x: NewFinding = { ...f1, severity: 'critical' };
      const y: NewFinding = { ...f1, severity: 'minor' };
      expect(keyOf(buildReview({ ...reviewInput, findings: [x, y] }))).toBe(keyOf(buildReview({ ...reviewInput, findings: [y, x] })));
    });

    it('covers a finding that is there twice', () => {
      expect(keyOf(buildReview({ ...reviewInput, findings: [f1, f1] }))).not.toBe(keyOf(a));
    });

    it.each<[string, Partial<NewFinding>]>([
      ['severity', { severity: 'critical' }],
      ['title', { title: 'Another title' }],
      ['paths', { paths: ['src/b.ts'] }],
      ['more paths', { paths: ['src/a.ts', 'src/b.ts'] }],
      ['category', { category: 'seam' }],
      ['no category', { category: undefined }],
    ])('covers the %s of a finding', (_what, change) => {
      expect(keyOf(buildReview({ ...reviewInput, findings: [{ ...f1, ...change }] }))).not.toBe(keyOf(a));
    });

    it.each<[string, Partial<ReviewInput>]>([
      ['issue', { issue: 8 }],
      ['head', { head: 'b'.repeat(40) }],
      ['no head', { head: undefined }],
      ['step', { step: 's2' }],
      ['kind', { kind: 'final', step: undefined }],
      ['verdict', { verdict: 'pass', findings: [{ ...f1, severity: 'minor' }] }],
      ['pr', { pr: 3 }],
      ['reviewer', { reviewer: 'sdlc-reviewer' }],
      ['model', { model: 'standard' }],
      ['tokens', { tokens: 100 }],
      ['source', { source: 'backfill' }],
    ])('covers the %s of a review', (_what, change) => {
      expect(keyOf(buildReview({ ...reviewInput, ...change }))).not.toBe(keyOf(a));
    });

    it('does not cover the time or the id of any record', () => {
      const ruling = buildRuling({ issue: 7, at: at('10:00:00'), text: 'Keep the queue.', costIfWrong: 'low', decidedBy: 'agent' });
      expect(eventKey({ ...ruling, id: 'rul-other', at: at('23:59:59') })).toBe(eventKey(ruling));
      expect(eventKey({ ...a.review, id: 'rev-other', at: at('23:59:59') }, a.findings)).toBe(keyOf(a));
    });

    it('does not depend on the order of the keys of a record', () => {
      const reordered = Object.fromEntries(Object.entries(a.review).reverse()) as LedgerRecord;
      expect(Object.keys(reordered)).not.toEqual(Object.keys(a.review));
      expect(eventKey(reordered, a.findings)).toBe(keyOf(a));
    });

    it('ignores the findings it is given for a record that is no review', () => {
      const origin = buildOrigin({ issue: 7, at: at('10:00:00'), causedBy: 5 });
      expect(eventKey(origin, a.findings)).toBe(eventKey(origin));
    });

    it('differs between a review without findings and a record of another type', () => {
      const bare = buildReview({ ...reviewInput, findings: undefined, verdict: 'pass' });
      expect(eventKey(bare.review)).toBe(eventKey(bare.review, []));
      expect(eventKey(bare.review)).not.toBe(eventKey(buildOrigin({ issue: 7, at: at('10:00:00'), causedBy: 5 })));
    });
  });

  describe('dropRepeats', () => {
    it('drops the later copy of a review with its findings and keeps a resolution', () => {
      const resolution = buildResolution({ issue: 7, at: at('11:00:00'), finding: b.findings[0]!.id, status: 'fixed' });
      const { records, repeats } = dropRepeats([a.review, ...a.findings, b.review, ...b.findings, resolution]);
      expect(repeats).toBe(1);
      expect(records.filter(r => r.type === 'review')).toHaveLength(1);
      expect(records.filter(r => r.type === 'finding')).toHaveLength(a.findings.length);
      expect(records.find(r => r.type === 'resolution')).toMatchObject({ finding: a.findings[0]!.id });
    });

    it('keeps the earliest copy, whatever the order of the input', () => {
      const all = [b.review, ...b.findings, a.review, ...a.findings];
      expect(dropRepeats(all).records).toEqual([a.review, ...a.findings]);
      const reversed = dropRepeats([...all].reverse()).records;
      expect(reversed).toHaveLength(2);
      expect(reversed).toEqual(expect.arrayContaining([a.review, ...a.findings]));
    });

    it('keeps the copy with the smaller id when two have the same time', () => {
      const twin = { ...a.review, id: 'rev-000000000000' };
      expect(dropRepeats([a.review, twin])).toEqual({ records: [twin], repeats: 1, aliases: new Map([[a.review.id, twin.id]]) });
      expect(dropRepeats([twin, a.review])).toEqual({ records: [twin], repeats: 1, aliases: new Map([[a.review.id, twin.id]]) });
    });

    it('keeps the input order of what it keeps', () => {
      const ruling = buildRuling({ issue: 7, at: at('09:00:00'), text: 'Keep the queue.', costIfWrong: 'low', decidedBy: 'agent' });
      const input = [ruling, a.review, ...a.findings, b.review, ...b.findings];
      expect(dropRepeats(input).records).toEqual([ruling, a.review, ...a.findings]);
    });

    it('does not change its input', () => {
      const resolution = buildResolution({ issue: 7, at: at('11:00:00'), finding: b.findings[0]!.id, status: 'fixed' });
      const input = [a.review, ...a.findings, b.review, ...b.findings, resolution];
      const before = structuredClone(input);
      dropRepeats(input);
      expect(input).toEqual(before);
    });

    it('collapses a ruling and an origin recorded twice, and counts each', () => {
      const ruling = (time: string) => buildRuling({ issue: 7, at: at(time), text: 'Keep the queue.', costIfWrong: 'low', decidedBy: 'agent', step: '3' });
      const origin = (time: string) => buildOrigin({ issue: 7, at: at(time), causedBy: 5, reason: 'The retry came in with #5.' });
      const { records, repeats } = dropRepeats([ruling('10:00:00'), origin('10:00:00'), ruling('10:30:00'), origin('10:30:00')]);
      expect(records).toEqual([ruling('10:00:00'), origin('10:00:00')]);
      expect(repeats).toBe(2);
    });

    it('collapses a review without findings recorded twice', () => {
      const bare = (time: string) => buildReview({ issue: 7, at: at(time), head, kind: 'final', verdict: 'pass' });
      expect(dropRepeats([bare('10:00:00').review, bare('10:01:00').review])).toEqual({
        records: [bare('10:00:00').review],
        repeats: 1,
        aliases: new Map([[bare('10:01:00').review.id, bare('10:00:00').review.id]]),
      });
    });

    it('does not collapse reviews of different head commits, nor a live review and a backfilled one', () => {
      const other = buildReview({ ...reviewInput, at: at('10:05:00'), head: 'b'.repeat(40) });
      const backfilled = buildReview({ ...reviewInput, at: at('10:05:00'), source: 'backfill' });
      const input = [a.review, ...a.findings, other.review, ...other.findings, backfilled.review, ...backfilled.findings];
      expect(dropRepeats(input)).toEqual({ records: input, repeats: 0, aliases: new Map() });
    });

    it('does not collapse two origins or two rulings that differ', () => {
      const origins = [buildOrigin({ issue: 7, at: at('10:00:00'), causedBy: 5 }), buildOrigin({ issue: 7, at: at('10:00:00'), causedBy: 6 }), buildOrigin({ issue: 7, at: at('10:00:00'), causedBy: 'none' }), buildOrigin({ issue: 8, at: at('10:00:00'), causedBy: 5 })];
      expect(dropRepeats(origins)).toEqual({ records: origins, repeats: 0, aliases: new Map() });
    });

    it('re-points a resolution to the kept finding with the same content, also among findings that share a title', () => {
      const twin: NewFinding = { ...f1 };
      const first = buildReview({ ...reviewInput, findings: [f1, twin, f2] });
      const second = buildReview({ ...reviewInput, at: at('10:05:00'), findings: [f1, twin, f2] });
      const resolutions = second.findings.map((found, index) => buildResolution({ issue: 7, at: at(`11:0${index}:00`), finding: found.id, status: 'fixed' }));
      const { records, repeats } = dropRepeats([first.review, ...first.findings, second.review, ...second.findings, ...resolutions]);
      expect(repeats).toBe(1);
      const pointed = records.filter((r): r is Extract<LedgerRecord, { type: 'resolution' }> => r.type === 'resolution').map(r => r.finding);
      // Each of the three resolutions points at a different finding of the kept review ...
      expect([...pointed].sort()).toEqual(first.findings.map(found => found.id).sort());
      // ... and the one finding with its own content is found again by that content.
      const [secondF2Index, firstF2] = [second.findings.findIndex(found => found.title === f2.title), first.findings.find(found => found.title === f2.title)!];
      expect(pointed[secondF2Index]).toBe(firstF2.id);
    });

    it('collapses two resolutions that are the same once they point at the same finding', () => {
      const one = buildResolution({ issue: 7, at: at('11:00:00'), finding: a.findings[0]!.id, status: 'fixed', by: 'sdlc-developer' });
      const two = buildResolution({ issue: 7, at: at('12:00:00'), finding: b.findings[0]!.id, status: 'fixed', by: 'sdlc-developer' });
      const { records, repeats } = dropRepeats([a.review, ...a.findings, b.review, ...b.findings, one, two]);
      expect(repeats).toBe(2);
      expect(records.filter(r => r.type === 'resolution')).toEqual([one]);
    });

    it('keeps resolutions with another status, another author or another finding', () => {
      const resolutions = [
        buildResolution({ issue: 7, at: at('11:00:00'), finding: a.findings[0]!.id, status: 'rejected' }),
        buildResolution({ issue: 7, at: at('11:01:00'), finding: a.findings[0]!.id, status: 'fixed' }),
        buildResolution({ issue: 7, at: at('11:02:00'), finding: a.findings[0]!.id, status: 'fixed', by: 'someone' }),
      ];
      expect(dropRepeats([a.review, ...a.findings, ...resolutions])).toEqual({ records: [a.review, ...a.findings, ...resolutions], repeats: 0, aliases: new Map() });
    });

    it('leaves a resolution of a finding that is not a copy as it is, also when its finding is not in the list', () => {
      const resolution = buildResolution({ issue: 7, at: at('11:00:00'), finding: 'fnd-elsewhere', status: 'accepted' });
      expect(dropRepeats([a.review, ...a.findings, b.review, ...b.findings, resolution]).records.at(-1)).toBe(resolution);
    });

    it('keeps a finding whose review is not in the list, once', () => {
      const orphan = a.findings[0]!;
      const sameLater = { ...orphan, id: 'fnd-later', at: at('10:09:00') };
      expect(dropRepeats([orphan, sameLater])).toEqual({ records: [orphan], repeats: 1, aliases: new Map([[sameLater.id, orphan.id]]) });
      expect(dropRepeats([orphan, b.findings[0]!])).toEqual({ records: [orphan, b.findings[0]!], repeats: 0, aliases: new Map() });
    });

    it('is empty for nothing', () => {
      expect(dropRepeats([])).toEqual({ records: [], repeats: 0, aliases: new Map() });
    });

    it('works on what mergeRecords gives', () => {
      const merged = mergeRecords([b.review, ...b.findings], [a.review, ...a.findings, a.review]);
      expect(merged).toHaveLength(4);
      const result = dropRepeats(merged);
      expect(result.repeats).toBe(1);
      expect(result.records).toEqual(merged.filter(record => record.id === a.review.id || record.id === a.findings[0]!.id));
    });

    describe('aliases', () => {
      it('gives the dropped review and each dropped finding the id of the kept one that stands for it', () => {
        const first = buildReview({ ...reviewInput, findings: [f1, f2] });
        const second = buildReview({ ...reviewInput, at: at('10:05:00'), findings: [f2, f1] });
        const { aliases, repeats } = dropRepeats([first.review, ...first.findings, second.review, ...second.findings]);
        expect(repeats).toBe(1);
        const keptWith = (title: string) => first.findings.find(found => found.title === title)!.id;
        expect(aliases).toEqual(new Map([[second.review.id, first.review.id], ...second.findings.map((found): [string, string] => [found.id, keptWith(found.title)])]));
        expect(aliases.size).toBe(3);
      });

      it('has the same aliases whatever the order of the input', () => {
        const all = [a.review, ...a.findings, b.review, ...b.findings];
        const expected = new Map([[b.review.id, a.review.id], [b.findings[0]!.id, a.findings[0]!.id]]);
        expect(dropRepeats(all).aliases).toEqual(expected);
        expect(dropRepeats([...all].reverse()).aliases).toEqual(expected);
      });

      it('pairs findings that share their content as the resolutions are re-pointed', () => {
        const twin: NewFinding = { ...f1 };
        const first = buildReview({ ...reviewInput, findings: [f1, twin, f2] });
        const second = buildReview({ ...reviewInput, at: at('10:05:00'), findings: [f1, twin, f2] });
        const resolutions = second.findings.map((found, index) => buildResolution({ issue: 7, at: at(`11:0${index}:00`), finding: found.id, status: 'fixed' }));
        const { records, aliases } = dropRepeats([first.review, ...first.findings, second.review, ...second.findings, ...resolutions]);
        const pointed = records.filter((r): r is Extract<LedgerRecord, { type: 'resolution' }> => r.type === 'resolution').map(r => r.finding);
        // The id of a dropped finding leads to the finding its resolution was re-pointed to, the three of them to three different ones.
        expect(second.findings.map(found => aliases.get(found.id))).toEqual(pointed);
        expect(new Set(pointed).size).toBe(3);
        expect(pointed.every(id => first.findings.some(found => found.id === id))).toBe(true);
      });

      it('has none when nothing is dropped', () => {
        const other = buildReview({ ...reviewInput, at: at('10:05:00'), head: 'b'.repeat(40) });
        expect(dropRepeats([a.review, ...a.findings, other.review, ...other.findings]).aliases).toEqual(new Map());
        expect(dropRepeats([]).aliases.size).toBe(0);
      });

      it('never names a record that is itself dropped: with three copies of one event both dropped ones lead to the kept one', () => {
        const third = buildReview({ ...reviewInput, at: at('10:09:00') });
        const { aliases, records } = dropRepeats([third.review, ...third.findings, b.review, ...b.findings, a.review, ...a.findings]);
        expect(records.map(record => record.id)).toEqual([a.review.id, a.findings[0]!.id]);
        expect(aliases).toEqual(new Map([[b.review.id, a.review.id], [third.review.id, a.review.id], [b.findings[0]!.id, a.findings[0]!.id], [third.findings[0]!.id, a.findings[0]!.id]]));
        const kept = new Set(records.map(record => record.id));
        for (const [dropped, standsFor] of aliases) {
          expect(kept.has(dropped)).toBe(false);
          expect(kept.has(standsFor)).toBe(true);
        }
      });

      it('gives a dropped finding without its review the id of the one that stays, and none to a resolution or another record', () => {
        const orphan = a.findings[0]!;
        const sameLater = { ...orphan, id: 'fnd-later', at: at('10:09:00') };
        const resolution = buildResolution({ issue: 7, at: at('11:00:00'), finding: orphan.id, status: 'fixed' });
        const ruling = (time: string) => buildRuling({ issue: 7, at: at(time), text: 'Keep the queue.', costIfWrong: 'low', decidedBy: 'agent' });
        const { aliases } = dropRepeats([orphan, sameLater, resolution, resolution, ruling('10:00:00'), ruling('10:30:00')]);
        expect(aliases).toEqual(new Map([[sameLater.id, orphan.id]]));
      });
    });
  });

  describe('ledgerEvents', () => {
    it('groups a review with its findings, and gives every other record its own event', () => {
      const ruling = buildRuling({ issue: 7, at: at('09:00:00'), text: 'Keep the queue.', costIfWrong: 'low', decidedBy: 'agent' });
      const events = ledgerEvents([a.findings[0]!, ruling, a.review, b.review]);
      expect(events.map(event => event.records)).toEqual([[ruling], [a.review, a.findings[0]!], [b.review]]);
      expect(events.map(event => event.key)).toEqual([eventKey(ruling), keyOf(a), eventKey(b.review)]);
    });

    it('gives a finding without its review an event of its own', () => {
      expect(ledgerEvents([c.findings[0]!])).toEqual([{ key: eventKey(c.findings[0]!), records: [c.findings[0]!] }]);
    });

    it('gives the same key to the same event recorded at two times', () => {
      expect(ledgerEvents([a.review, ...a.findings])[0]!.key).toBe(ledgerEvents([b.review, ...b.findings])[0]!.key);
    });

    it('is empty for nothing', () => {
      expect(ledgerEvents([])).toEqual([]);
    });
  });

  describe('the source of a record', () => {
    it('is live unless it is given, on the review and on its findings', () => {
      const built = buildReview({ ...reviewInput, findings: [f1, f2] });
      expect([built.review, ...built.findings].map(record => record.source)).toEqual(['live', 'live', 'live']);
      expect(buildReview({ ...reviewInput, findings: [f1, f2], source: 'live' })).toEqual(built);
    });

    it('is backfill on the review and on its findings when it is given', () => {
      const built = buildReview({ ...reviewInput, findings: [f1, f2], source: 'backfill' });
      expect([built.review, ...built.findings].map(record => record.source)).toEqual(['backfill', 'backfill', 'backfill']);
      expect(built.findings.map(found => found.review)).toEqual([built.review.id, built.review.id]);
    });

    it('gives a backfilled review and a live one with the same content different ids and different keys', () => {
      const live = buildReview(reviewInput);
      const backfilled = buildReview({ ...reviewInput, source: 'backfill' });
      expect(backfilled.review.id).not.toBe(live.review.id);
      expect(backfilled.findings[0]!.id).not.toBe(live.findings[0]!.id);
      expect(keyOf(backfilled)).not.toBe(keyOf(live));
      expect(mergeRecords([live.review, ...live.findings], [backfilled.review, ...backfilled.findings])).toHaveLength(4);
    });

    it('is refused when it is neither live nor backfill', () => {
      expect(() => buildReview({ ...reviewInput, source: 'guess' } as unknown as ReviewInput)).toThrow(LedgerError);
      expect(() => buildReview({ ...reviewInput, source: 'guess' } as unknown as ReviewInput)).toThrow(/source/);
    });
  });

  describe('the reason of an origin', () => {
    const origin = { v: 1, id: 'org-0123456789ab', type: 'origin', issue: 7, at: at('10:00:00'), source: 'live', causedBy: 5 };

    it('is read back as it is', () => {
      const withReason = { ...origin, reason: 'The retry came in with #5.' };
      expect(readRecord(withReason)).toEqual({ record: withReason });
      expect(readRecord({ ...origin, reason: 'x'.repeat(LIMITS.reason) })).toHaveProperty('record.reason', 'x'.repeat(LIMITS.reason));
    });

    it('is not added to an origin that has none', () => {
      expect(Object.keys((readRecord(origin) as { record: object }).record)).not.toContain('reason');
    });

    it.each([
      ['one that is too long', 'x'.repeat(LIMITS.reason + 1)],
      ['one with a line break', 'two\nlines'],
      ['one with a control character', 'bell\u0007'],
      ['one with an invisible character', 'zero​width'],
      ['one that is no string', 5],
    ])('refuses %s, like other text', (_what, reason) => {
      expect(readRecord({ ...origin, reason })).toEqual({ problem: aboutField('reason') });
    });
  });

  describe('buildResolution', () => {
    const input = { issue: 7, at: at('11:00:00'), finding: 'fnd-0123456789ab', status: 'fixed' } as const;

    it('builds a resolution that readRecord accepts as it is', () => {
      const resolution = buildResolution({ ...input, by: 'sdlc-developer' });
      expect(resolution).toEqual({ v: 1, id: expect.stringMatching(/^res-[0-9a-f]{12}$/), type: 'resolution', issue: 7, at: input.at, source: 'live', finding: input.finding, status: 'fixed', by: 'sdlc-developer' });
      expect(readRecord(resolution)).toEqual({ record: resolution });
    });

    it('leaves out the author when it was not given or nothing is left of it', () => {
      expect(Object.keys(buildResolution(input))).not.toContain('by');
      expect(Object.keys(buildResolution({ ...input, by: ' \n ' }))).not.toContain('by');
    });

    it('puts the author on one line within its limit', () => {
      expect(buildResolution({ ...input, by: 'two\nlines' }).by).toBe('two lines');
      expect(buildResolution({ ...input, by: 'x'.repeat(LIMITS.by + 50) }).by).toHaveLength(LIMITS.by);
    });

    it('is deterministic, and has another id for another status, finding, time, author or source', () => {
      const ids = [
        buildResolution(input), buildResolution({ ...input, status: 'rejected' }), buildResolution({ ...input, finding: 'fnd-ba9876543210' }), buildResolution({ ...input, at: at('11:00:01') }),
        buildResolution({ ...input, by: 'someone' }), buildResolution({ ...input, source: 'backfill' }), buildResolution({ ...input, issue: 8 }),
      ].map(resolution => resolution.id);
      expect(new Set(ids).size).toBe(ids.length);
      expect(buildResolution(input)).toEqual(buildResolution({ ...input }));
    });

    it('takes the source', () => {
      expect(buildResolution({ ...input, source: 'backfill' }).source).toBe('backfill');
    });

    it.each<[string, Record<string, unknown>]>([
      ['a finding that is no id', { finding: 'not an id' }],
      ['no finding', { finding: undefined }],
      ['a status that is none', { status: 'ignored' }],
      ['a time that is none', { at: 'yesterday' }],
      ['no task', { issue: 0 }],
      ['a source that is none', { source: 'guess' }],
    ])('refuses %s with a LedgerError', (_what, change) => {
      const attempt = () => buildResolution({ ...input, ...change } as unknown as Parameters<typeof buildResolution>[0]);
      expect(attempt).toThrow(LedgerError);
    });
  });

  describe('buildRuling', () => {
    const input = { issue: 7, at: at('11:00:00'), text: 'Keep the queue as it is.', costIfWrong: 'medium', decidedBy: 'owner' } as const;

    it('builds a ruling that readRecord accepts as it is', () => {
      const ruling = buildRuling({ ...input, step: '4' });
      expect(ruling).toEqual({ v: 1, id: expect.stringMatching(/^rul-[0-9a-f]{12}$/), type: 'ruling', issue: 7, at: input.at, source: 'live', text: input.text, costIfWrong: 'medium', decidedBy: 'owner', step: '4' });
      expect(readRecord(ruling)).toEqual({ record: ruling });
    });

    it('leaves out the step when it was not given or nothing is left of it', () => {
      expect(Object.keys(buildRuling(input))).not.toContain('step');
      expect(Object.keys(buildRuling({ ...input, step: '  ' }))).not.toContain('step');
    });

    it('puts the text and the step on one line within their limits', () => {
      expect(buildRuling({ ...input, text: 'two\nlines​ here' }).text).toBe('two lines here');
      const long = buildRuling({ ...input, text: 'x'.repeat(LIMITS.text + 50), step: 'y'.repeat(LIMITS.step + 5) });
      expect(Array.from(long.text)).toHaveLength(LIMITS.text);
      expect(long.text.endsWith('…')).toBe(true);
      expect(Array.from(long.step!)).toHaveLength(LIMITS.step);
    });

    it('is deterministic, and has another id for another text, cost, decider, step, time or source', () => {
      const ids = [
        buildRuling(input), buildRuling({ ...input, text: 'Another.' }), buildRuling({ ...input, costIfWrong: 'high' }), buildRuling({ ...input, decidedBy: 'agent' }),
        buildRuling({ ...input, step: '1' }), buildRuling({ ...input, at: at('11:00:01') }), buildRuling({ ...input, source: 'backfill' }),
      ].map(ruling => ruling.id);
      expect(new Set(ids).size).toBe(ids.length);
      expect(buildRuling(input)).toEqual(buildRuling({ ...input }));
    });

    it.each<[string, Record<string, unknown>]>([
      ['an empty text', { text: '' }],
      ['a text of white space', { text: ' \n\t ' }],
      ['no text', { text: undefined }],
      ['a cost that is none', { costIfWrong: 'huge' }],
      ['a decider that is none', { decidedBy: 'committee' }],
      ['a time that is none', { at: '2026-12-14' }],
      ['a source that is none', { source: 'guess' }],
    ])('refuses %s with a LedgerError', (_what, change) => {
      expect(() => buildRuling({ ...input, ...change } as unknown as Parameters<typeof buildRuling>[0])).toThrow(LedgerError);
    });
  });

  describe('buildOrigin', () => {
    const input = { issue: 7, at: at('11:00:00'), causedBy: 5 } as const;

    it.each([[5], ['unknown'], ['none']] as const)('builds an origin with causedBy %j that readRecord accepts as it is', causedBy => {
      const origin = buildOrigin({ ...input, causedBy });
      expect(origin).toEqual({ v: 1, id: expect.stringMatching(/^org-[0-9a-f]{12}$/), type: 'origin', issue: 7, at: input.at, source: 'live', causedBy });
      expect(readRecord(origin)).toEqual({ record: origin });
    });

    it('writes the reason on one line within its limit, and leaves it out when there is none', () => {
      expect(buildOrigin({ ...input, reason: 'It came\nwith #5.' }).reason).toBe('It came with #5.');
      expect(Array.from(buildOrigin({ ...input, reason: 'x'.repeat(LIMITS.reason + 10) }).reason!)).toHaveLength(LIMITS.reason);
      expect(Object.keys(buildOrigin(input))).not.toContain('reason');
      expect(Object.keys(buildOrigin({ ...input, reason: '  ' }))).not.toContain('reason');
      const withReason = buildOrigin({ ...input, reason: 'It came with #5.' });
      expect(readRecord(withReason)).toEqual({ record: withReason });
    });

    it('is deterministic, and has another id for another cause, reason, time, task or source', () => {
      const ids = [
        buildOrigin(input), buildOrigin({ ...input, causedBy: 6 }), buildOrigin({ ...input, causedBy: 'none' }), buildOrigin({ ...input, reason: 'Because.' }),
        buildOrigin({ ...input, at: at('11:00:01') }), buildOrigin({ ...input, issue: 8 }), buildOrigin({ ...input, source: 'backfill' }),
      ].map(origin => origin.id);
      expect(new Set(ids).size).toBe(ids.length);
      expect(buildOrigin(input)).toEqual(buildOrigin({ ...input }));
    });

    it.each<[string, Record<string, unknown>]>([
      ['a cause that is the task itself', { causedBy: 7 }],
      ['a cause that is none', { causedBy: 'maybe' }],
      ['a cause below 1', { causedBy: 0 }],
      ['no cause', { causedBy: undefined }],
      ['a time that is none', { at: 'yesterday' }],
      ['a source that is none', { source: 'guess' }],
    ])('refuses %s with a LedgerError', (_what, change) => {
      expect(() => buildOrigin({ ...input, ...change } as unknown as Parameters<typeof buildOrigin>[0])).toThrow(LedgerError);
    });
  });
});

describe('the served record (#63)', () => {
  const at = (time: string) => `2026-12-14T${time}.000Z`;
  const digest = 'ab'.repeat(32);
  const input = { issue: 7, at: at('11:00:00'), role: 'developer', lessons: ['two-writers-one-file', 'retry-needs-a-key'], digest };

  it('is built as a record that readRecord accepts as it is, with the id prefix srv and the source live', () => {
    const served = buildServed(input);
    expect(served).toEqual({ v: 1, id: expect.stringMatching(/^srv-[0-9a-f]{12}$/), type: 'served', issue: 7, at: input.at, source: 'live', role: 'developer', lessons: ['two-writers-one-file', 'retry-needs-a-key'], digest });
    expect(readRecord(served)).toEqual({ record: served });
    expect(Object.keys(served)).not.toContain('head');
  });

  it('reads a record of 1 to 5 lessons, in the order they were served', () => {
    for (const count of [1, 2, 3, 4, 5]) {
      const lessons = Array.from({ length: count }, (_, index) => `lesson-${count - index}`);
      const served = buildServed({ ...input, lessons });
      expect(readRecord(served)).toEqual({ record: served });
      expect((served as { lessons: string[] }).lessons).toEqual(lessons);
    }
  });

  it('writes the record the reader reads from a line, with the keys in any order', () => {
    const served = buildServed(input);
    const shuffled = Object.fromEntries(Object.entries(JSON.parse(JSON.stringify(served))).reverse());
    expect(readRecord(shuffled)).toEqual({ record: served });
  });

  it.each<[string, Record<string, unknown>, RegExp]>([
    ['six lesson ids', { lessons: ['a-1', 'b-2', 'c-3', 'd-4', 'e-5', 'f-6'] }, /^lessons /],
    ['no lesson id', { lessons: [] }, /^lessons /],
    ['lessons that is no list', { lessons: 'two-writers-one-file' }, /^lessons /],
    ['a lesson id that is no string', { lessons: ['two-writers-one-file', 7] }, /^lessons\[1\] /],
    ['a lesson id with an upper-case letter', { lessons: ['Two-writers'] }, /^lessons\[0\] /],
    ['a lesson id that is a path', { lessons: ['../../etc/passwd'] }, /^lessons\[0\] /],
    ['a lesson id of two characters', { lessons: ['ab'] }, /^lessons\[0\] /],
    ['a lesson id that starts with a dash', { lessons: ['-option'] }, /^lessons\[0\] /],
    ['an empty lesson id', { lessons: [''] }, /^lessons\[0\] /],
    ['a digest of 63 digits', { digest: 'a'.repeat(63) }, /^digest /],
    ['a digest of 65 digits', { digest: 'a'.repeat(65) }, /^digest /],
    ['a digest in capitals', { digest: 'AB'.repeat(32) }, /^digest /],
    ['a digest that is not hex', { digest: 'xy'.repeat(32) }, /^digest /],
    ['a digest that is no string', { digest: 12 }, /^digest /],
    ['no digest', { digest: undefined }, /^digest /],
    ['a role with a space', { role: 'final reviewer' }, /^role /],
    ['a role in capitals', { role: 'Developer' }, /^role /],
    ['a role of one letter', { role: 'd' }, /^role /],
    ['a role of 41 letters', { role: 'd'.repeat(41) }, /^role /],
    ['a role that starts with a dash', { role: '-developer' }, /^role /],
    ['a role with a line break', { role: 'developer\nreviewer' }, /^role /],
    ['no role', { role: undefined }, /^role /],
  ])('refuses %s', (_what, change, problem) => {
    const record = { ...buildServed(input), ...change };
    expect(problemOf(record)).toMatch(problem);
    expect(() => buildServed({ ...input, ...change } as unknown as Parameters<typeof buildServed>[0])).toThrow(LedgerError);
  });

  it('takes a lesson id as isLessonId of the lesson files does, so that no id of a lesson file is refused and no other is read', () => {
    const samples = ['abc', 'a-b', '9ab', 'a'.repeat(64), 'a'.repeat(65), 'ab', '', '-ab', 'a_b', 'aB', 'a b', 'a.b', 'a/b', '..', 'ab\n', 'abc\n', 'é-é'];
    for (const id of samples) {
      const result = readRecord({ ...buildServed(input), lessons: [id] });
      expect('record' in result, JSON.stringify(id)).toBe(isLessonId(id));
    }
  });

  it('accepts a role of 2 to 40 letters and dashes', () => {
    for (const role of ['qa', 'security-reviewer', 'a'.repeat(40)]) {
      const served = buildServed({ ...input, role });
      expect(readRecord(served)).toEqual({ record: served });
    }
  });

  it('refuses a time that is none, and an issue that is none, as every record does', () => {
    expect(() => buildServed({ ...input, at: 'yesterday' })).toThrow(LedgerError);
    expect(() => buildServed({ ...input, issue: 0 })).toThrow(LedgerError);
    expect(problemOf({ ...buildServed(input), issue: 0 })).toMatch(/^issue /);
  });

  it('is deterministic, and has another id for another task, time, role, lessons or digest', () => {
    const ids = [
      buildServed(input),
      buildServed({ ...input, issue: 8 }),
      buildServed({ ...input, at: at('11:00:01') }),
      buildServed({ ...input, role: 'reviewer' }),
      buildServed({ ...input, lessons: ['two-writers-one-file'] }),
      buildServed({ ...input, digest: 'cd'.repeat(32) }),
    ].map(served => served.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(buildServed(input)).toEqual(buildServed({ ...input }));
  });

  describe('as an event', () => {
    const first = buildServed(input);
    const again = buildServed({ ...input, at: at('15:30:00') });

    it('has one key for the same block served to the same role of the same task at two times', () => {
      expect(first.id).not.toBe(again.id);
      expect(eventKey(first)).toBe(eventKey(again));
      expect(eventKey(first)).toMatch(/^[0-9a-f]{64}$/);
    });

    it.each<[string, Partial<typeof input>]>([
      ['task', { issue: 8 }],
      ['role', { role: 'reviewer' }],
      ['lessons', { lessons: ['two-writers-one-file'] }],
      ['order of the lessons', { lessons: ['retry-needs-a-key', 'two-writers-one-file'] }],
      ['digest', { digest: 'cd'.repeat(32) }],
    ])('has another key for another %s', (_what, change) => {
      expect(eventKey(buildServed({ ...input, ...change }))).not.toBe(eventKey(first));
    });

    it('differs from the key of a record of another type', () => {
      expect(eventKey(first)).not.toBe(eventKey(buildOrigin({ issue: 7, at: at('11:00:00'), causedBy: 5 })));
    });

    it('is one event alone for ledgerEvents, with the key of the record', () => {
      const bare = buildReview({ issue: 7, at: at('10:00:00'), head: 'a'.repeat(40), kind: 'final', verdict: 'pass' });
      expect(ledgerEvents([bare.review, first])).toEqual([
        { key: eventKey(bare.review), records: [bare.review] },
        { key: eventKey(first), records: [first] },
      ]);
    });

    it('is counted once by dropRepeats, the earlier serving staying', () => {
      const kept = dropRepeats([again, first]);
      expect(kept.records).toEqual([first]);
      expect(kept.repeats).toBe(1);
      const other = buildServed({ ...input, role: 'reviewer' });
      expect(dropRepeats([first, other]).repeats).toBe(0);
      expect(dropRepeats([first, other]).records).toEqual([first, other]);
    });

    it('is kept by mergeRecords as two records of two ids, in the order of their times', () => {
      expect(mergeRecords([again], [first])).toEqual([first, again]);
      expect(mergeRecords([first], [first])).toEqual([first]);
    });

    it('has no link to check', () => {
      expect(linkProblems([first])).toEqual([]);
    });
  });
});
