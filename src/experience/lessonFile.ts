import { parseDocument } from 'yaml';
import { compileGlob, GlobError } from '../core/glob.js';
import { FINDING_CATEGORIES, LIMITS, oneLine, pathProblem, type LedgerRecord } from '../core/ledger.js';
import { commandLine, foldText, frameMarker, headingLine, mixedScriptWord, relaxingPhrase, roleLabelLine, templateBraces } from './guardWords.js';

/** Where the lesson files are, relative to the root of a working tree: one file `<id>.md` per lesson. */
export const LESSONS_DIR = '.sdlc/lessons';

/** The roles a lesson can be for: the agents of `templates/agents/`. */
export const LESSON_ROLES = [
  'analyst',
  'architect',
  'deployment-manager',
  'developer',
  'diagnostician',
  'docs-writer',
  'final-reviewer',
  'release-manager',
  'reviewer',
  'scout',
  'security-reviewer',
  'tester',
] as const;

/** The longest a lesson can be: its text in characters, and how many paths and basis findings it lists. */
export const LESSON_LIMITS = { body: 600, paths: 20, findings: 10 } as const;

/** One lesson: advice from earlier tasks, with the reason it was written. */
export interface Lesson {
  id: string;
  title: string;
  status: 'active' | 'retired';
  roles: string[];
  paths: string[];
  categories: string[];
  /** What it rests on: the tasks, the titles of their findings, and how severe the worst of them was. */
  basis: { issues: number[]; findings: string[]; severity: 'critical' | 'important' };
  /** A date, `YYYY-MM-DD`. */
  created: string;
  text: string;
}

/** The longest a file is read, in characters. A lesson at its limits is under 11,000. */
const MAX_FILE = 16_384;
const MAX_ECHO = 60;
/** The longest message of the YAML library that a problem quotes. */
const MAX_YAML_MESSAGE = 200;

const ID_FORMAT = /^[a-z0-9][a-z0-9-]{2,63}$/;
const DATE_FORMAT = /^(\d{4})-(\d{2})-(\d{2})$/;
/** A control character other than a line feed, or one that does not show (zero-width, bidi, a variation selector, a line or paragraph separator), or a lone surrogate. */
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\u2028\u2029]/u;
/** The characters that read as an angle bracket: the ASCII ones and the look-alikes that `foldText` leaves. */
const ANGLE_BRACKETS = /[<>\u2039\u203a\u27e8\u27e9\u276c-\u2771\u3008-\u300b]/u;
/** A character entity (`&lt;`, `&#60;`, `&#x3c;`): a way to write an angle bracket or any other character that the text is checked for. */
const ENTITY = /&(?:#\d+|#x[0-9a-f]+|[a-z][a-z0-9]*);/u;
/** A link: any scheme before `://` (so `http://`, `https://`, `ftp://`), the bracket and parenthesis of a Markdown link, `www.`, and the schemes that have no `//`. */
const LINK = /[a-z][a-z0-9+.-]*:\/\/|\]\(|\bwww\.|\b(?:mailto|javascript|data|file|tel):\S/u;

/** Whether `id` is the id of a lesson: the name of its file without `.md`, so that it is never a path. */
export const isLessonId = (id: string): boolean => ID_FORMAT.test(id);

const FRONT_KEYS = ['id', 'title', 'status', 'roles', 'paths', 'categories', 'basis', 'created'] as const;
const BASIS_KEYS = ['issues', 'findings', 'severity'] as const;

/** A value of the author's, quoted as JSON on one line within 60 characters, so that a problem cannot carry a line break or fake a line of ours. */
const quote = (value: unknown): string => JSON.stringify(oneLine(typeof value === 'string' ? value : String(value), MAX_ECHO));

type Raw = Record<string, unknown>;
const isRaw = (value: unknown): value is Raw => typeof value === 'object' && value !== null && !Array.isArray(value);
const own = (raw: Raw, key: string): unknown => (Object.hasOwn(raw, key) ? raw[key] : undefined);

/** The problems of the keys of `raw`: the ones it has that are not `known`, and the ones of `known` it has not. */
function keyProblems(raw: Raw, known: readonly string[], where: string): string[] {
  const problems: string[] = [];
  for (const key of Object.keys(raw)) if (!known.includes(key)) problems.push(`${where}unknown key ${quote(key)}`);
  for (const key of known) if (!Object.hasOwn(raw, key)) problems.push(`${where}missing key ${quote(key)}`);
  return problems;
}

/**
 * What a text that reaches an agent must not hold, whatever it says: a backtick, an angle bracket (a tag of the prompt that could be made to close the frame),
 * a link, a phrase that relaxes a rule, a line that reads as a command, a line that starts with `#` or with a role label, a double brace, a word of the frame that the lesson is
 * served in (or another way to say that the lessons end), a word that mixes scripts.
 * Looked for in the text as `foldText` folds it. The control and invisible characters are refused for the whole file, before.
 */
function textProblems(label: string, text: string): string[] {
  const folded = foldText(text);
  const problems: string[] = [];
  if (folded.includes('`')) problems.push(`${label} must not contain a backtick`);
  if (ANGLE_BRACKETS.test(folded)) problems.push(`${label} must not contain "<" or ">"`);
  if (ENTITY.test(folded)) problems.push(`${label} must not contain a character entity such as "&lt;"`);
  if (LINK.test(folded)) problems.push(`${label} must not contain a link`);
  const phrase = relaxingPhrase(text);
  if (phrase !== undefined) problems.push(`${label} must not contain the phrase ${quote(phrase)}: a lesson is advice and relaxes no rule`);
  const command = commandLine(text);
  if (command !== undefined) problems.push(`${label} must not have a line that reads as a command: ${quote(command)}`);
  const heading = headingLine(text);
  if (heading !== undefined) problems.push(`${label} must not have a line that starts with "#": ${quote(heading)}`);
  const speaker = roleLabelLine(text);
  if (speaker !== undefined) problems.push(`${label} must not have a line that starts with a role label: ${quote(speaker)}`);
  if (templateBraces(text)) problems.push(`${label} must not contain "{{" or "}}"`);
  const marker = frameMarker(text);
  if (marker !== undefined) problems.push(`${label} must not contain ${quote(marker)}: it is a sentence of the frame that lessons are served in`);
  const mixed = mixedScriptWord(text);
  if (mixed !== undefined) problems.push(`${label} must not mix Latin letters with Cyrillic or Greek ones in a word: ${quote(mixed)}`);
  return problems;
}

/** A list of `min` to `max` entries, each a string; the entries, or the problems. */
function readStrings(raw: Raw, key: string, where: string, min: number, max: number, problems: string[]): string[] | undefined {
  const value = own(raw, key);
  const label = `${where}${key}`;
  if (!Array.isArray(value)) {
    problems.push(`${label} must be a list`);
    return undefined;
  }
  if (value.length < min || value.length > max) problems.push(`${label} must have ${min === max ? min : `${min} to ${max}`} ${max === 1 ? 'entry' : 'entries'}${value.length > max ? `, not ${value.length}` : ''}`);
  const strings: string[] = [];
  value.forEach((entry: unknown, index) => {
    if (typeof entry === 'string') strings.push(entry);
    else problems.push(`${label}[${index}] must be a string`);
  });
  return strings.length === value.length ? strings : undefined;
}

/** Whether `text` is a real calendar date written `YYYY-MM-DD`. */
function isDate(text: string): boolean {
  const match = DATE_FORMAT.exec(text);
  if (match === null) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/** The first line of a message of the YAML library, on one line, cut: the rest of it is a copy of the source. */
function yamlProblem(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  const reason = oneLine(text.split('\n')[0]!.replace(/:\s*$/, ''), MAX_YAML_MESSAGE);
  return `the front matter is not valid YAML: ${reason}`;
}

/** The front matter and the body of a file, or why it has none. A line `---` opens the front matter on the first line and the next one closes it. */
function splitFile(text: string): { front: string; body: string } | { problem: string } {
  const lines = text.split('\n');
  if (lines[0] !== '---') return { problem: 'the file must start with a line "---", the front matter, and a line "---" after it' };
  const end = lines.indexOf('---', 1);
  if (end < 0) return { problem: 'the front matter is not closed by a line "---"' };
  return { front: lines.slice(1, end).join('\n'), body: lines.slice(end + 1).join('\n') };
}

/** The front matter as the values it holds, or the problems with it. */
function readFront(front: string): { raw: Raw } | { problems: string[] } {
  const doc = parseDocument(front, { uniqueKeys: true });
  // Not `parse`: it prints the warnings, and an unknown tag is a problem here.
  const problems = [...doc.errors, ...doc.warnings].map(yamlProblem);
  if (doc.errors.length > 0) return { problems };
  let value: unknown;
  try {
    // No alias at all: a lesson is flat, and an alias is how a small file becomes a large one.
    value = doc.toJS({ maxAliasCount: 0 });
  } catch (error) {
    return { problems: [...problems, yamlProblem(error)] };
  }
  if (!isRaw(value)) return { problems: [...problems, 'the front matter must be a mapping of keys to values'] };
  return problems.length > 0 ? { problems } : { raw: value };
}

/**
 * A lesson file: front matter between two lines `---`, then the body, which is the text. Gives the lesson when the file is fine and every problem
 * (one line each, with the author's values quoted) when it is not. `fileName` is the name of the file with its `.md`: the `id` must be it.
 * The front matter has exactly the keys `id`, `title`, `status`, `roles`, `paths`, `categories`, `basis` (`issues`, `findings`, `severity`) and `created`.
 * The title and the body must not hold a backtick, an angle bracket, a link, a phrase of `RELAXING_PHRASES` or a line that reads as a command;
 * and the file holds no control or invisible character, other than the line feeds. The basis needs two different tasks, or the severity `critical`.
 */
export function parseLesson(fileName: string, content: string): { lesson?: Lesson; problems: string[] } {
  if (content.length > MAX_FILE) return { problems: [`the file is longer than ${MAX_FILE} characters`] };
  // A file written on Windows has `\r\n`; any other `\r` is a control character.
  const text = content.replace(/\r\n/g, '\n');
  if (INVISIBLE.test(text.replace(/\n/g, ''))) return { problems: ['the file must not contain control or invisible characters other than line feeds'] };
  const parts = splitFile(text);
  if ('problem' in parts) return { problems: [parts.problem] };
  const front = readFront(parts.front);
  if ('problems' in front) return { problems: front.problems };
  const { raw } = front;
  const problems = keyProblems(raw, FRONT_KEYS, '');

  const id = own(raw, 'id');
  if (Object.hasOwn(raw, 'id')) {
    if (typeof id !== 'string' || !ID_FORMAT.test(id)) problems.push('id must be 3 to 64 characters: lower-case letters, digits and -, starting with a letter or a digit');
    else if (!fileName.endsWith('.md')) problems.push(`the file name ${quote(fileName)} must end in .md`);
    else if (fileName.slice(0, -3) !== id) problems.push(`id ${quote(id)} must be the name of the file without .md (${quote(fileName.slice(0, -3))})`);
  }

  const title = own(raw, 'title');
  if (Object.hasOwn(raw, 'title')) {
    if (typeof title !== 'string') problems.push('title must be a string');
    else if (title === '') problems.push('title must not be empty');
    else if (oneLine(title, LIMITS.title) !== title) problems.push(`title must be one line of at most ${LIMITS.title} characters, with no control or invisible character`);
    else problems.push(...textProblems('title', title));
  }

  const status = own(raw, 'status');
  if (Object.hasOwn(raw, 'status') && status !== 'active' && status !== 'retired') problems.push('status must be active or retired');

  const roles = Object.hasOwn(raw, 'roles') ? readStrings(raw, 'roles', '', 1, LESSON_ROLES.length, problems) : undefined;
  roles?.forEach((role, index) => {
    if (!(LESSON_ROLES as readonly string[]).includes(role)) problems.push(`roles[${index}] ${quote(role)} is not a role (${LESSON_ROLES.join(', ')})`);
  });

  const paths = Object.hasOwn(raw, 'paths') ? readStrings(raw, 'paths', '', 1, LESSON_LIMITS.paths, problems) : undefined;
  paths?.forEach((path, index) => {
    const problem = pathProblem(path);
    if (problem !== undefined) return void problems.push(`paths[${index}] ${problem}`);
    try {
      compileGlob(path);
    } catch (error) {
      if (!(error instanceof GlobError)) throw error;
      problems.push(`paths[${index}] ${quote(path)} is not a pattern the kit matches: ${oneLine(error.message, LIMITS.title)}`);
    }
  });

  const categories = Object.hasOwn(raw, 'categories') ? readStrings(raw, 'categories', '', 0, FINDING_CATEGORIES.length, problems) : undefined;
  categories?.forEach((category, index) => {
    if (!(FINDING_CATEGORIES as readonly string[]).includes(category)) problems.push(`categories[${index}] ${quote(category)} is not a category (${FINDING_CATEGORIES.join(', ')})`);
  });

  const basis = own(raw, 'basis');
  let basisIssues: number[] | undefined;
  let basisFindings: string[] | undefined;
  let basisSeverity: unknown;
  if (Object.hasOwn(raw, 'basis')) {
    if (!isRaw(basis)) {
      problems.push('basis must be a mapping with issues, findings and severity');
    } else {
      problems.push(...keyProblems(basis, BASIS_KEYS, 'basis: '));
      basisSeverity = own(basis, 'severity');
      if (Object.hasOwn(basis, 'severity') && basisSeverity !== 'critical' && basisSeverity !== 'important') problems.push('basis.severity must be critical or important');
      const issues = own(basis, 'issues');
      if (Object.hasOwn(basis, 'issues')) {
        if (!Array.isArray(issues)) {
          problems.push('basis.issues must be a list of issue numbers');
        } else if (issues.some((issue: unknown) => typeof issue !== 'number' || !Number.isSafeInteger(issue) || issue < 1)) {
          problems.push('basis.issues must be positive whole numbers');
        } else {
          basisIssues = issues as number[];
          const different = new Set(basisIssues).size;
          if (different === 0) problems.push('basis.issues must name at least one task');
          else if (different < 2 && basisSeverity !== 'critical') problems.push('basis rests on one task: it needs two different tasks, or the severity critical');
        }
      }
      if (Object.hasOwn(basis, 'findings')) {
        basisFindings = readStrings(basis, 'findings', 'basis.', 1, LESSON_LIMITS.findings, problems);
        basisFindings?.forEach((found, index) => {
          if (found === '' || oneLine(found, LIMITS.title) !== found) problems.push(`basis.findings[${index}] must be the title of a finding: one line of at most ${LIMITS.title} characters`);
        });
      }
    }
  }

  const created = own(raw, 'created');
  if (Object.hasOwn(raw, 'created') && (typeof created !== 'string' || !isDate(created))) problems.push('created must be a date written YYYY-MM-DD');

  const body = parts.body.trim();
  if (body === '') problems.push('body must not be empty');
  else {
    const length = Array.from(body).length;
    if (length > LESSON_LIMITS.body) problems.push(`body is ${length} characters; at most ${LESSON_LIMITS.body}`);
    problems.push(...textProblems('body', body));
  }

  if (problems.length > 0) return { problems };
  return {
    lesson: {
      id: id as string,
      title: title as string,
      status: status as Lesson['status'],
      roles: roles as string[],
      paths: paths as string[],
      categories: categories as string[],
      basis: { issues: basisIssues as number[], findings: basisFindings as string[], severity: basisSeverity as 'critical' | 'important' },
      created: created as string,
      text: body,
    },
    problems,
  };
}

/**
 * Whether the lessons' own basis holds against the records of the local ledger. For a task of the basis that has records, one of its findings must carry
 * a title that the basis lists, and for a critical basis one of those must be critical: a problem otherwise. A task with no records gives a note,
 * since the ledger is local and a clone may not have them.
 */
export function basisProblems(lesson: Lesson, records: readonly LedgerRecord[]): { problems: string[]; notes: string[] } {
  const problems: string[] = [];
  const notes: string[] = [];
  const titles = new Set(lesson.basis.findings);
  for (const issue of [...new Set(lesson.basis.issues)].sort((a, b) => a - b)) {
    const ofIssue = records.filter(record => record.issue === issue);
    if (ofIssue.length === 0) {
      notes.push(`#${issue}: no local records, basis not checked`);
      continue;
    }
    const listed = ofIssue.filter(record => record.type === 'finding' && titles.has(record.title));
    if (listed.length === 0) problems.push(`#${issue}: none of its recorded findings has a title that the basis lists`);
    else if (lesson.basis.severity === 'critical' && !listed.some(record => record.type === 'finding' && record.severity === 'critical')) {
      problems.push(`#${issue}: the basis is critical, and none of its findings that the basis lists is critical`);
    }
  }
  return { problems, notes };
}

const quoteAll = (values: readonly string[]): string => values.map(value => JSON.stringify(value)).join(', ');

/** The text of the file of `lesson`; `parseLesson` of it gives the lesson back. Strings are quoted as JSON, which is quoted YAML. */
export function renderLesson(lesson: Lesson): string {
  return [
    '---',
    `id: ${lesson.id}`,
    `title: ${JSON.stringify(lesson.title)}`,
    `status: ${lesson.status}`,
    `roles: [${lesson.roles.join(', ')}]`,
    `paths: [${quoteAll(lesson.paths)}]`,
    `categories: [${lesson.categories.join(', ')}]`,
    'basis:',
    `  issues: [${lesson.basis.issues.join(', ')}]`,
    `  findings: [${quoteAll(lesson.basis.findings)}]`,
    `  severity: ${lesson.basis.severity}`,
    `created: ${lesson.created}`,
    '---',
    lesson.text,
    '',
  ].join('\n');
}
