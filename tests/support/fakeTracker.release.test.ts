import { describe, expect, it } from 'vitest';
import { GROUP_LABEL } from '../../src/tracker/types.js';
import { FakeTracker, type FakeIssue, type FakePr } from './fakeTracker.js';

/** A tracker holding the given issues, seeded directly so no write is counted. */
function trackerWith(...numbers: number[]): FakeTracker {
  const tracker = new FakeTracker();
  for (const number of numbers) {
    const issue: FakeIssue = { number, title: `Issue ${number}`, body: '', labels: [], open: true, onBoard: false };
    tracker.issues.push(issue);
  }
  return tracker;
}

/** An open PR from a branch of this repository, filed under no task. */
const releasePr = (number: number, head: string, extra: Partial<FakePr> = {}): FakePr => ({
  number,
  url: `https://github.test/pull/${number}`,
  merged: false,
  baseRef: 'main',
  body: `Body of ${number}`,
  head,
  ...extra,
});

describe('FakeTracker milestones', () => {
  it('creates a milestone that is open, numbered from 1, apart from the issue numbers', async () => {
    const tracker = trackerWith(40, 41);

    expect(await tracker.createMilestone('v1.3.0')).toBe(1);
    expect(await tracker.createMilestone('v1.4.0')).toBe(2);
    expect(await tracker.listMilestones('all')).toEqual([
      { number: 1, title: 'v1.3.0', state: 'open', openIssues: 0, closedIssues: 0 },
      { number: 2, title: 'v1.4.0', state: 'open', openIssues: 0, closedIssues: 0 },
    ]);
  });

  it('refuses a title another milestone has, as GitHub does with 422', async () => {
    const tracker = new FakeTracker();
    await tracker.createMilestone('v1.3.0');

    await expect(tracker.createMilestone('v1.3.0')).rejects.toThrow(/v1\.3\.0.*already exists/);
    expect(await tracker.listMilestones('all')).toHaveLength(1);
  });

  it('lists the open ones for open, all of them for all, by number', async () => {
    const tracker = new FakeTracker();
    const first = await tracker.createMilestone('v1.0.0');
    await tracker.createMilestone('v1.1.0');
    const third = await tracker.createMilestone('v1.2.0');
    await tracker.updateMilestone(first, { state: 'closed' });
    await tracker.updateMilestone(third, { state: 'closed' });

    expect(await tracker.listMilestones('open')).toEqual([{ number: 2, title: 'v1.1.0', state: 'open', openIssues: 0, closedIssues: 0 }]);
    expect((await tracker.listMilestones('all')).map(m => [m.number, m.state])).toEqual([
      [1, 'closed'],
      [2, 'open'],
      [3, 'closed'],
    ]);
  });

  it('hands out copies: changing a listed milestone changes nothing in the tracker', async () => {
    const tracker = new FakeTracker();
    await tracker.createMilestone('v1.3.0');

    const [listed] = await tracker.listMilestones('all');
    listed!.title = 'changed';

    expect((await tracker.listMilestones('all'))[0]?.title).toBe('v1.3.0');
  });

  it('counts the open and the closed issues in each milestone, as GitHub does', async () => {
    const tracker = trackerWith(10, 11, 12, 13, 14);
    const first = await tracker.createMilestone('v1.3.0');
    const second = await tracker.createMilestone('v1.4.0');
    await tracker.setMilestone(10, first);
    await tracker.setMilestone(11, first);
    await tracker.setMilestone(12, first);
    await tracker.setMilestone(13, second);
    tracker.issues.find(issue => issue.number === 11)!.open = false;
    tracker.issues.find(issue => issue.number === 12)!.open = false;

    expect(await tracker.listMilestones('all')).toEqual([
      { number: first, title: 'v1.3.0', state: 'open', openIssues: 1, closedIssues: 2 },
      { number: second, title: 'v1.4.0', state: 'open', openIssues: 1, closedIssues: 0 },
    ]);
  });

  it('follows an issue that leaves its milestone, moves to another or is closed', async () => {
    const tracker = trackerWith(10, 11);
    const first = await tracker.createMilestone('v1.3.0');
    const second = await tracker.createMilestone('v1.4.0');
    await tracker.setMilestone(10, first);
    await tracker.setMilestone(11, first);

    await tracker.setMilestone(11, second);
    await tracker.setMilestone(10, null);
    tracker.issues.find(issue => issue.number === 11)!.open = false;

    expect((await tracker.listMilestones('open')).map(m => [m.number, m.openIssues, m.closedIssues])).toEqual([
      [first, 0, 0],
      [second, 0, 1],
    ]);
  });

  it('counts the issues of a closed milestone too, and the counts of a copy do not change the tracker', async () => {
    const tracker = trackerWith(10);
    const number = await tracker.createMilestone('v1.3.0');
    await tracker.setMilestone(10, number);
    await tracker.updateMilestone(number, { state: 'closed' });

    const [listed] = await tracker.listMilestones('all');
    expect(listed).toEqual({ number, title: 'v1.3.0', state: 'closed', openIssues: 1, closedIssues: 0 });
    listed!.openIssues = 99;

    expect((await tracker.listMilestones('all'))[0]?.openIssues).toBe(1);
    expect(tracker.milestones).toEqual([{ number, title: 'v1.3.0', state: 'closed' }]);
  });

  it('updates the title and the state, each on its own or together', async () => {
    const tracker = new FakeTracker();
    const number = await tracker.createMilestone('v1.3.0');

    await tracker.updateMilestone(number, { state: 'closed' });
    expect(await tracker.listMilestones('all')).toEqual([{ number, title: 'v1.3.0', state: 'closed', openIssues: 0, closedIssues: 0 }]);

    await tracker.updateMilestone(number, { title: 'v1.3.1' });
    expect(await tracker.listMilestones('all')).toEqual([{ number, title: 'v1.3.1', state: 'closed', openIssues: 0, closedIssues: 0 }]);

    await tracker.updateMilestone(number, { title: 'v1.3.2', state: 'open' });
    expect(await tracker.listMilestones('all')).toEqual([{ number, title: 'v1.3.2', state: 'open', openIssues: 0, closedIssues: 0 }]);

    await tracker.updateMilestone(number, {});
    expect(await tracker.listMilestones('all')).toEqual([{ number, title: 'v1.3.2', state: 'open', openIssues: 0, closedIssues: 0 }]);
  });

  it('rejects an update of a milestone that does not exist, and a rename to a title that is taken', async () => {
    const tracker = new FakeTracker();
    await tracker.createMilestone('v1.3.0');
    const second = await tracker.createMilestone('v1.4.0');

    await expect(tracker.updateMilestone(9, { state: 'closed' })).rejects.toThrow(/milestone #9 not found/);
    await expect(tracker.updateMilestone(second, { title: 'v1.3.0' })).rejects.toThrow(/v1\.3\.0.*already exists/);
    expect(await tracker.listMilestones('all')).toEqual([
      { number: 1, title: 'v1.3.0', state: 'open', openIssues: 0, closedIssues: 0 },
      { number: 2, title: 'v1.4.0', state: 'open', openIssues: 0, closedIssues: 0 },
    ]);
  });

  it('allows a milestone to keep its own title in an update', async () => {
    const tracker = new FakeTracker();
    const number = await tracker.createMilestone('v1.3.0');

    await expect(tracker.updateMilestone(number, { title: 'v1.3.0', state: 'closed' })).resolves.toBeUndefined();
  });

  it('counts the writes, and not the reads', async () => {
    const tracker = trackerWith(12);
    await tracker.listMilestones('all');
    expect(tracker.writes).toBe(0);

    const number = await tracker.createMilestone('v1.3.0');
    await tracker.updateMilestone(number, { state: 'closed' });
    await tracker.setMilestone(12, number);

    expect(tracker.writes).toBe(3);
  });

  it('fails the next call of each method once after failNext, without applying it', async () => {
    const tracker = trackerWith(12);
    const number = await tracker.createMilestone('v1.3.0');

    tracker.failNext('listMilestones');
    await expect(tracker.listMilestones('all')).rejects.toThrow(/listMilestones failed/);
    await expect(tracker.listMilestones('all')).resolves.toHaveLength(1);

    tracker.failNext('createMilestone');
    await expect(tracker.createMilestone('v1.4.0')).rejects.toThrow(/createMilestone failed/);
    expect(await tracker.listMilestones('all')).toHaveLength(1);

    tracker.failNext('updateMilestone');
    await expect(tracker.updateMilestone(number, { state: 'closed' })).rejects.toThrow(/updateMilestone failed/);
    expect((await tracker.listMilestones('all'))[0]?.state).toBe('open');

    tracker.failNext('setMilestone');
    await expect(tracker.setMilestone(12, number)).rejects.toThrow(/setMilestone failed/);
    expect(await tracker.getIssue(12)).not.toHaveProperty('milestone');
  });
});

describe('FakeTracker.setMilestone', () => {
  it('puts the milestone on the issue, which getIssue then reports as number and title', async () => {
    const tracker = trackerWith(12, 13);
    const number = await tracker.createMilestone('v1.3.0');

    await tracker.setMilestone(12, number);

    expect(await tracker.getIssue(12)).toEqual({
      number: 12,
      title: 'Issue 12',
      url: 'https://github.test/issues/12',
      open: true,
      milestone: { number, title: 'v1.3.0' },
    });
    expect(await tracker.getIssue(13)).not.toHaveProperty('milestone');
  });

  it('follows a rename of the milestone', async () => {
    const tracker = trackerWith(12);
    const number = await tracker.createMilestone('v1.3.0');
    await tracker.setMilestone(12, number);

    await tracker.updateMilestone(number, { title: 'v1.3.1' });

    expect((await tracker.getIssue(12)).milestone).toEqual({ number, title: 'v1.3.1' });
  });

  it('moves the issue to another milestone, and null clears it', async () => {
    const tracker = trackerWith(12);
    const first = await tracker.createMilestone('v1.3.0');
    const second = await tracker.createMilestone('v1.4.0');

    await tracker.setMilestone(12, first);
    await tracker.setMilestone(12, second);
    expect((await tracker.getIssue(12)).milestone).toEqual({ number: second, title: 'v1.4.0' });

    await tracker.setMilestone(12, null);
    expect(await tracker.getIssue(12)).not.toHaveProperty('milestone');
  });

  it('reports the milestone of a group in listGroups', async () => {
    const tracker = trackerWith(7);
    tracker.issues[0]!.labels = [GROUP_LABEL];
    const number = await tracker.createMilestone('v1.3.0');
    await tracker.setMilestone(7, number);

    expect((await tracker.listGroups())[0]?.milestone).toEqual({ number, title: 'v1.3.0' });
  });

  it('rejects an issue that does not exist and a milestone that does not exist, changing nothing', async () => {
    const tracker = trackerWith(12);
    const number = await tracker.createMilestone('v1.3.0');

    await expect(tracker.setMilestone(99, number)).rejects.toThrow(/issue #99 not found/);
    await expect(tracker.setMilestone(12, 99)).rejects.toThrow(/milestone #99 not found/);
    expect(await tracker.getIssue(12)).not.toHaveProperty('milestone');
  });
});

describe('FakeTracker release PRs', () => {
  const input = { head: 'release/v1.3.0', base: 'main', title: 'Release v1.3.0', body: 'Release: v1.3.0' };

  it('creates an open PR numbered after every issue and PR, and answers its number and URL', async () => {
    const tracker = trackerWith(40);
    tracker.prs.push(releasePr(55, 'feature/x'));

    const created = await tracker.createPr(input);

    expect(created).toEqual({ number: 56, url: 'https://github.test/pull/56' });
    expect(await tracker.getPr(56)).toMatchObject({
      number: 56,
      url: 'https://github.test/pull/56',
      merged: false,
      baseRef: 'main',
      body: 'Release: v1.3.0',
    });
  });

  it('refuses a second open PR with the same head and base, as GitHub does with 422, and creates nothing', async () => {
    const tracker = new FakeTracker();
    await tracker.createPr(input);

    await expect(tracker.createPr({ ...input, title: 'Again' })).rejects.toThrow(
      /a pull request for release\/v1\.3\.0 into main already exists/,
    );
    expect(tracker.prs).toHaveLength(1);
  });

  it('opens a PR from a head whose earlier PR was closed or merged, or into another base', async () => {
    const tracker = new FakeTracker();
    tracker.prs.push(releasePr(30, 'release/v1.3.0', { closed: true }), releasePr(31, 'release/v1.3.0', { merged: true }));

    await tracker.createPr(input);
    await tracker.createPr({ ...input, base: 'next' });

    expect(tracker.prs).toHaveLength(4);
  });

  it('numbers the next issue after a PR it created', async () => {
    const tracker = trackerWith(40);
    const { number } = await tracker.createPr(input);

    const issue = await tracker.createIssue('T', 'B', []);

    expect(issue.number).toBe(number + 1);
  });

  it('lists the open PRs from this repository whose head starts with the prefix, as number, url, head and body, by number', async () => {
    const tracker = new FakeTracker();
    tracker.prs.push(
      releasePr(31, 'release/v1.4.0'),
      releasePr(30, 'feature/x'),
      releasePr(29, 'release/v1.3.0'),
      releasePr(28, 'prerelease/v1'),
    );

    expect(await tracker.listOpenPrsByHeadPrefix('release/')).toEqual([
      { number: 29, url: 'https://github.test/pull/29', head: 'release/v1.3.0', body: 'Body of 29' },
      { number: 31, url: 'https://github.test/pull/31', head: 'release/v1.4.0', body: 'Body of 31' },
    ]);
  });

  it('lists a PR it created', async () => {
    const tracker = new FakeTracker();
    const { number } = await tracker.createPr(input);

    expect(await tracker.listOpenPrsByHeadPrefix('release/')).toEqual([
      { number, url: `https://github.test/pull/${number}`, head: 'release/v1.3.0', body: 'Release: v1.3.0' },
    ]);
  });

  it('leaves out a PR from a fork, a merged PR, a closed PR and a PR that has no head', async () => {
    const tracker = new FakeTracker();
    tracker.prs.push(
      releasePr(30, 'release/v1.0.0', { fromFork: true }),
      releasePr(31, 'release/v1.1.0', { merged: true }),
      releasePr(32, 'release/v1.2.0', { closed: true }),
      { ...releasePr(33, 'x'), head: undefined },
      releasePr(34, 'release/v1.4.0'),
    );

    expect((await tracker.listOpenPrsByHeadPrefix('release/')).map(p => p.number)).toEqual([34]);
  });

  it('is not a task PR: listTaskPrs of any issue does not return it', async () => {
    const tracker = trackerWith(40);
    await tracker.createPr(input);

    expect(await tracker.listTaskPrs(40)).toEqual([]);
  });

  it('updates the title, the body and the state of a PR, each on its own', async () => {
    const tracker = new FakeTracker();
    const { number } = await tracker.createPr(input);

    await tracker.updatePr(number, { body: 'Release: v1.3.0\nIncludes #12' });
    expect((await tracker.getPr(number))?.body).toBe('Release: v1.3.0\nIncludes #12');
    expect(tracker.prs.find(p => p.number === number)?.title).toBe('Release v1.3.0');

    await tracker.updatePr(number, { title: 'Release v1.3.1' });
    expect(tracker.prs.find(p => p.number === number)?.title).toBe('Release v1.3.1');
    expect((await tracker.getPr(number))?.body).toBe('Release: v1.3.0\nIncludes #12');
    expect(await tracker.listOpenPrsByHeadPrefix('release/')).toHaveLength(1);

    await tracker.updatePr(number, { state: 'closed' });
    expect(await tracker.listOpenPrsByHeadPrefix('release/')).toEqual([]);
    expect(await tracker.getPr(number)).toBeDefined();
  });

  it('shows an updated body in the listing', async () => {
    const tracker = new FakeTracker();
    const { number } = await tracker.createPr(input);

    await tracker.updatePr(number, { body: 'new' });

    expect((await tracker.listOpenPrsByHeadPrefix('release/'))[0]?.body).toBe('new');
  });

  it('rejects an update of a PR that does not exist', async () => {
    const tracker = new FakeTracker();
    await expect(tracker.updatePr(9, { title: 'x' })).rejects.toThrow(/PR #9 not found/);
  });

  it('counts the writes, and not the reads', async () => {
    const tracker = new FakeTracker();
    await tracker.listOpenPrsByHeadPrefix('release/');
    expect(tracker.writes).toBe(0);

    const { number } = await tracker.createPr(input);
    await tracker.updatePr(number, { state: 'closed' });

    expect(tracker.writes).toBe(2);
  });

  it('fails the next call of each method once after failNext, without applying it', async () => {
    const tracker = new FakeTracker();

    tracker.failNext('createPr');
    await expect(tracker.createPr(input)).rejects.toThrow(/createPr failed/);
    expect(tracker.prs).toEqual([]);
    const { number } = await tracker.createPr(input);

    tracker.failNext('updatePr');
    await expect(tracker.updatePr(number, { state: 'closed' })).rejects.toThrow(/updatePr failed/);
    expect(await tracker.listOpenPrsByHeadPrefix('release/')).toHaveLength(1);

    tracker.failNext('listOpenPrsByHeadPrefix');
    await expect(tracker.listOpenPrsByHeadPrefix('release/')).rejects.toThrow(/listOpenPrsByHeadPrefix failed/);
    await expect(tracker.listOpenPrsByHeadPrefix('release/')).resolves.toHaveLength(1);
  });
});
