import { compareAt, COSTS, SEVERITIES, type FindingSeverity, type LedgerRecord, type RulingRecord } from '../core/ledger.js';
import type { Lesson } from './lessonFile.js';
import { pathMatcher } from './lessonSelect.js';

/** The key of the findings that have no category. It is no category name (a category is lower-case words), so it never meets one. */
export const NO_CATEGORY = '(none)';

/** What the records of one source (`live` or `backfill`) say about one task. */
export interface SourceMetrics {
  /** Reviews recorded. */
  reviews: number;
  findings: {
    total: number;
    bySeverity: Record<FindingSeverity, number>;
    /** By category; findings without one are under `(none)`. */
    byCategory: Record<string, number>;
  };
  /** Findings without any resolution (fixed, rejected or accepted all close one). */
  openFindings: number;
  /** Per step: the reviews of that step with the verdict `changes`. Only task reviews have a step. In the total, the key is `<issue>/<step>`. */
  fixRounds: Record<string, number>;
  rulings: { total: number; byCost: Record<RulingRecord['costIfWrong'], number> };
  /** The tasks this one is named as the cause of: `issue` is the task that was recorded as the regression. Oldest issue first. */
  origins: { issue: number; causedBy: number; reason?: string }[];
  /** The origins recorded for this task, a regression, whose cause is a task: `issue` is this task and `causedBy` the cause. Oldest cause first. */
  ownOrigins: { issue: number; causedBy: number; reason?: string }[];
  /** Origins recorded for this task whose cause is `unknown` or `none`: they name no task, so they are counted here. */
  unlinkedOrigins: { unknown: number; none: number };
}

/** One task with its live and its imported (`backfill`) numbers. In `Metrics.total`, `issue` is 0 and the numbers are of all tasks. */
export interface TaskMetrics {
  issue: number;
  live: SourceMetrics;
  backfill: SourceMetrics;
}

export interface Metrics {
  /** Every task a record names or is named as the cause of, by issue. */
  tasks: TaskMetrics[];
  total: TaskMetrics;
  /** Categories (not `other`) found in two or more issues, whatever the source of the findings, by category. */
  repeatedCategories: { category: string; issues: number[] }[];
}

const FINDING_SEVERITIES: readonly FindingSeverity[] = [...SEVERITIES, 'unrated'];

/** Counts as a plain own property also for names that are properties of `Object` (`constructor`, `__proto__`). */
function bump(counts: Record<string, number>, key: string, by = 1): void {
  const value = (Object.hasOwn(counts, key) ? (counts[key] as number) : 0) + by;
  Object.defineProperty(counts, key, { value, enumerable: true, writable: true, configurable: true });
}

function emptySource(): SourceMetrics {
  return {
    reviews: 0,
    findings: { total: 0, bySeverity: Object.fromEntries(FINDING_SEVERITIES.map(severity => [severity, 0])) as Record<FindingSeverity, number>, byCategory: {} },
    openFindings: 0,
    fixRounds: {},
    rulings: { total: 0, byCost: Object.fromEntries(COSTS.map(cost => [cost, 0])) as Record<RulingRecord['costIfWrong'], number> },
    origins: [],
    ownOrigins: [],
    unlinkedOrigins: { unknown: 0, none: 0 },
  };
}

const emptyTask = (issue: number): TaskMetrics => ({ issue, live: emptySource(), backfill: emptySource() });

/** Adds `part` to `sum`, with the fix rounds under `<issue>/<step>`. */
function add(sum: SourceMetrics, part: SourceMetrics, issue: number): void {
  sum.reviews += part.reviews;
  sum.findings.total += part.findings.total;
  for (const severity of FINDING_SEVERITIES) sum.findings.bySeverity[severity] += part.findings.bySeverity[severity];
  for (const [category, count] of Object.entries(part.findings.byCategory)) bump(sum.findings.byCategory, category, count);
  sum.openFindings += part.openFindings;
  for (const [step, count] of Object.entries(part.fixRounds)) bump(sum.fixRounds, `${issue}/${step}`, count);
  sum.rulings.total += part.rulings.total;
  for (const cost of COSTS) sum.rulings.byCost[cost] += part.rulings.byCost[cost];
  sum.origins.push(...part.origins);
  sum.ownOrigins.push(...part.ownOrigins);
  sum.unlinkedOrigins.unknown += part.unlinkedOrigins.unknown;
  sum.unlinkedOrigins.none += part.unlinkedOrigins.none;
}

const byIssueThenReason = (a: SourceMetrics['origins'][number], b: SourceMetrics['origins'][number]): number =>
  a.issue - b.issue || (a.reason ?? '').localeCompare(b.reason ?? '');

/** By the task that is the regression, then by its cause, then by the reason: for the origins of the total, and for the ones of a task, which all have its issue. */
const byCauseThenReason = (a: SourceMetrics['ownOrigins'][number], b: SourceMetrics['ownOrigins'][number]): number =>
  a.issue - b.issue || a.causedBy - b.causedBy || (a.reason ?? '').localeCompare(b.reason ?? '');

/** The numbers of all of `tasks` in one, with `issue` 0. */
function totalOf(tasks: readonly TaskMetrics[]): TaskMetrics {
  const total = emptyTask(0);
  for (const each of tasks) {
    add(total.live, each.live, each.issue);
    add(total.backfill, each.backfill, each.issue);
  }
  for (const source of [total.live, total.backfill]) {
    source.origins.sort(byIssueThenReason);
    source.ownOrigins.sort(byCauseThenReason);
  }
  return total;
}

/**
 * What the ledger says, per task and in total, with live and imported records counted apart (each record by its own `source`).
 * Pure; it does not matter in which order the records come, a finding may come before its review. A resolution closes the finding it names
 * (by id) and is counted under the source of that finding.
 * An origin whose cause is a task is kept twice: under the cause (`origins`, the regressions it caused) and under the task it was recorded for (`ownOrigins`).
 * With `only`, the tasks are that one alone (when a record names it), and the total is its numbers; the categories that came back are the ones that involve it.
 */
export function computeMetrics(records: readonly LedgerRecord[], only?: number): Metrics {
  const tasks = new Map<number, TaskMetrics>();
  const task = (issue: number): TaskMetrics => {
    let found = tasks.get(issue);
    if (found === undefined) {
      found = emptyTask(issue);
      tasks.set(issue, found);
    }
    return found;
  };
  const resolved = new Set<string>();
  for (const record of records) if (record.type === 'resolution') resolved.add(record.finding);
  const categoryIssues = new Map<string, Set<number>>();

  for (const record of records) {
    switch (record.type) {
      case 'review': {
        const metrics = task(record.issue)[record.source];
        metrics.reviews += 1;
        if (record.verdict === 'changes' && record.step !== undefined) bump(metrics.fixRounds, record.step);
        break;
      }
      case 'finding': {
        const metrics = task(record.issue)[record.source];
        metrics.findings.total += 1;
        metrics.findings.bySeverity[record.severity] += 1;
        bump(metrics.findings.byCategory, record.category ?? NO_CATEGORY);
        if (!resolved.has(record.id)) metrics.openFindings += 1;
        if (record.category !== undefined && record.category !== 'other') {
          const issues = categoryIssues.get(record.category) ?? new Set<number>();
          categoryIssues.set(record.category, issues.add(record.issue));
        }
        break;
      }
      case 'ruling': {
        const metrics = task(record.issue)[record.source];
        metrics.rulings.total += 1;
        metrics.rulings.byCost[record.costIfWrong] += 1;
        break;
      }
      case 'origin': {
        if (typeof record.causedBy === 'number') {
          const entry = { issue: record.issue, causedBy: record.causedBy, ...(record.reason === undefined ? {} : { reason: record.reason }) };
          task(record.causedBy)[record.source].origins.push(entry);
          task(record.issue)[record.source].ownOrigins.push({ ...entry });
        } else {
          task(record.issue)[record.source].unlinkedOrigins[record.causedBy] += 1;
        }
        break;
      }
      case 'served':
        // A serving names its task, and no number of this table is about it: `lessonMetrics` is.
        task(record.issue);
        break;
      case 'resolution':
        break;
    }
  }

  const ordered = [...tasks.values()].sort((a, b) => a.issue - b.issue);
  for (const each of ordered) {
    for (const source of [each.live, each.backfill]) {
      source.origins.sort(byIssueThenReason);
      source.ownOrigins.sort(byCauseThenReason);
    }
  }
  const shown = only === undefined ? ordered : ordered.filter(each => each.issue === only);

  const repeatedCategories = [...categoryIssues]
    .filter(([, issues]) => issues.size >= 2 && (only === undefined || issues.has(only)))
    .map(([category, issues]) => ({ category, issues: [...issues].sort((a, b) => a - b) }))
    .sort((a, b) => (a.category < b.category ? -1 : a.category > b.category ? 1 : 0));
  return { tasks: shown, total: totalOf(shown), repeatedCategories };
}

/** What the ledger says of one lesson: the tasks it was served to, and the ones among them with a finding of its category and on its paths after that. Both oldest issue first. */
export interface LessonMetrics {
  id: string;
  servedTo: number[];
  /** The tasks the lesson came back in: the ones that were served it and had a later finding of one of its categories on one of its paths. */
  cameBack: number[];
}

/**
 * Per lesson that was served (a `served` record lists it) and is among `lessons`: `servedTo` are the tasks it was served to, once each, and `cameBack` the ones of them with a
 * finding recorded after the first serving to that task (at a later instant) whose category is one of the lesson's and one of whose paths the lesson's patterns match. Both have to
 * match (a finding of the category elsewhere in the repository is no sign that the lesson was not heeded), and they are compared with the categories and the paths the lesson
 * has in `lessons`, which are the ones of the default branch now, not the ones it had when it was served: a lesson that was edited is judged by its present words.
 * A lesson that was served and is not among `lessons` (its file was deleted from the default branch, or does not pass the check any more) has nothing to match against and is not
 * shown; a retired one is. By lesson id; pure, and the order of the records does not matter.
 */
export function lessonMetrics(records: readonly LedgerRecord[], lessons: readonly Lesson[]): LessonMetrics[] {
  const firstServed = new Map<string, Map<number, string>>();
  for (const record of records) {
    if (record.type !== 'served') continue;
    for (const id of record.lessons) {
      const byIssue = firstServed.get(id) ?? new Map<number, string>();
      const earlier = byIssue.get(record.issue);
      if (earlier === undefined || compareAt(record.at, earlier) < 0) byIssue.set(record.issue, record.at);
      firstServed.set(id, byIssue);
    }
  }
  const findings = records.filter((record): record is Extract<LedgerRecord, { type: 'finding' }> => record.type === 'finding');
  const known = new Map<string, Lesson>();
  for (const lesson of lessons) if (!known.has(lesson.id)) known.set(lesson.id, lesson);
  return [...known.values()]
    .filter(lesson => firstServed.has(lesson.id))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map(lesson => {
      const byIssue = firstServed.get(lesson.id)!;
      const matches = pathMatcher(lesson.paths);
      const servedTo = [...byIssue.keys()].sort((a, b) => a - b);
      const cameBack = servedTo.filter(issue =>
        findings.some(found => found.issue === issue && found.category !== undefined && lesson.categories.includes(found.category) && compareAt(found.at, byIssue.get(issue)!) > 0 && found.paths.some(matches)),
      );
      return { id: lesson.id, servedTo, cameBack };
    });
}
