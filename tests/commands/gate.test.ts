import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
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
import { createGitRunner, type GitRunner } from '../../src/install/provision.js';
import { FakeTracker } from '../support/fakeTracker.js';
import { createTestRepo, type TestRepo } from '../support/gitRepo.js';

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

const NOTHING = 'no quality gate is configured: add quality_gate or quality to sdlc.config.yaml';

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

  it('ignores an untracked file', async () => {
    const h = setup();
    h.change('src/core/a.ts');
    h.repo.write('notes.txt', 'not tracked\n');

    await expect(gateRun(h.ctx, { task: 7 })).resolves.toMatchObject({ passed: true });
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
    const head = h.change('src/core/a.ts');
    h.exits.push(0, 2);

    const text = describeRan(await gateRun(h.ctx, { task: 7 }));

    const lines = text.split('\n');
    expect(lines[0]).toBe(`gate task: scoped (core) on ${head.slice(0, 12)}: FAILED`);
    expect(lines[1]).toBe('changes are in core');
    expect(lines[2]).toMatch(/^ {2}tsc: exit 0, \d+\.\ds$/);
    expect(lines[3]).toMatch(/^ {2}vitest run tests\/core: exit 2, \d+\.\ds$/);
    expect(lines[4]).toBe('  e2e core: not run');
    expect(lines.at(-1)).toBe('recorded on #7');
  });

  it('says that nothing was recorded for a range', async () => {
    const h = setup();
    const head = h.change('src/core/a.ts');

    const text = describeRan(await gateRun(h.ctx, { range: 'origin/main..HEAD' }));

    expect(text.split('\n')[0]).toBe(`gate release: scoped (core) on ${head.slice(0, 12)}: passed`);
    expect(text).not.toContain('recorded');
    expect(text).not.toContain('RECORDED');
  });

  it('names the skipped mode without scopes', async () => {
    const h = setup();
    const head = h.change('docs/a.md');

    const text = describeRan(await gateRun(h.ctx, { task: 7 }));

    expect(text.split('\n')[0]).toBe(`gate task: skipped on ${head.slice(0, 12)}: passed`);
    expect(text).toContain('every changed file is skipped');
  });

  it('describes a plan with its files by scope, the skipped files and the commands', async () => {
    const h = setup();
    h.change('src/core/a.ts');
    h.change('docs/b.md');

    const text = describePlanned(await gatePlan(h.ctx, { task: 7 }));

    expect(text).toBe(
      [
        `gate task: scoped (core) on ${h.sha('HEAD').slice(0, 12)}`,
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
    expect(describeRan(ran)).toContain(`NOT RECORDED on #7: ${ran.recordError}; run it again when GitHub answers`);

    h.tracker.failNext('writeState');
    const program = buildProgram({ makeGateContext: () => h.ctx });
    await program.parseAsync(['gate', 'run', '--task', '7'], { from: 'user' });

    expect(h.out.join('\n')).toContain('NOT RECORDED on #7');
    expect(process.exitCode).toBe(1);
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

    expect(String(h.out[0]).split('\n')[0]).toMatch(/^gate task: scoped \(core\) on [0-9a-f]{12}$/);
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
  function linkedWorktree(gateCommand: string): { cwd: string; env: NodeJS.ProcessEnv; head: string } {
    const repo = createTestRepo();
    cleanups.push(() => repo.cleanup());
    const config = readFileSync(VALID_PATH, 'utf8').replace('quality_gate: ["npm test"]', `quality_gate: [${JSON.stringify(gateCommand)}]`);
    repo.write('sdlc.config.yaml', config);
    repo.write('README.md', 'one\n');
    repo.commit('init');
    repo.git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    const worktree = join(dirname(repo.root), 'task-7');
    repo.git('worktree', 'add', '-q', '-b', 'task/7-x', worktree);
    mkdirSync(join(worktree, 'sub'));
    writeFileSync(join(worktree, 'sub', 'x.txt'), 'x\n');
    const inWorktree = (...args: string[]): string =>
      execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', ...args], { cwd: worktree, env: repo.env, encoding: 'utf8' });
    inWorktree('add', '-A');
    inWorktree('commit', '-q', '-m', 'change');
    return { cwd: join(worktree, 'sub'), env: repo.env, head: inWorktree('rev-parse', 'HEAD').trim() };
  }

  const sdlc = (args: string[], where: { cwd: string; env: NodeJS.ProcessEnv }) =>
    spawnSync(process.execPath, [cli, ...args], { cwd: where.cwd, env: where.env, encoding: 'utf8' });

  it('refuses outside a git repository', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sdlc-gate-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const result = sdlc(['gate', 'plan', '--files', 'a.ts'], { cwd: dir, env: process.env });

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
    expect(result.stdout).toContain(`gate release: full on ${where.head.slice(0, 12)}: passed`);
    expect(result.stdout).toContain('  test -f sdlc.config.yaml: exit 0, ');
  });
});
