import { describe, expect, it } from 'vitest';
import { pendingDecision } from '../../src/core/pendingDecision.js';
import { applyEvent, newTask } from '../../src/core/stateMachine.js';
import { BUILTIN_TYPES } from '../../src/core/taskTypes.js';
import type { Approval, Phase, TaskEvent, TaskState, TaskTypeDef } from '../../src/core/types.js';

/** ISO timestamp `n` seconds after a fixed origin; lets tests state ordering explicitly. */
const ts = (n: number): string => new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString();

const typeDef = (id: string): TaskTypeDef => {
  const def = BUILTIN_TYPES.find(t => t.id === id);
  if (!def) throw new Error(`no built-in type ${id}`);
  return def;
};

const approval = (at: string): Approval => ({
  source: 'comment',
  ref: 'https://example.test/issues/7#issuecomment-1',
  by: 'owner-login',
  at,
});

/** A task of `typeId` after `[event, secondsOffset]` steps, each applied by the real state machine. */
const taskAfter = (typeId: string, ...steps: Array<[TaskEvent, number]>): { state: TaskState; type: TaskTypeDef } => {
  const type = typeDef(typeId);
  const start = newTask({ issue: 7, type, summary: 'Do the thing', now: ts(0) });
  return { state: steps.reduce((state, [event, at]) => applyEvent(state, event, type, ts(at)), start), type };
};

/** The phase whose publication publishes the result of a task that ends on acceptance. */
const resultPhase = (type: TaskTypeDef): Phase => type.phases[type.phases.indexOf('delivery') - 1];

const decision = ({ state, type }: { state: TaskState; type: TaskTypeDef }) => pendingDecision(state, type);

describe('pendingDecision', () => {
  describe('approve', () => {
    it('is pending while a published stage waits for the owner', () => {
      const waiting = taskAfter(
        'tooling',
        [{ kind: 'phase_started', phase: 'brainstorming' }, 1],
        [{ kind: 'stage_published', phase: 'brainstorming', needsApproval: true }, 2],
      );
      expect(waiting.state).toMatchObject({ status: 'paused', waitingOn: 'owner', phase: 'brainstorming' });
      expect(decision(waiting)).toBe('approve');
    });

    it('is not pending once the stage is approved', () => {
      const approved = taskAfter(
        'tooling',
        [{ kind: 'phase_started', phase: 'brainstorming' }, 1],
        [{ kind: 'stage_published', phase: 'brainstorming', needsApproval: true }, 2],
        [{ kind: 'stage_approved', phase: 'brainstorming', approval: approval(ts(3)) }, 3],
      );
      expect(decision(approved)).toBeUndefined();
    });

    it('is pending again for a revision published after the approval', () => {
      const revised = taskAfter(
        'tooling',
        [{ kind: 'phase_started', phase: 'brainstorming' }, 1],
        [{ kind: 'stage_published', phase: 'brainstorming', needsApproval: true }, 2],
        [{ kind: 'stage_approved', phase: 'brainstorming', approval: approval(ts(3)) }, 3],
        [{ kind: 'stage_published', phase: 'brainstorming', needsApproval: true }, 4],
      );
      expect(decision(revised)).toBe('approve');
    });

    it('is not pending after `checkpoint --waiting-on owner` with an approved current stage', () => {
      const checkpointed = taskAfter(
        'tooling',
        [{ kind: 'phase_started', phase: 'brainstorming' }, 1],
        [{ kind: 'stage_published', phase: 'brainstorming', needsApproval: true }, 2],
        [{ kind: 'stage_approved', phase: 'brainstorming', approval: approval(ts(3)) }, 3],
        [{ kind: 'checkpoint', waitingOn: 'owner' }, 4],
      );
      expect(checkpointed.state).toMatchObject({ status: 'in_progress', waitingOn: 'owner' });
      expect(decision(checkpointed)).toBeUndefined();
    });

    it('is not pending when the task only waits on the owner without being paused', () => {
      const checkpointed = taskAfter(
        'tooling',
        [{ kind: 'phase_started', phase: 'brainstorming' }, 1],
        [{ kind: 'stage_published', phase: 'brainstorming', needsApproval: false }, 2],
        [{ kind: 'checkpoint', waitingOn: 'owner' }, 3],
      );
      expect(decision(checkpointed)).toBeUndefined();
    });

    it('is not pending for a task that is working', () => {
      expect(decision(taskAfter('tooling'))).toBeUndefined();
    });
  });

  describe('a task waiting for a merge', () => {
    it('has no pending decision in review', () => {
      const inReview = taskAfter('tooling', [{ kind: 'review_handoff', pr: 3, scope: 'final', targets: [] }, 1]);
      expect(inReview.state).toMatchObject({ status: 'in_review', waitingOn: 'owner' });
      expect(decision(inReview)).toBeUndefined();
    });

    it('has none while it waits for a deployment', () => {
      const deploying = taskAfter(
        'feature',
        [{ kind: 'review_handoff', pr: 3, scope: 'final', targets: ['prod'] }, 1],
        [{ kind: 'pr_merged', pr: 3, scope: 'final', mergeSha: 'abc' }, 2],
      );
      expect(deploying.state.status).toBe('awaiting_deployment');
      expect(decision(deploying)).toBeUndefined();
    });
  });

  describe('accept', () => {
    it.each(['analysis', 'spike'])('is pending for %s once the final merge left it paused on its result', typeId => {
      const merged = taskAfter(
        typeId,
        [{ kind: 'review_handoff', pr: 3, scope: 'final', targets: [] }, 1],
        [{ kind: 'pr_merged', pr: 3, scope: 'final', mergeSha: 'abc' }, 2],
      );
      expect(merged.state).toMatchObject({ status: 'paused', waitingOn: 'owner' });
      expect(merged.state.resultPublishedAt).toBeDefined();
      expect(decision(merged)).toBe('accept');
    });

    it('is pending after the final merge even when the delivery stage was published and not yet approved', () => {
      const merged = taskAfter(
        'analysis',
        [{ kind: 'phase_started', phase: 'delivery' }, 1],
        [{ kind: 'stage_published', phase: 'delivery', needsApproval: true }, 2],
        [{ kind: 'review_handoff', pr: 3, scope: 'final', targets: [] }, 3],
        [{ kind: 'pr_merged', pr: 3, scope: 'final', mergeSha: 'abc' }, 4],
      );
      expect(merged.state.stages.delivery?.approval).toBeUndefined();
      expect(decision(merged)).toBe('accept');
    });

    it('is pending for an owner-acceptance task paused on its published result with no stage waiting', () => {
      const { state, type } = taskAfter(
        'analysis',
        [{ kind: 'phase_started', phase: 'analysis' }, 1],
        [{ kind: 'stage_published', phase: 'analysis', needsApproval: false }, 2],
      );
      const paused: TaskState = { ...state, status: 'paused', waitingOn: 'owner', phase: 'delivery' };
      expect(paused.resultPublishedAt).toBeDefined();
      expect(pendingDecision(paused, type)).toBe('accept');
    });

    it('is approve for an owner-acceptance result that asked for approval before any merge', () => {
      const asked = taskAfter(
        'analysis',
        [{ kind: 'phase_started', phase: 'analysis' }, 1],
        [{ kind: 'stage_published', phase: 'analysis', needsApproval: true }, 2],
      );
      expect(asked.state.resultPublishedAt).toBeDefined();
      expect(decision(asked)).toBe('approve');
    });

    it.each(['analysis', 'spike'])(
      'is pending for %s with a published result, though the task never paused for it',
      typeId => {
        const phase = resultPhase(typeDef(typeId));
        const published = taskAfter(
          typeId,
          [{ kind: 'phase_started', phase }, 1],
          [{ kind: 'stage_published', phase, needsApproval: false }, 2],
        );
        expect(published.state).toMatchObject({ status: 'in_progress', waitingOn: 'agent' });
        expect(published.state.resultPublishedAt).toBeDefined();
        expect(decision(published)).toBe('accept');
      },
    );

    it('is not pending for an owner-acceptance task before its result is published', () => {
      const working = taskAfter(
        'analysis',
        [{ kind: 'phase_started', phase: 'analysis' }, 1],
        [{ kind: 'checkpoint', waitingOn: 'owner' }, 2],
      );
      expect(working.state.resultPublishedAt).toBeUndefined();
      expect(decision(working)).toBeUndefined();
    });

    it('is not pending once the owner accepted the result', () => {
      const accepted = taskAfter(
        'analysis',
        [{ kind: 'phase_started', phase: 'analysis' }, 1],
        [{ kind: 'stage_published', phase: 'analysis', needsApproval: false }, 2],
        [{ kind: 'accepted', approval: approval(ts(3)) }, 3],
      );
      expect(decision(accepted)).toBeUndefined();
    });

    describe('after a reopen', () => {
      /** A task whose result was published and which was then cancelled and reopened (the result stays). */
      const reopened = (typeId: string) => {
        const phase = resultPhase(typeDef(typeId));
        return taskAfter(
          typeId,
          [{ kind: 'phase_started', phase }, 1],
          [{ kind: 'stage_published', phase, needsApproval: false }, 2],
          [{ kind: 'cancelled', reason: 'dropped', approval: approval(ts(3)) }, 3],
          [{ kind: 'reopened' }, 4],
        );
      };

      it.each(['analysis', 'artifact'])('ignores the result a reopened %s task published before', typeId => {
        const task = reopened(typeId);
        expect(task.state.resultPublishedAt).toBe(ts(2));
        expect(task.state.reopenedAt).toBe(ts(4));
        expect(decision(task)).toBeUndefined();
      });

      it('is approve for a stage paused for approval, not the result from before the reopen', () => {
        const { state, type } = reopened('analysis');
        const event: TaskEvent = { kind: 'stage_published', phase: 'intake', needsApproval: true };
        const paused = applyEvent(state, event, type, ts(5));
        expect(paused.status).toBe('paused');
        expect(pendingDecision(paused, type)).toBe('approve');
      });

      it.each(['analysis', 'artifact'])('is pending for the result a reopened %s task publishes after', typeId => {
        const { state, type } = reopened(typeId);
        const phase = resultPhase(type);
        const published = applyEvent(state, { kind: 'stage_published', phase, needsApproval: false }, type, ts(5));
        expect(published.resultPublishedAt).toBe(ts(5));
        expect(pendingDecision(published, type)).toBe('accept');
      });

      it('ignores a result published in the very instant of the reopen', () => {
        const { state, type } = reopened('analysis');
        expect(pendingDecision({ ...state, resultPublishedAt: state.reopenedAt }, type)).toBeUndefined();
      });

      it('is pending for an owner-acceptance task merged after the reopen', () => {
        const { state, type } = reopened('analysis');
        const merged = [
          { kind: 'review_handoff', pr: 3, scope: 'final', targets: [] },
          { kind: 'pr_merged', pr: 3, scope: 'final', mergeSha: 'abc' },
        ].reduce((current, event, i) => applyEvent(current, event as TaskEvent, type, ts(5 + i)), state);
        expect(merged).toMatchObject({ status: 'paused', waitingOn: 'owner' });
        expect(pendingDecision(merged, type)).toBe('accept');
      });

      it('stays pending for a task merged after the reopen once its status flipped to in progress', () => {
        const { state, type } = reopened('analysis');
        const merged = [
          { kind: 'review_handoff', pr: 3, scope: 'final', targets: [] },
          { kind: 'pr_merged', pr: 3, scope: 'final', mergeSha: 'abc' },
          { kind: 'phase_started', phase: 'delivery' },
        ].reduce((current, event, i) => applyEvent(current, event as TaskEvent, type, ts(5 + i)), state);
        expect(merged.status).toBe('in_progress');
        // The merge kept the result published before the reopen, so only the merge itself makes it pending.
        expect(merged.resultPublishedAt).toBe(ts(2));
        expect(pendingDecision(merged, type)).toBe('accept');
      });

      it('has no result to accept for a completed task that was reopened', () => {
        const type = typeDef('analysis');
        const done = taskAfter(
          'analysis',
          [{ kind: 'phase_started', phase: 'analysis' }, 1],
          [{ kind: 'stage_published', phase: 'analysis', needsApproval: false }, 2],
          [{ kind: 'accepted', approval: approval(ts(3)) }, 3],
          [{ kind: 'reopened' }, 4],
        );
        expect(done.state.resultPublishedAt).toBeUndefined();
        expect(pendingDecision(done.state, type)).toBeUndefined();
      });
    });

    it('is pending for a merge-or-acceptance task with a published result and no acceptance', () => {
      const published = taskAfter(
        'artifact',
        [{ kind: 'phase_started', phase: 'review' }, 1],
        [{ kind: 'stage_published', phase: 'review', needsApproval: false }, 2],
      );
      expect(published.state.resultPublishedAt).toBeDefined();
      expect(decision(published)).toBe('accept');
    });

    it('is pending for a merge-or-acceptance task in review with a published result', () => {
      const inReview = taskAfter(
        'artifact',
        [{ kind: 'phase_started', phase: 'review' }, 1],
        [{ kind: 'stage_published', phase: 'review', needsApproval: false }, 2],
        [{ kind: 'review_handoff', pr: 3, scope: 'final', targets: [] }, 3],
      );
      expect(inReview.state.status).toBe('in_review');
      expect(decision(inReview)).toBe('accept');
    });

    it('is not pending for a merge-or-acceptance task without a published result', () => {
      const working = taskAfter('artifact', [{ kind: 'phase_started', phase: 'creation' }, 1]);
      expect(decision(working)).toBeUndefined();
    });

    it('is approve, not accept, for a merge-or-acceptance task paused on an earlier stage without a result', () => {
      const waiting = taskAfter(
        'artifact',
        [{ kind: 'phase_started', phase: 'brainstorming' }, 1],
        [{ kind: 'stage_published', phase: 'brainstorming', needsApproval: true }, 2],
      );
      expect(decision(waiting)).toBe('approve');
    });

    it('is not pending for a type that does not end on acceptance, whatever result was published', () => {
      const delivered = taskAfter('tooling', [{ kind: 'stage_published', phase: 'delivery', needsApproval: false }, 1]);
      expect(delivered.state.resultPublishedAt).toBeDefined();
      expect(decision(delivered)).toBeUndefined();
    });
  });

  describe('ran', () => {
    it('is pending once the final merge left an owner-confirmation task paused', () => {
      const merged = taskAfter(
        'production-data',
        [{ kind: 'evidence_added', evidenceKind: 'backup', ref: 'b' }, 1],
        [{ kind: 'evidence_added', evidenceKind: 'dry_run', ref: 'd' }, 2],
        [{ kind: 'review_handoff', pr: 3, scope: 'final', targets: [] }, 3],
        [{ kind: 'pr_merged', pr: 3, scope: 'final', mergeSha: 'abc' }, 4],
      );
      expect(merged.state).toMatchObject({ status: 'paused', waitingOn: 'owner' });
      expect(merged.state.finalMergedAt).toBeDefined();
      expect(decision(merged)).toBe('ran');
    });

    it.each<[string, TaskEvent]>([
      ['`stage start` on the delivery phase', { kind: 'phase_started', phase: 'delivery' }],
      ['`checkpoint --status in_progress`', { kind: 'checkpoint', status: 'in_progress' }],
      ['`checkpoint --waiting-on agent`', { kind: 'checkpoint', waitingOn: 'agent' }],
    ])('is still pending after the final merge once %s took the task out of paused', (_name, event) => {
      const flipped = taskAfter(
        'production-data',
        [{ kind: 'evidence_added', evidenceKind: 'backup', ref: 'b' }, 1],
        [{ kind: 'evidence_added', evidenceKind: 'dry_run', ref: 'd' }, 2],
        [{ kind: 'review_handoff', pr: 3, scope: 'final', targets: [] }, 3],
        [{ kind: 'pr_merged', pr: 3, scope: 'final', mergeSha: 'abc' }, 4],
        [event, 5],
      );
      expect(flipped.state.finalMergedAt).toBeDefined();
      expect(flipped.state.status === 'paused' && flipped.state.waitingOn === 'owner').toBe(false);
      expect(decision(flipped)).toBe('ran');
    });

    it('is no longer pending once a reopen cleared the merge', () => {
      const reopened = taskAfter(
        'production-data',
        [{ kind: 'evidence_added', evidenceKind: 'backup', ref: 'b' }, 1],
        [{ kind: 'evidence_added', evidenceKind: 'dry_run', ref: 'd' }, 2],
        [{ kind: 'review_handoff', pr: 3, scope: 'final', targets: [] }, 3],
        [{ kind: 'pr_merged', pr: 3, scope: 'final', mergeSha: 'abc' }, 4],
        [{ kind: 'cancelled', reason: 'dropped', approval: approval(ts(5)) }, 5],
        [{ kind: 'reopened' }, 6],
      );
      expect(reopened.state.finalMergedAt).toBeUndefined();
      expect(decision(reopened)).toBeUndefined();
    });

    it('is not pending before the final merge', () => {
      const inReview = taskAfter(
        'production-data',
        [{ kind: 'evidence_added', evidenceKind: 'backup', ref: 'b' }, 1],
        [{ kind: 'evidence_added', evidenceKind: 'dry_run', ref: 'd' }, 2],
        [{ kind: 'review_handoff', pr: 3, scope: 'final', targets: [] }, 3],
      );
      expect(decision(inReview)).toBeUndefined();
    });

    it('is not pending after only a partial merge', () => {
      const partial = taskAfter(
        'production-data',
        [{ kind: 'evidence_added', evidenceKind: 'backup', ref: 'b' }, 1],
        [{ kind: 'evidence_added', evidenceKind: 'dry_run', ref: 'd' }, 2],
        [{ kind: 'review_handoff', pr: 3, scope: 'partial', targets: [] }, 3],
        [{ kind: 'pr_merged', pr: 3, scope: 'partial', mergeSha: 'abc' }, 4],
      );
      expect(decision(partial)).toBeUndefined();
    });

    it('is pending after the final merge even when the delivery stage was published and not yet approved', () => {
      const merged = taskAfter(
        'production-data',
        [{ kind: 'evidence_added', evidenceKind: 'backup', ref: 'b' }, 1],
        [{ kind: 'evidence_added', evidenceKind: 'dry_run', ref: 'd' }, 2],
        [{ kind: 'phase_started', phase: 'delivery' }, 3],
        [{ kind: 'stage_published', phase: 'delivery', needsApproval: true }, 4],
        [{ kind: 'review_handoff', pr: 3, scope: 'final', targets: [] }, 5],
        [{ kind: 'pr_merged', pr: 3, scope: 'final', mergeSha: 'abc' }, 6],
      );
      expect(decision(merged)).toBe('ran');
    });
  });

  describe('a finished task', () => {
    it('has no pending decision once completed', () => {
      const done = taskAfter(
        'tooling',
        [{ kind: 'review_handoff', pr: 3, scope: 'final', targets: [] }, 1],
        [{ kind: 'pr_merged', pr: 3, scope: 'final', mergeSha: 'abc' }, 2],
      );
      expect(done.state.status).toBe('done');
      expect(decision(done)).toBeUndefined();
    });

    it('has none once the result was accepted', () => {
      const accepted = taskAfter(
        'analysis',
        [{ kind: 'review_handoff', pr: 3, scope: 'final', targets: [] }, 1],
        [{ kind: 'pr_merged', pr: 3, scope: 'final', mergeSha: 'abc' }, 2],
        [{ kind: 'accepted', approval: approval(ts(3)) }, 3],
      );
      expect(accepted.state.status).toBe('done');
      expect(decision(accepted)).toBeUndefined();
    });

    it('has none once the owner confirmed the run', () => {
      const confirmed = taskAfter(
        'production-data',
        [{ kind: 'evidence_added', evidenceKind: 'backup', ref: 'b' }, 1],
        [{ kind: 'evidence_added', evidenceKind: 'dry_run', ref: 'd' }, 2],
        [{ kind: 'review_handoff', pr: 3, scope: 'final', targets: [] }, 3],
        [{ kind: 'pr_merged', pr: 3, scope: 'final', mergeSha: 'abc' }, 4],
        [{ kind: 'confirmed_ran', approval: approval(ts(5)) }, 5],
      );
      expect(decision(confirmed)).toBeUndefined();
    });

    it('has none once cancelled', () => {
      const cancelled = taskAfter(
        'tooling',
        [{ kind: 'phase_started', phase: 'brainstorming' }, 1],
        [{ kind: 'stage_published', phase: 'brainstorming', needsApproval: true }, 2],
        [{ kind: 'cancelled', reason: 'dropped', approval: approval(ts(3)) }, 3],
      );
      expect(cancelled.state).toMatchObject({ status: 'done', outcome: 'cancelled' });
      expect(decision(cancelled)).toBeUndefined();
    });
  });
});
