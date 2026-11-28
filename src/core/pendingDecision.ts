import type { ApprovalAction } from './approvals.js';
import { isAfter } from './stateMachine.js';
import type { TaskState, TaskTypeDef } from './types.js';

/**
 * The decision the owner still owes on the task, or `undefined` when none waits for them. Read from
 * the state alone, so a session off the task's branch can tell which task a free-form "yes" is for:
 * - `ran`: an owner-confirmation task whose final PR merged and that is paused;
 * - `approve`: a paused task waiting on the owner whose current stage is published and not approved;
 * - `accept`: a task that ends on acceptance (`owner_acceptance`, `merge_or_acceptance`) and has a
 *   published result that the owner has not accepted, whatever its status (such a task publishes
 *   its result and waits for `/accept` without pausing, and may sit in review meanwhile). A result
 *   published before the last reopen does not count, as the state machine clears it after a
 *   completed task is reopened.
 * Once the final PR merged, the closing decision (`ran`, `accept`) comes before the approval of a
 * stage that is still open; before it, a stage paused for its approval comes before the result.
 * A task in review waits for a merge, not for the owner's word, unless its result may be accepted
 * instead. A done or cancelled task, and one that is only `waiting on owner` after a checkpoint
 * without being paused, has no pending decision of its own. `cancel` is never pending: the owner
 * may cancel any task, which answers no request.
 */
export function pendingDecision(state: TaskState, type: TaskTypeDef): Exclude<ApprovalAction, 'cancel'> | undefined {
  if (state.status === 'done') return undefined;
  const paused = state.status === 'paused';

  if (paused && state.finalMergedAt !== undefined) {
    if (type.endsOn === 'owner_confirmation') return 'ran';
    if (type.endsOn === 'owner_acceptance' && state.resultPublishedAt !== undefined) return 'accept';
  }

  const stage = state.stages[state.phase];
  if (paused && state.waitingOn === 'owner' && stage !== undefined && stage.approval === undefined) return 'approve';

  const endsOnAcceptance = type.endsOn === 'owner_acceptance' || type.endsOn === 'merge_or_acceptance';
  if (endsOnAcceptance && currentResult(state)) return 'accept';
  return undefined;
}

/** Whether a result is published that the last reopen (if any) did not leave behind. */
function currentResult(state: TaskState): boolean {
  if (state.resultPublishedAt === undefined) return false;
  return state.reopenedAt === undefined || isAfter(state.resultPublishedAt, state.reopenedAt);
}
