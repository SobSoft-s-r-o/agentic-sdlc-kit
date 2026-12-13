import type { TrackedTask } from '../tracker/types.js';
import type { TaskState, TaskTypeDef, WaitingOn } from './types.js';

const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;

/**
 * One kind of duration over the tasks that count for it: how many (`n`), the median and the 85th percentile
 * (nearest rank), and how many of those durations were negative (clock skew) and are counted as 0.
 * `medianMs` and `p85Ms` are absent when `n` is 0.
 */
export interface Durations {
  n: number;
  medianMs?: number;
  p85Ms?: number;
  clamped: number;
}

export interface FlowNumbers {
  /** The window: `days` days up to `to` (`now`), both ends included; `from` is its start. ISO 8601. */
  days: number;
  from: string;
  to: string;
  /** Issue creation to Done, for the completed tasks done in the window. */
  leadTime: Durations;
  /** Pull to final merge, for the tasks (not cancelled) whose final PR merged in the window. */
  cycleTime: Durations;
  /** Final merge to Done, for the completed tasks done in the window whose type ends on a deploy. */
  deployWait: Durations;
  /** Completed tasks done in the window, per ISO week (UTC) that overlaps it, oldest first, and per week on average. */
  throughput: { weeks: { week: string; done: number }[]; averagePerWeek: number };
  /** Tasks that are blocked now, by issue number; `sinceMs` is left out when the state does not say since when. */
  blockedNow: { issue: number; title: string; sinceMs?: number; waitingOn: WaitingOn }[];
  /**
   * The time blocked of the completed tasks done in the window: `totalMs` over the `tasks` whose time is
   * known (a task never blocked is known, with 0) and `unknown` tasks whose time the state does not record.
   * `tasks + unknown` is the number of completed tasks done in the window.
   */
  blockedTime: { totalMs: number; tasks: number; unknown: number };
  /** Cancelled tasks done in the window; they count in no other number. */
  cancelled: number;
  /** Completed tasks in the window whose Done time is the issue's `closedAt`, because the state has no `doneAt`. */
  doneFromClosedAt: number;
  /** Completed tasks whose Done time is unknown, so the window cannot place them; they count in no number that needs it. */
  unknownDone: number;
}

/** The time `value` names in ms; `undefined` when it is absent or cannot be read. An unknown time is never 0. */
function parseTime(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? undefined : ms;
}

/** Durations that were collected one by one; a negative one is clamped to 0 and counted. */
function collector(): { add: (startMs: number, endMs: number) => void; result: () => Durations } {
  const values: number[] = [];
  let clamped = 0;
  return {
    add(startMs, endMs) {
      const length = endMs - startMs;
      if (length < 0) clamped++;
      values.push(Math.max(0, length));
    },
    result() {
      const n = values.length;
      if (n === 0) return { n, clamped };
      const sorted = [...values].sort((a, b) => a - b);
      const middle = Math.floor(n / 2);
      const medianMs = n % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
      // Nearest rank: the ceil(0.85 * n)-th smallest, in integers so that 0.85 * 20 cannot come out as 17.000...1.
      const p85Ms = sorted[Math.ceil((85 * n) / 100) - 1];
      return { n, medianMs, p85Ms, clamped };
    },
  };
}

/** Midnight UTC of the Monday of the ISO week that holds `ms`. */
function mondayOf(ms: number): number {
  const date = new Date(ms);
  const midnight = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
  return midnight - ((date.getUTCDay() + 6) % 7) * DAY_MS;
}

/** The ISO week (`YYYY-Www`, UTC) that holds `ms`: the week-year is the year of the week's Thursday. */
function isoWeek(ms: number): string {
  const thursday = mondayOf(ms) + 3 * DAY_MS;
  const year = new Date(thursday).getUTCFullYear();
  const week = Math.floor((thursday - Date.UTC(year, 0, 1)) / WEEK_MS) + 1;
  return `${year}-W${String(week).padStart(2, '0')}`;
}

/**
 * The time a done task spent blocked, in ms; `undefined` when the state does not know it: no `blocked` (the
 * task predates the field), a period whose time cannot be read, or a period still open on a done task.
 * A closed period that runs backwards counts 0.
 */
function timeBlockedMs(state: TaskState): number | undefined {
  if (state.blocked === undefined) return undefined;
  let total = state.blockedMs ?? 0;
  for (const period of state.blocked) {
    const from = parseTime(period.from);
    const to = parseTime(period.to);
    if (from === undefined || to === undefined) return undefined;
    total += Math.max(0, to - from);
  }
  return total;
}

/** How long the task has been blocked, from its open period; `undefined` when there is none or its start cannot be read. */
function blockedSinceMs(state: TaskState, nowMs: number): number | undefined {
  const open = state.blocked?.filter(period => period.to === undefined).at(-1);
  const from = parseTime(open?.from);
  return from === undefined ? undefined : Math.max(0, nowMs - from);
}

/**
 * Flow numbers for the `days` days up to `now`, from tasks as the tracker scan reads them. Pure: it reads no
 * tracker and no clock. A time that cannot be read is unknown, never 0: the duration it ends is left out, and
 * nothing else counts it. A Done time after `now` (a clock that is ahead of ours) is taken as `now`. `types`
 * says which task types end on a deploy; a task of a type it lacks has no deploy wait.
 *
 * @throws RangeError when `now` is not a time or `days` is not a positive whole number.
 */
export function computeFlow(
  tasks: TrackedTask[],
  types: ReadonlyMap<string, TaskTypeDef>,
  now: string,
  days: number,
): FlowNumbers {
  const nowMs = Date.parse(now);
  if (Number.isNaN(nowMs)) throw new RangeError(`now is not a time: "${now}"`);
  if (!Number.isInteger(days) || days < 1) throw new RangeError(`days must be a positive whole number, not ${days}`);
  const startMs = nowMs - days * DAY_MS;
  const inWindow = (ms: number): boolean => ms >= startMs && ms <= nowMs;

  const weeks = new Map<string, number>();
  for (let monday = mondayOf(startMs); monday <= nowMs; monday += WEEK_MS) weeks.set(isoWeek(monday), 0);

  const leadTime = collector();
  const cycleTime = collector();
  const deployWait = collector();
  const blockedNow: FlowNumbers['blockedNow'] = [];
  const blockedTime = { totalMs: 0, tasks: 0, unknown: 0 };
  let cancelled = 0;
  let doneFromClosedAt = 0;
  let unknownDone = 0;
  let completedInWindow = 0;

  for (const task of tasks) {
    const { state } = task;
    const isCancelled = state.outcome === 'cancelled';

    if (state.status === 'blocked') {
      const sinceMs = blockedSinceMs(state, nowMs);
      blockedNow.push({
        issue: task.issue,
        title: task.title,
        ...(sinceMs === undefined ? {} : { sinceMs }),
        waitingOn: state.waitingOn,
      });
    }

    // Cycle time ends at the final merge, which a task has before it is done: it does not need a Done time.
    const pulledMs = parseTime(state.pulledAt);
    const mergedMs = parseTime(state.finalMergedAt);
    if (!isCancelled && pulledMs !== undefined && mergedMs !== undefined && inWindow(mergedMs)) {
      cycleTime.add(pulledMs, mergedMs);
    }

    if (state.status !== 'done') continue;

    const usesClosedAt = state.doneAt === undefined;
    const readDoneMs = parseTime(state.doneAt ?? task.issueClosedAt);
    if (readDoneMs === undefined) {
      // A cancelled task is in no number but its own count, which needs a time: it is not an unknown done.
      if (!isCancelled) unknownDone++;
      continue;
    }
    // A Done time after now comes from a clock that is ahead of ours (GitHub's): the task is done, so it is
    // in the window, and its durations end at now.
    const doneMs = Math.min(readDoneMs, nowMs);
    if (!inWindow(doneMs)) continue;
    if (isCancelled) {
      cancelled++;
      continue;
    }

    completedInWindow++;
    if (usesClosedAt) doneFromClosedAt++;
    const week = isoWeek(doneMs);
    weeks.set(week, (weeks.get(week) ?? 0) + 1);

    const createdMs = parseTime(task.issueCreatedAt);
    if (createdMs !== undefined) leadTime.add(createdMs, doneMs);
    if (mergedMs !== undefined && types.get(state.type)?.endsOn === 'deploy') deployWait.add(mergedMs, doneMs);

    const blockedMs = timeBlockedMs(state);
    if (blockedMs === undefined) {
      blockedTime.unknown++;
    } else {
      blockedTime.totalMs += blockedMs;
      blockedTime.tasks++;
    }
  }

  blockedNow.sort((a, b) => a.issue - b.issue);

  return {
    days,
    from: new Date(startMs).toISOString(),
    to: new Date(nowMs).toISOString(),
    leadTime: leadTime.result(),
    cycleTime: cycleTime.result(),
    deployWait: deployWait.result(),
    throughput: {
      weeks: [...weeks].map(([week, done]) => ({ week, done })),
      // done / (days / 7), in integers, rounded half up to one decimal.
      averagePerWeek: Math.round((completedInWindow * 70) / days) / 10,
    },
    blockedNow,
    blockedTime,
    cancelled,
    doneFromClosedAt,
    unknownDone,
  };
}
