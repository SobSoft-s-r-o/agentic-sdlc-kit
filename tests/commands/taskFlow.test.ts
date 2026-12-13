import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyApproval, approve, assertPrSpeaksFor, registerApproveCommand, unverifiedAt } from '../../src/commands/approve.js';
import {
  loadTask,
  parseChoice,
  parseEvidenceKind,
  parseIssueNumber,
  parseTargetList,
  persist,
  type CommandContext,
} from '../../src/commands/context.js';
import { evidenceAdd, registerEvidenceCommand } from '../../src/commands/evidence.js';
import { groupAdd, groupNew } from '../../src/commands/group.js';
import { registerReviewCommand, reviewHandoff } from '../../src/commands/review.js';
import { registerStageCommand, stagePublish, stageStart } from '../../src/commands/stage.js';
import {
  registerTaskCommand,
  taskCheckpoint,
  taskNew,
  taskPull,
  taskReopen,
  taskSetType,
} from '../../src/commands/task.js';
import { loadConfig, typeRegistry, type Config } from '../../src/config/schema.js';
import { ApprovalRefusedError } from '../../src/core/approvals.js';
import { editsAllowed } from '../../src/core/edits.js';
import { holdsSlot } from '../../src/core/flow.js';
import { STATE_MARKER } from '../../src/core/stateComment.js';
import { renderStageSummary } from '../../src/core/summary.js';
import { reconcile } from '../../src/engine/reconcile.js';
import { applyEvent, newTask as newTaskState, TransitionError } from '../../src/core/stateMachine.js';
import { BUILTIN_TYPES } from '../../src/core/taskTypes.js';
import type { Approval, GateRecord, QualityConfig, TaskState, TaskTypeDef } from '../../src/core/types.js';
import { FakeTracker } from '../support/fakeTracker.js';
import { stringify } from 'yaml';
import { READY, readyBlock, READY_PLAN } from '../support/ready.js';

const cfg = loadConfig(join(dirname(fileURLToPath(import.meta.url)), '../fixtures/config/valid.yaml'));
const enforceCfg: Config = { ...cfg, mode: 'enforce' };
/** The opt-in Kanban flow, with no limits: filing to the backlog needs the block. */
const flowCfg: Config = { ...cfg, flow: { wip: {}, ready: { maxTouch: 20 } } };
const OWNER = 'shop-owner';
/** The command clock runs from 2026-06-01; owner comments are placed clearly before or after it. */
const BEFORE = '2026-05-01T00:00:00.000Z';
const AFTER = '2026-07-01T00:00:00.000Z';

let dir: string;
let exitCode: typeof process.exitCode;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'sdlc-flow-'));
  exitCode = process.exitCode;
});
afterEach(async () => {
  process.exitCode = exitCode;
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

function setup(config: Config = cfg) {
  const tracker = new FakeTracker();
  // GitHub's clock: after BEFORE, a little behind the local clock (2026-06-01), before AFTER.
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

const stateOf = async (tracker: FakeTracker, issue: number): Promise<TaskState> =>
  (await tracker.getTask(issue)).state;
const issueOf = (tracker: FakeTracker, number: number) => tracker.issues.find(i => i.number === number)!;
/** Comments a person would see: everything but the hidden state comment. */
const visibleComments = (tracker: FakeTracker, thread: number) =>
  tracker.comments.filter(c => c.issue === thread && !c.body.startsWith(STATE_MARKER));

async function summaryFile(markdown = 'Goal: add search.\n\nDecision: use the index.'): Promise<string> {
  const file = join(dir, `summary-${Math.random().toString(36).slice(2)}.md`);
  await writeFile(file, markdown);
  return file;
}

const newTask = (h: Harness, type = 'feature') =>
  taskNew(h.ctx, { title: 'Add search', summary: 'Search box on the shop page', type }).then(r => r.issue);

function linkPr(tracker: FakeTracker, issue: number, number: number, body: string, extra: object = {}): void {
  tracker.prs.push({
    issue,
    number,
    url: `https://github.test/pull/${number}`,
    merged: false,
    baseRef: 'main',
    body,
    ...extra,
  });
}

/** A feature task paused on the owner's approval of its brainstorming stage. */
async function pausedFeature(h: Harness): Promise<number> {
  const issue = await newTask(h);
  await stageStart(h.ctx, issue, 'brainstorming');
  await stagePublish(h.ctx, issue, 'brainstorming', { file: await summaryFile(), needsApproval: true });
  return issue;
}

/** Seeds a comment (an `/approve` by the owner unless told otherwise) and returns its URL. */
const APPROVE_TOOLING = '/approve type tooling';

const ownerComment = (
  tracker: FakeTracker,
  thread: number,
  createdAt: string,
  options: { author?: string; body?: string; updatedAt?: string } = {},
): string => {
  const { author = OWNER, body = '/approve', updatedAt } = options;
  const id = tracker.seedComment(thread, { body, author, createdAt, updatedAt });
  return tracker.comments.find(c => c.id === id)!.url;
};

describe('taskNew', () => {
  it('new task creates labelled issue on the board in intake', async () => {
    const h = setup();
    const { issue, url } = await taskNew(h.ctx, {
      title: 'Add search',
      summary: 'Search box on the shop page',
      type: 'feature',
    });

    expect(url).toBe(`https://github.test/issues/${issue}`);
    expect(issueOf(h.tracker, issue)).toMatchObject({
      title: 'Add search',
      body: 'Search box on the shop page',
      labels: ['sdlc:task', 'type:feature'],
      open: true,
      onBoard: true,
    });
    expect(await stateOf(h.tracker, issue)).toMatchObject({
      issue,
      type: 'feature',
      status: 'in_progress',
      phase: 'intake',
      waitingOn: 'agent',
      summary: 'Search box on the shop page',
    });
    expect(h.tracker.fields.get(issue)).toMatchObject({
      status: 'In progress',
      phase: 'Intake',
      type: 'Feature',
      waitingOn: 'Agent',
      summary: 'Search box on the shop page',
    });
  });

  describe('adopting an existing issue (--issue)', () => {
    const handMade = (h: Harness, number: number, extra: object = {}): void =>
      void h.tracker.issues.push({
        number,
        title: 'Hand-made issue',
        body: 'Written by a person',
        labels: ['bug'],
        open: true,
        onBoard: false,
        ...extra,
      });

    it('labels it, writes its state and puts it on the board, keeping title and body', async () => {
      const h = setup();
      handMade(h, 7);
      const { issue, url } = await taskNew(h.ctx, { issue: 7, type: 'bugfix' });

      expect({ issue, url }).toEqual({ issue: 7, url: 'https://github.test/issues/7' });
      expect(issueOf(h.tracker, 7)).toMatchObject({
        title: 'Hand-made issue',
        body: 'Written by a person',
        labels: ['bug', 'sdlc:task', 'type:bugfix'],
        open: true,
        onBoard: true,
      });
      expect(await stateOf(h.tracker, 7)).toMatchObject({
        issue: 7,
        type: 'bugfix',
        status: 'in_progress',
        phase: 'intake',
        summary: 'Hand-made issue',
      });
      expect(h.tracker.fields.get(7)).toMatchObject({ type: 'Bug fix', summary: 'Hand-made issue' });
      expect(await h.tracker.listUntracked()).toEqual([]);
    });

    it('takes the summary when given', async () => {
      const h = setup();
      handMade(h, 7, { labels: ['sdlc:task'] });
      await taskNew(h.ctx, { issue: 7, type: 'tooling', summary: 'Clean up the scripts' });
      expect((await stateOf(h.tracker, 7)).summary).toBe('Clean up the scripts');
    });

    it('refuses an issue that is already tracked, and changes nothing', async () => {
      const h = setup();
      const issue = await newTask(h);
      const writes = h.tracker.writes;
      await expect(taskNew(h.ctx, { issue, type: 'tooling' })).rejects.toThrow(
        `#${issue} is already tracked (type "feature"); use "sdlc task set-type" to change its type`,
      );
      expect(h.tracker.writes).toBe(writes);
    });

    it('refuses an issue whose state comment is corrupt', async () => {
      const h = setup();
      handMade(h, 7, { labels: ['sdlc:task'] });
      h.tracker.seedComment(7, { body: `${STATE_MARKER}\nnot json`, author: 'sdlc-bot' });
      await expect(taskNew(h.ctx, { issue: 7, type: 'tooling' })).rejects.toThrow(
        /#7 has a state comment that cannot be read/,
      );
      expect(issueOf(h.tracker, 7).labels).toEqual(['sdlc:task']);
    });

    it('refuses a title, which the issue already has', async () => {
      const h = setup();
      handMade(h, 7);
      await expect(taskNew(h.ctx, { issue: 7, type: 'tooling', title: 'Other' })).rejects.toThrow(
        '--title cannot be used with --issue: the issue keeps its own title',
      );
    });
  });

  describe('filing to the backlog (--backlog)', () => {
    const handMade = (h: Harness, number: number): void =>
      void h.tracker.issues.push({
        number,
        title: 'Hand-made issue',
        body: 'Written by a person',
        labels: ['bug'],
        open: true,
        onBoard: false,
      });

    it('creates the issue with the sdlc:backlog label, the state backlog, and Backlog on the board', async () => {
      const h = setup(flowCfg);
      const { issue } = await taskNew(h.ctx, { title: 'Add search', summary: 'Search box', type: 'feature', backlog: true });

      expect(issueOf(h.tracker, issue)).toMatchObject({
        labels: ['sdlc:task', 'type:feature', 'sdlc:backlog'],
        open: true,
        onBoard: true,
      });
      expect(await stateOf(h.tracker, issue)).toMatchObject({
        issue,
        type: 'feature',
        status: 'backlog',
        phase: 'intake',
        waitingOn: 'none',
        summary: 'Search box',
      });
      expect(h.tracker.fields.get(issue)).toMatchObject({ status: 'Backlog', phase: 'Intake', type: 'Feature' });
    });

    it("starts a custom type at its first phase, still in the backlog", async () => {
      const h = setup({
        ...flowCfg,
        taskTypes: {
          ...cfg.taskTypes,
          custom: [{ ...cfg.taskTypes.custom[0], id: 'debug-first', phases: ['debugging', 'delivery'] }],
        },
      });
      const { issue } = await taskNew(h.ctx, { title: 'T', summary: 'S', type: 'debug-first', backlog: true });
      expect(await stateOf(h.tracker, issue)).toMatchObject({ status: 'backlog', phase: 'debugging', waitingOn: 'none' });
    });

    it('with --issue adopts the issue into the backlog: the three labels are added, same state', async () => {
      const h = setup(flowCfg);
      handMade(h, 7);
      const setLabels = vi.spyOn(h.tracker, 'setLabels');

      const { issue } = await taskNew(h.ctx, { issue: 7, type: 'bugfix', backlog: true });

      expect(issue).toBe(7);
      expect(setLabels).toHaveBeenCalledWith(7, ['sdlc:task', 'type:bugfix', 'sdlc:backlog'], []);
      expect(issueOf(h.tracker, 7).labels).toEqual(['bug', 'sdlc:task', 'type:bugfix', 'sdlc:backlog']);
      expect(await stateOf(h.tracker, 7)).toMatchObject({
        status: 'backlog',
        phase: 'intake',
        waitingOn: 'none',
        summary: 'Hand-made issue',
      });
      expect(h.tracker.fields.get(7)).toMatchObject({ status: 'Backlog' });
      expect(issueOf(h.tracker, 7)).toMatchObject({ open: true, onBoard: true });
    });

    it('is refused without a flow block, creating nothing, for a new issue and for an adopted one', async () => {
      const h = setup();
      handMade(h, 7);
      const message =
        '--backlog needs a "flow" block in sdlc.config.yaml; add it and run "sdlc board ensure"';

      await expect(taskNew(h.ctx, { title: 'T', summary: 'S', type: 'feature', backlog: true })).rejects.toThrow(message);
      await expect(taskNew(h.ctx, { issue: 7, type: 'feature', backlog: true })).rejects.toThrow(message);

      expect(h.tracker.issues).toHaveLength(1);
      expect(issueOf(h.tracker, 7).labels).toEqual(['bug']);
      expect(h.tracker.writes).toBe(0);
    });

    it('is refused before anything else is checked: the message comes first', async () => {
      const h = setup();
      await expect(taskNew(h.ctx, { title: '', summary: '', type: 'nope', backlog: true })).rejects.toThrow(/--backlog needs a "flow" block/);
    });

    it('a task new without --backlog is as it was under a flow block: In progress, no backlog label', async () => {
      const h = setup(flowCfg);
      const { issue } = await taskNew(h.ctx, { title: 'T', summary: 'S', type: 'feature' });
      expect(issueOf(h.tracker, issue).labels).toEqual(['sdlc:task', 'type:feature']);
      expect(await stateOf(h.tracker, issue)).toMatchObject({ status: 'in_progress', waitingOn: 'agent' });
      expect(h.tracker.fields.get(issue)).toMatchObject({ status: 'In progress' });
    });

    it('starting a phase takes the task out of the backlog and removes the label', async () => {
      const h = setup(flowCfg);
      const { issue } = await taskNew(h.ctx, { title: 'T', summary: 'S', type: 'feature', backlog: true });
      expect(issueOf(h.tracker, issue).labels).toContain('sdlc:backlog');

      await stageStart(h.ctx, issue, 'brainstorming');

      expect(await stateOf(h.tracker, issue)).toMatchObject({ status: 'in_progress', phase: 'brainstorming', waitingOn: 'agent' });
      expect(issueOf(h.tracker, issue).labels).toEqual(['sdlc:task', 'type:feature']);
      expect(h.tracker.fields.get(issue)).toMatchObject({ status: 'In progress' });
    });

    it('removes the label under the name the issue has, whatever the letter case', async () => {
      const h = setup(flowCfg);
      h.tracker.seedTask(
        { ...newTaskState({ issue: 5, type: BUILTIN_TYPES.find(t => t.id === 'feature')!, summary: 's', now: BEFORE, backlog: true }), phase: 'intake' },
        { labels: ['sdlc:task', 'type:feature', 'SDLC:Backlog'] },
      );
      const setLabels = vi.spyOn(h.tracker, 'setLabels');

      await stageStart(h.ctx, 5, 'brainstorming');

      expect(setLabels).toHaveBeenCalledWith(5, [], ['SDLC:Backlog']);
      expect(issueOf(h.tracker, 5).labels).toEqual(['sdlc:task', 'type:feature']);
    });

    it('a cancel of a task in the backlog works and removes the label', async () => {
      const h = setup(flowCfg);
      const { issue } = await taskNew(h.ctx, { title: 'T', summary: 'S', type: 'feature', backlog: true });
      const approval: Approval = { source: 'prompt', ref: 'prompt:claude:s1:0123456789abcdef', by: OWNER, at: '2026-06-01T00:00:00.000Z' };
      expect((await stateOf(h.tracker, issue)).status).toBe('backlog');

      const state = await applyApproval(h.ctx, issue, { action: 'cancel', reason: 'not needed' }, approval);

      expect(state).toMatchObject({ status: 'done', outcome: 'cancelled', cancelReason: 'not needed' });
      expect(issueOf(h.tracker, issue).labels).toEqual(['sdlc:task', 'type:feature']);
      expect(issueOf(h.tracker, issue)).toMatchObject({ open: false, closeReason: 'not_planned' });
    });

    it('leaves the label while the task stays in the backlog, and asks the tracker for nothing about labels', async () => {
      const h = setup(flowCfg);
      const { issue } = await taskNew(h.ctx, { title: 'T', summary: 'S', type: 'feature', backlog: true });
      const setLabels = vi.spyOn(h.tracker, 'setLabels');

      await taskCheckpoint(h.ctx, issue, { current: 'Thinking about it', next: 'Start brainstorming' });

      expect(await stateOf(h.tracker, issue)).toMatchObject({ status: 'backlog', currentStep: 'Thinking about it' });
      expect(setLabels).not.toHaveBeenCalled();
      expect(issueOf(h.tracker, issue).labels).toContain('sdlc:backlog');
    });

    it('does not touch the labels of a task that leaves the backlog without the label (reconcile adds nothing, removes nothing)', async () => {
      const h = setup(flowCfg);
      h.tracker.seedTask(newTaskState({ issue: 5, type: BUILTIN_TYPES.find(t => t.id === 'feature')!, summary: 's', now: BEFORE, backlog: true }));
      expect((await stateOf(h.tracker, 5)).status).toBe('backlog');
      const setLabels = vi.spyOn(h.tracker, 'setLabels');

      await stageStart(h.ctx, 5, 'brainstorming');

      expect(setLabels).not.toHaveBeenCalled();
      expect((await stateOf(h.tracker, 5)).status).toBe('in_progress');
    });

    it('says the state is saved and reconcile finishes the job when removing the label fails', async () => {
      const h = setup(flowCfg);
      const { issue } = await taskNew(h.ctx, { title: 'T', summary: 'S', type: 'feature', backlog: true });
      h.tracker.failNext('setLabels');

      await expect(stageStart(h.ctx, issue, 'brainstorming')).rejects.toThrow(
        /setLabels failed for #1: .*\(the state of #1 is saved; run "sdlc reconcile" to finish syncing\)/,
      );

      expect(await stateOf(h.tracker, issue)).toMatchObject({ status: 'in_progress' });
      expect(issueOf(h.tracker, issue).labels).toContain('sdlc:backlog');
    });

    it('does not remove the label when the state could not be written', async () => {
      const h = setup(flowCfg);
      const { issue } = await taskNew(h.ctx, { title: 'T', summary: 'S', type: 'feature', backlog: true });
      h.tracker.failNext('writeState');

      await expect(stageStart(h.ctx, issue, 'brainstorming')).rejects.toThrow(/writeState failed/);

      expect((await stateOf(h.tracker, issue)).status).toBe('backlog');
      expect(issueOf(h.tracker, issue).labels).toContain('sdlc:backlog');
    });
  });

  it('keeps an explicit issue body', async () => {
    const h = setup();
    const { issue } = await taskNew(h.ctx, { title: 'T', summary: 'S', type: 'tooling', body: 'Long text' });
    expect(issueOf(h.tracker, issue).body).toBe('Long text');
  });

  it('starts a custom type at the first phase of that type', async () => {
    const h = setup({
      ...cfg,
      taskTypes: {
        ...cfg.taskTypes,
        custom: [{ ...cfg.taskTypes.custom[0], id: 'debug-first', phases: ['debugging', 'delivery'] }],
      },
    });
    const { issue } = await taskNew(h.ctx, { title: 'T', summary: 'S', type: 'debug-first' });
    expect((await stateOf(h.tracker, issue)).phase).toBe('debugging');
    expect(h.tracker.fields.get(issue)?.phase).toBe('Debugging');
  });

  it('refuses an unknown or disabled type, listing the enabled ones, before creating anything', async () => {
    const h = setup({ ...cfg, taskTypes: { ...cfg.taskTypes, enabled: ['feature', 'tooling'] } });
    await expect(taskNew(h.ctx, { title: 'T', summary: 'S', type: 'nope' })).rejects.toThrow(
      'Unknown or disabled task type "nope" (enabled types: feature, tooling, infra-change)',
    );
    await expect(taskNew(h.ctx, { title: 'T', summary: 'S', type: 'analysis' })).rejects.toThrow(/analysis/);
    expect(h.tracker.issues).toHaveLength(0);
    expect(h.tracker.writes).toBe(0);
  });

  it('refuses an empty title or summary', async () => {
    const h = setup();
    await expect(taskNew(h.ctx, { title: '  ', summary: 'S', type: 'feature' })).rejects.toThrow(/title/);
    await expect(taskNew(h.ctx, { title: 'T', summary: '', type: 'feature' })).rejects.toThrow(/summary/);
    expect(h.tracker.writes).toBe(0);
  });

  it('names the issue when a later step fails, so it can be found again', async () => {
    const h = setup();
    h.tracker.failNext('addToBoard');
    await expect(taskNew(h.ctx, { title: 'T', summary: 'S', type: 'feature' })).rejects.toThrow(
      /addToBoard failed for #1.*untracked/,
    );
    expect(h.tracker.comments).toHaveLength(0);
  });
});

describe('full flow', () => {
  it('full feature flow up to review handoff', async () => {
    const h = setup();
    const issue = await newTask(h);

    await stageStart(h.ctx, issue, 'brainstorming');
    await stagePublish(h.ctx, issue, 'brainstorming', { file: await summaryFile(), needsApproval: true });
    await approve(h.ctx, issue, { action: 'approve', unverified: true });
    await stageStart(h.ctx, issue, 'planning');
    await stagePublish(h.ctx, issue, 'planning', { file: await summaryFile('Plan: three steps.'), needsApproval: false });
    await stageStart(h.ctx, issue, 'implementation');
    await taskCheckpoint(h.ctx, issue, { current: 'Writing the index', agent: 'claude/developer' });
    linkPr(h.tracker, issue, 50, 'Related to #1\n\nScope: final\nTargets: web, api');

    const state = await reviewHandoff(h.ctx, issue, { pr: 50 });

    expect(state).toMatchObject({
      status: 'in_review',
      phase: 'review',
      waitingOn: 'owner',
      targets: ['web', 'api'],
      prs: [{ number: 50, scope: 'final' }],
    });
    expect(state.stages.brainstorming?.approval).toMatchObject({ source: 'unverified', by: 'sdlc-bot' });
    expect(await stateOf(h.tracker, issue)).toEqual(state);
    expect(h.tracker.fields.get(issue)).toMatchObject({
      status: 'In review',
      phase: 'Review',
      waitingOn: 'Owner',
      currentStep: 'Writing the index',
      agent: 'claude/developer',
    });
    expect(issueOf(h.tracker, issue).open).toBe(true);
  });
});

describe('stagePublish', () => {
  it('stage publish with approval pauses waiting on owner', async () => {
    const h = setup();
    const issue = await pausedFeature(h);

    expect(await stateOf(h.tracker, issue)).toMatchObject({ status: 'paused', waitingOn: 'owner' });
    expect(h.tracker.fields.get(issue)).toMatchObject({ status: 'Paused', waitingOn: 'Owner' });
    const [comment] = visibleComments(h.tracker, issue);
    expect(comment.body).toContain('### Brainstorming — revision 1');
    expect(comment.body).toContain('Decision: use the index.');
    expect(comment.body).toContain('Approve with /approve');
  });

  it('records the time GitHub created the summary comment as the publication time, not the local clock', async () => {
    const h = setup();
    h.tracker.startClockAt('2026-06-15T00:00:00.000Z'); // GitHub's clock, apart from the local one
    const issue = await pausedFeature(h);

    const [comment] = visibleComments(h.tracker, issue);
    const state = await stateOf(h.tracker, issue);
    expect(comment.createdAt.startsWith('2026-06-15')).toBe(true);
    expect(state.stages.brainstorming?.publishedAt).toBe(comment.createdAt);
    expect(state.updatedAt).toBe(comment.createdAt);
  });

  it('posts a new revision each time and leaves the task running without approval', async () => {
    const h = setup();
    const issue = await newTask(h);
    await stagePublish(h.ctx, issue, 'planning', { file: await summaryFile('v1'), needsApproval: false });
    await stagePublish(h.ctx, issue, 'planning', { file: await summaryFile('v2'), needsApproval: false });

    const [first, second] = visibleComments(h.tracker, issue);
    expect(first.body).toContain('revision 1');
    expect(second.body).toContain('revision 2');
    expect(second.body).not.toContain('/approve');
    expect(await stateOf(h.tracker, issue)).toMatchObject({ status: 'in_progress', waitingOn: 'agent' });
  });

  it('changes nothing when the comment cannot be posted', async () => {
    const h = setup();
    const issue = await newTask(h);
    const before = await stateOf(h.tracker, issue);
    const writes = h.tracker.writes;
    h.tracker.failNext('postComment');

    await expect(
      stagePublish(h.ctx, issue, 'planning', { file: await summaryFile(), needsApproval: true }),
    ).rejects.toThrow(/postComment failed for #1.*state was not changed/);

    expect(await stateOf(h.tracker, issue)).toEqual(before);
    expect(h.tracker.writes).toBe(writes);
  });

  it('says the summary was posted when the state write fails after it', async () => {
    const h = setup();
    const issue = await newTask(h);
    const before = await stateOf(h.tracker, issue);
    h.tracker.failNext('writeState');

    await expect(
      stagePublish(h.ctx, issue, 'planning', { file: await summaryFile(), needsApproval: true }),
    ).rejects.toThrow(/writeState failed for #1.*\(the stage summary was posted; the state was not changed\)/);

    expect(visibleComments(h.tracker, issue)).toHaveLength(1);
    expect(await stateOf(h.tracker, issue)).toEqual(before);
  });

  describe('when re-run after its comment was already posted (M7)', () => {
    /** A publish whose comment was posted and whose state write then failed; returns the issue and the file. */
    async function publishFailingAfterPost(h: Harness, needsApproval = true) {
      const issue = await newTask(h);
      const file = await summaryFile();
      h.tracker.failNext('writeState');
      await expect(stagePublish(h.ctx, issue, 'planning', { file, needsApproval })).rejects.toThrow(
        /the stage summary was posted/,
      );
      return { issue, file };
    }

    it('posts no second comment and still writes the state, at the time of the first comment', async () => {
      const h = setup();
      const { issue, file } = await publishFailingAfterPost(h);
      const [posted] = visibleComments(h.tracker, issue);
      expect(await stateOf(h.tracker, issue)).toMatchObject({ status: 'in_progress', stages: {} });

      const state = await stagePublish(h.ctx, issue, 'planning', { file, needsApproval: true });

      expect(visibleComments(h.tracker, issue)).toHaveLength(1);
      expect(state.stages.planning).toMatchObject({ revision: 1, publishedAt: posted!.createdAt });
      expect(state).toMatchObject({ status: 'paused', waitingOn: 'owner' });
      expect(await stateOf(h.tracker, issue)).toEqual(state);
      expect(h.tracker.fields.get(issue)).toMatchObject({ status: 'Paused', waitingOn: 'Owner' });
    });

    it('says on stderr that it reused the comment, naming it, and says nothing when it posted a new one', async () => {
      const h = setup();
      const { issue, file } = await publishFailingAfterPost(h);
      const [posted] = visibleComments(h.tracker, issue);
      const url = `https://github.test/issues/${issue}#issuecomment-${posted!.id}`;
      h.err.length = 0;

      await stagePublish(h.ctx, issue, 'planning', { file, needsApproval: true });

      expect(h.err).toEqual([`stage publish: reused the stage summary already posted (${url})`]);

      const fresh = setup();
      const other = await newTask(fresh);
      await stagePublish(fresh.ctx, other, 'planning', { file: await summaryFile(), needsApproval: true });
      expect(fresh.err).toEqual([]);
    });

    it('stops with the step name and writes nothing when the login cannot be read', async () => {
      const h = setup();
      const { issue, file } = await publishFailingAfterPost(h);
      const before = await stateOf(h.tracker, issue);
      const writes = h.tracker.writes;
      const comments = visibleComments(h.tracker, issue).length;
      h.err.length = 0;
      h.tracker.failNext('authenticatedLogin');

      await expect(stagePublish(h.ctx, issue, 'planning', { file, needsApproval: true })).rejects.toThrow(
        /authenticatedLogin failed for #\d+.*\(the state was not changed\)/,
      );

      expect(h.tracker.writes).toBe(writes);
      expect(visibleComments(h.tracker, issue)).toHaveLength(comments);
      expect(await stateOf(h.tracker, issue)).toEqual(before);
      expect(h.err).toEqual([]);
    });

    it('compares the body after trimming', async () => {
      const h = setup();
      const { issue, file } = await publishFailingAfterPost(h);
      const posted = visibleComments(h.tracker, issue)[0]!;
      posted.body = `\n\n${posted.body}  \n`;

      await stagePublish(h.ctx, issue, 'planning', { file, needsApproval: true });

      expect(visibleComments(h.tracker, issue)).toHaveLength(1);
      expect((await stateOf(h.tracker, issue)).stages.planning?.revision).toBe(1);
    });

    it('does not count a matching comment that another sdlc comment has since been posted after', async () => {
      const h = setup();
      const { issue, file } = await publishFailingAfterPost(h);
      await h.tracker.postComment(issue, 'Heads up: tests are red.');

      await stagePublish(h.ctx, issue, 'planning', { file, needsApproval: true });

      const bodies = visibleComments(h.tracker, issue).map(c => c.body);
      expect(bodies).toHaveLength(3);
      expect(bodies[0]).toBe(bodies[2]);
    });

    it('does not count an identical comment written by someone else', async () => {
      const h = setup();
      const issue = await newTask(h);
      const file = await summaryFile();
      h.tracker.seedComment(issue, {
        author: 'intruder',
        body: renderStageSummary({
          phase: 'planning',
          revision: 1,
          markdown: 'Goal: add search.\n\nDecision: use the index.',
          needsApproval: true,
        }),
      });

      await stagePublish(h.ctx, issue, 'planning', { file, needsApproval: true });

      const mine = visibleComments(h.tracker, issue).filter(c => c.author === h.tracker.login);
      expect(mine).toHaveLength(1);
    });

    it('does not count a comment with a different body, such as an edited summary file', async () => {
      const h = setup();
      const { issue } = await publishFailingAfterPost(h);

      await stagePublish(h.ctx, issue, 'planning', { file: await summaryFile('Goal: something else.'), needsApproval: true });

      expect(visibleComments(h.tracker, issue)).toHaveLength(2);
    });

    it('posts as before when the tracker has no login to match comments to', async () => {
      const h = setup();
      const { issue, file } = await publishFailingAfterPost(h);
      // The token cannot read its login (the Actions GITHUB_TOKEN): the state it wrote earlier now
      // stands as the Actions bot's, which vouches for it where the unknown login cannot.
      h.tracker.comments.find(c => c.body.startsWith(STATE_MARKER))!.author = 'github-actions[bot]';
      h.tracker.login = undefined;

      await stagePublish(h.ctx, issue, 'planning', { file, needsApproval: true });

      expect(visibleComments(h.tracker, issue)).toHaveLength(2);
      expect(visibleComments(h.tracker, issue).map(c => c.author)).toEqual(['sdlc-bot', 'github-actions[bot]']);
      expect((await stateOf(h.tracker, issue)).stages.planning?.revision).toBe(1);
    });

    it('matches the login in any letter case', async () => {
      const h = setup();
      const { issue, file } = await publishFailingAfterPost(h);
      h.tracker.login = h.tracker.login!.toUpperCase();

      await stagePublish(h.ctx, issue, 'planning', { file, needsApproval: true });

      expect(visibleComments(h.tracker, issue)).toHaveLength(1);
    });

    it('changes nothing when the comments cannot be read', async () => {
      const h = setup();
      const issue = await newTask(h);
      const writes = h.tracker.writes;
      h.tracker.failNext('listComments');

      await expect(
        stagePublish(h.ctx, issue, 'planning', { file: await summaryFile(), needsApproval: true }),
      ).rejects.toThrow(/listComments failed for #1.*state was not changed/);

      expect(visibleComments(h.tracker, issue)).toHaveLength(0);
      expect(h.tracker.writes).toBe(writes);
    });
  });

  describe('the sdlc-ready block of a plan, with `flow`', () => {
    const SPLIT = 'Split the task: file the rest with "sdlc task new --backlog" and narrow this plan.';
    const withMaxTouch = (maxTouch: number): Config => ({ ...flowCfg, flow: { wip: {}, ready: { maxTouch } } });

    /** What publishing `markdown` as the plan of task `issue` throws; the state and the comments must be as before. */
    async function refusedPlan(h: Harness, issue: number, markdown: string): Promise<Error> {
      const before = await stateOf(h.tracker, issue);
      const writes = h.tracker.writes;
      const comments = h.tracker.comments.length;
      const error = await stagePublish(h.ctx, issue, 'planning', { file: await summaryFile(markdown), needsApproval: true }).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(Error);
      expect(h.tracker.comments).toHaveLength(comments);
      expect(h.tracker.writes).toBe(writes);
      expect(await stateOf(h.tracker, issue)).toEqual(before);
      return error as Error;
    }

    it('refuses a plan without a block with a plain error naming the problem, and posts nothing', async () => {
      const h = setup(flowCfg);
      const issue = await newTask(h);
      const error = await refusedPlan(h, issue, 'Plan: three steps.');
      expect(error).not.toBeInstanceOf(TransitionError);
      expect(error.name).toBe('Error');
      expect(error.message.split('\n')).toEqual([
        `#${issue}: the plan's sdlc-ready block is not valid; nothing was posted:`,
        '  - no sdlc-ready block found: add one fenced block with the info string "sdlc-ready" to the plan',
      ]);
      expect(visibleComments(h.tracker, issue)).toHaveLength(0);
    });

    it('lists one line for each problem of the block', async () => {
      const h = setup(flowCfg);
      const issue = await newTask(h);
      const error = await refusedPlan(h, issue, readyBlock({ ...READY, acceptance: [], risk: 'severe' }));
      const [first, ...problems] = error.message.split('\n');
      expect(first).toBe(`#${issue}: the plan's sdlc-ready block is not valid; nothing was posted:`);
      expect(problems).toHaveLength(2);
      expect(problems.every(line => line.startsWith('  - '))).toBe(true);
      expect(problems.join('\n')).toContain('acceptance: ');
      expect(problems.join('\n')).toContain('risk: ');
      expect(error.message).not.toContain('Split the task');
    });

    it('ends the message with the split line when the size is L', async () => {
      const h = setup(flowCfg);
      const issue = await newTask(h);
      const error = await refusedPlan(h, issue, readyBlock({ ...READY, size: 'L' }));
      const lines = error.message.split('\n');
      expect(lines[0]).toBe(`#${issue}: the plan's sdlc-ready block is not valid; nothing was posted:`);
      expect(lines[1]).toBe('  - size: L is too large for one task');
      expect(lines.at(-1)).toBe(SPLIT);
      expect(lines).toHaveLength(3);
    });

    it('refuses a plan whose touch list is over flow.ready.max_touch, as after the limit was lowered', async () => {
      const h = setup(flowCfg);
      const issue = await newTask(h);
      const plan = `Plan.\n\n${readyBlock({ ...READY, touch: ['src/a.ts', 'src/b.ts', 'src/c.ts'] })}\n`;
      await stagePublish(h.ctx, issue, 'planning', { file: await summaryFile(plan), needsApproval: true });
      expect((await stateOf(h.tracker, issue)).stages.planning).toMatchObject({ revision: 1 });

      // The limit is lowered, and the same file is published again: the plan no longer fits.
      const lowered = { ...h, ctx: { ...h.ctx, cfg: withMaxTouch(2) } };
      const error = await refusedPlan(lowered, issue, plan);
      expect(error).not.toBeInstanceOf(TransitionError);
      expect(error.message.split('\n')).toEqual([
        `#${issue}: the plan's sdlc-ready block is not valid; nothing was posted:`,
        '  - touch has 3 entries, more than flow.ready.max_touch (2)',
        SPLIT,
      ]);
      expect(visibleComments(h.tracker, issue)).toHaveLength(1);
      expect((await stateOf(h.tracker, issue)).stages.planning?.revision).toBe(1);
    });

    it('posts a plan with a valid block verbatim and stores the checked record', async () => {
      const h = setup(flowCfg);
      const issue = await newTask(h);
      const state = await stagePublish(h.ctx, issue, 'planning', { file: await summaryFile(READY_PLAN), needsApproval: true });

      const [comment] = visibleComments(h.tracker, issue);
      expect(comment!.body).toContain(readyBlock());
      expect(comment!.body).toContain('### Planning — revision 1');
      // The kit's own rendering of what it stored comes first, before anything of the author's.
      expect(
        comment!.body.startsWith(
          `### Planning — revision 1\n\n#### Checked Ready block\n\n\`\`\`yaml\n${stringify(READY).trimEnd()}\n\`\`\`\n\n${READY_PLAN.trim()}`,
        ),
      ).toBe(true);
      expect(comment!.body.endsWith('\n\n---\n\nApprove with /approve')).toBe(true);
      expect(state.stages.planning).toEqual({ revision: 1, publishedAt: comment!.createdAt, ready: READY });
      expect(state).toMatchObject({ status: 'paused', waitingOn: 'owner' });
      expect((await stateOf(h.tracker, issue)).stages.planning?.ready).toEqual(READY);
    });

    it('refuses a plan with an HTML comment, which could hide the block or the section of the kit, and posts nothing', async () => {
      const h = setup(flowCfg);
      const issue = await newTask(h);
      const error = await refusedPlan(h, issue, `${READY_PLAN}\n<!-- the rest is hidden\n`);
      expect(error.message.split('\n')).toEqual([
        `#${issue}: the plan's sdlc-ready block is not valid; nothing was posted:`,
        '  - the plan must not contain an HTML comment ("<!--")',
      ]);
    });

    it('refuses a plan that forges the heading of the kit section', async () => {
      const h = setup(flowCfg);
      const issue = await newTask(h);
      const error = await refusedPlan(h, issue, `${READY_PLAN}\n  #### Checked Ready block  \n`);
      expect(error.message).toContain('  - the plan must not contain the heading "#### Checked Ready block"; the kit adds it');
    });

    it('finds the comment of an interrupted run with the checked block and posts no second one', async () => {
      const h = setup(flowCfg);
      const issue = await newTask(h);
      const file = await summaryFile(READY_PLAN);
      h.tracker.failNext('writeState');
      await expect(stagePublish(h.ctx, issue, 'planning', { file, needsApproval: true })).rejects.toThrow(/the stage summary was posted/);

      const state = await stagePublish(h.ctx, issue, 'planning', { file, needsApproval: true });
      expect(visibleComments(h.tracker, issue)).toHaveLength(1);
      expect(state.stages.planning).toMatchObject({ revision: 1, ready: READY });
    });

    it('adds no checked block to a plan when `flow` is not configured', async () => {
      const h = setup(cfg);
      const issue = await newTask(h);
      await stagePublish(h.ctx, issue, 'planning', { file: await summaryFile(READY_PLAN), needsApproval: true });
      expect(visibleComments(h.tracker, issue)[0]!.body).not.toContain('Checked Ready block');
    });

    it('replaces the stored record with the block of the next revision', async () => {
      const h = setup(flowCfg);
      const issue = await newTask(h);
      await stagePublish(h.ctx, issue, 'planning', { file: await summaryFile(READY_PLAN), needsApproval: false });
      const other = { ...READY, touch: ['src/other.ts'], risk: 'high', size: 'M' };
      const state = await stagePublish(h.ctx, issue, 'planning', {
        file: await summaryFile(`Plan v2.\n\n${readyBlock(other)}\n`),
        needsApproval: false,
      });
      expect(state.stages.planning).toMatchObject({ revision: 2, ready: other });
      expect(visibleComments(h.tracker, issue)).toHaveLength(2);
    });

    it('checks the block against the configured targets', async () => {
      const h = setup(flowCfg);
      const issue = await newTask(h);
      const error = await refusedPlan(h, issue, readyBlock({ ...READY, targets: ['npm'] }));
      expect(error.message.split('\n')).toEqual([
        `#${issue}: the plan's sdlc-ready block is not valid; nothing was posted:`,
        '  - targets[0]: "npm" is not a configured target (configured: web, api)',
      ]);
    });

    it('needs a target for a type that requires targets, and none for a type that does not', async () => {
      const h = setup(flowCfg);
      const feature = await newTask(h, 'feature');
      const none = readyBlock({ ...READY, targets: [] });
      const error = await refusedPlan(h, feature, none);
      expect(error.message).toContain('  - targets: must name at least 1 target (configured: web, api)');

      const tooling = await newTask(h, 'tooling');
      const state = await stagePublish(h.ctx, tooling, 'planning', { file: await summaryFile(`Plan.\n\n${none}\n`), needsApproval: true });
      expect(state.stages.planning?.ready).toEqual({ ...READY, targets: [] });
    });

    it('publishes a plan without a block as before when `flow` is not configured', async () => {
      const h = setup(cfg);
      const issue = await newTask(h);
      const state = await stagePublish(h.ctx, issue, 'planning', { file: await summaryFile('Plan: three steps.'), needsApproval: true });
      expect(visibleComments(h.tracker, issue)).toHaveLength(1);
      expect(state.stages.planning).toEqual({ revision: 1, publishedAt: expect.any(String) });
      expect('ready' in state.stages.planning!).toBe(false);
    });

    it('does not store a block that a plan carries when `flow` is not configured', async () => {
      const h = setup(cfg);
      const issue = await newTask(h);
      const state = await stagePublish(h.ctx, issue, 'planning', { file: await summaryFile(READY_PLAN), needsApproval: true });
      expect('ready' in state.stages.planning!).toBe(false);
    });

    it('publishes another phase without a block as before', async () => {
      const h = setup(flowCfg);
      const issue = await newTask(h);
      const state = await stagePublish(h.ctx, issue, 'brainstorming', { file: await summaryFile('Goal: add search.'), needsApproval: true });
      expect(visibleComments(h.tracker, issue)).toHaveLength(1);
      expect(state.stages.brainstorming?.revision).toBe(1);
      expect(state.stages.planning).toBeUndefined();
    });

    it('does not ask a type without a planning phase for a block', async () => {
      const h = setup(flowCfg);
      const issue = await newTask(h, 'analysis');
      const state = await stagePublish(h.ctx, issue, 'analysis', { file: await summaryFile('Findings'), needsApproval: false });
      expect(state.stages.analysis?.revision).toBe(1);
    });

    describe('the group keys of the block', () => {
      /** A group (#1) and a feature task (#2); the task is a sub-issue of the group unless `linked` is false. */
      async function groupWithTask(h: Harness, linked = true): Promise<{ group: number; issue: number }> {
        const { number: group } = await groupNew(h.ctx, { title: 'Search overhaul', summary: 'All search work' });
        const issue = await newTask(h);
        if (linked) await groupAdd(h.ctx, { group, issue });
        return { group, issue };
      }
      /** Another feature task, a sub-issue of `group`. */
      async function anotherMember(h: Harness, group: number): Promise<number> {
        const issue = await newTask(h);
        await groupAdd(h.ctx, { group, issue });
        return issue;
      }
      const planOf = (record: object): string => `Plan.\n\n${readyBlock({ ...READY, ...record })}\n`;
      const publish = async (h: Harness, issue: number, markdown: string) =>
        stagePublish(h.ctx, issue, 'planning', { file: await summaryFile(markdown), needsApproval: true });
      const HEAD = (issue: number): string => `#${issue}: the plan's sdlc-ready block is not valid; nothing was posted:`;

      it('posts a plan that names its group and stores both keys, and shows them in the checked section', async () => {
        const h = setup(flowCfg);
        const { group, issue } = await groupWithTask(h);
        const state = await publish(h, issue, planOf({ group, inert: true }));

        expect(state.stages.planning?.ready).toEqual({ ...READY, group, inert: true });
        expect((await stateOf(h.tracker, issue)).stages.planning?.ready).toEqual({ ...READY, group, inert: true });
        const [comment] = visibleComments(h.tracker, issue);
        expect(comment!.body).toContain(`group: #${group}`);
        expect(comment!.body).toContain('inert: yes');
      });

      it('refuses a plan that names a group the task is not a sub-issue of, naming sdlc group add', async () => {
        const h = setup(flowCfg);
        const { group, issue } = await groupWithTask(h, false);
        const error = await refusedPlan(h, issue, planOf({ group, inert: true }));
        expect(error).not.toBeInstanceOf(TransitionError);
        expect(error.message.split('\n')).toEqual([
          HEAD(issue),
          `  - group: #${issue} is not a sub-issue of group #${group}; run "sdlc group add ${group} ${issue}" or name the group it belongs to`,
        ]);
        expect(visibleComments(h.tracker, issue)).toHaveLength(0);
      });

      it('refuses a plan that names a group the task has not joined, when it is in another group', async () => {
        const h = setup(flowCfg);
        const { group: first, issue } = await groupWithTask(h);
        const { number: second } = await groupNew(h.ctx, { title: 'Other work', summary: 'Other' });
        const error = await refusedPlan(h, issue, planOf({ group: second, inert: true }));
        expect(error.message.split('\n')).toEqual([
          HEAD(issue),
          `  - group: #${issue} is a sub-issue of #${first}, not of group #${second}; name group ${first}, or take it out of #${first} and run "sdlc group add ${second} ${issue}"`,
        ]);
      });

      it('refuses a plan that names an issue that is not a feature group', async () => {
        const h = setup(flowCfg);
        const other = await newTask(h);
        const issue = await newTask(h);
        const error = await refusedPlan(h, issue, planOf({ group: other, inert: true }));
        expect(error.message.split('\n')).toEqual([
          HEAD(issue),
          `  - group: #${other} is not a feature group (an issue labelled "sdlc:group")`,
        ]);
      });

      it('refuses a plan that names a group that does not exist', async () => {
        const h = setup(flowCfg);
        const issue = await newTask(h);
        const error = await refusedPlan(h, issue, planOf({ group: 99, inert: false }));
        expect(error.message).toContain('  - group: #99 is not a feature group');
      });

      it('refuses a plan that names a closed group', async () => {
        const h = setup(flowCfg);
        const { group, issue } = await groupWithTask(h);
        issueOf(h.tracker, group).open = false;
        const error = await refusedPlan(h, issue, planOf({ group, inert: true }));
        expect(error.message.split('\n')).toEqual([HEAD(issue), `  - group: #${group} is closed`]);
      });

      it('refuses a plan with no group key when the task is a sub-issue of a group, naming the group', async () => {
        const h = setup(flowCfg);
        const { group, issue } = await groupWithTask(h);
        const error = await refusedPlan(h, issue, READY_PLAN);
        expect(error.message.split('\n')).toEqual([
          HEAD(issue),
          `  - group: #${issue} is a sub-issue of group #${group}; add "group: ${group}" and "inert: true" or "inert: false" to the block`,
        ]);
      });

      it('posts a plan with no group key when the task is a sub-issue of an issue that is not a group', async () => {
        const h = setup(flowCfg);
        const epic = await h.tracker.createIssue('Epic', 'Not a feature group', []);
        const issue = await newTask(h);
        h.tracker.parents.set(issue, epic.number);
        const state = await publish(h, issue, READY_PLAN);
        expect(state.stages.planning?.ready).toEqual(READY);
      });

      it('posts a plan with no group key when the parent of the task is in another repository, which is not a group', async () => {
        const h = setup(flowCfg);
        const issue = await newTask(h);
        h.tracker.foreignParents.add(issue);

        const state = await publish(h, issue, READY_PLAN);
        expect(state.stages.planning?.ready).toEqual(READY);
      });

      it('refuses a plan that names a group when the task has a parent in another repository, whose number may be the group', async () => {
        const h = setup(flowCfg);
        const { group, issue } = await groupWithTask(h, false);
        h.tracker.foreignParents.add(issue);

        const error = await refusedPlan(h, issue, planOf({ group, inert: true }));

        expect(error.message.split('\n')).toEqual([
          HEAD(issue),
          `  - group: #${issue} is a sub-issue of an issue in another repository, which is not a group, and a task has one parent; take it out of that issue before "sdlc group add ${group} ${issue}"`,
        ]);
        expect(visibleComments(h.tracker, issue)).toHaveLength(0);
      });

      it('refuses a second member with inert false, naming the first', async () => {
        const h = setup(flowCfg);
        const { group, issue: wiring } = await groupWithTask(h);
        await publish(h, wiring, planOf({ group, inert: false }));
        const second = await anotherMember(h, group);

        const error = await refusedPlan(h, second, planOf({ group, inert: false }));
        expect(error.message.split('\n')).toEqual([
          HEAD(second),
          `  - inert: #${wiring} already has "inert: false" in group #${group}; only one member wires the group in`,
        ]);

        const state = await publish(h, second, planOf({ group, inert: true }));
        expect(state.stages.planning?.ready).toMatchObject({ group, inert: true });
      });

      it('lets the member that has inert false publish its plan again', async () => {
        const h = setup(flowCfg);
        const { group, issue } = await groupWithTask(h);
        await publish(h, issue, planOf({ group, inert: false }));
        const state = await publish(h, issue, planOf({ group, inert: false, risk: 'high' }));
        expect(state.stages.planning).toMatchObject({ revision: 2, ready: { group, inert: false, risk: 'high' } });
      });

      /** A member of `group` that ended with `outcome` and whose stored plan says `inert: false`, seeded as it was left. */
      function seedEndedWiringMember(h: Harness, group: number, issue: number, outcome: 'completed' | 'cancelled'): void {
        const state: TaskState = {
          ...newTaskState({ issue, type: BUILTIN_TYPES.find(t => t.id === 'feature')!, summary: 'Wires the group in', now: BEFORE }),
          status: 'done',
          waitingOn: 'none',
          outcome,
          stages: { planning: { revision: 1, ready: { ...READY, group, inert: false } } },
        };
        h.tracker.seedTask(state, { open: false });
        h.tracker.parents.set(issue, group);
      }

      it('does not let a cancelled member with inert false block another member: it never merged, so it never wired the group in', async () => {
        const h = setup(flowCfg);
        const { group, issue } = await groupWithTask(h);
        seedEndedWiringMember(h, group, 50, 'cancelled');

        const state = await publish(h, issue, planOf({ group, inert: false }));
        expect(state.stages.planning?.ready).toMatchObject({ group, inert: false });
      });

      it('lets a completed member with inert false keep blocking another member: it wired the group in', async () => {
        const h = setup(flowCfg);
        const { group, issue } = await groupWithTask(h);
        seedEndedWiringMember(h, group, 50, 'completed');

        const error = await refusedPlan(h, issue, planOf({ group, inert: false }));
        expect(error.message.split('\n')).toEqual([
          HEAD(issue),
          `  - inert: #50 already has "inert: false" in group #${group}; only one member wires the group in`,
        ]);
      });

      it('lets a member say inert false when the others say true, and when a sub-issue is not a task', async () => {
        const h = setup(flowCfg);
        const { group, issue } = await groupWithTask(h);
        const other = await anotherMember(h, group);
        await publish(h, other, planOf({ group, inert: true }));
        const plain = await h.tracker.createIssue('Plain issue', 'Not a task', []);
        h.tracker.parents.set(plain.number, group);

        const state = await publish(h, issue, planOf({ group, inert: false }));
        expect(state.stages.planning?.ready).toMatchObject({ group, inert: false });
      });

      it('lists every problem of the membership at once', async () => {
        const h = setup(flowCfg);
        const { group, issue: wiring } = await groupWithTask(h);
        await publish(h, wiring, planOf({ group, inert: false }));
        const second = await newTask(h);
        // Not a member of the group, and the group already has its wiring member.
        const error = await refusedPlan(h, second, planOf({ group, inert: false }));
        const [head, ...problems] = error.message.split('\n');
        expect(head).toBe(HEAD(second));
        expect(problems).toHaveLength(2);
        expect(problems[0]).toContain(`sdlc group add ${group} ${second}`);
        expect(problems[1]).toContain(`#${wiring} already has "inert: false"`);
      });

      it('does not read the tracker when the block is not valid in itself, and lists only the problems of the block', async () => {
        const h = setup(flowCfg);
        const { group, issue } = await groupWithTask(h, false);
        h.tracker.failNext('getParent');
        const error = await refusedPlan(h, issue, planOf({ group, inert: true, risk: 'severe' }));
        expect(error.message.split('\n')).toHaveLength(2);
        expect(error.message).toContain('risk: ');
        expect(error.message).not.toContain('getParent');
      });

      it('refuses a group without inert by the rules of the block alone, before reading the tracker', async () => {
        const h = setup(flowCfg);
        const issue = await newTask(h);
        h.tracker.failNext('getParent');
        const error = await refusedPlan(h, issue, planOf({ group: 5 }));
        expect(error.message.split('\n')).toEqual([HEAD(issue), '  - inert: required when group is set']);
      });

      it('says which tracker call failed, and posts nothing, when the group cannot be read', async () => {
        const h = setup(flowCfg);
        const { group, issue } = await groupWithTask(h);
        h.tracker.failNext('listGroups');
        const error = await refusedPlan(h, issue, planOf({ group, inert: true }));
        expect(error.message).toMatch(new RegExp(`listGroups failed.*the state was not changed`));

        h.tracker.failNext('getParent');
        const again = await refusedPlan(h, issue, READY_PLAN);
        expect(again.message).toMatch(new RegExp(`getParent failed for #${issue}.*the state was not changed`));
      });

      it('does not read the tracker for the group of a plan when `flow` is not configured', async () => {
        const h = setup(cfg);
        const issue = await newTask(h);
        h.tracker.failNext('getParent');
        const state = await publish(h, issue, planOf({ group: 5, inert: true }));
        expect(state.stages.planning).not.toHaveProperty('ready');
      });
    });
  });

  it('posts no comment for a phase the task type does not have', async () => {
    const h = setup();
    const issue = await newTask(h);
    await expect(
      stagePublish(h.ctx, issue, 'analysis', { file: await summaryFile(), needsApproval: false }),
    ).rejects.toThrow(/phase "analysis" is not part of task type "feature"/);
    expect(visibleComments(h.tracker, issue)).toHaveLength(0);
  });

  it('fails clearly when the summary file is missing, before touching the tracker', async () => {
    const h = setup();
    const issue = await newTask(h);
    const writes = h.tracker.writes;
    await expect(
      stagePublish(h.ctx, issue, 'planning', { file: join(dir, 'missing.md'), needsApproval: false }),
    ).rejects.toThrow(/Cannot read the stage summary .*missing\.md/);
    expect(h.tracker.writes).toBe(writes);
  });
});

describe('commit', () => {
  it('commit surfaces the failing step', async () => {
    const h = setup();
    const issue = await newTask(h);
    h.tracker.failNext('syncFields');

    await expect(taskCheckpoint(h.ctx, issue, { current: 'Reading code' })).rejects.toThrow(/syncFields failed for #1/);

    // The state comment was written before the failing step; the board was not synced.
    expect((await stateOf(h.tracker, issue)).currentStep).toBe('Reading code');
    expect(h.tracker.fields.get(issue)?.currentStep).toBe('');
  });

  it('points at reconcile once the state is saved but a later step failed', async () => {
    const h = setup();
    const issue = await newTask(h);
    h.tracker.failNext('syncFields');
    await expect(taskCheckpoint(h.ctx, issue, { current: 'x' })).rejects.toThrow(/saved; run "sdlc reconcile"/);
  });

  it('stops at a failed state write without syncing anything', async () => {
    const h = setup();
    const issue = await newTask(h);
    h.tracker.failNext('writeState');

    await expect(taskCheckpoint(h.ctx, issue, { current: 'Reading code' })).rejects.toThrow(/writeState failed for #1/);

    expect((await stateOf(h.tracker, issue)).currentStep).toBe('');
    expect(h.tracker.fields.get(issue)?.currentStep).toBe('');
  });

  it('names a failed read of the task', async () => {
    const h = setup();
    const issue = await newTask(h);
    h.tracker.failNext('getTask');
    await expect(taskCheckpoint(h.ctx, issue, { current: 'x' })).rejects.toThrow(/getTask failed for #1/);
  });

  it('only touches the issue when its open state has to change', async () => {
    const h = setup();
    const issue = await newTask(h);

    let writes = h.tracker.writes;
    await taskCheckpoint(h.ctx, issue, { current: 'Working' });
    expect(h.tracker.writes - writes).toBe(2); // writeState + syncFields

    await approve(h.ctx, issue, { action: 'cancel', reason: 'Not needed', unverified: true });
    expect(issueOf(h.tracker, issue).open).toBe(false);

    writes = h.tracker.writes;
    await taskReopen(h.ctx, issue);
    expect(h.tracker.writes - writes).toBe(3); // writeState + syncFields + setIssueOpen
    expect(issueOf(h.tracker, issue).open).toBe(true);
  });

  it('names a failed issue close', async () => {
    const h = setup();
    const issue = await newTask(h);
    h.tracker.failNext('setIssueOpen');
    await expect(approve(h.ctx, issue, { action: 'cancel', reason: 'r', unverified: true })).rejects.toThrow(
      /setIssueOpen failed for #1/,
    );
    expect((await stateOf(h.tracker, issue)).outcome).toBe('cancelled');
  });

  it('refuses a task whose type is no longer enabled, listing the enabled ones', async () => {
    const h = setup();
    const issue = await newTask(h, 'analysis');
    const narrowed: CommandContext = { ...h.ctx, cfg: { ...cfg, taskTypes: { ...cfg.taskTypes, enabled: ['feature'] } } };
    await expect(taskCheckpoint(narrowed, issue, { current: 'x' })).rejects.toThrow(
      /Task #1 has task type "analysis", which is not enabled \(enabled types: feature, infra-change\)/,
    );
  });
});

describe('taskSetType', () => {
  it('swaps the type label, the state and the board type', async () => {
    const h = setup();
    const issue = await newTask(h);
    const state = await taskSetType(h.ctx, issue, 'tooling');

    expect(state.type).toBe('tooling');
    expect((await stateOf(h.tracker, issue)).type).toBe('tooling');
    expect(issueOf(h.tracker, issue).labels).toEqual(['sdlc:task', 'type:tooling']);
    expect(h.tracker.fields.get(issue)?.type).toBe('Tooling');
  });

  it("keeps the phase when the new type has it, and resets it to the new type's first when not", async () => {
    const h = setup();
    const kept = await newTask(h, 'feature');
    await stageStart(h.ctx, kept, 'planning');
    expect((await taskSetType(h.ctx, kept, 'tooling')).phase).toBe('planning');

    const reset = await newTask(h, 'feature');
    await stageStart(h.ctx, reset, 'planning');
    // `analysis` has only intake, analysis and delivery, so `planning` would strand the task.
    const state = await taskSetType(h.ctx, reset, 'analysis');
    expect(state).toMatchObject({ type: 'analysis', phase: 'intake' });
    expect(await stateOf(h.tracker, reset)).toMatchObject({ type: 'analysis', phase: 'intake' });
    expect(h.tracker.fields.get(reset)).toMatchObject({ type: 'Analysis' });
  });

  it('refuses a type that is not enabled and leaves the labels alone', async () => {
    const h = setup();
    const issue = await newTask(h);
    await expect(taskSetType(h.ctx, issue, 'nope')).rejects.toThrow(/Unknown or disabled task type "nope"/);
    expect(issueOf(h.tracker, issue).labels).toEqual(['sdlc:task', 'type:feature']);
  });

  it('refuses a done task', async () => {
    const h = setup();
    const issue = await newTask(h);
    await approve(h.ctx, issue, { action: 'cancel', reason: 'r', unverified: true });
    await expect(taskSetType(h.ctx, issue, 'tooling')).rejects.toThrow(/the task is done/);
    expect(issueOf(h.tracker, issue).labels).toEqual(['sdlc:task', 'type:feature']);
  });

  it('refuses a task awaiting deployment', async () => {
    const h = setup();
    h.tracker.seedTask({
      ...newTaskState({ issue: 5, type: BUILTIN_TYPES.find(t => t.id === 'feature')!, summary: 's', now: BEFORE }),
      phase: 'delivery',
      status: 'awaiting_deployment',
      waitingOn: 'external',
      targets: ['web'],
      pendingTargets: ['web'],
    });
    await expect(taskSetType(h.ctx, 5, 'tooling')).rejects.toThrow(
      'cannot change the type of #5 while it is awaiting deployment',
    );
    expect((await stateOf(h.tracker, 5)).type).toBe('feature');
  });

  it('takes a Ready task back to In progress, waiting on the agent: the change restarts its preparation', async () => {
    const h = setup(flowCfg);
    const issue = await newTask(h, 'feature');
    await stageStart(h.ctx, issue, 'planning');
    await stagePublish(h.ctx, issue, 'planning', { file: await summaryFile(READY_PLAN), needsApproval: true });
    await approve(h.ctx, issue, { action: 'approve', unverified: true });
    expect(await stateOf(h.tracker, issue)).toMatchObject({ status: 'ready', waitingOn: 'none' });

    const state = await taskSetType(h.ctx, issue, 'tooling');

    expect(state).toMatchObject({ type: 'tooling', status: 'in_progress', waitingOn: 'agent' });
    expect(await stateOf(h.tracker, issue)).toMatchObject({ type: 'tooling', status: 'in_progress', waitingOn: 'agent' });
    expect(h.tracker.fields.get(issue)).toMatchObject({ type: 'Tooling', status: 'In progress', waitingOn: 'Agent' });
  });

  it('keeps the plan approval after its type changes but not the block: no edits, and no pull until the plan is published again', async () => {
    const h = setup(flowCfg);
    const issue = await newTask(h, 'feature');
    await stageStart(h.ctx, issue, 'planning');
    await stagePublish(h.ctx, issue, 'planning', { file: await summaryFile(READY_PLAN), needsApproval: true });
    await approve(h.ctx, issue, { action: 'approve', unverified: true });
    expect((await stateOf(h.tracker, issue)).stages.planning?.ready).toEqual(READY);

    const changed = await taskSetType(h.ctx, issue, 'bugfix');

    expect(changed).toMatchObject({ type: 'bugfix', status: 'in_progress', phase: 'planning' });
    expect(changed.stages.planning?.approval).toBeDefined();
    expect(changed.stages.planning?.ready).toBeUndefined();
    expect(changed.pulledAt).toBeUndefined();
    const bugfix = typeRegistry(flowCfg).get('bugfix')!;
    expect(editsAllowed(await stateOf(h.tracker, issue), bugfix)).toEqual({
      allowed: false,
      rule: 'task-not-started',
      text: `#${issue}'s plan has no checked Ready block: publish it again with "sdlc stage publish ${issue} planning --file <f> --needs-approval" and get the owner's approval`,
    });

    // The approval alone is no commitment: the plan has to be published again, which checks its block.
    const writes = h.tracker.writes;
    await expect(taskPull(h.ctx, { issue })).rejects.toThrow(
      `#${issue} has no checked Ready block in its plan: publish the plan again (sdlc stage publish ${issue} planning --file <f> --needs-approval) and get the owner's approval`,
    );
    expect(h.tracker.writes).toBe(writes);

    await stagePublish(h.ctx, issue, 'planning', { file: await summaryFile(READY_PLAN), needsApproval: true });
    await approve(h.ctx, issue, { action: 'approve', unverified: true });
    expect(await taskPull(h.ctx, { issue })).toMatchObject({ pulled: issue });

    const pulled = await stateOf(h.tracker, issue);
    expect(pulled).toMatchObject({ type: 'bugfix', status: 'in_progress', phase: 'implementation' });
    expect(pulled.pulledAt).toBeDefined();
    expect(pulled.stages.planning?.ready).toEqual(READY);
    expect(editsAllowed(pulled, bugfix)).toEqual({ allowed: true });
  });

  describe('the Ready block of the plan when the type changes (Decision 9)', () => {
    const blockWarning = (issue: number, from: string): string =>
      `warning: #${issue}'s Ready block was checked against "${from}": publish its plan again`;

    /** A feature task whose plan, with its block, is published, and approved when `approved`. */
    async function plannedFeature(h: Harness, approved: boolean): Promise<number> {
      const issue = await newTask(h, 'feature');
      await stageStart(h.ctx, issue, 'planning');
      await stagePublish(h.ctx, issue, 'planning', { file: await summaryFile(READY_PLAN), needsApproval: true });
      if (approved) await approve(h.ctx, issue, { action: 'approve', unverified: true });
      expect((await stateOf(h.tracker, issue)).stages.planning?.ready).toEqual(READY);
      return issue;
    }

    it('drops the block of a Ready task that was not pulled, from the result and from the stored state, and warns', async () => {
      const h = setup(flowCfg);
      const issue = await plannedFeature(h, true);

      const state = await taskSetType(h.ctx, issue, 'bugfix');

      expect(state.stages.planning?.ready).toBeUndefined();
      expect((await stateOf(h.tracker, issue)).stages.planning).not.toHaveProperty('ready');
      expect(h.err).toEqual([blockWarning(issue, 'feature')]);
    });

    it('drops the block of a task that waits for the owner to approve its plan, and warns', async () => {
      const h = setup(flowCfg);
      const issue = await plannedFeature(h, false);

      const state = await taskSetType(h.ctx, issue, 'bugfix');

      expect(state).toMatchObject({ type: 'bugfix', status: 'paused', waitingOn: 'owner' });
      expect(state.stages.planning).toMatchObject({ revision: 1 });
      expect(state.stages.planning?.ready).toBeUndefined();
      expect(h.err).toEqual([blockWarning(issue, 'feature')]);
    });

    it('drops the block when the new type has no commitment point, too', async () => {
      const h = setup(flowCfg);
      const issue = await plannedFeature(h, true);

      const state = await taskSetType(h.ctx, issue, 'analysis');

      expect(state.stages.planning?.ready).toBeUndefined();
      expect(h.err).toContain(blockWarning(issue, 'feature'));
    });

    it('does not change the state it read: the stage is copied, not edited in place', async () => {
      const h = setup(flowCfg);
      const issue = await plannedFeature(h, true);
      // FakeTracker parses the state comment afresh on each read, so the object `taskSetType` reads is only
      // reachable through the read itself: snapshot each state as it is returned, compare after the call.
      const original = h.tracker.getTask.bind(h.tracker);
      const reads: Array<{ state: TaskState; snapshot: TaskState }> = [];
      vi.spyOn(h.tracker, 'getTask').mockImplementation(async number => {
        const task = await original(number);
        reads.push({ state: task.state, snapshot: structuredClone(task.state) });
        return task;
      });

      const state = await taskSetType(h.ctx, issue, 'bugfix');

      expect(state.stages.planning?.ready).toBeUndefined();
      expect(reads.length).toBeGreaterThan(0);
      expect(reads[0].snapshot.stages.planning?.ready).toEqual(READY);
      for (const { state: read, snapshot } of reads) expect(read).toEqual(snapshot);
    });

    it('keeps the block of a task that was pulled, and says nothing', async () => {
      const h = setup(flowCfg);
      const issue = await plannedFeature(h, true);
      await taskPull(h.ctx, { issue });

      const state = await taskSetType(h.ctx, issue, 'bugfix');

      expect(state).toMatchObject({ type: 'bugfix', phase: 'implementation' });
      expect(state.pulledAt).toBeDefined();
      expect(state.stages.planning?.ready).toEqual(READY);
      expect((await stateOf(h.tracker, issue)).stages.planning?.ready).toEqual(READY);
      expect(h.err).toEqual([]);
    });

    it('keeps the block when the type is not changed, and says nothing', async () => {
      const h = setup(flowCfg);
      const issue = await plannedFeature(h, true);

      const state = await taskSetType(h.ctx, issue, 'feature');

      expect(state).toMatchObject({ type: 'feature', status: 'ready' });
      expect(state.stages.planning?.ready).toEqual(READY);
      expect((await stateOf(h.tracker, issue)).stages.planning?.ready).toEqual(READY);
      expect(h.err).toEqual([]);
    });

    it('says nothing when the task has no block to drop', async () => {
      const h = setup(flowCfg);
      const issue = await newTask(h, 'feature');
      await stageStart(h.ctx, issue, 'brainstorming');

      await taskSetType(h.ctx, issue, 'bugfix');

      expect(h.err).toEqual([]);
    });

    it('says nothing without flow, where no plan has a block', async () => {
      const h = setup();
      const issue = await newTask(h, 'feature');
      await stageStart(h.ctx, issue, 'planning');
      await stagePublish(h.ctx, issue, 'planning', { file: await summaryFile(), needsApproval: true });

      const state = await taskSetType(h.ctx, issue, 'bugfix');

      expect(state.stages.planning).toBeDefined();
      expect(state.stages.planning).not.toHaveProperty('ready');
      expect(h.err).toEqual([]);
    });
  });

  it('leaves a task in the backlog in the backlog, with its label', async () => {
    const h = setup(flowCfg);
    const { issue } = await taskNew(h.ctx, { title: 'T', summary: 'S', type: 'feature', backlog: true });

    const state = await taskSetType(h.ctx, issue, 'bugfix');

    expect(state).toMatchObject({ type: 'bugfix', status: 'backlog', phase: 'intake', waitingOn: 'none' });
    expect(await stateOf(h.tracker, issue)).toMatchObject({ type: 'bugfix', status: 'backlog', waitingOn: 'none' });
    expect(issueOf(h.tracker, issue).labels).toEqual(['sdlc:task', 'sdlc:backlog', 'type:bugfix']);
    expect(h.tracker.fields.get(issue)).toMatchObject({ type: 'Bug fix', status: 'Backlog' });
  });

  it('leaves a Ready task Ready when the type is not changed', async () => {
    const h = setup(flowCfg);
    const issue = await newTask(h, 'feature');
    await stageStart(h.ctx, issue, 'planning');
    await stagePublish(h.ctx, issue, 'planning', { file: await summaryFile(READY_PLAN), needsApproval: true });
    await approve(h.ctx, issue, { action: 'approve', unverified: true });

    expect(await taskSetType(h.ctx, issue, 'feature')).toMatchObject({ type: 'feature', status: 'ready', waitingOn: 'none' });
  });

  it('changes the status of nothing else: a task in progress stays in progress', async () => {
    const h = setup(flowCfg);
    const issue = await newTask(h, 'feature');
    expect((await taskSetType(h.ctx, issue, 'bugfix'))).toMatchObject({ status: 'in_progress', waitingOn: 'agent' });
  });

  describe('a type with a commitment point cannot be reached past it without the pull', () => {
    const seedAt = (
      h: Harness,
      issue: number,
      type: string,
      state: Partial<TaskState>,
    ): void =>
      h.tracker.seedTask({
        ...newTaskState({ issue, type: BUILTIN_TYPES.find(t => t.id === type)!, summary: 's', now: BEFORE }),
        ...state,
      });
    const warning = (type: string, issue: number, from: string, to: string): string =>
      `warning: "${type}" tasks are pulled into implementation and #${issue} was not pulled: ` +
      `its phase goes back from "${from}" to "${to}"; publish its plan for the owner's approval, then pull it`;

    it('sends a spike task walked to delivery back to intake, In progress, and warns', async () => {
      const h = setup(flowCfg);
      const issue = await newTask(h, 'spike');
      await stageStart(h.ctx, issue, 'exploration');
      await stageStart(h.ctx, issue, 'delivery');

      const state = await taskSetType(h.ctx, issue, 'feature');

      const expected = { type: 'feature', phase: 'intake', status: 'in_progress', waitingOn: 'agent' };
      expect(state).toMatchObject(expected);
      const stored = await stateOf(h.tracker, issue);
      expect(stored).toMatchObject(expected);
      expect(h.tracker.fields.get(issue)).toMatchObject({ type: 'Feature', status: 'In progress' });
      expect(h.err).toEqual([warning('feature', issue, 'delivery', 'intake')]);
      // The route to implementation is closed: the task has to be planned, approved and pulled.
      await expect(stageStart(h.ctx, issue, 'implementation')).rejects.toThrow(/has not been pulled/);
      expect(holdsSlot(stored, typeRegistry(flowCfg).get('feature'))).toBe(false);
    });

    it('does the same for a Paused spike task that waits on the owner at delivery', async () => {
      const h = setup(flowCfg);
      seedAt(h, 5, 'spike', { phase: 'delivery', status: 'paused', waitingOn: 'owner' });

      const state = await taskSetType(h.ctx, 5, 'feature');

      expect(state).toMatchObject({ type: 'feature', phase: 'intake', status: 'in_progress', waitingOn: 'agent' });
      expect(await stateOf(h.tracker, 5)).toMatchObject({
        type: 'feature',
        phase: 'intake',
        status: 'in_progress',
        waitingOn: 'agent',
      });
      expect(h.err).toEqual([warning('feature', 5, 'delivery', 'intake')]);
    });

    it('closes the open blocked period of a Blocked task it takes back to In progress, and opens no new one', async () => {
      const h = setup(flowCfg);
      seedAt(h, 5, 'spike', {
        phase: 'delivery',
        status: 'blocked',
        waitingOn: 'owner',
        blocked: [{ from: BEFORE, waitingOn: 'owner' }],
      });

      const state = await taskSetType(h.ctx, 5, 'feature');

      expect(state).toMatchObject({ type: 'feature', phase: 'intake', status: 'in_progress', waitingOn: 'agent' });
      // The command stamps its own clock: the period ends at the time the state was written.
      expect(state.blocked).toEqual([{ from: BEFORE, to: state.updatedAt, waitingOn: 'owner' }]);
      expect((await stateOf(h.tracker, 5)).blocked).toEqual([{ from: BEFORE, to: state.updatedAt, waitingOn: 'owner' }]);
    });

    it('leaves the blocked periods of a task that stays Blocked as they are', async () => {
      const h = setup(flowCfg);
      seedAt(h, 5, 'feature', {
        phase: 'brainstorming',
        status: 'blocked',
        waitingOn: 'owner',
        blocked: [{ from: BEFORE, waitingOn: 'owner' }],
      });

      const state = await taskSetType(h.ctx, 5, 'bugfix');

      expect(state).toMatchObject({ type: 'bugfix', status: 'blocked' });
      expect(state.blocked).toEqual([{ from: BEFORE, waitingOn: 'owner' }]);
    });

    it('sends an artifact task at review back to intake and warns', async () => {
      const h = setup(flowCfg);
      seedAt(h, 5, 'artifact', { phase: 'review', status: 'in_progress', waitingOn: 'agent' });

      const state = await taskSetType(h.ctx, 5, 'feature');

      expect(state).toMatchObject({ type: 'feature', phase: 'intake', status: 'in_progress', waitingOn: 'agent' });
      expect(h.err).toEqual([warning('feature', 5, 'review', 'intake')]);
    });

    it('resets a phase the new type does not list by the existing rule, without the warning', async () => {
      const h = setup(flowCfg);
      const issue = await newTask(h, 'analysis');
      await stageStart(h.ctx, issue, 'analysis');

      expect(await taskSetType(h.ctx, issue, 'feature')).toMatchObject({ type: 'feature', phase: 'intake' });
      expect(h.err).toEqual([]);
    });

    it('changes nothing without a flow block: no type has a commitment point', async () => {
      const h = setup();
      const issue = await newTask(h, 'spike');
      await stageStart(h.ctx, issue, 'exploration');
      await stageStart(h.ctx, issue, 'delivery');

      expect(await taskSetType(h.ctx, issue, 'feature')).toMatchObject({ type: 'feature', phase: 'delivery' });
      expect((await stateOf(h.tracker, issue)).phase).toBe('delivery');
      expect(h.err).toEqual([]);
    });

    it('leaves a task that was pulled where it is', async () => {
      const h = setup(flowCfg);
      seedAt(h, 5, 'spike', {
        phase: 'delivery',
        status: 'in_progress',
        waitingOn: 'agent',
        pulledAt: BEFORE,
      });

      expect(await taskSetType(h.ctx, 5, 'feature')).toMatchObject({ type: 'feature', phase: 'delivery' });
      expect((await stateOf(h.tracker, 5)).phase).toBe('delivery');
      expect(h.err).toEqual([]);
    });

    it('leaves a task whose old type has a commitment point where it is: its work began before flow was turned on', async () => {
      const h = setup(flowCfg);
      seedAt(h, 5, 'feature', { phase: 'implementation', status: 'in_progress', waitingOn: 'agent' });

      expect(await taskSetType(h.ctx, 5, 'bugfix')).toMatchObject({ type: 'bugfix', phase: 'implementation' });
      expect((await stateOf(h.tracker, 5)).phase).toBe('implementation');
      expect(h.err).toEqual([]);
    });

    it('keeps an artifact task that is still before the commitment point in the new type where it is', async () => {
      const h = setup(flowCfg);
      seedAt(h, 5, 'artifact', { phase: 'brainstorming', status: 'in_progress', waitingOn: 'agent' });

      const state = await taskSetType(h.ctx, 5, 'feature');

      expect(state).toMatchObject({ type: 'feature', phase: 'brainstorming', status: 'in_progress', waitingOn: 'agent' });
      expect(await stateOf(h.tracker, 5)).toMatchObject({
        type: 'feature',
        phase: 'brainstorming',
        status: 'in_progress',
        waitingOn: 'agent',
      });
      expect(h.err).toEqual([]);
    });

    it('keeps a Paused spike task that waits on the owner at intake Paused, waiting on the owner', async () => {
      const h = setup(flowCfg);
      seedAt(h, 5, 'spike', { phase: 'intake', status: 'paused', waitingOn: 'owner' });

      const state = await taskSetType(h.ctx, 5, 'feature');

      expect(state).toMatchObject({ type: 'feature', phase: 'intake', status: 'paused', waitingOn: 'owner' });
      expect(await stateOf(h.tracker, 5)).toMatchObject({ phase: 'intake', status: 'paused', waitingOn: 'owner' });
      expect(h.err).toEqual([]);
    });

    it('counts an old type that is no longer known as one without a commitment point', async () => {
      const h = setup(flowCfg);
      seedAt(h, 5, 'spike', { type: 'nope', phase: 'delivery', status: 'in_progress', waitingOn: 'agent' });

      const state = await taskSetType(h.ctx, 5, 'feature');

      expect(state).toMatchObject({ type: 'feature', phase: 'intake', status: 'in_progress', waitingOn: 'agent' });
      expect(h.err).toEqual([warning('feature', 5, 'delivery', 'intake')]);
    });

    it("resets a task that was before the commitment point in its old type, whose phase is past it in the new type's order", async () => {
      // `review` comes before `planning` in the old custom type and after it in the new one.
      const customType = (id: string, phases: TaskTypeDef['phases']): TaskTypeDef => ({
        id,
        label: id,
        phases,
        endsOn: 'merge',
        requiresBeforeReview: [],
        targetsRequired: false,
      });
      const oldType = customType('review-first', ['intake', 'review', 'planning', 'implementation', 'delivery']);
      const newType = customType('plan-first', ['intake', 'planning', 'review', 'implementation', 'delivery']);
      const customCfg: Config = { ...flowCfg, taskTypes: { enabled: [], custom: [oldType, newType] } };
      const h = setup(customCfg);
      h.tracker.seedTask({
        ...newTaskState({ issue: 5, type: typeRegistry(customCfg).get('review-first')!, summary: 's', now: BEFORE }),
        phase: 'review',
        status: 'in_progress',
        waitingOn: 'agent',
      });

      const state = await taskSetType(h.ctx, 5, 'plan-first');

      expect(state).toMatchObject({ type: 'plan-first', phase: 'intake', status: 'in_progress', waitingOn: 'agent' });
      expect(await stateOf(h.tracker, 5)).toMatchObject({ type: 'plan-first', phase: 'intake' });
      expect(h.err).toEqual([warning('plan-first', 5, 'review', 'intake')]);
    });
  });

  describe('a change that weakens how the task ends', () => {
    it('needs an owner /approve comment in enforce mode', async () => {
      const h = setup(enforceCfg);
      const issue = await newTask(h, 'feature');
      await expect(taskSetType(h.ctx, issue, 'tooling')).rejects.toThrow(
        'changing #1 from "feature" (ends on deploy) to "tooling" (ends on merge) weakens how it ends; ' +
          'pass --comment-url with an owner\'s "/approve type tooling" comment',
      );
      expect(issueOf(h.tracker, issue).labels).toEqual(['sdlc:task', 'type:feature']);
      expect((await stateOf(h.tracker, issue)).type).toBe('feature');

      const url = ownerComment(h.tracker, issue, AFTER, { body: '/approve type Tooling' });
      const state = await taskSetType(h.ctx, issue, 'tooling', { commentUrl: url });
      expect(state.type).toBe('tooling');
      expect(state.typeChanges).toEqual([{ from: 'feature', to: 'tooling', at: state.updatedAt, ref: url, source: 'comment' }]);
    });

    it('treats acceptance to merge-or-acceptance as weakening: analysis -> artifact is refused without approval', async () => {
      const h = setup(enforceCfg);
      const issue = await newTask(h, 'analysis');
      await expect(taskSetType(h.ctx, issue, 'artifact')).rejects.toThrow(
        'changing #1 from "analysis" (ends on owner_acceptance) to "artifact" (ends on merge_or_acceptance) weakens how it ends',
      );
      expect((await stateOf(h.tracker, issue)).type).toBe('analysis');
      const other = await newTask(h, 'production-data');
      await expect(taskSetType(h.ctx, other, 'artifact')).rejects.toThrow(/weakens how it ends/);
    });

    it('needs an approval naming this type: a plain /approve or one for another type does not authorize it', async () => {
      const h = setup(enforceCfg);
      const issue = await newTask(h, 'feature');
      for (const body of ['/approve', '/approve type bugfix', '/approve type']) {
        const url = ownerComment(h.tracker, issue, AFTER, { body });
        await expect(taskSetType(h.ctx, issue, 'tooling', { commentUrl: url })).rejects.toThrow(
          `comment ${url} does not approve this change; post "/approve type tooling"`,
        );
      }
      expect((await stateOf(h.tracker, issue)).type).toBe('feature');
    });

    it('does not accept the comment that approved the plan', async () => {
      const h = setup(enforceCfg);
      const issue = await pausedFeature(h);
      const url = ownerComment(h.tracker, issue, AFTER);
      await approve(h.ctx, issue, { action: 'approve', commentUrl: url });

      await expect(taskSetType(h.ctx, issue, 'tooling', { commentUrl: url })).rejects.toThrow(
        `comment ${url} is already recorded as an approval of #${issue}`,
      );
      expect((await stateOf(h.tracker, issue)).type).toBe('feature');
    });

    it('refuses a type-change approval already used once', async () => {
      const h = setup(enforceCfg);
      const issue = await newTask(h, 'feature');
      const url = ownerComment(h.tracker, issue, AFTER, { body: '/approve type tooling' });
      await taskSetType(h.ctx, issue, 'tooling', { commentUrl: url });
      await taskSetType(h.ctx, issue, 'feature');

      await expect(taskSetType(h.ctx, issue, 'tooling', { commentUrl: url })).rejects.toThrow(
        `comment ${url} is already recorded as an approval of #${issue}`,
      );
      expect((await stateOf(h.tracker, issue)).type).toBe('feature');
    });

    it('is not applied again by reconcile as a stage approval', async () => {
      const h = setup(enforceCfg);
      const issue = await pausedFeature(h);
      const url = ownerComment(h.tracker, issue, AFTER, { body: '/approve type tooling' });
      await taskSetType(h.ctx, issue, 'tooling', { commentUrl: url });
      const before = await stateOf(h.tracker, issue);

      const result = await reconcile(h.ctx, {});

      const after = await stateOf(h.tracker, issue);
      expect(after.stages.brainstorming?.approval).toBeUndefined();
      expect(after.status).toBe(before.status);
      expect(result.actions.filter(a => a.issue === issue && a.kind === 'approval')).toEqual([]);
      expect(result.actions.filter(a => a.issue === issue && a.kind === 'ignored_approval')).toEqual([]);
    });

    it('treats acceptance or confirmation to merge as weakening too', async () => {
      const h = setup(enforceCfg);
      for (const from of ['analysis', 'production-data', 'spike']) {
        const issue = await newTask(h, from);
        await expect(taskSetType(h.ctx, issue, 'tooling')).rejects.toThrow(/weakens how it ends/);
      }
    });

    it('refuses an agent, non-owner, edited, wrong or stale comment in enforce mode', async () => {
      const agentsCfg: Config = { ...enforceCfg, agents: ['agent-bot'] };
      const h = setup(agentsCfg);
      const issue = await newTask(h, 'feature');
      const cases: Array<[string, RegExp]> = [
        [ownerComment(h.tracker, issue, AFTER, { author: 'agent-bot', body: APPROVE_TOOLING }), /an agent login/],
        [ownerComment(h.tracker, issue, AFTER, { author: 'drive-by', body: APPROVE_TOOLING }), /not a configured owner/],
        [
          ownerComment(h.tracker, issue, AFTER, { updatedAt: '2026-07-02T00:00:00.000Z', body: APPROVE_TOOLING }),
          /was edited/,
        ],
        [ownerComment(h.tracker, issue, AFTER, { body: '/accept' }), /does not approve this change/],
        [ownerComment(h.tracker, issue, BEFORE, { body: APPROVE_TOOLING }), /is not newer than the task's last change at/],
      ];
      for (const [url, message] of cases) {
        await expect(taskSetType(h.ctx, issue, 'tooling', { commentUrl: url })).rejects.toThrow(message);
      }
      expect((await stateOf(h.tracker, issue)).type).toBe('feature');
    });

    describe("compares the comment with GitHub's time of the last change, not the local clock", () => {
      it('accepts a comment posted after the last write when the local clock runs ahead of GitHub', async () => {
        // setup(): the tracker's clock is at 2026-05-15, the local clock at 2026-06-01, so the state's
        // own `updatedAt` (local) is 17 days past GitHub's stamp of the same write.
        const h = setup(enforceCfg);
        const issue = await newTask(h, 'feature');
        const written = (await h.tracker.getTask(issue)).stateCommentUpdatedAt;
        const commentAt = '2026-05-20T00:00:00.000Z';
        expect(Date.parse(commentAt)).toBeGreaterThan(Date.parse(written));
        expect(Date.parse(commentAt)).toBeLessThan(Date.parse((await stateOf(h.tracker, issue)).updatedAt));
        const url = ownerComment(h.tracker, issue, commentAt, { body: APPROVE_TOOLING });

        const state = await taskSetType(h.ctx, issue, 'tooling', { commentUrl: url });

        expect(state.type).toBe('tooling');
        expect(state.typeChanges).toMatchObject([{ ref: url, source: 'comment' }]);
      });

      it('refuses a comment posted before the last write when the local clock runs behind GitHub', async () => {
        const h = setup(enforceCfg);
        const behind: CommandContext = { ...h.ctx, now: () => '2026-04-01T00:00:00.000Z' };
        const issue = await newTask({ ...h, ctx: behind }, 'feature');
        const { state, stateCommentUpdatedAt } = await h.tracker.getTask(issue);
        const commentAt = '2026-04-15T00:00:00.000Z';
        expect(Date.parse(commentAt)).toBeGreaterThan(Date.parse(state.updatedAt));
        expect(Date.parse(commentAt)).toBeLessThan(Date.parse(stateCommentUpdatedAt));
        const url = ownerComment(h.tracker, issue, commentAt, { body: APPROVE_TOOLING });

        await expect(taskSetType(behind, issue, 'tooling', { commentUrl: url })).rejects.toThrow(
          `comment ${url} at ${commentAt} is not newer than the task's last change at ${stateCommentUpdatedAt}`,
        );
        expect((await stateOf(h.tracker, issue)).type).toBe('feature');
      });

      it("falls back to the state's own time when the tracker gives no usable one", async () => {
        const h = setup(enforceCfg);
        const issue = await newTask(h, 'feature');
        const real = h.tracker.getTask.bind(h.tracker);
        h.tracker.getTask = async n => ({ ...(await real(n)), stateCommentUpdatedAt: '' });
        const url = ownerComment(h.tracker, issue, BEFORE, { body: APPROVE_TOOLING });
        await expect(taskSetType(h.ctx, issue, 'tooling', { commentUrl: url })).rejects.toThrow(
          /is not newer than the task's last change at 2026-06-01/,
        );
      });
    });

    it('is allowed in observe mode, with a warning, and recorded as unverified', async () => {
      const h = setup();
      const issue = await newTask(h, 'feature');
      const state = await taskSetType(h.ctx, issue, 'tooling');
      expect(state.type).toBe('tooling');
      expect(h.err).toEqual([
        'warning: changing #1 from "feature" (ends on deploy) to "tooling" (ends on merge) weakens how it ends; ' +
          'recorded without owner approval (unverified, observe mode)',
      ]);
      expect(state.typeChanges).toEqual([
        { from: 'feature', to: 'tooling', at: state.updatedAt, ref: 'unverified', source: 'unverified' },
      ]);
    });

    it('needs nothing for a change that does not weaken the end', async () => {
      const h = setup(enforceCfg);
      const issue = await newTask(h, 'tooling');
      expect((await taskSetType(h.ctx, issue, 'feature')).type).toBe('feature');
      const other = await newTask(h, 'feature');
      expect((await taskSetType(h.ctx, other, 'bugfix')).type).toBe('bugfix');
      expect(h.err).toEqual([]);
    });
  });

  it('can move a task off a type that is no longer enabled', async () => {
    const h = setup();
    const issue = await newTask(h, 'analysis');
    const narrowed: CommandContext = { ...h.ctx, cfg: { ...cfg, taskTypes: { ...cfg.taskTypes, enabled: ['feature'] } } };
    await taskSetType(narrowed, issue, 'feature');
    expect((await stateOf(h.tracker, issue)).type).toBe('feature');
    expect(issueOf(h.tracker, issue).labels).toEqual(['sdlc:task', 'type:feature']);
  });
});

describe('concurrent writes', () => {
  it('refuses to overwrite a state comment that changed since the command read it', async () => {
    const h = setup();
    const issue = await newTask(h);
    h.tracker.concurrentWriteBeforeNextWriteState(issue);
    await expect(taskCheckpoint(h.ctx, issue, { current: 'Mine' })).rejects.toThrow(
      `writeState failed for #${issue}: state of #${issue} changed since it was read; re-run`,
    );
    expect((await stateOf(h.tracker, issue)).currentStep).toBe('');

    await taskCheckpoint(h.ctx, issue, { current: 'Mine' });
    expect((await stateOf(h.tracker, issue)).currentStep).toBe('Mine');
  });
});

describe('taskCheckpoint and taskReopen', () => {
  it('records the step, agent, who is waited on and a blocked status on the board', async () => {
    const h = setup();
    const issue = await newTask(h);
    await taskCheckpoint(h.ctx, issue, {
      current: 'Waiting for the API key',
      next: 'Wire the client',
      agent: 'codex/developer',
      waitingOn: 'external',
      status: 'blocked',
    });
    expect(h.tracker.fields.get(issue)).toMatchObject({
      status: 'Blocked',
      waitingOn: 'External',
      currentStep: 'Waiting for the API key',
      nextStep: 'Wire the client',
      agent: 'codex/developer',
    });
  });

  it('reopens a cancelled task at its first phase and opens the issue', async () => {
    const h = setup();
    const issue = await newTask(h);
    await stageStart(h.ctx, issue, 'planning');
    await approve(h.ctx, issue, { action: 'cancel', reason: 'r', unverified: true });
    const state = await taskReopen(h.ctx, issue);

    expect(state).toMatchObject({ status: 'in_progress', phase: 'intake', waitingOn: 'agent' });
    expect(issueOf(h.tracker, issue)).toMatchObject({ open: true });
    expect(issueOf(h.tracker, issue).closeReason).toBeUndefined();
    expect(h.tracker.fields.get(issue)).toMatchObject({ status: 'In progress', phase: 'Intake' });
  });

  it('refuses to reopen a task that is not done', async () => {
    const h = setup();
    const issue = await newTask(h);
    await expect(taskReopen(h.ctx, issue)).rejects.toThrow(/only a done task can be reopened/);
  });
});

describe('evidenceAdd', () => {
  it('records evidence that unblocks the review handoff of a production-data task', async () => {
    const h = setup();
    const issue = await newTask(h, 'production-data');
    linkPr(h.tracker, issue, 50, 'Related to #1');

    await expect(reviewHandoff(h.ctx, issue, { pr: 50 })).rejects.toThrow('missing evidence: backup, dry_run');
    await evidenceAdd(h.ctx, issue, { kind: 'backup', ref: 's3://backups/2026-06-01' });
    await evidenceAdd(h.ctx, issue, { kind: 'dry_run', ref: 'https://ci.test/runs/9' });
    const state = await reviewHandoff(h.ctx, issue, { pr: 50 });

    expect(state.status).toBe('in_review');
    expect(state.evidence.map(e => [e.kind, e.ref])).toEqual([
      ['backup', 's3://backups/2026-06-01'],
      ['dry_run', 'https://ci.test/runs/9'],
    ]);
  });

  it('refuses evidence without a ref', async () => {
    const h = setup();
    const issue = await newTask(h, 'production-data');
    await expect(evidenceAdd(h.ctx, issue, { kind: 'backup', ref: ' ' })).rejects.toThrow(/needs a ref/);
  });
});

describe('reviewHandoff', () => {
  it('refuses a PR that is not linked to the task', async () => {
    const h = setup();
    const issue = await newTask(h);
    linkPr(h.tracker, 99, 51, 'Related to #99');
    await expect(reviewHandoff(h.ctx, issue, { pr: 51 })).rejects.toThrow(
      'PR #51 is not linked to #1 (add "Related to #1" to its body)',
    );
    expect((await stateOf(h.tracker, issue)).status).toBe('in_progress');
  });

  it('reads the given PR directly, so a PR the search index has not caught up with still counts', async () => {
    const h = setup();
    const issue = await newTask(h);
    // Linked by its body, but the PR search does not list it yet.
    linkPr(h.tracker, 0, 50, 'Related to #1\nTargets: web');
    expect(await h.tracker.listTaskPrs(issue)).toEqual([]);
    const state = await reviewHandoff(h.ctx, issue, { pr: 50 });
    expect(state).toMatchObject({ status: 'in_review', prs: [{ number: 50, scope: 'final' }], targets: ['web'] });
  });

  it('refuses a PR number that is not a pull request', async () => {
    const h = setup();
    const issue = await newTask(h);
    await expect(reviewHandoff(h.ctx, issue, { pr: 77 })).rejects.toThrow('PR #77 was not found');
  });

  it('refuses a Scope line with no recognised value, naming the accepted ones', async () => {
    const h = setup();
    const issue = await newTask(h);
    linkPr(h.tracker, issue, 50, 'Related to #1\nScope: wip\nTargets: web');
    await expect(reviewHandoff(h.ctx, issue, { pr: 50 })).rejects.toThrow(/"Scope: partial", "Scope: final"/);
    expect((await stateOf(h.tracker, issue)).prs).toEqual([]);
  });

  it('takes the scope from the PR body: partial hands over without targets', async () => {
    const h = setup();
    const issue = await newTask(h);
    linkPr(h.tracker, issue, 50, 'Related to #1\nScope: partial');
    const state = await reviewHandoff(h.ctx, issue, { pr: 50 });
    expect(state.prs).toEqual([{ number: 50, scope: 'partial' }]);
    expect(state.status).toBe('in_review');
  });

  it('prefers the targets it is given over the PR body', async () => {
    const h = setup();
    const issue = await newTask(h);
    linkPr(h.tracker, issue, 50, 'Related to #1\nTargets: web');
    const state = await reviewHandoff(h.ctx, issue, { pr: 50, targets: ['api'] });
    expect(state.targets).toEqual(['api']);
  });

  it('refuses a target that is not configured when the type requires targets', async () => {
    const h = setup();
    const issue = await newTask(h);
    linkPr(h.tracker, issue, 50, 'Related to #1');
    await expect(reviewHandoff(h.ctx, issue, { pr: 50, targets: ['mobile'] })).rejects.toThrow(
      'Unknown target "mobile" (configured targets: web, api)',
    );
    expect((await stateOf(h.tracker, issue)).status).toBe('in_progress');
  });

  it('refuses a final handoff without targets when the type requires them', async () => {
    const h = setup();
    const issue = await newTask(h);
    linkPr(h.tracker, issue, 50, 'Related to #1\nScope: final');
    await expect(reviewHandoff(h.ctx, issue, { pr: 50 })).rejects.toThrow(/requires at least one target/);
  });

  it('hands a type without targets over with none', async () => {
    const h = setup();
    const issue = await newTask(h, 'tooling');
    linkPr(h.tracker, issue, 50, 'Related to #1');
    expect((await reviewHandoff(h.ctx, issue, { pr: 50 })).targets).toEqual([]);
  });

  it('names a failed PR lookup', async () => {
    const h = setup();
    const issue = await newTask(h);
    h.tracker.failNext('getPr');
    await expect(reviewHandoff(h.ctx, issue, { pr: 50 })).rejects.toThrow(/getPr failed for #1/);
  });
});

describe('review handoff and the gate', () => {
  const HEAD = 'c'.repeat(40);
  const OLDER = 'd'.repeat(40);
  const QUALITY: QualityConfig = {
    always: [],
    fullWhen: [],
    skip: [],
    scopes: [],
    gates: { task: ['unit'], release: ['unit', 'integration'] },
  };
  const checked = (mode: 'observe' | 'enforce'): Config => ({ ...cfg, mode, quality: QUALITY });
  const PASSED: Omit<GateRecord, 'at'> = {
    gate: 'task',
    head: HEAD,
    base: 'b'.repeat(40),
    mode: 'scoped',
    scopes: ['core'],
    levels: ['unit'],
    passed: true,
  };

  /**
   * A harness over a task in implementation with its plan approved. The task is built under the
   * `observe` config (an unverified approval is refused in `enforce`); `enforcing(h)` is the same
   * tracker with the `enforce` config, for the handoff.
   */
  async function inImplementation(config: Config = checked('observe')): Promise<{ h: Harness; issue: number }> {
    const h = setup(config);
    const issue = await newTask(h);
    await stageStart(h.ctx, issue, 'brainstorming');
    await stagePublish(h.ctx, issue, 'brainstorming', { file: await summaryFile(), needsApproval: true });
    await approve(h.ctx, issue, { action: 'approve', unverified: true });
    await stageStart(h.ctx, issue, 'planning');
    await stagePublish(h.ctx, issue, 'planning', { file: await summaryFile('Plan: three steps.'), needsApproval: false });
    await stageStart(h.ctx, issue, 'implementation');
    return { h, issue };
  }

  /** The same harness (tracker, clock, output) running with the `enforce` config. */
  const enforcing = (h: Harness, config: Config = checked('enforce')): CommandContext => ({ ...h.ctx, cfg: config });

  /** Stores a gate run in the task state, as `sdlc gate run` does. */
  async function recordGate(h: Harness, issue: number, record: Omit<GateRecord, 'at'>): Promise<void> {
    const loaded = await loadTask(h.ctx, issue);
    const next = applyEvent(loaded.task.state, { kind: 'gate_recorded', record }, loaded.type, h.ctx.now());
    await persist(h.ctx, loaded, next);
  }

  /** The PR `number` of the task, whose head commit is `headSha`. */
  const prAt = (h: Harness, issue: number, headSha: string, scope = 'final', number = 50): void =>
    linkPr(h.tracker, issue, number, `Related to #${issue}\nScope: ${scope}\nTargets: web`, { headSha });

  it('hands over with a passed gate for the PR head', async () => {
    const { h, issue } = await inImplementation();
    await recordGate(h, issue, PASSED);
    prAt(h, issue, HEAD);

    const state = await reviewHandoff(enforcing(h), issue, { pr: 50 });

    expect(state.status).toBe('in_review');
    expect(state.prs).toEqual([{ number: 50, scope: 'final' }]);
    expect(state.gaps).toBeUndefined();
    expect(await stateOf(h.tracker, issue)).toEqual(state);
  });

  it('a record whose head is in upper case counts for a PR head in lower case', async () => {
    const { h, issue } = await inImplementation();
    await recordGate(h, issue, { ...PASSED, head: HEAD.toUpperCase() });
    prAt(h, issue, HEAD);

    const state = await reviewHandoff(enforcing(h), issue, { pr: 50 });

    expect(state.status).toBe('in_review');
    expect(state.gaps).toBeUndefined();
  });

  it('a skipped record for the PR head hands over', async () => {
    const { h, issue } = await inImplementation();
    await recordGate(h, issue, { ...PASSED, mode: 'skipped', scopes: [], levels: [] });
    prAt(h, issue, HEAD);

    const state = await reviewHandoff(enforcing(h), issue, { pr: 50 });

    expect(state.status).toBe('in_review');
    expect(state.gaps).toBeUndefined();
  });

  describe('in enforce mode', () => {
    /** The handoff is refused and nothing is written, posted or synced. */
    async function refused(h: Harness, issue: number, message: string | RegExp): Promise<void> {
      const before = await stateOf(h.tracker, issue);
      const writes = h.tracker.writes;
      const comments = h.tracker.comments.length;
      await expect(reviewHandoff(enforcing(h), issue, { pr: 50 })).rejects.toThrow(message);
      expect(await stateOf(h.tracker, issue)).toEqual(before);
      expect(h.tracker.writes).toBe(writes);
      expect(h.tracker.comments).toHaveLength(comments);
    }

    it('enforce refuses without a record and names the command', async () => {
      const { h, issue } = await inImplementation();
      prAt(h, issue, HEAD);

      await refused(
        h,
        issue,
        `PR #50 of #${issue}: no gate run is recorded for cccccccccccc; ` +
          'the PR head must be the commit the gate passed on: push your commits or pull the PR\'s so the worktree is at the PR head, ' +
          `run \`sdlc gate run --task ${issue}\` there, and hand over again`,
      );
      expect((await stateOf(h.tracker, issue)).status).toBe('in_progress');
    });

    it('enforce refuses a failed gate', async () => {
      const { h, issue } = await inImplementation();
      await recordGate(h, issue, { ...PASSED, passed: false });
      prAt(h, issue, HEAD);

      await refused(
        h,
        issue,
        /PR #50 of #\d+: the gate failed on cccccccccccc; the PR head must be the commit the gate passed on: .*run `sdlc gate run --task \d+` there, and hand over again$/,
      );
    });

    it('enforce refuses a record for an older commit and says which', async () => {
      const { h, issue } = await inImplementation();
      await recordGate(h, issue, { ...PASSED, head: OLDER });
      prAt(h, issue, HEAD);

      await refused(h, issue, /no gate run is recorded for cccccccccccc \(the last one ran on dddddddddddd\);/);
    });

    it('says which commit the last run was on only when it was not the PR head', async () => {
      const { h, issue } = await inImplementation();
      await recordGate(h, issue, { ...PASSED, head: OLDER });
      await recordGate(h, issue, { ...PASSED, passed: false });
      prAt(h, issue, HEAD);

      // The newest run is the failed one on the PR head: no hint about the older commit.
      const error = await reviewHandoff(enforcing(h), issue, { pr: 50 }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain('the gate failed on cccccccccccc; the PR head must be');
      expect((error as Error).message).not.toContain('the last one ran');
    });

    it('does not count a run of the release gate', async () => {
      const { h, issue } = await inImplementation();
      await recordGate(h, issue, { ...PASSED, gate: 'release' });
      prAt(h, issue, HEAD);

      await refused(h, issue, /no gate run is recorded for cccccccccccc;/);
    });

    it('a partial PR is checked against its own head', async () => {
      const { h, issue } = await inImplementation();
      // The gate passed on another commit of the branch, not on the head of this partial PR.
      await recordGate(h, issue, { ...PASSED, head: OLDER });
      prAt(h, issue, HEAD, 'partial');

      await refused(h, issue, /no gate run is recorded for cccccccccccc \(the last one ran on dddddddddddd\);/);

      await recordGate(h, issue, PASSED);
      const state = await reviewHandoff(enforcing(h), issue, { pr: 50 });
      expect(state.prs).toEqual([{ number: 50, scope: 'partial' }]);
      expect(state.status).toBe('in_review');
    });
  });

  describe('a handoff that cannot be made', () => {
    it('enforce reports that and not the missing gate', async () => {
      const { h, issue } = await inImplementation();
      linkPr(h.tracker, issue, 50, `Related to #${issue}\nScope: final`, { headSha: HEAD });
      const before = await stateOf(h.tracker, issue);
      const writes = h.tracker.writes;

      const error = await reviewHandoff(enforcing(h), issue, { pr: 50 }).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toMatch(/requires at least one target/);
      expect((error as Error).message).not.toContain('gate');
      expect(h.tracker.writes).toBe(writes);
      expect(await stateOf(h.tracker, issue)).toEqual(before);
    });

    it('enforce reports a finished task and not the missing gate', async () => {
      const { h, issue } = await inImplementation();
      prAt(h, issue, HEAD);
      const { state } = await h.tracker.getTask(issue);
      await h.tracker.writeState(issue, { ...state, status: 'done', phase: 'delivery', waitingOn: 'none', outcome: 'completed' });

      await expect(reviewHandoff(enforcing(h), issue, { pr: 50 })).rejects.toThrow(
        'cannot apply "review_handoff" to a done task',
      );
    });

    it('observe reports it too, with no gap and no warning', async () => {
      const { h, issue } = await inImplementation();
      linkPr(h.tracker, issue, 50, `Related to #${issue}\nScope: final`, { headSha: HEAD });

      await expect(reviewHandoff(h.ctx, issue, { pr: 50 })).rejects.toThrow(/requires at least one target/);

      expect(h.err).toEqual([]);
      expect((await stateOf(h.tracker, issue)).gaps).toBeUndefined();
    });
  });

  describe('in observe mode', () => {
    it('observe hands over, warns and records the gap', async () => {
      const { h, issue } = await inImplementation();
      prAt(h, issue, HEAD);
      const writeState = vi.spyOn(h.tracker, 'writeState');

      const state = await reviewHandoff(h.ctx, issue, { pr: 50 });

      expect(state.status).toBe('in_review');
      expect(h.err).toEqual([
        'warning: PR #50: no gate run is recorded for cccccccccccc; handed over without a passed gate (observe mode)',
      ]);
      expect(state.gaps).toEqual([
        {
          at: expect.any(String),
          rule: 'gate-not-passed',
          text: 'PR #50: no gate run is recorded for cccccccccccc',
          harness: 'cli',
          blocked: false,
        },
      ]);
      expect(writeState).toHaveBeenCalledTimes(1);
      expect(await stateOf(h.tracker, issue)).toEqual(state);
    });

    it('a failed run followed by a passed one on the same commit hands over', async () => {
      const { h, issue } = await inImplementation();
      await recordGate(h, issue, { ...PASSED, passed: false });
      await recordGate(h, issue, PASSED);
      prAt(h, issue, HEAD);

      const state = await reviewHandoff(h.ctx, issue, { pr: 50 });

      expect(state.gates).toHaveLength(1);
      expect(state.status).toBe('in_review');
      expect(state.gaps).toBeUndefined();
      expect(h.err).toEqual([]);
    });

    it('says in the gap which commit the last run was on', async () => {
      const { h, issue } = await inImplementation();
      await recordGate(h, issue, { ...PASSED, head: OLDER });
      prAt(h, issue, HEAD);

      const state = await reviewHandoff(h.ctx, issue, { pr: 50 });

      const text = 'PR #50: no gate run is recorded for cccccccccccc (the last one ran on dddddddddddd)';
      expect(state.gaps).toEqual([{ at: expect.any(String), rule: 'gate-not-passed', text, harness: 'cli', blocked: false }]);
      expect(h.err).toEqual([`warning: ${text}; handed over without a passed gate (observe mode)`]);
    });

    it('does not warn when the state could not be written', async () => {
      const { h, issue } = await inImplementation();
      prAt(h, issue, HEAD);
      h.tracker.failNext('writeState');

      await expect(reviewHandoff(h.ctx, issue, { pr: 50 })).rejects.toThrow(/writeState failed for #\d+/);

      expect(h.err).toEqual([]);
      expect((await stateOf(h.tracker, issue)).status).toBe('in_progress');
    });

    it('writes nothing, and does not warn, when the handoff itself is not valid', async () => {
      const { h, issue } = await inImplementation();
      linkPr(h.tracker, issue, 50, `Related to #${issue}\nScope: final`, { headSha: HEAD });
      const writeState = vi.spyOn(h.tracker, 'writeState');

      await expect(reviewHandoff(h.ctx, issue, { pr: 50 })).rejects.toThrow(/requires at least one target/);

      expect(writeState).not.toHaveBeenCalled();
      expect(h.err).toEqual([]);
      expect((await stateOf(h.tracker, issue)).gaps).toBeUndefined();
    });
  });

  it('without a quality block nothing is checked', async () => {
    const { h, issue } = await inImplementation(cfg);
    prAt(h, issue, HEAD);
    const writeState = vi.spyOn(h.tracker, 'writeState');

    const state = await reviewHandoff(enforcing(h, enforceCfg), issue, { pr: 50 });

    expect(state.status).toBe('in_review');
    expect(state.gaps).toBeUndefined();
    expect(h.err).toEqual([]);
    expect(writeState).toHaveBeenCalledTimes(1);
  });
});

describe('approve sources', () => {
  it('unverified approval refused in enforce mode', async () => {
    const h = setup(enforceCfg);
    const issue = await pausedFeature(h);
    const before = await stateOf(h.tracker, issue);
    const writes = h.tracker.writes;

    await expect(approve(h.ctx, issue, { action: 'approve', unverified: true })).rejects.toThrow(
      'unverified approvals are not allowed in enforce mode',
    );

    expect(await stateOf(h.tracker, issue)).toEqual(before);
    expect(h.tracker.writes).toBe(writes);
  });

  it('records an unverified approval as the tracker login at the time of the command', async () => {
    const h = setup();
    h.tracker.login = 'agent-login';
    const issue = await pausedFeature(h);
    const state = await approve(h.ctx, issue, { action: 'approve', unverified: true });

    const approval = state.stages.brainstorming?.approval;
    expect(approval).toMatchObject({ source: 'unverified', by: 'agent-login' });
    expect(Date.parse(approval!.at)).toBeGreaterThan(Date.parse(state.stages.brainstorming!.publishedAt!));
    expect(state).toMatchObject({ status: 'in_progress', waitingOn: 'agent' });
  });

  describe('an unverified approval is ordered by GitHub time, not by the local clock', () => {
    const MIN = 60_000;
    /** The same context with a constant local clock. */
    const clockedAt = (h: Harness, iso: string): CommandContext => ({ ...h.ctx, now: () => iso });
    const minutesFrom = (iso: string, minutes: number): string => new Date(Date.parse(iso) + minutes * MIN).toISOString();

    it('unverified approval with a clock 10 min behind GitHub is recorded', async () => {
      const h = setup();
      const issue = await pausedFeature(h);
      const publishedAt = (await stateOf(h.tracker, issue)).stages.brainstorming!.publishedAt!;
      const behind = minutesFrom(publishedAt, -10);

      const state = await approve(clockedAt(h, behind), issue, { action: 'approve', unverified: true });

      const approval = state.stages.brainstorming?.approval;
      expect(approval).toMatchObject({ source: 'unverified', by: 'sdlc-bot' });
      expect(Date.parse(approval!.at)).toBeGreaterThan(Date.parse(publishedAt));
      expect(approval!.at).toBe(minutesFrom(publishedAt, 0).replace(/\.000Z$/, '.001Z'));
      expect(state).toMatchObject({ status: 'in_progress', waitingOn: 'agent' });
    });

    it('unverified approval with a clock ahead keeps the local time', async () => {
      const h = setup();
      const issue = await pausedFeature(h);
      const publishedAt = (await stateOf(h.tracker, issue)).stages.brainstorming!.publishedAt!;
      const ahead = minutesFrom(publishedAt, 10);

      const state = await approve(clockedAt(h, ahead), issue, { action: 'approve', unverified: true });

      expect(state.stages.brainstorming?.approval).toMatchObject({ source: 'unverified', at: ahead });
    });

    it('records the same approval in the same order whichever way the clock is off', async () => {
      const ats: number[] = [];
      for (const skew of [-10, -1, 0, 1, 10]) {
        const h = setup();
        const issue = await pausedFeature(h);
        const publishedAt = (await stateOf(h.tracker, issue)).stages.brainstorming!.publishedAt!;
        const state = await approve(clockedAt(h, minutesFrom(publishedAt, skew)), issue, { action: 'approve', unverified: true });
        ats.push(Date.parse(state.stages.brainstorming!.approval!.at) - Date.parse(publishedAt));
      }
      expect(ats.every(delta => delta > 0)).toBe(true);
    });

    it('also lets a cancel through after a reopen that the local clock stamped in the future', async () => {
      const h = setup();
      const issue = await newTask(h);
      await approve(h.ctx, issue, { action: 'cancel', reason: 'r', unverified: true });
      const reopened = await taskReopen(clockedAt(h, '2026-09-01T00:00:00.000Z'), issue);
      expect(reopened.reopenedAt).toBe('2026-09-01T00:00:00.000Z');

      const state = await approve(clockedAt(h, '2026-06-01T00:00:00.000Z'), issue, {
        action: 'cancel',
        reason: 'again',
        unverified: true,
      });

      expect(state.outcome).toBe('cancelled');
      expect(Date.parse(state.outcomeApproval!.at)).toBeGreaterThan(Date.parse('2026-09-01T00:00:00.000Z'));
    });

    describe('unverifiedAt', () => {
      const base = (extra: Partial<TaskState> = {}): TaskState => ({
        ...newTaskState({ issue: 1, type: BUILTIN_TYPES.find(t => t.id === 'feature')!, summary: 'S', now: '2026-01-01T00:00:00.000Z' }),
        ...extra,
      });
      const T = '2026-03-10T00:00:00.000Z';

      it('is the local time when nothing was published', () => {
        expect(unverifiedAt(base(), T)).toBe(T);
      });

      it('is one millisecond after the newest stamp when the local clock is not past it', () => {
        const state = base({ stages: { brainstorming: { revision: 1, publishedAt: T } } });
        expect(unverifiedAt(state, '2026-03-09T23:50:00.000Z')).toBe('2026-03-10T00:00:00.001Z');
        expect(unverifiedAt(state, T)).toBe('2026-03-10T00:00:00.001Z');
      });

      it('keeps the local time when it is past every stamp', () => {
        const state = base({ stages: { brainstorming: { revision: 1, publishedAt: T } } });
        expect(unverifiedAt(state, '2026-03-10T00:00:00.002Z')).toBe('2026-03-10T00:00:00.002Z');
        expect(unverifiedAt(state, '2026-03-10T00:10:00.000Z')).toBe('2026-03-10T00:10:00.000Z');
      });

      it('takes the newest of every stage, the result and the reopen', () => {
        const state = base({
          stages: {
            brainstorming: { revision: 1, publishedAt: '2026-03-01T00:00:00.000Z' },
            planning: { revision: 1, publishedAt: '2026-03-05T00:00:00.000Z' },
          },
          resultPublishedAt: '2026-03-04T00:00:00.000Z',
          reopenedAt: '2026-03-08T00:00:00.000Z',
        });
        expect(unverifiedAt(state, '2026-02-01T00:00:00.000Z')).toBe('2026-03-08T00:00:00.001Z');
        expect(unverifiedAt({ ...state, resultPublishedAt: '2026-03-20T00:00:00.000Z' }, '2026-02-01T00:00:00.000Z')).toBe(
          '2026-03-20T00:00:00.001Z',
        );
      });

      it('reads the whole-second times GitHub writes', () => {
        const state = base({ stages: { brainstorming: { revision: 1, publishedAt: '2026-03-10T00:00:00Z' } } });
        expect(unverifiedAt(state, '2026-03-09T00:00:00.000Z')).toBe('2026-03-10T00:00:00.001Z');
      });

      it('ignores a stamp that is not a date', () => {
        const state = base({ stages: { brainstorming: { revision: 1, publishedAt: 'soon' } }, reopenedAt: T });
        expect(unverifiedAt(state, '2026-01-01T00:00:00.000Z')).toBe('2026-03-10T00:00:00.001Z');
        expect(unverifiedAt(base({ reopenedAt: 'soon' }), T)).toBe(T);
      });
    });
  });

  it('needs exactly one source', async () => {
    const h = setup();
    const issue = await pausedFeature(h);
    await expect(approve(h.ctx, issue, { action: 'approve' })).rejects.toThrow(/needs --comment-url/);
    await expect(
      approve(h.ctx, issue, { action: 'approve', unverified: true, commentUrl: 'https://x.test/1#issuecomment-1' }),
    ).rejects.toThrow(/either --comment-url or --unverified/);
  });

  it("accepts an owner's comment on the issue, stored with its url, author and time", async () => {
    const h = setup();
    const issue = await pausedFeature(h);
    const url = ownerComment(h.tracker, issue, AFTER, { author: 'Shop-Owner' });

    const state = await approve(h.ctx, issue, { action: 'approve', commentUrl: url });

    expect(state.stages.brainstorming?.approval).toEqual({ source: 'comment', ref: url, by: 'Shop-Owner', at: AFTER });
    expect(state).toMatchObject({ status: 'in_progress', waitingOn: 'agent' });
    expect(h.tracker.fields.get(issue)).toMatchObject({ status: 'In progress', waitingOn: 'Agent' });
  });

  it("accepts an owner's comment on one of the task's PRs", async () => {
    const h = setup();
    const issue = await pausedFeature(h);
    linkPr(h.tracker, issue, 50, 'Related to #1');
    const url = ownerComment(h.tracker, 50, AFTER);

    const state = await approve(h.ctx, issue, { action: 'approve', commentUrl: url });
    expect(state.stages.brainstorming?.approval).toMatchObject({ source: 'comment', ref: url });
  });

  it("reads the comment's PR directly, so a PR the search index has not caught up with still counts", async () => {
    const h = setup();
    const issue = await pausedFeature(h);
    linkPr(h.tracker, 0, 50, 'Related to #1');
    const url = ownerComment(h.tracker, 50, AFTER);
    const state = await approve(h.ctx, issue, { action: 'approve', commentUrl: url });
    expect(state.stages.brainstorming?.approval).toMatchObject({ source: 'comment', ref: url });
  });

  it('refuses a comment on a PR that links several tasks', async () => {
    const h = setup();
    const issue = await pausedFeature(h);
    linkPr(h.tracker, issue, 50, 'Related to #1, #7');
    const url = ownerComment(h.tracker, 50, AFTER);
    await expect(approve(h.ctx, issue, { action: 'approve', commentUrl: url })).rejects.toThrow(
      'PR #50 links several tasks (#1, #7); post the command on the task issue',
    );
    expect((await stateOf(h.tracker, issue)).status).toBe('paused');
  });

  it('refuses a comment on a PR that is not linked to the task', async () => {
    const h = setup();
    const issue = await pausedFeature(h);
    linkPr(h.tracker, 7, 50, 'Related to #7');
    const url = ownerComment(h.tracker, 50, AFTER);
    await expect(approve(h.ctx, issue, { action: 'approve', commentUrl: url })).rejects.toThrow(
      `comment ${url} is on PR #50, which is not linked to #1`,
    );
  });

  describe('a PR whose body was edited (I1: re-pointing a PR to another task)', () => {
    const EDIT_REFUSED = 'PR body was edited after the comment';

    it('refuses a PR comment that the body edit came after', async () => {
      const h = setup();
      const issue = await pausedFeature(h);
      linkPr(h.tracker, issue, 50, 'Related to #1', { bodyEditedAt: '2026-07-01T00:01:00.000Z' });
      const url = ownerComment(h.tracker, 50, AFTER);
      const before = await stateOf(h.tracker, issue);
      const writes = h.tracker.writes;

      const refused = approve(h.ctx, issue, { action: 'approve', commentUrl: url });
      await expect(refused).rejects.toThrow(EDIT_REFUSED);
      await expect(refused).rejects.toBeInstanceOf(ApprovalRefusedError);

      expect(await stateOf(h.tracker, issue)).toEqual(before);
      expect(h.tracker.writes).toBe(writes);
    });

    it('refuses it when the comment is found through the PR the issue search returns', async () => {
      const h = setup();
      const issue = await pausedFeature(h);
      linkPr(h.tracker, issue, 50, 'Related to #1', { bodyEditedAt: '2026-07-01T00:01:00.000Z' });
      const url = ownerComment(h.tracker, 50, AFTER);
      // A comment URL that names no thread is looked up on the issue, then on each PR of the task.
      const anonymous = url.replace('/issues/50', '');
      const comment = h.tracker.comments.find(c => c.url === url)!;
      comment.url = anonymous;
      await expect(approve(h.ctx, issue, { action: 'approve', commentUrl: anonymous })).rejects.toThrow(EDIT_REFUSED);
    });

    it('accepts a PR comment when the body was edited before it', async () => {
      const h = setup();
      const issue = await pausedFeature(h);
      linkPr(h.tracker, issue, 50, 'Related to #1', { bodyEditedAt: '2026-06-30T00:00:00.000Z' });
      const url = ownerComment(h.tracker, 50, AFTER);

      const state = await approve(h.ctx, issue, { action: 'approve', commentUrl: url });

      expect(state.stages.brainstorming?.approval).toMatchObject({ source: 'comment', ref: url, at: AFTER });
    });

    it('accepts a PR comment when the body was never edited', async () => {
      const h = setup();
      const issue = await pausedFeature(h);
      linkPr(h.tracker, issue, 50, 'Related to #1');
      const url = ownerComment(h.tracker, 50, AFTER);
      const state = await approve(h.ctx, issue, { action: 'approve', commentUrl: url });
      expect(state.stages.brainstorming?.approval).toMatchObject({ source: 'comment', ref: url });
    });

    it('does not ask about the PR for a comment on the issue', async () => {
      const h = setup();
      const issue = await pausedFeature(h);
      linkPr(h.tracker, issue, 50, 'Related to #1', { bodyEditedAt: '2026-08-01T00:00:00.000Z' });
      const url = ownerComment(h.tracker, issue, AFTER);
      const state = await approve(h.ctx, issue, { action: 'approve', commentUrl: url });
      expect(state.stages.brainstorming?.approval).toMatchObject({ source: 'comment', ref: url });
    });

    it('applies to a type-change approval posted on a PR as well', async () => {
      const h = setup(enforceCfg);
      const issue = await newTask(h, 'feature');
      linkPr(h.tracker, issue, 50, 'Related to #1', { bodyEditedAt: '2026-07-01T00:01:00.000Z' });
      const url = ownerComment(h.tracker, 50, AFTER, { body: APPROVE_TOOLING });
      await expect(taskSetType(h.ctx, issue, 'tooling', { commentUrl: url })).rejects.toThrow(EDIT_REFUSED);
      expect((await stateOf(h.tracker, issue)).type).toBe('feature');
    });

    describe('assertPrSpeaksFor', () => {
      const pr = (extra: object = {}) => ({
        number: 50,
        url: 'https://github.test/pull/50',
        merged: false,
        baseRef: 'main',
        headSha: '0'.repeat(40),
        body: 'Related to #1',
        labels: [],
        ...extra,
      });
      const URL = 'https://github.test/issues/50#issuecomment-9';
      const AT = '2026-07-01T00:00:00.000Z';

      it('passes for a PR that links only the task and was not edited after the comment', () => {
        expect(() => assertPrSpeaksFor(pr(), 1, URL, AT)).not.toThrow();
        expect(() => assertPrSpeaksFor(pr({ bodyEditedAt: AT }), 1, URL, AT)).not.toThrow();
        expect(() => assertPrSpeaksFor(pr({ bodyEditedAt: '2026-06-01T00:00:00Z' }), 1, URL, AT)).not.toThrow();
      });

      it('throws an ApprovalRefusedError when the body was edited after the comment', () => {
        for (const bodyEditedAt of ['2026-07-01T00:00:00.001Z', '2026-07-01T00:01:00Z', 'not a date']) {
          const call = () => assertPrSpeaksFor(pr({ bodyEditedAt }), 1, URL, AT);
          expect(call).toThrow(ApprovalRefusedError);
          expect(call).toThrow('PR body was edited after the comment');
        }
      });

      it('still refuses a PR that does not link the task or links several', () => {
        expect(() => assertPrSpeaksFor(pr({ body: 'Related to #7' }), 1, URL, AT)).toThrow(/not linked to #1/);
        expect(() => assertPrSpeaksFor(pr({ body: 'Related to #1, #7' }), 1, URL, AT)).toThrow(/links several tasks/);
      });
    });
  });

  it('refuses a comment by someone who is not an owner', async () => {
    const h = setup();
    const issue = await pausedFeature(h);
    const url = ownerComment(h.tracker, issue, AFTER, { author: 'drive-by' });
    await expect(approve(h.ctx, issue, { action: 'approve', commentUrl: url })).rejects.toThrow(
      /by drive-by, who is not a configured owner/,
    );
    expect((await stateOf(h.tracker, issue)).status).toBe('paused');
  });

  it('refuses an owner comment that is not the command being run', async () => {
    const h = setup();
    const issue = await pausedFeature(h);
    const bodies = ['Looks good to me', '> /approve', 'Thanks!\n/approve', '/approved', '/accept'];
    for (const body of bodies) {
      const url = ownerComment(h.tracker, issue, AFTER, { body });
      await expect(approve(h.ctx, issue, { action: 'approve', commentUrl: url })).rejects.toThrow(
        `comment ${url} is not a /approve command`,
      );
    }
    expect((await stateOf(h.tracker, issue)).status).toBe('paused');
  });

  it('refuses an owner comment that was edited after it was posted', async () => {
    const h = setup();
    const issue = await pausedFeature(h);
    const url = ownerComment(h.tracker, issue, AFTER, { updatedAt: '2026-07-02T00:00:00.000Z' });
    const before = await stateOf(h.tracker, issue);
    const writes = h.tracker.writes;

    await expect(approve(h.ctx, issue, { action: 'approve', commentUrl: url })).rejects.toThrow(
      `comment ${url} was edited after posting; post a new /approve comment`,
    );

    expect(await stateOf(h.tracker, issue)).toEqual(before);
    expect(h.tracker.writes).toBe(writes);
  });

  it('names the command to repost for every kind of edited comment', async () => {
    const h = setup();
    const issue = await newTask(h);
    const url = ownerComment(h.tracker, issue, AFTER, { body: '/cancel dropped', updatedAt: '2026-07-02T00:00:00.000Z' });
    await expect(approve(h.ctx, issue, { action: 'cancel', commentUrl: url })).rejects.toThrow(
      `comment ${url} was edited after posting; post a new /cancel comment`,
    );
    expect(visibleComments(h.tracker, issue)).toHaveLength(1);
    expect((await stateOf(h.tracker, issue)).status).toBe('in_progress');
  });

  it('accepts a comment whose updatedAt equals its createdAt', async () => {
    const h = setup();
    const issue = await pausedFeature(h);
    const url = ownerComment(h.tracker, issue, AFTER, { updatedAt: AFTER });
    const state = await approve(h.ctx, issue, { action: 'approve', commentUrl: url });
    expect(state.stages.brainstorming?.approval).toMatchObject({ source: 'comment', ref: url });
  });

  describe("an owner comment written by the tool's own login", () => {
    it('is refused in enforce mode, whatever the letter case of the login', async () => {
      const h = setup(enforceCfg);
      h.tracker.login = 'SHOP-OWNER';
      const issue = await pausedFeature(h);
      const url = ownerComment(h.tracker, issue, AFTER);
      const before = await stateOf(h.tracker, issue);
      const writes = h.tracker.writes;

      await expect(approve(h.ctx, issue, { action: 'approve', commentUrl: url })).rejects.toThrow(
        `comment ${url} is authored by the agent's own login (SHOP-OWNER); approve via prompt, ` +
          'or run agents under separate logins listed under `agents` in sdlc.config.yaml',
      );

      expect(await stateOf(h.tracker, issue)).toEqual(before);
      expect(h.tracker.writes).toBe(writes);
    });

    it('is accepted in observe mode but recorded as unverified, keeping the comment url', async () => {
      const h = setup();
      h.tracker.login = OWNER;
      const issue = await pausedFeature(h);
      const url = ownerComment(h.tracker, issue, AFTER);

      const state = await approve(h.ctx, issue, { action: 'approve', commentUrl: url });

      expect(state.stages.brainstorming?.approval).toEqual({ source: 'unverified', ref: url, by: OWNER, at: AFTER });
      expect(state).toMatchObject({ status: 'in_progress', waitingOn: 'agent' });
    });

    it('does not stop a separate account in enforce mode', async () => {
      const h = setup(enforceCfg);
      h.tracker.login = 'sdlc-bot';
      const issue = await pausedFeature(h);
      const url = ownerComment(h.tracker, issue, AFTER);
      const state = await approve(h.ctx, issue, { action: 'approve', commentUrl: url });
      expect(state.stages.brainstorming?.approval).toMatchObject({ source: 'comment', ref: url, by: OWNER });
    });

    it('still applies the other checks first (command, edits)', async () => {
      const h = setup(enforceCfg);
      h.tracker.login = OWNER;
      const issue = await pausedFeature(h);
      const wrong = ownerComment(h.tracker, issue, AFTER, { body: 'Looks good' });
      await expect(approve(h.ctx, issue, { action: 'approve', commentUrl: wrong })).rejects.toThrow(/is not a \/approve command/);
      const edited = ownerComment(h.tracker, issue, AFTER, { updatedAt: '2026-07-02T00:00:00.000Z' });
      await expect(approve(h.ctx, issue, { action: 'approve', commentUrl: edited })).rejects.toThrow(/was edited after posting/);
    });

    it('names a failed login lookup and changes nothing', async () => {
      const h = setup();
      const issue = await pausedFeature(h);
      const url = ownerComment(h.tracker, issue, AFTER);
      const writes = h.tracker.writes;
      h.tracker.failNext('authenticatedLogin');
      await expect(approve(h.ctx, issue, { action: 'approve', commentUrl: url })).rejects.toThrow(
        /authenticatedLogin failed/,
      );
      expect(h.tracker.writes).toBe(writes);
    });
  });

  it('accepts the command in any letter case with a note after it', async () => {
    const h = setup();
    const issue = await pausedFeature(h);
    const url = ownerComment(h.tracker, issue, AFTER, { body: '\n/Approve  go ahead\n\nThanks' });
    const state = await approve(h.ctx, issue, { action: 'approve', commentUrl: url });
    expect(state.stages.brainstorming?.approval).toMatchObject({ source: 'comment', ref: url });
  });

  it('refuses a comment older than the stage it approves', async () => {
    const h = setup();
    const issue = await pausedFeature(h);
    const url = ownerComment(h.tracker, issue, BEFORE);
    await expect(approve(h.ctx, issue, { action: 'approve', commentUrl: url })).rejects.toThrow(
      /not newer than stage "brainstorming" published at/,
    );
    expect((await stateOf(h.tracker, issue)).status).toBe('paused');
  });

  it('refuses a type-change approval as a stage approval', async () => {
    const h = setup();
    const issue = await pausedFeature(h);
    const url = ownerComment(h.tracker, issue, AFTER, { body: '/approve type tooling' });
    await expect(approve(h.ctx, issue, { action: 'approve', commentUrl: url })).rejects.toThrow(
      `comment ${url} is a type-change approval, not a /approve of the stage`,
    );
  });

  it('refuses a comment already recorded as another approval', async () => {
    const h = setup();
    const issue = await pausedFeature(h);
    const url = ownerComment(h.tracker, issue, AFTER);
    const state = await stateOf(h.tracker, issue);
    const intake = state.stages.intake ?? { revisions: [] };
    await h.tracker.writeState(issue, {
      ...state,
      stages: { ...state.stages, intake: { ...intake, approval: { source: 'comment', ref: url, by: 'shop-owner', at: AFTER } } },
    } as TaskState);
    const writes = h.tracker.writes;

    await expect(approve(h.ctx, issue, { action: 'approve', commentUrl: url })).rejects.toThrow(
      `comment ${url} is already recorded as an approval of #${issue}`,
    );
    expect(h.tracker.writes).toBe(writes);
  });

  it('refuses a comment that is not on the issue or its PRs', async () => {
    const h = setup();
    const issue = await pausedFeature(h);
    linkPr(h.tracker, issue, 50, 'Related to #1');
    await expect(
      approve(h.ctx, issue, { action: 'approve', commentUrl: 'https://github.test/issues/9#issuecomment-404' }),
    ).rejects.toThrow('comment https://github.test/issues/9#issuecomment-404 was not found on #1 or its pull requests');
  });

  it('names a failed comment lookup', async () => {
    const h = setup();
    const issue = await pausedFeature(h);
    const url = ownerComment(h.tracker, issue, AFTER);
    h.tracker.failNext('listComments');
    await expect(approve(h.ctx, issue, { action: 'approve', commentUrl: url })).rejects.toThrow(/listComments failed/);
  });

  it('checks the stage was published before looking at any comment', async () => {
    const h = setup();
    const issue = await newTask(h);
    await expect(
      approve(h.ctx, issue, { action: 'approve', commentUrl: 'https://github.test/issues/1#issuecomment-404' }),
    ).rejects.toThrow('stage "intake" has not been published, nothing to approve');
  });
});

describe('approve actions', () => {
  it('approves the current phase by default and another phase on request', async () => {
    const h = setup();
    const issue = await pausedFeature(h);
    await stageStart(h.ctx, issue, 'planning');

    await expect(approve(h.ctx, issue, { action: 'approve', unverified: true })).rejects.toThrow(
      'stage "planning" has not been published, nothing to approve',
    );
    const state = await approve(h.ctx, issue, { action: 'approve', phase: 'brainstorming', unverified: true });
    expect(state.stages.brainstorming?.approval?.source).toBe('unverified');
  });

  it('accepts a published analysis result with a newer owner comment', async () => {
    const h = setup();
    const issue = await newTask(h, 'analysis');
    await stageStart(h.ctx, issue, 'analysis');
    await stagePublish(h.ctx, issue, 'analysis', { file: await summaryFile('Findings'), needsApproval: false });

    const stale = ownerComment(h.tracker, issue, BEFORE, { body: '/accept' });
    await expect(approve(h.ctx, issue, { action: 'accept', commentUrl: stale })).rejects.toThrow(
      /not newer than the result published at/,
    );

    const url = ownerComment(h.tracker, issue, AFTER, { body: '/accept' });
    const state = await approve(h.ctx, issue, { action: 'accept', commentUrl: url });
    expect(state).toMatchObject({ status: 'done', outcome: 'completed' });
    expect(state.outcomeApproval).toMatchObject({ source: 'comment', ref: url, by: OWNER });
    expect(issueOf(h.tracker, issue)).toMatchObject({ open: false, closeReason: 'completed' });
    expect(h.tracker.fields.get(issue)?.status).toBe('Done');
  });

  it('refuses to accept a type that does not end on acceptance', async () => {
    const h = setup();
    const issue = await newTask(h);
    await expect(approve(h.ctx, issue, { action: 'accept', unverified: true })).rejects.toThrow(
      /does not end on owner acceptance/,
    );
  });

  describe('ran', () => {
    /**
     * A production-data task whose final PR 50 merged at `mergedAt` (the tracker reports none when
     * it is undefined); the merge was recorded at 2026-06-02, as reconcile would.
     */
    async function mergedProductionData(h: Harness, mergedAt: string | undefined): Promise<number> {
      const issue = await newTask(h, 'production-data');
      await evidenceAdd(h.ctx, issue, { kind: 'backup', ref: 'b' });
      await evidenceAdd(h.ctx, issue, { kind: 'dry_run', ref: 'd' });
      linkPr(h.tracker, issue, 50, 'Related to #1\nScope: final');
      await reviewHandoff(h.ctx, issue, { pr: 50 });
      const { state } = await h.tracker.getTask(issue);
      const type = typeRegistry(cfg).get('production-data')!;
      await h.tracker.writeState(
        issue,
        applyEvent(state, { kind: 'pr_merged', pr: 50, scope: 'final', mergeSha: 'abc123' }, type, '2026-06-02T00:00:00.000Z'),
      );
      Object.assign(h.tracker.prs[0], { merged: true, mergeSha: 'abc123', ...(mergedAt && { mergedAt }) });
      return issue;
    }

    it('confirms a run with an owner comment posted after the PR merged', async () => {
      const h = setup();
      const issue = await mergedProductionData(h, '2026-06-10T00:00:00.000Z');
      const url = ownerComment(h.tracker, issue, '2026-06-11T00:00:00.000Z', { body: '/ran' });

      const state = await approve(h.ctx, issue, { action: 'ran', commentUrl: url });
      expect(state).toMatchObject({ status: 'done', outcome: 'completed' });
      expect(issueOf(h.tracker, issue)).toMatchObject({ open: false, closeReason: 'completed' });
    });

    it('refuses a comment posted before the final PR merged', async () => {
      const h = setup();
      const issue = await mergedProductionData(h, '2026-06-10T00:00:00.000Z');
      const early = ownerComment(h.tracker, issue, '2026-06-09T00:00:00.000Z', { body: '/ran' });

      await expect(approve(h.ctx, issue, { action: 'ran', commentUrl: early })).rejects.toThrow(
        /not newer than the final PR merged at 2026-06-10/,
      );
      expect((await stateOf(h.tracker, issue)).status).toBe('paused');
    });

    it('falls back to the recorded merge time when the PR has no mergedAt', async () => {
      const h = setup();
      const issue = await mergedProductionData(h, undefined);

      const early = ownerComment(h.tracker, issue, BEFORE, { body: '/ran' });
      await expect(approve(h.ctx, issue, { action: 'ran', commentUrl: early })).rejects.toThrow(
        /not newer than the final PR merged at 2026-06-02/,
      );
      expect((await stateOf(h.tracker, issue)).status).toBe('paused');

      const late = ownerComment(h.tracker, issue, AFTER, { body: '/ran' });
      expect((await approve(h.ctx, issue, { action: 'ran', commentUrl: late })).status).toBe('done');
    });

    it('refuses before the final PR is merged', async () => {
      const h = setup();
      const issue = await newTask(h, 'production-data');
      await expect(approve(h.ctx, issue, { action: 'ran', unverified: true })).rejects.toThrow(
        'cannot confirm: the final PR has not been merged',
      );
    });
  });

  describe('cancel', () => {
    it('cancel posts report then closes issue not_planned', async () => {
      const h = setup();
      const issue = await newTask(h);
      const state = await approve(h.ctx, issue, { action: 'cancel', reason: 'Superseded by #8', unverified: true });

      const [report, ...rest] = visibleComments(h.tracker, issue);
      expect(rest).toHaveLength(0);
      expect(report.body).toContain('### Cancelled');
      expect(report.body).toContain('**Reason:** Superseded by #8');
      expect(report.body).toContain('Approved by sdlc-bot (unverified)');

      // The report was posted before the state comment was last written.
      const stateComment = h.tracker.comments.find(c => c.body.startsWith(STATE_MARKER))!;
      expect(Date.parse(stateComment.updatedAt)).toBeGreaterThan(Date.parse(report.createdAt));

      expect(issueOf(h.tracker, issue)).toMatchObject({ open: false, closeReason: 'not_planned' });
      expect(state).toMatchObject({ status: 'done', outcome: 'cancelled', cancelReason: 'Superseded by #8' });
      expect(h.tracker.fields.get(issue)).toMatchObject({
        status: 'Done',
        currentStep: 'Cancelled — Superseded by #8',
        nextStep: 'None',
      });
    });

    it('changes nothing when the report cannot be posted', async () => {
      const h = setup();
      const issue = await newTask(h);
      const writes = h.tracker.writes;
      h.tracker.failNext('postComment');

      await expect(approve(h.ctx, issue, { action: 'cancel', reason: 'r', unverified: true })).rejects.toThrow(
        /postComment failed/,
      );
      expect((await stateOf(h.tracker, issue)).status).toBe('in_progress');
      expect(issueOf(h.tracker, issue).open).toBe(true);
      expect(h.tracker.writes).toBe(writes);
    });

    it('says the report was posted when the state write fails after it', async () => {
      const h = setup();
      const issue = await newTask(h);
      h.tracker.failNext('writeState');

      await expect(approve(h.ctx, issue, { action: 'cancel', reason: 'r', unverified: true })).rejects.toThrow(
        /writeState failed for #1.*\(the cancel report was posted; the state was not changed\)/,
      );

      expect(visibleComments(h.tracker, issue)).toHaveLength(1);
      expect((await stateOf(h.tracker, issue)).status).toBe('in_progress');
      expect(issueOf(h.tracker, issue).open).toBe(true);
    });

    it('refuses a cancel without a reason before posting or writing anything', async () => {
      const h = setup();
      const issue = await newTask(h);
      const writes = h.tracker.writes;

      for (const reason of [undefined, '', '   ']) {
        await expect(approve(h.ctx, issue, { action: 'cancel', reason, unverified: true })).rejects.toThrow(
          'cancel needs a reason (--reason <text>)',
        );
      }

      expect(visibleComments(h.tracker, issue)).toHaveLength(0);
      expect(h.tracker.writes).toBe(writes);
      expect((await stateOf(h.tracker, issue)).status).toBe('in_progress');
      expect(issueOf(h.tracker, issue).open).toBe(true);
    });

    it('posts no report for a task that cannot be cancelled', async () => {
      const h = setup();
      const issue = await newTask(h);
      await approve(h.ctx, issue, { action: 'cancel', reason: 'r', unverified: true });
      await expect(approve(h.ctx, issue, { action: 'cancel', reason: 'again', unverified: true })).rejects.toThrow(
        /done task/,
      );
      expect(visibleComments(h.tracker, issue)).toHaveLength(1);
    });

    it('needs a comment newer than the reopen after a reopen', async () => {
      const h = setup();
      const issue = await newTask(h);
      await approve(h.ctx, issue, { action: 'cancel', reason: 'r', unverified: true });
      await taskReopen(h.ctx, issue);

      const stale = ownerComment(h.tracker, issue, BEFORE, { body: '/cancel again' });
      await expect(approve(h.ctx, issue, { action: 'cancel', commentUrl: stale })).rejects.toThrow(
        /not newer than the reopen/,
      );
      const fresh = ownerComment(h.tracker, issue, AFTER, { body: '/cancel again' });
      const state = await approve(h.ctx, issue, { action: 'cancel', commentUrl: fresh });
      expect(state.outcomeApproval).toMatchObject({ source: 'comment', ref: fresh });
    });

    it("takes the reason from the owner's comment, unless --reason is given", async () => {
      const h = setup();
      const first = await newTask(h);
      const second = await newTask(h);
      const fromComment = ownerComment(h.tracker, first, AFTER, { body: '/cancel scope dropped\n\nsorry' });
      const overridden = ownerComment(h.tracker, second, AFTER, { body: '/cancel scope dropped' });

      const a = await approve(h.ctx, first, { action: 'cancel', commentUrl: fromComment });
      const b = await approve(h.ctx, second, { action: 'cancel', commentUrl: overridden, reason: 'Superseded by #8' });

      expect(a.cancelReason).toBe('scope dropped');
      expect(h.tracker.fields.get(first)?.currentStep).toBe('Cancelled — scope dropped');
      expect(visibleComments(h.tracker, first).at(-1)?.body).toContain('**Reason:** scope dropped');
      expect(b.cancelReason).toBe('Superseded by #8');
    });

    it('refuses a /cancel comment that gives no reason', async () => {
      const h = setup();
      const issue = await newTask(h);
      const url = ownerComment(h.tracker, issue, AFTER, { body: '/cancel' });
      await expect(approve(h.ctx, issue, { action: 'cancel', commentUrl: url })).rejects.toThrow(
        `comment ${url} is not a /cancel command`,
      );
      expect((await stateOf(h.tracker, issue)).status).toBe('in_progress');
    });
  });
});

describe('applyApproval', () => {
  const PROMPT_APPROVAL: Approval = {
    source: 'prompt',
    ref: 'prompt:claude:s1:0123456789abcdef',
    by: OWNER,
    at: '2026-06-01T00:00:00.000Z',
  };

  it('records the approval it is given, as it is, without asking where it came from', async () => {
    const h = setup();
    const issue = await pausedFeature(h);
    const listComments = vi.spyOn(h.tracker, 'listComments');
    const login = vi.spyOn(h.tracker, 'authenticatedLogin');

    const state = await applyApproval(h.ctx, issue, { action: 'approve' }, PROMPT_APPROVAL);

    expect(state.stages.brainstorming?.approval).toEqual(PROMPT_APPROVAL);
    expect(state).toMatchObject({ status: 'in_progress', waitingOn: 'agent' });
    expect((await stateOf(h.tracker, issue)).stages.brainstorming?.approval).toEqual(PROMPT_APPROVAL);
    expect(listComments).not.toHaveBeenCalled();
    expect(login).not.toHaveBeenCalled();
  });

  it('reads the task itself unless the caller hands it over', async () => {
    const h = setup();
    const issue = await pausedFeature(h);
    const getTask = vi.spyOn(h.tracker, 'getTask');

    await applyApproval(h.ctx, issue, { action: 'approve' }, PROMPT_APPROVAL);
    expect(getTask).toHaveBeenCalledTimes(1);

    const second = await pausedFeature(h);
    const loaded = await loadTask(h.ctx, second);
    getTask.mockClear();
    await applyApproval(h.ctx, second, { action: 'approve' }, PROMPT_APPROVAL, loaded);
    expect(getTask).not.toHaveBeenCalled();
  });

  it('refuses a task handed over that has changed since it was read, and records nothing', async () => {
    const h = setup();
    const issue = await pausedFeature(h);
    const loaded = await loadTask(h.ctx, issue);
    h.tracker.concurrentWriteBeforeNextWriteState(issue);

    await expect(applyApproval(h.ctx, issue, { action: 'approve' }, PROMPT_APPROVAL, loaded)).rejects.toThrow(
      /writeState failed for #\d+/,
    );

    expect((await stateOf(h.tracker, issue)).stages.brainstorming?.approval).toBeUndefined();
  });

  it('approves the phase it is told to, not only the current one', async () => {
    const h = setup();
    const issue = await pausedFeature(h);
    await stageStart(h.ctx, issue, 'planning');

    await expect(applyApproval(h.ctx, issue, { action: 'approve' }, PROMPT_APPROVAL)).rejects.toThrow(
      'stage "planning" has not been published, nothing to approve',
    );
    const state = await applyApproval(h.ctx, issue, { action: 'approve', phase: 'brainstorming' }, PROMPT_APPROVAL);

    expect(state.stages.brainstorming?.approval).toEqual(PROMPT_APPROVAL);
  });

  it('cancels with a reason: the report first, then the state, then the issue', async () => {
    const h = setup();
    const issue = await newTask(h);

    const state = await applyApproval(h.ctx, issue, { action: 'cancel', reason: ' no longer needed ' }, PROMPT_APPROVAL);

    expect(state).toMatchObject({ status: 'done', outcome: 'cancelled', cancelReason: 'no longer needed' });
    expect(state.outcomeApproval).toEqual(PROMPT_APPROVAL);
    expect(visibleComments(h.tracker, issue)).toHaveLength(1);
    expect(visibleComments(h.tracker, issue)[0]?.body).toContain('**Reason:** no longer needed');
    expect(issueOf(h.tracker, issue)).toMatchObject({ open: false, closeReason: 'not_planned' });
  });

  it('refuses a cancel without a reason before posting or writing anything', async () => {
    const h = setup();
    const issue = await newTask(h);
    const writes = h.tracker.writes;

    for (const reason of [undefined, '', '   ']) {
      await expect(applyApproval(h.ctx, issue, { action: 'cancel', reason }, PROMPT_APPROVAL)).rejects.toThrow(
        'cancel needs a reason (--reason <text>)',
      );
    }

    expect(visibleComments(h.tracker, issue)).toHaveLength(0);
    expect(h.tracker.writes).toBe(writes);
  });

  it('refuses an approval that does not fit the task, writing nothing', async () => {
    const h = setup();
    const issue = await newTask(h);
    const writes = h.tracker.writes;

    await expect(applyApproval(h.ctx, issue, { action: 'accept' }, PROMPT_APPROVAL)).rejects.toThrow(
      /does not end on owner acceptance/,
    );

    expect(h.tracker.writes).toBe(writes);
  });
});

describe('argument parsing', () => {
  it('reads issue numbers with or without #', () => {
    expect(parseIssueNumber('12')).toBe(12);
    expect(parseIssueNumber('#12')).toBe(12);
    for (const bad of ['', '0', '-3', '1.5', 'abc', '12abc']) {
      expect(() => parseIssueNumber(bad)).toThrow(/Invalid issue number/);
    }
  });

  it('matches choices ignoring case and treating - as _, and lists the choices otherwise', () => {
    expect(parseChoice('Dry-Run', ['backup', 'dry_run'], 'evidence kind')).toBe('dry_run');
    expect(() => parseChoice('x', ['backup', 'dry_run'], 'evidence kind')).toThrow(
      'Invalid evidence kind "x" (expected one of: backup, dry_run)',
    );
  });

  it('parses the four evidence kinds, ignoring case and treating - as _, and refuses any other', () => {
    for (const kind of ['backup', 'dry_run', 'review', 'security'] as const) {
      expect(parseEvidenceKind(kind)).toBe(kind);
    }
    expect(parseEvidenceKind('Dry-Run')).toBe('dry_run');
    expect(() => parseEvidenceKind('x')).toThrow(
      'Invalid evidence kind "x" (expected one of: backup, dry_run, review, security)',
    );
  });

  it('splits a target list into unique lowercase names', () => {
    expect(parseTargetList(' Web, api ,,web')).toEqual(['web', 'api']);
  });
});

describe('commander wiring', () => {
  function program(h: Harness): Command {
    const root = new Command().exitOverride();
    const make = () => h.ctx;
    registerTaskCommand(root, make);
    registerStageCommand(root, make);
    registerEvidenceCommand(root, make);
    registerReviewCommand(root, make);
    registerApproveCommand(root, make);
    return root;
  }
  const run = (root: Command, ...args: string[]) => root.parseAsync(['node', 'sdlc', ...args]);

  it('drives a task from the command line and prints human text', async () => {
    const h = setup();
    const root = program(h);
    const file = await summaryFile();

    await run(root, 'task', 'new', '--title', 'Add search', '--summary', 'Search box', '--type', 'feature');
    await run(root, 'stage', 'start', '1', 'brainstorming');
    await run(root, 'stage', 'publish', '1', 'brainstorming', '--file', file, '--needs-approval');
    await run(root, 'approve', '1', 'approve', '--unverified');
    await run(root, 'task', 'checkpoint', '1', '--current', 'Planning', '--waiting-on', 'agent', '--status', 'blocked');

    expect(h.out).toEqual([
      'Created #1: https://github.test/issues/1',
      '#1: In progress, Brainstorming, waiting on Agent',
      '#1: Paused, Brainstorming, waiting on Owner',
      '#1: In progress, Brainstorming, waiting on Agent',
      '#1: Blocked, Brainstorming, waiting on Agent',
    ]);
    expect(h.err).toEqual([]);
    expect(process.exitCode).toBe(exitCode);
  });

  describe('approving a plan', () => {
    /** A feature task with its plan published and waiting for the owner. */
    async function planPublished(h: Harness, root: Command): Promise<void> {
      // With `flow` the plan carries its checked block; without it a plan needs none.
      const file = await summaryFile(h.ctx.cfg.flow ? READY_PLAN : 'Plan.');
      await run(root, 'task', 'new', '--title', 'Add search', '--summary', 'Search box', '--type', 'feature');
      await run(root, 'stage', 'start', '1', 'planning');
      await run(root, 'stage', 'publish', '1', 'planning', '--file', file, '--needs-approval');
      h.out.length = 0;
    }

    it('tells the agent to pull the task the approval made Ready, on a flow config', async () => {
      const h = setup(flowCfg);
      const root = program(h);
      await planPublished(h, root);

      await run(root, 'approve', '1', 'approve', '--unverified');

      expect(h.err).toEqual([]);
      expect(h.out).toEqual(['#1: Ready, Planning, waiting on \u2014\n#1 is Ready: pull it with "sdlc task pull 1"']);
    });

    it('tells the agent to publish the plan again, not to pull, when the plan the approval made Ready has no checked block', async () => {
      // Published without `flow`, so with no block; `flow` is configured before the approval.
      const h = setup();
      const root = program(h);
      await planPublished(h, root);
      h.ctx.cfg = flowCfg;

      await run(root, 'approve', '1', 'approve', '--unverified');

      expect(h.err).toEqual([]);
      expect(h.out).toEqual([
        '#1: Ready, Planning, waiting on \u2014\n' +
          '#1\'s plan has no checked Ready block: publish it again with "sdlc stage publish 1 planning --file <f> --needs-approval" and get the owner\'s approval',
      ]);
    });

    it('prints the one line of today without flow', async () => {
      const h = setup();
      const root = program(h);
      await planPublished(h, root);

      await run(root, 'approve', '1', 'approve', '--unverified');

      expect(h.out).toEqual(['#1: In progress, Planning, waiting on Agent']);
    });

    it('prints the plain state as JSON with --json, hint or not', async () => {
      const h = setup(flowCfg);
      const root = program(h);
      await planPublished(h, root);

      await run(root, 'approve', '1', 'approve', '--unverified', '--json');

      expect(JSON.parse(h.out[0] as string)).toMatchObject({ issue: 1, status: 'ready', waitingOn: 'none' });
    });

    it('adds no hint when the approval does not make the task Ready', async () => {
      const h = setup(flowCfg);
      const root = program(h);
      const file = await summaryFile('Design.');
      await run(root, 'task', 'new', '--title', 'Add search', '--summary', 'Search box', '--type', 'feature');
      await run(root, 'stage', 'start', '1', 'brainstorming');
      await run(root, 'stage', 'publish', '1', 'brainstorming', '--file', file, '--needs-approval');
      h.out.length = 0;

      await run(root, 'approve', '1', 'approve', '--unverified');

      expect(h.out).toEqual(['#1: In progress, Brainstorming, waiting on Agent']);
    });
  });

  it('runs the evidence, review and set-type commands', async () => {
    const h = setup();
    const root = program(h);
    await run(root, 'task', 'new', '--title', 'T', '--summary', 'S', '--type', 'production-data');
    await run(root, 'evidence', 'add', '1', '--kind', 'dry-run', '--ref', 'run-1');
    await run(root, 'evidence', 'add', '1', '--kind', 'backup', '--ref', 'snap-1');
    linkPr(h.tracker, 1, 50, 'Related to #1');
    await run(root, 'review', 'handoff', '1', '--pr', '50', '--targets', 'Web');
    await run(root, 'task', 'set-type', '1', 'artifact');

    // Confirmation to merge-or-acceptance weakens how the task ends: observe mode warns.
    expect(h.err).toEqual([expect.stringMatching(/weakens how it ends; recorded without owner approval/)]);
    expect(await stateOf(h.tracker, 1)).toMatchObject({ type: 'artifact', status: 'in_review', targets: ['web'] });
  });

  it('adopts an existing issue with task new --issue, without --title or --summary', async () => {
    const h = setup();
    h.tracker.issues.push({ number: 4, title: 'Old issue', body: '', labels: [], open: true, onBoard: false });
    const root = program(h);
    await run(root, 'task', 'new', '--issue', '4', '--type', 'tooling');
    expect(h.err).toEqual([]);
    expect(h.out).toEqual(['Tracking #4: https://github.test/issues/4']);
    expect((await stateOf(h.tracker, 4)).summary).toBe('Old issue');
  });

  it('files a task in the backlog with task new --backlog and says so', async () => {
    const h = setup(flowCfg);
    const root = program(h);
    await run(root, 'task', 'new', '--type', 'feature', '--title', 'T', '--summary', 'S', '--backlog');
    expect(h.err).toEqual([]);
    expect(h.out).toEqual(['Created #1 in Backlog: https://github.test/issues/1']);
    expect(await stateOf(h.tracker, 1)).toMatchObject({ status: 'backlog', waitingOn: 'none' });
  });

  it('files an adopted issue in the backlog with task new --issue --backlog', async () => {
    const h = setup(flowCfg);
    h.tracker.issues.push({ number: 4, title: 'Old issue', body: '', labels: [], open: true, onBoard: false });
    const root = program(h);
    await run(root, 'task', 'new', '--issue', '4', '--type', 'tooling', '--backlog');
    expect(h.err).toEqual([]);
    expect(h.out).toEqual(['Tracking #4 in Backlog: https://github.test/issues/4']);
    expect(issueOf(h.tracker, 4).labels).toEqual(['sdlc:task', 'type:tooling', 'sdlc:backlog']);
  });

  it('prints the plain JSON with --backlog --json', async () => {
    const h = setup(flowCfg);
    const root = program(h);
    await run(root, 'task', 'new', '--type', 'feature', '--title', 'T', '--summary', 'S', '--backlog', '--json');
    expect(JSON.parse(h.out[0] as string)).toEqual({ issue: 1, url: 'https://github.test/issues/1' });
  });

  it('refuses --backlog without a flow block, telling what to add, and exits 1', async () => {
    const h = setup();
    const root = program(h);
    await run(root, 'task', 'new', '--type', 'feature', '--title', 'T', '--summary', 'S', '--backlog');
    expect(h.out).toEqual([]);
    expect(h.err).toEqual(['--backlog needs a "flow" block in sdlc.config.yaml; add it and run "sdlc board ensure"']);
    expect(process.exitCode).toBe(1);
    expect(h.tracker.issues).toHaveLength(0);
  });

  it('still needs --title and --summary for a new issue', async () => {
    const h = setup();
    const root = program(h);
    await run(root, 'task', 'new', '--type', 'tooling', '--summary', 'S');
    expect(h.err).toEqual(['A new task needs --title (or --issue to adopt an existing issue)']);
  });

  it('passes --comment-url to set-type', async () => {
    const h = setup(enforceCfg);
    const root = program(h);
    await run(root, 'task', 'new', '--title', 'T', '--summary', 'S', '--type', 'feature');
    const url = ownerComment(h.tracker, 1, AFTER, { body: APPROVE_TOOLING });
    await run(root, 'task', 'set-type', '1', 'tooling', '--comment-url', url);
    expect(h.err).toEqual([]);
    expect((await stateOf(h.tracker, 1)).type).toBe('tooling');
  });

  it('prints JSON with --json', async () => {
    const h = setup();
    const root = program(h);
    await run(root, 'task', 'new', '--title', 'T', '--summary', 'S', '--type', 'tooling', '--json');
    await run(root, 'task', 'checkpoint', '1', '--current', 'x', '--json');

    expect(JSON.parse(h.out[0] as string)).toEqual({ issue: 1, url: 'https://github.test/issues/1' });
    expect(JSON.parse(h.out[1] as string)).toMatchObject({ issue: 1, status: 'in_progress', currentStep: 'x' });
  });

  it('prints a failure to err and exits 1 instead of rejecting', async () => {
    const h = setup();
    const root = program(h);
    await run(root, 'task', 'checkpoint', '99', '--current', 'x');

    expect(h.out).toEqual([]);
    expect(h.err).toHaveLength(1);
    expect(h.err[0]).toMatch(/getTask failed for #99/);
    expect(process.exitCode).toBe(1);
  });

  it('prints a failure as {"error"} on out with --json and exits 1', async () => {
    const h = setup();
    const root = program(h);
    await run(root, 'approve', '1', 'cancel', '--unverified', '--json');

    expect(h.err).toEqual([]);
    expect(JSON.parse(h.out[0] as string)).toEqual({ error: expect.stringMatching(/getTask failed for #1/) });
    expect(process.exitCode).toBe(1);
  });

  it('reports invalid arguments the same way', async () => {
    const h = setup();
    const root = program(h);
    await run(root, 'stage', 'start', 'one', 'planning');
    await run(root, 'stage', 'start', '1', 'dreaming');
    await run(root, 'approve', '1', 'bless', '--unverified');

    expect(h.err).toEqual([
      expect.stringContaining('Invalid issue number "one"'),
      expect.stringContaining('Invalid phase "dreaming" (expected one of: intake, debugging'),
      expect.stringContaining('Invalid action "bless" (expected one of: approve, accept, ran, cancel)'),
    ]);
  });

  it('falls back to stdout and stderr when the context cannot be built', async () => {
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const root = new Command().exitOverride();
    registerTaskCommand(root, () => {
      throw new Error('sdlc.config.yaml not found');
    });

    await run(root, 'task', 'reopen', '1');
    expect(stderr).toHaveBeenCalledWith('sdlc.config.yaml not found\n');
    await run(root, 'task', 'reopen', '1', '--json');
    expect(stdout).toHaveBeenCalledWith(JSON.stringify({ error: 'sdlc.config.yaml not found' }, null, 2) + '\n');
    expect(process.exitCode).toBe(1);
  });
});
