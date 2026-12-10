import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildProgram } from '../../src/cli.js';
import { describeReleasePlan, registerReleaseCommand } from '../../src/commands/release.js';
import { loadConfig, typeRegistry, type Config } from '../../src/config/schema.js';
import { newTask } from '../../src/core/stateMachine.js';
import type { QualityConfig, TaskState } from '../../src/core/types.js';
import type { ReleaseContext } from '../../src/engine/releaseCandidate.js';
import type { ReleasePlan } from '../../src/engine/releasePlan.js';
import { GROUP_LABEL } from '../../src/tracker/types.js';
import { BASE, FakeReleaseGit, ROOT } from '../support/fakeReleaseGit.js';
import { FakeTracker } from '../support/fakeTracker.js';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '../..');
const baseCfg = loadConfig(join(here, '../fixtures/config/valid.yaml'));
const types = typeRegistry(baseCfg);
const releaseCfg: Config = {
  ...baseCfg,
  flow: { wip: {}, ready: { maxTouch: 20 } },
  release: { versionFile: 'package.json', changelog: 'CHANGELOG.md', setup: [] },
  targets: [...baseCfg.targets, { name: 'npm', environment: 'npm', deploy: { via: 'release' }, paths: [] }],
};

const QUALITY: QualityConfig = {
  always: [],
  fullWhen: ['package.json'],
  skip: [],
  scopes: [],
  gates: { task: ['unit'], release: ['unit', 'integration', 'e2e'] },
};

let exitCode: typeof process.exitCode;
beforeEach(() => {
  exitCode = process.exitCode;
  process.exitCode = undefined;
});
afterEach(() => {
  process.exitCode = exitCode;
});

function setup(config: Config = releaseCfg) {
  const tracker = new FakeTracker();
  tracker.owners = [...config.owners];
  tracker.agents = [...config.agents];
  const out: unknown[] = [];
  const err: string[] = [];
  let tick = 0;
  const git = new FakeReleaseGit();
  git.base = {
    'package.json': JSON.stringify({ name: 'shop', version: '0.5.2' }),
    'CHANGELOG.md': '# Changelog\n\n## [Unreleased]\n\n- Search (#1)\n',
  };
  const exits: number[] = [];
  const ctx: ReleaseContext = {
    tracker,
    cfg: config,
    now: () => new Date(Date.UTC(2026, 5, 1, 0, 0, ++tick)).toISOString(),
    out: data => out.push(data),
    err: text => err.push(text),
    root: ROOT,
    git: git.runner('main'),
    inDir: () => ({ git: git.runner('release'), runGate: async () => exits.shift() ?? 0 }),
    writeFile: git.writeFile,
  };
  return { tracker, ctx, out, err, git, files: git.base, exits };
}
type Harness = ReturnType<typeof setup>;

function awaiting(issue: number, type = 'feature', pending = ['npm']): TaskState {
  return {
    ...newTask({ issue, type: types.get(type)!, summary: `Task ${issue}`, now: '2026-03-01T00:00:00.000Z' }),
    phase: 'delivery',
    status: 'awaiting_deployment',
    waitingOn: 'external',
    targets: [...pending],
    pendingTargets: [...pending],
    finalMergedAt: '2026-03-15T00:00:00.000Z',
  };
}
const underway = (issue: number): TaskState => ({
  ...newTask({ issue, type: types.get('feature')!, summary: `Task ${issue}`, now: '2026-03-01T00:00:00.000Z' }),
  status: 'in_progress',
  phase: 'implementation',
});

/** A group of `members`, the first of which is a task awaiting deployment without a Ready record: it holds the plan. */
function holdingGroup(h: Harness): void {
  h.tracker.issues.push({ number: 100, title: 'Search overhaul', body: '', labels: [GROUP_LABEL], open: true, onBoard: true });
  for (const state of [awaiting(2), underway(3)]) {
    h.tracker.seedTask(state);
    h.tracker.parents.set(state.issue, 100);
  }
}

function program(h: Harness): Command {
  const root = new Command().exitOverride();
  registerReleaseCommand(root, () => h.ctx);
  return root;
}
const run = (root: Command, ...args: string[]) => root.parseAsync(['node', 'sdlc', ...args]);

const PLAN: ReleasePlan = {
  current: '0.5.2',
  version: '0.6.0',
  reason: 'minor: a feature is included',
  members: [
    { issue: 7, title: 'Fix the cart', type: 'bugfix', targets: ['npm'] },
    { issue: 4, title: 'Add search', type: 'feature', targets: ['npm', 'web'] },
    { issue: 5, title: 'Search facets', type: 'feature', targets: ['npm'] },
  ],
  groups: [
    { issue: 100, title: 'Search overhaul', state: 'complete', holding: [] },
    { issue: 200, title: 'Billing', state: 'inert', holding: [] },
  ],
  held: false,
};

describe('describeReleasePlan', () => {
  it('prints the version and why, the members by type with their targets, and the groups', () => {
    expect(describeReleasePlan(PLAN)).toBe(
      [
        'Release plan: 0.5.2 -> 0.6.0 (minor: a feature is included)',
        '',
        'Members (3)',
        '  feature (2)',
        '    #4 Add search (waits on: npm, web)',
        '    #5 Search facets (waits on: npm)',
        '  bugfix (1)',
        '    #7 Fix the cart (waits on: npm)',
        '',
        'Groups (2)',
        '  #100 Search overhaul: complete',
        '  #200 Billing: inert',
        '',
        'Ready for a candidate.',
      ].join('\n'),
    );
  });

  it('names the milestone when the plan wrote one', () => {
    expect(describeReleasePlan({ ...PLAN, milestone: { number: 3, title: 'v0.6.0' } })).toContain(
      'Milestone: v0.6.0 (#3)\n\nReady for a candidate.',
    );
  });

  it('names what holds the release, with the holding issues, and says nothing was written', () => {
    const text = describeReleasePlan({
      ...PLAN,
      groups: [{ issue: 300, title: 'Checkout', state: 'holding', holding: [31, 32] }],
      held: true,
    });

    expect(text).toContain('  #300 Checkout: holding #31, #32');
    expect(text).toContain(
      'Held by group #300 Checkout: #31, #32 merged without "inert: true" in a stored Ready record and the group is not finished.',
    );
    expect(text).toContain('No milestone was written.');
    expect(text).not.toContain('Ready for a candidate');
  });

  it('is one line when nothing awaits a release target', () => {
    expect(
      describeReleasePlan({
        current: '0.5.2',
        version: '0.5.2',
        reason: 'nothing awaits a release target',
        members: [],
        groups: [],
        held: false,
      }),
    ).toBe('nothing awaits a release target');
  });

  it('puts a type after the features in alphabetical order, features first', () => {
    const text = describeReleasePlan({
      ...PLAN,
      groups: [],
      members: [
        { issue: 1, title: 'A', type: 'tooling', targets: ['npm'] },
        { issue: 2, title: 'B', type: 'bugfix', targets: ['npm'] },
        { issue: 3, title: 'C', type: 'feature', targets: ['npm'] },
      ],
    });

    expect(text.indexOf('  feature (1)')).toBeLessThan(text.indexOf('  bugfix (1)'));
    expect(text.indexOf('  bugfix (1)')).toBeLessThan(text.indexOf('  tooling (1)'));
    expect(text).not.toContain('Groups');
  });
});

describe('sdlc release plan', () => {
  it('prints the plan, writes the milestone and exits 0 when it is ready', async () => {
    const h = setup();
    h.tracker.seedTask(awaiting(1));
    h.tracker.seedTask(awaiting(2, 'bugfix'));

    await run(program(h), 'release', 'plan');

    expect(h.out).toEqual([
      [
        'Release plan: 0.5.2 -> 0.6.0 (minor: a feature is included)',
        '',
        'Members (2)',
        '  feature (1)',
        '    #1 Task 1 (waits on: npm)',
        '  bugfix (1)',
        '    #2 Task 2 (waits on: npm)',
        '',
        'Milestone: v0.6.0 (#1)',
        '',
        'Ready for a candidate.',
      ].join('\n'),
    ]);
    expect(h.err).toEqual([]);
    expect(process.exitCode).toBeUndefined();
    expect(h.tracker.milestones).toEqual([{ number: 1, title: 'v0.6.0', state: 'open' }]);
  });

  it('prints "nothing awaits a release target" and exits 0 when there are no members, writing nothing', async () => {
    const h = setup();
    h.tracker.seedTask(awaiting(1, 'feature', ['web']));

    await run(program(h), 'release', 'plan');

    expect(h.out).toEqual(['nothing awaits a release target']);
    expect(process.exitCode).toBeUndefined();
    expect(h.tracker.writes).toBe(0);
    expect(h.tracker.milestones).toEqual([]);
  });

  it('exits 1 when the plan is held, prints it on stdout and writes no milestone', async () => {
    const h = setup();
    h.tracker.seedTask(awaiting(1));
    holdingGroup(h);

    await run(program(h), 'release', 'plan');

    expect(process.exitCode).toBe(1);
    expect(h.err).toEqual([]);
    expect(h.out).toHaveLength(1);
    expect(h.out[0]).toContain('  #100 Search overhaul: holding #2');
    expect(h.out[0]).toContain('Held by group #100 Search overhaul: #2 merged');
    expect(h.out[0]).not.toContain('Ready for a candidate');
    expect(h.tracker.milestones).toEqual([]);
    expect(h.tracker.writes).toBe(0);
  });

  it('exits 1 and writes nothing while v<current> is tagged and a member is in the tag, for plan and candidate', async () => {
    for (const command of ['plan', 'candidate']) {
      const h = setup();
      const merge = 'a'.repeat(40);
      const tagged = 't'.repeat(40);
      h.tracker.seedTask({ ...awaiting(1), prs: [{ number: 51, scope: 'final', mergeSha: merge }] });
      h.tracker.ancestors.add(`${merge}>${tagged}`);
      h.git.remoteTags['v0.5.2'] = tagged;

      await run(program(h), 'release', command);

      expect(process.exitCode, command).toBe(1);
      expect(h.err.join('\n'), command).toContain(
        'v0.5.2 is tagged but its release is not finished: wait for the release to publish and for sdlc reconcile, or re-run its release workflow',
      );
      expect(h.tracker.writes, command).toBe(0);
      expect(h.git.lines().some(line => line.startsWith('worktree add')), command).toBe(false);
      process.exitCode = undefined;
    }
  });

  it('prints the plan as JSON with --json, held or not', async () => {
    const h = setup();
    h.tracker.seedTask(awaiting(1));

    await run(program(h), 'release', 'plan', '--json');

    expect(JSON.parse(h.out[0] as string)).toEqual({
      current: '0.5.2',
      version: '0.6.0',
      reason: 'minor: a feature is included',
      members: [{ issue: 1, title: 'Task 1', type: 'feature', targets: ['npm'] }],
      groups: [],
      held: false,
      milestone: { number: 1, title: 'v0.6.0' },
    });
    expect(process.exitCode).toBeUndefined();

    holdingGroup(h);
    h.out.length = 0;
    await run(program(h), 'release', 'plan', '--json');

    const held = JSON.parse(h.out[0] as string) as ReleasePlan;
    expect(held.held).toBe(true);
    expect(held.groups).toEqual([{ issue: 100, title: 'Search overhaul', state: 'holding', holding: [2] }]);
    expect(held).not.toHaveProperty('milestone');
    expect(process.exitCode).toBe(1);
  });

  it('takes the version from --release-version', async () => {
    const h = setup();
    h.tracker.seedTask(awaiting(1, 'bugfix'));

    await run(program(h), 'release', 'plan', '--release-version', '1.0.0', '--json');

    expect(JSON.parse(h.out[0] as string)).toMatchObject({ version: '1.0.0', reason: 'set with --release-version' });
    expect(h.tracker.milestones.map(m => m.title)).toEqual(['v1.0.0']);
  });

  it('refuses a version that is not greater than the current one: message on stderr, exit 1, nothing written', async () => {
    const h = setup();
    h.tracker.seedTask(awaiting(1));

    await run(program(h), 'release', 'plan', '--release-version', '0.5.2');

    expect(process.exitCode).toBe(1);
    expect(h.out).toEqual([]);
    expect(h.err.join('\n')).toContain('version 0.5.2 must be greater than 0.5.2');
    expect(h.tracker.writes).toBe(0);
  });

  it('refuses without a release block, with its message, and reads nothing', async () => {
    const h = setup({ ...releaseCfg, release: undefined });
    h.tracker.seedTask(awaiting(1));

    await run(program(h), 'release', 'plan');

    expect(process.exitCode).toBe(1);
    expect(h.out).toEqual([]);
    expect(h.err.join('\n')).toContain('release needs a release block in sdlc.config.yaml');
    expect(h.tracker.writes).toBe(0);
  });

  it('puts the error as JSON on stdout with --json', async () => {
    const h = setup({ ...releaseCfg, release: undefined });

    await run(program(h), 'release', 'plan', '--json');

    expect(process.exitCode).toBe(1);
    expect(JSON.parse(h.out[0] as string)).toMatchObject({ error: 'release needs a release block in sdlc.config.yaml' });
  });

  it('reads the version file from origin/<default branch> after a fetch, not from the checkout', async () => {
    const h = setup();
    h.tracker.seedTask(awaiting(1, 'bugfix'));

    await run(program(h), 'release', 'plan', '--json');

    expect(JSON.parse(h.out[0] as string)).toMatchObject({ current: '0.5.2', version: '0.5.3' });
    expect(h.git.lines('main')).toEqual([
      'fetch origin',
      'show origin/main:package.json',
      'ls-remote --tags origin refs/tags/v0.5.2 refs/tags/v0.5.2^{}',
    ]);
  });

  it('says which file it could not read when the version file is not on origin', async () => {
    const h = setup({ ...releaseCfg, release: { versionFile: 'no/such/VERSION', changelog: 'CHANGELOG.md', setup: [] } });
    h.tracker.seedTask(awaiting(1));

    await run(program(h), 'release', 'plan');

    expect(process.exitCode).toBe(1);
    expect(h.err.join('\n')).toContain("cannot read the version file no/such/VERSION: fatal: path 'no/such/VERSION' does not exist");
  });

  it('says so when the fetch fails, reading nothing', async () => {
    const h = setup();
    h.tracker.seedTask(awaiting(1));
    h.git.fetchCode = 128;

    await run(program(h), 'release', 'plan');

    expect(process.exitCode).toBe(1);
    expect(h.err.join('\n')).toContain('git fetch origin failed');
    expect(h.git.lines()).toEqual(['fetch origin']);
  });
});

describe('sdlc release candidate', () => {
  it('builds the candidate, prints the PR link and exits 0', async () => {
    const h = setup();
    h.tracker.seedTask(awaiting(1));

    await run(program(h), 'release', 'candidate');

    expect(process.exitCode).toBeUndefined();
    expect(h.err).toEqual([]);
    expect(h.out).toHaveLength(1);
    const text = h.out[0] as string;
    expect(text).toContain('Release v0.6.0: opened PR #2 https://github.test/pull/2');
    expect(text).toContain(`built on release/v0.6.0 from ${BASE.slice(0, 12)}`);
    expect(text).toContain('Gate: no release gate configured');
    expect(h.git.lines('release')).toContain('push origin release/v0.6.0');
    expect(h.tracker.prs).toHaveLength(1);
  });

  it('exits 1 when the release gate fails, with the PR opened all the same', async () => {
    const h = setup({ ...releaseCfg, quality: QUALITY });
    h.tracker.seedTask(awaiting(1));
    h.exits.push(1);

    await run(program(h), 'release', 'candidate', '--json');

    expect(process.exitCode).toBe(1);
    expect(JSON.parse(h.out[0] as string)).toMatchObject({ gate: 'failed', version: '0.6.0', pr: { number: 2 } });
    expect(h.tracker.prs[0]!.body).toContain('failed');
  });

  it('takes the version from --release-version', async () => {
    const h = setup();
    h.tracker.seedTask(awaiting(1));

    await run(program(h), 'release', 'candidate', '--release-version', '2.0.0', '--json');

    expect(JSON.parse(h.out[0] as string)).toMatchObject({ version: '2.0.0', branch: 'release/v2.0.0' });
  });

  it('refuses a held plan: message on stderr, exit 1, no branch work and no PR', async () => {
    const h = setup();
    h.tracker.seedTask(awaiting(1));
    holdingGroup(h);

    await run(program(h), 'release', 'candidate');

    expect(process.exitCode).toBe(1);
    expect(h.out).toEqual([]);
    expect(h.err.join('\n')).toContain('the release is held: group #100 Search overhaul by #2');
    expect(h.git.lines()).toEqual(['fetch origin', 'show origin/main:package.json']);
    expect(h.tracker.prs).toEqual([]);
  });

  it('names the closed PR of an earlier version', async () => {
    const h = setup();
    h.tracker.seedTask(awaiting(1));
    h.tracker.prs.push({ number: 9, url: 'https://github.test/pull/9', merged: false, baseRef: 'main', body: '', head: 'release/v0.5.3' });

    await run(program(h), 'release', 'candidate');

    expect(h.out[0]).toContain('Closed PR #9 of an earlier version; its branch is kept.');
  });
});

describe('through the sdlc program', () => {
  function sdlc(h: Harness): Command {
    const root = buildProgram({
      makeContext: () => h.ctx,
      makeReleaseContext: () => h.ctx,
      out: text => h.out.push(text),
      err: text => h.err.push(text),
    });
    return root.exitOverride().configureOutput({ writeOut: text => h.out.push(text), writeErr: text => h.err.push(text) });
  }

  it('takes --json before the command, as the program option does, and the version with --release-version', async () => {
    const h = setup();
    h.tracker.seedTask(awaiting(1, 'bugfix'));

    await run(sdlc(h), '--json', 'release', 'plan', '--release-version', '9.0.0');

    expect(JSON.parse(h.out[0] as string)).toMatchObject({ version: '9.0.0', members: [{ issue: 1 }], held: false });
  });

  it('keeps --version for itself wherever it stands, which is why the option is --release-version', async () => {
    const h = setup();
    h.tracker.seedTask(awaiting(1, 'bugfix'));
    const kit = (JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as { version: string }).version;

    await expect(run(sdlc(h), 'release', 'plan', '--version', '9.0.0')).rejects.toMatchObject({ code: 'commander.version' });

    expect(h.out.join('')).toContain(kit);
    expect(h.tracker.writes).toBe(0);
  });
});
