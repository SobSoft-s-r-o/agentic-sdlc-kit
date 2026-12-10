import { readFile } from 'node:fs/promises';
import type { Command } from 'commander';
import { checkReadyBlock } from '../core/ready.js';
import { renderStageSummary } from '../core/summary.js';
import { applyEvent, carriesReady } from '../core/stateMachine.js';
import type { Phase, ReadyRecord, TaskEvent, TaskState, TaskTypeDef } from '../core/types.js';
import { FOREIGN_PARENT, GROUP_LABEL, NoStateCommentError, type PostedComment } from '../tracker/types.js';
import {
  CommandError,
  commit,
  loadTask,
  persist,
  describeState,
  parseIssueNumber,
  parsePhase,
  reasonOf,
  runCommand,
  trackerStep,
  type CommandContext,
  type ContextFactory,
} from './context.js';

/** Starts `phase`: the task is in progress and waiting on the agent. */
export function stageStart(ctx: CommandContext, issue: number, phase: Phase): Promise<TaskState> {
  return commit(ctx, issue, { kind: 'phase_started', phase });
}

async function readSummary(file: string): Promise<string> {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    throw new Error(`Cannot read the stage summary ${file}: ${(error as Error).message}`);
  }
}

/** What a failed read of the tracker leaves: nothing was posted and the state is as it was. */
const READ_HINT = 'the state was not changed';

/**
 * The stored `inert` of member `member` of a group: its checked Ready record, or `undefined` when it has none,
 * is no task, or was cancelled. A cancelled task never merges, so it never wired the group in and does not
 * count; a task that completed did, and does.
 */
async function storedInert(ctx: CommandContext, member: number): Promise<boolean | undefined> {
  try {
    const { state } = await ctx.tracker.getTask(member);
    return state.outcome === 'cancelled' ? undefined : state.stages.planning?.ready?.inert;
  } catch (error) {
    // A sub-issue without a state comment is not a task: it has no Ready record to conflict with.
    if (error instanceof NoStateCommentError) return undefined;
    throw new CommandError(`getTask failed for #${member}: ${reasonOf(error)} (${READ_HINT})`, 'getTask', { cause: error });
  }
}

/**
 * The problems of the feature group a plan names, or of the group it leaves out: empty when it is fine.
 * Reads the tracker, so it runs after the pure check of the block, only for a record that passed it.
 * - `group` set: it must be an issue labelled `sdlc:group`, open, and the task must be its sub-issue.
 * - `group` unset: the task must not be a sub-issue of a group (a parent that is not a group is no matter, and a
 *   parent in another repository is not a group).
 * - `inert: false`: no other member of the group may have `inert: false` in its stored Ready record.
 * Every number in a problem is an issue number, never text of the author's. A failed read of the tracker throws.
 */
export async function checkGroupMembership(ctx: CommandContext, issue: number, record: ReadyRecord): Promise<string[]> {
  const parent = await trackerStep('getParent', issue, () => ctx.tracker.getParent(issue), READ_HINT);
  const { group } = record;
  // A parent in another repository is a parent that is not a group; its number is no issue here.
  const localParent = parent === FOREIGN_PARENT ? undefined : parent;
  if (group === undefined && localParent === undefined) return [];
  const groups = await trackerStep('listGroups', undefined, () => ctx.tracker.listGroups(), READ_HINT);
  const isGroup = (number: number): boolean => groups.some(candidate => candidate.number === number);

  if (group === undefined) {
    return isGroup(localParent!)
      ? [`group: #${issue} is a sub-issue of group #${localParent}; add "group: ${localParent}" and "inert: true" or "inert: false" to the block`]
      : [];
  }

  const problems: string[] = [];
  const found = groups.find(candidate => candidate.number === group);
  if (found === undefined) {
    return [`group: #${group} is not a feature group (an issue labelled "${GROUP_LABEL}")`];
  }
  if (!found.open) problems.push(`group: #${group} is closed`);
  if (parent === undefined) {
    problems.push(`group: #${issue} is not a sub-issue of group #${group}; run "sdlc group add ${group} ${issue}" or name the group it belongs to`);
  } else if (parent === FOREIGN_PARENT) {
    problems.push(
      `group: #${issue} is a sub-issue of an issue in another repository, which is not a group, and a task has one parent; take it out of that issue before "sdlc group add ${group} ${issue}"`,
    );
  } else if (parent !== group) {
    problems.push(
      isGroup(parent)
        ? `group: #${issue} is a sub-issue of #${parent}, not of group #${group}; name group ${parent}, or take it out of #${parent} and run "sdlc group add ${group} ${issue}"`
        : `group: #${issue} is a sub-issue of #${parent}, which is not a group, and a task has one parent; take it out of #${parent} before "sdlc group add ${group} ${issue}"`,
    );
  }

  if (record.inert === false) {
    const members = await trackerStep('listSubIssues', group, () => ctx.tracker.listSubIssues(group), READ_HINT);
    for (const member of members) {
      if (member === issue || (await storedInert(ctx, member)) !== false) continue;
      problems.push(`inert: #${member} already has "inert: false" in group #${group}; only one member wires the group in`);
      break;
    }
  }
  return problems;
}

/** The refusal of a plan whose block is not valid: a plain `Error` that lists every problem. */
function notValid(issue: number, problems: readonly string[], split: boolean): Error {
  return new Error(
    [
      `#${issue}: the plan's sdlc-ready block is not valid; nothing was posted:`,
      ...problems.map(problem => `  - ${problem}`),
      ...(split ? ['Split the task: file the rest with "sdlc task new --backlog" and narrow this plan.'] : []),
    ].join('\n'),
  );
}

/**
 * The checked Ready record of the plan in `markdown`, for the phase that carries one: `planning` of a
 * type with a commitment point, which only exists with `flow`. `undefined` for every other publish.
 * A plan whose block is not valid throws a plain `Error` that lists every problem: nothing was posted
 * and the state is untouched, and it is not a state transition, so it is never `TransitionError`.
 * The group the block names is checked after the block itself, against the tracker, and its problems
 * come in the same error.
 */
async function checkedReady(
  ctx: CommandContext,
  issue: number,
  phase: Phase,
  type: TaskTypeDef,
  markdown: string,
): Promise<ReadyRecord | undefined> {
  const { flow } = ctx.cfg;
  if (flow === undefined || !carriesReady(type, phase)) return undefined;
  const check = checkReadyBlock(markdown, {
    targets: ctx.cfg.targets.map(target => target.name),
    targetsRequired: type.targetsRequired,
    maxTouch: flow.ready.maxTouch,
  });
  if (!check.ok) throw notValid(issue, check.problems, check.split);
  const problems = await checkGroupMembership(ctx, issue, check.record);
  if (problems.length > 0) throw notValid(issue, problems, false);
  return check.record;
}

/**
 * The comment an interrupted earlier run of this publish already posted, if any: the newest comment
 * by the tracker's own login, when its body equals `body` after trimming. A matching comment that
 * another comment by that login came after does not count, and neither does one by anybody else.
 * Without a known login nothing can be matched, so the comment is posted.
 */
async function alreadyPosted(
  ctx: CommandContext,
  issue: number,
  body: string,
): Promise<(PostedComment & { url: string }) | undefined> {
  const hint = 'the state was not changed';
  const login = await trackerStep('authenticatedLogin', issue, () => ctx.tracker.authenticatedLogin(), hint);
  if (login === undefined) return undefined;
  const comments = await trackerStep('listComments', issue, () => ctx.tracker.listComments(issue), hint);
  const newest = comments.filter(c => c.author.toLowerCase() === login.toLowerCase()).at(-1);
  return newest && newest.body.trim() === body.trim()
    ? { id: newest.id, createdAt: newest.createdAt, url: newest.url }
    : undefined;
}

/**
 * Publishes the stage result in `file` as a comment on the issue, then records the new revision,
 * published at the time GitHub created that comment (an owner's reply is then always newer).
 * With `needsApproval` the task pauses waiting on the owner. A failed comment leaves the state alone.
 * With `flow`, the plan of a type with a commitment point must carry a valid `sdlc-ready` block: it is
 * checked before anything is posted, and the checked record is stored with the revision and shown first in
 * the comment, right under its heading, rendered by the kit.
 * A re-run after a failure that came once the comment was posted (state still unchanged) finds that
 * comment, posts no second one and records the state against the first.
 */
export async function stagePublish(
  ctx: CommandContext,
  issue: number,
  phase: Phase,
  input: { file: string; needsApproval: boolean },
): Promise<TaskState> {
  const markdown = await readSummary(input.file);
  const loaded = await loadTask(ctx, issue);
  // The plan's Ready block and its group are checked first, before the state machine sees the event and before anything is posted.
  const ready = await checkedReady(ctx, issue, phase, loaded.type, markdown);
  const event: TaskEvent = {
    kind: 'stage_published',
    phase,
    needsApproval: input.needsApproval,
    ...(ready !== undefined && { ready }),
  };
  // Checks the event before anything is posted, and gives the revision the comment names.
  const preview = applyEvent(loaded.task.state, event, loaded.type, ctx.now());
  const body = renderStageSummary({
    phase,
    revision: preview.stages[phase]?.revision ?? 1,
    markdown,
    needsApproval: input.needsApproval,
    ...(ready !== undefined && { ready }),
  });
  const earlier = await alreadyPosted(ctx, issue, body);
  // The result is the plain task state, so the reuse is told on stderr: no second comment was posted.
  if (earlier) ctx.err?.(`stage publish: reused the stage summary already posted (${earlier.url})`);
  const posted =
    earlier ??
    (await trackerStep('postComment', issue, () => ctx.tracker.postComment(issue, body), 'the state was not changed'));
  const next = applyEvent(loaded.task.state, event, loaded.type, posted.createdAt);
  return persist(ctx, loaded, next, { writeHint: 'the stage summary was posted; the state was not changed' });
}

/** Registers `sdlc stage start|publish`. */
export function registerStageCommand(program: Command, makeContext: ContextFactory): void {
  const stage = program.command('stage').description('Start and publish task phases');

  stage
    .command('start')
    .description('Start a phase')
    .argument('<issue>', 'issue number')
    .argument('<phase>', 'phase to start')
    .option('--json', 'print machine-readable JSON')
    .action(async (issue: string, phase: string, options: { json?: boolean }) => {
      await runCommand(
        makeContext,
        options,
        ctx => stageStart(ctx, parseIssueNumber(issue), parsePhase(phase)),
        describeState,
      );
    });

  stage
    .command('publish')
    .description('Post the result of a phase as an issue comment and record the revision')
    .argument('<issue>', 'issue number')
    .argument('<phase>', 'phase being published')
    .requiredOption('--file <path>', 'markdown file with the stage result')
    .option('--needs-approval', 'pause the task until the owner approves this result')
    .option('--json', 'print machine-readable JSON')
    .action(async (issue: string, phase: string, options: { file: string; needsApproval?: boolean; json?: boolean }) => {
      await runCommand(
        makeContext,
        options,
        ctx =>
          stagePublish(ctx, parseIssueNumber(issue), parsePhase(phase), {
            file: options.file,
            needsApproval: options.needsApproval === true,
          }),
        describeState,
      );
    });
}
