import { describe, expect, it } from 'vitest';
import { FakeTracker, type FakePr } from './fakeTracker.js';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);

const pr = (number: number, extra: Partial<FakePr> = {}): FakePr => ({
  number,
  url: `https://github.test/pull/${number}`,
  merged: false,
  baseRef: 'main',
  body: `Body of ${number}`,
  headSha: A,
  ...extra,
});

describe('FakeTracker merge calls', () => {
  it('starts with no PR files, a repository that allows every method and auto-merge, and one required check', async () => {
    const tracker = new FakeTracker();

    expect(await tracker.listPrFiles(12)).toEqual([]);
    expect(await tracker.getMergeSettings()).toEqual({
      allowAutoMerge: true,
      mergeMethods: ['merge', 'squash', 'rebase'],
      branchProtected: true,
      requiredChecks: 1,
      unreadable: [],
      defaultBranch: 'main',
    });
    expect(tracker.autoMerges).toEqual([]);
    expect(tracker.writes).toBe(0);
  });

  it('lists the files seeded for a PR, as a copy, and counts no write', async () => {
    const tracker = new FakeTracker();
    tracker.prFiles.set(12, ['a.ts', 'infra/x.tf']);

    const files = await tracker.listPrFiles(12);
    files.push('changed.ts');

    expect(await tracker.listPrFiles(12)).toEqual(['a.ts', 'infra/x.tf']);
    expect(tracker.writes).toBe(0);
  });

  it('answers with the settings a test sets', async () => {
    const tracker = new FakeTracker();
    tracker.mergeSettings = { mergeMethods: ['squash'], unreadable: ['rulesets (HTTP 404)'] };

    expect(await tracker.getMergeSettings()).toEqual({ mergeMethods: ['squash'], unreadable: ['rulesets (HTTP 404)'] });
  });

  it('records the auto-merge it enables, counts one write, and answers enabled', async () => {
    const tracker = new FakeTracker();
    tracker.prs.push(pr(12));

    const outcome = await tracker.enableAutoMerge(12, { expectedHeadOid: A, mergeMethod: 'squash' });

    expect(outcome).toBe('enabled');
    expect(tracker.autoMerges).toEqual([{ pr: 12, expectedHeadOid: A, mergeMethod: 'squash' }]);
    expect(tracker.writes).toBe(1);
  });

  it('answers merged for a PR that can merge now', async () => {
    const tracker = new FakeTracker();
    tracker.prs.push(pr(12), pr(13));
    tracker.mergeNow.add(13);

    expect(await tracker.enableAutoMerge(12, { expectedHeadOid: A, mergeMethod: 'merge' })).toBe('enabled');
    expect(await tracker.enableAutoMerge(13, { expectedHeadOid: A, mergeMethod: 'merge' })).toBe('merged');
    expect(tracker.autoMerges.map(entry => entry.pr)).toEqual([12, 13]);
  });

  it('rejects, as GitHub would, when the head of the PR is not the expected one, and records nothing', async () => {
    const tracker = new FakeTracker();
    tracker.prs.push(pr(12, { headSha: B }));

    await expect(tracker.enableAutoMerge(12, { expectedHeadOid: A, mergeMethod: 'squash' })).rejects.toThrow(
      `expected head ${A.slice(0, 12)} but PR #12 is at ${B.slice(0, 12)}`,
    );
    expect(tracker.autoMerges).toEqual([]);
  });

  it('reads a PR without a head sha as 40 zeros, as getPr does', async () => {
    const tracker = new FakeTracker();
    tracker.prs.push(pr(12, { headSha: undefined }));

    await expect(tracker.enableAutoMerge(12, { expectedHeadOid: A, mergeMethod: 'squash' })).rejects.toThrow(
      `but PR #12 is at ${'0'.repeat(12)}`,
    );
    expect(await tracker.enableAutoMerge(12, { expectedHeadOid: '0'.repeat(40), mergeMethod: 'squash' })).toBe('enabled');
  });

  it('rejects a PR it does not have', async () => {
    const tracker = new FakeTracker();

    await expect(tracker.enableAutoMerge(99, { expectedHeadOid: A, mergeMethod: 'squash' })).rejects.toThrow(/PR #99 not found/);
    expect(tracker.autoMerges).toEqual([]);
  });

  it('honours failNext and records nothing for the failed call', async () => {
    const tracker = new FakeTracker();
    tracker.prs.push(pr(12));
    tracker.failNext('enableAutoMerge');

    await expect(tracker.enableAutoMerge(12, { expectedHeadOid: A, mergeMethod: 'squash' })).rejects.toThrow(/injected by failNext/);
    expect(tracker.autoMerges).toEqual([]);
    expect(tracker.writes).toBe(0);

    expect(await tracker.enableAutoMerge(12, { expectedHeadOid: A, mergeMethod: 'squash' })).toBe('enabled');
    expect(tracker.writes).toBe(1);
  });

  it('honours failNext on the reads', async () => {
    const tracker = new FakeTracker();
    tracker.failNext('listPrFiles');
    tracker.failNext('getMergeSettings');

    await expect(tracker.listPrFiles(12)).rejects.toThrow(/injected by failNext/);
    await expect(tracker.getMergeSettings()).rejects.toThrow(/injected by failNext/);
  });

  it('reads the default-branch files a test sets, undefined for others, and counts no write', async () => {
    const tracker = new FakeTracker();
    tracker.defaultBranchFiles.set('sdlc.config.yaml', 'version: 1\n');

    expect(await tracker.readDefaultBranchFile('sdlc.config.yaml')).toBe('version: 1\n');
    expect(await tracker.readDefaultBranchFile('other.yaml')).toBeUndefined();
    expect(tracker.writes).toBe(0);
    tracker.failNext('readDefaultBranchFile');
    await expect(tracker.readDefaultBranchFile('sdlc.config.yaml')).rejects.toThrow(/injected by failNext/);
  });
});
