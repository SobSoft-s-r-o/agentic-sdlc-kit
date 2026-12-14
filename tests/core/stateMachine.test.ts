import { describe, expect, it } from 'vitest';
import {
  applyEvent,
  awaitsPull,
  beforeCommitment,
  carriesReady,
  lacksReadyBlock,
  MAX_GAPS,
  MAX_GATES,
  newTask,
  noReadyBlockHint,
  TransitionError,
} from '../../src/core/stateMachine.js';
import { BUILTIN_TYPES } from '../../src/core/taskTypes.js';
import type { Approval, Gap, GateRecord, ReadyRecord, TaskEvent, TaskState, TaskTypeDef } from '../../src/core/types.js';
import { READY } from '../support/ready.js';

/** ISO timestamp `n` seconds after a fixed origin; lets tests state ordering explicitly. */
const ts = (n: number): string => new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString();

const typeDef = (id: string): TaskTypeDef => {
  const def = BUILTIN_TYPES.find(t => t.id === id);
  if (!def) throw new Error(`no built-in type ${id}`);
  return def;
};

const fresh = (typeId: string, issue = 7): TaskState =>
  newTask({ issue, type: typeDef(typeId), summary: 'Do the thing', now: ts(0) });

const approval = (at: string, overrides: Partial<Approval> = {}): Approval => ({
  source: 'comment',
  ref: 'https://example.test/issues/7#comment-1',
  by: 'owner-login',
  at,
  ...overrides,
});

/** Applies `[event, secondsOffset]` steps in order against `def`. */
const drive = (def: TaskTypeDef, from: TaskState, ...steps: Array<[TaskEvent, number]>): TaskState =>
  steps.reduce((state, [event, at]) => applyEvent(state, event, def, ts(at)), from);

/** A built-in type with a commitment point, as `typeRegistry` makes it when `flow` is configured. */
const committed = (id: string): TaskTypeDef => ({ ...typeDef(id), commitment: true });

const publishPlan: TaskEvent = { kind: 'stage_published', phase: 'planning', needsApproval: true, ready: READY };
const approvePlan = (at: number): TaskEvent => ({ kind: 'stage_approved', phase: 'planning', approval: approval(ts(at)) });

/** A feature task of a type with a commitment point, Ready: plan published at 10, approved at 20. */
const readyFeature = (): TaskState =>
  drive(committed('feature'), fresh('feature'), [{ kind: 'phase_started', phase: 'planning' }, 5], [publishPlan, 10], [approvePlan(20), 20]);

const deepFreeze = <T>(value: T): T => {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
};

/** A feature task in review with a final PR and the given targets. */
const featureInReview = (targets: string[]): TaskState =>
  drive(typeDef('feature'), fresh('feature'), [
    { kind: 'review_handoff', pr: 11, scope: 'final', targets },
    10,
  ]);

describe('newTask', () => {
  it('starts in progress at intake, waiting on the agent, with empty collections', () => {
    const state = newTask({ issue: 42, type: typeDef('feature'), summary: 'Add search', now: ts(5) });
    expect(state).toEqual({
      schema: 1,
      issue: 42,
      type: 'feature',
      status: 'in_progress',
      phase: 'intake',
      waitingOn: 'agent',
      summary: 'Add search',
      currentStep: '',
      nextStep: '',
      agent: '',
      targets: [],
      pendingTargets: [],
      prs: [],
      stages: {},
      evidence: [],
      blocked: [],
      updatedAt: ts(5),
    });
    expect('outcome' in state).toBe(false);
  });

  it('starts with no blocked periods and without doneAt or blockedMs', () => {
    const state = newTask({ issue: 42, type: typeDef('feature'), summary: 'Add search', now: ts(5) });
    expect(state.blocked).toEqual([]);
    expect('doneAt' in state).toBe(false);
    expect('blockedMs' in state).toBe(false);
    expect(newTask({ issue: 42, type: typeDef('feature'), summary: 'x', now: ts(5), backlog: true }).blocked).toEqual([]);
  });
});

describe('phase_started', () => {
  const feature = typeDef('feature');

  it('moves to a later phase of the type, in progress and waiting on the agent', () => {
    const paused = drive(feature, fresh('feature'), [
      { kind: 'stage_published', phase: 'intake', needsApproval: true },
      1,
    ]);
    expect(paused.status).toBe('paused');
    const next = applyEvent(paused, { kind: 'phase_started', phase: 'planning' }, feature, ts(2));
    expect(next.phase).toBe('planning');
    expect(next.status).toBe('in_progress');
    expect(next.waitingOn).toBe('agent');
    expect(next.updatedAt).toBe(ts(2));
  });

  it('allows restarting the current phase', () => {
    const planning = drive(feature, fresh('feature'), [{ kind: 'phase_started', phase: 'planning' }, 1]);
    const again = applyEvent(planning, { kind: 'phase_started', phase: 'planning' }, feature, ts(2));
    expect(again.phase).toBe('planning');
  });

  it('rejects a phase that is not part of the task type', () => {
    expect(() => applyEvent(fresh('feature'), { kind: 'phase_started', phase: 'debugging' }, feature, ts(1))).toThrow(
      TransitionError,
    );
    expect(() => applyEvent(fresh('analysis'), { kind: 'phase_started', phase: 'review' }, typeDef('analysis'), ts(1))).toThrow(
      TransitionError,
    );
  });

  it('rejects a phase before the current phase', () => {
    const planning = drive(feature, fresh('feature'), [{ kind: 'phase_started', phase: 'planning' }, 1]);
    expect(() => applyEvent(planning, { kind: 'phase_started', phase: 'brainstorming' }, feature, ts(2))).toThrow(
      TransitionError,
    );
  });
});

describe('stage_published', () => {
  const feature = typeDef('feature');

  it('creates the stage record at revision 1 and increments it on every publish', () => {
    const first = applyEvent(fresh('feature'), { kind: 'stage_published', phase: 'planning', needsApproval: false }, feature, ts(1));
    expect(first.stages.planning).toEqual({ revision: 1, publishedAt: ts(1) });
    const second = applyEvent(first, { kind: 'stage_published', phase: 'planning', needsApproval: false }, feature, ts(2));
    expect(second.stages.planning).toEqual({ revision: 2, publishedAt: ts(2) });
  });

  it('drops the previous approval when a stage is published again', () => {
    const next = drive(
      feature,
      fresh('feature'),
      [{ kind: 'stage_published', phase: 'planning', needsApproval: true }, 1],
      [{ kind: 'stage_approved', phase: 'planning', approval: approval(ts(2)) }, 3],
      [{ kind: 'stage_published', phase: 'planning', needsApproval: true }, 4],
    );
    expect(next.stages.planning).toEqual({ revision: 2, publishedAt: ts(4) });
    expect('approval' in (next.stages.planning ?? {})).toBe(false);
    expect(next.status).toBe('paused');
  });

  it('pauses and waits on the owner when approval is needed', () => {
    const next = applyEvent(fresh('feature'), { kind: 'stage_published', phase: 'planning', needsApproval: true }, feature, ts(1));
    expect(next.status).toBe('paused');
    expect(next.waitingOn).toBe('owner');
  });

  it('leaves status and waiting-on alone when approval is not needed', () => {
    const next = applyEvent(fresh('feature'), { kind: 'stage_published', phase: 'planning', needsApproval: false }, feature, ts(1));
    expect(next.status).toBe('in_progress');
    expect(next.waitingOn).toBe('agent');
  });

  it('rejects a phase that is not part of the task type', () => {
    expect(() =>
      applyEvent(fresh('feature'), { kind: 'stage_published', phase: 'debugging', needsApproval: false }, feature, ts(1)),
    ).toThrow(TransitionError);
    expect(() =>
      applyEvent(fresh('analysis'), { kind: 'stage_published', phase: 'review', needsApproval: false }, typeDef('analysis'), ts(1)),
    ).toThrow(TransitionError);
  });

  it('accepts a phase that belongs to the type even when other types lack it', () => {
    const next = applyEvent(fresh('bugfix'), { kind: 'stage_published', phase: 'debugging', needsApproval: false }, typeDef('bugfix'), ts(1));
    expect(next.stages.debugging?.revision).toBe(1);
  });

  it('keeps the phase unchanged', () => {
    const next = applyEvent(fresh('feature'), { kind: 'stage_published', phase: 'planning', needsApproval: true }, feature, ts(1));
    expect(next.phase).toBe('intake');
  });

  it('sets resultPublishedAt when the delivery phase is published', () => {
    const next = applyEvent(fresh('feature'), { kind: 'stage_published', phase: 'delivery', needsApproval: false }, feature, ts(1));
    expect(next.resultPublishedAt).toBe(ts(1));
  });

  it('does not set resultPublishedAt for other phases of a type that does not end on acceptance', () => {
    const next = drive(
      feature,
      fresh('feature'),
      [{ kind: 'stage_published', phase: 'planning', needsApproval: false }, 1],
      [{ kind: 'stage_published', phase: 'review', needsApproval: false }, 2],
    );
    expect(next.resultPublishedAt).toBeUndefined();
  });

  it.each([
    ['analysis', 'analysis'],
    ['spike', 'exploration'],
    ['artifact', 'review'],
  ] as const)('sets resultPublishedAt for the phase before delivery of acceptance type %s (%s)', (typeId, phase) => {
    const next = applyEvent(fresh(typeId), { kind: 'stage_published', phase, needsApproval: true }, typeDef(typeId), ts(3));
    expect(next.resultPublishedAt).toBe(ts(3));
  });

  it('does not set resultPublishedAt for earlier phases of an acceptance type', () => {
    const next = applyEvent(fresh('artifact'), { kind: 'stage_published', phase: 'creation', needsApproval: true }, typeDef('artifact'), ts(3));
    expect(next.resultPublishedAt).toBeUndefined();
  });

  it('refreshes resultPublishedAt when the result is published again', () => {
    const next = drive(
      typeDef('analysis'),
      fresh('analysis'),
      [{ kind: 'stage_published', phase: 'delivery', needsApproval: true }, 1],
      [{ kind: 'stage_published', phase: 'delivery', needsApproval: true }, 5],
    );
    expect(next.resultPublishedAt).toBe(ts(5));
    expect(next.stages.delivery?.revision).toBe(2);
  });
});

describe('stage_approved', () => {
  const feature = typeDef('feature');
  const published = (): TaskState =>
    applyEvent(fresh('feature'), { kind: 'stage_published', phase: 'planning', needsApproval: true }, feature, ts(10));

  it('records the approval and returns the task to the agent', () => {
    const a = approval(ts(11));
    const next = applyEvent(published(), { kind: 'stage_approved', phase: 'planning', approval: a }, feature, ts(12));
    expect(next.stages.planning?.approval).toEqual(a);
    expect(next.stages.planning?.revision).toBe(1);
    expect(next.stages.planning?.publishedAt).toBe(ts(10));
    expect(next.status).toBe('in_progress');
    expect(next.waitingOn).toBe('agent');
  });

  it('rejects an approval older than the publication', () => {
    expect(() =>
      applyEvent(published(), { kind: 'stage_approved', phase: 'planning', approval: approval(ts(9)) }, feature, ts(12)),
    ).toThrow(TransitionError);
  });

  it('rejects an approval at exactly the publication time', () => {
    expect(() =>
      applyEvent(published(), { kind: 'stage_approved', phase: 'planning', approval: approval(ts(10)) }, feature, ts(12)),
    ).toThrow(TransitionError);
  });

  it('rejects an approval whose timestamp is not a valid date', () => {
    expect(() =>
      applyEvent(published(), { kind: 'stage_approved', phase: 'planning', approval: approval('not-a-date') }, feature, ts(12)),
    ).toThrow(TransitionError);
  });

  it('rejects an approval for a stage that was never published', () => {
    expect(() =>
      applyEvent(fresh('feature'), { kind: 'stage_approved', phase: 'planning', approval: approval(ts(11)) }, feature, ts(12)),
    ).toThrow(TransitionError);
  });

  it('rejects an approval that predates a re-publication of the stage', () => {
    const republished = applyEvent(
      published(),
      { kind: 'stage_published', phase: 'planning', needsApproval: true },
      feature,
      ts(20),
    );
    expect(() =>
      applyEvent(republished, { kind: 'stage_approved', phase: 'planning', approval: approval(ts(15)) }, feature, ts(21)),
    ).toThrow(TransitionError);
  });
});

describe('evidence_added', () => {
  it('appends evidence stamped with the event time', () => {
    const def = typeDef('production-data');
    const next = drive(
      def,
      fresh('production-data'),
      [{ kind: 'evidence_added', evidenceKind: 'backup', ref: 'backups/2026-01-01.sql' }, 1],
      [{ kind: 'evidence_added', evidenceKind: 'dry_run', ref: 'logs/dry-run.txt' }, 2],
    );
    expect(next.evidence).toEqual([
      { kind: 'backup', ref: 'backups/2026-01-01.sql', at: ts(1) },
      { kind: 'dry_run', ref: 'logs/dry-run.txt', at: ts(2) },
    ]);
  });

  it('stores the head sha the evidence is bound to, and leaves the key out when none is given', () => {
    const def = typeDef('feature');
    const head = 'b'.repeat(40);
    const next = drive(
      def,
      fresh('feature'),
      [{ kind: 'evidence_added', evidenceKind: 'review', ref: 'https://example.test/review', head }, 1],
      [{ kind: 'evidence_added', evidenceKind: 'security', ref: 'https://example.test/security' }, 2],
    );
    expect(next.evidence[0]).toEqual({ kind: 'review', ref: 'https://example.test/review', at: ts(1), head });
    const unbound = next.evidence[1] as NonNullable<(typeof next.evidence)[number]>;
    expect(unbound).toEqual({ kind: 'security', ref: 'https://example.test/security', at: ts(2) });
    expect(Object.keys(unbound)).toEqual(['kind', 'ref', 'at']);
  });

  it('does not count head-bound kinds as handoff evidence', () => {
    const prodData = typeDef('production-data');
    const withReview = applyEvent(
      fresh('production-data'),
      { kind: 'evidence_added', evidenceKind: 'review', ref: 'r', head: 'c'.repeat(40) },
      prodData,
      ts(1),
    );
    expect(() =>
      applyEvent(withReview, { kind: 'review_handoff', pr: 3, scope: 'final', targets: [] }, prodData, ts(2)),
    ).toThrow('missing evidence: backup, dry_run');
  });
});

describe('evidence_revoked', () => {
  const feature = typeDef('feature');
  const HEAD_A = 'a'.repeat(40);
  const HEAD_B = 'b'.repeat(40);
  const REASON = 'second review found a lost update';

  const added = (evidenceKind: 'review' | 'security', head: string, ref = `${evidenceKind}-${head.slice(0, 2)}`): TaskEvent => ({
    kind: 'evidence_added',
    evidenceKind,
    ref,
    head,
  });
  const revoked = (evidenceKind: 'review' | 'security', head: string, reason = REASON): TaskEvent => ({
    kind: 'evidence_revoked',
    evidenceKind,
    head,
    reason,
  });

  it('removes the review evidence of the revoked head and refuses it afterwards', () => {
    let state = applyEvent(fresh('feature'), added('review', HEAD_A, 'r1'), feature, ts(1));
    state = applyEvent(state, revoked('review', HEAD_A.toUpperCase()), feature, ts(2));

    expect(state.evidence.filter(e => e.kind === 'review')).toEqual([]);
    expect(state.revoked).toEqual([{ kind: 'review', head: HEAD_A.toUpperCase(), at: ts(2), reason: REASON }]);
    expect(() => applyEvent(state, added('review', HEAD_A, 'r2'), feature, ts(3))).toThrow(/got a "changes" verdict/);
    expect(applyEvent(state, added('review', HEAD_B, 'r3'), feature, ts(3)).evidence).toHaveLength(1);
  });

  it('names the commit and the reason when it refuses new evidence for a revoked head', () => {
    const state = drive(feature, fresh('feature'), [revoked('security', HEAD_A, 'an open injection'), 1]);

    expect(() => applyEvent(state, added('security', HEAD_A), feature, ts(2))).toThrow(
      new TransitionError(
        `commit ${HEAD_A.slice(0, 12)} got a "changes" verdict (an open injection); push a fix and have the new head reviewed`,
      ),
    );
    expect(() => applyEvent(state, added('security', HEAD_A.toUpperCase()), feature, ts(2))).toThrow(TransitionError);
  });

  it('refuses new evidence for a head revoked with nothing recorded for it', () => {
    const state = drive(feature, fresh('feature'), [revoked('review', HEAD_A), 1]);

    expect(state.evidence).toEqual([]);
    expect(state.revoked).toEqual([{ kind: 'review', head: HEAD_A, at: ts(1), reason: REASON }]);
    expect(() => applyEvent(state, added('review', HEAD_A), feature, ts(2))).toThrow(/got a "changes" verdict/);
  });

  it('removes every record of that kind and head, and keeps the rest', () => {
    const state = drive(
      feature,
      fresh('feature'),
      [added('review', HEAD_A, 'r1'), 1],
      [added('review', HEAD_B, 'r2'), 2],
      [added('review', HEAD_A.toUpperCase(), 'r3'), 3],
      [added('security', HEAD_A, 's1'), 4],
      [{ kind: 'evidence_added', evidenceKind: 'backup', ref: 'b1' }, 5],
      [revoked('review', HEAD_A), 6],
    );

    expect(state.evidence.map(e => e.ref)).toEqual(['r2', 's1', 'b1']);
  });

  it('keeps the security evidence of the same head when only review is revoked', () => {
    const state = drive(
      feature,
      fresh('feature'),
      [added('review', HEAD_A, 'r1'), 1],
      [added('security', HEAD_A, 's1'), 2],
      [revoked('review', HEAD_A), 3],
    );

    expect(state.evidence.map(e => e.ref)).toEqual(['s1']);
    expect(applyEvent(state, added('security', HEAD_A, 's2'), feature, ts(4)).evidence.map(e => e.ref)).toEqual(['s1', 's2']);
  });

  it('keeps the review evidence of the same head when only security is revoked', () => {
    const state = drive(
      feature,
      fresh('feature'),
      [added('review', HEAD_A, 'r1'), 1],
      [added('security', HEAD_A, 's1'), 2],
      [revoked('security', HEAD_A), 3],
    );

    expect(state.evidence.map(e => e.ref)).toEqual(['r1']);
    expect(() => applyEvent(state, added('security', HEAD_A, 's2'), feature, ts(4))).toThrow(/got a "changes" verdict/);
    expect(applyEvent(state, added('review', HEAD_A, 'r2'), feature, ts(4)).evidence.map(e => e.ref)).toEqual(['r1', 'r2']);
  });

  it('keeps the evidence of another head', () => {
    const state = drive(
      feature,
      fresh('feature'),
      [added('review', HEAD_A, 'r1'), 1],
      [added('review', HEAD_B, 'r2'), 2],
      [revoked('review', HEAD_B), 3],
    );

    expect(state.evidence.map(e => e.ref)).toEqual(['r1']);
  });

  it('appends one entry per revocation, oldest first', () => {
    const state = drive(
      feature,
      fresh('feature'),
      [revoked('review', HEAD_A, 'first'), 1],
      [revoked('security', HEAD_B, 'second'), 2],
    );

    expect(state.revoked).toEqual([
      { kind: 'review', head: HEAD_A, at: ts(1), reason: 'first' },
      { kind: 'security', head: HEAD_B, at: ts(2), reason: 'second' },
    ]);
  });

  it('adds no second entry when the same kind of the same commit is revoked again: the state stays as it is', () => {
    const once = drive(feature, fresh('feature'), [added('security', HEAD_B, 's1'), 1], [revoked('review', HEAD_A, 'first'), 2]);

    const again = applyEvent(deepFreeze(once), revoked('review', HEAD_A, 'second'), feature, ts(9));
    const upper = applyEvent(once, revoked('review', HEAD_A.toUpperCase(), 'third'), feature, ts(10));

    expect(again).toEqual(once);
    expect(upper).toEqual(once);
    expect(again.revoked).toEqual([{ kind: 'review', head: HEAD_A, at: ts(2), reason: 'first' }]);
    expect(again.updatedAt).toBe(ts(2));
  });

  it('adds no second entry when the first one was written in the other case', () => {
    const once = drive(feature, fresh('feature'), [revoked('security', HEAD_A.toUpperCase(), 'first'), 1]);

    const again = applyEvent(once, revoked('security', HEAD_A, 'second'), feature, ts(2));

    expect(again.revoked).toEqual([{ kind: 'security', head: HEAD_A.toUpperCase(), at: ts(1), reason: 'first' }]);
  });

  it('keeps one entry for each kind and each commit', () => {
    const state = drive(
      feature,
      fresh('feature'),
      [revoked('review', HEAD_A, 'a1'), 1],
      [revoked('review', HEAD_A, 'a2'), 2],
      [revoked('security', HEAD_A, 'a3'), 3],
      [revoked('review', HEAD_B, 'a4'), 4],
      [revoked('security', HEAD_A, 'a5'), 5],
    );

    expect(state.revoked?.map(entry => [entry.kind, entry.head, entry.reason])).toEqual([
      ['review', HEAD_A, 'a1'],
      ['security', HEAD_A, 'a3'],
      ['review', HEAD_B, 'a4'],
    ]);
  });

  it('still removes evidence of that kind and commit that an older kit recorded after the first revoke', () => {
    const once = drive(feature, fresh('feature'), [revoked('review', HEAD_A, 'first'), 1]);
    // Kit 0.6.0 keeps `revoked` when it rewrites the state but does not check it, so it can add this record.
    const late: TaskState = {
      ...once,
      evidence: [
        { kind: 'review', ref: 'late', at: ts(2), head: HEAD_A },
        { kind: 'security', ref: 's1', at: ts(2), head: HEAD_A },
      ],
    };

    const again = applyEvent(late, revoked('review', HEAD_A, 'second'), feature, ts(3));

    expect(again.evidence.map(e => e.ref)).toEqual(['s1']);
    expect(again.revoked).toEqual([{ kind: 'review', head: HEAD_A, at: ts(1), reason: 'first' }]);
    expect(again.updatedAt).toBe(ts(3));
  });

  it('stamps updatedAt and leaves the input state untouched', () => {
    const before = deepFreeze(drive(feature, fresh('feature'), [added('review', HEAD_A), 1]));

    const next = applyEvent(before, revoked('review', HEAD_A), feature, ts(5));

    expect(next.updatedAt).toBe(ts(5));
    expect(before.evidence).toHaveLength(1);
    expect(before.revoked).toBeUndefined();
  });

  it('leaves a state without revoked as it was: new evidence for any head is recorded', () => {
    const state = fresh('feature');
    expect(state.revoked).toBeUndefined();

    const next = applyEvent(state, added('review', HEAD_A), feature, ts(1));

    expect(next.evidence).toHaveLength(1);
    expect(next).not.toHaveProperty('revoked');
  });

  it('is refused on a done task, completed or cancelled', () => {
    const cancelled = applyEvent(
      fresh('feature'),
      { kind: 'cancelled', reason: 'dropped', approval: approval(ts(1)) },
      feature,
      ts(2),
    );
    const completed = drive(
      typeDef('tooling'),
      fresh('tooling'),
      [{ kind: 'review_handoff', pr: 3, scope: 'final', targets: [] }, 1],
      [{ kind: 'pr_merged', pr: 3, scope: 'final', mergeSha: 's' }, 2],
    );
    expect(completed.status).toBe('done');
    expect(cancelled.status).toBe('done');

    expect(() => applyEvent(cancelled, revoked('review', HEAD_A), feature, ts(10))).toThrow(
      'cannot apply "evidence_revoked" to a done task',
    );
    expect(() => applyEvent(completed, revoked('review', HEAD_A), typeDef('tooling'), ts(10))).toThrow(
      'cannot apply "evidence_revoked" to a done task',
    );
  });

  it.each(['in_review', 'awaiting_deployment', 'paused'] as const)('is allowed on a task that is %s', status => {
    const handoff = (): TaskState =>
      drive(feature, fresh('feature'), [added('review', HEAD_A, 'r1'), 1], [
        { kind: 'review_handoff', pr: 11, scope: 'final', targets: ['web'] },
        2,
      ]);
    const state: TaskState =
      status === 'in_review'
        ? handoff()
        : status === 'awaiting_deployment'
          ? applyEvent(handoff(), { kind: 'pr_merged', pr: 11, scope: 'final', mergeSha: 's1' }, feature, ts(3))
          : drive(feature, fresh('feature'), [added('review', HEAD_A, 'r1'), 1], [
              { kind: 'stage_published', phase: 'planning', needsApproval: true },
              2,
            ]);
    expect(state.status).toBe(status);

    const next = applyEvent(state, revoked('review', HEAD_A), feature, ts(10));

    expect(next.status).toBe(status);
    expect(next.evidence).toEqual([]);
    expect(next.revoked).toHaveLength(1);
  });
});

describe('auto_merge_enabled', () => {
  const feature = typeDef('feature');
  const head = 'a'.repeat(40);
  const enable: TaskEvent = { kind: 'auto_merge_enabled', pr: 12, head };
  const handedOver = (): TaskState =>
    drive(feature, fresh('feature'), [{ kind: 'review_handoff', pr: 12, scope: 'final', targets: ['web'] }, 1]);

  it('records the head auto-merge was turned on for, and the time, on the PR, and waits on GitHub', () => {
    const next = applyEvent(handedOver(), enable, feature, ts(5));
    expect(next.prs).toEqual([{ number: 12, scope: 'final', autoMergeHead: head, autoMergeAt: ts(5) }]);
    expect(next.status).toBe('in_review');
    expect(next.phase).toBe('review');
    expect(next.waitingOn).toBe('external');
    expect(next.updatedAt).toBe(ts(5));
  });

  it('keeps the other PRs and the PR scope untouched', () => {
    const state = drive(
      feature,
      fresh('feature'),
      [{ kind: 'review_handoff', pr: 11, scope: 'partial', targets: [] }, 1],
      [{ kind: 'review_handoff', pr: 12, scope: 'final', targets: ['web'] }, 2],
    );
    const next = applyEvent(state, enable, feature, ts(5));
    expect(next.prs).toEqual([
      { number: 11, scope: 'partial' },
      { number: 12, scope: 'final', autoMergeHead: head, autoMergeAt: ts(5) },
    ]);
  });

  it('replaces the head and time when auto-merge is turned on again', () => {
    const first = applyEvent(handedOver(), enable, feature, ts(5));
    const again = applyEvent(first, { kind: 'auto_merge_enabled', pr: 12, head: 'd'.repeat(40) }, feature, ts(9));
    expect(again.prs).toEqual([{ number: 12, scope: 'final', autoMergeHead: 'd'.repeat(40), autoMergeAt: ts(9) }]);
  });

  it('refuses a PR that was never handed over', () => {
    expect(() => applyEvent(fresh('feature'), enable, feature, ts(5))).toThrow(TransitionError);
    expect(() => applyEvent(fresh('feature'), enable, feature, ts(5))).toThrow('PR #12 is not handed over on #7');
    expect(() => applyEvent(handedOver(), { kind: 'auto_merge_enabled', pr: 99, head }, feature, ts(5))).toThrow(
      'PR #99 is not handed over on #7',
    );
  });

  it('is refused while awaiting deployment and on a done task', () => {
    const awaiting = drive(
      feature,
      fresh('feature'),
      [{ kind: 'review_handoff', pr: 12, scope: 'final', targets: ['web'] }, 1],
      [{ kind: 'pr_merged', pr: 12, scope: 'final', mergeSha: 'sha-1' }, 2],
    );
    expect(awaiting.status).toBe('awaiting_deployment');
    expect(() => applyEvent(awaiting, enable, feature, ts(5))).toThrow(
      'cannot apply "auto_merge_enabled" while awaiting deployment',
    );
    const done = applyEvent(fresh('feature'), { kind: 'cancelled', reason: 'dropped', approval: approval(ts(1)) }, feature, ts(2));
    expect(() => applyEvent(done, enable, feature, ts(5))).toThrow('cannot apply "auto_merge_enabled" to a done task');
  });

  it('does not mutate the input state', () => {
    const frozen = deepFreeze(handedOver());
    const snapshot = structuredClone(frozen);
    expect(applyEvent(frozen, enable, feature, ts(5))).not.toBe(frozen);
    expect(frozen).toEqual(snapshot);
  });
});

describe('review_handoff', () => {
  const feature = typeDef('feature');
  const prodData = typeDef('production-data');

  it('moves to review, in review, waiting on the owner, and records the PR and targets', () => {
    const next = applyEvent(
      fresh('feature'),
      { kind: 'review_handoff', pr: 11, scope: 'final', targets: ['web', 'api'] },
      feature,
      ts(1),
    );
    expect(next.phase).toBe('review');
    expect(next.status).toBe('in_review');
    expect(next.waitingOn).toBe('owner');
    expect(next.targets).toEqual(['web', 'api']);
    expect(next.prs).toEqual([{ number: 11, scope: 'final' }]);
  });

  it('refuses to reach review without required evidence and names what is missing', () => {
    expect(() =>
      applyEvent(fresh('production-data'), { kind: 'review_handoff', pr: 3, scope: 'final', targets: [] }, prodData, ts(1)),
    ).toThrow(TransitionError);
    expect(() =>
      applyEvent(fresh('production-data'), { kind: 'review_handoff', pr: 3, scope: 'final', targets: [] }, prodData, ts(1)),
    ).toThrow('missing evidence: backup');
  });

  it('names only the evidence kinds that are still missing', () => {
    const withBackup = applyEvent(
      fresh('production-data'),
      { kind: 'evidence_added', evidenceKind: 'backup', ref: 'b' },
      prodData,
      ts(1),
    );
    expect(() =>
      applyEvent(withBackup, { kind: 'review_handoff', pr: 3, scope: 'final', targets: [] }, prodData, ts(2)),
    ).toThrow('missing evidence: dry_run');
  });

  it('accepts the handoff once every required evidence kind exists', () => {
    const next = drive(
      prodData,
      fresh('production-data'),
      [{ kind: 'evidence_added', evidenceKind: 'backup', ref: 'b' }, 1],
      [{ kind: 'evidence_added', evidenceKind: 'dry_run', ref: 'd' }, 2],
      [{ kind: 'review_handoff', pr: 3, scope: 'final', targets: [] }, 3],
    );
    expect(next.status).toBe('in_review');
    expect(next.phase).toBe('review');
  });

  it('rejects a final handoff with no targets when the type requires targets', () => {
    expect(() =>
      applyEvent(fresh('feature'), { kind: 'review_handoff', pr: 11, scope: 'final', targets: [] }, feature, ts(1)),
    ).toThrow(TransitionError);
  });

  it('accepts a final handoff with no event targets when targets were declared by an earlier PR', () => {
    const next = drive(
      feature,
      fresh('feature'),
      [{ kind: 'review_handoff', pr: 11, scope: 'partial', targets: ['web'] }, 1],
      [{ kind: 'review_handoff', pr: 12, scope: 'final', targets: [] }, 2],
    );
    expect(next.targets).toEqual(['web']);
  });

  it('accepts a partial handoff with no targets even when the type requires targets', () => {
    const next = applyEvent(
      fresh('feature'),
      { kind: 'review_handoff', pr: 11, scope: 'partial', targets: [] },
      feature,
      ts(1),
    );
    expect(next.status).toBe('in_review');
    expect(next.targets).toEqual([]);
  });

  it('accepts a final handoff with no targets when the type does not require targets', () => {
    const next = applyEvent(
      fresh('tooling'),
      { kind: 'review_handoff', pr: 4, scope: 'final', targets: [] },
      typeDef('tooling'),
      ts(1),
    );
    expect(next.status).toBe('in_review');
  });

  it('keeps targets as the de-duplicated union across PRs, in first-seen order', () => {
    const next = drive(
      feature,
      fresh('feature'),
      [{ kind: 'review_handoff', pr: 11, scope: 'partial', targets: ['web'] }, 1],
      [{ kind: 'review_handoff', pr: 12, scope: 'final', targets: ['api', 'web'] }, 2],
    );
    expect(next.targets).toEqual(['web', 'api']);
  });

  it('upserts the PR record instead of duplicating it, keeping a recorded merge sha', () => {
    const merged = drive(
      feature,
      fresh('feature'),
      [{ kind: 'review_handoff', pr: 11, scope: 'partial', targets: ['web'] }, 1],
      [{ kind: 'pr_merged', pr: 11, scope: 'partial', mergeSha: 'abc123' }, 2],
    );
    const again = applyEvent(merged, { kind: 'review_handoff', pr: 11, scope: 'final', targets: ['web'] }, feature, ts(3));
    expect(again.prs).toEqual([{ number: 11, scope: 'final', mergeSha: 'abc123' }]);
  });
});

describe('pr_merged', () => {
  it('records the merge sha of a partial PR without moving the task', () => {
    const feature = typeDef('feature');
    const inReview = drive(feature, fresh('feature'), [
      { kind: 'review_handoff', pr: 11, scope: 'partial', targets: ['web'] },
      1,
    ]);
    const next = applyEvent(inReview, { kind: 'pr_merged', pr: 11, scope: 'partial', mergeSha: 'sha-1' }, feature, ts(2));
    expect(next.prs).toEqual([{ number: 11, scope: 'partial', mergeSha: 'sha-1' }]);
    expect(next.status).toBe('in_review');
    expect(next.phase).toBe('review');
    expect(next.waitingOn).toBe('owner');
  });

  describe('a PR that sdlc merge turned auto-merge on for', () => {
    const feature = typeDef('feature');
    const head = 'a'.repeat(40);
    const merge = (pr: number, scope: 'partial' | 'final'): TaskEvent => ({ kind: 'pr_merged', pr, scope, mergeSha: 'sha-1' });
    /** A feature task with `scope` PR 11 handed over, auto-merge on: it waits on GitHub. */
    const autoMerging = (scope: 'partial' | 'final'): TaskState =>
      drive(
        feature,
        fresh('feature'),
        [{ kind: 'review_handoff', pr: 11, scope, targets: ['web'] }, 1],
        [{ kind: 'auto_merge_enabled', pr: 11, head }, 2],
      );

    it('on a partial merge, goes back to waiting on the agent and stays in review', () => {
      const state = autoMerging('partial');
      expect(state.waitingOn).toBe('external');
      const next = applyEvent(state, merge(11, 'partial'), feature, ts(3));
      expect(next.waitingOn).toBe('agent');
      expect(next.status).toBe('in_review');
      expect(next.phase).toBe('review');
      expect(next.pendingTargets).toEqual([]);
      expect(next.prs).toEqual([
        { number: 11, scope: 'partial', autoMergeHead: head, autoMergeAt: ts(2), mergeSha: 'sha-1' },
      ]);
    });

    it('on a final merge, still awaits deployment of every declared target, waiting on GitHub', () => {
      const next = applyEvent(autoMerging('final'), merge(11, 'final'), feature, ts(3));
      expect(next.phase).toBe('delivery');
      expect(next.status).toBe('awaiting_deployment');
      expect(next.waitingOn).toBe('external');
      expect(next.pendingTargets).toEqual(['web']);
      expect(next.finalMergedAt).toBe(ts(3));
    });

    it('on a final merge of a merge type, is still done and completed', () => {
      const tooling = typeDef('tooling');
      const state = drive(
        tooling,
        fresh('tooling'),
        [{ kind: 'review_handoff', pr: 4, scope: 'final', targets: [] }, 1],
        [{ kind: 'auto_merge_enabled', pr: 4, head }, 2],
      );
      const next = applyEvent(state, merge(4, 'final'), tooling, ts(3));
      expect(next.status).toBe('done');
      expect(next.outcome).toBe('completed');
      expect(next.waitingOn).toBe('none');
    });

    it('leaves a task that awaits deployment waiting on GitHub when a partial PR merges after the final one', () => {
      const state = drive(
        feature,
        fresh('feature'),
        [{ kind: 'review_handoff', pr: 11, scope: 'partial', targets: ['web'] }, 1],
        [{ kind: 'auto_merge_enabled', pr: 11, head }, 2],
        [{ kind: 'review_handoff', pr: 12, scope: 'final', targets: ['web'] }, 3],
        [{ kind: 'pr_merged', pr: 12, scope: 'final', mergeSha: 'sha-f' }, 4],
      );
      expect(state.status).toBe('awaiting_deployment');
      const next = applyEvent(state, merge(11, 'partial'), feature, ts(5));
      expect(next.status).toBe('awaiting_deployment');
      expect(next.waitingOn).toBe('external');
      expect(next.pendingTargets).toEqual(['web']);
    });

    it('does not touch waitingOn for a PR that has no auto-merge head, even while it waits on external', () => {
      const state = drive(
        feature,
        fresh('feature'),
        [{ kind: 'review_handoff', pr: 11, scope: 'partial', targets: ['web'] }, 1],
        [{ kind: 'checkpoint', waitingOn: 'external' }, 2],
      );
      expect(state.waitingOn).toBe('external');
      expect(applyEvent(state, merge(11, 'partial'), feature, ts(3)).waitingOn).toBe('external');
    });

    it('does not touch a waitingOn that is not external', () => {
      const state = drive(feature, autoMerging('partial'), [{ kind: 'checkpoint', waitingOn: 'owner' }, 3]);
      expect(applyEvent(state, merge(11, 'partial'), feature, ts(4)).waitingOn).toBe('owner');
    });
  });

  it('on a final merge of a deploy type, awaits deployment of every declared target', () => {
    const feature = typeDef('feature');
    const next = applyEvent(
      featureInReview(['web', 'api']),
      { kind: 'pr_merged', pr: 11, scope: 'final', mergeSha: 'sha-9' },
      feature,
      ts(20),
    );
    expect(next.prs).toEqual([{ number: 11, scope: 'final', mergeSha: 'sha-9' }]);
    expect(next.phase).toBe('delivery');
    expect(next.status).toBe('awaiting_deployment');
    expect(next.waitingOn).toBe('external');
    expect(next.pendingTargets).toEqual(['web', 'api']);
    expect(next.outcome).toBeUndefined();
  });

  it('on a final merge of a merge type, is done and completed', () => {
    const tooling = typeDef('tooling');
    const inReview = drive(tooling, fresh('tooling'), [{ kind: 'review_handoff', pr: 4, scope: 'final', targets: [] }, 1]);
    const next = applyEvent(inReview, { kind: 'pr_merged', pr: 4, scope: 'final', mergeSha: 's' }, tooling, ts(2));
    expect(next.phase).toBe('delivery');
    expect(next.status).toBe('done');
    expect(next.outcome).toBe('completed');
    expect(next.waitingOn).toBe('none');
    expect('outcomeApproval' in next).toBe(false);
  });

  it('on a final merge of a merge-or-acceptance type, is done and completed', () => {
    const artifact = typeDef('artifact');
    const inReview = drive(artifact, fresh('artifact'), [{ kind: 'review_handoff', pr: 5, scope: 'final', targets: [] }, 1]);
    const next = applyEvent(inReview, { kind: 'pr_merged', pr: 5, scope: 'final', mergeSha: 's' }, artifact, ts(2));
    expect(next.status).toBe('done');
    expect(next.outcome).toBe('completed');
  });

  it.each(['analysis', 'production-data'] as const)(
    'on a final merge of owner-closed type %s, pauses waiting on the owner',
    typeId => {
      const def = typeDef(typeId);
      const evidence: Array<[TaskEvent, number]> = def.requiresBeforeReview.map((kind, i) => [
        { kind: 'evidence_added', evidenceKind: kind, ref: `ref-${kind}` },
        1 + i,
      ]);
      const ready = drive(def, fresh(typeId), ...evidence, [{ kind: 'review_handoff', pr: 6, scope: 'final', targets: [] }, 5]);
      const next = applyEvent(ready, { kind: 'pr_merged', pr: 6, scope: 'final', mergeSha: 's' }, def, ts(6));
      expect(next.phase).toBe('delivery');
      expect(next.status).toBe('paused');
      expect(next.waitingOn).toBe('owner');
      expect(next.outcome).toBeUndefined();
    },
  );

  it('stamps finalMergedAt on a final merge only', () => {
    const feature = typeDef('feature');
    const partial = applyEvent(fresh('feature'), { kind: 'pr_merged', pr: 1, scope: 'partial', mergeSha: 'a' }, feature, ts(1));
    expect(partial.finalMergedAt).toBeUndefined();
    const final = applyEvent(
      partial,
      { kind: 'pr_merged', pr: 2, scope: 'final', mergeSha: 'b', targets: ['web'] },
      feature,
      ts(2),
    );
    expect(final.finalMergedAt).toBe(ts(2));
  });

  it('treats the merged report of an owner-acceptance type as its published result', () => {
    const analysis = typeDef('analysis');
    const inReview = drive(analysis, fresh('analysis'), [{ kind: 'review_handoff', pr: 6, scope: 'final', targets: [] }, 1]);
    expect(inReview.resultPublishedAt).toBeUndefined();
    const next = applyEvent(inReview, { kind: 'pr_merged', pr: 6, scope: 'final', mergeSha: 's' }, analysis, ts(2));
    expect(next.resultPublishedAt).toBe(ts(2));
    expect(next.status).toBe('paused');
  });

  it('keeps a result that was already published when the report PR merges', () => {
    const analysis = typeDef('analysis');
    const next = drive(
      analysis,
      fresh('analysis'),
      [{ kind: 'stage_published', phase: 'delivery', needsApproval: true }, 1],
      [{ kind: 'pr_merged', pr: 6, scope: 'final', mergeSha: 's' }, 2],
    );
    expect(next.resultPublishedAt).toBe(ts(1));
  });

  it('does not publish a result on merge for other types', () => {
    const prodData = typeDef('production-data');
    const next = applyEvent(fresh('production-data'), { kind: 'pr_merged', pr: 6, scope: 'final', mergeSha: 's' }, prodData, ts(2));
    expect(next.resultPublishedAt).toBeUndefined();
    const feature = typeDef('feature');
    const merged = applyEvent(
      fresh('feature'),
      { kind: 'pr_merged', pr: 6, scope: 'final', mergeSha: 's', targets: ['web'] },
      feature,
      ts(2),
    );
    expect(merged.resultPublishedAt).toBeUndefined();
  });

  it('unions the targets declared on the merged PR into the task targets', () => {
    const feature = typeDef('feature');
    const next = applyEvent(
      featureInReview(['web']),
      { kind: 'pr_merged', pr: 11, scope: 'final', mergeSha: 's', targets: ['api', 'web'] },
      feature,
      ts(20),
    );
    expect(next).toMatchObject({ status: 'awaiting_deployment', targets: ['web', 'api'], pendingTargets: ['web', 'api'] });
  });

  it('refuses a final merge that would await deployment with no targets', () => {
    const feature = typeDef('feature');
    expect(() =>
      applyEvent(fresh('feature'), { kind: 'pr_merged', pr: 6, scope: 'final', mergeSha: 's' }, feature, ts(2)),
    ).toThrow(new TransitionError('no targets declared on PR #6; add a Targets: line or run review handoff --targets'));
  });

  it('records a merge for a PR that was never handed off', () => {
    const tooling = typeDef('tooling');
    const next = applyEvent(fresh('tooling'), { kind: 'pr_merged', pr: 99, scope: 'final', mergeSha: 'late' }, tooling, ts(1));
    expect(next.prs).toEqual([{ number: 99, scope: 'final', mergeSha: 'late' }]);
    expect(next.status).toBe('done');
  });

  it('records a partial merge for a PR that was never handed off, without moving the task', () => {
    const next = applyEvent(
      fresh('feature'),
      { kind: 'pr_merged', pr: 98, scope: 'partial', mergeSha: 'early' },
      typeDef('feature'),
      ts(1),
    );
    expect(next.prs).toEqual([{ number: 98, scope: 'partial', mergeSha: 'early' }]);
    expect(next.status).toBe('in_progress');
    expect(next.phase).toBe('intake');
  });

  it('keeps earlier merged PRs when the final PR merges', () => {
    const feature = typeDef('feature');
    const next = drive(
      feature,
      fresh('feature'),
      [{ kind: 'review_handoff', pr: 11, scope: 'partial', targets: ['web'] }, 1],
      [{ kind: 'pr_merged', pr: 11, scope: 'partial', mergeSha: 'sha-a' }, 2],
      [{ kind: 'review_handoff', pr: 12, scope: 'final', targets: ['web'] }, 3],
      [{ kind: 'pr_merged', pr: 12, scope: 'final', mergeSha: 'sha-b' }, 4],
    );
    expect(next.prs).toEqual([
      { number: 11, scope: 'partial', mergeSha: 'sha-a' },
      { number: 12, scope: 'final', mergeSha: 'sha-b' },
    ]);
    expect(next.pendingTargets).toEqual(['web']);
  });
});

describe('targets_deployed', () => {
  const feature = typeDef('feature');
  const awaiting = (targets: string[]): TaskState =>
    applyEvent(featureInReview(targets), { kind: 'pr_merged', pr: 11, scope: 'final', mergeSha: 'sha' }, feature, ts(20));

  it('is only valid while awaiting deployment', () => {
    expect(() =>
      applyEvent(featureInReview(['web']), { kind: 'targets_deployed', targets: ['web'], deploymentUrls: [] }, feature, ts(21)),
    ).toThrow(TransitionError);
    expect(() =>
      applyEvent(fresh('feature'), { kind: 'targets_deployed', targets: ['web'], deploymentUrls: [] }, feature, ts(21)),
    ).toThrow(TransitionError);
  });

  it('removes deployed targets, appends deployment urls, and stays awaiting while targets remain', () => {
    const next = applyEvent(
      awaiting(['web', 'api']),
      { kind: 'targets_deployed', targets: ['web'], deploymentUrls: ['https://example.test/deploy/1'] },
      feature,
      ts(21),
    );
    expect(next.pendingTargets).toEqual(['api']);
    expect(next.deliveredBy).toEqual(['https://example.test/deploy/1']);
    expect(next.status).toBe('awaiting_deployment');
    expect(next.waitingOn).toBe('external');
    expect(next.outcome).toBeUndefined();
  });

  it('completes the task when the last pending target is deployed', () => {
    const next = applyEvent(
      awaiting(['web']),
      { kind: 'targets_deployed', targets: ['web'], deploymentUrls: ['https://example.test/deploy/1'] },
      feature,
      ts(21),
    );
    expect(next.pendingTargets).toEqual([]);
    expect(next.status).toBe('done');
    expect(next.outcome).toBe('completed');
    expect(next.waitingOn).toBe('none');
  });

  it('ignores targets that are not pending and does not repeat a recorded deployment url', () => {
    const once = applyEvent(
      awaiting(['web', 'api']),
      { kind: 'targets_deployed', targets: ['web'], deploymentUrls: ['https://example.test/deploy/1'] },
      feature,
      ts(21),
    );
    const again = applyEvent(
      once,
      { kind: 'targets_deployed', targets: ['web', 'ghost'], deploymentUrls: ['https://example.test/deploy/1'] },
      feature,
      ts(22),
    );
    expect(again.pendingTargets).toEqual(['api']);
    expect(again.deliveredBy).toEqual(['https://example.test/deploy/1']);
    expect(again.status).toBe('awaiting_deployment');
  });

  it('feature with two targets stays awaiting deployment until both are deployed', () => {
    const afterWeb = applyEvent(
      awaiting(['web', 'api']),
      { kind: 'targets_deployed', targets: ['web'], deploymentUrls: ['https://example.test/deploy/web'] },
      feature,
      ts(21),
    );
    expect(afterWeb.status).toBe('awaiting_deployment');
    expect(afterWeb.pendingTargets).toEqual(['api']);

    const afterApi = applyEvent(
      afterWeb,
      { kind: 'targets_deployed', targets: ['api'], deploymentUrls: ['https://example.test/deploy/api'] },
      feature,
      ts(22),
    );
    expect(afterApi.status).toBe('done');
    expect(afterApi.outcome).toBe('completed');
    expect(afterApi.deliveredBy).toEqual(['https://example.test/deploy/web', 'https://example.test/deploy/api']);
  });
});

describe('while awaiting deployment', () => {
  const feature = typeDef('feature');
  const awaiting = (): TaskState =>
    drive(
      feature,
      fresh('feature'),
      [{ kind: 'stage_published', phase: 'planning', needsApproval: false }, 1],
      [{ kind: 'review_handoff', pr: 11, scope: 'final', targets: ['web', 'api'] }, 2],
      [{ kind: 'pr_merged', pr: 11, scope: 'final', mergeSha: 'sha-1' }, 3],
    );

  it('starts from awaiting_deployment with every target pending', () => {
    expect(awaiting().status).toBe('awaiting_deployment');
    expect(awaiting().pendingTargets).toEqual(['web', 'api']);
  });

  const blocked: Array<[string, TaskEvent]> = [
    ['phase_started', { kind: 'phase_started', phase: 'delivery' }],
    ['stage_published', { kind: 'stage_published', phase: 'delivery', needsApproval: true }],
    ['stage_approved', { kind: 'stage_approved', phase: 'planning', approval: approval(ts(50)) }],
    ['evidence_added', { kind: 'evidence_added', evidenceKind: 'backup', ref: 'b' }],
    ['review_handoff', { kind: 'review_handoff', pr: 12, scope: 'final', targets: ['web'] }],
    ['auto_merge_enabled', { kind: 'auto_merge_enabled', pr: 11, head: 'a'.repeat(40) }],
  ];

  it.each(blocked)('rejects %s so the task cannot be pulled out of deployment', (_name, event) => {
    expect(() => applyEvent(awaiting(), event, feature, ts(60))).toThrow(TransitionError);
    expect(() => applyEvent(awaiting(), event, feature, ts(60))).toThrow(/awaiting deployment/);
  });

  it('still completes through targets_deployed after a rejected event', () => {
    const state = awaiting();
    expect(() => applyEvent(state, { kind: 'phase_started', phase: 'delivery' }, feature, ts(60))).toThrow(TransitionError);
    const done = applyEvent(state, { kind: 'targets_deployed', targets: ['web', 'api'], deploymentUrls: [] }, feature, ts(61));
    expect(done.status).toBe('done');
  });

  it('lets a checkpoint update notes but ignores its status and waiting-on', () => {
    const next = applyEvent(
      awaiting(),
      { kind: 'checkpoint', status: 'blocked', waitingOn: 'owner', currentStep: 'Watching the rollout', agent: 'claude/ops' },
      feature,
      ts(60),
    );
    expect(next.status).toBe('awaiting_deployment');
    expect(next.waitingOn).toBe('external');
    expect(next.currentStep).toBe('Watching the rollout');
    expect(next.agent).toBe('claude/ops');
  });

  it('records a partial PR merge without touching status, phase or pending targets', () => {
    const partial = applyEvent(awaiting(), { kind: 'pr_merged', pr: 12, scope: 'partial', mergeSha: 'sha-2' }, feature, ts(60));
    expect(partial.prs).toEqual([
      { number: 11, scope: 'final', mergeSha: 'sha-1' },
      { number: 12, scope: 'partial', mergeSha: 'sha-2' },
    ]);
    expect(partial.status).toBe('awaiting_deployment');
    expect(partial.pendingTargets).toEqual(['web', 'api']);
  });

  it('records another final PR merge without resetting targets that were already deployed', () => {
    const afterWeb = applyEvent(
      awaiting(),
      { kind: 'targets_deployed', targets: ['web'], deploymentUrls: ['https://example.test/deploy/web'] },
      feature,
      ts(20),
    );
    const next = applyEvent(afterWeb, { kind: 'pr_merged', pr: 12, scope: 'final', mergeSha: 'sha-2' }, feature, ts(60));
    expect(next.prs).toEqual([
      { number: 11, scope: 'final', mergeSha: 'sha-1' },
      { number: 12, scope: 'final', mergeSha: 'sha-2' },
    ]);
    expect(next.status).toBe('awaiting_deployment');
    expect(next.phase).toBe('delivery');
    expect(next.waitingOn).toBe('external');
    expect(next.pendingTargets).toEqual(['api']);
    expect(next.targets).toEqual(['web', 'api']);
  });

  it('can still be cancelled', () => {
    const next = applyEvent(awaiting(), { kind: 'cancelled', reason: 'rolled back', approval: approval(ts(50)) }, feature, ts(60));
    expect(next.status).toBe('done');
    expect(next.outcome).toBe('cancelled');
  });

  it('rejects targets_deployed in every status other than awaiting_deployment', () => {
    const event: TaskEvent = { kind: 'targets_deployed', targets: ['web'], deploymentUrls: [] };
    const paused = applyEvent(fresh('feature'), { kind: 'stage_published', phase: 'planning', needsApproval: true }, feature, ts(1));
    const blockedState = applyEvent(fresh('feature'), { kind: 'checkpoint', status: 'blocked' }, feature, ts(1));
    for (const state of [fresh('feature'), paused, blockedState, featureInReview(['web'])]) {
      expect(() => applyEvent(state, event, feature, ts(70))).toThrow(TransitionError);
    }
  });
});

describe('accepted', () => {
  const analysis = typeDef('analysis');
  const published = (): TaskState =>
    applyEvent(fresh('analysis'), { kind: 'stage_published', phase: 'delivery', needsApproval: true }, analysis, ts(10));

  it('completes an owner-acceptance task when the owner accepts after the result was published', () => {
    const next = applyEvent(published(), { kind: 'accepted', approval: approval(ts(11)) }, analysis, ts(12));
    expect(next.status).toBe('done');
    expect(next.outcome).toBe('completed');
    expect(next.waitingOn).toBe('none');
  });

  it('records the accepting approval as the outcome approval, without aliasing it', () => {
    const a = approval(ts(11));
    const next = applyEvent(published(), { kind: 'accepted', approval: a }, analysis, ts(12));
    expect(next.outcomeApproval).toEqual(a);
    a.by = 'someone-else';
    expect(next.outcomeApproval?.by).toBe('owner-login');
  });

  it('acceptance after delivery reaches done in one event', () => {
    const next = drive(
      analysis,
      fresh('analysis'),
      [{ kind: 'phase_started', phase: 'analysis' }, 1],
      [{ kind: 'stage_published', phase: 'delivery', needsApproval: true }, 2],
      [{ kind: 'accepted', approval: approval(ts(3)) }, 4],
    );
    expect(next.status).toBe('done');
    expect(next.outcome).toBe('completed');
  });

  it('analysis delivered through a merged report is accepted by a newer approval', () => {
    const merged = drive(
      analysis,
      fresh('analysis'),
      [{ kind: 'review_handoff', pr: 6, scope: 'final', targets: [] }, 1],
      [{ kind: 'pr_merged', pr: 6, scope: 'final', mergeSha: 's' }, 2],
    );
    expect(() => applyEvent(merged, { kind: 'accepted', approval: approval(ts(1)) }, analysis, ts(3))).toThrow(
      TransitionError,
    );
    const next = applyEvent(merged, { kind: 'accepted', approval: approval(ts(3)) }, analysis, ts(4));
    expect(next.status).toBe('done');
    expect(next.outcome).toBe('completed');
  });

  it('rejects an acceptance older than a reopen even when it is newer than the published result', () => {
    const reopened = drive(
      analysis,
      fresh('analysis'),
      [{ kind: 'stage_published', phase: 'delivery', needsApproval: true }, 1],
      [{ kind: 'cancelled', reason: 'on hold', approval: approval(ts(2)) }, 3],
      [{ kind: 'reopened' }, 4],
    );
    expect(reopened.resultPublishedAt).toBe(ts(1));
    expect(() => applyEvent(reopened, { kind: 'accepted', approval: approval(ts(2)) }, analysis, ts(5))).toThrow(/reopen/);
    expect(() => applyEvent(reopened, { kind: 'accepted', approval: approval(ts(4)) }, analysis, ts(5))).toThrow(
      TransitionError,
    );
    expect(applyEvent(reopened, { kind: 'accepted', approval: approval(ts(5)) }, analysis, ts(6)).status).toBe('done');
  });

  it('completes a merge-or-acceptance task that was never merged', () => {
    const artifact = typeDef('artifact');
    const next = drive(
      artifact,
      fresh('artifact'),
      [{ kind: 'stage_published', phase: 'review', needsApproval: true }, 1],
      [{ kind: 'accepted', approval: approval(ts(2)) }, 3],
    );
    expect(next.status).toBe('done');
    expect(next.outcome).toBe('completed');
  });

  it('rejects acceptance for types that do not end on owner acceptance', () => {
    for (const id of ['feature', 'tooling', 'production-data']) {
      const def = typeDef(id);
      const state = applyEvent(fresh(id), { kind: 'stage_published', phase: 'delivery', needsApproval: true }, def, ts(10));
      expect(() => applyEvent(state, { kind: 'accepted', approval: approval(ts(11)) }, def, ts(12))).toThrow(
        TransitionError,
      );
    }
  });

  it('rejects acceptance before any result was published', () => {
    expect(() => applyEvent(fresh('analysis'), { kind: 'accepted', approval: approval(ts(11)) }, analysis, ts(12))).toThrow(
      TransitionError,
    );
  });

  it('rejects acceptance at or before the result publication time', () => {
    expect(() => applyEvent(published(), { kind: 'accepted', approval: approval(ts(9)) }, analysis, ts(12))).toThrow(
      TransitionError,
    );
    expect(() => applyEvent(published(), { kind: 'accepted', approval: approval(ts(10)) }, analysis, ts(12))).toThrow(
      TransitionError,
    );
  });

  it('rejects an acceptance that predates a re-published result', () => {
    const republished = applyEvent(published(), { kind: 'stage_published', phase: 'delivery', needsApproval: true }, analysis, ts(20));
    expect(() => applyEvent(republished, { kind: 'accepted', approval: approval(ts(15)) }, analysis, ts(21))).toThrow(
      TransitionError,
    );
  });
});

describe('confirmed_ran', () => {
  const prodData = typeDef('production-data');
  const reviewReady = (): TaskState =>
    drive(
      prodData,
      fresh('production-data'),
      [{ kind: 'evidence_added', evidenceKind: 'backup', ref: 'b' }, 1],
      [{ kind: 'evidence_added', evidenceKind: 'dry_run', ref: 'd' }, 2],
      [{ kind: 'review_handoff', pr: 8, scope: 'final', targets: [] }, 3],
    );

  it('completes an owner-confirmation task after the final merge', () => {
    const merged = applyEvent(reviewReady(), { kind: 'pr_merged', pr: 8, scope: 'final', mergeSha: 's' }, prodData, ts(4));
    const next = applyEvent(merged, { kind: 'confirmed_ran', approval: approval(ts(5)) }, prodData, ts(6));
    expect(next.status).toBe('done');
    expect(next.outcome).toBe('completed');
    expect(next.waitingOn).toBe('none');
  });

  it('records the confirming approval as the outcome approval', () => {
    const a = approval(ts(5), { source: 'prompt', ref: 'prompt-17' });
    const merged = applyEvent(reviewReady(), { kind: 'pr_merged', pr: 8, scope: 'final', mergeSha: 's' }, prodData, ts(4));
    const next = applyEvent(merged, { kind: 'confirmed_ran', approval: a }, prodData, ts(6));
    expect(next.outcomeApproval).toEqual(a);
  });

  it('a reopened task cannot be closed again by the old confirmation', () => {
    const done = drive(
      prodData,
      reviewReady(),
      [{ kind: 'pr_merged', pr: 8, scope: 'final', mergeSha: 's' }, 4],
      [{ kind: 'confirmed_ran', approval: approval(ts(5)) }, 6],
    );
    expect(done.status).toBe('done');

    const reopened = applyEvent(done, { kind: 'reopened' }, prodData, ts(7));
    expect(reopened.finalMergedAt).toBeUndefined();
    // No final merge yet in the new cycle: even a fresh approval cannot confirm a run of the old merge.
    expect(() => applyEvent(reopened, { kind: 'confirmed_ran', approval: approval(ts(5)) }, prodData, ts(9))).toThrow(
      TransitionError,
    );
    expect(() => applyEvent(reopened, { kind: 'confirmed_ran', approval: approval(ts(8)) }, prodData, ts(9))).toThrow(
      /final PR has not been merged/,
    );

    const remerged = drive(
      prodData,
      reopened,
      [{ kind: 'review_handoff', pr: 9, scope: 'final', targets: [] }, 8],
      [{ kind: 'pr_merged', pr: 9, scope: 'final', mergeSha: 's2' }, 9],
    );
    expect(remerged.finalMergedAt).toBe(ts(9));
    // The merge is new, but the old approval predates the reopen.
    expect(() => applyEvent(remerged, { kind: 'confirmed_ran', approval: approval(ts(5)) }, prodData, ts(10))).toThrow(/reopen/);
    expect(() => applyEvent(remerged, { kind: 'confirmed_ran', approval: approval(ts(7)) }, prodData, ts(10))).toThrow(
      TransitionError,
    );
    const again = applyEvent(remerged, { kind: 'confirmed_ran', approval: approval(ts(10)) }, prodData, ts(11));
    expect(again.status).toBe('done');
    expect(again.outcomeApproval?.at).toBe(ts(10));
  });

  it('rejects confirmation before the final PR merged', () => {
    expect(() => applyEvent(reviewReady(), { kind: 'confirmed_ran', approval: approval(ts(5)) }, prodData, ts(6))).toThrow(
      TransitionError,
    );
    expect(() => applyEvent(fresh('production-data'), { kind: 'confirmed_ran', approval: approval(ts(5)) }, prodData, ts(6))).toThrow(
      TransitionError,
    );
  });

  it('rejects confirmation when only a partial PR merged', () => {
    const partial = applyEvent(
      reviewReady(),
      { kind: 'pr_merged', pr: 9, scope: 'partial', mergeSha: 'p' },
      prodData,
      ts(4),
    );
    expect(() => applyEvent(partial, { kind: 'confirmed_ran', approval: approval(ts(5)) }, prodData, ts(6))).toThrow(
      TransitionError,
    );
  });

  it('rejects confirmation for types that do not end on owner confirmation', () => {
    const tooling = typeDef('tooling');
    const merged = applyEvent(fresh('tooling'), { kind: 'pr_merged', pr: 1, scope: 'partial', mergeSha: 's' }, tooling, ts(1));
    expect(() => applyEvent(merged, { kind: 'confirmed_ran', approval: approval(ts(2)) }, tooling, ts(3))).toThrow(
      TransitionError,
    );
    const analysis = typeDef('analysis');
    expect(() => applyEvent(fresh('analysis'), { kind: 'confirmed_ran', approval: approval(ts(2)) }, analysis, ts(3))).toThrow(
      TransitionError,
    );
  });
});

describe('cancelled', () => {
  const feature = typeDef('feature');

  it('ends an open task as done with a cancelled outcome and the reason', () => {
    const next = applyEvent(
      fresh('feature'),
      { kind: 'cancelled', reason: 'no longer needed', approval: approval(ts(1)) },
      feature,
      ts(2),
    );
    expect(next.status).toBe('done');
    expect(next.outcome).toBe('cancelled');
    expect(next.cancelReason).toBe('no longer needed');
    expect(next.waitingOn).toBe('none');
  });

  it('records the cancelling approval as the outcome approval', () => {
    const a = approval(ts(1), { source: 'prompt', ref: 'prompt-3' });
    const next = applyEvent(fresh('feature'), { kind: 'cancelled', reason: 'dropped', approval: a }, feature, ts(2));
    expect(next.outcomeApproval).toEqual(a);
  });

  it.each([
    ['paused', (): TaskState => applyEvent(fresh('feature'), { kind: 'stage_published', phase: 'planning', needsApproval: true }, feature, ts(1))],
    ['in_review', (): TaskState => featureInReview(['web'])],
    [
      'awaiting_deployment',
      (): TaskState =>
        applyEvent(featureInReview(['web']), { kind: 'pr_merged', pr: 11, scope: 'final', mergeSha: 's' }, feature, ts(20)),
    ],
  ] as const)('cancels from %s', (_label, make) => {
    const next = applyEvent(make(), { kind: 'cancelled', reason: 'dropped', approval: approval(ts(30)) }, feature, ts(31));
    expect(next.status).toBe('done');
    expect(next.outcome).toBe('cancelled');
  });

  it('clears pending targets when cancelled from awaiting deployment', () => {
    const awaiting = applyEvent(featureInReview(['web', 'api']), { kind: 'pr_merged', pr: 11, scope: 'final', mergeSha: 's' }, feature, ts(20));
    expect(awaiting.pendingTargets).toEqual(['web', 'api']);
    const next = applyEvent(awaiting, { kind: 'cancelled', reason: 'rolled back', approval: approval(ts(30)) }, feature, ts(31));
    expect(next.pendingTargets).toEqual([]);
    expect(next.targets).toEqual(['web', 'api']);
  });

  it('rejects a cancellation that is not newer than the last reopen', () => {
    const reopened = drive(
      feature,
      fresh('feature'),
      [{ kind: 'cancelled', reason: 'first', approval: approval(ts(1)) }, 2],
      [{ kind: 'reopened' }, 3],
    );
    expect(() =>
      applyEvent(reopened, { kind: 'cancelled', reason: 'stale', approval: approval(ts(1)) }, feature, ts(5)),
    ).toThrow(/reopen/);
    expect(() =>
      applyEvent(reopened, { kind: 'cancelled', reason: 'stale', approval: approval(ts(3)) }, feature, ts(5)),
    ).toThrow(TransitionError);
    const next = applyEvent(reopened, { kind: 'cancelled', reason: 'fresh', approval: approval(ts(4)) }, feature, ts(5));
    expect(next.status).toBe('done');
    expect(next.cancelReason).toBe('fresh');
  });

  it('cannot cancel a task that is already done', () => {
    const done = applyEvent(
      fresh('feature'),
      { kind: 'cancelled', reason: 'first', approval: approval(ts(1)) },
      feature,
      ts(2),
    );
    expect(() =>
      applyEvent(done, { kind: 'cancelled', reason: 'second', approval: approval(ts(3)) }, feature, ts(4)),
    ).toThrow(TransitionError);
  });
});

describe('reopened', () => {
  const feature = typeDef('feature');

  it('is only valid from done', () => {
    expect(() => applyEvent(fresh('feature'), { kind: 'reopened' }, feature, ts(1))).toThrow(TransitionError);
  });

  it('cancel then reopen restores an open task', () => {
    const cancelled = applyEvent(
      fresh('feature'),
      { kind: 'cancelled', reason: 'changed our minds', approval: approval(ts(1)) },
      feature,
      ts(2),
    );
    expect(cancelled.status).toBe('done');
    expect(cancelled.outcome).toBe('cancelled');

    const reopened = applyEvent(cancelled, { kind: 'reopened' }, feature, ts(3));
    expect(reopened.status).toBe('in_progress');
    expect(reopened.waitingOn).toBe('agent');
    expect(reopened.outcome).toBeUndefined();
    expect('outcome' in reopened).toBe(false);
    expect(reopened.cancelReason).toBeUndefined();
    expect('outcomeApproval' in reopened).toBe(false);
  });

  it('clears every stage approval, keeping the published revisions', () => {
    const done = drive(
      feature,
      fresh('feature'),
      [{ kind: 'stage_published', phase: 'brainstorming', needsApproval: true }, 1],
      [{ kind: 'stage_approved', phase: 'brainstorming', approval: approval(ts(2)) }, 3],
      [{ kind: 'stage_published', phase: 'planning', needsApproval: true }, 4],
      [{ kind: 'stage_approved', phase: 'planning', approval: approval(ts(5)) }, 6],
      [{ kind: 'cancelled', reason: 'on hold', approval: approval(ts(7)) }, 8],
    );
    expect(done.stages.planning?.approval).toBeDefined();

    const reopened = applyEvent(done, { kind: 'reopened' }, feature, ts(9));

    for (const phase of ['brainstorming', 'planning'] as const) {
      expect(reopened.stages[phase]).toEqual({ revision: 1, publishedAt: done.stages[phase]?.publishedAt });
      expect('approval' in reopened.stages[phase]!).toBe(false);
    }
    expect(done.stages.planning?.approval).toBeDefined(); // the input is not changed
  });

  it('restarts at the first phase of the type and records when it was reopened', () => {
    const cancelled = applyEvent(
      fresh('feature'),
      { kind: 'cancelled', reason: 'paused for now', approval: approval(ts(1)) },
      feature,
      ts(2),
    );
    expect(cancelled.reopenedAt).toBeUndefined();
    const reopened = applyEvent(cancelled, { kind: 'reopened' }, feature, ts(3));
    expect(reopened.phase).toBe('intake');
    expect(reopened.reopenedAt).toBe(ts(3));
  });

  it('a reopened delivered task can go back to an earlier phase', () => {
    const done = drive(
      feature,
      featureInReview(['web']),
      [{ kind: 'pr_merged', pr: 11, scope: 'final', mergeSha: 's' }, 20],
      [{ kind: 'targets_deployed', targets: ['web'], deploymentUrls: ['https://example.test/deploy/1'] }, 21],
    );
    expect(done.status).toBe('done');
    expect(done.phase).toBe('delivery');
    const reopened = applyEvent(done, { kind: 'reopened' }, feature, ts(22));
    const next = applyEvent(reopened, { kind: 'phase_started', phase: 'implementation' }, feature, ts(23));
    expect(next.phase).toBe('implementation');
    expect(next.status).toBe('in_progress');
  });

  it('keeps the latest reopen time when a task is reopened twice', () => {
    const next = drive(
      feature,
      fresh('feature'),
      [{ kind: 'cancelled', reason: 'a', approval: approval(ts(1)) }, 2],
      [{ kind: 'reopened' }, 3],
      [{ kind: 'cancelled', reason: 'b', approval: approval(ts(4)) }, 5],
      [{ kind: 'reopened' }, 6],
    );
    expect(next.reopenedAt).toBe(ts(6));
  });

  it('does not mutate a done input state', () => {
    const done = deepFreeze(
      applyEvent(
        fresh('feature'),
        { kind: 'cancelled', reason: 'dropped', approval: approval(ts(1)) },
        feature,
        ts(2),
      ),
    );
    const snapshot = structuredClone(done);
    expect(applyEvent(done, { kind: 'reopened' }, feature, ts(3)).status).toBe('in_progress');
    expect(done).toEqual(snapshot);
  });

  it('keeps the published result when a cancelled task is reopened, since nothing accepted it', () => {
    const analysis = typeDef('analysis');
    const cancelled = drive(
      analysis,
      fresh('analysis'),
      [{ kind: 'stage_published', phase: 'delivery', needsApproval: true }, 1],
      [{ kind: 'cancelled', reason: 'on hold', approval: approval(ts(2)) }, 3],
    );
    const reopened = applyEvent(cancelled, { kind: 'reopened' }, analysis, ts(4));
    expect(reopened.resultPublishedAt).toBe(ts(1));
    const accepted = applyEvent(reopened, { kind: 'accepted', approval: approval(ts(5)) }, analysis, ts(6));
    expect(accepted.status).toBe('done');
  });

  it('reopens a completed task and discards the stale published result', () => {
    const analysis = typeDef('analysis');
    const done = drive(
      analysis,
      fresh('analysis'),
      [{ kind: 'stage_published', phase: 'delivery', needsApproval: true }, 1],
      [{ kind: 'accepted', approval: approval(ts(2)) }, 3],
    );
    expect(done.status).toBe('done');
    const reopened = applyEvent(done, { kind: 'reopened' }, analysis, ts(4));
    expect(reopened.status).toBe('in_progress');
    expect(reopened.outcome).toBeUndefined();
    expect(reopened.resultPublishedAt).toBeUndefined();
    expect('outcomeApproval' in reopened).toBe(false);
    // The earlier acceptance must not be able to close the reopened task again.
    expect(() => applyEvent(reopened, { kind: 'accepted', approval: approval(ts(2)) }, analysis, ts(5))).toThrow(
      TransitionError,
    );
  });
});

describe('checkpoint', () => {
  const feature = typeDef('feature');

  it('updates only the provided fields', () => {
    const next = applyEvent(
      fresh('feature'),
      { kind: 'checkpoint', currentStep: 'Writing tests', agent: 'claude/developer' },
      feature,
      ts(1),
    );
    expect(next.currentStep).toBe('Writing tests');
    expect(next.agent).toBe('claude/developer');
    expect(next.nextStep).toBe('');
    expect(next.status).toBe('in_progress');
    expect(next.waitingOn).toBe('agent');
    expect(next.updatedAt).toBe(ts(1));
  });

  it('updates status and waiting-on of an open task', () => {
    const next = applyEvent(
      fresh('feature'),
      { kind: 'checkpoint', status: 'blocked', waitingOn: 'external', nextStep: 'Wait for the API key' },
      feature,
      ts(1),
    );
    expect(next.status).toBe('blocked');
    expect(next.waitingOn).toBe('external');
    expect(next.nextStep).toBe('Wait for the API key');
  });

  it('never changes status or waiting-on of a done task but still updates the notes', () => {
    const done = applyEvent(
      fresh('feature'),
      { kind: 'cancelled', reason: 'dropped', approval: approval(ts(1)) },
      feature,
      ts(2),
    );
    const next = applyEvent(
      done,
      {
        kind: 'checkpoint',
        status: 'in_progress',
        waitingOn: 'agent',
        currentStep: 'Cancelled — dropped',
        nextStep: 'None',
        agent: 'claude/developer',
      },
      feature,
      ts(3),
    );
    expect(next.status).toBe('done');
    expect(next.waitingOn).toBe('none');
    expect(next.outcome).toBe('cancelled');
    expect(next.currentStep).toBe('Cancelled — dropped');
    expect(next.nextStep).toBe('None');
    expect(next.agent).toBe('claude/developer');
    expect(next.updatedAt).toBe(ts(3));
  });

  it('accepts an empty checkpoint on a done task', () => {
    const done = applyEvent(
      fresh('feature'),
      { kind: 'cancelled', reason: 'dropped', approval: approval(ts(1)) },
      feature,
      ts(2),
    );
    const next = applyEvent(done, { kind: 'checkpoint' }, feature, ts(3));
    expect(next.status).toBe('done');
    expect(next.updatedAt).toBe(ts(3));
  });
});

describe('gap_recorded', () => {
  const feature = typeDef('feature');
  const gap = (n: number, overrides: Partial<Gap> = {}): Gap => ({
    at: ts(n),
    rule: 'plan-not-approved',
    text: `edit ${n}`,
    harness: 'claude',
    blocked: false,
    ...overrides,
  });

  it('keeps the newest time of an unblocked unsafe gap in lastUnsafeGapAt, past the MAX_GAPS cap', () => {
    const harmless = (n: number) => gap(n, { rule: 'subagent-tier', text: `tier ${n}` });
    const first = applyEvent(
      fresh('feature'),
      { kind: 'gap_recorded', gaps: [gap(1, { rule: 'force-push' }), gap(9, { rule: 'rm-rf', blocked: true }), harmless(10)] },
      feature,
      ts(20),
    );
    expect(first.lastUnsafeGapAt).toBe(ts(1));

    const later = applyEvent(
      first,
      { kind: 'gap_recorded', gaps: Array.from({ length: MAX_GAPS + 1 }, (_, i) => harmless(30 + i)) },
      feature,
      ts(80),
    );
    expect(later.gaps?.some(entry => entry.rule === 'force-push')).toBe(false);
    expect(later.lastUnsafeGapAt).toBe(ts(1));

    const newer = applyEvent(later, { kind: 'gap_recorded', gaps: [gap(5, { rule: 'agent-merge' }), gap(90, { rule: 'ai-cli' })] }, feature, ts(95));
    expect(newer.lastUnsafeGapAt).toBe(ts(90));
    const older = applyEvent(newer, { kind: 'gap_recorded', gaps: [gap(2, { rule: 'no-verify', text: 'old' })] }, feature, ts(96));
    expect(older.lastUnsafeGapAt).toBe(ts(90));
  });

  it('keeps an unreadable time of an unsafe gap in lastUnsafeGapAt, so it never clears the owner gate', () => {
    const first = applyEvent(fresh('feature'), { kind: 'gap_recorded', gaps: [gap(1, { rule: 'force-push', at: 'garbage' })] }, feature, ts(5));
    expect(first.lastUnsafeGapAt).toBe('garbage');
    const next = applyEvent(first, { kind: 'gap_recorded', gaps: [gap(9, { rule: 'force-push', text: 'b' })] }, feature, ts(10));
    expect(next.lastUnsafeGapAt).toBe('garbage');
  });

  it('sets no lastUnsafeGapAt for harmless or blocked gaps', () => {
    const next = applyEvent(
      fresh('feature'),
      { kind: 'gap_recorded', gaps: [gap(1, { rule: 'subagent-tier' }), gap(2, { rule: 'force-push', blocked: true })] },
      feature,
      ts(5),
    );
    expect(next).not.toHaveProperty('lastUnsafeGapAt');
  });

  it('appends gaps to a state that has none', () => {
    const next = applyEvent(fresh('feature'), { kind: 'gap_recorded', gaps: [gap(1), gap(2)] }, feature, ts(5));
    expect(next.gaps).toEqual([gap(1), gap(2)]);
  });

  it('appends to the gaps already recorded', () => {
    const first = applyEvent(fresh('feature'), { kind: 'gap_recorded', gaps: [gap(1)] }, feature, ts(5));
    const second = applyEvent(first, { kind: 'gap_recorded', gaps: [gap(2), gap(3)] }, feature, ts(6));
    expect(second.gaps).toEqual([gap(1), gap(2), gap(3)]);
  });

  it('deduplicates gaps with the same rule and text, keeping the newest at', () => {
    const first = applyEvent(
      fresh('feature'),
      { kind: 'gap_recorded', gaps: [gap(1, { text: 'same' }), gap(2, { text: 'other' })] },
      feature,
      ts(5),
    );
    const second = applyEvent(
      first,
      { kind: 'gap_recorded', gaps: [gap(9, { text: 'same', blocked: true }), gap(3, { text: 'same' })] },
      feature,
      ts(10),
    );
    expect(second.gaps).toEqual([gap(2, { text: 'other' }), gap(9, { text: 'same', blocked: true })]);
  });

  it('keeps gaps with the same text but a different rule apart', () => {
    const next = applyEvent(
      fresh('feature'),
      { kind: 'gap_recorded', gaps: [gap(1, { text: 't' }), gap(2, { text: 't', rule: 'task-done' })] },
      feature,
      ts(5),
    );
    expect(next.gaps).toHaveLength(2);
  });

  it('keeps only the MAX_GAPS newest', () => {
    expect(MAX_GAPS).toBe(20);
    const gaps = Array.from({ length: MAX_GAPS + 5 }, (_, i) => gap(i + 1));
    const next = applyEvent(fresh('feature'), { kind: 'gap_recorded', gaps }, feature, ts(100));
    expect(next.gaps).toHaveLength(MAX_GAPS);
    expect(next.gaps?.[0]).toEqual(gap(6));
    expect(next.gaps?.at(-1)).toEqual(gap(MAX_GAPS + 5));
  });

  it('drops the oldest gaps by time, not by position, when the cap is exceeded', () => {
    const existing = Array.from({ length: MAX_GAPS }, (_, i) => gap(i + 10));
    const full = applyEvent(fresh('feature'), { kind: 'gap_recorded', gaps: existing }, feature, ts(50));
    const next = applyEvent(full, { kind: 'gap_recorded', gaps: [gap(1), gap(100)] }, feature, ts(101));
    expect(next.gaps).toHaveLength(MAX_GAPS);
    expect(next.gaps).not.toContainEqual(gap(1));
    expect(next.gaps).not.toContainEqual(gap(10));
    expect(next.gaps?.at(-1)).toEqual(gap(100));
  });

  it('changes neither status, phase, waitingOn nor updatedAt: a note is not work on the task', () => {
    const inReview = featureInReview(['web']);
    const next = applyEvent(inReview, { kind: 'gap_recorded', gaps: [gap(1)] }, feature, ts(30));
    // `plan-not-approved` is an unsafe rule, so its time is kept as well.
    expect(next).toEqual({ ...inReview, gaps: [gap(1)], lastUnsafeGapAt: ts(1) });
    expect(next.updatedAt).toBe(inReview.updatedAt);
  });

  it('is accepted on a done task and while awaiting deployment', () => {
    const cancelled = applyEvent(
      fresh('feature'),
      { kind: 'cancelled', reason: 'dropped', approval: approval(ts(1)) },
      feature,
      ts(2),
    );
    const doneGapped = applyEvent(cancelled, { kind: 'gap_recorded', gaps: [gap(3, { rule: 'task-done' })] }, feature, ts(4));
    expect(doneGapped.status).toBe('done');
    expect(doneGapped.outcome).toBe('cancelled');
    expect(doneGapped.gaps).toHaveLength(1);

    const awaiting = drive(feature, featureInReview(['web']), [
      { kind: 'pr_merged', pr: 11, scope: 'final', mergeSha: 's' },
      20,
    ]);
    expect(awaiting.status).toBe('awaiting_deployment');
    const gapped = applyEvent(awaiting, { kind: 'gap_recorded', gaps: [gap(21)] }, feature, ts(22));
    expect(gapped.status).toBe('awaiting_deployment');
    expect(gapped.pendingTargets).toEqual(awaiting.pendingTargets);
    expect(gapped.gaps).toHaveLength(1);
  });

  it('does not mutate the input state or alias the gaps carried by the event', () => {
    const frozen = deepFreeze(fresh('feature'));
    const snapshot = structuredClone(frozen);
    const carried = gap(1);
    const next = applyEvent(frozen, { kind: 'gap_recorded', gaps: [carried] }, feature, ts(5));
    expect(frozen).toEqual(snapshot);
    carried.text = 'changed afterwards';
    expect(next.gaps?.[0].text).toBe('edit 1');
  });
});

describe('gate_recorded', () => {
  const FEATURE = typeDef('feature');
  const REC: Omit<GateRecord, 'at'> = {
    gate: 'task',
    head: 'a'.repeat(40),
    base: 'b'.repeat(40),
    mode: 'scoped',
    scopes: ['core'],
    levels: ['unit'],
    passed: false,
  };

  it('records a gate run with the time', () => {
    const next = applyEvent(fresh('feature'), { kind: 'gate_recorded', record: REC }, FEATURE, ts(5));
    expect(next.gates).toEqual([{ ...REC, at: ts(5) }]);
    expect(next.updatedAt).toBe(ts(5));
  });

  it('replaces the record of the same gate and commit', () => {
    const passed = drive(
      FEATURE,
      fresh('feature'),
      [{ kind: 'gate_recorded', record: REC }, 5],
      [{ kind: 'gate_recorded', record: { ...REC, head: 'A'.repeat(40), passed: true } }, 6],
    );
    expect(passed.gates).toHaveLength(1);
    expect(passed.gates?.[0]).toMatchObject({ passed: true, at: ts(6) });
  });

  it('puts the replacing record at the end of the list', () => {
    const other = { ...REC, head: 'c'.repeat(40) };
    const next = drive(
      FEATURE,
      fresh('feature'),
      [{ kind: 'gate_recorded', record: REC }, 5],
      [{ kind: 'gate_recorded', record: other }, 6],
      [{ kind: 'gate_recorded', record: { ...REC, passed: true } }, 7],
    );
    expect(next.gates?.map(g => [g.head, g.passed])).toEqual([
      [other.head, false],
      [REC.head, true],
    ]);
  });

  it('keeps the gates apart: the same commit at the task gate and the release gate', () => {
    const next = drive(
      FEATURE,
      fresh('feature'),
      [{ kind: 'gate_recorded', record: REC }, 5],
      [{ kind: 'gate_recorded', record: { ...REC, gate: 'release' } }, 6],
    );
    expect(next.gates?.map(g => g.gate)).toEqual(['task', 'release']);
  });

  it('keeps a record per commit, the newest ten', () => {
    let s = fresh('feature');
    for (let i = 0; i < 12; i++) {
      s = applyEvent(s, { kind: 'gate_recorded', record: { ...REC, head: String(i).padStart(40, '0') } }, FEATURE, ts(i));
    }
    expect(s.gates).toHaveLength(MAX_GATES);
    expect(s.gates?.[0].head).toBe('2'.padStart(40, '0'));
  });

  it('refuses a gate record while awaiting deployment and when done', () => {
    const awaiting = drive(FEATURE, featureInReview(['web']), [
      { kind: 'pr_merged', pr: 11, scope: 'final', mergeSha: 'c'.repeat(40) },
      20,
    ]);
    const done = drive(FEATURE, awaiting, [{ kind: 'targets_deployed', targets: ['web'], deploymentUrls: [] }, 30]);
    expect(awaiting.status).toBe('awaiting_deployment');
    expect(done.status).toBe('done');
    const record = (state: TaskState): TaskState => applyEvent(state, { kind: 'gate_recorded', record: REC }, FEATURE, ts(40));
    expect(() => record(awaiting)).toThrow(TransitionError);
    expect(() => record(awaiting)).toThrow(/awaiting deployment/);
    expect(() => record(done)).toThrow(TransitionError);
    expect(() => record(done)).toThrow(/done task/);
  });

  it('does not mutate the input state or alias the lists carried by the event', () => {
    const frozen = deepFreeze(applyEvent(fresh('feature'), { kind: 'gate_recorded', record: REC }, FEATURE, ts(1)));
    const snapshot = structuredClone(frozen);
    const scopes = ['core'];
    const levels: Array<'unit' | 'e2e'> = ['unit'];
    const next = applyEvent(
      frozen,
      { kind: 'gate_recorded', record: { ...REC, head: 'd'.repeat(40), scopes, levels } },
      FEATURE,
      ts(2),
    );
    expect(frozen).toEqual(snapshot);
    scopes.push('web');
    levels.push('e2e');
    expect(next.gates?.at(-1)).toMatchObject({ scopes: ['core'], levels: ['unit'] });
  });
});

describe('events on a done task', () => {
  const feature = typeDef('feature');
  const done = (): TaskState =>
    applyEvent(fresh('feature'), { kind: 'cancelled', reason: 'dropped', approval: approval(ts(1)) }, feature, ts(2));

  const rejected: Array<[string, TaskEvent]> = [
    ['phase_started', { kind: 'phase_started', phase: 'planning' }],
    ['stage_published', { kind: 'stage_published', phase: 'planning', needsApproval: true }],
    ['stage_approved', { kind: 'stage_approved', phase: 'planning', approval: approval(ts(50)) }],
    ['evidence_added', { kind: 'evidence_added', evidenceKind: 'backup', ref: 'b' }],
    ['review_handoff', { kind: 'review_handoff', pr: 1, scope: 'final', targets: ['web'] }],
    ['auto_merge_enabled', { kind: 'auto_merge_enabled', pr: 1, head: 'a'.repeat(40) }],
    ['pr_merged', { kind: 'pr_merged', pr: 1, scope: 'final', mergeSha: 's' }],
    ['targets_deployed', { kind: 'targets_deployed', targets: ['web'], deploymentUrls: [] }],
    ['accepted', { kind: 'accepted', approval: approval(ts(50)) }],
    ['confirmed_ran', { kind: 'confirmed_ran', approval: approval(ts(50)) }],
    ['cancelled', { kind: 'cancelled', reason: 'again', approval: approval(ts(50)) }],
  ];

  it.each(rejected)('rejects %s', (_name, event) => {
    expect(() => applyEvent(done(), event, feature, ts(60))).toThrow(TransitionError);
  });
});

describe('purity', () => {
  const feature = typeDef('feature');

  it('does not mutate the input state, even through nested collections', () => {
    const base = drive(
      feature,
      fresh('feature'),
      [{ kind: 'stage_published', phase: 'planning', needsApproval: true }, 1],
      [{ kind: 'evidence_added', evidenceKind: 'backup', ref: 'b' }, 2],
      [{ kind: 'review_handoff', pr: 11, scope: 'final', targets: ['web'] }, 3],
    );
    const snapshot = structuredClone(base);
    const frozen = deepFreeze(structuredClone(base));

    const events: TaskEvent[] = [
      { kind: 'phase_started', phase: 'delivery' },
      { kind: 'stage_published', phase: 'planning', needsApproval: true },
      { kind: 'stage_approved', phase: 'planning', approval: approval(ts(5)) },
      { kind: 'evidence_added', evidenceKind: 'dry_run', ref: 'd' },
      { kind: 'review_handoff', pr: 11, scope: 'final', targets: ['api'] },
      { kind: 'pr_merged', pr: 11, scope: 'final', mergeSha: 's' },
      { kind: 'cancelled', reason: 'x', approval: approval(ts(5)) },
      { kind: 'checkpoint', currentStep: 'x', status: 'blocked' },
    ];
    for (const event of events) {
      const next = applyEvent(frozen, event, feature, ts(9));
      expect(next).not.toBe(frozen);
    }
    expect(frozen).toEqual(snapshot);
  });

  it('does not mutate the input state when an event is rejected', () => {
    const frozen = deepFreeze(fresh('feature'));
    const snapshot = structuredClone(frozen);
    expect(() => applyEvent(frozen, { kind: 'phase_started', phase: 'debugging' }, feature, ts(1))).toThrow(TransitionError);
    expect(frozen).toEqual(snapshot);
  });

  it('does not alias arrays or objects carried by the event', () => {
    const targets = ['web'];
    const approvalIn = approval(ts(2));
    const inReview = applyEvent(
      fresh('feature'),
      { kind: 'review_handoff', pr: 11, scope: 'final', targets },
      feature,
      ts(1),
    );
    targets.push('api');
    expect(inReview.targets).toEqual(['web']);

    const published = applyEvent(
      fresh('feature'),
      { kind: 'stage_published', phase: 'planning', needsApproval: true },
      feature,
      ts(1),
    );
    const approved = applyEvent(published, { kind: 'stage_approved', phase: 'planning', approval: approvalIn }, feature, ts(3));
    approvalIn.by = 'someone-else';
    expect(approved.stages.planning?.approval?.by).toBe('owner-login');
  });
});

describe('regression scenarios', () => {
  it('partial PR merge does not move the task', () => {
    const feature = typeDef('feature');
    const inReview = drive(feature, fresh('feature'), [
      { kind: 'review_handoff', pr: 21, scope: 'partial', targets: ['web'] },
      1,
    ]);
    const merged = applyEvent(inReview, { kind: 'pr_merged', pr: 21, scope: 'partial', mergeSha: 'sha' }, feature, ts(2));
    expect(merged.status).toBe('in_review');
  });

  it('production-data cannot reach review without backup and dry run', () => {
    const prodData = typeDef('production-data');
    expect(() =>
      applyEvent(fresh('production-data'), { kind: 'review_handoff', pr: 30, scope: 'final', targets: [] }, prodData, ts(1)),
    ).toThrow(/backup/);
  });

  it('approval older than publication is rejected', () => {
    const feature = typeDef('feature');
    const published = applyEvent(
      fresh('feature'),
      { kind: 'stage_published', phase: 'brainstorming', needsApproval: true },
      feature,
      ts(100),
    );
    expect(() =>
      applyEvent(published, { kind: 'stage_approved', phase: 'brainstorming', approval: approval(ts(50)) }, feature, ts(101)),
    ).toThrow(TransitionError);
  });

  it('updates updatedAt on every accepted event', () => {
    const feature = typeDef('feature');
    const next = applyEvent(fresh('feature'), { kind: 'phase_started', phase: 'planning' }, feature, ts(77));
    expect(next.updatedAt).toBe(ts(77));
  });
});

describe('the commitment point', () => {
  const feature = typeDef('feature');
  const withCommitment = committed('feature');
  const backlog = (typeId: string): TaskState =>
    newTask({ issue: 7, type: typeDef(typeId), summary: 'Do the thing', now: ts(0), backlog: true });
  const pulled = (): TaskState => applyEvent(readyFeature(), { kind: 'task_pulled' }, withCommitment, ts(50));
  /** The state of a task that reached an approved plan before `flow` was configured: in progress, never Ready. */
  const transitional = (): TaskState =>
    drive(feature, fresh('feature'), [{ kind: 'phase_started', phase: 'planning' }, 5], [publishPlan, 10], [approvePlan(20), 20]);

  it('starts a backlog task in Backlog, waiting on no one, at intake', () => {
    const state = backlog('feature');
    expect(state.status).toBe('backlog');
    expect(state.waitingOn).toBe('none');
    expect(state.phase).toBe('intake');
    expect('pulledAt' in state).toBe(false);
  });

  it('takes a task out of Backlog when a phase starts', () => {
    const next = applyEvent(backlog('feature'), { kind: 'phase_started', phase: 'brainstorming' }, feature, ts(1));
    expect(next.status).toBe('in_progress');
    expect(next.waitingOn).toBe('agent');
    expect(next.phase).toBe('brainstorming');
  });

  const refusedInBacklog: Array<[string, TaskEvent]> = [
    ['stage_published', { kind: 'stage_published', phase: 'brainstorming', needsApproval: true }],
    ['review_handoff', { kind: 'review_handoff', pr: 11, scope: 'final', targets: ['web'] }],
    ['evidence_added', { kind: 'evidence_added', evidenceKind: 'backup', ref: 'b' }],
  ];

  it.each(refusedInBacklog)('refuses %s on a Backlog task of any type', (_name, event) => {
    expect(() => applyEvent(backlog('feature'), event, feature, ts(1))).toThrow(
      '#7 is in Backlog: start a phase first with "sdlc stage start 7 <phase>"',
    );
    expect(() => applyEvent(backlog('feature'), event, feature, ts(1))).toThrow(/is in Backlog: start a phase first/);
  });

  it('makes the task Ready when its plan is approved', () => {
    const state = readyFeature();
    expect(state.status).toBe('ready');
    expect(state.waitingOn).toBe('none');
    expect(state.phase).toBe('planning');
    expect(state.pulledAt).toBeUndefined();
    expect('pulledAt' in state).toBe(false);
  });

  it('keeps today\'s approval without a commitment point', () => {
    const state = transitional();
    expect(state.status).toBe('in_progress');
    expect(state.waitingOn).toBe('agent');
  });

  it('does not make the task Ready when another phase is approved', () => {
    const state = drive(
      withCommitment,
      fresh('feature'),
      [{ kind: 'stage_published', phase: 'brainstorming', needsApproval: true }, 10],
      [{ kind: 'stage_approved', phase: 'brainstorming', approval: approval(ts(20)) }, 20],
    );
    expect(state.status).toBe('in_progress');
    expect(state.waitingOn).toBe('agent');
  });

  it.each([false, true])('never makes a task of a type without planning Ready (commitment: %s)', commitment => {
    const analysis: TaskTypeDef = { ...typeDef('analysis'), commitment };
    const state = drive(
      analysis,
      fresh('analysis'),
      [{ kind: 'stage_published', phase: 'analysis', needsApproval: true }, 10],
      [{ kind: 'stage_approved', phase: 'analysis', approval: approval(ts(20)) }, 20],
    );
    expect(state.status).toBe('in_progress');
  });

  it('brings a task back to Ready with a second approval', () => {
    const paused = applyEvent(
      readyFeature(),
      { kind: 'stage_published', phase: 'brainstorming', needsApproval: true },
      withCommitment,
      ts(30),
    );
    expect(paused.status).toBe('paused');
    expect(paused.waitingOn).toBe('owner');
    const approved = applyEvent(
      paused,
      { kind: 'stage_approved', phase: 'brainstorming', approval: approval(ts(40)) },
      withCommitment,
      ts(40),
    );
    expect(approved.status).toBe('ready');
    expect(approved.waitingOn).toBe('none');
  });

  it('takes the task out of Ready when a new plan revision is published', () => {
    const next = applyEvent(
      readyFeature(),
      { kind: 'stage_published', phase: 'planning', needsApproval: false, ready: READY },
      withCommitment,
      ts(30),
    );
    expect(next.status).toBe('in_progress');
    expect(next.waitingOn).toBe('agent');
    expect(next.stages.planning?.approval).toBeUndefined();
  });

  it('leaves a Ready task Ready when another phase is published without approval', () => {
    const next = applyEvent(
      readyFeature(),
      { kind: 'stage_published', phase: 'brainstorming', needsApproval: false },
      withCommitment,
      ts(30),
    );
    expect(next.status).toBe('ready');
    expect(next.waitingOn).toBe('none');
    expect(next.stages.planning?.approval).toBeDefined();
  });

  it.each(['planning', 'implementation'] as const)('refuses to start %s on a Ready task', phase => {
    expect(() => applyEvent(readyFeature(), { kind: 'phase_started', phase }, withCommitment, ts(50))).toThrow(
      '#7 is Ready: pull it with "sdlc task pull 7", or publish its plan again',
    );
    expect(() => applyEvent(readyFeature(), { kind: 'phase_started', phase }, withCommitment, ts(50))).toThrow(
      /is Ready: pull it with "sdlc task pull 7"/,
    );
  });

  describe('a Ready task whose plan has no checked Ready block', () => {
    const hint = '#7\'s plan has no checked Ready block: publish it again with "sdlc stage publish 7 planning --file <f> --needs-approval" and get the owner\'s approval';
    /** Ready, but approved before the block existed: the planning stage stores none. */
    const unchecked = (): TaskState => {
      const state = readyFeature();
      delete state.stages.planning!.ready;
      return state;
    };

    it('says what the hint says', () => {
      expect(noReadyBlockHint(7)).toBe(hint);
      expect(noReadyBlockHint(41)).toContain('#41\'s plan has no checked Ready block');
      expect(noReadyBlockHint(41)).toContain('"sdlc stage publish 41 planning --file <f> --needs-approval"');
    });

    it.each(['planning', 'implementation'] as const)('is told to publish the plan again, not to pull, when %s is started', phase => {
      expect(() => applyEvent(unchecked(), { kind: 'phase_started', phase }, withCommitment, ts(50))).toThrow(hint);
      expect(() => applyEvent(unchecked(), { kind: 'phase_started', phase }, withCommitment, ts(50))).toThrow(TransitionError);
      try {
        applyEvent(unchecked(), { kind: 'phase_started', phase }, withCommitment, ts(50));
      } catch (error) {
        expect((error as Error).message).not.toContain('sdlc task pull');
      }
    });

    it('keeps the pull text when the plan has its block', () => {
      expect(() => applyEvent(readyFeature(), { kind: 'phase_started', phase: 'implementation' }, withCommitment, ts(50))).toThrow(
        '#7 is Ready: pull it with "sdlc task pull 7", or publish its plan again',
      );
    });
  });

  describe('lacksReadyBlock', () => {
    const withBlock = readyFeature;
    const withoutBlock = (): TaskState => {
      const state = readyFeature();
      delete state.stages.planning!.ready;
      return state;
    };

    it('is true for a Ready task of a type with a commitment point whose planning stage stores no block', () => {
      expect(lacksReadyBlock(withoutBlock(), withCommitment)).toBe(true);
    });

    it('is false when the planning stage stores a block', () => {
      expect(lacksReadyBlock(withBlock(), withCommitment)).toBe(false);
    });

    it('is false for a type without a commitment point, and for a type that is not known', () => {
      expect(lacksReadyBlock(withoutBlock(), feature)).toBe(false);
      expect(lacksReadyBlock(withoutBlock(), undefined)).toBe(false);
    });

    it('is false for a task that is not Ready, whatever its plan stores', () => {
      for (const status of ['backlog', 'in_progress', 'blocked', 'paused', 'in_review', 'awaiting_deployment', 'done'] as const) {
        expect(lacksReadyBlock({ ...withoutBlock(), status }, withCommitment), status).toBe(false);
      }
    });

    it('is true for a Ready task with no planning stage at all, when its type has a commitment point', () => {
      const noStage: TaskState = { ...withoutBlock(), stages: {} };
      expect(lacksReadyBlock(noStage, withCommitment)).toBe(true);
      expect(lacksReadyBlock(noStage, feature)).toBe(false);
    });
  });

  it('moves a Ready task into implementation when it is pulled', () => {
    const next = applyEvent(readyFeature(), { kind: 'task_pulled', agent: 'claude/lead' }, withCommitment, ts(50));
    expect(next.status).toBe('in_progress');
    expect(next.phase).toBe('implementation');
    expect(next.waitingOn).toBe('agent');
    expect(next.pulledAt).toBe(ts(50));
    expect(next.agent).toBe('claude/lead');
    expect(next.updatedAt).toBe(ts(50));
  });

  it('leaves the agent text alone when the pull names no agent', () => {
    expect(pulled().agent).toBe('');
  });

  it('lets a Ready task move on with a phase start when `flow` is turned off', () => {
    const next = applyEvent(readyFeature(), { kind: 'phase_started', phase: 'implementation' }, feature, ts(50));
    expect(next.status).toBe('in_progress');
    expect(next.phase).toBe('implementation');
  });

  it('refuses a pull for a type without a commitment point', () => {
    expect(() => applyEvent(readyFeature(), { kind: 'task_pulled' }, feature, ts(50))).toThrow(
      'task type "feature" has no commitment point: start its phases with "sdlc stage start"',
    );
    expect(() => applyEvent(readyFeature(), { kind: 'task_pulled' }, feature, ts(50))).toThrow(/has no commitment point/);
  });

  it('refuses a pull while the plan is not approved', () => {
    const waiting = drive(withCommitment, fresh('feature'), [{ kind: 'phase_started', phase: 'planning' }, 5], [publishPlan, 10]);
    expect(() => applyEvent(waiting, { kind: 'task_pulled' }, withCommitment, ts(50))).toThrow(
      "#7 is not Ready: its plan needs the owner's approval first",
    );
    expect(() => applyEvent(waiting, { kind: 'task_pulled' }, withCommitment, ts(50))).toThrow(/is not Ready/);
  });

  it('refuses to pull a task twice', () => {
    expect(() => applyEvent(pulled(), { kind: 'task_pulled' }, withCommitment, ts(60))).toThrow('#7 was pulled already');
  });

  it('refuses to pull a task that reached an approved plan before `flow` was configured: its plan has no checked block', () => {
    const state = transitional();
    expect(state.status).toBe('in_progress');
    expect(() => applyEvent(state, { kind: 'task_pulled' }, withCommitment, ts(50))).toThrow(
      "#7 has no checked Ready block in its plan: publish the plan again (sdlc stage publish 7 planning --file <f> --needs-approval) and get the owner's approval",
    );
  });

  it('refuses implementation without a pull, for a plan that is not approved', () => {
    const brainstorming = drive(withCommitment, fresh('feature'), [{ kind: 'phase_started', phase: 'brainstorming' }, 5]);
    expect(() =>
      applyEvent(brainstorming, { kind: 'phase_started', phase: 'implementation' }, withCommitment, ts(50)),
    ).toThrow('#7 has not been pulled: an approved plan makes it Ready, then run "sdlc task pull 7"');
    expect(() =>
      applyEvent(brainstorming, { kind: 'phase_started', phase: 'implementation' }, withCommitment, ts(50)),
    ).toThrow(/has not been pulled/);
  });

  it('refuses implementation without a pull, for an approved plan: it waits for the pull', () => {
    const waiting = applyEvent(
      drive(withCommitment, fresh('feature'), [{ kind: 'phase_started', phase: 'planning' }, 5], [publishPlan, 10], [approvePlan(20), 20]),
      { kind: 'stage_published', phase: 'brainstorming', needsApproval: true },
      withCommitment,
      ts(30),
    );
    expect(waiting.stages.planning?.ready).toBeDefined();
    expect(() => applyEvent(waiting, { kind: 'phase_started', phase: 'implementation' }, withCommitment, ts(50))).toThrow(
      '#7 has an approved plan and has not been pulled: a phase cannot be started before "sdlc task pull 7"; publish its plan again to change the plan',
    );
  });

  const publishAgainHint =
    '#7\'s plan has no checked Ready block: publish it again with "sdlc stage publish 7 planning --file <f> --needs-approval" and get the owner\'s approval';

  it('says to publish the plan again when a phase is started on an approved plan that has no checked block', () => {
    const state = transitional();
    expect(state.stages.planning?.ready).toBeUndefined();
    expect(() => applyEvent(state, { kind: 'phase_started', phase: 'implementation' }, withCommitment, ts(50))).toThrow(
      publishAgainHint,
    );
  });

  it('refuses a review handoff without a pull, saying to publish a plan without a checked block again', () => {
    expect(() =>
      applyEvent(transitional(), { kind: 'review_handoff', pr: 11, scope: 'final', targets: ['web'] }, withCommitment, ts(50)),
    ).toThrow(publishAgainHint);
  });

  it('keeps the pull text of a review handoff for an approved plan with its block', () => {
    const waiting = drive(
      withCommitment,
      fresh('feature'),
      [{ kind: 'phase_started', phase: 'planning' }, 5],
      [publishPlan, 10],
      [approvePlan(20), 20],
    );
    expect(waiting.stages.planning?.ready).toBeDefined();
    expect(() =>
      applyEvent(waiting, { kind: 'review_handoff', pr: 11, scope: 'final', targets: ['web'] }, withCommitment, ts(50)),
    ).toThrow('#7 has not been pulled: an approved plan makes it Ready, then run "sdlc task pull 7"');
  });

  it('keeps the pull text of a review handoff before the plan is approved', () => {
    const brainstorming = drive(withCommitment, fresh('feature'), [{ kind: 'phase_started', phase: 'brainstorming' }, 5]);
    expect(() =>
      applyEvent(brainstorming, { kind: 'review_handoff', pr: 11, scope: 'final', targets: ['web'] }, withCommitment, ts(50)),
    ).toThrow('#7 has not been pulled: an approved plan makes it Ready, then run "sdlc task pull 7"');
  });

  it('does not gate a task that is already past planning', () => {
    const inImplementation = drive(feature, fresh('feature'), [{ kind: 'phase_started', phase: 'implementation' }, 5]);
    const next = applyEvent(inImplementation, { kind: 'phase_started', phase: 'verification' }, withCommitment, ts(10));
    expect(next.phase).toBe('verification');
  });

  it('records a merge without a pull', () => {
    const tooling = typeDef('tooling');
    const handedOver = drive(
      tooling,
      fresh('tooling'),
      [{ kind: 'phase_started', phase: 'planning' }, 5],
      [publishPlan, 10],
      [approvePlan(20), 20],
      [{ kind: 'review_handoff', pr: 11, scope: 'final', targets: [] }, 30],
    );
    const merged = applyEvent(
      handedOver,
      { kind: 'pr_merged', pr: 11, scope: 'final', mergeSha: 'abc123' },
      committed('tooling'),
      ts(40),
    );
    expect(merged.prs[0]?.mergeSha).toBe('abc123');
    expect(merged.status).toBe('done');
  });

  it('lets a pulled task move on freely', () => {
    const verifying = applyEvent(pulled(), { kind: 'phase_started', phase: 'verification' }, withCommitment, ts(60));
    expect(verifying.phase).toBe('verification');
    const inReview = applyEvent(
      verifying,
      { kind: 'review_handoff', pr: 11, scope: 'final', targets: ['web'] },
      withCommitment,
      ts(70),
    );
    expect(inReview.status).toBe('in_review');
  });

  describe.each([
    ['in Backlog', (): TaskState => backlog('feature'), feature],
    ['Ready', readyFeature, withCommitment],
  ] as const)('a checkpoint on a task that is %s', (label, makeState, def) => {
    it('records the step and leaves the status alone', () => {
      const state = makeState();
      const next = applyEvent(state, { kind: 'checkpoint', currentStep: 'x' }, def, ts(60));
      expect(next.currentStep).toBe('x');
      expect(next.status).toBe(state.status);
      expect(next.waitingOn).toBe(state.waitingOn);
    });

    it.each<[string, TaskEvent]>([
      ['a status', { kind: 'checkpoint', status: 'in_progress' }],
      ['who it waits on', { kind: 'checkpoint', waitingOn: 'owner' }],
    ])('cannot set %s', (_what, event) => {
      expect(() => applyEvent(makeState(), event, def, ts(60))).toThrow(
        new RegExp(`#7 is ${label}: a checkpoint cannot change its status or who it waits on`),
      );
    });
  });

  describe('a task with an approved plan that was not pulled waits for the pull, whatever its status', () => {
    const waitsText = (issue: number): string =>
      `#${issue} has an approved plan and has not been pulled: a phase cannot be started before "sdlc task pull ${issue}"; publish its plan again to change the plan`;
    /** Ready, then another phase published for approval: Paused, waiting on the owner, plan approval kept. */
    const pausedAfterReady = (def: TaskTypeDef = withCommitment): TaskState =>
      applyEvent(
        drive(def, fresh('feature'), [{ kind: 'phase_started', phase: 'planning' }, 5], [publishPlan, 10], [approvePlan(20), 20]),
        { kind: 'stage_published', phase: 'brainstorming', needsApproval: true },
        def,
        ts(30),
      );

    it('is a Paused task whose plan approval stays', () => {
      const paused = pausedAfterReady();
      expect(paused.status).toBe('paused');
      expect(paused.waitingOn).toBe('owner');
      expect(paused.stages.planning?.approval).toBeDefined();
      expect(awaitsPull(paused, withCommitment)).toBe(true);
    });

    it.each(['planning', 'implementation', 'verification'] as const)('refuses to start %s on that Paused task', phase => {
      expect(() => applyEvent(pausedAfterReady(), { kind: 'phase_started', phase }, withCommitment, ts(50))).toThrow(
        waitsText(7),
      );
    });

    it('names the task in both places of the refusal', () => {
      const other = { ...pausedAfterReady(), issue: 41 };
      expect(() => applyEvent(other, { kind: 'phase_started', phase: 'implementation' }, withCommitment, ts(50))).toThrow(
        waitsText(41),
      );
    });

    it('refuses to start a phase on a Ready task with the Ready text, which stays', () => {
      expect(() => applyEvent(readyFeature(), { kind: 'phase_started', phase: 'implementation' }, withCommitment, ts(50))).toThrow(
        '#7 is Ready: pull it with "sdlc task pull 7", or publish its plan again',
      );
    });

    it('refuses to start a phase on an In progress task whose plan was approved before `flow` was turned on, saying to publish it again', () => {
      // Its plan has no checked block, so a pull would be refused: the plan is published again instead.
      expect(() => applyEvent(transitional(), { kind: 'phase_started', phase: 'planning' }, withCommitment, ts(50))).toThrow(
        noReadyBlockHint(7),
      );
    });

    it('refuses a pull of the Paused task and names its status', () => {
      expect(() => applyEvent(pausedAfterReady(), { kind: 'task_pulled' }, withCommitment, ts(50))).toThrow(
        '#7 is Paused, not Ready: it can be pulled once it is Ready or In progress again',
      );
    });

    it('refuses a pull of the Blocked task and names its status', () => {
      const blocked = applyEvent(pausedAfterReady(), { kind: 'checkpoint', status: 'blocked' }, withCommitment, ts(40));
      expect(blocked.status).toBe('blocked');
      expect(() => applyEvent(blocked, { kind: 'task_pulled' }, withCommitment, ts(50))).toThrow(
        '#7 is Blocked, not Ready: it can be pulled once it is Ready or In progress again',
      );
    });

    it('pulls the task that a checkpoint moved from Paused to In progress, and refuses its phase starts until then', () => {
      const inProgress = applyEvent(pausedAfterReady(), { kind: 'checkpoint', status: 'in_progress' }, withCommitment, ts(40));
      expect(inProgress.status).toBe('in_progress');
      expect(() => applyEvent(inProgress, { kind: 'phase_started', phase: 'implementation' }, withCommitment, ts(50))).toThrow(
        waitsText(7),
      );
      const next = applyEvent(inProgress, { kind: 'task_pulled' }, withCommitment, ts(60));
      expect(next.phase).toBe('implementation');
      expect(next.pulledAt).toBe(ts(60));
    });

    it('is Ready again, and can be pulled, once the owner approves the publish that paused it', () => {
      const approved = applyEvent(
        pausedAfterReady(),
        { kind: 'stage_approved', phase: 'brainstorming', approval: approval(ts(40)) },
        withCommitment,
        ts(40),
      );
      expect(approved.status).toBe('ready');
      expect(approved.waitingOn).toBe('none');
      const next = applyEvent(approved, { kind: 'task_pulled' }, withCommitment, ts(50));
      expect(next.status).toBe('in_progress');
      expect(next.phase).toBe('implementation');
      expect(next.pulledAt).toBe(ts(50));
    });

    it('keeps the "is not Ready" text for a task whose plan is not approved', () => {
      const unapproved = drive(withCommitment, fresh('feature'), [{ kind: 'phase_started', phase: 'planning' }, 5], [publishPlan, 10]);
      expect(unapproved.status).toBe('paused');
      expect(awaitsPull(unapproved, withCommitment)).toBe(false);
      expect(() => applyEvent(unapproved, { kind: 'task_pulled' }, withCommitment, ts(50))).toThrow(
        "#7 is not Ready: its plan needs the owner's approval first",
      );
    });

    it('does not touch a type without a commitment point (no `flow`)', () => {
      const paused = pausedAfterReady(feature);
      expect(paused.status).toBe('paused');
      expect(awaitsPull(paused, feature)).toBe(false);
      const started = applyEvent(paused, { kind: 'phase_started', phase: 'planning' }, feature, ts(50));
      expect(started.status).toBe('in_progress');
      const implementation = applyEvent(paused, { kind: 'phase_started', phase: 'implementation' }, feature, ts(50));
      expect(implementation.phase).toBe('implementation');
      expect(() => applyEvent(paused, { kind: 'task_pulled' }, feature, ts(50))).toThrow(/has no commitment point/);
    });

    describe('awaitsPull', () => {
      it('is true for a Ready task of a commitment type, and for the same state with another status', () => {
        const ready = readyFeature();
        expect(awaitsPull(ready, withCommitment)).toBe(true);
        for (const status of ['in_progress', 'paused', 'blocked'] as const) {
          const other: TaskState = { ...ready, status };
          expect(awaitsPull(other, withCommitment), status).toBe(true);
        }
      });

      it('is false for a type without a commitment point', () => {
        expect(awaitsPull(readyFeature(), feature)).toBe(false);
      });

      it('is false once the task was pulled', () => {
        expect(awaitsPull(pulled(), withCommitment)).toBe(false);
      });

      it('is false while the plan is not approved', () => {
        const state = drive(withCommitment, fresh('feature'), [{ kind: 'phase_started', phase: 'planning' }, 5], [publishPlan, 10]);
        expect(awaitsPull(state, withCommitment)).toBe(false);
      });

      it('is false past the commitment point', () => {
        const past: TaskState = { ...readyFeature(), phase: 'implementation' };
        expect(awaitsPull(past, withCommitment)).toBe(false);
      });
    });
  });

  it('clears the pull when the task is reopened', () => {
    const tooling = committed('tooling');
    const done = drive(
      tooling,
      fresh('tooling'),
      [{ kind: 'phase_started', phase: 'planning' }, 5],
      [publishPlan, 10],
      [approvePlan(20), 20],
      [{ kind: 'task_pulled' }, 30],
      [{ kind: 'review_handoff', pr: 11, scope: 'final', targets: [] }, 40],
      [{ kind: 'pr_merged', pr: 11, scope: 'final', mergeSha: 'abc123' }, 50],
    );
    expect(done.status).toBe('done');
    expect(done.pulledAt).toBe(ts(30));
    const reopened = applyEvent(done, { kind: 'reopened' }, tooling, ts(60));
    expect(reopened.pulledAt).toBeUndefined();
    expect('pulledAt' in reopened).toBe(false);
  });

  it('pulls a task of a type whose last phase is planning without changing the phase', () => {
    const planOnly: TaskTypeDef = {
      id: 'plan-only',
      label: 'Plan only',
      phases: ['intake', 'planning'],
      endsOn: 'merge',
      requiresBeforeReview: [],
      targetsRequired: false,
      commitment: true,
    };
    const ready = drive(
      planOnly,
      newTask({ issue: 7, type: planOnly, summary: 'Do the thing', now: ts(0) }),
      [{ kind: 'phase_started', phase: 'planning' }, 5],
      [publishPlan, 10],
      [approvePlan(20), 20],
    );
    expect(ready.status).toBe('ready');
    const next = applyEvent(ready, { kind: 'task_pulled' }, planOnly, ts(50));
    expect(next.phase).toBe('planning');
    expect(next.pulledAt).toBe(ts(50));
    expect(next.status).toBe('in_progress');
    expect(() => applyEvent(next, { kind: 'review_handoff', pr: 11, scope: 'final', targets: [] }, planOnly, ts(60))).not.toThrow();
  });

  describe('beforeCommitment', () => {
    it('is true up to and including planning of a type with a planning phase', () => {
      for (const phase of ['intake', 'brainstorming', 'planning'] as const) {
        expect(beforeCommitment({ phase }, feature), phase).toBe(true);
      }
    });

    it('is false after planning', () => {
      for (const phase of ['implementation', 'verification', 'review', 'delivery'] as const) {
        expect(beforeCommitment({ phase }, feature), phase).toBe(false);
      }
    });

    it('is false for every phase of a type without planning', () => {
      const analysis = typeDef('analysis');
      for (const phase of analysis.phases) expect(beforeCommitment({ phase }, analysis), phase).toBe(false);
    });

    it('is false for a phase the type does not list', () => {
      expect(beforeCommitment({ phase: 'debugging' }, feature)).toBe(false);
    });
  });
});

describe('the Ready block of a plan', () => {
  const feature = typeDef('feature');
  const withCommitment = committed('feature');

  describe('carriesReady', () => {
    it('is true for the planning phase of a type with a commitment point only', () => {
      expect(carriesReady(withCommitment, 'planning')).toBe(true);
      for (const phase of ['intake', 'brainstorming', 'implementation', 'review', 'delivery'] as const) {
        expect(carriesReady(withCommitment, phase), phase).toBe(false);
      }
    });

    it('is false for a type without a commitment point, which is every type without `flow`', () => {
      expect(carriesReady(feature, 'planning')).toBe(false);
      expect(carriesReady({ ...feature, commitment: false }, 'planning')).toBe(false);
    });
  });
  const publish = (ready?: ReadyRecord, needsApproval = true): TaskEvent => ({
    kind: 'stage_published',
    phase: 'planning',
    needsApproval,
    ...(ready !== undefined && { ready }),
  });
  const other: ReadyRecord = { ...READY, touch: ['src/other.ts'], risk: 'high', size: 'M' };
  /** A task whose plan was approved before this record existed: Ready, without a stored block. */
  const readyWithoutBlock = (): TaskState => {
    const state = readyFeature();
    delete state.stages.planning!.ready;
    return state;
  };

  describe('stage_published', () => {
    it('refuses a plan of a type with a commitment point without its block', () => {
      expect(() => applyEvent(fresh('feature'), publish(), withCommitment, ts(1))).toThrow(TransitionError);
      expect(() => applyEvent(fresh('feature'), publish(), withCommitment, ts(1))).toThrow(/sdlc-ready/);
    });

    it('refuses it whether or not the plan needs approval', () => {
      expect(() => applyEvent(fresh('feature'), publish(undefined, false), withCommitment, ts(1))).toThrow(/sdlc-ready/);
    });

    it('stores the block of the plan in its stage record', () => {
      const next = applyEvent(fresh('feature'), publish(READY), withCommitment, ts(1));
      expect(next.stages.planning).toEqual({ revision: 1, publishedAt: ts(1), ready: READY });
    });

    it('stores a copy: the event keeps no hold on the state', () => {
      const ready = structuredClone(READY);
      const next = applyEvent(fresh('feature'), publish(ready), withCommitment, ts(1));
      expect(next.stages.planning?.ready).not.toBe(ready);
      ready.touch.push('src/changed.ts');
      expect(next.stages.planning?.ready).toEqual(READY);
    });

    it('replaces the block with the one of the next revision', () => {
      const next = drive(withCommitment, fresh('feature'), [publish(READY), 1], [publish(other), 2]);
      expect(next.stages.planning).toEqual({ revision: 2, publishedAt: ts(2), ready: other });
    });

    it('does not store a block for a type without a commitment point, even when one is given', () => {
      const first = applyEvent(fresh('feature'), publish(READY), feature, ts(1));
      expect(first.stages.planning).toEqual({ revision: 1, publishedAt: ts(1) });
      expect('ready' in first.stages.planning!).toBe(false);
    });

    it('does not carry a block over to a revision published without `flow`', () => {
      const stale = drive(withCommitment, fresh('feature'), [publish(READY), 1]);
      const next = applyEvent(stale, publish(), feature, ts(2));
      expect(next.stages.planning).toEqual({ revision: 2, publishedAt: ts(2) });
      expect('ready' in next.stages.planning!).toBe(false);
    });

    it.each(['brainstorming', 'implementation'] as const)('does not store a block for %s, even when one is given', phase => {
      const next = applyEvent(fresh('feature'), { kind: 'stage_published', phase, needsApproval: false, ready: READY }, withCommitment, ts(1));
      expect('ready' in next.stages[phase]!).toBe(false);
      expect(next.stages.planning).toBeUndefined();
    });

    it('needs no block for a phase other than planning', () => {
      const next = applyEvent(
        fresh('feature'),
        { kind: 'stage_published', phase: 'brainstorming', needsApproval: true },
        withCommitment,
        ts(1),
      );
      expect(next.stages.brainstorming?.revision).toBe(1);
    });

    it('keeps the stored block when another phase is published', () => {
      const next = applyEvent(
        readyFeature(),
        { kind: 'stage_published', phase: 'brainstorming', needsApproval: false },
        withCommitment,
        ts(30),
      );
      expect(next.stages.planning?.ready).toEqual(READY);
      expect(next.status).toBe('ready');
    });

    it('stores a block for the planning phase of a custom type with a commitment point', () => {
      const custom: TaskTypeDef = { ...typeDef('tooling'), id: 'custom', commitment: true };
      const next = applyEvent(fresh('tooling'), publish(READY), custom, ts(1));
      expect(next.stages.planning?.ready).toEqual(READY);
    });

    it('leaves the state alone when it refuses', () => {
      const before = fresh('feature');
      const frozen = deepFreeze(structuredClone(before));
      expect(() => applyEvent(frozen, publish(), withCommitment, ts(1))).toThrow(/sdlc-ready/);
      expect(frozen).toEqual(before);
    });
  });

  describe('task_pulled', () => {
    const message = (issue: number): string =>
      `#${issue} has no checked Ready block in its plan: publish the plan again (sdlc stage publish ${issue} planning --file <f> --needs-approval) and get the owner's approval`;

    it('refuses a Ready task whose plan has no stored block', () => {
      expect(() => applyEvent(readyWithoutBlock(), { kind: 'task_pulled' }, withCommitment, ts(50))).toThrow(TransitionError);
      expect(() => applyEvent(readyWithoutBlock(), { kind: 'task_pulled' }, withCommitment, ts(50))).toThrow(message(7));
    });

    it('names the issue of the task', () => {
      const state = { ...readyWithoutBlock(), issue: 31 };
      expect(() => applyEvent(state, { kind: 'task_pulled' }, withCommitment, ts(50))).toThrow(message(31));
    });

    it('pulls a task with a stored block as before', () => {
      const next = applyEvent(readyFeature(), { kind: 'task_pulled', agent: 'claude/lead' }, withCommitment, ts(50));
      expect(next.status).toBe('in_progress');
      expect(next.phase).toBe('implementation');
      expect(next.pulledAt).toBe(ts(50));
      expect(next.stages.planning?.ready).toEqual(READY);
    });

    it('pulls a task after its plan is published again with a block and approved', () => {
      const again = drive(
        withCommitment,
        readyWithoutBlock(),
        [publish(READY), 30],
        [approvePlan(40), 40],
        [{ kind: 'task_pulled' }, 50],
      );
      expect(again.pulledAt).toBe(ts(50));
    });

    it('keeps the order of the other refusals: they come before the missing block', () => {
      const waiting = drive(withCommitment, fresh('feature'), [{ kind: 'phase_started', phase: 'planning' }, 5], [publish(READY), 10]);
      delete waiting.stages.planning!.ready;
      expect(() => applyEvent(waiting, { kind: 'task_pulled' }, withCommitment, ts(50))).toThrow(/is not Ready: its plan needs/);

      const paused: TaskState = { ...readyWithoutBlock(), status: 'paused' };
      expect(() => applyEvent(paused, { kind: 'task_pulled' }, withCommitment, ts(50))).toThrow(/is Paused, not Ready/);

      const pulled = { ...applyEvent(readyFeature(), { kind: 'task_pulled' }, withCommitment, ts(50)) };
      delete pulled.stages.planning!.ready;
      expect(() => applyEvent(pulled, { kind: 'task_pulled' }, withCommitment, ts(60))).toThrow('#7 was pulled already');

      expect(() => applyEvent(readyWithoutBlock(), { kind: 'task_pulled' }, feature, ts(50))).toThrow(/has no commitment point/);
    });
  });

  describe('reopened', () => {
    it('drops the stored block, keeping the published revision', () => {
      const done = applyEvent(
        readyFeature(),
        { kind: 'cancelled', reason: 'on hold', approval: approval(ts(30)) },
        withCommitment,
        ts(31),
      );
      expect(done.stages.planning?.ready).toEqual(READY);
      const reopened = applyEvent(done, { kind: 'reopened' }, withCommitment, ts(40));
      expect(reopened.stages.planning).toEqual({ revision: 1, publishedAt: ts(10) });
      expect('ready' in reopened.stages.planning!).toBe(false);
    });

    it('reopens a task that has no plan stage', () => {
      const done = applyEvent(
        fresh('feature'),
        { kind: 'cancelled', reason: 'on hold', approval: approval(ts(1)) },
        withCommitment,
        ts(2),
      );
      expect(applyEvent(done, { kind: 'reopened' }, withCommitment, ts(3)).stages).toEqual({});
    });
  });
});
