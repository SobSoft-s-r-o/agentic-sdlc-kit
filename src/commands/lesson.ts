import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import type { Command } from 'commander';
import { loadConfig } from '../config/schema.js';
import { LIMITS, oneLine, type LedgerRecord } from '../core/ledger.js';
import { readLedger } from '../experience/ledgerStore.js';
import { basisProblems, isLessonId, LESSONS_DIR, parseLesson, renderLesson, type Lesson } from '../experience/lessonFile.js';
import { reflectionReasons } from '../experience/reflect.js';
import { parseIssueNumber } from './context.js';
import type { ExperienceContext } from './experience.js';
import { errorAsJson } from './errors.js';

const NEEDS_REPOSITORY = 'the ledger needs a git repository';
const NEEDS_WORKING_TREE = 'lesson files need a git working tree';
const PULL_REQUEST = 'open a pull request that changes only .sdlc/lessons/; the owner merges it';
const CONFIG_FILE = 'sdlc.config.yaml';
/** What a lesson file is read up to: a lesson at its limits is under 11,000 characters. */
const MAX_FILE_BYTES = 65_536;
const GIT_TIMEOUT_MS = 10_000;
/** How many record ids of a reason are printed; `--json` has all of them. */
const SHOWN_RECORDS = 10;
const MAX_LABEL = 200;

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

/** A value of the author's or of the command line on one line, within `max` characters, so that it cannot forge a line of what is printed. */
const label = (value: string, max = MAX_LABEL): string => oneLine(value, max);
const quote = (value: string): string => JSON.stringify(label(value, 60));

/** What `git` printed with the arguments, and its exit status. It is run without a shell and reads only. */
function git(cwd: string, args: string[]): { status: number | null; stdout: string } {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: GIT_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'] });
  if (result.error !== undefined) throw new Error('cannot run git');
  return { status: result.status, stdout: result.stdout };
}

/** The top of the working tree that `cwd` is in: the lessons of a task are in its worktree, not in the main checkout that has the ledger. */
function workingTree(cwd: string): string {
  const { status, stdout } = git(cwd, ['rev-parse', '--show-toplevel']);
  if (status !== 0 || stdout.trim() === '') throw new Error(NEEDS_WORKING_TREE);
  return stdout.trim();
}

/** The records of the local ledger, or none when the context has no repository. */
async function ledgerRecords(context: ExperienceContext): Promise<readonly LedgerRecord[]> {
  const root = context.repoRoot();
  return root === undefined ? [] : (await readLedger(root)).records;
}

// --- reflect due ------------------------------------------------------------------------------------

/** One reason as a line: the task, the kind, why, and the first ids of the records that say so. */
function reasonLine(reason: { issue: number; kind: string; text: string; records: string[] }): string {
  const shown = reason.records.slice(0, SHOWN_RECORDS);
  const more = reason.records.length > shown.length ? `, and ${reason.records.length - shown.length} more` : '';
  return `#${reason.issue} ${reason.kind}: ${reason.text} (records: ${shown.join(', ')}${more})`;
}

async function showDue(context: ExperienceContext, issueText: string | undefined): Promise<Printed> {
  const root = context.repoRoot();
  if (root === undefined) throw new Error(NEEDS_REPOSITORY);
  const issue = issueText === undefined ? undefined : parseIssueNumber(issueText);
  const reasons = reflectionReasons((await readLedger(root)).records, issue);
  return { data: { reasons }, text: reasons.length === 0 ? 'no reflection due' : reasons.map(reasonLine).join('\n') };
}

// --- lesson check, add and retire -------------------------------------------------------------------

/** The text of a lesson file, or why it cannot be used: it is not there, not a regular file (a link, a directory), too large, or not readable. */
async function readLessonFile(path: string): Promise<{ content: string } | { problem: string }> {
  const failed = (error: unknown): { problem: string } => {
    const code = (error as NodeJS.ErrnoException).code;
    return { problem: code === 'ENOENT' ? 'the file does not exist' : `the file cannot be read: ${typeof code === 'string' ? code : 'unknown error'}` };
  };
  try {
    const info = await lstat(path);
    if (!info.isFile()) return { problem: 'it is not a regular file' };
    if (info.size > MAX_FILE_BYTES) return { problem: `the file is larger than ${MAX_FILE_BYTES} bytes` };
    return { content: await readFile(path, 'utf8') };
  } catch (error) {
    return failed(error);
  }
}

/** A file after the check: what is wrong with it, what could not be checked, and the lesson when it is fine. */
interface Checked {
  name: string;
  problems: string[];
  notes: string[];
  lesson?: Lesson;
  /** Set when the file could not be used at all (not there, not a regular file, too large): the one problem says why, and no check was made. */
  unusable?: true;
}

/** The check of `parseLesson` and then of the basis against the ledger. The file name `parseLesson` is given is the name of the file itself. */
async function checkFile(name: string, path: string, records: readonly LedgerRecord[]): Promise<Checked> {
  const read = await readLessonFile(path);
  if ('problem' in read) return { name, problems: [read.problem], notes: [], unusable: true };
  const { lesson, problems } = parseLesson(basename(path), read.content);
  if (lesson === undefined) return { name, problems, notes: [] };
  const basis = basisProblems(lesson, records);
  return { name, problems: basis.problems, notes: basis.notes, lesson };
}

/** The files as lines: the name and `ok` or the number of problems, then the problems and the notes, one line each. */
function report(files: readonly Checked[]): string {
  return files
    .flatMap(({ name, problems, notes }) => [
      problems.length === 0 ? `${label(name)}: ok` : `${label(name)}: ${problems.length} problem${problems.length === 1 ? '' : 's'}`,
      ...problems.map(problem => `  problem: ${label(problem, 400)}`),
      ...notes.map(note => `  note: ${label(note, 400)}`),
    ])
    .join('\n');
}

const compareText = (x: string, y: string): number => (x < y ? -1 : x > y ? 1 : 0);

/** The names of the lesson files of the working tree, by name: every `.md` in the directory, a link too (so that it is refused, not skipped). */
async function lessonFiles(workTree: string): Promise<string[]> {
  try {
    const entries = await readdir(join(workTree, LESSONS_DIR), { withFileTypes: true });
    return entries
      .filter(entry => entry.name.endsWith('.md') && (entry.isFile() || entry.isSymbolicLink()))
      .map(entry => entry.name)
      .sort(compareText);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return [];
    throw new Error(`cannot read ${LESSONS_DIR}: ${typeof code === 'string' ? code : 'unknown error'}`);
  }
}

async function checkLessons(context: ExperienceContext, named: readonly string[]): Promise<string> {
  const records = await ledgerRecords(context);
  let files: Checked[];
  if (named.length > 0) {
    files = [];
    for (const file of named) files.push(await checkFile(file, resolve(context.cwd, file), records));
  } else {
    const workTree = workingTree(context.cwd);
    files = [];
    for (const name of await lessonFiles(workTree)) files.push(await checkFile(`${LESSONS_DIR}/${name}`, join(workTree, LESSONS_DIR, name), records));
  }
  if (files.length === 0) return 'no lesson files';
  if (files.some(file => file.problems.length > 0)) process.exitCode = 1;
  return report(files);
}

/** The default branch of the project, from its configuration; `main` when the working tree has none. A configuration that cannot be read is no reason to guess. */
function defaultBranch(workTree: string): string {
  const path = join(workTree, CONFIG_FILE);
  if (!existsSync(path)) return 'main';
  try {
    return loadConfig(path).github.defaultBranch;
  } catch (error) {
    throw new Error(`cannot read the default branch from ${CONFIG_FILE}: ${label(error instanceof Error ? error.message : String(error), 300)}`);
  }
}

/** Whether the file of lesson `id` is on `origin/<branch>`, as the last fetch left that ref; `unknown` when there is no such ref. Reads the object database only. */
function onDefaultBranch(workTree: string, branch: string, id: string): 'yes' | 'no' | 'unknown' {
  const ref = `refs/remotes/origin/${branch}`;
  if (git(workTree, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).status !== 0) return 'unknown';
  return git(workTree, ['cat-file', '-e', `${ref}:${LESSONS_DIR}/${id}.md`]).status === 0 ? 'yes' : 'no';
}

async function addLesson(context: ExperienceContext, options: { from: string }): Promise<string> {
  const workTree = workingTree(context.cwd);
  const draft = resolve(context.cwd, options.from);
  const checked = await checkFile(options.from, draft, await ledgerRecords(context));
  // A draft that is not there or cannot be read is a failure of the command; one that fails the check is its answer.
  if (checked.unusable === true) throw new Error(`cannot use the draft ${label(options.from)}: ${checked.problems[0]}`);
  if (checked.lesson === undefined || checked.problems.length > 0) {
    process.exitCode = 1;
    return report([checked]);
  }
  const { lesson } = checked;
  const path = `${LESSONS_DIR}/${lesson.id}.md`;
  const target = join(workTree, path);
  const exists = (where: string): Error => new Error(`lesson "${lesson.id}" exists already: ${path} is ${where}`);
  if (existsSync(target)) throw exists('in this working tree');
  const branch = defaultBranch(workTree);
  const notes = [...checked.notes];
  switch (onDefaultBranch(workTree, branch, lesson.id)) {
    case 'yes':
      throw exists(`on origin/${branch}`);
    case 'unknown':
      notes.push(`there is no origin/${branch} here, so the id is not checked against the default branch; run "git fetch origin"`);
      break;
    case 'no':
      break;
  }
  await mkdir(join(workTree, LESSONS_DIR), { recursive: true });
  try {
    // `wx`: the file is made only when it is not there, and a link in its place is not followed.
    await writeFile(target, renderLesson(lesson), { flag: 'wx' });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') throw exists('in this working tree');
    throw new Error(`cannot write ${path}: ${typeof code === 'string' ? code : 'unknown error'}`);
  }
  return [`wrote ${path}`, ...notes.map(note => `note: ${label(note, 400)}`), PULL_REQUEST].join('\n');
}

/** A line `status: active` (or retired), as the front matter of a lesson has it; the value may be quoted. */
const STATUS_LINE = /^status:[ \t]*(["']?)(active|retired)\1[ \t]*\r?$/;

async function retireLesson(context: ExperienceContext, id: string, options: { reason: string }): Promise<string> {
  const reason = label(options.reason, LIMITS.reason);
  if (reason === '') throw new Error('a reason is needed');
  const workTree = workingTree(context.cwd);
  // The id is the name of the file: anything that is not the shape of one is never put into a path.
  if (!isLessonId(id)) throw new Error(`unknown lesson ${quote(id)}: a lesson id is 3 to 64 lower-case letters, digits and -`);
  const path = `${LESSONS_DIR}/${id}.md`;
  const read = await readLessonFile(join(workTree, path));
  if ('problem' in read) {
    if (read.problem === 'the file does not exist') throw new Error(`unknown lesson ${quote(id)}: there is no ${path} in this working tree`);
    throw new Error(`cannot retire ${path}: ${read.problem}`);
  }
  const lines = read.content.split('\n');
  const closing = lines.findIndex((line, index) => index > 0 && line.replace(/\r$/, '') === '---');
  const found = lines[0]?.replace(/\r$/, '') === '---' && closing > 0 ? lines.flatMap((line, index) => (index > 0 && index < closing && STATUS_LINE.test(line) ? [index] : [])) : [];
  if (found.length !== 1) throw new Error(`cannot find a line "status: active" in the front matter of ${path}`);
  const at = found[0]!;
  if (STATUS_LINE.exec(lines[at]!)![2] === 'retired') return `${path} is retired already`;
  // Only this line is written differently, its line end as it was.
  lines[at] = `status: retired${lines[at]!.endsWith('\r') ? '\r' : ''}`;
  await writeFile(join(workTree, path), lines.join('\n'));
  return [`retired ${path}`, `reason: ${reason}`, PULL_REQUEST].join('\n');
}

/**
 * Registers `reflect due`, and `lesson check`, `lesson add` and `lesson retire`. They read the local ledger and the files of the working tree and write only
 * the one lesson file of `add` and `retire`: no tracker, no network, no git command that writes. The CLI registers them only with `SDLC_EXPERIENCE=1`,
 * through `registerExperienceCommands`.
 */
export function registerLessonCommands(program: Command, context: ExperienceContext): void {
  program
    .command('reflect')
    .description('Find out whether a reflection on a task is due')
    .command('due')
    .description('Say why a reflection is due, with the ids of the records that say so')
    .argument('[issue]', 'issue number (default: every task)')
    .option('--json', 'print machine-readable JSON')
    .action(async (issue: string | undefined, options: { json?: boolean }) => {
      await respond(context, options, () => showDue(context, issue));
    });

  const lesson = program.command('lesson').description('Check and propose the lessons of the project, files under .sdlc/lessons/');
  lesson
    .command('check')
    .description('Check lesson files (default: every one under .sdlc/lessons/ of the working tree); exits with 1 when one has a problem')
    .argument('[files...]', 'lesson files')
    .action(async (files: string[]) => {
      context.out(await checkLessons(context, files));
    });

  lesson
    .command('add')
    .description('Check a draft and write it as .sdlc/lessons/<id>.md in the working tree, for a pull request the owner merges')
    .requiredOption('--from <draft>', 'the draft, a lesson file named <id>.md')
    .action(async (options: { from: string }) => {
      context.out(await addLesson(context, options));
    });

  lesson
    .command('retire')
    .description('Set the status of a lesson of the working tree to retired, for a pull request the owner merges')
    .argument('<id>', 'the id of the lesson')
    .requiredOption('--reason <text>', 'why it is retired')
    .action(async (id: string, options: { reason: string }) => {
      context.out(await retireLesson(context, id, options));
    });
}
