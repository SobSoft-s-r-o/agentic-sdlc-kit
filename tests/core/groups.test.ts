import { describe, expect, it } from 'vitest';
import { groupBoardFields, groupCounts, groupProgress, type GroupMemberState } from '../../src/core/groups.js';
import { STATUS_LABELS, type BoardFields } from '../../src/core/projection.js';
import type { Status } from '../../src/core/types.js';

/** Members numbered from 10, one per entry: a status, or `cancelled` for a done task that was cancelled. */
const members = (...entries: (Status | 'cancelled')[]): GroupMemberState[] =>
  entries.map((entry, index) =>
    entry === 'cancelled'
      ? { issue: 10 + index, status: 'done', outcome: 'cancelled' }
      : { issue: 10 + index, status: entry, ...(entry === 'done' && { outcome: 'completed' as const }) },
  );

describe('groupProgress', () => {
  const table: [string, (Status | 'cancelled')[], ReturnType<typeof groupProgress>][] = [
    ['every member is done', ['done', 'done', 'done'], 'done'],
    ['a member is done and the others are cancelled', ['done', 'cancelled', 'cancelled'], 'done'],
    ['every member is done or cancelled', ['done', 'cancelled', 'done'], 'done'],
    ['one member is in review', ['done', 'in_review', 'awaiting_deployment'], 'in_progress'],
    ['one member is in progress', ['awaiting_deployment', 'in_progress'], 'in_progress'],
    ['one member is still in the backlog', ['awaiting_deployment', 'backlog'], 'in_progress'],
    ['one member is blocked', ['awaiting_deployment', 'blocked'], 'in_progress'],
    ['one member is paused', ['done', 'paused'], 'in_progress'],
    ['one member is ready', ['done', 'ready'], 'in_progress'],
    ['every member awaits deployment', ['awaiting_deployment', 'awaiting_deployment'], 'awaiting_deployment'],
    ['members await deployment or are done', ['awaiting_deployment', 'done'], 'awaiting_deployment'],
    ['members await deployment or are cancelled', ['awaiting_deployment', 'cancelled'], 'awaiting_deployment'],
    ['members are done, awaiting deployment and cancelled', ['done', 'awaiting_deployment', 'cancelled'], 'awaiting_deployment'],
    // Nothing shipped, so it is not done: the group stays open.
    ['every member is cancelled', ['cancelled', 'cancelled'], 'in_progress'],
    ['the only member is cancelled', ['cancelled'], 'in_progress'],
    ['the group has no member', [], 'in_progress'],
  ];

  it.each(table)('is correct when %s', (_name, entries, expected) => {
    expect(groupProgress(members(...entries))).toBe(expected);
  });

  it('takes a done member without an outcome for a done one, not a cancelled one', () => {
    expect(groupProgress([{ issue: 1, status: 'done' }])).toBe('done');
  });

  it('does not take a member that is not done for cancelled, whatever its outcome says', () => {
    expect(groupProgress([{ issue: 1, status: 'in_progress', outcome: 'cancelled' }])).toBe('in_progress');
  });
});

describe('groupCounts', () => {
  it('counts the members that have merged out of those that count, and the cancelled ones apart', () => {
    expect(groupCounts(members('done', 'awaiting_deployment', 'in_review', 'cancelled'))).toEqual({
      merged: 2,
      total: 3,
      cancelled: 1,
    });
  });

  it('is all zeros for a group without a member', () => {
    expect(groupCounts([])).toEqual({ merged: 0, total: 0, cancelled: 0 });
  });
});

describe('groupBoardFields', () => {
  const EMPTY: Omit<BoardFields, 'status'> = {
    phase: '',
    type: '',
    waitingOn: '',
    summary: '',
    currentStep: '',
    nextStep: '',
    pendingTargets: '',
    agent: '',
    lastUpdate: '',
  };

  it.each(['in_progress', 'awaiting_deployment', 'done'] as const)('sets only the Status, to the label of %s', progress => {
    expect(groupBoardFields(progress)).toEqual({ status: STATUS_LABELS[progress], ...EMPTY });
  });
});
