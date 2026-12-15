import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildOrigin, buildResolution, buildReview, buildRuling, LedgerError, mergeRecords, type LedgerRecord } from '../../src/core/ledger.js';
import { appendRecords, LEDGER_FILE, readLedger } from '../../src/experience/ledgerStore.js';
import { cachePath } from '../../src/hooks/localLog.js';

// A test can make the next `open` hand out a handle whose `write` stops short, as a write does when the disk is full:
// it writes the first `STOPS_AT` bytes, which is inside the first line of a batch, and says so in its count.
const disk = vi.hoisted(() => ({ full: false, STOPS_AT: 100 }));
vi.mock('node:fs/promises', async importOriginal => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...real,
    open: async (...args: Parameters<typeof real.open>) => {
      const handle = await real.open(...args);
      if (!disk.full) return handle;
      return new Proxy(handle, {
        get(target, property) {
          if (property === 'write') return (data: string) => target.write(Buffer.from(data).subarray(0, disk.STOPS_AT));
          const value: unknown = Reflect.get(target, property);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    },
  };
});

const run = promisify(execFile);
const repository = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** A directory that stands for the main checkout; the repository's own `.sdlc/cache/` is never touched. */
let root: string;
let file: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'sdlc-ledger-'));
  file = cachePath(root, LEDGER_FILE);
  disk.full = false;
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const head = 'a'.repeat(40);
/** The `n`-th second of a day: records of different `n` have different times. */
const at = (n: number): string => new Date(Date.UTC(2026, 11, 14, 10, 0, 0) + n * 1000).toISOString();
const reviewInput = (n: number, extra: Record<string, unknown> = {}): Parameters<typeof buildReview>[0] => ({
  issue: 7,
  at: at(n),
  head,
  kind: 'task',
  step: `s${n}`,
  verdict: 'changes',
  findings: [
    { severity: 'important', title: `Lost update ${n}`, paths: ['src/a.ts'], category: 'concurrency' },
    { severity: 'minor', title: `Typo ${n}`, paths: ['src/b.ts'] },
  ],
  ...extra,
});
/** A review of the `n`-th kind and its two findings: one batch. */
function batch(n: number, extra: Record<string, unknown> = {}): LedgerRecord[] {
  const { review, findings } = buildReview(reviewInput(n, extra));
  return [review, ...findings];
}

const writeLedger = (text: string): void => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
};
const fileText = (): string => readFileSync(file, 'utf8');
const fileLines = (): string[] => fileText().split('\n').slice(0, -1);
/** The lines of the file that hold something: a writer that raced another can leave an empty line between two batches, which holds no record. */
const recordLines = (): string[] => fileLines().filter(line => line !== '');
const asLines = (records: readonly LedgerRecord[]): string => records.map(record => `${JSON.stringify(record)}\n`).join('');
const isJson = (text: string): boolean => {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
};
const ofType = <T extends LedgerRecord['type']>(records: readonly LedgerRecord[], type: T): Extract<LedgerRecord, { type: T }>[] =>
  records.filter((record): record is Extract<LedgerRecord, { type: T }> => record.type === type);
/** What a promise rejects with; the test fails when it does not. */
const rejection = (promise: Promise<unknown>): Promise<Error> =>
  promise.then(
    () => {
      throw new Error('expected a rejection');
    },
    (error: unknown) => error as Error,
  );

describe('LEDGER_FILE', () => {
  it('is ledger.jsonl, in the cache directory of the repository', () => {
    expect(LEDGER_FILE).toBe('ledger.jsonl');
    expect(file).toBe(join(root, '.sdlc', 'cache', 'ledger.jsonl'));
  });
});

describe('readLedger', () => {
  it('gives empty lists for a ledger that is not there, and does not create it', async () => {
    expect(await readLedger(root)).toEqual({ records: [], skipped: [], repeats: 0, aliases: new Map() });
    expect(existsSync(join(root, '.sdlc'))).toBe(false);
  });

  it('gives empty lists for an empty file', async () => {
    writeLedger('');
    expect(await readLedger(root)).toEqual({ records: [], skipped: [], repeats: 0, aliases: new Map() });
  });

  it('reads the records of the file, in time order whatever the order of the lines', async () => {
    const [later, earlier] = [batch(5), batch(1)];
    writeLedger(asLines([...later, ...earlier]));
    const { records, skipped, repeats } = await readLedger(root);
    expect(skipped).toEqual([]);
    expect(repeats).toBe(0);
    expect(ofType(records, 'review').map(review => review.step)).toEqual(['s1', 's5']);
    expect(records).toHaveLength(6);
  });

  it('reads the last line when it has no line feed and is a whole record', async () => {
    const [review] = batch(1);
    writeLedger(JSON.stringify(review));
    expect(await readLedger(root)).toEqual({ records: [review], skipped: [], repeats: 0, aliases: new Map() });
  });

  it('returns one review and its findings once for two copies of one event written with different times, and says so', async () => {
    const [first, second] = [batch(1), batch(1, { at: at(90) })];
    expect(first[0]!.id).not.toBe(second[0]!.id);
    writeLedger(asLines([...first, ...second]));
    const { records, skipped, repeats } = await readLedger(root);
    expect(skipped).toEqual([]);
    expect(repeats).toBe(1);
    expect(records).toHaveLength(3);
    expect(ofType(records, 'review').map(review => review.id)).toEqual([first[0]!.id]);
    expect(ofType(records, 'finding').map(found => found.review)).toEqual([first[0]!.id, first[0]!.id]);
  });

  it('takes the earlier copy of an event whichever comes first in the file', async () => {
    const [first, second] = [batch(1), batch(1, { at: at(90) })];
    writeLedger(asLines([...second, ...first]));
    const { records, repeats } = await readLedger(root);
    expect(repeats).toBe(1);
    expect(ofType(records, 'review').map(review => review.id)).toEqual([first[0]!.id]);
  });

  it('re-points a resolution that was written for the later copy of a finding', async () => {
    const [first, second] = [batch(1), batch(1, { at: at(90) })];
    const resolution = buildResolution({ issue: 7, at: at(120), finding: second[1]!.id, status: 'fixed' });
    writeLedger(asLines([...first, ...second, resolution]));
    const { records } = await readLedger(root);
    expect(ofType(records, 'resolution')).toEqual([{ ...resolution, finding: first[1]!.id }]);
  });

  it('keeps reviews of different head commits and a rebuilt copy of a live review as events of their own', async () => {
    const records = [...batch(1), ...batch(1, { at: at(90), head: 'b'.repeat(40) }), ...batch(1, { at: at(91), source: 'backfill' })];
    writeLedger(asLines(records));
    const ledger = await readLedger(root);
    expect(ledger.repeats).toBe(0);
    expect(ofType(ledger.records, 'review')).toHaveLength(3);
  });

  it('reads a record that is there twice, with the same id, once', async () => {
    const records = batch(1);
    writeLedger(asLines([...records, ...records]));
    const ledger = await readLedger(root);
    expect(ledger.records).toHaveLength(3);
    expect(ledger.skipped).toEqual([]);
  });

  it('skips a line of valid JSON that is no record and a line of 2 MB, says which and reads the rest, and passes over the empty lines in between', async () => {
    const [first, second] = [batch(1), batch(2)];
    const lines = [
      ...first.map(record => JSON.stringify(record)),
      JSON.stringify({ hello: 'world' }),
      '',
      'x'.repeat(2 * 1024 * 1024),
      JSON.stringify('y'.repeat(2 * 1024 * 1024)),
      '[1,2,3]',
      'null',
      '   ',
      ...second.map(record => JSON.stringify(record)),
    ];
    writeLedger(`${lines.join('\n')}\n`);
    const { records, skipped } = await readLedger(root);
    expect(records).toEqual(mergeRecords([...first, ...second]));
    expect(skipped).toEqual([
      { line: 4, problem: 'v must be 1' },
      { line: 6, problem: expect.stringMatching(/^the line is longer than \d+ characters$/) },
      { line: 7, problem: expect.stringMatching(/^the line is longer than \d+ characters$/) },
      { line: 8, problem: 'a record must be an object' },
      { line: 9, problem: 'a record must be an object' },
    ]);
  });

  it('skips a line that is no JSON, a record of another version, and a record with a field it refuses, naming the field and no content', async () => {
    const [review] = batch(1);
    const lines = [
      '{"v":1,"id":"rev-',
      'not json at all {',
      JSON.stringify({ ...review, v: 2 }),
      JSON.stringify({ ...review, id: 'rev-badtitle', kind: 'final', step: undefined, verdict: 'pass', head: 'not a sha' }),
      JSON.stringify({ ...batch(2)[1], title: 'two\nlines' }),
      JSON.stringify(review),
    ];
    writeLedger(`${lines.join('\n')}\n`);
    const { records, skipped } = await readLedger(root);
    expect(records).toEqual([review]);
    expect(skipped).toEqual([
      { line: 1, problem: 'the line is not JSON' },
      { line: 2, problem: 'the line is not JSON' },
      { line: 3, problem: 'v must be 1' },
      { line: 4, problem: expect.stringMatching(/^head /) },
      { line: 5, problem: expect.stringMatching(/^title /) },
    ]);
    expect(skipped.every(entry => entry.problem.length < 200 && !/[\r\n]/.test(entry.problem))).toBe(true);
  });

  it('numbers the lines of the file, counting the empty ones it passed over', async () => {
    const [review] = batch(1);
    writeLedger(`\n\n${JSON.stringify(review)}\n{\n`);
    expect((await readLedger(root)).skipped).toEqual([{ line: 4, problem: 'the line is not JSON' }]);
  });

  describe('an empty line', () => {
    // What two writers leave when the second one sees the tail of the first one's write in flight, takes it for a torn line and starts with a line feed.
    it('between two batches holds no record and is no problem: everything is read, nothing is skipped', async () => {
      const [first, second] = [batch(1), batch(2)];
      writeLedger(`${asLines(first)}\n${asLines(second)}`);
      const ledger = await readLedger(root);
      expect(ledger.records).toEqual(mergeRecords([...first, ...second]));
      expect(ledger.skipped).toEqual([]);
      expect(ledger.repeats).toBe(0);
    });

    it('is also a line of nothing but white space, at the start, in the middle and at the end', async () => {
      const [first, second] = [batch(1), batch(2)];
      writeLedger(`  \n${asLines(first)}\t\n\r\n${asLines(second)}\n \n`);
      const ledger = await readLedger(root);
      expect(ledger.records).toEqual(mergeRecords([...first, ...second]));
      expect(ledger.skipped).toEqual([]);
    });

    it('does not hide a line that has something else, and the lines after empty ones keep their numbers', async () => {
      const [first, second] = [batch(1), batch(2)];
      writeLedger(`${asLines(first)}\n\n{"v":1,"id":"rev-\n \n${asLines(second)}x\n`);
      const ledger = await readLedger(root);
      expect(ledger.records).toEqual(mergeRecords([...first, ...second]));
      expect(ledger.skipped).toEqual([
        { line: 6, problem: 'the line is not JSON' },
        { line: 11, problem: 'the line is not JSON' },
      ]);
    });

    it('does not make the next append add another line feed: the file ends with one', async () => {
      const [first, second, third] = [batch(1), batch(2), batch(3)];
      const raced = `${asLines(first)}\n${asLines(second)}`;
      writeLedger(raced);
      expect(await appendRecords(root, third)).toEqual({ written: third, repeated: [] });
      expect(fileText()).toBe(`${raced}${asLines(third)}`);
      const ledger = await readLedger(root);
      expect(ledger.records).toEqual(mergeRecords([...first, ...second, ...third]));
      expect(ledger.skipped).toEqual([]);
    });

    it('does not make a record that is there already be written again', async () => {
      const [first, second] = [batch(1), batch(2)];
      writeLedger(`${asLines(first)}\n${asLines(second)}`);
      const before = fileText();
      expect(await appendRecords(root, first)).toEqual({ written: [], repeated: first });
      expect(fileText()).toBe(before);
    });
  });

  it('does not let a __proto__ key of a line into a record', async () => {
    const [review] = batch(1);
    writeLedger(`${JSON.stringify(review).slice(0, -1)},"__proto__":{"polluted":true}}\n`);
    const { records } = await readLedger(root);
    expect(records).toHaveLength(1);
    expect(records[0]).not.toHaveProperty('polluted');
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('rejects with a LedgerError that names the path when the ledger is a directory', async () => {
    mkdirSync(file, { recursive: true });
    const error = await rejection(readLedger(root));
    expect(error).toBeInstanceOf(LedgerError);
    expect(error.message).toContain(file);
    expect(error.message).toContain('EISDIR');
  });

  it('rejects with a LedgerError that names the path when the cache directory is a file', async () => {
    mkdirSync(join(root, '.sdlc'));
    writeFileSync(join(root, '.sdlc', 'cache'), 'not a directory');
    const error = await rejection(readLedger(root));
    expect(error).toBeInstanceOf(LedgerError);
    expect(error.message).toContain(file);
  });
});

describe('appendRecords', () => {
  it('creates the directory and the file, writes one line per record and ends the file with a line feed', async () => {
    const records = batch(1);
    expect(await appendRecords(root, records)).toEqual({ written: records, repeated: [] });
    expect(fileText()).toBe(asLines(records));
    expect(fileText().endsWith('\n')).toBe(true);
    expect(fileLines().map(line => JSON.parse(line) as unknown)).toEqual(records);
  });

  it('creates the directory and writes nothing for no records', async () => {
    expect(await appendRecords(root, [])).toEqual({ written: [], repeated: [] });
    expect(existsSync(dirname(file))).toBe(true);
    expect(existsSync(file)).toBe(false);
  });

  it('returns the records in time order when they are read, and keeps the file in the order they were appended', async () => {
    const [later, earlier] = [batch(30), batch(10)];
    await appendRecords(root, later);
    await appendRecords(root, earlier);
    expect(fileText()).toBe(asLines([...later, ...earlier]));
    const { records, skipped } = await readLedger(root);
    expect(skipped).toEqual([]);
    expect(ofType(records, 'review').map(review => review.step)).toEqual(['s10', 's30']);
    expect(records).toHaveLength(6);
  });

  it('only appends: what was in the file stays where it was', async () => {
    await appendRecords(root, batch(1));
    const before = fileText();
    await appendRecords(root, batch(2));
    await appendRecords(root, [buildRuling({ issue: 7, at: at(3), text: 'Keep the queue.', costIfWrong: 'low', decidedBy: 'agent' })]);
    expect(fileText().startsWith(before)).toBe(true);
    expect(fileLines()).toHaveLength(7);
  });

  it('writes records of every type', async () => {
    const [review, ...findings] = batch(1);
    const records: LedgerRecord[] = [
      review!,
      ...findings,
      buildResolution({ issue: 7, at: at(5), finding: findings[0]!.id, status: 'fixed', by: 'sdlc-developer' }),
      buildRuling({ issue: 7, at: at(6), text: 'Keep the queue.', costIfWrong: 'medium', decidedBy: 'owner', step: 's1' }),
      buildOrigin({ issue: 7, at: at(7), causedBy: 5, reason: 'It came in with #5.' }),
    ];
    expect((await appendRecords(root, records)).written).toEqual(records);
    expect((await readLedger(root)).records).toEqual(mergeRecords(records));
  });

  describe('when several write together', () => {
    it('keeps every record when 200 appends start at once', async () => {
      const batches = Array.from({ length: 200 }, (_, n) => batch(n));
      const results = await Promise.all(batches.map(records => appendRecords(root, records)));
      expect(results.map(result => [result.written.length, result.repeated.length])).toEqual(batches.map(() => [3, 0]));

      const ledger = await readLedger(root);
      expect(ledger.skipped).toEqual([]);
      expect(ledger.repeats).toBe(0);
      expect(ofType(ledger.records, 'review')).toHaveLength(200);
      expect(ofType(ledger.records, 'finding')).toHaveLength(400);
      // An empty line can stand between two batches (see "an empty line"): it holds no record, so it is not counted.
      const lines = recordLines();
      expect(lines).toHaveLength(600);
      expect(lines.every(isJson)).toBe(true);
      expect(new Set(lines).size).toBe(600);
    });

    it('writes each batch as one block: a review is followed by its own findings, whatever the others do', async () => {
      await Promise.all(Array.from({ length: 100 }, (_, n) => appendRecords(root, batch(n))));
      // The lines as they are in the file: an empty line may stand before a batch, never inside one.
      const raw = fileLines();
      const lines = raw.map(line => (line === '' ? undefined : (JSON.parse(line) as LedgerRecord)));
      expect(lines.filter(record => record !== undefined)).toHaveLength(300);
      lines.forEach((record, index) => {
        if (record?.type !== 'review') return;
        const [one, two] = [lines[index + 1], lines[index + 2]];
        expect([one?.type, two?.type]).toEqual(['finding', 'finding']);
        expect([(one as { review: string }).review, (two as { review: string }).review]).toEqual([record.id, record.id]);
      });
    });

    it('keeps every record when processes append at the same moment', async () => {
      const processes = 4;
      const each = 25;
      const startAt = Date.now() + 1500;
      const inputs = Array.from({ length: processes }, (_, p) => {
        const path = join(root, `batches-${p}.json`);
        writeFileSync(path, JSON.stringify(Array.from({ length: each }, (_, n) => batch(p * each + n))));
        return path;
      });
      const script = `
        import { readFileSync } from 'node:fs';
        const { appendRecords } = await import(${JSON.stringify(pathToFileURL(join(repository, 'dist', 'experience', 'ledgerStore.js')).href)});
        const batches = JSON.parse(readFileSync(process.env.BATCHES, 'utf8'));
        await new Promise(resolve => setTimeout(resolve, Math.max(0, ${startAt} - Date.now())));
        await Promise.all(batches.map(records => appendRecords(${JSON.stringify(root)}, records)));
      `;
      await Promise.all(inputs.map(path => run(process.execPath, ['--input-type=module', '--eval', script], { env: { ...process.env, BATCHES: path } })));

      const ledger = await readLedger(root);
      expect(ledger.skipped).toEqual([]);
      expect(ledger.repeats).toBe(0);
      expect(ofType(ledger.records, 'review')).toHaveLength(processes * each);
      expect(ofType(ledger.records, 'finding')).toHaveLength(processes * each * 2);
      expect(recordLines().every(isJson)).toBe(true);
      expect(recordLines()).toHaveLength(processes * each * 3);
    }, 60_000);

    it('reads one review once when several calls append the same one together', async () => {
      const results = await Promise.all(Array.from({ length: 10 }, () => appendRecords(root, batch(1))));
      // Which calls found it already there depends on timing; every call accounts for all three records.
      expect(results.every(result => result.written.length + result.repeated.length === 3)).toBe(true);
      expect(results.some(result => result.written.length === 3)).toBe(true);
      const ledger = await readLedger(root);
      expect(ledger.skipped).toEqual([]);
      expect(ofType(ledger.records, 'review')).toHaveLength(1);
      expect(ofType(ledger.records, 'finding')).toHaveLength(2);
    });
  });

  describe('when the last line was cut short', () => {
    const torn = '{"v":1,"id":"rev-';

    it('keeps the torn line alone on its line and writes the new records after it', async () => {
      writeLedger(torn);
      const records = batch(1);
      expect(await appendRecords(root, records)).toEqual({ written: records, repeated: [] });
      expect(fileText()).toBe(`${torn}\n${asLines(records)}`);
      expect(fileLines()[0]).toBe(torn);

      const ledger = await readLedger(root);
      expect(ledger.records).toEqual(mergeRecords(records));
      expect(ledger.skipped).toEqual([{ line: 1, problem: 'the line is not JSON' }]);
    });

    it('does not add a second line feed on the next append, when the file ends with one again', async () => {
      writeLedger(torn);
      await appendRecords(root, batch(1));
      await appendRecords(root, batch(2));
      expect(fileText()).toBe(`${torn}\n${asLines([...batch(1), ...batch(2)])}`);
      expect(fileLines().filter(line => line === '')).toEqual([]);
    });

    it('does not join a new line onto a whole record that only lacks its line feed', async () => {
      const [first, second] = [batch(1), batch(2)];
      writeLedger(asLines(first).slice(0, -1));
      await appendRecords(root, second);
      const ledger = await readLedger(root);
      expect(ledger.skipped).toEqual([]);
      expect(ledger.records).toEqual(mergeRecords([...first, ...second]));
    });

    it('does not add a line feed to a file that ends with one, or to an empty file', async () => {
      writeLedger('');
      await appendRecords(root, batch(1));
      expect(fileText()).toBe(asLines(batch(1)));
      await appendRecords(root, batch(2));
      expect(fileText()).toBe(asLines([...batch(1), ...batch(2)]));
    });

    it('survives a write that stopped short: the next append goes on its own line and the cut one is skipped', async () => {
      const first = batch(1);
      await appendRecords(root, first);
      disk.full = true;
      const error = await rejection(appendRecords(root, batch(2)));
      expect(error).toBeInstanceOf(LedgerError);
      expect(error.message).toContain(file);
      disk.full = false;
      const cut = asLines(batch(2)).slice(0, disk.STOPS_AT);
      expect(fileText()).toBe(`${asLines(first)}${cut}`);

      const records = batch(3);
      expect(await appendRecords(root, records)).toEqual({ written: records, repeated: [] });
      expect(fileText()).toBe(`${asLines(first)}${cut}\n${asLines(records)}`);
      const ledger = await readLedger(root);
      expect(ledger.records).toEqual(mergeRecords([...first, ...records]));
      expect(ledger.skipped).toEqual([{ line: 4, problem: 'the line is not JSON' }]);
    });
  });

  describe('when the event is already in the ledger', () => {
    it('writes nothing for the same review appended twice, returns it with its findings in repeated, and leaves one copy in the file', async () => {
      const records = batch(1);
      await appendRecords(root, records);
      const before = fileText();
      expect(await appendRecords(root, records)).toEqual({ written: [], repeated: records });
      expect(fileText()).toBe(before);
      expect(fileLines()).toHaveLength(3);
    });

    it('counts the same event recorded at another time as repeated, later or earlier, and the first one stays', async () => {
      const [first, later, earlier] = [batch(10), batch(10, { at: at(500) }), batch(10, { at: at(1) })];
      await appendRecords(root, first);
      expect(await appendRecords(root, later)).toEqual({ written: [], repeated: later });
      expect(await appendRecords(root, earlier)).toEqual({ written: [], repeated: earlier });
      expect(fileText()).toBe(asLines(first));
      expect((await readLedger(root)).repeats).toBe(0);
    });

    it('writes what is new in a batch and returns what is not, review by review', async () => {
      const [known, fresh] = [batch(1), batch(2)];
      await appendRecords(root, known);
      expect(await appendRecords(root, [...known, ...fresh])).toEqual({ written: fresh, repeated: known });
      expect(fileText()).toBe(asLines([...known, ...fresh]));
    });

    it('writes a review once when one call has it twice', async () => {
      const [records, again] = [batch(1), batch(1, { at: at(40) })];
      expect(await appendRecords(root, [...records, ...records, ...again])).toEqual({ written: records, repeated: [...records, ...again] });
      expect(fileText()).toBe(asLines(records));
    });

    it('does not take a review of another head, or a rebuilt one, for the same event', async () => {
      await appendRecords(root, batch(1));
      const others = [...batch(1, { at: at(2), head: 'b'.repeat(40) }), ...batch(1, { at: at(3), source: 'backfill' })];
      expect(await appendRecords(root, others)).toEqual({ written: others, repeated: [] });
      expect(fileLines()).toHaveLength(9);
    });

    it('counts a ruling, an origin and a resolution recorded again as repeated', async () => {
      const [review, ...findings] = batch(1);
      const events = (time: number): LedgerRecord[] => [
        buildResolution({ issue: 7, at: at(time), finding: findings[0]!.id, status: 'fixed', by: 'sdlc-developer' }),
        buildRuling({ issue: 7, at: at(time), text: 'Keep the queue.', costIfWrong: 'low', decidedBy: 'agent' }),
        buildOrigin({ issue: 7, at: at(time), causedBy: 5 }),
      ];
      await appendRecords(root, [review!, ...findings, ...events(10)]);
      expect(await appendRecords(root, events(99))).toEqual({ written: [], repeated: events(99) });
      expect(fileLines()).toHaveLength(6);
      const other = [buildResolution({ issue: 7, at: at(99), finding: findings[0]!.id, status: 'rejected' }), buildOrigin({ issue: 7, at: at(99), causedBy: 6 })];
      expect(await appendRecords(root, other)).toEqual({ written: other, repeated: [] });
    });

    it('compares with the ledger as it is read, also when the file holds a bad line and copies', async () => {
      const [first, copy] = [batch(1), batch(1, { at: at(60) })];
      writeLedger(`not json\n${asLines([...first, ...copy])}`);
      expect(await appendRecords(root, batch(1, { at: at(70) }))).toEqual({ written: [], repeated: batch(1, { at: at(70) }) });
    });
  });

  describe('when the ledger cannot be used', () => {
    it('rejects with a LedgerError that names the path when the ledger is a directory, and writes nothing', async () => {
      mkdirSync(file, { recursive: true });
      const error = await rejection(appendRecords(root, batch(1)));
      expect(error).toBeInstanceOf(LedgerError);
      expect(error.message).toContain(file);
      expect(existsSync(join(file, 'anything'))).toBe(false);
    });

    it('rejects with a LedgerError that names the path when the cache directory is a file', async () => {
      mkdirSync(join(root, '.sdlc'));
      writeFileSync(join(root, '.sdlc', 'cache'), 'not a directory');
      const error = await rejection(appendRecords(root, batch(1)));
      expect(error).toBeInstanceOf(LedgerError);
      expect(error.message).toContain(join(root, '.sdlc', 'cache'));
      expect(readFileSync(join(root, '.sdlc', 'cache'), 'utf8')).toBe('not a directory');
    });
  });
});
