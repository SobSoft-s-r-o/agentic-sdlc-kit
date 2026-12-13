import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildProgram } from '../../src/cli.js';
import { describeFlow, parseFlowDays, registerStatusCommand } from '../../src/commands/status.js';
import type { FlowNumbers } from '../../src/core/flowNumbers.js';
import { MAX_BLOCKED_PERIODS } from '../../src/core/stateMachine.js';

/**
 * The documents of the flow numbers (#50): `sdlc status --flow` and `--days`, what each number means, and what is
 * unknown. The words they quote come from the code (the options, the limits, the refusals, the text of the block),
 * so a change in the code fails here instead of leaving the guide behind.
 */

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
/** The text of a file in the repository; empty when it does not exist (a test then says so). */
const read = (name: string): string => (existsSync(join(root, name)) ? readFileSync(join(root, name), 'utf8') : '');

const cliReference = read('docs/guide/cli-reference.md');
const board = read('docs/guide/board.md');
const readme = read('README.md');
const changelog = read('CHANGELOG.md');

/** The text of the `## [0.6.0]` section of the changelog, the release that shipped the flow numbers; empty when there is none. */
function unreleased(text: string): string {
  const start = text.indexOf('\n## [0.6.0] ');
  if (start < 0) return '';
  const end = text.indexOf('\n## [', start + 1);
  return text.slice(start, end < 0 ? undefined : end);
}

describe('the documents of the flow numbers', () => {
  it.each([
    ['docs/guide/cli-reference.md', cliReference],
    ['docs/guide/board.md', board],
  ])('%s names the command, the window, the two durations and the 85th percentile', (_name, text) => {
    expect(text).not.toBe('');
    const lower = text.toLowerCase();
    for (const term of ['sdlc status --flow', '--days', 'lead time', 'cycle time', '85']) {
      expect(lower, `"${term}" is missing`).toContain(term);
    }
  });

  it('README.md lists sdlc status --flow among the commands', () => {
    expect(readme).toContain('sdlc status --flow');
  });

  it('the changelog names #50 and the command under 0.6.0', () => {
    const section = unreleased(changelog);
    expect(section).not.toBe('');
    expect(section).toContain('#50');
    expect(section).toContain('sdlc status --flow');
  });
});

describe('what the documents quote from the code', () => {
  const status = buildProgram().commands.find(command => command.name() === 'status');
  const daysOption = status?.options.find(option => option.long === '--days');

  it('sdlc status has --flow and --days', () => {
    expect(status?.options.map(option => option.long)).toEqual(expect.arrayContaining(['--flow', '--days']));
  });

  it('the limits of --days: 1 to the maximum, and the default window', () => {
    const [, maximum, fallback] = /from 1 to (\d+) \(default (\d+)\)/.exec(daysOption?.description ?? '') ?? [];
    expect(maximum, 'the --days help no longer names its limits').toBeDefined();
    expect(parseFlowDays(String(maximum))).toBe(Number(maximum));
    expect(() => parseFlowDays(String(Number(maximum) + 1))).toThrow();
    for (const text of [cliReference, board]) {
      expect(text).toContain(`1 to ${maximum}`);
      expect(text).toContain(`default ${fallback}`);
    }
  });

  it('the guide says how many blocked periods a task keeps', () => {
    expect(board).toContain(`${MAX_BLOCKED_PERIODS} periods`);
  });

  describe('refusals', () => {
    let exitCode: typeof process.exitCode;
    beforeEach(() => {
      exitCode = process.exitCode;
    });
    afterEach(() => {
      process.exitCode = exitCode;
      vi.restoreAllMocks();
    });

    it.each<[string[], string]>([
      [['--days', '7'], '--days needs --flow'],
      [['--flow', '--all'], '--flow cannot be combined with --all or --stale-days'],
      [['--flow', '--stale-days', '3'], '--flow cannot be combined with --all or --stale-days'],
    ])('sdlc status %j says "%s", and the guide quotes it', async (args, message) => {
      const printed: string[] = [];
      vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array): boolean => {
        printed.push(String(chunk).replace(/\n$/, ''));
        return true;
      });
      const program = new Command().exitOverride();
      registerStatusCommand(program, () => {
        throw new Error('the context must not be built before a refusal');
      });
      await program.parseAsync(['node', 'sdlc', 'status', ...args]);
      expect(printed).toEqual([message]);
      expect(cliReference).toContain(message);
    });
  });

  const DAY = 86_400_000;
  const flow: FlowNumbers = {
    days: 30,
    from: '2026-11-13T12:00:00.000Z',
    to: '2026-12-13T12:00:00.000Z',
    leadTime: { n: 9, medianMs: 3.2 * DAY, p85Ms: 6 * DAY, clamped: 0 },
    cycleTime: { n: 8, medianMs: 1.4 * DAY, p85Ms: 2.9 * DAY, clamped: 0 },
    deployWait: { n: 7, medianMs: 0.75 * DAY, p85Ms: 2.1 * DAY, clamped: 1 },
    throughput: {
      weeks: [
        { week: '2026-W46', done: 1 },
        { week: '2026-W47', done: 2 },
        { week: '2026-W48', done: 1 },
        { week: '2026-W49', done: 3 },
        { week: '2026-W50', done: 2 },
      ],
      averagePerWeek: 2.1,
    },
    blockedNow: [
      { issue: 47, title: 'Move the billing job', waitingOn: 'owner' },
      { issue: 58, title: 'Run the data fix', sinceMs: 7.5 * 3_600_000, waitingOn: 'external' },
      { issue: 61, title: 'Choose the export format', sinceMs: 2.5 * DAY, waitingOn: 'owner' },
    ],
    blockedTime: { totalMs: 3.5 * DAY, tasks: 6, unknown: 3 },
    cancelled: 1,
    doneFromClosedAt: 3,
    unknownDone: 1,
  };

  it('the sample block in the guide is what describeFlow prints', () => {
    expect(board).toContain(describeFlow({ flow }));
  });

  describe('the JSON example in the guide', () => {
    const example = /```json\n([\s\S]*?)\n```/.exec(board)?.[1];
    const parsed = (example === undefined ? {} : JSON.parse(example)) as { flow?: Record<string, unknown> };

    it('has the fields of the flow numbers, and the guide names each of them', () => {
      expect(example, 'the guide has no json block').toBeDefined();
      expect(Object.keys(parsed.flow ?? {}).sort()).toEqual(Object.keys(flow).sort());
      for (const field of Object.keys(flow)) expect(board, `"${field}" is not named`).toContain(`\`${field}\``);
    });

    it('lists blockedNow by issue number, where the text lists the longest blocked first, and the guide says so', () => {
      const issues = ((parsed.flow?.blockedNow ?? []) as { issue: number }[]).map(entry => entry.issue);
      expect(issues.length).toBeGreaterThan(1);
      expect(issues).toEqual([...issues].sort((a, b) => a - b));
      // The sample of the text has the same tasks, in the order of describeFlow: not by issue number.
      const printed = describeFlow({ flow }).split('\n').filter(line => /^ {2}#\d+ /.test(line));
      expect(printed.map(line => Number(/#(\d+)/.exec(line)?.[1]))).toEqual([61, 58, 47]);
      expect(issues).toEqual([47, 58, 61]);
      expect(board).toContain('`blockedNow` is sorted by issue number');
    });
  });

  it('says that a task created before this version has an unknown time blocked, and one done before it has the close time as its Done time', () => {
    const phrases: [string, string, string[]][] = [
      [
        'docs/guide/cli-reference.md',
        cliReference,
        ['a task created before this version has an unknown time blocked', "became Done before this version has the issue's close time as its Done time"],
      ],
      [
        'docs/guide/board.md',
        board,
        [
          'A task created before it has no record',
          'of a task that became Done before this version is not in its state',
          "take the issue's close time instead",
        ],
      ],
      [
        'CHANGELOG.md',
        unreleased(changelog),
        [
          'a task created before this version has an unknown time blocked',
          "a task done before it gets its Done time from the issue's close time",
        ],
      ],
    ];
    for (const [name, text, expected] of phrases) {
      const flat = text.replace(/\s+/g, ' ');
      for (const phrase of expected) expect(flat, `${name} lacks "${phrase}"`).toContain(phrase);
      // The wording that gave the close time to the tasks created, not done, before this version.
      expect(flat, `${name} gives the close time to the tasks created before this version`).not.toContain("their Done time is the issue's close time");
    }
  });
});
