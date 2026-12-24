import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { formatMetrics, registerExperienceCommands, type ExperienceContext } from '../../src/commands/experience.js';
import { registerReviewCommand } from '../../src/commands/review.js';
import { registerTaskCommand } from '../../src/commands/task.js';
import { buildOrigin, buildReview, LIMITS, type FindingRecord, type LedgerRecord, type NewFinding } from '../../src/core/ledger.js';
import { LEDGER_FILE, readLedger } from '../../src/experience/ledgerStore.js';
import { computeMetrics } from '../../src/experience/metrics.js';
import { cachePath } from '../../src/hooks/localLog.js';
import { createTestRepo, type TestRepo } from '../support/gitRepo.js';

const HEAD = 'a'.repeat(40);
const TWO = [
  { severity: 'important', title: 'Lost update when two writers flush', paths: ['src/a.ts'], category: 'concurrency' },
  { severity: 'minor', title: 'Typo in a message', paths: ['src/b.ts'] },
];

/** The main checkout of the test (a directory: the commands only need a place for `.sdlc/cache/`), and the directory they run in. */
let root: string;
let work: string;
let clock: number;
let ledgerPath: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'sdlc-exp-root-'));
  work = mkdtempSync(join(tmpdir(), 'sdlc-exp-work-'));
  ledgerPath = cachePath(root, LEDGER_FILE);
  clock = 0;
  process.exitCode = undefined;
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(work, { recursive: true, force: true });
  vi.unstubAllEnvs();
  process.exitCode = undefined;
});

/** A time that is a minute later at every call. */
const now = (): string => new Date(Date.UTC(2026, 11, 14, 10, 0, 0) + clock++ * 60_000).toISOString();

/**
 * Runs `sdlc <args>` in this process: the `review` and `task` commands as the CLI registers them, with a tracker that fails when it is asked
 * for (none of the new commands may ask), and the new commands. Gives what was printed.
 */
async function sdlc(args: string[], context: Partial<ExperienceContext> = {}): Promise<string[]> {
  const out: string[] = [];
  // Commander's usage errors are thrown (and asserted on) here; they are not printed as well.
  const program = new Command().exitOverride().configureOutput({ writeErr: () => undefined, writeOut: () => undefined });
  const noTracker = (): never => {
    throw new Error('a tracker was asked for');
  };
  registerReviewCommand(program, noTracker);
  registerTaskCommand(program, noTracker);
  registerExperienceCommands(program, { repoRoot: () => root, now, out: text => out.push(text), cwd: work, ...context });
  await program.parseAsync(['node', 'sdlc', ...args]);
  return out;
}

const write = (name: string, content: unknown): void => writeFileSync(join(work, name), typeof content === 'string' ? content : JSON.stringify(content));
const ledgerText = (): string => readFileSync(ledgerPath, 'utf8');
const reviewArgs = ['review', 'record', '7', '--kind', 'task', '--step', 's1', '--verdict', 'changes', '--findings', 'f.json', '--head', HEAD];
const ofType = <T extends LedgerRecord['type']>(records: readonly LedgerRecord[], type: T): Extract<LedgerRecord, { type: T }>[] =>
  records.filter((record): record is Extract<LedgerRecord, { type: T }> => record.type === type);

/** Records a review of task 7 with the two findings and gives the stored review and findings. */
async function recordReview(): Promise<{ review: LedgerRecord; findings: FindingRecord[] }> {
  write('f.json', TWO);
  await sdlc(reviewArgs);
  const { records } = await readLedger(root);
  return { review: ofType(records, 'review')[0]!, findings: ofType(records, 'finding') };
}

describe('review record', () => {
  it('writes a review and its findings, and prints the ids that were stored', async () => {
    write('f.json', TWO);
    const out = await sdlc(reviewArgs);
    const { records, skipped } = await readLedger(root);
    expect(skipped).toEqual([]);
    const [review] = ofType(records, 'review');
    const findings = ofType(records, 'finding');
    expect(records).toHaveLength(3);
    expect(review).toMatchObject({ issue: 7, kind: 'task', step: 's1', verdict: 'changes', head: HEAD, source: 'live', counts: { critical: 0, important: 1, minor: 1 } });
    expect(findings.map(found => found.review)).toEqual([review!.id, review!.id]);
    expect(findings.map(found => found.title).sort()).toEqual(['Lost update when two writers flush', 'Typo in a message']);
    expect(out).toEqual([[`recorded review ${review!.id}`, ...findings.map(found => `  finding ${found.id}`)].join('\n')]);
    expect(ledgerText().endsWith('\n')).toBe(true);
    expect(ledgerText().split('\n').slice(0, -1)).toHaveLength(3);
  });

  describe('the hint that a reflection is due', () => {
    const CRITICAL = [{ severity: 'critical', title: 'Lost update when two writers flush', paths: ['src/a.ts'], category: 'concurrency' }];
    const hint = (kinds: string, issue = 7): string => `reflection due for #${issue}: ${kinds}; run "sdlc reflect due ${issue}"`;

    it('is printed after the ids when the review has a critical finding, and the command still exits with 0', async () => {
      write('f.json', CRITICAL);
      const out = await sdlc(reviewArgs);
      const { records } = await readLedger(root);
      expect(out).toEqual([[`recorded review ${ofType(records, 'review')[0]!.id}`, `  finding ${ofType(records, 'finding')[0]!.id}`, hint('critical')].join('\n')]);
      expect(process.exitCode).toBeUndefined();
    });

    it('is not printed when nothing is due', async () => {
      write('f.json', TWO);
      expect((await sdlc(reviewArgs))[0]).not.toContain('reflection due');
    });

    it('names every kind that is due, once, and is printed again for a review that was recorded already', async () => {
      write('f.json', [{ severity: 'important', title: 'Empty input is not refused', paths: ['src/b.ts'] }]);
      await sdlc(['review', 'record', '7', '--kind', 'final', '--verdict', 'changes', '--findings', 'f.json', '--head', HEAD]);
      write('f.json', CRITICAL);
      const out = await sdlc(reviewArgs);
      expect(out[0]!.split('\n').at(-1)).toBe(hint('critical, late-important'));
      const again = await sdlc(reviewArgs);
      expect(again[0]).toMatch(/^already recorded review /);
      expect(again[0]!.split('\n').at(-1)).toBe(hint('critical, late-important'));
    });

    it('is printed for the fix rounds of a step, with the third review that asks for changes', async () => {
      const third = (title: string, head: string): Promise<string[]> => {
        write('f.json', [{ severity: 'important', title, paths: ['src/a.ts'] }]);
        return sdlc(reviewArgs.map(arg => (arg === HEAD ? head : arg)));
      };
      expect((await third('First', 'b'.repeat(40)))[0]).not.toContain('reflection due');
      expect((await third('Second', 'c'.repeat(40)))[0]).not.toContain('reflection due');
      expect((await third('Third', 'd'.repeat(40)))[0]!.split('\n').at(-1)).toBe(hint('fix-rounds'));
    });

    it('is in the JSON as reflectionDue when something is due, and not otherwise', async () => {
      write('f.json', TWO);
      const quiet = JSON.parse((await sdlc([...reviewArgs, '--json']))[0]!) as Record<string, unknown>;
      expect(quiet).not.toHaveProperty('reflectionDue');
      write('f.json', CRITICAL);
      expect(JSON.parse((await sdlc([...reviewArgs, '--json']))[0]!)).toMatchObject({ result: 'recorded', reflectionDue: ['critical'] });
    });
  });

  it('prints the ids as JSON with --json', async () => {
    write('f.json', TWO);
    const out = await sdlc([...reviewArgs, '--json']);
    const { records } = await readLedger(root);
    expect(JSON.parse(out[0]!)).toEqual({ result: 'recorded', review: ofType(records, 'review')[0]!.id, findings: ofType(records, 'finding').map(found => found.id) });
  });

  it('says "already recorded" with the ids of the kept records for the same review again, and leaves the file as it is', async () => {
    write('f.json', TWO);
    const first = await sdlc(reviewArgs);
    const before = ledgerText();
    const second = await sdlc(reviewArgs);
    expect(second[0]).toBe(first[0]!.replace('recorded review', 'already recorded review'));
    expect(second[0]).toMatch(/^already recorded review rev-/);
    expect(ledgerText()).toBe(before);
    const json = await sdlc([...reviewArgs, '--json']);
    expect(JSON.parse(json[0]!)).toMatchObject({ result: 'already recorded' });
    expect(ledgerText()).toBe(before);
  });

  it('records a review of another head, or another step, as a new one', async () => {
    write('f.json', TWO);
    await sdlc(reviewArgs);
    await sdlc(reviewArgs.map(arg => (arg === HEAD ? 'b'.repeat(40) : arg)));
    await sdlc(reviewArgs.map(arg => (arg === 's1' ? 's2' : arg)));
    expect(ofType((await readLedger(root)).records, 'review')).toHaveLength(3);
  });

  it('writes a review without a findings file, with no counts, and with the optional fields', async () => {
    const out = await sdlc(['review', 'record', '7', '--kind', 'final', '--verdict', 'pass', '--head', HEAD, '--reviewer', 'sdlc-final-reviewer', '--model', 'deep', '--tokens', '1200', '--pr', '9']);
    const [review] = ofType((await readLedger(root)).records, 'review');
    expect(review).toMatchObject({ kind: 'final', verdict: 'pass', reviewer: 'sdlc-final-reviewer', model: 'deep', tokens: 1200, pr: 9 });
    expect(review).not.toHaveProperty('counts');
    expect(out).toEqual([`recorded review ${review!.id}`]);
  });

  it('reads the findings file from the directory the command runs in, and from an absolute path', async () => {
    write('f.json', TWO);
    await sdlc(reviewArgs);
    await sdlc(reviewArgs.map(arg => (arg === 'f.json' ? join(work, 'f.json') : arg === 's1' ? 's9' : arg)), { cwd: tmpdir() });
    expect(ofType((await readLedger(root)).records, 'review')).toHaveLength(2);
  });

  it('puts a hostile title on one line within its limit, and writes it nowhere raw', async () => {
    write('f.json', [{ severity: 'critical', title: `bell\u0007 and\nnew line ${'x'.repeat(5000)}`, paths: ['src/a.ts'] }]);
    await sdlc(reviewArgs);
    const [found] = ofType((await readLedger(root)).records, 'finding');
    expect(Array.from(found!.title)).toHaveLength(LIMITS.title);
    expect(found!.title).toMatch(/^bell and new line x+…$/);
    expect(ledgerText()).not.toContain('\u0007');
  });

  it.each<[string, () => void, RegExp]>([
    ['not JSON', () => write('f.json', 'this is { not json'), /findings file f\.json is not JSON/],
    ['an empty file', () => write('f.json', ''), /findings file f\.json is not JSON/],
    ['not an array', () => write('f.json', { severity: 'minor' }), /findings file f\.json must hold a JSON array of findings/],
    ['a string', () => write('f.json', '"findings"'), /must hold a JSON array of findings/],
    ['more findings than a review may have', () => write('f.json', Array.from({ length: LIMITS.findings + 1 }, (_, n) => ({ severity: 'minor', title: `T${n}`, paths: [] }))), /has 51 findings; a review has at most 50/],
    ['a path with ..', () => write('f.json', [{ severity: 'important', title: 'T', paths: ['src/../../etc/passwd'] }]), /finding 1: paths\[0\] must be relative to the repository root/],
    ['an absolute path', () => write('f.json', [{ severity: 'important', title: 'T', paths: ['/etc/passwd'] }]), /finding 1: paths\[0\] must be relative/],
    ['too many paths', () => write('f.json', [{ severity: 'important', title: 'T', paths: Array.from({ length: LIMITS.paths + 1 }, () => 'a') }]), /finding 1: paths must be a list of at most 20 paths/],
    ['a finding that is no object', () => write('f.json', [7]), /finding 1 of f\.json must be an object/],
    ['null as a finding', () => write('f.json', [null]), /finding 1 of f\.json must be an object/],
    ['a severity that is none', () => write('f.json', [{ severity: 'huge', title: 'T', paths: [] }]), /finding 1: severity must be one of critical, important, minor/],
    ['the severity of an imported thread', () => write('f.json', [{ severity: 'unrated', title: 'T', paths: [] }]), /finding 1: severity must be one of critical, important, minor/],
    ['a missing severity', () => write('f.json', [{ title: 'T', paths: [] }]), /finding 1: severity must be one of critical, important, minor/],
    ['a title that is no string', () => write('f.json', [{ severity: 'minor', title: 5, paths: [] }]), /finding 1: title must be a string/],
    ['a title of control characters', () => write('f.json', [{ severity: 'important', title: '\u0007\n\t', paths: [] }]), /finding 1: title must not be empty/],
    ['paths that are no list', () => write('f.json', [{ severity: 'minor', title: 'T', paths: 'src/a.ts' }]), /finding 1: paths must be a list of strings/],
    ['missing paths', () => write('f.json', [{ severity: 'minor', title: 'T' }]), /finding 1: paths must be a list of strings/],
    ['a path that is no string', () => write('f.json', [{ severity: 'minor', title: 'T', paths: [5] }]), /finding 1: paths must be a list of strings/],
    ['a category that is not an identifier', () => write('f.json', [{ severity: 'important', title: 'T', paths: [], category: 'Not A Category' }]), /finding 1: category must be/],
    ['a category that is no string', () => write('f.json', [{ severity: 'minor', title: 'T', paths: [], category: 5 }]), /finding 1: category must be a string/],
    ['a file that is not there', () => undefined, /findings file f\.json does not exist/],
    ['a directory', () => mkdirSync(join(work, 'f.json')), /findings file f\.json is not a file/],
    ['a file over 1 MiB', () => write('f.json', ' '.repeat(1024 * 1024 + 1)), /findings file f\.json is larger than 1 MiB/],
    ['a findings list that does not fit the verdict', () => write('f.json', [{ severity: 'minor', title: 'T', paths: [] }]), /changes needs a critical or important finding/],
  ])('refuses a findings file that is %s, says why, and writes nothing', async (_what, makeFile, message) => {
    makeFile();
    await expect(sdlc(reviewArgs)).rejects.toThrow(message);
    expect(existsSync(ledgerPath)).toBe(false);
  });

  it.each<[string, string[], RegExp]>([
    ['a kind that is none', ['--kind', 'gate'], /Invalid kind "gate"/],
    ['a verdict that is none', ['--verdict', 'maybe'], /Invalid verdict "maybe"/],
    ['a task review without a step', ['--step', ''], /--kind task needs --step/],
    ['a step for a final review', ['--kind', 'final'], /--step is for --kind task/],
    ['tokens that are no number', ['--tokens', 'many'], /Invalid tokens "many"/],
    ['a negative number of tokens', ['--tokens', '-3'], /Invalid tokens "-3"/],
    ['a pull request that is no number', ['--pr', 'x'], /Invalid pull request number "x"/],
    ['a head that is no commit', ['--head', 'main'], /head must be a full 40-digit commit sha/],
  ])('refuses %s', async (_what, extra, message) => {
    write('f.json', TWO);
    await expect(sdlc([...reviewArgs, ...extra])).rejects.toThrow(message);
    expect(existsSync(ledgerPath)).toBe(false);
  });

  it('refuses an issue that is no number', async () => {
    await expect(sdlc(['review', 'record', 'seven', '--kind', 'final', '--verdict', 'pass', '--head', HEAD])).rejects.toThrow(/Invalid issue number "seven"/);
  });

  it('needs the kind and the verdict', async () => {
    await expect(sdlc(['review', 'record', '7', '--verdict', 'pass', '--head', HEAD])).rejects.toThrow(/--kind/);
    await expect(sdlc(['review', 'record', '7', '--kind', 'final', '--head', HEAD])).rejects.toThrow(/--verdict/);
  });

  describe('--backfill', () => {
    const backfill = ['review', 'record', '7', '--kind', 'external', '--verdict', 'changes', '--findings', 'f.json', '--backfill'];

    it('is refused without --at or without --head', async () => {
      write('f.json', TWO);
      await expect(sdlc([...backfill, '--head', HEAD])).rejects.toThrow('--backfill needs --at <time> and --head <sha>');
      await expect(sdlc([...backfill, '--at', '2026-06-01T09:00:00.000Z'])).rejects.toThrow('--backfill needs --at <time> and --head <sha>');
      await expect(sdlc(backfill)).rejects.toThrow('--backfill needs --at <time> and --head <sha>');
      expect(existsSync(ledgerPath)).toBe(false);
    });

    it('writes records that say they are backfill, at the time that was given', async () => {
      write('f.json', TWO);
      await sdlc([...backfill, '--at', '2026-06-01T09:00:00.000Z', '--head', HEAD]);
      const { records } = await readLedger(root);
      expect(records).toHaveLength(3);
      expect(records.map(record => [record.type, record.source, record.at])).toEqual(expect.arrayContaining([['review', 'backfill', '2026-06-01T09:00:00.000Z'], ['finding', 'backfill', '2026-06-01T09:00:00.000Z']]));
      expect(records.every(record => record.source === 'backfill')).toBe(true);
    });

    it('records the same review live and as backfill as two events', async () => {
      write('f.json', TWO);
      await sdlc([...backfill, '--at', '2026-06-01T09:00:00.000Z', '--head', HEAD]);
      const out = await sdlc([...backfill.filter(arg => arg !== '--backfill'), '--head', HEAD]);
      expect(out[0]).toMatch(/^recorded review/);
      expect(ofType((await readLedger(root)).records, 'review').map(review => review.source).sort()).toEqual(['backfill', 'live']);
    });

    it('refuses a time that is none, and --at without --backfill', async () => {
      write('f.json', TWO);
      await expect(sdlc([...backfill, '--at', 'yesterday', '--head', HEAD])).rejects.toThrow(/at must be an ISO 8601 time/);
      await expect(sdlc([...reviewArgs, '--at', '2026-06-01T09:00:00.000Z'])).rejects.toThrow('--at is for --backfill');
      expect(existsSync(ledgerPath)).toBe(false);
    });
  });

  describe('the head', () => {
    let repo: TestRepo | undefined;
    afterEach(() => repo?.cleanup());
    /** The review command without --head, with the findings file by its whole path (the command runs in the repository, not in `work`). */
    const withoutHead = (): string[] => reviewArgs.filter((arg, index, all) => arg !== '--head' && all[index - 1] !== '--head').map(arg => (arg === 'f.json' ? join(work, 'f.json') : arg));

    it('is the commit of the directory the command runs in when --head is not given', async () => {
      repo = createTestRepo();
      repo.write('a.txt', 'a');
      repo.commit('first');
      const head = repo.git('rev-parse', 'HEAD').trim();
      write('f.json', TWO);
      await sdlc(withoutHead(), { cwd: repo.root });
      expect(ofType((await readLedger(root)).records, 'review')[0]!.head).toBe(head);
    });

    it('is asked for when there is no commit to read', async () => {
      repo = createTestRepo();
      write('f.json', TWO);
      await expect(sdlc(withoutHead(), { cwd: repo.root })).rejects.toThrow(/cannot read the current commit.*--head <sha>/);
      expect(existsSync(ledgerPath)).toBe(false);
    });
  });
});

describe('review resolve', () => {
  it('refuses a finding the ledger does not have', async () => {
    await recordReview();
    const before = ledgerText();
    await expect(sdlc(['review', 'resolve', '7', 'fnd-000000000000', '--status', 'fixed'])).rejects.toThrow('unknown finding "fnd-000000000000" of #7');
    expect(ledgerText()).toBe(before);
  });

  it('refuses the id of a review, and a finding of another task', async () => {
    const { review, findings } = await recordReview();
    await expect(sdlc(['review', 'resolve', '7', review.id, '--status', 'fixed'])).rejects.toThrow(`unknown finding "${review.id}" of #7`);
    await expect(sdlc(['review', 'resolve', '8', findings[0]!.id, '--status', 'fixed'])).rejects.toThrow(`unknown finding "${findings[0]!.id}" of #8`);
  });

  it('does not echo a hostile id as it is', async () => {
    await recordReview();
    await expect(sdlc(['review', 'resolve', '7', `x\ny${'z'.repeat(300)}`, '--status', 'fixed'])).rejects.toThrow(/^unknown finding "x y(z+)…" of #7$/);
  });

  it('writes a resolution of a known finding, and the metrics then show no open finding', async () => {
    const { findings } = await recordReview();
    const first = await sdlc(['review', 'resolve', '7', findings[0]!.id, '--status', 'fixed', '--by', 'sdlc-developer']);
    const [resolution] = ofType((await readLedger(root)).records, 'resolution');
    expect(resolution).toMatchObject({ issue: 7, finding: findings[0]!.id, status: 'fixed', by: 'sdlc-developer', source: 'live' });
    expect(first).toEqual([`recorded resolution ${resolution!.id}: ${findings[0]!.id} fixed`]);

    const open = async () => (JSON.parse((await sdlc(['metrics', '--json']))[0]!) as ReturnType<typeof computeMetrics>).tasks[0]!.live.openFindings;
    expect(await open()).toBe(1);
    await sdlc(['review', 'resolve', '7', findings[1]!.id, '--status', 'rejected']);
    expect(await open()).toBe(0);
  });

  it('says "already recorded" when the same resolution is made again, whenever', async () => {
    const { findings } = await recordReview();
    const args = ['review', 'resolve', '7', findings[0]!.id, '--status', 'fixed'];
    await sdlc(args);
    const before = ledgerText();
    const again = await sdlc(args);
    expect(again[0]).toMatch(/^already recorded resolution res-[0-9a-f]{12}: fnd-/);
    expect(ledgerText()).toBe(before);
    expect(JSON.parse((await sdlc([...args, '--json']))[0]!)).toMatchObject({ result: 'already recorded', finding: findings[0]!.id, status: 'fixed' });
  });

  it('finds the finding of a review that was recorded twice, by the ids that were printed', async () => {
    write('f.json', TWO);
    await sdlc(reviewArgs);
    const printed = await sdlc(reviewArgs);
    const id = /finding (fnd-[0-9a-f]{12})/.exec(printed[0]!)![1]!;
    await sdlc(['review', 'resolve', '7', id, '--status', 'accepted']);
    expect(ofType((await readLedger(root)).records, 'resolution')[0]).toMatchObject({ finding: id, status: 'accepted' });
  });

  it('refuses a status that is none', async () => {
    const { findings } = await recordReview();
    await expect(sdlc(['review', 'resolve', '7', findings[0]!.id, '--status', 'ignored'])).rejects.toThrow(/Invalid status "ignored"/);
  });
});

describe('review resolve, after a racing duplicate took the place of the review that printed the id', () => {
  /**
   * What two processes that record the same review at the same time leave: A wrote its copy (at t2, later) and printed its ids, then B, which read
   * the ledger before A wrote, wrote the same event at t1 < t2. A's copy comes first in the file. The reader keeps the earliest, B's.
   */
  const race = (issue: number) => ({
    a: buildReview({ issue, at: '2026-12-14T10:05:00.000Z', head: HEAD, kind: 'final', verdict: 'changes', findings: TWO as NewFinding[] }),
    b: buildReview({ issue, at: '2026-12-14T10:00:00.000Z', head: HEAD, kind: 'final', verdict: 'changes', findings: TWO as NewFinding[] }),
  });
  const lines = (...built: { review: LedgerRecord; findings: LedgerRecord[] }[]): string => built.flatMap(each => [each.review, ...each.findings]).map(record => `${JSON.stringify(record)}\n`).join('');
  const writeRace = (...issues: number[]): ReturnType<typeof race>[] => {
    const races = issues.map(race);
    mkdirSync(dirname(ledgerPath), { recursive: true });
    writeFileSync(ledgerPath, races.map(({ a, b }) => lines(a, b)).join(''));
    return races;
  };
  const openFindings = async (issue: number): Promise<number> =>
    (JSON.parse((await sdlc(['metrics', '--json']))[0]!) as ReturnType<typeof computeMetrics>).tasks.find(task => task.issue === issue)!.live.openFindings;

  it('is as the reader keeps it: B copy stands, the ids of A are not in the records', async () => {
    const [{ a, b }] = writeRace(9);
    const { records, aliases } = await readLedger(root);
    expect(ofType(records, 'review').map(review => review.id)).toEqual([b.review.id]);
    expect(aliases.get(a.review.id)).toBe(b.review.id);
    expect(aliases.get(a.findings[0]!.id)).toBeDefined();
  });

  it('accepts the id of a finding that was printed and then replaced, and stores the resolution with the id of the kept finding', async () => {
    const [{ a, b }] = writeRace(9);
    const keptOf = (title: string): FindingRecord => b.findings.find(found => found.title === title)!;
    const [first, second] = a.findings;
    const out = await sdlc(['review', 'resolve', '9', first!.id, '--status', 'fixed']);
    const resolutions = ofType((await readLedger(root)).records, 'resolution');
    expect(resolutions).toHaveLength(1);
    expect(resolutions[0]).toMatchObject({ issue: 9, finding: keptOf(first!.title).id, status: 'fixed' });
    expect(out).toEqual([`recorded resolution ${resolutions[0]!.id}: ${keptOf(first!.title).id} fixed`]);

    // The metrics show that finding closed, once, and the other one still open.
    expect(await openFindings(9)).toBe(1);
    await sdlc(['review', 'resolve', '9', second!.id, '--status', 'rejected']);
    expect(await openFindings(9)).toBe(0);
    expect(ofType((await readLedger(root)).records, 'resolution')).toHaveLength(2);
  });

  it('says "already recorded" for the id of the kept finding after the id of the dropped one, and leaves the file as it is', async () => {
    const [{ a, b }] = writeRace(9);
    const keptOf = (title: string): FindingRecord => b.findings.find(found => found.title === title)!;
    const dropped = a.findings[0]!;
    await sdlc(['review', 'resolve', '9', dropped.id, '--status', 'fixed']);
    const before = ledgerText();
    const again = await sdlc(['review', 'resolve', '9', keptOf(dropped.title).id, '--status', 'fixed']);
    expect(again[0]).toMatch(/^already recorded resolution res-[0-9a-f]{12}: fnd-/);
    expect(ledgerText()).toBe(before);
    // ... and the id of the dropped one again says the same.
    expect((await sdlc(['review', 'resolve', '9', dropped.id, '--status', 'fixed']))[0]).toMatch(/^already recorded resolution/);
    expect(ledgerText()).toBe(before);
  });

  it('refuses the id of a dropped finding of another task, also through the alias', async () => {
    const [{ a: nine }, { a: ten }] = writeRace(9, 10);
    const before = ledgerText();
    await expect(sdlc(['review', 'resolve', '9', ten.findings[0]!.id, '--status', 'fixed'])).rejects.toThrow(`unknown finding "${ten.findings[0]!.id}" of #9`);
    await expect(sdlc(['review', 'resolve', '10', nine.findings[0]!.id, '--status', 'fixed'])).rejects.toThrow(`unknown finding "${nine.findings[0]!.id}" of #10`);
    expect(ledgerText()).toBe(before);
    // Each task's own dropped id works.
    await sdlc(['review', 'resolve', '10', ten.findings[0]!.id, '--status', 'fixed']);
    expect(ofType((await readLedger(root)).records, 'resolution')).toMatchObject([{ issue: 10, status: 'fixed' }]);
  });

  it('refuses the id of a dropped review, and an id that is in neither list', async () => {
    const [{ a }] = writeRace(9);
    await expect(sdlc(['review', 'resolve', '9', a.review.id, '--status', 'fixed'])).rejects.toThrow(`unknown finding "${a.review.id}" of #9`);
    await expect(sdlc(['review', 'resolve', '9', 'fnd-000000000000', '--status', 'fixed'])).rejects.toThrow('unknown finding "fnd-000000000000" of #9');
  });
});

describe('ruling add', () => {
  it('writes a ruling, the decider being the agent unless it is said', async () => {
    const out = await sdlc(['ruling', 'add', '7', '--text', 'Keep the queue as it is.', '--cost', 'medium']);
    await sdlc(['ruling', 'add', '7', '--text', 'Drop the cache.', '--cost', 'high', '--by', 'owner', '--step', 's3']);
    const rulings = ofType((await readLedger(root)).records, 'ruling');
    expect(rulings).toHaveLength(2);
    expect(rulings).toEqual(expect.arrayContaining([
      expect.objectContaining({ issue: 7, text: 'Keep the queue as it is.', costIfWrong: 'medium', decidedBy: 'agent', source: 'live' }),
      expect.objectContaining({ issue: 7, text: 'Drop the cache.', costIfWrong: 'high', decidedBy: 'owner', step: 's3' }),
    ]));
    expect(out).toEqual([`recorded ruling ${rulings.find(ruling => ruling.text.startsWith('Keep'))!.id}`]);
  });

  it('puts the text on one line, and says "already recorded" for the same ruling again', async () => {
    const args = ['ruling', 'add', '7', '--text', 'Keep\nthe queue.', '--cost', 'low'];
    await sdlc(args);
    const again = await sdlc(args);
    const rulings = ofType((await readLedger(root)).records, 'ruling');
    expect(rulings).toHaveLength(1);
    expect(rulings[0]!.text).toBe('Keep the queue.');
    expect(again).toEqual([`already recorded ruling ${rulings[0]!.id}`]);
  });

  it.each<[string, string[], RegExp]>([
    ['an empty text', ['--text', ' \n ', '--cost', 'low'], /text must not be empty/],
    ['a cost that is none', ['--text', 'T', '--cost', 'huge'], /Invalid cost "huge"/],
    ['a decider that is none', ['--text', 'T', '--cost', 'low', '--by', 'committee'], /Invalid decider "committee"/],
  ])('refuses %s', async (_what, args, message) => {
    await expect(sdlc(['ruling', 'add', '7', ...args])).rejects.toThrow(message);
    expect(existsSync(ledgerPath)).toBe(false);
  });
});

describe('task origin', () => {
  it('writes an origin with its reason', async () => {
    const out = await sdlc(['task', 'origin', '12', '--caused-by', '7', '--reason', 'The retry came\nin with #7.']);
    const [origin] = ofType((await readLedger(root)).records, 'origin');
    expect(origin).toMatchObject({ issue: 12, causedBy: 7, reason: 'The retry came in with #7.', source: 'live' });
    expect(out).toEqual([`recorded origin ${origin!.id}: #12 caused by #7`]);
  });

  it('writes an origin whose cause is unknown or none, without a reason', async () => {
    await sdlc(['task', 'origin', '12', '--caused-by', 'unknown']);
    await sdlc(['task', 'origin', '13', '--caused-by', 'NONE']);
    const origins = ofType((await readLedger(root)).records, 'origin');
    expect(origins.map(origin => [origin.issue, origin.causedBy]).sort()).toEqual([[12, 'unknown'], [13, 'none']]);
    expect(origins.every(origin => !('reason' in origin))).toBe(true);
  });

  it('says "already recorded" for the same origin again', async () => {
    const args = ['task', 'origin', '12', '--caused-by', '7'];
    await sdlc(args);
    const again = await sdlc(args);
    expect(again[0]).toMatch(/^already recorded origin org-[0-9a-f]{12}: #12 caused by #7$/);
    expect(ofType((await readLedger(root)).records, 'origin')).toHaveLength(1);
  });

  it.each<[string, string[], RegExp]>([
    ['the task itself as the cause', ['--caused-by', '12'], /causedBy cannot be the task itself/],
    ['a cause that is none of the three kinds', ['--caused-by', 'maybe'], /Invalid cause "maybe"/],
    ['a cause of 0', ['--caused-by', '0'], /Invalid cause "0"/],
  ])('refuses %s', async (_what, args, message) => {
    await expect(sdlc(['task', 'origin', '12', ...args])).rejects.toThrow(message);
    expect(existsSync(ledgerPath)).toBe(false);
  });

  it('cuts a reason that is too long to its limit, as other text is, and does not refuse it', async () => {
    await sdlc(['task', 'origin', '12', '--caused-by', '7', '--reason', 'x'.repeat(LIMITS.reason + 100)]);
    expect(Array.from(ofType((await readLedger(root)).records, 'origin')[0]!.reason!)).toHaveLength(LIMITS.reason);
  });

  it('needs --caused-by', async () => {
    await expect(sdlc(['task', 'origin', '12'])).rejects.toThrow(/--caused-by/);
  });
});

describe('metrics', () => {
  /** Task 7 with a review, two findings of which one is resolved, a ruling and a regression it caused; an imported review of task 8. */
  async function fill(): Promise<void> {
    const { findings } = await recordReview();
    await sdlc(['review', 'resolve', '7', findings[0]!.id, '--status', 'fixed']);
    await sdlc(['ruling', 'add', '7', '--text', 'Keep the queue.', '--cost', 'high']);
    await sdlc(['task', 'origin', '12', '--caused-by', '7', '--reason', 'The retry came in with #7.']);
    write('g.json', [{ severity: 'important', title: 'Old problem', paths: ['src/c.ts'], category: 'concurrency' }]);
    await sdlc(['review', 'record', '8', '--kind', 'external', '--verdict', 'changes', '--findings', 'g.json', '--backfill', '--at', '2026-06-01T09:00:00.000Z', '--head', HEAD]);
  }

  it('prints, with --json, what computeMetrics gives for the stored records, the unreadable lines and the repeats', async () => {
    await fill();
    const ledger = await readLedger(root);
    const out = await sdlc(['metrics', '--json']);
    expect(JSON.parse(out[0]!)).toEqual({ ...JSON.parse(JSON.stringify(computeMetrics(ledger.records))), skipped: [], repeats: 0 });
    expect(JSON.parse(out[0]!).total.live.reviews).toBe(1);
    expect(JSON.parse(out[0]!).repeatedCategories).toEqual([{ category: 'concurrency', issues: [7, 8] }]);
  });

  it('prints a table per task and one for the total, with live and imported numbers in columns of their own', async () => {
    await fill();
    const [text] = await sdlc(['metrics']);
    const lines = text!.split('\n');
    expect(lines).toContain('#7');
    expect(lines).toContain('#8');
    expect(lines).toContain('total');
    expect(lines.indexOf('#7')).toBeLessThan(lines.indexOf('#8'));
    expect(lines.indexOf('#8')).toBeLessThan(lines.indexOf('total'));
    expect(text).toMatch(/^\s+live\s+imported$/m);
    const section = (heading: string): string => text!.split('\n\n').find(block => block.split('\n')[0] === heading) ?? '';
    expect(section('#7')).toMatch(/^reviews\s+1\s+0$/m);
    expect(section('#7')).toMatch(/^findings\s+2\s+0$/m);
    expect(section('#7')).toMatch(/^ {2}important\s+1\s+0$/m);
    expect(section('#7')).toMatch(/^ {2}category concurrency\s+1\s+0$/m);
    expect(section('#7')).toMatch(/^open findings\s+1\s+0$/m);
    expect(section('#7')).toMatch(/^fix rounds s1\s+1\s+0$/m);
    expect(section('#7')).toMatch(/^rulings\s+1\s+0$/m);
    expect(section('#7')).toMatch(/^caused regressions\s+1\s+0$/m);
    expect(section('#7')).toContain('caused #12 (live): "The retry came in with #7."');
    expect(section('#8')).toMatch(/^reviews\s+0\s+1$/m);
    expect(section('#8')).toMatch(/^findings\s+0\s+1$/m);
    expect(section('total')).toMatch(/^findings\s+2\s+1$/m);
    expect(text).toContain('repeated categories:\n  concurrency: #7, #8');
    expect(text).not.toMatch(/skipped|counted once/);
  });

  it('prints one task with --issue, with what names it as the cause, and no total', async () => {
    await fill();
    const [text] = await sdlc(['metrics', '--issue', '7']);
    expect(text!.split('\n')).toContain('#7');
    expect(text!.split('\n')).not.toContain('#8');
    expect(text!.split('\n')).not.toContain('total');
    expect(text).toContain('caused #12 (live)');
    const [json] = await sdlc(['metrics', '--issue', '7', '--json']);
    expect(JSON.parse(json!).tasks.map((task: { issue: number }) => task.issue)).toEqual([7]);
  });

  it('shows with --issue the categories that came back between that task and another, and no others', async () => {
    await fill();
    expect((await sdlc(['metrics', '--issue', '7']))[0]).toContain('repeated categories:\n  concurrency: #7, #8');
    expect((await sdlc(['metrics', '--issue', '8']))[0]).toContain('repeated categories:\n  concurrency: #7, #8');
    expect(JSON.parse((await sdlc(['metrics', '--issue', '8', '--json']))[0]!).repeatedCategories).toEqual([{ category: 'concurrency', issues: [7, 8] }]);
    write('h.json', [{ severity: 'important', title: 'Other', paths: [], category: 'naming' }]);
    await sdlc(['review', 'record', '9', '--kind', 'final', '--verdict', 'changes', '--findings', 'h.json', '--head', HEAD]);
    const [nine] = await sdlc(['metrics', '--issue', '9']);
    expect(nine).not.toContain('repeated categories');
    expect(JSON.parse((await sdlc(['metrics', '--issue', '9', '--json']))[0]!).repeatedCategories).toEqual([]);
  });

  it('says so when there is nothing to show', async () => {
    expect(await sdlc(['metrics'])).toEqual(['no records']);
    await fill();
    expect(await sdlc(['metrics', '--issue', '99'])).toEqual(['no records for #99']);
  });

  it('refuses an issue that is no number', async () => {
    await expect(sdlc(['metrics', '--issue', 'seven'])).rejects.toThrow(/Invalid issue number "seven"/);
  });

  it('reports the lines it could not read and the events it counted once, and still shows the rest', async () => {
    await fill();
    // The same review as the first one at another time, written straight into the file (the command would not), and a torn line at the end.
    const copy = buildReview({ issue: 7, at: '2026-12-20T00:00:00.000Z', head: HEAD, kind: 'task', step: 's1', verdict: 'changes', findings: TWO as NewFinding[] });
    appendFileSync(ledgerPath, `${[copy.review, ...copy.findings].map(record => `${JSON.stringify(record)}\n`).join('')}{"v":1,"id":"rev-`);
    const [text] = await sdlc(['metrics']);
    expect(text).toContain('skipped 1 unreadable line(s)\n  line ');
    expect(text).toMatch(/\n {2}line \d+: the line is not JSON/);
    expect(text).toContain('1 repeat(s) counted once');
    const [json] = await sdlc(['metrics', '--json']);
    expect(JSON.parse(json!)).toMatchObject({ skipped: [{ problem: 'the line is not JSON' }], repeats: 1 });
    expect(JSON.parse(json!).tasks.find((task: { issue: number }) => task.issue === 7).live).toMatchObject({ reviews: 1, findings: { total: 2 } });
  });

  it('reports no unreadable line for an empty line between two batches, as two racing writers leave it', async () => {
    const first = buildReview({ issue: 7, at: '2026-12-14T10:00:00.000Z', head: HEAD, kind: 'task', step: 's1', verdict: 'changes', findings: TWO as NewFinding[] });
    const second = buildReview({ issue: 7, at: '2026-12-14T10:05:00.000Z', head: HEAD, kind: 'task', step: 's2', verdict: 'changes', findings: TWO as NewFinding[] });
    const lines = (built: { review: LedgerRecord; findings: LedgerRecord[] }): string => [built.review, ...built.findings].map(record => `${JSON.stringify(record)}\n`).join('');
    mkdirSync(join(root, '.sdlc', 'cache'), { recursive: true });
    writeFileSync(ledgerPath, `${lines(first)}\n${lines(second)}`);
    const [text] = await sdlc(['metrics']);
    expect(text).not.toMatch(/skipped|unreadable|empty/);
    expect(text).toMatch(/^reviews\s+2\s+0$/m);
    const [json] = await sdlc(['metrics', '--json']);
    expect(JSON.parse(json!)).toMatchObject({ skipped: [], repeats: 0, total: { live: { reviews: 2, findings: { total: 4 } } } });
  });

  it('prints stored text only through quotes, on one line', async () => {
    await sdlc(['task', 'origin', '12', '--caused-by', '7', '--reason', 'a "quoted" reason']);
    const [text] = await sdlc(['metrics']);
    expect(text).toContain('caused #12 (live): "a \\"quoted\\" reason"');
  });
});

describe('metrics --issue lists only that task, with its own origin (#63)', () => {
  /** The probe of the review of #59: #12 has a review, and is recorded as caused by #7, which has no record of its own. */
  async function probe(): Promise<void> {
    await sdlc(['review', 'record', '12', '--kind', 'task', '--verdict', 'pass', '--step', 's1', '--head', HEAD]);
    await sdlc(['task', 'origin', '12', '--caused-by', '7', '--reason', 'probe']);
  }
  /** The headings of the tables of a text: `#<n>` and `total`. */
  const headings = (text: string): string[] => text.split('\n').filter(line => /^(#\d+|total)$/.test(line));
  const section = (text: string, heading: string): string => text.split('\n\n').find(block => block.split('\n')[0] === heading) ?? '';

  it('prints one table for the regression, with caused by and its cause, its source and its reason', async () => {
    await probe();
    const [text] = await sdlc(['metrics', '--issue', '12']);
    expect(headings(text!)).toEqual(['#12']);
    expect(section(text!, '#12')).toMatch(/^reviews\s+1\s+0$/m);
    expect(section(text!, '#12')).toContain('caused by #7 (live): "probe"');
    expect(text).not.toMatch(/caused #\d/);
    expect(text).not.toContain('#7\n');
  });

  it('prints one table for the cause, with the regression it caused, and no table of the regression', async () => {
    await probe();
    const [text] = await sdlc(['metrics', '--issue', '7']);
    expect(headings(text!)).toEqual(['#7']);
    expect(section(text!, '#7')).toMatch(/^caused regressions\s+1\s+0$/m);
    expect(section(text!, '#7')).toContain('caused #12 (live): "probe"');
    expect(text).not.toContain('caused by');
  });

  it('prints the same with --json: one task, its own origin on the regression and the regression it caused on the cause', async () => {
    await probe();
    const twelve = JSON.parse((await sdlc(['metrics', '--issue', '12', '--json']))[0]!);
    expect(twelve.tasks.map((task: { issue: number }) => task.issue)).toEqual([12]);
    expect(twelve.tasks[0].live.ownOrigins).toEqual([{ issue: 12, causedBy: 7, reason: 'probe' }]);
    expect(twelve.tasks[0].live.origins).toEqual([]);
    expect(twelve.total.live.reviews).toBe(1);
    const seven = JSON.parse((await sdlc(['metrics', '--issue', '7', '--json']))[0]!);
    expect(seven.tasks.map((task: { issue: number }) => task.issue)).toEqual([7]);
    expect(seven.tasks[0].live.origins).toEqual([{ issue: 12, causedBy: 7, reason: 'probe' }]);
    expect(seven.tasks[0].live.ownOrigins).toEqual([]);
    expect(seven.total.live.reviews).toBe(0);
  });

  it('prints both sides without --issue: the cause keeps caused #12, the regression gains caused by #7, and the total has neither line', async () => {
    await probe();
    const [text] = await sdlc(['metrics']);
    expect(headings(text!)).toEqual(['#7', '#12', 'total']);
    expect(section(text!, '#7')).toContain('caused #12 (live): "probe"');
    expect(section(text!, '#7')).not.toContain('caused by');
    expect(section(text!, '#12')).toContain('caused by #7 (live): "probe"');
    expect(section(text!, '#12')).not.toContain('caused #12');
    expect(section(text!, 'total')).not.toMatch(/^caused (by )?#/m);
    const full = JSON.parse((await sdlc(['metrics', '--json']))[0]!);
    expect(full.tasks.map((task: { issue: number }) => task.issue)).toEqual([7, 12]);
    expect(full.tasks[1].live.ownOrigins).toEqual([{ issue: 12, causedBy: 7, reason: 'probe' }]);
  });

  it('says caused by with no reason when there is none, and prints a reason only through quotes on one line', async () => {
    await sdlc(['task', 'origin', '12', '--caused-by', '7']);
    expect((await sdlc(['metrics', '--issue', '12']))[0]).toContain('\ncaused by #7 (live)');
    expect((await sdlc(['metrics', '--issue', '12']))[0]).not.toContain('caused by #7 (live):');
    await sdlc(['task', 'origin', '13', '--caused-by', '7', '--reason', 'a "quoted"\nreason']);
    expect((await sdlc(['metrics', '--issue', '13']))[0]).toContain('caused by #7 (live): "a \\"quoted\\" reason"');
  });

  it('prints the origins of two causes of one regression, the oldest cause first', async () => {
    await sdlc(['task', 'origin', '12', '--caused-by', '9', '--reason', 'second']);
    await sdlc(['task', 'origin', '12', '--caused-by', '7', '--reason', 'first']);
    const [text] = await sdlc(['metrics', '--issue', '12']);
    expect(text!.indexOf('caused by #7 (live): "first"')).toBeGreaterThan(-1);
    expect(text!.indexOf('caused by #7')).toBeLessThan(text!.indexOf('caused by #9'));
  });

  it('does not show a cause that is unknown or none as a line, and counts it as before', async () => {
    await sdlc(['task', 'origin', '12', '--caused-by', 'unknown']);
    const [text] = await sdlc(['metrics', '--issue', '12']);
    expect(headings(text!)).toEqual(['#12']);
    expect(text).toMatch(/^own regressions, cause unknown\s+1\s+0$/m);
    expect(text).not.toContain('caused by');
  });

  it('shows an imported origin as imported, in the text', () => {
    const origin = buildOrigin({ issue: 12, at: '2026-06-01T09:00:00.000Z', causedBy: 7, reason: 'Found in history.', source: 'backfill' });
    const text = formatMetrics(computeMetrics([origin], 12), { skipped: [], repeats: 0 }, 12);
    expect(text).toContain('caused by #7 (imported): "Found in history."');
    expect(formatMetrics(computeMetrics([origin], 7), { skipped: [], repeats: 0 }, 7)).toContain('caused #12 (imported): "Found in history."');
  });

  it('says there are no records for a task that no record names, whatever else is in the ledger', async () => {
    await probe();
    expect(await sdlc(['metrics', '--issue', '99'])).toEqual(['no records for #99']);
    expect(JSON.parse((await sdlc(['metrics', '--issue', '99', '--json']))[0]!).tasks).toEqual([]);
  });
});

describe('without a repository', () => {
  const commands: [string, string[]][] = [
    ['review record', ['review', 'record', '7', '--kind', 'final', '--verdict', 'pass', '--head', HEAD, '--findings', 'missing.json']],
    ['review resolve', ['review', 'resolve', '7', 'fnd-000000000000', '--status', 'fixed']],
    ['ruling add', ['ruling', 'add', '7', '--text', 'T', '--cost', 'low']],
    ['task origin', ['task', 'origin', '12', '--caused-by', '7']],
    ['metrics', ['metrics']],
  ];

  it.each(commands)('%s fails with "the ledger needs a git repository", before it reads anything', async (_name, args) => {
    await expect(sdlc(args, { repoRoot: () => undefined })).rejects.toThrow('the ledger needs a git repository');
    expect(existsSync(ledgerPath)).toBe(false);
  });

  it('prints the failure as JSON with --json, and sets the exit code', async () => {
    const out = await sdlc(['metrics', '--json'], { repoRoot: () => undefined });
    expect(JSON.parse(out[0]!)).toEqual({ error: 'the ledger needs a git repository' });
    expect(process.exitCode).toBe(1);
  });
});

describe('a ledger that cannot be used', () => {
  it('fails with a message that names the path, for every command, when the ledger is a directory', async () => {
    mkdirSync(ledgerPath, { recursive: true });
    write('f.json', TWO);
    for (const args of [reviewArgs, ['review', 'resolve', '7', 'fnd-000000000000', '--status', 'fixed'], ['ruling', 'add', '7', '--text', 'T', '--cost', 'low'], ['task', 'origin', '12', '--caused-by', '7'], ['metrics']]) {
      const error = await sdlc(args).then(() => new Error('did not fail'), (failure: Error) => failure);
      expect(error.message).toContain(ledgerPath);
      expect(error.message).toMatch(/^cannot /);
      expect(error.message).not.toContain('\n');
    }
  });

  it('prints that message as JSON with --json', async () => {
    mkdirSync(ledgerPath, { recursive: true });
    const [out] = await sdlc(['metrics', '--json']);
    expect(JSON.parse(out!)).toEqual({ error: expect.stringContaining(ledgerPath) });
    expect(process.exitCode).toBe(1);
  });

  it('reads a ledger of hostile lines, and says what it skipped', async () => {
    mkdirSync(join(root, '.sdlc', 'cache'), { recursive: true });
    writeFileSync(ledgerPath, `${'x'.repeat(200_000)}\n\u0000\u0001\n{"v":1,"type":"review"}\n{"__proto__":{"a":1}}\n`);
    const [text] = await sdlc(['metrics']);
    expect(text).toContain('no records');
    expect(text).toContain('skipped 4 unreadable line(s)');
    expect(text!.length).toBeLessThan(2000);
  });
});

describe('registration', () => {
  it('adds record and resolve to review, origin to task, and ruling, metrics, reflect, lesson, gate, improve and experiment at the top, and keeps the commands that were there', () => {
    const program = new Command();
    registerReviewCommand(program, () => {
      throw new Error('no tracker');
    });
    registerTaskCommand(program, () => {
      throw new Error('no tracker');
    });
    const before = program.commands.map(command => command.name());
    registerExperienceCommands(program, { repoRoot: () => root, now, out: () => undefined, cwd: work });
    const names = (command: Command): string[] => command.commands.map(sub => sub.name());
    expect(program.commands.map(command => command.name())).toEqual([...before, 'ruling', 'metrics', 'reflect', 'lesson', 'gate', 'improve', 'experiment']);
    expect(names(program.commands.find(command => command.name() === 'review')!)).toEqual(['handoff', 'record', 'resolve']);
    expect(names(program.commands.find(command => command.name() === 'task')!)).toEqual(expect.arrayContaining(['new', 'pull', 'origin']));
    expect(names(program.commands.find(command => command.name() === 'ruling')!)).toEqual(['add']);
    expect(names(program.commands.find(command => command.name() === 'reflect')!)).toEqual(['due']);
    expect(names(program.commands.find(command => command.name() === 'lesson')!)).toEqual(['check', 'add', 'for', 'retire']);
    expect(names(program.commands.find(command => command.name() === 'gate')!)).toEqual(['audit']);
    expect(names(program.commands.find(command => command.name() === 'improve')!)).toEqual(['scan']);
    expect(names(program.commands.find(command => command.name() === 'experiment')!)).toEqual(['init', 'packet', 'submit', 'judge', 'decide']);
  });

  it('makes review and task when they were not registered', () => {
    const program = new Command();
    registerExperienceCommands(program, { repoRoot: () => root, now, out: () => undefined, cwd: work });
    expect(program.commands.map(command => command.name()).sort()).toEqual(['experiment', 'gate', 'improve', 'lesson', 'metrics', 'reflect', 'review', 'ruling', 'task']);
  });
});

describe('the tracker', () => {
  it('is never asked for: every command above ran with a tracker that fails when asked', async () => {
    const { findings } = await recordReview();
    await sdlc(['review', 'resolve', '7', findings[0]!.id, '--status', 'fixed']);
    await sdlc(['ruling', 'add', '7', '--text', 'T', '--cost', 'low']);
    await sdlc(['task', 'origin', '12', '--caused-by', '7']);
    await sdlc(['metrics']);
    expect((await readLedger(root)).records).toHaveLength(6);
  });
});
