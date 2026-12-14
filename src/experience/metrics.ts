import { COSTS, SEVERITIES, type FindingSeverity, type LedgerRecord, type RulingRecord } from '../core/ledger.js';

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
  sum.unlinkedOrigins.unknown += part.unlinkedOrigins.unknown;
  sum.unlinkedOrigins.none += part.unlinkedOrigins.none;
}

const byIssueThenReason = (a: SourceMetrics['origins'][number], b: SourceMetrics['origins'][number]): number =>
  a.issue - b.issue || (a.reason ?? '').localeCompare(b.reason ?? '');

/**
 * What the ledger says, per task and in total, with live and imported records counted apart (each record by its own `source`).
 * Pure; it does not matter in which order the records come, a finding may come before its review. A resolution closes the finding it names
 * (by id) and is counted under the source of that finding.
 */
export function computeMetrics(records: readonly LedgerRecord[]): Metrics {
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
          task(record.causedBy)[record.source].origins.push({ issue: record.issue, causedBy: record.causedBy, ...(record.reason === undefined ? {} : { reason: record.reason }) });
        } else {
          task(record.issue)[record.source].unlinkedOrigins[record.causedBy] += 1;
        }
        break;
      }
      case 'resolution':
        break;
    }
  }

  const ordered = [...tasks.values()].sort((a, b) => a.issue - b.issue);
  const total = emptyTask(0);
  for (const each of ordered) {
    each.live.origins.sort(byIssueThenReason);
    each.backfill.origins.sort(byIssueThenReason);
    add(total.live, each.live, each.issue);
    add(total.backfill, each.backfill, each.issue);
  }
  total.live.origins.sort(byIssueThenReason);
  total.backfill.origins.sort(byIssueThenReason);

  const repeatedCategories = [...categoryIssues]
    .filter(([, issues]) => issues.size >= 2)
    .map(([category, issues]) => ({ category, issues: [...issues].sort((a, b) => a - b) }))
    .sort((a, b) => (a.category < b.category ? -1 : a.category > b.category ? 1 : 0));
  return { tasks: ordered, total, repeatedCategories };
}
