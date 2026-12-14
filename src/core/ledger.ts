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
/** The longest values, in characters (`paths` and `findings` count entries). `reason` is for the commands, no record has one. */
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
export interface OriginRecord extends RecordBase { type: 'origin'; causedBy: number | 'unknown' | 'none' }
export type LedgerRecord = ReviewRecord | FindingRecord | ResolutionRecord | RulingRecord | OriginRecord;
export interface NewFinding { severity: Severity; title: string; paths: string[]; category?: string }

/** A review that cannot be built; the message says why. */
export class LedgerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LedgerError';
  }
}

const RECORD_TYPES = ['review', 'finding', 'resolution', 'ruling', 'origin'] as const satisfies readonly LedgerRecord['type'][];
const SOURCES = ['live', 'backfill'] as const;
const FINDING_SEVERITIES = [...SEVERITIES, 'unrated'] as const satisfies readonly FindingSeverity[];
const DECIDERS = ['agent', 'owner'] as const;
const ID_PREFIXES = { review: 'rev', finding: 'fnd', resolution: 'res', ruling: 'rul', origin: 'org' } as const satisfies Record<LedgerRecord['type'], string>;

/** A record id: letters, digits and `. _ : -`, starting with a letter or a digit. Ours are `rev-` and 12 hex digits; others are read as they are. */
const ID_FORMAT = new RegExp(`^[A-Za-z0-9][A-Za-z0-9._:-]{0,${LIMITS.id - 1}}$`);
/** A full commit sha. */
const SHA_FORMAT = /^[0-9a-f]{40}$/;
/** A web address, with no white space in it. */
const URL_FORMAT = /^https?:\/\/\S+$/;
/** A control character, a line break or a paragraph break: what `oneLine` takes out of text and `readRecord` refuses. */
const BREAKS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
/** An ISO time is 24 to 29 characters; this only keeps a read value bounded. */
const MAX_AT = 64;
/** A finding's category is a short label, like a step. */
const MAX_CATEGORY = LIMITS.step;

/** One line: control characters and line breaks become one space, the ends are trimmed, and text over `max` ends in `…` at `max`. */
export function oneLine(text: string, max: number): string {
  const flat = flatten(text);
  const chars = Array.from(flat);
  if (chars.length <= max) return flat;
  return max < 1 ? '' : `${chars.slice(0, max - 1).join('')}…`;
}

/** `<prefix>-<first 12 hex digits of sha256(JSON.stringify(content))>`; prefixes `rev`, `fnd`, `res`, `rul`, `org`. */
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

/** A string within `max` characters, with no control character or line break. It is returned as it is. */
function readText(label: string, value: unknown, max: number): string {
  if (typeof value !== 'string') return fail(`${label} must be a string`);
  if (overLimit(value, max)) return fail(`${label} must be at most ${max} characters`);
  if (BREAKS.test(value)) return fail(`${label} must not contain control characters or line breaks`);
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

function readAt(fields: Fields): string {
  const at = readText('at', fields.at, MAX_AT);
  return Number.isNaN(Date.parse(at)) ? fail('at must be a date, such as 2026-12-14T10:00:00.000Z') : at;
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

function readPaths(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > LIMITS.paths) return fail(`paths must be a list of at most ${LIMITS.paths} paths`);
  return Array.from(value as unknown[], (path, index) => {
    const text = readText(`paths[${index}]`, path, LIMITS.path);
    return text === '' ? fail(`paths[${index}] must not be empty`) : text;
  });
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
    case 'review':
      return compact<ReviewRecord>({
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
    case 'finding':
      return compact<FindingRecord>({
        ...base,
        type: known,
        review: readId(value, 'review'),
        severity: readOneOf(value, 'severity', FINDING_SEVERITIES),
        title: readRequiredText(value, 'title', LIMITS.title),
        paths: readPaths(value.paths),
        category: readOptionalText(value, 'category', MAX_CATEGORY),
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
      return compact<OriginRecord>({ ...base, type: known, causedBy });
    }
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

/** Oldest first: by the instant of `at`, then by `id`. */
const byTimeThenId = (a: LedgerRecord, b: LedgerRecord): number =>
  Date.parse(a.at) - Date.parse(b.at) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** Every record once (the first of an id wins), ordered by `at`, then by `id`. */
export function mergeRecords(...lists: readonly (readonly LedgerRecord[])[]): LedgerRecord[] {
  const byId = new Map<string, LedgerRecord>();
  for (const record of lists.flat()) {
    if (!byId.has(record.id)) byId.set(record.id, record);
  }
  return [...byId.values()].sort(byTimeThenId);
}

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
 */
export function buildReview(input: { issue: number; at: string; head?: string; kind: ReviewKind; verdict: Verdict; step?: string; reviewer?: string; model?: string; tokens?: number; pr?: number; findings?: readonly NewFinding[] }): { review: ReviewRecord; findings: FindingRecord[] } {
  const { issue, at, head, kind, verdict, tokens, pr } = input;
  if (input.findings !== undefined && input.findings.length > LIMITS.findings) {
    throw new LedgerError(`a review has at most ${LIMITS.findings} findings`);
  }
  const step = line(input.step, LIMITS.step);
  if (kind === 'task' && step === undefined) throw new LedgerError('--kind task needs --step');
  if (kind !== 'task' && step !== undefined) throw new LedgerError('--step is for --kind task');

  const drafts = input.findings?.map(found => ({
    severity: found.severity,
    title: oneLine(found.title, LIMITS.title),
    paths: [...found.paths],
    category: line(found.category, MAX_CATEGORY),
  }));
  // The verdict is held to the findings only when there is a list of them: `changes` alone leaves the counts unknown.
  if (drafts !== undefined) {
    const blocking = drafts.some(found => found.severity === 'critical' || found.severity === 'important');
    if (verdict === 'pass' && blocking) throw new LedgerError('a pass has no critical or important finding');
    if (verdict === 'changes' && !blocking) throw new LedgerError('changes needs a critical or important finding');
  }

  const id = recordId('review', [issue, at, kind, verdict, step, head, pr, drafts]);
  const count = (severity: Severity): number => (drafts ?? []).filter(found => found.severity === severity).length;
  const review = compact<ReviewRecord>({
    v: LEDGER_VERSION,
    id,
    type: 'review',
    issue,
    at,
    head,
    source: 'live',
    kind,
    verdict,
    step,
    reviewer: line(input.reviewer, LIMITS.by),
    model: line(input.model, LIMITS.by),
    counts: drafts === undefined ? undefined : { critical: count('critical'), important: count('important'), minor: count('minor') },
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
      source: 'live',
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

/** The categories of `added`, without `other`, that an earlier review of the same task already had. */
export function repeatedCategories(earlier: readonly LedgerRecord[], added: readonly FindingRecord[]): string[] {
  const repeated: string[] = [];
  for (const { issue, category } of added) {
    if (category === undefined || category === 'other' || repeated.includes(category)) continue;
    if (earlier.some(record => record.type === 'finding' && record.issue === issue && record.category === category)) repeated.push(category);
  }
  return repeated;
}

/** Why `head` has no passed final review: `none` (no final review of this head) or `changes` (its newest one asked for changes). `undefined` when the newest final review of `head` passed. */
export function finalReviewProblem(records: readonly LedgerRecord[], head: string): { reason: 'none' | 'changes'; record?: string } | undefined {
  const newest = records
    .filter((record): record is ReviewRecord => record.type === 'review' && record.kind === 'final' && record.head === head)
    .sort(byTimeThenId)
    .at(-1);
  if (newest === undefined) return { reason: 'none' };
  return newest.verdict === 'changes' ? { reason: 'changes', record: newest.id } : undefined;
}
