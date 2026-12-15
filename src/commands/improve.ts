import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Command } from 'commander';
import { loadConfig } from '../config/schema.js';
import { oneLine, type LedgerRecord } from '../core/ledger.js';
import { AUDIT_KINDS, auditGates, isTestFile, type AddedLine, type AuditFinding } from '../experience/gateAudit.js';
import { scanWeakSpots, type LessonOutcome, type WeakSpot } from '../experience/improveScan.js';
import { readLedger } from '../experience/ledgerStore.js';
import { lessonMetrics } from '../experience/metrics.js';
import { parseIssueNumber } from './context.js';
import { errorAsJson } from './errors.js';
import type { ExperienceContext } from './experience.js';
import { mergedLessonsOf } from './lesson.js';

const NEEDS_REPOSITORY = 'the ledger needs a git repository';
const NEEDS_WORKING_TREE = 'gate audit needs a git working tree';
const CONFIG_FILE = 'sdlc.config.yaml';
const GIT_TIMEOUT_MS = 20_000;
/** The most that one git command may print, in bytes: the list of the tracked files of a repository, or the changes of a task. */
const MAX_LISTING = 32 * 1024 * 1024;
/** The most that the patch of one test file may be, in bytes. */
const MAX_PATCH = 8 * 1024 * 1024;
/** The most test files of a task whose added lines are read: one git run for each. */
const MAX_TEST_FILES = 300;
/** The longest line of a file that is looked at for a disabled test; what is after it is not. */
const MAX_LINE = 2000;
/** How many findings of a kind and how many record ids of a weak spot a command prints; `--json` has all of them. */
const SHOWN_FINDINGS = 20;
const SHOWN_RECORDS = 10;
const MAX_LABEL = 200;
const MAX_TEXT = 400;
const BRANCH_PREFIX = 'refs/heads/';
const LESSONS_NOT_SCANNED = 'lessons were not scanned: they cannot be read from the default branch here (run "git fetch origin")';

/** One result to print: `text`, or `data` as JSON with `--json`. */
interface Printed {
  data: unknown;
  text: string;
}

/** Runs one command and prints what it gives. A failure is thrown, as the experience commands do; with `--json` it is printed as `{"error": ...}` and sets the exit code. */
async function respond(context: ExperienceContext, options: { json?: boolean }, work: () => Promise<Printed>): Promise<void> {
  try {
    const { data, text } = await work();
    context.out(options.json ? JSON.stringify(data, null, 2) : text);
  } catch (error) {
    if (options.json !== true) throw error;
    process.exitCode = 1;
    context.out(JSON.stringify(errorAsJson(error), null, 2));
  }
}

/**
 * A value that the caller did not type (a path from git, a glob from the configuration, a step or a key from the ledger) on one line, within `max` characters: control and invisible characters are
 * turned into a space (or removed), so that it cannot forge a line of what is printed. `--json` carries the value as it is.
 */
const label = (value: string, max = MAX_LABEL): string => oneLine(value, max);

// --- git ------------------------------------------------------------------------------------------------

/**
 * The environment of every git run here, taken when it runs: the one of the process with replace objects off (`refs/replace/*` would put any object in the place of another one), pathspecs taken
 * literally (a file name is never a pattern) and no optional lock (nothing is written, not even an index that is out of date).
 */
const gitEnv = (): NodeJS.ProcessEnv => ({ ...process.env, GIT_NO_REPLACE_OBJECTS: '1', GIT_LITERAL_PATHSPECS: '1', GIT_OPTIONAL_LOCKS: '0' });

interface GitResult {
  status: number | null;
  stdout: string;
  /** Git wanted to print more than `maxBuffer`; the run was stopped and `stdout` is empty. */
  tooLarge: boolean;
}

/**
 * What `git` printed with the arguments, and its exit status. It is run without a shell, with the file system monitor of the repository's configuration off (a command from a configuration file is not run),
 * and it reads only.
 */
function git(cwd: string, args: readonly string[], maxBuffer = MAX_LISTING): GitResult {
  const result = spawnSync('git', ['-c', 'core.fsmonitor=false', ...args], { cwd, env: gitEnv(), encoding: 'utf8', timeout: GIT_TIMEOUT_MS, maxBuffer, stdio: ['ignore', 'pipe', 'ignore'] });
  const code = (result.error as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ENOBUFS') return { status: result.status, stdout: '', tooLarge: true };
  if (result.error !== undefined) throw new Error(code === 'ETIMEDOUT' ? 'git took too long to answer' : 'cannot run git');
  return { status: result.status, stdout: result.stdout, tooLarge: false };
}

/** The names of a `-z` listing: separated by NUL and never quoted, so that any file name arrives as it is. */
const namesOf = (listing: string): string[] => listing.split('\0').filter(name => name !== '');

/** The top of the working tree that `cwd` is in. */
function workingTree(cwd: string): string {
  const { status, stdout } = git(cwd, ['rev-parse', '--show-toplevel']);
  if (status !== 0 || stdout.trim() === '') throw new Error(NEEDS_WORKING_TREE);
  return stdout.trim();
}

/** The commit that `ref` names, or `undefined` when there is none. */
function commitOf(cwd: string, ref: string): string | undefined {
  const { status, stdout } = git(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  const commit = stdout.trim();
  return status === 0 && /^[0-9a-f]{40,64}$/.test(commit) ? commit : undefined;
}

// --- gate audit -----------------------------------------------------------------------------------------

/** The files of the index, by name. */
function trackedFiles(workTree: string): string[] {
  const listing = git(workTree, ['ls-files', '-z']);
  if (listing.tooLarge) throw new Error('too many tracked files to audit');
  if (listing.status !== 0) throw new Error('cannot list the tracked files');
  return namesOf(listing.stdout);
}

/** One entry of `git diff --name-status`: its status letter, the path it is now at and, for a rename or a copy, the path it came from. */
interface Change {
  status: string;
  path: string;
  from?: string;
}

/** The entries of `git diff --name-status -z`: a status, then a path, or two for a rename (`R087`) or a copy (`C100`). */
function changesOf(listing: string): Change[] {
  const tokens = listing.split('\0');
  if (tokens.at(-1) === '') tokens.pop();
  const changes: Change[] = [];
  for (let at = 0; at < tokens.length; ) {
    const status = (tokens[at] ?? '').slice(0, 1);
    const moved = status === 'R' || status === 'C';
    const [first, second] = [tokens[at + 1], tokens[at + 2]];
    at += moved ? 3 : 2;
    if (moved && first !== undefined && second !== undefined) changes.push({ status, from: first, path: second });
    else if (!moved && first !== undefined) changes.push({ status, path: first });
  }
  return changes;
}

/** The lines that `patch` (a `git diff -U0` of one file) adds, with their numbers in the new file. */
function addedLinesOf(file: string, patch: string): AddedLine[] {
  const added: AddedLine[] = [];
  let next = 0;
  let inHunk = false;
  for (const line of patch.split('\n')) {
    // A line of a hunk starts with a space, a plus, a minus or a backslash: one that starts with `diff` or `@@` is a header of git's.
    if (line.startsWith('diff --git ')) {
      inHunk = false;
    } else if (line.startsWith('@@')) {
      const start = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      inHunk = start !== null;
      if (start !== null) next = Number(start[1]);
    } else if (inHunk && line.startsWith('+')) {
      added.push({ file, line: next, text: line.slice(1, MAX_LINE + 1) });
      next += 1;
    }
  }
  return added;
}

interface BranchChanges {
  base: string;
  deleted: string[];
  added: AddedLine[];
  /** Test files of the task whose added lines were not read: more than `MAX_TEST_FILES`, a name that is not valid UTF-8, or a patch that is too large. */
  unread: number;
}

/**
 * What the branch `task/<n>-…` that is checked out did since its merge base with `refs/remotes/origin/<default branch>`: the files it deleted, and the lines it added to the test files it changed or made. The branch name has to start
 * with `task/<n>-`, exactly. A renamed file is not a deleted one, and the lines it had before are not added ones. Refuses, with a line that says why, a branch that is not the task's, a ref that is not there, and no common commit.
 */
function branchChanges(workTree: string, task: number, defaultBranch: string): BranchChanges {
  const wrong = (what: string): Error => new Error(`${what} is not the branch of #${task} (task/${task}-...): run this in the task's worktree`);
  const head = git(workTree, ['symbolic-ref', '-q', 'HEAD']);
  // With `-q` a detached HEAD is exit 1 and no output; any other failure is not one.
  if (head.status === 1 && head.stdout.trim() === '') throw wrong('HEAD is detached, so it');
  if (head.status !== 0) throw new Error('cannot read the branch that is checked out');
  const ref = head.stdout.trim();
  const branch = ref.startsWith(BRANCH_PREFIX) ? ref.slice(BRANCH_PREFIX.length) : ref;
  if (!branch.startsWith(`task/${task}-`)) throw wrong(`branch ${label(branch)}`);

  // The remote-tracking ref by its full name, so that a local branch or a tag of the same name is not taken for it.
  const remote = commitOf(workTree, `refs/remotes/origin/${defaultBranch}`);
  if (remote === undefined) throw new Error(`there is no origin/${label(defaultBranch)} here, so the changes of the task cannot be found; run "git fetch origin"`);
  const tip = commitOf(workTree, 'HEAD');
  const merge = git(workTree, ['merge-base', remote, 'HEAD']);
  const base = merge.stdout.trim();
  if (tip === undefined || merge.status !== 0 || !/^[0-9a-f]{40,64}$/.test(base)) throw new Error(`HEAD and origin/${label(defaultBranch)} have no common commit`);

  const listing = git(workTree, ['diff', '--name-status', '-z', '--find-renames', '--no-ext-diff', '--no-textconv', '--no-color', base, tip, '--']);
  if (listing.status !== 0 || listing.tooLarge) throw new Error('cannot list the changes of the task');
  const changes = changesOf(listing.stdout);

  const added: AddedLine[] = [];
  let unread = 0;
  const tests = changes.filter(change => 'AMRC'.includes(change.status) && isTestFile(change.path));
  for (const change of tests) {
    // `�`: the name is not valid UTF-8, so what was read is not the name git knows.
    if (added.length < 0 || tests.indexOf(change) >= MAX_TEST_FILES || change.path.includes('�') || (change.from ?? '').includes('�')) {
      unread += 1;
      continue;
    }
    const patch = git(workTree, ['diff', '-U0', '--find-renames', '--no-ext-diff', '--no-textconv', '--no-color', base, tip, '--', ...(change.from === undefined ? [] : [change.from]), change.path], MAX_PATCH);
    if (patch.status !== 0 || patch.tooLarge) unread += 1;
    else added.push(...addedLinesOf(change.path, patch.stdout));
  }
  return { base, deleted: changes.filter(change => change.status === 'D').map(change => change.path), added, unread };
}

/** The configuration of the working tree, or the line that says why there is none. */
function readConfig(workTree: string): ReturnType<typeof loadConfig> {
  const path = join(workTree, CONFIG_FILE);
  if (!existsSync(path)) throw new Error(`there is no ${CONFIG_FILE} in this working tree`);
  try {
    return loadConfig(path);
  } catch (error) {
    throw new Error(`cannot read ${CONFIG_FILE}: ${label(error instanceof Error ? error.message : String(error), 300)}`);
  }
}

/** The findings by kind, each as a line (a path and a text, on one line), at most `SHOWN_FINDINGS` of a kind; then the notes and `nothing was changed`. */
export function formatAudit(findings: readonly AuditFinding[], notes: readonly string[]): string {
  const lines: string[] = [];
  for (const kind of AUDIT_KINDS) {
    const ofKind = findings.filter(found => found.kind === kind);
    if (ofKind.length === 0) continue;
    lines.push(`${kind} (${ofKind.length})`);
    for (const found of ofKind.slice(0, SHOWN_FINDINGS)) lines.push(`  ${label(found.path)}: ${label(found.text, MAX_TEXT)}`);
    if (ofKind.length > SHOWN_FINDINGS) lines.push(`  and ${ofKind.length - SHOWN_FINDINGS} more; --json has all of them`);
  }
  if (findings.length === 0) lines.push('no findings');
  return [...lines, ...notes, 'nothing was changed'].join('\n');
}

async function auditGate(context: ExperienceContext, options: { task?: string }): Promise<Printed> {
  // A call that is wrong is refused before anything is read.
  const task = options.task === undefined ? undefined : parseIssueNumber(options.task);
  const workTree = workingTree(context.cwd);
  const config = readConfig(workTree);
  const tracked = trackedFiles(workTree);
  const branch = task === undefined ? undefined : branchChanges(workTree, task, config.github.defaultBranch);
  const findings = auditGates({
    quality: config.quality,
    riskPaths: config.merge?.riskPaths ?? [],
    securityPaths: config.merge?.securityPaths ?? [],
    tracked,
    ...(branch === undefined ? {} : { branch: { deleted: branch.deleted, added: branch.added } }),
  });
  const notes =
    branch === undefined
      ? ['note: deleted-test and disabled-test read the changes of a task branch: pass --task <n>']
      : branch.unread === 0
        ? []
        : [`note: the added lines of ${branch.unread} changed test file(s) were not read (at most ${MAX_TEST_FILES} are read, and a name that is not valid UTF-8 or a patch over 8 MiB is not)`];
  return {
    data: { findings, branch: branch !== undefined, ...(task === undefined || branch === undefined ? {} : { task, base: branch.base, unread: branch.unread }) },
    text: formatAudit(findings, notes),
  };
}

// --- improve scan ---------------------------------------------------------------------------------------

const recordsText = (count: number): string => `${count} record${count === 1 ? '' : 's'}`;

/** The weak spots as lines, the first marked a hypothesis; each with its text, its severity and role when it has them, and its first record ids. */
export function formatScan(spots: readonly WeakSpot[], recordCount: number, notes: readonly string[]): string {
  const lines: string[] = [];
  if (recordCount === 0) lines.push('no records yet');
  else if (spots.length === 0) lines.push(`no repeated weak spots in ${recordsText(recordCount)}`);
  else {
    lines.push(`weak spots in ${recordsText(recordCount)}, most tasks first; the first one is a hypothesis to test`);
    spots.forEach((spot, index) => {
      lines.push(`${index + 1}. ${spot.kind} ${label(spot.key)}${index === 0 ? ' (hypothesis)' : ''}`);
      lines.push(`   ${label(spot.text, MAX_TEXT)}`);
      const facts = [...(spot.severity === undefined ? [] : [`severity ${spot.severity}`]), ...(spot.role === undefined ? [] : [`role ${spot.role}`])];
      if (facts.length > 0) lines.push(`   ${facts.join('; ')}`);
      const shown = spot.records.slice(0, SHOWN_RECORDS);
      lines.push(`   records: ${shown.map(id => label(id)).join(', ')}${spot.records.length > shown.length ? `, and ${spot.records.length - shown.length} more` : ''}`);
    });
  }
  return [...lines, ...notes].join('\n');
}

/** Where each lesson that was served went and where it came back, from the lessons of the default branch; `undefined` and no lesson when they cannot be read, and the line that says so. */
async function lessonOutcomes(context: ExperienceContext, ledger: readonly LedgerRecord[]): Promise<{ outcomes?: LessonOutcome[]; note?: string }> {
  // The lessons are looked at only when the ledger says one was served.
  if (!ledger.some(record => record.type === 'served')) return {};
  try {
    const merged = await mergedLessonsOf(context.cwd);
    return merged.missingRef ? { note: LESSONS_NOT_SCANNED } : { outcomes: lessonMetrics(ledger, merged.lessons) };
  } catch {
    // Whatever went wrong (no repository, a configuration that cannot be read), the line is the same and says nothing of it.
    return { note: LESSONS_NOT_SCANNED };
  }
}

async function scanLedger(context: ExperienceContext): Promise<Printed> {
  const root = context.repoRoot();
  if (root === undefined) throw new Error(NEEDS_REPOSITORY);
  const ledger = await readLedger(root);
  const { outcomes, note } = await lessonOutcomes(context, ledger.records);
  const spots = scanWeakSpots(ledger.records, outcomes);
  const notes = [...(ledger.skipped.length === 0 ? [] : [`skipped ${ledger.skipped.length} unreadable line(s) of the ledger`]), ...(note === undefined ? [] : [note])];
  return {
    data: { records: ledger.records.length, weakSpots: spots.map((spot, index) => ({ ...spot, hypothesis: index === 0 })), notes, skipped: ledger.skipped },
    text: formatScan(spots, ledger.records.length, notes),
  };
}

/**
 * Registers `gate audit` (on the `gate` command that is there, or on one it makes) and `improve scan`. They read the configuration, the tracked files, the history of one branch, the local ledger and the lessons of the
 * default branch, and write nothing: no tracker, no network, no file. They have no authority; no gate, merge or approval reads what they print. The CLI registers them only with `SDLC_EXPERIENCE=1`, through `registerExperienceCommands`.
 */
export function registerImproveCommands(program: Command, context: ExperienceContext): void {
  const gate = program.commands.find(command => command.name() === 'gate') ?? program.command('gate').description('Run the checks a change needs');
  gate
    .command('audit')
    .description('Look for what the gate configuration leaves unchecked, and what a task branch did to the tests; read-only, nothing is changed')
    .option('--task <n>', 'also read the changes of the task branch task/<n>-... since its merge base with origin/<default branch>')
    .option('--json', 'print machine-readable JSON')
    .action(async (options: { task?: string; json?: boolean }) => {
      await respond(context, options, () => auditGate(context, options));
    });

  program
    .command('improve')
    .description('Find what repeats in the local ledger')
    .command('scan')
    .description('List the weak spots that repeat in the ledger, most tasks first, with the ids of the records; the first is a hypothesis to test; read-only')
    .option('--json', 'print machine-readable JSON')
    .action(async (options: { json?: boolean }) => {
      await respond(context, options, () => scanLedger(context));
    });
}
