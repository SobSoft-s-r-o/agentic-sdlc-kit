import { execFileSync } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Command } from 'commander';
import {
  buildOrigin,
  buildResolution,
  buildReview,
  buildRuling,
  COSTS,
  ledgerEvents,
  LIMITS,
  oneLine,
  RESOLUTION_STATUSES,
  REVIEW_KINDS,
  SEVERITIES,
  VERDICTS,
  type FindingRecord,
  type LedgerRecord,
  type NewFinding,
  type OriginRecord,
} from '../core/ledger.js';
import { appendRecords, readLedger, type LedgerRead } from '../experience/ledgerStore.js';
import { computeMetrics, lessonMetrics, type LessonMetrics, type Metrics, type SourceMetrics, type TaskMetrics } from '../experience/metrics.js';
import { reflectionReasons } from '../experience/reflect.js';
import { parseChoice, parseIssueNumber } from './context.js';
import { errorAsJson } from './errors.js';
import { registerImproveCommands } from './improve.js';
import { mergedLessonsOf, registerLessonCommands } from './lesson.js';

/** What the experience commands need: no tracker and no network, only a place for the ledger, the clock and somewhere to print. */
export interface ExperienceContext {
  /** The main checkout, where `.sdlc/cache/ledger.jsonl` is; `undefined` outside a repository. */
  repoRoot: () => string | undefined;
  now: () => string;
  out: (text: string) => void;
  /** Where the command runs: findings files are read from here, and `--head` is the commit here. */
  cwd: string;
  /** Where a warning goes, a line at a time: the error stream when it is not given. */
  err?: (text: string) => void;
}

const NEEDS_REPOSITORY = 'the ledger needs a git repository';
/** A findings file of 50 findings at their limits is well under this. */
const MAX_FINDINGS_FILE_BYTES = 1024 * 1024;
const GIT_TIMEOUT_MS = 10_000;
const DECIDERS = ['agent', 'owner'] as const;
const SHOWN_SKIPPED = 10;

interface Printed {
  data: unknown;
  text: string;
}

/** The place of the ledger, or the message that it has none. */
function ledgerRoot(context: ExperienceContext): string {
  const root = context.repoRoot();
  if (root === undefined) throw new Error(NEEDS_REPOSITORY);
  return root;
}

/**
 * Runs one command and prints what it gives (`text`, or `data` as JSON with `--json`). A failure is a message: it is thrown, so that
 * `runCli` prints it and sets the exit code; with `--json` it is printed as `{"error": ...}` and the exit code is set here.
 */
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

/** A whole number of at least 0, as `--tokens` takes it. */
function parseWhole(value: string, what: string): number {
  const number = /^\d+$/.test(value.trim()) ? Number(value.trim()) : Number.NaN;
  if (!Number.isSafeInteger(number)) throw new Error(`Invalid ${what} "${oneLine(value, 40)}" (expected a whole number such as 1200)`);
  return number;
}

/** The commit of `cwd`; asks for `--head` when there is none to read. */
function currentHead(cwd: string): string {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: GIT_TIMEOUT_MS }).trim();
  } catch {
    throw new Error('cannot read the current commit: run inside the repository or pass --head <sha>');
  }
}

/** One finding of a findings file, checked for its shape; the rules of the ledger (limits, severity, paths) are checked by `buildReview`. */
function toFinding(value: unknown, index: number, file: string): NewFinding {
  const number = index + 1;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`finding ${number} of ${file} must be an object with severity, title and paths`);
  }
  const { severity, title, paths, category } = value as Record<string, unknown>;
  if (typeof title !== 'string') throw new Error(`finding ${number}: title must be a string`);
  if (!Array.isArray(paths) || paths.some(path => typeof path !== 'string')) throw new Error(`finding ${number}: paths must be a list of strings`);
  if (category !== undefined && typeof category !== 'string') throw new Error(`finding ${number}: category must be a string`);
  // `buildReview` refuses a severity that is not one of the three, whatever it is.
  return { severity: severity as NewFinding['severity'], title, paths: paths as string[], ...(category === undefined ? {} : { category }) };
}

/** The findings of a file of JSON: an array of `{ severity, title, paths, category? }`. Never reads more than 1 MiB. */
async function readFindingsFile(cwd: string, file: string): Promise<NewFinding[]> {
  const name = oneLine(file, 200);
  let text: string;
  try {
    const path = resolve(cwd, file);
    const info = await stat(path);
    if (!info.isFile()) throw new Error(`the findings file ${name} is not a file`);
    if (info.size > MAX_FINDINGS_FILE_BYTES) throw new Error(`the findings file ${name} is larger than 1 MiB`);
    text = await readFile(path, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // Our own messages have no code; the file system's always have.
    if (code === undefined) throw error;
    throw new Error(code === 'ENOENT' ? `the findings file ${name} does not exist` : `cannot read the findings file ${name}: ${code}`);
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`the findings file ${name} is not JSON`);
  }
  if (!Array.isArray(value)) throw new Error(`the findings file ${name} must hold a JSON array of findings`);
  if (value.length > LIMITS.findings) throw new Error(`the findings file ${name} has ${value.length} findings; a review has at most ${LIMITS.findings}`);
  return value.map((item: unknown, index) => toFinding(item, index, name));
}

/**
 * Appends the records of one event and gives the records the ledger keeps for it: the ones just written, or the earlier copy
 * when the event was there already (`recorded` is then false). `ledger` is every record of the ledger afterwards.
 */
async function store(root: string, records: LedgerRecord[]): Promise<{ recorded: boolean; kept: LedgerRecord[]; ledger: LedgerRecord[] }> {
  const { written } = await appendRecords(root, records);
  const key = ledgerEvents(records)[0]!.key;
  const ledger = (await readLedger(root)).records;
  const kept = ledgerEvents(ledger).find(event => event.key === key)?.records ?? records;
  return { recorded: written.length > 0, kept, ledger };
}

/** The kinds of reflection that are due for `issue`, each once, in order. None when it cannot be worked out: the hint is never a reason for a command to fail. */
function dueKinds(ledger: readonly LedgerRecord[], issue: number): string[] {
  try {
    return [...new Set(reflectionReasons(ledger, issue).map(reason => reason.kind))];
  } catch {
    return [];
  }
}

const result = (recorded: boolean): 'recorded' | 'already recorded' => (recorded ? 'recorded' : 'already recorded');

interface RecordOptions {
  kind: string;
  verdict: string;
  step?: string;
  findings?: string;
  reviewer?: string;
  model?: string;
  tokens?: string;
  pr?: string;
  head?: string;
  backfill?: boolean;
  at?: string;
}

async function recordReview(context: ExperienceContext, issueText: string, options: RecordOptions): Promise<Printed> {
  const root = ledgerRoot(context);
  const issue = parseIssueNumber(issueText);
  const kind = parseChoice(options.kind, REVIEW_KINDS, 'kind');
  const verdict = parseChoice(options.verdict, VERDICTS, 'verdict');
  const tokens = options.tokens === undefined ? undefined : parseWhole(options.tokens, 'tokens');
  const pr = options.pr === undefined ? undefined : parseIssueNumber(options.pr, 'pull request number');
  if (options.backfill === true) {
    if (options.at === undefined || options.head === undefined) throw new Error('--backfill needs --at <time> and --head <sha>');
  } else if (options.at !== undefined) {
    throw new Error('--at is for --backfill');
  }
  const findings = options.findings === undefined ? undefined : await readFindingsFile(context.cwd, options.findings);
  const built = buildReview({
    issue,
    at: options.backfill === true ? (options.at as string) : context.now(),
    head: options.head ?? currentHead(context.cwd),
    kind,
    verdict,
    step: options.step,
    reviewer: options.reviewer,
    model: options.model,
    tokens,
    pr,
    findings,
    source: options.backfill === true ? 'backfill' : 'live',
  });
  const { recorded, kept, ledger } = await store(root, [built.review, ...built.findings]);
  const [review, ...found] = kept;
  const ids = found.map(record => record.id);
  // A hint, nothing more: it is printed after the ids, whether the review was recorded now or before, and changes neither the records nor the exit code.
  const due = dueKinds(ledger, issue);
  return {
    data: { result: result(recorded), review: review!.id, findings: ids, ...(due.length === 0 ? {} : { reflectionDue: due }) },
    text: [`${result(recorded)} review ${review!.id}`, ...ids.map(id => `  finding ${id}`), ...(due.length === 0 ? [] : [`reflection due for #${issue}: ${due.join(', ')}; run "sdlc reflect due ${issue}"`])].join('\n'),
  };
}

async function resolveFinding(context: ExperienceContext, issueText: string, findingId: string, options: { status: string; by?: string }): Promise<Printed> {
  const root = ledgerRoot(context);
  const issue = parseIssueNumber(issueText);
  const status = parseChoice(options.status, RESOLUTION_STATUSES, 'status');
  // The finding as the ledger reads it, so that the id is the one of the kept copy and the finding is one of this task. An id that `review record`
  // printed stays usable when a copy of the review with an earlier time took the place of its record: the ledger knows which finding stands for it.
  const ledger = await readLedger(root);
  const wanted = ledger.aliases.get(findingId) ?? findingId;
  const found = ledger.records.find((record): record is FindingRecord => record.type === 'finding' && record.id === wanted && record.issue === issue);
  if (found === undefined) throw new Error(`unknown finding ${JSON.stringify(oneLine(findingId, LIMITS.id))} of #${issue}`);
  const { recorded, kept } = await store(root, [buildResolution({ issue, at: context.now(), finding: found.id, status, by: options.by })]);
  return {
    data: { result: result(recorded), id: kept[0]!.id, finding: found.id, status },
    text: `${result(recorded)} resolution ${kept[0]!.id}: ${found.id} ${status}`,
  };
}

async function addRuling(context: ExperienceContext, issueText: string, options: { text: string; cost: string; by?: string; step?: string }): Promise<Printed> {
  const root = ledgerRoot(context);
  const issue = parseIssueNumber(issueText);
  const ruling = buildRuling({
    issue,
    at: context.now(),
    text: options.text,
    costIfWrong: parseChoice(options.cost, COSTS, 'cost'),
    decidedBy: parseChoice(options.by ?? 'agent', DECIDERS, 'decider'),
    step: options.step,
  });
  const { recorded, kept } = await store(root, [ruling]);
  return { data: { result: result(recorded), id: kept[0]!.id }, text: `${result(recorded)} ruling ${kept[0]!.id}` };
}

/** `--caused-by`: the number of the task that caused it, or `unknown` or `none`. */
function parseCause(value: string): OriginRecord['causedBy'] {
  const word = value.trim().toLowerCase();
  return word === 'unknown' || word === 'none' ? word : parseIssueNumber(value, 'cause');
}

const causeText = (causedBy: OriginRecord['causedBy']): string => (causedBy === 'unknown' ? 'cause unknown' : causedBy === 'none' ? 'no cause' : `caused by #${causedBy}`);

async function addOrigin(context: ExperienceContext, issueText: string, options: { causedBy: string; reason?: string }): Promise<Printed> {
  const root = ledgerRoot(context);
  const issue = parseIssueNumber(issueText);
  const origin = buildOrigin({ issue, at: context.now(), causedBy: parseCause(options.causedBy), reason: options.reason });
  const { recorded, kept } = await store(root, [origin]);
  return {
    data: { result: result(recorded), id: kept[0]!.id, causedBy: origin.causedBy },
    text: `${result(recorded)} origin ${kept[0]!.id}: #${issue} ${causeText(origin.causedBy)}`,
  };
}

// --- metrics ----------------------------------------------------------------------------------------

const COLUMN = 8;

type Row = [label: string, live: number, imported: number];

/** How many of `key` a record of counts has: its own count, never a property of `Object`. */
const countOf = (counts: Record<string, number>, key: string): number => (Object.hasOwn(counts, key) ? (counts[key] as number) : 0);
const keysOf = (...counts: Record<string, number>[]): string[] => [...new Set(counts.flatMap(each => Object.keys(each)))].sort();
const sourceName = (source: 'live' | 'backfill'): string => (source === 'live' ? 'live' : 'imported');

function rowsOf(task: TaskMetrics): Row[] {
  const { live, backfill } = task;
  const rows: Row[] = [];
  const add = (label: string, pick: (source: SourceMetrics) => number): void => void rows.push([label, pick(live), pick(backfill)]);
  const addIfAny = (label: string, pick: (source: SourceMetrics) => number): void => {
    if (pick(live) > 0 || pick(backfill) > 0) add(label, pick);
  };
  add('reviews', source => source.reviews);
  add('findings', source => source.findings.total);
  for (const severity of [...SEVERITIES, 'unrated'] as const) addIfAny(`  ${severity}`, source => source.findings.bySeverity[severity]);
  for (const category of keysOf(live.findings.byCategory, backfill.findings.byCategory)) add(`  category ${oneLine(category, LIMITS.step)}`, source => countOf(source.findings.byCategory, category));
  add('open findings', source => source.openFindings);
  for (const step of keysOf(live.fixRounds, backfill.fixRounds)) add(`fix rounds ${oneLine(step, LIMITS.step + 8)}`, source => countOf(source.fixRounds, step));
  addIfAny('rulings', source => source.rulings.total);
  for (const cost of COSTS) addIfAny(`  cost ${cost}`, source => source.rulings.byCost[cost]);
  addIfAny('caused regressions', source => source.origins.length);
  addIfAny('own regressions, cause unknown', source => source.unlinkedOrigins.unknown);
  addIfAny('own regressions, no cause', source => source.unlinkedOrigins.none);
  return rows;
}

/** A task as lines: its heading, the table with live and imported numbers in columns of their own, the task that caused it, and the regressions it caused. */
function taskTable(heading: string, task: TaskMetrics, withOrigins: boolean): string[] {
  const rows = rowsOf(task);
  const width = Math.max(...rows.map(([label]) => label.length));
  const cell = (value: string): string => value.padStart(COLUMN);
  const lines = [heading, `${' '.repeat(width)}  ${cell('live')}  ${cell('imported')}`, ...rows.map(([label, live, imported]) => `${label.padEnd(width)}  ${cell(String(live))}  ${cell(String(imported))}`)];
  if (withOrigins) {
    const reasonOf = (reason: string | undefined): string => (reason === undefined ? '' : `: ${JSON.stringify(oneLine(reason, LIMITS.reason))}`);
    for (const source of ['live', 'backfill'] as const) {
      for (const origin of task[source].ownOrigins) lines.push(`caused by #${origin.causedBy} (${sourceName(source)})${reasonOf(origin.reason)}`);
    }
    for (const source of ['live', 'backfill'] as const) {
      for (const origin of task[source].origins) {
        lines.push(`caused #${origin.issue} (${sourceName(source)})${reasonOf(origin.reason)}`);
      }
    }
  }
  return lines;
}

/** The lessons of `metrics`: a row for each lesson that was served, or why there is none to show. */
interface ShownLessons {
  rows: LessonMetrics[];
  note?: string;
}

const taskList = (issues: readonly number[]): string => issues.map(issue => `#${issue}`).join(', ');

/** What `sdlc metrics` prints: a table per task, one for the total, the categories that came back, the lessons that were served, and what could not be read. */
export function formatMetrics(metrics: Metrics, ledger: Pick<LedgerRead, 'skipped' | 'repeats'>, only?: number, lessons?: ShownLessons): string {
  const blocks: string[][] = [];
  if (metrics.tasks.length === 0) {
    blocks.push([only === undefined ? 'no records' : `no records for #${only}`]);
  } else {
    for (const task of metrics.tasks) blocks.push(taskTable(`#${task.issue}`, task, true));
    if (only === undefined) blocks.push(taskTable('total', metrics.total, false));
  }
  if (metrics.repeatedCategories.length > 0) {
    blocks.push(['repeated categories:', ...metrics.repeatedCategories.map(({ category, issues }) => `  ${category}: ${taskList(issues)}`)]);
  }
  if (lessons !== undefined) {
    blocks.push(
      lessons.note === undefined
        ? ['lessons served:', ...lessons.rows.map(row => `  ${row.id}: served to ${taskList(row.servedTo)}; came back (category and path) in ${row.cameBack.length === 0 ? 'no task' : taskList(row.cameBack)}`)]
        : [`lessons served: ${lessons.note}`],
    );
  }
  const notes: string[] = [];
  if (ledger.skipped.length > 0) {
    notes.push(`skipped ${ledger.skipped.length} unreadable line(s)`);
    for (const { line, problem } of ledger.skipped.slice(0, SHOWN_SKIPPED)) notes.push(`  line ${line}: ${oneLine(problem, LIMITS.reason)}`);
    if (ledger.skipped.length > SHOWN_SKIPPED) notes.push(`  and ${ledger.skipped.length - SHOWN_SKIPPED} more`);
  }
  if (ledger.repeats > 0) notes.push(`${ledger.repeats} repeat(s) counted once`);
  if (notes.length > 0) blocks.push(notes);
  return blocks.map(block => block.join('\n')).join('\n\n');
}

/**
 * Where each lesson that was served went and where it came back (a later finding of one of its categories on one of its paths), for the records in `scope`; `undefined` when `scope` holds no `served` record. The lessons are read from
 * the default branch as `lesson for` reads them; when they cannot be, the note says why and the rest of `metrics` is printed as it is.
 */
async function lessonsOf(context: ExperienceContext, scope: readonly LedgerRecord[]): Promise<ShownLessons | undefined> {
  if (!scope.some(record => record.type === 'served')) return undefined;
  try {
    const merged = await mergedLessonsOf(context.cwd);
    if (merged.missingRef) return { rows: [], note: `not shown, there is no origin/${merged.branch} here, so the lessons cannot be read; run "git fetch origin"` };
    const rows = lessonMetrics(scope, merged.lessons);
    return rows.length === 0 ? { rows, note: `none of the lessons served is on origin/${merged.branch} now` } : { rows };
  } catch (error) {
    return { rows: [], note: `not shown, the lessons cannot be read: ${oneLine(error instanceof Error ? error.message : String(error), 200)}` };
  }
}

async function showMetrics(context: ExperienceContext, options: { issue?: string }): Promise<Printed> {
  const root = ledgerRoot(context);
  const only = options.issue === undefined ? undefined : parseIssueNumber(options.issue);
  const ledger = await readLedger(root);
  // One task: its table, with the origin it was recorded with and the ones that name it as the cause, and no table of any other task. The categories
  // that came back are a thing between tasks, so they are found in the whole ledger and only the ones that involve this task are kept.
  const metrics = computeMetrics(ledger.records, only);
  const lessons = await lessonsOf(context, only === undefined ? ledger.records : ledger.records.filter(record => record.issue === only));
  const shown = lessons === undefined ? {} : { lessons: lessons.rows, ...(lessons.note === undefined ? {} : { lessonsNote: lessons.note }) };
  return { data: { ...metrics, skipped: ledger.skipped, repeats: ledger.repeats, ...shown }, text: formatMetrics(metrics, ledger, only, lessons) };
}

/** The command called `name` of `program`, or a new one when it is not there. */
const commandNamed = (program: Command, name: string, description: string): Command =>
  program.commands.find(command => command.name() === name) ?? program.command(name).description(description);

/**
 * Registers `review record` and `review resolve`, `task origin`, `ruling add` and `metrics`, and the commands of `registerLessonCommands`. They write and read
 * the local ledger and the lesson files only: no tracker, no network. The CLI registers them only with `SDLC_EXPERIENCE=1`.
 */
export function registerExperienceCommands(program: Command, context: ExperienceContext): void {
  const review = commandNamed(program, 'review', 'Hand tasks over for review');
  review
    .command('record')
    .description('Record a review and its findings in the local ledger')
    .argument('<issue>', 'issue number')
    .requiredOption('--kind <kind>', 'task, final or external')
    .requiredOption('--verdict <verdict>', 'pass or changes')
    .option('--step <label>', 'the step of a task review (needed for --kind task, not allowed for the others)')
    .option('--findings <file>', 'a JSON file with an array of { severity, title, paths, category? }')
    .option('--reviewer <name>', 'who reviewed')
    .option('--model <name>', 'the model class that reviewed')
    .option('--tokens <n>', 'tokens the review took')
    .option('--pr <number>', 'the pull request reviewed')
    .option('--head <sha>', 'the commit reviewed (default: the commit of the working directory)')
    .option('--backfill', 'record a review from history: needs --at and --head, and is counted apart')
    .option('--at <time>', 'when the review happened, an ISO 8601 time (with --backfill)')
    .option('--json', 'print machine-readable JSON')
    .action(async (issue: string, options: RecordOptions & { json?: boolean }) => {
      await respond(context, options, () => recordReview(context, issue, options));
    });

  review
    .command('resolve')
    .description('Record what became of a finding')
    .argument('<issue>', 'issue number')
    .argument('<finding>', 'the id of the finding')
    .requiredOption('--status <status>', 'fixed, rejected or accepted')
    .option('--by <text>', 'who resolved it')
    .option('--json', 'print machine-readable JSON')
    .action(async (issue: string, finding: string, options: { status: string; by?: string; json?: boolean }) => {
      await respond(context, options, () => resolveFinding(context, issue, finding, options));
    });

  const task = commandNamed(program, 'task', 'Create and update tracked tasks');
  task
    .command('origin')
    .description('Record which task caused this one, a regression')
    .argument('<issue>', 'issue number of the regression')
    .requiredOption('--caused-by <cause>', 'the issue number of the task that caused it, or unknown or none')
    .option('--reason <text>', 'why')
    .option('--json', 'print machine-readable JSON')
    .action(async (issue: string, options: { causedBy: string; reason?: string; json?: boolean }) => {
      await respond(context, options, () => addOrigin(context, issue, options));
    });

  program
    .command('ruling')
    .description('Record the decisions taken for a task')
    .command('add')
    .description('Record a decision and what it costs if it is wrong')
    .argument('<issue>', 'issue number')
    .requiredOption('--text <text>', 'the decision')
    .requiredOption('--cost <cost>', 'what it costs if wrong: low, medium or high')
    .option('--by <decider>', 'agent (the default) or owner')
    .option('--step <label>', 'the step it was taken in')
    .option('--json', 'print machine-readable JSON')
    .action(async (issue: string, options: { text: string; cost: string; by?: string; step?: string; json?: boolean }) => {
      await respond(context, options, () => addRuling(context, issue, options));
    });

  program
    .command('metrics')
    .description('Findings, fix rounds, rulings and regressions from the local ledger, live and imported apart')
    .option('--issue <n>', 'only this task')
    .option('--json', 'print machine-readable JSON')
    .action(async (options: { issue?: string; json?: boolean }) => {
      await respond(context, options, () => showMetrics(context, options));
    });

  registerLessonCommands(program, context);
  registerImproveCommands(program, context);
}
