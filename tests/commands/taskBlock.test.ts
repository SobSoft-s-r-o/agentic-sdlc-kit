import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildProgram } from '../../src/cli.js';
import { commit, type CommandContext } from '../../src/commands/context.js';
import { agentMerge } from '../../src/commands/merge.js';
import { taskBlock } from '../../src/commands/task.js';
import { loadConfig, typeRegistry, type Config } from '../../src/config/schema.js';
import { applyEvent, newTask } from '../../src/core/stateMachine.js';
import type { Status, TaskState } from '../../src/core/types.js';
import { isQueueableCommandPath } from '../../src/outbox/outbox.js';
import { AGENT_MAIN_YAML } from '../support/agentMergeMain.js';
import { FakeTracker } from '../support/fakeTracker.js';
import { READY } from '../support/ready.js';

const NOW = '2026-06-01T00:00:00.000Z';
const APPROVED = '2026-05-01T00:00:00.000Z';
const H = 'c'.repeat(40);
const base = loadConfig(join(dirname(fileURLToPath(import.meta.url)), '../fixtures/config/valid.yaml'));
const agentCfg: Config = {
  ...base,
  mode: 'enforce',
  mergePolicy: 'agent_when_green',
  merge: { riskPaths: ['infra/**'], securityPaths: [] },
};
const feature = typeRegistry(base).get('feature')!;

/** Feature #7, pulled past an approved plan with the `READY` block, with a passed gate run and a review at `H`. */
function pulledTask(overrides: Partial<TaskState> = {}): TaskState {
  return {
    ...newTask({ issue: 7, type: feature, summary: 'Search', now: APPROVED }),
    phase: 'implementation',
    pulledAt: APPROVED,
    stages: {
      planning: {
        revision: 1,
        publishedAt: APPROVED,
        approval: { source: 'comment', ref: 'https://x/c', by: 'shop-owner', at: APPROVED },
        ready: READY,
      },
    },
    gates: [
      { gate: 'task', head: H, base: 'b'.repeat(40), mode: 'full', scopes: [], levels: [], passed: true, at: APPROVED },
    ],
    evidence: [{ kind: 'review', ref: 'https://x/review', at: APPROVED, head: H }],
    ...overrides,
  };
}

/** The main checkouts `setup` made; removed after each test. */
const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(state: TaskState = pulledTask()) {
  const tracker = new FakeTracker();
  tracker.owners = [...agentCfg.owners];
  tracker.seedTask(state);
  tracker.prs.push({
    number: 12,
    issue: 7,
    url: 'https://github.test/pull/12',
    merged: false,
    baseRef: 'main',
    body: 'Related to #7\nScope: final\nTargets: web',
    headSha: H,
  });
  tracker.prFiles.set(12, ['src/search.ts']);
  tracker.defaultBranchFiles.set('sdlc.config.yaml', AGENT_MAIN_YAML);
  const out: unknown[] = [];
  const err: string[] = [];
  let tick = 0;
  const repoRoot = mkdtempSync(join(tmpdir(), 'sdlc-block-'));
  tempDirs.push(repoRoot);
  const ctx: CommandContext = {
    tracker,
    cfg: agentCfg,
    now: () => new Date(Date.UTC(2026, 5, 1, 0, 0, ++tick)).toISOString(),
    out: data => out.push(data),
    err: text => err.push(text),
    // An empty main checkout: no gap waits in the local log for `sdlc merge`.
    repoRoot,
  };
  const state7 = async () => (await tracker.getTask(7)).state;
  /** The newest comment on the issue that is not the hidden state comment. */
  const newestComment = async () => (await tracker.listComments(7)).filter(c => !c.body.includes('sdlc:state')).at(-1);
  return { tracker, ctx, out, err, state: state7, newestComment };
}

/** The error `run` rejects with; fails the test when it resolves. */
const refusal = (run: Promise<unknown>): Promise<Error> =>
  run.then(
    () => {
      throw new Error('expected a refusal');
    },
    (error: unknown) => error as Error,
  );

const QUESTION = 'Should search match on the product description as well as the name?';

describe('taskBlock', () => {
  it('blocks an in-progress task on the owner and posts the question first', async () => {
    const h = setup();

    const result = await taskBlock(h.ctx, 7, { question: QUESTION });

    expect(result).toMatchObject({ status: 'blocked', waitingOn: 'owner' });
    expect(await h.state()).toEqual(result);
    const comment = await h.newestComment();
    expect(comment?.body).toBe(
      ['### Blocked: a question for the owner', '', QUESTION, '', "The task waits on you. Answer here or in the agent's session."].join('\n'),
    );
  });

  it('trims the question', async () => {
    const h = setup();

    await taskBlock(h.ctx, 7, { question: `  ${QUESTION}\n` });

    expect((await h.newestComment())?.body).toContain(`\n\n${QUESTION}\n\n`);
  });

  it('blocks a task that is in review', async () => {
    const h = setup(applyEvent(pulledTask(), { kind: 'review_handoff', pr: 12, scope: 'final', targets: ['web'] }, feature, APPROVED));
    expect((await h.state()).status).toBe('in_review');

    const result = await taskBlock(h.ctx, 7, { question: QUESTION });

    expect(result).toMatchObject({ status: 'blocked', waitingOn: 'owner', phase: 'review' });
  });

  it.each([
    ['backlog', 'Backlog'],
    ['ready', 'Ready'],
    ['awaiting_deployment', 'Awaiting deployment'],
    ['done', 'Done'],
  ] as [Status, string][])('refuses a task that is %s and writes nothing', async (status, label) => {
    const h = setup(pulledTask({ status }));

    const error = await refusal(taskBlock(h.ctx, 7, { question: QUESTION }));

    expect(error.message).toBe(`#7 is ${label}: task block is for a task that is being worked on`);
    expect(h.tracker.writes).toBe(0);
    expect(await h.newestComment()).toBeUndefined();
  });

  it.each(['', '   ', '\n\t'])('refuses the question %j before reading anything', async question => {
    const h = setup();
    h.tracker.failNext('getTask');

    const error = await refusal(taskBlock(h.ctx, 7, { question }));

    expect(error.message).toBe('task block needs a question for the owner');
    expect(h.tracker.writes).toBe(0);
  });

  it('posts nothing and changes nothing when the comment cannot be posted', async () => {
    const h = setup();
    h.tracker.failNext('postComment');

    await expect(taskBlock(h.ctx, 7, { question: QUESTION })).rejects.toThrow('postComment failed for #7');

    expect((await h.state()).status).toBe('in_progress');
  });

  it('says the question is posted when the state write fails after it', async () => {
    const h = setup();
    h.tracker.failNext('writeState');

    await expect(taskBlock(h.ctx, 7, { question: QUESTION })).rejects.toThrow(
      'the question is posted; run "sdlc task checkpoint 7 --status blocked --waiting-on owner"',
    );

    expect((await h.state()).status).toBe('in_progress');
    expect(await h.newestComment()).toBeDefined();
  });

  it('is left by the next phase start', async () => {
    const h = setup();
    await taskBlock(h.ctx, 7, { question: QUESTION });

    const resumed = await commit(h.ctx, 7, { kind: 'phase_started', phase: 'verification' });

    expect(resumed).toMatchObject({ status: 'in_progress', waitingOn: 'agent', phase: 'verification' });
  });

  it('does not stop sdlc merge from handing a blocked task over', async () => {
    const h = setup();
    await taskBlock(h.ctx, 7, { question: QUESTION });
    expect((await h.state()).status).toBe('blocked');

    const result = await agentMerge(h.ctx, 7, { pr: 12 });

    expect(result.outcome).toBe('auto_merge');
    const saved = await h.state();
    expect(saved.status).toBe('in_review');
    expect(saved.prs[0]).toMatchObject({ number: 12, scope: 'final', autoMergeHead: H });
  });
});

describe('sdlc task block', () => {
  let exitCode: typeof process.exitCode;
  beforeEach(() => {
    exitCode = process.exitCode;
  });
  afterEach(() => {
    process.exitCode = exitCode;
  });

  const taskCommand = () => buildProgram({ makeContext: () => setup().ctx }).commands.find(c => c.name() === 'task')!;

  it('is a task subcommand with a required --question and --json, and is never queued', () => {
    const block = taskCommand().commands.find(c => c.name() === 'block');

    expect(block).toBeDefined();
    expect(block!.options.map(o => o.long)).toEqual(expect.arrayContaining(['--question', '--json']));
    expect(block!.options.find(o => o.long === '--question')?.mandatory).toBe(true);
    expect(isQueueableCommandPath('task block')).toBe(false);
  });

  it('blocks the task and prints the state line', async () => {
    const h = setup();

    await buildProgram({ makeContext: () => h.ctx }).parseAsync(['task', 'block', '7', '--question', QUESTION], { from: 'user' });

    expect(h.out).toEqual(['#7: Blocked, Implementation, waiting on Owner']);
    expect(process.exitCode).toBe(exitCode);
    expect((await h.state()).status).toBe('blocked');
  });

  it('exits 1 on a refusal', async () => {
    const h = setup(pulledTask({ status: 'done' }));

    await buildProgram({ makeContext: () => h.ctx }).parseAsync(['task', 'block', '7', '--question', QUESTION], { from: 'user' });

    expect(process.exitCode).toBe(1);
    expect(h.err.join('\n')).toContain('#7 is Done: task block is for a task that is being worked on');
  });
});
