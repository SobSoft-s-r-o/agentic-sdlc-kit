import { describe, expect, it } from 'vitest';
import { FOREIGN_PARENT, GROUP_LABEL } from '../../src/tracker/types.js';
import { FakeTracker, type FakeIssue } from './fakeTracker.js';

/** A tracker holding the given issues, seeded directly so no write is counted. */
function trackerWith(...issues: { number: number; labels?: string[]; open?: boolean; title?: string }[]): FakeTracker {
  const tracker = new FakeTracker();
  for (const { number, labels = [], open = true, title = `Issue ${number}` } of issues) {
    const issue: FakeIssue = { number, title, body: '', labels, open, onBoard: false };
    tracker.issues.push(issue);
  }
  return tracker;
}

/** Issue 7 and 8 are groups, 12 and 13 and 14 are plain issues. */
const standard = (): FakeTracker =>
  trackerWith(
    { number: 7, labels: [GROUP_LABEL] },
    { number: 8, labels: [GROUP_LABEL] },
    { number: 12 },
    { number: 13 },
    { number: 14 },
  );

describe('GROUP_LABEL', () => {
  it('is sdlc:group', () => {
    expect(GROUP_LABEL).toBe('sdlc:group');
  });
});

describe('FakeTracker sub-issues', () => {
  it('lists a member after it is added, and names its group as the parent', async () => {
    const tracker = standard();
    await tracker.addSubIssue(7, 12);

    expect(await tracker.listSubIssues(7)).toEqual([12]);
    expect(await tracker.getParent(12)).toBe(7);
  });

  it('lists members in ascending order whatever order they were added in', async () => {
    const tracker = standard();
    await tracker.addSubIssue(7, 14);
    await tracker.addSubIssue(7, 12);
    await tracker.addSubIssue(7, 13);

    expect(await tracker.listSubIssues(7)).toEqual([12, 13, 14]);
  });

  it('lists nothing for a group without members, and no parent for an unlinked issue', async () => {
    const tracker = standard();
    expect(await tracker.listSubIssues(7)).toEqual([]);
    expect(await tracker.getParent(12)).toBeUndefined();
  });

  it('keeps the members of each group apart', async () => {
    const tracker = standard();
    await tracker.addSubIssue(7, 12);
    await tracker.addSubIssue(8, 13);

    expect(await tracker.listSubIssues(7)).toEqual([12]);
    expect(await tracker.listSubIssues(8)).toEqual([13]);
  });

  it('adding the same member twice is one link', async () => {
    const tracker = standard();
    await tracker.addSubIssue(7, 12);
    await tracker.addSubIssue(7, 12);

    expect(await tracker.listSubIssues(7)).toEqual([12]);
    expect(await tracker.getParent(12)).toBe(7);
  });

  it('refuses to add a member that belongs to another group, and leaves the link alone', async () => {
    const tracker = standard();
    await tracker.addSubIssue(7, 12);

    await expect(tracker.addSubIssue(8, 12)).rejects.toThrow('#12 already belongs to group #7');
    expect(await tracker.listSubIssues(8)).toEqual([]);
    expect(await tracker.getParent(12)).toBe(7);
  });

  it('removing a member leaves it without a parent and out of the list', async () => {
    const tracker = standard();
    await tracker.addSubIssue(7, 12);
    await tracker.addSubIssue(7, 13);
    await tracker.removeSubIssue(7, 12);

    expect(await tracker.getParent(12)).toBeUndefined();
    expect(await tracker.listSubIssues(7)).toEqual([13]);
  });

  it('removing a member that is not linked is a no-op', async () => {
    const tracker = standard();
    await expect(tracker.removeSubIssue(7, 12)).resolves.toBeUndefined();
    expect(await tracker.getParent(12)).toBeUndefined();
  });

  it('removing a member from a group it does not belong to leaves its own group alone', async () => {
    const tracker = standard();
    await tracker.addSubIssue(7, 12);

    await tracker.removeSubIssue(8, 12);

    expect(await tracker.getParent(12)).toBe(7);
    expect(await tracker.listSubIssues(7)).toEqual([12]);
  });

  it('can add a member again after it was removed, to another group', async () => {
    const tracker = standard();
    await tracker.addSubIssue(7, 12);
    await tracker.removeSubIssue(7, 12);
    await tracker.addSubIssue(8, 12);

    expect(await tracker.getParent(12)).toBe(8);
  });

  it('rejects an issue that does not exist', async () => {
    const tracker = standard();
    await expect(tracker.addSubIssue(7, 99)).rejects.toThrow(/#99 not found/);
    await expect(tracker.addSubIssue(99, 12)).rejects.toThrow(/#99 not found/);
    await expect(tracker.listSubIssues(99)).rejects.toThrow(/#99 not found/);
    await expect(tracker.getParent(99)).rejects.toThrow(/#99 not found/);
    expect(await tracker.getParent(12)).toBeUndefined();
  });

  it('answers FOREIGN_PARENT for an issue whose parent is in another repository, which is not a parent that is a number', async () => {
    const tracker = standard();
    tracker.foreignParents.add(12);

    expect(await tracker.getParent(12)).toBe(FOREIGN_PARENT);
    expect(await tracker.getParent(13)).toBeUndefined();
    expect(await tracker.listSubIssues(7)).toEqual([]);
  });

  it('refuses to add an issue whose parent is in another repository, and links nothing', async () => {
    const tracker = standard();
    tracker.foreignParents.add(12);

    await expect(tracker.addSubIssue(7, 12)).rejects.toThrow('#12 already has a parent in another repository');

    expect(await tracker.listSubIssues(7)).toEqual([]);
    expect(await tracker.getParent(12)).toBe(FOREIGN_PARENT);
  });

  it('leaves an issue whose parent is in another repository alone on remove', async () => {
    const tracker = standard();
    tracker.foreignParents.add(12);

    await tracker.removeSubIssue(7, 12);

    expect(await tracker.getParent(12)).toBe(FOREIGN_PARENT);
  });

  it('counts add and remove as writes and the reads as none', async () => {
    const tracker = standard();
    await tracker.addSubIssue(7, 12);
    await tracker.removeSubIssue(7, 12);
    expect(tracker.writes).toBe(2);

    await tracker.listSubIssues(7);
    await tracker.getParent(12);
    await tracker.listGroups();
    expect(tracker.writes).toBe(2);
  });

  it('failNext fails each new method once and applies nothing', async () => {
    const tracker = standard();

    tracker.failNext('addSubIssue');
    await expect(tracker.addSubIssue(7, 12)).rejects.toThrow(/addSubIssue failed \(injected by failNext\)/);
    expect(await tracker.getParent(12)).toBeUndefined();
    expect(tracker.writes).toBe(0);
    await tracker.addSubIssue(7, 12);

    tracker.failNext('removeSubIssue');
    await expect(tracker.removeSubIssue(7, 12)).rejects.toThrow(/removeSubIssue failed/);
    expect(await tracker.getParent(12)).toBe(7);
    await tracker.removeSubIssue(7, 12);
    expect(await tracker.getParent(12)).toBeUndefined();

    tracker.failNext('listSubIssues');
    await expect(tracker.listSubIssues(7)).rejects.toThrow(/listSubIssues failed/);
    await expect(tracker.listSubIssues(7)).resolves.toEqual([]);

    tracker.failNext('getParent');
    await expect(tracker.getParent(12)).rejects.toThrow(/getParent failed/);
    await expect(tracker.getParent(12)).resolves.toBeUndefined();

    tracker.failNext('listGroups');
    await expect(tracker.listGroups()).rejects.toThrow(/listGroups failed/);
    await expect(tracker.listGroups()).resolves.toHaveLength(2);
  });
});

describe('FakeTracker.listGroups', () => {
  it('lists open and closed issues labelled sdlc:group, oldest first, as IssueInfo', async () => {
    const tracker = trackerWith(
      { number: 9, labels: [GROUP_LABEL], open: false, title: 'Closed group' },
      { number: 3, labels: ['sdlc:task'], title: 'A task' },
      { number: 5, labels: [GROUP_LABEL, 'extra'], title: 'Open group' },
      { number: 6, labels: [] },
    );

    expect(await tracker.listGroups()).toEqual([
      { number: 5, title: 'Open group', url: 'https://github.test/issues/5', open: true },
      { number: 9, title: 'Closed group', url: 'https://github.test/issues/9', open: false },
    ]);
  });

  it('is empty when no issue is a group', async () => {
    expect(await trackerWith({ number: 1 }).listGroups()).toEqual([]);
  });
});
