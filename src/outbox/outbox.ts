import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { GhError } from '../github/gh.js';
import {
  appendJsonLine,
  cachePath,
  GAPS_FILE,
  isLoggedGap,
  OUTBOX_FILE,
  readJsonLines,
} from '../hooks/localLog.js';

/**
 * The outbox: task commands that could not reach GitHub, kept as command lines (`argv`), not as
 * tracker writes. `sdlc sync` re-runs them when GitHub is reachable again, so each runs against the
 * state of that moment and a stale state is never written back. The files live in the cache of the
 * MAIN checkout (`.sdlc/cache/`), so removing a worktree never loses a queued command.
 */
export { OUTBOX_FILE };

/** Where `sdlc sync` moves a queued command that failed for good (and a line it cannot read). */
export const OUTBOX_FAILED_FILE = 'outbox-failed.jsonl';
/**
 * Where `sdlc sync` keeps the gap lines it has taken from `gaps.jsonl` (renamed, so the hooks, which
 * append to a fresh `gaps.jsonl`, never write into a file sync is rewriting). One left behind by a
 * sync that died is processed first by the next one.
 */
export const GAPS_SYNCING_FILE = 'gaps.jsonl.syncing';
/** The lock of a running `sdlc sync`, relative to the repository root. */
export const SYNC_LOCK = '.sdlc/cache/sync.lock';
/** `EX_TEMPFAIL`: a queueable command that failed because GitHub is unreachable and was not queued. */
export const EXIT_TEMPFAIL = 75;
/** Set to `1` to keep a command from queueing itself: `sdlc sync` replays commands with it. */
export const NO_QUEUE_ENV = 'SDLC_NO_QUEUE';

/** One queued command line, as `sdlc` was run (minus `node` and the program). */
export interface OutboxEntry {
  id: string;
  at: string;
  argv: string[];
}

/**
 * The commands that may be queued, and so replayed, as the words that name them. Each re-applies its
 * event to the state it finds, so running it later is safe. `task new` is not here (a replay would
 * create a second issue), nor is `deploy record` (a replay would run its `--verify` command later),
 * nor are the commands that only read or change settings.
 */
export const QUEUEABLE_COMMANDS: readonly (readonly string[])[] = [
  ['stage', 'start'],
  ['stage', 'publish'],
  ['evidence', 'add'],
  ['review', 'handoff'],
  ['approve'],
  ['task', 'checkpoint'],
];

/** Whether the command that runs, named as `stage publish`, may be queued. */
export const isQueueableCommandPath = (path: string): boolean =>
  QUEUEABLE_COMMANDS.some(words => words.join(' ') === path);

/**
 * Options that never belong in a queued command line: another config, a shell command to run, output
 * and dry-run modes, and `--from-prompt`, whose prompt text is on stdin (a replay has none) and which
 * is only good while that prompt is the owner's latest: a replay later must not approve from it.
 */
const REFUSED_OPTIONS: readonly string[] = ['--config', '--verify', '--json', '--dry-run', '--from-prompt'];

/**
 * Options a queueable command refuses, as the words that name the command: `evidence add --pr` binds
 * the evidence to the head commit the PR has when the command runs, and a replay later would bind
 * whatever head it has then, so that run is never queued (the same command without `--pr` still is).
 */
const REFUSED_OPTIONS_BY_COMMAND: ReadonlyMap<string, readonly string[]> = new Map([['evidence add', ['--pr']]]);

/**
 * Whether `argv` is a command line `sdlc sync` may run: it starts with the words of a queueable
 * command (no global option before them) and holds none of `--config`, `--verify`, `--json`,
 * `--dry-run` and `--from-prompt`, nor an option that command refuses (`evidence add --pr`), in
 * either `--x v` or `--x=v` form. Sync checks every line with this before it runs it, so a line
 * written by hand cannot make it run anything else.
 */
export function isQueueableArgv(argv: readonly string[]): boolean {
  const command = QUEUEABLE_COMMANDS.find(words => words.every((word, index) => argv[index] === word));
  if (command === undefined) return false;
  const refused = [...REFUSED_OPTIONS, ...(REFUSED_OPTIONS_BY_COMMAND.get(command.join(' ')) ?? [])];
  return !argv.some(arg => refused.some(option => arg === option || arg.startsWith(`${option}=`)));
}

/** `argv` with the value of `--file` (both forms) as an absolute path, since sync runs from another directory. */
function withAbsoluteFiles(argv: readonly string[], cwd: string): string[] {
  const result: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] as string;
    if (arg.startsWith('--file=')) {
      result.push(`--file=${resolve(cwd, arg.slice('--file='.length))}`);
      continue;
    }
    result.push(arg);
    const value = argv[index + 1];
    if (arg === '--file' && value !== undefined) {
      result.push(resolve(cwd, value));
      index += 1;
    }
  }
  return result;
}

/**
 * The command line to queue for what the user ran (`argv`, what follows `sdlc`): `--json` taken out
 * (a replay's output is not shown, and its failures should name their reason on stderr) and `--file`
 * made absolute. `undefined` when the run must not be queued: it is no queueable command line (it
 * has `--config`, `--dry-run` or `--verify`, say), which sync would refuse to run.
 */
export function queueArgvOf(argv: readonly string[], cwd: string): string[] | undefined {
  const stored = withAbsoluteFiles(
    argv.filter(arg => arg !== '--json'),
    cwd,
  );
  return isQueueableArgv(stored) ? stored : undefined;
}

const TRANSPORT_FAILURE =
  /could not resolve host|connection (refused|reset)|timed? ?out|ETIMEDOUT|ECONNRESET|EAI_AGAIN|rate limit|HTTP (502|503|504)/i;

/** `error` and what it was caused by, outermost first (bounded, in case a cause loops). */
export function* errorChain(error: unknown): Generator<unknown> {
  let current = error;
  for (let depth = 0; depth < 6; depth += 1) {
    yield current;
    if (!(current instanceof Error) || current.cause === undefined) return;
    current = current.cause;
  }
}

/**
 * Whether `error` is a `gh` call that failed because GitHub could not be reached or answered
 * "try again later": no network, a timeout, a rate limit, a gateway error. A command that failed
 * this way may succeed later, which is what the outbox is for. The `gh` failure may sit behind the
 * error of a tracker step (`CommandError.cause`).
 */
export function isTransportError(error: unknown): boolean {
  for (const link of errorChain(error)) {
    if (link instanceof GhError && TRANSPORT_FAILURE.test(link.stderr)) return true;
  }
  return false;
}

/** Whether `value` is an outbox line `sdlc sync` can replay: an id, a time and a command line. */
export function isOutboxEntry(value: unknown): value is OutboxEntry {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.id === 'string' &&
    typeof entry.at === 'string' &&
    Array.isArray(entry.argv) &&
    entry.argv.length > 0 &&
    entry.argv.every(arg => typeof arg === 'string')
  );
}

/** Queues `argv` for `sdlc sync` in the cache of the repository at `root`. */
export async function enqueue(root: string, argv: string[], at: string): Promise<OutboxEntry> {
  const entry: OutboxEntry = { id: randomUUID(), at, argv: [...argv] };
  await appendJsonLine(root, OUTBOX_FILE, entry);
  return entry;
}

/** The queued commands, oldest first. A line that is not an entry is skipped. */
export async function readOutbox(root: string): Promise<OutboxEntry[]> {
  return (await readJsonLines<unknown>(root, OUTBOX_FILE)).filter(isOutboxEntry);
}

/**
 * What waits for `sdlc sync`: queued commands and recorded gaps (those a running or dead sync has
 * taken into `gaps.jsonl.syncing` included). Only well-formed lines count, the ones sync would act
 * on; a file that cannot be read counts as empty.
 */
export async function queuedCounts(root: string): Promise<{ outbox: number; gaps: number }> {
  const count = async (file: string, wellFormed: (value: unknown) => boolean): Promise<number> => {
    try {
      return (await readJsonLines<unknown>(root, file)).filter(wellFormed).length;
    } catch {
      return 0;
    }
  };
  return {
    outbox: await count(OUTBOX_FILE, isOutboxEntry),
    gaps: (await count(GAPS_FILE, isLoggedGap)) + (await count(GAPS_SYNCING_FILE, isLoggedGap)),
  };
}

const isMissing = (error: unknown): boolean => {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
};

/** The non-blank lines of a cache file as written, oldest first; a missing file is empty. */
export async function readRawLines(root: string, file: string): Promise<string[]> {
  try {
    return (await readFile(cachePath(root, file), 'utf8')).split('\n').filter(line => line.trim() !== '');
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
}

/** Appends `lines` (as `readRawLines` gave them) to a cache file, creating it and its directory when needed. */
export async function appendRawLines(root: string, file: string, lines: readonly string[]): Promise<void> {
  if (lines.length === 0) return;
  const path = cachePath(root, file);
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, lines.map(line => `${line}\n`).join(''));
}

/**
 * Takes `lines` (as `readRawLines` gave them) out of a cache file: one line for each one given.
 * The file is read again first, so a line appended since is kept; it is written aside and renamed,
 * so a reader never sees half of it. A missing file stays missing; one left with no line is empty.
 *
 * Not safe against an append between its read and its rename (that line is lost), so it is for files
 * only one process writes to at a time: the outbox, which only the queueing command (an append) and
 * the one running `sdlc sync` (under its lock) touch, and `gaps.jsonl.syncing`. `gaps.jsonl`, which
 * the hooks append to at any moment, is never rewritten: sync renames it away first.
 */
export async function removeLines(root: string, file: string, lines: readonly string[]): Promise<void> {
  const path = cachePath(root, file);
  const owed = new Map<string, number>();
  for (const line of lines) owed.set(line, (owed.get(line) ?? 0) + 1);

  let current: string[];
  try {
    current = (await readFile(path, 'utf8')).split('\n').filter(line => line.trim() !== '');
  } catch (error) {
    if (isMissing(error)) return;
    throw error;
  }
  const kept = current.filter(line => {
    const due = owed.get(line) ?? 0;
    if (due === 0) return true;
    owed.set(line, due - 1);
    return false;
  });

  const temporary = `${path}.${process.pid}.tmp`;
  await mkdir(dirname(path), { recursive: true });
  await writeFile(temporary, kept.map(line => `${line}\n`).join(''));
  await rename(temporary, path);
}
