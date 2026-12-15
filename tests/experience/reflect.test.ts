import { describe, expect, it } from 'vitest';
import { buildOrigin, buildReview, type LedgerRecord, type NewFinding, type ReviewKind, type Verdict } from '../../src/core/ledger.js';
import { reflectionReasons } from '../../src/experience/reflect.js';

const critical: NewFinding = { severity: 'critical', title: 'Lost update when two writers flush', paths: ['src/a.ts'], category: 'concurrency' };
const important: NewFinding = { severity: 'important', title: 'Empty input is not refused', paths: ['src/b.ts'], category: 'boundary' };
const minor: NewFinding = { severity: 'minor', title: 'Typo in a message', paths: ['src/c.ts'] };

let clock = 0;
/** A time that is later at every call, so that no two records have the same content. */
const tick = (): string => new Date(Date.UTC(2026, 11, 14, 10, 0, 0) + clock++ * 1000).toISOString();

interface Input {
  issue: number;
  kind?: ReviewKind;
  step?: string;
  verdict?: Verdict;
  findings?: NewFinding[];
}

/** A review and the records of its findings; a task review by default, of step `s1`. */
function review({ issue, kind = 'task', step = 's1', verdict, findings }: Input): LedgerRecord[] {
  // Without a findings list the counts are unknown and `changes` stands alone; with one, `changes` needs a critical or an important finding.
  const serious = findings === undefined || findings.some(found => found.severity !== 'minor');
  const built = buildReview({ issue, at: tick(), head: 'a'.repeat(40), kind, verdict: verdict ?? (serious ? 'changes' : 'pass'), ...(kind === 'task' ? { step } : {}), ...(findings === undefined ? {} : { findings }) });
  return [built.review, ...built.findings];
}

const idsOf = (records: readonly LedgerRecord[], type: LedgerRecord['type']): string[] => records.filter(record => record.type === type).map(record => record.id);
const kinds = (records: readonly LedgerRecord[], issue?: number): string[] => reflectionReasons(records, issue).map(reason => `${reason.issue}:${reason.kind}`);

describe('reflectionReasons', () => {
  it('gives no reason for no records', () => {
    expect(reflectionReasons([])).toEqual([]);
  });

  describe('critical', () => {
    it('names the critical findings of a task, with their ids', () => {
      const records = review({ issue: 7, findings: [critical, important, { ...critical, title: 'A second critical one', category: 'seam' }] });
      const [reason, ...rest] = reflectionReasons(records);
      const criticalIds = records.filter(record => record.type === 'finding' && record.severity === 'critical').map(record => record.id).sort();
      expect(rest).toEqual([]);
      expect(reason).toEqual({ kind: 'critical', issue: 7, text: '2 critical findings', records: criticalIds });
    });

    it('does not name an important or a minor finding', () => {
      expect(reflectionReasons(review({ issue: 7, findings: [important, minor] }))).toEqual([]);
    });
  });

  describe('late-important', () => {
    it.each(['final', 'external'] as const)('names an important finding of a %s review', kind => {
      const records = review({ issue: 7, kind, findings: [important] });
      expect(reflectionReasons(records)).toEqual([{ kind: 'late-important', issue: 7, text: '1 important finding first seen at a final or external review', records: idsOf(records, 'finding') }]);
    });

    it('does not name an important finding of a task review', () => {
      expect(reflectionReasons(review({ issue: 7, kind: 'task', findings: [important] }))).toEqual([]);
    });

    it('does not name a minor finding of a final review, and does not name a critical one as late', () => {
      expect(kinds(review({ issue: 7, kind: 'final', findings: [minor] }))).toEqual([]);
      expect(kinds(review({ issue: 7, kind: 'final', findings: [critical] }))).toEqual(['7:critical']);
    });

    it('does not name an important finding whose review is not in the records, nor one whose review is of another task', () => {
      const records = review({ issue: 7, kind: 'final', findings: [important] });
      const onlyFinding = records.filter(record => record.type === 'finding');
      expect(reflectionReasons(onlyFinding)).toEqual([]);
      const otherTask = review({ issue: 8, kind: 'final', findings: [minor] });
      const finding = onlyFinding[0]!;
      const wrongLink = { ...finding, review: otherTask[0]!.id };
      expect(reflectionReasons([...otherTask, wrongLink])).toEqual([]);
    });
  });

  describe('repeated-category', () => {
    it('names a category that a task with a lower number also has, with the records of both', () => {
      const earlier = review({ issue: 5, findings: [{ ...important, category: 'concurrency' }] });
      const later = review({ issue: 7, findings: [{ ...minor, category: 'concurrency' }] });
      const [reason, ...rest] = reflectionReasons([...earlier, ...later]);
      expect(rest).toEqual([]);
      expect(reason).toEqual({
        kind: 'repeated-category',
        issue: 7,
        text: 'category concurrency was also found in #5',
        records: [...idsOf(earlier, 'finding'), ...idsOf(later, 'finding')].sort(),
      });
    });

    it('does not name it for the task with the lower number: a category seen only in a higher issue number', () => {
      const lower = review({ issue: 5, findings: [{ ...minor, category: 'concurrency' }] });
      const higher = review({ issue: 7, findings: [{ ...minor, category: 'concurrency' }] });
      expect(kinds([...lower, ...higher], 5)).toEqual([]);
      expect(kinds([...lower, ...higher], 7)).toEqual(['7:repeated-category']);
      expect(kinds([...lower, ...higher])).toEqual(['7:repeated-category']);
    });

    it('does not name a category that a task has twice, `other`, a finding without a category, or different categories', () => {
      const twice = [...review({ issue: 7, findings: [{ ...minor, category: 'seam' }] }), ...review({ issue: 7, findings: [{ ...minor, title: 'Another', category: 'seam' }] })];
      expect(reflectionReasons(twice)).toEqual([]);
      const other = [...review({ issue: 5, findings: [{ ...minor, category: 'other' }] }), ...review({ issue: 7, findings: [{ ...minor, category: 'other' }] })];
      expect(reflectionReasons(other)).toEqual([]);
      const none = [...review({ issue: 5, findings: [minor] }), ...review({ issue: 7, findings: [minor] })];
      expect(reflectionReasons(none)).toEqual([]);
      const apart = [...review({ issue: 5, findings: [{ ...minor, category: 'seam' }] }), ...review({ issue: 7, findings: [{ ...minor, category: 'identity' }] })];
      expect(reflectionReasons(apart)).toEqual([]);
    });

    it('lists every earlier task that has the category, once each, and gives one reason per category', () => {
      const records = [
        ...review({ issue: 3, findings: [{ ...minor, category: 'seam' }] }),
        ...review({ issue: 5, findings: [{ ...minor, category: 'seam' }, { ...minor, title: 'B', category: 'identity' }] }),
        ...review({ issue: 7, findings: [{ ...minor, category: 'seam' }, { ...minor, title: 'B', category: 'identity' }] }),
      ];
      const reasons = reflectionReasons(records, 7);
      expect(reasons.map(reason => reason.text).sort()).toEqual(['category identity was also found in #5', 'category seam was also found in #3, #5']);
    });
  });

  describe('caused-regression', () => {
    it('names the task that an origin of another task says caused it, with the origin record', () => {
      const origin = buildOrigin({ issue: 12, at: tick(), causedBy: 7, reason: 'the reader skipped a line' });
      expect(reflectionReasons([origin])).toEqual([{ kind: 'caused-regression', issue: 7, text: 'caused the regression #12', records: [origin.id] }]);
      expect(reflectionReasons([origin], 12)).toEqual([]);
    });

    it('lists every regression of a task, once each', () => {
      const first = buildOrigin({ issue: 12, at: tick(), causedBy: 7 });
      const second = buildOrigin({ issue: 15, at: tick(), causedBy: 7 });
      const again = buildOrigin({ issue: 12, at: tick(), causedBy: 7, reason: 'seen again' });
      const [reason, ...rest] = reflectionReasons([first, second, again]);
      expect(rest).toEqual([]);
      expect(reason).toMatchObject({ kind: 'caused-regression', issue: 7, text: 'caused the regressions #12, #15' });
      expect(reason!.records).toEqual([first.id, second.id, again.id].sort());
    });

    it.each(['unknown', 'none'] as const)('does not name any task for an origin with causedBy %s', causedBy => {
      expect(reflectionReasons([buildOrigin({ issue: 12, at: tick(), causedBy })])).toEqual([]);
    });
  });

  describe('fix-rounds', () => {
    it('names a step with three reviews that asked for changes', () => {
      const records = [...review({ issue: 7, findings: [important] }), ...review({ issue: 7, findings: [{ ...important, title: 'Second' }] }), ...review({ issue: 7, findings: [{ ...important, title: 'Third' }] })];
      const [reason, ...rest] = reflectionReasons(records);
      expect(rest).toEqual([]);
      expect(reason).toEqual({ kind: 'fix-rounds', issue: 7, text: 'step "s1": 3 reviews asked for changes', records: idsOf(records, 'review').sort() });
    });

    it('does not name a step with two such reviews, with three reviews of different steps, or with a pass among them', () => {
      expect(reflectionReasons([...review({ issue: 7 }), ...review({ issue: 7 })])).toEqual([]);
      expect(reflectionReasons([...review({ issue: 7, step: 's1' }), ...review({ issue: 7, step: 's2' }), ...review({ issue: 7, step: 's3' })])).toEqual([]);
      expect(reflectionReasons([...review({ issue: 7 }), ...review({ issue: 7 }), ...review({ issue: 7, verdict: 'pass' })])).toEqual([]);
    });

    it('does not add up the reviews of two tasks, and does not count a final review without a step', () => {
      expect(reflectionReasons([...review({ issue: 7 }), ...review({ issue: 7 }), ...review({ issue: 8 })])).toEqual([]);
      expect(reflectionReasons([...review({ issue: 7, kind: 'final' }), ...review({ issue: 7, kind: 'final' }), ...review({ issue: 7, kind: 'final' })])).toEqual([]);
    });

    it('gives one reason for each step that has three', () => {
      const records = [1, 2, 3].flatMap(() => [...review({ issue: 7, step: 's1' }), ...review({ issue: 7, step: 's2' })]);
      const reasons = reflectionReasons(records);
      expect(reasons.map(reason => reason.text).sort()).toEqual(['step "s1": 3 reviews asked for changes', 'step "s2": 3 reviews asked for changes']);
      // The two have one kind and one task, so the first record id says which comes first.
      expect(reasons.map(reason => reason.records[0]!)).toEqual(reasons.map(reason => reason.records[0]!).sort());
    });

    it('treats a step like a property of Object as any other', () => {
      const records = [1, 2, 3].flatMap(() => review({ issue: 7, step: '__proto__' }));
      expect(reflectionReasons(records).map(reason => reason.text)).toEqual(['step "__proto__": 3 reviews asked for changes']);
    });
  });

  describe('order and selection', () => {
    const records: LedgerRecord[] = [
      ...review({ issue: 5, findings: [{ ...minor, category: 'seam' }] }),
      ...review({ issue: 7, kind: 'final', findings: [critical, important, { ...minor, category: 'seam' }] }),
      ...review({ issue: 7 }),
      ...review({ issue: 7 }),
      ...review({ issue: 7 }),
      buildOrigin({ issue: 12, at: tick(), causedBy: 7 }),
      buildOrigin({ issue: 12, at: tick(), causedBy: 5 }),
    ];

    it('is sorted by issue, then kind, then the first record id', () => {
      const reasons = reflectionReasons(records);
      expect(reasons.map(reason => `${reason.issue}:${reason.kind}`)).toEqual(['5:caused-regression', '7:caused-regression', '7:critical', '7:fix-rounds', '7:late-important', '7:repeated-category']);
      for (const reason of reasons) expect(reason.records).toEqual([...reason.records].sort());
    });

    it('gives the same result for the records in any order, and for a record that is there twice', () => {
      const expected = reflectionReasons(records);
      expect(reflectionReasons([...records].reverse())).toEqual(expected);
      const rotated = [...records.slice(7), ...records.slice(0, 7)];
      expect(reflectionReasons(rotated)).toEqual(expected);
      expect(reflectionReasons([...records, ...records])).toEqual(expected);
    });

    it('gives only the reasons of the task asked for', () => {
      expect(kinds(records, 5)).toEqual(['5:caused-regression']);
      expect(kinds(records, 7)).toEqual(['7:caused-regression', '7:critical', '7:fix-rounds', '7:late-important', '7:repeated-category']);
      expect(kinds(records, 99)).toEqual([]);
    });

    it('does not change its input', () => {
      const before = JSON.stringify(records);
      reflectionReasons(records, 7);
      expect(JSON.stringify(records)).toBe(before);
    });
  });
});
