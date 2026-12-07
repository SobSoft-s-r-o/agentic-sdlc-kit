import { describe, expect, it } from 'vitest';
import { changedInHereDocument, changedInQuotes, findGate, planGate, shellQuote, type GateInput } from '../../src/core/gate.js';
import type { GateRecord, QualityConfig, TaskState } from '../../src/core/types.js';

const BASE = 'b'.repeat(40);
const HEAD = 'h'.repeat(40);

const QUALITY: QualityConfig = {
  always: ['tsc'],
  fullWhen: ['package.json'],
  skip: ['docs/**', '**/*.md'],
  scopes: [
    {
      name: 'core',
      paths: ['src/core/**', 'tests/core/**'],
      unit: ['vitest run tests/core'],
      integration: [],
      e2e: ['e2e core'],
    },
    {
      name: 'hooks',
      paths: ['src/hooks/**'],
      unit: ['vitest related {changed}'],
      integration: ['vitest run tests/core'],
      e2e: [],
    },
  ],
  gates: { task: ['unit', 'integration', 'e2e'], release: ['unit', 'integration', 'e2e'] },
};

function plan(changed: string[], overrides: Partial<GateInput> = {}) {
  return planGate({
    quality: QUALITY,
    fullGate: ['npm test'],
    gate: 'task',
    changed,
    existing: new Set(changed),
    base: BASE,
    head: HEAD,
    ...overrides,
  });
}

describe('planGate', () => {
  it('skips an empty change', () => {
    expect(plan([])).toMatchObject({ mode: 'skipped', reason: 'no changed files', commands: [] });
  });

  it('runs the full gate without a quality block', () => {
    expect(plan(['src/core/a.ts'], { quality: undefined })).toMatchObject({
      mode: 'full',
      commands: [{ command: 'npm test', origin: 'full' }],
    });
  });

  it('gives the reason for a missing quality block', () => {
    expect(plan(['src/core/a.ts'], { quality: undefined }).reason).toBe(
      'no quality block: the full gate runs',
    );
  });

  it('skips a change that is only skipped files', () => {
    expect(plan(['docs/a.md', 'README.md'])).toMatchObject({
      mode: 'skipped',
      reason: 'every changed file is skipped',
      skipped: ['docs/a.md', 'README.md'],
    });
  });

  it('goes full for a full_when file, and says which', () => {
    expect(plan(['src/core/a.ts', 'package.json'])).toMatchObject({
      mode: 'full',
      reason: 'package.json match full_when',
    });
  });

  it('goes full for a file in no scope, and says which', () => {
    expect(plan(['src/core/a.ts', 'scripts/x.mjs'])).toMatchObject({
      mode: 'full',
      reason: 'scripts/x.mjs are in no scope',
    });
  });

  it('names only the full_when files when a file in no scope is there too', () => {
    expect(plan(['scripts/x.mjs', 'package.json']).reason).toBe('package.json match full_when');
  });

  it('skips a file that matches both skip and full_when', () => {
    const quality = { ...QUALITY, fullWhen: ['**/*.md'] };
    expect(plan(['docs/a.md'], { quality })).toMatchObject({ mode: 'skipped' });
  });

  it('keeps the skipped files and no scopes or levels in a full plan', () => {
    expect(plan(['docs/a.md', 'package.json'])).toMatchObject({
      mode: 'full',
      scopes: [],
      levels: [],
      skipped: ['docs/a.md'],
      commands: [{ command: 'npm test', origin: 'full' }],
    });
  });

  it('runs always, then the levels of the one scope', () => {
    const p = plan(['src/core/a.ts', 'docs/a.md']);
    expect(p.mode).toBe('scoped');
    expect(p.reason).toBe('changes are in core');
    expect(p.scopes).toEqual([{ name: 'core', files: ['src/core/a.ts'] }]);
    expect(p.levels).toEqual(['unit', 'e2e']);
    expect(p.skipped).toEqual(['docs/a.md']);
    expect(p.commands.map(c => c.command)).toEqual(['tsc', 'vitest run tests/core', 'e2e core']);
    expect(p.commands).toEqual([
      { command: 'tsc', origin: 'always' },
      { command: 'vitest run tests/core', origin: 'unit', scope: 'core' },
      { command: 'e2e core', origin: 'e2e', scope: 'core' },
    ]);
  });

  it('runs two scopes in config order and a shared command once', () => {
    const p = plan(['src/hooks/h.ts', 'src/core/a.ts']);
    expect(p.reason).toBe('changes are in core, hooks');
    expect(p.commands.map(c => c.command)).toEqual([
      'tsc',
      'vitest run tests/core',
      'e2e core',
      "vitest related 'src/hooks/h.ts'",
    ]);
  });

  it('counts a level whose command was dropped as a repeat of another level', () => {
    const p = plan(['src/hooks/h.ts', 'src/core/a.ts']);
    // The hooks integration command repeats core's unit command, so only the line is dropped.
    expect(p.commands.filter(c => c.command === 'vitest run tests/core')).toHaveLength(1);
    expect(p.levels).toEqual(['unit', 'integration', 'e2e']);
  });

  it('does not count a level that no changed scope has a command for', () => {
    expect(plan(['src/core/a.ts']).levels).toEqual(['unit', 'e2e']);
  });

  describe('a changed scope with no command at the gate', () => {
    const scopeA = { name: 'a', paths: ['src/a/**'], unit: ['test a'], integration: [], e2e: [] };
    const scopeB = { name: 'b', paths: ['src/b/**'], unit: [], integration: [], e2e: [] };
    const noCommands = { name: 'a', paths: ['src/**'], unit: [], integration: [], e2e: [] };
    const base: QualityConfig = { always: [], fullWhen: [], skip: [], scopes: [], gates: QUALITY.gates };

    it('goes full for a scope with no command at all and nothing in always', () => {
      const quality = { ...base, scopes: [noCommands] };
      expect(plan(['src/x.ts'], { quality })).toMatchObject({
        mode: 'full',
        reason: 'scope a has no command at the task gate',
        scopes: [],
        levels: [],
        commands: [{ command: 'npm test', origin: 'full' }],
      });
    });

    it('does not count an always command as a command of the scope', () => {
      const quality = { ...base, always: ['tsc'], scopes: [noCommands] };
      expect(plan(['src/x.ts'], { quality })).toMatchObject({
        mode: 'full',
        reason: 'scope a has no command at the task gate',
      });
    });

    it('goes full when the gate runs no level at all', () => {
      const quality: QualityConfig = {
        ...base,
        scopes: [{ ...noCommands, unit: ['test a'] }],
        gates: { task: [], release: ['unit'] },
      };
      expect(plan(['src/x.ts'], { quality })).toMatchObject({
        mode: 'full',
        reason: 'scope a has no command at the task gate',
      });
    });

    it('goes full when the scope has commands only at levels the gate does not run', () => {
      const quality: QualityConfig = {
        ...base,
        scopes: [{ ...noCommands, unit: ['test a'] }],
        gates: { task: ['e2e'], release: ['unit'] },
      };
      expect(plan(['src/x.ts'], { quality })).toMatchObject({
        mode: 'full',
        reason: 'scope a has no command at the task gate',
      });
    });

    it('goes full for the silent scope next to a scope that has commands', () => {
      const quality = { ...base, scopes: [scopeA, scopeB] };
      expect(plan(['src/a/x.ts', 'src/b/y.ts'], { quality })).toMatchObject({
        mode: 'full',
        reason: 'scope b has no command at the task gate',
        scopes: [],
        levels: [],
      });
    });

    it('names every silent scope, in config order', () => {
      const scopeC = { ...scopeB, name: 'c', paths: ['src/c/**'] };
      const quality = { ...base, scopes: [scopeB, scopeA, scopeC] };
      expect(plan(['src/a/x.ts', 'src/b/y.ts', 'src/c/z.ts'], { quality }).reason).toBe(
        'scopes b, c have no command at the task gate',
      );
    });

    it('names the gate it was asked for', () => {
      const quality: QualityConfig = {
        ...base,
        scopes: [{ ...noCommands, unit: ['test a'] }],
        gates: { task: ['unit'], release: [] },
      };
      expect(plan(['src/x.ts'], { quality, gate: 'release' })).toMatchObject({
        mode: 'full',
        reason: 'scope a has no command at the release gate',
      });
    });

    it('keeps the skipped files in the full plan', () => {
      const quality = { ...base, skip: ['docs/**'], scopes: [noCommands] };
      expect(plan(['src/x.ts', 'docs/a.md'], { quality })).toMatchObject({
        mode: 'full',
        skipped: ['docs/a.md'],
      });
    });

    it('ignores a scope with no command when none of its files changed', () => {
      const quality = { ...base, scopes: [scopeA, scopeB] };
      expect(plan(['src/a/x.ts'], { quality })).toMatchObject({
        mode: 'scoped',
        commands: [{ command: 'test a', origin: 'unit', scope: 'a' }],
      });
    });
  });

  it('keeps to the levels of the gate', () => {
    const quality: QualityConfig = {
      ...QUALITY,
      gates: { task: ['unit'], release: ['unit', 'integration', 'e2e'] },
    };
    expect(plan(['src/core/a.ts'], { quality }).commands.map(c => c.command)).toEqual([
      'tsc',
      'vitest run tests/core',
    ]);
  });

  it('uses the levels of the gate it is asked for', () => {
    const quality: QualityConfig = {
      ...QUALITY,
      gates: { task: ['unit'], release: ['e2e'] },
    };
    const p = plan(['src/core/a.ts'], { quality, gate: 'release' });
    expect(p.gate).toBe('release');
    expect(p.levels).toEqual(['e2e']);
    expect(p.commands.map(c => c.command)).toEqual(['tsc', 'e2e core']);
  });

  it('runs levels in the order unit, integration, e2e whatever the config order', () => {
    const quality: QualityConfig = {
      ...QUALITY,
      gates: { task: ['e2e', 'unit', 'integration'], release: ['unit'] },
    };
    expect(plan(['src/core/a.ts'], { quality }).levels).toEqual(['unit', 'e2e']);
  });

  it('counts a rename in both scopes, and gives {changed} the new path only', () => {
    const existing = new Set(['src/hooks/a.ts']);
    const p = plan(['src/core/a.ts', 'src/hooks/a.ts'], { existing });
    expect(p.scopes.map(s => s.name)).toEqual(['core', 'hooks']);
    expect(p.commands.find(c => c.origin === 'unit' && c.scope === 'hooks')?.command).toBe(
      "vitest related 'src/hooks/a.ts'",
    );
    const quality = { ...QUALITY, always: ['lint {changed}'] };
    expect(plan(['src/core/a.ts', 'src/hooks/a.ts'], { quality, existing }).commands[0].command).toBe(
      "lint 'src/hooks/a.ts'",
    );
  });

  it('goes full when {changed} would be empty', () => {
    expect(plan(['src/hooks/gone.ts'], { existing: new Set() })).toMatchObject({
      mode: 'full',
      reason: 'scope hooks changed only by deletions and its command needs {changed}',
    });
  });

  it('goes full when an always command needs {changed} and every file is deleted', () => {
    const quality = { ...QUALITY, always: ['lint {changed}'] };
    expect(plan(['src/core/gone.ts'], { quality, existing: new Set() })).toMatchObject({
      mode: 'full',
      reason: 'only deletions and an always command needs {changed}',
      scopes: [],
      levels: [],
    });
  });

  it('gives an always command every existing non-skipped file', () => {
    const quality = { ...QUALITY, always: ['lint {changed}'] };
    const changed = ['src/core/a.ts', 'src/hooks/h.ts', 'docs/a.md', 'src/core/gone.ts'];
    const p = plan(changed, { quality, existing: new Set(['src/core/a.ts', 'src/hooks/h.ts', 'docs/a.md']) });
    expect(p.commands[0]).toEqual({ command: "lint 'src/core/a.ts' 'src/hooks/h.ts'", origin: 'always' });
  });

  it('gives a scope command only the existing files of that scope', () => {
    const p = plan(['src/hooks/a.ts', 'src/hooks/gone.ts', 'src/core/b.ts'], {
      existing: new Set(['src/hooks/a.ts', 'src/core/b.ts']),
    });
    expect(p.commands.find(c => c.origin === 'unit' && c.scope === 'hooks')?.command).toBe(
      "vitest related 'src/hooks/a.ts'",
    );
  });

  it('quotes file names for the shell', () => {
    expect(shellQuote("a b's.ts")).toBe(`'a b'\\''s.ts'`);
    const command = plan(["src/hooks/a b's.ts"]).commands.find(c => c.origin === 'unit')?.command;
    expect(command).toBe(`vitest related 'src/hooks/a b'\\''s.ts'`);
  });

  it('quotes an empty string and a name with a dollar sign', () => {
    expect(shellQuote('')).toBe("''");
    expect(shellQuote('$HOME/`x`')).toBe("'$HOME/`x`'");
  });

  it('puts a dollar sign in a file name through unchanged', () => {
    const p = plan(["src/hooks/$&-$1.ts"]);
    expect(p.commands.find(c => c.origin === 'unit')?.command).toBe("vitest related 'src/hooks/$&-$1.ts'");
  });

  it('does not read a placeholder inside a file name', () => {
    const p = plan(['src/hooks/{base}.ts']);
    expect(p.commands.find(c => c.origin === 'unit')?.command).toBe("vitest related 'src/hooks/{base}.ts'");
  });

  it('fills {base} and {head}', () => {
    const quality = { ...QUALITY, always: ['x {base} {head}'] };
    expect(plan(['src/core/a.ts'], { quality }).commands[0].command).toBe(`x ${'b'.repeat(40)} ${'h'.repeat(40)}`);
  });

  it('drops a scope command that repeats an always command', () => {
    const quality = {
      ...QUALITY,
      always: ['vitest run tests/core'],
    };
    expect(plan(['src/core/a.ts'], { quality }).commands.map(c => c.command)).toEqual([
      'vitest run tests/core',
      'e2e core',
    ]);
  });

  it('lists at most five files in a reason', () => {
    const files = Array.from({ length: 7 }, (_, i) => `other/${i}.ts`);
    expect(plan(files).reason).toBe('other/0.ts, other/1.ts, other/2.ts, other/3.ts, other/4.ts and 2 more are in no scope');
  });

  it('lists exactly five files without "and more"', () => {
    const files = Array.from({ length: 5 }, (_, i) => `other/${i}.ts`);
    expect(plan(files).reason).toBe('other/0.ts, other/1.ts, other/2.ts, other/3.ts, other/4.ts are in no scope');
  });

  it('does not change its input', () => {
    const changed = ['src/core/a.ts', 'docs/a.md'];
    const existing = new Set(changed);
    const snapshot = JSON.stringify(QUALITY);
    plan(changed, { existing });
    expect(changed).toEqual(['src/core/a.ts', 'docs/a.md']);
    expect([...existing]).toEqual(['src/core/a.ts', 'docs/a.md']);
    expect(JSON.stringify(QUALITY)).toBe(snapshot);
  });
});

describe('findGate', () => {
  const record = (overrides: Partial<GateRecord> = {}): GateRecord => ({
    gate: 'task',
    head: 'abcdef'.padEnd(40, '0'),
    base: BASE,
    mode: 'scoped',
    scopes: ['core'],
    levels: ['unit'],
    passed: false,
    at: '2026-01-01T00:00:00.000Z',
    ...overrides,
  });
  const stateWith = (gates?: GateRecord[]): TaskState => ({ gates }) as TaskState;

  it('returns the entry for the gate and commit, in either letter case, passed or not', () => {
    const failed = record();
    const passed = record({ gate: 'release', passed: true });
    const state = stateWith([failed, passed]);
    expect(findGate(state, 'task', 'ABCDEF'.padEnd(40, '0'))).toBe(failed);
    expect(findGate(state, 'task', failed.head)).toBe(failed);
    expect(findGate(state, 'release', failed.head)).toBe(passed);
  });

  it('matches a head recorded in upper case against one given in lower case', () => {
    const upper = record({ head: 'ABCDEF'.padEnd(40, '0') });
    expect(findGate(stateWith([upper]), 'task', 'abcdef'.padEnd(40, '0'))).toBe(upper);
  });

  it('returns the newest of two entries for the same gate and commit: the later one in the list', () => {
    const older = record({ passed: false, at: '2026-01-01T00:00:00.000Z' });
    const newer = record({ passed: true, at: '2026-01-02T00:00:00.000Z' });
    expect(findGate(stateWith([older, newer]), 'task', older.head)).toBe(newer);
  });

  it('returns undefined for another commit, another gate, and a state without gates', () => {
    const state = stateWith([record()]);
    expect(findGate(state, 'task', 'f'.repeat(40))).toBeUndefined();
    expect(findGate(state, 'release', record().head)).toBeUndefined();
    expect(findGate(stateWith(undefined), 'task', record().head)).toBeUndefined();
  });
});

describe('planGate and a file name that starts with a dash', () => {
  // A scope that owns every path, so a name such as `--config=evil.mjs` is in a scope and not a full-gate reason.
  const quality: QualityConfig = {
    ...QUALITY,
    always: [],
    scopes: [{ name: 'all', paths: ['**'], unit: ['vitest related {changed}'], integration: [], e2e: [] }],
  };

  it('hands a name that starts with a dash over as ./name, so a tool cannot read it as an option', () => {
    const p = plan(['--config=evil.mjs', '-', 'src/a.ts'], { quality });
    expect(p.commands.map(c => c.command)).toEqual([
      "vitest related './--config=evil.mjs' './-' 'src/a.ts'",
    ]);
  });

  it('leaves a normal name as it is, also one with a dash inside or at the end', () => {
    const p = plan(['src/a-b.ts', 'src/-c', 'dir-'], { quality });
    expect(p.commands[0].command).toBe("vitest related 'src/a-b.ts' 'src/-c' 'dir-'");
  });

  it('keeps the real name in the plan, the scopes and the reason', () => {
    const p = plan(['--config=evil.mjs'], { quality });
    expect(p.scopes).toEqual([{ name: 'all', files: ['--config=evil.mjs'] }]);
    expect(p.skipped).toEqual([]);
    expect(p.reason).toBe('changes are in all');
  });

  it('still asks whether the real name exists at head', () => {
    const p = plan(['--config=evil.mjs', 'src/a.ts'], { quality, existing: new Set(['src/a.ts']) });
    expect(p.commands[0].command).toBe("vitest related 'src/a.ts'");
  });

  it('also protects the always commands', () => {
    const p = plan(['-rf'], { quality: { ...quality, always: ['lint {changed}'] } });
    expect(p.commands[0]).toEqual({ command: "lint './-rf'", origin: 'always' });
  });
});

describe('changedInQuotes', () => {
  it.each([
    ['"{changed}"'],
    ["'{changed}'"],
    ['--files="{changed}"'],
    ["--files='{changed}'"],
    ['echo "a {changed} b"'],
    ['"\\{changed}"'],
    ['"\\"{changed}"'],
    ["echo 'it' \"it's {changed}\""],
    ['echo "a" "{changed}'],
    ['lint \\{changed}'],
    ['lint --files \\{changed}'],
    ['echo "a" \\{changed}'],
  ])('finds {changed} inside quotes or after a backslash in %s', template => {
    expect(changedInQuotes(template)).toBe(true);
  });

  it.each([
    ['vitest related --run {changed}'],
    ['echo "a b" {changed}'],
    ["echo 'it''s' {changed}"],
    ["echo 'a b' \"c d\" {changed} 'e'"],
    ['echo \\"{changed}'],
    ["echo '\\' {changed}"],
    ['echo "\\\\" {changed}'],
    ['echo \\\\{changed}'],
    ['npm test'],
    ['echo "{base}" \'{head}\''],
  ])('accepts %s', template => {
    expect(changedInQuotes(template)).toBe(false);
  });
});

describe('changedInHereDocument', () => {
  it.each([
    ['cat <<EOF\n{changed}\nEOF'],
    ['cat <<-EOF\n\t{changed}\nEOF'],
    ["cat <<'EOF'\n{changed}\nEOF"],
    ['cat <<"EOF"\n{changed}\nEOF'],
    ['tool <<EOF && lint\nx\nEOF\nlint {changed}'],
    ['cat <<EOF\n\\{changed}\nEOF'],
  ])('finds {changed} after the start of a here-document in %j', template => {
    expect(changedInHereDocument(template)).toBe(true);
  });

  it.each([
    ['lint {changed}'],
    ['tool {changed} <<EOF\nbody\nEOF'],
    ['cat <<< {changed}'],
    ['cat <<< x\nlint {changed}'],
    ['echo "a << b"\nlint {changed}'],
    ["echo 'a << b'\nlint {changed}"],
    ['echo a \\<< b\nlint {changed}'],
    ['cat <<EOF \\\n{changed}\nbody\nEOF'],
    ['cat <<EOF\nbody\nEOF'],
    ['tool <<EOF'],
    ['npm test'],
    ['echo "{base}" \'{head}\''],
  ])('accepts %j', template => {
    expect(changedInHereDocument(template)).toBe(false);
  });
});
