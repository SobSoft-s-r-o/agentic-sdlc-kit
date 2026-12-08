import { beforeCommitment, lacksReadyBlock } from './stateMachine.js';
import type { FlowConfig, TaskState, TaskTypeDef } from './types.js';

type Types = ReadonlyMap<string, TaskTypeDef>;
type Item = { issue: number; state: TaskState };

/** The columns of the board that a work-in-progress limit applies to. */
export type WipColumn = 'inProgress' | 'inReview' | 'awaitingDeployment';

/** The columns in the order they are shown and checked. */
const WIP_COLUMNS: readonly WipColumn[] = ['inProgress', 'inReview', 'awaitingDeployment'];

/** How a column is named in output: the board's status names. */
export const WIP_COLUMN_LABELS: Record<WipColumn, string> = {
  inProgress: 'In progress',
  inReview: 'In review',
  awaitingDeployment: 'Awaiting deployment',
};

/** One column of the flow: the tasks in it, and its limit when `flow` sets one. */
export interface WipCount {
  column: WipColumn;
  count: number;
  limit?: number;
  /** The tasks counted, ascending. */
  issues: number[];
}

/**
 * Whether the task holds a slot of the In progress limit: it is in progress, blocked or paused, its
 * final PR has not merged, and it was pulled (it keeps its slot whatever its type is now, so a type
 * change cannot free it while the work goes on) or its type has a commitment point and it is already
 * past it (work that began before `flow` was turned on). A merged task that waits for the owner
 * leaves nothing for the agent to do, and preparation (a task before the commitment point that was
 * not pulled) is not counted. False when the type is unknown.
 */
export function holdsSlot(state: TaskState, type: TaskTypeDef | undefined): boolean {
  if (type === undefined) return false;
  if (state.status !== 'in_progress' && state.status !== 'blocked' && state.status !== 'paused') return false;
  if (state.finalMergedAt !== undefined) return false;
  if (state.pulledAt !== undefined) return true;
  return type.commitment === true && !beforeCommitment(state, type);
}

/**
 * The three columns that can have a limit, in the order In progress, In review, Awaiting deployment,
 * each with the tasks in it (ascending) and its limit when `flow` sets one. In review and Awaiting
 * deployment count every task of that status, of any type; In progress counts the tasks that
 * `holdsSlot`.
 */
export function wipCounts(tasks: readonly Item[], types: Types, flow: FlowConfig): WipCount[] {
  const issues: Record<WipColumn, number[]> = { inProgress: [], inReview: [], awaitingDeployment: [] };
  for (const { issue, state } of tasks) {
    if (state.status === 'in_review') issues.inReview.push(issue);
    else if (state.status === 'awaiting_deployment') issues.awaitingDeployment.push(issue);
    else if (holdsSlot(state, types.get(state.type))) issues.inProgress.push(issue);
  }
  return WIP_COLUMNS.map(column => {
    const limit = flow.wip[column];
    const sorted = issues[column].sort((a, b) => a - b);
    return { column, count: sorted.length, ...(limit !== undefined && { limit }), issues: sorted };
  });
}

/**
 * Compares two moments, earliest first. `missing` stands for a moment that is absent or cannot be
 * read; equal moments (two of them included) compare equal, which `Infinity - Infinity` would not.
 */
const byTime = (a: number, b: number): number => (a === b ? 0 : a < b ? -1 : 1);

/** Milliseconds of `iso`; `missing` when it is absent or not a date. */
const timeOf = (iso: string | undefined, missing: number): number => {
  const time = Date.parse(iso ?? '');
  return Number.isNaN(time) ? missing : time;
};

/**
 * The Ready tasks of a type with a commitment point whose plan carries a checked Ready block, in the
 * order they are pulled: the oldest plan approval first, then the lower issue number. A Ready task
 * with an approval but no block (approved before `flow`, or before the block existed) is no
 * commitment: it is left out, so it cannot hold up the checked tasks behind it. A pull that names it
 * is refused by the state machine. A task whose approval time cannot be read sorts last.
 */
export function readyQueue<T extends Item>(tasks: readonly T[], types: Types): T[] {
  const approvedAt = (task: T): number => timeOf(task.state.stages.planning?.approval?.at, Number.POSITIVE_INFINITY);
  return tasks
    .filter(task => {
      const type = types.get(task.state.type);
      // The Ready tasks of a type with a commitment point, except those that lack the block.
      return task.state.status === 'ready' && type?.commitment === true && !lacksReadyBlock(task.state, type);
    })
    .sort((a, b) => byTime(approvedAt(a), approvedAt(b)) || a.issue - b.issue);
}

/**
 * The tasks that must give their slot back when more than `limit` hold one: the slot holders ordered
 * by when they were pulled (a holder with no readable `pulledAt` first, as it was there before the
 * limit; then the lower issue number), the ones past the first `limit`, in that order.
 */
export function pullLosers(tasks: readonly Item[], types: Types, limit: number): number[] {
  const pulledAt = (task: Item): number => timeOf(task.state.pulledAt, Number.NEGATIVE_INFINITY);
  return tasks
    .filter(task => holdsSlot(task.state, types.get(task.state.type)))
    .sort((a, b) => byTime(pulledAt(a), pulledAt(b)) || a.issue - b.issue)
    .slice(Math.max(0, limit))
    .map(task => task.issue);
}
