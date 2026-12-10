import { describe, expect, it } from 'vitest';
import { holdsSlot, pullLosers, readyQueue, WIP_COLUMN_LABELS, wipCounts } from '../../src/core/flow.js';
import { applyEvent, newTask } from '../../src/core/stateMachine.js';
import { BUILTIN_TYPES } from '../../src/core/taskTypes.js';
import type { Approval, FlowConfig, TaskEvent, TaskState, TaskTypeDef } from '../../src/core/types.js';
import { READY } from '../support/ready.js';

/** ISO timestamp `n` seconds after a fixed origin; lets tests state ordering explicitly. */
const ts = (n: number): string => new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString();

/** A built-in type as `typeRegistry` makes it when `flow` is configured: a commitment point where there is a `planning` phase. */
const typeDef = (id: string): TaskTypeDef => {
  const def = BUILTIN_TYPES.find(t => t.id === id);
  if (!def) throw new Error(`no built-in type ${id}`);
  return { ...def, commitment: def.phases.includes('planning') };
};

/** A custom type whose last phase is `planning`: the pull keeps it in that phase. */
const planOnly: TaskTypeDef = {
  id: 'plan-only',
  label: 'Plan only',
  phases: ['intake', 'planning'],
  endsOn: 'merge',
  requiresBeforeReview: [],
  targetsRequired: false,
  commitment: true,
};

const types = (...defs: TaskTypeDef[]): ReadonlyMap<string, TaskTypeDef> => new Map(defs.map(def => [def.id, def]));
const ALL = types(typeDef('feature'), typeDef('analysis'), typeDef('production-data'), planOnly);

const approval = (at: string): Approval => ({ source: 'comment', ref: `https://example.test/c/${at}`, by: 'owner', at });

const drive = (def: TaskTypeDef, from: TaskState, ...steps: Array<[TaskEvent, number]>): TaskState =>
  steps.reduce((state, [event, at]) => applyEvent(state, event, def, ts(at)), from);

/** A task in `planning` whose plan was approved at second `approvedAt` (2 or later): Ready. */
function ready(issue: number, approvedAt: number, def: TaskTypeDef = typeDef('feature')): TaskState {
  return drive(
    def,
    newTask({ issue, type: def, summary: 'Do the thing', now: ts(0) }),
    [{ kind: 'phase_started', phase: 'planning' }, 1],
    [{ kind: 'stage_published', phase: 'planning', needsApproval: true, ready: READY }, 1],
    [{ kind: 'stage_approved', phase: 'planning', approval: approval(ts(approvedAt)) }, approvedAt],
  );
}

/** A Ready task pulled at second `pulledAt`: In progress, past the commitment point. */
const pulled = (issue: number, pulledAt: number, def: TaskTypeDef = typeDef('feature')): TaskState =>
  drive(def, ready(issue, 2, def), [{ kind: 'task_pulled' }, pulledAt]);

/**
 * A task already in `implementation` with no `pulledAt`: it started under a config without `flow`,
 * which has no gate, and `flow` was turned on after (Review Focus 1).
 */
function inFlight(issue: number): TaskState {
  const plain = BUILTIN_TYPES.find(t => t.id === 'feature')!;
  return drive(plain, newTask({ issue, type: plain, summary: 's', now: ts(0) }), [
    { kind: 'phase_started', phase: 'implementation' },
    1,
  ]);
}

const item = (state: TaskState) => ({ issue: state.issue, state });

describe('holdsSlot', () => {
  const feature = typeDef('feature');

  it('is true for a pulled task in implementation that is in progress, blocked or paused', () => {
    const task = pulled(30, 10);
    expect(task).toMatchObject({ phase: 'implementation', status: 'in_progress' });
    expect(holdsSlot(task, feature)).toBe(true);
    expect(holdsSlot({ ...task, status: 'blocked' }, feature)).toBe(true);
    expect(holdsSlot({ ...task, status: 'paused' }, feature)).toBe(true);
  });

  it('is false for a task still in planning that was not pulled, as preparation does not count', () => {
    const preparing = drive(feature, newTask({ issue: 31, type: feature, summary: 's', now: ts(0) }), [
      { kind: 'phase_started', phase: 'planning' },
      1,
    ]);
    expect(preparing).toMatchObject({ phase: 'planning', status: 'in_progress' });
    expect(holdsSlot(preparing, feature)).toBe(false);
  });

  it('is false for a task in review, awaiting deployment, done, Ready or in the backlog', () => {
    const task = pulled(30, 10);
    for (const status of ['in_review', 'awaiting_deployment', 'done'] as const) {
      expect(holdsSlot({ ...task, status }, feature), status).toBe(false);
    }
    expect(holdsSlot(ready(32, 5), feature)).toBe(false);
    expect(holdsSlot(newTask({ issue: 33, type: feature, summary: 's', now: ts(0), backlog: true }), feature)).toBe(false);
  });

  it('is false for a type without a commitment point', () => {
    const analysis = typeDef('analysis');
    expect(analysis.commitment).toBe(false);
    const task = drive(analysis, newTask({ issue: 34, type: analysis, summary: 's', now: ts(0) }), [
      { kind: 'phase_started', phase: 'analysis' },
      1,
    ]);
    expect(holdsSlot(task, analysis)).toBe(false);
  });

  it('is false once the final PR has merged, though the task still waits on the owner', () => {
    const def = typeDef('production-data');
    const waiting = { ...pulled(35, 10, def), status: 'paused' as const };
    expect(holdsSlot(waiting, def)).toBe(true);
    expect(holdsSlot({ ...waiting, finalMergedAt: ts(20) }, def)).toBe(false);
  });

  it('is true for a task already in implementation with no pulledAt: state written before the feature (Review Focus 1)', () => {
    const task = inFlight(36);
    expect(task).toMatchObject({ phase: 'implementation', status: 'in_progress' });
    expect(task.pulledAt).toBeUndefined();
    expect(holdsSlot(task, feature)).toBe(true);
  });

  it('is true for a type whose last phase is planning once it has been pulled (Review Focus 5)', () => {
    const task = pulled(37, 10, planOnly);
    expect(task).toMatchObject({ phase: 'planning', status: 'in_progress' });
    expect(task.pulledAt).toBeDefined();
    expect(holdsSlot(task, planOnly)).toBe(true);
  });

  it('is false for a type it does not know', () => {
    expect(holdsSlot(pulled(30, 10), undefined)).toBe(false);
  });

  describe('a task whose type was changed to one without a commitment point', () => {
    const analysis = typeDef('analysis');
    /** What `sdlc task set-type` leaves of a pulled task moved to `analysis`: the new type's first phase, `pulledAt` kept. */
    const moved = (state: TaskState): TaskState => ({ ...state, type: 'analysis', phase: 'intake' });

    it('keeps its slot when it was pulled, in progress, blocked or paused', () => {
      const task = moved(pulled(30, 10));
      expect(analysis.commitment).toBe(false);
      expect(task.pulledAt).toBeDefined();
      expect(holdsSlot(task, analysis)).toBe(true);
      expect(holdsSlot({ ...task, status: 'blocked' }, analysis)).toBe(true);
      expect(holdsSlot({ ...task, status: 'paused' }, analysis)).toBe(true);
    });

    it('gives the slot up under the same conditions as any holder: In review, awaiting deployment, done, Ready, merged', () => {
      const task = moved(pulled(30, 10));
      for (const status of ['in_review', 'awaiting_deployment', 'done', 'ready', 'backlog'] as const) {
        expect(holdsSlot({ ...task, status }, analysis), status).toBe(false);
      }
      expect(holdsSlot({ ...task, finalMergedAt: ts(20) }, analysis)).toBe(false);
    });

    it('holds none when it was not pulled, whatever phase it was in', () => {
      const started = { ...inFlight(36), type: 'analysis', phase: 'analysis' as const };
      expect(started.pulledAt).toBeUndefined();
      expect(holdsSlot(started, analysis)).toBe(false);
      expect(holdsSlot({ ...started, phase: 'intake' }, analysis)).toBe(false);
    });

    it('holds none when its type is unknown, although it was pulled', () => {
      expect(holdsSlot(moved(pulled(30, 10)), undefined)).toBe(false);
    });
  });
});

describe('wipCounts', () => {
  it('gives the three columns in order with their limits and tasks, issues ascending', () => {
    const flow: FlowConfig = { wip: { inProgress: 3 }, ready: { maxTouch: 20 } };
    const inReview = { ...pulled(12, 10), status: 'in_review' as const, phase: 'review' as const };
    const tasks = [item(pulled(33, 11)), item(inReview), item(pulled(30, 10))];

    expect(wipCounts(tasks, ALL, flow)).toEqual([
      { column: 'inProgress', count: 2, limit: 3, issues: [30, 33] },
      { column: 'inReview', count: 1, issues: [12] },
      { column: 'awaitingDeployment', count: 0, issues: [] },
    ]);
  });

  it('counts In review and Awaiting deployment for every type', () => {
    const analysis = typeDef('analysis');
    const reviewed = { ...newTask({ issue: 5, type: analysis, summary: 's', now: ts(0) }), status: 'in_review' as const };
    const waiting = { ...pulled(6, 10), status: 'awaiting_deployment' as const };
    const unknown = { ...newTask({ issue: 7, type: analysis, summary: 's', now: ts(0) }), type: 'gone', status: 'in_review' as const };

    const counts = wipCounts([item(reviewed), item(waiting), item(unknown)], types(analysis, typeDef('feature')), {
      wip: { inReview: 2, awaitingDeployment: 1 },
      ready: { maxTouch: 20 },
    });

    expect(counts).toEqual([
      { column: 'inProgress', count: 0, issues: [] },
      { column: 'inReview', count: 2, limit: 2, issues: [5, 7] },
      { column: 'awaitingDeployment', count: 1, limit: 1, issues: [6] },
    ]);
  });

  it('counts a pulled task of a type without a commitment point in In progress, and not one that was not pulled', () => {
    const analysis = typeDef('analysis');
    const moved = { ...pulled(8, 10), type: 'analysis', phase: 'intake' as const };
    const started = { ...inFlight(9), type: 'analysis', phase: 'analysis' as const };

    const counts = wipCounts([item(started), item(moved)], types(analysis, typeDef('feature')), { wip: { inProgress: 1 }, ready: { maxTouch: 20 } });

    expect(counts[0]).toEqual({ column: 'inProgress', count: 1, limit: 1, issues: [8] });
  });

  it('leaves a task of an unknown type out of In progress, and a Ready or backlog task', () => {
    const lost = { ...pulled(8, 10), type: 'gone' };
    const counts = wipCounts([item(lost), item(ready(9, 5))], ALL, { wip: {}, ready: { maxTouch: 20 } });
    expect(counts.map(c => [c.column, c.count])).toEqual([
      ['inProgress', 0],
      ['inReview', 0],
      ['awaitingDeployment', 0],
    ]);
  });

  it('names the columns for people', () => {
    expect(WIP_COLUMN_LABELS).toEqual({
      inProgress: 'In progress',
      inReview: 'In review',
      awaitingDeployment: 'Awaiting deployment',
    });
  });
});

describe('readyQueue', () => {
  it('puts the oldest plan approval first', () => {
    const tasks = [item(ready(41, 20)), item(ready(43, 10))];
    expect(readyQueue(tasks, ALL).map(t => t.issue)).toEqual([43, 41]);
  });

  it('breaks a tie with the lower issue number', () => {
    const tasks = [item(ready(44, 10)), item(ready(41, 10)), item(ready(43, 10))];
    expect(readyQueue(tasks, ALL).map(t => t.issue)).toEqual([41, 43, 44]);
  });

  it('puts a task whose approval time cannot be read last and does not throw (Review Focus 3)', () => {
    const broken = ready(40, 5);
    broken.stages.planning!.approval!.at = 'not a date';
    const alsoBroken = ready(39, 5);
    alsoBroken.stages.planning!.approval!.at = 'nope';
    const tasks = [item(broken), item(ready(42, 30)), item(alsoBroken), item(ready(41, 20))];
    expect(readyQueue(tasks, ALL).map(t => t.issue)).toEqual([41, 42, 39, 40]);
  });

  it('keeps only Ready tasks of a type with a commitment point', () => {
    const analysis = typeDef('analysis');
    const plain = { ...ready(50, 2), type: 'analysis' };
    const lost = { ...ready(51, 2), type: 'gone' };
    const notReady = pulled(52, 10);
    const tasks = [item(plain), item(lost), item(notReady), item(ready(53, 9))];
    expect(readyQueue(tasks, types(analysis, typeDef('feature'))).map(t => t.issue)).toEqual([53]);
  });

  it('leaves out a Ready task whose approved plan has no checked block, and ranks the checked ones as before (Review Focus 4)', () => {
    // Approved first, before `flow`: no block, so it is not a commitment and a bare pull must go past it.
    const unchecked = ready(40, 3);
    delete unchecked.stages.planning!.ready;
    expect(unchecked).toMatchObject({ status: 'ready' });
    const tasks = [item(ready(42, 20)), item(unchecked), item(ready(41, 10))];
    expect(readyQueue(tasks, ALL).map(t => t.issue)).toEqual([41, 42]);
    expect(readyQueue([item(unchecked)], ALL)).toEqual([]);
  });

  it('returns the items it was given, not copies, and leaves the input untouched', () => {
    const first = { ...item(ready(2, 20)), title: 'two' };
    const second = { ...item(ready(1, 10)), title: 'one' };
    const input = [first, second];
    const queue = readyQueue(input, ALL);
    expect(queue[0]).toBe(second);
    expect(input).toEqual([first, second]);
  });
});

describe('pullLosers', () => {
  it('gives the slot holders past the first limit, in the order they were pulled', () => {
    const tasks = [item(pulled(35, 30)), item(pulled(30, 10)), item(pulled(33, 20))];
    expect(pullLosers(tasks, ALL, 2)).toEqual([35]);
  });

  it('lets a holder with no pulledAt keep its slot before any pulled task', () => {
    const tasks = [item(pulled(30, 10)), item(inFlight(31)), item(pulled(33, 20))];
    expect(pullLosers(tasks, ALL, 2)).toEqual([33]);
  });

  it('orders equal pulledAt by the lower issue number, so the higher one loses', () => {
    const tasks = [item(pulled(35, 20)), item(pulled(33, 20))];
    expect(pullLosers(tasks, ALL, 1)).toEqual([35]);
    expect(pullLosers([...tasks].reverse(), ALL, 1)).toEqual([35]);
  });

  it('is empty within the limit', () => {
    const tasks = [item(pulled(30, 10)), item(pulled(33, 20))];
    expect(pullLosers(tasks, ALL, 2)).toEqual([]);
    expect(pullLosers(tasks, ALL, 3)).toEqual([]);
    expect(pullLosers([], ALL, 1)).toEqual([]);
  });

  it('counts only the tasks that hold a slot', () => {
    const inReview = { ...pulled(31, 5), status: 'in_review' as const };
    const tasks = [item(pulled(30, 10)), item(inReview), item(ready(32, 3)), item(pulled(33, 20))];
    expect(pullLosers(tasks, ALL, 1)).toEqual([33]);
  });
});
