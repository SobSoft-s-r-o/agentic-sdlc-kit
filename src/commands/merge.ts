import type { Command } from 'commander';
import { ConfigValidationError, loadConfigFromString, targetByName, type MergeConfig } from '../config/schema.js';
import { checkMergeGates, mergeSettingProblems, pickMergeMethod } from '../core/mergeGates.js';
import { parsePrBody } from '../core/prBody.js';
import { applyEvent, TransitionError } from '../core/stateMachine.js';
import { ConfigError } from '../core/taskTypes.js';
import { shortSha } from '../core/text.js';
import { CACHE_DIR, GAPS_FILE, isLoggedGap, readJsonLines } from '../hooks/localLog.js';
import { RELEASE_BRANCH_PREFIX, RELEASE_PR_BODY_PREFIX } from '../engine/releaseCandidate.js';
import { GAPS_SYNCING_FILE } from '../outbox/outbox.js';
import type { TaskState } from '../core/types.js';
import {
  CommandError,
  loadTask,
  parseIssueNumber,
  persist,
  readPr,
  reasonOf,
  runCommand,
  scopeProblem,
  trackerStep,
  unlinkedProblem,
  type CommandContext,
  type ContextFactory,
} from './context.js';

export type MergeResult = {
  issue: number;
  pr: number;
  /** Full sha of the PR head the gates were checked at (and auto-merge was turned on for). */
  head: string;
  outcome: 'auto_merge' | 'merged' | 'owner';
  /** Reasons, with outcome `owner`. */
  owner?: string[];
  /** The saved state, with `auto_merge` and `merged`. */
  state?: TaskState;
};

/** The owner reason of a release PR; with it, the agent hands nothing over (`describeMerge`). */
export const RELEASE_OWNER_REASON = "a release PR is the owner's merge";

/** The config file `sdlc merge` reads on the default branch. */
const CONFIG_FILE = 'sdlc.config.yaml';

/**
 * `merge_policy` and the `merge` block of `sdlc.config.yaml` on the default branch, as GitHub holds it: the checkout's
 * copy is the agent's to edit, so it never decides whether an agent may merge. A missing, unreadable or invalid file
 * is a `problem` (fail closed); the policy is then unknown.
 */
async function mainMergeConfig(
  ctx: CommandContext,
  branch: string,
): Promise<{ policy?: string; merge?: MergeConfig; problem?: string }> {
  let text: string | undefined;
  try {
    text = await ctx.tracker.readDefaultBranchFile(CONFIG_FILE);
  } catch (error) {
    return { problem: `cannot read ${CONFIG_FILE} on ${branch}: ${reasonOf(error)}` };
  }
  if (text === undefined) return { problem: `there is no ${CONFIG_FILE} on ${branch}` };
  try {
    const cfg = loadConfigFromString(text);
    return { policy: cfg.mergePolicy, merge: cfg.merge };
  } catch (error) {
    if (!(error instanceof ConfigValidationError)) throw error;
    return { problem: `${CONFIG_FILE} on ${branch} is not a valid config: ${error.message.split('\n').join(' ')}` };
  }
}

/**
 * Why the hooks' local log stops the merge, or `undefined`: a gap logged for `issue`, or for no task, that
 * `sdlc sync` has not written to the task yet (in `gaps.jsonl`, or taken into `gaps.jsonl.syncing` by a sync that
 * runs or died) is one the gates cannot see. The log lives in the main checkout (`ctx.repoRoot`), whichever worktree
 * runs the command. A missing file is an empty log; a file that cannot be read, or no main checkout, refuses.
 */
async function localGapProblem(ctx: CommandContext, issue: number): Promise<string | undefined> {
  const root = ctx.repoRoot;
  if (root === undefined) return 'cannot read the local gap log: no main checkout (run sdlc merge inside the repository)';
  let count = 0;
  for (const file of [GAPS_FILE, GAPS_SYNCING_FILE]) {
    try {
      const lines = await readJsonLines<unknown>(root, file);
      count += lines.filter(line => isLoggedGap(line) && (line.issue === undefined || line.issue === issue)).length;
    } catch (error) {
      return `cannot read the local gap log ${CACHE_DIR}/${file}: ${reasonOf(error)}`;
    }
  }
  return count > 0 ? `${count} gap(s) for #${issue} are only in the local log: run "sdlc sync", then "sdlc merge" again` : undefined;
}

/** A `TransitionError` or `ConfigError` as a problem to list; anything else is rethrown. */
function problemOf(error: unknown): string {
  if (error instanceof TransitionError || error instanceof ConfigError) return error.message;
  throw error;
}

/**
 * Turns GitHub auto-merge on for PR `input.pr` of task `issue`, behind the recorded merge gates. Only under
 * `merge_policy: agent_when_green` in `sdlc.config.yaml` on the default branch, which also gives the risk and security
 * paths: the checkout's config is the agent's to edit, so it decides neither (and a run with `--config` is refused).
 * Observe mode does not soften anything here.
 *
 * The PR (and its head sha) is read first, then its files, then the repository's merge settings; every check runs
 * against that one head, and auto-merge is turned on with exactly that head as `expectedHeadOid`, so GitHub refuses
 * the merge if the branch moved since. Nothing is written (no state, no comment, no auto-merge) unless every check
 * passes: a problem the agent can fix, or a repository setting, refuses; a reason only the owner can clear (a risk
 * path, an unsafe gap since the plan) returns outcome `owner` and leaves the merge to them. The enable is never
 * retried or queued: a failure (a timeout included) is reported. Once it is on, one write saves the handoff (when the
 * task is not in review with this PR yet) and the `auto_merge_enabled` event.
 */
export async function agentMerge(ctx: CommandContext, issue: number, input: { pr: number }): Promise<MergeResult> {
  const branch = ctx.cfg.github.defaultBranch;
  if (ctx.explicitConfig === true) {
    throw new Error(
      `sdlc merge does not take --config: it reads merge_policy and the merge block from ${CONFIG_FILE} on ${branch}; run it without --config`,
    );
  }
  const main = await mainMergeConfig(ctx, branch);
  if (main.policy !== undefined && main.policy !== 'agent_when_green') {
    throw new Error(
      `sdlc merge needs merge_policy: agent_when_green in ${CONFIG_FILE} on ${branch} (it is ${main.policy} there); the owner merges`,
    );
  }

  const loaded = await loadTask(ctx, issue);
  const pr = await readPr(ctx, issue, input.pr);
  const head = pr.headSha;
  const files = await trackerStep('listPrFiles', issue, () => ctx.tracker.listPrFiles(pr.number));
  const settings = await trackerStep('getMergeSettings', issue, () => ctx.tracker.getMergeSettings());
  const state = loaded.task.state;

  const problems: string[] = [];
  if (main.problem !== undefined) problems.push(main.problem);
  const localGaps = await localGapProblem(ctx, issue);
  if (localGaps !== undefined) problems.push(localGaps);
  const unlinked = unlinkedProblem(pr, issue);
  if (unlinked !== undefined) problems.push(unlinked);
  const badScope = scopeProblem(pr);
  if (badScope !== undefined) problems.push(badScope);
  if (pr.merged) problems.push(`PR #${pr.number} is merged already: run "sdlc reconcile --issue ${issue}"`);
  // The settings describe the default branch only: a PR into another branch is not one they cover.
  if (pr.baseRef !== branch) problems.push(`PR #${pr.number} targets ${pr.baseRef}, not ${branch}`);

  const info = parsePrBody(pr.body);
  if (loaded.type.targetsRequired) {
    for (const target of info.targets) {
      try {
        targetByName(ctx.cfg, target);
      } catch (error) {
        problems.push(problemOf(error));
      }
    }
  }

  // The whole new state is worked out before anything is written, so no transition can fail after the enable.
  let next: TaskState | undefined;
  try {
    const handOver = state.status !== 'in_review' || !state.prs.some(record => record.number === pr.number);
    const handedOver = handOver
      ? applyEvent(state, { kind: 'review_handoff', pr: pr.number, scope: info.scope, targets: info.targets }, loaded.type, ctx.now())
      : state;
    next = applyEvent(handedOver, { kind: 'auto_merge_enabled', pr: pr.number, head }, loaded.type, ctx.now());
  } catch (error) {
    problems.push(problemOf(error));
  }

  const gates = checkMergeGates({
    state,
    issue,
    pr: pr.number,
    head,
    files,
    riskPaths: main.merge?.riskPaths ?? [],
    securityPaths: main.merge?.securityPaths ?? [],
  });
  problems.push(...gates.missing);
  // The configured branch is the checkout's to edit: the contents read, the protection read and the base check above all
  // used it, so it must be the branch GitHub itself names as the default.
  if (settings.defaultBranch === undefined) {
    problems.push(`cannot read the default branch from the repository settings (${settings.unreadable.join(', ') || 'no reason given'})`);
  } else if (settings.defaultBranch !== branch) {
    problems.push(
      `the default branch on GitHub is ${settings.defaultBranch}, but ${CONFIG_FILE} says ${branch}: ` +
        'sdlc merge reads the merge policy from the default branch',
    );
  }
  problems.push(...mergeSettingProblems(settings, branch));
  const mergeMethod = pickMergeMethod(settings);
  // `mergeSettingProblems` already names a repository that allows no method at all.
  if (mergeMethod === undefined && settings.mergeMethods.length > 0) {
    problems.push('the repository allows none of the merge methods merge, squash, rebase');
  }

  // A release PR is never a task PR, even one whose body an agent edited to say `Related to` and `Scope: final`.
  const release = pr.body.trimStart().startsWith(RELEASE_PR_BODY_PREFIX) || pr.headRef?.startsWith(RELEASE_BRANCH_PREFIX) === true;
  const owner = release ? [RELEASE_OWNER_REASON, ...gates.owner] : gates.owner;

  if (problems.length > 0 || next === undefined || mergeMethod === undefined) {
    const lines = [...problems, ...owner].map(problem => `  - ${problem}`);
    throw new Error(`PR #${pr.number} of #${issue} was not merged; nothing was written:\n${lines.join('\n')}`);
  }
  if (owner.length > 0) return { issue, pr: pr.number, head, outcome: 'owner', owner };

  // Never retried: whether a failed or timed-out call left auto-merge on is GitHub's to say.
  const enabled = await trackerStep(
    'enableAutoMerge',
    issue,
    () => ctx.tracker.enableAutoMerge(pr.number, { expectedHeadOid: head, mergeMethod }),
    `nothing was written; check on GitHub whether auto-merge is on for PR #${pr.number} before running "sdlc merge" again`,
  );

  try {
    await persist(ctx, loaded, next);
  } catch (error) {
    // Only a failed state write leaves the state unsaved; after a later step the state is saved and reconcile
    // finishes the rest. Either way auto-merge is on already, so the message says how to turn it off.
    const unsaved = error instanceof CommandError && error.step === 'writeState';
    const disable = `gh pr merge --disable-auto ${pr.number}`;
    let what: string;
    if (enabled === 'merged') {
      if (!unsaved) throw error;
      what = `PR #${pr.number} was merged at ${head}, but the state of #${issue} was not saved: run "sdlc reconcile --issue ${issue}"`;
    } else if (unsaved) {
      what =
        `auto-merge is on for PR #${pr.number} at ${head}, but the state of #${issue} was not saved. ` +
        `If the gates no longer hold, run "${disable}" now; otherwise run "sdlc merge ${issue} --pr ${pr.number}" again ` +
        `(if GitHub says auto-merge is on already, run "${disable}" first)`;
    } else {
      what =
        `auto-merge is on for PR #${pr.number} at ${head} and the state of #${issue} is saved, but a later step failed: ` +
        `${reasonOf(error)}. If the gates no longer hold, run "${disable}".`;
      throw new Error(what, { cause: error });
    }
    throw new Error(`${what}\n  ${reasonOf(error)}`, { cause: error });
  }
  return { issue, pr: pr.number, head, outcome: enabled === 'merged' ? 'merged' : 'auto_merge', state: next };
}

/** One line for human output. */
export function describeMerge(result: MergeResult): string {
  const { issue, pr, head } = result;
  if (result.outcome === 'owner') {
    const reasons = result.owner ?? [];
    // A release PR is never handed over: `sdlc review handoff` refuses it, and the owner merges it.
    const next = reasons.includes(RELEASE_OWNER_REASON)
      ? 'The owner merges it; hand nothing over.'
      : `Hand it over with "sdlc review handoff ${issue} --pr ${pr}" and wait.`;
    return `PR #${pr} of #${issue} is the owner's merge: ${reasons.join('; ')}. ${next}`;
  }
  if (result.outcome === 'merged') {
    return `PR #${pr} of #${issue} was merged at ${shortSha(head)}; run "sdlc reconcile --issue ${issue}"`;
  }
  return `PR #${pr} of #${issue}: auto-merge is on at ${shortSha(head)}; GitHub merges it once the required checks pass`;
}

/** Registers `sdlc merge`. It is never queued for `sdlc sync`: the head it checks is read when it runs. */
export function registerMergeCommand(program: Command, makeContext: ContextFactory): void {
  program
    .command('merge')
    .description('Turn GitHub auto-merge on for a task PR once every recorded merge gate is met (merge_policy: agent_when_green)')
    .argument('<issue>', 'issue number')
    .requiredOption('--pr <number>', 'pull request number; its body must say "Related to #<issue>"')
    .option('--json', 'print machine-readable JSON')
    .action(async (issue: string, options: { pr: string; json?: boolean }) => {
      await runCommand(
        makeContext,
        options,
        ctx => agentMerge(ctx, parseIssueNumber(issue), { pr: parseIssueNumber(options.pr, 'pull request number') }),
        describeMerge,
      );
    });
}
