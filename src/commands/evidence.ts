import type { Command } from 'commander';
import type { EvidenceKind, HeadEvidenceKind, TaskState } from '../core/types.js';
import {
  commit,
  commitLoaded,
  describeState,
  loadTask,
  parseChoice,
  parseEvidenceKind,
  parseIssueNumber,
  readLinkedPr,
  runCommand,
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
  const pr = await readLinkedPr(ctx, issue, prNumber);
  return commitLoaded(ctx, loaded, { kind: 'evidence_added', evidenceKind: input.kind, ref, head: pr.headSha });
}

/**
 * Revokes the review or security evidence of the head commit the PR has now: a later review of that commit said
 * `Verdict: changes`. The evidence recorded for the commit is removed, and the commit can never get that kind of
 * evidence again (`evidenceAdd` for it is refused), so `sdlc merge` cannot merge it. When nothing was recorded for
 * the commit the revocation is still recorded. The PR is read and linked as `evidenceAdd` does; a reason is
 * required. Nothing is written when a check fails.
 */
export async function evidenceRevoke(
  ctx: CommandContext,
  issue: number,
  input: { kind: HeadEvidenceKind; pr: number; reason: string },
): Promise<TaskState> {
  const reason = input.reason.trim();
  if (!reason) throw new Error('A revocation needs a reason: one line that says what the review found');

  const loaded = await loadTask(ctx, issue);
  const pr = await readLinkedPr(ctx, issue, input.pr);
  return commitLoaded(ctx, loaded, { kind: 'evidence_revoked', evidenceKind: input.kind, head: pr.headSha, reason });
}

/**
 * One line for human output, and when `sdlc merge` turned auto-merge on for the PR and it has not merged, how to
 * turn it off: auto-merge may still merge the commit whose evidence was just revoked.
 */
function describeRevoked(state: TaskState, pr: number): string {
  const record = state.prs.find(entry => entry.number === pr);
  const autoMergeOn = record?.autoMergeHead !== undefined && record.mergeSha === undefined;
  const line = describeState(state);
  return autoMergeOn ? `${line}\nauto-merge is on: run "gh pr merge --disable-auto ${pr}"` : line;
}

/** Registers `sdlc evidence add` and `sdlc evidence revoke`. */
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

  evidence
    .command('revoke')
    .description('Revoke the review or security evidence of the PR head commit after a "changes" verdict')
    .argument('<issue>', 'issue number')
    .requiredOption('--kind <kind>', 'review or security')
    .requiredOption('--pr <number>', 'pull request whose current head commit is revoked; its body must say "Related to #<issue>"')
    .requiredOption('--reason <text>', 'one line that says what the review found')
    .option('--json', 'print machine-readable JSON')
    .action(async (issue: string, options: { kind: string; pr: string; reason: string; json?: boolean }) => {
      await runCommand(
        makeContext,
        options,
        ctx =>
          evidenceRevoke(ctx, parseIssueNumber(issue), {
            kind: parseChoice<HeadEvidenceKind>(options.kind, ['review', 'security'], 'evidence kind'),
            pr: parseIssueNumber(options.pr, 'pull request number'),
            reason: options.reason,
          }),
        state => describeRevoked(state, parseIssueNumber(options.pr, 'pull request number')),
      );
    });
}
