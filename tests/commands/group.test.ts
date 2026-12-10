import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type CommandContext } from '../../src/commands/context.js';
import {
  groupAdd,
  groupNew,
  groupRemove,
  GROUPS_NEED_FLOW,
  registerGroupCommand,
  requireGroups,
} from '../../src/commands/group.js';
import { taskNew } from '../../src/commands/task.js';
import { loadConfig, typeRegistry, type Config } from '../../src/config/schema.js';
import { newTask } from '../../src/core/stateMachine.js';
import type { TaskState } from '../../src/core/types.js';
import { GROUP_LABEL } from '../../src/tracker/types.js';
import { FakeTracker } from '../support/fakeTracker.js';

const cfg = loadConfig(join(dirname(fileURLToPath(import.meta.url)), '../fixtures/config/valid.yaml'));
/** The opt-in Kanban flow: feature groups need the block. */
const flowCfg: Config = { ...cfg, flow: { wip: {}, ready: { maxTouch: 20 } } };

let exitCode: typeof process.exitCode;
beforeEach(() => {
  exitCode = process.exitCode;
});
afterEach(() => {
  process.exitCode = exitCode;
});

function setup(config: Config = flowCfg) {
  const tracker = new FakeTracker();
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

const issueOf = (tracker: FakeTracker, number: number) => tracker.issues.find(i => i.number === number)!;

/** A group made through the command, and a tracked task to put in it. */
async function groupAndTask(h: Harness): Promise<{ group: number; issue: number }> {
  const { number: group } = await groupNew(h.ctx, { title: 'Search overhaul', summary: 'All search work' });
  const { issue } = await taskNew(h.ctx, { title: 'Add search', summary: 'Search box', type: 'feature' });
  return { group, issue };
}

/** A done (or cancelled) task, seeded directly. */
function seedEnded(h: Harness, issue: number, outcome: 'completed' | 'cancelled'): void {
  const type = typeRegistry(h.ctx.cfg).get('feature')!;
  const state: TaskState = {
    ...newTask({ issue, type, summary: 'Old work', now: '2026-05-01T00:00:00.000Z' }),
    status: 'done',
    waitingOn: 'none',
    outcome,
  };
  h.tracker.seedTask(state, { open: false });
}

describe('requireGroups', () => {
  it('passes with a flow block', () => {
    expect(() => requireGroups(flowCfg)).not.toThrow();
  });

  it('refuses without one, with the message of the Global Constraints', () => {
    expect(() => requireGroups(cfg)).toThrow('groups need a flow block in sdlc.config.yaml');
    expect(GROUPS_NEED_FLOW).toBe('groups need a flow block in sdlc.config.yaml');
  });
});

describe('without a flow block', () => {
  it('every group command refuses and writes nothing', async () => {
    const h = setup(cfg);
    const message = 'groups need a flow block in sdlc.config.yaml';

    await expect(groupNew(h.ctx, { title: 'G', summary: 'S' })).rejects.toThrow(message);
    await expect(groupAdd(h.ctx, { group: 7, issue: 12 })).rejects.toThrow(message);
    await expect(groupRemove(h.ctx, { group: 7, issue: 12 })).rejects.toThrow(message);

    expect(h.tracker.issues).toEqual([]);
    expect(h.tracker.parents.size).toBe(0);
    expect(h.tracker.writes).toBe(0);
  });

  it('the message comes before the arguments are checked', async () => {
    const h = setup(cfg);
    await expect(groupNew(h.ctx, { title: '', summary: '' })).rejects.toThrow(GROUPS_NEED_FLOW);
  });
});

describe('groupNew', () => {
  it('creates one issue labelled sdlc:group, with the summary and the members line, on the board', async () => {
    const h = setup();
    const created = await groupNew(h.ctx, { title: 'Search overhaul', summary: 'All search work' });

    expect(created).toEqual({ number: 1, url: 'https://github.test/issues/1' });
    expect(h.tracker.issues).toHaveLength(1);
    expect(issueOf(h.tracker, 1)).toMatchObject({
      title: 'Search overhaul',
      body: "All search work\n\nFeature group: members are this issue's sub-issues.",
      labels: [GROUP_LABEL],
      open: true,
      onBoard: true,
    });
    expect(GROUP_LABEL).toBe('sdlc:group');
  });

  it('is not a tracked task: it has no state comment and no sdlc:task label', async () => {
    const h = setup();
    await groupNew(h.ctx, { title: 'Search overhaul', summary: 'All search work' });

    expect(h.tracker.comments).toEqual([]);
    expect(issueOf(h.tracker, 1).labels).not.toContain('sdlc:task');
    expect(await h.tracker.listGroups()).toEqual([
      { number: 1, title: 'Search overhaul', url: 'https://github.test/issues/1', open: true },
    ]);
  });

  it('trims the title and the summary and refuses a blank one before creating anything', async () => {
    const h = setup();
    await expect(groupNew(h.ctx, { title: '  ', summary: 'S' })).rejects.toThrow('A group needs a title');
    await expect(groupNew(h.ctx, { title: 'G', summary: ' ' })).rejects.toThrow('A group needs a summary');
    expect(h.tracker.issues).toEqual([]);

    await groupNew(h.ctx, { title: '  Search  ', summary: '  Everything  ' });
    expect(issueOf(h.tracker, 1)).toMatchObject({
      title: 'Search',
      body: "Everything\n\nFeature group: members are this issue's sub-issues.",
    });
  });

  it('names the failed step when the issue cannot be created', async () => {
    const h = setup();
    h.tracker.failNext('createIssue');
    await expect(groupNew(h.ctx, { title: 'G', summary: 'S' })).rejects.toThrow(/createIssue failed: /);
    expect(h.tracker.issues).toEqual([]);
  });

  it('says the group exists but is not on the board when adding it fails', async () => {
    const h = setup();
    h.tracker.failNext('addToBoard');
    await expect(groupNew(h.ctx, { title: 'G', summary: 'S' })).rejects.toThrow(/addToBoard failed for #1: .*issue #1 was created but is not on the board/);
    expect(issueOf(h.tracker, 1).labels).toEqual([GROUP_LABEL]);
  });
});

describe('groupAdd', () => {
  it('makes the task a sub-issue of the group', async () => {
    const h = setup();
    const { group, issue } = await groupAndTask(h);

    await groupAdd(h.ctx, { group, issue });

    expect(await h.tracker.listSubIssues(group)).toEqual([issue]);
    expect(await h.tracker.getParent(issue)).toBe(group);
  });

  it('does nothing when the task is already in this group', async () => {
    const h = setup();
    const { group, issue } = await groupAndTask(h);
    await groupAdd(h.ctx, { group, issue });
    await groupAdd(h.ctx, { group, issue });
    expect(await h.tracker.listSubIssues(group)).toEqual([issue]);
  });

  it('refuses an issue that is not a feature group', async () => {
    const h = setup();
    const { issue } = await groupAndTask(h); // issue 2 is a task, not a group

    await expect(groupAdd(h.ctx, { group: issue, issue })).rejects.toThrow(`#${issue} is not a feature group`);
    expect(h.tracker.parents.size).toBe(0);
  });

  it('refuses a group that does not exist the same way', async () => {
    const h = setup();
    const { issue } = await groupAndTask(h);
    await expect(groupAdd(h.ctx, { group: 99, issue })).rejects.toThrow('#99 is not a feature group');
    expect(h.tracker.parents.size).toBe(0);
  });

  it('refuses a closed group, and links nothing', async () => {
    const h = setup();
    const { group, issue } = await groupAndTask(h);
    await h.tracker.setIssueOpen(group, false, 'completed');

    await expect(groupAdd(h.ctx, { group, issue })).rejects.toThrow(`feature group #${group} is closed`);
    expect(h.tracker.parents.size).toBe(0);
  });

  it('refuses an issue that is not a tracked task', async () => {
    const h = setup();
    const { group } = await groupAndTask(h);
    h.tracker.issues.push({ number: 30, title: 'Hand-made', body: '', labels: ['bug'], open: true, onBoard: false });

    await expect(groupAdd(h.ctx, { group, issue: 30 })).rejects.toThrow('#30 is not a tracked task');
    expect(h.tracker.parents.size).toBe(0);
  });

  it('refuses a done task', async () => {
    const h = setup();
    const { group } = await groupAndTask(h);
    seedEnded(h, 40, 'completed');

    await expect(groupAdd(h.ctx, { group, issue: 40 })).rejects.toThrow('#40 is done');
    expect(h.tracker.parents.size).toBe(0);
  });

  it('refuses a cancelled task', async () => {
    const h = setup();
    const { group } = await groupAndTask(h);
    seedEnded(h, 41, 'cancelled');

    await expect(groupAdd(h.ctx, { group, issue: 41 })).rejects.toThrow('#41 is cancelled');
    expect(h.tracker.parents.size).toBe(0);
  });

  it('refuses a task that already belongs to another group, and says which', async () => {
    const h = setup();
    const { group, issue } = await groupAndTask(h);
    const other = (await groupNew(h.ctx, { title: 'Other', summary: 'Other work' })).number;
    await groupAdd(h.ctx, { group: other, issue });

    await expect(groupAdd(h.ctx, { group, issue })).rejects.toThrow(
      new RegExp(`addSubIssue failed for #${issue}: #${issue} already belongs to group #${other}`),
    );
    expect(await h.tracker.getParent(issue)).toBe(other);
  });

  it('accepts a task that is waiting in Backlog', async () => {
    const h = setup();
    const { number: group } = await groupNew(h.ctx, { title: 'G', summary: 'S' });
    const { issue } = await taskNew(h.ctx, { title: 'T', summary: 'S', type: 'feature', backlog: true });

    await groupAdd(h.ctx, { group, issue });
    expect(await h.tracker.getParent(issue)).toBe(group);
  });
});

describe('groupRemove', () => {
  it('unlinks a member', async () => {
    const h = setup();
    const { group, issue } = await groupAndTask(h);
    await groupAdd(h.ctx, { group, issue });

    await groupRemove(h.ctx, { group, issue });

    expect(await h.tracker.listSubIssues(group)).toEqual([]);
    expect(await h.tracker.getParent(issue)).toBeUndefined();
  });

  it('does nothing for an issue that is not a member', async () => {
    const h = setup();
    const { group, issue } = await groupAndTask(h);
    await expect(groupRemove(h.ctx, { group, issue })).resolves.toBeUndefined();
    expect(h.tracker.parents.size).toBe(0);
  });

  it('works on a closed group, so a stale member can be dropped', async () => {
    const h = setup();
    const { group, issue } = await groupAndTask(h);
    await groupAdd(h.ctx, { group, issue });
    await h.tracker.setIssueOpen(group, false, 'completed');

    await groupRemove(h.ctx, { group, issue });
    expect(await h.tracker.getParent(issue)).toBeUndefined();
  });

  it('refuses an issue that is not a feature group, leaving the other parent link alone', async () => {
    const h = setup();
    const { issue } = await groupAndTask(h);
    h.tracker.issues.push({ number: 50, title: 'Epic', body: '', labels: [], open: true, onBoard: false });
    h.tracker.parents.set(issue, 50);

    await expect(groupRemove(h.ctx, { group: 50, issue })).rejects.toThrow('#50 is not a feature group');
    expect(h.tracker.parents.get(issue)).toBe(50);
  });
});

describe('commander wiring', () => {
  function program(h: Harness): Command {
    const root = new Command().exitOverride();
    registerGroupCommand(root, () => h.ctx);
    return root;
  }
  const run = (root: Command, ...args: string[]) => root.parseAsync(['node', 'sdlc', ...args]);

  it('drives a group from the command line and prints human text', async () => {
    const h = setup();
    const root = program(h);
    const { issue } = await taskNew(h.ctx, { title: 'Add search', summary: 'Search box', type: 'feature' });

    await run(root, 'group', 'new', '--title', 'Search overhaul', '--summary', 'All search work');
    await run(root, 'group', 'add', '2', String(issue));
    await run(root, 'group', 'remove', '2', String(issue));

    expect(h.out).toEqual([
      'Created group #2: https://github.test/issues/2',
      `#${issue} is now in group #2`,
      `#${issue} is no longer in group #2`,
    ]);
    expect(h.err).toEqual([]);
    expect(process.exitCode).toBe(exitCode);
  });

  it('prints JSON with --json', async () => {
    const h = setup();
    const root = program(h);
    const { issue } = await taskNew(h.ctx, { title: 'Add search', summary: 'Search box', type: 'feature' });

    await run(root, 'group', 'new', '--title', 'Search overhaul', '--summary', 'All search work', '--json');
    await run(root, 'group', 'add', '2', String(issue), '--json');
    await run(root, 'group', 'remove', '2', String(issue), '--json');

    expect(h.out.map(text => JSON.parse(text as string))).toEqual([
      { number: 2, url: 'https://github.test/issues/2' },
      { group: 2, issue },
      { group: 2, issue },
    ]);
  });

  it('accepts # in front of an issue number and rejects what is not a number, setting exit code 1', async () => {
    const h = setup();
    const root = program(h);
    const { group, issue } = await groupAndTask(h);

    await run(root, 'group', 'add', `#${group}`, `#${issue}`);
    expect(await h.tracker.getParent(issue)).toBe(group);

    await run(root, 'group', 'add', 'abc', String(issue));
    expect(h.err).toEqual(['Invalid group number "abc" (expected a positive integer such as 12)']);
    expect(process.exitCode).toBe(1);
  });

  it('prints the refusal without a flow block and sets exit code 1', async () => {
    const h = setup(cfg);
    const root = program(h);

    await run(root, 'group', 'new', '--title', 'G', '--summary', 'S');
    expect(h.err).toEqual(['groups need a flow block in sdlc.config.yaml']);
    expect(process.exitCode).toBe(1);

    await run(root, 'group', 'add', '2', '3', '--json');
    expect(JSON.parse(h.out.at(-1) as string)).toEqual({ error: 'groups need a flow block in sdlc.config.yaml' });
    expect(h.tracker.writes).toBe(0);
  });

  it('refuses a group new without a title or a summary through the same error path', async () => {
    const h = setup();
    const root = program(h);
    await run(root, 'group', 'new', '--summary', 'S');
    await run(root, 'group', 'new', '--title', 'T');
    expect(h.err).toEqual(['A group needs a title', 'A group needs a summary']);
    expect(h.tracker.issues).toEqual([]);
  });
});
