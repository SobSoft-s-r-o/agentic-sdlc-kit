import type { Command } from 'commander';
import type { Config } from '../config/schema.js';
import { GROUP_LABEL, NoStateCommentError, type IssueInfo, type TrackedTask } from '../tracker/types.js';
import {
  CommandError,
  parseIssueNumber,
  reasonOf,
  runCommand,
  trackerStep,
  type CommandContext,
  type ContextFactory,
} from './context.js';

/** What every group command is refused with when the config has no `flow` block. */
export const GROUPS_NEED_FLOW = 'groups need a flow block in sdlc.config.yaml';

/** The last line of a group's body: it says what the issue is. */
const GROUP_BODY_LINE = "Feature group: members are this issue's sub-issues.";

/** Refuses, before anything is read or written, when the config has no `flow` block: feature groups are part of the flow. */
export function requireGroups(cfg: Config): void {
  if (cfg.flow === undefined) throw new Error(GROUPS_NEED_FLOW);
}

/**
 * Creates a feature group: an issue labelled `sdlc:group`, on the board. Its body is the summary
 * and a line that says its members are its sub-issues. A group is not a task: it has no state
 * comment and no `sdlc:task` label. Needs a `flow` block, and is refused before anything is
 * created without one. A group that was created but could not be put on the board says so.
 */
export async function groupNew(
  ctx: CommandContext,
  input: { title: string; summary: string },
): Promise<{ number: number; url: string }> {
  requireGroups(ctx.cfg);
  const title = input.title.trim();
  const summary = input.summary.trim();
  if (!title) throw new Error('A group needs a title');
  if (!summary) throw new Error('A group needs a summary');

  const created = await trackerStep('createIssue', undefined, () =>
    ctx.tracker.createIssue(title, `${summary}\n\n${GROUP_BODY_LINE}`, [GROUP_LABEL]),
  );
  await trackerStep(
    'addToBoard',
    created.number,
    () => ctx.tracker.addToBoard(created.number),
    `issue #${created.number} was created but is not on the board; add it by hand`,
  );
  return created;
}

/** The feature group `group` among the issues labelled `sdlc:group`; refuses anything else. */
async function findGroup(ctx: CommandContext, group: number): Promise<IssueInfo> {
  const groups = await trackerStep('listGroups', undefined, () => ctx.tracker.listGroups());
  const found = groups.find(candidate => candidate.number === group);
  if (found === undefined) throw new Error(`#${group} is not a feature group`);
  return found;
}

/** The open feature group `group`; refuses an issue that is not a feature group, and a closed group. */
export async function requireOpenGroup(ctx: CommandContext, group: number): Promise<IssueInfo> {
  const found = await findGroup(ctx, group);
  if (!found.open) throw new Error(`feature group #${group} is closed`);
  return found;
}

/** The tracked task `issue`; refuses an issue that has no state comment. */
async function findTask(ctx: CommandContext, issue: number): Promise<TrackedTask> {
  try {
    return await ctx.tracker.getTask(issue);
  } catch (error) {
    if (error instanceof NoStateCommentError) throw new Error(`#${issue} is not a tracked task`);
    throw new CommandError(`getTask failed for #${issue}: ${reasonOf(error)}`, 'getTask', { cause: error });
  }
}

/**
 * Makes `issue` a member of `group`, that is a sub-issue of it. `group` must be an open issue
 * labelled `sdlc:group`, and `issue` a tracked task that is not done (a cancelled task is done).
 * A task that is already a member of this group stays one; a member of another group is refused
 * by the tracker, which names that group. Needs a `flow` block.
 */
export async function groupAdd(ctx: CommandContext, input: { group: number; issue: number }): Promise<void> {
  requireGroups(ctx.cfg);
  const { group, issue } = input;
  await requireOpenGroup(ctx, group);
  const { state } = await findTask(ctx, issue);
  if (state.status === 'done') throw new Error(`#${issue} is ${state.outcome === 'cancelled' ? 'cancelled' : 'done'}`);
  await trackerStep('addSubIssue', issue, () => ctx.tracker.addSubIssue(group, issue));
}

/**
 * Takes `issue` out of `group`. Does nothing when it is not a member. `group` must be an issue
 * labelled `sdlc:group`, open or closed: a closed group can still lose a member, but an issue that
 * is not a group is left alone. Needs a `flow` block.
 */
export async function groupRemove(ctx: CommandContext, input: { group: number; issue: number }): Promise<void> {
  requireGroups(ctx.cfg);
  const { group, issue } = input;
  await findGroup(ctx, group);
  await trackerStep('removeSubIssue', issue, () => ctx.tracker.removeSubIssue(group, issue));
}

/** Registers `sdlc group new|add|remove`. */
export function registerGroupCommand(program: Command, makeContext: ContextFactory): void {
  const group = program.command('group').description('Manage feature groups: an issue whose sub-issues are its member tasks');

  group
    .command('new')
    .description('Create a feature group: an issue labelled sdlc:group, on the board (needs a flow block)')
    .option('--title <text>', 'issue title')
    .option('--summary <text>', 'what the group is for; the start of the issue body')
    .option('--json', 'print machine-readable JSON')
    .action(async (options: { title?: string; summary?: string; json?: boolean }) => {
      await runCommand(
        makeContext,
        options,
        ctx => groupNew(ctx, { title: options.title ?? '', summary: options.summary ?? '' }),
        created => `Created group #${created.number}: ${created.url}`,
      );
    });

  group
    .command('add')
    .description('Make a task a member of a feature group (a sub-issue of it)')
    .argument('<group>', 'issue number of the feature group')
    .argument('<issue>', 'issue number of the task')
    .option('--json', 'print machine-readable JSON')
    .action(async (groupArg: string, issueArg: string, options: { json?: boolean }) => {
      await runCommand(
        makeContext,
        options,
        async ctx => {
          const input = { group: parseIssueNumber(groupArg, 'group number'), issue: parseIssueNumber(issueArg) };
          await groupAdd(ctx, input);
          return input;
        },
        ({ group: g, issue }) => `#${issue} is now in group #${g}`,
      );
    });

  group
    .command('remove')
    .description('Take a task out of a feature group')
    .argument('<group>', 'issue number of the feature group')
    .argument('<issue>', 'issue number of the task')
    .option('--json', 'print machine-readable JSON')
    .action(async (groupArg: string, issueArg: string, options: { json?: boolean }) => {
      await runCommand(
        makeContext,
        options,
        async ctx => {
          const input = { group: parseIssueNumber(groupArg, 'group number'), issue: parseIssueNumber(issueArg) };
          await groupRemove(ctx, input);
          return input;
        },
        ({ group: g, issue }) => `#${issue} is no longer in group #${g}`,
      );
    });
}
