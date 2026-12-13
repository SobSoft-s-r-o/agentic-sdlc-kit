import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { CommandContext } from '../../src/commands/context.js';
import { loadConfig, typeRegistry, type Config } from '../../src/config/schema.js';
import { STATE_MARKER } from '../../src/core/stateComment.js';
import { newTask } from '../../src/core/stateMachine.js';
import type { TaskState } from '../../src/core/types.js';
import { reconcile, type ReconcileAction } from '../../src/engine/reconcile.js';
import { GROUP_LABEL } from '../../src/tracker/types.js';
import { FakeTracker } from '../support/fakeTracker.js';

const baseCfg = loadConfig(join(dirname(fileURLToPath(import.meta.url)), '../fixtures/config/valid.yaml'));
/** Feature groups need the `flow` block. */
const flowCfg: Config = { ...baseCfg, flow: { wip: {}, ready: { maxTouch: 20 } } };
const types = typeRegistry(baseCfg);

const T0 = '2026-03-01T00:00:00.000Z';
const MERGED = '2026-03-15T00:00:00.000Z';
const DEPLOYED = '2026-03-25T00:00:00.000Z';
const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const GROUP = 7;

function setup(config: Config = flowCfg) {
  const tracker = new FakeTracker();
  tracker.owners = [...config.owners];
  tracker.agents = [...config.agents];
  let tick = 0;
  const ctx: CommandContext = {
    tracker,
    cfg: config,
    now: () => new Date(Date.UTC(2026, 5, 1, 0, 0, ++tick)).toISOString(),
    out: () => undefined,
    err: () => undefined,
  };
  return { tracker, ctx };
}
type Harness = ReturnType<typeof setup>;

function task(issue: number, overrides: Partial<TaskState> = {}): TaskState {
  return { ...newTask({ issue, type: types.get('feature')!, summary: `Task ${issue}`, now: T0 }), ...overrides };
}

const underway = (issue: number): TaskState => task(issue, { status: 'in_progress', phase: 'implementation' });
const awaiting = (issue: number): TaskState =>
  task(issue, {
    phase: 'delivery',
    status: 'awaiting_deployment',
    waitingOn: 'external',
    targets: ['web'],
    pendingTargets: ['web'],
    prs: [{ number: 50 + issue, scope: 'final', mergeSha: A }],
    finalMergedAt: MERGED,
  });
const done = (issue: number): TaskState =>
  task(issue, { phase: 'delivery', status: 'done', outcome: 'completed', waitingOn: 'none', targets: ['web'] });
const cancelled = (issue: number): TaskState =>
  task(issue, { phase: 'delivery', status: 'done', outcome: 'cancelled', cancelReason: 'dropped', waitingOn: 'none' });

/** A group issue on the board; `open: false` for a closed one. */
function group(h: Harness, number = GROUP, options: { open?: boolean; title?: string } = {}): void {
  const open = options.open ?? true;
  h.tracker.issues.push({
    number,
    title: options.title ?? `Group ${number}`,
    body: '',
    labels: [GROUP_LABEL],
    open,
    ...(!open && { closeReason: 'completed' as const }),
    onBoard: true,
  });
}

/** Seeds `state` as a task and makes it a member of `groupNumber`; a done task's issue is closed. */
function member(h: Harness, state: TaskState, options: { group?: number; updatedAt?: string } = {}): void {
  h.tracker.seedTask(state, { open: state.status !== 'done', ...(options.updatedAt && { updatedAt: options.updatedAt }) });
  h.tracker.parents.set(state.issue, options.group ?? GROUP);
}

function mergedPr(h: Harness, issue: number, number: number): void {
  h.tracker.prs.push({
    issue,
    number,
    url: `https://github.test/pull/${number}`,
    merged: true,
    mergeSha: A,
    mergedAt: MERGED,
    baseRef: 'main',
    body: `Related to #${issue}\nScope: final`,
  });
}

function deployedToWeb(h: Harness): void {
  h.tracker.ancestors.add(`${A}>${B}`);
  h.tracker.deployments.push({
    id: 1,
    sha: B,
    environment: 'production-web',
    url: 'https://github.test/deployments/1',
    createdAt: DEPLOYED,
  });
}

const issueOf = (h: Harness, n: number) => h.tracker.issues.find(i => i.number === n)!;
const ofGroup = (actions: ReconcileAction[], number = GROUP) => actions.filter(a => a.issue === number);
const kindsOf = (actions: ReconcileAction[], number = GROUP) => ofGroup(actions, number).map(a => a.kind);
const visible = (h: Harness, thread: number) =>
  h.tracker.comments.filter(c => c.issue === thread && !c.body.startsWith(STATE_MARKER));

describe('reconcile: a group that is done', () => {
  it('closes a group whose members are all done or cancelled, and sets its board Status to Done', async () => {
    const h = setup();
    group(h);
    member(h, done(11));
    member(h, cancelled(12));

    const result = await reconcile(h.ctx, {});

    expect(result.errors).toBe(0);
    expect(ofGroup(result.actions)).toEqual([{ issue: GROUP, kind: 'group_closed', detail: expect.stringContaining('done or cancelled') }]);
    expect(issueOf(h, GROUP)).toMatchObject({ open: false, closeReason: 'completed' });
    expect(h.tracker.fields.get(GROUP)?.status).toBe('Done');
  });

  it('closes the group in the run that completes its last member, and reports the change of status first', async () => {
    const h = setup();
    group(h);
    member(h, done(11));
    member(h, awaiting(12));
    deployedToWeb(h);

    const result = await reconcile(h.ctx, {});

    expect(result.errors).toBe(0);
    expect(kindsOf(result.actions)).toEqual(['group_status', 'group_closed']);
    expect(ofGroup(result.actions)[0]!.detail).toBe('Awaiting deployment -> Done');
    expect(issueOf(h, GROUP).open).toBe(false);
    expect(h.tracker.fields.get(GROUP)?.status).toBe('Done');
  });

  it('does not close a group while a member awaits deployment, and sets Awaiting deployment', async () => {
    const h = setup();
    group(h);
    member(h, done(11));
    member(h, awaiting(12));

    const result = await reconcile(h.ctx, {});

    expect(kindsOf(result.actions)).toEqual([]);
    expect(issueOf(h, GROUP).open).toBe(true);
    expect(h.tracker.fields.get(GROUP)?.status).toBe('Awaiting deployment');
  });

  it('does not close a group while a member is still in progress, and sets In progress', async () => {
    const h = setup();
    group(h);
    member(h, done(11));
    member(h, underway(12));

    const result = await reconcile(h.ctx, {});

    expect(kindsOf(result.actions)).toEqual([]);
    expect(issueOf(h, GROUP).open).toBe(true);
    expect(h.tracker.fields.get(GROUP)?.status).toBe('In progress');
  });

  it('leaves a group open whose members are all cancelled: nothing shipped', async () => {
    const h = setup();
    group(h);
    member(h, cancelled(11));
    member(h, cancelled(12));

    const result = await reconcile(h.ctx, {});

    expect(kindsOf(result.actions)).toEqual([]);
    expect(issueOf(h, GROUP).open).toBe(true);
    expect(h.tracker.fields.get(GROUP)?.status).toBe('In progress');
  });

  it('leaves a group open that has no member yet', async () => {
    const h = setup();
    group(h);

    const result = await reconcile(h.ctx, {});

    expect(kindsOf(result.actions)).toEqual([]);
    expect(issueOf(h, GROUP).open).toBe(true);
    expect(h.tracker.fields.get(GROUP)?.status).toBe('In progress');
  });

  it('does not count a sub-issue that is not a task', async () => {
    const h = setup();
    group(h);
    member(h, done(11));
    h.tracker.issues.push({ number: 30, title: 'A note', body: '', labels: [], open: true, onBoard: false });
    h.tracker.parents.set(30, GROUP);

    const result = await reconcile(h.ctx, {});

    expect(kindsOf(result.actions)).toEqual(['group_closed']);
  });

  it('counts a member closed before the lookback, which the scan leaves out', async () => {
    const h = setup();
    group(h);
    member(h, done(11), { updatedAt: '2025-01-01T00:00:00.000Z' });
    member(h, done(12), { updatedAt: '2025-01-01T00:00:00.000Z' });
    const scanned = (await h.tracker.scanTasks({ closedSince: '2026-05-01' })).tracked.map(t => t.issue);
    expect(scanned).toEqual([]);

    const result = await reconcile(h.ctx, {});

    expect(kindsOf(result.actions)).toEqual(['group_closed']);
  });

  it('writes the group once and leaves a closed group alone on the next run', async () => {
    const h = setup();
    group(h);
    member(h, done(11));
    await reconcile(h.ctx, {});
    const writes = h.tracker.writes;

    const again = await reconcile(h.ctx, {});

    expect(kindsOf(again.actions)).toEqual([]);
    expect(h.tracker.writes).toBe(writes);
  });
});

describe('reconcile: the board Status of a group', () => {
  it('reports a change of progress made by this run, and syncs the board', async () => {
    const h = setup();
    group(h);
    h.tracker.seedTask(
      task(11, { phase: 'review', status: 'in_review', waitingOn: 'owner', targets: ['web'], prs: [{ number: 61, scope: 'final' }] }),
    );
    h.tracker.parents.set(11, GROUP);
    mergedPr(h, 11, 61);
    member(h, awaiting(12));

    const result = await reconcile(h.ctx, {});

    expect(result.errors).toBe(0);
    expect(ofGroup(result.actions)).toEqual([
      { issue: GROUP, kind: 'group_status', detail: 'In progress -> Awaiting deployment' },
    ]);
    expect(h.tracker.fields.get(GROUP)?.status).toBe('Awaiting deployment');
    expect(issueOf(h, GROUP).open).toBe(true);
  });

  it('repairs a board that is behind without reporting it, as it does for a task', async () => {
    const h = setup();
    group(h);
    member(h, awaiting(11));
    expect(h.tracker.fields.get(GROUP)).toBeUndefined();

    const result = await reconcile(h.ctx, {});

    expect(kindsOf(result.actions)).toEqual([]);
    expect(h.tracker.fields.get(GROUP)?.status).toBe('Awaiting deployment');
  });

  it('writes only the Status: every other board field of the group stays empty', async () => {
    const h = setup();
    group(h);
    member(h, underway(11));

    await reconcile(h.ctx, {});

    expect(h.tracker.fields.get(GROUP)).toEqual({
      status: 'In progress',
      phase: '',
      type: '',
      waitingOn: '',
      summary: '',
      currentStep: '',
      nextStep: '',
      pendingTargets: '',
      agent: '',
      lastUpdate: '',
    });
  });

  it('reports a failed sync as an error and still closes the group', async () => {
    const h = setup();
    group(h);
    member(h, done(11));
    h.tracker.failNext('syncFields');

    const result = await reconcile(h.ctx, {});

    expect(result.errors).toBe(1);
    expect(ofGroup(result.actions).map(a => a.kind)).toEqual(['error', 'group_closed']);
    expect(issueOf(h, GROUP).open).toBe(false);
  });
});

describe('reconcile: a group that is closed', () => {
  it('reopens it when a member is not done, with a comment that names the member', async () => {
    const h = setup();
    group(h, GROUP, { open: false });
    member(h, done(11));
    member(h, underway(12));

    const result = await reconcile(h.ctx, {});

    expect(result.errors).toBe(0);
    expect(ofGroup(result.actions)).toEqual([{ issue: GROUP, kind: 'group_reopened', detail: expect.stringContaining('#12') }]);
    expect(issueOf(h, GROUP).open).toBe(true);
    const [comment, ...rest] = visible(h, GROUP);
    expect(rest).toEqual([]);
    expect(comment!.body).toContain('#12');
    expect(comment!.body).toMatch(/reopen/i);
    expect(comment!.body).not.toContain('#11');
    expect(h.tracker.fields.get(GROUP)?.status).toBe('In progress');
  });

  it('names every member that is not done', async () => {
    const h = setup();
    group(h, GROUP, { open: false });
    member(h, underway(13));
    member(h, awaiting(11));
    member(h, done(12));

    await reconcile(h.ctx, {});

    expect(visible(h, GROUP)[0]!.body).toContain('#11, #13');
    expect(visible(h, GROUP)[0]!.body).not.toContain('#12');
  });

  it('reopens it when the member that is not done only awaits deployment', async () => {
    const h = setup();
    group(h, GROUP, { open: false });
    member(h, awaiting(11));

    const result = await reconcile(h.ctx, {});

    expect(kindsOf(result.actions)).toEqual(['group_reopened']);
    expect(h.tracker.fields.get(GROUP)?.status).toBe('Awaiting deployment');
  });

  it('does not comment again on the next run', async () => {
    const h = setup();
    group(h, GROUP, { open: false });
    member(h, underway(11));
    await reconcile(h.ctx, {});

    const again = await reconcile(h.ctx, {});

    expect(kindsOf(again.actions)).toEqual([]);
    expect(visible(h, GROUP)).toHaveLength(1);
  });

  it('leaves it closed when no member is open: done ones, cancelled ones, or none', async () => {
    const h = setup();
    group(h, 7, { open: false });
    member(h, done(11), { group: 7 });
    group(h, 8, { open: false });
    member(h, cancelled(12), { group: 8 });
    group(h, 9, { open: false });

    const result = await reconcile(h.ctx, {});

    expect([7, 8, 9].flatMap(n => kindsOf(result.actions, n))).toEqual([]);
    expect([7, 8, 9].map(n => issueOf(h, n).open)).toEqual([false, false, false]);
    expect(h.tracker.fields.has(7)).toBe(false);
  });

  it('does not read the members of a closed group beyond the scan', async () => {
    const h = setup();
    group(h, GROUP, { open: false });
    member(h, done(11), { updatedAt: '2025-01-01T00:00:00.000Z' });
    const getTask = vi.spyOn(h.tracker, 'getTask');

    await reconcile(h.ctx, {});

    expect(getTask).not.toHaveBeenCalled();
  });

  it('writes nothing and posts nothing in a dry run', async () => {
    const h = setup();
    group(h, GROUP, { open: false });
    member(h, underway(11));
    const writes = h.tracker.writes;

    const result = await reconcile(h.ctx, { dryRun: true });

    expect(kindsOf(result.actions)).toEqual(['group_reopened']);
    expect(h.tracker.writes).toBe(writes);
    expect(issueOf(h, GROUP).open).toBe(false);
    expect(visible(h, GROUP)).toEqual([]);
  });

  it('reopens first and comments after, so a reopen that keeps failing never piles up comments', async () => {
    const h = setup();
    group(h, GROUP, { open: false });
    member(h, underway(11));
    h.tracker.failNext('setIssueOpen');
    h.tracker.failNext('setIssueOpen');

    const first = await reconcile(h.ctx, {});
    const second = await reconcile(h.ctx, {});

    for (const run of [first, second]) {
      expect(run.errors).toBe(1);
      expect(ofGroup(run.actions).at(-1)).toMatchObject({ issue: GROUP, kind: 'error' });
      expect(kindsOf(run.actions)).not.toContain('group_reopened');
    }
    expect(visible(h, GROUP)).toEqual([]);
    expect(issueOf(h, GROUP).open).toBe(false);
  });

  it('says in the error that the group was not reopened, and reopens it on the next run with the comment', async () => {
    const h = setup();
    group(h, GROUP, { open: false });
    member(h, underway(11));
    h.tracker.failNext('setIssueOpen');

    const failed = await reconcile(h.ctx, {});

    expect(ofGroup(failed.actions).at(-1)!.detail).toBe(
      'setIssueOpen failed for #7: FakeTracker.setIssueOpen failed (injected by failNext) (the group was not reopened)',
    );

    const retried = await reconcile(h.ctx, {});
    expect(retried.errors).toBe(0);
    expect(kindsOf(retried.actions)).toEqual(['group_reopened']);
    expect(issueOf(h, GROUP).open).toBe(true);
    expect(visible(h, GROUP)).toHaveLength(1);
  });

  it('keeps the group reopened and reports an error when the comment that follows the reopen cannot be posted', async () => {
    const h = setup();
    group(h, GROUP, { open: false });
    member(h, underway(11));
    h.tracker.failNext('postComment');

    const result = await reconcile(h.ctx, {});

    expect(result.errors).toBe(1);
    expect(kindsOf(result.actions)).toEqual(['group_reopened', 'error']);
    expect(ofGroup(result.actions).at(-1)!.detail).toContain('postComment');
    expect(ofGroup(result.actions).at(-1)!.detail).toContain('without a comment');
    expect(issueOf(h, GROUP).open).toBe(true);
    expect(visible(h, GROUP)).toEqual([]);
  });
});

describe('reconcile: a dry run', () => {
  it('reports that a group would be closed and changes nothing', async () => {
    const h = setup();
    group(h);
    member(h, done(11));
    const writes = h.tracker.writes;

    const result = await reconcile(h.ctx, { dryRun: true });

    expect(result.errors).toBe(0);
    expect(kindsOf(result.actions)).toEqual(['group_closed']);
    expect(h.tracker.writes).toBe(writes);
    expect(issueOf(h, GROUP).open).toBe(true);
    expect(h.tracker.fields.has(GROUP)).toBe(false);
  });

  it('judges the group by the states this run would write', async () => {
    const h = setup();
    group(h);
    member(h, done(11));
    member(h, awaiting(12));
    deployedToWeb(h);

    const result = await reconcile(h.ctx, { dryRun: true });

    expect(kindsOf(result.actions)).toEqual(['group_status', 'group_closed']);
    expect((await h.tracker.getTask(12)).state.status).toBe('awaiting_deployment');
    expect(issueOf(h, GROUP).open).toBe(true);
  });
});

describe('reconcile: when groups are handled', () => {
  it('does not look at groups without the flow block', async () => {
    const h = setup(baseCfg);
    group(h);
    member(h, done(11));
    const listGroups = vi.spyOn(h.tracker, 'listGroups');

    const result = await reconcile(h.ctx, {});

    expect(listGroups).not.toHaveBeenCalled();
    expect(kindsOf(result.actions)).toEqual([]);
    expect(issueOf(h, GROUP).open).toBe(true);
  });

  it('leaves groups alone in a run that is only about deployments', async () => {
    const h = setup();
    group(h);
    member(h, done(11));
    const listGroups = vi.spyOn(h.tracker, 'listGroups');

    const result = await reconcile(h.ctx, { only: 'deployments' });

    expect(listGroups).not.toHaveBeenCalled();
    expect(kindsOf(result.actions)).toEqual([]);
    expect(issueOf(h, GROUP).open).toBe(true);
  });

  it('leaves groups alone in a run about one task', async () => {
    const h = setup();
    group(h);
    member(h, done(11));
    const listGroups = vi.spyOn(h.tracker, 'listGroups');

    const result = await reconcile(h.ctx, { issue: 11 });

    expect(listGroups).not.toHaveBeenCalled();
    expect(kindsOf(result.actions)).toEqual([]);
  });

  it('reads the groups once per run, and the members of each group once', async () => {
    const h = setup();
    group(h, 7);
    member(h, underway(11), { group: 7 });
    group(h, 8);
    member(h, underway(12), { group: 8 });
    const listGroups = vi.spyOn(h.tracker, 'listGroups');
    const listSubIssues = vi.spyOn(h.tracker, 'listSubIssues');

    await reconcile(h.ctx, {});

    expect(listGroups).toHaveBeenCalledTimes(1);
    expect(listSubIssues.mock.calls.map(([g]) => g).sort()).toEqual([7, 8]);
  });

  it('does nothing for a task that belongs to no group, and no group', async () => {
    const h = setup();
    h.tracker.seedTask(underway(11));

    const result = await reconcile(h.ctx, {});

    expect(result.actions).toEqual([]);
  });
});

describe('reconcile: groups that cannot be read', () => {
  it('reports an error for the run when the groups cannot be listed, and still reconciles the tasks', async () => {
    const h = setup();
    h.tracker.seedTask(awaiting(11));
    deployedToWeb(h);
    h.tracker.failNext('listGroups');

    const result = await reconcile(h.ctx, {});

    expect(result.errors).toBe(1);
    expect(result.actions.at(-1)).toMatchObject({ issue: 0, kind: 'error' });
    expect(result.actions.at(-1)!.detail).toContain('listGroups');
    expect((await h.tracker.getTask(11)).state.status).toBe('done');
  });

  it('reports an error for the group whose members cannot be listed, and still handles the other groups', async () => {
    const h = setup();
    group(h, 7);
    member(h, done(11), { group: 7 });
    group(h, 8);
    member(h, done(12), { group: 8 });
    h.tracker.failNext('listSubIssues');

    const result = await reconcile(h.ctx, {});

    expect(result.errors).toBe(1);
    expect(kindsOf(result.actions, 7)).toEqual(['error']);
    expect(kindsOf(result.actions, 8)).toEqual(['group_closed']);
    expect(issueOf(h, 7).open).toBe(true);
    expect(issueOf(h, 8).open).toBe(false);
  });

  it('does not close a group one of whose members has a state that cannot be read', async () => {
    const h = setup();
    group(h);
    member(h, done(11));
    member(h, done(12), { updatedAt: '2025-01-01T00:00:00.000Z' });
    h.tracker.comments.find(c => c.issue === 12)!.body = `${STATE_MARKER}\nnot json`;

    const result = await reconcile(h.ctx, {});

    expect(kindsOf(result.actions)).toEqual(['error']);
    expect(ofGroup(result.actions)[0]!.detail).toContain('#12');
    expect(issueOf(h, GROUP).open).toBe(true);
  });

  it('reports a group that could not be closed, and closes it next run', async () => {
    const h = setup();
    group(h);
    member(h, done(11));
    h.tracker.failNext('setIssueOpen');

    const failed = await reconcile(h.ctx, {});
    expect(failed.errors).toBe(1);
    expect(kindsOf(failed.actions)).toEqual(['error']);
    expect(issueOf(h, GROUP).open).toBe(true);

    const retried = await reconcile(h.ctx, {});
    expect(retried.errors).toBe(0);
    expect(kindsOf(retried.actions)).toEqual(['group_closed']);
    expect(issueOf(h, GROUP).open).toBe(false);
  });
});
