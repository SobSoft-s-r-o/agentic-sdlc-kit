import { createHash } from 'node:crypto';
import { typeRegistry, type Config } from '../config/schema.js';
import { describeCheckout, oneLine } from '../commands/githook.js';
import { isOwner } from '../core/approvals.js';
import { lacksReadyBlock, noReadyBlockHint } from '../core/stateMachine.js';
import type { Phase } from '../core/types.js';
import type { ReconcileResult } from '../engine/reconcile.js';
import type { TrackedTask } from '../tracker/types.js';
import type { HookHarness } from './types.js';

/**
 * The pure parts of the `session-start` and `prompt` events: the context the agent is given when a
 * session starts, and how an owner's prompt is told apart and attributed. `hook.ts` does the I/O.
 */

export interface SessionContextInput {
  cfg: Pick<Config, 'mode' | 'flow' | 'taskTypes'>;
  /** The checked-out branch; absent on a detached HEAD. */
  branch?: string;
  /** The task of the branch. */
  task?: TrackedTask;
  /** The branch names task `unreadable`, but GitHub could not be asked (offline, slow): there is no task to show. */
  unreadable?: number;
  /** What a dry-run reconcile of the task would do; 0 when nothing, or when that could not be found out. */
  pending: number;
  /** What waits in the local queue for `sdlc sync`. */
  queued: { outbox: number; gaps: number };
  /** Whether the hook started `sdlc sync` in the background; defaults to true. When not, the agent is told to run it. */
  syncRunning?: boolean;
}

/**
 * The lines the session-start hook adds to the agent's context. Text that comes from GitHub (the
 * title, the next step) is put on one line, so it cannot pose as lines of ours.
 */
export function sessionContext(input: SessionContextInput): string[] {
  const { cfg, task, pending, queued } = input;
  const mode = `sdlc: mode ${cfg.mode}.`;
  if (task === undefined) {
    if (input.unreadable !== undefined) {
      return [`${mode} Task #${input.unreadable} could not be read from GitHub just now; its state is not shown.`];
    }
    return [
      `${mode} No task on branch ${input.branch ?? 'HEAD (detached)'}. New work starts with \`sdlc task new\`; status questions use \`sdlc status\`.`,
    ];
  }

  const { state } = task;
  const lines = [
    `${mode} Task #${task.issue} "${oneLine(task.title)}": ${describeCheckout(state)}. Next step: ${oneLine(state.nextStep) || '—'}.`,
  ];
  // With `flow` a Ready task waits for the agent to pull it: `sdlc task pull` is the way into implementation.
  // One whose plan has no checked Ready block cannot be pulled: its plan is published again first.
  if (cfg.flow !== undefined && state.status === 'ready') {
    lines.push(
      lacksReadyBlock(state, typeRegistry(cfg).get(state.type))
        ? `${noReadyBlockHint(task.issue)}.`
        : `#${task.issue} is Ready: pull it with \`sdlc task pull ${task.issue}\`.`,
    );
  }
  if (pending > 0) lines.push(`Pending reconcile for #${task.issue}: ${pending} action(s); run \`sdlc reconcile\`.`);
  if (queued.outbox > 0 || queued.gaps > 0) {
    const next = input.syncRunning === false ? 'run `sdlc sync`.' : '`sdlc sync` is running in the background.';
    lines.push(`Queued for sync: ${queued.outbox} write(s), ${queued.gaps} gap(s); ${next}`);
  }
  return lines;
}

/** What a reconcile only reports: there is nothing in it for the owner or the agent to run reconcile for. */
const NOT_PENDING: ReadonlySet<string> = new Set(['error', 'ignored_approval', 'skipped_unknown_type', 'untracked']);

/**
 * How many actions the dry-run `result` says a reconcile would take. `undefined` when the dry run
 * had an error: it stops that task's steps, so the count would be a part and would mislead.
 */
export function pendingActions(result: ReconcileResult): number | undefined {
  if (result.errors > 0) return undefined;
  return result.actions.filter(action => !NOT_PENDING.has(action.kind)).length;
}

/** The full hex SHA-256 of a prompt: what the prompt record keeps instead of its text. */
export const promptSha256 = (prompt: string): string => createHash('sha256').update(prompt).digest('hex');

/**
 * A prompt as it is compared, not as it was typed: characters are composed (NFC), so decomposed and
 * precomposed diacritics are one text; CRLF and CR become LF, each line loses its trailing
 * whitespace, and the whole text loses the whitespace around it. A heredoc's trailing newline or an
 * editor's padding then does not change it; the spaces inside a line stay. The lines are trimmed
 * one by one, not with a `$`-anchored pattern, which is quadratic in a long run of spaces inside a line.
 */
export function normalizePrompt(text: string): string {
  return text
    .normalize('NFC')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(line => line.trimEnd())
    .join('\n')
    .trim();
}

/** The full hex SHA-256 of the normalised prompt: what a prompt text given back later is checked against. */
export const promptNormSha256 = (text: string): string => promptSha256(normalizePrompt(text));

/**
 * The `ref` of an approval recorded from a prompt: it names the harness, the session, a key that
 * tells this prompt from the others of the session, and the first 16 hex digits of the prompt's
 * hash. The key is the harness's own id of the prompt (`promptId`: Claude's `prompt_id`, Codex's
 * `turn_id`), so a prompt that is delivered again is the same approval and a new prompt, even with
 * the same text, is a new one. Gemini has no such id: its key is `fallbackKey`, which names the
 * decision (`approve-<phase>`, or the action alone), so the same text approves each stage once.
 */
export const promptRef = (
  harness: HookHarness,
  sessionId: string | undefined,
  promptId: string | undefined,
  fallbackKey: string,
  prompt: string,
): string => promptRefOfHash(harness, sessionId, promptId, fallbackKey, promptSha256(prompt));

/**
 * `promptRef` for a prompt that is known by its hash (`promptSha256`) and no longer by its text: the
 * reference `sdlc approve --from-prompt` builds from the prompt record. It is the one the hook builds
 * for the same prompt, so the two routes see one prompt as one decision.
 */
export const promptRefOfHash = (
  harness: HookHarness,
  sessionId: string | undefined,
  promptId: string | undefined,
  fallbackKey: string,
  sha256: string,
): string => `prompt:${harness}:${sessionId ?? 'nosession'}:${promptId ?? fallbackKey}:${sha256.slice(0, 16)}`;

/**
 * A prompt id is put in a command line in the reminder: only what is safe there is. Every id the
 * harnesses give (a UUID, a turn id) is, and so is the time of a Gemini prompt record. `sdlc approve
 * --from-prompt` takes only such a key back.
 */
export const SAFE_PROMPT_KEY = /^[A-Za-z0-9._:+-]{1,128}$/;

/**
 * Who a prompt approval is recorded for. The prompt comes from the human at the keyboard, so with
 * one owner configured it is that owner, whatever login the tool runs as (an agent login included).
 * With several owners only a login that is one of them can say which; any other login is refused.
 */
export function promptApprover(
  cfg: Pick<Config, 'owners'>,
  login: string | undefined,
): { by: string } | { refused: string } {
  if (login !== undefined && isOwner(cfg.owners, login)) return { by: login };
  const [only, ...others] = cfg.owners;
  if (only !== undefined && others.length === 0) return { by: only };
  const who = login === undefined ? 'the GitHub login is unknown' : `${login} is not an owner`;
  return { refused: `prompt approval not recorded: ${who} and several owners are configured; approve by comment` };
}

/**
 * Whether the first non-empty line of the prompt is `/cancel` with no reason: not an owner command
 * (`parseOwnerCommand` needs the reason on the same line), but one the owner meant, who is told.
 */
export function isBareCancel(prompt: string): boolean {
  const first = prompt
    .split(/\r\n?|\n/)
    .map(line => line.trim())
    .find(line => line !== '');
  return first !== undefined && /^\/cancel$/i.test(first);
}

/** A decision the owner still owes on a task: what the prompt hook tells the agent about. */
export interface WaitingDecision {
  issue: number;
  action: 'approve' | 'accept' | 'ran';
  /** The phase the task is in. */
  phase: Phase;
  /** The revision of the stage that waits for its approval; only an `approve` has one. */
  revision?: number;
}

/**
 * The word the agent is told to ask the owner for when their intent is unclear. The hook cannot
 * know the owner's language: the agent says the same word in the owner's.
 */
const DECISION_WORD = 'schvaľujem';

/**
 * The line that tells the agent a decision waits for the owner, on a prompt that is no owner command,
 * and how to record it from that prompt: `promptKey` names the prompt's record, which `sdlc approve
 * --from-prompt` looks up. The agent judges the prompt; the line says to record only with certainty.
 */
export function decisionReminder(waiting: WaitingDecision, promptKey: string): string {
  const { issue, action, phase, revision } = waiting;
  const stage = revision === undefined ? phase : `${phase} (revision ${revision})`;
  const decision =
    action === 'accept'
      ? "the owner's acceptance of the result"
      : action === 'ran'
        ? "the owner's confirmation that they ran it"
        : `the owner's ${action} of ${stage}`;
  return (
    `sdlc: #${issue} waits for ${decision}, prompt key ${promptKey}. ` +
    'Record it only if this prompt gives it without conditions and you are 100 % sure: ' +
    `run \`sdlc approve ${issue} ${action} --from-prompt ${promptKey}\` with the owner's prompt text on stdin. ` +
    `Otherwise record nothing; if the intent is unclear, ask the owner to write "${DECISION_WORD}" (or the same word in their language).`
  );
}

/**
 * The line for a command that names no task while several wait for the owner: nothing is recorded,
 * and the agent asks which one. The example names the last task, in the action it waits for.
 */
export function severalWaiting(waiting: WaitingDecision[]): string {
  const list = waiting.map(({ issue, action, phase }) => `#${issue} ${action} ${phase}`).join(', ');
  const last = waiting.at(-1);
  const example = last === undefined ? '' : `, e.g. "/${last.action} ${last.issue}" or "${DECISION_WORD} #${last.issue}"`;
  return `sdlc: several tasks wait for the owner (${list}); ask which one${example}.`;
}
