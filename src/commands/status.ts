import type { Command } from 'commander';
import { WIP_COLUMN_LABELS, type WipCount } from '../core/flow.js';
import type { Durations, FlowNumbers } from '../core/flowNumbers.js';
import { displayPhase, STATUS_LABELS } from '../core/projection.js';
import type { ReconcileAction } from '../engine/reconcile.js';
import { flowReport, statusReport, type GroupSummary, type StatusReport, type TaskSummary } from '../engine/status.js';
import type { OrphanWorktree } from '../git/worktrees.js';
import { createGitRunner } from '../install/provision.js';
import { runCommand, type ContextFactory } from './context.js';
import { taskIssueOf } from './githook.js';

const DEFAULT_STALE_DAYS = '7';

/** The window of `--flow` when `--days` is not given, and the longest one it accepts. */
const DEFAULT_FLOW_DAYS = 30;
const MAX_FLOW_DAYS = 3650;

/** Listing worktrees reads local files only; a git that takes longer is not worth waiting for. */
const GIT_TIMEOUT_MS = 10_000;

/** `value` as a positive whole number of days; anything else (`0`, `-1`, `1.5`, `7d`, ...) is an error. */
export function parseStaleDays(value: string): number {
  const text = value.trim();
  const days = /^\d+$/.test(text) ? Number(text) : 0;
  if (!Number.isSafeInteger(days) || days < 1) {
    throw new Error(`Invalid --stale-days "${value}" (expected a positive integer such as 7)`);
  }
  return days;
}

/** `value` as a whole number of days from 1 to `MAX_FLOW_DAYS`; anything else (`0`, `1.5`, `7d`, `3651`, ...) is an error. */
export function parseFlowDays(value: string): number {
  const text = value.trim();
  const flowDays = /^\d+$/.test(text) ? Number(text) : 0;
  if (!Number.isSafeInteger(flowDays) || flowDays < 1 || flowDays > MAX_FLOW_DAYS) {
    throw new Error(`Invalid --days "${value}" (expected a whole number from 1 to ${MAX_FLOW_DAYS}, such as ${DEFAULT_FLOW_DAYS})`);
  }
  return flowDays;
}

const days = (count: number): string => `${count} day${count === 1 ? '' : 's'}`;

function taskLine(task: TaskSummary): string {
  const details = [task.type, displayPhase(task.phase), `${task.ageDays}d`];
  // What a pull would commit to: the size and risk of the plan, or the news that the plan has no checked block.
  if (task.status === 'ready') {
    if (task.size !== undefined && task.risk !== undefined) details.push(`size ${task.size}`, `risk ${task.risk}`);
    else details.push('plan not checked: publish it again');
  }
  if (task.pendingTargets.length > 0) details.push(`pending: ${[...task.pendingTargets].sort().join(', ')}`);
  return `  #${task.issue} ${task.title} (${details.join(', ')})`;
}

/** `#12 pr_merged: ...`; an action that concerns no single task (issue 0) has no issue part. */
function actionLine(action: ReconcileAction): string {
  return `  ${action.issue > 0 ? `#${action.issue} ` : ''}${action.kind}: ${action.detail}`;
}

/** `<path> (<branch>): <reason> - <what it means>`; a done task's line names the command that cleans up. */
function orphanLine(orphan: OrphanWorktree): string {
  const issue = taskIssueOf(orphan.branch);
  const meaning: Record<OrphanWorktree['reason'], string> = {
    'no-task': 'no open or recently closed task has this branch (check with `sdlc status --all`)',
    'task-done': `the task is done; run \`sdlc worktree finish ${issue ?? '<issue>'}\``,
    detached: 'HEAD is detached, so it is no task branch',
    prunable: 'its directory is gone',
  };
  const branch = orphan.branch === undefined ? '' : ` (${orphan.branch})`;
  return `  ${orphan.path}${branch}: ${orphan.reason} - ${meaning[orphan.reason]}`;
}

/** `#7 Search overhaul: in progress (2/3, 1 cancelled)`: the members that have merged out of those that count. */
function groupLine(group: GroupSummary): string {
  const counts = [`${group.merged}/${group.total}`, ...(group.cancelled > 0 ? [`${group.cancelled} cancelled`] : [])];
  return `  #${group.issue} ${group.title}: ${STATUS_LABELS[group.progress].toLowerCase()} (${counts.join(', ')})`;
}

function section(heading: string, lines: string[]): string {
  return [`${heading} (${lines.length})`, ...lines].join('\n');
}

/**
 * How the In progress column is named in the limits block: its limit counts the tasks past
 * planning, not every task with that status, as the group above it does.
 */
const IN_PROGRESS_LIMIT_LABEL = `${WIP_COLUMN_LABELS.inProgress}, past planning`;

/** `In review: 1 of 5`; `, full` when the limit is reached and `, over the limit` when it is passed. */
function wipLine({ column, count, limit }: WipCount): string {
  const label = column === 'inProgress' ? IN_PROGRESS_LIMIT_LABEL : WIP_COLUMN_LABELS[column];
  if (limit === undefined) return `  ${label}: ${count}`;
  const state = count > limit ? ', over the limit' : count === limit ? ', full' : '';
  return `  ${label}: ${count} of ${limit}${state}`;
}

/**
 * Plain-text radar: the tasks grouped by status, the work-in-progress limits when the report has
 * them, the open feature groups when there are any, then each attention section that has entries
 * (waiting on the owner, stale ones past `staleDays`, untracked issues, pending reconcile actions),
 * a line when something waits for `sdlc sync`, and the orphan worktrees last.
 */
export function describeStatus(report: StatusReport, staleDays: number): string {
  const groups = Object.entries(report.byStatus)
    .filter(([, tasks]) => tasks.length > 0)
    .map(([status, tasks]) => {
      const label = STATUS_LABELS[status as keyof typeof STATUS_LABELS] ?? status;
      // With limits in the report the Ready group is the queue `sdlc task pull` takes from.
      return section(status === 'ready' && report.wip !== undefined ? `${label}, in pull order` : label, tasks.map(taskLine));
    });
  const blocks = groups.length > 0 ? [groups.join('\n')] : ['No tracked tasks.'];
  if (report.wip !== undefined) blocks.push(['Work in progress', ...report.wip.map(wipLine)].join('\n'));
  if (report.groups !== undefined && report.groups.length > 0) blocks.push(section('Groups', report.groups.map(groupLine)));

  const attention: [string, string[]][] = [
    ['Waiting on the owner', report.waitingOnOwner.map(taskLine)],
    [`Awaiting deployment for more than ${days(staleDays)}`, report.staleAwaitingDeployment.map(taskLine)],
    [`Paused on the agent for more than ${days(staleDays)}`, report.stalePausedOnAgent.map(taskLine)],
    ['Untracked sdlc:task issues', report.untracked.map(task => `  #${task.issue} ${task.title}`)],
    ['Pending reconcile', report.pendingReconcile.map(actionLine)],
  ];
  for (const [heading, lines] of attention) {
    if (lines.length > 0) blocks.push(section(heading, lines));
  }
  const { outbox, gaps } = report.queued;
  if (outbox > 0 || gaps > 0) blocks.push(`Queued for sync: ${outbox} write(s), ${gaps} gap(s)`);
  if (report.orphanWorktrees.length > 0) blocks.push(['Orphan worktrees:', ...report.orphanWorktrees.map(orphanLine)].join('\n'));
  return blocks.join('\n\n');
}

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** A length of time as one decimal of days (`3.2d`), or of hours when it is under a day (`7.5h`). */
function span(ms: number): string {
  const hours = Math.round((ms / HOUR_MS) * 10) / 10;
  // 23.96 hours would print as 24.0h: that is a day.
  return ms < DAY_MS && hours < 24 ? `${hours.toFixed(1)}h` : `${(ms / DAY_MS).toFixed(1)}d`;
}

/** `median 3.2d, 85% 6.0d, n=7`, with `, 1 clamped` for durations that ran backwards; `no tasks` without any. */
function durationsLine({ n, medianMs, p85Ms, clamped }: Durations): string {
  if (n === 0 || medianMs === undefined || p85Ms === undefined) return 'no tasks';
  return [`median ${span(medianMs)}`, `85% ${span(p85Ms)}`, `n=${n}`, ...(clamped > 0 ? [`${clamped} clamped`] : [])].join(', ');
}

const taskCount = (count: number): string => `${count} task${count === 1 ? '' : 's'}`;

/** `#6 Pick a design (blocked for 1.0d, waiting on owner)`; the time is `an unknown time` when the state has no open period. */
function blockedLine(task: FlowNumbers['blockedNow'][number]): string {
  const details = [
    `blocked for ${task.sinceMs === undefined ? 'an unknown time' : span(task.sinceMs)}`,
    ...(task.waitingOn === 'none' ? [] : [`waiting on ${task.waitingOn}`]),
  ];
  return `  #${task.issue} ${task.title} (${details.join(', ')})`;
}

/** The longest blocked first, those blocked for an unknown time last, then by issue number. */
function byTimeBlocked(a: FlowNumbers['blockedNow'][number], b: FlowNumbers['blockedNow'][number]): number {
  if (a.sinceMs === b.sinceMs) return a.issue - b.issue;
  if (a.sinceMs === undefined) return 1;
  if (b.sinceMs === undefined) return -1;
  return b.sinceMs - a.sinceMs || a.issue - b.issue;
}

/**
 * Plain-text flow numbers: the window, lead time, cycle time and the wait for a deploy (median, 85th percentile
 * and how many tasks), throughput per ISO week, the tasks blocked now, the time blocked of the tasks done in the
 * window (a time that is not known is said to be unknown, never counted as 0) and the cancelled tasks, then a
 * note for each count of Done times that are not exact.
 */
export function describeFlow({ flow }: { flow: FlowNumbers }): string {
  const { blockedNow, blockedTime } = flow;
  const timeBlocked =
    blockedTime.tasks === 0
      ? blockedTime.unknown === 0
        ? 'no tasks'
        : `unknown for ${blockedTime.unknown}`
      : `${span(blockedTime.totalMs)} over ${taskCount(blockedTime.tasks)}${blockedTime.unknown > 0 ? `, unknown for ${blockedTime.unknown}` : ''}`;

  const blocks = [
    `Flow, last ${days(flow.days)} (${flow.from.slice(0, 10)} to ${flow.to.slice(0, 10)})`,
    [
      `Lead time:       ${durationsLine(flow.leadTime)}`,
      `Cycle time:      ${durationsLine(flow.cycleTime)}`,
      `Wait for deploy: ${durationsLine(flow.deployWait)}`,
    ].join('\n'),
    [`Throughput: ${flow.throughput.averagePerWeek.toFixed(1)} per week`, ...flow.throughput.weeks.map(({ week, done }) => `  ${week}: ${done}`)].join('\n'),
    blockedNow.length === 0 ? 'Blocked now: none' : ['Blocked now:', ...[...blockedNow].sort(byTimeBlocked).map(blockedLine)].join('\n'),
    [`Time blocked: ${timeBlocked}`, `Cancelled: ${flow.cancelled}`].join('\n'),
  ];
  const notes = [
    ...(flow.doneFromClosedAt > 0 ? [`Note: Done time taken from the issue's close time for ${flow.doneFromClosedAt} of the tasks above.`] : []),
    ...(flow.unknownDone > 0
      ? [`Note: ${flow.unknownDone} done ${flow.unknownDone === 1 ? 'task has' : 'tasks have'} no readable done time and ${flow.unknownDone === 1 ? 'is' : 'are'} not counted.`]
      : []),
  ];
  if (notes.length > 0) blocks.push(notes.join('\n'));
  return blocks.join('\n\n');
}

interface StatusOptions {
  staleDays: string;
  all?: boolean;
  flow?: boolean;
  days?: string;
  json?: boolean;
}

/** Registers `sdlc status [--stale-days 7] [--all] [--json]` and `sdlc status --flow [--days 30] [--json]`. */
export function registerStatusCommand(program: Command, makeContext: ContextFactory): void {
  program
    .command('status')
    .description('Show tasks by status, what waits on the owner, what is stale and what reconcile would change')
    .option(
      '--stale-days <days>',
      'flag tasks awaiting deployment or paused on the agent for longer than this many days',
      DEFAULT_STALE_DAYS,
    )
    .option('--all', 'also read tasks closed longer ago than reconcile.closed_lookback_days')
    .option('--flow', 'show flow numbers (lead time, cycle time, wait for deploy, throughput, blocked work) instead of the status')
    .option('--days <days>', `with --flow, the number of days to look back, from 1 to ${MAX_FLOW_DAYS} (default ${DEFAULT_FLOW_DAYS})`)
    .option('--json', 'print machine-readable JSON')
    .action(async (options: StatusOptions, command: Command) => {
      if (options.flow === true) {
        let flowDays = DEFAULT_FLOW_DAYS;
        await runCommand(
          // A refused option is reported before the config is read or anything is asked of GitHub.
          () => {
            // `--stale-days` has a default, so only a value that was typed counts as combined.
            if (options.all === true || command.getOptionValueSource('staleDays') === 'cli') {
              throw new Error('--flow cannot be combined with --all or --stale-days');
            }
            if (options.days !== undefined) flowDays = parseFlowDays(options.days);
            return makeContext();
          },
          options,
          ctx => flowReport(ctx, { days: flowDays }),
          describeFlow,
        );
        return;
      }

      let staleDays = 0;
      await runCommand(
        // A bad --stale-days is reported before the config is read or anything is asked of GitHub.
        () => {
          if (options.days !== undefined) throw new Error('--days needs --flow');
          staleDays = parseStaleDays(options.staleDays);
          return makeContext();
        },
        options,
        ctx =>
          statusReport(ctx, {
            staleDays,
            all: options.all === true,
            // The main checkout's worktrees, listed by a git run there; a context without a root has none to list.
            ...(ctx.repoRoot === undefined ? {} : { git: createGitRunner(ctx.repoRoot, { timeoutMs: GIT_TIMEOUT_MS }) }),
          }),
        report => describeStatus(report, staleDays),
      );
    });
}
