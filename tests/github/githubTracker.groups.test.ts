import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/schema.js';
import { GitHubTracker } from '../../src/github/githubTracker.js';
import { FOREIGN_PARENT } from '../../src/tracker/types.js';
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
/** What an issue object of this repository (and of another one of the owner) carries as `repository_url`. */
const HERE = 'https://api.github.com/repos/acme/shop';
const ELSEWHERE = 'https://api.github.com/repos/acme/other';
/** `GET repos/acme/shop/issues/<n>/parent`: the parent issue object, of this repository unless `repositoryUrl` says another (`null` leaves it out). */
const parentOf = (issue: number, parent: number, repositoryUrl: string | null = HERE): FakeGhStep =>
  ok(
    ['api', `repos/acme/shop/issues/${issue}/parent`],
    JSON.stringify({ id: parent * 1000, number: parent, ...(repositoryUrl !== null && { repository_url: repositoryUrl }) }),
  );
const noParent = (issue: number): FakeGhStep =>
  failing(['api', `repos/acme/shop/issues/${issue}/parent`], NOT_FOUND);

const subIssuesList = (group: number): string[] => [
  'api', '--paginate', `repos/acme/shop/issues/${group}/sub_issues?per_page=100`,
];
/** `null` leaves `repository_url` out. */
const row = (number: number, repositoryUrl: string | null = HERE) => ({
  number,
  id: number * 10,
  ...(repositoryUrl !== null && { repository_url: repositoryUrl }),
});
const rows = (numbers: number[]): string => JSON.stringify(numbers.map(number => row(number)));
/** `GET repos/acme/shop/issues/<group>`: the group, with GitHub's count of its sub-issues (any repository, open and closed). */
const groupRead = (group: number, total: number | undefined): FakeGhStep =>
  ok(
    ['api', `repos/acme/shop/issues/${group}`],
    JSON.stringify({
      id: group * 1000,
      number: group,
      ...(total !== undefined && { sub_issues_summary: { total, completed: 0, percent_completed: 0 } }),
    }),
  );

describe('GitHubTracker.listSubIssues', () => {
  it('lists the member numbers in ascending order, then reads the group for the count to check them against', async () => {
    const { run, tracker } = trackerFor([ok(subIssuesList(7), rows([14, 12, 13])), groupRead(7, 3)]);

    expect(await tracker.listSubIssues(7)).toEqual([12, 13, 14]);
    expect(run.calls).toEqual([subIssuesList(7), ['api', 'repos/acme/shop/issues/7']]);
  });

  it('pages past 100 members, whether gh prints one array per page or one stitched array', async () => {
    const first = Array.from({ length: 100 }, (_, i) => 200 - i);
    const second = Array.from({ length: 5 }, (_, i) => 100 - i);
    const expected = [...first, ...second].sort((a, b) => a - b);

    const perPage = trackerFor([ok(subIssuesList(7), `${rows(first)}${rows(second)}`), groupRead(7, 105)]);
    expect(await perPage.tracker.listSubIssues(7)).toEqual(expected);

    const stitched = trackerFor([ok(subIssuesList(7), rows([...first, ...second])), groupRead(7, 105)]);
    const members = await stitched.tracker.listSubIssues(7);
    expect(members).toHaveLength(105);
    expect(members).toEqual(expected);
  });

  it('is empty for a group without members', async () => {
    const { tracker } = trackerFor([ok(subIssuesList(7), '[]'), groupRead(7, 0)]);
    expect(await tracker.listSubIssues(7)).toEqual([]);
  });

  it('rejects when the list cannot be read', async () => {
    const { tracker } = trackerFor([failing(subIssuesList(7), 'gh: Server error (HTTP 500)')]);
    await expect(tracker.listSubIssues(7)).rejects.toThrow(/500/);
  });

  describe('a sub-issue of another repository', () => {
    it('is left out: its number is not an issue of this repository', async () => {
      const list = JSON.stringify([row(12), row(40, ELSEWHERE), row(13)]);
      const { tracker } = trackerFor([ok(subIssuesList(7), list), groupRead(7, 3)]);

      expect(await tracker.listSubIssues(7)).toEqual([12, 13]);
    });

    it('does not count as missing: the summary counts it too', async () => {
      const { tracker } = trackerFor([ok(subIssuesList(7), JSON.stringify([row(40, ELSEWHERE)])), groupRead(7, 1)]);

      expect(await tracker.listSubIssues(7)).toEqual([]);
    });

    it('is told by the repository, whatever its letter case, not by the number', async () => {
      const list = JSON.stringify([row(12, 'https://api.github.com/repos/Acme/Shop'), row(13, 'https://api.github.com/repos/acme/shop-two')]);
      const { tracker } = trackerFor([ok(subIssuesList(7), list), groupRead(7, 2)]);

      expect(await tracker.listSubIssues(7)).toEqual([12]);
    });

    it('rejects when a row does not say which repository it is in, as the group would be judged on a part', async () => {
      const { tracker } = trackerFor([ok(subIssuesList(7), JSON.stringify([row(12), row(13, null)])), groupRead(7, 2)]);

      await expect(tracker.listSubIssues(7)).rejects.toThrow(/did not say which repository sub-issue #13 of #7 is in/);
    });
  });

  describe('the count GitHub gives for the group', () => {
    it('rejects a list that is shorter than sub_issues_summary.total: closed sub-issues may be missing from it', async () => {
      const { tracker } = trackerFor([ok(subIssuesList(7), rows([12, 13])), groupRead(7, 3)]);

      await expect(tracker.listSubIssues(7)).rejects.toThrow(
        'GitHub listed 2 of 3 sub-issues of #7; refusing to judge the group on a part',
      );
    });

    it('counts the rows before it leaves out those of another repository', async () => {
      const list = JSON.stringify([row(12), row(40, ELSEWHERE)]);
      const { tracker } = trackerFor([ok(subIssuesList(7), list), groupRead(7, 3)]);

      await expect(tracker.listSubIssues(7)).rejects.toThrow(/listed 2 of 3 sub-issues of #7/);
    });

    it('accepts a list that is longer than the count: a sub-issue was added since it was read', async () => {
      const { tracker } = trackerFor([ok(subIssuesList(7), rows([12, 13])), groupRead(7, 1)]);

      expect(await tracker.listSubIssues(7)).toEqual([12, 13]);
    });

    it('rejects when the group carries no count, as the list cannot be checked', async () => {
      const { tracker } = trackerFor([ok(subIssuesList(7), rows([12])), groupRead(7, undefined)]);

      await expect(tracker.listSubIssues(7)).rejects.toThrow(/did not return sub_issues_summary\.total of #7/);
    });

    it('rejects when the group cannot be read', async () => {
      const { tracker } = trackerFor([
        ok(subIssuesList(7), rows([12])),
        failing(['api', 'repos/acme/shop/issues/7'], 'gh: Server error (HTTP 500)'),
      ]);

      await expect(tracker.listSubIssues(7)).rejects.toThrow(/500/);
    });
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

  it('answers FOREIGN_PARENT for a parent in another repository, which its number does not identify', async () => {
    const { tracker } = trackerFor([parentOf(12, 7, ELSEWHERE)]);

    const parent = await tracker.getParent(12);

    expect(parent).toBe(FOREIGN_PARENT);
    expect(parent).not.toBe(7);
  });

  it('reads the repository of the parent whatever its letter case', async () => {
    const { tracker } = trackerFor([parentOf(12, 7, 'https://api.github.com/repos/ACME/Shop')]);
    expect(await tracker.getParent(12)).toBe(7);
  });

  it('rejects when the parent does not say which repository it is in', async () => {
    const { tracker } = trackerFor([parentOf(12, 7, null)]);
    await expect(tracker.getParent(12)).rejects.toThrow(/did not say which repository the parent issue of #12 is in/);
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

  it('refuses an issue whose parent is in another repository, even one numbered like this group, and posts nothing', async () => {
    const { run, tracker } = trackerFor([issueRead(12, 4242), parentOf(12, 7, ELSEWHERE)]);

    await expect(tracker.addSubIssue(7, 12)).rejects.toThrow('#12 already has a parent in another repository');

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

  it('does nothing when the parent is in another repository, even one numbered like this group', async () => {
    const { run, tracker } = trackerFor([parentOf(12, 7, ELSEWHERE)]);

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
