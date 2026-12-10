import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type CommandContext } from '../../src/commands/context.js';
import { groupNew } from '../../src/commands/group.js';
import { registerTaskCommand, taskNew } from '../../src/commands/task.js';
import { loadConfig, type Config } from '../../src/config/schema.js';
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

const handMade = (h: Harness, number: number): void =>
  void h.tracker.issues.push({
    number,
    title: 'Hand-made issue',
    body: 'Written by a person',
    labels: ['bug'],
    open: true,
    onBoard: false,
  });

/** A feature group, issue #1. */
const newGroup = async (h: Harness): Promise<number> =>
  (await groupNew(h.ctx, { title: 'Search overhaul', summary: 'All search work' })).number;

describe('taskNew with a group (--group)', () => {
  it('creates the task and makes it a sub-issue of the group', async () => {
    const h = setup();
    const group = await newGroup(h);

    const { issue, url } = await taskNew(h.ctx, { title: 'Add search', summary: 'Search box', type: 'feature', group });

    expect(url).toBe(`https://github.test/issues/${issue}`);
    expect(await h.tracker.getParent(issue)).toBe(group);
    expect(await h.tracker.listSubIssues(group)).toEqual([issue]);
    expect(h.tracker.issues.find(i => i.number === issue)).toMatchObject({
      labels: ['sdlc:task', 'type:feature'],
      onBoard: true,
    });
    expect((await h.tracker.getTask(issue)).state).toMatchObject({ status: 'in_progress', phase: 'intake' });
  });

  it('links a task filed to the backlog, which stays in Backlog', async () => {
    const h = setup();
    const group = await newGroup(h);

    const { issue } = await taskNew(h.ctx, { title: 'Add search', summary: 'S', type: 'feature', backlog: true, group });

    expect(await h.tracker.getParent(issue)).toBe(group);
    expect((await h.tracker.getTask(issue)).state.status).toBe('backlog');
  });

  it('links an adopted issue (--issue)', async () => {
    const h = setup();
    const group = await newGroup(h);
    handMade(h, 7);

    const { issue } = await taskNew(h.ctx, { issue: 7, type: 'bugfix', group });

    expect(issue).toBe(7);
    expect(await h.tracker.getParent(7)).toBe(group);
    expect((await h.tracker.getTask(7)).state.type).toBe('bugfix');
  });

  it('without a group links nothing and asks the tracker nothing about groups', async () => {
    const h = setup();
    await newGroup(h);
    const { issue } = await taskNew(h.ctx, { title: 'Add search', summary: 'S', type: 'feature' });
    expect(await h.tracker.getParent(issue)).toBeUndefined();
    expect(h.tracker.parents.size).toBe(0);
  });

  it('is refused without a flow block, creating nothing, for a new issue and for an adopted one', async () => {
    const h = setup(cfg);
    handMade(h, 7);
    const message = 'groups need a flow block in sdlc.config.yaml';

    await expect(taskNew(h.ctx, { title: 'T', summary: 'S', type: 'feature', group: 3 })).rejects.toThrow(message);
    await expect(taskNew(h.ctx, { issue: 7, type: 'feature', group: 3 })).rejects.toThrow(message);

    expect(h.tracker.issues).toHaveLength(1);
    expect(h.tracker.issues[0]?.labels).toEqual(['bug']);
    expect(h.tracker.writes).toBe(0);
  });

  it('is refused before anything else is checked: the message comes first', async () => {
    const h = setup(cfg);
    await expect(taskNew(h.ctx, { title: '', summary: '', type: 'nope', group: 3 })).rejects.toThrow(
      'groups need a flow block in sdlc.config.yaml',
    );
  });

  describe('when the group is not usable', () => {
    it('refuses an issue that is not a feature group before creating anything', async () => {
      const h = setup();
      handMade(h, 9);

      await expect(taskNew(h.ctx, { title: 'T', summary: 'S', type: 'feature', group: 9 })).rejects.toThrow(
        '#9 is not a feature group',
      );

      expect(h.tracker.issues).toHaveLength(1);
      expect(h.tracker.writes).toBe(0);
      expect(h.tracker.parents.size).toBe(0);
    });

    it('refuses a number that is no issue at all before creating anything', async () => {
      const h = setup();

      await expect(taskNew(h.ctx, { title: 'T', summary: 'S', type: 'feature', group: 99 })).rejects.toThrow(
        '#99 is not a feature group',
      );

      expect(h.tracker.issues).toEqual([]);
      expect(h.tracker.writes).toBe(0);
    });

    it('refuses a closed group before creating anything', async () => {
      const h = setup();
      const group = await newGroup(h);
      await h.tracker.setIssueOpen(group, false, 'completed');
      const writes = h.tracker.writes;

      await expect(taskNew(h.ctx, { title: 'T', summary: 'S', type: 'feature', group })).rejects.toThrow(
        'feature group #1 is closed',
      );

      expect(h.tracker.issues).toHaveLength(1);
      expect(h.tracker.writes).toBe(writes);
    });

    it('leaves an issue it was to adopt untouched: no labels, no state, not on the board', async () => {
      const h = setup();
      handMade(h, 7);
      const writes = h.tracker.writes;

      await expect(taskNew(h.ctx, { issue: 7, type: 'bugfix', group: 99 })).rejects.toThrow('#99 is not a feature group');

      expect(h.tracker.issues[0]).toMatchObject({ number: 7, labels: ['bug'], onBoard: false });
      expect(h.tracker.comments).toEqual([]);
      expect(h.tracker.writes).toBe(writes);
    });

    it('creates nothing when the groups cannot be read, and says which call failed', async () => {
      const h = setup();
      const group = await newGroup(h);
      h.tracker.failNext('listGroups');

      await expect(taskNew(h.ctx, { title: 'T', summary: 'S', type: 'feature', group })).rejects.toThrow(/listGroups failed/);

      expect(h.tracker.issues).toHaveLength(1);
      await expect(taskNew(h.ctx, { title: 'T', summary: 'S', type: 'feature', group })).resolves.toMatchObject({ issue: 2 });
    });

    it('checks the group before the rest of the input', async () => {
      const h = setup();
      await expect(taskNew(h.ctx, { title: '', summary: '', type: 'nope', group: 99 })).rejects.toThrow('#99 is not a feature group');
    });
  });

  describe('when the link fails', () => {
    it('leaves the task created and tracked, and says how to link it', async () => {
      const h = setup();
      const group = await newGroup(h);
      h.tracker.failNext('addSubIssue');

      const result = taskNew(h.ctx, { title: 'Add search', summary: 'Search box', type: 'feature', group });
      await expect(result).rejects.toThrow(`run "sdlc group add ${group} 2"`);
      await expect(taskNew(h.ctx, { title: 'Next', summary: 'S', type: 'feature', group })).resolves.toMatchObject({ issue: 3 });

      expect((await h.tracker.getTask(2)).state).toMatchObject({ type: 'feature', status: 'in_progress' });
      expect(h.tracker.issues.find(i => i.number === 2)).toMatchObject({ open: true, onBoard: true });
      expect(await h.tracker.getParent(2)).toBeUndefined();
      expect(await h.tracker.getParent(3)).toBe(group);
    });

    it('names the task and the cause in the message', async () => {
      const h = setup();
      const group = await newGroup(h);
      h.tracker.failNext('addSubIssue');

      await expect(
        taskNew(h.ctx, { title: 'Add search', summary: 'S', type: 'feature', group }),
      ).rejects.toThrow(/#2 is tracked but is not in group #1: .*addSubIssue.*injected by failNext.*run "sdlc group add 1 2"/);
    });

    it('does so when the group is closed after it was checked, naming the group', async () => {
      const h = setup();
      const group = await newGroup(h);
      const listGroups = h.tracker.listGroups.bind(h.tracker);
      let reads = 0;
      h.tracker.listGroups = async () => {
        const groups = await listGroups();
        // The pre-check sees an open group; the link then finds it closed.
        return ++reads === 1 ? groups : groups.map(found => ({ ...found, open: false }));
      };

      await expect(taskNew(h.ctx, { title: 'T', summary: 'S', type: 'feature', group })).rejects.toThrow(
        /#2 is tracked but is not in group #1: feature group #1 is closed.*run "sdlc group add 1 2"/,
      );
      expect((await h.tracker.getTask(2)).state.type).toBe('feature');
    });

    it('does so for an adopted issue that already belongs to another group', async () => {
      const h = setup();
      const first = await newGroup(h);
      const second = await newGroup(h);
      handMade(h, 7);
      h.tracker.parents.set(7, first);

      await expect(taskNew(h.ctx, { issue: 7, type: 'bugfix', group: second })).rejects.toThrow(
        new RegExp(`already belongs to group #${first}.*run "sdlc group add ${second} 7"`),
      );
      expect((await h.tracker.getTask(7)).state.type).toBe('bugfix');
      expect(await h.tracker.getParent(7)).toBe(first);
    });
  });
});

describe('task new --group on the command line', () => {
  function program(h: Harness): Command {
    const root = new Command().exitOverride();
    registerTaskCommand(root, () => h.ctx);
    return root;
  }
  const run = (root: Command, ...args: string[]) => root.parseAsync(['node', 'sdlc', ...args]);

  it('links the task and says so', async () => {
    const h = setup();
    const root = program(h);
    const group = await newGroup(h);

    await run(root, 'task', 'new', '--title', 'Add search', '--summary', 'Box', '--type', 'feature', '--group', String(group));

    expect(h.out).toEqual(['Created #2 in group #1: https://github.test/issues/2']);
    expect(await h.tracker.getParent(2)).toBe(group);
  });

  it('says so for a backlog task and for an adopted issue', async () => {
    const h = setup();
    const root = program(h);
    const group = await newGroup(h);
    handMade(h, 7);

    await run(root, 'task', 'new', '--title', 'T', '--summary', 'S', '--type', 'feature', '--backlog', '--group', `#${group}`);
    await run(root, 'task', 'new', '--issue', '7', '--type', 'bugfix', '--group', String(group));

    expect(h.out).toEqual([
      'Created #8 in Backlog and group #1: https://github.test/issues/8',
      'Tracking #7 in group #1: https://github.test/issues/7',
    ]);
    expect(await h.tracker.listSubIssues(group)).toEqual([7, 8]);
  });

  it('prints the unchanged JSON of a created task with --json', async () => {
    const h = setup();
    const root = program(h);
    const group = await newGroup(h);

    await run(root, 'task', 'new', '--title', 'T', '--summary', 'S', '--type', 'feature', '--group', String(group), '--json');

    expect(JSON.parse(h.out[0] as string)).toEqual({ issue: 2, url: 'https://github.test/issues/2' });
  });

  it('prints without a group are the ones they were', async () => {
    const h = setup();
    const root = program(h);

    await run(root, 'task', 'new', '--title', 'T', '--summary', 'S', '--type', 'feature');
    await run(root, 'task', 'new', '--title', 'B', '--summary', 'S', '--type', 'feature', '--backlog');

    expect(h.out).toEqual([
      'Created #1: https://github.test/issues/1',
      'Created #2 in Backlog: https://github.test/issues/2',
    ]);
  });

  it('rejects a group that is not a number before anything is created', async () => {
    const h = setup();
    const root = program(h);

    await run(root, 'task', 'new', '--title', 'T', '--summary', 'S', '--type', 'feature', '--group', 'abc');

    expect(h.err).toEqual(['Invalid group number "abc" (expected a positive integer such as 12)']);
    expect(process.exitCode).toBe(1);
    expect(h.tracker.issues).toEqual([]);
  });

  it('prints the group error and exits 1, creating nothing, when the group is not a feature group', async () => {
    const h = setup();
    const root = program(h);

    await run(root, 'task', 'new', '--title', 'T', '--summary', 'S', '--type', 'feature', '--group', '99');

    expect(h.err).toEqual(['#99 is not a feature group']);
    expect(process.exitCode).toBe(1);
    expect(h.out).toEqual([]);
    expect(h.tracker.issues).toEqual([]);
  });

  it('prints the hint and exits 1 when the link fails', async () => {
    const h = setup();
    const root = program(h);
    const group = await newGroup(h);
    h.tracker.failNext('addSubIssue');

    await run(root, 'task', 'new', '--title', 'T', '--summary', 'S', '--type', 'feature', '--group', String(group));

    expect(h.err).toHaveLength(1);
    expect(h.err[0]).toContain('run "sdlc group add 1 2"');
    expect(process.exitCode).toBe(1);
    expect(h.out).toEqual([]);
  });
});
