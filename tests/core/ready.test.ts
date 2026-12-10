import { describe, expect, it, vi } from 'vitest';
import { compileGlob, GlobError } from '../../src/core/glob.js';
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
        touch: list([' src/a.ts']),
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

  it.each(['docs/a:b.md', 'src/x:y/z.ts'])('accepts %s, a colon after the first segment', entry => {
    expect(check(plan({ touch: list([entry]) }))).toMatchObject({ ok: true, record: { touch: [entry] } });
  });

  it.each(['a:b', 'ab:/x', 'C:x'])('refuses %s, a colon in the first segment', entry => {
    expect(problemsOf(plan({ touch: list(['src/ok.ts', entry]) }))).toEqual([
      'touch[1]: must not have a ":" in the first segment',
    ]);
  });

  it('refuses a duplicate, naming the second place', () => {
    const problems = problemsOf(plan({ touch: list(['src/a.ts', 'src/b.ts', 'src/a.ts']) }));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^touch\[2\]/);
    expect(problems[0]).toContain('src/a.ts');
  });

  it('sees a duplicate after trimming', () => {
    expect(problemsOf(plan({ touch: list(['src/a.ts', ' src/a.ts']) }))).toEqual([expect.stringMatching(/^touch\[1\]/)]);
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

/** A YAML double-quoted string with `a`, the code unit `hex` as a YAML escape, and `b`. */
const escaped = (hex: string): string => `"a\\u${hex}b"`;

describe('checkReadyBlock: control and invisible characters', () => {
  const INVISIBLE = 'must not contain control or invisible characters';
  const CHARS: [string, string][] = [
    ['a NUL', '0000'],
    ['a bell', '0007'],
    ['a tab', '0009'],
    ['a line feed', '000A'],
    ['a carriage return', '000D'],
    ['a DEL', '007F'],
    ['a C1 control', '0085'],
    ['a zero-width space', '200B'],
    ['a right-to-left override', '202E'],
    ['a byte order mark', 'FEFF'],
    ['a line separator', '2028'],
    ['a paragraph separator', '2029'],
    ['a lone surrogate', 'D800'],
  ];

  it.each(CHARS)('refuses %s in an acceptance item', (_label, hex) => {
    expect(problemsOf(plan({ acceptance: ` ["fine", ${escaped(hex)}]` }))).toEqual([`acceptance[1]: ${INVISIBLE}`]);
  });

  it.each(CHARS)('refuses %s in a touch entry', (_label, hex) => {
    expect(problemsOf(plan({ touch: ` ["src/ok.ts", ${escaped(hex)}]` }))).toEqual([`touch[1]: ${INVISIBLE}`]);
  });

  it.each(CHARS)('refuses %s in a target', (_label, hex) => {
    const problems = problemsOf(plan({ targets: ` [${escaped(hex)}]` }), { ...RULES, targets: ['npm', `a${String.fromCharCode(parseInt(hex, 16))}b`] });
    expect(problems).toEqual([`targets[0]: ${INVISIBLE}`]);
  });

  it('refuses a line feed that trimming would remove', () => {
    expect(problemsOf(plan({ touch: ' ["src/ok.ts", "\\nsrc/a.ts"]' }))).toEqual([`touch[1]: ${INVISIBLE}`]);
    expect(problemsOf(plan({ acceptance: ' ["done\\n"]' }))).toEqual([`acceptance[0]: ${INVISIBLE}`]);
  });

  it('takes ordinary non-ASCII text', () => {
    expect(check(plan({ acceptance: list(['vyhľadávanie funguje — aj s emoji 🔍']) }))).toMatchObject({ ok: true });
  });
});

describe('checkReadyBlock: the size of the block', () => {
  /** The valid block followed by YAML comments up to `chars` characters in all (or `lines` comment lines). */
  const padded = (body: string): string => `\`\`\`sdlc-ready\n${body}\n\`\`\`\n`;
  const withChars = (chars: number): string => {
    const base = `${yamlOf()}\n#`;
    return `${base}${'x'.repeat(chars - base.length)}`;
  };
  const withLines = (lines: number): string => {
    const base = yamlOf();
    const count = base.split('\n').length;
    return `${base}${'\n#'.repeat(lines - count)}`;
  };

  it('takes a block of 16384 characters and of 300 lines', () => {
    expect(withChars(16384)).toHaveLength(16384);
    expect(check(padded(withChars(16384)))).toEqual({ ok: true, record: EXPECTED });
    expect(withLines(300).split('\n')).toHaveLength(300);
    expect(check(padded(withLines(300)))).toEqual({ ok: true, record: EXPECTED });
  });

  it('refuses a block of 16385 characters before parsing it, and asks for a split', () => {
    expect(check(padded(withChars(16385)))).toEqual({
      ok: false,
      problems: ['the sdlc-ready block is too long (16385 characters, at most 16384)'],
      split: true,
    });
  });

  it('refuses a block of 301 lines, and asks for a split', () => {
    expect(check(padded(withLines(301)))).toEqual({
      ok: false,
      problems: ['the sdlc-ready block is too long (301 lines, at most 300)'],
      split: true,
    });
  });

  it('does not parse a block that is too long', () => {
    const broken = `tests: [unit\n${'#\n'.repeat(400)}`;
    expect(problemsOf(padded(broken))).toEqual(['the sdlc-ready block is too long (402 lines, at most 300)']);
  });
});

describe('checkReadyBlock: the size of the record', () => {
  it('refuses a valid block whose record is over 16000 characters as JSON, and asks for a split', () => {
    // A double quote is one character in a single-quoted YAML string and two in JSON.
    const item = `'a${'"'.repeat(499)}'`;
    const acceptance = Array.from({ length: 17 }, () => `\n  - ${item}`).join('');
    const result = check(plan({ acceptance }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.split).toBe(true);
    expect(result.problems).toHaveLength(1);
    expect(result.problems[0]).toMatch(/^the Ready block is too large to store \(\d+ characters, at most 16000\)$/);
  });

  it('takes a record just under the limit', () => {
    const item = `'a${'"'.repeat(499)}'`;
    const acceptance = Array.from({ length: 15 }, () => `\n  - ${item}`).join('');
    expect(check(plan({ acceptance }))).toMatchObject({ ok: true });
  });
});

describe('checkReadyBlock: touch entries the kit refuses as globs', () => {
  const refusedAt1 = (entry: string): string[] => problemsOf(plan({ touch: list(['src/ok.ts', entry]) }));

  it.each(['*', '**', '**/*', '**/**', '.', '*/*', '*/**', '**/*/**', '?*', '*?', '**/?*', '*/?*', '*??'])('refuses %s, which matches every file', entry => {
    expect(refusedAt1(entry)).toEqual([`touch[1]: "${entry}" matches every file; name a directory or file`]);
  });

  /** The message compileGlob gives for a pattern it refuses. */
  const globMessage = (pattern: string): string => {
    try {
      compileGlob(pattern);
    } catch (error) {
      if (error instanceof GlobError) return error.message;
    }
    throw new Error(`compileGlob took ${pattern}`);
  };

  it.each(['!src/a.ts', 'src/{a,b}.ts', 'src/[ab].ts', 'src//a.ts', 'src/', 'src/**/', 'src/a**.ts'])(
    'refuses %s with the message of the glob matcher',
    entry => {
      expect(refusedAt1(entry)).toEqual([`touch[1]: ${globMessage(entry)}`]);
    },
  );

  it('names a "." segment', () => {
    expect(refusedAt1('src/./a.ts')).toEqual(['touch[1]: must not have a "." segment']);
  });

  it.each(['src/a.', 'src/.', 'docs/x..'])('refuses %s, which ends in a dot', entry => {
    expect(refusedAt1(entry)).toEqual(['touch[1]: must not end in "." or a space']);
  });

  it('refuses an entry that ends in a space before it is trimmed', () => {
    expect(refusedAt1('src/a.ts ')).toEqual(['touch[1]: must not end in "." or a space']);
  });

  it('refuses more than two "**" segments', () => {
    expect(refusedAt1('a/**/b/**/c/**')).toEqual(['touch[1]: at most two "**" segments']);
  });

  it('takes two "**" segments, a single *, ? and a dot inside a name', () => {
    const touch = ['a/**/b/**', 'src/*.ts', 'src/file?.ts', 'src/.hidden/a.ts', '.github/workflows/ci.yml', '*.*', 'src/?', '??'];
    expect(check(plan({ touch: list(touch) }))).toMatchObject({ ok: true, record: { touch } });
  });
});

describe('checkReadyBlock: what the problems echo back', () => {
  it('cuts an echoed value to 80 characters, with an ellipsis', () => {
    const long = 'x'.repeat(200);
    const [problem] = problemsOf(plan({ targets: list([long]) }));
    expect(problem).toBe(`targets[0]: "${'x'.repeat(79)}…" is not a configured target (configured: npm)`);
  });

  it('cuts an echoed touch entry in a matcher message', () => {
    const entry = `${'d'.repeat(150)}/`;
    const [problem] = problemsOf(plan({ touch: list([entry]) }));
    expect(problem).toMatch(/^touch\[0\]: /);
    for (const quoted of problem!.match(/"[^"]*"/g) ?? []) expect([...quoted].length).toBeLessThanOrEqual(82);
  });

  it('echoes no control or invisible character of a value', () => {
    const problems = problemsOf(plan({ targets: ' ["p\\u0007r\\u202Eo\\nd", "p\\u0007r\\u202Eo\\nd"]' }));
    expect(problems.some(p => p.includes('is not a configured target'))).toBe(true);
    expect(problems.some(p => p.includes('duplicate target'))).toBe(true);
    for (const problem of problems) expect(problem).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u202e]/);
  });

  it('echoes an unknown key one line and cut', () => {
    const key = `"o\\u0007w\\nn${'e'.repeat(120)}r"`;
    const problems = problemsOf(`\`\`\`sdlc-ready\n${yamlOf()}\n${key}: x\n\`\`\`\n`);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('o w n');
    expect(problems[0]).toContain('…');
    expect(problems[0]).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    expect(problems[0]!.length).toBeLessThan(120);
  });

  it('quotes an echoed value as JSON, so a double quote in it cannot end it', () => {
    const [problem] = problemsOf(plan({ targets: list(['a" is fine. x: "b']) }));
    expect(problem).toBe('targets[0]: "a\\" is fine. x: \\"b" is not a configured target (configured: npm)');
  });

  it('strips format characters and lone surrogates from a message of the yaml library', () => {
    // Both messages quote the author's text: an unknown verbatim tag, and an alias with no anchor.
    const tag = problemsOf(plan({ risk: ' !<tag:x\u202E\u200B> medium' }));
    const alias = problemsOf(plan({ risk: ' *an\u202Echor\u200B' }));
    expect(tag[0]).toMatch(/not valid YAML: Unresolved tag: tag:x /);
    expect(alias[0]).toMatch(/not valid YAML: Unresolved alias .*: anchor /);
    const problems = [...tag, ...alias];
    for (const problem of problems) expect(problem).not.toMatch(/[\u202e\u200b]/);
  });

  it('lists at most 20 problems, then how many more there are', () => {
    const acceptance = list(Array.from({ length: 25 }, () => ' '));
    const problems = problemsOf(plan({ acceptance }));
    expect(problems).toHaveLength(21);
    expect(problems[19]).toMatch(/^acceptance\[19\]/);
    expect(problems[20]).toBe('… and 5 more');
  });

  it('lists exactly 20 problems as they are', () => {
    const problems = problemsOf(plan({ acceptance: list(Array.from({ length: 20 }, () => ' ')) }));
    expect(problems).toHaveLength(20);
    expect(problems.at(-1)).toMatch(/^acceptance\[19\]/);
  });
});

describe('checkReadyBlock: the example in the docs', () => {
  it('lists a fault of an entry before the length of the list, and asks for a split', () => {
    const touch = Array.from({ length: 25 }, (_, i) => `src/f${i}.ts`);
    touch[2] = '**';
    expect(check(plan({ touch: list(touch), size: ' L' }))).toEqual({
      ok: false,
      problems: [
        'touch[2]: "**" matches every file; name a directory or file',
        'touch has 25 entries, more than flow.ready.max_touch (20)',
        'size: L is too large for one task',
      ],
      split: true,
    });
  });
});

describe('checkReadyBlock: the plan around the block', () => {
  const COMMENT = 'the plan must not contain an HTML comment ("<!--")';
  const HEADING = 'the plan must not contain the heading "#### Checked Ready block"; the kit adds it';

  it('refuses an HTML comment anywhere in the plan, even an unclosed one at the end', () => {
    expect(problemsOf(`${plan()}\n<!--`)).toEqual([COMMENT]);
    expect(problemsOf(`<!-- note -->\n${plan()}`)).toEqual([COMMENT]);
    expect(problemsOf(plan({ acceptance: list(['shows <!-- in the page']) }))).toEqual([COMMENT]);
  });

  it('refuses a line that is the heading of the kit section, after trimming', () => {
    expect(problemsOf(`${plan()}\n   #### Checked Ready block \r\nmore`)).toEqual([HEADING]);
  });

  it('takes the words in other text', () => {
    expect(check(`${plan()}\nThe #### Checked Ready block is added by the kit.\n##### Checked Ready block\n`)).toEqual({
      ok: true,
      record: EXPECTED,
    });
  });

  it('lists these problems together with the faults of the block, first', () => {
    const problems = problemsOf(`<!--\n#### Checked Ready block\n${plan({ size: ' XL' })}`);
    expect(problems).toEqual([COMMENT, HEADING, expect.stringMatching(/^size/)]);
  });

  it('lists them when the plan has no block too', () => {
    expect(problemsOf('<!-- -->')).toEqual([COMMENT, expect.stringContaining('no sdlc-ready block')]);
  });
});

describe('checkReadyBlock: test levels', () => {
  it('reports a duplicate level together with an invalid one', () => {
    expect(problemsOf(plan({ tests: ' [unit, smoke, unit]' }))).toEqual([
      'tests[1]: "smoke" is not a test level (unit, integration, e2e)',
      'tests[2]: duplicate level "unit"',
    ]);
  });
});

describe('checkReadyBlock: group and inert', () => {
  it('accepts a group with inert true or false and stores both keys', () => {
    expect(check(plan({ group: ' 7', inert: ' true' }))).toEqual({
      ok: true,
      record: { ...EXPECTED, group: 7, inert: true },
    });
    expect(check(plan({ group: ' 7', inert: ' false' }))).toEqual({
      ok: true,
      record: { ...EXPECTED, group: 7, inert: false },
    });
  });

  it('stores neither key when the block names neither', () => {
    const result = check(plan());
    expect(result).toEqual({ ok: true, record: EXPECTED });
    if (!result.ok) return;
    expect(Object.keys(result.record)).not.toContain('group');
    expect(Object.keys(result.record)).not.toContain('inert');
  });

  it('refuses a group without inert, naming the key', () => {
    expect(problemsOf(plan({ group: ' 7' }))).toEqual(['inert: required when group is set']);
  });

  it('refuses inert without a group, naming the key', () => {
    expect(problemsOf(plan({ inert: ' true' }))).toEqual(['inert: only allowed with group']);
    expect(problemsOf(plan({ inert: ' false' }))).toEqual(['inert: only allowed with group']);
  });

  it.each([
    ['0', ' 0'],
    ['a negative number', ' -3'],
    ['a fraction', ' 7.5'],
    ['a string', ' "7"'],
    ['null', ' null'],
    ['a list', ' [7]'],
    ['true', ' true'],
  ])('refuses a group that is %s, naming the key', (_label, value) => {
    const problems = problemsOf(plan({ group: value, inert: ' true' }));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^group: /);
  });

  it.each([
    ['a string', ' "true"'],
    ['yes', ' yes'],
    ['a number', ' 1'],
    ['null', ' null'],
  ])('refuses an inert that is %s, naming the key', (_label, value) => {
    const problems = problemsOf(plan({ group: ' 7', inert: value }));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^inert: /);
  });

  it('lists a group fault together with the other faults of the block', () => {
    const problems = problemsOf(plan({ group: ' 0', inert: ' true', risk: ' severe' }));
    expect(problems.some(p => p.startsWith('group: '))).toBe(true);
    expect(problems.some(p => p.startsWith('risk: '))).toBe(true);
  });

  it('does not ask for a split on a group fault', () => {
    const result = check(plan({ group: ' 7' }));
    expect(result).toMatchObject({ ok: false, split: false });
  });
});
