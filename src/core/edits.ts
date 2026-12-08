import { awaitsPull } from './stateMachine.js';
import type { TaskState, TaskTypeDef } from './types.js';

export type EditVerdict =
  | { allowed: true }
  | { allowed: false; rule: 'plan-not-approved' | 'task-done' | 'task-not-started'; text: string };

/**
 * Whether the agent may edit files for this task right now. Never once the task is done, nor while
 * it waits in Backlog or Ready (it has not been started or pulled yet), nor while it `awaitsPull`
 * (its plan is approved and it was not pulled, in any status: a Paused or In progress task whose
 * plan approval stayed, or one approved before `flow` was turned on); the message names the next
 * command, which is publishing the plan again when it has no checked Ready block (a pull would be
 * refused). Before the plan is approved only in phases that do not need one: a `debugging` phase (bug
 * reproduction) and every phase of a type with no `planning` phase (`analysis`, `spike`, `artifact`).
 * In `planning` itself edits wait for the approval; in a later phase of the type they are allowed. A
 * phase the type does not list (`review` after a handoff) counts as not yet past `planning`, so it
 * needs the approval too.
 */
export function editsAllowed(state: TaskState, type: TaskTypeDef): EditVerdict {
  if (state.status === 'done') {
    return {
      allowed: false,
      rule: 'task-done',
      text: `#${state.issue} is done; reopen it with \`sdlc task reopen ${state.issue}\` before changing files for it`,
    };
  }

  if (state.status === 'backlog') {
    return {
      allowed: false,
      rule: 'task-not-started',
      text: `#${state.issue} is in Backlog; start it with \`sdlc stage start ${state.issue} <phase>\` before changing files for it`,
    };
  }

  // A pull is refused for a plan with no checked Ready block (one approved before `flow`, or before the block
  // existed), so a task that waits for one is told to publish its plan again instead.
  const noBlock = type.commitment === true && state.stages.planning?.ready === undefined;
  const publishAgain = {
    allowed: false,
    rule: 'task-not-started',
    text: `#${state.issue}'s plan has no checked Ready block: publish it again with "sdlc stage publish ${state.issue} planning --file <f> --needs-approval" and get the owner's approval`,
  } as const;

  if (state.status === 'ready') {
    if (noBlock) return publishAgain;
    const next = type.commitment
      ? `pull it with \`sdlc task pull ${state.issue}\``
      : `start its next phase with \`sdlc stage start ${state.issue} <phase>\``;
    return {
      allowed: false,
      rule: 'task-not-started',
      text: `#${state.issue} is Ready; ${next} before changing files for it`,
    };
  }

  if (awaitsPull(state, type)) {
    if (noBlock) return publishAgain;
    return {
      allowed: false,
      rule: 'task-not-started',
      text: `#${state.issue} has an approved plan and has not been pulled; pull it with \`sdlc task pull ${state.issue}\` before changing files for it`,
    };
  }

  const planning = type.phases.indexOf('planning');
  if (planning < 0 || state.phase === 'debugging') return { allowed: true };
  if (type.phases.indexOf(state.phase) > planning) return { allowed: true };
  if (state.stages.planning?.approval) return { allowed: true };

  return {
    allowed: false,
    rule: 'plan-not-approved',
    text: `#${state.issue} is in ${state.phase} and its plan is not approved yet; publish it with \`sdlc stage publish ${state.issue} planning\` and wait for the owner's /approve`,
  };
}
