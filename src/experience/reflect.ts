import type { FindingRecord, LedgerRecord, OriginRecord, ReviewRecord } from '../core/ledger.js';

/**
 * Why a task is due for a reflection: `critical` (a critical finding), `late-important` (an important finding first seen at a final or external review),
 * `repeated-category` (a category that a task with a lower number also had), `caused-regression` (another task's origin names this one as the cause) and
 * `fix-rounds` (three reviews that asked for changes on one step). `records` are the ids of the records that say so, in order.
 */
export interface ReflectionReason {
  kind: 'critical' | 'late-important' | 'repeated-category' | 'caused-regression' | 'fix-rounds';
  issue: number;
  /** One line, made of numbers, step names and categories only: never the text of a finding. */
  text: string;
  records: string[];
}

/** Reviews of one step that ask for changes, from which a reflection is due. */
const FIX_ROUNDS = 3;

const compareText = (x: string, y: string): number => (x < y ? -1 : x > y ? 1 : 0);

/** The ids of `records`, each once, in order. */
const idsOf = (records: readonly LedgerRecord[]): string[] => [...new Set(records.map(record => record.id))].sort(compareText);

const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? '' : 's'}`;
const issuesText = (issues: readonly number[]): string => issues.map(issue => `#${issue}`).join(', ');

/** Every value of `list` under the key that `keyOf` gives; a key that is a property of `Object` is a key like any other. */
function groupBy<T, K>(list: readonly T[], keyOf: (item: T) => K | undefined): Map<K, T[]> {
  const groups = new Map<K, T[]>();
  for (const item of list) {
    const key = keyOf(item);
    if (key !== undefined) groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  return groups;
}

/** The tasks whose reasons are worked out: every task a record names, and every task an origin names as the cause. */
function tasksOf(records: readonly LedgerRecord[]): number[] {
  const tasks = new Set<number>();
  for (const record of records) {
    tasks.add(record.issue);
    if (record.type === 'origin' && typeof record.causedBy === 'number') tasks.add(record.causedBy);
  }
  return [...tasks].sort((a, b) => a - b);
}

/**
 * The reasons why a reflection is due, for `issue` or, without it, for every task. Pure and the same for the same records in any order
 * (a finding may come before its review, and a record that is there twice counts once). The reasons are sorted by task, then kind, then first record id.
 * `critical`, `late-important` and `caused-regression` are one reason each for a task; `repeated-category` is one for each category and `fix-rounds` one for each step.
 * Imported (`backfill`) records count like live ones. A reopen is seen only through the origin record that says which task caused it.
 */
export function reflectionReasons(records: readonly LedgerRecord[], issue?: number): ReflectionReason[] {
  // A record is its id: one that is there twice counts once.
  const unique = [...new Map(records.map(record => [record.id, record] as const)).values()];
  const findings = unique.filter((record): record is FindingRecord => record.type === 'finding');
  const reviews = unique.filter((record): record is ReviewRecord => record.type === 'review');
  const origins = unique.filter((record): record is OriginRecord => record.type === 'origin');
  const reviewById = new Map(reviews.map(record => [record.id, record] as const));
  const findingsOf = groupBy(findings, record => record.issue);
  const reviewsOf = groupBy(reviews, record => record.issue);
  const reasons: ReflectionReason[] = [];
  const add = (kind: ReflectionReason['kind'], task: number, text: string, of: readonly LedgerRecord[]): void => void reasons.push({ kind, issue: task, text, records: idsOf(of) });

  for (const task of tasksOf(unique)) {
    if (issue !== undefined && task !== issue) continue;
    const own = findingsOf.get(task) ?? [];

    const serious = own.filter(record => record.severity === 'critical');
    if (serious.length > 0) add('critical', task, plural(serious.length, 'critical finding'), serious);

    // The review is of the same task: a finding that names another task's review is a broken link, and says nothing of when it was seen.
    const late = own.filter(record => {
      const review = reviewById.get(record.review);
      return record.severity === 'important' && review !== undefined && review.issue === task && (review.kind === 'final' || review.kind === 'external');
    });
    if (late.length > 0) add('late-important', task, `${plural(late.length, 'important finding')} first seen at a final or external review`, late);

    // `other` is what a finding gets when nothing fits: it says nothing about a mistake that came back.
    const categories = groupBy(own, record => (record.category === 'other' ? undefined : record.category));
    for (const [category, ofTask] of categories) {
      const earlier = findings.filter(record => record.issue < task && record.category === category);
      if (earlier.length === 0) continue;
      const from = [...new Set(earlier.map(record => record.issue))].sort((a, b) => a - b);
      add('repeated-category', task, `category ${category} was also found in ${issuesText(from)}`, [...ofTask, ...earlier]);
    }

    const regressions = origins.filter(record => record.causedBy === task && record.issue !== task);
    if (regressions.length > 0) {
      const caused = [...new Set(regressions.map(record => record.issue))].sort((a, b) => a - b);
      add('caused-regression', task, `caused the ${caused.length === 1 ? 'regression' : 'regressions'} ${issuesText(caused)}`, regressions);
    }

    const asked = (reviewsOf.get(task) ?? []).filter(record => record.verdict === 'changes');
    for (const [step, ofStep] of groupBy(asked, record => record.step)) {
      if (ofStep.length >= FIX_ROUNDS) add('fix-rounds', task, `step ${JSON.stringify(step)}: ${ofStep.length} reviews asked for changes`, ofStep);
    }
  }

  return reasons.sort((a, b) => a.issue - b.issue || compareText(a.kind, b.kind) || compareText(a.records[0] ?? '', b.records[0] ?? '') || compareText(a.text, b.text));
}
