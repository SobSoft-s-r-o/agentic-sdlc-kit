import { describe, expect, it } from 'vitest';
import { applyEvent, MAX_BLOCKED_PERIODS, newTask, recordFlow } from '../../src/core/stateMachine.js';
import { BUILTIN_TYPES } from '../../src/core/taskTypes.js';
import type { Approval, TaskEvent, TaskState, TaskTypeDef } from '../../src/core/types.js';

/** ISO timestamp `n` seconds after a fixed origin. */
const ts = (n: number): string => new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString();

const typeDef = (id: string): TaskTypeDef => {
  const def = BUILTIN_TYPES.find(t => t.id === id);
  if (!def) throw new Error(`no built-in type ${id}`);
  return def;
};

const fresh = (typeId: string): TaskState => newTask({ issue: 7, type: typeDef(typeId), summary: 'Do the thing', now: ts(0) });

const approval = (at: string): Approval => ({
  source: 'comment',
  ref: 'https://example.test/issues/7#comment-1',
  by: 'owner-login',
  at,
});

const block: TaskEvent = { kind: 'checkpoint', status: 'blocked', waitingOn: 'owner' };
const unblock: TaskEvent = { kind: 'checkpoint', status: 'in_progress', waitingOn: 'agent' };

/** Applies `[event, secondsOffset]` steps in order against `def`. */
const drive = (def: TaskTypeDef, from: TaskState, ...steps: Array<[TaskEvent, number]>): TaskState =>
  steps.reduce((state, [event, at]) => applyEvent(state, event, def, ts(at)), from);

const tooling = typeDef('tooling');
const analysis = typeDef('analysis');

/** A tooling task whose final PR is merged at `ts(3)`: done. */
const doneTooling = (): TaskState =>
  drive(
    tooling,
    fresh('tooling'),
    [{ kind: 'review_handoff', pr: 4, scope: 'final', targets: [] }, 1],
    [{ kind: 'pr_merged', pr: 4, scope: 'final', mergeSha: 'abc' }, 3],
  );

describe('doneAt', () => {
  it('is the time of the merge that ends a task', () => {
    const done = doneTooling();
    expect(done.status).toBe('done');
    expect(done.doneAt).toBe(ts(3));
  });

  it('is the time of the acceptance that ends a task', () => {
    const done = drive(
      analysis,
      fresh('analysis'),
      [{ kind: 'stage_published', phase: 'delivery', needsApproval: true }, 1],
      [{ kind: 'accepted', approval: approval(ts(2)) }, 5],
    );
    expect(done.status).toBe('done');
    expect(done.doneAt).toBe(ts(5));
  });

  it('is the time of a cancellation', () => {
    const done = applyEvent(
      fresh('tooling'),
      { kind: 'cancelled', reason: 'dropped', approval: approval(ts(1)) },
      tooling,
      ts(6),
    );
    expect(done.doneAt).toBe(ts(6));
  });

  it('is the time of the last deployment that ends a task', () => {
    const feature = typeDef('feature');
    const done = drive(
      feature,
      fresh('feature'),
      [{ kind: 'review_handoff', pr: 4, scope: 'final', targets: ['npm'] }, 1],
      [{ kind: 'pr_merged', pr: 4, scope: 'final', mergeSha: 'abc', targets: ['npm'] }, 2],
      [{ kind: 'targets_deployed', targets: ['npm'], deploymentUrls: ['https://example.test/d/1'] }, 9],
    );
    expect(done.status).toBe('done');
    expect(done.doneAt).toBe(ts(9));
  });

  it('is absent while the task is open', () => {
    const open = drive(tooling, fresh('tooling'), [{ kind: 'review_handoff', pr: 4, scope: 'final', targets: [] }, 1]);
    expect(open.doneAt).toBeUndefined();
    expect('doneAt' in open).toBe(false);
  });

  it('is cleared by a reopen', () => {
    const reopened = applyEvent(doneTooling(), { kind: 'reopened' }, tooling, ts(10));
    expect(reopened.status).toBe('in_progress');
    expect('doneAt' in reopened).toBe(false);
  });

  it('is set again by the next end after a reopen', () => {
    const again = drive(
      tooling,
      doneTooling(),
      [{ kind: 'reopened' }, 10],
      [{ kind: 'review_handoff', pr: 5, scope: 'final', targets: [] }, 11],
      [{ kind: 'pr_merged', pr: 5, scope: 'final', mergeSha: 'def' }, 12],
    );
    expect(again.doneAt).toBe(ts(12));
  });

  it('does not move when a checkpoint is applied to a done task', () => {
    const next = applyEvent(doneTooling(), { kind: 'checkpoint', currentStep: 'note' }, tooling, ts(20));
    expect(next.status).toBe('done');
    expect(next.doneAt).toBe(ts(3));
  });

  it('does not move when a gap is recorded on a done task', () => {
    const gap = { rule: 'no-task' as const, text: 'an edit', at: ts(21), harness: 'claude', blocked: false };
    const next = applyEvent(doneTooling(), { kind: 'gap_recorded', gaps: [gap] }, tooling, ts(22));
    expect(next.doneAt).toBe(ts(3));
  });

  it('does not move when a checkpoint tries to change the status of a done task', () => {
    const next = applyEvent(doneTooling(), block, tooling, ts(23));
    expect(next.status).toBe('done');
    expect(next.doneAt).toBe(ts(3));
    expect(next.blocked).toEqual([]);
  });
});

describe('blocked periods', () => {
  it('opens a period when the task is blocked', () => {
    const next = applyEvent(fresh('tooling'), block, tooling, ts(5));
    expect(next.status).toBe('blocked');
    expect(next.blocked).toEqual([{ from: ts(5), waitingOn: 'owner' }]);
  });

  it('closes the period when the task is unblocked: one period with from, to and waitingOn', () => {
    const next = drive(tooling, fresh('tooling'), [block, 5], [unblock, 8]);
    expect(next.status).toBe('in_progress');
    expect(next.blocked).toEqual([{ from: ts(5), to: ts(8), waitingOn: 'owner' }]);
  });

  it('records the party the task waits on when it is blocked', () => {
    const next = applyEvent(
      fresh('tooling'),
      { kind: 'checkpoint', status: 'blocked', waitingOn: 'external' },
      tooling,
      ts(5),
    );
    expect(next.blocked).toEqual([{ from: ts(5), waitingOn: 'external' }]);
  });

  it('keeps one period when a checkpoint changes nothing about the status', () => {
    const next = drive(tooling, fresh('tooling'), [block, 5], [{ kind: 'checkpoint', currentStep: 'waiting' }, 6]);
    expect(next.blocked).toEqual([{ from: ts(5), waitingOn: 'owner' }]);
  });

  it('closes the period when another event takes the task out of blocked', () => {
    const next = drive(tooling, fresh('tooling'), [block, 5], [{ kind: 'phase_started', phase: 'implementation' }, 9]);
    expect(next.status).toBe('in_progress');
    expect(next.blocked).toEqual([{ from: ts(5), to: ts(9), waitingOn: 'owner' }]);
  });

  it('closes the period at the cancel when the task is cancelled while blocked', () => {
    const next = drive(
      tooling,
      fresh('tooling'),
      [block, 5],
      [{ kind: 'cancelled', reason: 'dropped', approval: approval(ts(6)) }, 12],
    );
    expect(next.status).toBe('done');
    expect(next.blocked).toEqual([{ from: ts(5), to: ts(12), waitingOn: 'owner' }]);
    expect(next.doneAt).toBe(ts(12));
  });

  it('keeps several periods, oldest first', () => {
    const next = drive(tooling, fresh('tooling'), [block, 5], [unblock, 8], [block, 10], [unblock, 15]);
    expect(next.blocked).toEqual([
      { from: ts(5), to: ts(8), waitingOn: 'owner' },
      { from: ts(10), to: ts(15), waitingOn: 'owner' },
    ]);
  });

  it('records nothing about blocking for a state written before the field existed', () => {
    const { blocked: _none, ...old } = fresh('tooling');
    const blocked = applyEvent(old, block, tooling, ts(5));
    expect(blocked.status).toBe('blocked');
    expect('blocked' in blocked).toBe(false);
    const unblocked = applyEvent(blocked, unblock, tooling, ts(8));
    expect('blocked' in unblocked).toBe(false);
    expect('blockedMs' in unblocked).toBe(false);
  });

  it('still records done time for a state written before the field existed', () => {
    const { blocked: _none, ...old } = fresh('tooling');
    const done = drive(
      tooling,
      old,
      [{ kind: 'review_handoff', pr: 4, scope: 'final', targets: [] }, 1],
      [{ kind: 'pr_merged', pr: 4, scope: 'final', mergeSha: 'abc' }, 3],
    );
    expect(done.doneAt).toBe(ts(3));
    expect('blocked' in done).toBe(false);
  });

  it('does not change the state it was given', () => {
    const before = fresh('tooling');
    const copy = structuredClone(before);
    applyEvent(before, block, tooling, ts(5));
    expect(before).toEqual(copy);
  });
});

describe('the cap on blocked periods', () => {
  /** `pairs` block/unblock pairs; pair `i` runs from `10 * i` to `10 * i + (i + 1)` seconds. */
  const pairs = (count: number): TaskState => {
    let state = fresh('tooling');
    for (let i = 1; i <= count; i += 1) {
      state = applyEvent(state, block, tooling, ts(10 * i));
      state = applyEvent(state, unblock, tooling, ts(10 * i + i));
    }
    return state;
  };

  it('keeps all periods up to the cap and no blockedMs', () => {
    const state = pairs(MAX_BLOCKED_PERIODS);
    expect(state.blocked).toHaveLength(MAX_BLOCKED_PERIODS);
    expect('blockedMs' in state).toBe(false);
  });

  it('keeps 20 periods after 21 pairs, and blockedMs is the length of the dropped one', () => {
    const state = pairs(21);
    expect(state.blocked).toHaveLength(MAX_BLOCKED_PERIODS);
    // Pair 1 ran from ts(10) to ts(11): 1 second.
    expect(state.blockedMs).toBe(1000);
    expect(state.blocked?.[0]).toEqual({ from: ts(20), to: ts(22), waitingOn: 'owner' });
    expect(state.blocked?.at(-1)).toEqual({ from: ts(210), to: ts(231), waitingOn: 'owner' });
  });

  it('adds up the periods dropped one after another', () => {
    const state = pairs(23);
    expect(state.blocked).toHaveLength(MAX_BLOCKED_PERIODS);
    // Pairs 1, 2 and 3 ran for 1, 2 and 3 seconds.
    expect(state.blockedMs).toBe(6000);
  });

  it('drops the oldest period as soon as the 21st opens, never the open one', () => {
    const state = applyEvent(pairs(20), block, tooling, ts(500));
    expect(state.blocked).toHaveLength(MAX_BLOCKED_PERIODS);
    expect(state.blocked?.at(-1)).toEqual({ from: ts(500), waitingOn: 'owner' });
    expect(state.blockedMs).toBe(1000);
  });

  it('adds 0 for a dropped period that ran backwards', () => {
    const base = pairs(20);
    const backwards: TaskState = {
      ...base,
      blocked: [{ from: ts(50), to: ts(40), waitingOn: 'owner' }, ...(base.blocked ?? []).slice(1)],
    };
    const state = applyEvent(backwards, block, tooling, ts(500));
    expect(state.blocked).toHaveLength(MAX_BLOCKED_PERIODS);
    expect(state.blockedMs).toBe(0);
  });

  describe.each([
    ['from', { from: 'not a date', to: ts(40), waitingOn: 'owner' as const }],
    ['to', { from: ts(30), to: 'not a date', waitingOn: 'owner' as const }],
  ])('a dropped period whose %s cannot be read', (_which, unreadable) => {
    const dropUnreadable = (): TaskState => {
      const base = pairs(20);
      const broken: TaskState = { ...base, blocked: [unreadable, ...(base.blocked ?? []).slice(1)] };
      return applyEvent(broken, block, tooling, ts(500));
    };

    it('makes the time blocked unknown: blocked and blockedMs are removed, not set to 0', () => {
      const state = dropUnreadable();
      expect('blocked' in state).toBe(false);
      expect('blockedMs' in state).toBe(false);
      expect(state.status).toBe('blocked');
    });

    it('stops recording blocking for the task, and keeps recording the end time', () => {
      const unblocked = applyEvent(dropUnreadable(), unblock, tooling, ts(510));
      expect('blocked' in unblocked).toBe(false);
      expect('blockedMs' in unblocked).toBe(false);
      const done = applyEvent(unblocked, { kind: 'cancelled', reason: 'dropped', approval: approval(ts(511)) }, tooling, ts(520));
      expect(done.doneAt).toBe(ts(520));
      expect('blocked' in done).toBe(false);
    });
  });

  it('keeps a period whose times cannot be read while it is within the cap', () => {
    const base = pairs(3);
    const kept: TaskState = { ...base, blocked: [{ from: 'x', to: 'y', waitingOn: 'owner' }, ...(base.blocked ?? []).slice(1)] };
    const state = applyEvent(kept, block, tooling, ts(500));
    expect(state.blocked).toHaveLength(4);
    expect('blockedMs' in state).toBe(false);
  });
});

describe('recordFlow', () => {
  it('does not change the state after it is given', () => {
    const before = applyEvent(fresh('tooling'), block, tooling, ts(5));
    const after: TaskState = { ...structuredClone(before), status: 'in_progress', waitingOn: 'agent' };
    const copy = structuredClone(after);
    const result = recordFlow(before, after, ts(8));
    expect(result.blocked).toEqual([{ from: ts(5), to: ts(8), waitingOn: 'owner' }]);
    expect(after).toEqual(copy);
    expect(before.blocked).toEqual([{ from: ts(5), waitingOn: 'owner' }]);
  });

  it('does not change the periods of the state it is given when the cap drops one', () => {
    const periods = Array.from({ length: MAX_BLOCKED_PERIODS }, (_, i) => ({ from: ts(10 * i), to: ts(10 * i + 1), waitingOn: 'owner' as const }));
    const before: TaskState = { ...fresh('tooling'), blocked: periods };
    const after: TaskState = { ...structuredClone(before), status: 'blocked', waitingOn: 'owner' };
    const copy = structuredClone(after);
    const result = recordFlow(before, after, ts(500));
    expect(result.blocked).toHaveLength(MAX_BLOCKED_PERIODS);
    expect(after).toEqual(copy);
  });

  it('records a period from the state before and the state after, with the given time', () => {
    const before = fresh('tooling');
    const direct = recordFlow(before, { ...structuredClone(before), status: 'blocked', waitingOn: 'owner' }, ts(5));
    expect(direct.blocked).toEqual([{ from: ts(5), waitingOn: 'owner' }]);
  });
});
