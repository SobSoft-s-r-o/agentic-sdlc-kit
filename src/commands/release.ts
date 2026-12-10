import type { Command } from 'commander';
import {
  releaseCandidate,
  type ReleaseCandidate,
  type ReleaseContext,
  type ReleaseContextFactory,
} from '../engine/releaseCandidate.js';
import { planRelease, type ReleaseGroup, type ReleaseMember, type ReleasePlan } from '../engine/releasePlan.js';
import { runCommand, shortSha } from './context.js';

/**
 * The reader of the release files: `git fetch origin` once, then each file as `origin/<default branch>` has it
 * (`git show origin/<default>:<path>`), so the version and the milestone never depend on a stale or dirty
 * checkout. The path was checked to stay inside the repository before it gets here.
 */
export function originReader(ctx: ReleaseContext): (path: string) => Promise<string> {
  let fetched: Promise<void> | undefined;
  const fetch = async (): Promise<void> => {
    const result = await ctx.git(['fetch', 'origin']);
    if (result.code !== 0) {
      throw new Error(`git fetch origin failed: ${result.stderr.trim().split('\n')[0] || `exit ${result.code}`}`);
    }
  };
  return async path => {
    fetched ??= fetch();
    await fetched;
    const result = await ctx.git(['show', `origin/${ctx.cfg.github.defaultBranch}:${path}`]);
    if (result.code !== 0) throw new Error(result.stderr.trim().split('\n')[0] || `git show exited ${result.code}`);
    return result.stdout;
  };
}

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

/** The candidate as text: the PR and whether it was opened or updated, the branch and base, the gate, a closed PR. */
export function describeReleaseCandidate(result: ReleaseCandidate): string {
  const lines = [
    `Release v${result.version}: ${result.created ? 'opened' : 'updated'} PR #${result.pr.number} ${result.pr.url}`,
    `built on ${result.branch} from ${shortSha(result.base)}${result.committed ? '' : ' (no new release commit: the files were up to date)'}`,
    `Gate: ${result.gateSummary}`,
  ];
  if (result.closedPr !== undefined) lines.push(`Closed PR #${result.closedPr} of an earlier version; its branch is kept.`);
  if (result.gate === 'failed') lines.push('The release gate failed: fix it on the default branch, then run sdlc release candidate again.');
  lines.push('The owner reviews and merges the PR.');
  return lines.join('\n');
}

/**
 * Registers `sdlc release plan [--release-version <x.y.z>] [--json]` and `sdlc release candidate
 * [--release-version <x.y.z>] [--json]`. Both read the version file from `origin/<default branch>` (`originReader`).
 *
 * The version is not `--version`: commander gives that option to the program (`sdlc --version`) wherever it
 * stands on the command line, so `sdlc release plan --version 1.0.0` would print the version of the kit.
 */
export function registerReleaseCommand(program: Command, makeContext: ReleaseContextFactory): void {
  const release = program.command('release').description('Plan and cut a batched release of the tasks that wait on a release target');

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
            readFile: originReader(ctx),
            git: ctx.git,
            write: true,
          });
          // A held plan is an answer, not a failure: it is printed, and the exit code says it is not ready.
          if (plan.held) process.exitCode = 1;
          return plan;
        },
        describeReleasePlan,
      );
    });

  release
    .command('candidate')
    .description('Build the release branch, run the release gate, and open or update the release PR; exits 1 when the gate fails')
    .option('--release-version <x.y.z>', 'the version to release, when the bump of the member types is not the one you want')
    .option('--json', 'print machine-readable JSON')
    .action(async (options: { releaseVersion?: string; json?: boolean }) => {
      await runCommand(
        makeContext,
        options,
        async ctx => {
          const result = await releaseCandidate(ctx, {
            ...(options.releaseVersion !== undefined && { version: options.releaseVersion }),
            readFile: originReader(ctx),
          });
          // The PR is open either way; the exit code says the gate did not pass.
          if (result.gate === 'failed') process.exitCode = 1;
          return result;
        },
        describeReleaseCandidate,
      );
    });
}
