import { mkdir, open, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { cachePath } from '../hooks/localLog.js';
import { dropRepeats, ledgerEvents, LedgerError, mergeRecords, readRecord, type LedgerRecord } from '../core/ledger.js';

/** The ledger: one record per line, in the cache directory of the main checkout, shared by all its worktrees. It is only ever appended to. */
export const LEDGER_FILE = 'ledger.jsonl';

/**
 * The longest line that is read, in characters. A record is under 15 000 characters even at its limits (a finding with 20 paths of 300
 * characters, each one escaped), so a longer line is none and is skipped unread, however much the file holds.
 */
const MAX_LINE = 65_536;

/**
 * What the ledger holds: its records, each event once; the lines that could not be read; how many events were there more than once; and
 * `aliases`, from the id of every review and finding that was dropped as a copy to the id of the kept record that stands for it.
 */
export interface LedgerRead {
  records: LedgerRecord[];
  skipped: { line: number; problem: string }[];
  repeats: number;
  aliases: ReadonlyMap<string, string>;
}

/** What a failed file operation says: what was done to which path and the error code, never the content of the file. */
function failure(what: string, path: string, error: unknown): LedgerError {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return new LedgerError(`cannot ${what} ${path}: ${typeof code === 'string' ? code : 'unknown error'}`);
}

/** The text of the ledger, or `undefined` when there is none. Any other trouble (a directory, no permission) is a `LedgerError` that names the path. */
async function loadText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw failure('read the ledger', path, error);
  }
}

/**
 * The ledger a text holds. A line that is no record is skipped and reported with its number, and never throws. A line of nothing but white space holds
 * no record and is no problem: it is passed over without a report (see `appendRecords` for how one comes to be there), and the lines after it keep their numbers.
 */
function parseLedger(text: string | undefined): LedgerRead {
  const lines = text === undefined || text === '' ? [] : text.split('\n');
  // A text that ends with a line feed ends with an empty piece, which is no line.
  if (lines.at(-1) === '') lines.pop();
  const read: LedgerRecord[] = [];
  const skipped: LedgerRead['skipped'] = [];
  lines.forEach((line, index) => {
    const skip = (problem: string): void => void skipped.push({ line: index + 1, problem });
    if (line.length > MAX_LINE) return skip(`the line is longer than ${MAX_LINE} characters`);
    if (line.trim() === '') return;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      // The message of the parser quotes the text, which is not ours to print.
      return skip('the line is not JSON');
    }
    const result = readRecord(value);
    if ('problem' in result) return skip(result.problem);
    read.push(result.record);
  });
  return { ...dropRepeats(mergeRecords(read)), skipped };
}

/**
 * The records of the ledger of the repository at `root`, oldest first, each event once, with the lines that could not be read and how many
 * events were there more than once (`repeats`). No file is no records. Rejects with a `LedgerError` that names the path when the file cannot be read.
 */
export async function readLedger(root: string): Promise<LedgerRead> {
  return parseLedger(await loadText(cachePath(root, LEDGER_FILE)));
}

/**
 * Adds `records` to the ledger of the repository at `root`. A record whose event the ledger has already, and every record that is there
 * twice in `records`, is not written and comes back in `repeated` (the ones that are there twice first); a review that is repeated takes its findings with it.
 * What is left is written as one string of lines with one write call on a file opened for append, so that two writers never get into each other's lines
 * and a batch is not torn apart by another. A file that does not end with a line feed (an earlier write was cut short) gets one first, so that the torn line stays
 * alone on its line, and the reader skips it. That is decided from a read that takes no lock, and a write of another process that is in flight can show
 * its tail without a line feed (a buffered write that crosses a page boundary becomes visible in pieces): the line feed is then written after that process
 * has finished its line, and the file has an empty line between the two batches. No record is lost and none is torn; the reader passes over empty lines.
 * Rejects with a `LedgerError` that names the path when the file cannot be read or written; nothing is then written.
 */
export async function appendRecords(root: string, records: readonly LedgerRecord[]): Promise<{ written: LedgerRecord[]; repeated: LedgerRecord[] }> {
  const path = cachePath(root, LEDGER_FILE);
  try {
    await mkdir(dirname(path), { recursive: true });
  } catch (error) {
    throw failure('create', dirname(path), error);
  }
  const text = await loadText(path);
  const ledger = parseLedger(text);

  // An id names one record: the first one in the ledger or in `records` is the one, any other is a copy of it.
  const ids = new Set(ledger.records.map(record => record.id));
  const copies: LedgerRecord[] = [];
  const fresh: LedgerRecord[] = [];
  for (const record of records) {
    if (ids.has(record.id)) {
      copies.push(record);
    } else {
      ids.add(record.id);
      fresh.push(record);
    }
  }

  const known = new Set(ledgerEvents(ledger.records).map(event => event.key));
  const written: LedgerRecord[] = [];
  const repeated = [...copies];
  for (const event of ledgerEvents(fresh)) {
    if (known.has(event.key)) {
      repeated.push(...event.records);
    } else {
      known.add(event.key);
      written.push(...event.records);
    }
  }
  if (written.length === 0) return { written, repeated };

  // The ledger ends in the middle of a line when a write was cut short: the new records must not join onto it.
  const data = `${text !== undefined && text !== '' && !text.endsWith('\n') ? '\n' : ''}${written.map(record => `${JSON.stringify(record)}\n`).join('')}`;
  try {
    const handle = await open(path, 'a');
    try {
      const { bytesWritten } = await handle.write(data);
      if (bytesWritten !== Buffer.byteLength(data)) throw new LedgerError(`cannot write all of the records to ${path}: the write stopped after ${bytesWritten} of ${Buffer.byteLength(data)} bytes`);
    } finally {
      await handle.close();
    }
  } catch (error) {
    throw error instanceof LedgerError ? error : failure('append to', path, error);
  }
  return { written, repeated };
}
