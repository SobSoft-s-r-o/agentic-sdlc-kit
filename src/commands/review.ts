import type { Command } from 'commander';
import { targetByName } from '../config/schema.js';
import { findGate } from '../core/gate.js';
import { parsePrBody } from '../core/prBody.js';
import { applyEvent } from '../core/stateMachine.js';
import type { TaskEvent, TaskState } from '../core/types.js';
import {
  describeState,
  loadTask,
  parseIssueNumber,
  parseTargetList,
  persist,
  runCommand,
  shortSha,
  trackerStep,
  type CommandContext,
  type ContextFactory,
} from './context.js';

/**
 * Why the task has no passed `task` gate for `head`, or `undefined` when it has one (a run that
 * only skipped checks counts). `(the last one ran on <commit>)` is added when the newest run of the
 * gate was on another commit: the usual cause is a push after the run.
 */
function gateProblem(state: TaskState, head: string): string | undefined {
  const record = findGate(state, 'task', head);
  if (record?.passed) return undefined;
  const reason = record
    ? `the gate failed on ${shortSha(head)}`
    : `no gate run is recorded for ${shortSha(head)}`;
  // The newest run goes last (see the `gate_recorded` event).
  const last = state.gates?.filter(entry => entry.gate === 'task').at(-1);
  return last && last.head.toLowerCase() !== head.toLowerCase()
    ? `${reason} (the last one ran on ${shortSha(last.head)})`
    : reason;
}

/**
 * Hands the task over for review with pull request `pr`. The PR must be linked to the task
 * (`Related to #<issue>`); its `Scope:` line decides partial or final. Targets come from
 * `input.targets`, else from the PR's `Targets:` line, and must be configured targets when the
 * task type requires targets.
 *
 * A repository with a `quality` block also needs a passed `task` gate run recorded for the PR's head
 * commit, whatever the scope of the PR (`sdlc gate run`): `enforce` refuses the handoff, `observe`
 * hands over with a warning (printed once the write succeeded) and records a `gate-not-passed` gap in
 * the same write. Without a `quality` block the gate is not looked at. The handoff itself is checked
 * first in both modes, so a task that cannot be handed over reports why before any word about the gate.
 */
export async function reviewHandoff(
  ctx: CommandContext,
  issue: number,
  input: { pr: number; targets?: string[] },
): Promise<TaskState> {
  const loaded = await loadTask(ctx, issue);
  // Read directly: the PR search index can lag behind a PR opened moments ago.
  const pr = await trackerStep('getPr', issue, () => ctx.tracker.getPr(input.pr));
  if (!pr) throw new Error(`PR #${input.pr} was not found`);
  if (!parsePrBody(pr.body).issues.includes(issue)) {
    throw new Error(`PR #${input.pr} is not linked to #${issue} (add "Related to #${issue}" to its body)`);
  }

  const info = parsePrBody(pr.body);
  if (!info.scopeRecognized) {
    throw new Error(`PR #${pr.number} has a "Scope:" line with no recognised value (accepted: "Scope: partial", "Scope: final")`);
  }

  const targets = input.targets && input.targets.length > 0 ? input.targets : info.targets;
  if (loaded.type.targetsRequired) {
    for (const target of targets) targetByName(ctx.cfg, target);
  }

  const handoff: TaskEvent = { kind: 'review_handoff', pr: pr.number, scope: info.scope, targets };
  // Applied first, in both modes: it throws for what the rules do not allow (a done task, missing
  // evidence, no target), so the real blocker is named before any message about the gate.
  const handedOver = applyEvent(loaded.task.state, handoff, loaded.type, ctx.now());
  const problem = ctx.cfg.quality === undefined ? undefined : gateProblem(loaded.task.state, pr.headSha);
  if (problem === undefined) return persist(ctx, loaded, handedOver);

  if (ctx.cfg.mode === 'enforce') {
    throw new Error(
      `PR #${pr.number} of #${issue}: ${problem}; the PR head must be the commit the gate passed on: ` +
        "push your commits or pull the PR's so the worktree is at the PR head, " +
        `run \`sdlc gate run --task ${issue}\` there, and hand over again`,
    );
  }
  const gap: TaskEvent = {
    kind: 'gap_recorded',
    gaps: [
      { at: ctx.now(), rule: 'gate-not-passed', text: `PR #${pr.number}: ${problem}`, harness: 'cli', blocked: false },
    ],
  };
  const next = applyEvent(applyEvent(loaded.task.state, gap, loaded.type, ctx.now()), handoff, loaded.type, ctx.now());
  await persist(ctx, loaded, next);
  // After the write: a handoff that was not saved has nothing to warn of.
  ctx.err?.(`warning: PR #${pr.number}: ${problem}; handed over without a passed gate (observe mode)`);
  return next;
}

/** Registers `sdlc review handoff`. */
export function registerReviewCommand(program: Command, makeContext: ContextFactory): void {
  const review = program.command('review').description('Hand tasks over for review');

  review
    .command('handoff')
    .description('Hand the task over for review with a linked pull request')
    .argument('<issue>', 'issue number')
    .requiredOption('--pr <number>', 'pull request number; its body must say "Related to #<issue>"')
    .option('--targets <list>', "comma-separated targets; defaults to the PR body's Targets line")
    .option('--json', 'print machine-readable JSON')
    .action(async (issue: string, options: { pr: string; targets?: string; json?: boolean }) => {
      await runCommand(
        makeContext,
        options,
        ctx =>
          reviewHandoff(ctx, parseIssueNumber(issue), {
            pr: parseIssueNumber(options.pr, 'pull request number'),
            targets: options.targets === undefined ? undefined : parseTargetList(options.targets),
          }),
        describeState,
      );
    });
}
