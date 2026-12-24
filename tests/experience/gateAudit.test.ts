import { describe, expect, it } from 'vitest';
import type { QualityConfig } from '../../src/core/types.js';
import { auditGates, type AuditFinding } from '../../src/experience/gateAudit.js';

type Input = Parameters<typeof auditGates>[0];

const scope = (name: string, paths: string[]): QualityConfig['scopes'][number] => ({ name, paths, unit: ['npm test'], integration: [], e2e: [] });
const quality = (over: Partial<QualityConfig> = {}): QualityConfig => ({ always: [], fullWhen: [], skip: [], scopes: [], gates: { task: ['unit'], release: ['unit'] }, ...over });

/** The audit of `over` on top of an empty input. */
const audit = (over: Partial<Input> = {}): AuditFinding[] => auditGates({ quality: undefined, riskPaths: [], securityPaths: [], tracked: [], ...over });
const kindOf = (kind: AuditFinding['kind'], findings: AuditFinding[]): AuditFinding[] => findings.filter(found => found.kind === kind);

describe('auditGates: unscoped', () => {
  const core = quality({ scopes: [scope('core', ['src/core/**'])] });

  it('reports one finding per directory (two path segments) whose tracked files no scope, skip or full_when glob matches, with the number of files', () => {
    const found = audit({ quality: core, tracked: ['src/core/a.ts', 'src/cli/a.ts', 'src/cli/b.ts', 'src/cli/deep/c.ts', 'src/x.ts', 'package.json'] });
    expect(kindOf('unscoped', found)).toEqual([
      { kind: 'unscoped', path: '.', text: '1 file matches no scope, skip or full_when glob and runs the full gate' },
      { kind: 'unscoped', path: 'src', text: '1 file matches no scope, skip or full_when glob and runs the full gate' },
      { kind: 'unscoped', path: 'src/cli', text: '3 files match no scope, skip or full_when glob and run the full gate' },
    ]);
  });

  it('reports nothing when no scope is configured, with no quality block or with a block that has no scope', () => {
    const tracked = ['src/cli/a.ts', 'package.json'];
    expect(audit({ quality: undefined, tracked })).toEqual([]);
    expect(audit({ quality: quality(), tracked })).toEqual([]);
    // Skip and full_when are not scopes: with only those, a file that nothing names is not reported either.
    expect(audit({ quality: quality({ skip: ['docs/**'], fullWhen: ['package.json'] }), tracked: ['src/cli/a.ts', 'docs/a.txt', 'package.json'] })).toEqual([]);
  });

  it('does not report a file that a skip glob or a full_when glob matches, which is where those files are meant to go', () => {
    const q = quality({ scopes: [scope('core', ['src/core/**'])], skip: ['**/*.snap'], fullWhen: ['package.json'] });
    expect(kindOf('unscoped', audit({ quality: q, tracked: ['src/core/a.ts', 'tests/a.snap', 'package.json'] }))).toEqual([]);
  });

  it('does not report Markdown files or files under docs/, and still reports a directory with one other file', () => {
    const tracked = ['src/core/a.ts', 'README.md', 'CHANGELOG.MD', 'notes/todo.markdown', 'docs/guide/setup.txt', 'docs/x.png'];
    expect(kindOf('unscoped', audit({ quality: core, tracked }))).toEqual([]);
    expect(kindOf('unscoped', audit({ quality: core, tracked: [...tracked, 'notes/todo.txt'] }))).toEqual([
      { kind: 'unscoped', path: 'notes', text: '1 file matches no scope, skip or full_when glob and runs the full gate' },
    ]);
  });

  it('is the same for a path that holds only a file of a longer name: docs-like names are not docs/', () => {
    expect(kindOf('unscoped', audit({ quality: core, tracked: ['docs-site/index.html', 'documents/a.txt'] })).map(found => found.path)).toEqual(['docs-site', 'documents']);
  });
});

describe('auditGates: dead-glob', () => {
  it('reports a glob of a scope, full_when, skip, the risk paths and the security paths that matches no tracked file, and names the setting', () => {
    const found = audit({
      quality: quality({ scopes: [scope('web', ['apps/web/**']), scope('core', ['src/**'])], fullWhen: ['Makefile'], skip: ['**/*.snap'] }),
      riskPaths: ['scripts/**'],
      securityPaths: ['src/secrets/**'],
      tracked: ['src/a.ts'],
    });
    expect(kindOf('dead-glob', found)).toEqual([
      { kind: 'dead-glob', path: '**/*.snap', text: 'quality.skip matches no tracked file' },
      { kind: 'dead-glob', path: 'Makefile', text: 'quality.full_when matches no tracked file' },
      { kind: 'dead-glob', path: 'apps/web/**', text: 'quality.scopes[web].paths matches no tracked file' },
      { kind: 'dead-glob', path: 'scripts/**', text: 'merge.risk_paths matches no tracked file' },
      { kind: 'dead-glob', path: 'src/secrets/**', text: 'merge.security_paths matches no tracked file' },
    ]);
  });

  it('does not report a glob that matches one file, in any of the five settings', () => {
    const found = audit({
      quality: quality({ scopes: [scope('core', ['src/core/*.ts'])], fullWhen: ['package.json'], skip: ['docs/a.txt'] }),
      riskPaths: ['scripts/**'],
      securityPaths: ['src/secrets/**'],
      tracked: ['src/core/a.ts', 'package.json', 'docs/a.txt', 'scripts/run.sh', 'src/secrets/key.ts'],
    });
    expect(kindOf('dead-glob', found)).toEqual([]);
  });

  it('reports a glob that is in two settings once for each, and one that is twice in a setting once', () => {
    const found = kindOf('dead-glob', audit({ riskPaths: ['gone/**', 'gone/**'], securityPaths: ['gone/**'] }));
    expect(found.map(each => `${each.path} ${each.text}`)).toEqual(['gone/** merge.risk_paths matches no tracked file', 'gone/** merge.security_paths matches no tracked file']);
  });

  it('audits the risk and security paths when there is no quality block', () => {
    expect(kindOf('dead-glob', audit({ quality: undefined, riskPaths: ['a/**'], tracked: ['b'] })).map(each => each.path)).toEqual(['a/**']);
  });

  it('counts a glob that the kit cannot read as one that matches nothing, and does not throw', () => {
    expect(kindOf('dead-glob', audit({ riskPaths: ['src/{a,b}/**', '/abs'], tracked: ['src/a/x.ts'] })).map(each => each.path)).toEqual(['/abs', 'src/{a,b}/**']);
  });
});

describe('auditGates: untested-control-file', () => {
  const risk = ['src/hooks/**'];

  it('reports a code file under a risk path that no tracked file is the test of, and says which kind of path it is under', () => {
    const found = audit({ riskPaths: risk, securityPaths: ['src/secrets/**'], tracked: ['src/hooks/guard.ts', 'src/hooks/other.ts', 'tests/hooks/other.test.ts', 'src/secrets/store.py'] });
    expect(kindOf('untested-control-file', found)).toEqual([
      { kind: 'untested-control-file', path: 'src/hooks/guard.ts', text: 'under a risk path and no tracked test file is named for it' },
      { kind: 'untested-control-file', path: 'src/secrets/store.py', text: 'under a security path and no tracked test file is named for it' },
    ]);
  });

  it('says both when the file is under a risk path and a security path', () => {
    const found = audit({ riskPaths: risk, securityPaths: risk, tracked: ['src/hooks/guard.ts'] });
    expect(kindOf('untested-control-file', found).map(each => each.text)).toEqual(['under a risk and a security path and no tracked test file is named for it']);
  });

  it.each([
    ['tests/guard.test.ts'],
    ['somewhere/else/guard.spec.js'],
    ['pkg/guard_test.go'],
    ['tests/test_guard.py'],
    ['guard.test.d.ts'],
  ])('does not report it when %s is tracked, wherever it is', test => {
    expect(kindOf('untested-control-file', audit({ riskPaths: risk, tracked: ['src/hooks/guard.ts', test] }))).toEqual([]);
  });

  it('does not take a file of another name, or a name that only starts the same, for the test', () => {
    const found = audit({ riskPaths: risk, tracked: ['src/hooks/guard.ts', 'tests/guards.test.ts', 'tests/guard-extra.test.ts', 'tests/guard.ts', 'tests/my_guard_test.ts'] });
    expect(kindOf('untested-control-file', found).map(each => each.path)).toEqual(['src/hooks/guard.ts']);
  });

  it('does not report a file that is no code file, a test itself, or outside the risk and security paths', () => {
    const tracked = ['src/hooks/README.txt', 'src/hooks/data.json', 'src/hooks/guard.test.ts', 'src/hooks/old_test.go', 'src/hooks/test_x.py', 'src/hooks/__tests__/helper.ts', 'src/hooks/tests/helper.ts', 'src/other/free.ts'];
    expect(kindOf('untested-control-file', audit({ riskPaths: risk, tracked }))).toEqual([]);
  });

  it.each(['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'py', 'go', 'rb', 'java', 'kt', 'cs', 'rs', 'php', 'swift'])('counts a .%s file as a code file', extension => {
    expect(kindOf('untested-control-file', audit({ riskPaths: risk, tracked: [`src/hooks/guard.${extension}`] })).map(each => each.path)).toEqual([`src/hooks/guard.${extension}`]);
  });
});

describe('auditGates: deleted-test', () => {
  const deleted = (...files: string[]): AuditFinding[] => kindOf('deleted-test', audit({ branch: { deleted: files, added: [] } }));

  it.each(['tests/a.test.ts', 'src/b.spec.tsx', 'pkg/c_test.go', 'test_d.py', 'src/__tests__/e.ts', 'tests/fixtures/data.json', 'deep/tests/f.rb'])('reports the deleted test file %s', file => {
    expect(deleted(file)).toEqual([{ kind: 'deleted-test', path: file, text: 'a test file was deleted on this branch' }]);
  });

  it('does not report a deleted README.md, a deleted source file, or a name that only has test in it', () => {
    expect(deleted('README.md', 'src/a.ts', 'docs/tests-overview.md', 'src/latest.ts', 'src/contest.ts', 'src/attest_x.ts', 'src/contests/a.ts', 'src/protest.d.ts')).toEqual([]);
  });

  it('reports nothing of the branch without a branch', () => {
    expect(audit({ branch: undefined })).toEqual([]);
  });
});

describe('auditGates: disabled-test', () => {
  const added = (...lines: { file: string; line: number; text: string }[]): AuditFinding[] => kindOf('disabled-test', audit({ branch: { deleted: [], added: lines } }));

  it.each([
    ['  it.only("x", () => {', '.only'],
    ['describe.skip("y", () => {', '.skip'],
    ['xit("z", () => {', 'xit('],
    ['xdescribe("w", () => {', 'xdescribe('],
  ])('reports the added line %j of a test file, and names %s', (text, token) => {
    expect(added({ file: 'tests/a.test.ts', line: 12, text })).toEqual([{ kind: 'disabled-test', path: 'tests/a.test.ts', text: `line 12 adds "${token}"` }]);
  });

  it('names every one of them when a line has more than one', () => {
    expect(added({ file: 'src/a.spec.ts', line: 3, text: 'it.only.skip("x"); xit("y")' }).map(each => each.text)).toEqual(['line 3 adds ".skip", ".only", "xit("']);
  });

  it('does not report .skip or .only on a line of a file that is no test, nor a test line that has none of them', () => {
    expect(added({ file: 'src/a.ts', line: 1, text: 'program.skip()' }, { file: 'README.md', line: 2, text: 'use .only here' }, { file: 'tests/a.test.ts', line: 4, text: 'it("will skip the only case", () => {' })).toEqual([]);
  });

  it.each(['afterAll(() => process.exit(1));', 'compilerOptions.skipLibCheck = true;', 'const onlyOwner = owner.onlyOwnerCan();', 'reexit(x); xitem(y); xdescribes(z);'])('does not take %j for a test that is switched off: the name has to end, or to start, where the runner\'s does', text => {
    expect(added({ file: 'tests/a.test.ts', line: 1, text })).toEqual([]);
  });

  it('puts the lines of one file in the order of their line numbers, not of their text', () => {
    const found = added({ file: 'tests/a.test.ts', line: 12, text: 'it.only("b")' }, { file: 'tests/a.test.ts', line: 9, text: 'it.only("a")' });
    expect(found.map(each => each.text)).toEqual(['line 9 adds ".only"', 'line 12 adds ".only"']);
  });
});

describe('auditGates: order', () => {
  const input: Input = {
    quality: quality({ scopes: [scope('core', ['src/core/**'])], skip: ['gone/**'] }),
    riskPaths: ['src/hooks/**'],
    securityPaths: [],
    tracked: ['src/core/a.ts', 'src/zeta/b.ts', 'src/alpha/c.ts', 'src/hooks/guard.ts'],
    branch: {
      deleted: ['tests/z.test.ts', 'tests/a.test.ts'],
      added: [
        { file: 'tests/q.test.ts', line: 2, text: 'it.only("a")' },
        { file: 'tests/b.test.ts', line: 7, text: 'xit("a")' },
      ],
    },
  };

  it('puts the findings in the order of the kinds, then by path', () => {
    const found = auditGates(input);
    expect(found.map(each => `${each.kind} ${each.path}`)).toEqual([
      'unscoped src/alpha',
      'unscoped src/hooks',
      'unscoped src/zeta',
      'dead-glob gone/**',
      'untested-control-file src/hooks/guard.ts',
      'deleted-test tests/a.test.ts',
      'deleted-test tests/z.test.ts',
      'disabled-test tests/b.test.ts',
      'disabled-test tests/q.test.ts',
    ]);
  });

  it('gives the same result for the tracked files, the deleted files and the added lines in another order', () => {
    const reversed: Input = { ...input, tracked: [...input.tracked].reverse(), branch: { deleted: [...input.branch!.deleted].reverse(), added: [...input.branch!.added].reverse() } };
    const rotated: Input = { ...input, tracked: [...input.tracked.slice(2), ...input.tracked.slice(0, 2)], riskPaths: [...input.riskPaths] };
    expect(auditGates(reversed)).toEqual(auditGates(input));
    expect(auditGates(rotated)).toEqual(auditGates(input));
  });

  it('does not change what it is given', () => {
    const copy = structuredClone(input);
    auditGates(input);
    expect(input).toEqual(copy);
  });
});
