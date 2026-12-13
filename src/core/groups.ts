import { STATUS_LABELS, type BoardFields } from './projection.js';
import type { Status, TaskState } from './types.js';

/** How far a feature group is, from the states of its member tasks. */
export type GroupProgress = 'in_progress' | 'awaiting_deployment' | 'done';

/** What the progress of a group needs of a member task: its status, and the outcome that tells a cancelled task from a delivered one. */
export interface GroupMemberState {
  issue: number;
  status: Status;
  /** A cancelled task is `done` with outcome `cancelled`. */
  outcome?: TaskState['outcome'];
}

/** The member `issue` as `groupProgress` reads it: the status and the outcome of its `state`. */
export const memberOf = (issue: number, state: TaskState): GroupMemberState => ({
  issue,
  status: state.status,
  ...(state.outcome !== undefined && { outcome: state.outcome }),
});

/** Whether the member was cancelled: a done task whose outcome is `cancelled`. */
export const isCancelled = (member: GroupMemberState): boolean => member.status === 'done' && member.outcome === 'cancelled';

/**
 * The progress of a feature group. Cancelled members do not count, as they never ship:
 * - `done` when every member is done or cancelled and at least one is done;
 * - `awaiting_deployment` when every member is awaiting deployment, done or cancelled and not all are done;
 * - `in_progress` otherwise. A group with no member, or whose members are all cancelled, is in progress:
 *   nothing shipped, so it is not done, and reconcile leaves it open.
 */
export function groupProgress(members: readonly GroupMemberState[]): GroupProgress {
  const counted = members.filter(member => !isCancelled(member));
  if (counted.length === 0) return 'in_progress';
  if (counted.every(member => member.status === 'done')) return 'done';
  if (counted.every(member => member.status === 'done' || member.status === 'awaiting_deployment')) {
    return 'awaiting_deployment';
  }
  return 'in_progress';
}

/**
 * The members of a group in numbers: `total` is the members that count (all but the cancelled),
 * `merged` those of them that are awaiting deployment or done, `cancelled` the ones left out.
 */
export function groupCounts(members: readonly GroupMemberState[]): { merged: number; total: number; cancelled: number } {
  const counted = members.filter(member => !isCancelled(member));
  return {
    merged: counted.filter(member => member.status === 'done' || member.status === 'awaiting_deployment').length,
    total: counted.length,
    cancelled: members.length - counted.length,
  };
}

/**
 * The board fields of a group's issue: the Status follows the progress, and every other field stays
 * empty, as a group has no phase, type, steps or targets of its own.
 */
export function groupBoardFields(progress: GroupProgress): BoardFields {
  return {
    status: STATUS_LABELS[progress],
    phase: '',
    type: '',
    waitingOn: '',
    summary: '',
    currentStep: '',
    nextStep: '',
    pendingTargets: '',
    agent: '',
    lastUpdate: '',
  };
}
