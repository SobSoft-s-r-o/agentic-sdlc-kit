import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { approve } from '../../src/commands/approve.js';
import type { CommandContext } from '../../src/commands/context.js';
import { stagePublish, stageStart } from '../../src/commands/stage.js';
import { registerTaskCommand, taskCheckpoint, taskNew, taskPull } from '../../src/commands/task.js';
import { loadConfig, type Config } from '../../src/config/schema.js';
import { STATE_MARKER } from '../../src/core/stateComment.js';
import { newTask as newTaskState } from '../../src/core/stateMachine.js';
import { BUILTIN_TYPES } from '../../src/core/taskTypes.js';
import type { FlowConfig, TaskState } from '../../src/core/types.js';
import { isQueueableCommandPath } from '../../src/outbox/outbox.js';
import { FakeTracker } from '../support/fakeTracker.js';
import { READY_PLAN } from '../support/ready.js';

const cfg = loadConfig(join(dirname(fileURLToPath(import.meta.url)), '../fixtures/config/valid.yaml'));
/** The opt-in Kanban flow, with the given work-in-progress limits (none by default). */
const flowCfg = (wip: FlowConfig['wip'] = {}): Config => ({ ...cfg, flow: { wip, ready: { maxTouch: 20 } } });
/** The command clock runs from 2026-06-01; the tracker's own clock sits before it. */
const BEFORE = '2026-05-01T00:00:00.000Z';
const EARLIER = '2026-05-31T00:00:00.000Z';
const LATER = '2026-06-02T00:00:00.000Z';

let dir: string;
let exitCode: typeof process.exitCode;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'sdlc-pull-'));
  exitCode = process.exitCode;
});
afterEach(async () => {
  process.exitCode = exitCode;
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

function setup(config: Config = flowCfg()) {
  const tracker = new FakeTracker();
  tracker.startClockAt('2026-05-15T00:00:00.000Z');
  tracker.owners = [...config.owners];
  tracker.agents = [...config.agents];
  const out: unknown[] = [];
  const err: string[] = [];
  let tick = 0;
  const ctx: CommandContext = {
    tracker,
    cfg: config,
    now: () => new Date(Date.UTC(2026, 5, 1, 0, 0, ++tick)).toISOString(),
    out: data => out.push(data),
    err: text => err.push(text),
  };
  return { tracker, ctx, out, err };
}

type Harness = ReturnType<typeof setup>;

const stateOf = async (tracker: FakeTracker, issue: number): Promise<TaskState> => (await tracker.getTask(issue)).state;

async function summaryFile(markdown = READY_PLAN): Promise<string> {
  const file = join(dir, `summary-${Math.random().toString(36).slice(2)}.md`);
  await writeFile(file, markdown);
  return file;
}

const newTask = (h: Harness, type = 'feature') =>
  taskNew(h.ctx, { title: 'Add search', summary: 'Search box on the shop page', type }).then(r => r.issue);

/** A task of `type` whose plan is published and waits for the owner's approval. */
async function publishedPlan(h: Harness, type = 'feature'): Promise<number> {
  const issue = await newTask(h, type);
  await stageStart(h.ctx, issue, 'planning');
  await stagePublish(h.ctx, issue, 'planning', { file: await summaryFile(), needsApproval: true });
  return issue;
}

const approvePlan = (h: Harness, issue: number) => approve(h.ctx, issue, { action: 'approve', unverified: true });

/** A task whose plan was approved just now: Ready, with the oldest approval of the Ready tasks made so far. */
async function readyTask(h: Harness, type = 'feature'): Promise<number> {
  const issue = await publishedPlan(h, type);
  await approvePlan(h, issue);
  return issue;
}

const featureDef = BUILTIN_TYPES.find(t => t.id === 'feature')!;

/** Adds a task that was pulled and is in implementation; `overrides` make it something else (in review, awaiting deployment). */
const seedState = (issue: number, overrides: Partial<TaskState> = {}): TaskState => ({
  ...newTaskState({ issue, type: featureDef, summary: `Task ${issue}`, now: BEFORE }),
  phase: 'implementation',
  status: 'in_progress',
  waitingOn: 'agent',
  pulledAt: BEFORE,
  ...overrides,
});

function seed(h: Harness, issue: number, overrides: Partial<TaskState> = {}): void {
  h.tracker.seedTask(seedState(issue, overrides));
}

/**
 * A Ready task whose plan was approved at `approvedAt` with no checked block: the state an earlier kit
 * version wrote, or a plan approved before `flow`. It is Ready and awaits the pull, but is no commitment.
 */
function seedUncheckedReady(h: Harness, issue: number, approvedAt: string): void {
  const { pulledAt: _pulledAt, ...fresh } = seedState(issue);
  h.tracker.seedTask({
    ...fresh,
    phase: 'planning',
    status: 'ready',
    waitingOn: 'none',
    stages: {
      planning: {
        revision: 1,
        publishedAt: BEFORE,
        approval: { source: 'comment', ref: `https://github.test/c/${issue}`, by: 'shop-owner', at: approvedAt },
      },
    },
  });
}

const inReview: Partial<TaskState> = { phase: 'review', status: 'in_review', waitingOn: 'owner' };
const awaitingDeployment: Partial<TaskState> = {
  phase: 'delivery',
  status: 'awaiting_deployment',
  waitingOn: 'external',
  targets: ['web'],
  pendingTargets: ['web'],
};

describe('taskPull', () => {
  it('is refused without a flow block, before anything is read or written', async () => {
    const h = setup(cfg);
    const scan = vi.spyOn(h.tracker, 'scanTasks');
    await expect(taskPull(h.ctx, {})).rejects.toThrow('task pull needs a "flow" block in sdlc.config.yaml');
    expect(scan).not.toHaveBeenCalled();
    expect(h.tracker.writes).toBe(0);
  });

  it('pulls the Ready task whose plan was approved first, leaving the other Ready', async () => {
    const h = setup();
    const first = await publishedPlan(h);
    const second = await publishedPlan(h);
    await approvePlan(h, second);
    await approvePlan(h, first);
    expect([first, second]).toEqual([1, 2]);

    const result = await taskPull(h.ctx, {});

    expect(result).toMatchObject({ pulled: 2 });
    const state = await stateOf(h.tracker, 2);
    expect(state).toMatchObject({ status: 'in_progress', phase: 'implementation', waitingOn: 'agent' });
    expect(state.pulledAt).toBeDefined();
    expect(result).toEqual({ pulled: 2, state });
    expect(h.tracker.fields.get(2)).toMatchObject({ status: 'In progress', phase: 'Implementation' });
    expect(await stateOf(h.tracker, 1)).toMatchObject({ status: 'ready', waitingOn: 'none' });
    expect(h.tracker.fields.get(1)).toMatchObject({ status: 'Ready' });
  });

  it('pulls the issue it is given, although another Ready task is older', async () => {
    const h = setup();
    const first = await publishedPlan(h);
    const second = await publishedPlan(h);
    await approvePlan(h, second);
    await approvePlan(h, first);

    expect(await taskPull(h.ctx, { issue: 1 })).toMatchObject({ pulled: 1 });

    expect(await stateOf(h.tracker, 1)).toMatchObject({ status: 'in_progress', phase: 'implementation' });
    expect(await stateOf(h.tracker, 2)).toMatchObject({ status: 'ready' });
  });

  it('writes the agent name into the state', async () => {
    const h = setup();
    const issue = await readyTask(h);
    await taskPull(h.ctx, { agent: 'claude/lead' });
    expect((await stateOf(h.tracker, issue)).agent).toBe('claude/lead');
    expect(h.tracker.fields.get(issue)).toMatchObject({ agent: 'claude/lead' });
  });

  it('reads once with the lookback of today, and answers null when nothing is Ready, writing nothing', async () => {
    const h = setup();
    await newTask(h);
    const scan = vi.spyOn(h.tracker, 'scanTasks');
    const writes = h.tracker.writes;

    expect(await taskPull(h.ctx, {})).toEqual({ pulled: null });

    expect(scan).toHaveBeenCalledTimes(1);
    expect(scan).toHaveBeenCalledWith({ closedSince: '2026-06-01' });
    expect(h.tracker.writes).toBe(writes);
  });

  describe('a named issue', () => {
    it('that is not Ready is refused, and nothing is written', async () => {
      const h = setup();
      const issue = await newTask(h);
      await stageStart(h.ctx, issue, 'brainstorming');
      const writes = h.tracker.writes;
      await expect(taskPull(h.ctx, { issue })).rejects.toThrow(/#\d+ is not Ready/);
      expect(h.tracker.writes).toBe(writes);
    });

    it('that the scan does not have is refused', async () => {
      const h = setup();
      await readyTask(h);
      await expect(taskPull(h.ctx, { issue: 99 })).rejects.toThrow('#99 is not an open tracked task');
    });

    it('of a type without a commitment point is refused', async () => {
      const h = setup();
      const issue = await newTask(h, 'analysis');
      await expect(taskPull(h.ctx, { issue })).rejects.toThrow(/has no commitment point/);
    });

    it('of a type that is no longer enabled is refused, naming the enabled ones', async () => {
      const h = setup();
      const issue = await readyTask(h);
      const narrowed: CommandContext = { ...h.ctx, cfg: { ...flowCfg(), taskTypes: { ...cfg.taskTypes, enabled: ['tooling'] } } };
      await expect(taskPull(narrowed, { issue })).rejects.toThrow(
        `Task #${issue} has task type "feature", which is not enabled (enabled types: tooling, infra-change)`,
      );
    });

    it('that was approved under a config without flow has no checked block: it is not chosen when no issue is named, and a named pull is refused', async () => {
      const h = setup();
      const plain: Harness = { ...h, ctx: { ...h.ctx, cfg } };
      const issue = await readyTask(plain);
      expect(await stateOf(h.tracker, issue)).toMatchObject({ status: 'in_progress', phase: 'planning' });
      expect((await stateOf(h.tracker, issue)).stages.planning?.ready).toBeUndefined();
      const writes = h.tracker.writes;

      expect(await taskPull(h.ctx, {})).toEqual({ pulled: null });
      await expect(taskPull(h.ctx, { issue })).rejects.toThrow(
        `#${issue} has no checked Ready block in its plan: publish the plan again (sdlc stage publish ${issue} planning --file <f> --needs-approval) and get the owner's approval`,
      );

      const state = await stateOf(h.tracker, issue);
      expect(state).toMatchObject({ status: 'in_progress', phase: 'planning' });
      expect(state.pulledAt).toBeUndefined();
      expect(h.tracker.writes).toBe(writes);
    });

    it('that is Ready with an approval but no checked block is not chosen: a bare pull takes the next checked task (Review Focus 4)', async () => {
      const h = setup();
      // Approved long before the checked one, so it would be first in the queue if the block did not count.
      seedUncheckedReady(h, 1, BEFORE);
      const checked = await readyTask(h);
      expect(checked).toBe(2);
      expect(await stateOf(h.tracker, 1)).toMatchObject({ status: 'ready' });

      expect(await taskPull(h.ctx, {})).toMatchObject({ pulled: checked });

      expect(await stateOf(h.tracker, checked)).toMatchObject({ status: 'in_progress', phase: 'implementation' });
      expect(await stateOf(h.tracker, 1)).toMatchObject({ status: 'ready', phase: 'planning' });
      // Nothing else is Ready that has a block: the next bare pull finds no task, names the unchecked one, and leaves it alone.
      expect(await taskPull(h.ctx, {})).toEqual({ pulled: null, uncheckedReady: [1] });
      expect((await stateOf(h.tracker, 1)).pulledAt).toBeUndefined();
    });

    it('names every Ready task without a checked block, by issue number, when none can be pulled, and writes nothing', async () => {
      const h = setup();
      seedUncheckedReady(h, 3, EARLIER);
      seed(h, 2);
      seedUncheckedReady(h, 1, BEFORE);
      const writes = h.tracker.writes;

      expect(await taskPull(h.ctx, {})).toEqual({ pulled: null, uncheckedReady: [1, 3] });

      expect(h.tracker.writes).toBe(writes);
    });

    it('leaves the answer without that key when no Ready task lacks a block, so a task that is not Ready does not count', async () => {
      const h = setup();
      seed(h, 1);
      seed(h, 2, inReview);

      expect(await taskPull(h.ctx, {})).toEqual({ pulled: null });
    });

    it('that is Ready with an approval but no checked block is refused when named, and nothing is written', async () => {
      const h = setup();
      seedUncheckedReady(h, 1, BEFORE);
      const writes = h.tracker.writes;

      await expect(taskPull(h.ctx, { issue: 1 })).rejects.toThrow(
        '#1 has no checked Ready block in its plan: publish the plan again (sdlc stage publish 1 planning --file <f> --needs-approval) and get the owner\'s approval',
      );

      expect(await stateOf(h.tracker, 1)).toMatchObject({ status: 'ready', phase: 'planning' });
      expect((await stateOf(h.tracker, 1)).pulledAt).toBeUndefined();
      expect(h.tracker.writes).toBe(writes);
    });
  });

  describe('the limits', () => {
    it('refuse the pull when In progress is full, naming the tasks that hold the slots', async () => {
      const h = setup(flowCfg({ inProgress: 1 }));
      seed(h, 1);
      const ready = await readyTask(h);
      const writes = h.tracker.writes;

      await expect(taskPull(h.ctx, {})).rejects.toThrow(new Error('Not pulled: In progress is full (1 of 1): #1.'));

      expect(await stateOf(h.tracker, ready)).toMatchObject({ status: 'ready' });
      expect(h.tracker.writes).toBe(writes);
    });

    it('count a blocked or paused task, and list several tasks ascending', async () => {
      const h = setup(flowCfg({ inProgress: 2 }));
      seed(h, 1, { status: 'paused', waitingOn: 'owner' });
      seed(h, 2, { status: 'blocked' });
      await readyTask(h);
      await expect(taskPull(h.ctx, {})).rejects.toThrow('Not pulled: In progress is full (2 of 2): #1, #2.');
    });

    it('count a pulled task whose type was changed to one without a commitment point: it keeps its slot', async () => {
      const h = setup(flowCfg({ inProgress: 1 }));
      seed(h, 1, { type: 'analysis', phase: 'intake' });
      const ready = await readyTask(h);
      const writes = h.tracker.writes;

      await expect(taskPull(h.ctx, {})).rejects.toThrow(new Error('Not pulled: In progress is full (1 of 1): #1.'));

      expect(await stateOf(h.tracker, ready)).toMatchObject({ status: 'ready' });
      expect(h.tracker.writes).toBe(writes);
    });

    it('do not count preparation: a task in planning that was not pulled holds no slot', async () => {
      const h = setup(flowCfg({ inProgress: 1 }));
      await publishedPlan(h);
      const ready = await readyTask(h);
      expect(await taskPull(h.ctx, {})).toMatchObject({ pulled: ready });
    });

    it('refuse the pull when In review is full', async () => {
      const h = setup(flowCfg({ inReview: 1 }));
      seed(h, 1, inReview);
      await readyTask(h);
      await expect(taskPull(h.ctx, {})).rejects.toThrow('Not pulled: In review is full (1 of 1): #1.');
    });

    it('refuse the pull when Awaiting deployment is full', async () => {
      const h = setup(flowCfg({ awaitingDeployment: 1 }));
      seed(h, 1, awaitingDeployment);
      await readyTask(h);
      await expect(taskPull(h.ctx, {})).rejects.toThrow('Not pulled: Awaiting deployment is full (1 of 1): #1.');
    });

    it('name every full column, joined with a semicolon in the order In progress, In review, Awaiting deployment', async () => {
      const h = setup(flowCfg({ inProgress: 1, inReview: 1, awaitingDeployment: 1 }));
      seed(h, 1, awaitingDeployment);
      seed(h, 2, inReview);
      seed(h, 3);
      await readyTask(h);
      await expect(taskPull(h.ctx, {})).rejects.toThrow(
        'Not pulled: In progress is full (1 of 1): #3; In review is full (1 of 1): #2; Awaiting deployment is full (1 of 1): #1.',
      );
    });

    it('let the pull through while every column is below its limit', async () => {
      const h = setup(flowCfg({ inProgress: 2, inReview: 2, awaitingDeployment: 2 }));
      seed(h, 1);
      seed(h, 2, inReview);
      seed(h, 3, awaitingDeployment);
      const ready = await readyTask(h);
      expect(await taskPull(h.ctx, {})).toMatchObject({ pulled: ready });
    });

    it('never refuse in a column without a limit', async () => {
      const h = setup(flowCfg({}));
      for (let issue = 1; issue <= 10; issue += 1) seed(h, issue);
      const ready = await readyTask(h);
      expect(await taskPull(h.ctx, {})).toMatchObject({ pulled: ready });
    });

    it('refuse a named issue too', async () => {
      const h = setup(flowCfg({ inProgress: 1 }));
      seed(h, 1);
      const ready = await readyTask(h);
      await expect(taskPull(h.ctx, { issue: ready })).rejects.toThrow(/Not pulled: In progress is full/);
    });
  });

  describe('the check after the write', () => {
    /**
     * Makes the second scan find #2 pulled at `pulledAt`: another agent's pull landed between this
     * pull's write and its second scan. Returns what the first scan read for #1 and the scan spy.
     * `afterRace` runs once the other pull is written, before the second scan returns: the place to
     * arm a failure for the write-back, which is the next write of #1, or to land another writer's
     * change on #1 before the second scan reads it.
     */
    function racer(h: Harness, pulledAt: string, afterRace: () => void | Promise<void> = () => {}) {
      const real = h.tracker.scanTasks.bind(h.tracker);
      const read: { first?: TaskState } = {};
      let calls = 0;
      const scan = vi.spyOn(h.tracker, 'scanTasks').mockImplementation(async options => {
        calls += 1;
        if (calls === 2) {
          const other = (await h.tracker.getTask(2)).state;
          await h.tracker.writeState(2, {
            ...other,
            status: 'in_progress',
            phase: 'implementation',
            waitingOn: 'agent',
            pulledAt,
          });
          await afterRace();
        }
        const scanned = await real(options);
        if (calls === 1) read.first = scanned.tracked.find(task => task.issue === 1)?.state;
        return scanned;
      });
      return { read, scan };
    }

    it('puts the task back to Ready, exactly as it was read, when another pull took the last slot first', async () => {
      const h = setup(flowCfg({ inProgress: 1 }));
      await readyTask(h);
      await readyTask(h);
      const { read, scan } = racer(h, EARLIER);

      await expect(taskPull(h.ctx, { issue: 1 })).rejects.toThrow(
        'Not pulled: another pull took the last In progress slot (1 of 1); #1 is Ready again.',
      );

      expect(scan).toHaveBeenCalledTimes(2);
      expect(read.first).toBeDefined();
      expect(await stateOf(h.tracker, 1)).toEqual(read.first);
      expect(await stateOf(h.tracker, 1)).toMatchObject({ status: 'ready', waitingOn: 'none' });
      expect(h.tracker.fields.get(1)).toMatchObject({ status: 'Ready', phase: 'Planning' });
      expect(await stateOf(h.tracker, 2)).toMatchObject({ status: 'in_progress', pulledAt: EARLIER });
    });

    it('leaves the task pulled, and says so, when its state changed after the pull wrote it: a write-back would delete the change', async () => {
      const h = setup(flowCfg({ inProgress: 1 }));
      await readyTask(h);
      await readyTask(h);
      // Another writer checkpoints #1 between this pull's own write and the second scan.
      let kept: TaskState | undefined;
      racer(h, EARLIER, async () => {
        await taskCheckpoint(h.ctx, 1, { current: 'step written by another writer' });
        kept = await stateOf(h.tracker, 1);
      });
      const writes = vi.spyOn(h.tracker, 'writeState');

      await expect(taskPull(h.ctx, { issue: 1 })).rejects.toThrow(
        new Error(
          '#1 stays pulled although another pull took the last In progress slot (1 of 1): its state changed after the pull, ' +
            'so it was not put back to Ready. In progress is over its limit; tell the owner.',
        ),
      );

      expect(kept).toMatchObject({ status: 'in_progress', currentStep: 'step written by another writer' });
      expect(await stateOf(h.tracker, 1)).toEqual(kept);
      expect(h.tracker.fields.get(1)).toMatchObject({ status: 'In progress' });
      // The pull's own write and the other writer's: nothing was written back.
      expect(writes.mock.calls.filter(([issue]) => issue === 1)).toHaveLength(2);
    });

    it('still puts the task back when the comment it wrote came back unchanged but with other line endings', async () => {
      const h = setup(flowCfg({ inProgress: 1 }));
      await readyTask(h);
      await readyTask(h);
      // GitHub may store a comment with CRLF line endings; the state in it is the one this pull wrote.
      const { read } = racer(h, EARLIER, () => {
        const comment = h.tracker.comments.find(c => c.issue === 1 && c.body.startsWith(STATE_MARKER))!;
        comment.body = comment.body.replace(/\n/g, '\r\n');
      });

      await expect(taskPull(h.ctx, { issue: 1 })).rejects.toThrow(
        'Not pulled: another pull took the last In progress slot (1 of 1); #1 is Ready again.',
      );

      expect(await stateOf(h.tracker, 1)).toEqual(read.first);
      expect(await stateOf(h.tracker, 1)).toMatchObject({ status: 'ready', waitingOn: 'none' });
    });

    it('names the limit in the message, not the number of tasks', async () => {
      const h = setup(flowCfg({ inProgress: 2 }));
      seed(h, 1);
      await readyTask(h);
      await readyTask(h);
      const real = h.tracker.scanTasks.bind(h.tracker);
      let calls = 0;
      vi.spyOn(h.tracker, 'scanTasks').mockImplementation(async options => {
        calls += 1;
        if (calls === 2) await h.tracker.writeState(3, { ...(await h.tracker.getTask(3)).state, status: 'in_progress', phase: 'implementation', waitingOn: 'agent', pulledAt: EARLIER });
        return real(options);
      });

      await expect(taskPull(h.ctx, { issue: 2 })).rejects.toThrow(
        'Not pulled: another pull took the last In progress slot (2 of 2); #2 is Ready again.',
      );
    });

    it('says the pull stands when the write-back fails: the task is still pulled and In progress is over its limit', async () => {
      const h = setup(flowCfg({ inProgress: 1 }));
      await readyTask(h);
      await readyTask(h);
      // The state comment of #1 is edited after the second scan read it, so the write-back is refused.
      racer(h, EARLIER, () => h.tracker.concurrentWriteBeforeNextWriteState(1));

      await expect(taskPull(h.ctx, { issue: 1 })).rejects.toThrow(
        new Error(
          '#1 stays pulled although another pull took the last In progress slot (1 of 1): it could not be put back to Ready ' +
            '(writeState failed for #1: state of #1 changed since it was read; re-run). ' +
            'In progress is over its limit; tell the owner.',
        ),
      );

      const state = await stateOf(h.tracker, 1);
      expect(state).toMatchObject({ status: 'in_progress', phase: 'implementation' });
      expect(state.pulledAt).toBeDefined();
      expect(h.tracker.fields.get(1)).toMatchObject({ status: 'In progress' });
    });

    it('says the board was not updated when the sync after the write-back fails: the task is Ready again', async () => {
      const h = setup(flowCfg({ inProgress: 1 }));
      await readyTask(h);
      await readyTask(h);
      const { read } = racer(h, EARLIER, () => h.tracker.failNext('syncFields'));

      await expect(taskPull(h.ctx, { issue: 1 })).rejects.toThrow(
        new Error(
          'Not pulled: another pull took the last In progress slot (1 of 1); #1 is Ready again. ' +
            'The board was not updated (syncFields failed for #1: FakeTracker.syncFields failed (injected by failNext) ' +
            '(the state of #1 is saved; run "sdlc reconcile" to finish syncing)); run "sdlc reconcile".',
        ),
      );

      expect(await stateOf(h.tracker, 1)).toEqual(read.first);
      expect(await stateOf(h.tracker, 1)).toMatchObject({ status: 'ready', waitingOn: 'none' });
      // The board still shows the pull: the failed step is the one that would have corrected it.
      expect(h.tracker.fields.get(1)).toMatchObject({ status: 'In progress' });
    });

    it('keeps the pull when it was first', async () => {
      const h = setup(flowCfg({ inProgress: 1 }));
      await readyTask(h);
      await readyTask(h);
      const { scan } = racer(h, LATER);

      const result = await taskPull(h.ctx, { issue: 1 });

      expect(result).toMatchObject({ pulled: 1 });
      expect(scan).toHaveBeenCalledTimes(2);
      expect(await stateOf(h.tracker, 1)).toMatchObject({ status: 'in_progress', phase: 'implementation' });
      expect(h.tracker.fields.get(1)).toMatchObject({ status: 'In progress' });
      expect(h.err).toEqual([]);
    });

    it('keeps the pull and warns when the second scan fails', async () => {
      const h = setup(flowCfg({ inProgress: 1 }));
      const issue = await readyTask(h);
      const write = h.tracker.writeState.bind(h.tracker);
      vi.spyOn(h.tracker, 'writeState').mockImplementation(async (...args) => {
        await write(...args);
        h.tracker.failNext('scanTasks');
      });

      const result = await taskPull(h.ctx, {});

      expect(result).toMatchObject({ pulled: issue });
      expect(await stateOf(h.tracker, issue)).toMatchObject({ status: 'in_progress', phase: 'implementation' });
      expect(h.err).toHaveLength(1);
      expect(h.err[0]).toMatch(/^warning: the limit could not be checked after the pull/);
      expect(h.err[0]).toContain('FakeTracker.scanTasks failed');
    });

    describe('when the board sync after the pull\'s own write fails', () => {
      const warning = (issue: number): string =>
        `warning: #${issue} is pulled, but the board was not updated (syncFields failed for #${issue}: ` +
        'FakeTracker.syncFields failed (injected by failNext) ' +
        `(the state of #${issue} is saved; run "sdlc reconcile" to finish syncing)); run "sdlc reconcile"`;

      it('keeps the pull, warns, and checks the limit as after a clean write', async () => {
        const h = setup(flowCfg({ inProgress: 1 }));
        const issue = await readyTask(h);
        const scan = vi.spyOn(h.tracker, 'scanTasks');
        h.tracker.failNext('syncFields');

        const result = await taskPull(h.ctx, {});

        const state = await stateOf(h.tracker, issue);
        expect(state).toMatchObject({ status: 'in_progress', phase: 'implementation', waitingOn: 'agent' });
        expect(state.pulledAt).toBeDefined();
        expect(result).toEqual({ pulled: issue, state });
        expect(scan).toHaveBeenCalledTimes(2);
        expect(h.err).toEqual([warning(issue)]);
        // The board still shows Ready: the failed step is the one that would have moved the card.
        expect(h.tracker.fields.get(issue)).toMatchObject({ status: 'Ready' });
      });

      it('still puts the task back to Ready when another pull took the last slot first', async () => {
        const h = setup(flowCfg({ inProgress: 1 }));
        await readyTask(h);
        await readyTask(h);
        const { read, scan } = racer(h, EARLIER);
        h.tracker.failNext('syncFields');

        await expect(taskPull(h.ctx, { issue: 1 })).rejects.toThrow(
          'Not pulled: another pull took the last In progress slot (1 of 1); #1 is Ready again.',
        );

        expect(scan).toHaveBeenCalledTimes(2);
        expect(await stateOf(h.tracker, 1)).toEqual(read.first);
        expect(await stateOf(h.tracker, 1)).toMatchObject({ status: 'ready', waitingOn: 'none' });
        expect(await stateOf(h.tracker, 2)).toMatchObject({ status: 'in_progress', pulledAt: EARLIER });
        expect(h.err).toEqual([warning(1)]);
      });

      it('keeps the pull and warns without a second scan when In progress has no limit', async () => {
        const h = setup(flowCfg({ inReview: 5 }));
        const issue = await readyTask(h);
        const scan = vi.spyOn(h.tracker, 'scanTasks');
        h.tracker.failNext('syncFields');

        const result = await taskPull(h.ctx, {});

        expect(result).toMatchObject({ pulled: issue });
        expect(await stateOf(h.tracker, issue)).toMatchObject({ status: 'in_progress', phase: 'implementation' });
        expect(scan).toHaveBeenCalledTimes(1);
        expect(h.err).toEqual([warning(issue)]);
      });
    });

    describe('when the pull\'s own state write fails', () => {
      it('still throws, names the other pull as the likely cause, and scans nothing again', async () => {
        const h = setup(flowCfg({ inProgress: 1 }));
        const issue = await readyTask(h);
        const scan = vi.spyOn(h.tracker, 'scanTasks');
        h.tracker.concurrentWriteBeforeNextWriteState(issue);

        await expect(taskPull(h.ctx, {})).rejects.toMatchObject({
          name: 'CommandError',
          step: 'writeState',
          message:
            'writeState failed for #1: state of #1 changed since it was read; re-run ' +
            '(another pull may have taken #1; run the command again)',
        });

        expect(scan).toHaveBeenCalledTimes(1);
        expect(h.err).toEqual([]);
        expect(await stateOf(h.tracker, issue)).toMatchObject({ status: 'ready', waitingOn: 'none' });
      });

      it('throws for any failure of the write, with no warning and no second scan', async () => {
        const h = setup(flowCfg({ inProgress: 1 }));
        const issue = await readyTask(h);
        const scan = vi.spyOn(h.tracker, 'scanTasks');
        h.tracker.failNext('writeState');

        await expect(taskPull(h.ctx, {})).rejects.toThrow(/^writeState failed for #1: FakeTracker\.writeState failed/);

        expect(scan).toHaveBeenCalledTimes(1);
        expect(h.err).toEqual([]);
        expect(await stateOf(h.tracker, issue)).toMatchObject({ status: 'ready' });
      });
    });

    it('does not scan a second time when In progress has no limit', async () => {
      const h = setup(flowCfg({ inReview: 5 }));
      await readyTask(h);
      const scan = vi.spyOn(h.tracker, 'scanTasks');

      await taskPull(h.ctx, {});

      expect(scan).toHaveBeenCalledTimes(1);
    });

    it('does not scan a second time when the pull is refused', async () => {
      const h = setup(flowCfg({ inProgress: 1 }));
      seed(h, 1);
      await readyTask(h);
      const scan = vi.spyOn(h.tracker, 'scanTasks');
      await expect(taskPull(h.ctx, {})).rejects.toThrow(/Not pulled/);
      expect(scan).toHaveBeenCalledTimes(1);
    });
  });

  it('is not a command that is queued for sdlc sync', () => {
    expect(isQueueableCommandPath('task pull')).toBe(false);
  });
});

describe('sdlc task pull', () => {
  function program(h: Harness): Command {
    const root = new Command().exitOverride();
    registerTaskCommand(root, () => h.ctx);
    return root;
  }
  const run = (root: Command, ...args: string[]) => root.parseAsync(['node', 'sdlc', 'task', 'pull', ...args]);

  it('prints what was pulled', async () => {
    const h = setup();
    const first = await publishedPlan(h);
    const second = await publishedPlan(h);
    await approvePlan(h, second);
    await approvePlan(h, first);

    await run(program(h));

    expect(h.out).toEqual(['Pulled #2: In progress, Implementation']);
    expect(h.err).toEqual([]);
    expect(process.exitCode).toBe(exitCode);
  });

  it('takes an issue number and --agent', async () => {
    const h = setup();
    await readyTask(h);
    await readyTask(h);

    await run(program(h), '1', '--agent', 'claude/lead');

    expect(h.out).toEqual(['Pulled #1: In progress, Implementation']);
    expect(await stateOf(h.tracker, 1)).toMatchObject({ status: 'in_progress', agent: 'claude/lead' });
  });

  it('says so, and exits 0, when no task is Ready', async () => {
    const h = setup();
    await newTask(h);

    await run(program(h));

    expect(h.out).toEqual(['No task is Ready.']);
    expect(h.err).toEqual([]);
    expect(process.exitCode).toBe(exitCode);
  });

  it('prints the result as JSON with --json', async () => {
    const h = setup();
    const issue = await readyTask(h);

    await run(program(h), '--json');

    const printed = JSON.parse(String(h.out[0]));
    expect(printed).toMatchObject({ pulled: issue, state: { issue, status: 'in_progress', phase: 'implementation' } });
    expect(printed).toEqual(JSON.parse(JSON.stringify({ pulled: issue, state: await stateOf(h.tracker, issue) })));
  });

  it('says no Ready task has a checked plan, and exits 0, when only Ready tasks without a block are left', async () => {
    const h = setup();
    seedUncheckedReady(h, 1, BEFORE);

    await run(program(h));

    expect(h.out).toEqual(['No Ready task has a checked plan: publish its plan again (see sdlc status).']);
    expect(h.err).toEqual([]);
    expect(process.exitCode).toBe(exitCode);
  });

  it('keeps "No task is Ready." when a task is in progress or in review but none is Ready', async () => {
    const h = setup();
    seed(h, 1);
    seed(h, 2, inReview);

    await run(program(h));

    expect(h.out).toEqual(['No task is Ready.']);
  });

  it('prefers the pull to the message: a checked Ready task is pulled although another one has no block', async () => {
    const h = setup();
    seedUncheckedReady(h, 1, BEFORE);
    await readyTask(h);

    await run(program(h));

    expect(h.out).toEqual(['Pulled #2: In progress, Implementation']);
  });

  it('prints the tasks without a checked block with --json when only those are Ready', async () => {
    const h = setup();
    seedUncheckedReady(h, 1, BEFORE);

    await run(program(h), '--json');

    expect(JSON.parse(String(h.out[0]))).toEqual({ pulled: null, uncheckedReady: [1] });
  });

  it('prints {"pulled": null} with --json when nothing is Ready', async () => {
    const h = setup();
    await run(program(h), '--json');
    expect(JSON.parse(String(h.out[0]))).toEqual({ pulled: null });
    expect(process.exitCode).toBe(exitCode);
  });

  it('prints a refusal and exits 1', async () => {
    const h = setup(flowCfg({ inProgress: 1 }));
    seed(h, 1);
    await readyTask(h);

    await run(program(h));

    expect(h.out).toEqual([]);
    expect(h.err).toEqual(['Not pulled: In progress is full (1 of 1): #1.']);
    expect(process.exitCode).toBe(1);
  });

  it('refuses an issue number that is not one', async () => {
    const h = setup();
    await run(program(h), 'abc');
    expect(h.err[0]).toMatch(/Invalid issue number "abc"/);
    expect(process.exitCode).toBe(1);
  });
});
