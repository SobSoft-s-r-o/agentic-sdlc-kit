import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { CommandContext } from '../../src/commands/context.js';
import { loadConfig, typeRegistry, type Config } from '../../src/config/schema.js';
import { parsePrBody } from '../../src/core/prBody.js';
import { newTask } from '../../src/core/stateMachine.js';
import type { TaskState } from '../../src/core/types.js';
import { reconcile, runTracker, type ReconcileAction } from '../../src/engine/reconcile.js';
import { GROUP_LABEL } from '../../src/tracker/types.js';
import { FakeTracker } from '../support/fakeTracker.js';

const baseCfg = loadConfig(join(dirname(fileURLToPath(import.meta.url)), '../fixtures/config/valid.yaml'));
const types = typeRegistry(baseCfg);
const targets = [...baseCfg.targets, { name: 'npm', environment: 'npm', deploy: { via: 'release' as const }, paths: [] }];

/** Batched releases on, no `flow`: the milestone pass needs the `release` block and nothing else. */
const releaseCfg: Config = {
  ...baseCfg,
  targets,
  release: { versionFile: 'package.json', changelog: 'CHANGELOG.md', setup: [] },
};
const bothCfg: Config = { ...releaseCfg, flow: { wip: {}, ready: { maxTouch: 20 } } };
/** Targets that deliver by release, but no `release` block: the milestone pass must not run. */
const plainCfg: Config = { ...baseCfg, targets };

const T0 = '2026-03-01T00:00:00.000Z';
const MERGED = '2026-03-15T00:00:00.000Z';
const PUBLISHED = '2026-03-25T00:00:00.000Z';
const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const RELEASE_PR_BODY = `Release: v0.6.0\nBase: ${A}\nIncludes #38, #40\n\nMembers: #38 Search, #40 Filters`;

function setup(config: Config = releaseCfg) {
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
const done = (issue: number): TaskState =>
  task(issue, { phase: 'delivery', status: 'done', outcome: 'completed', waitingOn: 'none', targets: ['npm'] });
const cancelled = (issue: number): TaskState =>
  task(issue, { phase: 'delivery', status: 'done', outcome: 'cancelled', cancelReason: 'dropped', waitingOn: 'none' });
/** Merged, and waiting for a release to contain the merge commit. */
const awaitingRelease = (issue: number): TaskState =>
  task(issue, {
    phase: 'delivery',
    status: 'awaiting_deployment',
    waitingOn: 'external',
    targets: ['npm'],
    pendingTargets: ['npm'],
    prs: [{ number: 50 + issue, scope: 'final', mergeSha: A }],
    finalMergedAt: MERGED,
  });
const underway = (issue: number): TaskState => task(issue, { status: 'in_progress', phase: 'implementation' });

/** A milestone put in the fake without a write, so a test can count the writes a run makes. */
function milestone(h: Harness, title: string, state: 'open' | 'closed' = 'open'): number {
  const number = Math.max(0, ...h.tracker.milestones.map(m => m.number)) + 1;
  h.tracker.milestones.push({ number, title, state });
  return number;
}

/** Seeds `state` as a task issue in milestone `inMilestone`; the issue is closed for a done task. */
function member(h: Harness, state: TaskState, inMilestone?: number): void {
  h.tracker.seedTask(state, { open: state.status !== 'done' });
  if (inMilestone !== undefined) h.tracker.issues.find(i => i.number === state.issue)!.milestone = inMilestone;
}

/** A closed issue that is no task, in a milestone: GitHub counts it all the same. */
function closedIssue(h: Harness, number: number, inMilestone: number): void {
  h.tracker.issues.push({
    number,
    title: `Issue ${number}`,
    body: '',
    labels: [],
    open: false,
    closeReason: 'completed',
    onBoard: false,
    milestone: inMilestone,
  });
}

/** A GitHub Release at `B` that contains the merge commit `A`: it delivers the `npm` target. */
function publishRelease(h: Harness): void {
  h.tracker.ancestors.add(`${A}>${B}`);
  h.tracker.releases.push({ tag: 'v0.6.0', sha: B, url: 'https://github.test/releases/v0.6.0', publishedAt: PUBLISHED });
}

const milestoneOf = (h: Harness, number: number) => h.tracker.milestones.find(m => m.number === number)!;
const closedActions = (actions: ReconcileAction[]) => actions.filter(a => a.kind === 'milestone_closed');
const kinds = (actions: ReconcileAction[]) => actions.map(a => a.kind);

describe('reconcile: a finished release milestone', () => {
  it('closes an open release milestone whose issues are all closed, and reports it with the title', async () => {
    const h = setup();
    const number = milestone(h, 'v0.6.0');
    member(h, done(38), number);
    member(h, done(40), number);

    const result = await reconcile(h.ctx, {});

    expect(result.errors).toBe(0);
    expect(closedActions(result.actions)).toEqual([
      { issue: 0, kind: 'milestone_closed', detail: 'milestone v0.6.0 closed: its issues are all closed' },
    ]);
    expect(milestoneOf(h, number)).toEqual({ number, title: 'v0.6.0', state: 'closed' });
  });

  it('counts a cancelled member and an issue that is no task as closed: GitHub counts closed issues, not tasks', async () => {
    const h = setup();
    const number = milestone(h, 'v0.6.0');
    member(h, done(38), number);
    member(h, cancelled(40), number);
    closedIssue(h, 70, number);

    const result = await reconcile(h.ctx, {});

    expect(closedActions(result.actions)).toHaveLength(1);
    expect(milestoneOf(h, number).state).toBe('closed');
  });

  it('keeps the milestone open while a member is still awaiting its release, and says nothing', async () => {
    const h = setup();
    const number = milestone(h, 'v0.6.0');
    member(h, done(38), number);
    member(h, awaitingRelease(40), number);

    const result = await reconcile(h.ctx, {});

    expect(result.errors).toBe(0);
    expect(closedActions(result.actions)).toEqual([]);
    expect(milestoneOf(h, number).state).toBe('open');
  });

  it('keeps it open while a member is still being worked on', async () => {
    const h = setup();
    const number = milestone(h, 'v0.6.0');
    member(h, done(38), number);
    member(h, underway(40), number);

    const result = await reconcile(h.ctx, {});

    expect(closedActions(result.actions)).toEqual([]);
    expect(milestoneOf(h, number).state).toBe('open');
  });

  it('closes the milestone in the run that publishes the release: a member closed in this run counts', async () => {
    const h = setup();
    const number = milestone(h, 'v0.6.0');
    member(h, awaitingRelease(38), number);
    member(h, awaitingRelease(40), number);
    publishRelease(h);

    const result = await reconcile(h.ctx, {});

    expect(result.errors).toBe(0);
    expect(h.tracker.issues.filter(i => i.milestone === number).map(i => i.open)).toEqual([false, false]);
    expect(closedActions(result.actions)).toHaveLength(1);
    expect(milestoneOf(h, number).state).toBe('closed');
    // The milestone pass is last: it comes after every action of the task pass.
    expect(kinds(result.actions).at(-1)).toBe('milestone_closed');
    expect(kinds(result.actions)).toContain('targets_deployed');
  });

  it('closes only the milestones that are finished, each on its own', async () => {
    const h = setup();
    const finished = milestone(h, 'v0.5.3');
    const waiting = milestone(h, 'v0.6.0');
    member(h, done(30), finished);
    member(h, awaitingRelease(38), waiting);

    const result = await reconcile(h.ctx, {});

    expect(closedActions(result.actions).map(a => a.detail)).toEqual(['milestone v0.5.3 closed: its issues are all closed']);
    expect(milestoneOf(h, finished).state).toBe('closed');
    expect(milestoneOf(h, waiting).state).toBe('open');
  });

  it('closes a release milestone with several digits in each part', async () => {
    const h = setup();
    const number = milestone(h, 'v10.20.30');
    closedIssue(h, 70, number);

    await reconcile(h.ctx, {});

    expect(milestoneOf(h, number).state).toBe('closed');
  });

  it('leaves alone a milestone whose title is not v<x>.<y>.<z>, even when all its issues are closed', async () => {
    const h = setup();
    const titles = ['Sprint 4', 'v1.2', 'v1.2.3.4', 'v1.2.3-rc.1', 'V1.2.3', '1.2.3', 'release v1.2.3', ' v1.2.3', 'v1.2.3 ', 'v1.2.x', 'v1.2.3\n'];
    const numbers = titles.map((title, index) => {
      const number = milestone(h, title);
      closedIssue(h, 70 + index, number);
      return number;
    });

    const result = await reconcile(h.ctx, {});

    expect(result.errors).toBe(0);
    expect(closedActions(result.actions)).toEqual([]);
    expect(numbers.map(number => milestoneOf(h, number).state)).toEqual(titles.map(() => 'open'));
  });

  it('leaves an empty milestone alone: nothing in it is done', async () => {
    const h = setup();
    const number = milestone(h, 'v0.6.0');

    const result = await reconcile(h.ctx, {});

    expect(closedActions(result.actions)).toEqual([]);
    expect(milestoneOf(h, number).state).toBe('open');
  });

  it('reads only the open milestones, so a closed one is never touched again', async () => {
    const h = setup();
    const number = milestone(h, 'v0.5.3', 'closed');
    closedIssue(h, 70, number);
    const list = vi.spyOn(h.tracker, 'listMilestones');
    const update = vi.spyOn(h.tracker, 'updateMilestone');

    const result = await reconcile(h.ctx, {});

    expect(list).toHaveBeenCalledWith('open');
    expect(update).not.toHaveBeenCalled();
    expect(closedActions(result.actions)).toEqual([]);
  });

  it('is idempotent: a second run has nothing left to close', async () => {
    const h = setup();
    const number = milestone(h, 'v0.6.0');
    member(h, done(38), number);

    await reconcile(h.ctx, {});
    const writes = h.tracker.writes;
    const second = await reconcile(h.ctx, {});

    expect(closedActions(second.actions)).toEqual([]);
    expect(h.tracker.writes).toBe(writes);
  });

  it('runs after the group pass, so a group closed in this run is reported first', async () => {
    const h = setup(bothCfg);
    h.tracker.issues.push({ number: 7, title: 'Group 7', body: '', labels: [GROUP_LABEL], open: true, onBoard: true });
    const number = milestone(h, 'v0.6.0');
    member(h, done(38), number);
    h.tracker.parents.set(38, 7);

    const result = await reconcile(h.ctx, {});

    expect(result.errors).toBe(0);
    const order = kinds(result.actions).filter(kind => kind === 'group_closed' || kind === 'milestone_closed');
    expect(order).toEqual(['group_closed', 'milestone_closed']);
    expect(milestoneOf(h, number).state).toBe('closed');
  });
});

describe('reconcile: a finished release milestone in a dry run', () => {
  it('reports the milestone it would close and writes nothing', async () => {
    const h = setup();
    const number = milestone(h, 'v0.6.0');
    member(h, done(38), number);
    member(h, done(40), number);
    const update = vi.spyOn(h.tracker, 'updateMilestone');
    const before = h.tracker.writes;

    const result = await reconcile(h.ctx, { dryRun: true });

    expect(result.errors).toBe(0);
    expect(closedActions(result.actions)).toEqual([
      { issue: 0, kind: 'milestone_closed', detail: 'milestone v0.6.0 closed: its issues are all closed' },
    ]);
    expect(update).not.toHaveBeenCalled();
    expect(h.tracker.writes).toBe(before);
    expect(milestoneOf(h, number).state).toBe('open');
  });

  it('reports nothing for a milestone that has an issue still open', async () => {
    const h = setup();
    const number = milestone(h, 'v0.6.0');
    member(h, done(38), number);
    member(h, awaitingRelease(40), number);

    const result = await reconcile(h.ctx, { dryRun: true });

    expect(closedActions(result.actions)).toEqual([]);
  });

  it('judges from what GitHub holds now: a member the dry run would only close does not yet count', async () => {
    // The real run closes the members and then the milestone. A dry run closes nothing, so it reports the
    // members; the milestone is reported by the run that follows, once its issues are closed.
    const h = setup();
    const number = milestone(h, 'v0.6.0');
    member(h, awaitingRelease(38), number);
    publishRelease(h);

    const dry = await reconcile(h.ctx, { dryRun: true });
    expect(kinds(dry.actions)).toContain('targets_deployed');
    expect(closedActions(dry.actions)).toEqual([]);

    const real = await reconcile(h.ctx, {});
    expect(closedActions(real.actions)).toHaveLength(1);
  });
});

describe('reconcile: the release milestone pass is for full runs of a repository with batched releases', () => {
  const finished = (h: Harness): number => {
    const number = milestone(h, 'v0.6.0');
    member(h, done(38), number);
    return number;
  };

  it('does not read a milestone without a release block, not even to look', async () => {
    const h = setup(plainCfg);
    const number = finished(h);
    const list = vi.spyOn(h.tracker, 'listMilestones');

    const result = await reconcile(h.ctx, {});

    expect(list).not.toHaveBeenCalled();
    expect(closedActions(result.actions)).toEqual([]);
    expect(milestoneOf(h, number).state).toBe('open');
  });

  it('does not run for one task (--issue)', async () => {
    const h = setup();
    const number = finished(h);
    const list = vi.spyOn(h.tracker, 'listMilestones');

    const result = await reconcile(h.ctx, { issue: 38 });

    expect(list).not.toHaveBeenCalled();
    expect(closedActions(result.actions)).toEqual([]);
    expect(milestoneOf(h, number).state).toBe('open');
  });

  it('does not run when only the deployments are checked', async () => {
    const h = setup();
    const number = finished(h);
    const list = vi.spyOn(h.tracker, 'listMilestones');

    const result = await reconcile(h.ctx, { only: 'deployments' });

    expect(list).not.toHaveBeenCalled();
    expect(closedActions(result.actions)).toEqual([]);
    expect(milestoneOf(h, number).state).toBe('open');
  });

  it('runs with a release block and no flow block, and with both', async () => {
    for (const config of [releaseCfg, bothCfg]) {
      const h = setup(config);
      const number = finished(h);

      const result = await reconcile(h.ctx, {});

      expect(closedActions(result.actions)).toHaveLength(1);
      expect(milestoneOf(h, number).state).toBe('closed');
    }
  });
});

describe('reconcile: a failure while closing release milestones', () => {
  it('reports one error for the milestone that failed and still closes the next', async () => {
    const h = setup();
    const first = milestone(h, 'v0.5.3');
    const second = milestone(h, 'v0.6.0');
    closedIssue(h, 70, first);
    closedIssue(h, 71, second);
    h.tracker.failNext('updateMilestone');

    const result = await reconcile(h.ctx, {});

    expect(result.errors).toBe(1);
    const errors = result.actions.filter(a => a.kind === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0]!.issue).toBe(0);
    expect(errors[0]!.detail).toMatch(/v0\.5\.3.*updateMilestone failed/);
    expect(closedActions(result.actions).map(a => a.detail)).toEqual(['milestone v0.6.0 closed: its issues are all closed']);
    expect(milestoneOf(h, first).state).toBe('open');
    expect(milestoneOf(h, second).state).toBe('closed');
  });

  it('retries on the next run the milestone that failed', async () => {
    const h = setup();
    const number = milestone(h, 'v0.6.0');
    closedIssue(h, 70, number);
    h.tracker.failNext('updateMilestone');

    await reconcile(h.ctx, {});
    const second = await reconcile(h.ctx, {});

    expect(second.errors).toBe(0);
    expect(closedActions(second.actions)).toHaveLength(1);
    expect(milestoneOf(h, number).state).toBe('closed');
  });

  it('reports one error when the milestones cannot be listed, and the tasks are reconciled all the same', async () => {
    const h = setup();
    const number = milestone(h, 'v0.6.0');
    member(h, awaitingRelease(38), number);
    publishRelease(h);
    h.tracker.failNext('listMilestones');

    const result = await reconcile(h.ctx, {});

    expect(result.errors).toBe(1);
    const [error] = result.actions.filter(a => a.kind === 'error');
    expect(error).toMatchObject({ issue: 0 });
    expect(error!.detail).toMatch(/listMilestones failed/);
    expect(kinds(result.actions)).toContain('targets_deployed');
    expect(milestoneOf(h, number).state).toBe('open');
  });
});

describe('runTracker in a dry run: the milestone writes', () => {
  it('refuses updateMilestone and leaves the milestone as it is, while reads pass through', async () => {
    const h = setup();
    const number = milestone(h, 'v0.6.0');
    closedIssue(h, 70, number);
    const dry = runTracker(h.tracker, true);
    const before = h.tracker.writes;

    await expect(dry.updateMilestone(number, { state: 'closed' })).rejects.toThrow('updateMilestone is not allowed in a dry run');
    await expect(dry.createMilestone('v0.7.0')).rejects.toThrow('createMilestone is not allowed in a dry run');
    await expect(dry.setMilestone(70, null)).rejects.toThrow('setMilestone is not allowed in a dry run');

    expect(h.tracker.writes).toBe(before);
    expect(milestoneOf(h, number).state).toBe('open');
    expect(await dry.listMilestones('open')).toEqual([
      { number, title: 'v0.6.0', state: 'open', openIssues: 0, closedIssues: 1 },
    ]);
  });

  it('passes updateMilestone through outside a dry run, and reads the change back: milestones are not cached', async () => {
    const h = setup();
    const number = milestone(h, 'v0.6.0');
    const live = runTracker(h.tracker, false);

    expect(await live.listMilestones('open')).toHaveLength(1);
    await live.updateMilestone(number, { state: 'closed' });

    expect(milestoneOf(h, number).state).toBe('closed');
    expect(await live.listMilestones('open')).toEqual([]);
  });
});

describe('reconcile: the release PR is no task PR', () => {
  /** A merged PR into main with this body; filed under the task its `Related to` names, as the real tracker does, and under none otherwise. */
  function mergedPr(h: Harness, number: number, body: string): void {
    const [issue] = parsePrBody(body).issues;
    h.tracker.prs.push({
      ...(issue !== undefined && { issue }),
      number,
      url: `https://github.test/pull/${number}`,
      merged: true,
      mergeSha: B,
      mergedAt: PUBLISHED,
      baseRef: 'main',
      body,
    });
  }

  /** A task that waits for its PR to merge: a merge would end up in its state. */
  const inReview = (issue: number, pr = 50 + issue): TaskState =>
    task(issue, {
      phase: 'review',
      status: 'in_review',
      waitingOn: 'owner',
      targets: ['npm'],
      prs: [{ number: pr, scope: 'final' }],
    });

  it('reads no task from the body of a release PR: Release, Base and Includes link nothing', () => {
    expect(parsePrBody(RELEASE_PR_BODY).issues).toEqual([]);
  });

  it('changes no task when a release PR is merged, though its body names them under Includes', async () => {
    const h = setup();
    member(h, inReview(38));
    member(h, inReview(40));
    mergedPr(h, 80, RELEASE_PR_BODY);

    const result = await reconcile(h.ctx, {});

    expect(result.errors).toBe(0);
    expect(kinds(result.actions)).not.toContain('pr_merged');
    for (const issue of [38, 40]) {
      expect((await h.tracker.getTask(issue)).state).toEqual(inReview(issue));
      expect(h.tracker.issues.find(i => i.number === issue)!.open).toBe(true);
    }
  });

  it('changes no task of a release PR whose members were already merged and delivered', async () => {
    const h = setup();
    member(h, awaitingRelease(38));
    member(h, awaitingRelease(40));
    mergedPr(h, 80, RELEASE_PR_BODY);

    const result = await reconcile(h.ctx, {});

    expect(result.errors).toBe(0);
    expect(kinds(result.actions)).not.toContain('pr_merged');
    for (const issue of [38, 40]) {
      expect((await h.tracker.getTask(issue)).state.prs).toEqual(awaitingRelease(issue).prs);
    }
  });

  it('pins an old-style PR that says Includes and Related to #38: it is the ordinary PR of #38, and #40 is untouched', async () => {
    const h = setup();
    member(h, inReview(38, 88));
    member(h, inReview(40));
    const body = `${RELEASE_PR_BODY}\nRelated to #38\nScope: final\nTargets: npm`;
    expect(parsePrBody(body).issues).toEqual([38]);
    mergedPr(h, 88, body);

    const result = await reconcile(h.ctx, {});

    expect(result.errors).toBe(0);
    const merged = result.actions.filter(a => a.kind === 'pr_merged');
    expect(merged.map(a => a.issue)).toEqual([38]);
    expect((await h.tracker.getTask(38)).state.prs).toEqual([{ number: 88, scope: 'final', mergeSha: B }]);
    expect((await h.tracker.getTask(40)).state).toEqual(inReview(40));
  });
});
