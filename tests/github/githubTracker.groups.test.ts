import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/schema.js';
import { GitHubTracker } from '../../src/github/githubTracker.js';
import { fakeGh, type FakeGh, type FakeGhStep } from '../support/fakeGh.js';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '../fixtures');
/** valid.yaml: repo acme/shop, org project acme #7, default branch main. */
const cfg = loadConfig(join(FIXTURES, 'config/valid.yaml'));

const ok = (match: string[], stdout: string): FakeGhStep => ({ match, stdout });
const failing = (match: string[], stderr: string): FakeGhStep => ({ match, code: 1, stderr });

function trackerFor(script: FakeGhStep[]): { run: FakeGh; tracker: GitHubTracker } {
  const run = fakeGh(script);
  return { run, tracker: new GitHubTracker(run, cfg) };
}

const NOT_FOUND = 'gh: Not Found (HTTP 404)';

/** `GET repos/acme/shop/issues/<n>`: the issue's numeric id is what the sub-issues API takes. */
const issueRead = (issue: number, id: number): FakeGhStep =>
  ok(['api', `repos/acme/shop/issues/${issue}`], JSON.stringify({ id, number: issue, title: `Issue ${issue}` }));
/** `GET repos/acme/shop/issues/<n>/parent`: the parent issue object. */
const parentOf = (issue: number, parent: number): FakeGhStep =>
  ok(['api', `repos/acme/shop/issues/${issue}/parent`], JSON.stringify({ id: parent * 1000, number: parent }));
const noParent = (issue: number): FakeGhStep =>
  failing(['api', `repos/acme/shop/issues/${issue}/parent`], NOT_FOUND);

const subIssuesList = (group: number): string[] => [
  'api', '--paginate', `repos/acme/shop/issues/${group}/sub_issues?per_page=100`,
];
const rows = (numbers: number[]): string => JSON.stringify(numbers.map(number => ({ number, id: number * 10 })));

describe('GitHubTracker.listSubIssues', () => {
  it('lists the member numbers in ascending order', async () => {
    const { run, tracker } = trackerFor([ok(subIssuesList(7), rows([14, 12, 13]))]);

    expect(await tracker.listSubIssues(7)).toEqual([12, 13, 14]);
    expect(run.calls).toEqual([subIssuesList(7)]);
  });

  it('pages past 100 members, whether gh prints one array per page or one stitched array', async () => {
    const first = Array.from({ length: 100 }, (_, i) => 200 - i);
    const second = Array.from({ length: 5 }, (_, i) => 100 - i);
    const expected = [...first, ...second].sort((a, b) => a - b);

    const perPage = trackerFor([ok(subIssuesList(7), `${rows(first)}${rows(second)}`)]);
    expect(await perPage.tracker.listSubIssues(7)).toEqual(expected);

    const stitched = trackerFor([ok(subIssuesList(7), rows([...first, ...second]))]);
    const members = await stitched.tracker.listSubIssues(7);
    expect(members).toHaveLength(105);
    expect(members).toEqual(expected);
  });

  it('is empty for a group without members', async () => {
    const { tracker } = trackerFor([ok(subIssuesList(7), '[]')]);
    expect(await tracker.listSubIssues(7)).toEqual([]);
  });

  it('rejects when the list cannot be read', async () => {
    const { tracker } = trackerFor([failing(subIssuesList(7), 'gh: Server error (HTTP 500)')]);
    await expect(tracker.listSubIssues(7)).rejects.toThrow(/500/);
  });
});

describe('GitHubTracker.getParent', () => {
  it('reads the number of the parent issue', async () => {
    const { run, tracker } = trackerFor([parentOf(12, 7)]);

    expect(await tracker.getParent(12)).toBe(7);
    expect(run.calls).toEqual([['api', 'repos/acme/shop/issues/12/parent']]);
  });

  it('is undefined when GitHub answers 404: the issue has no parent', async () => {
    const { tracker } = trackerFor([noParent(12)]);
    expect(await tracker.getParent(12)).toBeUndefined();
  });

  it('rejects on any other failure', async () => {
    const { tracker } = trackerFor([failing(['api', 'repos/acme/shop/issues/12/parent'], 'gh: Server error (HTTP 500)')]);
    await expect(tracker.getParent(12)).rejects.toThrow(/500/);
  });

  it('rejects when the answer carries no issue number', async () => {
    const { tracker } = trackerFor([ok(['api', 'repos/acme/shop/issues/12/parent'], '{}')]);
    await expect(tracker.getParent(12)).rejects.toThrow(/did not return the parent issue of #12/);
  });
});

describe('GitHubTracker.addSubIssue', () => {
  it('reads the issue id first, then posts it as sub_issue_id (the id, not the number)', async () => {
    const { run, tracker } = trackerFor([
      issueRead(12, 4_242_000_012),
      noParent(12),
      ok(['api', '-X', 'POST', 'repos/acme/shop/issues/7/sub_issues'], '{"number":7}'),
    ]);

    await tracker.addSubIssue(7, 12);

    expect(run.calls[0]).toEqual(['api', 'repos/acme/shop/issues/12']);
    expect(run.calls[1]).toEqual(['api', 'repos/acme/shop/issues/12/parent']);
    expect(run.calls[2]).toEqual(['api', '-X', 'POST', 'repos/acme/shop/issues/7/sub_issues', '--input', '-']);
    expect(run.calls).toHaveLength(3);
    expect(JSON.parse(run.inputs[2] as string)).toEqual({ sub_issue_id: 4_242_000_012 });
  });

  it('posts nothing when the issue is already a member of this group', async () => {
    const { run, tracker } = trackerFor([issueRead(12, 4242), parentOf(12, 7)]);

    await expect(tracker.addSubIssue(7, 12)).resolves.toBeUndefined();

    expect(run.calls).toHaveLength(2);
  });

  it('refuses an issue that belongs to another group, and posts nothing', async () => {
    const { run, tracker } = trackerFor([issueRead(12, 4242), parentOf(12, 8)]);

    await expect(tracker.addSubIssue(7, 12)).rejects.toThrow('#12 already belongs to group #8');

    expect(run.calls).toHaveLength(2);
  });

  it('rejects when the issue cannot be read, posting nothing', async () => {
    const { run, tracker } = trackerFor([failing(['api', 'repos/acme/shop/issues/12'], NOT_FOUND)]);

    await expect(tracker.addSubIssue(7, 12)).rejects.toThrow(/404/);

    expect(run.calls).toHaveLength(1);
  });

  it('rejects when the issue read carries no numeric id, posting nothing', async () => {
    const { run, tracker } = trackerFor([ok(['api', 'repos/acme/shop/issues/12'], '{"number":12}')]);

    await expect(tracker.addSubIssue(7, 12)).rejects.toThrow(/did not return the id of #12/);

    expect(run.calls).toHaveLength(1);
  });

  it('rejects when GitHub refuses the link', async () => {
    const { tracker } = trackerFor([
      issueRead(12, 4242),
      noParent(12),
      failing(['api', '-X', 'POST', 'repos/acme/shop/issues/7/sub_issues'], 'gh: Validation Failed (HTTP 422)'),
    ]);

    await expect(tracker.addSubIssue(7, 12)).rejects.toThrow(/422/);
  });
});

describe('GitHubTracker.removeSubIssue', () => {
  it('deletes the link with the issue id as sub_issue_id when the issue is a member', async () => {
    const { run, tracker } = trackerFor([
      parentOf(12, 7),
      issueRead(12, 4_242_000_012),
      ok(['api', '-X', 'DELETE', 'repos/acme/shop/issues/7/sub_issue'], '{"number":7}'),
    ]);

    await tracker.removeSubIssue(7, 12);

    expect(run.calls[0]).toEqual(['api', 'repos/acme/shop/issues/12/parent']);
    expect(run.calls[1]).toEqual(['api', 'repos/acme/shop/issues/12']);
    expect(run.calls[2]).toEqual(['api', '-X', 'DELETE', 'repos/acme/shop/issues/7/sub_issue', '--input', '-']);
    expect(run.calls).toHaveLength(3);
    expect(JSON.parse(run.inputs[2] as string)).toEqual({ sub_issue_id: 4_242_000_012 });
  });

  it('does nothing when the issue has no parent', async () => {
    const { run, tracker } = trackerFor([noParent(12)]);

    await expect(tracker.removeSubIssue(7, 12)).resolves.toBeUndefined();

    expect(run.calls).toHaveLength(1);
  });

  it('does nothing when the issue is a member of another group', async () => {
    const { run, tracker } = trackerFor([parentOf(12, 8)]);

    await expect(tracker.removeSubIssue(7, 12)).resolves.toBeUndefined();

    expect(run.calls).toHaveLength(1);
  });

  it('rejects when GitHub refuses the removal', async () => {
    const { tracker } = trackerFor([
      parentOf(12, 7),
      issueRead(12, 4242),
      failing(['api', '-X', 'DELETE', 'repos/acme/shop/issues/7/sub_issue'], 'gh: Server error (HTTP 500)'),
    ]);

    await expect(tracker.removeSubIssue(7, 12)).rejects.toThrow(/500/);
  });
});

describe('GitHubTracker.listGroups', () => {
  const groupList = [
    'api', '--paginate', 'repos/acme/shop/issues?labels=sdlc%3Agroup&state=all&per_page=100',
  ];
  const row = (number: number, state: string, extra: Record<string, unknown> = {}) => ({
    number,
    title: `Group ${number}`,
    state,
    html_url: `https://github.com/acme/shop/issues/${number}`,
    ...extra,
  });

  it('lists open and closed groups as IssueInfo, oldest first', async () => {
    const { run, tracker } = trackerFor([ok(groupList, JSON.stringify([row(9, 'closed'), row(5, 'open')]))]);

    expect(await tracker.listGroups()).toEqual([
      { number: 5, title: 'Group 5', url: 'https://github.com/acme/shop/issues/5', open: true },
      { number: 9, title: 'Group 9', url: 'https://github.com/acme/shop/issues/9', open: false },
    ]);
    expect(run.calls).toEqual([groupList]);
  });

  it('pages past 100 groups', async () => {
    const first = Array.from({ length: 100 }, (_, i) => row(300 - i, 'open'));
    const second = Array.from({ length: 3 }, (_, i) => row(100 - i, 'closed'));
    const { tracker } = trackerFor([ok(groupList, `${JSON.stringify(first)}${JSON.stringify(second)}`)]);

    const groups = await tracker.listGroups();

    expect(groups).toHaveLength(103);
    expect(groups[0]?.number).toBe(98);
    expect(groups.at(-1)?.number).toBe(300);
  });

  it('leaves out pull requests, which the issues list also returns', async () => {
    const { tracker } = trackerFor([
      ok(groupList, JSON.stringify([row(5, 'open'), row(6, 'open', { pull_request: { url: 'x' } })])),
    ]);

    expect((await tracker.listGroups()).map(g => g.number)).toEqual([5]);
  });

  it('is empty when there are no groups', async () => {
    const { tracker } = trackerFor([ok(groupList, '[]')]);
    expect(await tracker.listGroups()).toEqual([]);
  });

  it('rejects when the list cannot be read', async () => {
    const { tracker } = trackerFor([failing(groupList, 'gh: Server error (HTTP 500)')]);
    await expect(tracker.listGroups()).rejects.toThrow(/500/);
  });
});
