import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Command } from 'commander';
import { planRelease, type ReleaseGroup, type ReleaseMember, type ReleasePlan } from '../engine/releasePlan.js';
import { runCommand, type CommandContext, type ContextFactory } from './context.js';

/** Reads a file of the repository, by its path relative to the repository root. */
export type RepoFileReader = (ctx: CommandContext, path: string) => Promise<string>;

/**
 * Reads the file in the main checkout, the root the context knows (`repoRoot`), or in the current directory
 * when it knows none. The path was checked to stay inside the repository before it gets here.
 */
const readFromCheckout: RepoFileReader = (ctx, path) => readFile(join(ctx.repoRoot ?? process.cwd(), path), 'utf8');

/** `#31, #32` */
const issueList = (issues: readonly number[]): string => issues.map(issue => `#${issue}`).join(', ');

/** The types in the order the plan names them: features first, as in a changelog, then the others by name. */
function typeOrder(members: readonly ReleaseMember[]): string[] {
  const kinds = [...new Set(members.map(member => member.type))].sort();
  return [...kinds.filter(kind => kind === 'feature'), ...kinds.filter(kind => kind !== 'feature')];
}

function memberLines(members: readonly ReleaseMember[]): string[] {
  const lines = [`Members (${members.length})`];
  for (const kind of typeOrder(members)) {
    const ofKind = members.filter(member => member.type === kind);
    lines.push(`  ${kind} (${ofKind.length})`);
    for (const member of ofKind) lines.push(`    #${member.issue} ${member.title} (waits on: ${member.targets.join(', ')})`);
  }
  return lines;
}

function groupLine(group: ReleaseGroup): string {
  const holding = group.state === 'holding' ? ` ${issueList(group.holding)}` : '';
  return `  #${group.issue} ${group.title}: ${group.state}${holding}`;
}

/** What holds the release: each holding group, with the members that hold it. */
function heldLines(groups: readonly ReleaseGroup[]): string[] {
  return [
    ...groups
      .filter(group => group.state === 'holding')
      .map(
        group =>
          `Held by group #${group.issue} ${group.title}: ${issueList(group.holding)} merged without "inert: true" in a stored Ready record and the group is not finished.`,
      ),
    'No milestone was written.',
  ];
}

/**
 * The plan as text: the version and why, the members by type with the targets they wait on, the groups
 * (complete, inert, or holding with the issues that hold it), the milestone when the plan wrote one, and
 * either "Ready for a candidate." or what holds the release. A plan with no member is one line.
 */
export function describeReleasePlan(plan: ReleasePlan): string {
  if (plan.members.length === 0) return plan.reason;
  const blocks = [
    [`Release plan: ${plan.current} -> ${plan.version} (${plan.reason})`],
    memberLines(plan.members),
  ];
  if (plan.groups.length > 0) blocks.push([`Groups (${plan.groups.length})`, ...plan.groups.map(groupLine)]);
  if (plan.milestone !== undefined) blocks.push([`Milestone: ${plan.milestone.title} (#${plan.milestone.number})`]);
  blocks.push(plan.held ? heldLines(plan.groups) : ['Ready for a candidate.']);
  return blocks.map(lines => lines.join('\n')).join('\n\n');
}

/**
 * Registers `sdlc release plan [--release-version <x.y.z>] [--json]`. `readRepoFile` reads the version file;
 * by default it is read from the root of the main checkout.
 *
 * The version is not `--version`: commander gives that option to the program (`sdlc --version`) wherever it
 * stands on the command line, so `sdlc release plan --version 1.0.0` would print the version of the kit.
 */
export function registerReleaseCommand(
  program: Command,
  makeContext: ContextFactory,
  readRepoFile: RepoFileReader = readFromCheckout,
): void {
  const release = program.command('release').description('Plan a batched release of the tasks that wait on a release target');

  release
    .command('plan')
    .description('Show what the next release ships: its version, members and groups; writes the milestone, exits 1 when held')
    .option('--release-version <x.y.z>', 'the version to release, when the bump of the member types is not the one you want')
    .option('--json', 'print machine-readable JSON')
    .action(async (options: { releaseVersion?: string; json?: boolean }) => {
      await runCommand(
        makeContext,
        options,
        async ctx => {
          const plan = await planRelease(ctx, {
            ...(options.releaseVersion !== undefined && { version: options.releaseVersion }),
            readFile: path => readRepoFile(ctx, path),
            write: true,
          });
          // A held plan is an answer, not a failure: it is printed, and the exit code says it is not ready.
          if (plan.held) process.exitCode = 1;
          return plan;
        },
        describeReleasePlan,
      );
    });
}
