import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CommandContext } from '../../src/commands/context.js';
import { describeFlow, registerStatusCommand } from '../../src/commands/status.js';
import { loadConfig, typeRegistry } from '../../src/config/schema.js';
import type { FlowNumbers } from '../../src/core/flowNumbers.js';
import { newTask } from '../../src/core/stateMachine.js';
import type { TaskState } from '../../src/core/types.js';
import { statusReport } from '../../src/engine/status.js';
import { FakeTracker } from '../support/fakeTracker.js';
import { recordCalls, type RecordedCall } from '../support/recordCalls.js';

const cfg = loadConfig(join(dirname(fileURLToPath(import.meta.url)), '../fixtures/config/valid.yaml'));
const types = typeRegistry(cfg);

/** A Sunday, ISO week 2026-W50. The default 30 days start on Friday 2026-11-13 12:00, in 2026-W46. */
const NOW = '2026-12-13T12:00:00.000Z';

/** `at('12-01T12:00')` is `2026-12-01T12:00:00.000Z`. */
const at = (monthDayTime: string): string => `2026-${monthDayTime}:00.000Z`;

let exitCode: typeof process.exitCode;
beforeEach(() => {
  exitCode = process.exitCode;
});
afterEach(() => {
  process.exitCode = exitCode;
});

function setup() {
  const tracker = new FakeTracker();
  tracker.owners = [...cfg.owners];
  const recorded = recordCalls(tracker);
  const out: string[] = [];
  const err: string[] = [];
  const ctx: CommandContext = {
    tracker: recorded.tracker,
    cfg,
    now: () => NOW,
    out: data => out.push(data as string),
    err: text => err.push(text),
  };
  return { tracker, calls: recorded.calls, ctx, out, err };
}

type Harness = ReturnType<typeof setup>;

const feature = (issue: number, overrides: Partial<TaskState> = {}): TaskState => ({
  ...newTask({ issue, type: types.get('feature')!, summary: `Task ${issue}`, now: at('11-01T00:00') }),
  ...overrides,
});

const completed = { status: 'done', phase: 'delivery', waitingOn: 'none', outcome: 'completed' } as const;

/**
 * Five tasks in the 30 days up to NOW:
 *  #1 done 12-05 12:00: lead 4d, cycle 2d, 1d wait for a deploy, blocked 12h
 *  #2 blocked now on the owner since 12-12 12:00
 *  #3 cancelled
 *  #4 done, closed 12-09 12:00 by reconcile (no `doneAt`, no `blocked`): lead 3d, time blocked unknown
 *  #5 done and closed, but neither the state nor the issue says when: in no number but `unknownDone`
 */
function seedFlow(h: Harness): void {
  h.tracker.seedTask(
    feature(1, {
      ...completed,
      pulledAt: at('12-02T12:00'),
      finalMergedAt: at('12-04T12:00'),
      doneAt: at('12-05T12:00'),
      blocked: [{ from: at('12-03T00:00'), to: at('12-03T12:00'), waitingOn: 'owner' }],
    }),
    { title: 'Add search', open: false, createdAt: at('12-01T12:00'), closedAt: at('12-05T12:00') },
  );
  h.tracker.seedTask(
    feature(2, {
      status: 'blocked',
      phase: 'implementation',
      waitingOn: 'owner',
      blocked: [{ from: at('12-12T12:00'), waitingOn: 'owner' }],
    }),
    { title: 'Pick a design', createdAt: at('12-10T12:00') },
  );
  h.tracker.seedTask(feature(3, { ...completed, outcome: 'cancelled', doneAt: at('12-06T12:00') }), {
    title: 'Dropped idea',
    open: false,
    createdAt: at('12-02T12:00'),
    closedAt: at('12-06T12:00'),
  });
  const { blocked: _blocked, ...withoutBlocked } = feature(4, completed);
  h.tracker.seedTask(withoutBlocked, {
    title: 'Old export',
    open: false,
    createdAt: at('12-06T12:00'),
    closedAt: at('12-09T12:00'),
  });
  h.tracker.seedTask(feature(5, completed), { title: 'Lost time', open: false, createdAt: at('12-06T12:00') });
}

async function run(h: Harness, ...args: string[]): Promise<void> {
  const program = new Command().exitOverride();
  registerStatusCommand(program, () => h.ctx);
  await program.parseAsync(['node', 'sdlc', 'status', ...args]);
}

/**
 * Runs `sdlc status` where an error before the context is built goes to the process streams, which are
 * captured; `contexts` counts how often the context was built.
 */
async function runCaptured(h: Harness, ...args: string[]): Promise<{ out: string[]; err: string[]; contexts: number }> {
  const out: string[] = [];
  const err: string[] = [];
  let contexts = 0;
  const capture = (into: string[]) => (chunk: string | Uint8Array): boolean => {
    into.push(String(chunk).replace(/\n$/, ''));
    return true;
  };
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(capture(out));
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(capture(err));
  try {
    const program = new Command().exitOverride();
    registerStatusCommand(program, () => {
      contexts += 1;
      return h.ctx;
    });
    await program.parseAsync(['node', 'sdlc', 'status', ...args]);
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
  return { out, err, contexts };
}

const methods = (calls: RecordedCall[]): string[] => calls.map(call => call.method);

describe('sdlc status --flow', () => {
  it('prints the flow block of the last 30 days', async () => {
    const h = setup();
    seedFlow(h);

    await run(h, '--flow');

    expect(h.err).toEqual([]);
    expect(h.out).toEqual([
      [
        'Flow, last 30 days (2026-11-13 to 2026-12-13)',
        '',
        'Lead time:       median 3.5d, 85% 4.0d, n=2',
        'Cycle time:      median 2.0d, 85% 2.0d, n=1',
        'Wait for deploy: median 1.0d, 85% 1.0d, n=1',
        '',
        'Throughput: 0.5 per week',
        '  2026-W46: 0',
        '  2026-W47: 0',
        '  2026-W48: 0',
        '  2026-W49: 1',
        '  2026-W50: 1',
        '',
        'Blocked now:',
        '  #2 Pick a design (blocked for 1.0d, waiting on owner)',
        '',
        'Time blocked: 12.0h over 1 task, unknown for 1',
        'Cancelled: 1',
        '',
        "Note: Done time taken from the issue's close time for 1 of the tasks above.",
        'Note: 1 done task has no readable done time and is not counted.',
      ].join('\n'),
    ]);
    expect(process.exitCode).toBe(exitCode);
  });

  it('prints no section of the normal status', async () => {
    const h = setup();
    seedFlow(h);

    await run(h, '--flow');

    const text = h.out[0]!;
    for (const heading of ['In progress', 'Blocked (', 'Done (', 'Waiting on the owner', 'Pending reconcile', 'Queued for sync', 'Orphan']) {
      expect(text).not.toContain(heading);
    }
  });

  it('asks GitHub for one scan and does no other work: no reconcile dry run, no groups, no worktrees', async () => {
    const h = setup();
    seedFlow(h);

    await run(h, '--flow');

    expect(h.calls).toEqual([{ method: 'scanTasks', args: [{ closedSince: '2026-11-13' }] }]);
  });

  it('says so when nothing was done in the window, and that nothing is blocked', async () => {
    const h = setup();

    await run(h, '--flow');

    expect(h.out[0]).toBe(
      [
        'Flow, last 30 days (2026-11-13 to 2026-12-13)',
        '',
        'Lead time:       no tasks',
        'Cycle time:      no tasks',
        'Wait for deploy: no tasks',
        '',
        'Throughput: 0.0 per week',
        '  2026-W46: 0',
        '  2026-W47: 0',
        '  2026-W48: 0',
        '  2026-W49: 0',
        '  2026-W50: 0',
        '',
        'Blocked now: none',
        '',
        'Time blocked: no tasks',
        'Cancelled: 0',
      ].join('\n'),
    );
  });

  it('prints { "flow": { ... } } with --json', async () => {
    const h = setup();
    seedFlow(h);

    await run(h, '--flow', '--json');

    const report = JSON.parse(h.out[0]!) as { flow: FlowNumbers };
    expect(Object.keys(report)).toEqual(['flow']);
    expect(report.flow).toMatchObject({
      days: 30,
      from: '2026-11-13T12:00:00.000Z',
      to: NOW,
      leadTime: { n: 2, medianMs: 3.5 * 86_400_000, p85Ms: 4 * 86_400_000, clamped: 0 },
      cycleTime: { n: 1 },
      deployWait: { n: 1 },
      blockedNow: [{ issue: 2, title: 'Pick a design', sinceMs: 86_400_000, waitingOn: 'owner' }],
      blockedTime: { totalMs: 12 * 3_600_000, tasks: 1, unknown: 1 },
      cancelled: 1,
      doneFromClosedAt: 1,
      unknownDone: 1,
    });
    expect(report.flow.throughput.weeks).toHaveLength(5);
  });

  it('reads the window from --days', async () => {
    const h = setup();
    seedFlow(h);

    await run(h, '--flow', '--days', '7');

    expect(h.out[0]).toContain('Flow, last 7 days (2026-12-06 to 2026-12-13)');
    expect(h.calls).toEqual([{ method: 'scanTasks', args: [{ closedSince: '2026-12-06' }] }]);
    // #1 was done on 12-05, before the window.
    expect(h.out[0]).toContain('Lead time:       median 3.0d, 85% 3.0d, n=1');
  });

  it('says a window of one day is one day', async () => {
    const h = setup();

    await run(h, '--flow', '--days', '1');

    expect(h.out[0]).toContain('Flow, last 1 day (2026-12-12 to 2026-12-13)');
  });

  it.each(['1', '30', '3650', ' 90 ', '007'])('accepts --days %j', async value => {
    const h = setup();

    await run(h, '--flow', '--days', value);

    expect(h.err).toEqual([]);
    expect(h.out[0]).toMatch(/^Flow, last \d+ days? \(/);
  });

  it('fails with the error of the scan when a list of closed issues was cut, and prints no block', async () => {
    const h = setup();
    const message = 'gh issue list returned 1000 results, its limit of 1000; some may be missing';
    vi.spyOn(h.tracker, 'scanTasks').mockRejectedValue(new Error(message));

    await run(h, '--flow');

    expect(h.out).toEqual([]);
    expect(h.err).toEqual([message]);
    expect(process.exitCode).toBe(1);
  });

  it('reports a cut list as JSON with --json', async () => {
    const h = setup();
    const message = 'gh issue list returned 1000 results, its limit of 1000; some may be missing';
    vi.spyOn(h.tracker, 'scanTasks').mockRejectedValue(new Error(message));

    await run(h, '--flow', '--json');

    expect(h.out.map(text => JSON.parse(text) as unknown)).toEqual([{ error: message }]);
    expect(process.exitCode).toBe(1);
  });
});

describe('sdlc status --flow refusals', () => {
  const BAD_DAYS = (value: string): string =>
    `Invalid --days "${value}" (expected a whole number from 1 to 3650, such as 30)`;

  it.each<[string, string[], string]>([
    ['--days without --flow', ['--days', '7'], '--days needs --flow'],
    ['--flow with --all', ['--flow', '--all'], '--flow cannot be combined with --all or --stale-days'],
    ['--flow with --stale-days', ['--flow', '--stale-days', '3'], '--flow cannot be combined with --all or --stale-days'],
    // The value is the default, but it was asked for.
    ['--flow with the default --stale-days', ['--flow', '--stale-days', '7'], '--flow cannot be combined with --all or --stale-days'],
    ['--flow with --all and --days', ['--flow', '--all', '--days', '7'], '--flow cannot be combined with --all or --stale-days'],
    ['--days 0', ['--flow', '--days', '0'], BAD_DAYS('0')],
    ['--days -3', ['--flow', '--days=-3'], BAD_DAYS('-3')],
    ['--days 1.5', ['--flow', '--days', '1.5'], BAD_DAYS('1.5')],
    ['--days 7d', ['--flow', '--days', '7d'], BAD_DAYS('7d')],
    ['--days abc', ['--flow', '--days', 'abc'], BAD_DAYS('abc')],
    ['--days 1e3', ['--flow', '--days', '1e3'], BAD_DAYS('1e3')],
    ['--days 3651', ['--flow', '--days', '3651'], BAD_DAYS('3651')],
    ['--days 99999999999999999999', ['--flow', '--days', '99999999999999999999'], BAD_DAYS('99999999999999999999')],
  ])('refuses %s with its exact text, before any read', async (_name, args, message) => {
    const h = setup();
    seedFlow(h);

    const result = await runCaptured(h, ...args);

    expect(result.err).toEqual([message]);
    expect(result.out).toEqual([]);
    expect(result.contexts).toBe(0);
    expect(h.calls).toEqual([]);
    expect(process.exitCode).toBe(1);
  });

  it('reports a refusal as JSON with --json', async () => {
    const h = setup();

    const result = await runCaptured(h, '--days', '7', '--json');

    expect(result.out.map(text => JSON.parse(text) as unknown)).toEqual([{ error: '--days needs --flow' }]);
    expect(result.contexts).toBe(0);
    expect(process.exitCode).toBe(1);
  });
});

describe('sdlc status without --flow', () => {
  it('still has the keys of its JSON, and asks the tracker what it asked before', async () => {
    const h = setup();
    seedFlow(h);

    await run(h, '--json');

    const report = JSON.parse(h.out[0]!) as Record<string, unknown>;
    expect(Object.keys(report)).toEqual([
      'byStatus',
      'waitingOnOwner',
      'staleAwaitingDeployment',
      'stalePausedOnAgent',
      'untracked',
      'pendingReconcile',
      'queued',
      'orphanWorktrees',
    ]);

    // The calls of the report itself, made against the same tracker.
    const direct = recordCalls(h.tracker);
    await statusReport({ ...h.ctx, tracker: direct.tracker }, { staleDays: 7 });
    expect(h.calls.length).toBeGreaterThan(0);
    expect(h.calls).toEqual(direct.calls);
    expect(h.calls[0]).toEqual({ method: 'scanTasks', args: [{ closedSince: '2026-11-13' }] });
  });

  it('prints the same text as before, with the stale cut-off of 7 days', async () => {
    const h = setup();
    seedFlow(h);

    await run(h);

    expect(h.out[0]).toContain('Blocked (1)');
    expect(h.out[0]).toContain('Done (4)');
    expect(h.out[0]).not.toContain('Flow, last');
  });

  it('keeps --stale-days and --all working, and names the new options in its help', () => {
    const program = new Command().exitOverride();
    registerStatusCommand(program, () => setup().ctx);

    const help = program.commands.find(command => command.name() === 'status')!.helpInformation();

    expect(help).toContain('--stale-days <days>');
    expect(help).toContain('(default: "7")');
    expect(help).toContain('--all');
    expect(help).toContain('--flow');
    expect(help).toContain('--days <days>');
  });
});

describe('describeFlow', () => {
  const DAY = 86_400_000;
  const HOUR = 3_600_000;
  const none = { n: 0, clamped: 0 };

  function flow(overrides: Partial<FlowNumbers> = {}): { flow: FlowNumbers } {
    return {
      flow: {
        days: 30,
        from: '2026-11-13T12:00:00.000Z',
        to: NOW,
        leadTime: none,
        cycleTime: none,
        deployWait: none,
        throughput: { weeks: [], averagePerWeek: 0 },
        blockedNow: [],
        blockedTime: { totalMs: 0, tasks: 0, unknown: 0 },
        cancelled: 0,
        doneFromClosedAt: 0,
        unknownDone: 0,
        ...overrides,
      },
    };
  }

  it('prints a duration in days with one decimal, and under a day in hours with one decimal', () => {
    const text = describeFlow(
      flow({
        leadTime: { n: 7, medianMs: 3.24 * DAY, p85Ms: 6 * DAY, clamped: 0 },
        cycleTime: { n: 3, medianMs: 7.5 * HOUR, p85Ms: DAY, clamped: 0 },
        deployWait: { n: 2, medianMs: 0, p85Ms: 23.96 * HOUR, clamped: 0 },
      }),
    );

    expect(text).toContain('Lead time:       median 3.2d, 85% 6.0d, n=7');
    expect(text).toContain('Cycle time:      median 7.5h, 85% 1.0d, n=3');
    // 23.96 hours would round to 24.0h: that is a day.
    expect(text).toContain('Wait for deploy: median 0.0h, 85% 1.0d, n=2');
  });

  it('says how many durations were clamped to 0, and says no tasks for n = 0', () => {
    const text = describeFlow(
      flow({ leadTime: { n: 2, medianMs: DAY, p85Ms: 2 * DAY, clamped: 1 }, cycleTime: { n: 0, clamped: 0 } }),
    );

    expect(text).toContain('Lead time:       median 1.0d, 85% 2.0d, n=2, 1 clamped');
    expect(text).toContain('Cycle time:      no tasks');
  });

  it('lists the blocked tasks longest first, those blocked for an unknown time last', () => {
    const text = describeFlow(
      flow({
        blockedNow: [
          { issue: 3, title: 'Third', waitingOn: 'owner' },
          { issue: 5, title: 'Fifth', sinceMs: 2 * HOUR, waitingOn: 'agent' },
          { issue: 8, title: 'Eighth', sinceMs: 4 * DAY, waitingOn: 'external' },
          { issue: 9, title: 'Ninth', sinceMs: 4 * DAY, waitingOn: 'none' },
        ],
      }),
    );

    expect(text).toContain(
      [
        'Blocked now:',
        '  #8 Eighth (blocked for 4.0d, waiting on external)',
        '  #9 Ninth (blocked for 4.0d)',
        '  #5 Fifth (blocked for 2.0h, waiting on agent)',
        '  #3 Third (blocked for an unknown time, waiting on owner)',
      ].join('\n'),
    );
  });

  it('never prints an unknown time blocked as 0', () => {
    const none = describeFlow(flow({ blockedTime: { totalMs: 0, tasks: 0, unknown: 3 } }));
    const some = describeFlow(flow({ blockedTime: { totalMs: 2 * DAY, tasks: 2, unknown: 1 } }));
    const all = describeFlow(flow({ blockedTime: { totalMs: 0, tasks: 4, unknown: 0 } }));

    expect(none).toContain('Time blocked: unknown for 3\n');
    expect(some).toContain('Time blocked: 2.0d over 2 tasks, unknown for 1\n');
    expect(all).toContain('Time blocked: 0.0h over 4 tasks\n');
  });

  it('prints the notes only when there is something to note, with the right number', () => {
    expect(describeFlow(flow())).not.toContain('Note');
    const text = describeFlow(flow({ doneFromClosedAt: 2, unknownDone: 3 }));

    expect(text).toContain("Note: Done time taken from the issue's close time for 2 of the tasks above.");
    expect(text).toContain('Note: 3 done tasks have no readable done time and are not counted.');
  });
});
