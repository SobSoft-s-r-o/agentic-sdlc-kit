import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildProgram } from '../../src/cli.js';
import {
  describePlanned,
  describeRan,
  gatePlan,
  gateRun,
  type GateContext,
  type GateRunner,
} from '../../src/commands/gate.js';
import { loadConfig, typeRegistry, type Config } from '../../src/config/schema.js';
import { newTask } from '../../src/core/stateMachine.js';
import type { QualityConfig, TaskState } from '../../src/core/types.js';
import { GhError } from '../../src/github/gh.js';
import { createGitRunner, type GitRunner } from '../../src/install/provision.js';
import { FakeTracker } from '../support/fakeTracker.js';
import { createTestRepo, isolatedEnv, type TestRepo } from '../support/gitRepo.js';

const NOW = '2026-06-01T00:00:00.000Z';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const VALID_PATH = join(ROOT, 'tests/fixtures/config/valid.yaml');
const VALID = loadConfig(VALID_PATH);

const QUALITY: QualityConfig = {
  always: ['tsc'],
  fullWhen: ['package.json'],
  skip: ['docs/**', '**/*.md'],
  scopes: [
    {
      name: 'core',
      paths: ['src/core/**', 'tests/core/**'],
      unit: ['vitest run tests/core'],
      integration: [],
      e2e: ['e2e core'],
    },
    { name: 'hooks', paths: ['src/hooks/**'], unit: ['vitest related {changed}'], integration: [], e2e: [] },
  ],
  gates: { task: ['unit', 'integration', 'e2e'], release: ['unit', 'integration', 'e2e'] },
};

/** `VALID` (quality_gate `npm test`) with the scoped gate of `QUALITY`. */
const VALID_QUALITY: Config = { ...VALID, quality: QUALITY };

interface Harness {
  repo: TestRepo;
  tracker: FakeTracker;
  ctx: GateContext;
  /** What `ctx.out` printed. */
  out: unknown[];
  /** The exit codes `runGate` returns, in order; once empty it returns 0. */
  exits: number[];
  runGate: ReturnType<typeof vi.fn<GateRunner>>;
  /** The commands `runGate` was called with. */
  commands(): string[];
  /** Commits `path` on the checked-out branch and returns the new commit. */
  change(path: string, content?: string): string;
  /** The full commit id of `rev`. */
  sha(rev: string): string;
  /** The recorded gate runs of task #7. */
  gates(): Promise<TaskState['gates']>;
}

const cleanups: (() => void)[] = [];
let exitCode: typeof process.exitCode;
beforeEach(() => {
  exitCode = process.exitCode;
});
afterEach(() => {
  process.exitCode = exitCode;
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.unstubAllEnvs();
});

/**
 * A repository with one commit on `main` (`README.md`, `src/core/a.ts`), `origin/main` set to it, and the
 * checked-out branch `task/7-x`; task #7, a feature in implementation, is tracked by a `FakeTracker`.
 */
function setup(cfg: Config = VALID_QUALITY): Harness {
  const repo = createTestRepo();
  cleanups.push(() => repo.cleanup());
  repo.write('README.md', 'one\n');
  repo.write('src/core/a.ts', 'export const a = 1;\n');
  repo.commit('init');
  repo.git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  repo.git('checkout', '-q', '-b', 'task/7-x');

  const tracker = new FakeTracker();
  tracker.owners = [...cfg.owners];
  tracker.seedTask({
    ...newTask({ issue: 7, type: typeRegistry(cfg).get('feature')!, summary: 'Scoped gate', now: NOW }),
    phase: 'implementation',
  });
  const out: unknown[] = [];
  const exits: number[] = [];
  const runGate = vi.fn<GateRunner>(async () => exits.shift() ?? 0);
  const ctx: GateContext = {
    tracker,
    cfg,
    now: () => NOW,
    out: data => out.push(data),
    git: createGitRunner(repo.root),
    runGate,
  };
  const sha = (rev: string): string => repo.git('rev-parse', rev).trim();
  return {
    repo,
    tracker,
    ctx,
    out,
    exits,
    runGate,
    commands: () => runGate.mock.calls.map(([command]) => command),
    change: (path, content = 'changed\n') => {
      repo.write(path, content);
      repo.commit(`change ${path}`);
      return sha('HEAD');
    },
    sha,
    gates: async () => (await tracker.getTask(7)).state.gates,
  };
}

/** Moves `src/core/a.ts` to `src/hooks/a.ts` in one commit, which `--no-renames` lists as a deletion and an addition. */
function moveCoreToHooks(h: Harness): void {
  mkdirSync(join(h.repo.root, 'src/hooks'), { recursive: true });
  renameSync(join(h.repo.root, 'src/core/a.ts'), join(h.repo.root, 'src/hooks/a.ts'));
  h.repo.commit('move a');
}

/** The error `promise` rejects with. */
async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error('expected the promise to reject');
}

const NOTHING = 'no quality gate is configured: add quality_gate to sdlc.config.yaml';

describe('gatePlan', () => {
  it('plans the scoped checks of a task branch', async () => {
    const h = setup();
    const base = h.sha('main');
    const head = h.change('src/core/a.ts');

    const planned = await gatePlan(h.ctx, { task: 7 });

    expect(planned.plan).toMatchObject({ gate: 'task', mode: 'scoped', scopes: [{ name: 'core', files: ['src/core/a.ts'] }] });
    expect(planned.plan.commands.map(c => c.command)).toEqual(['tsc', 'vitest run tests/core', 'e2e core']);
    expect(planned).toMatchObject({ base, head, issue: 7 });
    expect(h.runGate).not.toHaveBeenCalled();
  });

  it('passes a file name with a space and a quote as one argument', async () => {
    const h = setup();
    h.change("src/hooks/a b's.ts");

    const planned = await gatePlan(h.ctx, { task: 7 });

    expect(planned.plan.commands.at(-1)?.command).toBe("vitest related 'src/hooks/a b'\\''s.ts'");
  });

  it('reads a file name with non-ASCII characters and double quotes as it is', async () => {
    const h = setup();
    h.change('src/hooks/é "x".ts');

    const planned = await gatePlan(h.ctx, { task: 7 });

    expect(planned.plan.scopes).toEqual([{ name: 'hooks', files: ['src/hooks/é "x".ts'] }]);
    expect(planned.plan.commands.at(-1)?.command).toBe(`vitest related 'src/hooks/é "x".ts'`);
  });

  it('counts a rename in both scopes', async () => {
    const h = setup();
    moveCoreToHooks(h);

    const planned = await gatePlan(h.ctx, { task: 7 });

    expect(planned.plan.scopes.map(scope => scope.name)).toEqual(['core', 'hooks']);
    // The old path no longer exists at head, so only the new one is handed to the command.
    expect(planned.plan.commands.map(c => c.command)).toContain("vitest related 'src/hooks/a.ts'");
  });

  it('plans from a list of files without git', async () => {
    const h = setup();
    const git: GitRunner = async () => {
      throw new Error('git must not be called');
    };

    const planned = await gatePlan({ ...h.ctx, git }, { files: ['./src/core/a.ts', 'src/hooks/b.ts'] });

    expect(planned.plan.gate).toBe('task');
    expect(planned.plan.scopes.map(scope => scope.name)).toEqual(['core', 'hooks']);
    expect(planned.plan.scopes[0]?.files).toEqual(['src/core/a.ts']);
    expect(planned).toMatchObject({ base: '', head: '' });
  });

  it('leaves the {base} and {head} placeholders as written when it plans from files', async () => {
    const quality = { ...QUALITY, always: ['lint --from {base} --to {head}'] };
    const h = setup({ ...VALID, quality });
    const git: GitRunner = async () => {
      throw new Error('git must not be called');
    };

    const planned = await gatePlan({ ...h.ctx, git }, { files: ['src/core/a.ts'] });

    expect(planned.plan.commands[0]?.command).toBe('lint --from {base} --to {head}');
  });

  it('fills {base} and {head} with the commits of a task', async () => {
    const quality = { ...QUALITY, always: ['lint --from {base} --to {head}'] };
    const h = setup({ ...VALID, quality });
    const base = h.sha('main');
    const head = h.change('src/core/a.ts');

    const planned = await gatePlan(h.ctx, { task: 7 });

    expect(planned.plan.commands[0]?.command).toBe(`lint --from ${base} --to ${head}`);
  });

  it('refuses two selectors', async () => {
    const h = setup();

    await expect(gatePlan(h.ctx, { task: 7, files: ['a'] })).rejects.toThrow(/give --task/);
  });

  it('refuses no selector', async () => {
    const h = setup();

    await expect(gatePlan(h.ctx, {})).rejects.toThrow(
      'give --task <issue>, --range <base>..<head> or --files <path...>',
    );
  });

  it('uses the release gate for a range and the one that is asked for', async () => {
    const h = setup();
    h.change('src/core/a.ts');

    expect((await gatePlan(h.ctx, { range: 'origin/main..HEAD' })).plan.gate).toBe('release');
    expect((await gatePlan(h.ctx, { range: 'origin/main..HEAD', gate: 'task' })).plan.gate).toBe('task');
    expect((await gatePlan(h.ctx, { task: 7, gate: 'release' })).plan.gate).toBe('release');
  });

  it('reads a range as the changes from the merge base of its two sides to the head', async () => {
    const h = setup();
    const base = h.sha('main');
    h.change('src/core/a.ts');
    const middle = h.change('src/hooks/b.ts');
    h.change('docs/c.md');

    const planned = await gatePlan(h.ctx, { range: 'origin/main..HEAD~1' });

    expect(planned).toMatchObject({ base, head: middle });
    expect(planned.plan.scopes.map(scope => scope.name)).toEqual(['core', 'hooks']);
    expect(planned.issue).toBeUndefined();
  });

  it('refuses a range without two dots, with a side missing, or with three dots', async () => {
    const h = setup();

    for (const range of ['origin/main', '..HEAD', 'origin/main..', 'origin/main...HEAD', '-x..HEAD']) {
      await expect(gatePlan(h.ctx, { range }), range).rejects.toThrow('--range needs <base>..<head>');
    }
  });

  it('names a revision of a range that is not a commit', async () => {
    const h = setup();

    await expect(gatePlan(h.ctx, { range: 'nope..HEAD' })).rejects.toThrow(/nope/);
  });

  it('refuses on another branch', async () => {
    const h = setup();
    h.repo.git('checkout', '-q', 'main');

    await expect(gatePlan(h.ctx, { task: 7 })).rejects.toThrow('branch main is not the branch of #7: run this in the task\'s worktree');
  });

  it('reads a detached HEAD as one', async () => {
    const h = setup();
    h.repo.git('checkout', '-q', '--detach');

    await expect(gatePlan(h.ctx, { task: 7 })).rejects.toThrow('branch a detached HEAD is not the branch of #7');
  });

  it('says what to do without a merge base', async () => {
    const h = setup();
    h.repo.git('update-ref', '-d', 'refs/remotes/origin/main');

    await expect(gatePlan(h.ctx, { task: 7 })).rejects.toThrow(
      'no merge base with origin/main: run git fetch origin (a shallow clone needs git fetch --unshallow)',
    );
  });

  it('does not read the tracker', async () => {
    const h = setup();
    h.change('src/core/a.ts');
    h.tracker.failNext('getTask');

    await expect(gatePlan(h.ctx, { task: 7 })).resolves.toMatchObject({ issue: 7 });
  });

  it('runs the full gate for a config that has only quality_gate', async () => {
    const h = setup({ ...VALID, quality: undefined });
    h.change('src/core/a.ts');

    const planned = await gatePlan(h.ctx, { task: 7 });

    expect(planned.plan).toMatchObject({ mode: 'full', commands: [{ command: 'npm test', origin: 'full' }] });
  });

  it('fails when nothing is configured', async () => {
    const h = setup({ ...VALID, qualityGate: [], quality: undefined });
    h.change('src/core/a.ts');

    await expect(gatePlan(h.ctx, { task: 7 })).rejects.toThrow(NOTHING);
    await expect(gatePlan(h.ctx, { files: ['src/core/a.ts'] })).rejects.toThrow(NOTHING);
    await expect(gateRun(h.ctx, { task: 7 })).rejects.toThrow(NOTHING);
    expect(h.runGate).not.toHaveBeenCalled();
  });

  it('fails when the plan is the full gate and the full gate has no command', async () => {
    const empty = { ...QUALITY, always: [], fullWhen: [], skip: [], scopes: [] };
    const h = setup({ ...VALID, qualityGate: [], quality: empty });
    h.change('src/core/a.ts');

    await expect(gatePlan(h.ctx, { task: 7 })).rejects.toThrow(NOTHING);
    await expect(gateRun(h.ctx, { task: 7 })).rejects.toThrow(NOTHING);
    expect(h.runGate).not.toHaveBeenCalled();
    expect(await h.gates()).toBeUndefined();
  });
});

describe('gateRun', () => {
  it('runs the commands in order and records a pass', async () => {
    const h = setup();
    const head = h.change('src/core/a.ts');
    const base = h.sha('main');

    const ran = await gateRun(h.ctx, { task: 7 });

    expect(h.commands()).toEqual(['tsc', 'vitest run tests/core', 'e2e core']);
    expect(ran).toMatchObject({ passed: true, recorded: true });
    expect(ran.results.map(r => [r.command, r.exitCode])).toEqual([
      ['tsc', 0],
      ['vitest run tests/core', 0],
      ['e2e core', 0],
    ]);
    expect(ran.recordError).toBeUndefined();
    expect(await h.gates()).toEqual([
      { gate: 'task', head, base, mode: 'scoped', scopes: ['core'], levels: ['unit', 'e2e'], passed: true, at: NOW },
    ]);
  });

  it('times each command', async () => {
    const h = setup();
    h.change('src/core/a.ts');

    const ran = await gateRun(h.ctx, { task: 7 });

    for (const result of ran.results) {
      expect(Number.isFinite(result.durationMs)).toBe(true);
      expect(result.durationMs).toBeGreaterThanOrEqual(0);
    }
  });

  it('stops at the first failure and records it', async () => {
    const h = setup();
    h.change('src/core/a.ts');
    h.exits.push(0, 2);

    const ran = await gateRun(h.ctx, { task: 7 });

    expect(h.runGate).toHaveBeenCalledTimes(2);
    expect(ran).toMatchObject({ passed: false, recorded: true });
    expect(ran.results.map(r => r.exitCode)).toEqual([0, 2]);
    expect((await h.gates())?.map(record => record.passed)).toEqual([false]);
  });

  it('--keep-going runs them all', async () => {
    const h = setup();
    h.change('src/core/a.ts');
    h.exits.push(0, 2);

    const ran = await gateRun(h.ctx, { task: 7, keepGoing: true });

    expect(h.runGate).toHaveBeenCalledTimes(3);
    expect(ran.passed).toBe(false);
    expect(ran.results.map(r => r.exitCode)).toEqual([0, 2, 0]);
  });

  it('fails when the last command fails, with nothing left out', async () => {
    const h = setup();
    h.change('src/core/a.ts');
    h.exits.push(0, 0, 1);

    const ran = await gateRun(h.ctx, { task: 7 });

    expect(ran.passed).toBe(false);
    expect(ran.results).toHaveLength(3);
  });

  it('a second run on the same commit replaces the record', async () => {
    const h = setup();
    h.change('src/core/a.ts');
    h.exits.push(0, 2);

    await gateRun(h.ctx, { task: 7 });
    await gateRun(h.ctx, { task: 7 });

    const gates = await h.gates();
    expect(gates).toHaveLength(1);
    expect(gates?.[0]?.passed).toBe(true);
  });

  it('counts a rename in both scopes', async () => {
    const h = setup();
    moveCoreToHooks(h);

    await gateRun(h.ctx, { task: 7 });

    expect((await h.gates())?.[0]?.scopes).toEqual(['core', 'hooks']);
  });

  it('refuses on another branch', async () => {
    const h = setup();
    h.repo.git('checkout', '-q', 'main');

    await expect(gateRun(h.ctx, { task: 7 })).rejects.toThrow(/is not the branch of #7/);
    expect(h.runGate).not.toHaveBeenCalled();
  });

  it('refuses a dirty checkout', async () => {
    const h = setup();
    h.change('src/core/a.ts');
    h.repo.write('src/core/a.ts', 'edited but not committed\n');

    await expect(gateRun(h.ctx, { task: 7 })).rejects.toThrow(
      'uncommitted changes in tracked files: commit them first, the gate records the commit it tested',
    );
    expect(h.runGate).not.toHaveBeenCalled();
    await expect(gatePlan(h.ctx, { task: 7 })).resolves.toMatchObject({ issue: 7 });
  });

  it('refuses an untracked file that is not ignored, and names up to three', async () => {
    const h = setup();
    h.change('src/core/a.ts');
    h.repo.write('notes.txt', 'not tracked\n');

    await expect(gateRun(h.ctx, { task: 7 })).rejects.toThrow(
      'untracked files (notes.txt): commit them or add them to .gitignore first, the gate records the commit it tested',
    );
    expect(h.runGate).not.toHaveBeenCalled();

    for (const name of ['b.txt', 'c.txt', 'd.txt']) h.repo.write(name, 'x\n');
    await expect(gateRun(h.ctx, { task: 7 })).rejects.toThrow(/^untracked files \(b\.txt, c\.txt, d\.txt, \.\.\.\): commit them/);
    // gatePlan does not look at the checkout.
    await expect(gatePlan(h.ctx, { task: 7 })).resolves.toMatchObject({ issue: 7 });
  });

  it('names a file in an untracked directory by the directory, and escapes control characters', async () => {
    const h = setup();
    h.change('src/core/a.ts');
    h.repo.write('scratch/inner\u001b[31m.txt', 'x\n');

    await expect(gateRun(h.ctx, { task: 7 })).rejects.toThrow('untracked files (scratch/): commit them');
    h.repo.write('esc\u001b[31m.txt', 'x\n');
    const failure = await rejection(gateRun(h.ctx, { task: 7 }));
    expect(failure.message).toContain('esc\\x1b[31m.txt');
    expect(failure.message).not.toContain('\u001b');
  });

  it('does not mind an ignored file', async () => {
    const h = setup();
    h.change('src/core/a.ts');
    appendFileSync(join(h.repo.root, '.git/info/exclude'), 'ignored.txt\n');
    h.repo.write('ignored.txt', 'not tracked, and ignored\n');

    await expect(gateRun(h.ctx, { task: 7 })).resolves.toMatchObject({ passed: true, recorded: true });
  });

  it('fails the run and records it as failed when a check leaves an untracked file', async () => {
    const h = setup();
    const head = h.change('src/core/a.ts');
    h.runGate.mockImplementationOnce(async () => {
      h.repo.write('made-by-the-check.txt', 'x\n');
      return 0;
    });

    const ran = await gateRun(h.ctx, { task: 7 });

    expect(h.runGate).toHaveBeenCalledTimes(3);
    expect(ran).toMatchObject({ passed: false, checkoutChanged: true, recorded: true, checkoutChange: 'made-by-the-check.txt' });
    expect(ran.results.map(result => result.exitCode)).toEqual([0, 0, 0]);
    expect(await h.gates()).toMatchObject([{ head, passed: false }]);
    expect(describeRan(ran)).toContain(
      'the checks changed the checkout (made-by-the-check.txt): commit or discard the changes and run the gate again',
    );
  });

  it('fails the run when a check modifies a tracked file, and names the first path with ... for more', async () => {
    const h = setup();
    h.change('src/core/a.ts');
    h.runGate.mockImplementationOnce(async () => {
      h.repo.write('README.md', 'edited by the check\n');
      h.repo.write('src/core/a.ts', 'edited by the check\n');
      return 0;
    });

    const ran = await gateRun(h.ctx, { task: 7 });

    expect(ran).toMatchObject({ passed: false, checkoutChanged: true, checkoutChange: 'README.md, ...' });
    expect(describeRan(ran)).toContain('the checks changed the checkout (README.md, ...): commit or discard');
  });

  it('fails the run when a check moves HEAD, and records the commit that was tested', async () => {
    const h = setup();
    const head = h.change('src/core/a.ts');
    let moved = '';
    h.runGate.mockImplementationOnce(async () => {
      h.repo.write('src/core/b.ts', 'committed by the check\n');
      h.repo.commit('by the check');
      moved = h.sha('HEAD');
      return 0;
    });

    const ran = await gateRun(h.ctx, { task: 7 });

    expect(ran).toMatchObject({ passed: false, checkoutChanged: true, recorded: true, head });
    expect(ran.checkoutChange).toBe(`HEAD moved to ${moved.slice(0, 12)}`);
    expect(await h.gates()).toMatchObject([{ head, passed: false }]);
    expect(describeRan(ran)).toContain(
      `the checks changed the checkout (HEAD moved to ${moved.slice(0, 12)}): commit or discard the changes and run the gate again`,
    );
  });

  it('rejects when a command cannot be started, and records nothing', async () => {
    const h = setup();
    h.change('src/core/a.ts');
    h.runGate.mockImplementationOnce(async () => 0);
    h.runGate.mockImplementationOnce(async () => {
      throw new Error('spawn /bin/sh ENOENT');
    });

    await expect(gateRun(h.ctx, { task: 7 })).rejects.toThrow(
      'gate command could not run: spawn /bin/sh ENOENT; nothing was recorded',
    );

    expect(h.runGate).toHaveBeenCalledTimes(2);
    expect(await h.gates()).toBeUndefined();
    expect(h.tracker.writes).toBe(0);
  });

  it('names a reason that is not an Error too', async () => {
    const h = setup();
    h.change('src/core/a.ts');
    h.runGate.mockImplementationOnce(async () => {
      throw 'no shell';
    });

    await expect(gateRun(h.ctx, { task: 7 })).rejects.toThrow('gate command could not run: no shell; nothing was recorded');
  });

  it('prints the refusal and exits 1 when a command cannot be started', async () => {
    const h = setup();
    h.change('src/core/a.ts');
    h.runGate.mockImplementationOnce(async () => {
      throw new Error('spawn /bin/sh ENOENT');
    });
    const errors: string[] = [];
    h.ctx.err = text => errors.push(text);

    await buildProgram({ makeGateContext: () => h.ctx }).parseAsync(['gate', 'run', '--task', '7'], { from: 'user' });

    expect(process.exitCode).toBe(1);
    expect(h.out).toEqual([]);
    expect(errors.join('\n')).toContain('gate command could not run: spawn /bin/sh ENOENT; nothing was recorded');
  });

  it('does not flag a run that left the checkout as it was', async () => {
    const h = setup();
    h.change('src/core/a.ts');

    const ran = await gateRun(h.ctx, { task: 7 });

    expect(ran.passed).toBe(true);
    expect(ran.checkoutChanged).toBeUndefined();
    expect(ran.checkoutChange).toBeUndefined();
    expect(describeRan(ran)).not.toContain('changed the checkout');
  });

  it('reads the checkout again only when a command ran', async () => {
    const h = setup();
    const calls: string[][] = [];
    const git: GitRunner = args => {
      calls.push(args);
      return h.ctx.git(args);
    };
    const statusCalls = (): number => calls.filter(call => call[0] === 'status').length;

    h.change('docs/a.md');
    await gateRun({ ...h.ctx, git }, { task: 7 });
    expect(statusCalls()).toBe(1);

    h.change('src/core/a.ts');
    calls.length = 0;
    await gateRun({ ...h.ctx, git }, { task: 7 });
    expect(statusCalls()).toBe(2);
  });

  it('says what to do without a merge base', async () => {
    const h = setup();
    h.repo.git('update-ref', '-d', 'refs/remotes/origin/main');

    await expect(gateRun(h.ctx, { task: 7 })).rejects.toThrow(/git fetch origin/);
  });

  it('a range records nothing and defaults to the release gate', async () => {
    const h = setup();
    h.change('src/core/a.ts');

    const ran = await gateRun(h.ctx, { range: 'origin/main..HEAD' });

    expect(ran.plan.gate).toBe('release');
    expect(ran.passed).toBe(true);
    expect(ran.recorded).toBeUndefined();
    expect(ran.recordError).toBeUndefined();
    expect(ran.issue).toBeUndefined();
    expect(h.runGate).toHaveBeenCalledTimes(3);
    expect(await h.gates()).toBeUndefined();
    expect(h.tracker.writes).toBe(0);
  });

  it('a range whose head is not HEAD is refused for run, not for plan', async () => {
    const h = setup();
    h.change('src/core/a.ts');
    const earlier = h.sha('HEAD');
    h.change('src/core/b.ts');
    const range = 'origin/main..HEAD~1';

    await expect(gatePlan(h.ctx, { range })).resolves.toMatchObject({ head: earlier });
    await expect(gateRun(h.ctx, { range })).rejects.toThrow(
      `the gate tests the checkout: check out ${earlier.slice(0, 12)} first`,
    );
    expect(h.runGate).not.toHaveBeenCalled();
  });

  it('refuses two selectors and none', async () => {
    const h = setup();

    await expect(gateRun(h.ctx, { task: 7, range: 'origin/main..HEAD' })).rejects.toThrow(
      'give --task <issue> or --range <base>..<head>',
    );
    await expect(gateRun(h.ctx, {})).rejects.toThrow('give --task <issue> or --range <base>..<head>');
  });

  it('skips a docs-only change and records the pass', async () => {
    const h = setup();
    h.change('docs/a.md');

    const ran = await gateRun(h.ctx, { task: 7 });

    expect(h.runGate).not.toHaveBeenCalled();
    expect(ran).toMatchObject({ passed: true, recorded: true, results: [] });
    expect(ran.plan.mode).toBe('skipped');
    expect(await h.gates()).toMatchObject([{ mode: 'skipped', scopes: [], levels: [], passed: true }]);
  });

  it('records a pass of the full gate with no scopes', async () => {
    const h = setup({ ...VALID, quality: undefined });
    h.change('src/core/a.ts');

    const ran = await gateRun(h.ctx, { task: 7 });

    expect(h.commands()).toEqual(['npm test']);
    expect(ran.passed).toBe(true);
    expect(await h.gates()).toMatchObject([{ mode: 'full', scopes: [], levels: [], passed: true }]);
  });

  it('reports a record that could not be written when the task is not tracked', async () => {
    const h = setup();
    h.repo.git('checkout', '-q', '-b', 'task/8-y');
    h.change('src/core/a.ts');

    const ran = await gateRun(h.ctx, { task: 8 });

    expect(ran).toMatchObject({ passed: true, recorded: false });
    expect(ran.recordError).toMatch(/#8/);
  });
});

describe('the summary', () => {
  it('prints the verdict, the reason, the commands and where it was recorded', async () => {
    const h = setup();
    const base = h.sha('main');
    const head = h.change('src/core/a.ts');
    h.exits.push(0, 2);

    const text = describeRan(await gateRun(h.ctx, { task: 7 }));

    const lines = text.split('\n');
    expect(lines[0]).toBe(`gate task: scoped (core) on ${head.slice(0, 12)} against ${base.slice(0, 12)}: FAILED`);
    expect(lines[1]).toBe('changes are in core');
    expect(lines[2]).toMatch(/^ {2}tsc: exit 0, \d+\.\ds$/);
    expect(lines[3]).toMatch(/^ {2}vitest run tests\/core: exit 2, \d+\.\ds$/);
    expect(lines[4]).toBe('  e2e core: not run');
    expect(lines.at(-1)).toBe('recorded on #7');
  });

  it('says that nothing was recorded for a range', async () => {
    const h = setup();
    const base = h.sha('main');
    const head = h.change('src/core/a.ts');

    const text = describeRan(await gateRun(h.ctx, { range: 'origin/main..HEAD' }));

    expect(text.split('\n')[0]).toBe(`gate release: scoped (core) on ${head.slice(0, 12)} against ${base.slice(0, 12)}: passed`);
    expect(text).not.toContain('recorded');
    expect(text).not.toContain('RECORDED');
  });

  it('names the skipped mode without scopes', async () => {
    const h = setup();
    const base = h.sha('main');
    const head = h.change('docs/a.md');

    const text = describeRan(await gateRun(h.ctx, { task: 7 }));

    expect(text.split('\n')[0]).toBe(`gate task: skipped on ${head.slice(0, 12)} against ${base.slice(0, 12)}: passed`);
    expect(text).toContain('every changed file is skipped');
  });

  it('describes a plan with its files by scope, the skipped files and the commands', async () => {
    const h = setup();
    const base = h.sha('main');
    h.change('src/core/a.ts');
    h.change('docs/b.md');

    const text = describePlanned(await gatePlan(h.ctx, { task: 7 }));

    expect(text).toBe(
      [
        `gate task: scoped (core) on ${h.sha('HEAD').slice(0, 12)} against ${base.slice(0, 12)}`,
        'changes are in core',
        'changed files:',
        '  core: src/core/a.ts',
        'skipped files: docs/b.md',
        'commands:',
        '  tsc',
        '  vitest run tests/core',
        '  e2e core',
      ].join('\n'),
    );
  });

  it('leaves out the commit of a plan made from files, and says when there is no command', async () => {
    const h = setup();

    const text = describePlanned(await gatePlan(h.ctx, { files: ['docs/a.md'] }));

    expect(text).toBe(['gate task: skipped', 'every changed file is skipped', 'skipped files: docs/a.md', 'commands: none'].join('\n'));
  });

  it('prints the summary and fails when the record cannot be written', async () => {
    const h = setup();
    h.change('src/core/a.ts');
    h.tracker.failNext('writeState');

    const ran = await gateRun(h.ctx, { task: 7 });
    expect(ran).toMatchObject({ passed: true, recorded: false });
    expect(ran.recordError).toContain('writeState failed for #7');
    // Not a failure to reach GitHub, so no advice to try again.
    expect(describeRan(ran).split('\n').at(-1)).toBe(`NOT RECORDED on #7: ${ran.recordError}`);

    h.tracker.failNext('writeState');
    const program = buildProgram({ makeGateContext: () => h.ctx });
    await program.parseAsync(['gate', 'run', '--task', '7'], { from: 'user' });

    expect(h.out.join('\n')).toContain('NOT RECORDED on #7');
    expect(process.exitCode).toBe(1);
  });
});

describe('the record of a run', () => {
  const run = async (h: Harness): Promise<void> => {
    await buildProgram({ makeGateContext: () => h.ctx }).parseAsync(['gate', 'run', '--task', '7'], { from: 'user' });
  };

  it('is recorded when only the board sync failed, and the exit code is by the checks', async () => {
    const h = setup();
    h.change('src/core/a.ts');
    h.tracker.failNext('syncFields');

    const ran = await gateRun(h.ctx, { task: 7 });

    expect(ran).toMatchObject({ passed: true, recorded: true });
    expect(ran.recordError).toContain('syncFields failed for #7');
    expect(describeRan(ran).split('\n').at(-1)).toBe(`recorded on #7; the board is not synced: ${ran.recordError}`);
    expect(await h.gates()).toMatchObject([{ passed: true }]);

    h.tracker.failNext('syncFields');
    await run(h);
    expect(process.exitCode).toBe(exitCode);
    expect(h.out.join('\n')).toContain('the board is not synced');
  });

  it('exits 1 for a failed check even when the record is there', async () => {
    const h = setup();
    h.change('src/core/a.ts');
    h.exits.push(2);
    h.tracker.failNext('syncFields');

    await run(h);

    expect(process.exitCode).toBe(1);
    expect(h.out.join('\n')).toContain('recorded on #7; the board is not synced');
  });

  it('is not recorded for a done task, and the summary does not say to try again', async () => {
    const h = setup();
    h.change('src/core/a.ts');
    const { state } = await h.tracker.getTask(7);
    await h.tracker.writeState(7, { ...state, status: 'done', phase: 'delivery', waitingOn: 'none', outcome: 'completed' });

    const ran = await gateRun(h.ctx, { task: 7 });

    expect(ran).toMatchObject({ passed: true, recorded: false });
    expect(ran.recordError).toContain('done task');
    const summary = describeRan(ran);
    expect(summary.split('\n').at(-1)).toBe(`NOT RECORDED on #7: ${ran.recordError}`);
    expect(summary).not.toContain('run it again');

    await run(h);
    expect(process.exitCode).toBe(1);
  });

  it('says to try again when GitHub could not be reached', async () => {
    const h = setup();
    h.change('src/core/a.ts');
    h.tracker.writeState = async () => {
      throw new GhError(['api', 'graphql'], 'dial tcp: could not resolve host: api.github.com');
    };

    const ran = await gateRun(h.ctx, { task: 7 });

    expect(ran).toMatchObject({ passed: true, recorded: false });
    expect(describeRan(ran).split('\n').at(-1)).toBe(
      `NOT RECORDED on #7: ${ran.recordError}; run it again when GitHub answers`,
    );
  });
});

describe('what the gate reads from git', () => {
  it('asks for the diff without hiding a submodule and with the revisions ended by --', async () => {
    const h = setup();
    const base = h.sha('main');
    const head = h.change('src/core/a.ts');
    const calls: string[][] = [];
    const git: GitRunner = args => {
      calls.push(args);
      return h.ctx.git(args);
    };

    await gatePlan({ ...h.ctx, git }, { task: 7 });

    expect(calls.filter(call => call[0] === 'diff')).toEqual([
      ['diff', '--name-only', '--no-renames', '--ignore-submodules=none', '-z', base, head, '--'],
    ]);
  });

  it('asks for the status ignoring the untracked files of submodules, before and after the commands', async () => {
    const h = setup();
    h.change('src/core/a.ts');
    const calls: string[][] = [];
    const git: GitRunner = args => {
      calls.push(args);
      return h.ctx.git(args);
    };

    await gateRun({ ...h.ctx, git }, { task: 7 });

    const status = ['status', '--porcelain', '-z', '--untracked-files=normal', '--ignore-submodules=untracked'];
    expect(calls.filter(call => call[0] === 'status')).toEqual([status, status]);
  });

  /** `setup()`, with a submodule `vendor/lib` that is already on `origin/main`. */
  function setupWithSubmodule(): Harness {
    const h = setup();
    const lib = createTestRepo();
    cleanups.push(() => lib.cleanup());
    lib.write('lib.txt', 'one\n');
    lib.commit('lib init');
    h.repo.git('-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib.root, 'vendor/lib');
    h.repo.commit('add submodule');
    h.repo.git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    return h;
  }

  it('does not mind an untracked file in a submodule, such as its build output', async () => {
    const h = setupWithSubmodule();
    h.change('src/core/a.ts');
    h.repo.write('vendor/lib/build.o', 'object code\n');

    await expect(gateRun(h.ctx, { task: 7 })).resolves.toMatchObject({ passed: true, recorded: true });
  });

  it('refuses a submodule that is at another commit than the one recorded, also when its config says ignore = all', async () => {
    const h = setupWithSubmodule();
    h.repo.git('config', 'submodule.vendor/lib.ignore', 'all');
    h.change('src/core/a.ts');
    h.repo.git('-C', 'vendor/lib', 'commit', '--allow-empty', '-q', '-m', 'moved on');

    await expect(gateRun(h.ctx, { task: 7 })).rejects.toThrow('uncommitted changes in tracked files');
    expect(h.runGate).not.toHaveBeenCalled();
  });

  /** A git runner that answers a task branch and the given `diff` output. */
  const stubGit =
    (diff: string): GitRunner =>
    async args => {
      const answers: Record<string, string> = {
        'symbolic-ref': 'refs/heads/task/7-x\n',
        'rev-parse': `${'a'.repeat(40)}\n`,
        'merge-base': `${'b'.repeat(40)}\n`,
        diff,
        'ls-tree': '',
      };
      return { stdout: answers[args[0] ?? ''] ?? '', stderr: '', code: 0 };
    };

  it('refuses a changed file name that is not valid UTF-8, for plan and for run', async () => {
    const h = setup();
    const git = stubGit('src/core/a.ts\0src/core/b\uFFFD.ts\0');

    await expect(gatePlan({ ...h.ctx, git }, { task: 7 })).rejects.toThrow(
      'a changed file name is not valid UTF-8 (src/core/b\uFFFD.ts): the gate cannot pass it to a command',
    );
    await expect(gateRun({ ...h.ctx, git }, { task: 7 })).rejects.toThrow(/is not valid UTF-8/);
    expect(h.runGate).not.toHaveBeenCalled();
  });

  it('escapes control characters in the name it refuses', async () => {
    const h = setup();
    const git = stubGit('src/\nb\uFFFD\u001b.ts\0');

    const failure = await rejection(gatePlan({ ...h.ctx, git }, { task: 7 }));

    expect(failure.message).toBe(
      'a changed file name is not valid UTF-8 (src/\\x0ab\uFFFD\\x1b.ts): the gate cannot pass it to a command',
    );
  });

  it('reads a task branch when a tag has the same name', async () => {
    const h = setup();
    h.change('src/core/a.ts');
    h.repo.git('tag', 'task/7-x');

    await expect(gatePlan(h.ctx, { task: 7 })).resolves.toMatchObject({ issue: 7 });
  });
});

describe('what the summary prints of a file name', () => {
  const WEIRD = 'src/hooks/a\nb\u001b[31m.ts';
  const SHOWN = 'src/hooks/a\\x0ab\\x1b[31m.ts';
  // `**` in a glob matches a newline too, so `src/hooks/**` owns the name.
  const setupWeird = (): Harness => setup();

  it('escapes control characters in a plan and keeps each command on one line', async () => {
    const h = setupWeird();
    h.change(WEIRD);
    h.change('docs/x\ny.md');

    const planned = await gatePlan(h.ctx, { task: 7 });
    const text = describePlanned(planned);

    expect(text.split('\n')).toEqual([
      `gate task: scoped (hooks) on ${planned.head.slice(0, 12)} against ${planned.base.slice(0, 12)}`,
      'changes are in hooks',
      'changed files:',
      `  hooks: ${SHOWN}`,
      'skipped files: docs/x\\x0ay.md',
      'commands:',
      '  tsc',
      `  vitest related '${SHOWN}'`,
    ]);
    expect(text).not.toContain('\u001b');
    // The data keeps the real name, for the JSON document.
    expect(planned.plan.scopes[0]?.files).toEqual([WEIRD]);
    expect(JSON.parse(JSON.stringify(planned)).plan.commands[1].command).toContain('\n');
  });

  it('escapes control characters in the reason', async () => {
    const h = setup();
    h.change('scripts/a\nb.sh');

    const text = describePlanned(await gatePlan(h.ctx, { task: 7 }));

    expect(text.split('\n')[1]).toBe('scripts/a\\x0ab.sh are in no scope');
  });

  it('escapes control characters in a run summary', async () => {
    const h = setupWeird();
    h.change(WEIRD);

    const text = describeRan(await gateRun(h.ctx, { task: 7 }));

    const lines = text.split('\n');
    expect(lines).toHaveLength(5);
    expect(lines[3]).toMatch(new RegExp(`^ {2}vitest related '${SHOWN.replace(/[\\[\].]/g, '\\$&')}': exit 0, `));
    expect(text).not.toContain('\u001b');
  });

  it('escapes DEL and the C1 range too, and leaves other characters alone', async () => {
    const h = setupWeird();
    h.change('src/hooks/\u007f\u0085é ü.ts');

    const text = describePlanned(await gatePlan(h.ctx, { task: 7 }));

    expect(text).toContain('  hooks: src/hooks/\\x7f\\x85é ü.ts');
  });
});

describe('sdlc gate', () => {
  const run = async (h: Harness, ...args: string[]): Promise<void> => {
    await buildProgram({ makeGateContext: () => h.ctx }).parseAsync(['gate', ...args], { from: 'user' });
  };

  it('runs and records through the command, and exits 0 on a pass', async () => {
    const h = setup();
    h.change('src/core/a.ts');

    await run(h, 'run', '--task', '7');

    expect(process.exitCode).toBe(exitCode);
    expect(String(h.out[0])).toContain('recorded on #7');
    expect((await h.gates())?.[0]?.passed).toBe(true);
  });

  it('exits 1 on a failed check', async () => {
    const h = setup();
    h.change('src/core/a.ts');
    h.exits.push(3);

    await run(h, 'run', '--task', '7');

    expect(process.exitCode).toBe(1);
    expect(String(h.out[0])).toContain('FAILED');
    expect(String(h.out[0])).toContain('recorded on #7');
  });

  it('exits 1 on a range whose head is not HEAD, and prints nothing to stdout', async () => {
    const h = setup();
    h.change('src/core/a.ts');
    h.change('src/core/b.ts');
    const errors: string[] = [];
    h.ctx.err = text => errors.push(text);

    await run(h, 'run', '--range', 'origin/main..HEAD~1');

    expect(process.exitCode).toBe(1);
    expect(h.out).toEqual([]);
    expect(errors.join('\n')).toContain('the gate tests the checkout');
  });

  it('plans with --files and prints JSON with --json', async () => {
    const h = setup();

    await run(h, 'plan', '--files', 'src/core/a.ts', 'src/hooks/b.ts', '--json');

    const printed = JSON.parse(String(h.out[0])) as { plan: { mode: string; scopes: { name: string }[] }; base: string };
    expect(printed.plan.mode).toBe('scoped');
    expect(printed.plan.scopes.map(scope => scope.name)).toEqual(['core', 'hooks']);
    expect(printed.base).toBe('');
  });

  it('plans a range with --gate', async () => {
    const h = setup();
    h.change('src/core/a.ts');

    await run(h, 'plan', '--range', 'origin/main..HEAD', '--gate', 'task');

    expect(String(h.out[0]).split('\n')[0]).toMatch(/^gate task: scoped \(core\) on [0-9a-f]{12} against [0-9a-f]{12}$/);
  });

  it('refuses a gate that is neither task nor release', async () => {
    const h = setup();
    const errors: string[] = [];
    h.ctx.err = text => errors.push(text);

    await run(h, 'plan', '--files', 'a', '--gate', 'nightly');

    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toContain('Invalid gate "nightly" (expected one of: task, release)');
  });

  it('refuses a task that is not a number', async () => {
    const h = setup();
    const errors: string[] = [];
    h.ctx.err = text => errors.push(text);

    await run(h, 'run', '--task', 'seven');

    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toContain('Invalid issue number "seven"');
  });
});

describe('sdlc gate, the built program', () => {
  // `tests/support/globalBuild.ts` builds `dist/cli.js` once before the run.
  const cli = join(ROOT, 'dist', 'cli.js');

  /** A repository whose config has the one gate command `gateCommand`, and a linked worktree on `task/7-x` with one commit in `sub/`. */
  function linkedWorktree(gateCommand: string): { cwd: string; env: NodeJS.ProcessEnv; head: string; base: string } {
    const repo = createTestRepo();
    cleanups.push(() => repo.cleanup());
    const config = readFileSync(VALID_PATH, 'utf8').replace('quality_gate: ["npm test"]', `quality_gate: [${JSON.stringify(gateCommand)}]`);
    repo.write('sdlc.config.yaml', config);
    repo.write('README.md', 'one\n');
    repo.commit('init');
    const base = repo.git('rev-parse', 'HEAD').trim();
    repo.git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    const worktree = join(dirname(repo.root), 'task-7');
    repo.git('worktree', 'add', '-q', '-b', 'task/7-x', worktree);
    mkdirSync(join(worktree, 'sub'));
    writeFileSync(join(worktree, 'sub', 'x.txt'), 'x\n');
    const inWorktree = (...args: string[]): string =>
      execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', ...args], { cwd: worktree, env: repo.env, encoding: 'utf8' });
    inWorktree('add', '-A');
    inWorktree('commit', '-q', '-m', 'change');
    return { cwd: join(worktree, 'sub'), env: repo.env, head: inWorktree('rev-parse', 'HEAD').trim(), base };
  }

  const sdlc = (args: string[], where: { cwd: string; env: NodeJS.ProcessEnv }) =>
    spawnSync(process.execPath, [cli, ...args], { cwd: where.cwd, env: where.env, encoding: 'utf8' });

  it('refuses outside a git repository', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sdlc-gate-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    // Without the GIT_* variables a git hook gives its children: a GIT_DIR would make this a repository.
    const result = sdlc(['gate', 'plan', '--files', 'a.ts'], { cwd: dir, env: isolatedEnv(join(dir, 'home')) });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Not inside a git repository: run sdlc gate from the task's worktree");
  });

  it('plans the branch of the linked worktree it runs in, also from a subdirectory', () => {
    const where = linkedWorktree('npm test');

    const result = sdlc(['gate', 'plan', '--task', '7', '--json'], where);

    expect(result.status, result.stderr).toBe(0);
    const printed = JSON.parse(result.stdout) as { head: string; issue: number; plan: { mode: string } };
    expect(printed).toMatchObject({ head: where.head, issue: 7, plan: { mode: 'full' } });
  });

  it('runs the commands at the root of the checkout, also from a subdirectory', () => {
    // True only where the config file is: the root of the worktree, not its `sub/` directory.
    const where = linkedWorktree('test -f sdlc.config.yaml');

    const result = sdlc(['gate', 'run', '--range', 'origin/main..HEAD'], where);

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(`gate release: full on ${where.head.slice(0, 12)} against ${where.base.slice(0, 12)}: passed`);
    expect(result.stdout).toContain('  test -f sdlc.config.yaml: exit 0, ');
  });

  it('keeps what the commands print off stdout, so --json is one document', () => {
    const where = linkedWorktree('echo noise');

    const result = sdlc(['gate', 'run', '--range', 'origin/main..HEAD', '--json'], where);

    expect(result.status, result.stderr).toBe(0);
    const printed = JSON.parse(result.stdout) as { passed: boolean; results: { command: string; exitCode: number }[] };
    expect(printed.passed).toBe(true);
    expect(printed.results.map(r => [r.command, r.exitCode])).toEqual([['echo noise', 0]]);
    expect(result.stderr).toContain('noise');
  });
});
