import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { CommandContext } from '../../src/commands/context.js';
import { loadConfig, typeRegistry, type Config } from '../../src/config/schema.js';
import { newTask } from '../../src/core/stateMachine.js';
import type { ReadyRecord, TaskState } from '../../src/core/types.js';
import type { GitRunner } from '../../src/install/provision.js';
import {
  planRelease,
  RELEASE_NEEDS_BLOCK,
  repoRelativePath,
  type ReleasePlan,
} from '../../src/engine/releasePlan.js';
import { GROUP_LABEL } from '../../src/tracker/types.js';
import { FakeTracker } from '../support/fakeTracker.js';
import { READY } from '../support/ready.js';

const baseCfg = loadConfig(join(dirname(fileURLToPath(import.meta.url)), '../fixtures/config/valid.yaml'));
const types = typeRegistry(baseCfg);

/**
 * The fixture's `web` (actions) and `api` (script) targets, plus `npm`, which a GitHub Release delivers; with the
 * `flow` block feature groups need and the `release` block the command needs.
 */
const releaseCfg: Config = {
  ...baseCfg,
  flow: { wip: {}, ready: { maxTouch: 20 } },
  release: { versionFile: 'package.json', changelog: 'CHANGELOG.md', setup: [] },
  targets: [...baseCfg.targets, { name: 'npm', environment: 'npm', deploy: { via: 'release' }, paths: [] }],
};

const T0 = '2026-03-01T00:00:00.000Z';
const MERGED = '2026-03-15T00:00:00.000Z';
const A = 'a'.repeat(40);

function setup(config: Config = releaseCfg, version = '0.5.2') {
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
  const files: Record<string, string> = { 'package.json': JSON.stringify({ name: 'shop', version }) };
  const reads: string[] = [];
  const readFile = async (path: string): Promise<string> => {
    reads.push(path);
    const text = files[path];
    if (text === undefined) throw new Error(`ENOENT: no such file ${path}`);
    return text;
  };
  /** The tags on origin: name to the commit it points at (an annotated tag is listed peeled). */
  const tags: Record<string, string> = {};
  const gitCalls: string[] = [];
  const git: GitRunner = async args => {
    gitCalls.push(args.join(' '));
    const [command, , , ref] = args;
    if (command === 'ls-remote' && args[1] === '--tags' && args[2] === 'origin' && ref?.startsWith('refs/tags/')) {
      const name = ref.slice('refs/tags/'.length);
      const sha = tags[name];
      return { stdout: sha === undefined ? '' : `${'0'.repeat(40)}\t${ref}\n${sha}\t${ref}^{}\n`, code: 0, stderr: '' };
    }
    throw new Error(`unexpected git ${args.join(' ')}`);
  };
  return { tracker, ctx, files, reads, readFile, tags, git, gitCalls };
}
type Harness = ReturnType<typeof setup>;

const plan = (h: Harness, input: { version?: string; write?: boolean } = {}): Promise<ReleasePlan> =>
  planRelease(h.ctx, { readFile: h.readFile, git: h.git, write: true, ...input });

function task(issue: number, type: string, overrides: Partial<TaskState> = {}): TaskState {
  return { ...newTask({ issue, type: types.get(type)!, summary: `Task ${issue}`, now: T0 }), ...overrides };
}

/** A merged task that waits on `pending`; by default it is a feature that waits on the npm release. */
function awaiting(issue: number, pending: string[] = ['npm'], type = 'feature', overrides: Partial<TaskState> = {}): TaskState {
  return task(issue, type, {
    phase: 'delivery',
    status: 'awaiting_deployment',
    waitingOn: 'external',
    targets: [...pending],
    pendingTargets: [...pending],
    prs: [{ number: 50 + issue, scope: 'final', mergeSha: A }],
    finalMergedAt: MERGED,
    ...overrides,
  });
}
const underway = (issue: number): TaskState => task(issue, 'feature', { status: 'in_progress', phase: 'implementation' });
const done = (issue: number): TaskState =>
  task(issue, 'feature', { phase: 'delivery', status: 'done', outcome: 'completed', waitingOn: 'none', targets: ['npm'] });
const cancelled = (issue: number): TaskState =>
  task(issue, 'feature', { phase: 'delivery', status: 'done', outcome: 'cancelled', cancelReason: 'dropped', waitingOn: 'none' });

/** `state` with a stored, checked Ready record at the planning stage. */
function withReady(state: TaskState, ready: Partial<ReadyRecord> = {}): TaskState {
  return { ...state, stages: { ...state.stages, planning: { revision: 1, ready: { ...READY, ...ready } } } };
}
const inert = (state: TaskState): TaskState => withReady(state, { group: GROUP, inert: true });
const wiring = (state: TaskState): TaskState => withReady(state, { group: GROUP, inert: false });

const GROUP = 100;

/** Seeds a task; a done or cancelled one is a closed issue. */
function seed(h: Harness, state: TaskState): void {
  h.tracker.seedTask(state, { open: state.status !== 'done' });
}

/** A group issue; `open: false` for a closed one. */
function group(h: Harness, number = GROUP, options: { open?: boolean } = {}): void {
  const open = options.open ?? true;
  h.tracker.issues.push({
    number,
    title: `Group ${number}`,
    body: '',
    labels: [GROUP_LABEL],
    open,
    ...(!open && { closeReason: 'completed' as const }),
    onBoard: true,
  });
}

/** Seeds `state` as a task and makes it a sub-issue of `groupNumber`. */
function member(h: Harness, state: TaskState, groupNumber = GROUP): void {
  seed(h, state);
  h.tracker.parents.set(state.issue, groupNumber);
}

const milestoneOf = (h: Harness, issue: number): number | undefined => h.tracker.issues.find(i => i.number === issue)?.milestone;

describe('without a release block', () => {
  it('refuses with the message of the Global Constraints, before anything is read or written', async () => {
    const h = setup({ ...releaseCfg, release: undefined });

    await expect(plan(h)).rejects.toThrow('release needs a release block in sdlc.config.yaml');
    expect(RELEASE_NEEDS_BLOCK).toBe('release needs a release block in sdlc.config.yaml');
    expect(h.reads).toEqual([]);
    expect(h.tracker.writes).toBe(0);
  });
});

describe('the version file path', () => {
  it.each([
    ['an absolute path', '/etc/passwd'],
    ['a path that leaves the repository', '../outside/package.json'],
    ['a .. segment in the middle', 'apps/../../package.json'],
    ['a .. segment written with a backslash', 'apps\\..\\..\\package.json'],
    ['a Windows drive path', 'C:\\project\\package.json'],
    ['a UNC path', '\\\\server\\share\\package.json'],
  ])('refuses %s, naming the version_file key, before it reads anything', async (_name, versionFile) => {
    const h = setup({ ...releaseCfg, release: { versionFile, changelog: 'CHANGELOG.md', setup: [] } });
    seed(h, awaiting(1));

    await expect(plan(h)).rejects.toThrow(/version_file/);
    await expect(plan(h)).rejects.toThrow(versionFile);
    expect(h.reads).toEqual([]);
    expect(h.tracker.writes).toBe(0);
  });

  it('accepts a path inside the repository, and a file name that merely contains two dots', async () => {
    const h = setup({ ...releaseCfg, release: { versionFile: 'tools/VERSION..txt', changelog: 'CHANGELOG.md', setup: [] } });
    h.files['tools/VERSION..txt'] = '0.5.2\n';
    seed(h, awaiting(1));

    expect((await plan(h)).current).toBe('0.5.2');
    expect(h.reads).toEqual(['tools/VERSION..txt']);
  });

  it('repoRelativePath returns a safe path as it is and names the key it refuses', () => {
    expect(repoRelativePath('release.changelog', 'docs/CHANGELOG.md')).toBe('docs/CHANGELOG.md');
    expect(() => repoRelativePath('release.changelog', '/CHANGELOG.md')).toThrow(/release\.changelog/);
  });

  it('says which file could not be read', async () => {
    const h = setup();
    delete h.files['package.json'];
    seed(h, awaiting(1));

    await expect(plan(h)).rejects.toThrow('cannot read the version file package.json: ENOENT: no such file package.json');
  });

  it('names a version file whose version is not x.y.z', async () => {
    const h = setup();
    h.files['package.json'] = JSON.stringify({ name: 'shop', version: 'next' });
    seed(h, awaiting(1));

    await expect(plan(h)).rejects.toThrow('package.json: version "next" is not x.y.z');
  });
});

describe('nothing to release', () => {
  it('is an empty plan: no members, no groups, not held, no milestone, nothing written', async () => {
    const h = setup();
    seed(h, underway(1));
    seed(h, done(2));

    const result = await plan(h);

    expect(result).toEqual({
      current: '0.5.2',
      version: '0.5.2',
      reason: 'nothing awaits a release target',
      members: [],
      groups: [],
      held: false,
    });
    expect(h.tracker.writes).toBe(0);
    expect(h.tracker.milestones).toEqual([]);
  });

  it('is the same when every awaiting task waits on a script, actions or manual target only', async () => {
    const h = setup();
    seed(h, awaiting(1, ['web']));
    seed(h, awaiting(2, ['api']));

    const result = await plan(h);

    expect(result.members).toEqual([]);
    expect(result.reason).toBe('nothing awaits a release target');
    expect(h.tracker.writes).toBe(0);
  });

  it('does not use --version when there is nothing to release', async () => {
    const h = setup();
    expect((await plan(h, { version: '9.9.9' })).version).toBe('0.5.2');
  });
});

describe('the release members', () => {
  it('are the tasks awaiting deployment that wait on a target delivered by a release, with the targets they wait on', async () => {
    const h = setup();
    seed(h, awaiting(3, ['npm'], 'bugfix'));
    seed(h, awaiting(1, ['web', 'npm']));
    seed(h, awaiting(2, ['api']));
    seed(h, underway(4));
    seed(h, done(5));
    seed(h, task(6, 'feature', { status: 'in_review', phase: 'review', pendingTargets: ['npm'], targets: ['npm'] }));

    const result = await plan(h, { write: false });

    expect(result.members).toEqual([
      { issue: 1, title: 'Task 1', type: 'feature', targets: ['npm', 'web'] },
      { issue: 3, title: 'Task 3', type: 'bugfix', targets: ['npm'] },
    ]);
  });

  it('leave out a task whose pending target is not in the config any more', async () => {
    const h = setup();
    seed(h, awaiting(1, ['retired']));

    expect((await plan(h, { write: false })).members).toEqual([]);
  });

  it('count a task that waits on a release target and another one, and the plan reads no commit: awaiting deployment means merged', async () => {
    const h = setup();
    seed(h, awaiting(1, ['npm', 'api']));

    const result = await plan(h, { write: false });

    expect(result.members.map(m => m.issue)).toEqual([1]);
    expect(result.members[0].targets).toEqual(['api', 'npm']);
  });
});

describe('the version', () => {
  it('is a minor bump when a feature is among the members', async () => {
    const h = setup();
    seed(h, awaiting(1, ['npm'], 'bugfix'));
    seed(h, awaiting(2, ['npm'], 'feature'));

    expect(await plan(h, { write: false })).toMatchObject({
      current: '0.5.2',
      version: '0.6.0',
      reason: 'minor: a feature is included',
    });
  });

  it('is a patch bump for bugfixes and for any other type that ends on a deploy', async () => {
    const h = setup();
    seed(h, awaiting(1, ['npm'], 'bugfix'));
    seed(h, awaiting(2, ['npm'], 'infra-change'));

    const result = await plan(h, { write: false });

    expect(result.version).toBe('0.5.3');
    expect(result.reason).toMatch(/^patch: no feature/);
  });

  it('is the override when it is greater than the current version, a major one included', async () => {
    const h = setup();
    seed(h, awaiting(1, ['npm'], 'bugfix'));

    expect(await plan(h, { write: false, version: '1.0.0' })).toMatchObject({
      version: '1.0.0',
      reason: 'set with --release-version',
    });
  });

  it('refuses an override that is not greater than the current one, and writes nothing', async () => {
    const h = setup();
    seed(h, awaiting(1));

    await expect(plan(h, { version: '0.5.2' })).rejects.toThrow('version 0.5.2 must be greater than 0.5.2');
    expect(h.tracker.writes).toBe(0);
  });

  it('is read from a plain version file as well', async () => {
    const h = setup({ ...releaseCfg, release: { versionFile: 'VERSION', changelog: 'CHANGELOG.md', setup: [] } });
    h.files.VERSION = '2.3.4\n';
    seed(h, awaiting(1, ['npm'], 'bugfix'));

    expect(await plan(h, { write: false })).toMatchObject({ current: '2.3.4', version: '2.3.5' });
  });
});

describe('the group check', () => {
  it('lists a group whose members all merged as complete, and does not hold', async () => {
    const h = setup();
    group(h);
    member(h, awaiting(1));
    member(h, awaiting(2, ['web']));
    member(h, done(3));

    const result = await plan(h, { write: false });

    expect(result.groups).toEqual([{ issue: GROUP, title: 'Group 100', state: 'complete', holding: [] }]);
    expect(result.held).toBe(false);
  });

  it('ships a group with one merged inert member and one still in progress as inert, and does not hold', async () => {
    const h = setup();
    group(h);
    member(h, inert(awaiting(1)));
    member(h, underway(2));

    const result = await plan(h, { write: false });

    expect(result.groups).toEqual([{ issue: GROUP, title: 'Group 100', state: 'inert', holding: [] }]);
    expect(result.held).toBe(false);
    expect(result.members.map(m => m.issue)).toEqual([1]);
  });

  it('holds on a merged member without a stored Ready record, names it, and writes no milestone', async () => {
    const h = setup();
    group(h);
    member(h, awaiting(1));
    member(h, underway(2));

    const result = await plan(h);

    expect(result.groups).toEqual([{ issue: GROUP, title: 'Group 100', state: 'holding', holding: [1] }]);
    expect(result.held).toBe(true);
    expect(result.milestone).toBeUndefined();
    expect(h.tracker.milestones).toEqual([]);
    expect(h.tracker.writes).toBe(0);
  });

  it('holds on a stored record that says nothing about inert (one from before groups), and on a done member without one', async () => {
    const h = setup();
    group(h);
    member(h, withReady(awaiting(1)));
    member(h, inert(awaiting(2)));
    member(h, done(3));
    member(h, underway(4));

    const result = await plan(h, { write: false });

    expect(result.groups).toEqual([{ issue: GROUP, title: 'Group 100', state: 'holding', holding: [1, 3] }]);
    expect(result.held).toBe(true);
  });

  it('holds on a merged member with inert: false while another member is in progress', async () => {
    const h = setup();
    group(h);
    member(h, wiring(awaiting(1)));
    member(h, inert(awaiting(2)));
    member(h, underway(3));

    const result = await plan(h, { write: false });

    expect(result.groups).toEqual([{ issue: GROUP, title: 'Group 100', state: 'holding', holding: [1] }]);
    expect(result.held).toBe(true);
  });

  it('lets the member with inert: false ship once every other member merged', async () => {
    const h = setup();
    group(h);
    member(h, wiring(awaiting(1)));
    member(h, inert(awaiting(2)));
    member(h, done(3));

    const result = await plan(h, { write: false });

    expect(result.groups[0]).toMatchObject({ state: 'complete', holding: [] });
    expect(result.held).toBe(false);
  });

  it('counts a cancelled member as done and never lets it hold, whatever its Ready record says', async () => {
    const h = setup();
    group(h);
    member(h, inert(awaiting(1)));
    member(h, wiring(cancelled(2)));
    member(h, cancelled(3));
    member(h, done(4));

    const result = await plan(h, { write: false });

    expect(result.groups).toEqual([{ issue: GROUP, title: 'Group 100', state: 'complete', holding: [] }]);
    expect(result.held).toBe(false);
  });

  it('does not check a cancelled member while the group is unfinished either', async () => {
    const h = setup();
    group(h);
    member(h, inert(awaiting(1)));
    member(h, wiring(cancelled(2)));
    member(h, cancelled(3));
    member(h, underway(4));

    const result = await plan(h, { write: false });

    expect(result.groups).toEqual([{ issue: GROUP, title: 'Group 100', state: 'inert', holding: [] }]);
    expect(result.held).toBe(false);
  });

  it('finds the group of a member from its actual parent: a stale group key in the Ready record holds nothing', async () => {
    const h = setup();
    group(h);
    // Task 1 named the group in its plan, then was taken out of it: it is no sub-issue now.
    seed(h, wiring(awaiting(1)));
    member(h, inert(awaiting(2)));
    member(h, underway(3));

    const result = await plan(h, { write: false });

    expect(result.members.map(m => m.issue)).toEqual([1, 2]);
    expect(result.groups).toEqual([{ issue: GROUP, title: 'Group 100', state: 'inert', holding: [] }]);
    expect(result.held).toBe(false);
  });

  it('does not list a group that only a stale Ready record names', async () => {
    const h = setup();
    group(h);
    seed(h, wiring(awaiting(1)));
    member(h, underway(2));

    const result = await plan(h, { write: false });

    expect(result.groups).toEqual([]);
    expect(result.held).toBe(false);
  });

  it('checks a task that moved to another group against that group only', async () => {
    const h = setup();
    group(h, 100);
    group(h, 200);
    // Planned for group 100, now a sub-issue of group 200, whose other member is still in progress.
    member(h, inert(awaiting(1)), 200);
    member(h, underway(2), 200);
    member(h, underway(3), 100);

    const result = await plan(h, { write: false });

    expect(result.groups).toEqual([{ issue: 200, title: 'Group 200', state: 'inert', holding: [] }]);
  });

  it('is not a group when the parent is a plain issue, or an issue of another repository', async () => {
    const h = setup();
    h.tracker.issues.push({ number: 300, title: 'Epic', body: '', labels: [], open: true, onBoard: false });
    member(h, awaiting(1), 300);
    seed(h, awaiting(2));
    h.tracker.foreignParents.add(2);

    const result = await plan(h, { write: false });

    expect(result.members.map(m => m.issue)).toEqual([1, 2]);
    expect(result.groups).toEqual([]);
    expect(result.held).toBe(false);
  });

  it('lists a group once however many members it has among the release members, groups by issue number', async () => {
    const h = setup();
    group(h, 200);
    group(h, 100);
    member(h, awaiting(1), 200);
    member(h, awaiting(2), 200);
    member(h, awaiting(3), 100);
    member(h, underway(4), 100);

    const result = await plan(h, { write: false });

    expect(result.groups.map(g => [g.issue, g.state, g.holding])).toEqual([
      [100, 'holding', [3]],
      [200, 'complete', []],
    ]);
  });

  it('ignores a sub-issue that is no task', async () => {
    const h = setup();
    group(h);
    member(h, awaiting(1));
    h.tracker.issues.push({ number: 9, title: 'A plain sub-issue', body: '', labels: [], open: true, onBoard: false });
    h.tracker.parents.set(9, GROUP);

    const result = await plan(h, { write: false });

    expect(result.groups).toEqual([{ issue: GROUP, title: 'Group 100', state: 'complete', holding: [] }]);
  });

  it('judges a group that is closed on its members, as reconcile would reopen it', async () => {
    const h = setup();
    group(h, GROUP, { open: false });
    member(h, awaiting(1));
    member(h, underway(2));

    expect((await plan(h, { write: false })).groups[0]).toMatchObject({ state: 'holding', holding: [1] });
  });

  it('holds when any one of several groups holds, and names every holding member of it', async () => {
    const h = setup();
    group(h, 100);
    group(h, 200);
    member(h, inert(awaiting(1)), 100);
    member(h, underway(2), 100);
    member(h, awaiting(3), 200);
    member(h, awaiting(4), 200);
    member(h, underway(5), 200);

    const result = await plan(h, { write: false });

    expect(result.groups.map(g => [g.issue, g.state, g.holding])).toEqual([
      [100, 'inert', []],
      [200, 'holding', [3, 4]],
    ]);
    expect(result.held).toBe(true);
  });

  it('does not look at groups without a flow block, as groups need one', async () => {
    const h = setup({ ...releaseCfg, flow: undefined });
    group(h);
    member(h, awaiting(1));
    member(h, underway(2));
    h.tracker.failNext('listGroups');
    h.tracker.failNext('getParent');

    const result = await plan(h, { write: false });

    expect(result.groups).toEqual([]);
    expect(result.held).toBe(false);
    expect(result.members.map(m => m.issue)).toEqual([1]);
  });

  it('names the step that failed when the tracker cannot be read, and writes nothing', async () => {
    const h = setup();
    group(h);
    member(h, awaiting(1));
    h.tracker.failNext('getParent');

    await expect(plan(h)).rejects.toThrow(/getParent failed for #1/);
    expect(h.tracker.writes).toBe(0);
  });
});

describe('the milestone', () => {
  it('is created as v<version> and given to every member and to each group that ships complete', async () => {
    const h = setup();
    seed(h, awaiting(1));
    seed(h, awaiting(2, ['npm'], 'bugfix'));
    group(h, 100);
    member(h, awaiting(3), 100);
    member(h, done(4), 100);
    group(h, 200);
    member(h, inert(awaiting(5)), 200);
    member(h, underway(6), 200);

    const result = await plan(h);

    expect(result.version).toBe('0.6.0');
    expect(result.held).toBe(false);
    expect(result.milestone).toEqual({ number: 1, title: 'v0.6.0' });
    expect(h.tracker.milestones).toEqual([{ number: 1, title: 'v0.6.0', state: 'open' }]);
    expect([1, 2, 3, 5].map(issue => milestoneOf(h, issue))).toEqual([1, 1, 1, 1]);
    // The group that ships complete is in it; the inert one and the member that did not merge are not.
    expect(milestoneOf(h, 100)).toBe(1);
    expect(milestoneOf(h, 200)).toBeUndefined();
    expect(milestoneOf(h, 6)).toBeUndefined();
    expect(milestoneOf(h, 4)).toBeUndefined();
  });

  it('is not written without write: the plan names no milestone and nothing is written', async () => {
    const h = setup();
    seed(h, awaiting(1));

    const result = await plan(h, { write: false });

    expect(result.milestone).toBeUndefined();
    expect(h.tracker.writes).toBe(0);
    expect(h.tracker.milestones).toEqual([]);
  });

  it('is not written when the plan is held', async () => {
    const h = setup();
    seed(h, awaiting(1));
    group(h);
    member(h, awaiting(2));
    member(h, underway(3));

    const result = await plan(h);

    expect(result.held).toBe(true);
    expect(h.tracker.writes).toBe(0);
    expect(h.tracker.milestones).toEqual([]);
  });

  it('is not written when nothing awaits a release target', async () => {
    const h = setup();
    expect((await plan(h)).milestone).toBeUndefined();
    expect(h.tracker.writes).toBe(0);
  });

  it('uses the open milestone v<version> that exists, and makes no second one', async () => {
    const h = setup();
    h.tracker.milestones.push({ number: 7, title: 'v0.6.0', state: 'open' });
    seed(h, awaiting(1));

    const result = await plan(h);

    expect(result.milestone).toEqual({ number: 7, title: 'v0.6.0' });
    expect(h.tracker.milestones).toHaveLength(1);
    expect(milestoneOf(h, 1)).toBe(7);
  });

  it('is renamed, not duplicated, when a re-run has another version', async () => {
    const h = setup();
    seed(h, awaiting(1, ['npm'], 'bugfix'));
    const first = await plan(h);
    expect(first.milestone).toEqual({ number: 1, title: 'v0.5.3' });

    seed(h, awaiting(2));
    const second = await plan(h);

    expect(second.version).toBe('0.6.0');
    expect(second.milestone).toEqual({ number: 1, title: 'v0.6.0' });
    expect(h.tracker.milestones).toEqual([{ number: 1, title: 'v0.6.0', state: 'open' }]);
    expect([1, 2].map(issue => milestoneOf(h, issue))).toEqual([1, 1]);
  });

  it('is renamed also for a version given with --version', async () => {
    const h = setup();
    seed(h, awaiting(1, ['npm'], 'bugfix'));
    await plan(h);

    const second = await plan(h, { version: '1.0.0' });

    expect(second.milestone).toEqual({ number: 1, title: 'v1.0.0' });
    expect(h.tracker.milestones).toHaveLength(1);
  });

  it('makes a second run with the same version write nothing', async () => {
    const h = setup();
    seed(h, awaiting(1));
    group(h, 100);
    member(h, awaiting(2), 100);
    await plan(h);
    const writes = h.tracker.writes;

    const again = await plan(h);

    expect(again.milestone).toEqual({ number: 1, title: 'v0.6.0' });
    expect(h.tracker.writes).toBe(writes);
  });

  it('moves a task that is in another open release milestone', async () => {
    const h = setup();
    h.tracker.milestones.push({ number: 4, title: 'v0.6.0', state: 'open' }, { number: 5, title: 'v0.5.3', state: 'open' });
    seed(h, awaiting(1));
    seed(h, awaiting(2));
    h.tracker.issues.find(i => i.number === 2)!.milestone = 5;

    const result = await plan(h);

    expect(result.milestone).toEqual({ number: 4, title: 'v0.6.0' });
    expect([1, 2].map(issue => milestoneOf(h, issue))).toEqual([4, 4]);
    expect(h.tracker.milestones.map(m => m.title)).toEqual(['v0.6.0', 'v0.5.3']);
  });

  it('is a new milestone, not a rename, when members sit in two different open release milestones', async () => {
    const h = setup();
    h.tracker.milestones.push({ number: 1, title: 'v0.5.3', state: 'open' }, { number: 2, title: 'v0.5.4', state: 'open' });
    seed(h, awaiting(1));
    seed(h, awaiting(2));
    h.tracker.issues.find(i => i.number === 1)!.milestone = 1;
    h.tracker.issues.find(i => i.number === 2)!.milestone = 2;

    const result = await plan(h);

    expect(result.milestone).toEqual({ number: 3, title: 'v0.6.0' });
    expect(h.tracker.milestones.map(m => m.title)).toEqual(['v0.5.3', 'v0.5.4', 'v0.6.0']);
    expect([1, 2].map(issue => milestoneOf(h, issue))).toEqual([3, 3]);
  });

  it('leaves a milestone alone that does not look like a release milestone, and one that holds no member', async () => {
    const h = setup();
    h.tracker.milestones.push(
      { number: 1, title: 'Sprint 4', state: 'open' },
      { number: 2, title: 'v0.5.3', state: 'open' },
    );
    seed(h, awaiting(1));
    seed(h, done(2));
    h.tracker.issues.find(i => i.number === 1)!.milestone = 1;
    h.tracker.issues.find(i => i.number === 2)!.milestone = 2;

    const result = await plan(h);

    expect(result.milestone).toEqual({ number: 3, title: 'v0.6.0' });
    expect(h.tracker.milestones.map(m => m.title)).toEqual(['Sprint 4', 'v0.5.3', 'v0.6.0']);
    expect(milestoneOf(h, 1)).toBe(3);
    expect(milestoneOf(h, 2)).toBe(2);
  });

  it('refuses when v<version> exists and is closed, before it writes anything', async () => {
    const h = setup();
    h.tracker.milestones.push({ number: 1, title: 'v0.6.0', state: 'closed' });
    seed(h, awaiting(1));

    await expect(plan(h)).rejects.toThrow(/milestone v0\.6\.0 is closed/);
    expect(h.tracker.writes).toBe(0);
  });

  it('names the step that failed and leaves a re-run to finish', async () => {
    const h = setup();
    seed(h, awaiting(1));
    seed(h, awaiting(2));
    h.tracker.failNext('setMilestone');

    await expect(plan(h)).rejects.toThrow(/setMilestone failed for #1/);
    expect(h.tracker.milestones).toEqual([{ number: 1, title: 'v0.6.0', state: 'open' }]);

    const again = await plan(h);
    expect(again.milestone).toEqual({ number: 1, title: 'v0.6.0' });
    expect([1, 2].map(issue => milestoneOf(h, issue))).toEqual([1, 1]);
    expect(h.tracker.milestones).toHaveLength(1);
  });
});

describe('a current version that is tagged but whose release is not finished', () => {
  const TAG = 't'.repeat(40);
  const LATER = 'l'.repeat(40);
  const REFUSED =
    'v0.5.2 is tagged but its release is not finished: wait for the release to publish and for sdlc reconcile, or re-run its release workflow';

  /** The release v0.5.2 was merged and tagged; its members #1 and #2 are still awaiting deployment, in milestone v0.5.2. */
  function shippedNotReconciled(h: Harness): void {
    h.tags['v0.5.2'] = TAG;
    h.tracker.ancestors.add(`${A}>${TAG}`);
    h.tracker.milestones.push({ number: 1, title: 'v0.5.2', state: 'open' });
    seed(h, awaiting(1));
    seed(h, awaiting(2, ['npm'], 'bugfix'));
    for (const issue of [1, 2]) h.tracker.issues.find(i => i.number === issue)!.milestone = 1;
  }

  it('is refused when a member is in the tag: nothing is written and the milestone is not renamed', async () => {
    const h = setup();
    shippedNotReconciled(h);
    // A member merged after the tag does not lift the refusal while a shipped one waits.
    seed(h, awaiting(3, ['npm'], 'feature', { prs: [{ number: 53, scope: 'final', mergeSha: LATER }] }));

    await expect(plan(h)).rejects.toThrow(REFUSED);

    expect(h.gitCalls).toEqual(['ls-remote --tags origin refs/tags/v0.5.2 refs/tags/v0.5.2^{}']);
    expect(h.tracker.writes).toBe(0);
    expect(h.tracker.milestones).toEqual([{ number: 1, title: 'v0.5.2', state: 'open' }]);
    expect([1, 2, 3].map(issue => milestoneOf(h, issue))).toEqual([1, 1, undefined]);
  });

  it('is refused also without write', async () => {
    const h = setup();
    shippedNotReconciled(h);

    await expect(plan(h, { write: false })).rejects.toThrow(REFUSED);
    expect(h.tracker.writes).toBe(0);
  });

  it('plans the members merged after the tag, once the tagged ones are reconciled', async () => {
    const h = setup();
    h.tags['v0.5.2'] = TAG;
    h.tracker.ancestors.add(`${A}>${TAG}`);
    seed(h, done(1));
    seed(h, awaiting(3, ['npm'], 'feature', { prs: [{ number: 53, scope: 'final', mergeSha: LATER }] }));

    const result = await plan(h);

    expect(result.members.map(m => m.issue)).toEqual([3]);
    expect(result.milestone).toEqual({ number: 1, title: 'v0.6.0' });
  });

  it('keeps the current behaviour when v<current> is not tagged (a stale candidate): the plan goes on', async () => {
    const h = setup();
    seed(h, awaiting(1));

    const result = await plan(h);

    expect(result.version).toBe('0.6.0');
    expect(result.milestone).toEqual({ number: 1, title: 'v0.6.0' });
  });

  it('names the step when origin cannot be asked for the tag, and writes nothing', async () => {
    const h = setup();
    seed(h, awaiting(1));
    const git: GitRunner = async () => ({ stdout: '', code: 128, stderr: 'fatal: could not read from remote\n' });

    await expect(planRelease(h.ctx, { readFile: h.readFile, git, write: true })).rejects.toThrow(
      'cannot check whether v0.5.2 is tagged on origin: fatal: could not read from remote',
    );
    expect(h.tracker.writes).toBe(0);
  });

  it('never renames a milestone titled v<current> or a lower version, even when it holds every member', async () => {
    for (const title of ['v0.5.2', 'v0.5.1', 'v0.4.10']) {
      const h = setup();
      h.tracker.milestones.push({ number: 1, title, state: 'open' });
      seed(h, awaiting(1));
      h.tracker.issues.find(i => i.number === 1)!.milestone = 1;

      const result = await plan(h);

      expect(result.milestone, title).toEqual({ number: 2, title: 'v0.6.0' });
      expect(h.tracker.milestones.map(m => m.title), title).toEqual([title, 'v0.6.0']);
      expect(milestoneOf(h, 1), title).toBe(2);
    }
  });
});
