import type { ApprovalAction } from './approvals.js';
import type { TaskState, TaskTypeDef } from './types.js';

/**
 * The decision the owner still owes on the task, or `undefined` when none waits for them. Read from
 * the state alone, so a session off the task's branch can tell which task a free-form "yes" is for:
 * - `ran`: an owner-confirmation task whose final PR merged and that is paused;
 * - `accept`: the published result of an owner-acceptance task that is paused (as the final merge
 *   leaves it), or of a merge-or-acceptance task, which the owner may accept instead of merging;
 * - `approve`: a paused task waiting on the owner whose current stage is published and not approved.
 * Once the final PR merged, the closing decision (`ran`, `accept`) comes before the approval of a
 * stage that is still open. A task in review waits for a merge, not for the owner's word, unless
 * its result may be accepted instead. A done or cancelled task, and one that is only `waiting on
 * owner` after a checkpoint without being paused, has no pending decision. `cancel` is never
 * pending: the owner may cancel any task, which answers no request.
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

  if (state.resultPublishedAt !== undefined) {
    if (type.endsOn === 'merge_or_acceptance') return 'accept';
    if (type.endsOn === 'owner_acceptance' && paused) return 'accept';
  }
  return undefined;
}
