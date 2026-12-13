import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';
import { describe, expect, it } from 'vitest';
import { evidenceAdd, registerEvidenceCommand } from '../../src/commands/evidence.js';
import type { CommandContext } from '../../src/commands/context.js';
import { loadConfig, typeRegistry } from '../../src/config/schema.js';
import { newTask } from '../../src/core/stateMachine.js';
import { FakeTracker } from '../support/fakeTracker.js';

const NOW = '2026-06-01T00:00:00.000Z';
const HEAD = 'c'.repeat(40);
const cfg = loadConfig(join(dirname(fileURLToPath(import.meta.url)), '../fixtures/config/valid.yaml'));

/** Task #7, a feature in implementation, and PR #12 linked to it with a head commit. */
function setup() {
  const tracker = new FakeTracker();
  tracker.owners = [...cfg.owners];
  tracker.seedTask({
    ...newTask({ issue: 7, type: typeRegistry(cfg).get('feature')!, summary: 'Evidence', now: NOW }),
    phase: 'implementation',
  });
  tracker.prs.push({
    number: 12,
    issue: 7,
    url: 'https://github.test/pull/12',
    merged: false,
    baseRef: 'main',
    body: 'Related to #7\nScope: final',
    headSha: HEAD,
  });
  const ctx: CommandContext = { tracker, cfg, now: () => NOW, out: () => {}, err: () => {} };
  const evidence = async () => (await tracker.getTask(7)).state.evidence;
  return { tracker, ctx, evidence };
}

describe('evidenceAdd bound to a PR head', () => {
  it.each(['review', 'security'] as const)('records %s evidence with the head commit of the PR', async kind => {
    const h = setup();

    const state = await evidenceAdd(h.ctx, 7, { kind, ref: 'https://x/r', pr: 12 });

    expect(state.evidence.at(-1)).toMatchObject({ kind, ref: 'https://x/r', head: HEAD });
    expect((await h.evidence()).at(-1)).toMatchObject({ kind, ref: 'https://x/r', head: HEAD });
  });

  it.each(['review', 'security'] as const)('refuses --kind %s without --pr', async kind => {
    const h = setup();

    await expect(evidenceAdd(h.ctx, 7, { kind, ref: 'https://x/r' })).rejects.toThrow(
      `--kind ${kind} needs --pr <number>: the evidence is bound to the PR's head commit`,
    );
    expect(h.tracker.writes).toBe(0);
  });

  it.each(['backup', 'dry_run'] as const)('refuses --pr with --kind %s', async kind => {
    const h = setup();

    await expect(evidenceAdd(h.ctx, 7, { kind, ref: 'b1', pr: 12 })).rejects.toThrow(
      '--pr is only for --kind review or security',
    );
    expect(h.tracker.writes).toBe(0);
  });

  it('refuses a PR whose body does not link the task', async () => {
    const h = setup();
    h.tracker.prs[0]!.body = 'Related to #9';

    await expect(evidenceAdd(h.ctx, 7, { kind: 'review', ref: 'r', pr: 12 })).rejects.toThrow(
      'PR #12 is not linked to #7 (add "Related to #7" to its body)',
    );
    expect(h.tracker.writes).toBe(0);
  });

  it('refuses a PR that does not exist', async () => {
    const h = setup();

    await expect(evidenceAdd(h.ctx, 7, { kind: 'review', ref: 'r', pr: 99 })).rejects.toThrow('PR #99 was not found');
    expect(h.tracker.writes).toBe(0);
  });

  it('keeps a backup without --pr as before: no head', async () => {
    const h = setup();

    const state = await evidenceAdd(h.ctx, 7, { kind: 'backup', ref: 's3://b' });

    expect(state.evidence.at(-1)).toMatchObject({ kind: 'backup', ref: 's3://b' });
    expect(state.evidence.at(-1)).not.toHaveProperty('head');
  });

  it('records a second review after a new commit with the new head, keeping the first', async () => {
    const h = setup();
    await evidenceAdd(h.ctx, 7, { kind: 'review', ref: 'r1', pr: 12 });
    h.tracker.prs[0]!.headSha = 'd'.repeat(40);

    const state = await evidenceAdd(h.ctx, 7, { kind: 'review', ref: 'r2', pr: 12 });

    expect(state.evidence.map(e => [e.ref, e.head])).toEqual([
      ['r1', HEAD],
      ['r2', 'd'.repeat(40)],
    ]);
  });
});

describe('sdlc evidence add', () => {
  it('describes --pr and the four kinds', () => {
    const program = new Command();
    registerEvidenceCommand(program, () => setup().ctx);
    const add = program.commands.find(c => c.name() === 'evidence')!.commands.find(c => c.name() === 'add')!;

    expect(add.options.find(o => o.long === '--kind')?.description).toBe('backup, dry_run, review or security');
    expect(add.options.find(o => o.long === '--pr')?.description).toBe(
      'pull request whose head commit the review or security evidence covers (needed for those kinds); its body must say "Related to #<issue>"',
    );
  });
});
