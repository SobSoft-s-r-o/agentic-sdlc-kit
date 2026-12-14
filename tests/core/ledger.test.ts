import { describe, expect, it } from 'vitest';
import {
  buildReview,
  finalReviewProblem,
  LEDGER_VERSION,
  LedgerError,
  LIMITS,
  mergeRecords,
  oneLine,
  readRecord,
  recordId,
  repeatedCategories,
  type LedgerRecord,
  type NewFinding,
  type Severity,
  type Verdict,
} from '../../src/core/ledger.js';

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
      findings: [{ severity: 'important', title: `Two\r\nlines\u0007 ${'y'.repeat(200)}`, paths: ['src/a.ts'], category: ' \n ' }],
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

  it('flattens the category the same way', () => {
    const { findings } = buildReview({ ...base, kind: 'final', verdict: 'pass', findings: [{ severity: 'minor', title: 'Typo', paths: [], category: ' test-\ngap ' }] });
    expect(findings[0]!.category).toBe('test- gap');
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
