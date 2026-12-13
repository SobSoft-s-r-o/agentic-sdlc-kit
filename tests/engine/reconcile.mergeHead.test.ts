import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { CommandContext } from '../../src/commands/context.js';
import { loadConfig, typeRegistry } from '../../src/config/schema.js';
import { newTask } from '../../src/core/stateMachine.js';
import type { PrRecord, TaskState } from '../../src/core/types.js';
import { reconcile } from '../../src/engine/reconcile.js';
import { FakeTracker } from '../support/fakeTracker.js';

const cfg = loadConfig(join(dirname(fileURLToPath(import.meta.url)), '../fixtures/config/valid.yaml'));
const types = typeRegistry(cfg);

const T0 = '2026-03-01T00:00:00.000Z';
const ENABLED = '2026-03-10T00:00:00.000Z';
const MERGED = '2026-03-15T00:00:00.000Z';
const CHECKED = 'a'.repeat(40);
const PUSHED = 'b'.repeat(40);
const MERGE_SHA = 'c'.repeat(40);
const GAP_TEXT = `PR #51 merged at ${'b'.repeat(12)}, but sdlc merge checked ${'a'.repeat(12)}: code was pushed after the gates`;

function setup() {
  const tracker = new FakeTracker();
  tracker.owners = [...cfg.owners];
  tracker.agents = [...cfg.agents];
  let tick = 0;
  const ctx: CommandContext = {
    tracker,
    cfg,
    now: () => new Date(Date.UTC(2026, 5, 1, 0, 0, ++tick)).toISOString(),
    out: () => undefined,
    err: () => undefined,
  };
  return { tracker, ctx };
}
type Harness = ReturnType<typeof setup>;

/** A task of `type` handed over with PR 51, as `sdlc merge` leaves it: auto-merge on for `pr`, waiting on GitHub. */
function autoMerging(type: string, pr: Partial<PrRecord> = {}, overrides: Partial<TaskState> = {}): TaskState {
  return {
    ...newTask({ issue: 1, type: types.get(type)!, summary: 'Add search', now: T0 }),
    phase: 'review',
    status: 'in_review',
    waitingOn: 'external',
    targets: type === 'feature' ? ['web'] : [],
    prs: [{ number: 51, scope: 'final', autoMergeHead: CHECKED, autoMergeAt: ENABLED, ...pr }],
    ...overrides,
  };
}

function mergedPr(h: Harness, headSha: string, body = 'Related to #1\nScope: final'): void {
  h.tracker.prs.push({
    issue: 1,
    number: 51,
    url: 'https://github.test/pull/51',
    merged: true,
    mergeSha: MERGE_SHA,
    mergedAt: MERGED,
    baseRef: 'main',
    headSha,
    body,
  });
}

const stateOf = async (h: Harness) => (await h.tracker.getTask(1)).state;
const rules = (state: TaskState) => (state.gaps ?? []).map(gap => gap.rule);

describe('reconcile: a push after the merge gates', () => {
  it('records merge-head-changed before the merge, and the task still awaits deployment', async () => {
    const h = setup();
    h.tracker.seedTask(autoMerging('feature'));
    mergedPr(h, PUSHED);

    const result = await reconcile(h.ctx, {});

    expect(result.errors).toBe(0);
    const state = await stateOf(h);
    expect(state.gaps).toEqual([
      { at: MERGED, rule: 'merge-head-changed', text: GAP_TEXT, harness: 'cli', blocked: false },
    ]);
    expect(state).toMatchObject({
      status: 'awaiting_deployment',
      phase: 'delivery',
      waitingOn: 'external',
      pendingTargets: ['web'],
      finalMergedAt: MERGED,
    });
    expect(state.prs).toEqual([
      { number: 51, scope: 'final', autoMergeHead: CHECKED, autoMergeAt: ENABLED, mergeSha: MERGE_SHA },
    ]);
    const kinds = result.actions.map(action => action.kind);
    expect(kinds).toContain('gap_recorded');
    expect(kinds.indexOf('gap_recorded')).toBeLessThan(kinds.indexOf('pr_merged'));
    expect(result.actions).toContainEqual({ issue: 1, kind: 'gap_recorded', detail: 'PR #51: merge-head-changed' });
  });

  it('adds no second gap on the next run: the merge is recorded, so the PR is skipped', async () => {
    const h = setup();
    h.tracker.seedTask(autoMerging('feature'));
    mergedPr(h, PUSHED);
    await reconcile(h.ctx, {});

    const again = await reconcile(h.ctx, {});

    expect(again.actions.map(action => action.kind)).not.toContain('gap_recorded');
    expect(rules(await stateOf(h))).toEqual(['merge-head-changed']);
  });

  it('records the gap on a task that is done by the merge, too', async () => {
    const h = setup();
    h.tracker.seedTask(autoMerging('tooling'));
    mergedPr(h, PUSHED);

    await reconcile(h.ctx, {});

    const state = await stateOf(h);
    expect(state).toMatchObject({ status: 'done', outcome: 'completed' });
    expect(rules(state)).toEqual(['merge-head-changed']);
  });

  it('records it for a partial PR, and the task goes back to waiting on the agent', async () => {
    const h = setup();
    h.tracker.seedTask(autoMerging('feature', { scope: 'partial' }));
    mergedPr(h, PUSHED, 'Related to #1\nScope: partial');

    await reconcile(h.ctx, {});

    const state = await stateOf(h);
    expect(rules(state)).toEqual(['merge-head-changed']);
    expect(state).toMatchObject({ status: 'in_review', phase: 'review', waitingOn: 'agent' });
    expect(h.tracker.fields.get(1)).toMatchObject({ waitingOn: 'Agent' });
  });

  it('puts a partial PR merged at the checked head back to waiting on the agent, with no gap', async () => {
    const h = setup();
    h.tracker.seedTask(autoMerging('feature', { scope: 'partial' }));
    mergedPr(h, CHECKED, 'Related to #1\nScope: partial');

    await reconcile(h.ctx, {});

    const state = await stateOf(h);
    expect(state.gaps ?? []).toEqual([]);
    expect(state).toMatchObject({ status: 'in_review', waitingOn: 'agent' });
  });

  it('records no gap when the merged head is the checked one, whatever its case', async () => {
    const h = setup();
    h.tracker.seedTask(autoMerging('feature', { autoMergeHead: CHECKED.toUpperCase() }));
    mergedPr(h, CHECKED);

    const result = await reconcile(h.ctx, {});

    expect(result.actions.map(action => action.kind)).not.toContain('gap_recorded');
    const state = await stateOf(h);
    expect(state.gaps ?? []).toEqual([]);
    expect(state.status).toBe('awaiting_deployment');
  });

  it('records no gap for an owner merge: the PR has no auto-merge head', async () => {
    const h = setup();
    h.tracker.seedTask(
      autoMerging('feature', {}, { waitingOn: 'owner', prs: [{ number: 51, scope: 'final' }] }),
    );
    mergedPr(h, PUSHED);

    const result = await reconcile(h.ctx, {});

    expect(result.actions.map(action => action.kind)).not.toContain('gap_recorded');
    const state = await stateOf(h);
    expect(state.gaps ?? []).toEqual([]);
    expect(state.status).toBe('awaiting_deployment');
  });

  it('records the gap once when the merge itself cannot be recorded yet', async () => {
    const h = setup();
    // No target on the task or on the PR: the merge is refused until one is declared.
    h.tracker.seedTask(autoMerging('feature', {}, { targets: [] }));
    mergedPr(h, PUSHED);

    const first = await reconcile(h.ctx, {});
    expect(first.errors).toBe(1);
    expect(first.actions.filter(action => action.kind === 'gap_recorded')).toHaveLength(1);
    expect(rules(await stateOf(h))).toEqual(['merge-head-changed']);

    const second = await reconcile(h.ctx, {});
    expect(second.errors).toBe(1);
    expect(second.actions.filter(action => action.kind === 'gap_recorded')).toHaveLength(0);
    expect(rules(await stateOf(h))).toEqual(['merge-head-changed']);

    // Retried once the PR declares its target: the merge is recorded, the gap is still the one.
    h.tracker.prs[0]!.body = 'Related to #1\nScope: final\nTargets: web';
    const third = await reconcile(h.ctx, {});
    expect(third.errors).toBe(0);
    const state = await stateOf(h);
    expect(state.status).toBe('awaiting_deployment');
    expect(rules(state)).toEqual(['merge-head-changed']);
  });

  it('reports the action in a dry run and writes nothing', async () => {
    const h = setup();
    h.tracker.seedTask(autoMerging('feature'));
    mergedPr(h, PUSHED);
    const writes = h.tracker.writes;

    const dry = await reconcile(h.ctx, { dryRun: true });

    expect(dry.actions).toContainEqual({ issue: 1, kind: 'gap_recorded', detail: 'PR #51: merge-head-changed' });
    expect(h.tracker.writes).toBe(writes);
    expect(h.tracker.writes).toBe(0);
    const state = await stateOf(h);
    expect(state.gaps ?? []).toEqual([]);
    expect(state.status).toBe('in_review');
  });
});
