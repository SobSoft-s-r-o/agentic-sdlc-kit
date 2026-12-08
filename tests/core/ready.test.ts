import { describe, expect, it, vi } from 'vitest';
import { checkReadyBlock, DEFAULT_MAX_TOUCH, type ReadyCheck } from '../../src/core/ready.js';
import type { ReadyRecord } from '../../src/core/types.js';

type Rules = Parameters<typeof checkReadyBlock>[1];

const RULES: Rules = { targets: ['npm'], targetsRequired: true, maxTouch: 20 };

/** YAML text of a list, one JSON-quoted item per line: JSON strings are valid YAML, so nothing is coerced or lost. */
const list = (items: readonly string[]): string => items.map(item => `\n  - ${JSON.stringify(item)}`).join('');

/** The fields of the block in the plan's header, as the YAML text that follows each key. */
const BASE: Record<string, string> = {
  acceptance: list([
    'with flow, sdlc stage publish <n> planning refuses a plan without one valid sdlc-ready block and posts nothing',
    'size L and more touch entries than flow.ready.max_touch are refused with "split the task"',
  ]),
  touch: list(['src/core/ready.ts', 'src/config/schema.ts', 'tests/**']),
  tests: ' [unit, integration]',
  targets: ' [npm]',
  risk: ' medium',
  size: ' M',
};

/** The block's YAML: the base fields with some replaced, added (any key) or removed (`null`). */
function yamlOf(changes: Record<string, string | null> = {}): string {
  const fields: Record<string, string | null> = { ...BASE, ...changes };
  return Object.entries(fields)
    .filter((entry): entry is [string, string] => entry[1] !== null)
    .map(([key, value]) => `${key}:${value}`)
    .join('\n');
}

/** A plan with prose around one block opened by `fence`. */
function plan(changes: Record<string, string | null> = {}, fence = '```'): string {
  const close = fence.trimStart().replace(/[^`~].*$/, '');
  return `# Plan\n\nSome words.\n\n${fence}sdlc-ready\n${yamlOf(changes)}\n${close}\n\nMore words.\n`;
}

const EXPECTED: ReadyRecord = {
  acceptance: [
    'with flow, sdlc stage publish <n> planning refuses a plan without one valid sdlc-ready block and posts nothing',
    'size L and more touch entries than flow.ready.max_touch are refused with "split the task"',
  ],
  touch: ['src/core/ready.ts', 'src/config/schema.ts', 'tests/**'],
  tests: ['unit', 'integration'],
  targets: ['npm'],
  risk: 'medium',
  size: 'M',
};

const check = (markdown: string, rules: Rules = RULES): ReadyCheck => checkReadyBlock(markdown, rules);

/** The problems of a check that must have failed. */
function problemsOf(markdown: string, rules: Rules = RULES): string[] {
  const result = check(markdown, rules);
  if (result.ok) throw new Error('expected the check to fail');
  return result.problems;
}

describe('DEFAULT_MAX_TOUCH', () => {
  it('is 20', () => {
    expect(DEFAULT_MAX_TOUCH).toBe(20);
  });
});

describe('checkReadyBlock: the valid block', () => {
  it('returns the record', () => {
    expect(check(plan())).toEqual({ ok: true, record: EXPECTED });
  });

  it('trims every string, and keeps S as it is', () => {
    const result = check(
      plan({
        acceptance: list(['  padded criterion  ']),
        touch: list([' src/a.ts ']),
        targets: ' [" npm "]',
        size: ' S',
      }),
    );
    expect(result).toEqual({
      ok: true,
      record: { ...EXPECTED, acceptance: ['padded criterion'], touch: ['src/a.ts'], size: 'S' },
    });
  });

  it('reads CRLF line endings', () => {
    const crlf = plan().replace(/\n/g, '\r\n');
    expect(crlf).toContain('\r\n');
    expect(check(crlf)).toEqual({ ok: true, record: EXPECTED });
  });

  it('takes risk low and high and the test level e2e', () => {
    for (const risk of ['low', 'high']) {
      expect(check(plan({ risk: ` ${risk}` }))).toMatchObject({ ok: true, record: { risk } });
    }
    expect(check(plan({ tests: ' [e2e]' }))).toMatchObject({ ok: true, record: { tests: ['e2e'] } });
  });

  it('allows exactly max_touch entries', () => {
    const touch = Array.from({ length: 20 }, (_, i) => `src/file${i}.ts`);
    expect(check(plan({ touch: list(touch) }))).toMatchObject({ ok: true, record: { touch } });
  });

  it('allows 30 acceptance items of 500 characters', () => {
    const acceptance = Array.from({ length: 30 }, (_, i) => `${i}`.padEnd(500, 'x'));
    expect(check(plan({ acceptance: list(acceptance) }))).toMatchObject({ ok: true, record: { acceptance } });
  });
});

describe('checkReadyBlock: finding the block', () => {
  it('refuses a plan with no block, with one problem and no split', () => {
    const result = check('# Plan\n\nNothing to see.\n');
    expect(result).toEqual({ ok: false, problems: [expect.stringContaining('no sdlc-ready block')], split: false });
  });

  it('refuses an empty plan', () => {
    expect(problemsOf('')).toEqual([expect.stringContaining('no sdlc-ready block')]);
  });

  it('ignores a fence with another info string', () => {
    const other = plan().replace('```sdlc-ready', '```yaml');
    expect(problemsOf(other)).toEqual([expect.stringContaining('no sdlc-ready block')]);
  });

  it('ignores a fence whose info string only starts with sdlc-ready', () => {
    const other = plan().replace('```sdlc-ready', '```sdlc-ready-draft');
    expect(problemsOf(other)).toEqual([expect.stringContaining('no sdlc-ready block')]);
  });

  it('matches the info string after trimming it', () => {
    expect(check(plan().replace('```sdlc-ready', '```  sdlc-ready  '))).toEqual({ ok: true, record: EXPECTED });
  });

  it('refuses two blocks', () => {
    const twice = `${plan()}\n${plan()}`;
    expect(check(twice)).toEqual({
      ok: false,
      problems: [expect.stringContaining('more than one sdlc-ready block')],
      split: false,
    });
  });

  it('does not count a block quoted inside a 4-backtick fence', () => {
    const quoted = `# Plan\n\n\`\`\`\`markdown\n\`\`\`sdlc-ready\n${yamlOf()}\n\`\`\`\n\`\`\`\`\n`;
    expect(problemsOf(quoted)).toEqual([expect.stringContaining('no sdlc-ready block')]);
  });

  it('does not count a block quoted inside a tilde fence', () => {
    const quoted = `~~~markdown\n\`\`\`sdlc-ready\n${yamlOf()}\n\`\`\`\n~~~\n`;
    expect(problemsOf(quoted)).toEqual([expect.stringContaining('no sdlc-ready block')]);
  });

  it('counts the real block after a quoted one, and only that', () => {
    const quoted = `\`\`\`\`markdown\n\`\`\`sdlc-ready\n${yamlOf({ risk: ' high' })}\n\`\`\`\n\`\`\`\`\n\n`;
    expect(check(`${quoted}${plan()}`)).toEqual({ ok: true, record: EXPECTED });
  });

  it('finds a block in a ~~~ fence', () => {
    expect(check(plan({}, '~~~'))).toEqual({ ok: true, record: EXPECTED });
  });

  it('finds a block in a longer fence', () => {
    expect(check(plan({}, '`````'))).toEqual({ ok: true, record: EXPECTED });
  });

  it('closes a fence only on the same character', () => {
    // The ``` line does not close the ~~~ fence, so it is content; the block after the ~~~ closer is top level.
    const text = `~~~markdown\n\`\`\`\n~~~\n\n\`\`\`sdlc-ready\n${yamlOf()}\n\`\`\`\n`;
    expect(check(text)).toEqual({ ok: true, record: EXPECTED });
  });

  it('does not close a fence on a shorter line', () => {
    // The ``` line cannot close the ```` fence, so the block after it is quoted. A scanner that let it close would find the block.
    const quoted = `\`\`\`\`markdown\n\`\`\`\n\`\`\`sdlc-ready\n${yamlOf()}\n\`\`\`\n\`\`\`\`\n`;
    expect(problemsOf(quoted)).toEqual([expect.stringContaining('no sdlc-ready block')]);
  });

  it('does not close a fence on a line with text after the fence characters', () => {
    // The "``` text" line cannot close the outer fence, so the block after it is quoted. A scanner that let it close would find the block.
    const quoted = `\`\`\`markdown\n\`\`\` text\n\`\`\`sdlc-ready\n${yamlOf()}\n\`\`\`\n`;
    expect(problemsOf(quoted)).toEqual([expect.stringContaining('no sdlc-ready block')]);
  });

  it('finds the real block after an outer fence that had a line with text after the fence characters', () => {
    const outer = `\`\`\`markdown\n\`\`\` text\n\`\`\`\n\n`;
    expect(check(`${outer}${plan()}`)).toEqual({ ok: true, record: EXPECTED });
  });

  it('closes a fence on a line of at least as many characters, with spaces after them', () => {
    const closed = `\`\`\`markdown\nquoted\n\`\`\`\`   \n\n${plan()}`;
    expect(check(closed)).toEqual({ ok: true, record: EXPECTED });
  });

  it('does not take a line of inline code for a fence', () => {
    // A backtick fence has no backtick in its info string, so this line opens nothing and swallows nothing.
    expect(check(`\`\`\`sdlc-ready\`\`\`\n\n${plan()}`)).toEqual({ ok: true, record: EXPECTED });
  });

  it('runs a fence that is never closed to the end of the text', () => {
    const open = `Plan\n\n\`\`\`sdlc-ready\n${yamlOf()}\n`;
    expect(check(open)).toEqual({ ok: true, record: EXPECTED });
  });

  it('accepts a fence indented by up to three spaces', () => {
    const indented = plan().replace('```sdlc-ready', '   ```sdlc-ready');
    expect(check(indented)).toEqual({ ok: true, record: EXPECTED });
  });

  it('does not take a line indented by four spaces for a fence', () => {
    const indented = plan().replace('```sdlc-ready', '    ```sdlc-ready');
    expect(problemsOf(indented)).toEqual([expect.stringContaining('no sdlc-ready block')]);
  });
});

describe('checkReadyBlock: YAML and keys', () => {
  it('refuses YAML that does not parse, with one problem', () => {
    const broken = plan({ tests: ' [unit' });
    const problems = problemsOf(broken);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/yaml/i);
    expect(problems[0]).not.toContain('\n');
  });

  it('refuses a duplicate key, with one problem', () => {
    const problems = problemsOf(plan().replace('risk: medium', 'risk: medium\nrisk: low'));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/yaml/i);
    expect(problems[0]).not.toContain('\n');
  });

  it('refuses an unknown tag as a problem, and prints nothing', () => {
    const emit = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const problems = problemsOf(plan({ risk: ' !foo medium' }));
      expect(problems).toHaveLength(1);
      expect(problems[0]).toMatch(/yaml/i);
      expect(problems[0]).toContain('!foo');
      expect(problems[0]).not.toContain('\n');
      expect(emit).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
    } finally {
      emit.mockRestore();
      write.mockRestore();
    }
  });

  it('lists a warning of the YAML library together with the faults of the fields', () => {
    const problems = problemsOf(plan({ risk: ' !foo medium', size: ' XL' }));
    expect(problems).toHaveLength(2);
    expect(problems[0]).toContain('!foo');
    expect(problems[1]).toMatch(/^size/);
  });

  it('hints at quoting when an entry that starts with * is read as an alias', () => {
    const problems = problemsOf(plan({ touch: '\n  - src/a.ts\n  - **/x.ts' }));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/yaml/i);
    expect(problems[0]).toContain('(quote an entry that starts with *)');
    expect(problems[0]).not.toContain('\n');
  });

  it('takes a quoted entry that starts with *', () => {
    expect(check(plan({ touch: list(['**/x.ts']) }))).toMatchObject({ ok: true, record: { touch: ['**/x.ts'] } });
  });

  it('does not hint at quoting for another YAML error', () => {
    expect(problemsOf(plan({ tests: ' [unit' })).join('\n')).not.toContain('quote an entry');
  });

  it('refuses an empty block', () => {
    const empty = '```sdlc-ready\n```\n';
    expect(problemsOf(empty)).toHaveLength(1);
  });

  it.each([
    ['a list', '- a\n- b'],
    ['a string', 'just words'],
  ])('refuses a block that is %s, not a mapping of fields', (_label, body) => {
    expect(problemsOf(`\`\`\`sdlc-ready\n${body}\n\`\`\`\n`)).toHaveLength(1);
  });

  it('refuses an unknown key, naming it', () => {
    const problems = problemsOf(plan({ owner: ' someone' }));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('owner');
  });

  it.each(['acceptance', 'touch', 'tests', 'targets', 'risk', 'size'])('refuses a missing %s, naming it', key => {
    const problems = problemsOf(plan({ [key]: null }));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(new RegExp(`^${key}`));
  });
});

describe('checkReadyBlock: acceptance', () => {
  it('refuses an empty list', () => {
    const problems = problemsOf(plan({ acceptance: ' []' }));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^acceptance/);
  });

  it('refuses 31 items', () => {
    const problems = problemsOf(plan({ acceptance: list(Array.from({ length: 31 }, (_, i) => `item ${i}`)) }));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^acceptance/);
  });

  it('refuses an item of 501 characters, naming its place', () => {
    const problems = problemsOf(plan({ acceptance: list(['fine', 'x'.repeat(501)]) }));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^acceptance\[1\]/);
  });

  it('measures the length after trimming', () => {
    const padded = ` ${'x'.repeat(500)} `;
    expect(check(plan({ acceptance: list([padded]) }))).toMatchObject({ ok: true });
  });

  it.each([
    ['a number', ' [42]'],
    ['a boolean', ' [true]'],
    ['null', ' [null]'],
    ['a nested list', ' [[a]]'],
  ])('refuses an item that is %s, without coercing it', (_label, value) => {
    const problems = problemsOf(plan({ acceptance: value }));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^acceptance\[0\]/);
  });

  it('refuses a list item that is blank', () => {
    const problems = problemsOf(plan({ acceptance: list(['ok', '  ']) }));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^acceptance\[1\]/);
  });

  it('refuses a text where a list belongs', () => {
    expect(problemsOf(plan({ acceptance: ' one thing' }))).toEqual([expect.stringMatching(/^acceptance/)]);
  });
});

describe('checkReadyBlock: touch', () => {
  it.each([
    ['an absolute path', '/abs'],
    ['a path starting with ./', './a'],
    ['a path with a backslash', 'a\\b'],
    ['a path with a .. segment', 'a/../b'],
    ['a path that is only ..', '..'],
    ['a path ending in a .. segment', 'a/..'],
    ['an empty entry', ''],
    ['a blank entry', '  '],
    ['only a slash', '/'],
    ['an entry of 301 characters', 'a'.repeat(301)],
  ])('refuses %s, naming its place', (_label, entry) => {
    const problems = problemsOf(plan({ touch: list(['src/ok.ts', entry]) }));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^touch\[1\]/);
  });

  it.each(['C:/x', 'c:/dir/file.ts', 'Z:/'])('refuses the drive path %s as absolute', entry => {
    expect(problemsOf(plan({ touch: list(['src/ok.ts', entry]) }))).toEqual([expect.stringMatching(/^touch\[1\]/)]);
  });

  it.each(['a:b', 'docs/a:b.md', 'ab:/x', 'C:x'])('accepts %s, which is not a drive path', entry => {
    expect(check(plan({ touch: list([entry]) }))).toMatchObject({ ok: true, record: { touch: [entry] } });
  });

  it('refuses a duplicate, naming the second place', () => {
    const problems = problemsOf(plan({ touch: list(['src/a.ts', 'src/b.ts', 'src/a.ts']) }));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^touch\[2\]/);
    expect(problems[0]).toContain('src/a.ts');
  });

  it('sees a duplicate after trimming', () => {
    expect(problemsOf(plan({ touch: list(['src/a.ts', ' src/a.ts ']) }))).toEqual([expect.stringMatching(/^touch\[1\]/)]);
  });

  it('allows an entry of 300 characters, and names that only contain dots', () => {
    const long = 'a'.repeat(300);
    expect(check(plan({ touch: list([long, 'src/..hidden', 'a..b/c', '**/*.ts']) }))).toMatchObject({ ok: true });
  });

  it('refuses an empty list', () => {
    expect(problemsOf(plan({ touch: ' []' }))).toEqual([expect.stringMatching(/^touch/)]);
  });

  it('refuses an entry that is not a string', () => {
    expect(problemsOf(plan({ touch: ' [42]' }))).toEqual([expect.stringMatching(/^touch\[0\]/)]);
  });

  it('refuses 21 entries, with the limit in the problem, and asks for a split', () => {
    const touch = Array.from({ length: 21 }, (_, i) => `src/file${i}.ts`);
    expect(check(plan({ touch: list(touch) }))).toEqual({
      ok: false,
      problems: ['touch has 21 entries, more than flow.ready.max_touch (20)'],
      split: true,
    });
  });

  it('takes the limit from the rules', () => {
    const touch = ['src/a.ts', 'src/b.ts', 'src/c.ts'];
    expect(check(plan({ touch: list(touch) }), { ...RULES, maxTouch: 2 })).toEqual({
      ok: false,
      problems: ['touch has 3 entries, more than flow.ready.max_touch (2)'],
      split: true,
    });
  });

  it('does not ask for a split over any other fault of the list', () => {
    expect(check(plan({ touch: list(['/abs']) }))).toMatchObject({ ok: false, split: false });
  });
});

describe('checkReadyBlock: size and risk', () => {
  it('refuses size L and asks for a split', () => {
    const result = check(plan({ size: ' L' }));
    expect(result).toMatchObject({ ok: false, split: true });
    if (result.ok) return;
    expect(result.problems).toHaveLength(1);
    expect(result.problems[0]).toMatch(/^size/);
  });

  it.each([' m', ' XL', ' s', ' "M "', ' 1', ' [M]'])('refuses size %s, with no split', value => {
    const result = check(plan({ size: value }));
    expect(result).toMatchObject({ ok: false, split: false });
    if (result.ok) return;
    expect(result.problems).toHaveLength(1);
    expect(result.problems[0]).toMatch(/^size/);
  });

  it.each([' High', ' LOW', ' critical', ' "medium "', ' true'])('refuses risk %s', value => {
    const problems = problemsOf(plan({ risk: value }));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^risk/);
  });
});

describe('checkReadyBlock: tests', () => {
  it.each([
    ['an empty list', ' []'],
    ['an unknown level', ' [smoke]'],
    ['a duplicate', ' [unit, unit]'],
    ['a level in another case', ' [Unit]'],
    ['a text instead of a list', ' unit'],
    ['a number', ' [1]'],
  ])('refuses %s', (_label, value) => {
    const problems = problemsOf(plan({ tests: value }));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^tests/);
  });

  it('names the place of a bad level', () => {
    expect(problemsOf(plan({ tests: ' [unit, smoke]' }))).toEqual([expect.stringMatching(/^tests\[1\]/)]);
  });
});

describe('checkReadyBlock: targets', () => {
  it('refuses a target that is not configured, naming it', () => {
    const problems = problemsOf(plan({ targets: ' [prod]' }));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^targets\[0\]/);
    expect(problems[0]).toContain('prod');
  });

  it('names the configured targets in the problem', () => {
    const rules: Rules = { ...RULES, targets: ['npm', 'docs'] };
    const problems = problemsOf(plan({ targets: ' [prod]' }), rules);
    expect(problems[0]).toContain('npm');
    expect(problems[0]).toContain('docs');
  });

  it('refuses every target when none is configured', () => {
    expect(problemsOf(plan(), { ...RULES, targets: [] })).toEqual([expect.stringMatching(/^targets\[0\]/)]);
  });

  it('takes several targets', () => {
    const rules: Rules = { ...RULES, targets: ['npm', 'docs'] };
    expect(check(plan({ targets: ' [npm, docs]' }), rules)).toMatchObject({ ok: true, record: { targets: ['npm', 'docs'] } });
  });

  it('refuses a duplicate target', () => {
    const problems = problemsOf(plan({ targets: ' [npm, npm]' }));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^targets\[1\]/);
  });

  it('refuses an empty list when the type requires targets', () => {
    const problems = problemsOf(plan({ targets: ' []' }));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^targets/);
  });

  it('accepts an empty list when the type does not require targets', () => {
    expect(check(plan({ targets: ' []' }), { ...RULES, targetsRequired: false })).toEqual({
      ok: true,
      record: { ...EXPECTED, targets: [] },
    });
  });

  it('still refuses a target that is not configured when targets are optional', () => {
    expect(problemsOf(plan({ targets: ' [prod]' }), { ...RULES, targetsRequired: false })).toEqual([
      expect.stringMatching(/^targets\[0\]/),
    ]);
  });

  it('refuses a name that is not a string', () => {
    expect(problemsOf(plan({ targets: ' [1]' }))).toEqual([expect.stringMatching(/^targets\[0\]/)]);
  });
});

describe('checkReadyBlock: several faults', () => {
  it('lists every problem at once', () => {
    const touch = Array.from({ length: 21 }, (_, i) => `src/file${i}.ts`);
    touch[3] = '/abs';
    const result = check(
      plan({
        acceptance: ' []',
        touch: list(touch),
        tests: ' [smoke]',
        targets: ' [prod]',
        risk: ' High',
        size: ' L',
        owner: ' someone',
      }),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.split).toBe(true);
    const joined = result.problems.join('\n');
    for (const part of [
      'acceptance',
      'touch[3]',
      'touch has 21 entries, more than flow.ready.max_touch (20)',
      'tests[0]',
      'targets[0]',
      'risk',
      'size',
      'owner',
    ]) {
      expect(joined).toContain(part);
    }
    expect(result.problems.every(p => !p.includes('\n'))).toBe(true);
  });

  it.each([
    ['a line feed', 'a\\nb'],
    ['a carriage return', 'a\\rb'],
    ['a CRLF', 'a\\r\\nb'],
  ])('keeps a problem on one line when an entry contains %s', (_label, escaped) => {
    const result = check(plan({ targets: ` ["${escaped}", "${escaped}"]`, touch: ` ["${escaped}", "${escaped}"]` }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems.length).toBeGreaterThanOrEqual(3);
    for (const problem of result.problems) expect(problem).not.toMatch(/[\r\n]/);
    expect(result.problems.some(p => p.includes('is not a configured target'))).toBe(true);
    expect(result.problems.some(p => p.includes('duplicate entry'))).toBe(true);
  });
});
