import type { Command } from 'commander';
import {
  applyEvent,
  beforeCommitment,
  lacksReadyBlock,
  newTask,
  recordFlow,
  TransitionError,
} from '../core/stateMachine.js';
import { typeRegistry } from '../config/schema.js';
import { normalizeCommentUrl, recordedRefs, validateOwnerComment } from '../core/approvals.js';
import { pullLosers, readyQueue, WIP_COLUMN_LABELS, wipCounts } from '../core/flow.js';
import { displayPhase, STATUS_LABELS } from '../core/projection.js';
import type { Approval, EndsOn, Status, TaskState, TypeChange, WaitingOn } from '../core/types.js';
import { StateCommentError } from '../core/stateComment.js';
import { ConfigError } from '../core/taskTypes.js';
import { BACKLOG_LABEL, NoStateCommentError, type TrackedTask } from '../tracker/types.js';
import { findComment } from './approve.js';
import {
  CommandError,
  commit,
  commitLoaded,
  describeState,
  expectedOf,
  fetchTask,
  loadTask,
  parseCheckpointStatus,
  parseIssueNumber,
  parseWaitingOn,
  persist,
  reasonOf,
  resolveType,
  runCommand,
  saveAndSync,
  trackerStep,
  type CommandContext,
  type ContextFactory,
} from './context.js';
import { groupAdd, requireGroups, requireOpenGroup } from './group.js';

/** What `--backlog` is refused with when the config has no `flow` block: the board has no Backlog option then. */
const BACKLOG_NEEDS_FLOW = '--backlog needs a "flow" block in sdlc.config.yaml; add it and run "sdlc board ensure"';

/**
 * Creates the tracked issue (labels `sdlc:task` and `type:<id>`), adds it to the board and writes
 * the initial state, at the first phase of the type. With `issue`, adopts that existing issue
 * instead (see `adoptIssue`). With `backlog` the task waits in Backlog (status `backlog`, waiting
 * on none, the issue labelled `sdlc:backlog`) until a phase is started on it; that needs a `flow`
 * block in the config, and is refused before anything is created without one.
 *
 * With `group` (the number of a feature group, which needs a `flow` block too and is refused the
 * same way) the group is checked first, before anything is created: an issue that is not a feature
 * group, or a closed group, is refused and nothing is created or changed. The task is made a member
 * of that group once it is tracked. A link that fails then (the tracker refuses it, or the group
 * changed since) leaves the task created and tracked, and the error says to run
 * `sdlc group add <group> <issue>`.
 */
export async function taskNew(
  ctx: CommandContext,
  input: { title?: string; summary?: string; type: string; body?: string; issue?: number; backlog?: boolean; group?: number },
): Promise<{ issue: number; url: string }> {
  if (input.backlog === true && ctx.cfg.flow === undefined) throw new Error(BACKLOG_NEEDS_FLOW);
  if (input.group !== undefined) {
    requireGroups(ctx.cfg);
    await requireOpenGroup(ctx, input.group);
  }
  const created =
    input.issue !== undefined ? await adoptIssue(ctx, { ...input, issue: input.issue }) : await createTrackedIssue(ctx, input);
  if (input.group !== undefined) await linkToGroup(ctx, input.group, created.issue);
  return created;
}

/** Creates the issue and its state for `taskNew`: a new issue, tracked from its first phase. */
async function createTrackedIssue(
  ctx: CommandContext,
  input: { title?: string; summary?: string; type: string; body?: string; backlog?: boolean },
): Promise<{ issue: number; url: string }> {
  const title = input.title?.trim() ?? '';
  const summary = input.summary?.trim() ?? '';
  if (!title) throw new Error('A task needs a title');
  if (!summary) throw new Error('A task needs a summary');
  const type = resolveType(ctx.cfg, input.type);

  const labels = taskLabels(type.id, input.backlog === true);
  const created = await trackerStep('createIssue', undefined, () =>
    ctx.tracker.createIssue(title, input.body ?? summary, labels),
  );
  const issue = created.number;
  const untracked = `issue #${issue} was created but has no task state yet; "sdlc status" lists it as untracked`;
  await trackerStep('addToBoard', issue, () => ctx.tracker.addToBoard(issue), untracked);
  const state: TaskState = {
    ...newTask({ issue, type, summary, now: ctx.now(), backlog: input.backlog === true }),
    phase: type.phases[0],
  };
  await saveAndSync(ctx, issue, state, type, true, { writeHint: untracked });
  return { issue, url: created.url };
}

/** Makes the tracked task `issue` a member of `group`; a failure says the task exists and how to link it. */
async function linkToGroup(ctx: CommandContext, group: number, issue: number): Promise<void> {
  try {
    await groupAdd(ctx, { group, issue });
  } catch (error) {
    throw new CommandError(
      `#${issue} is tracked but is not in group #${group}: ${reasonOf(error)}; run "sdlc group add ${group} ${issue}"`,
      'addSubIssue',
      { cause: error },
    );
  }
}

/** The labels a tracked issue gets: `sdlc:task`, its type, and `sdlc:backlog` while it waits in Backlog. */
const taskLabels = (typeId: string, backlog: boolean): string[] => [
  'sdlc:task',
  `type:${typeId}`,
  ...(backlog ? [BACKLOG_LABEL] : []),
];

/**
 * Starts tracking an existing issue that has no state comment: adds the `sdlc:task` and `type:<id>`
 * labels (and `sdlc:backlog` with `backlog`), puts it on the board and writes the initial state.
 * The issue keeps its title and body; the summary defaults to the title. Refused when the issue is
 * already tracked or its state comment cannot be read.
 */
async function adoptIssue(
  ctx: CommandContext,
  input: { issue: number; type: string; title?: string; summary?: string; body?: string; backlog?: boolean },
): Promise<{ issue: number; url: string }> {
  const { issue } = input;
  if (input.title !== undefined) throw new Error('--title cannot be used with --issue: the issue keeps its own title');
  if (input.body !== undefined) throw new Error('--body cannot be used with --issue: the issue keeps its own body');
  const type = resolveType(ctx.cfg, input.type);
  const found = await trackerStep('getIssue', issue, () => ctx.tracker.getIssue(issue));
  try {
    const tracked = await ctx.tracker.getTask(issue);
    throw new Error(
      `#${issue} is already tracked (type "${tracked.state.type}"); use "sdlc task set-type" to change its type`,
    );
  } catch (error) {
    if (error instanceof StateCommentError) {
      throw new Error(`#${issue} has a state comment that cannot be read (${error.message}); fix or delete it first`);
    }
    if (!(error instanceof NoStateCommentError)) throw error;
  }

  const summary = input.summary?.trim() || found.title.trim();
  if (!summary) throw new Error('A task needs a summary');
  const untracked = `issue #${issue} has no task state yet; "sdlc status" lists it as untracked`;
  const labels = taskLabels(type.id, input.backlog === true);
  await trackerStep('setLabels', issue, () => ctx.tracker.setLabels(issue, labels, []));
  await trackerStep('addToBoard', issue, () => ctx.tracker.addToBoard(issue), untracked);
  const state: TaskState = {
    ...newTask({ issue, type, summary, now: ctx.now(), backlog: input.backlog === true }),
    phase: type.phases[0],
  };
  await saveAndSync(ctx, issue, state, type, found.open, { writeHint: untracked });
  return { issue, url: found.url };
}

/** Ends that need the owner beyond the merge. */
const OWNER_ENDS: readonly EndsOn[] = ['owner_acceptance', 'owner_confirmation'];

/**
 * Whether moving from `from` to `to` lets the task end with less: no deployment; the owner's
 * acceptance or confirmation replaced by a merge (alone, or as an alternative); or a merge alone
 * instead of merge-or-acceptance.
 */
const weakensEnd = (from: EndsOn, to: EndsOn): boolean =>
  (from === 'deploy' && to !== 'deploy') ||
  (OWNER_ENDS.includes(from) && (to === 'merge' || to === 'merge_or_acceptance')) ||
  (from === 'merge_or_acceptance' && to === 'merge');

/**
 * Moves the task to another enabled type: swaps the `type:` label and updates the state, resetting
 * the phase to the new type's first when the new type has no such phase. Not for done tasks, nor
 * for one awaiting deployment. A Ready task whose type changes goes back to In progress, waiting on
 * the agent (its preparation starts again under the new type); a task in Backlog stays in Backlog.
 * A task that was not pulled, moved to a type with a commitment point while its phase is past
 * `planning` there, would reach implementation without a plan approval and the pull: it goes back
 * to the new type's first phase, In progress, waiting on the agent, with a warning. Not touched: a
 * pulled task, and one that was already past the commitment point in its old type (work begun
 * before `flow` was turned on). An old type that is unknown counts as having none.
 * The plan's checked Ready block belongs to the type it was checked against (its size, risk and
 * targets follow the type's rules): a task that was not pulled loses it when its type changes, with
 * a warning, and its plan must be published again before it can be pulled. A pulled task keeps it.
 * A change that weakens how the task ends (`weakensEnd`) needs, in enforce mode, an owner's
 * `/approve type <new-id>` comment newer than the task's last change and not recorded before;
 * observe mode allows it without one, with a warning. The approval used (or `unverified`) is
 * recorded in `typeChanges`, so the comment never counts again.
 */
export async function taskSetType(
  ctx: CommandContext,
  issue: number,
  typeId: string,
  input: { commentUrl?: string } = {},
): Promise<TaskState> {
  const type = resolveType(ctx.cfg, typeId);
  const task = await fetchTask(ctx, issue);
  const { state } = task;
  if (state.status === 'done') throw new TransitionError(`cannot change the type of #${issue}: the task is done`);
  if (state.status === 'awaiting_deployment') {
    throw new TransitionError(`cannot change the type of #${issue} while it is awaiting deployment`);
  }

  const now = ctx.now();
  const from = typeRegistry(ctx.cfg).get(state.type);
  let typeChange: TypeChange | undefined;
  if (from && weakensEnd(from.endsOn, type.endsOn)) {
    const change =
      `changing #${issue} from "${from.id}" (ends on ${from.endsOn}) to "${type.id}" (ends on ${type.endsOn}) ` +
      'weakens how it ends';
    const record = (approval: Pick<Approval, 'ref' | 'source'>): TypeChange => ({
      from: from.id,
      to: type.id,
      at: now,
      ref: approval.ref,
      source: approval.source,
    });
    if (input.commentUrl !== undefined) {
      typeChange = record(await requireTypeApproval(ctx, issue, task, type.id, input.commentUrl));
    } else if (ctx.cfg.mode === 'enforce') {
      throw new Error(`${change}; pass --comment-url with an owner's "/approve type ${type.id}" comment`);
    } else {
      ctx.err?.(`warning: ${change}; recorded without owner approval (unverified, observe mode)`);
      typeChange = record({ ref: 'unverified', source: 'unverified' });
    }
  }

  // The label goes first: if the state write then fails, running the same command again converges.
  const remove = state.type === type.id ? [] : [`type:${state.type}`];
  await trackerStep('setLabels', issue, () => ctx.tracker.setLabels(issue, [`type:${type.id}`], remove));
  // A phase the new type does not have would strand the task; start it over at the new type's first.
  const phase = type.phases.includes(state.phase) ? state.phase : type.phases[0];
  const next: TaskState = {
    ...state,
    type: type.id,
    phase,
    updatedAt: now,
    ...(typeChange && { typeChanges: [...(state.typeChanges ?? []), typeChange] }),
  };
  // A Ready task whose type changes starts its preparation again under the new type, so it is no longer
  // Ready. A task in Backlog stays there. This write does not go through the state machine, so the rule is here.
  if (state.status === 'ready' && state.type !== type.id) {
    next.status = 'in_progress';
    next.waitingOn = 'agent';
  }
  // The block was checked against the old type's rules. A task that was not pulled has to publish its plan again, so
  // the block goes; a pulled task is past the commitment and keeps it. The stage is copied, as `state` is not ours to change.
  const planning = state.stages.planning;
  if (state.type !== type.id && state.pulledAt === undefined && planning?.ready !== undefined) {
    const { ready: _checked, ...unchecked } = planning;
    next.stages = { ...state.stages, planning: unchecked };
    ctx.err?.(`warning: #${issue}'s Ready block was checked against "${state.type}": publish its plan again`);
  }
  // A type change cannot carry a task past the commitment point without a plan approval and the pull: it starts over.
  // Only work that was already past the commitment point in its old type (begun before `flow`) is left alone.
  const pastCommitmentBefore = from?.commitment === true && !beforeCommitment(state, from);
  if (
    type.commitment === true &&
    !pastCommitmentBefore &&
    state.pulledAt === undefined &&
    type.phases.includes(state.phase) &&
    !beforeCommitment({ phase: state.phase }, type)
  ) {
    ctx.err?.(
      `warning: "${type.id}" tasks are pulled into implementation and #${issue} was not pulled: ` +
        `its phase goes back from "${state.phase}" to "${type.phases[0]}"; publish its plan for the owner's approval, then pull it`,
    );
    next.phase = type.phases[0];
    next.status = 'in_progress';
    next.waitingOn = 'agent';
  }
  // The status above was changed outside the state machine: the flow record (a Blocked task taken back to In
  // progress closes its open blocked period) is made here, at the command's own time.
  return persist(ctx, { task, type }, recordFlow(state, next, now));
}

/**
 * When the task's state was last written, by GitHub's clock: the state comment's `updated_at`. The
 * state's own `updatedAt` is stamped by the clock of whoever ran the command, so it cannot be
 * ordered against the GitHub time of a comment when the two clocks differ; it is only the fallback
 * for a tracker that gives no usable time.
 */
const lastChangeOf = (task: TrackedTask): string =>
  Number.isNaN(Date.parse(task.stateCommentUpdatedAt)) ? task.state.updatedAt : task.stateCommentUpdatedAt;

/**
 * Checks `url` is an owner's `/approve type <typeId>` on the task (or its PRs, whose body was not
 * edited after it), not recorded as any approval before, and newer than the task's last change by
 * GitHub's clock (`lastChangeOf`). Returns the approval to record.
 */
async function requireTypeApproval(
  ctx: CommandContext,
  issue: number,
  task: TrackedTask,
  typeId: string,
  url: string,
): Promise<Approval> {
  const { state } = task;
  if (recordedRefs(state).has(normalizeCommentUrl(url))) {
    throw new Error(`comment ${url} is already recorded as an approval of #${issue}`);
  }
  const comment = await findComment(ctx, issue, url, () =>
    trackerStep('listTaskPrs', issue, () => ctx.tracker.listTaskPrs(issue)),
  );
  const { approval } = await validateOwnerComment({
    comment,
    action: 'approve',
    issue,
    typeId,
    cfg: ctx.cfg,
    login: () => trackerStep('authenticatedLogin', undefined, () => ctx.tracker.authenticatedLogin()),
  });
  const lastChange = lastChangeOf(task);
  const at = Date.parse(approval.at);
  const last = Date.parse(lastChange);
  if (Number.isNaN(at) || Number.isNaN(last) || at <= last) {
    throw new Error(`comment ${url} at ${approval.at} is not newer than the task's last change at ${lastChange}`);
  }
  if (approval.source === 'unverified') {
    ctx.err?.(`warning: comment ${url} is recorded as unverified (observe mode)`);
  }
  return approval;
}

export function taskCheckpoint(
  ctx: CommandContext,
  issue: number,
  input: {
    current?: string;
    next?: string;
    agent?: string;
    waitingOn?: WaitingOn;
    status?: 'in_progress' | 'blocked';
  },
): Promise<TaskState> {
  return commit(ctx, issue, {
    kind: 'checkpoint',
    currentStep: input.current,
    nextStep: input.next,
    agent: input.agent,
    waitingOn: input.waitingOn,
    status: input.status,
  });
}

/** The statuses of a task that is not being worked on: it has nothing to be blocked on. */
const NOT_BEING_WORKED_ON: ReadonlySet<Status> = new Set(['backlog', 'ready', 'awaiting_deployment', 'done']);

/** The comment that carries the question of `task block`; the owner answers it on the issue or in the agent's session. */
const blockedComment = (question: string): string =>
  [
    '### Blocked: a question for the owner',
    '',
    question,
    '',
    "The task waits on you. Answer here or in the agent's session.",
  ].join('\n');

/**
 * Blocks a task on a question for the owner: posts the question on the issue, then records the checkpoint
 * `status: blocked, waitingOn: owner`. The question is trimmed and must not be empty (checked before
 * anything is read); a task in Backlog, Ready, Awaiting deployment or Done is refused with nothing posted.
 * A comment that cannot be posted leaves the task as it was; a state write that fails after it says the
 * question is posted and how to record the checkpoint by hand. The next phase start, or a checkpoint with
 * `--status in_progress`, ends the block. Never queued for `sdlc sync`: a replay would post the question twice.
 */
export async function taskBlock(ctx: CommandContext, issue: number, input: { question: string }): Promise<TaskState> {
  const question = input.question.trim();
  if (!question) throw new Error('task block needs a question for the owner');
  const loaded = await loadTask(ctx, issue);
  const { status } = loaded.task.state;
  if (NOT_BEING_WORKED_ON.has(status)) {
    throw new Error(`#${issue} is ${STATUS_LABELS[status]}: task block is for a task that is being worked on`);
  }
  return commitLoaded(
    ctx,
    loaded,
    { kind: 'checkpoint', status: 'blocked', waitingOn: 'owner' },
    {
      beforeWrite: async () => {
        await trackerStep(
          'postComment',
          issue,
          () => ctx.tracker.postComment(issue, blockedComment(question)),
          'the state was not changed',
        );
      },
      writeHint: `the question is posted; run "sdlc task checkpoint ${issue} --status blocked --waiting-on owner"`,
    },
  );
}

/** Reopens a done task: back to its first phase, issue open again. */
export function taskReopen(ctx: CommandContext, issue: number): Promise<TaskState> {
  return commit(ctx, issue, { kind: 'reopened' });
}

/** What `task pull` is refused with when the config has no `flow` block: no type has a commitment point then. */
const PULL_NEEDS_FLOW = 'task pull needs a "flow" block in sdlc.config.yaml';

/**
 * The task that was pulled and its new state, or `null` when no task could be pulled. In that case
 * `uncheckedReady` lists, by issue number, the Ready tasks whose plan has no checked Ready block (which
 * is why none could be pulled); it is absent when there are none.
 */
export type PullResult = { pulled: number; state: TaskState } | { pulled: null; uncheckedReady?: number[] };

/**
 * Moves a Ready task into implementation: the commitment point. The task is the named issue, else
 * the Ready task whose plan was approved first and carries a checked Ready block; `{ pulled: null }`
 * when none does, with the Ready tasks that have no block in `uncheckedReady`. A task needs that block
 * to be pulled, named or not: a plan approved before `flow` was configured has none, so it must be
 * published again, which checks its block, and approved again. A Ready task without a block is never
 * chosen when no issue is named, and a named pull of it is refused. Refused, with nothing written,
 * while a column that has a work-in-progress limit has reached it. Needs a `flow` block.
 *
 * One scan of the open tasks decides. Two agents can pull at the same moment and both see a free
 * slot, so with an In progress limit the tasks are read once more after the write: when more tasks
 * hold a slot than the limit allows, the ones pulled last give theirs back, and if this task is one
 * of them, it is written back exactly as the first scan read it (Ready again) and the pull is
 * refused. That happens only while the state the second scan read is still the one this pull wrote:
 * when it differs, someone else changed the task after the pull, the write-back would delete the
 * change, so nothing is written and the pull stands, with an error that says In progress is over its
 * limit. A second scan that fails does not undo the pull: it stands, with a warning, because the
 * limit was checked before the write. Neither does a board step that fails after the pull's own
 * state write: the pull stands, with a warning to run `sdlc reconcile`, and the check above still
 * runs. Only a failed state write ends the command with an error (no pull happened). Never queued
 * for `sdlc sync`: a pull replayed later would act on a board that has changed.
 */
export async function taskPull(ctx: CommandContext, input: { issue?: number; agent?: string }): Promise<PullResult> {
  const { flow } = ctx.cfg;
  if (flow === undefined) throw new Error(PULL_NEEDS_FLOW);
  const types = typeRegistry(ctx.cfg);
  // Every open task, and the ones closed today: a task closed longer ago holds no slot and is not Ready.
  const closedSince = ctx.now().slice(0, 10);
  const { tracked } = await trackerStep('scanTasks', undefined, () => ctx.tracker.scanTasks({ closedSince }));

  const chosen =
    input.issue === undefined ? readyQueue(tracked, types)[0] : tracked.find(task => task.issue === input.issue);
  if (chosen === undefined) {
    if (input.issue !== undefined) throw new Error(`#${input.issue} is not an open tracked task`);
    // Ready, but no commitment: the queue leaves these out, so the agent is told why nothing was pulled.
    const uncheckedReady = tracked
      .filter(task => lacksReadyBlock(task.state, types.get(task.state.type)))
      .map(task => task.issue)
      .sort((a, b) => a - b);
    return { pulled: null, ...(uncheckedReady.length > 0 && { uncheckedReady }) };
  }
  const type = types.get(chosen.state.type);
  if (type === undefined) {
    throw new ConfigError(
      `Task #${chosen.issue} has task type "${chosen.state.type}", which is not enabled (enabled types: ${[...types.keys()].join(', ')})`,
    );
  }

  const full = wipCounts(tracked, types, flow).filter(
    column => column.limit !== undefined && column.count >= column.limit,
  );
  if (full.length > 0) {
    const columns = full.map(
      ({ column, count, limit, issues }) =>
        `${WIP_COLUMN_LABELS[column]} is full (${count} of ${limit}): ${issues.map(issue => `#${issue}`).join(', ')}`,
    );
    throw new Error(`Not pulled: ${columns.join('; ')}.`);
  }

  const state = applyEvent(chosen.state, { kind: 'task_pulled', agent: input.agent }, type, ctx.now());
  try {
    await persist(ctx, { task: chosen, type }, state, {
      writeHint: `another pull may have taken #${chosen.issue}; run the command again`,
    });
  } catch (error) {
    // Once the state comment is written the pull stands: a later step (board fields, the issue, a label) only leaves the board behind.
    if (!(error instanceof CommandError) || error.step === 'writeState') throw error;
    ctx.err?.(`warning: #${chosen.issue} is pulled, but the board was not updated (${reasonOf(error)}); run "sdlc reconcile"`);
  }
  const pulled: PullResult = { pulled: chosen.issue, state };

  const limit = flow.wip.inProgress;
  if (limit === undefined) return pulled;
  let again: TrackedTask[];
  try {
    again = (await ctx.tracker.scanTasks({ closedSince })).tracked;
  } catch (error) {
    ctx.err?.(
      `warning: the limit could not be checked after the pull: ${reasonOf(error)} (#${chosen.issue} stays pulled; In progress may be over its limit)`,
    );
    return pulled;
  }
  const written = again.find(task => task.issue === chosen.issue);
  if (written === undefined || !pullLosers(again, types, limit).includes(chosen.issue)) return pulled;
  const lost = `another pull took the last ${WIP_COLUMN_LABELS.inProgress} slot (${limit} of ${limit})`;
  // Put back only the state this pull wrote. Anything else was written by someone else after the pull, before
  // this scan, and the write-back (guarded only against changes after the scan) would delete it. Compared as
  // JSON, the way the state travels: the scan read the comment back through JSON, which a comment whose
  // line endings GitHub changed also survives, and a state that is unchanged stringifies the same.
  if (JSON.stringify(written.state) !== JSON.stringify(state)) {
    throw new Error(
      `#${chosen.issue} stays pulled although ${lost}: its state changed after the pull, so it was not put back to Ready. ` +
        `${WIP_COLUMN_LABELS.inProgress} is over its limit; tell the owner.`,
    );
  }
  try {
    await saveAndSync(ctx, chosen.issue, chosen.state, type, chosen.issueOpen, { expected: expectedOf(written) });
  } catch (error) {
    if (!(error instanceof CommandError)) throw error;
    // The write-back is the one step that says whether the pull stands; a later step only leaves the board behind.
    if (error.step === 'writeState') {
      throw new Error(
        `#${chosen.issue} stays pulled although ${lost}: it could not be put back to Ready (${reasonOf(error)}). ` +
          `${WIP_COLUMN_LABELS.inProgress} is over its limit; tell the owner.`,
        { cause: error },
      );
    }
    throw new Error(
      `Not pulled: ${lost}; #${chosen.issue} is Ready again. The board was not updated (${reasonOf(error)}); run "sdlc reconcile".`,
      { cause: error },
    );
  }
  throw new Error(`Not pulled: ${lost}; #${chosen.issue} is Ready again.`);
}

/** `Pulled #12: In progress, Implementation`, or that no task is Ready, or that no Ready task has a checked plan. */
const describePull = (result: PullResult): string => {
  if (result.pulled !== null) {
    return `Pulled #${result.pulled}: ${STATUS_LABELS[result.state.status]}, ${displayPhase(result.state.phase)}`;
  }
  return result.uncheckedReady === undefined
    ? 'No task is Ready.'
    : 'No Ready task has a checked plan: publish its plan again (see sdlc status).';
};

/** Registers `sdlc task new|set-type|checkpoint|block|reopen|pull`. */
export function registerTaskCommand(program: Command, makeContext: ContextFactory): void {
  const task = program.command('task').description('Create and update tracked tasks');

  task
    .command('new')
    .description('Create a tracked task: an issue on the board at its first phase (or adopt an existing issue)')
    .option('--title <text>', 'issue title')
    .option('--summary <text>', 'one-line summary shown on the board (with --issue: defaults to its title)')
    .requiredOption('--type <id>', 'task type id')
    .option('--body <text>', 'issue body (defaults to the summary)')
    .option('--issue <number>', 'adopt this existing issue, which has no task state yet, instead of creating one')
    .option('--backlog', 'file the task in the backlog: nothing starts until a phase is started on it')
    .option('--group <number>', 'make the task a member of this feature group (needs a flow block)')
    .option('--json', 'print machine-readable JSON')
    .action(
      async (options: {
        title?: string;
        summary?: string;
        type: string;
        body?: string;
        issue?: string;
        backlog?: boolean;
        group?: string;
        json?: boolean;
      }) => {
        await runCommand(
          makeContext,
          options,
          async ctx => {
            const group = options.group === undefined ? undefined : parseIssueNumber(options.group, 'group number');
            if (options.issue !== undefined) {
              return taskNew(ctx, { ...options, issue: parseIssueNumber(options.issue), group });
            }
            if (options.title === undefined) throw new Error('A new task needs --title (or --issue to adopt an existing issue)');
            if (options.summary === undefined) throw new Error('A new task needs --summary');
            return taskNew(ctx, { ...options, issue: undefined, group });
          },
          created => {
            const where = [
              ...(options.backlog === true ? ['Backlog'] : []),
              ...(options.group === undefined ? [] : [`group #${parseIssueNumber(options.group, 'group number')}`]),
            ];
            return `${options.issue !== undefined ? 'Tracking' : 'Created'} #${created.issue}${where.length > 0 ? ` in ${where.join(' and ')}` : ''}: ${created.url}`;
          },
        );
      },
    );

  task
    .command('set-type')
    .description('Change the task type of a task that is not done')
    .argument('<issue>', 'issue number')
    .argument('<type>', 'task type id')
    .option('--comment-url <url>', 'an owner\'s "/approve type <type>" comment; needed in enforce mode when the change weakens how the task ends')
    .option('--json', 'print machine-readable JSON')
    .action(async (issue: string, type: string, options: { commentUrl?: string; json?: boolean }) => {
      await runCommand(
        makeContext,
        options,
        ctx => taskSetType(ctx, parseIssueNumber(issue), type, { commentUrl: options.commentUrl }),
        describeState,
      );
    });

  task
    .command('checkpoint')
    .description('Record progress: current and next step, agent, who is waited on, status')
    .argument('<issue>', 'issue number')
    .option('--current <text>', 'current step')
    .option('--next <text>', 'next step')
    .option('--agent <text>', 'agent working on the task, e.g. claude/developer')
    .option('--waiting-on <who>', 'owner, agent, external or none')
    .option('--status <status>', 'in_progress or blocked')
    .option('--json', 'print machine-readable JSON')
    .action(
      async (
        issue: string,
        options: { current?: string; next?: string; agent?: string; waitingOn?: string; status?: string; json?: boolean },
      ) => {
        await runCommand(
          makeContext,
          options,
          ctx =>
            taskCheckpoint(ctx, parseIssueNumber(issue), {
              current: options.current,
              next: options.next,
              agent: options.agent,
              waitingOn: options.waitingOn === undefined ? undefined : parseWaitingOn(options.waitingOn),
              status: options.status === undefined ? undefined : parseCheckpointStatus(options.status),
            }),
          describeState,
        );
      },
    );

  task
    .command('block')
    .description('Block the task on a question for the owner: posts the question on the issue and waits on the owner')
    .argument('<issue>', 'issue number')
    .requiredOption('--question <text>', 'the question for the owner')
    .option('--json', 'print machine-readable JSON')
    .action(async (issue: string, options: { question: string; json?: boolean }) => {
      await runCommand(
        makeContext,
        options,
        ctx => taskBlock(ctx, parseIssueNumber(issue), { question: options.question }),
        describeState,
      );
    });

  task
    .command('reopen')
    .description('Reopen a done task')
    .argument('<issue>', 'issue number')
    .option('--json', 'print machine-readable JSON')
    .action(async (issue: string, options: { json?: boolean }) => {
      await runCommand(makeContext, options, ctx => taskReopen(ctx, parseIssueNumber(issue)), describeState);
    });

  task
    .command('pull')
    .description('Pull the next Ready task into implementation, or the one named, unless a work-in-progress limit is reached')
    .argument('[issue]', 'issue number; without it the Ready task with a checked plan approved first')
    .option('--agent <text>', 'agent that takes the task, e.g. claude/developer')
    .option('--json', 'print machine-readable JSON')
    .action(async (issue: string | undefined, options: { agent?: string; json?: boolean }) => {
      await runCommand(
        makeContext,
        options,
        ctx =>
          taskPull(ctx, { issue: issue === undefined ? undefined : parseIssueNumber(issue), agent: options.agent }),
        describePull,
      );
    });
}
