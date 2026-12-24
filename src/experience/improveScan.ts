import type { FindingRecord, LedgerRecord, OriginRecord, ReviewRecord, ServedRecord } from '../core/ledger.js';
import { NO_CATEGORY } from './metrics.js';

export const WEAK_SPOT_KINDS = ['repeated-category', 'late-finding', 'fix-rounds', 'regression-cause', 'lesson-not-working'] as const;
export type WeakSpotKind = (typeof WEAK_SPOT_KINDS)[number];
export type WeakSpotSeverity = 'critical' | 'important' | 'minor';
/** The role whose work the weak spot is about: the one a change of instructions would be for. */
export type WeakSpotRole = 'developer' | 'tester' | 'reviewer' | 'security-reviewer';

/**
 * Something that went wrong in more than one place, or more than once, in the ledger. `key` names it within its kind (a category, `<issue>/<step>`, the number of the task that caused a regression, a lesson id);
 * `issues` are the tasks it is found in; `records` the ids of exactly the records it rests on; `text` is made of numbers, step names, categories and lesson ids only, never the text of a finding. A hypothesis, not a fact:
 * nothing here says why it happened.
 */
export type WeakSpot = {
  kind: WeakSpotKind;
  key: string;
  issues: number[];
  severity?: WeakSpotSeverity;
  records: string[];
  role?: WeakSpotRole;
  text: string;
};

/** What `lessonMetrics` says of a lesson: the tasks it was served to and the ones among them it came back in. */
export interface LessonOutcome {
  id: string;
  servedTo: readonly number[];
  cameBack: readonly number[];
}

/** Reviews of one step that ask for changes, from which a weak spot is listed. */
const FIX_ROUNDS = 3;
/** How many tasks a `text` names before it says how many more there are; `issues` has all of them. */
const LISTED = 10;

const RANK: Record<WeakSpotSeverity, number> = { critical: 3, important: 2, minor: 1 };
const compareText = (x: string, y: string): number => (x < y ? -1 : x > y ? 1 : 0);
const numerically = (a: number, b: number): number => a - b;

const sortedUnique = (issues: Iterable<number>): number[] => [...new Set(issues)].sort(numerically);
/** The ids of `records`, each once, in order. */
const idsOf = (records: readonly LedgerRecord[]): string[] => [...new Set(records.map(record => record.id))].sort(compareText);
/** `#7, #9`; a long list ends in `and N more`. */
function tasksText(issues: readonly number[]): string {
  const shown = issues.slice(0, LISTED).map(issue => `#${issue}`).join(', ');
  return issues.length > LISTED ? `${shown} and ${issues.length - LISTED} more` : shown;
}

/** `list` in groups, by the key `keyOf` gives; a key that is a property of `Object` is a key like any other. */
function groupBy<T, K>(list: readonly T[], keyOf: (item: T) => K | undefined): Map<K, T[]> {
  const groups = new Map<K, T[]>();
  for (const item of list) {
    const key = keyOf(item);
    if (key !== undefined) groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  return groups;
}

/** The worst severity of `findings` that is rated; none when no finding is (an imported thread is `unrated`). */
function worst(findings: readonly FindingRecord[]): WeakSpotSeverity | undefined {
  let found: WeakSpotSeverity | undefined;
  for (const { severity } of findings) {
    if (severity !== 'unrated' && (found === undefined || RANK[severity] > RANK[found])) found = severity;
  }
  return found;
}

const roleOfCategory = (category: string): WeakSpotRole => (category === 'test-gap' ? 'tester' : category === 'security' ? 'security-reviewer' : 'developer');

/** A weak spot with the keys that have no value left out, so that a spot never holds a key it does not have. */
function spot(fields: Omit<WeakSpot, 'severity' | 'role'> & { severity: WeakSpotSeverity | undefined; role: WeakSpotRole | undefined }): WeakSpot {
  const { severity, role, ...rest } = fields;
  return { ...rest, ...(severity === undefined ? {} : { severity }), ...(role === undefined ? {} : { role }) };
}

const rankOf = (found: WeakSpot): number => (found.severity === undefined ? 0 : RANK[found.severity]);

/**
 * The repeated weak spots of the ledger, as a ranked list. Pure and the same for the same records in any order (a finding may come before its review; a record that is there twice counts once). It reads
 * nothing and changes nothing, and nothing reads it for a decision: the first entry is a hypothesis to test, not a verdict. Imported (`backfill`) records count like live ones.
 *
 * `repeated-category`: a category (not `other`) in the findings of two or more tasks. `late-finding`: critical or important findings of a `final` or `external` review of the same task, by category (a finding
 * with none is under `(none)`). `fix-rounds`: a task and step with three or more reviews that asked for changes. `regression-cause`: the origins that name a task as the cause, by that task; its issues are the
 * task and the regressions. `lesson-not-working`: a lesson that `lessons` says came back (an entry for each, from `lessonMetrics`); its issues are the tasks it came back in and its records the servings of it to them.
 * Sorted by the number of tasks (more first), then the worst severity (an entry with none last), then kind, then key.
 */
export function scanWeakSpots(records: readonly LedgerRecord[], lessons: readonly LessonOutcome[] = []): WeakSpot[] {
  const unique = [...new Map(records.map(record => [record.id, record] as const)).values()];
  const findings = unique.filter((record): record is FindingRecord => record.type === 'finding');
  const reviews = unique.filter((record): record is ReviewRecord => record.type === 'review');
  const origins = unique.filter((record): record is OriginRecord => record.type === 'origin');
  const servings = unique.filter((record): record is ServedRecord => record.type === 'served');
  const spots: WeakSpot[] = [];

  // `other` is what a finding gets when nothing fits: it says nothing about a mistake that came back.
  for (const [category, found] of groupBy(findings, record => (record.category === 'other' ? undefined : record.category))) {
    const issues = sortedUnique(found.map(record => record.issue));
    if (issues.length < 2) continue;
    spots.push(spot({ kind: 'repeated-category', key: category, issues, severity: worst(found), records: idsOf(found), role: roleOfCategory(category), text: `category ${category} was found in ${tasksText(issues)}` }));
  }

  // The review has to be one of the same task: a finding that names another task's review is a broken link, and says nothing of when it was seen.
  const reviewById = new Map(reviews.map(record => [record.id, record] as const));
  const late = findings.filter(record => {
    const review = reviewById.get(record.review);
    return (record.severity === 'critical' || record.severity === 'important') && review !== undefined && review.issue === record.issue && (review.kind === 'final' || review.kind === 'external');
  });
  for (const [category, found] of groupBy(late, record => record.category ?? NO_CATEGORY)) {
    const issues = sortedUnique(found.map(record => record.issue));
    const what = category === NO_CATEGORY ? 'without a category' : `of category ${category}`;
    spots.push(spot({ kind: 'late-finding', key: category, issues, severity: worst(found), records: idsOf(found), role: 'reviewer', text: `critical or important findings ${what} first seen at a final or external review of ${tasksText(issues)}` }));
  }

  const asked = reviews.filter(record => record.verdict === 'changes' && record.step !== undefined);
  for (const [, rounds] of groupBy(asked, record => JSON.stringify([record.issue, record.step]))) {
    if (rounds.length < FIX_ROUNDS) continue;
    const { issue, step } = rounds[0]!;
    spots.push(spot({ kind: 'fix-rounds', key: `${issue}/${step}`, issues: [issue], severity: undefined, records: idsOf(rounds), role: 'developer', text: `step ${JSON.stringify(step)} of #${issue}: ${rounds.length} reviews asked for changes` }));
  }

  const caused = origins.filter((record): record is OriginRecord & { causedBy: number } => typeof record.causedBy === 'number' && record.causedBy !== record.issue);
  for (const [cause, found] of groupBy(caused, record => record.causedBy)) {
    const regressions = sortedUnique(found.map(record => record.issue));
    spots.push(spot({ kind: 'regression-cause', key: String(cause), issues: sortedUnique([cause, ...regressions]), severity: undefined, records: idsOf(found), role: 'tester', text: `#${cause} caused the ${regressions.length === 1 ? 'regression' : 'regressions'} ${tasksText(regressions)}` }));
  }

  for (const lesson of new Map(lessons.map(each => [each.id, each] as const)).values()) {
    if (lesson.cameBack.length === 0) continue;
    const [servedTo, cameBack] = [sortedUnique(lesson.servedTo), sortedUnique(lesson.cameBack)];
    const served = servings.filter(record => record.lessons.includes(lesson.id) && cameBack.includes(record.issue));
    spots.push(spot({ kind: 'lesson-not-working', key: lesson.id, issues: cameBack, severity: undefined, records: idsOf(served), role: undefined, text: `lesson ${lesson.id} was served to ${tasksText(servedTo)} and came back in ${tasksText(cameBack)}` }));
  }

  return spots.sort((a, b) => b.issues.length - a.issues.length || rankOf(b) - rankOf(a) || compareText(a.kind, b.kind) || compareText(a.key, b.key));
}
