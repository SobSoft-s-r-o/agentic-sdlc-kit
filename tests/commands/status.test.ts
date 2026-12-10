import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CommandContext } from '../../src/commands/context.js';
import { describeStatus, registerStatusCommand } from '../../src/commands/status.js';
import { loadConfig, typeRegistry, type Config } from '../../src/config/schema.js';
import { newTask } from '../../src/core/stateMachine.js';
import type { Status, TaskState } from '../../src/core/types.js';
import { statusReport, type StatusReport, type TaskSummary } from '../../src/engine/status.js';
import { GAPS_FILE, OUTBOX_FILE } from '../../src/hooks/localLog.js';
import { GROUP_LABEL } from '../../src/tracker/types.js';
import { FakeTracker } from '../support/fakeTracker.js';
import { createTestRepo } from '../support/gitRepo.js';
import { READY } from '../support/ready.js';

const cfg = loadConfig(join(dirname(fileURLToPath(import.meta.url)), '../fixtures/config/valid.yaml'));
const types = typeRegistry(cfg);
const NOW = '2026-06-01T00:00:00.000Z';
const DAY = 24 * 60 * 60 * 1000;
const ago = (days: number): string => new Date(Date.parse(NOW) - days * DAY).toISOString();

let exitCode: typeof process.exitCode;
beforeEach(() => {
  exitCode = process.exitCode;
});
afterEach(() => {
  process.exitCode = exitCode;
});

function setup(config: Config = cfg) {
  const tracker = new FakeTracker();
  tracker.owners = [...config.owners];
  const out: unknown[] = [];
  const err: string[] = [];
  const ctx: CommandContext = { tracker, cfg: config, now: () => NOW, out: data => out.push(data), err: text => err.push(text) };
  return { tracker, ctx, out, err };
}

type Harness = ReturnType<typeof setup>;

function task(issue: number, overrides: Partial<TaskState> = {}): TaskState {
  return { ...newTask({ issue, type: types.get('feature')!, summary: `Task ${issue}`, now: ago(30) }), ...overrides };
}

const awaiting = (issue: number, updatedAt: string): TaskState =>
  task(issue, {
    phase: 'delivery',
    status: 'awaiting_deployment',
    waitingOn: 'external',
    targets: ['web', 'api'],
    pendingTargets: ['web', 'api'],
    updatedAt,
  });

async function run(h: Harness, ...args: string[]): Promise<void> {
  const program = new Command().exitOverride();
  registerStatusCommand(program, () => h.ctx);
  await program.parseAsync(['node', 'sdlc', 'status', ...args]);
}

/**
 * Runs `sdlc status` with a context factory that fails as a broken config would, capturing what is
 * printed to stdout and stderr (with no context, errors go straight to the process streams).
 */
async function runWithoutContext(...args: string[]): Promise<{ out: string[]; err: string[]; contexts: number }> {
  const out: string[] = [];
  const err: string[] = [];
  let contexts = 0;
  const capture = (into: string[]) => (chunk: string | Uint8Array): boolean => {
    into.push(String(chunk).replace(/\n$/, ''));
    return true;
  };
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(capture(out));
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(capture(err));
  try {
    const program = new Command().exitOverride();
    registerStatusCommand(program, () => {
      contexts += 1;
      throw new Error('config is broken');
    });
    await program.parseAsync(['node', 'sdlc', 'status', ...args]);
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
  return { out, err, contexts };
}

describe('sdlc status', () => {
  it('prints tasks grouped by status, then only the attention sections that have entries', async () => {
    const h = setup();
    h.tracker.seedTask(task(1, { status: 'in_progress', phase: 'implementation', updatedAt: ago(2) }), {
      title: 'Add search',
    });
    h.tracker.seedTask(awaiting(2, ago(9)), { title: 'Ship export' });
    h.tracker.seedTask(task(3, { status: 'paused', waitingOn: 'owner', phase: 'brainstorming', updatedAt: ago(1) }), {
      title: 'Pick a design',
    });
    h.tracker.issues.push({ number: 9, title: 'Hand-made', body: '', labels: ['sdlc:task'], open: true, onBoard: false });

    await run(h);

    const text = h.out[0] as string;
    expect(text).toContain('In progress (1)');
    expect(text).toContain('Paused (1)');
    expect(text).toContain('Awaiting deployment (1)');
    expect(text).toContain('#1 Add search');
    expect(text).toContain('feature, Implementation, 2d');
    expect(text).toContain('#2 Ship export');
    expect(text).toContain('pending: api, web');
    expect(text).toContain('Waiting on the owner (1)');
    expect(text).toContain('Awaiting deployment for more than 7 days (1)');
    expect(text).toContain('Untracked sdlc:task issues (1)');
    expect(text).toContain('#9 Hand-made');
    // Listed once, under untracked issues, not again under pending reconcile.
    expect(text.match(/#9 /g)).toHaveLength(1);
    expect(text).not.toContain('Pending reconcile');
    expect(text).not.toContain('Paused on the agent');
    expect(text).not.toContain('Ready (');
    expect(text).not.toContain('\u001b[');
    expect(process.exitCode).toBe(exitCode);
  });

  it('prints a task waiting in the backlog under Backlog, and keeps the empty group out', async () => {
    const h = setup();
    h.tracker.seedTask(task(4, { status: 'backlog', phase: 'intake', waitingOn: 'none', updatedAt: ago(3) }), {
      title: 'Maybe later',
    });

    await run(h);

    const text = h.out[0] as string;
    expect(text).toContain('Backlog (1)');
    expect(text).toContain('#4 Maybe later');
    expect(text).not.toContain('Ready (');
  });

  it('prints a short line for an empty repository and leaves out every attention section', async () => {
    const h = setup();

    await run(h);

    expect(h.out[0]).toBe('No tracked tasks.');
  });

  it('lists the pending reconcile actions', async () => {
    const h = setup();
    h.tracker.seedTask({ ...awaiting(1, ago(1)), targets: [], pendingTargets: [] });

    await run(h);

    const text = h.out[0] as string;
    expect(text).toContain('Pending reconcile (1)');
    expect(text).toContain('#1 error: no targets declared');
  });

  it('prints the report as JSON with --json', async () => {
    const h = setup();
    h.tracker.seedTask(awaiting(2, ago(9)));

    await run(h, '--json');

    expect(JSON.parse(h.out[0] as string)).toEqual(JSON.parse(JSON.stringify(await statusReport(h.ctx, { staleDays: 7 }))));
  });

  it('scans the recently closed tasks, or every task with --all', async () => {
    const h = setup();
    h.tracker.seedTask(task(1, { status: 'done', phase: 'delivery', outcome: 'completed', waitingOn: 'none' }), {
      open: false,
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    const scan = vi.spyOn(h.tracker, 'scanTasks');

    await run(h);
    expect(h.out[0]).toBe('No tracked tasks.');
    await run(h, '--all');
    expect(h.out[1]).toContain('Done (1)');

    expect(scan.mock.calls).toEqual([[{ closedSince: '2026-05-02' }], [{}]]);
  });

  it('uses --stale-days for the staleness cut-off', async () => {
    const h = setup();
    h.tracker.seedTask(awaiting(2, ago(9)));

    await run(h, '--stale-days', '10', '--json');

    const report = JSON.parse(h.out[0] as string) as { staleAwaitingDeployment: unknown[] };
    expect(report.staleAwaitingDeployment).toEqual([]);
  });

  it.each(['0', '-3', '1.5', '7days', 'abc', '', '1e3', '0x10', ' '])(
    'rejects --stale-days %j with an error and exit code 1',
    async value => {
      const h = await runWithoutContext('--stale-days', value);

      expect(h.out).toEqual([]);
      expect(h.err).toHaveLength(1);
      expect(h.err[0]).toMatch(/--stale-days/);
      expect(h.err[0]).toMatch(/positive integer/);
      expect(process.exitCode).toBe(1);
    },
  );

  it('checks --stale-days before building the context, so a bad value is named even with a broken config', async () => {
    const result = await runWithoutContext('--stale-days', 'abc');

    expect(result.contexts).toBe(0);
    expect(result.out).toEqual([]);
    expect(result.err).toEqual([expect.stringMatching(/--stale-days "abc".*positive integer/)]);
    expect(process.exitCode).toBe(1);
  });

  it('still reports a broken config when --stale-days is valid', async () => {
    const result = await runWithoutContext('--stale-days', '3');

    expect(result.contexts).toBe(1);
    expect(result.err).toEqual(['config is broken']);
  });

  it('reports an invalid --stale-days as JSON with --json', async () => {
    const h = await runWithoutContext('--stale-days', '0', '--json');

    expect(h.contexts).toBe(0);
    expect(JSON.parse(h.out[0]!)).toEqual({ error: expect.stringContaining('positive integer') });
    expect(process.exitCode).toBe(1);
  });

  it('exits 1 when the tasks cannot be read', async () => {
    const h = setup();
    h.tracker.failNext('scanTasks');

    await run(h);

    expect(h.err[0]).toContain('scanTasks');
    expect(process.exitCode).toBe(1);
  });
});

describe('queued work', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'sdlc-status-queued-'));
    mkdirSync(join(root, '.sdlc', 'cache'), { recursive: true });
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const cache = (file: string, ...lines: string[]): void =>
    writeFileSync(join(root, '.sdlc', 'cache', file), lines.map(line => `${line}\n`).join(''));
  const entry = (id: string): string => JSON.stringify({ id, at: NOW, argv: ['approve', '5'] });
  const gapLine = JSON.stringify({ at: NOW, rule: 'no-task', text: 'edit a.ts', harness: 'claude', blocked: false });

  function withRoot(h: Harness): Harness {
    h.ctx.repoRoot = root;
    return h;
  }

  it('shows how many writes and gaps wait for sdlc sync', async () => {
    const h = withRoot(setup());
    h.tracker.seedTask(task(1, { status: 'in_progress', phase: 'implementation', updatedAt: ago(1) }));
    cache(OUTBOX_FILE, entry('a'), entry('b'));
    cache(GAPS_FILE, gapLine);

    await run(h);

    const text = h.out[0] as string;
    expect(text).toContain('In progress (1)');
    expect(text.trimEnd().endsWith('Queued for sync: 2 write(s), 1 gap(s)')).toBe(true);
  });

  it('shows the line for an empty repository too', async () => {
    const h = withRoot(setup());
    cache(GAPS_FILE, gapLine, gapLine);

    await run(h);

    expect(h.out[0]).toBe('No tracked tasks.\n\nQueued for sync: 0 write(s), 2 gap(s)');
  });

  it('leaves the line out when nothing is queued, or the context has no repository root', async () => {
    const h = withRoot(setup());
    await run(h);
    expect(h.out[0]).toBe('No tracked tasks.');

    cache(OUTBOX_FILE, entry('a'));
    const noRoot = setup();
    await run(noRoot);
    expect(noRoot.out[0]).toBe('No tracked tasks.');
  });

  it('counts only the lines sync would act on', async () => {
    const h = withRoot(setup());
    cache(OUTBOX_FILE, entry('a'), '{not json', JSON.stringify({ argv: ['approve', '5', 'approve'] }));
    cache(GAPS_FILE, gapLine, JSON.stringify({ rule: 'no-task' }), '[]');

    await run(h);

    expect(h.out[0]).toBe('No tracked tasks.\n\nQueued for sync: 1 write(s), 1 gap(s)');
  });

  it('puts the counts in the JSON report', async () => {
    const h = withRoot(setup());
    cache(OUTBOX_FILE, entry('a'));
    cache(GAPS_FILE, gapLine, gapLine, gapLine);

    await run(h, '--json');

    expect(JSON.parse(h.out[0] as string)).toMatchObject({ queued: { outbox: 1, gaps: 3 } });
  });

  it('reports zero counts when the context has no repository root', async () => {
    const h = setup();

    await run(h, '--json');

    expect(JSON.parse(h.out[0] as string)).toMatchObject({ queued: { outbox: 0, gaps: 0 } });
  });
});

describe('describeStatus', () => {
  it('names the stale-days cut-off in the stale section', async () => {
    const h = setup();
    h.tracker.seedTask(awaiting(2, ago(4)));

    const text = describeStatus(await statusReport(h.ctx, { staleDays: 3 }), 3);

    expect(text).toContain('Awaiting deployment for more than 3 days (1)');
  });

  it('lists paused-on-agent tasks that are stale', async () => {
    const h = setup();
    h.tracker.seedTask(task(4, { status: 'paused', waitingOn: 'agent', updatedAt: ago(12) }), { title: 'Stuck' });

    const text = describeStatus(await statusReport(h.ctx, { staleDays: 7 }), 7);

    expect(text).toContain('Paused on the agent for more than 7 days (1)');
    expect(text).toContain('#4 Stuck');
  });
});

describe('describeStatus: the backlog, the Ready queue and the limits', () => {
  const summary = (issue: number, status: Status, overrides: Partial<TaskSummary> = {}): TaskSummary => ({
    issue,
    title: `Task ${issue}`,
    status,
    phase: 'planning',
    type: 'feature',
    pendingTargets: [],
    updatedAt: ago(1),
    ageDays: 1,
    ...overrides,
  });
  /** An empty report with `byStatus` filled in for the statuses given, and `wip` when it is. */
  const built = async (
    groups: Partial<Record<Status, TaskSummary[]>>,
    extra: Partial<StatusReport> = {},
  ): Promise<StatusReport> => {
    const empty = await statusReport(setup().ctx, { staleDays: 7 });
    return { ...empty, byStatus: { ...empty.byStatus, ...groups }, ...extra };
  };
  const WIP: NonNullable<StatusReport['wip']> = [
    { column: 'inProgress', count: 3, limit: 3, issues: [1, 2, 3] },
    { column: 'inReview', count: 1, limit: 5, issues: [4] },
    { column: 'awaitingDeployment', count: 4, limit: 12, issues: [5, 6, 7, 8] },
  ];
  const groups = {
    backlog: [summary(10, 'backlog', { phase: 'intake' })],
    ready: [summary(11, 'ready'), summary(12, 'ready')],
    in_progress: [summary(13, 'in_progress', { phase: 'implementation' })],
  };

  it('lists the sections in the order Backlog, Ready, In progress', async () => {
    const text = describeStatus(await built(groups), 7);

    const at = (heading: string): number => text.indexOf(heading);
    expect(at('Backlog (1)')).toBeGreaterThanOrEqual(0);
    expect(at('Backlog (1)')).toBeLessThan(at('Ready (2)'));
    expect(at('Ready (2)')).toBeLessThan(at('In progress (1)'));
  });

  it('names the Ready heading "in pull order" when the report carries the limits, and not otherwise', async () => {
    const limited = describeStatus(await built(groups, { wip: WIP }), 7);
    const plain = describeStatus(await built(groups), 7);

    expect(limited).toContain('Ready, in pull order (2)');
    expect(limited).not.toContain('Ready (2)');
    expect(plain).toContain('Ready (2)');
    expect(plain).not.toContain('pull order');
  });

  it('prints the Work in progress block after the status groups and before Waiting on the owner', async () => {
    const text = describeStatus(
      await built({ ...groups, paused: [summary(14, 'paused', { phase: 'brainstorming' })] }, {
        wip: WIP,
        waitingOnOwner: [summary(14, 'paused', { phase: 'brainstorming' })],
      }),
      7,
    );

    expect(text).toContain(
      [
        'Work in progress',
        '  In progress, past planning: 3 of 3, full',
        '  In review: 1 of 5',
        '  Awaiting deployment: 4 of 12',
      ].join('\n'),
    );
    const at = (heading: string): number => text.indexOf(heading);
    expect(at('Paused (1)')).toBeLessThan(at('Work in progress'));
    expect(at('Work in progress')).toBeLessThan(at('Waiting on the owner (1)'));
    // A block of its own, set apart from the groups and the section after it by a blank line.
    expect(text).toContain('\n\nWork in progress\n');
    expect(text).toContain('Awaiting deployment: 4 of 12\n\nWaiting on the owner (1)');
  });

  it('says a column over its limit is over the limit', async () => {
    const text = describeStatus(
      await built(groups, { wip: [{ column: 'inProgress', count: 4, limit: 3, issues: [1, 2, 3, 4] }] }),
      7,
    );

    expect(text).toContain('Work in progress\n  In progress, past planning: 4 of 3, over the limit');
  });

  it('lists only the columns the report holds', async () => {
    const text = describeStatus(await built(groups, { wip: [WIP[1]!] }), 7);

    expect(text).toContain('Work in progress\n  In review: 1 of 5');
    expect(text).not.toContain('past planning');
    expect(text).not.toContain('Awaiting deployment: ');
  });

  it('prints no block without the limits in the report', async () => {
    expect(describeStatus(await built(groups), 7)).not.toContain('Work in progress');
  });

  describe('of a real report', () => {
    const flow: Config = { ...cfg, flow: { wip: { inProgress: 2, inReview: 5 }, ready: { maxTouch: 20 } } };

    it('prints the queue in pull order and the limits, and carries wip in the JSON', async () => {
      const h = setup(flow);
      const approval = (at: string) => ({ source: 'comment' as const, ref: `https://example.test/${at}`, by: 'shop-owner', at });
      const ready = (issue: number, approvedAgo: number): TaskState =>
        task(issue, {
          status: 'ready',
          phase: 'planning',
          waitingOn: 'none',
          stages: {
            planning: { revision: 1, publishedAt: ago(approvedAgo + 1), approval: approval(ago(approvedAgo)), ready: READY },
          },
        });
      h.tracker.seedTask(ready(21, 2), { title: 'Newer plan' });
      h.tracker.seedTask(ready(22, 9), { title: 'Older plan' });
      h.tracker.seedTask(task(23, { status: 'in_progress', phase: 'implementation', pulledAt: ago(1) }), { title: 'Underway' });

      await run(h);
      const text = h.out[0] as string;

      expect(text).toContain('Ready, in pull order (2)');
      expect(text.indexOf('#22 Older plan')).toBeLessThan(text.indexOf('#21 Newer plan'));
      expect(text).toContain('Work in progress\n  In progress, past planning: 1 of 2\n  In review: 0 of 5');
      expect(text).not.toContain('Awaiting deployment: ');

      await run(h, '--json');
      expect((JSON.parse(h.out[1] as string) as StatusReport).wip).toEqual([
        { column: 'inProgress', count: 1, limit: 2, issues: [23] },
        { column: 'inReview', count: 0, limit: 5, issues: [] },
      ]);
    });

    it('prints what it printed before without the flow block', async () => {
      const h = setup();
      h.tracker.seedTask(task(23, { status: 'in_progress', phase: 'implementation', pulledAt: ago(1) }), { title: 'Underway' });

      await run(h);

      expect(h.out[0]).toBe('In progress (1)\n  #23 Underway (feature, Implementation, 30d)');
    });
  });
});

describe('sdlc status: the size and risk of a Ready task', () => {
  const flow: Config = { ...cfg, flow: { wip: {}, ready: { maxTouch: 20 } } };
  /** A task last updated just now, so its age is `0d`. */
  const fresh = (issue: number, overrides: Partial<TaskState> = {}): TaskState =>
    task(issue, { updatedAt: NOW, ...overrides });
  const ready = (issue: number, planning: TaskState['stages']['planning']): TaskState =>
    fresh(issue, { status: 'ready', phase: 'planning', waitingOn: 'none', stages: { planning } });
  const checked = { revision: 1, publishedAt: ago(1), ready: { ...READY, size: 'M', risk: 'low' } } as const;
  const unchecked = { revision: 1, publishedAt: ago(1) };

  it('adds size and risk after the age of a Ready task with a checked block', async () => {
    const h = setup(flow);
    h.tracker.seedTask(ready(41, checked), { title: 'Title' });

    await run(h);

    expect(h.out[0]).toBe('Ready (1)\n  #41 Title (feature, Planning, 0d, size M, risk low)');
  });

  it('says the plan is not checked for a Ready task without a block', async () => {
    const h = setup(flow);
    h.tracker.seedTask(ready(41, unchecked), { title: 'Title' });

    await run(h);

    expect(h.out[0]).toContain('  #41 Title (feature, Planning, 0d, plan not checked: publish it again)');
    expect(h.out[0]).not.toContain('size ');
  });

  it('adds nothing to a task that is not Ready, whether or not its plan was checked', async () => {
    const h = setup(flow);
    h.tracker.seedTask(fresh(1, { status: 'in_progress', phase: 'implementation', pulledAt: ago(1), stages: { planning: checked } }), {
      title: 'Underway',
    });
    h.tracker.seedTask(fresh(2, { status: 'in_progress', phase: 'implementation', pulledAt: ago(1) }), { title: 'Older' });

    await run(h);

    expect(h.out[0]).toBe(
      'In progress (2)\n  #1 Underway (feature, Implementation, 0d)\n  #2 Older (feature, Implementation, 0d)',
    );
  });

  it('puts the new details after the age and before the pending targets', async () => {
    const h = setup(flow);
    h.tracker.seedTask({ ...ready(41, checked), pendingTargets: ['web'] }, { title: 'Title' });

    await run(h);

    expect(h.out[0]).toContain('#41 Title (feature, Planning, 0d, size M, risk low, pending: web)');
  });

  it('renders a summary that carries them, and one that does not', async () => {
    const base: TaskSummary = {
      issue: 41,
      title: 'Title',
      status: 'ready',
      phase: 'planning',
      type: 'feature',
      pendingTargets: [],
      updatedAt: NOW,
      ageDays: 0,
    };
    const empty = await statusReport(setup().ctx, { staleDays: 7 });
    const text = (summary: TaskSummary): string =>
      describeStatus({ ...empty, byStatus: { ...empty.byStatus, ready: [summary] } }, 7);

    expect(text({ ...base, size: 'S', risk: 'high' })).toContain('#41 Title (feature, Planning, 0d, size S, risk high)');
    expect(text(base)).toContain('#41 Title (feature, Planning, 0d, plan not checked: publish it again)');
    expect(text({ ...base, status: 'in_progress' })).toContain('#41 Title (feature, Planning, 0d)');
  });

  it('carries size and risk in the JSON only for a task that has a stored block', async () => {
    const h = setup(flow);
    h.tracker.seedTask(ready(41, checked), { title: 'Title' });
    h.tracker.seedTask(ready(42, unchecked), { title: 'Other' });

    await run(h, '--json');

    const [first, second] = (JSON.parse(h.out[0] as string) as StatusReport).byStatus.ready;
    expect(first).toMatchObject({ issue: 41, size: 'M', risk: 'low' });
    expect(second).toMatchObject({ issue: 42 });
    expect(second).not.toHaveProperty('size');
    expect(second).not.toHaveProperty('risk');
  });

  it('adds no key to the JSON of tasks that have no stored block, with or without flow', async () => {
    for (const config of [cfg, flow]) {
      const h = setup(config);
      h.tracker.seedTask(fresh(1, { status: 'in_progress', phase: 'implementation' }), { title: 'Underway' });

      await run(h, '--json');

      const [summary] = (JSON.parse(h.out[0] as string) as StatusReport).byStatus.in_progress;
      expect(Object.keys(summary!).sort()).toEqual(
        ['ageDays', 'issue', 'pendingTargets', 'phase', 'status', 'title', 'type', 'updatedAt'],
      );
    }
  });
});

describe('orphan worktrees', () => {
  const orphan = { path: '/repo/.worktrees/9-lost', branch: 'task/9-lost', reason: 'no-task' } as const;
  const report = async (orphans: StatusReport['orphanWorktrees']): Promise<StatusReport> => ({
    ...(await statusReport(setup().ctx, { staleDays: 7 })),
    orphanWorktrees: orphans,
  });

  it('prints each one with its path, its branch and why it is one', async () => {
    const text = describeStatus(
      await report([
        orphan,
        { path: '/repo/.worktrees/4-done', branch: 'task/4-done', reason: 'task-done' },
        { path: '/repo/.worktrees/old', reason: 'detached' },
        { path: '/repo/.worktrees/7-gone', branch: 'task/7-gone', reason: 'prunable' },
      ]),
      7,
    );

    const lines = text.split('\n');
    expect(lines).toContain('Orphan worktrees:');
    const block = lines.slice(lines.indexOf('Orphan worktrees:') + 1);
    expect(block).toHaveLength(4);
    expect(block[0]).toContain('/repo/.worktrees/9-lost (task/9-lost): no-task');
    expect(block[1]).toContain('/repo/.worktrees/4-done (task/4-done): task-done');
    expect(block[1]).toContain('sdlc worktree finish 4');
    expect(block[2]).toContain('/repo/.worktrees/old: detached');
    expect(block[2]).not.toContain('(');
    expect(block[3]).toContain('/repo/.worktrees/7-gone (task/7-gone): prunable');
  });

  it('comes after the queued line, and is the only thing printed for an empty repository', async () => {
    const queued = { ...(await report([orphan])), queued: { outbox: 1, gaps: 0 } };

    expect(describeStatus(queued, 7)).toBe(
      [
        'No tracked tasks.',
        '',
        'Queued for sync: 1 write(s), 0 gap(s)',
        '',
        'Orphan worktrees:',
        '  /repo/.worktrees/9-lost (task/9-lost): no-task - no open or recently closed task has this branch (check with `sdlc status --all`)',
      ].join('\n'),
    );
    expect(describeStatus(await report([orphan]), 7)).toBe(
      'No tracked tasks.\n\nOrphan worktrees:\n  /repo/.worktrees/9-lost (task/9-lost): no-task - no open or recently closed task has this branch (check with `sdlc status --all`)',
    );
  });

  it('leaves the section out when there are none', async () => {
    expect(describeStatus(await report([]), 7)).toBe('No tracked tasks.');
  });

  describe('of a real repository', () => {
    afterEach(() => vi.unstubAllEnvs());

    function repoWithWorktrees() {
      const repo = createTestRepo();
      repo.write('.gitignore', '.worktrees/\n');
      repo.write('README.md', 'x\n');
      repo.commit('init');
      repo.git('worktree', 'add', '-q', '-b', 'task/9-lost', '.worktrees/9-lost');
      repo.git('worktree', 'add', '-q', '-b', 'task/1-live', '.worktrees/1-live');
      repo.git('worktree', 'add', '-q', '--detach', '.worktrees/old');
      repo.git('worktree', 'add', '-q', '-b', 'feat/mine', '.worktrees/mine');
      const h = setup();
      h.tracker.seedTask(task(1, { status: 'in_progress', phase: 'implementation', updatedAt: ago(1) }), {
        title: 'Live',
      });
      // `repo.root` may be spelled through a symlink (the temp directory of macOS); the root of a context is not normalised.
      h.ctx.repoRoot = repo.root;
      return { repo, h, root: realpathSync(repo.root) };
    }

    it('lists the worktrees nobody needs, with the paths git reports', async () => {
      const { repo, h, root } = repoWithWorktrees();
      try {
        await run(h, '--json');

        const { orphanWorktrees } = JSON.parse(h.out[0] as string) as StatusReport;
        expect(orphanWorktrees).toEqual([
          { path: join(root, '.worktrees', '9-lost'), branch: 'task/9-lost', reason: 'no-task' },
          { path: join(root, '.worktrees', 'old'), reason: 'detached' },
        ]);
        expect(process.exitCode).toBe(exitCode);
      } finally {
        repo.cleanup();
      }
    });

    it('prints them as text', async () => {
      const { repo, h, root } = repoWithWorktrees();
      try {
        await run(h);

        const text = h.out[0] as string;
        expect(text).toContain('Orphan worktrees:');
        expect(text).toContain(`${join(root, '.worktrees', '9-lost')} (task/9-lost): no-task`);
        expect(text).toContain(`${join(root, '.worktrees', 'old')}: detached`);
        expect(text).not.toContain('1-live');
        expect(text).not.toContain('mine');
      } finally {
        repo.cleanup();
      }
    });
  });
});

describe('sdlc status: groups', () => {
  const flow: Config = { ...cfg, flow: { wip: {}, ready: { maxTouch: 20 } } };
  const group = (h: Harness, number: number, title: string): void => {
    h.tracker.issues.push({ number, title, body: '', labels: [GROUP_LABEL], open: true, onBoard: true });
  };
  const member = (h: Harness, groupNumber: number, state: TaskState, title: string): void => {
    h.tracker.seedTask(state, { title });
    h.tracker.parents.set(state.issue, groupNumber);
  };
  const cancelled = (issue: number): TaskState =>
    task(issue, { status: 'done', phase: 'delivery', outcome: 'cancelled', cancelReason: 'dropped', waitingOn: 'none' });

  it('prints a Groups section with the progress and the count of merged members', async () => {
    const h = setup(flow);
    group(h, 7, 'Search overhaul');
    member(h, 7, awaiting(11, ago(1)), 'Index');
    member(h, 7, awaiting(12, ago(1)), 'Query');

    await run(h);

    expect(h.out[0]).toContain('Groups (1)\n  #7 Search overhaul: awaiting deployment (2/2)');
  });

  it('says in progress while a member is not merged, and counts the merged ones', async () => {
    const h = setup(flow);
    group(h, 7, 'Search overhaul');
    member(h, 7, awaiting(11, ago(1)), 'Index');
    member(h, 7, task(12, { status: 'in_progress', phase: 'implementation' }), 'Query');
    member(h, 7, task(13, { status: 'in_review', phase: 'review' }), 'Ranking');

    await run(h);

    expect(h.out[0]).toContain('  #7 Search overhaul: in progress (1/3)');
  });

  it('names the cancelled members, which the count leaves out', async () => {
    const h = setup(flow);
    group(h, 7, 'Search overhaul');
    member(h, 7, awaiting(11, ago(1)), 'Index');
    member(h, 7, cancelled(12), 'Dropped');

    await run(h);

    expect(h.out[0]).toContain('  #7 Search overhaul: awaiting deployment (1/1, 1 cancelled)');
  });

  it('lists one line per open group under one heading, after the tasks', async () => {
    const h = setup(flow);
    group(h, 7, 'First');
    member(h, 7, awaiting(11, ago(1)), 'Index');
    group(h, 8, 'Second');
    member(h, 8, task(12, { status: 'in_progress', phase: 'implementation' }), 'Query');

    await run(h);
    const text = h.out[0] as string;

    expect(text).toContain('Groups (2)\n  #7 First: awaiting deployment (1/1)\n  #8 Second: in progress (0/1)');
    expect(text.indexOf('In progress (1)')).toBeLessThan(text.indexOf('Groups (2)'));
  });

  it('prints no Groups section without a group, with or without the flow block', async () => {
    for (const config of [cfg, flow]) {
      const h = setup(config);
      h.tracker.seedTask(task(23, { status: 'in_progress', phase: 'implementation' }), { title: 'Underway' });

      await run(h);

      expect(h.out[0]).toBe('In progress (1)\n  #23 Underway (feature, Implementation, 30d)');
    }
  });

  it('prints no Groups section without the flow block, though the group exists', async () => {
    const h = setup();
    group(h, 7, 'Search overhaul');
    member(h, 7, awaiting(11, ago(1)), 'Index');

    await run(h);

    expect(h.out[0]).not.toContain('Groups');
  });

  it('carries the groups in the JSON, and not without the flow block', async () => {
    const h = setup(flow);
    group(h, 7, 'Search overhaul');
    member(h, 7, awaiting(11, ago(1)), 'Index');
    await run(h, '--json');
    const plain = setup();
    await run(plain, '--json');

    const report = JSON.parse(h.out[0] as string) as StatusReport;
    expect(report.groups).toEqual([
      expect.objectContaining({ issue: 7, title: 'Search overhaul', progress: 'awaiting_deployment', merged: 1, total: 1, cancelled: 0 }),
    ]);
    expect(JSON.parse(plain.out[0] as string)).not.toHaveProperty('groups');
  });
});
