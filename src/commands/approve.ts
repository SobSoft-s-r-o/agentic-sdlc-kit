import { pendingDecision } from '../core/pendingDecision.js';
import type { Command } from 'commander';
import {
  APPROVAL_ACTIONS,
  approvalEvent,
  ApprovalRefusedError,
  assertApprovalFits,
  finalMergeTime,
  normalizeCommentUrl,
  PR_BODY_EDITED_MESSAGE,
  prBodyEditedAfter,
  recordedRefs,
  validateCommentApproval,
  type ApprovalAction,
} from '../core/approvals.js';
import { parsePrBody } from '../core/prBody.js';
import { provePrompt, quoteForIssue } from '../core/promptProof.js';
import { renderCancelReport } from '../core/summary.js';
import { typeRegistry } from '../config/schema.js';
import type { Approval, Phase, TaskState, TaskTypeDef } from '../core/types.js';
import { PROMPTS_FILE, readJsonLines, type LoggedPrompt } from '../hooks/localLog.js';
import { promptApprover, promptRefOfHash } from '../hooks/session.js';
import { HOOK_HARNESSES } from '../hooks/types.js';
import type { IssueComment, PrInfo } from '../tracker/types.js';
import {
  commitLoaded,
  describeState,
  loadTask,
  parseChoice,
  parseIssueNumber,
  parsePhase,
  readyHint,
  runCommand,
  trackerStep,
  type CommandContext,
  type ContextFactory,
  type LoadedTask,
} from './context.js';
import { readAllStdin } from './githook.js';

export { APPROVAL_ACTIONS, type ApprovalAction };

export interface ApproveInput {
  action: ApprovalAction;
  /** `approve` only: the phase to approve; defaults to the task's current phase. */
  phase?: Phase;
  /** `cancel` only. */
  reason?: string;
  /** An owner's comment on the task issue or one of its PRs; mutually exclusive with `unverified`. */
  commentUrl?: string;
  /** Records the approval without proof; observe mode only. */
  unverified?: boolean;
  /**
   * The owner's decision as the agent judged it from their prompt: `key` names the prompt in the
   * prompt log (the id the prompt hook handed the agent) and `text` is the prompt as the agent has
   * it. The decision is recorded only when `provePrompt` shows the text is that prompt, fresh and the
   * owner's latest. A source of its own: not together with `commentUrl` or `unverified`.
   */
  fromPrompt?: { key: string; text: string };
}

/** The thread (issue or PR number) a comment URL points into, when the URL says. */
const threadOf = (url: string): number | undefined => {
  const match = /\/(?:issues|pull)\/(\d+)#issuecomment-/.exec(url);
  return match ? Number(match[1]) : undefined;
};

/**
 * Throws unless a comment made at `commentAt` on `pr` can speak for `issue`: the PR's body must not
 * have been edited after the comment (it may have been re-pointed to this task since: an
 * `ApprovalRefusedError`), and must link `issue` and no other task, or the command cannot be told to
 * be meant for this one.
 */
export function assertPrSpeaksFor(pr: PrInfo, issue: number, url: string, commentAt: string): void {
  if (prBodyEditedAfter(pr, commentAt)) throw new ApprovalRefusedError(PR_BODY_EDITED_MESSAGE);
  const linked = parsePrBody(pr.body).issues;
  if (!linked.includes(issue)) throw new Error(`comment ${url} is on PR #${pr.number}, which is not linked to #${issue}`);
  if (linked.length > 1) {
    throw new Error(
      `PR #${pr.number} links several tasks (${linked.map(n => `#${n}`).join(', ')}); post the command on the task issue`,
    );
  }
}

/**
 * The comment `url` on the task issue or one of its PRs. When the URL names a PR, that PR is read
 * directly (no search index) and must link this task only, with a body not edited after the comment
 * (`assertPrSpeaksFor`); otherwise the issue is searched, then the task's PRs.
 */
export async function findComment(
  ctx: CommandContext,
  issue: number,
  url: string,
  listPrs: () => Promise<PrInfo[]>,
): Promise<IssueComment> {
  const wanted = normalizeCommentUrl(url);
  const onThread = async (thread: number): Promise<IssueComment | undefined> => {
    const comments = await trackerStep('listComments', issue, () => ctx.tracker.listComments(thread));
    return comments.find(comment => normalizeCommentUrl(comment.url) === wanted);
  };
  const notFound = (): Error => new Error(`comment ${url} was not found on #${issue} or its pull requests`);

  const thread = threadOf(url);
  if (thread !== undefined && thread !== issue) {
    const pr = await trackerStep('getPr', issue, () => ctx.tracker.getPr(thread));
    if (!pr) throw notFound();
    const found = await onThread(thread);
    if (!found) throw notFound();
    assertPrSpeaksFor(pr, issue, url, found.createdAt);
    return found;
  }

  const onIssue = await onThread(issue);
  if (onIssue) return onIssue;
  if (thread !== undefined) throw notFound();
  for (const pr of await listPrs()) {
    const onPr = await onThread(pr.number);
    if (onPr) {
      assertPrSpeaksFor(pr, issue, url, onPr.createdAt);
      return onPr;
    }
  }
  throw notFound();
}

/** Milliseconds of `iso`, `undefined` when it is missing or not a date. */
const msOf = (iso: string | undefined): number | undefined => {
  const ms = Date.parse(iso ?? '');
  return Number.isNaN(ms) ? undefined : ms;
};

/**
 * When an approval recorded without proof (`--unverified`) counts as made. The state machine needs
 * it strictly after what it acts on (a stage's `publishedAt`, the `resultPublishedAt`, the
 * `reopenedAt`). The first two are GitHub's stamps, so a local clock behind GitHub's would refuse a
 * legitimate approval; `reopenedAt` is stamped by the local clock of whoever reopened the task
 * (`commitLoaded` passes `ctx.now()`), so it can be skewed either way. This is `now` when `now` is
 * past every such stamp, and otherwise one millisecond after the newest. Because the newest of all
 * the stamps is taken, the approval is never placed before anything it approves, whatever the skew
 * of any clock. A stamp that is not a date is ignored.
 */
export function unverifiedAt(state: TaskState, now: string): string {
  const stamps = [
    ...Object.values(state.stages).map(stage => stage?.publishedAt),
    state.resultPublishedAt,
    state.reopenedAt,
  ]
    .map(msOf)
    .filter((ms): ms is number => ms !== undefined);
  if (stamps.length === 0) return now;
  const newest = Math.max(...stamps);
  const local = msOf(now);
  return local !== undefined && local > newest ? now : new Date(newest + 1).toISOString();
}

/**
 * Records `approval` as the owner's decision `input.action` on the task: the state-machine event,
 * written like any other (`commitLoaded`). The caller has already established where the approval
 * comes from and that it is genuine; this only applies it. The task is read here unless the caller
 * already has it (`loaded`, so a caller that looked at the state first does not read it twice).
 * `phase` defaults to the task's current phase and only matters for `approve`; `cancel` needs a
 * reason and posts the cancel report before the state is written. `input.comment`, when given, is
 * posted on the issue first of all, also before the state is written: a refused or failed decision
 * leaves no comment behind it, and a failed write leaves the comment and says so.
 */
export async function applyApproval(
  ctx: CommandContext,
  issue: number,
  input: { action: ApprovalAction; phase?: Phase; reason?: string; comment?: string },
  approval: Approval,
  loaded?: LoadedTask,
): Promise<TaskState> {
  const { action, comment } = input;
  const task = loaded ?? (await loadTask(ctx, issue));
  const phase = input.phase ?? task.task.state.phase;
  const reason = input.reason?.trim() ?? '';
  if (action === 'cancel' && !reason) throw new Error('cancel needs a reason (--reason <text>)');

  const posts = [
    ...(comment === undefined ? [] : ['the comment']),
    ...(action === 'cancel' ? ['the cancel report'] : []),
  ];
  const post = (body: string): Promise<unknown> =>
    trackerStep('postComment', issue, () => ctx.tracker.postComment(issue, body), 'the state was not changed');
  return commitLoaded(ctx, task, approvalEvent(action, phase, reason, approval), {
    beforeWrite:
      posts.length === 0
        ? undefined
        : async next => {
            if (comment !== undefined) await post(comment);
            if (action === 'cancel') await post(renderCancelReport(next));
          },
    writeHint:
      posts.length === 0
        ? undefined
        : `${posts.join(' and ')} ${posts.length > 1 ? 'were' : 'was'} posted; the state was not changed`,
  });
}

const PROMPT_IS_ALONE = '--from-prompt is a source of its own: do not combine it with --comment-url or --unverified';

/** Throws when `--from-prompt` is given together with another source of the approval. */
function assertPromptIsAlone(fromPrompt: boolean, otherSource: boolean): void {
  if (fromPrompt && otherSource) throw new Error(PROMPT_IS_ALONE);
}

/** What a prompt must be later than to speak for a decision, and what to call it in the refusal. */
interface PromptFloor {
  at: string;
  what: string;
}

/** The dates among `times`, as given: a missing time or one that is not a date is left out. */
const dated = (times: readonly (string | undefined)[]): string[] =>
  times.filter((time): time is string => msOf(time) !== undefined);

/**
 * The floor of a `cancel` by prompt. The owner can cancel at any time, so no publish speaks for it,
 * yet a prompt written before the task existed must not be able to cancel it: a session the owner
 * left days ago still has a newest prompt. The state has no creation stamp, so the task's start is
 * the earliest time it records (a published stage, evidence, a type change, the result, the merge);
 * a task reopened since is dated by the reopen if that is later. A stage published again keeps only
 * its latest time, so the start can only come out late, which makes the floor stricter, never laxer.
 * `undefined` when the state records no time at all (a task just created): there is nothing to show
 * a prompt newer than.
 */
function cancelFloor(state: TaskState): PromptFloor | undefined {
  const [started] = dated([
    ...Object.values(state.stages).map(stage => stage?.publishedAt),
    ...state.evidence.map(item => item.at),
    ...(state.typeChanges ?? []).map(change => change.at),
    state.resultPublishedAt,
    state.finalMergedAt,
  ]).sort((a, b) => Date.parse(a) - Date.parse(b));
  const [reopened] = dated([state.reopenedAt]);
  if (reopened !== undefined && (started === undefined || msOf(reopened)! >= msOf(started)!)) {
    return { at: reopened, what: 'the reopen of the task' };
  }
  return started === undefined ? undefined : { at: started, what: 'the start of the task' };
}

/**
 * What a prompt must be later than to speak for `action`: the published stage (`approve`), the
 * published result (`accept`), the merge of the final PR (`ran`), the start or the last reopen of
 * the task (`cancel`). `undefined` means there is nothing to date the prompt against: the thing was
 * never published or merged, or the task has no recorded time.
 */
function promptFloor(state: TaskState, action: ApprovalAction, phase: Phase): PromptFloor | undefined {
  const floor = (at: string | undefined, what: string): PromptFloor | undefined =>
    at === undefined ? undefined : { at, what };
  switch (action) {
    case 'approve':
      return floor(state.stages[phase]?.publishedAt, 'the published revision');
    case 'accept':
      return floor(state.resultPublishedAt, 'the published result');
    case 'ran':
      return floor(state.finalMergedAt, 'the merge of the final PR');
    case 'cancel':
      return cancelFloor(state);
  }
}

/** The first line of the issue comment that quotes the owner: which decision, on what. */
function promptCommentHeading(state: TaskState, action: ApprovalAction, phase: Phase): string {
  switch (action) {
    case 'approve': {
      const revision = state.stages[phase]?.revision;
      return `Owner's approve of ${phase}${revision === undefined ? '' : ` (revision ${revision})`}, from the prompt:`;
    }
    case 'accept':
      return "Owner's accept of the result, from the prompt:";
    case 'ran':
      return "Owner's confirmation that the run was done (ran), from the prompt:";
    case 'cancel':
      return "Owner's cancel of the task, from the prompt:";
  }
}

/**
 * The owner's decision as the agent judged it from a free-form prompt (`--from-prompt`). The kit
 * cannot read intent, so it proves provenance: the text is a prompt the prompt hook recorded for a
 * human (`provePrompt`: fresh, the owner's latest of the session, later than what it decides on), and
 * it is not already recorded as a decision (the reference is the hook's own for the same prompt, so
 * either route counts a prompt once). The decision is recorded with source `prompt-judged`, at the
 * time of the prompt, and the issue gets a comment quoting the owner (`quoteForIssue`), posted first.
 * The prompt text goes nowhere else: not into the prompt log, not into the state.
 */
async function approveFromPrompt(
  ctx: CommandContext,
  loaded: LoadedTask,
  input: { action: ApprovalAction; phase: Phase; reason: string },
  prompt: { key: string; text: string },
): Promise<TaskState> {
  const { action, phase, reason } = input;
  const { issue, state } = loaded.task;
  // Both are known before anything is read or posted: a refusal leaves no comment behind it.
  if (action === 'cancel' && !reason) throw new Error('cancel needs a reason (--reason <text>)');
  // A free-form "yes" answers the decision the task waits for, never another one (`cancel` answers none).
  if (action !== 'cancel') {
    const pending = pendingDecision(state, loaded.type);
    if (pending !== action) {
      throw new ApprovalRefusedError(
        pending === undefined
          ? `#${issue} waits for no owner decision, so a prompt cannot ${action} it`
          : `#${issue} waits for the owner's ${pending}, not ${action}`,
      );
    }
  }
  const floor = promptFloor(state, action, phase);
  if (floor === undefined) {
    throw new ApprovalRefusedError(
      action === 'cancel'
        ? `nothing is recorded for #${issue} yet that dates the task, so a prompt cannot be shown to be newer than it; record the cancel from the owner's comment (--comment-url) instead`
        : `nothing is published or merged for #${issue} that a prompt could ${action}`,
    );
  }
  if (ctx.repoRoot === undefined) {
    throw new ApprovalRefusedError('cannot find the prompt log: run sdlc inside the repository whose prompts these are');
  }

  const records = await readJsonLines<LoggedPrompt>(ctx.repoRoot, PROMPTS_FILE);
  const proof = provePrompt(records, prompt.key, prompt.text, floor.at, floor.what);
  if ('refused' in proof) throw new ApprovalRefusedError(proof.refused);
  const { record } = proof;
  const harness = HOOK_HARNESSES.find(known => known === record.harness);
  if (harness === undefined) throw new ApprovalRefusedError(`the record of the prompt ${prompt.key} is malformed`);

  const ref = promptRefOfHash(
    harness,
    record.sessionId,
    record.promptId,
    action === 'approve' ? `approve-${phase}` : action,
    record.sha256,
  );
  if (recordedRefs(state).has(normalizeCommentUrl(ref))) {
    throw new Error(`the prompt ${prompt.key} is already recorded as an approval of #${issue}`);
  }

  // As the hook does: with one owner the prompt is theirs, whatever login the tool runs as.
  const login =
    ctx.cfg.owners.length === 1
      ? undefined
      : await trackerStep('authenticatedLogin', undefined, () => ctx.tracker.authenticatedLogin());
  const approver = promptApprover(ctx.cfg, login);
  if ('refused' in approver) throw new ApprovalRefusedError(approver.refused);

  return applyApproval(
    ctx,
    issue,
    {
      action,
      phase,
      reason,
      comment: `${promptCommentHeading(state, action, phase)}\n\n${quoteForIssue(prompt.text)}`,
    },
    { source: 'prompt-judged', ref, by: approver.by, at: record.at },
    loaded,
  );
}

/**
 * Records an owner decision on the task: `approve` a published stage, `accept` the published result,
 * confirm the production-data run (`ran`) or `cancel`. The decision needs a source: an owner's
 * `commentUrl`, `unverified` (observe mode only), or a `fromPrompt` the agent judged to be the
 * owner's decision (`approveFromPrompt`; either mode). The comment must be that command (`/approve`,
 * `/accept`, `/ran`, `/cancel <reason>`), never edited after posting, and newer than what it acts
 * on. A comment by the tool's own login is the agent approving itself: refused in enforce mode,
 * recorded as unverified in observe mode. `cancel` needs a reason, from `input.reason` or else the
 * comment, and posts the cancel report before the state is written.
 */
export async function approve(ctx: CommandContext, issue: number, input: ApproveInput): Promise<TaskState> {
  const { action, commentUrl, unverified = false, fromPrompt } = input;
  assertPromptIsAlone(fromPrompt !== undefined, commentUrl !== undefined || unverified);
  if (commentUrl !== undefined && unverified) throw new Error('Use either --comment-url or --unverified, not both');
  if (unverified && ctx.cfg.mode !== 'observe') {
    throw new Error('unverified approvals are not allowed in enforce mode');
  }
  if (commentUrl === undefined && !unverified && fromPrompt === undefined) {
    throw new Error('An approval needs --comment-url <url>, or --unverified in observe mode');
  }

  const loaded = await loadTask(ctx, issue);
  const { state } = loaded.task;
  const phase = input.phase ?? state.phase;
  let reason = input.reason?.trim() ?? '';

  // Fail on anything but timing (not published, wrong task type, done) before looking up comments.
  assertApprovalFits(state, loaded.type, action, phase, reason);

  if (fromPrompt !== undefined) return approveFromPrompt(ctx, loaded, { action, phase, reason }, fromPrompt);

  let prsRead: Promise<PrInfo[]> | undefined;
  const listPrs = (): Promise<PrInfo[]> =>
    (prsRead ??= trackerStep('listTaskPrs', issue, () => ctx.tracker.listTaskPrs(issue)));

  let approval: Approval;
  if (commentUrl === undefined) {
    const login = await trackerStep('authenticatedLogin', undefined, () => ctx.tracker.authenticatedLogin());
    approval = { source: 'unverified', ref: 'unverified', by: login ?? 'unknown', at: unverifiedAt(state, ctx.now()) };
  } else {
    // One comment is one decision: reconcile skips a recorded comment, and so must this.
    if (recordedRefs(state).has(normalizeCommentUrl(commentUrl))) {
      throw new Error(`comment ${commentUrl} is already recorded as an approval of #${issue}`);
    }
    const comment = await findComment(ctx, issue, commentUrl, listPrs);
    const checked = await validateCommentApproval({
      comment,
      action,
      issue,
      phase,
      state,
      cfg: ctx.cfg,
      login: () => trackerStep('authenticatedLogin', undefined, () => ctx.tracker.authenticatedLogin()),
      finalMergedAt: async () => finalMergeTime(state, await listPrs()),
    });
    approval = checked.approval;
    if (!reason) reason = checked.command.reason ?? '';
  }

  return applyApproval(ctx, issue, { action, phase, reason }, approval, loaded);
}

/** The state line; a task the approval left Ready gets a second line that says how to pull it. */
const describeApproval = (state: TaskState, types: ReadonlyMap<string, TaskTypeDef>): string =>
  state.status === 'ready' ? `${describeState(state)}\n${readyHint(state, types.get(state.type))}` : describeState(state);

/**
 * The prompt for `--from-prompt <key>`: the key and all of stdin, as UTF-8. The other sources are
 * refused first, so a refused command never waits for stdin.
 */
async function promptFromStdin(
  key: string,
  options: { commentUrl?: string; unverified?: boolean },
  readStdin: () => Promise<string>,
): Promise<{ key: string; text: string }> {
  assertPromptIsAlone(true, options.commentUrl !== undefined || options.unverified === true);
  return { key, text: await readStdin() };
}

/** Registers `sdlc approve <issue> <action>`. `readStdin` gives the prompt text for `--from-prompt`. */
export function registerApproveCommand(
  program: Command,
  makeContext: ContextFactory,
  readStdin: () => Promise<string> = () => readAllStdin(),
): void {
  program
    .command('approve')
    .description('Record an owner decision: approve a stage, accept a result, confirm a run or cancel')
    .argument('<issue>', 'issue number')
    .argument('<action>', `one of: ${APPROVAL_ACTIONS.join(', ')}`)
    .option('--phase <phase>', 'approve: the phase to approve (default: the current phase)')
    .option('--reason <text>', 'cancel: why the task is cancelled')
    .option('--comment-url <url>', "URL of the owner's comment on the issue or one of its PRs")
    .option('--unverified', 'record the approval without a source (observe mode only)')
    .option(
      '--from-prompt <key>',
      "record the decision from the owner's latest prompt: the key the prompt hook gave, the prompt text on stdin",
    )
    .option('--json', 'print machine-readable JSON')
    .action(
      async (
        issue: string,
        action: string,
        options: {
          phase?: string;
          reason?: string;
          commentUrl?: string;
          unverified?: boolean;
          fromPrompt?: string;
          json?: boolean;
        },
      ) => {
        // The types of the config the command ran with, for the hint of a task the approval left Ready.
        let types: ReadonlyMap<string, TaskTypeDef> = new Map();
        await runCommand(
          makeContext,
          options,
          async ctx => {
            types = typeRegistry(ctx.cfg);
            return approve(ctx, parseIssueNumber(issue), {
              action: parseChoice(action, APPROVAL_ACTIONS, 'action'),
              phase: options.phase === undefined ? undefined : parsePhase(options.phase),
              reason: options.reason,
              commentUrl: options.commentUrl,
              unverified: options.unverified === true,
              ...(options.fromPrompt === undefined
                ? {}
                : { fromPrompt: await promptFromStdin(options.fromPrompt, options, readStdin) }),
            });
          },
          state => describeApproval(state, types),
        );
      },
    );
}
