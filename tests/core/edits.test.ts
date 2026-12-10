import { describe, expect, it } from 'vitest';
import { editsAllowed } from '../../src/core/edits.js';
import { applyEvent, newTask } from '../../src/core/stateMachine.js';
import { BUILTIN_TYPES } from '../../src/core/taskTypes.js';
import type { Approval, Phase, Status, TaskState, TaskTypeDef } from '../../src/core/types.js';
import { READY } from '../support/ready.js';

const typeDef = (id: string): TaskTypeDef => {
  const def = BUILTIN_TYPES.find(t => t.id === id);
  if (!def) throw new Error(`no built-in type ${id}`);
  return def;
};

const approval: Approval = {
  source: 'comment',
  ref: 'https://example.test/issues/7#issuecomment-1',
  by: 'owner-login',
  at: '2026-01-01T02:00:00.000Z',
};

/**
 * A task of `typeId` in `phase` with `status`, optionally with an approved planning stage, which stores
 * its checked Ready block unless `checked` is false (a plan approved before `flow`, or before the block existed).
 */
const task = (typeId: string, phase: Phase, status: Status, planApproved = false, checked = true): TaskState => ({
  ...newTask({ issue: 7, type: typeDef(typeId), summary: 'Do the thing', now: '2026-01-01T00:00:00.000Z' }),
  phase,
  status,
  stages: planApproved
    ? { planning: { revision: 1, publishedAt: '2026-01-01T01:00:00.000Z', approval, ...(checked && { ready: READY }) } }
    : {},
});

describe('editsAllowed', () => {
  it('refuses a feature in brainstorming with no approved plan, naming the issue and the phase', () => {
    const verdict = editsAllowed(task('feature', 'brainstorming', 'in_progress'), typeDef('feature'));
    expect(verdict).toMatchObject({ allowed: false, rule: 'plan-not-approved' });
    if (verdict.allowed) throw new Error('expected a refusal');
    expect(verdict.text).toContain('#7');
    expect(verdict.text).toContain('brainstorming');
  });

  it('uses the exact plan-not-approved text', () => {
    expect(editsAllowed(task('feature', 'brainstorming', 'in_progress'), typeDef('feature'))).toEqual({
      allowed: false,
      rule: 'plan-not-approved',
      text: '#7 is in brainstorming and its plan is not approved yet; publish it with `sdlc stage publish 7 planning` and wait for the owner\'s /approve',
    });
  });

  it('refuses a feature in planning with no approved plan', () => {
    expect(editsAllowed(task('feature', 'planning', 'in_progress'), typeDef('feature'))).toMatchObject({
      allowed: false,
      rule: 'plan-not-approved',
    });
  });

  it('allows a feature in planning once the plan is approved', () => {
    expect(editsAllowed(task('feature', 'planning', 'in_progress', true), typeDef('feature'))).toEqual({
      allowed: true,
    });
  });

  it('allows a feature in a phase after planning, even with no recorded approval', () => {
    expect(editsAllowed(task('feature', 'implementation', 'in_progress'), typeDef('feature'))).toEqual({
      allowed: true,
    });
  });

  it('allows a bugfix in debugging with no approved plan (reproduction)', () => {
    expect(editsAllowed(task('bugfix', 'debugging', 'in_progress'), typeDef('bugfix'))).toEqual({ allowed: true });
  });

  it('allows a spike in exploration (no planning phase)', () => {
    expect(editsAllowed(task('spike', 'exploration', 'in_progress'), typeDef('spike'))).toEqual({ allowed: true });
  });

  it('allows analysis and artifact tasks in every phase of their type (no planning phase)', () => {
    for (const id of ['analysis', 'artifact']) {
      const def = typeDef(id);
      for (const phase of def.phases) {
        expect(editsAllowed(task(id, phase, 'in_progress'), def), `${id}/${phase}`).toEqual({ allowed: true });
      }
    }
  });

  it('refuses a done task and points at `sdlc task reopen`, even with an approved plan', () => {
    const verdict = editsAllowed(task('feature', 'delivery', 'done', true), typeDef('feature'));
    expect(verdict).toMatchObject({ allowed: false, rule: 'task-done' });
    if (verdict.allowed) throw new Error('expected a refusal');
    expect(verdict.text).toContain('sdlc task reopen');
    expect(verdict.text).toContain('#7');
  });

  it('refuses a done task of a type with no planning phase', () => {
    expect(editsAllowed(task('spike', 'delivery', 'done'), typeDef('spike'))).toMatchObject({
      allowed: false,
      rule: 'task-done',
    });
  });

  describe('a task that was not started', () => {
    const committed = (id: string): TaskTypeDef => ({ ...typeDef(id), commitment: true });

    it('refuses a Backlog task of any type and points at `sdlc stage start`', () => {
      for (const id of ['feature', 'bugfix', 'tooling', 'analysis', 'spike']) {
        const verdict = editsAllowed(task(id, 'intake', 'backlog'), typeDef(id));
        expect(verdict, id).toMatchObject({ allowed: false, rule: 'task-not-started' });
        if (verdict.allowed) throw new Error('expected a refusal');
        expect(verdict.text, id).toContain('`sdlc stage start 7 <phase>`');
      }
    });

    it('uses the exact Backlog text', () => {
      expect(editsAllowed(task('analysis', 'intake', 'backlog'), typeDef('analysis'))).toEqual({
        allowed: false,
        rule: 'task-not-started',
        text: '#7 is in Backlog; start it with `sdlc stage start 7 <phase>` before changing files for it',
      });
    });

    it('refuses a Ready task of a type with a commitment point and points at `sdlc task pull`', () => {
      expect(editsAllowed(task('feature', 'planning', 'ready', true), committed('feature'))).toEqual({
        allowed: false,
        rule: 'task-not-started',
        text: '#7 is Ready; pull it with `sdlc task pull 7` before changing files for it',
      });
    });

    it('refuses a Ready task of a type without one and points at `sdlc stage start`, not at the pull', () => {
      const verdict = editsAllowed(task('feature', 'planning', 'ready', true), typeDef('feature'));
      expect(verdict).toEqual({
        allowed: false,
        rule: 'task-not-started',
        text: '#7 is Ready; start its next phase with `sdlc stage start 7 <phase>` before changing files for it',
      });
      if (verdict.allowed) throw new Error('expected a refusal');
      expect(verdict.text).not.toContain('task pull');
    });

    it('allows a pulled task in implementation', () => {
      const pulled: TaskState = {
        ...task('feature', 'implementation', 'in_progress', true),
        pulledAt: '2026-01-01T03:00:00.000Z',
      };
      expect(editsAllowed(pulled, committed('feature'))).toEqual({ allowed: true });
    });

    it('still answers task-done for a done task, before anything else', () => {
      expect(editsAllowed(task('feature', 'delivery', 'done', true), committed('feature'))).toMatchObject({
        allowed: false,
        rule: 'task-done',
      });
    });

    describe('a task with an approved plan that was not pulled', () => {
      const awaitsPullText =
        '#7 has an approved plan and has not been pulled; pull it with `sdlc task pull 7` before changing files for it';
      const base = (): TaskState => task('feature', 'planning', 'ready', true);

      it('is refused after Ready became Paused by the publish of another phase that waits for approval', () => {
        const state = applyEvent(
          base(),
          { kind: 'stage_published', phase: 'brainstorming', needsApproval: true },
          committed('feature'),
          '2026-01-01T04:00:00.000Z',
        );
        expect(state.status).toBe('paused');
        expect(editsAllowed(state, committed('feature'))).toEqual({
          allowed: false,
          rule: 'task-not-started',
          text: awaitsPullText,
        });
      });

      it('is refused after a checkpoint moved that Paused task to In progress', () => {
        const def = committed('feature');
        const paused = applyEvent(
          base(),
          { kind: 'stage_published', phase: 'brainstorming', needsApproval: true },
          def,
          '2026-01-01T04:00:00.000Z',
        );
        const state = applyEvent(paused, { kind: 'checkpoint', status: 'in_progress' }, def, '2026-01-01T05:00:00.000Z');
        expect(state.status).toBe('in_progress');
        expect(editsAllowed(state, def)).toEqual({ allowed: false, rule: 'task-not-started', text: awaitsPullText });
      });

      it('is refused in planning although it is In progress and was never Ready (approved before `flow` was turned on)', () => {
        expect(editsAllowed(task('feature', 'planning', 'in_progress', true), committed('feature'))).toEqual({
          allowed: false,
          rule: 'task-not-started',
          text: awaitsPullText,
        });
      });

      it('is refused in debugging too', () => {
        expect(editsAllowed(task('bugfix', 'debugging', 'in_progress', true), committed('bugfix'))).toEqual({
          allowed: false,
          rule: 'task-not-started',
          text: awaitsPullText,
        });
      });

      describe('whose plan has no checked Ready block', () => {
        const noBlockText =
          '#7\'s plan has no checked Ready block: publish it again with "sdlc stage publish 7 planning --file <f> --needs-approval" and get the owner\'s approval';

        it('is told to publish the plan again, not to pull, while it is Ready', () => {
          expect(editsAllowed(task('feature', 'planning', 'ready', true, false), committed('feature'))).toEqual({
            allowed: false,
            rule: 'task-not-started',
            text: noBlockText,
          });
        });

        it('is told to publish the plan again, not to pull, in any other status', () => {
          for (const status of ['in_progress', 'paused', 'blocked'] as const) {
            expect(editsAllowed(task('feature', 'planning', status, true, false), committed('feature')), status).toEqual({
              allowed: false,
              rule: 'task-not-started',
              text: noBlockText,
            });
          }
          expect(editsAllowed(task('bugfix', 'debugging', 'in_progress', true, false), committed('bugfix'))).toEqual({
            allowed: false,
            rule: 'task-not-started',
            text: noBlockText,
          });
        });

        it('keeps the pull text once the plan has its block', () => {
          expect(editsAllowed(task('feature', 'planning', 'ready', true), committed('feature'))).toEqual({
            allowed: false,
            rule: 'task-not-started',
            text: '#7 is Ready; pull it with `sdlc task pull 7` before changing files for it',
          });
          expect(editsAllowed(task('feature', 'planning', 'in_progress', true), committed('feature'))).toEqual({
            allowed: false,
            rule: 'task-not-started',
            text: awaitsPullText,
          });
        });

        it('keeps the stage-start text of a Ready task of a type without a commitment point', () => {
          expect(editsAllowed(task('feature', 'planning', 'ready', true, false), typeDef('feature'))).toEqual({
            allowed: false,
            rule: 'task-not-started',
            text: '#7 is Ready; start its next phase with `sdlc stage start 7 <phase>` before changing files for it',
          });
        });

        it('is not stopped once it was pulled: the pull is past the commitment', () => {
          const pulled: TaskState = {
            ...task('feature', 'implementation', 'in_progress', true, false),
            pulledAt: '2026-01-01T03:00:00.000Z',
          };
          expect(editsAllowed(pulled, committed('feature'))).toEqual({ allowed: true });
        });
      });

      it('is allowed once it was pulled', () => {
        const pulled: TaskState = {
          ...task('feature', 'implementation', 'in_progress', true),
          pulledAt: '2026-01-01T03:00:00.000Z',
        };
        expect(editsAllowed(pulled, committed('feature'))).toEqual({ allowed: true });
      });

      it('is allowed for a type without a commitment point (no `flow`), as before', () => {
        expect(editsAllowed(task('feature', 'planning', 'in_progress', true), typeDef('feature'))).toEqual({
          allowed: true,
        });
      });

      it('does not stop a debugging phase that has no approved plan', () => {
        expect(editsAllowed(task('bugfix', 'debugging', 'in_progress'), committed('bugfix'))).toEqual({ allowed: true });
      });
    });
  });

  it('does not treat a stale approval on another stage as plan approval', () => {
    const state: TaskState = {
      ...task('feature', 'planning', 'in_progress'),
      stages: { brainstorming: { revision: 1, publishedAt: approval.at, approval } },
    };
    expect(editsAllowed(state, typeDef('feature'))).toMatchObject({ allowed: false, rule: 'plan-not-approved' });
  });
});
