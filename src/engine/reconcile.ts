import { isDeepStrictEqual } from 'node:util';
import type { CommandContext } from '../commands/context.js';
import { expectedOf, fetchTask, trackerStep } from '../commands/context.js';
import { targetByName, typeRegistry, type Config } from '../config/schema.js';
import {
  approvalEvent,
  ApprovalRefusedError,
  assertApprovalFits,
  finalMergeTime,
  normalizeCommentUrl,
  parseApprovalCommands,
  PR_BODY_EDITED_MESSAGE,
  prBodyEditedAfter,
  recordedRefs,
  validateCommentApproval,
  type ApprovalCommand,
} from '../core/approvals.js';
import { groupBoardFields, groupProgress, memberOf } from '../core/groups.js';
import { parsePrBody } from '../core/prBody.js';
import { cancelReasonOf, projectTask, STATUS_LABELS, type BoardFields } from '../core/projection.js';
import { RELEASE_MILESTONE } from '../core/release.js';
import { applyEvent, TransitionError } from '../core/stateMachine.js';
import {
  CANCEL_REPORT_HEADING,
  DELIVERY_REPORT_HEADING,
  renderCancelReport,
  renderDeliveryReport,
} from '../core/summary.js';
import { shortSha } from '../core/text.js';
import { trustedLogins } from '../core/trust.js';
import type { Approval, TaskEvent, TaskState, TaskTypeDef } from '../core/types.js';
import {
  BACKLOG_LABEL,
  backlogLabelIn,
  NoStateCommentError,
  type IssueComment,
  type IssueInfo,
  type MilestoneInfo,
  type PrInfo,
  type ScanOptions,
  type TaskScan,
  type TrackedTask,
  type Tracker,
} from '../tracker/types.js';
import { DEPLOYMENT_LOOKBACK, firstContaining, mergeShasOf, satisfiedTargets } from './deployments.js';

export interface ReconcileAction {
  /** The task issue; 0 for a failure that concerns no single task (listing the tasks). */
  issue: number;
  kind:
    | 'pr_merged'
    /** A gap recorded on the task by the run itself: `merge-head-changed`, a PR merged at a head other than the one `sdlc merge` checked; the detail is `PR #<n>: <rule>`. */
    | 'gap_recorded'
    | 'targets_deployed'
    | 'approval'
    | 'ignored_approval'
    | 'issue_reopened'
    | 'issue_closed'
    | 'fields_synced'
    /** `sdlc:partial` added to or removed from a PR so that it matches its body's `Scope:`; the detail is `PR #<n>: +sdlc:partial` or `-sdlc:partial`. */
    | 'pr_label'
    /** `sdlc:backlog` added to or removed from a task's issue so that it matches the task state; the detail is `+sdlc:backlog` or `-sdlc:backlog`. */
    | 'task_label'
    | 'delivery_report'
    | 'cancel_report'
    /** A feature group's issue closed: every member is done or cancelled, and at least one is done. `issue` is the group. */
    | 'group_closed'
    /** A closed feature group reopened, and commented on, because a member is not done. `issue` is the group. */
    | 'group_reopened'
    /** The group's progress changed in this run; the detail is `<before> -> <after>`, as the board Status names them. `issue` is the group. */
    | 'group_status'
    /** A release milestone closed: it is open, titled `v<x.y.z>`, and every issue in it is closed. `issue` is 0, as it concerns no single task; the title is in the detail. */
    | 'milestone_closed'
    | 'skipped_unknown_type'
    /** An `sdlc:task` issue without readable state: left alone, not an error (`sdlc task new --issue` adopts it). */
    | 'untracked'
    | 'error';
  detail: string;
}

export interface ReconcileOptions {
  /** Read everything and report the actions it would take, writing nothing. */
  dryRun?: boolean;
  /** `deployments`: only tasks awaiting deployment, only the deployment check and the projection. */
  only?: 'deployments' | 'all';
  /** Only this task; an error when it is not tracked. */
  issue?: number;
  /**
   * Scan every `sdlc:task` issue, however long ago it was closed, instead of the open ones and
   * those closed within `reconcile.closedLookbackDays`. Does not apply to a given `scan`.
   */
  all?: boolean;
  /** A scan of the task issues already made by the caller, used instead of scanning again. */
  scan?: TaskScan;
}

export interface ReconcileResult {
  actions: ReconcileAction[];
  /** How many of `actions` are `error`. */
  errors: number;
}

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The scan of a reconcile or status run that is not `--all`: the open `sdlc:task` issues and those
 * closed within `cfg.reconcile.closedLookbackDays` of `now`, i.e. updated on or after that date
 * (UTC; 30 days before 2026-11-27 is 2026-10-28). `--all` scans with `{}`: everything.
 */
export function lookbackScan(cfg: Config, now: string): ScanOptions {
  const since = new Date(Date.parse(now) - cfg.reconcile.closedLookbackDays * DAY_MS);
  return { closedSince: since.toISOString().slice(0, 10) };
}

/** Milliseconds of `iso`; a missing or unparseable time sorts last. */
const timeOf = (iso: string | undefined): number => {
  const ms = Date.parse(iso ?? '');
  return Number.isNaN(ms) ? Infinity : ms;
};
/** Oldest first, missing times last; never NaN, so the sort is well defined. */
const byTime = (a: string | undefined, b: string | undefined): number => {
  const [x, y] = [timeOf(a), timeOf(b)];
  return x === y ? 0 : x < y ? -1 : 1;
};
/** `at`, unless the stored `updatedAt` is later: an event time from GitHub never moves it back. */
const laterOf = (stored: string, at: string): string => (byTime(stored, at) > 0 ? stored : at);

/**
 * Wraps `inner` for one run: the task scan, deployments, releases, ancestry, the login, the feature groups and
 * their sub-issues are read at most once per argument set (a failed read is retried by the next caller).
 * In a dry run every write rejects, so a write that slipped through cannot reach the tracker. Exported for
 * the tests of that refusal; the engine is its only user.
 */
export function runTracker(inner: Tracker, dryRun: boolean): Tracker {
  const cache = new Map<string, Promise<unknown>>();
  const once = <T>(key: string, read: () => Promise<T>): Promise<T> => {
    const hit = cache.get(key) as Promise<T> | undefined;
    if (hit) return hit;
    const fresh = read();
    cache.set(key, fresh);
    fresh.catch(() => cache.delete(key));
    return fresh;
  };
  const write =
    <A extends unknown[], R>(name: string, call: (...args: A) => Promise<R>) =>
    (...args: A): Promise<R> =>
      dryRun ? Promise.reject(new Error(`${name} is not allowed in a dry run`)) : call(...args);

  return {
    authenticatedLogin: () => once('login', () => inner.authenticatedLogin()),
    listSuccessfulDeployments: (environment, limit) =>
      once(`deployments:${environment}:${limit}`, () => inner.listSuccessfulDeployments(environment, limit)),
    listReleases: limit => once(`releases:${limit}`, () => inner.listReleases(limit)),
    isAncestor: (ancestor, descendant) =>
      once(`ancestor:${ancestor}>${descendant}`, () => inner.isAncestor(ancestor, descendant)),
    scanTasks: opts =>
      once(`scan:${opts?.closedSince ?? 'all'}${opts?.skipBacklog ? ':skipBacklog' : ''}`, () => inner.scanTasks(opts)),
    listTrackedTasks: () => once('scan:all', () => inner.scanTasks()).then(scan => scan.tracked),
    listUntracked: () => once('scan:all', () => inner.scanTasks()).then(scan => scan.untracked),
    getTask: issue => inner.getTask(issue),
    getIssue: issue => inner.getIssue(issue),
    listSubIssues: group => once(`subIssues:${group}`, () => inner.listSubIssues(group)),
    getParent: issue => inner.getParent(issue),
    listGroups: () => once('groups', () => inner.listGroups()),
    // Not cached: a release run writes milestones and release PRs and reads them back.
    listMilestones: state => inner.listMilestones(state),
    listOpenPrsByHeadPrefix: prefix => inner.listOpenPrsByHeadPrefix(prefix),
    listComments: (issue, sinceIso) => inner.listComments(issue, sinceIso),
    listTaskPrs: issue => inner.listTaskPrs(issue),
    getPr: pr => inner.getPr(pr),
    isOnDefaultBranch: sha => inner.isOnDefaultBranch(sha),
    listPrFiles: pr => inner.listPrFiles(pr),
    getMergeSettings: () => inner.getMergeSettings(),
    readDefaultBranchFile: path => inner.readDefaultBranchFile(path),
    createIssue: write('createIssue', (title, body, labels) => inner.createIssue(title, body, labels)),
    addToBoard: write('addToBoard', issue => inner.addToBoard(issue)),
    writeState: write('writeState', (issue, state, expected) => inner.writeState(issue, state, expected)),
    postComment: write('postComment', (issue, body) => inner.postComment(issue, body)),
    setIssueOpen: write('setIssueOpen', (issue, open, reason) => inner.setIssueOpen(issue, open, reason)),
    setLabels: write('setLabels', (issue, add, remove) => inner.setLabels(issue, add, remove)),
    addSubIssue: write('addSubIssue', (group, issue) => inner.addSubIssue(group, issue)),
    removeSubIssue: write('removeSubIssue', (group, issue) => inner.removeSubIssue(group, issue)),
    createMilestone: write('createMilestone', title => inner.createMilestone(title)),
    updateMilestone: write('updateMilestone', (number, patch) => inner.updateMilestone(number, patch)),
    setMilestone: write('setMilestone', (issue, milestone) => inner.setMilestone(issue, milestone)),
    createPr: write('createPr', input => inner.createPr(input)),
    updatePr: write('updatePr', (number, patch) => inner.updatePr(number, patch)),
    syncFields: write('syncFields', (issue, fields) => inner.syncFields(issue, fields)),
    enableAutoMerge: write('enableAutoMerge', (pr, input) => inner.enableAutoMerge(pr, input)),
    createDeployment: write('createDeployment', input => inner.createDeployment(input)),
  };
}

/**
 * Brings the tracked tasks in line with what happened on GitHub, then the board and the issues in
 * line with the tasks. Per task, in order:
 * 1. a task whose type is not enabled is reported `skipped_unknown_type` and left alone;
 * 2. each PR merged into the default branch and not yet recorded with its merge commit becomes
 *    `pr_merged`, with the scope and (for a type that deploys) the targets from its body. An
 *    unrecognised `Scope:` value, an unknown target, or a final merge of a deploy task that still
 *    has no targets is an `error` and the merge is not recorded, so it is picked up once fixed.
 *    A PR that `sdlc merge` turned auto-merge on for, merged at a head other than the one it checked,
 *    first gets the `merge-head-changed` gap on the task (`gap_recorded`, detail `PR #<n>: merge-head-changed`);
 *    a partial PR so merged puts the task back to waiting on the agent;
 * 3. owner commands in comments on the issue and its PRs, oldest first, become `stage_approved`
 *    (for the phase the task is paused in, waiting on the owner), `accepted`, `confirmed_ran` or
 *    `cancelled`, checked by `validateCommentApproval` like `sdlc approve`. A comment already
 *    recorded as an approval is skipped silently; any other command that does not count (including
 *    one that names another task or a number that cannot be read, and one on a PR that links more
 *    than this task) is an `ignored_approval` saying why;
 * 3b. each PR linking the task gets the `sdlc:partial` label when its body says `Scope: partial`
 *    and loses it otherwise (`pr_label`; a PR that links several tasks is labelled once); a
 *    failed label write is an `error` and the other steps still run;
 * 3c. (in a full run, after the events and the report, before the state is written) the task's issue
 *    gets the `sdlc:backlog` label while the task is in Backlog and loses it otherwise
 *    (`task_label`, detail `+sdlc:backlog` or `-sdlc:backlog`; the task state is the truth, the
 *    label only lets a scan skip Backlog issues). A task in Backlog is otherwise treated like any
 *    open task. A failed label write is an `error` and the other steps still run;
 * 4. a task awaiting deployment gets `targets_deployed` for the targets deployment evidence
 *    satisfies. When a cancellation or the deployments end the task in this run, the cancel or
 *    delivery report is posted before the state is written, unless a trusted author (tracker
 *    login, owner, Actions bot) already posted one since the last reopen; a failed post writes
 *    nothing;
 * 5. the state is written when it changed, the board fields are synced (the tracker skips
 *    unchanged fields) and the issue is opened or closed, with the right reason, to match the
 *    projection. A done task that did not change and whose issue is closed with the right reason
 *    is left alone.
 * Done tasks get no events in steps 2-4. Events are timed with GitHub's clock: the merge time, the
 * comment time, the newest satisfying deployment or release.
 *
 * 6. Only with `flow`, in a full run (no `issue`, `only` not `deployments`), after all tasks: each feature
 *    group, an issue labelled `sdlc:group`, is judged by the states its member tasks have after this run
 *    (the states that would be written, in a dry run). Groups and their sub-issues are read once. An open
 *    group whose members are all done or cancelled, at least one done, is closed (`group_closed`). A closed
 *    group with a member that is not done is reopened, then commented on with the members that are not done
 *    (`group_reopened`; a reopen that fails posts no comment, and a comment that fails after the reopen is an
 *    `error` and is not retried, as the group is open); a group with no member, or only cancelled ones, is not done and not reopened. The
 *    Status of an open group on the board follows its progress (In progress, Awaiting deployment, Done);
 *    `group_status` is reported when this run changed the progress, and a board that is merely behind is
 *    repaired without a report, as for tasks. A closed group that stays closed is not touched. A sub-issue
 *    that is not a task takes no part. A group whose members cannot all be read is an `error` and is
 *    neither closed nor reopened; the other groups still run.
 *
 * 7. Only with the `release` block, in a full run (no `issue`, `only` not `deployments`), after the tasks and
 *    the groups: each open milestone titled `v<x.y.z>` whose issues are all closed is closed
 *    (`milestone_closed`, with `issue` 0 and the title in the detail). "All closed" is GitHub's own count
 *    for the milestone, read once here, after the task and group passes, so an issue this run closed counts:
 *    no open issue and at least one closed one; an empty milestone, and one with any other title, is left
 *    alone. A dry run reads the same counts and closes nothing, so it does not count an issue it would only
 *    close itself: the run that follows reports that milestone. A failure to list the milestones is one
 *    `error` for the run (`issue` 0); a failure to close one is an `error` that names it, and the other
 *    milestones still run. A config without `release` makes no call for any of this.
 *
 * `fields_synced` is reported when the projected fields of the new state differ from those of the
 * stored state, dry run or not; a sync that repairs drift on the board alone is not reported.
 *
 * A failure on one task is recorded as an `error` action and the other tasks still run; a failed
 * read or write stops that task's remaining steps, except that failed field and issue syncs are
 * independent of each other. `errors` counts the `error` actions. In a full run (no `issue`, `only`
 * not `deployments`) each `sdlc:task` issue without readable state is reported `untracked`, which
 * is not an error: reconcile leaves it alone.
 */
export async function reconcile(ctx: CommandContext, opts: ReconcileOptions = {}): Promise<ReconcileResult> {
  const dryRun = opts.dryRun ?? false;
  const only = opts.only ?? 'all';
  const run: CommandContext = { ...ctx, tracker: runTracker(ctx.tracker, dryRun) };
  const types = typeRegistry(ctx.cfg);
  const actions: ReconcileAction[] = [];

  // PRs already labelled (or reported) in this run: one PR can link several tasks.
  const labelled = new Set<number>();
  // The state each task has after its run (the stored one when its run failed), for the groups.
  const states = new Map<number, TaskState>();
  const tasks = await loadTasks(run, opts, only, actions);
  for (const task of tasks) {
    if (only === 'deployments' && task.state.status !== 'awaiting_deployment') continue;
    try {
      states.set(task.issue, await reconcileTask(run, task, { dryRun, only, types, labelled }, actions));
    } catch (error) {
      actions.push({ issue: task.issue, kind: 'error', detail: reasonOf(error) });
    }
  }
  if (only === 'all' && opts.issue === undefined && ctx.cfg.flow !== undefined) {
    await reconcileGroups(run, tasks, states, dryRun, actions);
  }
  if (only === 'all' && opts.issue === undefined && ctx.cfg.release !== undefined) {
    await reconcileMilestones(run, dryRun, actions);
  }
  return { actions, errors: actions.filter(action => action.kind === 'error').length };
}

async function loadTasks(
  ctx: CommandContext,
  opts: ReconcileOptions,
  only: 'deployments' | 'all',
  actions: ReconcileAction[],
): Promise<TrackedTask[]> {
  if (opts.issue !== undefined) {
    try {
      return [await fetchTask(ctx, opts.issue)];
    } catch (error) {
      actions.push({ issue: opts.issue, kind: 'error', detail: reasonOf(error) });
      return [];
    }
  }

  let scan: TaskScan;
  try {
    scan =
      opts.scan ??
      (await trackerStep('scanTasks', undefined, () =>
        ctx.tracker.scanTasks(opts.all ? {} : lookbackScan(ctx.cfg, ctx.now())),
      ));
  } catch (error) {
    actions.push({ issue: 0, kind: 'error', detail: reasonOf(error) });
    return [];
  }
  if (only === 'all') {
    for (const issue of scan.untracked) {
      actions.push({ issue: issue.issue, kind: 'untracked', detail: `untracked sdlc:task issue: ${issue.reason}` });
    }
  }
  return scan.tracked;
}

/** One task's run: `state` is the working copy that events are applied to. */
interface TaskRun {
  ctx: CommandContext;
  task: TrackedTask;
  type: TaskTypeDef;
  state: TaskState;
  dryRun: boolean;
  /** Numbers of the PRs whose `sdlc:partial` label this reconcile run has dealt with, shared by all tasks. */
  labelled: Set<number>;
  push: (kind: ReconcileAction['kind'], detail: string) => void;
}

async function reconcileTask(
  ctx: CommandContext,
  task: TrackedTask,
  opts: {
    dryRun: boolean;
    only: 'deployments' | 'all';
    types: ReadonlyMap<string, TaskTypeDef>;
    labelled: Set<number>;
  },
  actions: ReconcileAction[],
): Promise<TaskState> {
  const { issue } = task;
  const push = (kind: ReconcileAction['kind'], detail: string): void => void actions.push({ issue, kind, detail });
  const type = opts.types.get(task.state.type);
  if (!type) {
    push('skipped_unknown_type', `task type "${task.state.type}" is not enabled`);
    return task.state;
  }

  const t: TaskRun = { ctx, task, type, state: task.state, dryRun: opts.dryRun, labelled: opts.labelled, push };
  if (t.state.status !== 'done' && opts.only === 'all') {
    const prs = await trackerStep('listTaskPrs', issue, () => ctx.tracker.listTaskPrs(issue));
    applyMerges(t, prs);
    await applyApprovals(t, prs);
    await applyPartialLabels(t, prs);
  }
  const deliveredNow = await applyDeployments(t);
  const reportPosted = await postOutcomeReport(t, deliveredNow);
  if (opts.only === 'all') await applyBacklogLabel(t);
  await project(t, reportPosted);
  return t.state;
}

/** Applies `event` at GitHub time `at`; the task's `updatedAt` never moves backwards. */
function applyAt(t: TaskRun, event: TaskEvent, at: string): void {
  const next = applyEvent(t.state, event, t.type, at);
  next.updatedAt = laterOf(t.state.updatedAt, at);
  t.state = next;
}

/** Applies `event`; an invalid transition is an `error` action and leaves the state as it was. */
function applyOrReport(t: TaskRun, event: TaskEvent, at: string): boolean {
  try {
    applyAt(t, event, at);
    return true;
  } catch (error) {
    if (!(error instanceof TransitionError)) throw error;
    t.push('error', `${event.kind}: ${error.message}`);
    return false;
  }
}

/** Whether the task type deploys to targets: its PRs' `Targets:` lines count. */
const usesTargets = (type: TaskTypeDef): boolean => type.endsOn === 'deploy' || type.targetsRequired;

/**
 * A PR that `sdlc merge` turned auto-merge on, merged at another head than the one it checked: code was
 * pushed after the gates. Records the `merge-head-changed` gap before the merge, once per PR: a run that
 * cannot record the merge yet does not report it again. An owner's merge has no `autoMergeHead`: no gap.
 */
function recordHeadChange(t: TaskRun, pr: PrInfo, at: string): void {
  const checked = t.state.prs.find(recorded => recorded.number === pr.number)?.autoMergeHead;
  if (checked === undefined || checked.toLowerCase() === pr.headSha.toLowerCase()) return;
  const text =
    `PR #${pr.number} merged at ${shortSha(pr.headSha)}, but sdlc merge checked ${shortSha(checked)}: ` +
    'code was pushed after the gates';
  if ((t.state.gaps ?? []).some(gap => gap.rule === 'merge-head-changed' && gap.text === text)) return;
  const event: TaskEvent = {
    kind: 'gap_recorded',
    gaps: [{ at, rule: 'merge-head-changed', text, harness: 'cli', blocked: false }],
  };
  if (applyOrReport(t, event, at)) t.push('gap_recorded', `PR #${pr.number}: merge-head-changed`);
}

/**
 * Step 2: merged PRs, in merge order. For a type that deploys to targets, the PR's `Targets:` are
 * added to the task's targets; an unknown target is an `error` and the merge is not recorded. A push
 * after the merge gates is recorded as a gap before the merge (`recordHeadChange`).
 */
function applyMerges(t: TaskRun, prs: readonly PrInfo[]): void {
  const merged = prs
    .filter(pr => pr.merged && pr.mergeSha && pr.baseRef === t.ctx.cfg.github.defaultBranch)
    .sort((a, b) => byTime(a.mergedAt, b.mergedAt) || a.number - b.number);
  for (const pr of merged) {
    if (t.state.status === 'done') return;
    if (t.state.prs.some(recorded => recorded.number === pr.number && recorded.mergeSha)) continue;
    const body = parsePrBody(pr.body);
    if (!body.scopeRecognized) {
      t.push('error', `unrecognised Scope value on PR #${pr.number}`);
      continue;
    }
    let targets: string[] = [];
    if (usesTargets(t.type)) {
      try {
        targets = body.targets.map(name => targetByName(t.ctx.cfg, name).name);
      } catch (error) {
        t.push('error', `PR #${pr.number}: ${reasonOf(error)}`);
        continue;
      }
    }
    const event: TaskEvent = {
      kind: 'pr_merged',
      pr: pr.number,
      scope: body.scope,
      mergeSha: pr.mergeSha as string,
      targets,
    };
    const at = pr.mergedAt ?? t.ctx.now();
    recordHeadChange(t, pr, at);
    if (applyOrReport(t, event, at)) {
      t.push('pr_merged', `PR #${pr.number} merged (${body.scope}) as ${pr.mergeSha}`);
    }
  }
}

function describeApproval(command: ApprovalCommand, approval: Approval, state: TaskState): string {
  const outcome = {
    approve: `stage "${state.phase}" approved`,
    accept: 'result accepted',
    ran: 'run confirmed',
    cancel: `cancelled: ${state.cancelReason ?? ''}`,
  }[command.action];
  const unverified = approval.source === 'unverified' ? ' (unverified: written by an agent login)' : '';
  return `/${command.action} by ${approval.by} (${approval.ref})${unverified}: ${outcome}`;
}

/**
 * Whether a comment made at `commentAt` on `pr` speaks for `issue`: the PR's body links exactly that
 * one issue, and was not edited after the comment (an edit may have re-pointed the PR to this task).
 */
const linksOnly = (pr: PrInfo, issue: number, commentAt: string): boolean => {
  if (prBodyEditedAfter(pr, commentAt)) return false;
  const linked = parsePrBody(pr.body).issues;
  return linked.length === 1 && linked[0] === issue;
};

/**
 * Step 3: owner commands on the issue and its PRs, oldest first. A command on a PR whose body links
 * more than this one task is ignored, and so is one the PR's body was edited after.
 */
async function applyApprovals(t: TaskRun, prs: readonly PrInfo[]): Promise<void> {
  const { ctx, task } = t;
  const comments: IssueComment[] = [];
  /**
   * Comments on a PR that cannot be told to be meant for this task, with why: its body links other
   * tasks too, or was edited after the comment.
   */
  const refusedPr = new Map<IssueComment, string>();
  for (const thread of [task.issue, ...prs.map(pr => pr.number)]) {
    const read = await trackerStep('listComments', task.issue, () => ctx.tracker.listComments(thread));
    const pr = prs.find(candidate => candidate.number === thread);
    if (pr) {
      for (const comment of read) {
        if (linksOnly(pr, task.issue, comment.createdAt)) continue;
        refusedPr.set(
          comment,
          prBodyEditedAfter(pr, comment.createdAt) ? PR_BODY_EDITED_MESSAGE : `PR #${pr.number} links several tasks`,
        );
      }
    }
    comments.push(...read);
  }
  // In observe mode an agent's command is recorded as unverified, so it is checked like an owner's.
  const deciders = ctx.cfg.mode === 'observe' ? [...ctx.cfg.owners, ...ctx.cfg.agents] : ctx.cfg.owners;
  const parsed = parseApprovalCommands(comments, deciders, task.issue);
  const commands = [...parsed, ...parsed.ignored].sort((a, b) => byTime(a.comment.createdAt, b.comment.createdAt));
  const login = () => trackerStep('authenticatedLogin', undefined, () => ctx.tracker.authenticatedLogin());

  for (const command of commands) {
    const { comment, action } = command;
    if (recordedRefs(t.state).has(normalizeCommentUrl(comment.url))) continue;
    const ignore = (why: string): void => t.push('ignored_approval', `/${action} (${comment.url}): ${why}`);
    try {
      // Authorizes `task set-type` only; a recorded one was skipped above.
      if (command.typeId !== undefined) throw new ApprovalRefusedError('type-change approval');
      const refusal = refusedPr.get(comment);
      if (refusal !== undefined) throw new ApprovalRefusedError(refusal);
      const state = t.state;
      if (state.status === 'done') throw new TransitionError('the task is already done');
      const pausedOnOwner = state.status === 'paused' && state.waitingOn === 'owner';
      const reason = command.reason ?? '';
      if (parsed.includes(command)) {
        // Whether the command fits the task at all, before its author, edits or timing are checked.
        if (action === 'approve' && !pausedOnOwner) throw new TransitionError('the task is not paused waiting on the owner');
        assertApprovalFits(state, t.type, action, state.phase, reason);
      }
      const { approval } = await validateCommentApproval({
        comment,
        action,
        issue: task.issue,
        phase: state.phase,
        state,
        cfg: ctx.cfg,
        login,
        finalMergedAt: async () => finalMergeTime(state, prs),
      });
      applyAt(t, approvalEvent(action, state.phase, reason, approval), comment.createdAt);
      t.push('approval', describeApproval(command, approval, t.state));
    } catch (error) {
      if (!(error instanceof ApprovalRefusedError || error instanceof TransitionError)) throw error;
      ignore(error.message);
    }
  }
}

/** The label a PR carries while its body says `Scope: partial` (spec section 8). */
const PARTIAL_LABEL = 'sdlc:partial';

/**
 * Step 3b: mirrors each PR's `Scope:` to the `sdlc:partial` label: added to a PR whose body says
 * `Scope: partial`, removed from any other (a missing or unrecognised scope counts as final, as
 * `parsePrBody` has it). The label is found without regard to case, as GitHub compares names, and
 * removed by the name the PR has. A PR in the right state costs no write. A failed write is an
 * `error` for that PR alone; the next run tries again.
 */
async function applyPartialLabels(t: TaskRun, prs: readonly PrInfo[]): Promise<void> {
  const { ctx } = t;
  for (const pr of prs) {
    if (t.labelled.has(pr.number)) continue;
    const present = pr.labels.find(label => label.toLowerCase() === PARTIAL_LABEL);
    const wanted = parsePrBody(pr.body).scope === 'partial';
    if (wanted === (present !== undefined)) continue;
    t.labelled.add(pr.number);
    try {
      if (!t.dryRun) {
        await trackerStep('setLabels', pr.number, () =>
          ctx.tracker.setLabels(pr.number, wanted ? [PARTIAL_LABEL] : [], wanted ? [] : [present ?? PARTIAL_LABEL]),
        );
      }
      t.push('pr_label', `PR #${pr.number}: ${wanted ? '+' : '-'}${PARTIAL_LABEL}`);
    } catch (error) {
      t.push('error', `PR #${pr.number}: ${reasonOf(error)}`);
    }
  }
}

/**
 * Step 3c: mirrors the task state to the `sdlc:backlog` label of its issue: added while the task is
 * in Backlog (by the events of this run, if any), removed otherwise, whatever the status (a done task
 * is repaired too). The label is found without regard to case and removed by the name the issue has.
 * An issue in the right state costs no write. A failed write is an `error` for the task alone; the
 * next run tries again.
 */
async function applyBacklogLabel(t: TaskRun): Promise<void> {
  const { ctx, task } = t;
  const present = backlogLabelIn(task.labels);
  const wanted = t.state.status === 'backlog';
  if (wanted === (present !== undefined)) return;
  try {
    if (!t.dryRun) {
      await trackerStep('setLabels', task.issue, () =>
        ctx.tracker.setLabels(task.issue, wanted ? [BACKLOG_LABEL] : [], wanted ? [] : [present ?? BACKLOG_LABEL]),
      );
    }
    t.push('task_label', `${wanted ? '+' : '-'}${BACKLOG_LABEL}`);
  } catch (error) {
    t.push('error', reasonOf(error));
  }
}

/**
 * When the evidence for `targets` was created: per target, the newest deployment (or release)
 * that contains every merge commit, matched the same way `satisfiedTargets` found it (several
 * deployments may share one link), read from the run's cached lists; the newest of those, or
 * `undefined` when none is found.
 */
async function evidenceTime(t: TaskRun, targets: string[]): Promise<string | undefined> {
  const { tracker } = t.ctx;
  const shas = mergeShasOf(t.state);
  const times: string[] = [];
  for (const name of targets) {
    const target = targetByName(t.ctx.cfg, name);
    const deployments = await trackerStep('listSuccessfulDeployments', t.task.issue, () =>
      tracker.listSuccessfulDeployments(target.environment, DEPLOYMENT_LOOKBACK),
    );
    const deployment = await trackerStep('isAncestor', t.task.issue, () => firstContaining(tracker, shas, deployments));
    if (deployment) {
      times.push(deployment.createdAt);
    } else if (target.deploy.via === 'release') {
      const releases = await trackerStep('listReleases', t.task.issue, () => tracker.listReleases(DEPLOYMENT_LOOKBACK));
      const release = await trackerStep('isAncestor', t.task.issue, () => firstContaining(tracker, shas, releases));
      if (release) times.push(release.publishedAt);
    }
  }
  return times.sort(byTime).at(-1);
}

/** Step 4: deployment evidence. Returns whether the deployments completed the task in this run. */
async function applyDeployments(t: TaskRun): Promise<boolean> {
  const { ctx, task } = t;
  if (t.state.status !== 'awaiting_deployment') return false;
  if (t.state.pendingTargets.length === 0) {
    t.push('error', 'no targets declared');
    return false;
  }
  const state = t.state;
  const found = await trackerStep('satisfiedTargets', task.issue, () => satisfiedTargets(ctx.tracker, ctx.cfg, state));
  if (found.targets.length === 0) return false;

  const at = (await evidenceTime(t, found.targets)) ?? ctx.now();
  const event: TaskEvent = { kind: 'targets_deployed', targets: found.targets, deploymentUrls: found.urls };
  if (!applyOrReport(t, event, at)) return false;
  t.push('targets_deployed', `${found.targets.join(', ')} deployed (${found.urls.join(', ')})`);
  // `applyOrReport` replaced `t.state`, so the narrowing from the check above no longer holds.
  return (t.state as TaskState).status === 'done';
}

/**
 * Whether a report starting with `heading` is already on the issue since the last reopen. Only
 * comments by trusted authors count (the tracker login, an owner, an agent, the Actions bot, any
 * letter case), so a forged heading from anyone else cannot suppress the real report.
 */
async function reportExists(t: TaskRun, heading: string): Promise<boolean> {
  const { ctx, task } = t;
  const login = await trackerStep('authenticatedLogin', undefined, () => ctx.tracker.authenticatedLogin());
  const trusted = trustedLogins(ctx.cfg, login);
  const since = task.state.reopenedAt;
  const comments = await trackerStep('listComments', task.issue, () => ctx.tracker.listComments(task.issue, since));
  return comments.some(
    comment => trusted.has(comment.author.toLowerCase()) && comment.body.trimStart().startsWith(heading),
  );
}

/**
 * Posts the report for an outcome reached in this run, before the state is written: the cancel
 * report for a cancellation, the delivery report when deployments completed the task. A report
 * already posted (by an earlier run whose state write failed) is not posted again. A failed post
 * rejects, so nothing is written. Returns whether a report was posted.
 */
async function postOutcomeReport(t: TaskRun, deliveredNow: boolean): Promise<boolean> {
  const { ctx, task } = t;
  if (task.state.status === 'done' || t.state.status !== 'done') return false;
  const cancelled = t.state.outcome === 'cancelled';
  if (!cancelled && !deliveredNow) return false;

  const heading = cancelled ? CANCEL_REPORT_HEADING : DELIVERY_REPORT_HEADING;
  if (await reportExists(t, heading)) return false;
  const report = cancelled ? renderCancelReport(t.state) : renderDeliveryReport(t.state);
  if (!t.dryRun) {
    await trackerStep('postComment', task.issue, () => ctx.tracker.postComment(task.issue, report), 'the state was not changed');
  }
  const posted = (what: string): string => (t.dryRun ? `would post ${what}` : `${what} posted`);
  if (cancelled) t.push('cancel_report', `${posted('cancel report')} (${cancelReasonOf(t.state)})`);
  else t.push('delivery_report', `${posted('delivery report')} (${(t.state.deliveredBy ?? []).join(', ')})`);
  return true;
}

const changedFields = (before: BoardFields, after: BoardFields): string[] =>
  (Object.keys(after) as (keyof BoardFields)[]).filter(key => before[key] !== after[key]);

/**
 * Step 5: write the state if it changed, sync the board fields, open or close the issue (or correct
 * the reason it was closed with). A done task that did not change, whose issue is closed with the
 * right reason, has nothing to converge and is left alone.
 */
async function project(t: TaskRun, reportPosted: boolean): Promise<void> {
  const { ctx, task, state, dryRun } = t;
  const { issue } = task;
  const unchanged = isDeepStrictEqual(task.state, state);
  const projection = projectTask(state, t.type);
  const closedRight = !task.issueOpen && task.closeReason === projection.closeReason;
  if (unchanged && state.status === 'done' && !projection.issueOpen && closedRight) return;

  if (!unchanged && !dryRun) {
    const hint = reportPosted ? 'the report was posted; the state was not changed' : 'the state was not changed';
    await trackerStep('writeState', issue, () => ctx.tracker.writeState(issue, state, expectedOf(task)), hint);
  }

  const previous = projectTask(task.state, t.type);
  try {
    if (!dryRun) await trackerStep('syncFields', issue, () => ctx.tracker.syncFields(issue, projection.fields));
    const changed = changedFields(previous.fields, projection.fields);
    if (changed.length > 0) t.push('fields_synced', changed.join(', '));
  } catch (error) {
    t.push('error', reasonOf(error));
  }

  const reasonOnly = !projection.issueOpen && !task.issueOpen;
  if (projection.issueOpen ? task.issueOpen : closedRight) return;
  try {
    if (!dryRun) {
      await trackerStep('setIssueOpen', issue, () =>
        ctx.tracker.setIssueOpen(issue, projection.issueOpen, projection.closeReason),
      );
    }
    if (projection.issueOpen) t.push('issue_reopened', 'issue reopened: the task is not done');
    else if (reasonOnly) t.push('issue_closed', `close reason corrected to ${projection.closeReason}`);
    else t.push('issue_closed', `issue closed as ${projection.closeReason}`);
  } catch (error) {
    t.push('error', reasonOf(error));
  }
}

/**
 * The member tasks among `numbers`, the sub-issues of a feature group, in that order. A task the
 * caller already holds in `known` is not read again; any other is read with `getTask`, so that a
 * member closed before the lookback still counts. A sub-issue without a state comment is no task and
 * is left out. A member that cannot be read rejects: a group is never judged on part of its members.
 */
export async function memberTasks(
  tracker: Tracker,
  numbers: readonly number[],
  known: ReadonlyMap<number, TrackedTask>,
): Promise<TrackedTask[]> {
  const members: TrackedTask[] = [];
  for (const issue of numbers) {
    const scanned = known.get(issue);
    if (scanned !== undefined) {
      members.push(scanned);
      continue;
    }
    const read = await trackerStep('getTask', issue, async () => {
      try {
        return await tracker.getTask(issue);
      } catch (error) {
        if (error instanceof NoStateCommentError) return undefined;
        throw error;
      }
    });
    if (read !== undefined) members.push(read);
  }
  return members;
}

/** `#12, #14` */
const issueList = (issues: readonly number[]): string => issues.map(issue => `#${issue}`).join(', ');

/** The comment that says why `sdlc reconcile` reopened a group. */
const reopenComment = (notDone: readonly number[]): string =>
  `Reopened by \`sdlc reconcile\`: a feature group stays open until every member is done or cancelled. Not done yet: ${issueList(notDone)}.`;

/**
 * Step 6: the feature groups, each judged on its own; `states` holds the state every task has after this
 * run. A failure on one group is an `error` for it and the other groups still run; a failure to list the
 * groups is one `error` for the run.
 */
async function reconcileGroups(
  ctx: CommandContext,
  tasks: readonly TrackedTask[],
  states: ReadonlyMap<number, TaskState>,
  dryRun: boolean,
  actions: ReconcileAction[],
): Promise<void> {
  let groups: IssueInfo[];
  try {
    groups = await trackerStep('listGroups', undefined, () => ctx.tracker.listGroups());
  } catch (error) {
    actions.push({ issue: 0, kind: 'error', detail: reasonOf(error) });
    return;
  }
  const scanned = new Map(tasks.map(task => [task.issue, task]));
  for (const group of groups) {
    try {
      await reconcileGroup(ctx, group, { scanned, states, dryRun }, actions);
    } catch (error) {
      actions.push({ issue: group.number, kind: 'error', detail: reasonOf(error) });
    }
  }
}

async function reconcileGroup(
  ctx: CommandContext,
  group: IssueInfo,
  run: { scanned: ReadonlyMap<number, TrackedTask>; states: ReadonlyMap<number, TaskState>; dryRun: boolean },
  actions: ReconcileAction[],
): Promise<void> {
  const { dryRun } = run;
  const number = group.number;
  const push = (kind: ReconcileAction['kind'], detail: string): void => void actions.push({ issue: number, kind, detail });
  /** The state a member task has after this run. */
  const after = (task: TrackedTask): TaskState => run.states.get(task.issue) ?? task.state;

  const numbers = await trackerStep('listSubIssues', number, () => ctx.tracker.listSubIssues(number));
  if (!group.open) {
    // A member that is not done has an open issue, and every open issue is in the scan: a closed group needs no member read beyond it.
    const open = numbers.some(issue => {
      const task = run.scanned.get(issue);
      return task !== undefined && after(task).status !== 'done';
    });
    if (!open) return;
  }

  const members = await memberTasks(ctx.tracker, numbers, run.scanned);
  const before = groupProgress(members.map(task => memberOf(task.issue, task.state)));
  const progress = groupProgress(members.map(task => memberOf(task.issue, after(task))));
  const notDone = members.filter(task => after(task).status !== 'done').map(task => task.issue);
  const closing = group.open && progress === 'done';
  const reopening = !group.open && notDone.length > 0;
  if (!group.open && !reopening) return;

  try {
    if (!dryRun) {
      await trackerStep('syncFields', number, () => ctx.tracker.syncFields(number, groupBoardFields(progress)));
    }
    if (before !== progress) push('group_status', `${STATUS_LABELS[before]} -> ${STATUS_LABELS[progress]}`);
  } catch (error) {
    push('error', reasonOf(error));
  }

  try {
    if (closing) {
      if (!dryRun) await trackerStep('setIssueOpen', number, () => ctx.tracker.setIssueOpen(number, false, 'completed'));
      push('group_closed', 'group closed: every member is done or cancelled');
    } else if (reopening) {
      // Reopen first: a reopen that keeps failing (a token that can comment but not reopen) must not post a comment on every run.
      if (!dryRun) await trackerStep('setIssueOpen', number, () => ctx.tracker.setIssueOpen(number, true), 'the group was not reopened');
      push('group_reopened', `group reopened: not done: ${issueList(notDone)}`);
      if (!dryRun) {
        // The group is open now, so a later run does not reach this branch again: a comment that fails here is not retried.
        await trackerStep('postComment', number, () => ctx.tracker.postComment(number, reopenComment(notDone)), 'the group was reopened without a comment');
      }
    }
  } catch (error) {
    push('error', reasonOf(error));
  }
}

/**
 * Step 7: the open release milestones. A milestone is closed when GitHub counts no open issue in it and at
 * least one closed one; the counts are read once, here, after the task and group passes, so the issues this
 * run closed are in them. A failure on one milestone is an `error` that names it, and the others still run.
 */
async function reconcileMilestones(ctx: CommandContext, dryRun: boolean, actions: ReconcileAction[]): Promise<void> {
  let milestones: MilestoneInfo[];
  try {
    milestones = await trackerStep('listMilestones', undefined, () => ctx.tracker.listMilestones('open'));
  } catch (error) {
    actions.push({ issue: 0, kind: 'error', detail: reasonOf(error) });
    return;
  }
  for (const milestone of milestones) {
    if (!RELEASE_MILESTONE.test(milestone.title) || milestone.openIssues > 0 || milestone.closedIssues === 0) continue;
    try {
      if (!dryRun) {
        await trackerStep('updateMilestone', undefined, () => ctx.tracker.updateMilestone(milestone.number, { state: 'closed' }));
      }
      actions.push({ issue: 0, kind: 'milestone_closed', detail: `milestone ${milestone.title} closed: its issues are all closed` });
    } catch (error) {
      actions.push({ issue: 0, kind: 'error', detail: `milestone ${milestone.title}: ${reasonOf(error)}` });
    }
  }
}
