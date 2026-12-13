import { homedir } from 'node:os';
import { dirname, relative, sep } from 'node:path';
import type { Command } from 'commander';
import { DEFAULT_MERGE_POLICY, typeRegistry, type Config, type MergePolicy } from '../config/schema.js';
import { APPROVAL_ACTIONS, normalizeCommentUrl, recordedRefs, type ApprovalAction } from '../core/approvals.js';
import { editsAllowed } from '../core/edits.js';
import { parseOwnerCommand } from '../core/ownerCommand.js';
import { pendingDecision } from '../core/pendingDecision.js';
import type { TaskState, TaskTypeDef } from '../core/types.js';
import { reconcile } from '../engine/reconcile.js';
import { finishNote } from '../hooks/finishNote.js';
import { emptyOutput, renderOutput } from '../hooks/output.js';
import { HookPayloadError, normalizePayload } from '../hooks/payload.js';
import {
  appendJsonLine,
  GAPS_FILE,
  PROMPTS_FILE,
  readJsonFile,
  TASK_CACHE_FILE,
  writeJsonFile,
  type LoggedGap,
  type LoggedPrompt,
} from '../hooks/localLog.js';
import {
  decide,
  editViolations,
  isUserHarnessFile,
  needsTask,
  subagentViolation,
  type PathCheck,
  type Violation,
} from '../hooks/policy.js';
import { cachedCheckoutOf, mainRootOf, realPathOf, type Checkout, type CheckoutCache } from '../hooks/resolve.js';
import {
  decisionReminder,
  isBareCancel,
  pendingActions,
  promptApprover,
  promptNormSha256,
  promptRef,
  promptSha256,
  SAFE_PROMPT_KEY,
  sessionContext,
  severalWaiting,
  type WaitingDecision,
} from '../hooks/session.js';
import { shellViolations } from '../hooks/shell.js';
import {
  HOOK_EVENTS,
  HOOK_HARNESSES,
  type HookEvent,
  type HookEventName,
  type HookHarness,
  type HookOutcome,
  type ToolCall,
} from '../hooks/types.js';
import type { GitRunner } from '../install/provision.js';
import { queuedCounts } from '../outbox/outbox.js';
import { StateChangedError, type TrackedTask, type Tracker } from '../tracker/types.js';
import { applyApproval } from './approve.js';
import { CommandError, loadTask, readyHint, trackerStep, type CommandContext, type LoadedTask } from './context.js';
import { DeadlineError, deadlineOf, isMissingTaskError, oneLine, type Deadline } from './githook.js';

/**
 * `sdlc hook <harness> <event>`: the entrypoint a harness runs for its hooks (through the launcher
 * `.sdlc/hooks/run.sh`). It reads the harness's payload on stdin, applies the rules by mode and
 * prints the harness's answer on stdout, and nothing else. It exits 0 in every case: a block is
 * protocol output, never an exit code.
 *
 * The hook never gets in the way of work because of a problem of its own. Anything that goes wrong
 * (stdin that is not a payload, no config, git that cannot run, an unexpected exception) prints one
 * stderr line `sdlc: hook skipped: <reason>` and allows. Reading the task of an edit is the one
 * thing that may fail while the hook goes on: that is handled degradation (a warning, the edit is
 * allowed), not a skipped hook, and so is a log file that cannot be written.
 *
 * `session-start` tells the agent which task its branch has, and starts `sdlc sync` when something
 * waits in the local queue. `prompt` records the prompt by its hash (never its text) and reads it for
 * an owner command: the owner's `/approve`, `/accept`, `/ran` or `/cancel <reason>` typed in a prompt
 * is recorded as an approval of source `prompt`. Only the prompt event does that, and never one from
 * a subagent. The command's task is the issue it names, else the task of the branch, else the one
 * task that waits for an owner decision (`pendingDecision`), found with one scan of the board. A
 * human prompt that is no owner command gets a reminder line for each decision that waits instead.
 * Every tracker call of these two events runs under the one shared deadline; finding the waiting
 * task of a prompt has `SLOW_EVENT_DEADLINE_MS` of it, so the rest is left for writing the approval.
 */

/** Everything the hook touches outside its own process; the real one is built in `cli.ts`. */
export interface HookContext {
  /** The working directory of the hook process. Rules use the `cwd` of the payload instead. */
  cwd: string;
  /** The payload the harness writes on stdin. */
  readStdin(): Promise<string>;
  /** The config of the repository whose root is `root`: `undefined` when there is none, a throw when it is invalid. */
  loadConfig(root: string): Config | undefined;
  /**
   * The command line named the config file (`--config <path>`): then `loadConfig` answers with that
   * file for every root, and the mode and the merge policy are not read from the main checkout (see `effectiveMode`).
   */
  explicitConfig?: boolean;
  /** Called only when an event needs a task (an edit that is not cached, a session start or an approval prompt). */
  makeTracker(cfg: Config, root: string): Tracker;
  /** Git, run in `cwd`. */
  gitFor(cwd: string): GitRunner;
  /** The current time, ISO 8601. */
  now(): string;
  /** Writes protocol output to stdout (called at most once). */
  out(text: string): void;
  /** Writes one line to stderr. */
  err(text: string): void;
  /** Starts `sdlc sync` in the background for the repository at `root` (the session-start event uses it). */
  spawnSync?(root: string): void;
  /**
   * How long all the task reads of one hook may take in total; defaults to `DEFAULT_DEADLINE_MS`
   * before a tool call, to `SLOW_EVENT_DEADLINE_MS` for session start and to `PROMPT_DEADLINE_MS`
   * for the prompt.
   */
  deadlineMs?: number;
  /**
   * Ends the process with `code`. Called, after everything is printed, only when a task read was
   * abandoned on its deadline: that read is still running and would keep the process, and so the
   * harness, waiting. Without it the process ends by itself.
   */
  exit?(code: number): void;
  /**
   * Answers without leaving a trace: no gap, prompt record or task cache is written, no owner
   * approval is applied (a `/approve` prompt is answered with a line saying it was not recorded)
   * and no sync is started. `sdlc doctor`'s round trip sets it, so that checking the hooks never
   * adds to the real logs or writes to GitHub.
   */
  readOnly?: boolean;
  /** The environment the harness gave the hook (its project-directory variable); defaults to `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
}

/**
 * Longest the hook waits, in all, for GitHub before a tool call. The rendered `pre-tool` timeout is
 * 15 s and the git calls come first, one after the other. A checkout takes two calls (`rev-parse`,
 * then `symbolic-ref`) and each directory is asked once (see `CheckoutCache`). Worst case, the
 * cwd, the harness's project directory and the first edited file are three directories, six calls:
 * `(2 + 2 + 2) * GIT_TIMEOUT_MS + DEFAULT_DEADLINE_MS` stays within it. The files of an edit in
 * further directories are resolved side by side, which adds one more `2 * GIT_TIMEOUT_MS` in
 * theory; a git that slow means the harness may end the hook, which lets the action through.
 */
export const DEFAULT_DEADLINE_MS = 3000;
/**
 * The same for session start, which the harness lets run 30 s (`HOOK_TIMEOUT_S`) and which has a
 * task to read, not just a verdict to give.
 */
export const SLOW_EVENT_DEADLINE_MS = 6000;
/**
 * The same for the prompt, which reads a task and may then write an owner's approval (a comment and
 * the state of the task: several GitHub calls). A deadline that ends during that write leaves the
 * hook not knowing whether it landed, so the prompt gets most of its 30 s (`HOOK_TIMEOUT_S`): this
 * plus the worst case of two git calls for each of two directories stays below it.
 */
export const PROMPT_DEADLINE_MS = 20000;
/** The deadline each event gets when the context names none. */
export const DEADLINE_MS: Record<HookEventName, number> = {
  'pre-tool': DEFAULT_DEADLINE_MS,
  'session-start': SLOW_EVENT_DEADLINE_MS,
  prompt: PROMPT_DEADLINE_MS,
};
/** Longest one git call of the hook may take; the real context kills a slower git (see `createGitRunner`). */
export const GIT_TIMEOUT_MS = 2000;
/** How long a cached task state, read while edits were allowed, is trusted. */
export const TASK_CACHE_TTL_MS = 10 * 60_000;

const NO_OUTCOME: HookOutcome = { context: [], warnings: [] };

/**
 * The mode a hook applies: the one of the main checkout's config, so that `sdlc config set mode` in
 * the main checkout reaches every worktree at once, without a commit. The worktree's own mode counts
 * when `--config` named the file (`explicitConfig`) or the main checkout has no usable config (none,
 * or one that does not load: the caller passes `undefined` for it). Nothing else is taken from main
 * but the merge policy (see `effectiveMergePolicy`).
 */
export function effectiveMode(worktreeCfg: Config, mainCfg: Config | undefined, explicitConfig: boolean): Config['mode'] {
  return explicitConfig || mainCfg === undefined ? worktreeCfg.mode : mainCfg.mode;
}

/**
 * The merge policy a hook applies: the one of the main checkout's config, like the mode, so that a
 * worktree cannot loosen it by editing its own `sdlc.config.yaml`. The worktree's own policy counts
 * in the same cases as for the mode (see `effectiveMode`).
 */
export function effectiveMergePolicy(worktreeCfg: Config, mainCfg: Config | undefined, explicitConfig: boolean): MergePolicy {
  return explicitConfig || mainCfg === undefined ? worktreeCfg.mergePolicy : mainCfg.mergePolicy;
}

/**
 * The config a hook runs on: the checkout's own, with the mode and the merge policy of the main
 * checkout's (see `effectiveMode`, `effectiveMergePolicy`). A config of the checkout that is missing
 * or invalid is the hook's problem, as ever (it is skipped); the main checkout's is only an
 * override, so whatever is wrong with it is ignored.
 */
function configFor(ctx: HookContext, checkout: Checkout): Config {
  const cfg = ctx.loadConfig(checkout.root);
  if (cfg === undefined) throw new Error(`no sdlc.config.yaml in ${checkout.root}`);
  const explicit = ctx.explicitConfig === true;
  const mainRoot = mainRootOf(checkout);

  let mainCfg: Config | undefined;
  if (!explicit && mainRoot !== checkout.root) {
    try {
      mainCfg = ctx.loadConfig(mainRoot);
    } catch {
      mainCfg = undefined;
    }
  }
  const mode = effectiveMode(cfg, mainCfg, explicit);
  const mergePolicy = effectiveMergePolicy(cfg, mainCfg, explicit);
  return mode === cfg.mode && mergePolicy === cfg.mergePolicy ? cfg : { ...cfg, mode, mergePolicy };
}

/** One line for the stderr skip message: white space collapsed, and not unreasonably long. */
function reasonOf(error: unknown): string {
  const text = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').trim();
  return text === '' ? 'unexpected error' : text.slice(0, 300);
}

/** A violation, and the task issue it was found for. */
type FoundViolation = Violation & { issue?: number };

/** What reading the task behind an edited file gave. */
type TaskRead = Pick<PathCheck, 'lookup' | 'state' | 'type'>;

/** The cache file: task states read while edits were allowed, by issue. */
type TaskCache = Record<string, { at: string; state: TaskState } | undefined>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The tasks the edit rule reads, from the cache or from the tracker, once per issue, under one deadline. */
class TaskReader {
  private readonly pending = new Map<number, Promise<TaskRead>>();
  /** States read from the tracker in which edits are allowed: the ones worth caching. */
  private readonly learned = new Map<number, TaskState>();
  private readonly types: Map<string, TaskTypeDef>;
  private tracker: Tracker | undefined;
  private cache: Promise<TaskCache> | undefined;
  /** Where the cache lives: the main checkout, shared by all its worktrees. */
  private readonly cacheRoot: string;

  constructor(
    private readonly ctx: HookContext,
    private readonly checkout: Checkout,
    private readonly cfg: Config,
    private readonly deadline: Deadline,
  ) {
    this.types = typeRegistry(cfg);
    this.cacheRoot = mainRootOf(checkout);
  }

  read(issue: number): Promise<TaskRead> {
    let read = this.pending.get(issue);
    if (read === undefined) {
      read = this.readOnce(issue);
      this.pending.set(issue, read);
    }
    return read;
  }

  /** Writes what was learned from the tracker (only allowed states) to the cache; never fails. */
  async remember(): Promise<void> {
    if (this.learned.size === 0 || this.ctx.readOnly === true) return;
    try {
      const at = this.ctx.now();
      const entries = { ...(await this.cached()) };
      for (const [issue, state] of this.learned) entries[String(issue)] = { at, state };
      await writeJsonFile(this.cacheRoot, TASK_CACHE_FILE, entries);
    } catch {
      // The cache only saves a GitHub read; a read-only checkout works without it.
    }
  }

  private async readOnce(issue: number): Promise<TaskRead> {
    let state = await this.fromCache(issue);
    const fresh = state === undefined;
    if (state === undefined) {
      try {
        const task = await this.deadline.run(() => this.trackerOf().getTask(issue));
        state = task.state;
      } catch (error) {
        // A state comment that cannot be read is no 'none': that would block the edit on a read problem.
        return { lookup: isMissingTaskError(error) ? 'none' : 'failed' };
      }
    }
    const type = this.types.get(state.type);
    // A task of a type this config does not define cannot be judged; that is a task that cannot be read.
    if (type === undefined) return { lookup: 'failed' };
    if (fresh && editsAllowed(state, type).allowed) this.learned.set(issue, state);
    return { lookup: 'ok', state, type };
  }

  private trackerOf(): Tracker {
    this.tracker ??= this.ctx.makeTracker(this.cfg, this.checkout.root);
    return this.tracker;
  }

  /** The cached state of `issue` when it is younger than the TTL (and not from the future). */
  private async fromCache(issue: number): Promise<TaskState | undefined> {
    const entry = (await this.cached())[String(issue)];
    if (!isRecord(entry) || typeof entry.at !== 'string' || !isRecord(entry.state)) return undefined;
    const age = Date.parse(this.ctx.now()) - Date.parse(entry.at);
    const state = entry.state as unknown as TaskState;
    return age >= 0 && age < TASK_CACHE_TTL_MS && state.issue === issue && typeof state.type === 'string'
      ? state
      : undefined;
  }

  private cached(): Promise<TaskCache> {
    this.cache ??= readJsonFile<unknown>(this.cacheRoot, TASK_CACHE_FILE).then(
      value => (isRecord(value) ? (value as TaskCache) : {}),
      () => ({}),
    );
    return this.cache;
  }
}

interface Judgement {
  violations: FoundViolation[];
  /** Notes that do not block (a task that could not be read). */
  warnings: string[];
}

interface HookEnv {
  ctx: HookContext;
  event: HookEvent;
  /** The checkout of the event's `cwd`: its root holds the config and the local files. */
  checkout: Checkout;
  cfg: Config;
  deadline: Deadline;
  /** The checkouts git was asked about during this hook: one resolution per directory. */
  checkouts: CheckoutCache;
}

const posixPath = (path: string): string => path.split(sep).join('/');

/** Whether `path` is `dir` or lies below it (both absolute and normalized). */
const isInside = (path: string, dir: string): boolean => path === dir || path.startsWith(dir.endsWith(sep) ? dir : `${dir}${sep}`);

/**
 * The edit rule over every file of an edit. Each file is judged in the checkout that holds it, so
 * a file in another worktree than the `cwd` is judged by that worktree's branch and task, and its
 * path is relative to that worktree's root. A file in no checkout of this repository is no concern
 * of ours. A file in the git directory of the repository is a `.git/...` path, which the edit rule
 * protects. The task is read only for a file that needs one.
 */
async function judgeEdit(env: HookEnv, tool: Extract<ToolCall, { category: 'edit' }>): Promise<Judgement> {
  const { ctx, checkout: root, cfg } = env;
  const reader = new TaskReader(ctx, root, cfg, env.deadline);

  const home = realPathOf(homedir());
  const checks = await Promise.all(
    tool.paths.map(async (path): Promise<PathCheck> => {
      const real = realPathOf(path);
      // The user's own harness settings are outside the project, and switch its hooks off as well.
      if (isUserHarnessFile(real, home)) return { path, inProject: false, userHarnessFile: true, lookup: 'none' };
      // The git directory is no work tree, so git cannot name a checkout for it; it is judged here,
      // under the task of the checkout the agent works in.
      if (isInside(real, root.commonDir)) {
        return {
          path,
          inProject: true,
          relPath: `.git/${posixPath(relative(root.commonDir, real))}`,
          lookup: 'none',
          ...(root.issue === undefined ? {} : { issue: root.issue }),
          ...(root.branch === undefined ? {} : { branch: root.branch }),
        };
      }
      const holder = await cachedCheckoutOf(env.checkouts, dirname(real), ctx.gitFor);
      if (holder === undefined || holder.commonDir !== root.commonDir) {
        return { path, inProject: false, lookup: 'none' };
      }
      const relPath = posixPath(relative(holder.root, real));
      const known = {
        path,
        inProject: true,
        relPath,
        ...(holder.issue === undefined ? {} : { issue: holder.issue }),
        ...(holder.branch === undefined ? {} : { branch: holder.branch }),
      };
      if (holder.issue === undefined || !needsTask(relPath)) return { ...known, lookup: 'none' };
      return { ...known, ...(await reader.read(holder.issue)) };
    }),
  );
  await reader.remember();

  // One file at a time, so each violation keeps the issue of its own file.
  const violations = new Map<string, FoundViolation>();
  const warnings = new Set<string>();
  for (const check of checks) {
    const found = editViolations([check], cfg.mode);
    for (const violation of found.violations) {
      const key = `${violation.rule}:${violation.text}`;
      if (!violations.has(key)) {
        violations.set(key, { ...violation, ...(check.issue === undefined ? {} : { issue: check.issue }) });
      }
    }
    for (const warning of found.warnings) warnings.add(warning);
  }
  return { violations: [...violations.values()], warnings: [...warnings] };
}

/**
 * The rules a shell command or a subagent dispatch breaks; they need no checkout, only the merge
 * policy (a hook that runs outside every checkout has no config, so it passes the default one).
 */
function otherViolations(tool: Exclude<ToolCall, { category: 'edit' }>, mergePolicy: MergePolicy): Violation[] {
  return tool.category === 'shell'
    ? shellViolations(tool.command, mergePolicy)
    : tool.category === 'subagent'
      ? [subagentViolation(tool)].filter((violation): violation is Violation => violation !== undefined)
      : [];
}

/**
 * The violations of a shell command or a subagent dispatch carry the issue of the `cwd` checkout. A
 * shell command that finishes the worktree the session was started in also warns: a Claude Code
 * session survives it but the app cannot reopen it, a session of another harness loses its hooks
 * (see `finishNote`).
 */
function judgeOther(env: HookEnv, tool: Exclude<ToolCall, { category: 'edit' }>): Judgement {
  const found = otherViolations(tool, env.cfg.mergePolicy);
  const { issue } = env.checkout;
  const note =
    tool.category === 'shell'
      ? finishNote(tool.command, projectDirOf(env.event, env.ctx), mainRootOf(env.checkout), env.event.harness)
      : undefined;
  return {
    violations: found.map(violation => ({ ...violation, ...(issue === undefined ? {} : { issue }) })),
    // `decide` puts `sdlc: ` in front of a harness warning; the note starts with it already.
    warnings: note === undefined ? [] : [note.replace(/^sdlc: /, '')],
  };
}

async function preTool(env: HookEnv): Promise<{ outcome: HookOutcome; gaps: LoggedGap[] }> {
  const { tool } = env.event;
  if (tool === undefined) throw new HookPayloadError('pre-tool payload has no tool');
  const judgement = tool.category === 'edit' ? await judgeEdit(env, tool) : judgeOther(env, tool);

  const outcome = decide(judgement.violations, env.cfg.mode, judgement.warnings);
  const gaps = judgement.violations.map(
    (violation): LoggedGap => ({
      at: env.ctx.now(),
      rule: violation.rule,
      text: violation.text,
      harness: env.event.harness,
      blocked: outcome.block !== undefined,
      ...(violation.issue === undefined ? {} : { issue: violation.issue }),
    }),
  );
  return { outcome, gaps };
}

// -- session-start and prompt -------------------------------------------------------------------------

const asContext = (...context: string[]): HookOutcome => ({ context, warnings: [] });

/** `tracker` with every call run under the hook's shared deadline, so nothing asked of GitHub outlasts it. */
function boundedTracker(tracker: Tracker, deadline: Deadline): Tracker {
  return new Proxy(tracker, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== 'function') return value;
      const method = value as (...args: unknown[]) => Promise<unknown>;
      return (...args: unknown[]) => deadline.run(() => method.apply(target, args));
    },
  });
}

/** What the commands the hook borrows (`reconcile`, `applyApproval`) run on: the bounded tracker, and no output. */
function commandContextOf(env: HookEnv): CommandContext {
  return {
    tracker: boundedTracker(env.ctx.makeTracker(env.cfg, env.checkout.root), env.deadline),
    cfg: env.cfg,
    now: env.ctx.now,
    out: () => undefined,
    err: () => undefined,
  };
}

/** Whether `error`, or something it was caused by, is a call abandoned on the deadline. */
function timedOut(error: unknown): boolean {
  for (let current = error, depth = 0; current instanceof Error && depth < 5; depth += 1) {
    if (current instanceof DeadlineError) return true;
    current = current.cause;
  }
  return false;
}

/**
 * The task of the branch and what a reconcile would do for it, as context for the agent. Starts
 * `sdlc sync` when something is queued. A task that cannot be read is said so; a reconcile that
 * cannot be asked is left out.
 */
async function sessionStart(env: HookEnv): Promise<HookOutcome> {
  const { ctx, checkout, cfg } = env;
  const mainRoot = mainRootOf(checkout);
  // Only well-formed lines count: the ones `sdlc sync` would act on.
  const queued = await queuedCounts(mainRoot);
  // Only a sync that was started is said to be running; otherwise the agent is told to run it.
  let syncRunning = false;
  if (queued.outbox + queued.gaps > 0 && ctx.spawnSync !== undefined && ctx.readOnly !== true) {
    try {
      ctx.spawnSync(mainRoot);
      syncRunning = true;
    } catch (error) {
      ctx.err(`sdlc: warning: could not start sdlc sync in the background (${oneLine(reasonOf(error))})`);
    }
  }

  const { issue, branch } = checkout;
  if (issue === undefined) return asContext(...sessionContext({ cfg, branch, pending: 0, queued, syncRunning }));

  const commandCtx = commandContextOf(env);
  let task: TrackedTask | undefined;
  let unreadable: number | undefined;
  try {
    task = await commandCtx.tracker.getTask(issue);
  } catch (error) {
    if (!isMissingTaskError(error)) unreadable = issue;
  }

  let pending = 0;
  if (task !== undefined) {
    try {
      pending = pendingActions(await reconcile(commandCtx, { dryRun: true, issue })) ?? 0;
    } catch {
      // The count is a courtesy: without it the line is left out.
    }
  }
  return asContext(
    ...sessionContext({
      cfg,
      ...(branch === undefined ? {} : { branch }),
      ...(task === undefined ? {} : { task }),
      ...(unreadable === undefined ? {} : { unreadable }),
      pending,
      queued,
      syncRunning,
    }),
  );
}

/**
 * Appends the prompt's hashes, never its text, to the prompt record, and gives the record back. A
 * record that cannot be written is skipped, and a read-only run writes none: both give `undefined`,
 * as the prompt then has no record for `sdlc approve --from-prompt` to find.
 */
async function recordPrompt(env: HookEnv, prompt: string): Promise<LoggedPrompt | undefined> {
  const { event, checkout } = env;
  if (env.ctx.readOnly === true) return undefined;
  const record: LoggedPrompt = {
    at: env.ctx.now(),
    harness: event.harness,
    ...(event.sessionId === undefined ? {} : { sessionId: event.sessionId }),
    ...(event.promptId === undefined ? {} : { promptId: event.promptId }),
    ...(checkout.issue === undefined ? {} : { issue: checkout.issue }),
    sha256: promptSha256(prompt),
    normSha256: promptNormSha256(prompt),
  };
  try {
    await appendJsonLine(mainRootOf(checkout), PROMPTS_FILE, record);
    return record;
  } catch {
    // The record is a trail, not a rule: a read-only checkout must not stop the prompt.
    return undefined;
  }
}

const isApprovalAction = (action: string): action is ApprovalAction =>
  (APPROVAL_ACTIONS as readonly string[]).includes(action);

const NO_TASK_FOR_APPROVAL = 'sdlc: no task on this branch; the approval was not recorded.';
const NO_SUCH_TASK_FOR_APPROVAL = (issue: number): string =>
  `sdlc: #${issue} is not a tracked task; the approval was not recorded.`;
/** A command whose task number cannot be read (`/approve 11a`): it is for no task, and never falls back to one. */
const UNREADABLE_ISSUE = (action: ApprovalAction): string =>
  `sdlc: could not read the task number; write it as /${action} 11.`;
/** The board did not answer within its deadline, so the task of an unnamed command is not known: nothing is recorded. */
const BOARD_TOO_SLOW = (action: ApprovalAction): string =>
  `sdlc: could not determine the task in time (the board did not answer); the approval was not recorded. Name the task, as in /${action} 11.`;
const BARE_CANCEL = 'sdlc: approval not recorded: /cancel needs a reason on the same line, as in "/cancel no longer needed".';
const READ_ONLY_APPROVAL = 'sdlc: read-only run; the approval was not recorded.';
const GITHUB_UNREACHABLE = 'sdlc: could not reach GitHub; approval not recorded, ask again or approve by comment';
/** The deadline passed, or a call failed, while the approval was being written: it may have landed, so it is never called "not recorded". */
export const APPROVAL_OUTCOME_UNKNOWN = (issue: number): string =>
  `sdlc: the approval for #${issue} may or may not have been recorded (GitHub did not answer in time); check with \`sdlc status\` and do not ask the owner again until you have.`;
/** The state of the task was saved, then a step after it failed: the approval stands and `sdlc reconcile` finishes the sync. */
const APPROVAL_RECORDED_NOT_SYNCED = (issue: number, step: string): string =>
  `sdlc: the approval for #${issue} was recorded, but the step after it (${step}) failed; run \`sdlc reconcile\` to finish syncing and do not ask the owner again.`;

/** The steps of `applyApproval` that run once the state comment is written (see `saveAndSync`). */
const STEPS_AFTER_STATE_SAVED: ReadonlySet<string> = new Set(['syncFields', 'setIssueOpen']);

/**
 * The line for an approval whose write began and failed. What the failure says about GitHub decides
 * it: a step after the state was saved means it stands; a timeout, or a failed state write, leaves
 * the outcome unknown; only a refusal that happened before anything was written is "not recorded"
 * (a transition the state machine refuses, a state that changed under the write, a cancel report
 * that could not be posted, which comes before the state write).
 */
function failedWriteLine(issue: number, error: unknown): string {
  if (error instanceof CommandError && STEPS_AFTER_STATE_SAVED.has(error.step)) {
    return APPROVAL_RECORDED_NOT_SYNCED(issue, error.step);
  }
  const refusedBeforeWriting =
    !(error instanceof CommandError) || error.step === 'postComment' || error.cause instanceof StateChangedError;
  if (timedOut(error) || !refusedBeforeWriting) return APPROVAL_OUTCOME_UNKNOWN(issue);
  return `sdlc: approval not recorded: ${oneLine(reasonOf(error))}`;
}

/** What `typeRegistry` gives: the task types this config enables, by id. */
type TypeRegistry = ReadonlyMap<string, TaskTypeDef>;

/** The decision the owner owes on `task`, with what the agent needs to name it; `undefined` when none waits. */
function waitingOf({ issue, state }: TrackedTask, types: TypeRegistry): WaitingDecision | undefined {
  const type = types.get(state.type);
  const action = type === undefined ? undefined : pendingDecision(state, type);
  if (action === undefined) return undefined;
  const revision = action === 'approve' ? state.stages[state.phase]?.revision : undefined;
  return { issue, action, phase: state.phase, ...(revision === undefined ? {} : { revision }) };
}

/**
 * The decisions the owner owes, by issue. A task branch names its task, and resolution stops there:
 * that task's decision, or none when it waits for nothing (or has no state comment); the board is
 * not read for it. Off a task branch, every task on the board that has one: one `scanTasks` (the
 * open tasks and the ones closed today, leaving out the issues labelled `sdlc:backlog`: a task that
 * waits in Backlog owes the owner no decision, and a long backlog must not slow every prompt).
 * Either read runs under `SLOW_EVENT_DEADLINE_MS`, and never past the deadline of the hook
 * (`Deadline.within`): the prompt's longer deadline is for writing an approval, not for finding the
 * task. A read that fails or times out is the caller's to handle.
 */
async function waitingDecisions(env: HookEnv): Promise<WaitingDecision[]> {
  const types = typeRegistry(env.cfg);
  const { issue } = env.checkout;
  const boardDeadline = env.deadline.within(SLOW_EVENT_DEADLINE_MS);
  const tracker = boundedTracker(env.ctx.makeTracker(env.cfg, env.checkout.root), boardDeadline);
  try {
    if (issue !== undefined) {
      try {
        const own = waitingOf(await tracker.getTask(issue), types);
        return own === undefined ? [] : [own];
      } catch (error) {
        if (isMissingTaskError(error)) return [];
        throw error;
      }
    }
    const { tracked } = await tracker.scanTasks({ closedSince: env.ctx.now().slice(0, 10), skipBacklog: true });
    return tracked
      .flatMap(task => waitingOf(task, types) ?? [])
      .sort((a, b) => a.issue - b.issue);
  } finally {
    boardDeadline.stop();
  }
}

const notRecordedLine = (error: unknown): string =>
  timedOut(error) ? GITHUB_UNREACHABLE : `sdlc: approval not recorded: ${oneLine(reasonOf(error))}`;

/**
 * The owner's command in the prompt of the human, recorded as the owner's decision. `undefined`
 * when the prompt is no approval command; otherwise the line to tell the agent. Only a prompt is
 * ever read for this: what an agent writes in a tool call is never an approval. The task is the one
 * the command names, else the one of the branch, else the one task that waits for a decision.
 */
async function promptApproval(env: HookEnv, prompt: string): Promise<string | undefined> {
  const command = parseOwnerCommand(prompt);
  if (command === null) return isBareCancel(prompt) ? BARE_CANCEL : undefined;
  // `/merge` is no approval, and `/approve type <id>` approves a type change, which only a comment can record.
  if (!isApprovalAction(command.action) || command.typeId !== undefined) return undefined;
  const { action } = command;
  if (command.unreadableIssue === true) return UNREADABLE_ISSUE(action);
  let issue = command.issue ?? env.checkout.issue;
  // `/cancel` answers no waiting request, so it never picks a task that merely waits: it needs one named or checked out.
  if (issue === undefined && action === 'cancel') return NO_TASK_FOR_APPROVAL;

  // Set just before the write: a deadline that ends before it left GitHub untouched, one that ends after it may not have.
  let writing = false;
  try {
    const ctx = commandContextOf(env);
    if (issue === undefined) {
      let waiting: WaitingDecision[];
      try {
        waiting = await waitingDecisions(env);
      } catch (error) {
        if (timedOut(error)) return BOARD_TOO_SLOW(action);
        throw error;
      }
      if (waiting.length > 1) return severalWaiting(waiting);
      issue = waiting[0]?.issue;
      if (issue === undefined) return NO_TASK_FOR_APPROVAL;
    }

    let loaded: LoadedTask;
    try {
      loaded = await loadTask(ctx, issue);
    } catch (error) {
      if (error instanceof CommandError && isMissingTaskError(error.cause)) {
        return command.issue === undefined ? NO_TASK_FOR_APPROVAL : NO_SUCH_TASK_FOR_APPROVAL(issue);
      }
      throw error;
    }
    const { state } = loaded.task;

    // The same prompt of the same session is one decision, however often it is delivered. Only an
    // `approve` is about a stage (the current one); the other decisions are about the task.
    const stage = action === 'approve' ? state.phase : undefined;
    const ref = promptRef(
      env.event.harness,
      env.event.sessionId,
      env.event.promptId,
      stage === undefined ? action : `${action}-${stage}`,
      prompt,
    );
    const target = stage === undefined ? '' : ` (${stage})`;
    if (recordedRefs(state).has(normalizeCommentUrl(ref))) {
      return `sdlc: this approval was already recorded for #${issue}${target}.`;
    }

    // The prompt comes from the human at the keyboard: with one owner it is that owner, whatever login gh runs as.
    const login =
      env.cfg.owners.length === 1
        ? undefined
        : await trackerStep('authenticatedLogin', undefined, () => ctx.tracker.authenticatedLogin());
    const approver = promptApprover(env.cfg, login);
    if ('refused' in approver) return `sdlc: ${approver.refused}`;

    // The one write of this prompt (the comment and the state of the task): a read-only run stops before it.
    if (env.ctx.readOnly === true) return READ_ONLY_APPROVAL;
    writing = true;
    const approved = await applyApproval(
      ctx,
      issue,
      { action, ...(command.reason === undefined ? {} : { reason: command.reason }) },
      { source: 'prompt', ref, by: approver.by, at: env.ctx.now() },
      loaded,
    );
    const recorded = `sdlc: recorded the owner's ${action} for #${issue}${target} from this prompt.`;
    // A plan approval that made the task Ready: the agent is told the next step, which is no decision of the owner's.
    return approved.status === 'ready' ? `${recorded} ${readyHint(approved, loaded.type)}.` : recorded;
  } catch (error) {
    if (writing && issue !== undefined) return failedWriteLine(issue, error);
    return notRecordedLine(error);
  }
}

/**
 * For a human prompt that is no owner command: a line for each decision that waits for the owner,
 * telling the agent which one it is and how to record it from this prompt (the task of the branch,
 * else every task on the board). With several, the agent sees each issue and its command, and asks
 * the owner which one they meant. Empty when nothing waits, and also when the board cannot be read
 * in time: a reminder is a courtesy, never an error.
 */
async function promptReminder(env: HookEnv, record: LoggedPrompt): Promise<string[]> {
  // The key names this prompt's record: the harness's id, or the record's time for a harness with none.
  const key = record.promptId ?? record.at;
  if (!SAFE_PROMPT_KEY.test(key)) return [];
  try {
    const waiting = await waitingDecisions(env);
    return waiting.map(decision => decisionReminder(decision, key));
  } catch {
    return [];
  }
}

/**
 * Records the prompt, then reads it for an owner command; a prompt that is none gets the reminder of
 * the decision that waits for the owner. A prompt from a subagent is neither recorded nor read.
 */
async function promptEvent(env: HookEnv): Promise<HookOutcome> {
  const { event } = env;
  if (event.inSubagent || event.prompt === undefined) return NO_OUTCOME;
  const record = await recordPrompt(env, event.prompt);
  const line = await promptApproval(env, event.prompt);
  if (line !== undefined) return asContext(line);
  // An owner command that is no approval (`/merge`, `/approve type <id>`) has been read and left to its comment.
  if (record === undefined || parseOwnerCommand(event.prompt) !== null) return NO_OUTCOME;
  const reminder = await promptReminder(env, record);
  return reminder.length === 0 ? NO_OUTCOME : asContext(...reminder);
}

function parsePayload(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new HookPayloadError('stdin is not valid JSON');
  }
}

/**
 * The variable each harness gives its hook commands with the directory of the project, from the
 * harness notes (docs/notes/harness-hooks-2026-11.md): Claude Code sets `CLAUDE_PROJECT_DIR`, Gemini
 * CLI `GEMINI_PROJECT_DIR` (the directory it was started in, which may be below the root). Codex
 * sets none, so for it a `cwd` outside a checkout falls through to the edited files.
 */
const PROJECT_DIR_VARIABLE: Record<HookHarness, string | undefined> = {
  claude: 'CLAUDE_PROJECT_DIR',
  codex: undefined,
  gemini: 'GEMINI_PROJECT_DIR',
};

/** The project directory the harness gave the hook (see `PROJECT_DIR_VARIABLE`); `undefined` when it gave none. */
function projectDirOf(event: HookEvent, ctx: HookContext): string | undefined {
  const variable = PROJECT_DIR_VARIABLE[event.harness];
  const projectDir = variable === undefined ? undefined : (ctx.env ?? process.env)[variable];
  return projectDir === undefined || projectDir === '' ? undefined : projectDir;
}

/**
 * The checkout whose config and local files the event uses: the one of the payload's `cwd`; when the
 * agent works outside any checkout, the one of the harness's project directory; for an edit, failing
 * both, the checkout of the first edited file in one (each file is still judged in its own checkout).
 * `undefined` when nothing resolves.
 */
async function anchorCheckout(event: HookEvent, ctx: HookContext, checkouts: CheckoutCache): Promise<Checkout | undefined> {
  const fromCwd = await cachedCheckoutOf(checkouts, event.cwd, ctx.gitFor);
  if (fromCwd !== undefined) return fromCwd;

  const projectDir = projectDirOf(event, ctx);
  if (projectDir !== undefined) {
    const fromProject = await cachedCheckoutOf(checkouts, projectDir, ctx.gitFor);
    if (fromProject !== undefined) return fromProject;
  }

  if (event.tool?.category === 'edit') {
    for (const path of event.tool.paths) {
      const holder = await cachedCheckoutOf(checkouts, dirname(realPathOf(path)), ctx.gitFor);
      if (holder !== undefined) return holder;
    }
  }
  return undefined;
}

/** Every step that can throw; what it throws is the reason the hook is skipped. Gives the stdout text. */
async function answer(
  harness: HookHarness,
  eventName: HookEventName,
  ctx: HookContext,
  deadline: Deadline,
): Promise<string> {
  const event = normalizePayload(harness, eventName, parsePayload(await ctx.readStdin()));
  const checkouts: CheckoutCache = new Map();
  const checkout = await anchorCheckout(event, ctx, checkouts);
  if (checkout === undefined) {
    const { tool } = event;
    if (tool === undefined || tool.category === 'edit') throw new Error(`${event.cwd} is not inside a git repository`);
    // No checkout, so no config and no mode: the rules that block in every mode still block, the
    // others only warn, and there is no main checkout to log a gap in.
    return renderOutput(harness, eventName, decide(otherViolations(tool, DEFAULT_MERGE_POLICY), 'observe'));
  }
  const cfg = configFor(ctx, checkout);

  const env: HookEnv = { ctx, event, checkout, cfg, deadline, checkouts };
  let outcome = NO_OUTCOME;
  let gaps: LoggedGap[] = [];
  if (event.event === 'pre-tool') ({ outcome, gaps } = await preTool(env));
  else if (event.event === 'session-start') outcome = await sessionStart(env);
  else outcome = await promptEvent(env);

  try {
    // In order, so a reader sees the lines as the rules found them.
    if (ctx.readOnly !== true) for (const gap of gaps) await appendJsonLine(mainRootOf(checkout), GAPS_FILE, gap);
  } catch {
    // A log that cannot be written must not turn a block into an allow.
  }
  return renderOutput(harness, eventName, outcome);
}

/** Prints the skip line and the harness's "nothing to say" answer. */
function skip(ctx: Pick<HookContext, 'out' | 'err'>, harness: HookHarness | undefined, reason: string): void {
  ctx.err(`sdlc: hook skipped: ${reason}`);
  const text = harness === undefined ? '' : emptyOutput(harness);
  if (text !== '') ctx.out(text);
}

/** Runs one hook event: reads the payload, applies the rules and prints the answer. Always resolves to 0. */
export async function runHook(harness: HookHarness, event: HookEventName, ctx: HookContext): Promise<0> {
  const deadline = deadlineOf(ctx.deadlineMs ?? DEADLINE_MS[event]);
  try {
    const text = await answer(harness, event, ctx, deadline);
    if (text !== '') ctx.out(text);
  } catch (error) {
    skip(ctx, harness, reasonOf(error));
  } finally {
    deadline.stop();
  }
  if (deadline.abandoned) ctx.exit?.(0);
  return 0;
}

const isOneOf = <T extends string>(values: readonly T[], value: string | undefined): value is T =>
  value !== undefined && (values as readonly string[]).includes(value);

/** `runHook` for the arguments of the command line: an unknown harness or event is skipped like any other problem. */
async function runHookCommand(
  harness: string | undefined,
  event: string | undefined,
  makeContext: () => HookContext | Promise<HookContext>,
): Promise<0> {
  const known = isOneOf(HOOK_HARNESSES, harness) ? harness : undefined;
  let ctx: HookContext;
  try {
    ctx = await makeContext();
  } catch (error) {
    skip(
      { out: text => void process.stdout.write(`${text}\n`), err: text => void process.stderr.write(`${text}\n`) },
      known,
      reasonOf(error),
    );
    return 0;
  }
  if (known === undefined) {
    skip(ctx, undefined, `unknown harness "${harness ?? ''}"`);
    return 0;
  }
  if (!isOneOf(HOOK_EVENTS, event)) {
    skip(ctx, known, `unknown event "${event ?? ''}"`);
    return 0;
  }
  return runHook(known, event, ctx);
}

/**
 * Registers `sdlc hook <harness> <event>`, which the hooks the kit renders into each harness's
 * settings run. The arguments are optional only so that a bad call is skipped with exit 0 rather
 * than rejected by the option parser.
 */
export function registerHookCommand(
  program: Command,
  makeContext: () => HookContext | Promise<HookContext>,
): void {
  program
    .command('hook')
    .description('Run a harness hook of the kit (called by the hooks in .claude, .codex and .gemini; not meant to be run by hand)')
    .argument('[harness]', `the harness: ${HOOK_HARNESSES.join(', ')}`)
    .argument('[event]', `the event: ${HOOK_EVENTS.join(', ')}`)
    .allowUnknownOption()
    .action(async (harness: string | undefined, event: string | undefined) => {
      process.exitCode = await runHookCommand(harness, event, makeContext);
    });
}
