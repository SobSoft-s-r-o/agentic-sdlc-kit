import { describe, expect, it } from 'vitest';
import { buildOrigin, buildResolution, buildReview, buildRuling, type LedgerRecord, type NewFinding, type RecordSource, type Verdict } from '../../src/core/ledger.js';
import { computeMetrics } from '../../src/experience/metrics.js';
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
