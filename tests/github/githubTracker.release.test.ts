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

/** What GitHub sends as the request body of the Nth call. */
const bodyOf = (run: FakeGh, index: number): unknown => JSON.parse(run.inputs[index] as string);

describe('GitHubTracker.listMilestones', () => {
  const milestoneList = (state: string): string[] => [
    'api', '--paginate', `repos/acme/shop/milestones?state=${state}&per_page=100`,
  ];
  /** A milestone as GitHub returns it: more fields than the tracker reads. */
  const row = (number: number, state: string, extra: Record<string, unknown> = {}) => ({
    number,
    title: `v1.${number}.0`,
    state,
    description: 'x',
    open_issues: 2,
    closed_issues: 0,
    html_url: `https://github.com/acme/shop/milestone/${number}`,
    ...extra,
  });

  it('reads state=all, keeps only number, title, state and the issue counts, and sorts by number', async () => {
    const { run, tracker } = trackerFor([
      ok(milestoneList('all'), JSON.stringify([row(9, 'closed', { open_issues: 0, closed_issues: 4 }), row(3, 'open')])),
    ]);

    expect(await tracker.listMilestones('all')).toEqual([
      { number: 3, title: 'v1.3.0', state: 'open', openIssues: 2, closedIssues: 0 },
      { number: 9, title: 'v1.9.0', state: 'closed', openIssues: 0, closedIssues: 4 },
    ]);
    expect(run.calls).toEqual([milestoneList('all')]);
  });

  it('reads state=open when asked for the open ones', async () => {
    const { run, tracker } = trackerFor([ok(milestoneList('open'), JSON.stringify([row(3, 'open')]))]);

    expect(await tracker.listMilestones('open')).toEqual([
      { number: 3, title: 'v1.3.0', state: 'open', openIssues: 2, closedIssues: 0 },
    ]);
    expect(run.calls).toEqual([milestoneList('open')]);
  });

  it('reads the counts from open_issues and closed_issues, whatever the other numbers of the row are', async () => {
    const { tracker } = trackerFor([
      ok(milestoneList('all'), JSON.stringify([row(3, 'open', { open_issues: 0, closed_issues: 7 })])),
    ]);

    expect(await tracker.listMilestones('all')).toEqual([
      { number: 3, title: 'v1.3.0', state: 'open', openIssues: 0, closedIssues: 7 },
    ]);
  });

  it.each([
    ['open_issues is missing', { open_issues: undefined }],
    ['closed_issues is missing', { closed_issues: undefined }],
    ['open_issues is a string', { open_issues: '0' }],
    ['closed_issues is null', { closed_issues: null }],
    ['open_issues is negative', { open_issues: -1 }],
    ['closed_issues is not a whole number', { closed_issues: 1.5 }],
  ])('rejects a row whose count is unreadable (%s), as a missing 0 could close a milestone that has open issues', async (_name, extra) => {
    const { tracker } = trackerFor([ok(milestoneList('all'), JSON.stringify([row(3, 'open', { closed_issues: 2, ...extra })]))]);

    await expect(tracker.listMilestones('all')).rejects.toThrow(/milestone #3 .*(open_issues|closed_issues)/);
  });

  it('pages past 100 milestones, whether gh prints one array per page or one stitched array', async () => {
    const first = Array.from({ length: 100 }, (_, i) => row(200 - i, 'closed'));
    const second = Array.from({ length: 5 }, (_, i) => row(100 - i, 'open'));

    const perPage = trackerFor([ok(milestoneList('all'), `${JSON.stringify(first)}${JSON.stringify(second)}`)]);
    const fromPages = await perPage.tracker.listMilestones('all');
    expect(fromPages).toHaveLength(105);
    expect(fromPages[0]?.number).toBe(96);
    expect(fromPages.at(-1)?.number).toBe(200);

    const stitched = trackerFor([ok(milestoneList('all'), JSON.stringify([...first, ...second]))]);
    expect(await stitched.tracker.listMilestones('all')).toEqual(fromPages);
  });

  it('is empty when there are no milestones', async () => {
    const { tracker } = trackerFor([ok(milestoneList('all'), '[]')]);
    expect(await tracker.listMilestones('all')).toEqual([]);
  });

  it('rejects a row whose state is neither open nor closed, as it could be reused as an open milestone', async () => {
    const { tracker } = trackerFor([ok(milestoneList('all'), JSON.stringify([row(3, 'archived')]))]);
    await expect(tracker.listMilestones('all')).rejects.toThrow(/milestone #3 .*state/);
  });

  it('rejects when the list cannot be read', async () => {
    const { tracker } = trackerFor([failing(milestoneList('all'), 'gh: Server error (HTTP 500)')]);
    await expect(tracker.listMilestones('all')).rejects.toThrow(/500/);
  });
});

describe('GitHubTracker.createMilestone', () => {
  const create = ['api', '-X', 'POST', 'repos/acme/shop/milestones'];

  it('posts the title and returns the number of the new milestone', async () => {
    const { run, tracker } = trackerFor([ok(create, JSON.stringify({ number: 5, title: 'v1.3.0', state: 'open' }))]);

    expect(await tracker.createMilestone('v1.3.0')).toBe(5);

    expect(run.calls).toEqual([[...create, '--input', '-']]);
    expect(bodyOf(run, 0)).toEqual({ title: 'v1.3.0' });
  });

  it('rejects when GitHub answers without a number', async () => {
    const { tracker } = trackerFor([ok(create, '{}')]);
    await expect(tracker.createMilestone('v1.3.0')).rejects.toThrow(/did not return the created milestone/);
  });

  it('rejects when GitHub refuses the title (one that exists already answers 422)', async () => {
    const { tracker } = trackerFor([failing(create, 'gh: Validation Failed (HTTP 422)')]);
    await expect(tracker.createMilestone('v1.3.0')).rejects.toThrow(/422/);
  });
});

describe('GitHubTracker.updateMilestone', () => {
  const patch = ['api', '-X', 'PATCH', 'repos/acme/shop/milestones/5'];

  it('patches the state alone, sending nothing else', async () => {
    const { run, tracker } = trackerFor([ok(patch, '{"number":5}')]);

    await tracker.updateMilestone(5, { state: 'closed' });

    expect(run.calls).toEqual([[...patch, '--input', '-']]);
    expect(bodyOf(run, 0)).toEqual({ state: 'closed' });
  });

  it('patches the title alone', async () => {
    const { run, tracker } = trackerFor([ok(patch, '{"number":5}')]);

    await tracker.updateMilestone(5, { title: 'v1.3.1' });

    expect(bodyOf(run, 0)).toEqual({ title: 'v1.3.1' });
  });

  it('patches title and state together, and leaves out a key that is undefined', async () => {
    const both = trackerFor([ok(patch, '{"number":5}')]);
    await both.tracker.updateMilestone(5, { title: 'v1.3.1', state: 'open' });
    expect(bodyOf(both.run, 0)).toEqual({ title: 'v1.3.1', state: 'open' });

    const undefinedTitle = trackerFor([ok(patch, '{"number":5}')]);
    await undefinedTitle.tracker.updateMilestone(5, { title: undefined, state: 'closed' });
    expect(undefinedTitle.run.inputs[0]).toBe('{"state":"closed"}');
  });

  it('calls GitHub for nothing when the patch is empty', async () => {
    const { run, tracker } = trackerFor([]);

    await expect(tracker.updateMilestone(5, {})).resolves.toBeUndefined();

    expect(run.calls).toEqual([]);
  });

  it('rejects when GitHub refuses the change', async () => {
    const { tracker } = trackerFor([failing(patch, 'gh: Not Found (HTTP 404)')]);
    await expect(tracker.updateMilestone(5, { state: 'closed' })).rejects.toThrow(/404/);
  });
});

describe('GitHubTracker.setMilestone', () => {
  const patch = ['api', '-X', 'PATCH', 'repos/acme/shop/issues/12'];

  it('patches the issue with the milestone number', async () => {
    const { run, tracker } = trackerFor([ok(patch, '{"number":12}')]);

    await tracker.setMilestone(12, 5);

    expect(run.calls).toEqual([[...patch, '--input', '-']]);
    expect(bodyOf(run, 0)).toEqual({ milestone: 5 });
  });

  it('sends milestone null to clear it, not an omitted key', async () => {
    const { run, tracker } = trackerFor([ok(patch, '{"number":12}')]);

    await tracker.setMilestone(12, null);

    expect(run.inputs[0]).toBe('{"milestone":null}');
  });

  it('rejects when GitHub refuses the change', async () => {
    const { tracker } = trackerFor([failing(patch, 'gh: Validation Failed (HTTP 422)')]);
    await expect(tracker.setMilestone(12, 99)).rejects.toThrow(/422/);
  });
});

describe('IssueInfo.milestone', () => {
  const view = ['issue', 'view', '14', '--repo', 'acme/shop', '--json', 'number,title,url,state,milestone'];
  const issue = { number: 14, title: 'A task', url: 'https://github.com/acme/shop/issues/14', state: 'OPEN' };

  it('getIssue reads the milestone and keeps only its number and title', async () => {
    const milestone = { number: 5, title: 'v1.3.0', description: '', dueOn: null };
    const { tracker } = trackerFor([ok(view, JSON.stringify({ ...issue, milestone }))]);

    expect(await tracker.getIssue(14)).toEqual({
      number: 14,
      title: 'A task',
      url: 'https://github.com/acme/shop/issues/14',
      open: true,
      milestone: { number: 5, title: 'v1.3.0' },
    });
  });

  it('getIssue leaves the milestone out for an issue that has none', async () => {
    const { tracker } = trackerFor([ok(view, JSON.stringify({ ...issue, milestone: null }))]);

    expect(await tracker.getIssue(14)).not.toHaveProperty('milestone');
  });

  describe('listGroups', () => {
    const groupList = ['api', '--paginate', 'repos/acme/shop/issues?labels=sdlc%3Agroup&state=all&per_page=100'];
    const group = (number: number, extra: Record<string, unknown>) => ({
      number,
      title: `Group ${number}`,
      state: 'open',
      html_url: `https://github.com/acme/shop/issues/${number}`,
      ...extra,
    });

    it('reads the milestone of a group from the issue payload, and leaves it out where there is none', async () => {
      const rows = [
        group(5, { milestone: { number: 5, title: 'v1.3.0', state: 'open', open_issues: 1 } }),
        group(6, { milestone: null }),
        group(7, {}),
      ];
      const { tracker } = trackerFor([ok(groupList, JSON.stringify(rows))]);

      const groups = await tracker.listGroups();

      expect(groups[0]?.milestone).toEqual({ number: 5, title: 'v1.3.0' });
      expect(groups[1]).not.toHaveProperty('milestone');
      expect(groups[2]).not.toHaveProperty('milestone');
    });
  });
});

describe('GitHubTracker.listOpenPrsByHeadPrefix', () => {
  const pullList = ['api', '--paginate', 'repos/acme/shop/pulls?state=open&per_page=100'];
  /** An open PR as GitHub returns it; `repo: null` is a PR whose fork was deleted. */
  const pr = (number: number, ref: string, repo: string | null = 'acme/shop', extra: Record<string, unknown> = {}) => ({
    number,
    html_url: `https://github.com/acme/shop/pull/${number}`,
    body: `Body of ${number}`,
    title: `PR ${number}`,
    head: { ref, sha: 'a'.repeat(40), repo: repo === null ? null : { full_name: repo } },
    base: { ref: 'main' },
    ...extra,
  });

  it('keeps the PRs whose head branch starts with the prefix, as number, url, head and body, by number', async () => {
    const rows = [pr(31, 'release/v1.4.0'), pr(30, 'feature/x'), pr(29, 'release/v1.3.0'), pr(28, 'prerelease/v1')];
    const { run, tracker } = trackerFor([ok(pullList, JSON.stringify(rows))]);

    expect(await tracker.listOpenPrsByHeadPrefix('release/')).toEqual([
      { number: 29, url: 'https://github.com/acme/shop/pull/29', head: 'release/v1.3.0', body: 'Body of 29' },
      { number: 31, url: 'https://github.com/acme/shop/pull/31', head: 'release/v1.4.0', body: 'Body of 31' },
    ]);
    expect(run.calls).toEqual([pullList]);
  });

  it('leaves out a PR from a fork, even one whose branch has the same name', async () => {
    const rows = [pr(30, 'release/v1.3.0', 'someone/shop'), pr(31, 'release/v1.3.0')];
    const { tracker } = trackerFor([ok(pullList, JSON.stringify(rows))]);

    expect((await tracker.listOpenPrsByHeadPrefix('release/')).map(p => p.number)).toEqual([31]);
  });

  it('leaves out a PR whose head repository was deleted', async () => {
    const rows = [pr(30, 'release/v1.3.0', null), pr(31, 'release/v1.4.0')];
    const { tracker } = trackerFor([ok(pullList, JSON.stringify(rows))]);

    expect((await tracker.listOpenPrsByHeadPrefix('release/')).map(p => p.number)).toEqual([31]);
  });

  it('takes the head repository for this repository whatever its letter case', async () => {
    const { tracker } = trackerFor([ok(pullList, JSON.stringify([pr(31, 'release/v1.4.0', 'Acme/Shop')]))]);

    expect((await tracker.listOpenPrsByHeadPrefix('release/')).map(p => p.number)).toEqual([31]);
  });

  it('reads a branch name by case: release/ does not match Release/', async () => {
    const { tracker } = trackerFor([ok(pullList, JSON.stringify([pr(31, 'Release/v1.4.0')]))]);

    expect(await tracker.listOpenPrsByHeadPrefix('release/')).toEqual([]);
  });

  it('reads a PR without a body as an empty one', async () => {
    const { tracker } = trackerFor([ok(pullList, JSON.stringify([pr(31, 'release/v1.4.0', 'acme/shop', { body: null })]))]);

    expect((await tracker.listOpenPrsByHeadPrefix('release/'))[0]?.body).toBe('');
  });

  it('pages past 100 PRs, whether gh prints one array per page or one stitched array', async () => {
    const first = Array.from({ length: 100 }, (_, i) => pr(300 - i, i % 2 === 0 ? 'release/v2' : 'feature/y'));
    const second = [pr(150, 'release/v1'), pr(149, 'feature/z'), pr(148, 'release/v3', 'someone/shop')];
    const expected = [...first, ...second].filter(p => p.head.ref.startsWith('release/') && p.head.repo?.full_name === 'acme/shop');

    const perPage = trackerFor([ok(pullList, `${JSON.stringify(first)}${JSON.stringify(second)}`)]);
    const fromPages = await perPage.tracker.listOpenPrsByHeadPrefix('release/');
    expect(fromPages.map(p => p.number)).toEqual(expected.map(p => p.number).sort((a, b) => a - b));
    expect(fromPages).toHaveLength(51);

    const stitched = trackerFor([ok(pullList, JSON.stringify([...first, ...second]))]);
    expect(await stitched.tracker.listOpenPrsByHeadPrefix('release/')).toEqual(fromPages);
  });

  it('is empty when no PR matches', async () => {
    const { tracker } = trackerFor([ok(pullList, '[]')]);
    expect(await tracker.listOpenPrsByHeadPrefix('release/')).toEqual([]);
  });

  it('rejects when the list cannot be read', async () => {
    const { tracker } = trackerFor([failing(pullList, 'gh: Server error (HTTP 500)')]);
    await expect(tracker.listOpenPrsByHeadPrefix('release/')).rejects.toThrow(/500/);
  });
});

describe('GitHubTracker.createPr', () => {
  const create = ['api', '-X', 'POST', 'repos/acme/shop/pulls'];
  const input = { head: 'release/v1.3.0', base: 'main', title: 'Release v1.3.0', body: 'Release: v1.3.0' };

  it('posts head, base, title and body and returns the number and the URL', async () => {
    const { run, tracker } = trackerFor([
      ok(create, JSON.stringify({ number: 31, html_url: 'https://github.com/acme/shop/pull/31', url: 'https://api.github.com/x' })),
    ]);

    expect(await tracker.createPr(input)).toEqual({ number: 31, url: 'https://github.com/acme/shop/pull/31' });

    expect(run.calls).toEqual([[...create, '--input', '-']]);
    expect(bodyOf(run, 0)).toEqual(input);
  });

  it('rejects when GitHub answers without a number', async () => {
    const { tracker } = trackerFor([ok(create, '{}')]);
    await expect(tracker.createPr(input)).rejects.toThrow(/did not return the created pull request/);
  });

  it('rejects when GitHub refuses it (a PR for that branch exists, or the branch has no commits)', async () => {
    const { tracker } = trackerFor([failing(create, 'gh: Validation Failed (HTTP 422)')]);
    await expect(tracker.createPr(input)).rejects.toThrow(/422/);
  });
});

describe('GitHubTracker.updatePr', () => {
  const patch = ['api', '-X', 'PATCH', 'repos/acme/shop/pulls/31'];

  it('patches only what the patch names', async () => {
    const title = trackerFor([ok(patch, '{"number":31}')]);
    await title.tracker.updatePr(31, { title: 'Release v1.3.1' });
    expect(title.run.calls).toEqual([[...patch, '--input', '-']]);
    expect(bodyOf(title.run, 0)).toEqual({ title: 'Release v1.3.1' });

    const body = trackerFor([ok(patch, '{"number":31}')]);
    await body.tracker.updatePr(31, { body: 'Includes #12' });
    expect(bodyOf(body.run, 0)).toEqual({ body: 'Includes #12' });

    const closed = trackerFor([ok(patch, '{"number":31}')]);
    await closed.tracker.updatePr(31, { state: 'closed' });
    expect(bodyOf(closed.run, 0)).toEqual({ state: 'closed' });

    const several = trackerFor([ok(patch, '{"number":31}')]);
    await several.tracker.updatePr(31, { title: 'T', body: 'B', state: undefined });
    expect(several.run.inputs[0]).toBe('{"title":"T","body":"B"}');
  });

  it('calls GitHub for nothing when the patch is empty', async () => {
    const { run, tracker } = trackerFor([]);

    await expect(tracker.updatePr(31, {})).resolves.toBeUndefined();

    expect(run.calls).toEqual([]);
  });

  it('rejects when GitHub refuses the change', async () => {
    const { tracker } = trackerFor([failing(patch, 'gh: Not Found (HTTP 404)')]);
    await expect(tracker.updatePr(31, { state: 'closed' })).rejects.toThrow(/404/);
  });
});

describe('GitHubTracker.listTaskPrs and the release PR', () => {
  const search = (issue: number): string[] => [
    'pr', 'list', '--repo', 'acme/shop', '--state', 'all', '--search', `"Related to #${issue}" in:body`,
  ];
  const GRAPHQL = ['api', 'graphql', '--input', '-'];
  const pr = (number: number, body: string) => ({
    id: `PR_kwDOAcme${number}`,
    number,
    url: `https://github.com/acme/shop/pull/${number}`,
    mergedAt: '2026-11-21T14:00:00Z',
    mergeCommit: { oid: '1'.repeat(40) },
    baseRefName: 'main',
    headRefOid: '9'.repeat(40),
    body,
    labels: [],
  });
  const RELEASE_BODY = `Release: v0.6.0\nBase: ${'a'.repeat(40)}\nIncludes #38, #40\n\nMembers: #38, #40`;

  it('drops a release PR that the search found, as its body never says "Related to": it is no task\'s PR', async () => {
    // The search is fuzzy and returns the release PR for "Related to #38"; the body decides.
    const rows = [pr(60, RELEASE_BODY), pr(61, 'Related to #38\nScope: final')];
    const { tracker } = trackerFor([
      ok(search(38), JSON.stringify(rows)),
      ok(GRAPHQL, JSON.stringify({ data: { nodes: [{ id: 'PR_kwDOAcme61', lastEditedAt: null }] } })),
    ]);

    expect((await tracker.listTaskPrs(38)).map(p => p.number)).toEqual([61]);
  });

  it('finds no PR for a member of the release when only the release PR names it', async () => {
    const { tracker } = trackerFor([ok(search(40), JSON.stringify([pr(60, RELEASE_BODY)]))]);

    expect(await tracker.listTaskPrs(40)).toEqual([]);
  });
});
