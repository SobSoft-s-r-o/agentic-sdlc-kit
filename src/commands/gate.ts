import type { Command } from 'commander';
import { planGate, type GatePlan } from '../core/gate.js';
import type { GateName, GateRecord } from '../core/types.js';
import type { GitRunner } from '../install/provision.js';
import { isTransportError } from '../outbox/outbox.js';
import {
  commit,
  CommandError,
  parseChoice,
  parseIssueNumber,
  reasonOf,
  runCommand,
  shortSha,
  type CommandContext,
} from './context.js';
import { taskIssueOf } from './githook.js';

/** Runs one shell command of a gate and resolves with its exit code. */
export type GateRunner = (command: string) => Promise<number>;

export interface GateContext extends CommandContext {
  /** Git, run in the checkout the command is run in (a task's worktree), not in the main checkout. */
  git: GitRunner;
  runGate: GateRunner;
}

export interface GateSelector {
  /** The task whose branch is checked out. */
  task?: number;
  /** `<base>..<head>`: the changes from the merge base of the two revisions to the second. */
  range?: string;
  /** Defaults to `task` for a task and for files, and to `release` for a range. */
  gate?: GateName;
}

/** `base` and `head` are empty strings for `gatePlan` with `files`. */
export interface GatePlanned {
  plan: GatePlan;
  base: string;
  head: string;
  issue?: number;
}

export interface GateRan extends GatePlanned {
  results: { command: string; exitCode: number; durationMs: number }[];
  passed: boolean;
  /**
   * `--task` only: whether the state was written to the task. With `recorded: true` a `recordError` means
   * only the board sync failed after that; with `recorded: false` it says why nothing was written.
   */
  recorded?: boolean;
  recordError?: string;
  /** The record could not be written because GitHub did not answer: running the gate again may work. */
  recordRetryable?: boolean;
  /** The commands left the checkout different from the commit they tested; `passed` is false then. */
  checkoutChanged?: boolean;
  /** What changed: `HEAD moved to <12 characters>`, or the first changed path (`, ...` when there are more). */
  checkoutChange?: string;
}

const GATE_NAMES: readonly GateName[] = ['task', 'release'];

/** A refusal for untracked files names this many of them. */
const MAX_UNTRACKED_NAMED = 3;

/** Control characters: C0, DEL and C1. */
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/g;

/** Shows control characters as `\xNN`, so a file name cannot start a line of its own or move the cursor of a terminal. */
const escapeControl = (text: string): string =>
  text.replace(CONTROL_CHARACTERS, character => `\\x${character.charCodeAt(0).toString(16).padStart(2, '0')}`);

const NOTHING_CONFIGURED = 'no quality gate is configured: add quality_gate to sdlc.config.yaml';
const NO_MERGE_BASE_HINT = 'run git fetch origin (a shallow clone needs git fetch --unshallow)';

/** The output of a git call that must succeed. */
async function gitText(ctx: GateContext, args: string[]): Promise<string> {
  const result = await ctx.git(args);
  if (result.code !== 0) {
    const reason = result.stderr.trim().split('\n')[0] || `exit ${result.code}`;
    throw new Error(`git ${args.join(' ')} failed: ${reason}`);
  }
  return result.stdout;
}

/** The trimmed output of a git call whose failure the caller words itself; `undefined` when it failed or printed nothing. */
async function gitAnswer(ctx: GateContext, args: string[]): Promise<string | undefined> {
  const result = await ctx.git(args);
  const text = result.code === 0 ? result.stdout.trim() : '';
  return text === '' ? undefined : text;
}

/** The paths of a `-z` listing: NUL-separated and never quoted, so any file name arrives as it is. */
const pathsOf = (listing: string): string[] => listing.split('\0').filter(path => path !== '');

/** The branch that is checked out; `undefined` on a detached HEAD. */
async function checkedOutBranch(ctx: GateContext): Promise<string | undefined> {
  // The full ref, not `--short`: with a tag of the same name `--short` prints `heads/task/7-x`.
  const result = await ctx.git(['symbolic-ref', '-q', 'HEAD']);
  // With `-q` a detached HEAD is exit 1 and no output; any other failure is not a detached HEAD.
  if (result.code === 1 && result.stdout.trim() === '') return undefined;
  if (result.code !== 0) throw new Error(`git symbolic-ref -q HEAD failed: ${result.stderr.trim() || `exit ${result.code}`}`);
  const ref = result.stdout.trim();
  return ref.startsWith(BRANCH_REF_PREFIX) ? ref.slice(BRANCH_REF_PREFIX.length) : ref;
}

const BRANCH_REF_PREFIX = 'refs/heads/';

interface StatusEntry {
  path: string;
  untracked: boolean;
}

/** What differs from `HEAD` in the checkout: tracked changes and untracked files that are not ignored. */
async function checkoutStatus(ctx: GateContext): Promise<StatusEntry[]> {
  // `--ignore-submodules=untracked`: the config can say `ignore = all` and hide a submodule that is at another
  // commit, but `none` would also flag the untracked build output inside a submodule on a clean run.
  const output = await gitText(ctx, [
    'status',
    '--porcelain',
    '-z',
    '--untracked-files=normal',
    '--ignore-submodules=untracked',
  ]);
  const fields = output.split('\0');
  const entries: StatusEntry[] = [];
  for (let i = 0; i < fields.length; i += 1) {
    const field = fields[i] ?? '';
    if (field === '') continue;
    const code = field.slice(0, 2);
    entries.push({ path: field.slice(3), untracked: code === '??' });
    // A rename or a copy is followed by the path it came from, which has no status of its own.
    if (code.includes('R') || code.includes('C')) i += 1;
  }
  return entries;
}

/** The first changed path, and `, ...` when there are more. */
const firstPath = (entries: readonly StatusEntry[]): string =>
  `${entries[0]?.path ?? ''}${entries.length > 1 ? ', ...' : ''}`;

/** The files that differ between `base` and `head`. */
async function changedFiles(ctx: GateContext, base: string, head: string): Promise<string[]> {
  // `--ignore-submodules=none`: a branch's `.gitmodules` can say `ignore = all` and hide a pointer change.
  // `--` ends the revisions, so a file named like a commit id cannot make the call ambiguous.
  const files = pathsOf(
    await gitText(ctx, ['diff', '--name-only', '--no-renames', '--ignore-submodules=none', '-z', base, head, '--']),
  );
  // The git runner decodes UTF-8: the bytes of a name that is not valid arrive as U+FFFD, and two different names
  // would be one name that does not exist.
  const invalid = files.find(file => file.includes('\uFFFD'));
  if (invalid !== undefined) {
    throw new Error(`a changed file name is not valid UTF-8 (${escapeControl(invalid)}): the gate cannot pass it to a command`);
  }
  return files;
}

/** A plan that would pass having run nothing, while its mode says something had to run: the config has no gate. */
function checked(plan: GatePlan): GatePlan {
  if (plan.mode === 'full' && plan.commands.length === 0) throw new Error(NOTHING_CONFIGURED);
  return plan;
}

/** The commits of `--task` or `--range`, and the gate to plan for them. */
async function resolveRevisions(
  ctx: GateContext,
  selector: GateSelector,
): Promise<{ base: string; head: string; issue?: number; gate: GateName }> {
  if (selector.task !== undefined) {
    const { task: issue } = selector;
    const branch = await checkedOutBranch(ctx);
    if (taskIssueOf(branch) !== issue) {
      throw new Error(
        `branch ${branch ?? 'a detached HEAD'} is not the branch of #${issue}: run this in the task's worktree`,
      );
    }
    const head = (await gitText(ctx, ['rev-parse', 'HEAD'])).trim();
    const remote = `origin/${ctx.cfg.github.defaultBranch}`;
    const base = await gitAnswer(ctx, ['merge-base', 'HEAD', remote]);
    if (base === undefined) throw new Error(`no merge base with ${remote}: ${NO_MERGE_BASE_HINT}`);
    return { base, head, issue, gate: selector.gate ?? 'task' };
  }

  const range = selector.range ?? '';
  const dots = range.indexOf('..');
  const [from, to] = dots < 0 ? ['', ''] : [range.slice(0, dots), range.slice(dots + 2)];
  // A third dot (`a...b`) or a leading dash is not a revision this command reads.
  if (from === '' || to === '' || to.startsWith('.') || from.startsWith('-') || to.startsWith('-')) {
    throw new Error('--range needs <base>..<head>');
  }
  const commitOf = async (revision: string): Promise<string> => {
    const sha = await gitAnswer(ctx, ['rev-parse', '--verify', `${revision}^{commit}`]);
    if (sha === undefined) throw new Error(`cannot resolve ${revision} to a commit`);
    return sha;
  };
  const [fromSha, head] = [await commitOf(from), await commitOf(to)];
  const base = await gitAnswer(ctx, ['merge-base', fromSha, head]);
  if (base === undefined) throw new Error(`no merge base between ${from} and ${to}: ${NO_MERGE_BASE_HINT}`);
  return { base, head, gate: selector.gate ?? 'release' };
}

/** Plans the changes of `--task` or `--range`: reads the changed files and the files that exist at head from git. */
async function planFromGit(ctx: GateContext, selector: GateSelector): Promise<GatePlanned> {
  const { base, head, issue, gate } = await resolveRevisions(ctx, selector);
  const changed = await changedFiles(ctx, base, head);
  const existing = new Set(pathsOf(await gitText(ctx, ['ls-tree', '-r', '--name-only', '-z', head])));
  const plan = checked(
    planGate({ quality: ctx.cfg.quality, fullGate: ctx.cfg.qualityGate, gate, changed, existing, base, head }),
  );
  return { plan, base, head, ...(issue === undefined ? {} : { issue }) };
}

/**
 * A config with neither `quality_gate` nor `quality` has no gate to run: it is refused before git is asked
 * anything. (A `quality` block without a `quality_gate` is a config error, so only a hand-built config
 * object has one; `checked` refuses its full plan.)
 */
function requireConfigured(ctx: GateContext): void {
  if (ctx.cfg.quality === undefined && ctx.cfg.qualityGate.length === 0) throw new Error(NOTHING_CONFIGURED);
}

/**
 * Which checks a change needs, and why; runs nothing and writes nothing, and never reads the tracker.
 * Exactly one of `task` (the task's branch, checked out here, against its merge base with
 * `origin/<default branch>`), `range` (`<base>..<head>`, from the merge base of the two) and `files`
 * (the changed paths as given, no git call; `{base}` and `{head}` stay as written in the commands).
 */
export async function gatePlan(
  ctx: GateContext,
  input: GateSelector & { files?: string[] },
): Promise<GatePlanned> {
  const given = [input.task, input.range, input.files].filter(selected => selected !== undefined).length;
  if (given !== 1) throw new Error('give --task <issue>, --range <base>..<head> or --files <path...>');
  requireConfigured(ctx);

  if (input.files !== undefined) {
    const files = input.files.map(file => file.replace(/^(?:\.\/)+/, ''));
    const plan = checked(
      planGate({
        quality: ctx.cfg.quality,
        fullGate: ctx.cfg.qualityGate,
        gate: input.gate ?? 'task',
        changed: files,
        existing: new Set(files),
        base: '{base}',
        head: '{head}',
      }),
    );
    return { plan, base: '', head: '' };
  }
  return planFromGit(ctx, input);
}

/**
 * Plans like `gatePlan` (for `task` or `range`), then runs the commands one after the other and stops
 * at the first failure unless `keepGoing`. The gate tests the checkout, so its head must be `HEAD` and
 * no tracked file may be modified. With `task` the result is then recorded on the task (the tracker is
 * first read here, after the commands); a record that cannot be written is `recorded: false`, not a
 * rejection, because the checks did run. A command that cannot be started at all (no shell) is a
 * rejection, and nothing is recorded.
 */
export async function gateRun(ctx: GateContext, input: GateSelector & { keepGoing?: boolean }): Promise<GateRan> {
  if ((input.task === undefined) === (input.range === undefined)) {
    throw new Error('give --task <issue> or --range <base>..<head>');
  }
  requireConfigured(ctx);
  const planned = await planFromGit(ctx, input);
  const { plan, base, head, issue } = planned;

  const checkedOut = (await gitText(ctx, ['rev-parse', 'HEAD'])).trim();
  if (checkedOut !== head) throw new Error(`the gate tests the checkout: check out ${shortSha(head)} first`);
  const before = await checkoutStatus(ctx);
  if (before.some(entry => !entry.untracked)) {
    throw new Error('uncommitted changes in tracked files: commit them first, the gate records the commit it tested');
  }
  if (before.length > 0) {
    const names = before.slice(0, MAX_UNTRACKED_NAMED).map(entry => escapeControl(entry.path)).join(', ');
    const more = before.length > MAX_UNTRACKED_NAMED ? ', ...' : '';
    throw new Error(
      `untracked files (${names}${more}): commit them or add them to .gitignore first, the gate records the commit it tested`,
    );
  }

  const results: GateRan['results'] = [];
  for (const { command } of plan.commands) {
    const started = performance.now();
    let exitCode: number;
    try {
      exitCode = await ctx.runGate(command);
    } catch (error) {
      // The shell could not be started: no check ran, so there is nothing true to record.
      throw new Error(`gate command could not run: ${reasonOf(error)}; nothing was recorded`);
    }
    results.push({ command, exitCode, durationMs: Math.round(performance.now() - started) });
    if (exitCode !== 0 && input.keepGoing !== true) break;
  }

  // A check that moved HEAD or left a file behind means the tree that passed is not the commit that is recorded.
  let checkoutChange: string | undefined;
  if (results.length > 0) {
    const after = (await gitText(ctx, ['rev-parse', 'HEAD'])).trim();
    if (after !== head) checkoutChange = `HEAD moved to ${shortSha(after)}`;
    else {
      const left = await checkoutStatus(ctx);
      if (left.length > 0) checkoutChange = firstPath(left);
    }
  }
  const passed =
    results.length === plan.commands.length && results.every(result => result.exitCode === 0) && checkoutChange === undefined;
  const ran: GateRan = {
    ...planned,
    results,
    passed,
    ...(checkoutChange === undefined ? {} : { checkoutChanged: true, checkoutChange }),
  };
  if (issue === undefined) return ran;

  const record: Omit<GateRecord, 'at'> = {
    gate: plan.gate,
    head,
    base,
    mode: plan.mode,
    scopes: plan.scopes.map(scope => scope.name),
    levels: plan.levels,
    passed,
  };
  try {
    await commit(ctx, issue, { kind: 'gate_recorded', record });
    return { ...ran, recorded: true };
  } catch (error) {
    // The state comment is written before the board is synced: a failure after it leaves the record in place.
    if (error instanceof CommandError && (error.step === 'syncFields' || error.step === 'setIssueOpen')) {
      return { ...ran, recorded: true, recordError: reasonOf(error) };
    }
    return {
      ...ran,
      recorded: false,
      recordError: reasonOf(error),
      ...(isTransportError(error) ? { recordRetryable: true } : {}),
    };
  }
}

/** `gate <gate>: <mode>[ (<scopes>)][ on <head>][ against <base>]`; a plan made from files has neither commit. */
function modeLine(plan: GatePlan, head: string, base: string): string {
  const scopes = plan.scopes.length > 0 ? ` (${plan.scopes.map(scope => scope.name).join(', ')})` : '';
  const on = head === '' ? '' : ` on ${shortSha(head)}`;
  const against = base === '' ? '' : ` against ${shortSha(base)}`;
  return `gate ${plan.gate}: ${plan.mode}${scopes}${on}${against}`;
}

/** The lines of a summary, with control characters shown as `\xNN`: a file name can be in any line. */
const printable = (lines: readonly string[]): string => lines.map(escapeControl).join('\n');

export function describePlanned({ plan, head, base }: GatePlanned): string {
  const lines = [modeLine(plan, head, base), plan.reason];
  if (plan.scopes.length > 0) {
    lines.push('changed files:', ...plan.scopes.map(scope => `  ${scope.name}: ${scope.files.join(', ')}`));
  }
  if (plan.skipped.length > 0) lines.push(`skipped files: ${plan.skipped.join(', ')}`);
  lines.push(plan.commands.length === 0 ? 'commands: none' : 'commands:', ...plan.commands.map(c => `  ${c.command}`));
  return printable(lines);
}

export function describeRan(result: GateRan): string {
  const { plan, head, base, issue, results, passed } = result;
  const lines = [`${modeLine(plan, head, base)}: ${passed ? 'passed' : 'FAILED'}`, plan.reason];
  for (const { command, exitCode, durationMs } of results) {
    lines.push(`  ${command}: exit ${exitCode}, ${(durationMs / 1000).toFixed(1)}s`);
  }
  // The commands after a failure were left out; the results are a prefix of the plan's commands.
  for (const { command } of plan.commands.slice(results.length)) lines.push(`  ${command}: not run`);
  if (result.checkoutChanged === true) {
    lines.push(
      `the checks changed the checkout (${result.checkoutChange}): commit or discard the changes and run the gate again`,
    );
  }
  if (result.recorded === true) {
    lines.push(
      result.recordError === undefined
        ? `recorded on #${issue}`
        : `recorded on #${issue}; the board is not synced: ${result.recordError}`,
    );
  }
  if (result.recorded === false) {
    const retry = result.recordRetryable === true ? '; run it again when GitHub answers' : '';
    lines.push(`NOT RECORDED on #${issue}: ${result.recordError}${retry}`);
  }
  return printable(lines);
}

interface SelectorOptions {
  task?: string;
  range?: string;
  gate?: string;
  json?: boolean;
}

/** The selector the options name; a number or a gate that does not parse is an error. */
const selectorOf = (options: SelectorOptions): GateSelector => ({
  task: options.task === undefined ? undefined : parseIssueNumber(options.task),
  range: options.range,
  gate: options.gate === undefined ? undefined : parseChoice(options.gate, GATE_NAMES, 'gate'),
});

export type GateContextFactory = () => GateContext | Promise<GateContext>;

/** Registers `sdlc gate plan` and `sdlc gate run`. Neither is queued for `sdlc sync`: a run is not repeatable later. */
export function registerGateCommand(program: Command, makeContext: GateContextFactory): void {
  const gate = program.command('gate').description('Run the checks a change needs');

  gate
    .command('plan')
    .description('Show which checks would run for a change, and why')
    .option('--task <issue>', 'the task whose branch is checked out: its changes since the default branch')
    .option('--range <base>..<head>', 'the changes from the merge base of two revisions to the second')
    .option('--files <path...>', 'a list of changed paths, without reading git')
    .option('--gate <name>', 'task or release (default: task; release with --range)')
    .option('--json', 'print machine-readable JSON')
    .action(async (options: SelectorOptions & { files?: string[] }) => {
      await runCommand(
        makeContext,
        options,
        ctx => gatePlan(ctx, { ...selectorOf(options), files: options.files }),
        describePlanned,
      );
    });

  gate
    .command('run')
    .description('Run them; for a task, record the result')
    .option('--task <issue>', 'the task whose branch is checked out: its changes since the default branch')
    .option('--range <base>..<head>', 'the changes from the merge base of two revisions to the second; nothing is recorded')
    .option('--gate <name>', 'task or release (default: task; release with --range)')
    .option('--keep-going', 'run every command, also after one failed')
    .option('--json', 'print machine-readable JSON')
    .action(async (options: SelectorOptions & { keepGoing?: boolean }) => {
      await runCommand(
        makeContext,
        options,
        async ctx => {
          const ran = await gateRun(ctx, { ...selectorOf(options), keepGoing: options.keepGoing === true });
          if (!ran.passed || ran.recorded === false) process.exitCode = 1;
          return ran;
        },
        describeRan,
      );
    });
}
