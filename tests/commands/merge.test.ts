import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildProgram } from '../../src/cli.js';
import type { CommandContext } from '../../src/commands/context.js';
import { agentMerge, describeMerge } from '../../src/commands/merge.js';
import { loadConfig, typeRegistry, type Config } from '../../src/config/schema.js';
import { applyEvent, newTask } from '../../src/core/stateMachine.js';
import type { TaskState } from '../../src/core/types.js';
import { isQueueableCommandPath } from '../../src/outbox/outbox.js';
import { AGENT_MAIN_YAML, VALID_CONFIG_PATH, VALID_CONFIG_YAML } from '../support/agentMergeMain.js';
import { FakeTracker } from '../support/fakeTracker.js';
import { READY } from '../support/ready.js';

const NOW = '2026-06-01T00:00:00.000Z';
const APPROVED = '2026-05-01T00:00:00.000Z';
const H = 'c'.repeat(40);
const VALID_YAML = VALID_CONFIG_PATH;
const base = loadConfig(VALID_YAML);
const BASE_YAML = VALID_CONFIG_YAML;
const MAIN_YAML = AGENT_MAIN_YAML;
const agentCfg: Config = {
  ...base,
  mode: 'enforce',
  mergePolicy: 'agent_when_green',
  merge: { riskPaths: ['infra/**'], securityPaths: [] },
};
const feature = typeRegistry(base).get('feature')!;

/** Feature #7, pulled past an approved plan with the `READY` block, with a passed gate run at `H`. */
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

/** The error `run` rejects with; fails the test when it resolves. */
const refusal = (run: Promise<unknown>): Promise<Error> =>
  run.then(
    () => {
      throw new Error('expected a refusal');
    },
    (error: unknown) => error as Error,
  );

/** The main checkouts `setup` made; removed after each test. */
const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(options: { cfg?: Config; state?: TaskState; files?: string[]; mainConfig?: string | null } = {}) {
  const cfg = options.cfg ?? agentCfg;
  const tracker = new FakeTracker();
  // `null`: no sdlc.config.yaml on the default branch.
  if (options.mainConfig !== null) tracker.defaultBranchFiles.set('sdlc.config.yaml', options.mainConfig ?? MAIN_YAML);
  tracker.owners = [...cfg.owners];
  tracker.seedTask(options.state ?? pulledTask());
  tracker.prs.push({
    number: 12,
    issue: 7,
    url: 'https://github.test/pull/12',
    merged: false,
    baseRef: 'main',
    body: 'Related to #7\nScope: final\nTargets: web',
    headSha: H,
  });
  tracker.prFiles.set(12, options.files ?? ['src/search.ts']);
  const out: unknown[] = [];
  const err: string[] = [];
  // The main checkout, whose .sdlc/cache/ holds the gaps the hooks logged and `sdlc sync` has not flushed yet.
  const repoRoot = mkdtempSync(join(tmpdir(), 'sdlc-merge-'));
  tempDirs.push(repoRoot);
  const ctx: CommandContext = { tracker, cfg, now: () => NOW, out: data => out.push(data), err: text => err.push(text), repoRoot };
  const state = async () => (await tracker.getTask(7)).state;
  const body = async () => (await tracker.getTask(7)).stateCommentBody;
  /** Writes `lines` (objects as JSON, strings as they are) to the cache file `file` of the main checkout. */
  const logLocally = (file: string, lines: unknown[]) => {
    mkdirSync(join(repoRoot, '.sdlc', 'cache'), { recursive: true });
    writeFileSync(join(repoRoot, '.sdlc', 'cache', file), lines.map(line => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n') + '\n');
  };
  return { tracker, ctx, out, err, state, body, repoRoot, logLocally };
}

describe('agentMerge', () => {
  it('turns auto-merge on at the checked head when every gate is met', async () => {
    const h = setup();

    const result = await agentMerge(h.ctx, 7, { pr: 12 });

    expect(result).toMatchObject({ issue: 7, pr: 12, head: H, outcome: 'auto_merge' });
    expect(h.tracker.autoMerges).toEqual([{ pr: 12, expectedHeadOid: H, mergeMethod: 'merge' }]);
    const saved = await h.state();
    expect(saved.status).toBe('in_review');
    expect(saved.waitingOn).toBe('external');
    expect(saved.prs[0]?.autoMergeHead).toBe(H);
    expect(result.state).toEqual(saved);
  });

  it('does not hand over twice a task already in review', async () => {
    const type = feature;
    const handedOver = applyEvent(
      pulledTask(),
      { kind: 'review_handoff', pr: 12, scope: 'final', targets: ['web'] },
      type,
      APPROVED,
    );
    const h = setup({ state: handedOver });

    const result = await agentMerge(h.ctx, 7, { pr: 12 });

    expect(result.outcome).toBe('auto_merge');
    const saved = await h.state();
    expect(saved.prs).toHaveLength(1);
    expect(saved.prs[0]).toMatchObject({ number: 12, scope: 'final', autoMergeHead: H });
  });

  it('reports a PR GitHub merged at once', async () => {
    const h = setup();
    h.tracker.mergeNow.add(12);

    const result = await agentMerge(h.ctx, 7, { pr: 12 });

    expect(result.outcome).toBe('merged');
    expect(h.tracker.autoMerges).toHaveLength(1);
  });

  it.each(['enforce', 'observe'] as const)('refuses missing gates in %s mode and writes nothing', async mode => {
    const h = setup({
      cfg: { ...agentCfg, mode },
      state: pulledTask({ evidence: [] }),
      files: ['src/search.ts', 'src/other.ts'],
    });
    const before = await h.body();

    const error = await refusal(agentMerge(h.ctx, 7, { pr: 12 }));

    expect(error.message).toContain('PR #12 of #7 was not merged; nothing was written:');
    expect(error.message).toContain('  - no review evidence for ');
    expect(error.message).toContain("  - files outside the plan's touch list: src/other.ts");
    expect(h.tracker.writes).toBe(0);
    expect(h.tracker.autoMerges).toEqual([]);
    expect(await h.body()).toBe(before);
    expect((await h.state()).gaps ?? []).not.toContainEqual(expect.objectContaining({ rule: 'gate-not-passed' }));
  });

  it("leaves a risk-path PR to the owner and writes nothing", async () => {
    const h = setup({
      state: pulledTask({ stages: { planning: { ...pulledTask().stages.planning!, ready: { ...READY, touch: ['src', 'infra'] } } } }),
      files: ['infra/main.tf'],
    });

    const result = await agentMerge(h.ctx, 7, { pr: 12 });

    expect(result.outcome).toBe('owner');
    expect(result.owner).toEqual(['PR #12 touches risk paths: infra/main.tf']);
    expect(result.state).toBeUndefined();
    expect(h.tracker.writes).toBe(0);
    expect(h.tracker.autoMerges).toEqual([]);
  });

  it('refuses a risk-path PR with a missing gate and lists the risk line too', async () => {
    const h = setup({ state: pulledTask({ evidence: [] }), files: ['infra/main.tf'] });

    await expect(agentMerge(h.ctx, 7, { pr: 12 })).rejects.toThrow('  - PR #12 touches risk paths: infra/main.tf');
    expect(h.tracker.writes).toBe(0);
  });

  it('refuses a branch with no required status check', async () => {
    const h = setup();
    h.tracker.mergeSettings.requiredChecks = 0;

    await expect(agentMerge(h.ctx, 7, { pr: 12 })).rejects.toThrow('has no required status check');
    expect(h.tracker.writes).toBe(0);
    expect(h.tracker.autoMerges).toEqual([]);
  });

  it('refuses when the default branch says owner_only, whatever the checkout says, before reading the task', async () => {
    const h = setup({ mainConfig: BASE_YAML });
    h.tracker.failNext('getTask');

    await expect(agentMerge(h.ctx, 7, { pr: 12 })).rejects.toThrow(
      'sdlc merge needs merge_policy: agent_when_green in sdlc.config.yaml on main (it is owner_only there); the owner merges',
    );
    expect(h.tracker.writes).toBe(0);
    expect(h.tracker.autoMerges).toEqual([]);
  });

  it('goes by the default branch when the checkout says owner_only and main says agent_when_green', async () => {
    const h = setup({ cfg: { ...base, mode: 'enforce' } });

    const result = await agentMerge(h.ctx, 7, { pr: 12 });

    expect(result.outcome).toBe('auto_merge');
    expect(h.tracker.autoMerges).toHaveLength(1);
  });

  it("takes the risk paths from the default branch, not from the checkout", async () => {
    const h = setup({
      cfg: { ...agentCfg, merge: { riskPaths: [], securityPaths: [] } },
      state: pulledTask({ stages: { planning: { ...pulledTask().stages.planning!, ready: { ...READY, touch: ['src', 'infra'] } } } }),
      files: ['infra/main.tf'],
    });

    const result = await agentMerge(h.ctx, 7, { pr: 12 });

    expect(result).toMatchObject({ outcome: 'owner', owner: ['PR #12 touches risk paths: infra/main.tf'] });
    expect(h.tracker.writes).toBe(0);
  });

  it('takes the security paths from the default branch', async () => {
    const h = setup({
      cfg: { ...agentCfg, merge: { riskPaths: [], securityPaths: [] } },
      mainConfig: `${BASE_YAML}merge_policy: agent_when_green\nmerge:\n  security_paths: ["src/**"]\n`,
    });

    const error = await refusal(agentMerge(h.ctx, 7, { pr: 12 }));

    expect(error.message).toContain('touches security paths (src/search.ts)');
    expect(h.tracker.writes).toBe(0);
  });

  it.each([
    ['missing', null, 'there is no sdlc.config.yaml on main'],
    ['invalid', 'version: 2\n', 'sdlc.config.yaml on main is not a valid config'],
  ])('refuses when the config on the default branch is %s, and writes nothing', async (_name, mainConfig, line) => {
    const h = setup({ mainConfig });

    const error = await refusal(agentMerge(h.ctx, 7, { pr: 12 }));

    expect(error.message).toContain('PR #12 of #7 was not merged; nothing was written:');
    expect(error.message).toContain(`  - ${line}`);
    expect(h.tracker.writes).toBe(0);
    expect(h.tracker.autoMerges).toEqual([]);
  });

  it('refuses when the config on the default branch cannot be read', async () => {
    const h = setup();
    h.tracker.failNext('readDefaultBranchFile');

    const error = await refusal(agentMerge(h.ctx, 7, { pr: 12 }));

    expect(error.message).toContain('  - cannot read sdlc.config.yaml on main: FakeTracker.readDefaultBranchFile failed');
    expect(h.tracker.writes).toBe(0);
  });

  it('refuses a run with an explicit --config before reading anything', async () => {
    const h = setup();
    h.ctx.explicitConfig = true;
    h.tracker.failNext('readDefaultBranchFile');

    await expect(agentMerge(h.ctx, 7, { pr: 12 })).rejects.toThrow(
      'sdlc merge does not take --config: it reads merge_policy and the merge block from sdlc.config.yaml on main; run it without --config',
    );
    expect(h.tracker.writes).toBe(0);
  });

  it.each([
    ['sdlc.config.yaml'],
    ['.github/workflows/ci.yml'],
    ['.sdlc/hooks/run.mjs'],
    ['.claude/settings.json'],
    ['.SDLC/githooks/pre-push'],
  ])('leaves a PR that changes %s to the owner, whatever the config says', async file => {
    const h = setup({
      state: pulledTask({ stages: { planning: { ...pulledTask().stages.planning!, ready: { ...READY, touch: ['src', file] } } } }),
      files: ['src/search.ts', file],
    });

    const result = await agentMerge(h.ctx, 7, { pr: 12 });

    expect(result.outcome).toBe('owner');
    expect(result.owner).toEqual([`PR #12 changes files only the owner merges: ${file}`]);
    expect(h.tracker.writes).toBe(0);
    expect(h.tracker.autoMerges).toEqual([]);
  });

  it('leaves a PR that changes a custom agent definition under .sdlc/agents/custom/ to the owner and writes nothing', async () => {
    const h = setup({
      state: pulledTask({ stages: { planning: { ...pulledTask().stages.planning!, ready: { ...READY, touch: ['src', '.sdlc/agents/custom'] } } } }),
      files: ['.sdlc/agents/custom/x.md'],
    });

    const result = await agentMerge(h.ctx, 7, { pr: 12 });

    expect(result.outcome).toBe('owner');
    expect(result.owner).toEqual(['PR #12 changes files only the owner merges: .sdlc/agents/custom/x.md']);
    expect(result.state).toBeUndefined();
    expect(h.tracker.writes).toBe(0);
    expect(h.tracker.autoMerges).toEqual([]);
  });

  it('lists the handoff refusal of a task in Backlog', async () => {
    const h = setup({ state: pulledTask({ status: 'backlog' }) });

    await expect(agentMerge(h.ctx, 7, { pr: 12 })).rejects.toThrow(
      '  - #7 is in Backlog: start a phase first with "sdlc stage start 7 <phase>"',
    );
    expect(h.tracker.writes).toBe(0);
  });

  it('refuses a PR that is not linked, has a bad scope, merged already, or targets another branch', async () => {
    const h = setup();
    Object.assign(h.tracker.prs[0]!, { body: 'Related to #9\nScope: maybe', merged: true, baseRef: 'develop' });

    const error = await refusal(agentMerge(h.ctx, 7, { pr: 12 }));

    expect(error.message).toContain('  - PR #12 is not linked to #7 (add "Related to #7" to its body)');
    expect(error.message).toContain('  - PR #12 has a "Scope:" line with no recognised value');
    expect(error.message).toContain('  - PR #12 is merged already: run "sdlc reconcile --issue 7"');
    expect(error.message).toContain('  - PR #12 targets develop, not main');
    expect(h.tracker.writes).toBe(0);
  });

  it('refuses while gaps of the task, or of no task, are only in the local log, and writes nothing', async () => {
    const h = setup();
    const logged = (extra: object) => ({ at: NOW, rule: 'subagent-tier', text: 't', harness: 'claude', blocked: false, ...extra });
    h.logLocally('gaps.jsonl', [logged({ issue: 7 }), logged({ issue: 8 }), 'not json', { issue: 7 }]);
    h.logLocally('gaps.jsonl.syncing', [logged({ rule: 'force-push' })]);

    const error = await refusal(agentMerge(h.ctx, 7, { pr: 12 }));

    expect(error.message).toContain('  - 2 gap(s) for #7 are only in the local log: run "sdlc sync", then "sdlc merge" again');
    expect(h.tracker.writes).toBe(0);
    expect(h.tracker.autoMerges).toEqual([]);
  });

  it('goes ahead when the local log holds only gaps of other tasks', async () => {
    const h = setup();
    h.logLocally('gaps.jsonl', [{ at: NOW, rule: 'force-push', text: 't', harness: 'claude', blocked: false, issue: 8 }]);

    expect((await agentMerge(h.ctx, 7, { pr: 12 })).outcome).toBe('auto_merge');
  });

  it('refuses when the local log cannot be read', async () => {
    const h = setup();
    mkdirSync(join(h.repoRoot, '.sdlc', 'cache', 'gaps.jsonl'), { recursive: true });

    const error = await refusal(agentMerge(h.ctx, 7, { pr: 12 }));

    expect(error.message).toMatch(/ {2}- cannot read the local gap log \.sdlc\/cache\/gaps\.jsonl: .*EISDIR/);
    expect(h.tracker.writes).toBe(0);
  });

  it('refuses when there is no main checkout to read the local log from', async () => {
    const h = setup();
    delete h.ctx.repoRoot;

    const error = await refusal(agentMerge(h.ctx, 7, { pr: 12 }));

    expect(error.message).toContain('  - cannot read the local gap log: no main checkout (run sdlc merge inside the repository)');
    expect(h.tracker.writes).toBe(0);
  });

  it("leaves a release PR that an agent edited to look like a task PR to the owner", async () => {
    const h = setup();
    h.tracker.prs[0]!.body = `Release: v1.2.0\nBase: ${'b'.repeat(40)}\nIncludes #7\n\nRelated to #7\nScope: final\nTargets: web\n`;

    const result = await agentMerge(h.ctx, 7, { pr: 12 });

    expect(result).toMatchObject({ outcome: 'owner', owner: ["a release PR is the owner's merge"] });
    expect(h.tracker.writes).toBe(0);
    expect(h.tracker.autoMerges).toEqual([]);
  });

  it('tells the agent to hand nothing over for a release PR', () => {
    const line = describeMerge({ issue: 7, pr: 12, head: H, outcome: 'owner', owner: ["a release PR is the owner's merge"] });

    expect(line).toBe("PR #12 of #7 is the owner's merge: a release PR is the owner's merge. The owner merges it; hand nothing over.");
    expect(line).not.toContain('sdlc review handoff');
  });

  it('leaves a PR from a release branch to the owner, whatever its body says', async () => {
    const h = setup();
    h.tracker.prs[0]!.head = 'release/v1.2.0';

    const result = await agentMerge(h.ctx, 7, { pr: 12 });

    expect(result).toMatchObject({ outcome: 'owner', owner: ["a release PR is the owner's merge"] });
    expect(h.tracker.writes).toBe(0);
  });

  it("refuses when the config's default branch is not the one GitHub names, before trusting the config read there", async () => {
    const h = setup({ cfg: { ...agentCfg, github: { ...agentCfg.github, defaultBranch: 'staging' } } });
    h.tracker.prs[0]!.baseRef = 'staging';

    const error = await refusal(agentMerge(h.ctx, 7, { pr: 12 }));

    expect(error.message).toContain(
      '  - the default branch on GitHub is main, but sdlc.config.yaml says staging: sdlc merge reads the merge policy from the default branch',
    );
    expect(h.tracker.writes).toBe(0);
    expect(h.tracker.autoMerges).toEqual([]);
  });

  it('refuses when GitHub does not say which branch is the default', async () => {
    const h = setup();
    delete h.tracker.mergeSettings.defaultBranch;
    h.tracker.mergeSettings.unreadable = ['repository (HTTP 502)'];

    const error = await refusal(agentMerge(h.ctx, 7, { pr: 12 }));

    expect(error.message).toContain('  - cannot read the default branch from the repository settings (repository (HTTP 502))');
    expect(h.tracker.writes).toBe(0);
  });

  it('refuses a PR that does not exist', async () => {
    const h = setup();

    await expect(agentMerge(h.ctx, 7, { pr: 99 })).rejects.toThrow('PR #99 was not found');
    expect(h.tracker.writes).toBe(0);
  });

  it('does not retry a failed enable and writes no state', async () => {
    const h = setup();
    h.tracker.failNext('enableAutoMerge');

    await expect(agentMerge(h.ctx, 7, { pr: 12 })).rejects.toThrow('enableAutoMerge failed for #7');
    expect(h.tracker.autoMerges).toEqual([]);
    expect(h.tracker.writes).toBe(0);
  });

  it('says auto-merge is on when the state write fails after the enable', async () => {
    const h = setup();
    const before = await h.body();
    h.tracker.failNext('writeState');

    const error = await refusal(agentMerge(h.ctx, 7, { pr: 12 }));

    expect(error.message).toContain(`auto-merge is on for PR #12 at ${H}, but the state of #7 was not saved.`);
    expect(error.message).toContain('If the gates no longer hold, run "gh pr merge --disable-auto 12" now;');
    expect(error.message).toContain('otherwise run "sdlc merge 7 --pr 12" again');
    expect(h.tracker.autoMerges).toHaveLength(1);
    expect(await h.body()).toBe(before);
  });

  it('says auto-merge is on when a step after the state write fails', async () => {
    const h = setup();
    h.tracker.failNext('syncFields');

    const error = await refusal(agentMerge(h.ctx, 7, { pr: 12 }));

    expect(error.message).toContain(`auto-merge is on for PR #12 at ${H} and the state of #7 is saved, but a later step failed:`);
    expect(error.message).toContain('syncFields failed for #7');
    expect(error.message).toContain('If the gates no longer hold, run "gh pr merge --disable-auto 12".');
    expect(h.tracker.autoMerges).toHaveLength(1);
    expect((await h.state()).prs[0]?.autoMergeHead).toBe(H);
  });

  it('says the PR was merged when the state write fails after GitHub merged it at once', async () => {
    const h = setup();
    h.tracker.mergeNow.add(12);
    h.tracker.failNext('writeState');

    await expect(agentMerge(h.ctx, 7, { pr: 12 })).rejects.toThrow(
      `PR #12 was merged at ${H}, but the state of #7 was not saved: run "sdlc reconcile --issue 7"`,
    );
  });

  it('records the auto-merge on a task already in review with another PR', async () => {
    const inReview = applyEvent(pulledTask(), { kind: 'review_handoff', pr: 11, scope: 'partial', targets: ['web'] }, feature, APPROVED);
    const h = setup({ state: inReview });

    const result = await agentMerge(h.ctx, 7, { pr: 12 });

    expect(result.outcome).toBe('auto_merge');
    const saved = await h.state();
    expect(saved.status).toBe('in_review');
    expect(saved.prs.map(record => record.number)).toEqual([11, 12]);
    expect(saved.prs[1]).toMatchObject({ number: 12, scope: 'final', autoMergeHead: H });
  });

  it('refuses a PR whose Targets: line names an unknown target', async () => {
    const h = setup();
    h.tracker.prs[0]!.body = 'Related to #7\nScope: final\nTargets: web, moon';

    const error = await refusal(agentMerge(h.ctx, 7, { pr: 12 }));

    expect(error.message).toContain('  - Unknown target "moon" (configured targets: web, api)');
    expect(h.tracker.writes).toBe(0);
    expect(h.tracker.autoMerges).toEqual([]);
  });
});

describe('sdlc merge', () => {
  let exitCode: typeof process.exitCode;
  beforeEach(() => {
    exitCode = process.exitCode;
  });
  afterEach(() => {
    process.exitCode = exitCode;
  });

  it('is a command with --pr and --json that is never queued', () => {
    const merge = buildProgram({ makeContext: () => setup().ctx }).commands.find(c => c.name() === 'merge');

    expect(merge).toBeDefined();
    expect(merge!.options.map(o => o.long)).toEqual(expect.arrayContaining(['--pr', '--json']));
    expect(isQueueableCommandPath('merge')).toBe(false);
  });

  it('prints the auto-merge line', async () => {
    const h = setup();

    await buildProgram({ makeContext: () => h.ctx }).parseAsync(['merge', '7', '--pr', '12'], { from: 'user' });

    expect(h.out).toEqual([
      `PR #12 of #7: auto-merge is on at ${H.slice(0, 12)}; GitHub merges it once the required checks pass`,
    ]);
    expect(process.exitCode).toBe(exitCode);
  });

  it("prints the owner line and exits 0", async () => {
    const h = setup({
      state: pulledTask({ stages: { planning: { ...pulledTask().stages.planning!, ready: { ...READY, touch: ['infra'] } } } }),
      files: ['infra/main.tf'],
    });

    await buildProgram({ makeContext: () => h.ctx }).parseAsync(['merge', '7', '--pr', '12'], { from: 'user' });

    expect(h.out).toEqual([
      'PR #12 of #7 is the owner\'s merge: PR #12 touches risk paths: infra/main.tf. Hand it over with "sdlc review handoff 7 --pr 12" and wait.',
    ]);
    expect(process.exitCode).toBe(exitCode);
  });

  it('exits 1 on a refusal', async () => {
    const h = setup({ state: pulledTask({ evidence: [] }) });

    await buildProgram({ makeContext: () => h.ctx }).parseAsync(['merge', '7', '--pr', '12'], { from: 'user' });

    expect(process.exitCode).toBe(1);
    expect(h.err.join('\n')).toContain('PR #12 of #7 was not merged; nothing was written:');
  });

  it('refuses a run with --config through the real context, before any gh call', async () => {
    const out: unknown[] = [];
    const err: string[] = [];

    await buildProgram({ out: text => out.push(text), err: text => err.push(text) }).parseAsync(
      ['--config', VALID_YAML, 'merge', '7', '--pr', '12'],
      { from: 'user' },
    );

    expect(process.exitCode).toBe(1);
    expect(err.join('\n')).toContain('sdlc merge does not take --config');
    expect(out).toEqual([]);
  });

  it('prints the result as JSON with --json', async () => {
    const h = setup();

    await buildProgram({ makeContext: () => h.ctx }).parseAsync(['merge', '7', '--pr', '12', '--json'], { from: 'user' });

    expect(JSON.parse(h.out[0] as string)).toMatchObject({ issue: 7, pr: 12, head: H, outcome: 'auto_merge' });
  });
});
