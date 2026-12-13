import { describe, expect, it } from 'vitest';
import { computeFlow } from '../../src/core/flowNumbers.js';
import { newTask } from '../../src/core/stateMachine.js';
import { BUILTIN_TYPES } from '../../src/core/taskTypes.js';
import type { TaskState, TaskTypeDef } from '../../src/core/types.js';
import type { TrackedTask } from '../../src/tracker/types.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** A Sunday, ISO week 2026-W50. A 28-day window then starts on Sunday 2026-11-15 12:00, in 2026-W46. */
const NOW = '2026-12-13T12:00:00.000Z';
const DAYS = 28;
const FROM = '2026-11-15T12:00:00.000Z';

/** `at('12-01T12:00')` is `2026-12-01T12:00:00.000Z`. */
const at = (monthDayTime: string): string => `2026-${monthDayTime}:00.000Z`;

const TYPES: ReadonlyMap<string, TaskTypeDef> = new Map(BUILTIN_TYPES.map(def => [def.id, def]));

interface Times {
  created?: string;
  closed?: string;
}

/** A scanned task of built-in type `typeId`: the new-task state with `state` laid over it, and the issue's times. */
function task(issue: number, typeId: string, state: Partial<TaskState> = {}, times: Times = {}): TrackedTask {
  const def = TYPES.get(typeId);
  if (!def) throw new Error(`no built-in type ${typeId}`);
  const base = newTask({ issue, type: def, summary: `task ${issue}`, now: at('11-01T00:00') });
  const merged: TaskState = { ...base, ...state };
  return {
    issue,
    title: `Task ${issue}`,
    issueOpen: merged.status !== 'done',
    ...(times.created === undefined ? {} : { issueCreatedAt: times.created }),
    ...(times.closed === undefined ? {} : { issueClosedAt: times.closed, closeReason: 'completed' as const }),
    state: merged,
    stateCommentId: `comment-${issue}`,
    stateCommentUpdatedAt: base.updatedAt,
    stateCommentBody: '',
    labels: ['sdlc:task'],
  };
}

/** A completed task of type `typeId` that was created at `created` and done at `doneAt`, with a known (empty) time blocked. */
const completed = (issue: number, created: string, doneAt: string, typeId = 'tooling'): TrackedTask =>
  task(issue, typeId, { status: 'done', outcome: 'completed', doneAt }, { created });

/**
 * The fixed set of 8 tasks. Window: 28 days to Sunday 2026-12-13 12:00.
 *
 *  #1 new-style feature: all times recorded, blocked 1 day + 6 hours, and 1 hour pushed out of the capped list
 *  #2 feature from before the change: no `doneAt`, no `blocked`, only the issue's `closedAt`
 *  #3 cancelled feature (it had a final PR): counts only as cancelled
 *  #4 tooling task: ends on a merge, so no deploy wait
 *  #5 analysis task: no PR, so no cycle time; blocked 12 hours
 *  #6 feature blocked now since 12-12 12:00, waiting on the owner
 *  #7 tooling task whose `pulledAt` is a day after its `finalMergedAt` (clock skew)
 *  #8 done feature with neither `doneAt` nor `closedAt`
 */
function eightTasks(): TrackedTask[] {
  return [
    task(
      1,
      'feature',
      {
        status: 'done',
        outcome: 'completed',
        pulledAt: at('11-25T12:00'),
        finalMergedAt: at('12-01T12:00'),
        doneAt: at('12-03T12:00'),
        blocked: [
          { from: at('11-26T12:00'), to: at('11-27T12:00'), waitingOn: 'owner' },
          { from: at('11-28T00:00'), to: at('11-28T06:00'), waitingOn: 'external' },
        ],
        blockedMs: HOUR,
      },
      { created: at('11-20T12:00') },
    ),
    task(
      2,
      'feature',
      { status: 'done', outcome: 'completed', finalMergedAt: at('12-05T12:00'), blocked: undefined },
      { created: at('11-10T12:00'), closed: at('12-08T12:00') },
    ),
    task(
      3,
      'feature',
      {
        status: 'done',
        outcome: 'cancelled',
        pulledAt: at('11-20T12:00'),
        finalMergedAt: at('11-30T12:00'),
        doneAt: at('12-02T12:00'),
      },
      { created: at('11-01T12:00') },
    ),
    task(
      4,
      'tooling',
      {
        status: 'done',
        outcome: 'completed',
        pulledAt: at('12-04T00:00'),
        finalMergedAt: at('12-05T00:00'),
        doneAt: at('12-05T00:00'),
      },
      { created: at('12-01T00:00') },
    ),
    task(
      5,
      'analysis',
      {
        status: 'done',
        outcome: 'completed',
        doneAt: at('12-10T12:00'),
        blocked: [{ from: at('12-08T12:00'), to: at('12-09T00:00'), waitingOn: 'owner' }],
      },
      { created: at('12-07T12:00') },
    ),
    task(
      6,
      'feature',
      {
        status: 'blocked',
        waitingOn: 'owner',
        phase: 'implementation',
        pulledAt: at('12-08T12:00'),
        blocked: [{ from: at('12-12T12:00'), waitingOn: 'owner' }],
      },
      { created: at('12-01T12:00') },
    ),
    task(
      7,
      'tooling',
      {
        status: 'done',
        outcome: 'completed',
        pulledAt: at('12-06T12:00'),
        finalMergedAt: at('12-05T12:00'),
        doneAt: at('12-05T12:00'),
      },
      { created: at('11-30T12:00') },
    ),
    task(8, 'feature', { status: 'done', outcome: 'completed' }, { created: at('11-12T12:00') }),
  ];
}

const flowOf = (tasks: TrackedTask[], days = DAYS, now = NOW) => computeFlow(tasks, TYPES, now, days);

describe('computeFlow, the fixed set of 8 tasks', () => {
  const flow = flowOf(eightTasks());

  it('reports the window as the ISO times of its start and of now', () => {
    expect(flow.days).toBe(28);
    expect(flow.from).toBe(FROM);
    expect(flow.to).toBe(NOW);
  });

  it('lead time (n = 5, odd): creation to Done for the completed tasks that were done in the window', () => {
    // #4 4d, #5 3d, #7 5d, #1 13d, #2 28d; #3 is cancelled, #6 is open, #8 has no done time.
    expect(flow.leadTime).toEqual({ n: 5, medianMs: 5 * DAY, p85Ms: 28 * DAY, clamped: 0 });
  });

  it('cycle time (n = 3): pull to final merge, and a skewed task is clamped to 0 and counted', () => {
    // #7 is -1d clamped to 0, #4 1d, #1 6d. #2 has no pulledAt, #5 has no PR, #3 is cancelled.
    expect(flow.cycleTime).toEqual({ n: 3, medianMs: 1 * DAY, p85Ms: 6 * DAY, clamped: 1 });
  });

  it('deploy wait (n = 2, even): final merge to Done for the completed tasks of a type that ends on a deploy', () => {
    // #1 2d, #2 3d (from the issue's closedAt). #4 and #7 end on a merge, #5 has no PR, #3 is cancelled.
    expect(flow.deployWait).toEqual({ n: 2, medianMs: 2.5 * DAY, p85Ms: 3 * DAY, clamped: 0 });
  });

  it('throughput: one entry per ISO week of the window, oldest first, with the empty weeks', () => {
    expect(flow.throughput).toEqual({
      weeks: [
        { week: '2026-W46', done: 0 },
        { week: '2026-W47', done: 0 },
        { week: '2026-W48', done: 0 },
        { week: '2026-W49', done: 3 }, // #1 (Thu 12-03), #4 and #7 (Sat 12-05)
        { week: '2026-W50', done: 2 }, // #2 (Tue 12-08), #5 (Thu 12-10)
      ],
      // 5 tasks in 28/7 = 4 weeks is 1.25, which rounds half up.
      averagePerWeek: 1.3,
    });
  });

  it('counts the cancelled task, the Done time taken from closedAt and the done task with no time', () => {
    expect(flow.cancelled).toBe(1);
    expect(flow.doneFromClosedAt).toBe(1);
    expect(flow.unknownDone).toBe(1);
  });

  it('lists the task blocked now, with how long and on whom', () => {
    expect(flow.blockedNow).toEqual([{ issue: 6, title: 'Task 6', sinceMs: DAY, waitingOn: 'owner' }]);
  });

  it('adds up the time blocked of the completed tasks and counts the tasks whose time is unknown', () => {
    // #1 1d + 6h + 1h pushed out, #5 12h, #4 and #7 never blocked. #2 predates the field: unknown, not 0.
    expect(flow.blockedTime).toEqual({ totalMs: DAY + 6 * HOUR + HOUR + 12 * HOUR, tasks: 4, unknown: 1 });
  });

  it('is the whole result', () => {
    expect(flow).toEqual({
      days: 28,
      from: FROM,
      to: NOW,
      leadTime: { n: 5, medianMs: 5 * DAY, p85Ms: 28 * DAY, clamped: 0 },
      cycleTime: { n: 3, medianMs: 1 * DAY, p85Ms: 6 * DAY, clamped: 1 },
      deployWait: { n: 2, medianMs: 2.5 * DAY, p85Ms: 3 * DAY, clamped: 0 },
      throughput: {
        weeks: [
          { week: '2026-W46', done: 0 },
          { week: '2026-W47', done: 0 },
          { week: '2026-W48', done: 0 },
          { week: '2026-W49', done: 3 },
          { week: '2026-W50', done: 2 },
        ],
        averagePerWeek: 1.3,
      },
      blockedNow: [{ issue: 6, title: 'Task 6', sinceMs: DAY, waitingOn: 'owner' }],
      blockedTime: { totalMs: 154_800_000, tasks: 4, unknown: 1 },
      cancelled: 1,
      doneFromClosedAt: 1,
      unknownDone: 1,
    });
  });

  it('leaves out tasks outside the window, and does not change its input', () => {
    const tasks = eightTasks();
    const before = JSON.stringify(tasks);
    const outside = [
      // done a millisecond before the window starts
      completed(21, at('11-01T00:00'), '2026-11-15T11:59:59.999Z', 'feature'),
      // cancelled long ago
      task(23, 'feature', { status: 'done', outcome: 'cancelled', doneAt: at('10-01T00:00') }, { created: at('09-01T00:00') }),
      // merged and done before the window
      task(
        24,
        'feature',
        { status: 'done', outcome: 'completed', pulledAt: at('10-01T00:00'), finalMergedAt: at('10-10T00:00'), doneAt: at('10-12T00:00') },
        { created: at('09-01T00:00') },
      ),
    ];
    expect(flowOf([...tasks, ...outside])).toEqual(flow);
    expect(JSON.stringify(tasks)).toBe(before);
  });
});

describe('computeFlow statistics', () => {
  /** Completed tasks created `created` and done `d` days later, for each `d`, all done in the window. */
  const leadOf = (...days: number[]): TrackedTask[] =>
    days.map((d, i) => completed(100 + i, at('11-20T00:00'), new Date(Date.parse(at('11-20T00:00')) + d * DAY).toISOString()));

  it('no tasks: n is 0 and there is no median or percentile', () => {
    expect(flowOf([]).leadTime).toStrictEqual({ n: 0, clamped: 0 });
    expect(flowOf([]).cycleTime).toStrictEqual({ n: 0, clamped: 0 });
    expect(flowOf([]).deployWait).toStrictEqual({ n: 0, clamped: 0 });
  });

  it('n = 1: both are the one value', () => {
    expect(flowOf(leadOf(3)).leadTime).toEqual({ n: 1, medianMs: 3 * DAY, p85Ms: 3 * DAY, clamped: 0 });
  });

  it('n = 2: the median is the mean of the two and the 85th percentile is the larger', () => {
    expect(flowOf(leadOf(4, 1)).leadTime).toEqual({ n: 2, medianMs: 2.5 * DAY, p85Ms: 4 * DAY, clamped: 0 });
  });

  it('n = 7, in any order: median is the 4th, the 85th percentile is the 6th smallest (ceil(0.85 * 7) = 6)', () => {
    expect(flowOf(leadOf(7, 1, 5, 3, 2, 6, 4)).leadTime).toEqual({ n: 7, medianMs: 4 * DAY, p85Ms: 6 * DAY, clamped: 0 });
  });

  it('n = 20: the 85th percentile is the 17th smallest, where 0.85 * 20 is exactly 17', () => {
    const days = Array.from({ length: 20 }, (_, i) => i + 1);
    expect(flowOf(leadOf(...days)).leadTime).toEqual({ n: 20, medianMs: 10.5 * DAY, p85Ms: 17 * DAY, clamped: 0 });
  });

  it('a negative duration is 0 and counted, and a duration of 0 is not counted as clamped', () => {
    const tasks = [
      completed(1, at('12-05T00:00'), at('12-04T00:00')), // created after done: -1d
      completed(2, at('12-04T00:00'), at('12-04T00:00')), // 0
      completed(3, at('12-01T00:00'), at('12-03T00:00')), // 2d
    ];
    expect(flowOf(tasks).leadTime).toEqual({ n: 3, medianMs: 0, p85Ms: 2 * DAY, clamped: 1 });
  });
});

describe('computeFlow window', () => {
  it('counts a task done exactly at the start of the window and exactly at now, not a millisecond before the start', () => {
    const tasks = [
      completed(1, at('11-01T00:00'), FROM),
      completed(2, at('11-01T00:00'), NOW),
      completed(3, at('11-01T00:00'), '2026-11-15T11:59:59.999Z'),
    ];
    const flow = flowOf(tasks);
    expect(flow.leadTime.n).toBe(2);
    expect(flow.throughput.weeks.reduce((sum, w) => sum + w.done, 0)).toBe(2);
  });

  it('treats a done time after now (the clock of GitHub is ahead) as now: the task is in the window and its durations end at now', () => {
    // Done a millisecond and a day after now. Created 10 days before now; the feature's final PR merged 3 days before now.
    const aheadByMs = task(
      1,
      'feature',
      { status: 'done', outcome: 'completed', finalMergedAt: at('12-10T12:00'), doneAt: '2026-12-13T12:00:00.001Z' },
      { created: at('12-03T12:00') },
    );
    const aheadByDay = task(
      2,
      'feature',
      { status: 'done', outcome: 'completed', finalMergedAt: at('12-10T12:00'), doneAt: at('12-14T12:00') },
      { created: at('12-03T12:00') },
    );
    const flow = flowOf([aheadByMs, aheadByDay]);
    expect(flow.leadTime).toEqual({ n: 2, medianMs: 10 * DAY, p85Ms: 10 * DAY, clamped: 0 });
    expect(flow.deployWait).toEqual({ n: 2, medianMs: 3 * DAY, p85Ms: 3 * DAY, clamped: 0 });
    // Both are in W50, the week of now, and in the average.
    expect(flow.throughput.weeks.at(-1)).toEqual({ week: '2026-W50', done: 2 });
    expect(flow.throughput.averagePerWeek).toBe(0.5);
    expect(flow.blockedTime).toEqual({ totalMs: 0, tasks: 2, unknown: 0 });
    expect(flow.unknownDone).toBe(0);
  });

  it('treats a close time after now, used for a task with no doneAt, as now too, and counts the fallback', () => {
    const t = task(1, 'feature', { status: 'done', outcome: 'completed' }, { created: at('12-03T12:00'), closed: at('12-14T00:00') });
    const flow = flowOf([t]);
    expect(flow.leadTime).toEqual({ n: 1, medianMs: 10 * DAY, p85Ms: 10 * DAY, clamped: 0 });
    expect(flow.doneFromClosedAt).toBe(1);
  });

  it('counts a cancelled task whose done time is after now as cancelled', () => {
    const t = task(1, 'feature', { status: 'done', outcome: 'cancelled', doneAt: at('12-14T00:00') }, { created: at('12-01T00:00') });
    const flow = flowOf([t]);
    expect(flow.cancelled).toBe(1);
    expect(flow.unknownDone).toBe(0);
  });

  it('puts a task in cycle time by its final merge, not its done time', () => {
    const merged = (issue: number, mergedAt: string, doneAt: string): TrackedTask =>
      task(
        issue,
        'feature',
        { status: 'done', outcome: 'completed', pulledAt: at('11-01T00:00'), finalMergedAt: mergedAt, doneAt },
        { created: at('10-01T00:00') },
      );
    const flow = flowOf([
      merged(1, at('11-10T00:00'), at('12-01T00:00')), // merged before the window, done inside it
      merged(2, at('12-01T00:00'), '2026-12-14T00:00:00.000Z'), // merged inside the window, done after now: done at now
    ]);
    expect(flow.cycleTime.n).toBe(1);
    expect(flow.cycleTime.medianMs).toBe(30 * DAY);
    // Both are done in the window, the second at now: 21 days and 12.5 days from their merges.
    expect(flow.leadTime.n).toBe(2);
    expect(flow.deployWait).toEqual({ n: 2, medianMs: ((21 + 12.5) / 2) * DAY, p85Ms: 21 * DAY, clamped: 0 });
  });

  it('counts a task awaiting deployment in cycle time only: it has no done time', () => {
    const waiting = task(
      1,
      'feature',
      { status: 'awaiting_deployment', pulledAt: at('12-01T00:00'), finalMergedAt: at('12-03T00:00') },
      { created: at('11-20T00:00') },
    );
    const flow = flowOf([waiting]);
    expect(flow.cycleTime).toEqual({ n: 1, medianMs: 2 * DAY, p85Ms: 2 * DAY, clamped: 0 });
    expect(flow.leadTime.n).toBe(0);
    expect(flow.deployWait.n).toBe(0);
    expect(flow.unknownDone).toBe(0);
  });

  it('counts a cancelled task only in the window, and in no duration', () => {
    const cancelled = (issue: number, doneAt: string): TrackedTask =>
      task(
        issue,
        'feature',
        { status: 'done', outcome: 'cancelled', pulledAt: at('11-20T00:00'), finalMergedAt: at('11-25T00:00'), doneAt },
        { created: at('11-01T00:00') },
      );
    const flow = flowOf([cancelled(1, at('12-01T00:00')), cancelled(2, at('11-01T00:00'))]);
    expect(flow.cancelled).toBe(1);
    expect(flow.leadTime.n).toBe(0);
    expect(flow.cycleTime.n).toBe(0);
    expect(flow.deployWait.n).toBe(0);
    expect(flow.throughput.averagePerWeek).toBe(0);
  });

  it('rounds the weekly average to one decimal: 7 tasks in 30 days is 1.6', () => {
    const tasks = Array.from({ length: 7 }, (_, i) => completed(i + 1, at('11-20T00:00'), at(`12-0${i + 1}T00:00`)));
    expect(flowOf(tasks, 30).throughput.averagePerWeek).toBe(1.6);
  });

  it('names ISO weeks across the year boundary, in UTC', () => {
    // 2026 starts on a Thursday, so it has 53 ISO weeks and Fri 2027-01-01 is in 2026-W53.
    const flow = flowOf(
      [completed(1, '2026-12-01T00:00:00.000Z', '2027-01-01T08:00:00.000Z'), completed(2, '2026-12-01T00:00:00.000Z', '2027-01-04T00:00:00.000Z')],
      14,
      '2027-01-05T12:00:00.000Z',
    );
    expect(flow.from).toBe('2026-12-22T12:00:00.000Z');
    expect(flow.throughput.weeks).toEqual([
      { week: '2026-W52', done: 0 },
      { week: '2026-W53', done: 1 },
      { week: '2027-W01', done: 1 },
    ]);
    // Mon 2025-12-29 is the first day of 2026-W01.
    const early = flowOf([], 7, '2026-01-04T12:00:00.000Z');
    expect(early.throughput.weeks.map(w => w.week)).toEqual(['2025-W52', '2026-W01']);
  });

  it('refuses a now it cannot read and a window that is not a positive whole number of days', () => {
    expect(() => computeFlow([], TYPES, 'not a time', 30)).toThrow(RangeError);
    expect(() => computeFlow([], TYPES, NOW, 0)).toThrow(RangeError);
    expect(() => computeFlow([], TYPES, NOW, -3)).toThrow(RangeError);
    expect(() => computeFlow([], TYPES, NOW, 1.5)).toThrow(RangeError);
  });
});

describe('computeFlow done time', () => {
  it('takes doneAt over the issue closedAt, and counts the closedAt fallback only when it is used', () => {
    const both = task(
      1,
      'feature',
      { status: 'done', outcome: 'completed', doneAt: at('12-01T00:00') },
      { created: at('11-20T00:00'), closed: at('12-09T00:00') },
    );
    const flow = flowOf([both]);
    expect(flow.leadTime.medianMs).toBe(11 * DAY);
    expect(flow.doneFromClosedAt).toBe(0);
  });

  it('does not count the closedAt fallback of a task outside the window', () => {
    const old = task(1, 'feature', { status: 'done', outcome: 'completed' }, { created: at('08-01T00:00'), closed: at('09-01T00:00') });
    expect(flowOf([old]).doneFromClosedAt).toBe(0);
  });

  it('counts a done task with an unreadable doneAt as unknown, and does not fall back to closedAt', () => {
    const bad = task(
      1,
      'feature',
      { status: 'done', outcome: 'completed', doneAt: 'yesterday' },
      { created: at('11-20T00:00'), closed: at('12-01T00:00') },
    );
    const flow = flowOf([bad]);
    expect(flow.unknownDone).toBe(1);
    expect(flow.doneFromClosedAt).toBe(0);
    expect(flow.leadTime.n).toBe(0);
    expect(flow.throughput.averagePerWeek).toBe(0);
  });

  it('counts a done task with an unreadable closedAt and no doneAt as unknown', () => {
    const bad = task(1, 'feature', { status: 'done', outcome: 'completed' }, { created: at('11-20T00:00'), closed: 'garbage' });
    const flow = flowOf([bad]);
    expect(flow.unknownDone).toBe(1);
    expect(flow.doneFromClosedAt).toBe(0);
  });

  it('counts a cancelled task with no readable done time nowhere: not as cancelled, not as unknown done', () => {
    const none = task(1, 'feature', { status: 'done', outcome: 'cancelled' }, { created: at('11-20T00:00') });
    const unreadable = task(2, 'feature', { status: 'done', outcome: 'cancelled', doneAt: 'yesterday' }, { created: at('11-20T00:00') });
    const badClose = task(3, 'feature', { status: 'done', outcome: 'cancelled' }, { created: at('11-20T00:00'), closed: 'garbage' });
    const flow = flowOf([none, unreadable, badClose]);
    expect(flow.unknownDone).toBe(0);
    expect(flow.cancelled).toBe(0);
    expect(flow.doneFromClosedAt).toBe(0);
  });

  it('counts only the completed tasks in unknownDone when a cancelled one has no done time either', () => {
    const cancelled = task(1, 'feature', { status: 'done', outcome: 'cancelled' }, { created: at('11-20T00:00') });
    const completedNoTime = task(2, 'feature', { status: 'done', outcome: 'completed' }, { created: at('11-20T00:00') });
    expect(flowOf([cancelled, completedNoTime]).unknownDone).toBe(1);
  });

  it('still counts the cycle time of a done task whose done time is unknown: its end is the final merge', () => {
    const t = task(
      1,
      'feature',
      { status: 'done', outcome: 'completed', pulledAt: at('12-01T00:00'), finalMergedAt: at('12-04T00:00') },
      { created: at('11-20T00:00') },
    );
    const flow = flowOf([t]);
    expect(flow.unknownDone).toBe(1);
    expect(flow.cycleTime).toEqual({ n: 1, medianMs: 3 * DAY, p85Ms: 3 * DAY, clamped: 0 });
    expect(flow.leadTime.n).toBe(0);
    expect(flow.deployWait.n).toBe(0);
  });
});

describe('computeFlow unknown times', () => {
  const doneAt = at('12-05T00:00');

  it('leaves a task with no or an unreadable creation time out of lead time, but not out of throughput', () => {
    const noCreated = task(1, 'feature', { status: 'done', outcome: 'completed', doneAt });
    const badCreated = task(2, 'feature', { status: 'done', outcome: 'completed', doneAt }, { created: 'soon' });
    const flow = flowOf([noCreated, badCreated]);
    expect(flow.leadTime).toStrictEqual({ n: 0, clamped: 0 });
    expect(flow.throughput.weeks.reduce((sum, w) => sum + w.done, 0)).toBe(2);
  });

  it('leaves a task with an unreadable pulledAt or finalMergedAt out of cycle time', () => {
    const badPull = task(1, 'feature', { status: 'done', outcome: 'completed', doneAt, pulledAt: 'x', finalMergedAt: at('12-04T00:00') });
    const badMerge = task(2, 'feature', { status: 'done', outcome: 'completed', doneAt, pulledAt: at('12-01T00:00'), finalMergedAt: 'x' });
    expect(flowOf([badPull, badMerge]).cycleTime).toStrictEqual({ n: 0, clamped: 0 });
  });

  it('leaves a task with an unreadable finalMergedAt out of deploy wait', () => {
    const badMerge = task(1, 'feature', { status: 'done', outcome: 'completed', doneAt, finalMergedAt: 'x' }, { created: at('11-20T00:00') });
    const flow = flowOf([badMerge]);
    expect(flow.deployWait).toStrictEqual({ n: 0, clamped: 0 });
    expect(flow.leadTime.n).toBe(1);
  });

  it('leaves a task of a type that is not in the registry out of deploy wait, but not out of lead time or throughput', () => {
    const t = task(
      1,
      'feature',
      { status: 'done', outcome: 'completed', doneAt, finalMergedAt: at('12-04T00:00') },
      { created: at('11-20T00:00') },
    );
    const noFeature: ReadonlyMap<string, TaskTypeDef> = new Map([...TYPES].filter(([id]) => id !== 'feature'));
    const flow = computeFlow([t], noFeature, NOW, DAYS);
    expect(flow.deployWait.n).toBe(0);
    expect(flow.leadTime.n).toBe(1);
    expect(flow.throughput.averagePerWeek).toBe(0.3);
  });

  it('does not count a task done outside the window in deploy wait', () => {
    const t = task(
      1,
      'feature',
      { status: 'done', outcome: 'completed', doneAt: at('10-05T00:00'), finalMergedAt: at('10-04T00:00') },
      { created: at('09-20T00:00') },
    );
    expect(flowOf([t]).deployWait.n).toBe(0);
  });
});

describe('computeFlow blocked', () => {
  const doneAt = at('12-05T00:00');
  const period = (from: string, to?: string) => ({ from, ...(to === undefined ? {} : { to }), waitingOn: 'owner' as const });
  const done = (issue: number, state: Partial<TaskState>): TrackedTask =>
    task(issue, 'feature', { status: 'done', outcome: 'completed', doneAt, ...state });

  it('adds blockedMs to the closed periods, and a task that was never blocked is known to be 0', () => {
    const flow = flowOf([
      done(1, { blocked: [period(at('12-01T00:00'), at('12-01T06:00'))], blockedMs: 2 * HOUR }),
      done(2, { blocked: [] }),
    ]);
    expect(flow.blockedTime).toEqual({ totalMs: 8 * HOUR, tasks: 2, unknown: 0 });
  });

  it('reports a task with no blocked field as unknown, never 0, even when blockedMs is there', () => {
    const flow = flowOf([done(1, { blocked: undefined, blockedMs: 5 * HOUR })]);
    expect(flow.blockedTime).toEqual({ totalMs: 0, tasks: 0, unknown: 1 });
  });

  it('reports a task with an unreadable period time as unknown and adds nothing of it', () => {
    const flow = flowOf([
      done(1, { blocked: [period(at('12-01T00:00'), at('12-01T06:00')), period('then', at('12-02T00:00'))] }),
      done(2, { blocked: [period(at('12-01T00:00'), 'later')] }),
      done(3, { blocked: [period(at('12-01T00:00'), at('12-01T01:00'))] }),
    ]);
    expect(flow.blockedTime).toEqual({ totalMs: HOUR, tasks: 1, unknown: 2 });
  });

  it('counts a period that runs backwards as 0, not as unknown', () => {
    const flow = flowOf([done(1, { blocked: [period(at('12-02T00:00'), at('12-01T00:00'))] })]);
    expect(flow.blockedTime).toEqual({ totalMs: 0, tasks: 1, unknown: 0 });
  });

  it('reports a done task that still has an open period as unknown', () => {
    const flow = flowOf([done(1, { blocked: [period(at('12-01T00:00'))] })]);
    expect(flow.blockedTime).toEqual({ totalMs: 0, tasks: 0, unknown: 1 });
  });

  it('counts only the completed tasks done in the window, not cancelled ones or ones outside it', () => {
    const flow = flowOf([
      done(1, { blocked: [period(at('12-01T00:00'), at('12-01T03:00'))] }),
      task(2, 'feature', { status: 'done', outcome: 'cancelled', doneAt, blocked: [period(at('12-01T00:00'), at('12-02T00:00'))] }),
      done(3, { doneAt: at('10-01T00:00'), blocked: [period(at('09-01T00:00'), at('09-02T00:00'))] }),
      done(4, { doneAt: at('10-01T00:00'), blocked: undefined }),
    ]);
    expect(flow.blockedTime).toEqual({ totalMs: 3 * HOUR, tasks: 1, unknown: 0 });
  });

  describe('blockedNow', () => {
    const blockedTask = (issue: number, state: Partial<TaskState>): TrackedTask =>
      task(issue, 'feature', { status: 'blocked', waitingOn: 'external', ...state });

    it('takes waitingOn from the state and the time from the open period', () => {
      const flow = flowOf([
        blockedTask(7, { waitingOn: 'agent', blocked: [period(at('12-01T00:00'), at('12-02T00:00')), period(at('12-13T06:00'))] }),
      ]);
      expect(flow.blockedNow).toEqual([{ issue: 7, title: 'Task 7', sinceMs: 6 * HOUR, waitingOn: 'agent' }]);
    });

    it('leaves sinceMs out when there is no open period, no blocked field or an unreadable start', () => {
      const flow = flowOf([
        blockedTask(1, { blocked: [] }),
        blockedTask(2, { blocked: undefined }),
        blockedTask(3, { blocked: [period('since a while')] }),
        blockedTask(4, { blocked: [period(at('12-01T00:00'), at('12-02T00:00'))] }),
      ]);
      expect(flow.blockedNow.map(b => b.issue)).toEqual([1, 2, 3, 4]);
      for (const entry of flow.blockedNow) {
        expect(entry.sinceMs).toBeUndefined();
        expect(entry.waitingOn).toBe('external');
      }
    });

    it('shows a start in the future as 0, never a negative', () => {
      const flow = flowOf([blockedTask(1, { blocked: [period('2026-12-14T00:00:00.000Z')] })]);
      expect(flow.blockedNow[0].sinceMs).toBe(0);
    });

    it('lists blocked tasks by issue number, whatever their age, and no task that is not blocked', () => {
      const flow = flowOf([
        blockedTask(9, { blocked: [period(at('08-01T00:00'))] }),
        task(5, 'feature', { status: 'in_progress', blocked: [period(at('12-01T00:00'))] }),
        blockedTask(3, { blocked: [period(at('12-12T00:00'))] }),
      ]);
      expect(flow.blockedNow.map(b => b.issue)).toEqual([3, 9]);
    });
  });
});
