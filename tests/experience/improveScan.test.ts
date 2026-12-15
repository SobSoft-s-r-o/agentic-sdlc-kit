import { describe, expect, it } from 'vitest';
import { buildOrigin, buildReview, buildServed, type FindingRecord, type LedgerRecord, type NewFinding, type ReviewKind, type ReviewRecord, type Verdict } from '../../src/core/ledger.js';
import { scanWeakSpots, type WeakSpot } from '../../src/experience/improveScan.js';

let clock = 0;
/** A time that is later at every call, so that no two records have the same instant. */
const tick = (): string => new Date(Date.UTC(2026, 11, 14, 10, 0, 0) + clock++ * 1000).toISOString();
const sha = (n: number): string => n.toString(16).padStart(40, '0');

const finding = (category: string | undefined, severity: NewFinding['severity'] = 'important', path = 'src/a.ts'): NewFinding => ({
  severity,
  title: `A ${severity} finding of ${category ?? 'no category'}`,
  paths: [path],
  ...(category === undefined ? {} : { category }),
});

interface Made {
  review: ReviewRecord;
  findings: FindingRecord[];
  all: LedgerRecord[];
}

/** A review of `issue` and its findings, as `buildReview` gives them; a task review needs a step. */
function reviewed(issue: number, findings: NewFinding[], options: { kind?: ReviewKind; verdict?: Verdict; step?: string } = {}): Made {
  const kind = options.kind ?? 'task';
  const verdict = options.verdict ?? (findings.some(found => found.severity !== 'minor') ? 'changes' : 'pass');
  const built = buildReview({ issue, at: tick(), head: sha(clock), kind, verdict, ...(kind === 'task' ? { step: options.step ?? 's1' } : {}), findings });
  return { review: built.review, findings: built.findings, all: [built.review, ...built.findings] };
}

const idsOf = (...records: (LedgerRecord | readonly LedgerRecord[])[]): string[] => records.flat().map(record => record.id).sort();
const only = (spots: WeakSpot[], kind: WeakSpot['kind']): WeakSpot[] => spots.filter(spot => spot.kind === kind);

describe('scanWeakSpots: repeated-category', () => {
  it('lists a category found in two tasks, with the tasks, the worst severity, the ids of exactly its findings, a role and a text without a finding title', () => {
    const seven = reviewed(7, [finding('seam', 'important'), finding('boundary', 'critical')]);
    const nine = reviewed(9, [finding('seam', 'minor')]);
    const [spot, ...rest] = scanWeakSpots([...seven.all, ...nine.all]);
    expect(rest).toEqual([]);
    expect(spot).toEqual({
      kind: 'repeated-category',
      key: 'seam',
      issues: [7, 9],
      severity: 'important',
      records: idsOf(seven.findings[0]!, nine.findings[0]!),
      role: 'developer',
      text: 'category seam was found in #7, #9',
    });
    expect(spot!.text).not.toContain('finding of');
  });

  it('is no entry for a category in one task only, however many findings it has there', () => {
    expect(scanWeakSpots([...reviewed(7, [finding('seam'), finding('seam', 'minor')]).all, ...reviewed(9, [finding('boundary')]).all])).toEqual([]);
  });

  it('is no entry for `other` or for a finding without a category', () => {
    const records = [...reviewed(7, [finding('other'), finding(undefined)]).all, ...reviewed(9, [finding('other'), finding(undefined)]).all];
    expect(scanWeakSpots(records)).toEqual([]);
  });

  it('names the first ten tasks in the text and says how many more there are, while `issues` has all of them', () => {
    const issues = Array.from({ length: 12 }, (_, index) => index + 1);
    const [spot] = scanWeakSpots(issues.flatMap(issue => reviewed(issue, [finding('seam')]).all));
    expect(spot!.issues).toEqual(issues);
    expect(spot!.records).toHaveLength(12);
    expect(spot!.text).toBe('category seam was found in #1, #2, #3, #4, #5, #6, #7, #8, #9, #10 and 2 more');
  });

  it.each([
    ['test-gap', 'tester'],
    ['security', 'security-reviewer'],
    ['seam', 'developer'],
    ['concurrency', 'developer'],
  ])('gives the category %s to the role %s', (category, role) => {
    const spots = scanWeakSpots([...reviewed(7, [finding(category)]).all, ...reviewed(9, [finding(category)]).all]);
    expect(spots.map(spot => [spot.key, spot.role])).toEqual([[category, role]]);
  });

  it('has no severity when no finding of it is rated, and counts imported findings like live ones', () => {
    const thread = (issue: number): LedgerRecord[] => {
      const built = buildReview({ issue, at: tick(), head: sha(issue), kind: 'external', verdict: 'changes', source: 'backfill' });
      const found: LedgerRecord = { v: 1, id: `fnd-thread0000${issue}`, type: 'finding', issue, at: tick(), source: 'backfill', review: built.review.id, severity: 'unrated', title: 'Thread title', paths: [], category: 'seam' };
      return [built.review, found];
    };
    const spots = scanWeakSpots([...thread(3), ...thread(4)]);
    expect(spots).toHaveLength(1);
    expect(spots[0]).not.toHaveProperty('severity');
    expect(spots[0]!.issues).toEqual([3, 4]);
  });
});

describe('scanWeakSpots: late-finding', () => {
  it.each(['final', 'external'] as const)('lists the critical and important findings of a %s review, by category, with exactly their ids and the role reviewer', kind => {
    const made = reviewed(7, [finding('seam', 'important'), finding('seam', 'critical'), finding('boundary', 'important'), finding('seam', 'minor')], { kind });
    expect(only(scanWeakSpots(made.all), 'late-finding')).toEqual([
      { kind: 'late-finding', key: 'seam', issues: [7], severity: 'critical', records: idsOf(made.findings[0]!, made.findings[1]!), role: 'reviewer', text: 'critical or important findings of category seam first seen at a final or external review of #7' },
      { kind: 'late-finding', key: 'boundary', issues: [7], severity: 'important', records: idsOf(made.findings[2]!), role: 'reviewer', text: 'critical or important findings of category boundary first seen at a final or external review of #7' },
    ]);
  });

  it('groups the findings of several tasks under one category and lists the tasks', () => {
    const [seven, nine] = [reviewed(7, [finding('seam')], { kind: 'final' }), reviewed(9, [finding('seam', 'critical')], { kind: 'external' })];
    const [spot] = only(scanWeakSpots([...seven.all, ...nine.all]), 'late-finding');
    expect(spot).toMatchObject({ key: 'seam', issues: [7, 9], severity: 'critical', records: idsOf(seven.findings, nine.findings), text: 'critical or important findings of category seam first seen at a final or external review of #7, #9' });
  });

  it('puts the findings that have no category under (none)', () => {
    const made = reviewed(7, [finding(undefined)], { kind: 'final' });
    expect(only(scanWeakSpots(made.all), 'late-finding').map(spot => [spot.key, spot.text])).toEqual([['(none)', 'critical or important findings without a category first seen at a final or external review of #7']]);
  });

  it('is no entry for a finding of a task review, for a minor one, or for one whose review is not in the ledger or is another task\'s', () => {
    const task = reviewed(7, [finding('seam')], { kind: 'task' });
    const minor = reviewed(8, [finding('seam', 'minor')], { kind: 'final' });
    const orphan = reviewed(9, [finding('seam')], { kind: 'final' });
    const foreign = reviewed(10, [finding('seam')], { kind: 'final' });
    const moved: LedgerRecord = { ...foreign.findings[0]!, issue: 11 };
    expect(only(scanWeakSpots([...task.all, ...minor.all, ...orphan.findings, moved, foreign.review]), 'late-finding')).toEqual([]);
  });
});

describe('scanWeakSpots: fix-rounds', () => {
  it('lists an issue and step with three reviews that asked for changes, with exactly the ids of those reviews and the role developer', () => {
    const rounds = [1, 2, 3].map(() => reviewed(7, [finding('seam')], { step: 's1' }));
    const passed = reviewed(7, [], { step: 's1', verdict: 'pass' });
    const spots = only(scanWeakSpots([...rounds.flatMap(round => round.all), ...passed.all]), 'fix-rounds');
    expect(spots).toEqual([{ kind: 'fix-rounds', key: '7/s1', issues: [7], records: idsOf(rounds.map(round => round.review)), role: 'developer', text: 'step "s1" of #7: 3 reviews asked for changes' }]);
  });

  it('is no entry for two reviews, for three that are spread over two steps or two tasks, or for a step that was passed', () => {
    const two = [reviewed(7, [finding('a1')], { step: 's1' }), reviewed(7, [finding('a2')], { step: 's1' })];
    const split = [reviewed(8, [finding('a3')], { step: 's1' }), reviewed(8, [finding('a4')], { step: 's1' }), reviewed(8, [finding('a5')], { step: 's2' })];
    const tasks = [reviewed(9, [finding('a6')], { step: 's1' }), reviewed(10, [finding('a7')], { step: 's1' }), reviewed(11, [finding('a8')], { step: 's1' })];
    const passes = [1, 2, 3].map(() => reviewed(12, [], { step: 's1', verdict: 'pass' }));
    expect(only(scanWeakSpots([...two, ...split, ...tasks, ...passes].flatMap(made => made.all)), 'fix-rounds')).toEqual([]);
  });

  it('counts a fourth round, and a review without a step is none', () => {
    const rounds = [1, 2, 3, 4].map(() => reviewed(7, [finding('seam')], { step: 's1' }));
    const final = reviewed(7, [finding('seam')], { kind: 'final' });
    expect(only(scanWeakSpots([...rounds.flatMap(round => round.all), ...final.all]), 'fix-rounds').map(spot => spot.records.length)).toEqual([4]);
  });
});

describe('scanWeakSpots: regression-cause', () => {
  it('groups the origins that name a task as the cause: the task and the regressions are its issues, the ids are those of the origins, the role is tester', () => {
    const [first, second] = [buildOrigin({ issue: 12, at: tick(), causedBy: 5 }), buildOrigin({ issue: 14, at: tick(), causedBy: 5, reason: 'the same seam' })];
    const spots = scanWeakSpots([first, second]);
    expect(spots).toEqual([{ kind: 'regression-cause', key: '5', issues: [5, 12, 14], records: idsOf(first, second), role: 'tester', text: '#5 caused the regressions #12, #14' }]);
  });

  it('says regression for one', () => {
    expect(scanWeakSpots([buildOrigin({ issue: 12, at: tick(), causedBy: 5 })]).map(spot => spot.text)).toEqual(['#5 caused the regression #12']);
  });

  it('is no entry for an origin with an unknown or no cause', () => {
    expect(scanWeakSpots([buildOrigin({ issue: 12, at: tick(), causedBy: 'unknown' }), buildOrigin({ issue: 13, at: tick(), causedBy: 'none' })])).toEqual([]);
  });
});

describe('scanWeakSpots: lesson-not-working', () => {
  const served = (issue: number, lessons: string[]): LedgerRecord => buildServed({ issue, at: tick(), role: 'developer', lessons, digest: 'a'.repeat(64) });

  it('lists a lesson that came back, with the tasks it came back in and the ids of the servings to those tasks, and no role', () => {
    const [seven, nine, other] = [served(7, ['two-writers']), served(9, ['two-writers', 'other-one']), served(9, ['other-one'])];
    const spots = scanWeakSpots([seven, nine, other], [{ id: 'two-writers', servedTo: [7, 9], cameBack: [9] }, { id: 'other-one', servedTo: [9], cameBack: [] }]);
    expect(spots).toEqual([{ kind: 'lesson-not-working', key: 'two-writers', issues: [9], records: idsOf(nine), text: 'lesson two-writers was served to #7, #9 and came back in #9' }]);
    expect(spots[0]).not.toHaveProperty('role');
    expect(spots[0]).not.toHaveProperty('severity');
  });

  it('is no entry without lessons, or for a lesson that did not come back', () => {
    const records = [served(7, ['two-writers'])];
    expect(scanWeakSpots(records)).toEqual([]);
    expect(scanWeakSpots(records, [])).toEqual([]);
    expect(scanWeakSpots(records, [{ id: 'two-writers', servedTo: [7], cameBack: [] }])).toEqual([]);
  });
});

describe('scanWeakSpots: order', () => {
  /** A category in each of `issues`, once, at `severity`. */
  const spread = (category: string, issues: number[], severity: NewFinding['severity']): LedgerRecord[] => issues.flatMap(issue => reviewed(issue, [finding(category, severity)]).all);

  it('puts the entry of most tasks first, then the worst severity, so that 3, 2, 2 and 1 tasks come as 3, the critical 2, the minor 2 and the 1', () => {
    const rounds = [1, 2, 3].flatMap(n => reviewed(20, [finding(`round-${n}`)], { step: 's1' }).all);
    const records = [...spread('alpha', [1, 2, 3], 'minor'), ...spread('beta', [4, 5], 'minor'), ...spread('gamma', [6, 7], 'critical'), ...rounds];
    expect(scanWeakSpots(records).map(spot => `${spot.kind} ${spot.key} ${spot.issues.length} ${spot.severity ?? '-'}`)).toEqual([
      'repeated-category alpha 3 minor',
      'repeated-category gamma 2 critical',
      'repeated-category beta 2 minor',
      'fix-rounds 20/s1 1 -',
    ]);
  });

  it('puts important before minor and a rated entry before one with no severity, then the kind, then the key', () => {
    const origin = [buildOrigin({ issue: 31, at: tick(), causedBy: 30 })];
    const records = [...spread('zeta', [1, 2], 'important'), ...spread('eta', [3, 4], 'important'), ...spread('theta', [5, 6], 'minor'), ...origin];
    expect(scanWeakSpots(records).map(spot => `${spot.kind} ${spot.key}`)).toEqual([
      'repeated-category eta',
      'repeated-category zeta',
      'repeated-category theta',
      'regression-cause 30',
    ]);
  });

  it('puts the kinds of equal rank in the order of their names, not the order they are listed in', () => {
    const final = [7, 8].flatMap(issue => reviewed(issue, [finding('seam', 'important')], { kind: 'final' }).all);
    expect(scanWeakSpots(final).map(spot => `${spot.kind} ${spot.key} ${spot.issues.length}`)).toEqual(['late-finding seam 2', 'repeated-category seam 2']);
  });

  it('gives the same list for the records in any order and for a record that is there twice', () => {
    const records = [...spread('alpha', [1, 2, 3], 'minor'), ...spread('gamma', [6, 7], 'critical'), buildOrigin({ issue: 12, at: tick(), causedBy: 5 })];
    const list = scanWeakSpots(records);
    expect(list.length).toBeGreaterThan(2);
    expect(scanWeakSpots([...records].reverse())).toEqual(list);
    expect(scanWeakSpots([...records, ...records])).toEqual(list);
  });

  it('returns no entry for no records', () => {
    expect(scanWeakSpots([])).toEqual([]);
  });
});
