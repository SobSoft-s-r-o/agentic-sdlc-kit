import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { evidenceAdd, evidenceRevoke, registerEvidenceCommand } from '../../src/commands/evidence.js';
import type { CommandContext } from '../../src/commands/context.js';
import { loadConfig, typeRegistry } from '../../src/config/schema.js';
import { newTask } from '../../src/core/stateMachine.js';
import type { TaskState } from '../../src/core/types.js';
import { isQueueableCommandPath } from '../../src/outbox/outbox.js';
import { FakeTracker } from '../support/fakeTracker.js';

const NOW = '2026-06-01T00:00:00.000Z';
const HEAD = 'c'.repeat(40);
const NEXT_HEAD = 'd'.repeat(40);
const cfg = loadConfig(join(dirname(fileURLToPath(import.meta.url)), '../fixtures/config/valid.yaml'));

/** Task #7, a feature in implementation, and PR #12 linked to it with a head commit. */
function setup(overrides: Partial<TaskState> = {}) {
  const tracker = new FakeTracker();
  tracker.owners = [...cfg.owners];
  tracker.seedTask({
    ...newTask({ issue: 7, type: typeRegistry(cfg).get('feature')!, summary: 'Evidence', now: NOW }),
    phase: 'implementation',
    ...overrides,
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
  const out: string[] = [];
  const errors: string[] = [];
  const ctx: CommandContext = {
    tracker,
    cfg,
    now: () => NOW,
    out: data => void out.push(String(data)),
    err: text => void errors.push(text),
  };
  const evidence = async () => (await tracker.getTask(7)).state.evidence;
  return { tracker, ctx, evidence, out, errors };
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

describe('evidenceRevoke', () => {
  const REASON = 'second review found a lost update';

  it.each(['review', 'security'] as const)(
    'removes the %s evidence of the head the PR has now and records the revocation',
    async kind => {
      const h = setup();
      await evidenceAdd(h.ctx, 7, { kind, ref: 'https://x/r', pr: 12 });

      const state = await evidenceRevoke(h.ctx, 7, { kind, pr: 12, reason: REASON });

      expect(state.evidence).toEqual([]);
      expect(state.revoked).toEqual([{ kind, head: HEAD, at: NOW, reason: REASON }]);
      expect((await h.tracker.getTask(7)).state).toEqual(state);
    },
  );

  it('revokes only the kind it was asked for and only the head the PR has now', async () => {
    const h = setup();
    await evidenceAdd(h.ctx, 7, { kind: 'review', ref: 'r1', pr: 12 });
    await evidenceAdd(h.ctx, 7, { kind: 'security', ref: 's1', pr: 12 });
    h.tracker.prs[0]!.headSha = NEXT_HEAD;
    await evidenceAdd(h.ctx, 7, { kind: 'review', ref: 'r2', pr: 12 });

    const state = await evidenceRevoke(h.ctx, 7, { kind: 'review', pr: 12, reason: REASON });

    expect(state.evidence.map(e => [e.kind, e.ref, e.head])).toEqual([
      ['review', 'r1', HEAD],
      ['security', 's1', HEAD],
    ]);
    expect(state.revoked).toEqual([{ kind: 'review', head: NEXT_HEAD, at: NOW, reason: REASON }]);
  });

  it('trims the reason', async () => {
    const h = setup();

    const state = await evidenceRevoke(h.ctx, 7, { kind: 'review', pr: 12, reason: `  ${REASON}\n` });

    expect(state.revoked?.[0]?.reason).toBe(REASON);
  });

  it.each([
    ['a line break', 'one\ntwo'],
    ['a carriage return', 'one\rtwo'],
    ['a tab', 'one\ttwo'],
    ['NUL', 'one\x00two'],
    ['U+001F', 'one\x1ftwo'],
    ['DEL', 'one\x7ftwo'],
    ['U+2028', 'one\u2028two'],
    ['U+2029', 'one\u2029two'],
    ['NEL U+0085', 'one\u0085two'],
    ['CSI U+009B', 'one\u009btwo'],
    ['the right-to-left override U+202E', 'one\u202etwo'],
    ['the isolate U+2066', 'one\u2066two'],
    ['the zero-width space U+200B', 'one\u200btwo'],
    ['the byte order mark U+FEFF', 'one\ufeff' + 'two'],
  ])('refuses a reason with %s, says it must be one line, and reads and writes nothing', async (_name, reason) => {
    const h = setup();
    const getTask = vi.spyOn(h.tracker, 'getTask');
    const getPr = vi.spyOn(h.tracker, 'getPr');

    await expect(evidenceRevoke(h.ctx, 7, { kind: 'review', pr: 12, reason })).rejects.toThrow(
      /The reason must be one line: it has a control character \(U\+[0-9A-F]{4}\)/,
    );
    expect(getTask).not.toHaveBeenCalled();
    expect(getPr).not.toHaveBeenCalled();
    expect(h.tracker.writes).toBe(0);
  });

  it('names the control character it found', async () => {
    const h = setup();

    await expect(evidenceRevoke(h.ctx, 7, { kind: 'review', pr: 12, reason: 'one\ntwo' })).rejects.toThrow('(U+000A)');
    await expect(evidenceRevoke(h.ctx, 7, { kind: 'review', pr: 12, reason: 'one\u2028two' })).rejects.toThrow('(U+2028)');
  });

  it('keeps a reason with other characters: accents, quotes, a link and an emoji', async () => {
    const h = setup();
    const reason = 'lost update: p\u0159\u00edli\u0161 \u017elu\u0165ou\u010dk\u00fd "k\u016f\u0148" https://x/r?a=1&b=2 \u{1f600}';

    const state = await evidenceRevoke(h.ctx, 7, { kind: 'review', pr: 12, reason });

    expect(state.revoked?.[0]?.reason).toBe(reason);
  });

  it('keeps typographic punctuation: apostrophes, curly quotes, dashes and an ellipsis', async () => {
    const h = setup();
    const reason = 'it\u2019s a \u201clost update\u201d \u2013 see r1 \u2026 (and r2); [x] {y} <z>';

    const state = await evidenceRevoke(h.ctx, 7, { kind: 'review', pr: 12, reason });

    expect(state.revoked?.[0]?.reason).toBe(reason);
  });

  it('accepts a reason of exactly 300 characters, counted after it is trimmed', async () => {
    const h = setup();
    const reason = 'x'.repeat(300);

    const state = await evidenceRevoke(h.ctx, 7, { kind: 'review', pr: 12, reason: `  ${reason}  ` });

    expect(state.revoked?.[0]?.reason).toBe(reason);
  });

  it('refuses a reason of 301 characters, says how long it is, and reads and writes nothing', async () => {
    const h = setup();
    const getTask = vi.spyOn(h.tracker, 'getTask');
    const getPr = vi.spyOn(h.tracker, 'getPr');

    await expect(evidenceRevoke(h.ctx, 7, { kind: 'review', pr: 12, reason: 'x'.repeat(301) })).rejects.toThrow(
      'The reason is too long: 301 characters, at most 300',
    );
    expect(getTask).not.toHaveBeenCalled();
    expect(getPr).not.toHaveBeenCalled();
    expect(h.tracker.writes).toBe(0);
  });

  it('checks the reason before the PR: a missing PR is not what a bad reason is told', async () => {
    const h = setup();

    await expect(evidenceRevoke(h.ctx, 7, { kind: 'review', pr: 99, reason: 'one\ntwo' })).rejects.toThrow(/one line/);
    await expect(evidenceRevoke(h.ctx, 7, { kind: 'review', pr: 99, reason: 'x'.repeat(301) })).rejects.toThrow(/too long/);
    await expect(evidenceRevoke(h.ctx, 7, { kind: 'review', pr: 99, reason: '' })).rejects.toThrow(/needs a reason/);
  });

  it.each(['', '   ', '\n'])('refuses the empty reason %j and writes nothing', async reason => {
    const h = setup();

    await expect(evidenceRevoke(h.ctx, 7, { kind: 'review', pr: 12, reason })).rejects.toThrow(
      'A revocation needs a reason: one line that says what the review found',
    );
    expect(h.tracker.writes).toBe(0);
  });

  it('refuses a PR whose body does not link the task and writes nothing', async () => {
    const h = setup();
    h.tracker.prs[0]!.body = 'Related to #9';

    await expect(evidenceRevoke(h.ctx, 7, { kind: 'review', pr: 12, reason: REASON })).rejects.toThrow(
      'PR #12 is not linked to #7 (add "Related to #7" to its body)',
    );
    expect(h.tracker.writes).toBe(0);
  });

  it('refuses a PR that does not exist and writes nothing', async () => {
    const h = setup();

    await expect(evidenceRevoke(h.ctx, 7, { kind: 'review', pr: 99, reason: REASON })).rejects.toThrow(
      'PR #99 was not found',
    );
    expect(h.tracker.writes).toBe(0);
  });

  it('records the revocation when nothing was recorded for the head, and a later add for it is refused', async () => {
    const h = setup();

    const state = await evidenceRevoke(h.ctx, 7, { kind: 'review', pr: 12, reason: REASON });
    expect(state.evidence).toEqual([]);
    expect(state.revoked).toEqual([{ kind: 'review', head: HEAD, at: NOW, reason: REASON }]);

    const writes = h.tracker.writes;
    await expect(evidenceAdd(h.ctx, 7, { kind: 'review', ref: 'r2', pr: 12 })).rejects.toThrow(
      `commit ${HEAD.slice(0, 12)} got a "changes" verdict (${REASON}); push a fix and have the new head reviewed`,
    );
    expect(h.tracker.writes).toBe(writes);
    expect(await h.evidence()).toEqual([]);
  });

  it('refuses evidence add for the revoked head and writes nothing, while a new head can be reviewed', async () => {
    const h = setup();
    await evidenceAdd(h.ctx, 7, { kind: 'security', ref: 's1', pr: 12 });
    await evidenceRevoke(h.ctx, 7, { kind: 'security', pr: 12, reason: REASON });
    const writes = h.tracker.writes;

    await expect(evidenceAdd(h.ctx, 7, { kind: 'security', ref: 's2', pr: 12 })).rejects.toThrow(
      /got a "changes" verdict/,
    );
    expect(h.tracker.writes).toBe(writes);

    // The other kind of the same head is not revoked.
    await evidenceAdd(h.ctx, 7, { kind: 'review', ref: 'r1', pr: 12 });
    h.tracker.prs[0]!.headSha = NEXT_HEAD;
    await evidenceAdd(h.ctx, 7, { kind: 'security', ref: 's3', pr: 12 });

    expect((await h.evidence()).map(e => [e.kind, e.ref, e.head])).toEqual([
      ['review', 'r1', HEAD],
      ['security', 's3', NEXT_HEAD],
    ]);
  });

  it('adds no second entry when the same kind of the same commit is revoked again, and writes nothing', async () => {
    const h = setup();
    const first = await evidenceRevoke(h.ctx, 7, { kind: 'review', pr: 12, reason: REASON });
    const writes = h.tracker.writes;

    const again = await evidenceRevoke(h.ctx, 7, { kind: 'review', pr: 12, reason: 'another reason' });
    h.tracker.prs[0]!.headSha = HEAD.toUpperCase();
    const upper = await evidenceRevoke(h.ctx, 7, { kind: 'review', pr: 12, reason: 'a third reason' });

    expect(again).toEqual(first);
    expect(upper).toEqual(first);
    expect(first.revoked).toEqual([{ kind: 'review', head: HEAD, at: NOW, reason: REASON }]);
    expect((await h.tracker.getTask(7)).state).toEqual(first);
    expect(h.tracker.writes).toBe(writes);
  });

  it('revokes the other kind of a revoked commit, and the same kind of a new head, as entries of their own', async () => {
    const h = setup();
    await evidenceRevoke(h.ctx, 7, { kind: 'review', pr: 12, reason: REASON });

    await evidenceRevoke(h.ctx, 7, { kind: 'security', pr: 12, reason: 'an open finding' });
    h.tracker.prs[0]!.headSha = NEXT_HEAD;
    const state = await evidenceRevoke(h.ctx, 7, { kind: 'review', pr: 12, reason: 'the new head too' });

    expect(state.revoked?.map(entry => [entry.kind, entry.head])).toEqual([
      ['review', HEAD],
      ['security', HEAD],
      ['review', NEXT_HEAD],
    ]);
  });

  it('is refused on a done task and writes nothing', async () => {
    const h = setup({ status: 'done', outcome: 'cancelled' });

    await expect(evidenceRevoke(h.ctx, 7, { kind: 'review', pr: 12, reason: REASON })).rejects.toThrow(
      'cannot apply "evidence_revoked" to a done task',
    );
    expect(h.tracker.writes).toBe(0);
  });
});

describe('sdlc evidence revoke', () => {
  const REASON = 'second review found a lost update';
  let exitCode: typeof process.exitCode;
  beforeEach(() => {
    exitCode = process.exitCode;
  });
  afterEach(() => {
    process.exitCode = exitCode;
  });

  const run = async (h: ReturnType<typeof setup>, ...args: string[]): Promise<void> => {
    const program = new Command();
    registerEvidenceCommand(program, () => h.ctx);
    await program.parseAsync(['evidence', 'revoke', '7', ...args], { from: 'user' });
  };

  it('describes --kind, --pr and --reason', () => {
    const program = new Command();
    registerEvidenceCommand(program, () => setup().ctx);
    const revoke = program.commands.find(c => c.name() === 'evidence')!.commands.find(c => c.name() === 'revoke')!;

    expect(revoke.options.find(o => o.long === '--kind')?.mandatory).toBe(true);
    expect(revoke.options.find(o => o.long === '--pr')?.mandatory).toBe(true);
    expect(revoke.options.find(o => o.long === '--reason')?.mandatory).toBe(true);
    expect(revoke.options.find(o => o.long === '--kind')?.description).toBe('review or security');
    expect(revoke.options.find(o => o.long === '--reason')?.description).toContain('one line of at most 300 characters');
  });

  it('is not a queueable command: it binds to the head the PR has when it runs', () => {
    expect(isQueueableCommandPath('evidence revoke')).toBe(false);
  });

  it('revokes and prints what was revoked, then the state line', async () => {
    const h = setup();
    await evidenceAdd(h.ctx, 7, { kind: 'review', ref: 'r1', pr: 12 });

    await run(h, '--kind', 'review', '--pr', '12', '--reason', REASON);

    expect(h.errors).toEqual([]);
    expect(h.out).toEqual(['revoked review evidence for cccccccccccc (PR #12)\n#7: In progress, Implementation, waiting on Agent']);
    const state = (await h.tracker.getTask(7)).state;
    expect(state.evidence).toEqual([]);
    expect(state.revoked).toEqual([{ kind: 'review', head: HEAD, at: NOW, reason: REASON }]);
  });

  it('accepts the kind in any case', async () => {
    const h = setup();

    await run(h, '--kind', 'Security', '--pr', '12', '--reason', REASON);

    expect((await h.tracker.getTask(7)).state.revoked).toEqual([{ kind: 'security', head: HEAD, at: NOW, reason: REASON }]);
    expect(h.out[0]!.split('\n')[0]).toBe('revoked security evidence for cccccccccccc (PR #12)');
  });

  it.each(['backup', 'dry_run', 'nonsense'])('refuses --kind %s and writes nothing', async kind => {
    const h = setup();

    await run(h, '--kind', kind, '--pr', '12', '--reason', REASON);

    expect(process.exitCode).toBe(1);
    expect(h.errors.join('\n')).toContain(`Invalid evidence kind "${kind}" (expected one of: review, security)`);
    expect(h.out).toEqual([]);
    expect(h.tracker.writes).toBe(0);
  });

  it('prints the refusal of an empty reason, exits 1 and writes nothing', async () => {
    const h = setup();

    await run(h, '--kind', 'review', '--pr', '12', '--reason', '  ');

    expect(process.exitCode).toBe(1);
    expect(h.errors.join('\n')).toContain('A revocation needs a reason');
    expect(h.tracker.writes).toBe(0);
  });

  it.each([
    ['a line break', 'one\ntwo', /The reason must be one line: it has a control character \(U\+000A\)/],
    ['too many characters', 'x'.repeat(301), /The reason is too long: 301 characters, at most 300/],
  ])('prints the refusal of a reason with %s, exits 1 and writes nothing', async (_name, reason, message) => {
    const h = setup();

    await run(h, '--kind', 'review', '--pr', '12', '--reason', reason);

    expect(process.exitCode).toBe(1);
    expect(h.errors.join('\n')).toMatch(message);
    expect(h.out).toEqual([]);
    expect(h.tracker.writes).toBe(0);
  });

  it('says that the commit is already revoked when it is revoked again, and writes nothing', async () => {
    const h = setup();
    await run(h, '--kind', 'review', '--pr', '12', '--reason', REASON);
    const writes = h.tracker.writes;
    const state = (await h.tracker.getTask(7)).state;
    h.out.length = 0;

    await run(h, '--kind', 'review', '--pr', '12', '--reason', 'another reason');

    expect(process.exitCode).not.toBe(1);
    expect(h.errors).toEqual([]);
    expect(h.out).toEqual(['commit cccccccccccc is already revoked for review evidence (PR #12)\n#7: In progress, Implementation, waiting on Agent']);
    expect(h.tracker.writes).toBe(writes);
    expect((await h.tracker.getTask(7)).state).toEqual(state);
    expect(state.revoked).toEqual([{ kind: 'review', head: HEAD, at: NOW, reason: REASON }]);
  });

  it('still ends with how to turn auto-merge off when the commit was already revoked', async () => {
    const h = setup({ prs: [{ number: 12, scope: 'final', autoMergeHead: HEAD, autoMergeAt: NOW }] });
    await run(h, '--kind', 'review', '--pr', '12', '--reason', REASON);
    h.out.length = 0;

    await run(h, '--kind', 'review', '--pr', '12', '--reason', REASON);

    expect(h.out[0]!.split('\n').at(0)).toBe('commit cccccccccccc is already revoked for review evidence (PR #12)');
    expect(h.out[0]!.split('\n').at(-1)).toBe('auto-merge is on: run "gh pr merge --disable-auto 12"');
  });

  it('removes evidence an older kit recorded after the revocation, and says so', async () => {
    const h = setup({
      revoked: [{ kind: 'review', head: HEAD, at: NOW, reason: REASON }],
      evidence: [{ kind: 'review', ref: 'late', at: NOW, head: HEAD }],
    });

    await run(h, '--kind', 'review', '--pr', '12', '--reason', 'again');

    expect(h.out[0]!.split('\n')[0]).toBe(
      'commit cccccccccccc is already revoked for review evidence (PR #12); removed 1 evidence record recorded after it',
    );
    const state = (await h.tracker.getTask(7)).state;
    expect(state.evidence).toEqual([]);
    expect(state.revoked).toEqual([{ kind: 'review', head: HEAD, at: NOW, reason: REASON }]);
  });

  it('prints the state as JSON when the commit was already revoked', async () => {
    const h = setup();
    await run(h, '--kind', 'review', '--pr', '12', '--reason', REASON);
    h.out.length = 0;

    await run(h, '--kind', 'review', '--pr', '12', '--reason', REASON, '--json');

    const printed = JSON.parse(h.out.join('\n')) as TaskState;
    expect(printed.revoked).toEqual([{ kind: 'review', head: HEAD, at: NOW, reason: REASON }]);
  });

  it('ends with how to turn auto-merge off when auto-merge is on for the PR', async () => {
    const h = setup({
      prs: [{ number: 12, scope: 'final', autoMergeHead: HEAD, autoMergeAt: NOW }],
      phase: 'review',
      status: 'in_review',
      waitingOn: 'external',
    });

    await run(h, '--kind', 'review', '--pr', '12', '--reason', REASON);

    expect(h.out).toHaveLength(1);
    expect(h.out[0]!.split('\n')).toEqual([
      'revoked review evidence for cccccccccccc (PR #12)',
      '#7: In review, Review, waiting on External',
      'auto-merge is on: run "gh pr merge --disable-auto 12"',
    ]);
  });

  it('says nothing about auto-merge when it was not turned on for that PR', async () => {
    const h = setup({ prs: [{ number: 99, scope: 'final', autoMergeHead: HEAD, autoMergeAt: NOW }] });

    await run(h, '--kind', 'review', '--pr', '12', '--reason', REASON);

    expect(h.out).toEqual(['revoked review evidence for cccccccccccc (PR #12)\n#7: In progress, Implementation, waiting on Agent']);
  });

  it('says nothing about auto-merge once the PR has merged', async () => {
    const h = setup({ prs: [{ number: 12, scope: 'partial', autoMergeHead: HEAD, mergeSha: 'f'.repeat(40) }] });

    await run(h, '--kind', 'review', '--pr', '12', '--reason', REASON);

    expect(h.out).toEqual(['revoked review evidence for cccccccccccc (PR #12)\n#7: In progress, Implementation, waiting on Agent']);
  });

  it('prints the state as JSON with --json, whether or not auto-merge is on', async () => {
    const h = setup({ prs: [{ number: 12, scope: 'final', autoMergeHead: HEAD, autoMergeAt: NOW }] });

    await run(h, '--kind', 'review', '--pr', '12', '--reason', REASON, '--json');

    const printed = JSON.parse(h.out.join('\n')) as TaskState;
    expect(printed.revoked).toEqual([{ kind: 'review', head: HEAD, at: NOW, reason: REASON }]);
  });
});
