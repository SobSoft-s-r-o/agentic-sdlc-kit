import { createHash } from 'node:crypto';
import { oneLine as flatten } from './text.js';

/** The version of the record format; a record of another `v` is not read. */
export const LEDGER_VERSION = 1;
export const REVIEW_KINDS = ['task', 'final', 'external'] as const;
export const VERDICTS = ['pass', 'changes'] as const;
export const SEVERITIES = ['critical', 'important', 'minor'] as const;
export const FINDING_CATEGORIES = ['invariant-states', 'identity', 'concurrency', 'seam', 'spec-drift', 'data-shape', 'boundary', 'error-mapping', 'test-gap', 'security', 'ui-regression', 'other'] as const;
export const RESOLUTION_STATUSES = ['fixed', 'rejected', 'accepted'] as const;
export const COSTS = ['low', 'medium', 'high'] as const;
/** The longest values, in characters (`paths` and `findings` count entries). `reason` is the reason of an origin. */
export const LIMITS = { title: 160, text: 500, by: 200, reason: 300, step: 40, path: 300, paths: 20, findings: 50, id: 64 } as const;
export type ReviewKind = (typeof REVIEW_KINDS)[number];
export type Verdict = (typeof VERDICTS)[number];
export type Severity = (typeof SEVERITIES)[number];
/** `unrated`: an imported review thread, whose severity nobody gave. */
export type FindingSeverity = Severity | 'unrated';

interface RecordBase { v: 1; id: string; issue: number; at: string; head?: string; source: 'live' | 'backfill' }
export interface ReviewRecord extends RecordBase { type: 'review'; kind: ReviewKind; verdict: Verdict; step?: string; reviewer?: string; model?: string; counts?: Partial<Record<FindingSeverity, number>>; tokens?: number; pr?: number }
export interface FindingRecord extends RecordBase { type: 'finding'; review: string; severity: FindingSeverity; title: string; paths: string[]; category?: string; url?: string }
export interface ResolutionRecord extends RecordBase { type: 'resolution'; finding: string; status: (typeof RESOLUTION_STATUSES)[number]; by?: string }
export interface RulingRecord extends RecordBase { type: 'ruling'; text: string; costIfWrong: (typeof COSTS)[number]; decidedBy: 'agent' | 'owner'; step?: string }
export interface OriginRecord extends RecordBase { type: 'origin'; causedBy: number | 'unknown' | 'none'; reason?: string }
/** The lessons a role was given for a task, as a block that was served: which role, the ids of the lessons in the order they stand in the block, and the SHA-256 (hex) of the block. */
export interface ServedRecord extends RecordBase { type: 'served'; role: string; lessons: string[]; digest: string }
export type LedgerRecord = ReviewRecord | FindingRecord | ResolutionRecord | RulingRecord | OriginRecord | ServedRecord;
export interface NewFinding { severity: Severity; title: string; paths: string[]; category?: string }

/** A review that cannot be built; the message says why. */
export class LedgerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LedgerError';
  }
}

const RECORD_TYPES = ['review', 'finding', 'resolution', 'ruling', 'origin', 'served'] as const satisfies readonly LedgerRecord['type'][];
const SOURCES = ['live', 'backfill'] as const;
const FINDING_SEVERITIES = [...SEVERITIES, 'unrated'] as const satisfies readonly FindingSeverity[];
const DECIDERS = ['agent', 'owner'] as const;
const ID_PREFIXES = { review: 'rev', finding: 'fnd', resolution: 'res', ruling: 'rul', origin: 'org', served: 'srv' } as const satisfies Record<LedgerRecord['type'], string>;

/** A record id: letters, digits and `. _ : -`, starting with a letter or a digit. Ours are `rev-` and 12 hex digits; others are read as they are. */
const ID_FORMAT = new RegExp(`^[A-Za-z0-9][A-Za-z0-9._:-]{0,${LIMITS.id - 1}}$`);
/** A full commit sha. */
const SHA_FORMAT = /^[0-9a-f]{40}$/;
/** A web address, with no white space in it. */
const URL_FORMAT = /^https?:\/\/\S+$/;
/** A control or format character (zero-width, bidi), a line or paragraph separator, or a lone surrogate: what `readRecord` refuses in text, as `src/core/ready.ts` does. */
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u;
/** What `oneLine` removes; the rest of `INVISIBLE` it turns into a space. */
const FORMAT_CHARACTERS = /[\p{Cf}\p{Cs}]/gu;
/**
 * An ISO 8601 instant with an explicit zone: `YYYY-MM-DDTHH:MM:SS`, a fraction of 1 to 9 digits, then `Z` or `±HH:MM`.
 * Nothing looser, because `at` orders the records and `Date.parse` takes local times and words.
 */
const AT_FORMAT = /^(?<date>\d{4}-\d{2}-\d{2})T(?<time>\d{2}:\d{2}:\d{2})(?:\.(?<fraction>\d{1,9}))?(?:Z|(?<sign>[+-])(?<offset>\d{2}:\d{2}))$/;
/** A finding's category is an identifier, not free text: lower-case words joined by `-`. */
const CATEGORY_FORMAT = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_CATEGORY = 40;
/** The role of a served block: lower-case words joined by `-`, 2 to 40 characters. */
const ROLE_FORMAT = /^[a-z][a-z-]{1,39}$/;
/** The id of a lesson, the name of its file without `.md`: what `isLessonId` of `src/experience/lessonFile.ts` accepts, which the core does not import. */
const LESSON_ID_FORMAT = /^[a-z0-9][a-z0-9-]{2,63}$/;
/** The most lessons one served block names. */
const MAX_SERVED = 5;
/** The SHA-256 of a block, as hex digits. */
const DIGEST_FORMAT = /^[0-9a-f]{64}$/;

/**
 * One line: control characters and line breaks become one space, the ends are trimmed, and text over `max` ends in `…` at `max`.
 * Format characters (zero-width, bidi) and lone surrogates are removed, before the flattening so that none leaves a space at an end or twice.
 */
export function oneLine(text: string, max: number): string {
  const flat = flatten(text.replace(FORMAT_CHARACTERS, ''));
  const chars = Array.from(flat);
  if (chars.length <= max) return flat;
  return max < 1 ? '' : `${chars.slice(0, max - 1).join('')}…`;
}

/** `<prefix>-<first 12 hex digits of sha256(JSON.stringify(content))>`; prefixes `rev`, `fnd`, `res`, `rul`, `org`, `srv`. */
export function recordId(type: LedgerRecord['type'], content: unknown): string {
  // `JSON.stringify` gives `undefined` for content that has no JSON (`undefined`, a function): that is hashed as `null`.
  const digest = createHash('sha256').update(JSON.stringify(content) ?? 'null').digest('hex');
  return `${ID_PREFIXES[type]}-${digest.slice(0, 12)}`;
}

/** A problem found while reading; `readRecord` turns it into its result. */
class Problem extends Error {}

const fail = (message: string): never => {
  throw new Problem(message);
};

type Fields = Record<string, unknown>;

const isFields = (value: unknown): value is Fields => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Whether `text` is over `max` characters, counted as code points; a short text is not copied to be counted. */
const overLimit = (text: string, max: number): boolean => text.length > max * 2 || (text.length > max && Array.from(text).length > max);

/** A string within `max` characters, with no control, invisible or line-break character. It is returned as it is. */
function readText(label: string, value: unknown, max: number): string {
  if (typeof value !== 'string') return fail(`${label} must be a string`);
  if (overLimit(value, max)) return fail(`${label} must be at most ${max} characters`);
  if (INVISIBLE.test(value)) return fail(`${label} must not contain control or invisible characters`);
  return value;
}

/** A text that is there and not empty. */
function readRequiredText(fields: Fields, key: string, max: number): string {
  const text = readText(key, fields[key], max);
  return text === '' ? fail(`${key} must not be empty`) : text;
}

/** A text that may be left out. */
const readOptionalText = (fields: Fields, key: string, max: number): string | undefined =>
  fields[key] === undefined ? undefined : readText(key, fields[key], max);

function readOneOf<T extends string>(fields: Fields, key: string, allowed: readonly T[]): T {
  return allowed.find(option => option === fields[key]) ?? fail(`${key} must be one of ${allowed.join(', ')}`);
}

function readWhole(label: string, value: unknown, min: 0 | 1): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) {
    return fail(`${label} must be a ${min === 0 ? 'non-negative' : 'positive'} whole number`);
  }
  return value;
}

const readOptionalWhole = (fields: Fields, key: string, min: 0 | 1): number | undefined =>
  fields[key] === undefined ? undefined : readWhole(key, fields[key], min);

function readId(fields: Fields, key: string): string {
  const value = fields[key];
  if (typeof value !== 'string' || !ID_FORMAT.test(value)) {
    return fail(`${key} must be 1 to ${LIMITS.id} characters of letters, digits and . _ : -, starting with a letter or a digit`);
  }
  return value;
}

/** An instant as whole seconds since 1970 and the nanoseconds after them, so that a fraction below a millisecond still orders. */
interface Instant { seconds: number; nanos: number }

const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const isLeapYear = (year: number): boolean => (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;

/** The instant `at` names, or `undefined` when it is no ISO 8601 instant with a zone or names a day or time that does not exist. */
function parseAt(at: string): Instant | undefined {
  const groups = AT_FORMAT.exec(at)?.groups;
  if (groups === undefined) return undefined;
  const [year, month, day] = groups.date!.split('-').map(Number) as [number, number, number];
  const [hour, minute, second] = groups.time!.split(':').map(Number) as [number, number, number];
  const [offsetHours, offsetMinutes] = (groups.offset ?? '00:00').split(':').map(Number) as [number, number];
  const days = month === 2 && isLeapYear(year) ? 29 : DAYS_IN_MONTH[month - 1];
  if (days === undefined || day < 1 || day > days || hour > 23 || minute > 59 || second > 59 || offsetHours > 23 || offsetMinutes > 59) return undefined;
  // `setUTCFullYear` rather than `Date.UTC`, which reads a year below 100 as 19xx.
  const midnight = new Date(0).setUTCFullYear(year, month - 1, day) / 1000;
  const offset = (groups.sign === '-' ? -1 : 1) * (offsetHours * 3600 + offsetMinutes * 60);
  return { seconds: midnight + hour * 3600 + minute * 60 + second - offset, nanos: Number((groups.fraction ?? '').padEnd(9, '0')) };
}

function readAt(fields: Fields): string {
  const at = fields.at;
  if (typeof at !== 'string') return fail('at must be a string');
  return parseAt(at) === undefined ? fail('at must be an ISO 8601 time with a zone, such as 2026-12-14T10:00:00.000Z or 2026-12-14T13:00:00+03:00') : at;
}

function readHead(fields: Fields): string | undefined {
  if (fields.head === undefined) return undefined;
  const head = fields.head;
  return typeof head === 'string' && SHA_FORMAT.test(head) ? head : fail('head must be a full 40-digit commit sha');
}

function readUrl(fields: Fields): string | undefined {
  if (fields.url === undefined) return undefined;
  const url = readText('url', fields.url, LIMITS.text);
  return URL_FORMAT.test(url) ? url : fail('url must be an http or https address');
}

function readCounts(value: unknown): Partial<Record<FindingSeverity, number>> | undefined {
  if (value === undefined) return undefined;
  const problem = `counts must be an object with some of ${FINDING_SEVERITIES.join(', ')}, each a non-negative whole number`;
  if (!isFields(value)) return fail(problem);
  const counts: Partial<Record<FindingSeverity, number>> = {};
  for (const key of Object.keys(value)) {
    const severity = FINDING_SEVERITIES.find(known => known === key);
    const count = value[key];
    if (severity === undefined || typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) return fail(problem);
    counts[severity] = count;
  }
  return counts;
}

function readRole(fields: Fields): string {
  const role = fields.role;
  return typeof role === 'string' && ROLE_FORMAT.test(role) ? role : fail('role must be 2 to 40 lower-case letters and -, starting with a letter');
}

function readLessonIds(value: unknown): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_SERVED) return fail(`lessons must be a list of 1 to ${MAX_SERVED} lesson ids`);
  return Array.from(value as unknown[], (id, index) =>
    typeof id === 'string' && LESSON_ID_FORMAT.test(id) ? id : fail(`lessons[${index}] must be a lesson id: 3 to 64 lower-case letters, digits and -, starting with a letter or a digit`),
  );
}

function readDigest(fields: Fields): string {
  const digest = fields.digest;
  return typeof digest === 'string' && DIGEST_FORMAT.test(digest) ? digest : fail('digest must be 64 lower-case hex digits');
}

/**
 * Why `path` is no repository-relative path, or `undefined` when it is one. The reason is said to follow the name
 * of the value, as in `paths[0] must be relative to the repository root`.
 */
export function pathProblem(path: string): string | undefined {
  if (path === '') return 'must not be empty';
  if (overLimit(path, LIMITS.path)) return `must be at most ${LIMITS.path} characters`;
  if (INVISIBLE.test(path)) return 'must not contain control or invisible characters';
  const segments = path.split('/');
  // A `:` in the first segment is a drive letter (`C:`) or a scheme (`https:`).
  if (/^[/\\~]/.test(path) || segments[0]!.includes(':') || segments.includes('..')) return 'must be relative to the repository root';
  if (path.includes('\\')) return 'must not contain a backslash';
  return undefined;
}

function readPaths(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > LIMITS.paths) return fail(`paths must be a list of at most ${LIMITS.paths} paths`);
  return Array.from(value as unknown[], (path, index) => {
    if (typeof path !== 'string') return fail(`paths[${index}] must be a string`);
    const problem = pathProblem(path);
    return problem === undefined ? path : fail(`paths[${index}] ${problem}`);
  });
}

function readCategory(fields: Fields): string | undefined {
  const category = fields.category;
  if (category === undefined) return undefined;
  if (typeof category !== 'string' || category.length > MAX_CATEGORY || !CATEGORY_FORMAT.test(category)) {
    return fail(`category must be lower-case letters and digits in words joined by -, at most ${MAX_CATEGORY} characters`);
  }
  return category;
}

/**
 * Why `verdict` contradicts `counts`, or `undefined`. Counts that are absent or partial are unknown, not zero:
 * `changes` is held to them only when `critical` and `important` are both given and `unrated` is not above 0.
 * The one rule of the reader and of `buildReview`.
 */
function verdictProblem(verdict: Verdict, counts: Partial<Record<FindingSeverity, number>> | undefined): string | undefined {
  if (counts === undefined) return undefined;
  const { critical, important, unrated } = counts;
  if (verdict === 'pass' && ((critical ?? 0) > 0 || (important ?? 0) > 0)) return 'verdict pass contradicts the counts: a pass has no critical or important finding';
  if (verdict === 'changes' && critical === 0 && important === 0 && (unrated ?? 0) === 0) {
    return 'verdict changes contradicts the counts: changes needs a critical or important finding';
  }
  return undefined;
}

/** `record` without the fields that are `undefined`, so that a record never holds a key it does not have. */
const compact = <T extends object>(record: T): T => Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined)) as T;

function parseRecord(value: unknown): LedgerRecord {
  if (!isFields(value)) return fail('a record must be an object');
  if (value.v !== LEDGER_VERSION) fail(`v must be ${LEDGER_VERSION}`);
  const type = value.type;
  if (typeof type !== 'string') return fail('type must be a string');
  const known = RECORD_TYPES.find(name => name === type);
  if (known === undefined) return fail(`unknown record type ${JSON.stringify(oneLine(type, 40))}`);
  const base = {
    v: LEDGER_VERSION as 1,
    id: readId(value, 'id'),
    issue: readWhole('issue', value.issue, 1),
    at: readAt(value),
    head: readHead(value),
    source: readOneOf(value, 'source', SOURCES),
  };
  switch (known) {
    case 'review': {
      const review = compact<ReviewRecord>({
        ...base,
        type: known,
        kind: readOneOf(value, 'kind', REVIEW_KINDS),
        verdict: readOneOf(value, 'verdict', VERDICTS),
        step: readOptionalText(value, 'step', LIMITS.step),
        reviewer: readOptionalText(value, 'reviewer', LIMITS.by),
        model: readOptionalText(value, 'model', LIMITS.by),
        counts: readCounts(value.counts),
        tokens: readOptionalWhole(value, 'tokens', 0),
        pr: readOptionalWhole(value, 'pr', 1),
      });
      const problem = verdictProblem(review.verdict, review.counts);
      return problem === undefined ? review : fail(problem);
    }
    case 'finding':
      return compact<FindingRecord>({
        ...base,
        type: known,
        review: readId(value, 'review'),
        severity: readOneOf(value, 'severity', FINDING_SEVERITIES),
        title: readRequiredText(value, 'title', LIMITS.title),
        paths: readPaths(value.paths),
        category: readCategory(value),
        url: readUrl(value),
      });
    case 'resolution':
      return compact<ResolutionRecord>({
        ...base,
        type: known,
        finding: readId(value, 'finding'),
        status: readOneOf(value, 'status', RESOLUTION_STATUSES),
        by: readOptionalText(value, 'by', LIMITS.by),
      });
    case 'ruling':
      return compact<RulingRecord>({
        ...base,
        type: known,
        text: readRequiredText(value, 'text', LIMITS.text),
        costIfWrong: readOneOf(value, 'costIfWrong', COSTS),
        decidedBy: readOneOf(value, 'decidedBy', DECIDERS),
        step: readOptionalText(value, 'step', LIMITS.step),
      });
    case 'origin': {
      const caused = value.causedBy;
      const causedBy = caused === 'unknown' || caused === 'none' ? caused : readWhole('causedBy', caused, 1);
      if (causedBy === base.issue) fail('causedBy cannot be the task itself');
      return compact<OriginRecord>({ ...base, type: known, causedBy, reason: readOptionalText(value, 'reason', LIMITS.reason) });
    }
    case 'served':
      return compact<ServedRecord>({ ...base, type: known, role: readRole(value), lessons: readLessonIds(value.lessons), digest: readDigest(value) });
  }
}

/** A record as read from a queue line or a comment. Unknown fields are dropped; a wrong field, another `v` or an unknown `type` is a problem that names it. */
export function readRecord(value: unknown): { record: LedgerRecord } | { problem: string } {
  try {
    return { record: parseRecord(value) };
  } catch (error) {
    // Only a `Problem` is expected. A value that is not JSON can still throw (a getter), and reading never throws.
    return { problem: error instanceof Problem ? error.message : 'the record could not be read' };
  }
}

/**
 * Below 0 when the instant `a` names is before the one of `b`, 0 when it is the same, above 0 when it is after, whatever zone each is written in
 * and to the nanosecond. A time that cannot be read comes first, so it is never the newest.
 */
export function compareAt(a: string, b: string): number {
  const [x, y] = [parseAt(a), parseAt(b)];
  return x === undefined || y === undefined ? Number(x !== undefined) - Number(y !== undefined) : x.seconds - y.seconds || x.nanos - y.nanos;
}

/** Oldest first: by the instant of `at`, then by `id`. A time that cannot be read comes first, so it is never the newest. */
function byTimeThenId(a: LedgerRecord, b: LedgerRecord): number {
  return compareAt(a.at, b.at) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** Every record once (the first of an id wins), ordered by `at`, then by `id`. */
export function mergeRecords(...lists: readonly (readonly LedgerRecord[])[]): LedgerRecord[] {
  const byId = new Map<string, LedgerRecord>();
  for (const record of lists.flat()) {
    if (!byId.has(record.id)) byId.set(record.id, record);
  }
  return [...byId.values()].sort(byTimeThenId);
}

/** Where a record comes from: recorded when it happened, or rebuilt later from what was left of it. */
export type RecordSource = RecordBase['source'];

/**
 * What a record hashes into its id for its source: nothing for `live`, so that the ids of live records are what they were
 * before there was a source, and the source for `backfill`, so that a rebuilt record never has the id of a live one of the same content.
 */
const backfillMark = (source: RecordSource): RecordSource[] => (source === 'live' ? [] : [source]);

/** `text` on one line within `max` characters, or `undefined` when it was not given or nothing is left of it. */
const line = (text: string | undefined, max: number): string | undefined => (text === undefined ? undefined : oneLine(text, max) || undefined);

/** Why a record the writer built is refused by the reader: the writer never writes what the reader would not read. */
function checkReadable(record: LedgerRecord, what: string): void {
  const read = readRecord(record);
  if ('problem' in read) throw new LedgerError(`${what}: ${read.problem}`);
}

/**
 * A review and one finding record per finding, with ids that depend only on the input.
 * Free text goes on one line within its limit. Throws a `LedgerError` that says why when the input breaks a rule:
 * a step needs `task` and `task` needs a step, at most 50 findings, a pass has no critical or important finding and
 * changes needs one (both only when a findings list is given), or a field is one the reader would refuse.
 * `source` is `live` unless it is given; it is set on the review and on its findings.
 */
export function buildReview(input: { issue: number; at: string; head?: string; kind: ReviewKind; verdict: Verdict; step?: string; reviewer?: string; model?: string; tokens?: number; pr?: number; findings?: readonly NewFinding[]; source?: RecordSource }): { review: ReviewRecord; findings: FindingRecord[] } {
  const { issue, at, head, kind, verdict, tokens, pr } = input;
  const source = input.source ?? 'live';
  if (input.findings !== undefined && input.findings.length > LIMITS.findings) {
    throw new LedgerError(`a review has at most ${LIMITS.findings} findings`);
  }
  const step = line(input.step, LIMITS.step);
  if (kind === 'task' && step === undefined) throw new LedgerError('--kind task needs --step');
  if (kind !== 'task' && step !== undefined) throw new LedgerError('--step is for --kind task');

  const drafts = input.findings?.map((found, index) => {
    // The type says `Severity`, but `unrated` is for imported threads only and would leave a finding out of the counts.
    if (!SEVERITIES.includes(found.severity)) throw new LedgerError(`finding ${index + 1}: severity must be one of ${SEVERITIES.join(', ')}`);
    // A category is an identifier: it is checked as given, never flattened or cut.
    return { severity: found.severity, title: oneLine(found.title, LIMITS.title), paths: [...found.paths], category: found.category };
  });
  const reviewer = line(input.reviewer, LIMITS.by);
  const model = line(input.model, LIMITS.by);

  const count = (severity: Severity): number => (drafts ?? []).filter(found => found.severity === severity).length;
  // Without a findings list the counts are unknown, so `changes` alone is not held to them.
  const counts = drafts === undefined ? undefined : { critical: count('critical'), important: count('important'), minor: count('minor') };
  const contradiction = verdictProblem(verdict, counts);
  if (contradiction !== undefined) throw new LedgerError(contradiction);

  // The reviewer, the model and the tokens are in the id: two independent reviews of the same content at the same time stay two.
  const id = recordId('review', [issue, at, kind, verdict, step, head, pr, reviewer, model, tokens, drafts, ...backfillMark(source)]);
  const review = compact<ReviewRecord>({
    v: LEDGER_VERSION,
    id,
    type: 'review',
    issue,
    at,
    head,
    source,
    kind,
    verdict,
    step,
    reviewer,
    model,
    counts,
    tokens,
    pr,
  });
  const findings = (drafts ?? []).map((found, index) =>
    compact<FindingRecord>({
      v: LEDGER_VERSION,
      id: recordId('finding', [id, index, found.severity, found.title]),
      type: 'finding',
      issue,
      at,
      head,
      source,
      review: id,
      severity: found.severity,
      title: found.title,
      paths: found.paths,
      category: found.category,
    }),
  );

  checkReadable(review, 'review');
  findings.forEach((found, index) => checkReadable(found, `finding ${index + 1}`));
  return { review, findings };
}

/** A resolution of a finding. The author goes on one line within its limit; a finding that is no id, a status or a time the reader would refuse throws a `LedgerError`. */
export function buildResolution(input: { issue: number; at: string; finding: string; status: ResolutionRecord['status']; by?: string; source?: RecordSource }): ResolutionRecord {
  const { issue, at, finding, status } = input;
  const source = input.source ?? 'live';
  const by = line(input.by, LIMITS.by);
  const resolution = compact<ResolutionRecord>({
    v: LEDGER_VERSION,
    id: recordId('resolution', [issue, at, finding, status, by, ...backfillMark(source)]),
    type: 'resolution',
    issue,
    at,
    source,
    finding,
    status,
    by,
  });
  checkReadable(resolution, 'resolution');
  return resolution;
}

/** A ruling: a decision taken for the task. The text and the step go on one line within their limits; an empty text or a value the reader would refuse throws a `LedgerError`. */
export function buildRuling(input: { issue: number; at: string; text: string; costIfWrong: RulingRecord['costIfWrong']; decidedBy: RulingRecord['decidedBy']; step?: string; source?: RecordSource }): RulingRecord {
  const { issue, at, costIfWrong, decidedBy } = input;
  const source = input.source ?? 'live';
  // The text is `oneLine`d as it is, so that one with nothing left is an empty text the reader refuses.
  const text = typeof input.text === 'string' ? oneLine(input.text, LIMITS.text) : input.text;
  const step = line(input.step, LIMITS.step);
  const ruling = compact<RulingRecord>({
    v: LEDGER_VERSION,
    id: recordId('ruling', [issue, at, text, costIfWrong, decidedBy, step, ...backfillMark(source)]),
    type: 'ruling',
    issue,
    at,
    source,
    text,
    costIfWrong,
    decidedBy,
    step,
  });
  checkReadable(ruling, 'ruling');
  return ruling;
}

/** The origin of a task that is a regression: the task that caused it, or `unknown` or `none`. The reason goes on one line within its limit; a cause the reader would refuse (the task itself, for one) throws a `LedgerError`. */
export function buildOrigin(input: { issue: number; at: string; causedBy: OriginRecord['causedBy']; reason?: string; source?: RecordSource }): OriginRecord {
  const { issue, at, causedBy } = input;
  const source = input.source ?? 'live';
  const reason = line(input.reason, LIMITS.reason);
  const origin = compact<OriginRecord>({
    v: LEDGER_VERSION,
    id: recordId('origin', [issue, at, causedBy, reason, ...backfillMark(source)]),
    type: 'origin',
    issue,
    at,
    source,
    causedBy,
    reason,
  });
  checkReadable(origin, 'origin');
  return origin;
}

/**
 * The record that a block of lessons was served to `role` for task `issue`: the ids of the lessons in the order they stand in the block (1 to 5) and the SHA-256 of the block.
 * It is `live`, and its `eventKey` covers all of that but the time, so that the same block served again to the same role of the same task is one event.
 * A value the reader would refuse (a role or a lesson id of another shape, a digest that is no SHA-256, six lessons) throws a `LedgerError`.
 */
export function buildServed(input: { issue: number; at: string; role: string; lessons: string[]; digest: string }): ServedRecord {
  const { issue, at, role, digest } = input;
  const lessons = Array.isArray(input.lessons) ? [...input.lessons] : input.lessons;
  const served = compact<ServedRecord>({ v: LEDGER_VERSION, id: recordId('served', [issue, at, role, lessons, digest]), type: 'served', issue, at, source: 'live', role, lessons, digest });
  checkReadable(served, 'served');
  return served;
}

/** The categories of `added`, without `other`, that an earlier review of the same task already had. */
export function repeatedCategories(earlier: readonly LedgerRecord[], added: readonly FindingRecord[]): string[] {
  const repeated: string[] = [];
  for (const { issue, category } of added) {
    if (category === undefined || category === 'other' || repeated.includes(category)) continue;
    if (earlier.some(record => record.type === 'finding' && record.issue === issue && record.category === category)) repeated.push(category);
  }
  return repeated;
}

/** JSON with the keys of every object in order, so that the same content gives the same text whatever order its keys were written in. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(item => canonical(item)).join(',')}]`;
  if (isFields(value)) {
    const keys = Object.keys(value).filter(key => value[key] !== undefined).sort();
    return `{${keys.map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** What a finding says, without its id and its time: the part of it that an event is made of. */
const findingContent = (found: FindingRecord): string => canonical({ severity: found.severity, title: found.title, paths: found.paths, category: found.category });

const compareText = (x: string, y: string): number => (x < y ? -1 : x > y ? 1 : 0);

/** Oldest finding content first: by title, then by the rest of what it says. */
const byContent = (a: FindingRecord, b: FindingRecord): number => compareText(a.title, b.title) || compareText(findingContent(a), findingContent(b));

/**
 * The key of an event: a SHA-256 digest (hex) of what a record says, without its `id` and its `at`, so that the same thing
 * recorded at two times has one key. A review is covered together with its `findings` (severity, title, paths, category; not their ids),
 * in the order of their titles, so that the order they were listed in makes no difference. `findings` is ignored for any other record.
 */
export function eventKey(record: LedgerRecord, findings: readonly FindingRecord[] = []): string {
  const { id: _id, at: _at, ...content } = record;
  const covered = record.type === 'review' ? [...findings].sort(byContent).map(findingContent) : [];
  return createHash('sha256').update(canonical([content, covered])).digest('hex');
}

/** An event as places in a list of records: the place of the record that heads it, and the places of the findings that belong to it. */
interface EventSlot { key: string; head: number; findings: number[] }

/** The events of `records`: a review with the findings that name it is one event, every other record (a finding without its review too) is one alone. */
function eventSlots(records: readonly LedgerRecord[]): EventSlot[] {
  const reviews = new Set<string>();
  for (const record of records) if (record.type === 'review') reviews.add(record.id);
  const findingsOf = new Map<string, number[]>();
  records.forEach((record, index) => {
    if (record.type !== 'finding' || !reviews.has(record.review)) return;
    findingsOf.set(record.review, [...(findingsOf.get(record.review) ?? []), index]);
  });
  const slots: EventSlot[] = [];
  records.forEach((record, index) => {
    if (record.type === 'finding' && reviews.has(record.review)) return;
    const findings = record.type === 'review' ? findingsOf.get(record.id) ?? [] : [];
    slots.push({ key: eventKey(record, findings.map(position => records[position] as FindingRecord)), head: index, findings });
  });
  return slots;
}

/** One thing that happened, with the records that say so: the head first (a review, or any other record), then its findings. */
export interface LedgerEvent { key: string; records: LedgerRecord[] }

/**
 * The events of `records`, in the order of their heads, each with its `eventKey`: a review and the findings that name it are one event,
 * every other record is one alone. Every id is expected once, as `mergeRecords` gives.
 */
export function ledgerEvents(records: readonly LedgerRecord[]): LedgerEvent[] {
  return eventSlots(records).map(slot => ({ key: slot.key, records: [records[slot.head]!, ...slot.findings.map(index => records[index]!)] }));
}

/**
 * `records` without the later copies of an event: of the records with the same `eventKey` the earliest stays (by `at`, then by `id`).
 * A review that goes takes its findings with it, and a resolution of one of those findings is kept and re-pointed to the finding of the
 * kept review that says the same. A resolution that is the same as another once it is re-pointed is a copy too. `repeats` counts the
 * events that went. `aliases` leads from the id of every review and every finding that went to the id of the kept record that stands for it
 * (never to one that went itself), so that an id that was handed out stays usable after a copy with an earlier time took the place of its record.
 * The records that stay keep the order they came in; the input is not changed, and every id in it is expected once
 * (`mergeRecords` gives that).
 */
export function dropRepeats(records: readonly LedgerRecord[]): { records: LedgerRecord[]; repeats: number; aliases: ReadonlyMap<string, string> } {
  const oldestFirst = eventSlots(records).sort((x, y) => byTimeThenId(records[x.head]!, records[y.head]!));
  const kept = new Map<string, EventSlot>();
  const gone = new Set<number>();
  const rewritten = new Map<number, LedgerRecord>();
  const keptFinding = new Map<string, string>();
  const aliases = new Map<string, string>();
  const standing = (slot: EventSlot): boolean => records[slot.head]!.type === 'review' || records[slot.head]!.type === 'finding';
  const sameContent = (indexes: readonly number[]): FindingRecord[] => indexes.map(index => records[index] as FindingRecord).sort((x, y) => byContent(x, y) || compareText(x.id, y.id));
  let repeats = 0;

  // The reviews first, so that every finding that went is known before a resolution is read.
  for (const slot of oldestFirst.filter(standing)) {
    const first = kept.get(slot.key);
    if (first === undefined) {
      kept.set(slot.key, slot);
      continue;
    }
    repeats += 1;
    gone.add(slot.head);
    slot.findings.forEach(index => gone.add(index));
    // `first` is the copy that stays: whatever went points at it, never at another copy that went.
    aliases.set(records[slot.head]!.id, records[first.head]!.id);
    // The same key means the same findings: the n-th of the one that went is the n-th of the one that stayed.
    const [went, stayed] = [sameContent(slot.findings), sameContent(first.findings)];
    went.forEach((found, n) => {
      keptFinding.set(found.id, stayed[n]!.id);
      aliases.set(found.id, stayed[n]!.id);
    });
  }
  for (const slot of oldestFirst.filter(other => !standing(other))) {
    let record = records[slot.head]!;
    let key = slot.key;
    if (record.type === 'resolution' && keptFinding.has(record.finding)) {
      record = { ...record, finding: keptFinding.get(record.finding)! };
      key = eventKey(record);
      rewritten.set(slot.head, record);
    }
    if (kept.has(key)) {
      repeats += 1;
      gone.add(slot.head);
    } else {
      kept.set(key, slot);
    }
  }
  return { records: records.flatMap((record, index) => (gone.has(index) ? [] : [rewritten.get(index) ?? record])), repeats, aliases };
}

/**
 * Why `head` has no passed final review: `none` (no final review of this head) or `changes` (its newest one asked for changes).
 * `undefined` when the newest final review of `head` passed. Only `live` records count: a reconstructed review is history, never a current one.
 */
export function finalReviewProblem(records: readonly LedgerRecord[], head: string): { reason: 'none' | 'changes'; record?: string } | undefined {
  const newest = records
    .filter((record): record is ReviewRecord => record.type === 'review' && record.source === 'live' && record.kind === 'final' && record.head === head)
    .sort(byTimeThenId)
    .at(-1);
  if (newest === undefined) return { reason: 'none' };
  return newest.verdict === 'changes' ? { reason: 'changes', record: newest.id } : undefined;
}

/**
 * The broken links of `records` taken together with `known` (records the ledger already has):
 * a finding whose `review` is no review record of the same issue, and a resolution whose
 * `finding` is no finding record of the same issue. One entry per broken record, in input order.
 */
export function linkProblems(records: readonly LedgerRecord[], known: readonly LedgerRecord[] = []): { id: string; problem: string }[] {
  const key = (type: 'review' | 'finding', issue: number, id: string): string => JSON.stringify([type, issue, id]);
  const targets = new Set<string>();
  for (const record of [...known, ...records]) {
    if (record.type === 'review' || record.type === 'finding') targets.add(key(record.type, record.issue, record.id));
  }
  const problems: { id: string; problem: string }[] = [];
  for (const record of records) {
    const link =
      record.type === 'finding' ? { type: 'review' as const, id: record.review } : record.type === 'resolution' ? { type: 'finding' as const, id: record.finding } : undefined;
    if (link !== undefined && !targets.has(key(link.type, record.issue, link.id))) {
      problems.push({ id: record.id, problem: `${link.type} ${JSON.stringify(link.id)} is not a ${link.type} of #${record.issue}` });
    }
  }
  return problems;
}
