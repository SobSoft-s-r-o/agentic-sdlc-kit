import { describe, expect, it } from 'vitest';
import { buildOrigin, buildResolution, buildReview, buildRuling, buildServed, type LedgerRecord, type NewFinding, type RecordSource, type Verdict } from '../../src/core/ledger.js';
import type { Lesson } from '../../src/experience/lessonFile.js';
import { computeMetrics, lessonMetrics } from '../../src/experience/metrics.js';
import { EXPERIENCE_ENV, experienceOn } from '../../src/experience/switch.js';

const critical: NewFinding = { severity: 'critical', title: 'Lost update when two writers flush', paths: ['src/a.ts'], category: 'concurrency' };
const important: NewFinding = { severity: 'important', title: 'Empty input is not refused', paths: ['src/b.ts'], category: 'boundary' };
const minor: NewFinding = { severity: 'minor', title: 'Typo in a message', paths: ['src/c.ts'] };

let clock = 0;
/** A time that is later at every call, so that records do not collide. */
const tick = (): string => new Date(Date.UTC(2026, 11, 14, 10, 0, 0) + clock++ * 1000).toISOString();

/** A task review of `step` and the records of its findings, as `buildReview` gives them. */
function review(issue: number, step: string, verdict: Verdict, findings: NewFinding[], head = 'a'.repeat(40), source: RecordSource = 'live'): LedgerRecord[] {
  const built = buildReview({ issue, at: tick(), head, kind: 'task', step, verdict, findings, source });
  return [built.review, ...built.findings];
}

describe('computeMetrics', () => {
  it('counts fix rounds per step from changes verdicts and keeps imported records apart', () => {
    const m = computeMetrics([...review(7, 's1', 'changes', [critical]), ...review(7, 's1', 'changes', [important], 'b'.repeat(40)), ...review(7, 's1', 'pass', [], 'c'.repeat(40)), ...review(8, 's1', 'changes', [important], 'd'.repeat(40), 'backfill')]);
    const task7 = m.tasks.find(t => t.issue === 7)!;
    expect(task7.live.fixRounds).toEqual({ s1: 2 });
    expect(task7.live.findings.bySeverity).toMatchObject({ critical: 1, important: 1 });
    expect(m.tasks.find(t => t.issue === 8)!.backfill.fixRounds).toEqual({ s1: 1 });
    expect(m.tasks.find(t => t.issue === 8)!.live.fixRounds).toEqual({});
  });

  it('gives empty tasks and a zero total for no records', () => {
    const m = computeMetrics([]);
    expect(m.tasks).toEqual([]);
    expect(m.repeatedCategories).toEqual([]);
    for (const source of [m.total.live, m.total.backfill]) {
      expect(source).toEqual({
        reviews: 0,
        findings: { total: 0, bySeverity: { critical: 0, important: 0, minor: 0, unrated: 0 }, byCategory: {} },
        openFindings: 0,
        fixRounds: {},
        rulings: { total: 0, byCost: { low: 0, medium: 0, high: 0 } },
        origins: [],
        ownOrigins: [],
        unlinkedOrigins: { unknown: 0, none: 0 },
      });
    }
  });

  it('counts reviews and findings by severity and by category, a finding without a category apart', () => {
    const m = computeMetrics([...review(7, 's1', 'changes', [critical, important, minor]), ...review(7, 's2', 'pass', [], 'b'.repeat(40))]);
    const live = m.tasks[0]!.live;
    expect(live.reviews).toBe(2);
    expect(live.findings).toEqual({ total: 3, bySeverity: { critical: 1, important: 1, minor: 1, unrated: 0 }, byCategory: { concurrency: 1, boundary: 1, '(none)': 1 } });
    expect(m.tasks[0]!.backfill.reviews).toBe(0);
  });

  it('counts a finding that was imported without a severity as unrated', () => {
    const [built] = [buildReview({ issue: 7, at: tick(), head: 'a'.repeat(40), kind: 'external', verdict: 'changes', source: 'backfill' })];
    const thread: LedgerRecord = { v: 1, id: 'fnd-thread000001', type: 'finding', issue: 7, at: tick(), source: 'backfill', review: built.review.id, severity: 'unrated', title: 'Thread title', paths: [], category: 'seam' };
    const m = computeMetrics([built.review, thread]);
    expect(m.tasks[0]!.backfill.findings.bySeverity.unrated).toBe(1);
    expect(m.tasks[0]!.live.findings.total).toBe(0);
  });

  it('counts only task reviews that have a step as fix rounds, and only the ones with changes', () => {
    const final = buildReview({ issue: 7, at: tick(), head: 'a'.repeat(40), kind: 'final', verdict: 'changes', findings: [critical] });
    const m = computeMetrics([...review(7, 's1', 'pass', []), final.review, ...final.findings]);
    expect(m.tasks[0]!.live.fixRounds).toEqual({});
    expect(m.tasks[0]!.live.reviews).toBe(2);
  });

  describe('open findings', () => {
    it('does not count a finding that has a resolution, whatever its status', () => {
      const records = review(7, 's1', 'changes', [critical, important, minor]);
      const [, one, two, three] = records as [LedgerRecord, LedgerRecord, LedgerRecord, LedgerRecord];
      const resolve = (finding: LedgerRecord, status: 'fixed' | 'rejected' | 'accepted') => buildResolution({ issue: 7, at: tick(), finding: finding.id, status });
      expect(computeMetrics(records).tasks[0]!.live.openFindings).toBe(3);
      expect(computeMetrics([...records, resolve(one, 'fixed')]).tasks[0]!.live.openFindings).toBe(2);
      expect(computeMetrics([...records, resolve(one, 'fixed'), resolve(two, 'rejected'), resolve(three, 'accepted')]).tasks[0]!.live.openFindings).toBe(0);
    });

    it('counts a finding once however many resolutions it has, and ignores a resolution of a finding nobody has', () => {
      const records = review(7, 's1', 'changes', [critical, important]);
      const [, one] = records as [LedgerRecord, LedgerRecord];
      const resolutions = [buildResolution({ issue: 7, at: tick(), finding: one.id, status: 'rejected' }), buildResolution({ issue: 7, at: tick(), finding: one.id, status: 'fixed' }), buildResolution({ issue: 7, at: tick(), finding: 'fnd-nobody', status: 'fixed' })];
      expect(computeMetrics([...records, ...resolutions]).tasks[0]!.live.openFindings).toBe(1);
    });

    it('counts an open finding under the source of the finding, not of the resolution', () => {
      const records = review(7, 's1', 'changes', [critical, important], 'a'.repeat(40), 'backfill');
      const resolution = buildResolution({ issue: 7, at: tick(), finding: records[1]!.id, status: 'fixed' });
      const m = computeMetrics([...records, resolution]);
      expect(m.tasks[0]!.backfill.openFindings).toBe(1);
      expect(m.tasks[0]!.live.openFindings).toBe(0);
    });

    it('does not depend on the resolution coming after its finding', () => {
      const records = review(7, 's1', 'changes', [critical]);
      const resolution = buildResolution({ issue: 7, at: tick(), finding: records[1]!.id, status: 'fixed' });
      expect(computeMetrics([resolution, ...records]).tasks[0]!.live.openFindings).toBe(0);
    });
  });

  describe('repeated categories', () => {
    it('lists a category found in two or more issues, with the issues, and not one found in a single issue', () => {
      const m = computeMetrics([...review(8, 's1', 'changes', [critical]), ...review(7, 's1', 'changes', [critical, important], 'b'.repeat(40)), ...review(7, 's2', 'changes', [{ ...critical, title: 'Another lost update' }], 'c'.repeat(40))]);
      expect(m.repeatedCategories).toEqual([{ category: 'concurrency', issues: [7, 8] }]);
    });

    it('does not list "other", and not findings without a category', () => {
      const other: NewFinding = { severity: 'minor', title: 'Something else', paths: [], category: 'other' };
      const m = computeMetrics([...review(7, 's1', 'pass', [other, minor]), ...review(8, 's1', 'pass', [other, minor], 'b'.repeat(40))]);
      expect(m.repeatedCategories).toEqual([]);
    });

    it('takes findings of both sources, and lists the categories in order', () => {
      const m = computeMetrics([...review(7, 's1', 'changes', [important, critical]), ...review(5, 's1', 'changes', [critical, important], 'b'.repeat(40), 'backfill')]);
      expect(m.repeatedCategories).toEqual([{ category: 'boundary', issues: [5, 7] }, { category: 'concurrency', issues: [5, 7] }]);
    });
  });

  describe('origins', () => {
    it('shows an origin with causedBy 7 under task 7 with its reason, and the task it was recorded for', () => {
      const origin = buildOrigin({ issue: 12, at: tick(), causedBy: 7, reason: 'The retry came in with #7.' });
      const m = computeMetrics([origin]);
      expect(m.tasks.map(t => t.issue)).toEqual([7, 12]);
      expect(m.tasks[0]!.live.origins).toEqual([{ issue: 12, causedBy: 7, reason: 'The retry came in with #7.' }]);
      expect(m.total.live.origins).toEqual([{ issue: 12, causedBy: 7, reason: 'The retry came in with #7.' }]);
    });

    it('leaves the reason out when there is none, and keeps imported origins apart', () => {
      const m = computeMetrics([buildOrigin({ issue: 12, at: tick(), causedBy: 7 }), buildOrigin({ issue: 13, at: tick(), causedBy: 7, source: 'backfill', reason: 'Found in history.' })]);
      expect(m.tasks[0]!.live.origins).toEqual([{ issue: 12, causedBy: 7 }]);
      expect(m.tasks[0]!.backfill.origins).toEqual([{ issue: 13, causedBy: 7, reason: 'Found in history.' }]);
    });

    it('counts a cause that is unknown or none under the task the origin was recorded for, and lists it under no task', () => {
      const m = computeMetrics([buildOrigin({ issue: 12, at: tick(), causedBy: 'unknown' }), buildOrigin({ issue: 12, at: tick(), causedBy: 'none' }), buildOrigin({ issue: 14, at: tick(), causedBy: 'unknown' })]);
      expect(m.tasks.map(t => [t.issue, t.live.unlinkedOrigins, t.live.origins])).toEqual([[12, { unknown: 1, none: 1 }, []], [14, { unknown: 1, none: 0 }, []]]);
      expect(m.total.live.unlinkedOrigins).toEqual({ unknown: 2, none: 1 });
    });

    describe('on the table of the task it was recorded for (#63)', () => {
      const probe = [...review(12, 's1', 'pass', []), buildOrigin({ issue: 12, at: tick(), causedBy: 7, reason: 'probe' })];

      it('is also kept for the task the origin was recorded for, with the cause and the reason, and the cause side stays as it is', () => {
        const m = computeMetrics(probe);
        const [seven, twelve] = m.tasks as [(typeof m.tasks)[number], (typeof m.tasks)[number]];
        expect([seven.issue, twelve.issue]).toEqual([7, 12]);
        expect(twelve.live.ownOrigins).toEqual([{ issue: 12, causedBy: 7, reason: 'probe' }]);
        expect(twelve.live.origins).toEqual([]);
        expect(seven.live.origins).toEqual([{ issue: 12, causedBy: 7, reason: 'probe' }]);
        expect(seven.live.ownOrigins).toEqual([]);
        expect(m.total.live.ownOrigins).toEqual([{ issue: 12, causedBy: 7, reason: 'probe' }]);
      });

      it('leaves the reason out when there is none, and keeps imported origins apart', () => {
        const m = computeMetrics([buildOrigin({ issue: 12, at: tick(), causedBy: 7 }), buildOrigin({ issue: 13, at: tick(), causedBy: 7, source: 'backfill', reason: 'Found in history.' })]);
        const [, twelve, thirteen] = m.tasks as [unknown, (typeof m.tasks)[number], (typeof m.tasks)[number]];
        expect(twelve.live.ownOrigins).toEqual([{ issue: 12, causedBy: 7 }]);
        expect(twelve.backfill.ownOrigins).toEqual([]);
        expect(thirteen.backfill.ownOrigins).toEqual([{ issue: 13, causedBy: 7, reason: 'Found in history.' }]);
        expect(thirteen.live.ownOrigins).toEqual([]);
      });

      it('is none for a cause that is unknown or none, which are counted as before', () => {
        const m = computeMetrics([buildOrigin({ issue: 12, at: tick(), causedBy: 'unknown' }), buildOrigin({ issue: 12, at: tick(), causedBy: 'none' })]);
        expect(m.tasks.map(t => [t.issue, t.live.ownOrigins, t.live.unlinkedOrigins])).toEqual([[12, [], { unknown: 1, none: 1 }]]);
        expect(m.total.live.ownOrigins).toEqual([]);
      });

      it('orders the own origins of a task by cause and then reason, and those of the total by task first, whatever the order of the records', () => {
        const origins = [
          buildOrigin({ issue: 12, at: tick(), causedBy: 9, reason: 'b' }),
          buildOrigin({ issue: 12, at: tick(), causedBy: 7, reason: 'z' }),
          buildOrigin({ issue: 12, at: tick(), causedBy: 7, reason: 'a' }),
          buildOrigin({ issue: 5, at: tick(), causedBy: 9 }),
        ];
        const m = computeMetrics(origins);
        expect(m.tasks.find(t => t.issue === 12)!.live.ownOrigins.map(o => `${o.causedBy}${o.reason}`)).toEqual(['7a', '7z', '9b']);
        expect(m.total.live.ownOrigins.map(o => `${o.issue}/${o.causedBy}`)).toEqual(['5/9', '12/7', '12/7', '12/9']);
        expect(computeMetrics([...origins].reverse())).toEqual(m);
      });
    });

    describe('for one task (#63)', () => {
      const records = [...review(12, 's1', 'pass', []), buildOrigin({ issue: 12, at: tick(), causedBy: 7, reason: 'probe' }), ...review(7, 's1', 'pass', [], 'b'.repeat(40))];

      it('lists the regression alone, with its own origin, and a total of that one task', () => {
        const m = computeMetrics(records, 12);
        expect(m.tasks.map(t => t.issue)).toEqual([12]);
        expect(m.tasks[0]!.live.ownOrigins).toEqual([{ issue: 12, causedBy: 7, reason: 'probe' }]);
        expect(m.tasks[0]!.live.reviews).toBe(1);
        expect(m.total.live.reviews).toBe(1);
        expect(m.total.live.origins).toEqual([]);
        expect(m.total.live.ownOrigins).toEqual([{ issue: 12, causedBy: 7, reason: 'probe' }]);
      });

      it('lists the cause alone, with the regression it caused', () => {
        const m = computeMetrics(records, 7);
        expect(m.tasks.map(t => t.issue)).toEqual([7]);
        expect(m.tasks[0]!.live.origins).toEqual([{ issue: 12, causedBy: 7, reason: 'probe' }]);
        expect(m.tasks[0]!.live.ownOrigins).toEqual([]);
        expect(m.total.live.reviews).toBe(1);
      });

      it('lists the cause alone when the origin is all there is of it', () => {
        const m = computeMetrics([buildOrigin({ issue: 12, at: tick(), causedBy: 7 })], 7);
        expect(m.tasks.map(t => t.issue)).toEqual([7]);
        expect(m.tasks[0]!.live.origins).toEqual([{ issue: 12, causedBy: 7 }]);
      });

      it('lists nothing for a task no record names, with a total of zero', () => {
        const m = computeMetrics(records, 99);
        expect(m.tasks).toEqual([]);
        expect(m.total.live.reviews).toBe(0);
        expect(m.total.live.origins).toEqual([]);
        expect(m.total.live.ownOrigins).toEqual([]);
      });

      it('is what the full metrics say of that task, and no task of the others', () => {
        const full = computeMetrics(records);
        for (const task of full.tasks) expect(computeMetrics(records, task.issue).tasks).toEqual([task]);
      });

      it('keeps the repeated categories that involve the task, and no others', () => {
        const again = [...review(7, 's1', 'changes', [critical]), ...review(8, 's1', 'changes', [critical], 'b'.repeat(40)), ...review(9, 's1', 'changes', [important], 'c'.repeat(40)), ...review(10, 's1', 'changes', [important], 'd'.repeat(40))];
        expect(computeMetrics(again).repeatedCategories.map(r => r.category)).toEqual(['boundary', 'concurrency']);
        expect(computeMetrics(again, 7).repeatedCategories).toEqual([{ category: 'concurrency', issues: [7, 8] }]);
        expect(computeMetrics(again, 9).repeatedCategories).toEqual([{ category: 'boundary', issues: [9, 10] }]);
        expect(computeMetrics(again, 99).repeatedCategories).toEqual([]);
      });
    });

    it('orders the origins of a task by issue, whatever the order of the records', () => {
      const origins = [13, 12, 20].map(issue => buildOrigin({ issue, at: tick(), causedBy: 7 }));
      expect(computeMetrics(origins).tasks[0]!.live.origins.map(o => o.issue)).toEqual([12, 13, 20]);
      expect(computeMetrics([...origins].reverse())).toEqual(computeMetrics(origins));
    });
  });

  describe('rulings', () => {
    it('counts rulings by cost, per task and per source', () => {
      const ruling = (issue: number, costIfWrong: 'low' | 'medium' | 'high', source: RecordSource = 'live') => buildRuling({ issue, at: tick(), text: `Decision ${clock}`, costIfWrong, decidedBy: 'agent', source });
      const m = computeMetrics([ruling(7, 'low'), ruling(7, 'high'), ruling(7, 'high'), ruling(7, 'medium', 'backfill'), ruling(8, 'low')]);
      expect(m.tasks[0]!.live.rulings).toEqual({ total: 3, byCost: { low: 1, medium: 0, high: 2 } });
      expect(m.tasks[0]!.backfill.rulings).toEqual({ total: 1, byCost: { low: 0, medium: 1, high: 0 } });
      expect(m.total.live.rulings).toEqual({ total: 4, byCost: { low: 2, medium: 0, high: 2 } });
    });
  });

  describe('the total and the order', () => {
    const records = [...review(9, 's1', 'changes', [critical]), ...review(7, 's1', 'changes', [important], 'b'.repeat(40)), ...review(7, 's2', 'changes', [critical], 'c'.repeat(40)), ...review(8, 's1', 'pass', [minor], 'd'.repeat(40), 'backfill')];

    it('lists the tasks by issue', () => {
      expect(computeMetrics(records).tasks.map(t => t.issue)).toEqual([7, 8, 9]);
    });

    it('adds the tasks up, and keys the fix rounds of the total by task and step', () => {
      const { total } = computeMetrics(records);
      expect(total.issue).toBe(0);
      expect(total.live.reviews).toBe(3);
      expect(total.live.findings).toEqual({ total: 3, bySeverity: { critical: 2, important: 1, minor: 0, unrated: 0 }, byCategory: { concurrency: 2, boundary: 1 } });
      expect(total.live.openFindings).toBe(3);
      expect(total.live.fixRounds).toEqual({ '7/s1': 1, '7/s2': 1, '9/s1': 1 });
      expect(total.backfill.findings.total).toBe(1);
      expect(total.backfill.reviews).toBe(1);
    });

    it('gives the same numbers whatever the order of the records, a finding before its review included', () => {
      const expected = computeMetrics(records);
      expect(computeMetrics([...records].reverse())).toEqual(expected);
      expect(computeMetrics([...records].sort((a, b) => (a.type === b.type ? 0 : a.type === 'finding' ? -1 : 1)))).toEqual(expected);
    });

    it('does not change its input', () => {
      const before = structuredClone(records);
      computeMetrics(records);
      expect(records).toEqual(before);
    });
  });

  it('counts a step or a category that is named like a property of Object as an ordinary name', () => {
    const odd: NewFinding = { severity: 'important', title: 'Odd category', paths: [], category: 'constructor' };
    const m = computeMetrics([...review(7, '__proto__', 'changes', [odd]), ...review(7, 'toString', 'changes', [odd], 'b'.repeat(40))]);
    const live = m.tasks[0]!.live;
    expect(Object.keys(live.fixRounds).sort()).toEqual(['__proto__', 'toString']);
    expect(Object.getOwnPropertyDescriptor(live.fixRounds, '__proto__')?.value).toBe(1);
    expect(live.fixRounds.toString).toBe(1);
    expect(live.findings.byCategory).toEqual({ constructor: 2 });
    expect(Object.getPrototypeOf(live.fixRounds)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('can be written as JSON and read back as it is', () => {
    const m = computeMetrics([...review(7, '__proto__', 'changes', [critical]), buildOrigin({ issue: 9, at: tick(), causedBy: 7 })]);
    expect(JSON.parse(JSON.stringify(m))).toEqual(m);
  });
});

describe('the served record in computeMetrics (#63)', () => {
  const served = buildServed({ issue: 12, at: tick(), role: 'developer', lessons: ['two-writers-one-file'], digest: 'ab'.repeat(32) });

  it('names its task, and counts nothing else', () => {
    const m = computeMetrics([served]);
    expect(m.tasks.map(t => t.issue)).toEqual([12]);
    expect(m.tasks[0]).toEqual({ issue: 12, live: computeMetrics([]).total.live, backfill: computeMetrics([]).total.backfill });
    expect(computeMetrics([served, ...review(12, 's1', 'pass', [])]).tasks[0]!.live.reviews).toBe(1);
  });

  it('changes no number of a ledger that has none', () => {
    const records = [...review(7, 's1', 'changes', [critical]), buildOrigin({ issue: 9, at: tick(), causedBy: 7 })];
    expect(computeMetrics([...records, buildServed({ issue: 7, at: tick(), role: 'developer', lessons: ['a-lesson'], digest: 'cd'.repeat(32) })])).toEqual(computeMetrics(records));
  });
});

describe('lessonMetrics (#63)', () => {
  const lesson = (id: string, over: Partial<Lesson> = {}): Lesson => ({
    id,
    title: `Title of ${id}`,
    status: 'active',
    roles: ['developer'],
    paths: ['src/experience/**'],
    categories: ['concurrency'],
    basis: { issues: [59, 63], findings: ['Lost update when two writers flush'], severity: 'important' },
    created: '2026-12-01',
    text: 'Advice.',
    ...over,
  });
  const at = (second: number): string => new Date(Date.UTC(2026, 11, 20, 10, 0, second)).toISOString();
  const digest = 'ab'.repeat(32);
  const served = (issue: number, second: number, lessons: string[], extra: Partial<Parameters<typeof buildServed>[0]> = {}): LedgerRecord => buildServed({ issue, at: at(second), role: 'developer', lessons, digest, ...extra });
  /** A review of `issue` at `second` with one finding. */
  function found(issue: number, second: number, over: Partial<NewFinding> = {}, source: RecordSource = 'live', head = 'a'.repeat(40)): LedgerRecord[] {
    const built = buildReview({ issue, at: at(second), head, kind: 'task', step: 's1', verdict: 'changes', findings: [{ severity: 'important', title: 'Lost update', paths: ['src/experience/ledgerStore.ts'], category: 'concurrency', ...over }], source });
    return [built.review, ...built.findings];
  }
  const lessons = [lesson('two-writers-one-file')];

  it('lists where a lesson was served, and where a finding of its category and its paths came after', () => {
    const records = [served(7, 10, ['two-writers-one-file']), served(9, 11, ['two-writers-one-file']), ...found(9, 20)];
    expect(lessonMetrics(records, lessons)).toEqual([{ id: 'two-writers-one-file', servedTo: [7, 9], cameBack: [9] }]);
  });

  it('counts a finding only after the serving, not before it and not at the same instant', () => {
    expect(lessonMetrics([served(7, 10, ['two-writers-one-file']), ...found(7, 9)], lessons)[0]!.cameBack).toEqual([]);
    expect(lessonMetrics([served(7, 10, ['two-writers-one-file']), ...found(7, 10)], lessons)[0]!.cameBack).toEqual([]);
    expect(lessonMetrics([served(7, 10, ['two-writers-one-file']), ...found(7, 11)], lessons)[0]!.cameBack).toEqual([7]);
  });

  it('compares the times as times, whatever the zone they are written in', () => {
    const early = buildServed({ issue: 7, at: '2026-12-20T10:00:00+03:00', role: 'developer', lessons: ['two-writers-one-file'], digest });
    const review = buildReview({ issue: 7, at: '2026-12-20T08:00:00Z', head: 'a'.repeat(40), kind: 'task', step: 's1', verdict: 'changes', findings: [{ severity: 'important', title: 'Lost update', paths: ['src/experience/x.ts'], category: 'concurrency' }] });
    // 10:00+03:00 is 07:00Z, an hour before the review.
    expect(lessonMetrics([early, review.review, ...review.findings], lessons)[0]!.cameBack).toEqual([7]);
    const late = buildServed({ issue: 7, at: '2026-12-20T12:00:00+03:00', role: 'developer', lessons: ['two-writers-one-file'], digest });
    expect(lessonMetrics([late, review.review, ...review.findings], lessons)[0]!.cameBack).toEqual([]);
  });

  it('counts a finding only of the category of the lesson and of a path its patterns match', () => {
    const base = [served(7, 10, ['two-writers-one-file'])];
    expect(lessonMetrics([...base, ...found(7, 20, { category: 'seam' })], lessons)[0]!.cameBack).toEqual([]);
    expect(lessonMetrics([...base, ...found(7, 20, { category: undefined })], lessons)[0]!.cameBack).toEqual([]);
    expect(lessonMetrics([...base, ...found(7, 20, { paths: ['docs/readme.md'] })], lessons)[0]!.cameBack).toEqual([]);
    expect(lessonMetrics([...base, ...found(7, 20, { paths: [] })], lessons)[0]!.cameBack).toEqual([]);
    expect(lessonMetrics([...base, ...found(7, 20, { paths: ['docs/readme.md', 'src/experience/a.ts'] })], lessons)[0]!.cameBack).toEqual([7]);
  });

  it('counts a finding of the task it was served to only', () => {
    const records = [served(7, 10, ['two-writers-one-file']), ...found(8, 20)];
    expect(lessonMetrics(records, lessons)).toEqual([{ id: 'two-writers-one-file', servedTo: [7], cameBack: [] }]);
  });

  it('counts an imported finding too, and a finding that is resolved as well', () => {
    const imported = found(7, 20, {}, 'backfill', 'b'.repeat(40));
    const resolved = found(9, 21, {}, 'live', 'c'.repeat(40));
    const records = [served(7, 10, ['two-writers-one-file']), served(9, 10, ['two-writers-one-file']), ...imported, ...resolved, buildResolution({ issue: 9, at: at(30), finding: resolved[1]!.id, status: 'fixed' })];
    expect(lessonMetrics(records, lessons)[0]!.cameBack).toEqual([7, 9]);
  });

  it('lists a task once however often the lesson was served to it, and counts from the first serving', () => {
    const records = [served(7, 30, ['two-writers-one-file'], { digest: 'cd'.repeat(32) }), served(7, 10, ['two-writers-one-file']), served(7, 50, ['two-writers-one-file'], { role: 'reviewer' }), ...found(7, 20)];
    expect(lessonMetrics(records, lessons)).toEqual([{ id: 'two-writers-one-file', servedTo: [7], cameBack: [7] }]);
  });

  it('has no task that came back for a lesson without a category', () => {
    const records = [served(7, 10, ['two-writers-one-file']), ...found(7, 20)];
    expect(lessonMetrics(records, [lesson('two-writers-one-file', { categories: [] })])).toEqual([{ id: 'two-writers-one-file', servedTo: [7], cameBack: [] }]);
  });

  it('lists the lessons that were served, by id, and not the ones that were not, whatever the order they are given in', () => {
    const [a, b, c] = ['a-lesson', 'b-lesson', 'c-lesson'].map(id => lesson(id));
    const records = [served(9, 12, ['c-lesson', 'a-lesson']), served(7, 10, ['a-lesson'])];
    const expected = [
      { id: 'a-lesson', servedTo: [7, 9], cameBack: [] },
      { id: 'c-lesson', servedTo: [9], cameBack: [] },
    ];
    expect(lessonMetrics(records, [a!, b!, c!])).toEqual(expected);
    expect(lessonMetrics(records, [c!, b!, a!])).toEqual(expected);
    expect(lessonMetrics([...records].reverse(), [b!, a!, c!])).toEqual(expected);
  });

  it('leaves out a lesson that was served and is not among the lessons it is given', () => {
    expect(lessonMetrics([served(7, 10, ['gone-lesson'])], lessons)).toEqual([]);
    expect(lessonMetrics([served(7, 10, ['gone-lesson'])], [])).toEqual([]);
  });

  it('gives nothing for a ledger without a served record, and does not change what it is given', () => {
    const records = found(7, 20);
    const before = structuredClone(records);
    expect(lessonMetrics(records, lessons)).toEqual([]);
    expect(lessonMetrics([], lessons)).toEqual([]);
    expect(records).toEqual(before);
  });

  it('reports a retired lesson too: what it did while it was active stays in the numbers', () => {
    const records = [served(7, 10, ['two-writers-one-file'])];
    expect(lessonMetrics(records, [lesson('two-writers-one-file', { status: 'retired' })])).toEqual([{ id: 'two-writers-one-file', servedTo: [7], cameBack: [] }]);
  });

  it('can be written as JSON and read back as it is', () => {
    const result = lessonMetrics([served(7, 10, ['two-writers-one-file']), ...found(7, 20)], lessons);
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
  });
});

describe('experienceOn', () => {
  it('is true only for the value 1', () => {
    expect(EXPERIENCE_ENV).toBe('SDLC_EXPERIENCE');
    expect(experienceOn({ SDLC_EXPERIENCE: '1' })).toBe(true);
    for (const value of [undefined, '', '0', 'true', 'yes', ' 1', '1 ', '11', 'on']) expect(experienceOn({ SDLC_EXPERIENCE: value })).toBe(false);
    expect(experienceOn({})).toBe(false);
  });

  it('reads the process environment when none is given', () => {
    const before = process.env[EXPERIENCE_ENV];
    try {
      process.env[EXPERIENCE_ENV] = '1';
      expect(experienceOn()).toBe(true);
      delete process.env[EXPERIENCE_ENV];
      expect(experienceOn()).toBe(false);
    } finally {
      if (before === undefined) delete process.env[EXPERIENCE_ENV];
      else process.env[EXPERIENCE_ENV] = before;
    }
  });
});
