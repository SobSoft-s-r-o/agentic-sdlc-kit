import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { GateRunner } from '../../src/commands/gate.js';
import { loadConfig, typeRegistry, type Config } from '../../src/config/schema.js';
import { parsePrBody } from '../../src/core/prBody.js';
import { rebuildChangelog } from '../../src/core/release.js';
import { newTask } from '../../src/core/stateMachine.js';
import type { QualityConfig, TaskState } from '../../src/core/types.js';
import { releaseCandidate, releasePrBody, type ReleaseContext } from '../../src/engine/releaseCandidate.js';
import { RELEASE_NEEDS_BLOCK } from '../../src/engine/releasePlan.js';
import { GROUP_LABEL } from '../../src/tracker/types.js';
import { BASE, FakeReleaseGit, ROOT, ROOT_COMMIT, WT } from '../support/fakeReleaseGit.js';
import { FakeTracker } from '../support/fakeTracker.js';

const baseCfg = loadConfig(join(dirname(fileURLToPath(import.meta.url)), '../fixtures/config/valid.yaml'));
const types = typeRegistry(baseCfg);

/** No `quality` block: the release gate is not configured. */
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
/** With a `quality` block; a change to package.json runs the full gate, `npm test` in the fixture. */
const gatedCfg: Config = { ...releaseCfg, quality: QUALITY };

const T0 = '2026-03-01T00:00:00.000Z';
const CHANGELOG = [
  '# Changelog',
  '',
  '## [Unreleased]',
  '',
  '### Added',
  '',
  '- Search (#38)',
  '',
  '## [0.5.2] - 2026-02-01',
  '',
  '- Older',
  '',
].join('\n');

function setup(config: Config = releaseCfg) {
  const tracker = new FakeTracker();
  tracker.owners = [...config.owners];
  tracker.agents = [...config.agents];
  const git = new FakeReleaseGit();
  git.base = { 'package.json': `${JSON.stringify({ name: 'shop', version: '0.5.2' }, null, 2)}\n`, 'CHANGELOG.md': CHANGELOG };
  const exits: number[] = [];
  const runGate = vi.fn<GateRunner>(async () => exits.shift() ?? 0);
  const dirs: string[] = [];
  let tick = 0;
  const ctx: ReleaseContext = {
    tracker,
    cfg: config,
    now: () => new Date(Date.UTC(2026, 11, 10, 0, 0, ++tick)).toISOString(),
    out: () => undefined,
    err: () => undefined,
    root: ROOT,
    git: git.runner('main'),
    inDir: dir => {
      dirs.push(dir);
      return { git: git.runner('release'), runGate };
    },
    writeFile: git.writeFile,
  };
  const reads: string[] = [];
  const readFile = async (path: string): Promise<string> => {
    reads.push(path);
    const text = git.base[path];
    if (text === undefined) throw new Error(`no ${path} on origin/main`);
    return text;
  };
  /** The PR writes, in the order they were made. */
  const order: string[] = [];
  for (const method of ['createPr', 'updatePr', 'postComment'] as const) {
    const original = tracker[method].bind(tracker) as (...args: unknown[]) => Promise<unknown>;
    (tracker as unknown as Record<string, unknown>)[method] = async (...args: unknown[]) => {
      order.push(method);
      return original(...args);
    };
  }
  const candidate = (version?: string) =>
    releaseCandidate(ctx, { readFile, ...(version === undefined ? {} : { version }) });
  return { tracker, git, ctx, exits, runGate, dirs, reads, order, candidate };
}
type Harness = ReturnType<typeof setup>;

function awaiting(issue: number, type = 'feature', pending = ['npm']): TaskState {
  return {
    ...newTask({ issue, type: types.get(type)!, summary: `Task ${issue}`, now: T0 }),
    phase: 'delivery',
    status: 'awaiting_deployment',
    waitingOn: 'external',
    targets: [...pending],
    pendingTargets: [...pending],
    finalMergedAt: '2026-03-15T00:00:00.000Z',
  };
}
const underway = (issue: number): TaskState => ({
  ...newTask({ issue, type: types.get('feature')!, summary: `Task ${issue}`, now: T0 }),
  status: 'in_progress',
  phase: 'implementation',
});

/** #38 a feature and #40 a bugfix: the release is v0.6.0. */
function members(h: Harness): void {
  h.tracker.seedTask(awaiting(38, 'feature'));
  h.tracker.seedTask(awaiting(40, 'bugfix'));
}

/** An open PR from a release branch. */
function openReleasePr(h: Harness, number: number, head: string): void {
  h.tracker.prs.push({ number, url: `https://github.test/pull/${number}`, merged: false, baseRef: 'main', body: 'old', head });
}

/** The calls that change something: fetch, worktree add and remove, checkout, merge, commit, push. */
const changing = (h: Harness): string[] =>
  h.git.calls
    .filter(({ args }) => ['fetch', 'checkout', 'merge', 'commit', 'push'].includes(args[0] ?? '') || /^worktree (add|remove)/.test(args.join(' ')))
    .map(({ where, args }) => `${where}: ${args.join(' ')}`);

const forced = (h: Harness): string[] =>
  h.git.lines().filter(line => line.split(' ').some(arg => arg === '-f' || arg.startsWith('--force') || arg === '-D' || arg === '--delete' || arg.startsWith('+')));

describe('releaseCandidate refuses', () => {
  it('a held plan, naming the members that hold it, and runs no git command and writes nothing', async () => {
    const h = setup();
    h.tracker.issues.push({ number: 100, title: 'Search overhaul', body: '', labels: [GROUP_LABEL], open: true, onBoard: true });
    for (const state of [awaiting(2), underway(3)]) {
      h.tracker.seedTask(state);
      h.tracker.parents.set(state.issue, 100);
    }

    await expect(h.candidate()).rejects.toThrow(/held.*#100 Search overhaul.*#2/);

    expect(h.git.calls).toEqual([]);
    expect(h.tracker.milestones).toEqual([]);
    expect(h.tracker.prs).toEqual([]);
  });

  it('a plan with no member, running no git command', async () => {
    const h = setup();

    await expect(h.candidate()).rejects.toThrow(/nothing awaits a release target/);
    expect(h.git.calls).toEqual([]);
  });

  it('a config without a release block', async () => {
    const h = setup({ ...releaseCfg, release: undefined });
    members(h);

    await expect(h.candidate()).rejects.toThrow(RELEASE_NEEDS_BLOCK);
    expect(h.git.calls).toEqual([]);
  });

  it('while .worktrees/release is left from an earlier run, telling the owner how to remove it, before any fetch', async () => {
    const h = setup();
    members(h);
    h.git.worktrees = [WT];

    await expect(h.candidate()).rejects.toThrow(
      '.worktrees/release is left from an earlier run: check it with git -C .worktrees/release status, ' +
        'then remove it with git worktree remove .worktrees/release; if git refuses because of leftover files, ' +
        "removing it with --force is the owner's decision. Then run sdlc release candidate again",
    );
    expect(h.git.lines()).toEqual(['ls-remote --tags origin refs/tags/v0.5.2 refs/tags/v0.5.2^{}', 'worktree list --porcelain']);
  });

  it('when .worktrees/release exists but git does not list it as a worktree, with its own message', async () => {
    const h = setup();
    members(h);
    h.git.add = { code: 128, stderr: "fatal: '.worktrees/release' already exists\n" };

    const error = await h.candidate().then(
      () => undefined,
      (caught: unknown) => caught as Error,
    );

    expect(error?.message).toBe(
      ".worktrees/release exists but git does not list it as a worktree (fatal: '.worktrees/release' already exists): " +
        'look at what is in it, then move or delete the directory yourself, and run sdlc release candidate again',
    );
    expect(h.git.lines('main').filter(line => line.startsWith('worktree remove'))).toEqual([]);
    expect(h.tracker.prs).toEqual([]);
  });

  it('when origin/main holds another version than the plan read, before a worktree is added', async () => {
    const h = setup();
    members(h);
    // The plan reads 0.5.2; by the time the candidate reads the fetched base it says 0.5.3.
    const recorded = h.ctx.git;
    h.ctx.git = async args => {
      if (args[0] === 'show') h.git.base['package.json'] = JSON.stringify({ version: '0.5.3' });
      return recorded(args);
    };

    await expect(h.candidate()).rejects.toThrow(/origin\/main moved.*run sdlc release candidate again/);
    expect(h.git.lines().some(line => line.startsWith('worktree add'))).toBe(false);
  });
});

describe('releaseCandidate on a new release branch', () => {
  it('fetches, builds release/v0.6.0 from origin/main in .worktrees/release, commits, pushes and removes the worktree', async () => {
    const h = setup();
    members(h);

    const result = await h.candidate();

    expect(changing(h)).toEqual([
      'main: fetch origin',
      `main: worktree add --detach .worktrees/release ${BASE}`,
      `release: checkout -b release/v0.6.0 ${BASE}`,
      'release: commit -m release: v0.6.0',
      'release: push origin release/v0.6.0',
      'main: worktree remove .worktrees/release',
    ]);
    expect(forced(h)).toEqual([]);
    expect(h.dirs).toEqual([WT]);
    expect(result).toMatchObject({ version: '0.6.0', base: BASE, gate: 'not configured', pr: { number: 41 } });
    expect(result).not.toHaveProperty('closedPr');
  });

  it('writes the new version and the changelog of origin/main with [Unreleased] under the version, dated today', async () => {
    const h = setup();
    members(h);

    await h.candidate();

    expect(JSON.parse(h.git.written['package.json']!)).toEqual({ name: 'shop', version: '0.6.0' });
    expect(h.git.written['CHANGELOG.md']).toBe(
      rebuildChangelog(CHANGELOG, {
        version: '0.6.0',
        date: '2026-12-10',
        members: [],
        file: 'CHANGELOG.md',
      }),
    );
    expect(h.git.written['CHANGELOG.md']).toContain('## [Unreleased]\n\n## [0.6.0] - 2026-12-10\n\n### Added\n\n- Search (#38)');
  });

  it('reads the version file through the plan reader and both files from the fetched base', async () => {
    const h = setup();
    members(h);

    await h.candidate();

    expect(h.reads).toEqual(['package.json']);
    expect(h.git.lines('main')).toEqual(
      expect.arrayContaining([`show ${BASE}:package.json`, `show ${BASE}:CHANGELOG.md`]),
    );
  });

  it('opens the PR into the default branch with the title and body, and puts the members in the milestone', async () => {
    const h = setup();
    members(h);

    const { pr } = await h.candidate();

    const created = h.tracker.prs.find(p => p.number === pr.number)!;
    expect(created).toMatchObject({ head: 'release/v0.6.0', baseRef: 'main', title: 'Release v0.6.0' });
    expect(created.body).toContain('Release: v0.6.0\n');
    expect(created.body).toContain(`Base: ${BASE}\n`);
    expect(created.body).toContain('Includes #38, #40\n');
    expect(created.body).toContain('no release gate configured');
    expect(created.body).not.toMatch(/related to/i);
    expect(created.body).not.toMatch(/^\s*[-*]?\s*scope\s*:/im);
    expect(pr.url).toBe(`https://github.test/pull/${pr.number}`);
    expect(h.tracker.milestones.map(m => m.title)).toEqual(['v0.6.0']);
    expect((await h.tracker.getIssue(38)).milestone?.title).toBe('v0.6.0');
  });

  it('takes the version given', async () => {
    const h = setup();
    members(h);

    const result = await h.candidate('1.0.0');

    expect(result.version).toBe('1.0.0');
    expect(h.git.lines('release')).toContain('push origin release/v1.0.0');
    expect(h.tracker.prs[0]).toMatchObject({ title: 'Release v1.0.0', head: 'release/v1.0.0' });
  });

  it('resets a local branch left by an earlier run that never pushed it', async () => {
    const h = setup();
    members(h);
    h.git.localBranch = true;

    await h.candidate();

    expect(h.git.lines('release')).toContain(`checkout -B release/v0.6.0 ${BASE}`);
  });

  it('resets a local branch left by a run whose push failed: only its own release commit is on it', async () => {
    const h = setup();
    members(h);
    h.git.localBranch = true;
    h.git.localCommits = [['1'.repeat(40), BASE, 'release: v0.6.0']];
    h.git.commitPaths['1'.repeat(40)] = ['package.json', 'CHANGELOG.md'];

    await h.candidate();

    expect(h.git.lines('release')).toContain(`log --format=%H%x00%P%x00%s ${BASE}..refs/heads/release/v0.6.0`);
    expect(h.git.lines('release')).toContain(`diff --name-only ${'1'.repeat(40)}^ ${'1'.repeat(40)}`);
    expect(h.git.lines('release')).toContain(`checkout -B release/v0.6.0 ${BASE}`);
  });

  it.each([[['package.json']], [['CHANGELOG.md']], [[]]])(
    'resets a local branch whose own release commit touches only a subset of the version file and the changelog: %j',
    async paths => {
      const h = setup();
      members(h);
      h.git.localBranch = true;
      h.git.localCommits = [['1'.repeat(40), BASE, 'release: v0.6.0']];
      h.git.commitPaths['1'.repeat(40)] = paths;

      await h.candidate();

      expect(h.git.lines('release')).toContain(`checkout -B release/v0.6.0 ${BASE}`);
    },
  );

  it('refuses a local branch whose release commit was amended by hand to change another file, and cleans up', async () => {
    const h = setup();
    members(h);
    h.git.localBranch = true;
    h.git.localCommits = [['1'.repeat(40), BASE, 'release: v0.6.0']];
    h.git.commitPaths['1'.repeat(40)] = ['package.json', 'CHANGELOG.md', 'src/a.ts'];

    await expect(h.candidate()).rejects.toThrow(
      /release\/v0\.6\.0 has 1 commit\(s\) that are not on .*: push it or delete it yourself, then run sdlc release candidate again/,
    );

    expect(h.git.lines('release')).toContain(`diff --name-only ${'1'.repeat(40)}^ ${'1'.repeat(40)}`);
    expect(h.git.lines().some(line => line.startsWith('checkout'))).toBe(false);
    expect(h.git.lines().some(line => line.startsWith('push'))).toBe(false);
    expect(h.git.lines('main')).toContain('worktree remove .worktrees/release');
    expect(h.tracker.prs).toEqual([]);
  });

  it('refuses a local branch with commits that are not on the start point, naming it and the count, and cleans up', async () => {
    const h = setup();
    members(h);
    h.git.localBranch = true;
    h.git.localCommits = [
      ['1'.repeat(40), '2'.repeat(40), 'release: v0.6.0'],
      ['2'.repeat(40), BASE, 'Fix a typo by hand'],
    ];
    h.git.commitPaths['1'.repeat(40)] = ['package.json', 'CHANGELOG.md'];

    await expect(h.candidate()).rejects.toThrow(
      /release\/v0\.6\.0 has 1 commit\(s\) that are not on .*: push it or delete it yourself, then run sdlc release candidate again/,
    );

    expect(h.git.lines('release')).toContain(`log --format=%H%x00%P%x00%s ${BASE}..refs/heads/release/v0.6.0`);
    expect(h.git.lines().some(line => line.startsWith('checkout'))).toBe(false);
    expect(h.git.lines().some(line => line.startsWith('push'))).toBe(false);
    expect(h.git.lines('main')).toContain('worktree remove .worktrees/release');
    expect(h.tracker.prs).toEqual([]);
  });

  it('makes no release commit when nothing changed, and still pushes', async () => {
    const h = setup();
    members(h);
    h.git.staged = false;

    const result = await h.candidate();

    expect(h.git.lines('release').some(line => line.startsWith('commit'))).toBe(false);
    expect(h.git.lines('release')).toContain('push origin release/v0.6.0');
    expect(result.pr.number).toBeGreaterThan(0);
  });
});

describe('releaseCandidate on a release branch that exists', () => {
  function existing(h: Harness): void {
    members(h);
    h.git.branch = {
      'package.json': `${JSON.stringify({ name: 'shop', version: '0.6.0' }, null, 2)}\n`,
      'CHANGELOG.md': rebuildChangelog(CHANGELOG, { version: '0.6.0', date: '2026-12-01', members: [] }),
    };
  }

  it('checks out the remote branch and merges origin/main into it, never forcing anything', async () => {
    const h = setup();
    existing(h);

    await h.candidate();

    expect(changing(h)).toEqual([
      'main: fetch origin',
      `main: worktree add --detach .worktrees/release ${BASE}`,
      'release: checkout -b release/v0.6.0 origin/release/v0.6.0',
      'release: merge --no-edit origin/main',
      'release: commit -m release: v0.6.0',
      'release: push origin release/v0.6.0',
      'main: worktree remove .worktrees/release',
    ]);
    expect(forced(h)).toEqual([]);
  });

  it('rebuilds the changelog from origin/main, so entries that landed since the last run are kept', async () => {
    const h = setup();
    existing(h);
    const moved = CHANGELOG.replace('- Search (#38)', '- Search (#38)\n- Facets (#41)');
    h.git.base['CHANGELOG.md'] = moved;

    await h.candidate();

    expect(h.git.written['CHANGELOG.md']).toBe(
      rebuildChangelog(moved, { version: '0.6.0', date: '2026-12-10', members: [], file: 'CHANGELOG.md' }),
    );
    expect(h.git.written['CHANGELOG.md']).toContain('- Facets (#41)');
  });

  it('resets a local branch that is equal to or behind origin/release/v0.6.0', async () => {
    const h = setup();
    existing(h);
    h.git.localBranch = true;

    await h.candidate();

    expect(h.git.lines('release')).toEqual(
      expect.arrayContaining([
        'log --format=%H%x00%P%x00%s origin/release/v0.6.0..refs/heads/release/v0.6.0',
        'checkout -B release/v0.6.0 origin/release/v0.6.0',
      ]),
    );
  });

  it('resets a local branch whose only extra commits are its own release commit and a merge of origin/main', async () => {
    const h = setup();
    existing(h);
    h.git.localBranch = true;
    const mainBefore = '3'.repeat(40);
    h.git.onDefault.add(mainBefore);
    h.git.localCommits = [
      ['1'.repeat(40), '2'.repeat(40), 'release: v0.6.0'],
      ['2'.repeat(40), `${'e'.repeat(40)} ${mainBefore}`, "Merge remote-tracking branch 'origin/main' into release/v0.6.0"],
    ];
    h.git.commitPaths['1'.repeat(40)] = ['package.json', 'CHANGELOG.md'];
    h.git.commitPaths['2'.repeat(40)] = [];

    await h.candidate();

    expect(h.git.lines('release')).toContain(`merge-base --is-ancestor ${mainBefore} origin/main`);
    expect(h.git.lines('release')).toContain(`diff-tree --cc --name-only --no-commit-id ${'2'.repeat(40)}`);
    expect(h.git.lines('release')).toContain('checkout -B release/v0.6.0 origin/release/v0.6.0');
  });

  it('resets a local branch whose merge of origin/main differs from both parents only in the changelog', async () => {
    const h = setup();
    existing(h);
    h.git.localBranch = true;
    const mainBefore = '3'.repeat(40);
    h.git.onDefault.add(mainBefore);
    h.git.localCommits = [
      ['2'.repeat(40), `${'e'.repeat(40)} ${mainBefore}`, "Merge remote-tracking branch 'origin/main' into release/v0.6.0"],
    ];
    h.git.commitPaths['2'.repeat(40)] = ['CHANGELOG.md'];

    await h.candidate();

    expect(h.git.lines('release')).toContain(`diff-tree --cc --name-only --no-commit-id ${'2'.repeat(40)}`);
    expect(h.git.lines('release')).toContain('checkout -B release/v0.6.0 origin/release/v0.6.0');
  });

  it('refuses a local branch whose merge of origin/main was settled by hand in another file, as the settlement would be lost', async () => {
    const h = setup();
    existing(h);
    h.git.localBranch = true;
    const mainBefore = '3'.repeat(40);
    h.git.onDefault.add(mainBefore);
    h.git.localCommits = [
      ['2'.repeat(40), `${'e'.repeat(40)} ${mainBefore}`, "Merge remote-tracking branch 'origin/main' into release/v0.6.0"],
    ];
    h.git.commitPaths['2'.repeat(40)] = ['CHANGELOG.md', 'src/a.ts'];

    await expect(h.candidate()).rejects.toThrow(
      /release\/v0\.6\.0 has 1 commit\(s\) that are not on origin\/release\/v0\.6\.0 and were not made by sdlc release candidate: push it or delete it yourself/,
    );

    expect(h.git.lines('release')).toContain(`diff-tree --cc --name-only --no-commit-id ${'2'.repeat(40)}`);
    expect(h.git.lines().some(line => line.startsWith('checkout'))).toBe(false);
    expect(h.git.lines().some(line => line.startsWith('merge '))).toBe(false);
    expect(h.git.lines().some(line => line.startsWith('push'))).toBe(false);
    expect(h.git.lines('main')).toContain('worktree remove .worktrees/release');
    expect(h.tracker.prs).toEqual([]);
  });

  it('refuses a local branch with a merge of a branch that is not on origin/main, as it would be lost', async () => {
    const h = setup();
    existing(h);
    h.git.localBranch = true;
    h.git.localCommits = [['2'.repeat(40), `${'e'.repeat(40)} ${'4'.repeat(40)}`, "Merge branch 'hotfix' into release/v0.6.0"]];

    await expect(h.candidate()).rejects.toThrow(/release\/v0\.6\.0 has 1 commit\(s\) that are not on origin\/release\/v0\.6\.0/);
    expect(h.git.lines().some(line => line.startsWith('checkout'))).toBe(false);
  });

  it('refuses a release commit of another version on the local branch', async () => {
    const h = setup();
    existing(h);
    h.git.localBranch = true;
    h.git.localCommits = [['1'.repeat(40), 'e'.repeat(40), 'release: v0.5.9']];

    await expect(h.candidate()).rejects.toThrow(/has 1 commit\(s\) that are not on/);
  });

  it('updates the open PR of the branch instead of opening a second one', async () => {
    const h = setup();
    existing(h);
    openReleasePr(h, 60, 'release/v0.6.0');

    const result = await h.candidate();

    expect(result.pr).toEqual({ number: 60, url: 'https://github.test/pull/60' });
    expect(h.tracker.prs).toHaveLength(1);
    expect(h.tracker.prs[0]).toMatchObject({ title: 'Release v0.6.0' });
    expect(h.tracker.prs[0]!.closed).toBeUndefined();
    expect(h.tracker.prs[0]!.body).toContain('Includes #38, #40');
    expect(h.order).not.toContain('createPr');
  });

  it('a re-run with the same version updates the PR the first run opened and opens no second one', async () => {
    const h = setup();
    members(h);
    const first = await h.candidate();
    h.git.branch = { ...h.git.base, ...h.git.written };
    h.git.calls = [];

    const second = await h.candidate();

    expect(second.pr).toEqual(first.pr);
    expect(h.tracker.prs).toHaveLength(1);
    expect(h.git.lines('release')).toContain('merge --no-edit origin/main');
  });

  it('settles a merge conflict in the release files with the content it writes anyway', async () => {
    const h = setup();
    existing(h);
    h.git.merge = { code: 1, unmerged: ['CHANGELOG.md', 'package.json'] };

    await h.candidate();

    const release = h.git.lines('release');
    expect(release).toEqual(
      expect.arrayContaining(['merge --no-edit origin/main', 'add -- package.json CHANGELOG.md', 'commit --no-edit']),
    );
    expect(release).not.toContain('merge --abort');
    expect(JSON.parse(h.git.written['package.json']!).version).toBe('0.6.0');
    expect(h.git.written['CHANGELOG.md']).toBe(
      rebuildChangelog(CHANGELOG, { version: '0.6.0', date: '2026-12-10', members: [], file: 'CHANGELOG.md' }),
    );
    expect(release).toContain('push origin release/v0.6.0');
  });

  it('aborts a merge that conflicts in any other file, removes the worktree and opens no PR', async () => {
    const h = setup();
    existing(h);
    h.git.merge = { code: 1, unmerged: ['CHANGELOG.md', 'src/app.ts'] };

    await expect(h.candidate()).rejects.toThrow(
      'merging origin/main into release/v0.6.0 failed: conflicts in CHANGELOG.md, src/app.ts; ' +
        'merge it on release/v0.6.0 by hand and push it, then run sdlc release candidate again',
    );

    expect(h.git.lines('release')).toContain('merge --abort');
    expect(h.git.lines().some(line => line.startsWith('push'))).toBe(false);
    expect(h.git.lines('main')).toContain('worktree remove .worktrees/release');
    expect(h.tracker.prs).toEqual([]);
  });
});

describe('releaseCandidate when the version changed', () => {
  it('opens a new branch and PR, then closes the old PR and comments on it naming the new one, keeping its branch', async () => {
    const h = setup();
    members(h);
    openReleasePr(h, 60, 'release/v0.5.3');

    const result = await h.candidate();

    expect(result.closedPr).toBe(60);
    expect(result.pr.number).not.toBe(60);
    const old = h.tracker.prs.find(pr => pr.number === 60)!;
    expect(old.closed).toBe(true);
    const comment = h.tracker.comments.find(c => c.issue === 60)!;
    expect(comment.body).toContain(`#${result.pr.number}`);
    expect(comment.body).toContain('release/v0.5.3');
    // The comment names a PR that exists, and comes after the close: a close that fails posts no comment to repeat.
    expect(h.order).toEqual(['createPr', 'updatePr', 'postComment']);
    expect(h.tracker.prs.find(pr => pr.number === result.pr.number)).toMatchObject({ head: 'release/v0.6.0' });
    expect(forced(h)).toEqual([]);
    expect(h.git.lines().some(line => line.includes('release/v0.5.3'))).toBe(false);
  });

  it('leaves alone an open PR whose head is not a release version branch', async () => {
    const h = setup();
    members(h);
    openReleasePr(h, 60, 'release/vnext');

    const result = await h.candidate();

    expect(result).not.toHaveProperty('closedPr');
    expect(h.tracker.prs.find(pr => pr.number === 60)!.closed).toBeUndefined();
  });
});

describe('releaseCandidate and the release gate', () => {
  it('without a quality block reports no release gate configured, runs nothing and passes', async () => {
    const h = setup();
    members(h);

    const result = await h.candidate();

    expect(result.gate).toBe('not configured');
    expect(h.runGate).not.toHaveBeenCalled();
  });

  it('runs the gate in the worktree on <previous tag>..HEAD and records a pass in the body', async () => {
    const h = setup(gatedCfg);
    members(h);

    const result = await h.candidate();

    expect(result.gate).toBe('passed');
    expect(h.runGate).toHaveBeenCalledWith('npm test');
    expect(h.git.lines('release')).toEqual(
      expect.arrayContaining([`describe --tags --abbrev=0 --match v* ${BASE}`, 'rev-parse --verify v0.5.2^{commit}']),
    );
    const body = h.tracker.prs[0]!.body;
    expect(body).toMatch(/passed/);
    expect(body).toContain('v0.5.2..HEAD');
  });

  it('runs the gate before the push, on the commit it pushes', async () => {
    const h = setup(gatedCfg);
    members(h);

    await h.candidate();

    const release = h.git.lines('release');
    expect(release.indexOf('commit -m release: v0.6.0')).toBeLessThan(release.indexOf('rev-parse HEAD'));
    expect(release.lastIndexOf('rev-parse HEAD')).toBeLessThan(release.indexOf('push origin release/v0.6.0'));
  });

  it('starts the range at the root commit when no v* tag is reachable', async () => {
    const h = setup(gatedCfg);
    members(h);
    h.git.tag = undefined;

    await h.candidate();

    expect(h.git.lines('release')).toContain(`rev-parse --verify ${ROOT_COMMIT}^{commit}`);
    expect(h.tracker.prs[0]!.body).toContain(`${ROOT_COMMIT.slice(0, 12)}..HEAD`);
  });

  it('still pushes and opens the PR when the gate fails, with failed in the body', async () => {
    const h = setup(gatedCfg);
    members(h);
    h.exits.push(1);

    const result = await h.candidate();

    expect(result.gate).toBe('failed');
    expect(h.git.lines('release')).toContain('push origin release/v0.6.0');
    expect(h.tracker.prs[0]!.body).toMatch(/failed.*npm test exited 1/);
  });
});

describe('releaseCandidate and release.setup', () => {
  const withSetup = (setupCommands: string[], config: Config = gatedCfg): Config => ({
    ...config,
    release: { versionFile: 'package.json', changelog: 'CHANGELOG.md', setup: setupCommands },
  });

  it('runs the setup commands in the worktree, in order, before the gate', async () => {
    const h = setup(withSetup(['npm ci', 'npm run build']));
    members(h);

    const result = await h.candidate();

    expect(result.gate).toBe('passed');
    expect(h.runGate.mock.calls.map(([command]) => command)).toEqual(['npm ci', 'npm run build', 'npm test']);
    expect(h.dirs).toEqual([WT]);
    // After the release commit, so setup runs on the tree the gate tests and the push sends.
    const release = h.git.lines('release');
    expect(release.indexOf('commit -m release: v0.6.0')).toBeLessThan(release.indexOf(`describe --tags --abbrev=0 --match v* ${BASE}`));
  });

  it('a failing setup command makes the gate failed with the reason, runs no further command, and still pushes and opens the PR', async () => {
    const h = setup(withSetup(['npm ci', 'npm run build']));
    members(h);
    h.exits.push(0, 2);

    const result = await h.candidate();

    expect(result.gate).toBe('failed');
    expect(result.gateSummary).toBe('failed: setup command npm run build exited 2');
    expect(h.runGate.mock.calls.map(([command]) => command)).toEqual(['npm ci', 'npm run build']);
    expect(h.git.lines('release')).toContain('push origin release/v0.6.0');
    expect(h.tracker.prs[0]!.body).toContain('- failed: setup command npm run build exited 2');
  });

  it('a setup command that cannot start makes the gate failed with the reason', async () => {
    const h = setup(withSetup(['npm ci']));
    members(h);
    h.runGate.mockRejectedValueOnce(new Error('spawn /bin/sh ENOENT'));

    const result = await h.candidate();

    expect(result.gate).toBe('failed');
    expect(result.gateSummary).toBe('failed: setup command npm ci could not run: spawn /bin/sh ENOENT');
  });

  it('skips setup without a quality block: no release gate configured', async () => {
    const h = setup(withSetup(['npm ci'], releaseCfg));
    members(h);

    const result = await h.candidate();

    expect(result.gate).toBe('not configured');
    expect(h.runGate).not.toHaveBeenCalled();
  });
});

describe('releaseCandidate when git fails', () => {
  it('a rejected push throws, removes the worktree and opens no PR', async () => {
    const h = setup();
    members(h);
    h.git.pushCode = 1;

    await expect(h.candidate()).rejects.toThrow(/git push origin release\/v0\.6\.0 failed/);
    expect(h.git.lines('main')).toContain('worktree remove .worktrees/release');
    expect(h.tracker.prs).toEqual([]);
  });

  it('names the worktree to remove when it cannot be removed after a failure', async () => {
    const h = setup();
    members(h);
    h.git.pushCode = 1;
    h.git.removeCode = 128;

    await expect(h.candidate()).rejects.toThrow(
      /push.*failed.*; \.worktrees\/release is left behind: check it with git -C \.worktrees\/release status, then remove it with git worktree remove \.worktrees\/release; if git refuses because of leftover files, removing it with --force is the owner's decision$/,
    );
    expect(h.git.lines().some(line => line.split(' ').includes('--force'))).toBe(false);
  });

  it('warns with the same advice when the worktree cannot be removed after a successful run', async () => {
    const h = setup();
    members(h);
    h.git.removeCode = 128;
    const warnings: string[] = [];
    h.ctx.err = text => warnings.push(text);

    await h.candidate();

    expect(warnings).toEqual([
      "warning: .worktrees/release could not be removed (fatal: '.worktrees/release' contains modified or untracked files): " +
        'check it with git -C .worktrees/release status, then remove it with git worktree remove .worktrees/release; ' +
        "if git refuses because of leftover files, removing it with --force is the owner's decision",
    ]);
  });

  it('a failed fetch throws before a worktree is added', async () => {
    const h = setup();
    members(h);
    h.git.fetchCode = 128;

    await expect(h.candidate()).rejects.toThrow(/git fetch origin failed/);
    expect(h.git.lines().some(line => line.startsWith('worktree add'))).toBe(false);
  });
});

describe('releasePrBody', () => {
  const input = {
    version: '0.6.0',
    base: BASE,
    members: [
      { issue: 38, title: 'Add search', type: 'feature', targets: ['npm'] },
      { issue: 40, title: 'Fix the cart', type: 'bugfix', targets: ['npm', 'web'] },
    ],
    groups: [{ issue: 100, title: 'Search overhaul', state: 'complete' as const, holding: [] }],
    gate: 'passed: release gate on v0.5.2..HEAD',
  };

  it('starts with the release, base and includes lines, then the members, the groups and the gate', () => {
    const body = releasePrBody(input);

    expect(body.split('\n').slice(0, 3)).toEqual(['Release: v0.6.0', `Base: ${BASE}`, 'Includes #38, #40']);
    expect(body).toContain('- #38 Add search (feature; waits on npm)');
    expect(body).toContain('- #40 Fix the cart (bugfix; waits on npm, web)');
    expect(body).toContain('- #100 Search overhaul: complete');
    expect(body).toContain('- passed: release gate on v0.5.2..HEAD');
  });

  it('never writes Related to nor a Scope line, so reconcile never records the release PR as a task PR', () => {
    const body = releasePrBody(input);

    expect(body).not.toMatch(/related to/i);
    expect(body).not.toMatch(/^\s*[-*]?\s*scope\s*:/im);
    expect(parsePrBody(body)).toMatchObject({ issues: [], scopeRecognized: true });
  });

  it('keeps titles and the gate text that look like the conventions off the start of a line', () => {
    const body = releasePrBody({
      ...input,
      members: [{ issue: 38, title: 'Related to #12\nScope: partial', type: 'feature', targets: ['npm'] }],
      groups: [{ issue: 100, title: 'Related to #13', state: 'inert', holding: [] }],
      gate: 'failed:\nRelated to #14\nScope: final',
    });

    expect(parsePrBody(body)).toMatchObject({ issues: [], scopeRecognized: true });
    expect(body.split('\n').filter(line => /^\s*[-*]?\s*(related|scope)/i.test(line))).toEqual([]);
  });

  it('writes no closing keyword nor issue reference from a title, so merging the release PR closes no issue', () => {
    const body = releasePrBody({
      ...input,
      members: [{ issue: 38, title: 'Fixes #13 and closes #14', type: 'bugfix', targets: ['npm'] }],
      groups: [{ issue: 100, title: 'Resolves #15 and owner/repo#16', state: 'complete', holding: [] }],
    });

    expect(body).not.toMatch(/\b(close[sd]?|fix(e[sd])?|resolve[sd]?)\s+#\d+/i);
    expect(body).not.toMatch(/#1[3-6]\b/);
    expect(body).toContain('- #38 F\u2060ixes');
    expect(parsePrBody(body)).toMatchObject({ issues: [], scopeRecognized: true });
  });

  it.each([
    'Fixes https://github.com/owner/repo/issues/13',
    'closes: https://github.com/owner/repo/issues/13',
    'RESOLVED owner/repo#13',
    'fix GH-13',
  ])('writes no closing keyword GitHub would read from the title %j', title => {
    const body = releasePrBody({
      ...input,
      members: [{ issue: 38, title, type: 'bugfix', targets: ['npm'] }],
      groups: [{ issue: 100, title, state: 'complete', holding: [] }],
    });

    expect(body).not.toMatch(/\b(close[sd]?|fix(e[sd])?|resolve[sd]?)\b/i);
    expect(body.replace(/\u2060/g, '')).toContain(title);
  });

  it('leaves a keyword with no issue reference after it, and words that only contain one, as they are', () => {
    const body = releasePrBody({
      ...input,
      members: [{ issue: 38, title: 'Fix the cart; prefix fixtures for closeness', type: 'bugfix', targets: ['npm'] }],
    });

    expect(body).toContain('- #38 Fix the cart; prefix fixtures for closeness');
  });
});
