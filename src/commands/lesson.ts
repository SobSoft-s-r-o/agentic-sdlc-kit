import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { Command } from 'commander';
import { loadConfig } from '../config/schema.js';
import { buildServed, LIMITS, oneLine, pathProblem, type LedgerRecord } from '../core/ledger.js';
import { appendRecords, readLedger } from '../experience/ledgerStore.js';
import { basisProblems, isLessonId, LESSON_ROLES, LESSONS_DIR, parseLesson, renderLesson, type Lesson } from '../experience/lessonFile.js';
import { renderBlock, selectLessons } from '../experience/lessonSelect.js';
import { reflectionReasons } from '../experience/reflect.js';
import { parseIssueNumber } from './context.js';
import type { ExperienceContext } from './experience.js';
import { errorAsJson } from './errors.js';

const NEEDS_REPOSITORY = 'the ledger needs a git repository';
const NEEDS_WORKING_TREE = 'lesson files need a git working tree';
const NOT_THROUGH_A_LINK = 'lesson files are not read or written through a link';
const PULL_REQUEST = 'open a pull request that changes only .sdlc/lessons/; the owner merges it';
const CONFIG_FILE = 'sdlc.config.yaml';
/** What a lesson file is read up to: a lesson at its limits is under 11,000 characters. */
const MAX_FILE_BYTES = 65_536;
const GIT_TIMEOUT_MS = 10_000;
/** The most that one git command may print, in bytes: the list of the files of a task, or of the lessons of a branch. */
const MAX_GIT_OUTPUT = 8 * 1024 * 1024;
/** The most lesson files that are read from the default branch; the rest are not, and are reported. */
export const MAX_LESSON_FILES = 200;
/** How many record ids of a reason are printed; `--json` has all of them. */
const SHOWN_RECORDS = 10;
const MAX_LABEL = 200;

/** One result to print: `text`, or `data` as JSON with `--json`. */
interface Printed {
  data: unknown;
  text: string;
}

/** Runs one command and prints what it gives; no text is no line. A failure is thrown, as the experience commands do; with `--json` it is printed as `{"error": ...}` and sets the exit code. */
async function respond(context: ExperienceContext, options: { json?: boolean }, work: () => Promise<Printed>): Promise<void> {
  try {
    const { data, text } = await work();
    if (options.json) context.out(JSON.stringify(data, null, 2));
    else if (text !== '') context.out(text);
  } catch (error) {
    if (options.json !== true) throw error;
    process.exitCode = 1;
    context.out(JSON.stringify(errorAsJson(error), null, 2));
  }
}

/** A value of the author's or of the command line on one line, within `max` characters, so that it cannot forge a line of what is printed. */
const label = (value: string, max = MAX_LABEL): string => oneLine(value, max);
const quote = (value: string): string => JSON.stringify(label(value, 60));

/**
 * The environment of every git run here, taken when it runs: the one of the process with replace objects off. `refs/replace/*` puts any object in the place of another one for `git show`, `git ls-tree` and the rest, so that
 * a blob or a commit that the owner merged could read as one that is only in this repository. What is read from the default branch is what its commit holds.
 */
const gitEnv = (): NodeJS.ProcessEnv => ({ ...process.env, GIT_NO_REPLACE_OBJECTS: '1' });

/** What `git` printed with the arguments, and its exit status. It is run without a shell and reads only. */
function git(cwd: string, args: string[]): { status: number | null; stdout: string } {
  const result = spawnSync('git', args, { cwd, env: gitEnv(), encoding: 'utf8', timeout: GIT_TIMEOUT_MS, maxBuffer: MAX_GIT_OUTPUT, stdio: ['ignore', 'pipe', 'ignore'] });
  if (result.error !== undefined) throw new Error('cannot run git');
  return { status: result.status, stdout: result.stdout };
}

/** What `git` printed as bytes, with at most `maxBuffer` of them: `tooLarge` when it wanted to print more (the command is then stopped). */
function gitBytes(cwd: string, args: string[], maxBuffer: number): { status: number | null; stdout: Buffer; tooLarge: boolean } {
  const result = spawnSync('git', args, { cwd, env: gitEnv(), timeout: GIT_TIMEOUT_MS, maxBuffer, stdio: ['ignore', 'pipe', 'ignore'] });
  const tooLarge = (result.error as NodeJS.ErrnoException | undefined)?.code === 'ENOBUFS';
  if (result.error !== undefined && !tooLarge) throw new Error('cannot run git');
  return { status: result.status, stdout: tooLarge ? Buffer.alloc(0) : result.stdout, tooLarge };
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

/** Whether `path` is `root` or under it, as written: nothing is resolved. */
export function pathIsInside(path: string, root: string): boolean {
  const from = relative(root, path);
  return from === '' || (from !== '..' && !from.startsWith(`..${sep}`) && !isAbsolute(from));
}

/**
 * Why the lesson files of the working tree are not to be read or written, or `undefined`: `.sdlc` or `.sdlc/lessons` is a symbolic link (a lesson file would be read or written
 * wherever the link points, in another directory of the repository or outside it), or the real path of `.sdlc/lessons` is not inside the real path of the working tree. What is not there
 * yet, or is no directory, is nothing to follow. It is one line, for a command to refuse with before it reads or writes a file.
 */
async function lessonsDirectoryProblem(workTree: string): Promise<string | undefined> {
  for (const dir of ['.sdlc', LESSONS_DIR]) {
    let info;
    try {
      info = await lstat(join(workTree, dir));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
      throw new Error(`cannot read ${dir}: ${typeof code === 'string' ? code : 'unknown error'}`);
    }
    if (info.isSymbolicLink()) return `${dir} is a symbolic link: ${NOT_THROUGH_A_LINK}`;
    if (!info.isDirectory()) return undefined;
  }
  try {
    const [real, root] = await Promise.all([realpath(join(workTree, LESSONS_DIR)), realpath(workTree)]);
    return pathIsInside(real, root) ? undefined : `${LESSONS_DIR} is not inside the working tree: ${NOT_THROUGH_A_LINK}`;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw new Error(`cannot read ${LESSONS_DIR}: ${typeof code === 'string' ? code : 'unknown error'}`);
  }
}

/** The count of entries named like no lesson, as the one line that says it: their names are never printed, whatever the file system or git holds. */
const unnamedText = (count: number, verb: string): string =>
  `${count} ${count === 1 ? 'entry' : 'entries'} whose name is not a lesson id; ${count === 1 ? 'it is' : 'they are'} not ${verb}`;

/**
 * The lesson files of the working tree: the names that are a lesson id and `.md`, by name (a link too, so that it is refused, not skipped), and how many other `.md` entries there are.
 * The name of one of those is nothing a command prints: it is text of whoever made the file, and so it is only counted.
 */
async function lessonFiles(workTree: string): Promise<{ names: string[]; unnamed: number }> {
  try {
    const entries = (await readdir(join(workTree, LESSONS_DIR), { withFileTypes: true })).filter(entry => entry.name.endsWith('.md') && (entry.isFile() || entry.isSymbolicLink()));
    const names = entries.map(entry => entry.name).filter(name => isLessonId(name.slice(0, -3)));
    return { names: names.sort(compareText), unnamed: entries.length - names.length };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { names: [], unnamed: 0 };
    throw new Error(`cannot read ${LESSONS_DIR}: ${typeof code === 'string' ? code : 'unknown error'}`);
  }
}

async function checkLessons(context: ExperienceContext, named: readonly string[]): Promise<string> {
  const records = await ledgerRecords(context);
  let files: Checked[];
  let unnamed = 0;
  if (named.length > 0) {
    files = [];
    for (const file of named) files.push(await checkFile(file, resolve(context.cwd, file), records));
  } else {
    const workTree = workingTree(context.cwd);
    const refused = await lessonsDirectoryProblem(workTree);
    if (refused !== undefined) throw new Error(refused);
    const found = await lessonFiles(workTree);
    unnamed = found.unnamed;
    files = [];
    for (const name of found.names) files.push(await checkFile(`${LESSONS_DIR}/${name}`, join(workTree, LESSONS_DIR, name), records));
  }
  if (files.length === 0 && unnamed === 0) return 'no lesson files';
  if (unnamed > 0 || files.some(file => file.problems.length > 0)) process.exitCode = 1;
  return [...(files.length === 0 ? [] : [report(files)]), ...(unnamed === 0 ? [] : [`${LESSONS_DIR}: ${unnamedText(unnamed, 'checked')}`])].join('\n');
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
  const refused = await lessonsDirectoryProblem(workTree);
  if (refused !== undefined) throw new Error(refused);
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
  const refused = await lessonsDirectoryProblem(workTree);
  if (refused !== undefined) throw new Error(refused);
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

// --- the lessons of the default branch, and lesson for ---------------------------------------------

/** What `readMergedLessons` read: the lessons, the files that were not lessons, and whether the remote-tracking ref was missing. */
export interface MergedLessons {
  /** Every lesson that passes `parseLesson`, the retired ones too, by id. */
  lessons: Lesson[];
  /**
   * The files that are none, whose name is a lesson id and `.md`: the path in the repository and why (and one entry for `.sdlc/lessons` itself when there are more files than are read). The reasons
   * of `parseLesson` quote up to 60 characters of the file, so no command prints them: `lesson for` prints the path only, and `metrics` prints neither.
   */
  skipped: { file: string; problems: string[] }[];
  /** How many `.md` entries have a name that is not a lesson id (a file, a link, a directory or a submodule): they are counted and never named, because a name is text of whoever made the file. */
  unnamed: number;
  /** There is no `refs/remotes/origin/<default branch>` in this repository: nothing could be read. */
  missingRef: boolean;
}

/**
 * The lesson files of `refs/remotes/origin/<defaultBranch>:.sdlc/lessons/`, read with `git ls-tree` and `git show` and with nothing else: not the working tree, not the index,
 * not any other ref, so that a lesson is only ever what the owner merged. Only regular files count (a link, a directory, a file that is not named for a lesson id is skipped), at
 * most `MAX_LESSON_FILES` of them are looked at, each at most 65,536 bytes of UTF-8. Git is run without a shell, with the name of a file only after it has been checked to be an id.
 */
export async function readMergedLessons(cwd: string, defaultBranch: string): Promise<MergedLessons> {
  const ref = `refs/remotes/origin/${defaultBranch}`;
  if (git(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).status !== 0) return { lessons: [], skipped: [], unnamed: 0, missingRef: true };
  const listing = gitBytes(cwd, ['ls-tree', '--full-tree', '-z', `${ref}:${LESSONS_DIR}`], MAX_GIT_OUTPUT);
  if (listing.tooLarge) throw new Error(`cannot read ${LESSONS_DIR} of origin/${defaultBranch}: the directory is too large`);
  // No such directory on the branch is no lessons.
  if (listing.status !== 0) return { lessons: [], skipped: [], unnamed: 0, missingRef: false };

  const entries = listing.stdout
    .toString('utf8')
    .split('\0')
    .flatMap(entry => {
      // `<mode> <type> <object>` and a tab, then the name.
      const tab = entry.indexOf('\t');
      const [mode, type] = entry.slice(0, tab).split(' ');
      const name = entry.slice(tab + 1);
      return tab > 0 && name.endsWith('.md') ? [{ mode, type, name }] : [];
    });
  const lessons: Lesson[] = [];
  const skipped: MergedLessons['skipped'] = [];
  let unnamed = 0;
  for (const { mode, type, name } of entries.slice(0, MAX_LESSON_FILES)) {
    // A name that is not a lesson id is only counted: it is never printed, and never given to git.
    if (!isLessonId(name.slice(0, -3))) {
      unnamed += 1;
      continue;
    }
    const file = `${LESSONS_DIR}/${name}`;
    const skip = (...problems: string[]): void => void skipped.push({ file, problems });
    if (type !== 'blob' || (mode !== '100644' && mode !== '100755')) {
      skip('it is not a regular file');
    } else {
      const blob = gitBytes(cwd, ['show', '--no-textconv', `${ref}:${file}`], MAX_FILE_BYTES);
      let content: string | undefined;
      try {
        content = blob.tooLarge || blob.status !== 0 ? undefined : new TextDecoder('utf-8', { fatal: true }).decode(blob.stdout);
      } catch {
        skip('the file is not valid UTF-8');
        continue;
      }
      if (content === undefined) {
        skip(blob.tooLarge ? `the file is larger than ${MAX_FILE_BYTES} bytes` : 'the file cannot be read');
        continue;
      }
      const parsed = parseLesson(name, content);
      if (parsed.lesson === undefined) skip(...parsed.problems);
      else lessons.push(parsed.lesson);
    }
  }
  if (entries.length > MAX_LESSON_FILES) skipped.push({ file: LESSONS_DIR, problems: [`there are more than ${MAX_LESSON_FILES} files; the rest are not read`] });
  return { lessons: lessons.sort((a, b) => compareText(a.id, b.id)), skipped, unnamed, missingRef: false };
}

/** The lessons of the default branch of the project that `cwd` is in: the branch is the one of the configuration, and the lessons are `readMergedLessons` of it. */
export async function mergedLessonsOf(cwd: string): Promise<MergedLessons & { branch: string }> {
  const workTree = workingTree(cwd);
  const branch = defaultBranch(workTree);
  return { ...(await readMergedLessons(workTree, branch)), branch };
}

/** A role as the lesson files name it, exactly. */
function parseRole(value: string): string {
  const role = LESSON_ROLES.find(known => known === value.trim());
  if (role === undefined) throw new Error(`Invalid role ${quote(value)} (expected one of: ${LESSON_ROLES.join(', ')})`);
  return role;
}

/** The files the task changed on its branch since it was cut from `ref`: `git diff --name-only --no-renames <merge base>...HEAD`. `undefined` when `HEAD` and `ref` have no common commit. */
function taskFiles(workTree: string, ref: string): string[] | undefined {
  const base = git(workTree, ['merge-base', ref, 'HEAD']);
  const commit = base.stdout.trim();
  if (base.status !== 0 || !/^[0-9a-f]{40,64}$/.test(commit)) return undefined;
  const diff = git(workTree, ['diff', '--name-only', '--no-renames', '-z', `${commit}...HEAD`, '--']);
  if (diff.status !== 0) throw new Error('cannot list the files that the task changed');
  return diff.stdout.split('\0').filter(name => name !== '');
}

async function serveLessons(context: ExperienceContext, options: { role: string; issue: string; files?: string[] }): Promise<Printed> {
  const role = parseRole(options.role);
  const issue = parseIssueNumber(options.issue);
  const named = (options.files ?? []).map(file => {
    const problem = pathProblem(file);
    if (problem !== undefined) throw new Error(`Invalid --files entry ${quote(file)}: ${problem}`);
    return file;
  });
  const workTree = workingTree(context.cwd);
  const root = context.repoRoot();
  if (root === undefined) throw new Error(NEEDS_REPOSITORY);
  const warn = context.err ?? ((text: string): void => void process.stderr.write(`${text}\n`));
  const branch = defaultBranch(workTree);
  const ref = `refs/remotes/origin/${branch}`;
  const merged = await readMergedLessons(workTree, branch);
  if (merged.missingRef) warn(`warning: there is no origin/${branch} here, so no lesson is served; run "git fetch origin"`);
  // What is said of a file is its path, when its name is a lesson id: the reasons quote the file, a name that is no id is text of its author, and a lesson is only ever shown in the block.
  if (merged.unnamed > 0) warn(`warning: ${LESSONS_DIR} on origin/${branch}: ${unnamedText(merged.unnamed, 'read')}`);
  for (const { file } of merged.skipped) {
    warn(file === LESSONS_DIR ? `warning: ${label(file)} on origin/${branch} has more than ${MAX_LESSON_FILES} files; the rest are not read` : `warning: skipped ${label(file)} on origin/${branch}: it does not pass "sdlc lesson check"`);
  }

  let files = named;
  if (!merged.missingRef) {
    const changed = taskFiles(workTree, ref);
    if (changed === undefined) warn(`warning: HEAD and origin/${branch} have no common commit, so the files of the task are only those of --files`);
    files = [...(changed ?? []), ...named];
  }
  const categories = [...new Set((await readLedger(root)).records.flatMap(record => (record.type === 'finding' && record.issue === issue && record.category !== undefined ? [record.category] : [])))];
  const { text, served } = renderBlock(selectLessons({ lessons: merged.lessons, role, files, categories }));

  let digest: string | null = null;
  let recorded = false;
  if (served.length > 0) {
    digest = createHash('sha256').update(text).digest('hex');
    const { written } = await appendRecords(root, [buildServed({ issue, at: context.now(), role, lessons: served.map(found => found.id), digest })]);
    recorded = written.length > 0;
  }
  return { data: { role, issue, lessons: served.map(found => found.id), digest, text, recorded, missingRef: merged.missingRef, skipped: merged.skipped.map(entry => label(entry.file)), unnamed: merged.unnamed }, text };
}

/**
 * Registers `reflect due`, and `lesson check`, `lesson add`, `lesson retire` and `lesson for`. They read the local ledger and the files of the working tree and write only
 * the one lesson file of `add` and `retire` and the `served` record of `for`: no tracker, no network, no git command that writes. The CLI registers them only with `SDLC_EXPERIENCE=1`,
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
    .command('for')
    .description('Print the lessons of the default branch that fit a role and a task, in a fixed frame, and record that they were served')
    .requiredOption('--role <role>', 'the role the lessons are for, such as developer or reviewer')
    .requiredOption('--issue <n>', 'the task')
    .option('--files <paths...>', 'more files of the task than its commits changed, relative to the repository root')
    .option('--json', 'print machine-readable JSON')
    .action(async (options: { role: string; issue: string; files?: string[]; json?: boolean }) => {
      await respond(context, options, () => serveLessons(context, options));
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
