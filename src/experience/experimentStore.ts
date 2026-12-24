import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { LIMITS, oneLine } from '../core/ledger.js';
import { CACHE_DIR } from '../hooks/localLog.js';
import {
  type Answer,
  EXPERIMENT_LIMITS,
  ExperimentError,
  type ExperimentPlan,
  findingProblem,
  type PlannedRun,
  plannedRuns,
  readPlan,
  type ReportedFinding,
  type RunResult,
} from './experiment.js';

/** The directory of the experiments, in the cache of the main checkout: `.sdlc/cache/experiments/<id>/`. */
export const EXPERIMENTS_DIR = 'experiments';

/** How much the store reads or writes: a text of the experiment in bytes, a line of the file of results, that file, and a small file (`frozen.json`, `judge.json`, `decision.json`, a file of answers or findings). */
export const STORE_LIMITS = { text: 262_144, line: 1_048_576, runsFile: 16_777_216, small: 1_048_576, answers: 10_000 } as const;

const PLAN_FILE = 'experiment.yaml';
const VARIANT_FILE = 'variant.md';
const CURRENT_FILE = 'current.md';
const FROZEN_FILE = 'frozen.json';
const RUNS_FILE = 'runs.jsonl';
const JUDGE_FILE = 'judge.json';
const DECISION_FILE = 'decision.json';
/** The files that the digest covers, in the order it is made from. */
const FROZEN_TEXTS = [PLAN_FILE, VARIANT_FILE, CURRENT_FILE] as const;

const ID_FORMAT = /^[a-z0-9][a-z0-9-]{1,63}$/;
const RUN_FORMAT = /^r-[0-9a-f]{8}$/;
const PAIR_FORMAT = /^p-[0-9a-f]{8}$/;
const HASH_FORMAT = /^[0-9a-f]{64}$/;
const NONCE_FORMAT = /^[0-9a-f]{16}$/;
const TIME_FORMAT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
const MAX_ECHO = 60;
/** `O_NOFOLLOW` where there is one: a file that is a link is then not opened. */
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;

/** A value on one line within `MAX_ECHO` characters, as JSON, so that a message never carries a line break or a control character of it. */
const quote = (value: unknown): string => JSON.stringify(oneLine(typeof value === 'string' ? value : String(value), MAX_ECHO));

/** Whether `id` is the id of an experiment: 2 to 64 characters, lower-case letters, digits and `-`, starting with a letter or a digit. It is never a path. */
export const isExperimentId = (id: unknown): id is string => typeof id === 'string' && ID_FORMAT.test(id);

function requireId(id: unknown): asserts id is string {
  if (!isExperimentId(id)) throw new ExperimentError(`${quote(id)} is not the id of an experiment: 2 to 64 lower-case letters, digits and -, starting with a letter or a digit`);
}

/** Whether `time` is an ISO date and time as `Date#toISOString` gives it. */
const isTime = (time: unknown): time is string => typeof time === 'string' && time.length <= 40 && TIME_FORMAT.test(time);
function requireTime(time: unknown): asserts time is string {
  if (!isTime(time)) throw new ExperimentError('the time must be an ISO date and time, such as 2026-12-15T10:00:00.000Z');
}

const sha256 = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex');
const errorCode = (error: unknown): string | undefined => {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' ? code : undefined;
};
const isMissing = (error: unknown): boolean => errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR';

// --- the places ---------------------------------------------------------------------------------------

/** The directories on the way to the experiment `id`, as `root`-relative names. */
const chain = (id?: string): string[] => ['.sdlc', CACHE_DIR, `${CACHE_DIR}/${EXPERIMENTS_DIR}`, ...(id === undefined ? [] : [`${CACHE_DIR}/${EXPERIMENTS_DIR}/${id}`])];
const pathOf = (root: string, name: string): string => join(root, ...name.split('/'));

/**
 * Looks at each directory of `names` under `root`, in order, without following a link: `false` at the first one that is not there, and an `ExperimentError` for one that is a link or not a directory.
 * Nothing of an experiment is read or written through a link.
 */
async function checkChain(root: string, names: readonly string[]): Promise<boolean> {
  for (const name of names) {
    let info;
    try {
      info = await lstat(pathOf(root, name));
    } catch (error) {
      if (isMissing(error)) return false;
      throw new ExperimentError(`cannot look at ${name}: ${errorCode(error) ?? 'unknown error'}`);
    }
    if (info.isSymbolicLink()) throw new ExperimentError(`${name} is a link: nothing of an experiment is read or written through a link`);
    if (!info.isDirectory()) throw new ExperimentError(`${name} is not a directory`);
  }
  return true;
}

/** Whether `path` is below `parent`, by their real paths. */
const isBelow = (parent: string, path: string): boolean => {
  const from = relative(parent, path);
  return from !== '' && from !== '..' && !from.startsWith(`..${sep}`) && !isAbsolute(from);
};

/** The directory of the experiment `id` under `root`, which must be there: no link on the way, and its real path inside the real path of `root`. */
async function experimentDirectory(root: string, id: unknown): Promise<string> {
  requireId(id);
  if (!(await checkChain(root, chain(id)))) throw new ExperimentError(`there is no experiment ${quote(id)} here`);
  const dir = pathOf(root, chain(id).at(-1)!);
  let inside: boolean;
  try {
    inside = isBelow(await realpath(root), await realpath(dir));
  } catch (error) {
    throw new ExperimentError(`cannot look at the experiment ${quote(id)}: ${errorCode(error) ?? 'unknown error'}`);
  }
  if (!inside) throw new ExperimentError(`the experiment ${quote(id)} is not inside the repository: nothing is read or written there`);
  return dir;
}

// --- files ---------------------------------------------------------------------------------------------

/**
 * The bytes of the regular file at `path`, at most `maxBytes` of them. A link, a directory or any other kind of file is refused, and so is one that is larger: the size is looked at before the file is read,
 * and again on what was read. `what` names the file in the message, which says nothing of what the file holds.
 */
export async function readRegularFile(path: string, maxBytes: number, what: string): Promise<Buffer> {
  let info;
  try {
    info = await lstat(path);
  } catch {
    throw new ExperimentError(`${what} cannot be read`);
  }
  if (!info.isFile()) throw new ExperimentError(`${what} is not a regular file`);
  if (info.size > maxBytes) throw new ExperimentError(`${what} is larger than ${maxBytes} bytes`);
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | NO_FOLLOW);
  } catch (error) {
    throw new ExperimentError(errorCode(error) === 'ELOOP' ? `${what} is not a regular file` : `${what} cannot be read`);
  }
  try {
    const opened = await handle.stat();
    if (!opened.isFile()) throw new ExperimentError(`${what} is not a regular file`);
    if (opened.size > maxBytes) throw new ExperimentError(`${what} is larger than ${maxBytes} bytes`);
    const data = await handle.readFile();
    if (data.length > maxBytes) throw new ExperimentError(`${what} is larger than ${maxBytes} bytes`);
    return data;
  } catch (error) {
    throw error instanceof ExperimentError ? error : new ExperimentError(`${what} cannot be read`);
  } finally {
    await handle.close();
  }
}

/** The text of `bytes`, which must be valid UTF-8; a byte order mark is kept as the character it is. */
export function decodeUtf8(bytes: Uint8Array, what: string): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new ExperimentError(`${what} is not valid UTF-8`);
  }
}

/** Writes `data` to the new file `name` of `dir`; a file that is there already (or a link of that name) is an `ExperimentError` with `exists`. */
async function writeNew(dir: string, name: string, data: string | Uint8Array, exists: string): Promise<void> {
  let handle;
  try {
    handle = await open(join(dir, name), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NO_FOLLOW, 0o644);
  } catch (error) {
    if (errorCode(error) === 'EEXIST') throw new ExperimentError(exists);
    throw new ExperimentError(`cannot write ${name}: ${errorCode(error) ?? 'unknown error'}`);
  }
  try {
    await handle.writeFile(data);
  } catch (error) {
    throw new ExperimentError(`cannot write ${name}: ${errorCode(error) ?? 'unknown error'}`);
  } finally {
    await handle.close();
  }
}

/** The JSON that `bytes` holds, or an `ExperimentError` that says the file is not JSON and quotes nothing of it. */
function parseJson(bytes: Buffer, name: string): unknown {
  try {
    return JSON.parse(decodeUtf8(bytes, name));
  } catch (error) {
    throw error instanceof ExperimentError ? error : new ExperimentError(`${name} is not valid JSON`);
  }
}

type Raw = Record<string, unknown>;
const isRaw = (value: unknown): value is Raw => typeof value === 'object' && value !== null && !Array.isArray(value);
const own = (raw: Raw, key: string): unknown => (Object.hasOwn(raw, key) ? raw[key] : undefined);

// --- freeze and load -----------------------------------------------------------------------------------

/** The digest of the three texts of an experiment: the SHA-256 of one line for each, a name and the SHA-256 of the file. Whoever has the three files can make it, and whoever posted it can compare. */
const digestOf = (hashes: Readonly<Record<string, string>>): string => sha256(FROZEN_TEXTS.map(name => `${name} ${hashes[name]}\n`).join(''));

const problemsText = (problems: readonly string[]): string => `${problems[0]}${problems.length > 1 ? ` (and ${problems.length - 1} more)` : ''}`;

/**
 * Freezes an experiment: makes `.sdlc/cache/experiments/<id>/` under `root` and writes into it `experiment.yaml` (the plan text), `variant.md`, `current.md` and then `frozen.json` (the SHA-256 of each of the three, the
 * planned runs, the time and the digest of the three). The directory is made with a call that fails when it is there, and each file with the exclusive-create flag, so that two freezes at once cannot both succeed
 * and a frozen plan is never rewritten. Gives the digest and the planned runs. Refuses a plan that `readPlan` does not accept, a text over 262,144 bytes, and a link on the way.
 */
export async function freeze(root: string, input: { planText: string; variant: string; current: string; at: string }): Promise<{ digest: string; runs: PlannedRun[] }> {
  requireTime(input.at);
  const { plan, problems } = readPlan(input.planText);
  if (plan === undefined) throw new ExperimentError(`the plan is not valid: ${problemsText(problems)}`);
  requireId(plan.id);
  const bytes: Record<string, Buffer> = { [PLAN_FILE]: Buffer.from(input.planText, 'utf8'), [VARIANT_FILE]: Buffer.from(input.variant, 'utf8'), [CURRENT_FILE]: Buffer.from(input.current, 'utf8') };
  if (bytes[VARIANT_FILE]!.length > STORE_LIMITS.text) throw new ExperimentError(`the variant is larger than ${STORE_LIMITS.text} bytes`);
  if (bytes[CURRENT_FILE]!.length > STORE_LIMITS.text) throw new ExperimentError(`the current text is larger than ${STORE_LIMITS.text} bytes`);

  const names = chain(plan.id);
  const exists = `the experiment ${quote(plan.id)} exists already: a frozen plan is never rewritten`;
  if (await checkChain(root, names)) throw new ExperimentError(exists);
  try {
    await mkdir(pathOf(root, names[2]!), { recursive: true });
  } catch (error) {
    throw new ExperimentError(`cannot make ${names[2]}: ${errorCode(error) ?? 'unknown error'}`);
  }
  // Looked at again, now that it is there: a link made between the two looks is found, and only the last directory is made by a call that fails when it exists.
  if (await checkChain(root, names.slice(0, 3))) {
    try {
      await mkdir(pathOf(root, names[3]!));
    } catch (error) {
      if (errorCode(error) === 'EEXIST') throw new ExperimentError(exists);
      throw new ExperimentError(`cannot make ${names[3]}: ${errorCode(error) ?? 'unknown error'}`);
    }
  }
  const dir = await experimentDirectory(root, plan.id);

  const hashes: Record<string, string> = {};
  for (const name of FROZEN_TEXTS) {
    await writeNew(dir, name, bytes[name]!, exists);
    hashes[name] = sha256(bytes[name]!);
  }
  const runs = plannedRuns(plan);
  const digest = digestOf(hashes);
  await writeNew(dir, FROZEN_FILE, `${JSON.stringify({ v: 1, id: plan.id, at: input.at, digest, files: hashes, runs }, null, 2)}\n`, exists);
  return { digest, runs };
}

/** An experiment as it was frozen. */
export interface FrozenExperiment {
  plan: ExperimentPlan;
  current: string;
  variant: string;
  runs: PlannedRun[];
  digest: string;
  /** When it was frozen. */
  at: string;
}

/** `frozen.json` as the values it holds, or an `ExperimentError`. */
function readFrozenFile(value: unknown, id: string): { at: string; digest: string; files: Record<string, string>; runs: unknown } {
  const bad = (what: string): ExperimentError => new ExperimentError(`${FROZEN_FILE} ${what}`);
  if (!isRaw(value) || own(value, 'v') !== 1) throw bad('is not what was written');
  if (own(value, 'id') !== id) throw bad('is of another experiment');
  const { digest, files, at, runs } = { digest: own(value, 'digest'), files: own(value, 'files'), at: own(value, 'at'), runs: own(value, 'runs') };
  if (typeof digest !== 'string' || !HASH_FORMAT.test(digest) || !isTime(at) || !isRaw(files) || !Array.isArray(runs)) throw bad('is not what was written');
  const hashes: Record<string, string> = {};
  for (const name of FROZEN_TEXTS) {
    const hash = own(files, name);
    if (typeof hash !== 'string' || !HASH_FORMAT.test(hash)) throw bad('is not what was written');
    hashes[name] = hash;
  }
  return { at, digest, files: hashes, runs };
}

/**
 * The experiment `id` as it was frozen. Refuses when a file is not there, is a link, or no longer has the hash that `frozen.json` has (a file changed by hand), when the digest or the planned runs of
 * `frozen.json` do not agree with the files, and when the plan in it is not one that `readPlan` accepts.
 */
export async function loadFrozen(root: string, id: string): Promise<FrozenExperiment> {
  const dir = await experimentDirectory(root, id);
  try {
    await lstat(join(dir, FROZEN_FILE));
  } catch (error) {
    if (isMissing(error)) throw new ExperimentError(`${FROZEN_FILE} is missing from the experiment ${quote(id)}: it was not finished, so it cannot be used`);
  }
  const stored = readFrozenFile(parseJson(await readRegularFile(join(dir, FROZEN_FILE), STORE_LIMITS.small, FROZEN_FILE), FROZEN_FILE), id);

  const texts: Record<string, string> = {};
  for (const name of FROZEN_TEXTS) {
    const bytes = await readRegularFile(join(dir, name), STORE_LIMITS.text, name);
    if (sha256(bytes) !== stored.files[name]) throw new ExperimentError(`${name} does not match the digest in ${FROZEN_FILE}: it was changed after the plan was frozen`);
    texts[name] = decodeUtf8(bytes, name);
  }
  if (digestOf(stored.files) !== stored.digest) throw new ExperimentError(`the digest in ${FROZEN_FILE} does not match its files`);
  const { plan, problems } = readPlan(texts[PLAN_FILE]!);
  if (plan === undefined) throw new ExperimentError(`${PLAN_FILE} is not a valid plan: ${problemsText(problems)}`);
  if (plan.id !== id) throw new ExperimentError(`${PLAN_FILE} is the plan of another experiment`);
  const runs = plannedRuns(plan);
  if (JSON.stringify(stored.runs) !== JSON.stringify(runs)) throw new ExperimentError(`the planned runs in ${FROZEN_FILE} are not those of the plan`);
  return { plan, current: texts[CURRENT_FILE]!, variant: texts[VARIANT_FILE]!, runs, digest: stored.digest, at: stored.at };
}

// --- the results of the runs ---------------------------------------------------------------------------

/** The result as it is stored, or an `ExperimentError` for what is wrong with it: only the three fields of a finding are kept. */
function cleanResult(result: unknown): RunResult {
  const bad = (what: string): ExperimentError => new ExperimentError(`the result is not valid: ${what}`);
  if (!isRaw(result)) throw bad('it must be an object');
  const tokens = own(result, 'tokens');
  if (typeof tokens !== 'number' || !Number.isSafeInteger(tokens) || tokens < 0) throw bad('tokens must be a whole number of at least 0');
  const findings = own(result, 'findings');
  if (!Array.isArray(findings)) throw bad('findings must be a list');
  if (findings.length > EXPERIMENT_LIMITS.findings) throw bad(`more than ${EXPERIMENT_LIMITS.findings} findings`);
  const clean: ReportedFinding[] = findings.map((finding: unknown, index) => {
    const problem = findingProblem(finding);
    if (problem !== undefined) throw bad(`finding ${index + 1}: ${problem}`);
    const read = finding as ReportedFinding;
    return { file: read.file, lines: [read.lines[0], read.lines[1]], text: read.text };
  });
  return { run: own(result, 'run') as string, tokens, findings: clean };
}

interface Entry {
  nonce: string;
  result: RunResult;
}

/**
 * The lines of the file of results that hold a valid result of a planned run, and how many lines did not. An empty line is none of the two. The text is decoded as it comes, with a replacement character for
 * a byte that is not UTF-8: a line cut in the middle of a character is torn, and is skipped like any other.
 */
function parseRuns(text: string, planned: ReadonlySet<string>): { entries: Entry[]; skipped: number } {
  const lines = text === '' ? [] : text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  const entries: Entry[] = [];
  let skipped = 0;
  for (const line of lines) {
    if (line.length > STORE_LIMITS.line) {
      skipped += 1;
      continue;
    }
    if (line.trim() === '') continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      skipped += 1;
      continue;
    }
    const nonce = isRaw(value) ? own(value, 'id') : undefined;
    const run = isRaw(value) ? own(value, 'run') : undefined;
    try {
      if (!isRaw(value) || own(value, 'v') !== 1 || typeof nonce !== 'string' || !NONCE_FORMAT.test(nonce) || typeof run !== 'string' || !planned.has(run)) throw new ExperimentError('not a result');
      entries.push({ nonce, result: cleanResult(value) });
    } catch {
      skipped += 1;
    }
  }
  return { entries, skipped };
}

/** The bytes of the file of results, or none when there is no file. */
async function runsBytes(dir: string): Promise<Buffer> {
  try {
    await lstat(join(dir, RUNS_FILE));
  } catch (error) {
    if (isMissing(error)) return Buffer.alloc(0);
  }
  return readRegularFile(join(dir, RUNS_FILE), STORE_LIMITS.runsFile, RUNS_FILE);
}

/** The first valid result of each run is the counted one; the later ones of that run are extra. In the order of the file. */
function splitEntries(entries: readonly Entry[]): { counted: Entry[]; extra: Entry[] } {
  const seen = new Set<string>();
  const counted: Entry[] = [];
  const extra: Entry[] = [];
  for (const entry of entries) {
    if (seen.has(entry.result.run)) {
      extra.push(entry);
    } else {
      seen.add(entry.result.run);
      counted.push(entry);
    }
  }
  return { counted, extra };
}

/**
 * Adds the result of a run to `runs.jsonl` of the experiment, as one line, with one write call on a file opened for append (so that two writers never get into each other's lines), and says whether it is
 * the counted result of its run: the first valid line of that run in the file, answered from a read after the append. A file that does not end with a line feed (an earlier write was cut short) gets
 * one first, so that the torn line stays alone, as in the ledger. The run must be a planned one, the result valid (`tokens` a whole number, at most 50 findings that pass `findingProblem`), the line at most
 * 1 MiB and the file at most 16 MiB. The experiment is loaded first, so that a changed file is refused. A line of a result larger than a page can be seen in pieces by a reader that is quick enough: `readRuns` is what counts.
 */
export async function appendRun(root: string, id: string, result: RunResult, at: string): Promise<{ counted: boolean }> {
  requireId(id);
  requireTime(at);
  const frozen = await loadFrozen(root, id);
  const run = isRaw(result) ? own(result, 'run') : undefined;
  if (typeof run !== 'string' || !frozen.runs.some(planned => planned.id === run)) throw new ExperimentError(`the run ${quote(run)} is not a run of the experiment ${quote(id)}`);
  const clean = cleanResult(result);
  const nonce = randomBytes(8).toString('hex');
  const line = `${JSON.stringify({ v: 1, id: nonce, at, run: clean.run, tokens: clean.tokens, findings: clean.findings })}\n`;
  if (Buffer.byteLength(line) > STORE_LIMITS.line) throw new ExperimentError(`the result is larger than ${STORE_LIMITS.line} bytes`);

  const dir = await experimentDirectory(root, id);
  const before = await runsBytes(dir);
  const data = `${before.length > 0 && before.at(-1) !== 0x0a ? '\n' : ''}${line}`;
  let handle;
  try {
    handle = await open(join(dir, RUNS_FILE), constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | NO_FOLLOW, 0o644);
  } catch (error) {
    throw new ExperimentError(errorCode(error) === 'ELOOP' ? `${RUNS_FILE} is not a regular file` : `cannot append to ${RUNS_FILE}: ${errorCode(error) ?? 'unknown error'}`);
  }
  try {
    const { bytesWritten } = await handle.write(data);
    if (bytesWritten !== Buffer.byteLength(data)) throw new ExperimentError(`cannot write all of the result to ${RUNS_FILE}: the write stopped after ${bytesWritten} of ${Buffer.byteLength(data)} bytes`);
  } catch (error) {
    throw error instanceof ExperimentError ? error : new ExperimentError(`cannot append to ${RUNS_FILE}: ${errorCode(error) ?? 'unknown error'}`);
  } finally {
    await handle.close();
  }

  const after = parseRuns((await runsBytes(dir)).toString('utf8'), new Set(frozen.runs.map(planned => planned.id)));
  const first = after.entries.find(entry => entry.result.run === clean.run);
  return { counted: first?.nonce === nonce };
}

/**
 * The results of the experiment: for each planned run the first valid line is the counted result and any later one is extra, each list in the order of the file; and how many lines were skipped (torn,
 * not JSON, not a valid result, or of a run that is not planned). An empty line is passed over. No file is no results.
 */
export async function readRuns(root: string, id: string): Promise<{ counted: RunResult[]; extra: RunResult[]; skipped: number }> {
  const { counted, extra, skipped } = await readRunsWithDigest(root, id);
  return { counted, extra, skipped };
}

/** `readRuns`, with the SHA-256 of the bytes of the file that the results were read from. `frozen.json` covers no result, so this is what pins them. */
export async function readRunsWithDigest(root: string, id: string): Promise<{ counted: RunResult[]; extra: RunResult[]; skipped: number; digest: string }> {
  const frozen = await loadFrozen(root, id);
  const dir = await experimentDirectory(root, id);
  const bytes = await runsBytes(dir);
  const { entries, skipped } = parseRuns(bytes.toString('utf8'), new Set(frozen.runs.map(planned => planned.id)));
  const { counted, extra } = splitEntries(entries);
  return { counted: counted.map(entry => entry.result), extra: extra.map(entry => entry.result), skipped, digest: sha256(bytes) };
}

// --- the answers and the decision ----------------------------------------------------------------------

/** The answers of `value` as they are kept (the three fields), or the problem with them. One line, with no text of the answers in it. */
export function readAnswerList(value: unknown): { answers: Answer[] } | { problem: string } {
  if (!Array.isArray(value)) return { problem: 'the answers must be a list' };
  if (value.length > STORE_LIMITS.answers) return { problem: `the answers must have at most ${STORE_LIMITS.answers} entries` };
  const answers: Answer[] = [];
  const seen = new Set<string>();
  for (const [index, entry] of value.entries()) {
    const label = `answer ${index + 1}`;
    if (!isRaw(entry)) return { problem: `${label} must be an object` };
    const pair = own(entry, 'pair');
    if (typeof pair !== 'string' || !PAIR_FORMAT.test(pair)) return { problem: `${label}: pair must be the id of a pair` };
    if (seen.has(pair)) return { problem: `${label}: pair ${pair} is answered already` };
    const same = own(entry, 'same');
    if (same !== true && same !== false) return { problem: `${label}: same must be true or false` };
    const reason = own(entry, 'reason');
    if (typeof reason !== 'string' || reason === '' || oneLine(reason, LIMITS.reason) !== reason) return { problem: `${label}: reason must be one line of at most ${LIMITS.reason} characters` };
    seen.add(pair);
    answers.push({ pair, same, reason });
  }
  return { answers };
}

/** What is said when the answers of the experiment `id` are stored already. */
export const answersStoredMessage = (id: string): string => `the answers of the experiment ${quote(id)} are stored already: they are stored once`;

/** Stores the answers of the judge as `judge.json`, once: the file is made with the exclusive-create flag, and a second call is refused. Gives the SHA-256 of the file that was written. */
export async function saveAnswers(root: string, id: string, answers: readonly Answer[]): Promise<string> {
  const dir = await experimentDirectory(root, id);
  const read = readAnswerList(answers);
  if ('problem' in read) throw new ExperimentError(read.problem);
  const text = `${JSON.stringify({ v: 1, answers: read.answers }, null, 2)}\n`;
  await writeNew(dir, JUDGE_FILE, text, answersStoredMessage(id));
  return sha256(text);
}

/** The answers that were stored, or `undefined` when there are none yet. A file that is not what `saveAnswers` writes is an `ExperimentError`. */
export async function readAnswers(root: string, id: string): Promise<Answer[] | undefined> {
  return (await readAnswersWithDigest(root, id))?.answers;
}

/** `readAnswers`, with the SHA-256 of the bytes of `judge.json` that the answers were read from. */
export async function readAnswersWithDigest(root: string, id: string): Promise<{ answers: Answer[]; digest: string } | undefined> {
  const dir = await experimentDirectory(root, id);
  try {
    await lstat(join(dir, JUDGE_FILE));
  } catch (error) {
    if (isMissing(error)) return undefined;
  }
  const bytes = await readRegularFile(join(dir, JUDGE_FILE), STORE_LIMITS.small, JUDGE_FILE);
  const value = parseJson(bytes, JUDGE_FILE);
  const read = isRaw(value) && own(value, 'v') === 1 ? readAnswerList(own(value, 'answers')) : { problem: 'is not what was written' };
  if ('problem' in read) throw new ExperimentError(`${JUDGE_FILE} is not valid: ${read.problem}`);
  return { answers: read.answers, digest: sha256(bytes) };
}

/**
 * Stores `text` as `decision.json`, made with the exclusive-create flag: `stored`. When the file is there already, the same bytes are fine (`same`) and different bytes are an `ExperimentError`: a stored
 * decision is not replaced.
 */
export async function saveDecision(root: string, id: string, text: string): Promise<'stored' | 'same'> {
  const dir = await experimentDirectory(root, id);
  const differs = `the stored decision of the experiment ${quote(id)} differs from this one: it is not replaced`;
  try {
    await writeNew(dir, DECISION_FILE, text, differs);
    return 'stored';
  } catch (error) {
    if (!(error instanceof ExperimentError) || error.message !== differs) throw error;
  }
  const stored = await readRegularFile(join(dir, DECISION_FILE), STORE_LIMITS.small, DECISION_FILE);
  if (!stored.equals(Buffer.from(text, 'utf8'))) throw new ExperimentError(differs);
  return 'same';
}
