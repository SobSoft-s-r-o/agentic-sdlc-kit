import type { Command } from 'commander';
import { parsePrBody } from '../core/prBody.js';
import type { EvidenceKind, HeadEvidenceKind, TaskState } from '../core/types.js';
import {
  commit,
  commitLoaded,
  describeState,
  loadTask,
  parseEvidenceKind,
  parseIssueNumber,
  runCommand,
  trackerStep,
  type CommandContext,
  type ContextFactory,
} from './context.js';

const isHeadKind = (kind: EvidenceKind): kind is HeadEvidenceKind => kind === 'review' || kind === 'security';

/**
 * Records evidence on a task: a backup or a dry run (which a task type may require before review), or a
 * review or security check of a PR (`--pr`). The latter is bound to the head commit the PR has now, read
 * here, so a commit pushed after it makes it stale. The PR is read directly (not through the PR search,
 * which can lag) and its body must link the task (`Related to #<issue>`). Nothing is written when a
 * check fails.
 */
export async function evidenceAdd(
  ctx: CommandContext,
  issue: number,
  input: { kind: EvidenceKind; ref: string; pr?: number },
): Promise<TaskState> {
  const ref = input.ref.trim();
  if (!ref) throw new Error('Evidence needs a ref: a link, path or id that shows it');

  if (!isHeadKind(input.kind)) {
    if (input.pr !== undefined) throw new Error('--pr is only for --kind review or security');
    return commit(ctx, issue, { kind: 'evidence_added', evidenceKind: input.kind, ref });
  }

  const prNumber = input.pr;
  if (prNumber === undefined) {
    throw new Error(`--kind ${input.kind} needs --pr <number>: the evidence is bound to the PR's head commit`);
  }
  const loaded = await loadTask(ctx, issue);
  const pr = await trackerStep('getPr', issue, () => ctx.tracker.getPr(prNumber));
  if (!pr) throw new Error(`PR #${prNumber} was not found`);
  if (!parsePrBody(pr.body).issues.includes(issue)) {
    throw new Error(`PR #${prNumber} is not linked to #${issue} (add "Related to #${issue}" to its body)`);
  }
  return commitLoaded(ctx, loaded, { kind: 'evidence_added', evidenceKind: input.kind, ref, head: pr.headSha });
}

/** Registers `sdlc evidence add`. */
export function registerEvidenceCommand(program: Command, makeContext: ContextFactory): void {
  const evidence = program.command('evidence').description('Record evidence required before review or merge');

  evidence
    .command('add')
    .description('Record evidence: a backup, a dry run, or a review or security check of a PR head')
    .argument('<issue>', 'issue number')
    .requiredOption('--kind <kind>', 'backup, dry_run, review or security')
    .requiredOption('--ref <text>', 'link, path or id that shows the evidence')
    .option(
      '--pr <number>',
      'pull request whose head commit the review or security evidence covers (needed for those kinds); its body must say "Related to #<issue>"',
    )
    .option('--json', 'print machine-readable JSON')
    .action(async (issue: string, options: { kind: string; ref: string; pr?: string; json?: boolean }) => {
      await runCommand(
        makeContext,
        options,
        ctx =>
          evidenceAdd(ctx, parseIssueNumber(issue), {
            kind: parseEvidenceKind(options.kind),
            ref: options.ref,
            ...(options.pr !== undefined && { pr: parseIssueNumber(options.pr, 'pull request number') }),
          }),
        describeState,
      );
    });
}
