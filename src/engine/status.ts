import type { CommandContext } from '../commands/context.js';
import { taskIssueOf } from '../commands/githook.js';
import { typeRegistry } from '../config/schema.js';
import { readyQueue, wipCounts, type WipCount } from '../core/flow.js';
import { computeFlow, type FlowNumbers } from '../core/flowNumbers.js';
import { groupCounts, groupProgress, memberOf, type GroupProgress } from '../core/groups.js';
import type { Phase, ReadyRecord, Status, TaskState, TaskTypeDef } from '../core/types.js';
import { listWorktrees, orphanWorktrees, type OrphanWorktree } from '../git/worktrees.js';
import type { GitRunner } from '../install/provision.js';
import { queuedCounts } from '../outbox/outbox.js';
import type { IssueInfo, TaskScan, TrackedTask } from '../tracker/types.js';
import { lookbackScan, memberTasks, reconcile, type ReconcileAction } from './reconcile.js';

export interface TaskSummary {
  issue: number;
  title: string;
  status: Status;
  phase: Phase;
  /** The task type id from the state, also when that type is no longer enabled. */
  type: string;
  pendingTargets: string[];
  updatedAt: string;
  /** Whole days between `updatedAt` and now; never negative. */
  ageDays: number;
  /**
   * The size and risk of the checked Ready block of the task's plan, whatever its status. Both are
   * absent when the planning stage stores no block.
   */
  size?: ReadyRecord['size'];
  risk?: ReadyRecord['risk'];
}

/** An open feature group: its progress, its members and how many of them have merged. */
export interface GroupSummary {
  /** The issue number of the group. */
  issue: number;
  title: string;
  progress: GroupProgress;
  /** Of `total`, the members awaiting deployment or done. */
  merged: number;
  /** The members that count: all but the cancelled ones. */
  total: number;
  /** The members that were cancelled; they are in `members`, not in the counts. */
  cancelled: number;
  /** Every member task, by issue number; a sub-issue that is not a task is not one. */
  members: TaskSummary[];
}

export interface StatusReport {
  /**
   * Every status is present, in lifecycle order; tasks in a group are ordered by issue number. With
   * `flow` configured the `ready` group is in pull order instead: the Ready tasks `sdlc task pull`
   * takes from, first one first, then the Ready tasks outside that queue by issue number.
   */
  byStatus: Record<Status, TaskSummary[]>;
  /**
   * The columns of the board that `flow` sets a work-in-progress limit for, with their counts. The
   * key is absent without `flow` and when `flow` sets no limit.
   */
  wip?: WipCount[];
  /**
   * The open feature groups (issues labelled `sdlc:group`) by issue number. The key is absent without
   * `flow`, since groups need it, and empty when there is no open group.
   */
  groups?: GroupSummary[];
  /** Tasks paused waiting on the owner, whatever their age. */
  waitingOnOwner: TaskSummary[];
  /** Tasks awaiting deployment for more than `staleDays` whole days. */
  staleAwaitingDeployment: TaskSummary[];
  /** Tasks paused waiting on the agent for more than `staleDays` whole days. */
  stalePausedOnAgent: TaskSummary[];
  /** `sdlc:task` issues without a readable state comment. */
  untracked: { issue: number; title: string }[];
  /** What a dry-run reconcile would change, plus its errors; one `error` when the dry run itself failed. */
  pendingReconcile: ReconcileAction[];
  /** What waits in the local queues for `sdlc sync`: commands that could not reach GitHub, and gaps the hooks logged. */
  queued: { outbox: number; gaps: number };
  /** Worktrees under `.worktrees/` that no live task needs; empty when git or the repository root is not known. */
  orphanWorktrees: OrphanWorktree[];
}

const STATUS_ORDER: readonly Status[] = [
  'backlog',
  'ready',
  'in_progress',
  'blocked',
  'paused',
  'in_review',
  'awaiting_deployment',
  'done',
];

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Reconcile actions that would write nothing (an owner command that does not count, a task type
 * that is not enabled, an untracked issue, which `untracked` already lists); every other kind is
 * drift a reconcile would fix, or a problem.
 */
export const QUIET_KINDS: ReadonlySet<ReconcileAction['kind']> = new Set([
  'ignored_approval',
  'skipped_unknown_type',
  'untracked',
]);

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Whole days from `updatedAt` to `nowMs`; a time in the future or one that cannot be read counts as 0. */
function ageInDays(updatedAt: string, nowMs: number): number {
  const age = Math.floor((nowMs - Date.parse(updatedAt)) / DAY_MS);
  return Number.isFinite(age) && age > 0 ? age : 0;
}

function summarize(task: TrackedTask, nowMs: number): TaskSummary {
  const { state } = task;
  const ready = state.stages.planning?.ready;
  return {
    issue: task.issue,
    title: task.title,
    status: state.status,
    phase: state.phase,
    type: state.type,
    pendingTargets: [...state.pendingTargets],
    updatedAt: state.updatedAt,
    ageDays: ageInDays(state.updatedAt, nowMs),
    ...(ready !== undefined && { size: ready.size, risk: ready.risk }),
  };
}

const pausedOn = (state: TaskState, who: TaskState['waitingOn']): boolean =>
  state.status === 'paused' && state.waitingOn === who;

/**
 * The flow numbers of the `days` days up to the clock (see `computeFlow`), from one scan of the open `sdlc:task`
 * issues and those closed since the start of the window (its UTC date, so a little more than the window is
 * read). It reads nothing else: no dry-run reconcile, no groups, no worktrees, and nothing from the local queues.
 * Writes nothing. A scan that may have missed closed issues because a list hit its size limit fails the report
 * with the scan's own error.
 *
 * @throws RangeError when the clock is not a time, or the window starts at no date that can be read.
 */
export async function flowReport(ctx: CommandContext, options: { days: number }): Promise<{ flow: FlowNumbers }> {
  const now = ctx.now();
  const start = new Date(Date.parse(now) - options.days * DAY_MS);
  if (Number.isNaN(start.getTime())) {
    throw new RangeError(`a window of ${options.days} days up to "${now}" does not start at a time that can be read`);
  }
  const { tracked } = await ctx.tracker.scanTasks({ closedSince: start.toISOString().slice(0, 10) });
  return { flow: computeFlow(tracked, typeRegistry(ctx.cfg), now, options.days) };
}

/**
 * The Ready tasks as `sdlc task pull` takes from them: the queue in pull order, then the Ready tasks
 * the queue leaves out by issue number: those of a type without a commitment point, and those whose
 * plan has no checked Ready block, which a pull refuses.
 */
function pullOrder(tasks: TrackedTask[], types: ReadonlyMap<string, TaskTypeDef>): TrackedTask[] {
  const ready = tasks.filter(task => task.state.status === 'ready');
  const queue = readyQueue(ready, types);
  const queued = new Set(queue);
  return [...queue, ...ready.filter(task => !queued.has(task)).sort((a, b) => a.issue - b.issue)];
}

/**
 * The radar over all tracked tasks: tasks by status, what needs the owner, what has gone stale
 * (strictly more than `staleDays` whole days since the last update), `sdlc:task` issues the tool
 * cannot read, and what a dry-run reconcile would change. Writes nothing. Failing to read the
 * tasks fails the report; a failing dry-run reconcile only becomes the single `pendingReconcile`
 * entry, so the rest of the picture is still shown.
 *
 * `queued` counts what waits for `sdlc sync` in the main checkout's cache (nothing when the context has no
 * repository root).
 *
 * `orphanWorktrees` needs `git` (run in the main checkout) and the main checkout's root, which defaults to
 * the context's: without either it is empty, and so it is when git cannot list the worktrees. A worktree is
 * judged against the tasks this report reads; one whose branch none of them has is looked up by its issue
 * number, so that a task closed before the lookback and done still counts as `task-done`.
 *
 * Like reconcile, it reads the open tasks and those closed within `reconcile.closedLookbackDays`;
 * `all` reads every task, however long ago it closed.
 *
 * With `flow` it also lists the open feature groups. That part never fails the report: a group whose
 * members cannot be read is left out, and so are all groups when they cannot be listed. The dry-run
 * reconcile reads the same things, so a failure that lasts shows in `pendingReconcile` as an `error`.
 */
export async function statusReport(
  ctx: CommandContext,
  options: { staleDays: number; all?: boolean; git?: GitRunner; repoRoot?: string },
): Promise<StatusReport> {
  const now = ctx.now();
  const nowMs = Date.parse(now);
  const scan = await ctx.tracker.scanTasks(options.all ? {} : lookbackScan(ctx.cfg, now));
  const { tracked: tasks, untracked } = scan;

  const byStatus = Object.fromEntries(STATUS_ORDER.map(status => [status, [] as TaskSummary[]])) as Record<
    Status,
    TaskSummary[]
  >;
  const waitingOnOwner: TaskSummary[] = [];
  const staleAwaitingDeployment: TaskSummary[] = [];
  const stalePausedOnAgent: TaskSummary[] = [];
  for (const task of tasks) {
    const summary = summarize(task, nowMs);
    const { state } = task;
    // A hand-edited state comment may hold a status this version does not know; it still gets a group.
    (byStatus[state.status] ??= []).push(summary);
    const stale = summary.ageDays > options.staleDays;
    if (pausedOn(state, 'owner')) waitingOnOwner.push(summary);
    if (stale && state.status === 'awaiting_deployment') staleAwaitingDeployment.push(summary);
    if (stale && pausedOn(state, 'agent')) stalePausedOnAgent.push(summary);
  }

  // Only with `flow`: the Ready group in pull order, and the columns that have a limit.
  const { flow } = ctx.cfg;
  let wip: WipCount[] = [];
  if (flow !== undefined) {
    const types = typeRegistry(ctx.cfg);
    byStatus.ready = pullOrder(tasks, types).map(task => summarize(task, nowMs));
    wip = wipCounts(tasks, types, flow).filter(column => column.limit !== undefined);
  }

  return {
    byStatus,
    ...(wip.length > 0 && { wip }),
    ...(flow !== undefined && { groups: await groupSummaries(ctx, tasks, nowMs) }),
    waitingOnOwner,
    staleAwaitingDeployment,
    stalePausedOnAgent,
    untracked: untracked.map(({ issue, title }) => ({ issue, title })),
    pendingReconcile: await pendingReconcile(ctx, scan),
    queued: ctx.repoRoot === undefined ? { outbox: 0, gaps: 0 } : await queuedCounts(ctx.repoRoot),
    orphanWorktrees: await orphanRadar(ctx, { ...options, all: options.all === true }, tasks),
  };
}

/**
 * The open feature groups by issue number, each with its member tasks. A member the scan holds is not
 * read again; one closed before the lookback is read by its number, as reconcile does (see `memberTasks`).
 * A group whose members cannot be read is left out, and so are all of them when the groups cannot be listed.
 */
async function groupSummaries(ctx: CommandContext, tasks: TrackedTask[], nowMs: number): Promise<GroupSummary[]> {
  let groups: IssueInfo[];
  try {
    groups = await ctx.tracker.listGroups();
  } catch {
    return [];
  }
  const known = new Map(tasks.map(task => [task.issue, task]));
  const summaries: GroupSummary[] = [];
  for (const group of groups) {
    if (!group.open) continue;
    try {
      const members = await memberTasks(ctx.tracker, await ctx.tracker.listSubIssues(group.number), known);
      const states = members.map(task => memberOf(task.issue, task.state));
      summaries.push({
        issue: group.number,
        title: group.title,
        progress: groupProgress(states),
        ...groupCounts(states),
        members: members.map(task => summarize(task, nowMs)),
      });
    } catch {
      // Left out; see the doc of `statusReport`.
    }
  }
  return summaries;
}

/**
 * The orphan worktrees, or none when git or the root is missing or git cannot list: the radar never fails the report.
 *
 * The scan holds the open tasks and those closed lately, so a branch it does not know may belong to a task that
 * closed long ago. Such a candidate is looked up by its issue number: a task that is done makes it `task-done`
 * (due for `sdlc worktree finish`), anything else (no such task, a lookup that fails) leaves it `no-task`.
 * With `all` the scan holds every task, so there is nothing to look up.
 */
async function orphanRadar(
  ctx: CommandContext,
  options: { all: boolean; git?: GitRunner; repoRoot?: string },
  tasks: TrackedTask[],
): Promise<OrphanWorktree[]> {
  const repoRoot = options.repoRoot ?? ctx.repoRoot;
  if (options.git === undefined || repoRoot === undefined) return [];
  let orphans: OrphanWorktree[];
  try {
    const known = new Map(tasks.map(task => [task.issue, { status: task.state.status }]));
    orphans = orphanWorktrees(await listWorktrees(options.git), repoRoot, known);
  } catch {
    return [];
  }
  if (options.all) return orphans;
  const judged: OrphanWorktree[] = [];
  for (const orphan of orphans) {
    judged.push(orphan.reason === 'no-task' && (await closedDone(ctx, orphan)) ? { ...orphan, reason: 'task-done' } : orphan);
  }
  return judged;
}

/** Whether the task named by the branch of `orphan` exists and is done; false when it cannot be read. */
async function closedDone(ctx: CommandContext, orphan: OrphanWorktree): Promise<boolean> {
  const issue = taskIssueOf(orphan.branch);
  if (issue === undefined) return false;
  try {
    return (await ctx.tracker.getTask(issue)).state.status === 'done';
  } catch {
    return false;
  }
}

async function pendingReconcile(ctx: CommandContext, scan: TaskScan): Promise<ReconcileAction[]> {
  try {
    // The scan just made is reused: one scan of the task issues per status run.
    const { actions } = await reconcile(ctx, { dryRun: true, scan });
    return actions.filter(action => !QUIET_KINDS.has(action.kind));
  } catch (error) {
    return [{ issue: 0, kind: 'error', detail: reasonOf(error) }];
  }
}
