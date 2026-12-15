import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isolatedEnv } from '../support/gitRepo.js';

const run = promisify(execFile);
const cliPath = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'dist', 'cli.js');

const WORKTREES = 3;
const PROCESSES_PER_WORKTREE = 2;
const REVIEWS_PER_PROCESS = 10;
const FINDINGS_PER_REVIEW = 2;
const PROCESSES = WORKTREES * PROCESSES_PER_WORKTREE;

const TWO_FINDINGS = [
  { severity: 'important', title: 'Lost update when two writers flush', paths: ['src/a.ts'], category: 'concurrency' },
  { severity: 'minor', title: 'Typo in a message', paths: ['src/b.ts'] },
];

interface Totals {
  total: { live: { reviews: number; findings: { total: number } } };
  skipped: unknown[];
  repeats: number;
}

// Several real processes appending to one file: the built CLI in three linked worktrees of one repository, as the contributors' agents run it.
describe.skipIf(process.platform === 'win32')('the ledger written by several processes at once (built CLI)', () => {
  let base: string;
  let main: string;
  let worktrees: string[];
  let findingsFile: string;
  let env: NodeJS.ProcessEnv;

  const git = (cwd: string, ...args: string[]): string =>
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', ...args], { cwd, env, encoding: 'utf8' });

  /** `sdlc <args>` in `cwd`, with the switch on; rejects when it exits with a failure. */
  const sdlc = async (cwd: string, args: string[]): Promise<string> => (await run(process.execPath, [cliPath, ...args], { cwd, env, encoding: 'utf8' })).stdout;

  const ledgerLines = (): string[] => readFileSync(join(main, '.sdlc', 'cache', 'ledger.jsonl'), 'utf8').split('\n');
  /**
   * The lines that hold a record. A process that finds the tail of another's write in flight takes it for a torn line and starts with a line feed, which
   * leaves an empty line between two batches (see `appendRecords`): no record is lost or torn, but the number of all lines depends on the timing.
   */
  const recordLines = (): string[] => ledgerLines().filter(line => line !== '');

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'sdlc-concurrent-')));
    env = { ...isolatedEnv(join(base, 'home')), SDLC_EXPERIENCE: '1' };
    main = join(base, 'main');
    mkdirSync(main);
    git(main, 'init', '-q');
    git(main, 'symbolic-ref', 'HEAD', 'refs/heads/main');
    writeFileSync(join(main, 'a.txt'), 'a');
    git(main, 'add', '-A');
    git(main, 'commit', '-q', '-m', 'init');
    worktrees = Array.from({ length: WORKTREES }, (_, index) => {
      const path = join(base, `wt${index}`);
      git(main, 'worktree', 'add', '-q', '-b', `task/${index}`, path);
      return path;
    });
    // The findings file is outside every repository, so that nothing but the ledger is written in them.
    findingsFile = join(base, 'findings.json');
    writeFileSync(findingsFile, JSON.stringify(TWO_FINDINGS));
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  it('keeps every record of six processes in three worktrees, in the ledger of the main checkout only', async () => {
    const chains = worktrees.flatMap((cwd, tree) =>
      Array.from({ length: PROCESSES_PER_WORKTREE }, async (_, copy) => {
        // Each review has a step of its own, so that none of them is the same event as another.
        for (let n = 0; n < REVIEWS_PER_PROCESS; n++) {
          await sdlc(cwd, ['review', 'record', '7', '--kind', 'task', '--verdict', 'changes', '--step', `wt${tree}-p${copy}-n${n}`, '--findings', findingsFile]);
        }
      }),
    );
    await Promise.all(chains);

    const reviews = PROCESSES * REVIEWS_PER_PROCESS;
    const findings = reviews * FINDINGS_PER_REVIEW;
    for (const path of worktrees) expect(existsSync(join(path, '.sdlc'))).toBe(false);
    expect(ledgerLines().at(-1)).toBe('');
    const records = recordLines();
    expect(records).toHaveLength(reviews + findings);
    for (const line of records) expect(() => JSON.parse(line)).not.toThrow();

    const metrics = JSON.parse(await sdlc(main, ['metrics', '--json'])) as Totals;
    expect(metrics.total.live.reviews).toBe(reviews);
    expect(metrics.total.live.findings.total).toBe(findings);
    expect(metrics.skipped).toEqual([]);
    expect(metrics.repeats).toBe(0);
    // Read from a worktree it is the same ledger.
    expect(JSON.parse(await sdlc(worktrees[0]!, ['metrics', '--json']))).toEqual(metrics);
  }, 120_000);

  it('counts a review that two processes record at the same time once, and every id they printed still closes its finding', async () => {
    const record = (cwd: string): Promise<string> =>
      sdlc(cwd, ['review', 'record', '9', '--kind', 'final', '--verdict', 'changes', '--head', 'a'.repeat(40), '--findings', findingsFile, '--json']);
    const [first, second] = await Promise.all([record(worktrees[0]!), record(worktrees[1]!)]);

    // One of them wrote it, or both did before either saw the other's lines: the ledger reads it as one event either way.
    const printed = [first, second].map(text => JSON.parse(text) as { result: string; review: string; findings: string[] });
    expect(printed.map(each => each.result)).toContain('recorded');
    const metrics = JSON.parse(await sdlc(main, ['metrics', '--json'])) as Totals & { tasks: { issue: number; live: { openFindings: number } }[] };
    expect(metrics.total.live.reviews).toBe(1);
    expect(metrics.total.live.findings.total).toBe(FINDINGS_PER_REVIEW);
    expect(metrics.skipped).toEqual([]);
    for (const line of recordLines()) expect(() => JSON.parse(line)).not.toThrow();

    // Which copy the ledger keeps depends on the timing: A racing duplicate with an earlier time takes the place of the one that printed its ids.
    // So what is asserted is that whatever either process printed still works: every printed finding id is accepted and closes the finding it stands for.
    const ids = printed.flatMap(each => each.findings);
    expect(ids).toHaveLength(2 * FINDINGS_PER_REVIEW);
    for (const id of ids) {
      const result = JSON.parse(await sdlc(worktrees[2]!, ['review', 'resolve', '9', id, '--status', 'fixed', '--json'])) as { result: string };
      expect(['recorded', 'already recorded']).toContain(result.result);
    }
    const after = JSON.parse(await sdlc(main, ['metrics', '--json'])) as typeof metrics;
    expect(after.tasks.find(task => task.issue === 9)!.live.openFindings).toBe(0);
    // Each finding is resolved once, however many ids it was printed under.
    const stored = recordLines().map(line => JSON.parse(line) as { type: string; finding?: string });
    const resolutions = stored.filter(record => record.type === 'resolution');
    expect(resolutions).toHaveLength(FINDINGS_PER_REVIEW);
    expect(new Set(resolutions.map(record => record.finding)).size).toBe(FINDINGS_PER_REVIEW);
    for (const resolution of resolutions) expect(stored.some(record => record.type === 'finding' && (record as { id?: string }).id === resolution.finding)).toBe(true);
  }, 60_000);
});
