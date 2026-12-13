import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CommandContext } from '../../src/commands/context.js';
import { loadConfig, typeRegistry, type Config } from '../../src/config/schema.js';
import { newTask } from '../../src/core/stateMachine.js';
import type { TaskState } from '../../src/core/types.js';
import { flowReport, statusReport } from '../../src/engine/status.js';
import type { GitRunner } from '../../src/install/provision.js';
import { GROUP_LABEL } from '../../src/tracker/types.js';
import { FakeTracker } from '../support/fakeTracker.js';
import { READY } from '../support/ready.js';
import { recordCalls } from '../support/recordCalls.js';

const cfg = loadConfig(join(dirname(fileURLToPath(import.meta.url)), '../fixtures/config/valid.yaml'));
const types = typeRegistry(cfg);
const NOW = '2026-06-01T00:00:00.000Z';
const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const A = 'a'.repeat(40);

/** An ISO time `days` days (and `hours` more hours) before NOW. */
const ago = (days: number, hours = 0): string => new Date(Date.parse(NOW) - days * DAY - hours * HOUR).toISOString();

function setup(config: Config = cfg) {
  const tracker = new FakeTracker();
  tracker.owners = [...config.owners];
  tracker.agents = [...config.agents];
  const ctx: CommandContext = { tracker, cfg: config, now: () => NOW, out: () => undefined };
  return { tracker, ctx };
}

function task(issue: number, type: string, overrides: Partial<TaskState> = {}): TaskState {
  return { ...newTask({ issue, type: types.get(type)!, summary: `Task ${issue}`, now: ago(30) }), ...overrides };
}

const awaiting = (issue: number, updatedAt: string, overrides: Partial<TaskState> = {}): TaskState =>
  task(issue, 'feature', {
    phase: 'delivery',
    status: 'awaiting_deployment',
    waitingOn: 'external',
    targets: ['web'],
    pendingTargets: ['web'],
    prs: [{ number: 50 + issue, scope: 'final', mergeSha: A }],
    finalMergedAt: ago(30),
    updatedAt,
    ...overrides,
  });

const paused = (issue: number, waitingOn: TaskState['waitingOn'], updatedAt: string): TaskState =>
  task(issue, 'feature', { phase: 'brainstorming', status: 'paused', waitingOn, updatedAt });

const issues = (summaries: { issue: number }[]): number[] => summaries.map(s => s.issue);

describe('statusReport', () => {
  it('groups tasks and flags stale awaiting deployment older than staleDays', async () => {
    const h = setup();
    h.tracker.seedTask(task(1, 'feature', { status: 'in_progress', phase: 'implementation', updatedAt: ago(40) }));
    h.tracker.seedTask(awaiting(2, ago(10)));
    h.tracker.seedTask(awaiting(3, ago(7)));
    h.tracker.seedTask(awaiting(4, ago(7, 23)));
    h.tracker.seedTask(awaiting(5, ago(8)));
    h.tracker.seedTask(task(6, 'feature', { status: 'done', phase: 'delivery', outcome: 'completed' }));

    const report = await statusReport(h.ctx, { staleDays: 7 });

    expect(issues(report.byStatus.in_progress)).toEqual([1]);
    expect(issues(report.byStatus.awaiting_deployment)).toEqual([2, 3, 4, 5]);
    expect(issues(report.byStatus.done)).toEqual([6]);
    // Whole days, compared strictly: 7 days and 23 hours is 7 whole days, which is not older than 7.
    expect(issues(report.staleAwaitingDeployment)).toEqual([2, 5]);
    expect(report.stalePausedOnAgent).toEqual([]);
    expect(report.waitingOnOwner).toEqual([]);
  });

  it('lists the backlog first and groups a task waiting in it', async () => {
    const h = setup();
    h.tracker.seedTask(task(1, 'feature', { status: 'backlog', phase: 'intake', waitingOn: 'none' }));
    h.tracker.seedTask(task(2, 'feature', { status: 'in_progress', phase: 'implementation' }));

    const report = await statusReport(h.ctx, { staleDays: 7 });

    expect(Object.keys(report.byStatus)).toEqual([
      'backlog',
      'ready',
      'in_progress',
      'blocked',
      'paused',
      'in_review',
      'awaiting_deployment',
      'done',
    ]);
    expect(issues(report.byStatus.backlog)).toEqual([1]);
    expect(issues(report.byStatus.in_progress)).toEqual([2]);
  });

  describe('with the flow config', () => {
    const limited: Config = { ...cfg, flow: { wip: { inProgress: 2, inReview: 3 }, ready: { maxTouch: 20 } } };
    /**
     * A task whose plan was approved `approvedAgo` days ago: Ready, waiting on no one. A feature plan carries
     * its checked block (`checked`, the default); `analysis` has no planning phase, so no block.
     */
    const ready = (issue: number, approvedAgo: number, type = 'feature', checked = true): TaskState =>
      task(issue, type, {
        status: 'ready',
        phase: 'planning',
        waitingOn: 'none',
        stages: {
          planning: {
            revision: 1,
            publishedAt: ago(approvedAgo + 1),
            approval: { source: 'comment', ref: `https://example.test/c/${issue}`, by: 'shop-owner', at: ago(approvedAgo) },
            ...(checked && type === 'feature' && { ready: READY }),
          },
        },
      });
    const pulled = (issue: number): TaskState =>
      task(issue, 'feature', { status: 'in_progress', phase: 'implementation', pulledAt: ago(1) });
    const inReview = (issue: number): TaskState => task(issue, 'feature', { status: 'in_review', phase: 'review' });

    it('lists the Ready group in pull order: the oldest plan approval first, not the lowest issue', async () => {
      const h = setup(limited);
      h.tracker.seedTask(ready(41, 3));
      h.tracker.seedTask(ready(42, 10));
      h.tracker.seedTask(ready(40, 3));

      const report = await statusReport(h.ctx, { staleDays: 7 });

      expect(issues(report.byStatus.ready)).toEqual([42, 40, 41]);
    });

    it('puts a Ready task that is not in the queue after it, by issue number', async () => {
      const h = setup(limited);
      // `analysis` has no planning phase, so no commitment point: the queue leaves it out.
      h.tracker.seedTask(ready(45, 1, 'analysis'));
      h.tracker.seedTask(ready(41, 3));
      h.tracker.seedTask(ready(43, 1, 'analysis'));
      h.tracker.seedTask(ready(42, 10));

      const report = await statusReport(h.ctx, { staleDays: 7 });

      expect(issues(report.byStatus.ready)).toEqual([42, 41, 43, 45]);
    });

    it('puts a Ready task whose plan has no checked block after the queue, by issue number: a bare pull would not take it', async () => {
      const h = setup(limited);
      // Approved first, but with no block: not a commitment, so it does not head the queue.
      h.tracker.seedTask(ready(44, 20, 'feature', false));
      h.tracker.seedTask(ready(42, 10));
      h.tracker.seedTask(ready(41, 3));
      h.tracker.seedTask(ready(43, 20, 'feature', false));

      const report = await statusReport(h.ctx, { staleDays: 7 });

      expect(issues(report.byStatus.ready)).toEqual([42, 41, 43, 44]);
    });

    it('holds only the columns that have a limit, with their counts and issues', async () => {
      const h = setup(limited);
      h.tracker.seedTask(pulled(1));
      h.tracker.seedTask(pulled(2));
      h.tracker.seedTask(inReview(3));
      h.tracker.seedTask(awaiting(4, ago(1)));

      const report = await statusReport(h.ctx, { staleDays: 7 });

      expect(report.wip).toEqual([
        { column: 'inProgress', count: 2, limit: 2, issues: [1, 2] },
        { column: 'inReview', count: 1, limit: 3, issues: [3] },
      ]);
    });

    it('has no wip key when flow sets no limit, though the Ready group is still in pull order', async () => {
      const h = setup({ ...cfg, flow: { wip: {}, ready: { maxTouch: 20 } } });
      h.tracker.seedTask(ready(41, 3));
      h.tracker.seedTask(ready(42, 10));

      const report = await statusReport(h.ctx, { staleDays: 7 });

      expect('wip' in report).toBe(false);
      expect(issues(report.byStatus.ready)).toEqual([42, 41]);
    });
  });

  describe('without the flow config', () => {
    it('has no wip key and lists the Ready group by issue number', async () => {
      const h = setup();
      const readyTask = (issue: number, approvedAgo: number): TaskState =>
        task(issue, 'feature', {
          status: 'ready',
          phase: 'planning',
          waitingOn: 'none',
          stages: {
            planning: {
              revision: 1,
              publishedAt: ago(approvedAgo + 1),
              approval: { source: 'comment', ref: `https://example.test/c/${issue}`, by: 'shop-owner', at: ago(approvedAgo) },
            },
          },
        });
      h.tracker.seedTask(readyTask(42, 10));
      h.tracker.seedTask(readyTask(41, 3));

      const report = await statusReport(h.ctx, { staleDays: 7 });

      expect('wip' in report).toBe(false);
      expect(issues(report.byStatus.ready)).toEqual([41, 42]);
    });
  });

  it('summarises each task with its status, phase, type, pending targets and whole-day age', async () => {
    const h = setup();
    h.tracker.seedTask(awaiting(2, ago(10, 5), { targets: ['web', 'api'], pendingTargets: ['web', 'api'] }), {
      title: 'Add search',
    });

    const report = await statusReport(h.ctx, { staleDays: 7 });

    expect(report.byStatus.awaiting_deployment).toEqual([
      {
        issue: 2,
        title: 'Add search',
        status: 'awaiting_deployment',
        phase: 'delivery',
        type: 'feature',
        pendingTargets: ['web', 'api'],
        updatedAt: ago(10, 5),
        ageDays: 10,
      },
    ]);
  });

  describe('the size and risk of the checked Ready block', () => {
    const withBlock = (issue: number, overrides: Partial<TaskState> = {}): TaskState =>
      task(issue, 'feature', {
        status: 'ready',
        phase: 'planning',
        waitingOn: 'none',
        stages: {
          planning: { revision: 1, publishedAt: ago(2), ready: { ...READY, size: 'M', risk: 'high' } },
        },
        ...overrides,
      });

    it('carries size and risk when the planning stage stores a block', async () => {
      const h = setup();
      h.tracker.seedTask(withBlock(1));

      const [summary] = (await statusReport(h.ctx, { staleDays: 7 })).byStatus.ready;

      expect(summary).toMatchObject({ issue: 1, size: 'M', risk: 'high' });
    });

    it('carries neither key when the task has no block', async () => {
      const h = setup();
      h.tracker.seedTask(withBlock(1, { stages: { planning: { revision: 1, publishedAt: ago(2) } } }));
      h.tracker.seedTask(task(2, 'feature', { status: 'in_progress', phase: 'implementation' }));

      const report = await statusReport(h.ctx, { staleDays: 7 });

      for (const summary of [...report.byStatus.ready, ...report.byStatus.in_progress]) {
        expect('size' in summary, `#${summary.issue} size`).toBe(false);
        expect('risk' in summary, `#${summary.issue} risk`).toBe(false);
      }
    });

    it('carries them whatever the status: a pulled task keeps the block its plan was checked with', async () => {
      const h = setup();
      h.tracker.seedTask(withBlock(1, { status: 'in_progress', phase: 'implementation', waitingOn: 'agent', pulledAt: ago(1) }));
      h.tracker.seedTask(withBlock(2, { status: 'in_review', phase: 'review', waitingOn: 'external', pulledAt: ago(1) }));

      const report = await statusReport(h.ctx, { staleDays: 7 });

      expect(report.byStatus.in_progress[0]).toMatchObject({ issue: 1, size: 'M', risk: 'high' });
      expect(report.byStatus.in_review[0]).toMatchObject({ issue: 2, size: 'M', risk: 'high' });
    });

    it('carries them in the Ready group under the flow config too, and in the attention lists', async () => {
      const h = setup({ ...cfg, flow: { wip: {}, ready: { maxTouch: 20 } } });
      h.tracker.seedTask(withBlock(1, { stages: { planning: { revision: 1, publishedAt: ago(2), ready: READY } } }));
      h.tracker.seedTask(withBlock(2, { status: 'paused', phase: 'planning', waitingOn: 'owner' }));

      const report = await statusReport(h.ctx, { staleDays: 7 });

      expect(report.byStatus.ready[0]).toMatchObject({ issue: 1, size: 'S', risk: 'low' });
      expect(report.waitingOnOwner[0]).toMatchObject({ issue: 2, size: 'M', risk: 'high' });
    });
  });

  it('honours the staleDays it is given', async () => {
    const h = setup();
    h.tracker.seedTask(awaiting(1, ago(3)));
    h.tracker.seedTask(awaiting(2, ago(2)));

    expect(issues((await statusReport(h.ctx, { staleDays: 2 })).staleAwaitingDeployment)).toEqual([1]);
    expect(issues((await statusReport(h.ctx, { staleDays: 1 })).staleAwaitingDeployment)).toEqual([1, 2]);
    expect(issues((await statusReport(h.ctx, { staleDays: 3 })).staleAwaitingDeployment)).toEqual([]);
  });

  it('lists tasks paused waiting on the owner regardless of age, and stale ones paused on the agent', async () => {
    const h = setup();
    h.tracker.seedTask(paused(1, 'owner', ago(0, 1)));
    h.tracker.seedTask(paused(2, 'owner', ago(30)));
    h.tracker.seedTask(paused(3, 'agent', ago(8)));
    h.tracker.seedTask(paused(4, 'agent', ago(7)));
    h.tracker.seedTask(paused(5, 'external', ago(30)));
    h.tracker.seedTask(task(6, 'feature', { status: 'in_progress', waitingOn: 'agent', updatedAt: ago(30) }));

    const report = await statusReport(h.ctx, { staleDays: 7 });

    expect(issues(report.waitingOnOwner)).toEqual([1, 2]);
    expect(issues(report.stalePausedOnAgent)).toEqual([3]);
    expect(report.staleAwaitingDeployment).toEqual([]);
  });

  it('counts a task updated in the future (clock skew) as zero days old', async () => {
    const h = setup();
    h.tracker.seedTask(awaiting(1, new Date(Date.parse(NOW) + DAY).toISOString()));

    const report = await statusReport(h.ctx, { staleDays: 1 });

    expect(report.byStatus.awaiting_deployment[0].ageDays).toBe(0);
    expect(report.staleAwaitingDeployment).toEqual([]);
  });

  it('lists issues labelled sdlc:task without state as untracked', async () => {
    const h = setup();
    h.tracker.seedTask(task(1, 'feature'));
    h.tracker.issues.push({
      number: 9,
      title: 'Hand-made task',
      body: '',
      labels: ['sdlc:task'],
      open: true,
      onBoard: false,
    });
    h.tracker.issues.push({ number: 10, title: 'Unrelated', body: '', labels: ['bug'], open: true, onBoard: false });

    const report = await statusReport(h.ctx, { staleDays: 7 });

    expect(report.untracked).toEqual([{ issue: 9, title: 'Hand-made task' }]);
    expect(report.pendingReconcile.filter(a => a.issue === 9)).toEqual([]);
    expect(issues(Object.values(report.byStatus).flat())).toEqual([1]);
  });

  describe('closed lookback', () => {
    /** The clock reads 2026-06-01, so the default 30 days reach back to 2026-05-02. */
    const OLD = '2026-04-01T00:00:00.000Z';
    const RECENT = '2026-05-20T00:00:00.000Z';
    const done = (issue: number): TaskState =>
      task(issue, 'feature', { status: 'done', phase: 'delivery', outcome: 'completed', waitingOn: 'none' });
    const handMade = (number: number, updatedAt: string) =>
      h.tracker.issues.push({ number, title: `Hand-made ${number}`, body: '', labels: ['sdlc:task'], open: false, onBoard: false, updatedAt });
    let h: ReturnType<typeof setup>;

    beforeEach(() => {
      h = setup();
      h.tracker.seedTask(task(1, 'feature', { status: 'in_progress', phase: 'implementation' }), { updatedAt: OLD });
      h.tracker.seedTask(done(2), { open: false, updatedAt: OLD });
      h.tracker.seedTask(done(3), { open: false, updatedAt: RECENT });
      handMade(8, OLD);
      handMade(9, RECENT);
    });

    it('scans open tasks and the tasks closed within closedLookbackDays of the clock', async () => {
      const scan = vi.spyOn(h.tracker, 'scanTasks');

      await statusReport(h.ctx, { staleDays: 7 });

      expect(scan).toHaveBeenCalledTimes(1);
      expect(scan).toHaveBeenCalledWith({ closedSince: '2026-05-02' });
    });

    it('leaves out tasks and untracked issues closed before the lookback, never an open task', async () => {
      const report = await statusReport(h.ctx, { staleDays: 7 });

      expect(issues(report.byStatus.in_progress)).toEqual([1]);
      expect(issues(report.byStatus.done)).toEqual([3]);
      expect(report.untracked).toEqual([{ issue: 9, title: 'Hand-made 9' }]);
    });

    it('lists everything with all', async () => {
      const scan = vi.spyOn(h.tracker, 'scanTasks');

      const report = await statusReport(h.ctx, { staleDays: 7, all: true });

      expect(scan).toHaveBeenCalledTimes(1);
      expect(scan).toHaveBeenCalledWith({});
      expect(issues(report.byStatus.done)).toEqual([2, 3]);
      expect(report.untracked.map(u => u.issue)).toEqual([8, 9]);
    });

    it('follows the configured lookback', async () => {
      h = setup({ ...cfg, reconcile: { closedLookbackDays: 7 } });
      const scan = vi.spyOn(h.tracker, 'scanTasks');

      await statusReport(h.ctx, { staleDays: 7 });

      expect(scan).toHaveBeenCalledWith({ closedSince: '2026-05-25' });
    });
  });

  it('is empty for a repository without tasks', async () => {
    const h = setup();

    const report = await statusReport(h.ctx, { staleDays: 7 });

    expect(Object.values(report.byStatus).flat()).toEqual([]);
    expect(report.byStatus.backlog).toEqual([]);
    expect(report).toMatchObject({
      waitingOnOwner: [],
      staleAwaitingDeployment: [],
      stalePausedOnAgent: [],
      untracked: [],
      pendingReconcile: [],
      queued: { outbox: 0, gaps: 0 },
      orphanWorktrees: [],
    });
  });

  it('scans the task issues once, the dry-run reconcile included', async () => {
    const h = setup();
    h.tracker.seedTask(task(1, 'feature', { status: 'in_progress' }));
    const scan = vi.spyOn(h.tracker, 'scanTasks');
    const tracked = vi.spyOn(h.tracker, 'listTrackedTasks');
    const untracked = vi.spyOn(h.tracker, 'listUntracked');

    await statusReport(h.ctx, { staleDays: 7 });

    expect(scan).toHaveBeenCalledTimes(1);
    expect(tracked).not.toHaveBeenCalled();
    expect(untracked).not.toHaveBeenCalled();
  });

  describe('pendingReconcile', () => {
    it('shows what a dry-run reconcile would change and writes nothing', async () => {
      const h = setup();
      h.tracker.seedTask(
        task(1, 'tooling', {
          phase: 'review',
          status: 'in_review',
          waitingOn: 'owner',
          prs: [{ number: 51, scope: 'final' }],
        }),
      );
      h.tracker.prs.push({
        issue: 1,
        number: 51,
        url: 'https://github.test/pull/51',
        merged: true,
        mergeSha: A,
        mergedAt: ago(1),
        baseRef: 'main',
        body: 'Related to #1\nScope: final',
      });
      const writesBefore = h.tracker.writes;

      const report = await statusReport(h.ctx, { staleDays: 7 });

      expect(report.pendingReconcile.map(a => a.kind)).toEqual(['pr_merged', 'fields_synced', 'issue_closed']);
      expect(report.pendingReconcile[0]).toMatchObject({ issue: 1, kind: 'pr_merged' });
      expect(h.tracker.writes).toBe(writesBefore);
      expect((await h.tracker.getTask(1)).state.status).toBe('in_review');
    });

    it('keeps errors and leaves out ignored approvals and skipped task types', async () => {
      const h = setup();
      // An error: awaiting deployment with no targets declared.
      h.tracker.seedTask(awaiting(1, ago(1), { targets: [], pendingTargets: [] }));
      // Skipped: its type is not enabled.
      h.tracker.seedTask(task(2, 'feature', { type: 'retired-type' }));
      // Ignored: a stray command that does not fit the task.
      h.tracker.seedTask(task(3, 'feature', { status: 'in_progress' }));
      h.tracker.seedComment(3, { body: '/approve', author: 'shop-owner', createdAt: ago(1) });

      const report = await statusReport(h.ctx, { staleDays: 7 });

      expect(report.pendingReconcile.map(a => [a.issue, a.kind])).toEqual([[1, 'error']]);
    });

    it('surfaces a reconcile failure as a single error entry instead of failing', async () => {
      const h = setup({ ...cfg, taskTypes: { ...cfg.taskTypes, enabled: ['no-such-type'] } });
      h.tracker.seedTask(task(1, 'feature', { status: 'in_progress' }));

      const report = await statusReport(h.ctx, { staleDays: 7 });

      expect(report.pendingReconcile).toHaveLength(1);
      expect(report.pendingReconcile[0]).toMatchObject({ issue: 0, kind: 'error' });
      expect(report.pendingReconcile[0].detail).toContain('no-such-type');
      expect(issues(report.byStatus.in_progress)).toEqual([1]);
    });
  });

  it('fails when the tasks cannot be read', async () => {
    const h = setup();
    h.tracker.failNext('scanTasks');

    await expect(statusReport(h.ctx, { staleDays: 7 })).rejects.toThrow(/scanTasks/);
  });
});

describe('orphanWorktrees', () => {
  const PORCELAIN = [
    ['worktree /repo', 'HEAD 1111', 'branch refs/heads/main'],
    ['worktree /repo/.worktrees/1-live', 'HEAD 2222', 'branch refs/heads/task/1-live'],
    ['worktree /repo/.worktrees/2-finished', 'HEAD 3333', 'branch refs/heads/task/2-finished'],
    ['worktree /repo/.worktrees/9-lost', 'HEAD 4444', 'branch refs/heads/task/9-lost'],
    ['worktree /repo/.worktrees/old', 'HEAD 5555', 'detached'],
    ['worktree /elsewhere/9-lost', 'HEAD 6666', 'branch refs/heads/task/9-lost'],
  ]
    .map(lines => lines.join('\n'))
    .join('\n\n');

  const fakeGit = (stdout = PORCELAIN, code = 0): { git: GitRunner; calls: string[][] } => {
    const calls: string[][] = [];
    return {
      calls,
      git: async args => {
        calls.push(args);
        return { stdout, stderr: code === 0 ? '' : 'fatal: not a git repository', code };
      },
    };
  };

  function seeded() {
    const h = setup();
    h.tracker.seedTask(task(1, 'feature', { status: 'in_progress', phase: 'implementation' }));
    h.tracker.seedTask(task(2, 'feature', { status: 'done', phase: 'delivery', outcome: 'completed' }));
    return h;
  }

  it('lists the worktrees under .worktrees/ whose task is untracked or done, or that are detached', async () => {
    const h = seeded();
    const { git, calls } = fakeGit();

    const report = await statusReport(h.ctx, { staleDays: 7, git, repoRoot: '/repo' });

    expect(calls).toEqual([['worktree', 'list', '--porcelain']]);
    expect(report.orphanWorktrees).toEqual([
      { path: '/repo/.worktrees/2-finished', branch: 'task/2-finished', reason: 'task-done' },
      { path: '/repo/.worktrees/9-lost', branch: 'task/9-lost', reason: 'no-task' },
      { path: '/repo/.worktrees/old', reason: 'detached' },
    ]);
  });

  describe('a worktree whose task is not in the scan', () => {
    /** #9 closed a year ago, long before the lookback: the scan does not hold it. */
    function closedLongAgo(h: ReturnType<typeof setup>, overrides: Partial<TaskState> = {}): void {
      h.tracker.seedTask(
        task(9, 'feature', { status: 'done', phase: 'delivery', outcome: 'completed', ...overrides }),
        { open: false, updatedAt: ago(400) },
      );
    }
    const lost = { path: '/repo/.worktrees/9-lost', branch: 'task/9-lost' };

    it('is task-done when its task closed before the lookback and is done', async () => {
      const h = seeded();
      closedLongAgo(h);
      const scanned = await h.tracker.scanTasks({ closedSince: ago(30) });
      expect(scanned.tracked.map(t => t.issue)).not.toContain(9);

      const report = await statusReport(h.ctx, { staleDays: 7, git: fakeGit().git, repoRoot: '/repo' });

      expect(report.orphanWorktrees).toContainEqual({ ...lost, reason: 'task-done' });
    });

    it('stays no-task when the task is not done', async () => {
      const h = seeded();
      closedLongAgo(h, { status: 'in_progress', phase: 'implementation', outcome: 'cancelled' });

      const report = await statusReport(h.ctx, { staleDays: 7, git: fakeGit().git, repoRoot: '/repo' });

      expect(report.orphanWorktrees).toContainEqual({ ...lost, reason: 'no-task' });
    });

    it('stays no-task when the lookup fails, and so does the rest of the report', async () => {
      const h = seeded();
      closedLongAgo(h);
      h.tracker.failNext('getTask');

      const report = await statusReport(h.ctx, { staleDays: 7, git: fakeGit().git, repoRoot: '/repo' });

      expect(report.orphanWorktrees.map(orphan => orphan.reason)).toEqual(['task-done', 'no-task', 'detached']);
      expect(issues(report.byStatus.in_progress)).toEqual([1]);
    });

    it('stays no-task when no issue has that number', async () => {
      const h = seeded();

      const report = await statusReport(h.ctx, { staleDays: 7, git: fakeGit().git, repoRoot: '/repo' });

      expect(report.orphanWorktrees).toContainEqual({ ...lost, reason: 'no-task' });
    });

    it('is looked up only for worktrees the scan does not know, and not at all with --all', async () => {
      const h = seeded();
      closedLongAgo(h);
      const lookups: string[] = [];
      const getTask = h.tracker.getTask.bind(h.tracker);
      h.tracker.getTask = async issue => {
        lookups.push(`#${issue}`);
        return getTask(issue);
      };

      await statusReport(h.ctx, { staleDays: 7, git: fakeGit().git, repoRoot: '/repo' });
      expect(lookups).toEqual(['#9']);

      lookups.length = 0;
      const all = await statusReport(h.ctx, { staleDays: 7, all: true, git: fakeGit().git, repoRoot: '/repo' });
      expect(lookups).toEqual([]);
      expect(all.orphanWorktrees).toContainEqual({ ...lost, reason: 'task-done' });
    });
  });

  it('takes the repository root from the context when the options have none', async () => {
    const h = seeded();
    h.ctx.repoRoot = '/repo';

    const report = await statusReport(h.ctx, { staleDays: 7, git: fakeGit().git });

    expect(report.orphanWorktrees.map(orphan => orphan.reason)).toEqual(['task-done', 'no-task', 'detached']);
  });

  it('judges worktrees by the tasks of the whole scan, an issue without a readable state included as untracked', async () => {
    const h = seeded();
    h.tracker.issues.push({ number: 9, title: 'Hand-made', body: '', labels: ['sdlc:task'], open: true, onBoard: false });

    const report = await statusReport(h.ctx, { staleDays: 7, git: fakeGit().git, repoRoot: '/repo' });

    expect(report.orphanWorktrees.find(orphan => orphan.branch === 'task/9-lost')?.reason).toBe('no-task');
  });

  it('is empty without a git runner or a repository root', async () => {
    const h = seeded();

    expect((await statusReport(h.ctx, { staleDays: 7 })).orphanWorktrees).toEqual([]);
    expect((await statusReport(h.ctx, { staleDays: 7, git: fakeGit().git })).orphanWorktrees).toEqual([]);
    expect((await statusReport(h.ctx, { staleDays: 7, repoRoot: '/repo' })).orphanWorktrees).toEqual([]);
  });

  it('is empty, and the rest of the report is still there, when git fails or cannot run', async () => {
    const h = seeded();
    const failing = fakeGit('', 128).git;
    const missing: GitRunner = async () => {
      throw new Error('git not found; install https://git-scm.com');
    };

    for (const git of [failing, missing]) {
      const report = await statusReport(h.ctx, { staleDays: 7, git, repoRoot: '/repo' });
      expect(report.orphanWorktrees).toEqual([]);
      expect(issues(report.byStatus.in_progress)).toEqual([1]);
    }
  });

  it('writes nothing: git is only asked to list', async () => {
    const h = seeded();
    const { git, calls } = fakeGit();
    const writes = h.tracker.writes;

    await statusReport(h.ctx, { staleDays: 7, git, repoRoot: '/repo' });

    expect(calls.every(call => call[0] === 'worktree' && call[1] === 'list')).toBe(true);
    expect(h.tracker.writes).toBe(writes);
  });
});

describe('groups', () => {
  const flow: Config = { ...cfg, flow: { wip: {}, ready: { maxTouch: 20 } } };
  const group = (h: ReturnType<typeof setup>, number: number, title: string, open = true): void => {
    h.tracker.issues.push({ number, title, body: '', labels: [GROUP_LABEL], open, onBoard: true });
  };
  const member = (h: ReturnType<typeof setup>, groupNumber: number, state: TaskState, options = {}): void => {
    h.tracker.seedTask(state, options);
    h.tracker.parents.set(state.issue, groupNumber);
  };
  const doneTask = (issue: number): TaskState =>
    task(issue, 'feature', { status: 'done', phase: 'delivery', outcome: 'completed', waitingOn: 'none' });
  const cancelledTask = (issue: number): TaskState =>
    task(issue, 'feature', { status: 'done', phase: 'delivery', outcome: 'cancelled', cancelReason: 'dropped', waitingOn: 'none' });
  const inProgress = (issue: number): TaskState => task(issue, 'feature', { status: 'in_progress', phase: 'implementation' });

  it('has no groups key without the flow config, and does not look for groups', async () => {
    const h = setup();
    group(h, 7, 'Search overhaul');
    const listGroups = vi.spyOn(h.tracker, 'listGroups');

    const report = await statusReport(h.ctx, { staleDays: 7 });

    expect('groups' in report).toBe(false);
    expect(listGroups).not.toHaveBeenCalled();
  });

  it('has an empty groups list with the flow config and no group', async () => {
    const h = setup(flow);
    h.tracker.seedTask(inProgress(1));

    expect((await statusReport(h.ctx, { staleDays: 7 })).groups).toEqual([]);
  });

  it('lists an open group with its progress, its counts and its members', async () => {
    const h = setup(flow);
    group(h, 7, 'Search overhaul');
    member(h, 7, awaiting(11, ago(2)), { title: 'Index' });
    member(h, 7, awaiting(12, ago(1)), { title: 'Query' });

    const report = await statusReport(h.ctx, { staleDays: 7 });

    expect(report.groups).toHaveLength(1);
    expect(report.groups?.[0]).toMatchObject({
      issue: 7,
      title: 'Search overhaul',
      progress: 'awaiting_deployment',
      merged: 2,
      total: 2,
      cancelled: 0,
    });
    expect(report.groups?.[0]?.members.map(m => [m.issue, m.title, m.status])).toEqual([
      [11, 'Index', 'awaiting_deployment'],
      [12, 'Query', 'awaiting_deployment'],
    ]);
  });

  it('is in progress while a member is not awaiting deployment or done', async () => {
    const h = setup(flow);
    group(h, 7, 'Search overhaul');
    member(h, 7, awaiting(11, ago(2)));
    member(h, 7, inProgress(12));

    expect((await statusReport(h.ctx, { staleDays: 7 })).groups?.[0]).toMatchObject({
      progress: 'in_progress',
      merged: 1,
      total: 2,
    });
  });

  it('leaves cancelled members out of the counts and reports them apart', async () => {
    const h = setup(flow);
    group(h, 7, 'Search overhaul');
    member(h, 7, awaiting(11, ago(2)));
    member(h, 7, awaiting(12, ago(2)));
    member(h, 7, cancelledTask(13));

    const [summary] = (await statusReport(h.ctx, { staleDays: 7 })).groups ?? [];

    expect(summary).toMatchObject({ progress: 'awaiting_deployment', merged: 2, total: 2, cancelled: 1 });
    expect(summary?.members.map(m => m.issue)).toEqual([11, 12, 13]);
  });

  it('leaves a closed group out', async () => {
    const h = setup(flow);
    group(h, 7, 'Shipped', false);
    member(h, 7, doneTask(11), { open: false });
    group(h, 8, 'Open group');
    member(h, 8, inProgress(12));

    expect((await statusReport(h.ctx, { staleDays: 7 })).groups?.map(g => g.issue)).toEqual([8]);
  });

  it('lists the groups by issue number', async () => {
    const h = setup(flow);
    group(h, 9, 'Second');
    group(h, 8, 'First');

    expect((await statusReport(h.ctx, { staleDays: 7 })).groups?.map(g => g.issue)).toEqual([8, 9]);
  });

  it('reads a member closed before the lookback, which the scan leaves out', async () => {
    const h = setup(flow);
    group(h, 7, 'Search overhaul');
    member(h, 7, doneTask(11), { open: false, updatedAt: '2026-01-01T00:00:00.000Z' });
    member(h, 7, awaiting(12, ago(1)));

    const [summary] = (await statusReport(h.ctx, { staleDays: 7 })).groups ?? [];

    expect(summary).toMatchObject({ progress: 'awaiting_deployment', merged: 2, total: 2 });
    expect(summary?.members.map(m => m.issue)).toEqual([11, 12]);
  });

  it('does not read again a member the scan holds', async () => {
    const h = setup(flow);
    group(h, 7, 'Search overhaul');
    member(h, 7, awaiting(11, ago(1)));
    const getTask = vi.spyOn(h.tracker, 'getTask');

    await statusReport(h.ctx, { staleDays: 7 });

    expect(getTask).not.toHaveBeenCalled();
  });

  it('leaves out a sub-issue that is not a task', async () => {
    const h = setup(flow);
    group(h, 7, 'Search overhaul');
    member(h, 7, awaiting(11, ago(1)));
    h.tracker.issues.push({ number: 30, title: 'A note', body: '', labels: [], open: true, onBoard: false });
    h.tracker.parents.set(30, 7);

    const [summary] = (await statusReport(h.ctx, { staleDays: 7 })).groups ?? [];

    expect(summary?.members.map(m => m.issue)).toEqual([11]);
    expect(summary).toMatchObject({ progress: 'awaiting_deployment', merged: 1, total: 1 });
  });

  it('leaves out a group whose members cannot be read, and still reports the rest', async () => {
    const h = setup(flow);
    group(h, 7, 'Search overhaul');
    member(h, 7, awaiting(11, ago(1)));
    group(h, 8, 'Other');
    member(h, 8, inProgress(12));
    h.tracker.failNext('listSubIssues');

    const report = await statusReport(h.ctx, { staleDays: 7 });

    expect(report.groups?.map(g => g.issue)).toEqual([8]);
    expect(issues(report.byStatus.in_progress)).toEqual([12]);
  });

  it('is still a report when the groups cannot be listed', async () => {
    const h = setup(flow);
    h.tracker.seedTask(inProgress(1));
    h.tracker.failNext('listGroups');

    const report = await statusReport(h.ctx, { staleDays: 7 });

    expect(report.groups).toEqual([]);
    expect(issues(report.byStatus.in_progress)).toEqual([1]);
  });

  it('writes nothing', async () => {
    const h = setup(flow);
    group(h, 7, 'Search overhaul');
    member(h, 7, awaiting(11, ago(1)));
    const writes = h.tracker.writes;

    await statusReport(h.ctx, { staleDays: 7 });

    expect(h.tracker.writes).toBe(writes);
  });

  it('shows in pendingReconcile that a group of finished members would be closed', async () => {
    const h = setup(flow);
    group(h, 7, 'Search overhaul');
    member(h, 7, doneTask(11), { open: false });
    member(h, 7, cancelledTask(12), { open: false });
    // The task issues are closed, but the group is still open.
    const report = await statusReport(h.ctx, { staleDays: 7 });

    expect(report.pendingReconcile.map(a => [a.issue, a.kind])).toContainEqual([7, 'group_closed']);
    expect(h.tracker.issues.find(i => i.number === 7)?.open).toBe(true);
  });
});

describe('flowReport', () => {
  /** The clock reads 2026-06-01T00:00Z, so 30 days reach back to 2026-05-02T00:00Z. */
  const done = (issue: number, doneAt: string): TaskState =>
    task(issue, 'feature', { status: 'done', phase: 'delivery', outcome: 'completed', waitingOn: 'none', doneAt, updatedAt: doneAt });
  let h: ReturnType<typeof setup>;

  beforeEach(() => {
    h = setup();
    // Done 5 days ago, issue created 9 days ago: a lead time of 4 days.
    h.tracker.seedTask(done(1, ago(5)), { open: false, updatedAt: ago(5), createdAt: ago(9), closedAt: ago(5) });
    // Done 40 days ago: closed before a 30-day window, inside a 60-day one.
    h.tracker.seedTask(done(2, ago(40)), { open: false, updatedAt: ago(40), createdAt: ago(46), closedAt: ago(40) });
    h.tracker.seedTask(task(3, 'feature', { status: 'in_progress', phase: 'implementation' }), { updatedAt: ago(100) });
  });

  it('makes one scan, of the open tasks and those closed since the start of the window, and nothing else', async () => {
    const { tracker, calls } = recordCalls(h.tracker);

    await flowReport({ ...h.ctx, tracker }, { days: 30 });

    expect(calls).toEqual([{ method: 'scanTasks', args: [{ closedSince: '2026-05-02' }] }]);
  });

  it('reads the closed tasks back to the start of the window, in UTC, whatever the time of day', async () => {
    const scan = vi.spyOn(h.tracker, 'scanTasks');

    await flowReport({ ...h.ctx, now: () => '2026-06-01T15:30:00.000Z' }, { days: 7 });

    expect(scan).toHaveBeenCalledWith({ closedSince: '2026-05-25' });
  });

  it('counts the tasks that were done in the window, and the window is --days wide', async () => {
    const thirty = (await flowReport(h.ctx, { days: 30 })).flow;
    const sixty = (await flowReport(h.ctx, { days: 60 })).flow;

    expect(thirty).toMatchObject({ days: 30, to: NOW, from: ago(30) });
    expect(thirty.leadTime).toEqual({ n: 1, medianMs: 4 * DAY, p85Ms: 4 * DAY, clamped: 0 });
    expect(sixty).toMatchObject({ days: 60, from: ago(60) });
    expect(sixty.leadTime.n).toBe(2);
  });

  it('knows which task types end on a deploy from the configuration', async () => {
    h.tracker.seedTask(done(4, ago(2)), { open: false, updatedAt: ago(2), createdAt: ago(3) });
    // Merged 12 hours before it was done: a deploy wait for a feature, which ends on a deploy.
    const merged = done(5, ago(1));
    h.tracker.seedTask({ ...merged, finalMergedAt: ago(1, 12) }, { open: false, updatedAt: ago(1), createdAt: ago(3) });

    const { flow } = await flowReport(h.ctx, { days: 30 });

    expect(flow.deployWait).toEqual({ n: 1, medianMs: 12 * HOUR, p85Ms: 12 * HOUR, clamped: 0 });
  });

  it('fails with the scan\'s own error, as when a closed-issue list was cut', async () => {
    const cut = new Error('gh issue list returned 1000 results, its limit of 1000; some may be missing');
    vi.spyOn(h.tracker, 'scanTasks').mockRejectedValue(cut);

    await expect(flowReport(h.ctx, { days: 30 })).rejects.toBe(cut);
  });

  it('refuses a window that starts before any date that can be read, without asking GitHub', async () => {
    const scan = vi.spyOn(h.tracker, 'scanTasks');

    await expect(flowReport(h.ctx, { days: Number.MAX_SAFE_INTEGER })).rejects.toThrow(RangeError);
    await expect(flowReport({ ...h.ctx, now: () => 'yesterday' }, { days: 30 })).rejects.toThrow(RangeError);

    expect(scan).not.toHaveBeenCalled();
  });
});
