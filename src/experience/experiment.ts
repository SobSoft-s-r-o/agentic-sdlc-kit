import { createHash } from 'node:crypto';
import { isAlias, parseDocument, visit } from 'yaml';
import { LIMITS, oneLine, pathProblem } from '../core/ledger.js';

/**
 * The limits of a review-replay experiment: runs of the reviewing agent in all (the planned ones and one run of the judge) and the margin kept for submissions that are not counted,
 * the number of cases and of known problems, the findings of a run and the length of the text of one, and how many lines apart a finding and a known problem may be to be paired.
 */
export const EXPERIMENT_LIMITS = { runs: 14, margin: 2, casesMin: 4, casesMax: 5, known: 10, findings: 50, findingText: 2000, adjacent: 3 } as const;

/** What a call with a plan, results or answers that cannot be used says: the message names what is wrong, and is one line. */
export class ExperimentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExperimentError';
  }
}

/** One known problem of a case: where it is in the change, and what it is, in one sentence. */
export interface KnownProblem {
  id: string;
  file: string;
  lines: [number, number];
  defect: string;
}

/** One case: a change between two commits, with the problems that it is known to have. */
export interface ExperimentCase {
  id: string;
  base: string;
  head: string;
  /** Whether the current text is run twice on this case, to see how much a run differs from another by chance. */
  repeat: boolean;
  known: KnownProblem[];
}

/** The plan of an experiment: a hypothesis about a role, the cases to replay, and the seed that gives the ids of the runs. */
export interface ExperimentPlan {
  id: string;
  hypothesis: string;
  /** The role file, as a path relative to the repository root. */
  role: string;
  /** The class of model that the runs are made with. */
  tier: 'fast' | 'standard' | 'deep';
  margin: 2;
  maxRuns: number;
  seed: number;
  cases: ExperimentCase[];
}

/** The longest a plan is read, in characters. A plan at its limits is far shorter. */
const MAX_PLAN_TEXT = 65_536;
/** The longest a value of the author's is quoted in a problem. */
const MAX_ECHO = 60;
/** The longest message of the YAML library that a problem quotes. */
const MAX_YAML_MESSAGE = 200;
/** The most ids that a message names, and then how many more there are. */
const MAX_NAMED = 5;

const ID_FORMAT = /^[a-z0-9][a-z0-9-]{1,63}$/;
const COMMIT_FORMAT = /^[0-9a-f]{40}$/;
const TIERS = ['fast', 'standard', 'deep'] as const;
const PLAN_KEYS = ['id', 'hypothesis', 'role', 'tier', 'margin', 'max_runs', 'seed', 'cases'] as const;
/** `repeat` is the one key that may be left out: a case that is not repeated. */
const CASE_KEYS = ['id', 'base', 'head', 'repeat', 'known'] as const;
const KNOWN_KEYS = ['id', 'file', 'lines', 'defect'] as const;
const ID_RULE = 'must be 2 to 64 characters: lower-case letters, digits and -, starting with a letter or a digit';
const LINES_RULE = 'must be two whole numbers, from and to, with 1 <= from <= to';

/** A value of the author's, or of a run, on one line within `MAX_ECHO` characters, as JSON: a problem cannot carry a line break or fake a line of ours. */
const quote = (value: unknown): string => JSON.stringify(oneLine(typeof value === 'string' ? value : String(value), MAX_ECHO));

type Raw = Record<string, unknown>;
const isRaw = (value: unknown): value is Raw => typeof value === 'object' && value !== null && !Array.isArray(value);
const own = (raw: Raw, key: string): unknown => (Object.hasOwn(raw, key) ? raw[key] : undefined);

/** The problems of the keys of `raw`: the ones it has that are not `known`, and the ones of `required` it has not. */
function keyProblems(raw: Raw, known: readonly string[], required: readonly string[], where: string): string[] {
  const problems: string[] = [];
  for (const key of Object.keys(raw)) if (!known.includes(key)) problems.push(`${where}unknown key ${quote(key)}`);
  for (const key of required) if (!Object.hasOwn(raw, key)) problems.push(`${where}missing key ${quote(key)}`);
  return problems;
}

/** The first line of a message of the YAML library, on one line, cut: the rest of it is a copy of the source. */
function yamlProblem(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return `the plan is not valid YAML: ${oneLine(text.split('\n')[0]!.replace(/:\s*$/, ''), MAX_YAML_MESSAGE)}`;
}

/** The plan file as the values it holds, or the problems with it: no key twice, no second document, and no anchor, alias or tag, which are the ways to make a small file large or odd. */
function readYaml(text: string): { raw: Raw } | { problems: string[] } {
  const doc = parseDocument(text, { uniqueKeys: true });
  // Not `parse`: it prints the warnings, and an unknown tag is a problem here.
  const problems = [...doc.errors, ...doc.warnings].map(yamlProblem);
  if (doc.errors.length > 0) return { problems };
  let special = false;
  visit(doc, {
    Alias: () => void (special = true),
    Node: (_key, node) => void (special ||= isAlias(node) || (node as { anchor?: string }).anchor !== undefined || (node as { tag?: string }).tag !== undefined),
  });
  if (special) return { problems: [...problems, 'the plan must not use anchors, aliases or tags'] };
  let value: unknown;
  try {
    value = doc.toJS({ maxAliasCount: 0 });
  } catch (error) {
    return { problems: [...problems, yamlProblem(error)] };
  }
  if (!isRaw(value)) return { problems: [...problems, 'the plan must be a mapping of keys to values'] };
  return problems.length > 0 ? { problems } : { raw: value };
}

/** The id that `value` is, or a problem. */
function readId(value: unknown, label: string, problems: string[]): string | undefined {
  if (typeof value === 'string' && ID_FORMAT.test(value)) return value;
  problems.push(typeof value === 'string' ? `${label} ${quote(value)} ${ID_RULE}` : `${label} ${ID_RULE}`);
  return undefined;
}

/** A text of one line and at most `LIMITS.text` characters, with no control or invisible character, or a problem. */
function readText(value: unknown, label: string, problems: string[]): string | undefined {
  if (typeof value !== 'string' || value === '') {
    problems.push(`${label} must be a text`);
    return undefined;
  }
  if (oneLine(value, LIMITS.text) !== value) {
    problems.push(`${label} must be one line of at most ${LIMITS.text} characters, with no control or invisible character`);
    return undefined;
  }
  return value;
}

/** A path relative to the repository root, or a problem. */
function readPath(value: unknown, label: string, problems: string[]): string | undefined {
  if (typeof value !== 'string') {
    problems.push(`${label} must be a path`);
    return undefined;
  }
  const problem = pathProblem(value);
  if (problem !== undefined) {
    problems.push(`${label} ${problem}`);
    return undefined;
  }
  return value;
}

/** Whether `value` is a range of lines: two whole numbers, with `1 <= from <= to`. */
const isRange = (value: unknown): value is [number, number] =>
  Array.isArray(value) && value.length === 2 && value.every(line => typeof line === 'number' && Number.isSafeInteger(line)) && (value[0] as number) >= 1 && (value[0] as number) <= (value[1] as number);

function readKnown(raw: unknown, label: string, problems: string[]): KnownProblem | undefined {
  if (!isRaw(raw)) {
    problems.push(`${label} must be a mapping`);
    return undefined;
  }
  const before = problems.length;
  problems.push(...keyProblems(raw, KNOWN_KEYS, KNOWN_KEYS, `${label}: `));
  const id = Object.hasOwn(raw, 'id') ? readId(raw.id, `${label}.id`, problems) : undefined;
  const file = Object.hasOwn(raw, 'file') ? readPath(raw.file, `${label}.file`, problems) : undefined;
  let lines: [number, number] | undefined;
  if (Object.hasOwn(raw, 'lines')) {
    if (isRange(raw.lines)) lines = [raw.lines[0], raw.lines[1]];
    else problems.push(`${label}.lines ${LINES_RULE}`);
  }
  const defect = Object.hasOwn(raw, 'defect') ? readText(raw.defect, `${label}.defect`, problems) : undefined;
  if (problems.length > before || id === undefined || file === undefined || lines === undefined || defect === undefined) return undefined;
  return { id, file, lines, defect };
}

function readCase(raw: unknown, label: string, problems: string[]): ExperimentCase | undefined {
  if (!isRaw(raw)) {
    problems.push(`${label} must be a mapping`);
    return undefined;
  }
  const before = problems.length;
  problems.push(...keyProblems(raw, CASE_KEYS, CASE_KEYS.filter(key => key !== 'repeat'), `${label}: `));
  const id = Object.hasOwn(raw, 'id') ? readId(raw.id, `${label}.id`, problems) : undefined;
  const commits = (['base', 'head'] as const).map(key => {
    if (!Object.hasOwn(raw, key)) return undefined;
    const value = raw[key];
    if (typeof value === 'string' && COMMIT_FORMAT.test(value)) return value;
    problems.push(`${label}.${key} must be 40 lower-case hex characters, the id of a commit`);
    return undefined;
  });
  let repeat = false;
  if (Object.hasOwn(raw, 'repeat')) {
    if (typeof raw.repeat === 'boolean') repeat = raw.repeat;
    else problems.push(`${label}.repeat must be true or false`);
  }
  const known: KnownProblem[] = [];
  if (Object.hasOwn(raw, 'known')) {
    const list = raw.known;
    if (!Array.isArray(list)) {
      problems.push(`${label}.known must be a list`);
    } else {
      if (list.length < 1 || list.length > EXPERIMENT_LIMITS.known) problems.push(`${label}.known must have 1 to ${EXPERIMENT_LIMITS.known} entries, not ${list.length}`);
      const first = new Map<string, number>();
      list.forEach((entry: unknown, index) => {
        const read = readKnown(entry, `${label}.known[${index}]`, problems);
        if (read === undefined) return;
        const earlier = first.get(read.id);
        if (earlier !== undefined) problems.push(`${label}.known[${index}].id ${quote(read.id)} is the id of known[${earlier}]: ids must differ within a case`);
        else first.set(read.id, index);
        known.push(read);
      });
    }
  }
  const [base, head] = commits;
  if (problems.length > before || id === undefined || base === undefined || head === undefined) return undefined;
  return { id, base, head, repeat, known };
}

/** `prefix`, a dash and the first 8 hex characters of the SHA-256 of `input`. */
const shortId = (prefix: string, input: string): string => `${prefix}-${createHash('sha256').update(input).digest('hex').slice(0, 8)}`;

/**
 * The plan in `yamlText`, or every problem with it (one line each). The file is a mapping with the keys `id`, `hypothesis`, `role` (a path relative to the repository root),
 * `tier` (`fast`, `standard` or `deep`), `margin` (2), `max_runs`, `seed` (a whole number of at least 0) and `cases`; no other key. `cases` has 4 or 5 entries with the keys `id`, `base`, `head`
 * (40 hex characters, lower case), `repeat` (optional, false when left out) and `known`; exactly two of them have `repeat: true`. A case has 1 to 10 known problems with the keys `id`, `file`
 * (relative to the repository root), `lines` (`[from, to]`) and `defect` (one sentence). Ids are 2 to 64 characters of lower-case letters, digits and `-`; the ids of the cases differ,
 * and the ids of the known problems of a case. The planned runs and a run of the judge are at most `max_runs`, which is at most 14. No key twice, no anchor, no alias, no tag.
 */
export function readPlan(yamlText: string): { plan?: ExperimentPlan; problems: string[] } {
  if (yamlText.length > MAX_PLAN_TEXT) return { problems: [`the plan is longer than ${MAX_PLAN_TEXT} characters`] };
  const parsed = readYaml(yamlText);
  if ('problems' in parsed) return { problems: parsed.problems };
  const { raw } = parsed;
  const problems = keyProblems(raw, PLAN_KEYS, PLAN_KEYS, '');

  const id = Object.hasOwn(raw, 'id') ? readId(raw.id, 'id', problems) : undefined;
  const hypothesis = Object.hasOwn(raw, 'hypothesis') ? readText(raw.hypothesis, 'hypothesis', problems) : undefined;
  const role = Object.hasOwn(raw, 'role') ? readPath(raw.role, 'role', problems) : undefined;

  let tier: ExperimentPlan['tier'] | undefined;
  if (Object.hasOwn(raw, 'tier')) {
    if ((TIERS as readonly unknown[]).includes(raw.tier)) tier = raw.tier as ExperimentPlan['tier'];
    else problems.push(`tier must be ${TIERS.slice(0, -1).join(', ')} or ${TIERS.at(-1)}`);
  }
  if (Object.hasOwn(raw, 'margin') && raw.margin !== EXPERIMENT_LIMITS.margin) problems.push(`margin must be ${EXPERIMENT_LIMITS.margin}`);

  let maxRuns: number | undefined;
  if (Object.hasOwn(raw, 'max_runs')) {
    const value = raw.max_runs;
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= EXPERIMENT_LIMITS.runs) maxRuns = value;
    else problems.push(`max_runs must be a whole number from 1 to ${EXPERIMENT_LIMITS.runs}`);
  }
  let seed: number | undefined;
  if (Object.hasOwn(raw, 'seed')) {
    const value = raw.seed;
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) seed = value;
    else problems.push('seed must be a whole number of at least 0');
  }

  const cases: ExperimentCase[] = [];
  if (Object.hasOwn(raw, 'cases')) {
    const list = raw.cases;
    if (!Array.isArray(list)) {
      problems.push('cases must be a list');
    } else {
      if (list.length < EXPERIMENT_LIMITS.casesMin || list.length > EXPERIMENT_LIMITS.casesMax) {
        problems.push(`cases must have ${EXPERIMENT_LIMITS.casesMin} to ${EXPERIMENT_LIMITS.casesMax} entries, not ${list.length}`);
      }
      const first = new Map<string, number>();
      let repeated = 0;
      list.forEach((entry: unknown, index) => {
        const read = readCase(entry, `cases[${index}]`, problems);
        if (isRaw(entry) && entry.repeat === true) repeated += 1;
        if (read === undefined) return;
        const earlier = first.get(read.id);
        if (earlier !== undefined) problems.push(`cases[${index}].id ${quote(read.id)} is the id of cases[${earlier}]: ids must differ`);
        else first.set(read.id, index);
        cases.push(read);
      });
      if (repeated !== 2) problems.push(`exactly two cases must have repeat: true, not ${repeated}`);
    }
  }

  if (problems.length > 0 || id === undefined || hypothesis === undefined || role === undefined || tier === undefined || maxRuns === undefined || seed === undefined) return { problems };

  const plan: ExperimentPlan = { id, hypothesis, role, tier, margin: EXPERIMENT_LIMITS.margin, maxRuns, seed, cases };
  const runs = plannedRuns(plan);
  const seen = new Set<string>();
  for (const { id: runId } of runs) {
    if (seen.has(runId) && !problems.some(problem => problem.includes(`"${runId}"`))) problems.push(`two planned runs have the same id ${JSON.stringify(runId)}: use another seed`);
    seen.add(runId);
  }
  if (runs.length + 1 > maxRuns) problems.push(`max_runs is ${maxRuns}, and the plan needs ${runs.length} planned runs plus one judge run`);
  return problems.length > 0 ? { problems } : { plan, problems };
}

/** One planned run of the reviewing agent: its id, the case, which text it is given, and whether it is the second run of the current text of a repeated case. */
export type PlannedRun = { id: string; case: string; arm: 'current' | 'variant'; repeat: boolean };

/**
 * The runs of the plan: per case one run of each text, and for the two repeated cases a second run of the current text (`repeat: true`). The id is `r-` and the first 8 hex characters
 * of the SHA-256 of `<seed>:<case>:<arm>:<1|2>`, so that an id names neither the case nor the text; the list is sorted by id, and says nothing about the order of the texts.
 */
export function plannedRuns(plan: ExperimentPlan): PlannedRun[] {
  const runs: PlannedRun[] = [];
  const add = (name: string, arm: PlannedRun['arm'], number: 1 | 2): void => {
    runs.push({ id: shortId('r', `${plan.seed}:${name}:${arm}:${number}`), case: name, arm, repeat: number === 2 });
  };
  for (const c of plan.cases) {
    add(c.id, 'current', 1);
    add(c.id, 'variant', 1);
    if (c.repeat) add(c.id, 'current', 2);
  }
  return runs.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** A finding of a run, as the run reports it: where, and what. */
export type ReportedFinding = { file: string; lines: [number, number]; text: string };
/** What a run gave back: its id, the tokens it used, and its findings. */
export type RunResult = { run: string; tokens: number; findings: ReportedFinding[] };

/** A character that a text of a run must not hold: a control character other than a line feed, one that does not show, a lone surrogate, or a line or paragraph separator. */
const FINDING_TEXT_FORBIDDEN = /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u;

/**
 * Why `finding` is not a finding that can be used, or `undefined` when it is: an object with a `file` that is a path relative to the repository root, `lines` that are `[from, to]` with
 * `1 <= from <= to`, and a `text` of at most 2,000 characters that holds no control character other than a line feed and none that does not show. Anything else in the object is not read.
 */
export function findingProblem(finding: unknown): string | undefined {
  if (!isRaw(finding)) return 'a finding must be an object';
  const file = own(finding, 'file');
  if (typeof file !== 'string') return 'file must be a path';
  const problem = pathProblem(file);
  if (problem !== undefined) return `file ${problem}`;
  if (!isRange(own(finding, 'lines'))) return `lines ${LINES_RULE}`;
  const text = own(finding, 'text');
  if (typeof text !== 'string') return 'text must be a string';
  if (Array.from(text).length > EXPERIMENT_LIMITS.findingText) return `text must be at most ${EXPERIMENT_LIMITS.findingText} characters`;
  if (FINDING_TEXT_FORBIDDEN.test(text.replace(/\n/g, ''))) return 'text must not contain a control character other than a line feed';
  return undefined;
}

/** `ids` as a list of at most `MAX_NAMED` of them, and how many more there are. */
function names(ids: readonly string[]): string {
  const shown = ids.slice(0, MAX_NAMED).join(', ');
  return ids.length > MAX_NAMED ? `${shown} and ${ids.length - MAX_NAMED} more` : shown;
}

/** The results by the id of the run, or an error when one is for a run that is not planned, a run has two, or one cannot be read. */
function checkResults(plan: ExperimentPlan, runs: readonly RunResult[]): Map<string, RunResult> {
  const planned = new Set(plannedRuns(plan).map(run => run.id));
  const results = new Map<string, RunResult>();
  for (const result of runs) {
    const id = (result as { run: unknown }).run;
    if (typeof id !== 'string' || !planned.has(id)) throw new ExperimentError(`a result is for the run ${quote(id)}, which the plan does not have`);
    if (results.has(id)) throw new ExperimentError(`two results for the run ${id}`);
    const tokens = (result as { tokens: unknown }).tokens;
    if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens < 0) throw new ExperimentError(`the result of the run ${id} has tokens that are not a number of at least 0`);
    const findings = (result as { findings: unknown }).findings;
    if (!Array.isArray(findings)) throw new ExperimentError(`the result of the run ${id} has findings that are not a list`);
    if (findings.length > EXPERIMENT_LIMITS.findings) throw new ExperimentError(`the result of the run ${id} has more than ${EXPERIMENT_LIMITS.findings} findings`);
    results.set(id, result);
  }
  return results;
}

/** A known problem and a finding of a run of its case that may be the same defect: the judge says whether it is. */
export type Pair = {
  id: string;
  run: string;
  known: string;
  /** The place of the finding in the list of findings of the run, from 0. */
  finding: number;
  defect: string;
  file: string;
  knownLines: [number, number];
  findingLines: [number, number];
  findingText: string;
};

/** How far apart two ranges of lines are: 0 when they overlap, otherwise the difference between the end of the first one and the start of the later one. */
function distance(a: readonly [number, number], b: readonly [number, number]): number {
  if (a[1] < b[0]) return b[0] - a[1];
  if (b[1] < a[0]) return a[0] - b[1];
  return 0;
}

/**
 * The pairs of the results: a known problem and a finding of a run of its case, in the same file (compared as text), whose line ranges overlap or are at most 3 lines apart. Nothing else is
 * looked at: not what the finding says, and not a category. A finding that is not valid (`findingProblem`) is in no pair. The id is `p-` and the first 8 hex characters of the SHA-256 of
 * `<seed>:<run>:<known>:<finding>`; when two pairs would have the same id, the later one is hashed with `:2` (or `:3`, ...) at the end. Sorted by id, whatever the order of the results.
 * Throws an `ExperimentError` for a result of a run that is not planned, two results of a run, and a result that cannot be read; a run that has no result gives no pair.
 */
export function candidatePairs(plan: ExperimentPlan, runs: readonly RunResult[]): Pair[] {
  const results = checkResults(plan, runs);
  const pairs: Pair[] = [];
  const taken = new Set<string>();
  for (const planned of plannedRuns(plan)) {
    const result = results.get(planned.id);
    const known = plan.cases.find(c => c.id === planned.case)?.known;
    if (result === undefined || known === undefined) continue;
    result.findings.forEach((finding, index) => {
      if (findingProblem(finding) !== undefined) return;
      for (const problem of known) {
        if (problem.file !== finding.file || distance(problem.lines, finding.lines) > EXPERIMENT_LIMITS.adjacent) continue;
        const input = `${plan.seed}:${planned.id}:${problem.id}:${index}`;
        let id = shortId('p', input);
        for (let number = 2; taken.has(id); number += 1) id = shortId('p', `${input}:${number}`);
        taken.add(id);
        pairs.push({
          id,
          run: planned.id,
          known: problem.id,
          finding: index,
          defect: problem.defect,
          file: problem.file,
          knownLines: [problem.lines[0], problem.lines[1]],
          findingLines: [finding.lines[0], finding.lines[1]],
          findingText: finding.text,
        });
      }
    });
  }
  return pairs.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** What the judge is shown for a pair: no run, no case, no known problem and no text version, so that it cannot tell which text a finding came from. */
export type JudgeEntry = { pair: string; defect: string; file: string; known_lines: [number, number]; finding_lines: [number, number]; finding_text: string };

/** The packet for the judge: for each pair its id, the defect, the file, the two ranges and the text of the finding, in the order of the pairs. */
export function judgePacket(pairs: readonly Pair[]): JudgeEntry[] {
  return pairs.map(pair => ({
    pair: pair.id,
    defect: pair.defect,
    file: pair.file,
    known_lines: [pair.knownLines[0], pair.knownLines[1]],
    finding_lines: [pair.findingLines[0], pair.findingLines[1]],
    finding_text: pair.findingText,
  }));
}

/** The judge's answer for a pair: whether the finding describes the same concrete defect as the sentence, and why. */
export type Answer = { pair: string; same: boolean; reason: string };

/** The result of a run of one case, as the experiment reads it. */
export interface DecisionRow {
  case: string;
  arm: 'current' | 'variant';
  repeat: boolean;
  /** The ids of the known problems that the run caught, in the order of the plan. */
  caught: string[];
  missed: string[];
  /** The findings of the run that no pair with a yes of the judge accounts for. */
  unmatched: number;
  tokens: number;
}

export interface Decision {
  rows: DecisionRow[];
  totals: Record<'current' | 'variant', { caught: number; unmatched: number; tokens: number }>;
  decision: 'adopt' | 'keep' | 'not-discriminating';
  reasons: string[];
}

const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? '' : 's'}`;

/**
 * The decision of an experiment, by a fixed rule. A known problem is caught in a run when one of its pairs has the answer `same: true`; a finding that no such pair accounts for is unmatched. The totals
 * are those of the first run of the current text of each case and of the run of the variant. The decision is `not-discriminating` when over the repeat cases the two runs of the current text differ by 2
 * or more caught problems (the sum of the differences); otherwise `adopt` when the variant catches no fewer problems on every case and at least 2 more in total, and its unmatched findings are at most
 * `max(ceil(1.5 * current), current + 1)`; otherwise `keep`. `reasons` states each test with its numbers, in fixed words, and holds no text of a finding or of an answer.
 * Throws an `ExperimentError` for a planned run that has no result, a result that is not for a planned run or that cannot be read, a pair that has no answer, an answer that is for no pair,
 * and two answers for a pair.
 */
export function decide(plan: ExperimentPlan, runs: readonly RunResult[], answers: readonly Answer[]): Decision {
  const results = checkResults(plan, runs);
  const planned = plannedRuns(plan);
  const withoutResult = planned.filter(run => !results.has(run.id)).map(run => run.id);
  if (withoutResult.length > 0) throw new ExperimentError(`no result for the planned ${withoutResult.length === 1 ? 'run' : 'runs'} ${names(withoutResult)}`);

  const pairs = candidatePairs(plan, runs);
  const byPair = new Map(pairs.map(pair => [pair.id, pair]));
  const answered = new Map<string, boolean>();
  for (const answer of answers) {
    const id = (answer as { pair: unknown }).pair;
    if (typeof id !== 'string' || !byPair.has(id)) throw new ExperimentError(`an answer is for the pair ${quote(id)}, which is not a pair of the results`);
    if (answered.has(id)) throw new ExperimentError(`two answers for the pair ${id}`);
    const same = (answer as { same: unknown }).same;
    if (same !== true && same !== false) throw new ExperimentError(`the answer for the pair ${id}: same must be true or false`);
    answered.set(id, same);
  }
  const unanswered = pairs.filter(pair => !answered.has(pair.id)).map(pair => pair.id);
  if (unanswered.length > 0) throw new ExperimentError(`no answer for the ${unanswered.length === 1 ? 'pair' : 'pairs'} ${names(unanswered)}`);

  // For each run: the known problems with a yes, and the findings that a yes accounts for.
  const caughtIn = new Map<string, Set<string>>();
  const accountedIn = new Map<string, Set<number>>();
  for (const pair of pairs) {
    if (answered.get(pair.id) !== true) continue;
    caughtIn.set(pair.run, (caughtIn.get(pair.run) ?? new Set()).add(pair.known));
    accountedIn.set(pair.run, (accountedIn.get(pair.run) ?? new Set()).add(pair.finding));
  }

  const rows: DecisionRow[] = [];
  for (const c of plan.cases) {
    for (const [arm, repeat] of [['current', false], ['variant', false], ['current', true]] as const) {
      const run = planned.find(candidate => candidate.case === c.id && candidate.arm === arm && candidate.repeat === repeat);
      if (run === undefined) continue;
      const result = results.get(run.id)!;
      const caught = c.known.filter(known => caughtIn.get(run.id)?.has(known.id) === true).map(known => known.id);
      rows.push({
        case: c.id,
        arm,
        repeat,
        caught,
        missed: c.known.filter(known => !caught.includes(known.id)).map(known => known.id),
        unmatched: result.findings.length - (accountedIn.get(run.id)?.size ?? 0),
        tokens: result.tokens,
      });
    }
  }

  const totals: Decision['totals'] = { current: { caught: 0, unmatched: 0, tokens: 0 }, variant: { caught: 0, unmatched: 0, tokens: 0 } };
  for (const row of rows.filter(candidate => !candidate.repeat)) {
    totals[row.arm].caught += row.caught.length;
    totals[row.arm].unmatched += row.unmatched;
    totals[row.arm].tokens += row.tokens;
  }

  const firstOf = (name: string, arm: 'current' | 'variant'): DecisionRow => rows.find(row => row.case === name && row.arm === arm && !row.repeat)!;
  const spread = plan.cases
    .filter(c => c.repeat)
    .reduce((sum, c) => sum + Math.abs(firstOf(c.id, 'current').caught.length - rows.find(row => row.case === c.id && row.repeat)!.caught.length), 0);
  const worse = plan.cases.filter(c => firstOf(c.id, 'variant').caught.length < firstOf(c.id, 'current').caught.length).map(c => c.id);
  const gain = totals.variant.caught - totals.current.caught;
  const allowed = Math.max(Math.ceil((3 * totals.current.unmatched) / 2), totals.current.unmatched + 1);

  const unstable = spread >= 2;
  const reasons = [
    `Repeat check: the two runs of the current text differ by ${plural(spread, 'caught problem')} over the repeat cases; 2 or more is not discriminating.`,
    worse.length === 0
      ? `No case is worse: the variant catches no fewer problems than the current text on any of the ${plan.cases.length} cases.`
      : `Worse cases: the variant catches fewer problems than the current text on ${worse.length} of the ${plan.cases.length} cases (${worse.join(', ')}).`,
    `Caught in total: current ${totals.current.caught}, variant ${totals.variant.caught}; the variant needs at least 2 more.`,
    `Unmatched findings: current ${totals.current.unmatched}, variant ${totals.variant.unmatched}; the variant may have at most ${allowed}.`,
  ];
  let decision: Decision['decision'];
  if (unstable) {
    decision = 'not-discriminating';
    reasons.push('Decision: not-discriminating, because the repeat check failed.');
  } else if (worse.length === 0 && gain >= 2 && totals.variant.unmatched <= allowed) {
    decision = 'adopt';
    reasons.push('Decision: adopt, because every test above is met.');
  } else {
    decision = 'keep';
    reasons.push('Decision: keep, because a test above is not met.');
  }
  return { rows, totals, decision, reasons };
}
