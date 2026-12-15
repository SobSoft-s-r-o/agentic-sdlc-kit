import { isDeepStrictEqual } from 'node:util';
import type { Command } from 'commander';
import { applyEvent, revokedEntry } from '../core/stateMachine.js';
import { shortSha } from '../core/text.js';
import type { EvidenceKind, HeadEvidenceKind, TaskState } from '../core/types.js';
import {
  commit,
  commitLoaded,
  describeState,
  loadTask,
  parseChoice,
  parseEvidenceKind,
  parseIssueNumber,
  persist,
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

/** The longest reason a revocation takes, in characters: it is kept on the task and printed in a refusal. */
const MAX_REASON_LENGTH = 300;

/**
 * A character that has no place in one visible line: a control character (the C0 and C1 controls: U+0000 to U+001F and
 * U+007F to U+009F, which hold the line break, NEL and CSI), a format character (the bidirectional overrides and isolates,
 * the zero-width characters, the byte order mark) and the line and paragraph separators U+2028 and U+2029.
 */
const CONTROL_CHARACTER = /[\p{Cc}\p{Cf}\u2028\u2029]/u;

/**
 * The reason of a revocation, trimmed: one line of at most 300 characters. It is kept on the task and repeated in
 * the refusal of later evidence, so it must not carry a line break or any other control or format character (one that
 * hides text or turns it around). Throws before anything is read or written.
 */
function checkedReason(reason: string): string {
  const trimmed = reason.trim();
  if (!trimmed) throw new Error('A revocation needs a reason: one line that says what the review found');
  const control = CONTROL_CHARACTER.exec(trimmed)?.[0];
  if (control !== undefined) {
    const code = (control.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0');
    throw new Error(`The reason must be one line: it has a control character (U+${code}). Write it on one line`);
  }
  const length = [...trimmed].length;
  if (length > MAX_REASON_LENGTH) {
    throw new Error(`The reason is too long: ${length} characters, at most ${MAX_REASON_LENGTH}. Shorten it`);
  }
  return trimmed;
}

/** What `revokeEvidence` did: the state, the commit it is about, and whether that commit was revoked before. */
export interface RevokeResult {
  state: TaskState;
  /** The head commit of the PR as GitHub gave it. */
  head: string;
  /** The kind was already revoked for that commit, so no entry was added. */
  already: boolean;
  /** How many records of that kind for that commit were removed. */
  removed: number;
}

/**
 * Revokes the review or security evidence of the head commit the PR has now: a later review of that commit said
 * `Verdict: changes`. The evidence recorded for the commit is removed, and the commit can never get that kind of
 * evidence again (`evidenceAdd` for it is refused), so `sdlc merge` cannot merge it. When nothing was recorded for
 * the commit the revocation is still recorded. The PR is read and linked as `evidenceAdd` does. The reason is
 * required, one line of at most 300 characters, and is checked before anything is read. A commit revoked before for
 * that kind gets no second entry, and nothing is written when nothing changed. Nothing is written when a check fails.
 */
export async function revokeEvidence(
  ctx: CommandContext,
  issue: number,
  input: { kind: HeadEvidenceKind; pr: number; reason: string },
): Promise<RevokeResult> {
  const reason = checkedReason(input.reason);

  const loaded = await loadTask(ctx, issue);
  const pr = await readLinkedPr(ctx, issue, input.pr);
  const before = loaded.task.state;
  const next = applyEvent(
    before,
    { kind: 'evidence_revoked', evidenceKind: input.kind, head: pr.headSha, reason },
    loaded.type,
    ctx.now(),
  );
  const result = {
    head: pr.headSha,
    already: revokedEntry(before, input.kind, pr.headSha) !== undefined,
    removed: before.evidence.length - next.evidence.length,
  };
  if (isDeepStrictEqual(next, before)) return { ...result, state: before };
  return { ...result, state: await persist(ctx, loaded, next) };
}

/** `revokeEvidence`, for the callers that only need the task's state afterwards. */
export async function evidenceRevoke(
  ctx: CommandContext,
  issue: number,
  input: { kind: HeadEvidenceKind; pr: number; reason: string },
): Promise<TaskState> {
  return (await revokeEvidence(ctx, issue, input)).state;
}

/**
 * Human output of a revocation: what was revoked, or that the commit already was (and how many records an older kit
 * recorded after it, which were removed now), then the state line, and when `sdlc merge` turned auto-merge on for the
 * PR and it has not merged, how to turn it off: auto-merge may still merge the commit whose evidence was revoked.
 */
function describeRevoked(result: RevokeResult, kind: HeadEvidenceKind, pr: number): string {
  const sha = shortSha(result.head);
  const removed =
    result.removed > 0 ? `; removed ${result.removed} evidence record${result.removed === 1 ? '' : 's'} recorded after it` : '';
  const headline = result.already
    ? `commit ${sha} is already revoked for ${kind} evidence (PR #${pr})${removed}`
    : `revoked ${kind} evidence for ${sha} (PR #${pr})`;
  const record = result.state.prs.find(entry => entry.number === pr);
  const autoMergeOn = record?.autoMergeHead !== undefined && record.mergeSha === undefined;
  const lines = [headline, describeState(result.state)];
  if (autoMergeOn) lines.push(`auto-merge is on: run "gh pr merge --disable-auto ${pr}"`);
  return lines.join('\n');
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
    .requiredOption('--reason <text>', 'one line of at most 300 characters that says what the review found')
    .option('--json', 'print machine-readable JSON')
    .action(async (issue: string, options: { kind: string; pr: string; reason: string; json?: boolean }) => {
      let result: RevokeResult | undefined;
      const kind = (): HeadEvidenceKind => parseChoice<HeadEvidenceKind>(options.kind, ['review', 'security'], 'evidence kind');
      await runCommand(
        makeContext,
        options,
        async ctx => {
          result = await revokeEvidence(ctx, parseIssueNumber(issue), {
            kind: kind(),
            pr: parseIssueNumber(options.pr, 'pull request number'),
            reason: options.reason,
          });
          return result.state;
        },
        () => describeRevoked(result!, kind(), parseIssueNumber(options.pr, 'pull request number')),
      );
    });
}
