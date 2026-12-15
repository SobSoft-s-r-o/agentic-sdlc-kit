import type { QualityConfig } from '../core/types.js';
import { pathMatcher } from './lessonSelect.js';

/** The kinds of finding, in the order a result is sorted by. */
export const AUDIT_KINDS = ['unscoped', 'dead-glob', 'untested-control-file', 'deleted-test', 'disabled-test'] as const;
export type AuditKind = (typeof AUDIT_KINDS)[number];

/**
 * One thing the audit found. `path` is a directory (`unscoped`), a glob (`dead-glob`) or a file; it comes from git or from the configuration. `text` is made of fixed words, numbers, the name of
 * a setting and the name of a rule only (never a line of a file), so that what a caller prints of it is the audit's own wording; `path` is what a caller has to make one line of.
 */
export type AuditFinding = { kind: AuditKind; path: string; text: string };

/** A line a branch added to a file: the path of the file, the number of the line in it and its text. */
export type AddedLine = { file: string; line: number; text: string };

export interface AuditInput {
  quality: QualityConfig | undefined;
  /** The globs of `merge.risk_paths` and `merge.security_paths`. */
  riskPaths: readonly string[];
  securityPaths: readonly string[];
  /** Every tracked file, relative to the root of the repository. */
  tracked: readonly string[];
  /** What a task branch did since its merge base: the files it deleted and the lines it added to the files it changed. Without it, the branch kinds are not looked at. */
  branch?: { deleted: readonly string[]; added: readonly AddedLine[] };
}

/** The extensions of the files the audit counts as code. */
const CODE_EXTENSIONS: ReadonlySet<string> = new Set(['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'py', 'go', 'rb', 'java', 'kt', 'cs', 'rs', 'php', 'swift']);
const MARKDOWN_EXTENSIONS: ReadonlySet<string> = new Set(['md', 'markdown']);

/**
 * What an added line says when it switches a test off, with the text a finding names it by. `.skip` and `.only` end where a name ends, and `xit(` and `xdescribe(` start where one does, so that
 * `.skipLibCheck`, `.onlyOwner` and `process.exit(1)` are none of them: a call of the test runner is what is looked for.
 */
const DISABLING: readonly { name: string; pattern: RegExp }[] = [
  { name: '.skip', pattern: /\.skip(?![\w$])/ },
  { name: '.only', pattern: /\.only(?![\w$])/ },
  { name: 'xit(', pattern: /(?<![\w$])xit\(/ },
  { name: 'xdescribe(', pattern: /(?<![\w$])xdescribe\(/ },
];

const compareText = (x: string, y: string): number => (x < y ? -1 : x > y ? 1 : 0);

const baseName = (path: string): string => path.slice(path.lastIndexOf('/') + 1);
/** The text after the last dot of the name, in lower case; none for a name without a dot or one that only starts with it. */
const extensionOf = (path: string): string => {
  const name = baseName(path);
  const dot = name.lastIndexOf('.');
  return dot < 1 ? '' : name.slice(dot + 1).toLowerCase();
};

/** A test file by its name (`.test.`, `.spec.`, `_test.` in it, or `test_` at its start) or by where it is (any directory called `tests` or `__tests__`). */
export function isTestFile(path: string): boolean {
  const segments = path.split('/');
  const name = segments[segments.length - 1] ?? '';
  return name.includes('.test.') || name.includes('.spec.') || name.includes('_test.') || name.startsWith('test_') || segments.slice(0, -1).some(segment => segment === 'tests' || segment === '__tests__');
}

/** The first two segments of the directory a file is in: `src/a/b/c.ts` is in `src/a`, `src/x.ts` in `src`, `package.json` in `.`. */
function directoryOf(path: string): string {
  const segments = path.split('/').slice(0, -1).slice(0, 2);
  return segments.length === 0 ? '.' : segments.join('/');
}

/** The names that a test file is the test of: `a.test.ts`, `a.spec.ts` and `a_test.go` are tests of `a`, and `test_a.py` is one of `a`. */
function testedNames(name: string): string[] {
  const names: string[] = [];
  for (const marker of ['.test.', '.spec.', '_test.']) {
    for (let at = name.indexOf(marker); at >= 0; at = name.indexOf(marker, at + 1)) {
      if (at > 0 && at + marker.length < name.length) names.push(name.slice(0, at));
    }
  }
  if (name.startsWith('test_')) {
    const rest = name.slice('test_'.length);
    for (let at = rest.indexOf('.'); at >= 0; at = rest.indexOf('.', at + 1)) {
      if (at > 0 && at + 1 < rest.length) names.push(rest.slice(0, at));
    }
  }
  return names;
}

/** The part of the name before the last dot: the name a test file of it carries. */
const stemOf = (path: string): string => {
  const name = baseName(path);
  const dot = name.lastIndexOf('.');
  return dot < 1 ? name : name.slice(0, dot);
};

interface Ordered extends AuditFinding {
  /** What orders findings of one kind and path: the line number of a disabled test; 0 for the rest. */
  order: number;
}

/**
 * What the configuration of the gate leaves unchecked or unexplained, and what a task branch did to the tests. Pure and the same for the same files in any order; the findings are sorted by kind (the
 * order of `AUDIT_KINDS`), then by path. It reads nothing and changes nothing, and it has no authority: it is a list to look at.
 *
 * `unscoped`: with at least one scope configured, a directory (two segments) of tracked files that no scope, `skip` or `full_when` glob matches, Markdown files and `docs/` left out; they run the full gate.
 * `dead-glob`: a glob of a scope, of `full_when`, of `skip`, of the risk paths or of the security paths that matches no tracked file (one the kit cannot read matches nothing). `untested-control-file`: a code
 * file under a risk or a security path that is no test and has no test of its name anywhere among the tracked files. `deleted-test` and `disabled-test`: from `branch` only.
 */
export function auditGates(input: AuditInput): AuditFinding[] {
  const tracked = [...new Set(input.tracked)];
  const found: Ordered[] = [];
  const add = (kind: AuditKind, path: string, text: string, order = 0): void => void found.push({ kind, path, text, order });
  const { quality } = input;

  const scopes = quality?.scopes ?? [];
  if (quality !== undefined && scopes.length > 0) {
    const named = pathMatcher([...scopes.flatMap(scope => scope.paths), ...quality.skip, ...quality.fullWhen]);
    const perDirectory = new Map<string, number>();
    for (const file of tracked) {
      if (MARKDOWN_EXTENSIONS.has(extensionOf(file)) || file.startsWith('docs/') || named(file)) continue;
      const directory = directoryOf(file);
      perDirectory.set(directory, (perDirectory.get(directory) ?? 0) + 1);
    }
    for (const [directory, count] of perDirectory) {
      add('unscoped', directory, `${count} ${count === 1 ? 'file matches' : 'files match'} no scope, skip or full_when glob and ${count === 1 ? 'runs' : 'run'} the full gate`);
    }
  }

  const settings: { setting: string; globs: readonly string[] }[] = [
    ...scopes.map(scope => ({ setting: `quality.scopes[${scope.name}].paths`, globs: scope.paths })),
    { setting: 'quality.full_when', globs: quality?.fullWhen ?? [] },
    { setting: 'quality.skip', globs: quality?.skip ?? [] },
    { setting: 'merge.risk_paths', globs: input.riskPaths },
    { setting: 'merge.security_paths', globs: input.securityPaths },
  ];
  for (const { setting, globs } of settings) {
    for (const glob of globs) {
      const matches = pathMatcher([glob]);
      if (!tracked.some(file => matches(file))) add('dead-glob', glob, `${setting} matches no tracked file`);
    }
  }

  const risk = pathMatcher(input.riskPaths);
  const security = pathMatcher(input.securityPaths);
  const tested = new Set(tracked.flatMap(file => testedNames(baseName(file))));
  for (const file of tracked) {
    if (!CODE_EXTENSIONS.has(extensionOf(file)) || isTestFile(file) || tested.has(stemOf(file))) continue;
    const [underRisk, underSecurity] = [risk(file), security(file)];
    if (!underRisk && !underSecurity) continue;
    const where = underRisk && underSecurity ? 'a risk and a security path' : underRisk ? 'a risk path' : 'a security path';
    add('untested-control-file', file, `under ${where} and no tracked test file is named for it`);
  }

  if (input.branch !== undefined) {
    for (const file of input.branch.deleted) {
      if (isTestFile(file)) add('deleted-test', file, 'a test file was deleted on this branch');
    }
    for (const { file, line, text } of input.branch.added) {
      if (!isTestFile(file)) continue;
      const names = DISABLING.filter(({ pattern }) => pattern.test(text)).map(({ name }) => `"${name}"`);
      if (names.length > 0) add('disabled-test', file, `line ${line} adds ${names.join(', ')}`, line);
    }
  }

  const unique = new Map<string, Ordered>();
  for (const each of found) unique.set(JSON.stringify([each.kind, each.path, each.text]), each);
  return [...unique.values()]
    .sort((a, b) => AUDIT_KINDS.indexOf(a.kind) - AUDIT_KINDS.indexOf(b.kind) || compareText(a.path, b.path) || a.order - b.order || compareText(a.text, b.text))
    .map(({ kind, path, text }) => ({ kind, path, text }));
}
