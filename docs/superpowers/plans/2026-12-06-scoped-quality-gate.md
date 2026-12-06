# Scoped Quality Gate Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `sdlc gate run` runs only the checks of the files a change touched, for a task or a commit range, records the result on the task, and `sdlc review handoff` checks that record.

**Architecture:** Two pure modules in `src/core/` (glob matching, plan selection) take changed files and the config and return a plan. `src/commands/gate.ts` reads git, runs the plan's commands through an injected runner and records the result with a new state event. `src/commands/review.ts` reads that record at handoff. Templates switch to the command only where a `quality` block is configured.

**Tech Stack:** TypeScript (Node >= 20), commander, zod, yaml, vitest. Tests use `FakeTracker` (`tests/support/fakeTracker.ts`) and real git in throwaway repositories (`tests/support/gitRepo.ts`).

**Spec:** `docs/superpowers/specs/2026-12-06-scoped-quality-gate-design.md` (approved by the owner on 2026-12-06). Background: `docs/plans/38-index.md`.

## Decisions

These settle what the spec leaves open. Each is mine unless marked.

1. **Types live in `src/core/types.ts`**, as `TaskTypeDef` does; `src/config/schema.ts` transforms the YAML into them. `cfg.quality` is `undefined` when the block is absent, and that is the only test for "a `quality` block is configured".
2. **`gate run` tests the checkout it runs in.** For both `--task` and `--range`, the head commit must be the checkout's `HEAD` and tracked files must be clean; otherwise the commands would test a tree the record does not name. `gate plan` has neither requirement. (The spec says this only for `--task`.)
3. **A recording failure does not throw.** `gateRun` returns `recorded: false` with the reason, the summary is printed as usual, and the CLI sets exit code 1. This keeps one JSON document on stdout with `--json`.
4. **No tracker read before the checks.** `gate run --task` reads and writes the task once, after the commands ran, so an unreachable GitHub cannot stop the checks.
5. **Nothing configured is an error.** With no `quality` block and an empty `quality_gate`, `gate plan` and `gate run` fail with `no quality gate is configured: add quality_gate or quality to sdlc.config.yaml`.
6. **`always` commands get every checked file.** In an `always` command `{changed}` is every changed file that is not skipped and exists at head.
7. **The observe gap is written by the CLI with `harness: 'cli'`**, in the same state write as the handoff.
8. **`PrInfo.headSha` is required**; `FakePr` makes it optional and defaults to forty zeros, so existing tests need no edit.
9. **The README lists `gate plan` and `gate run` in Task 4**, because `tests/docs/readme.test.ts` fails as soon as a command is registered that the README does not list.
10. **`gate plan` also takes `--files <path...>`.** This adds to the spec. The spec wants `gate plan` used at planning, to see which checks a plan's files bring, but at planning there is no commit to diff. With `--files` the listed paths are the changed files, all taken as existing; there is no base or head, and `{base}` and `{head}` stay as written. `gate run` does not take it.
11. **Goldens:** rewritten with `UPDATE_GOLDEN=1 npx vitest run tests/render`. The existing golden directories come from configs without `quality` and must show no diff. A new directory `tests/golden/instructions/quality` covers the new text.

## Global Constraints

- Runtime dependencies stay `commander`, `yaml`, `zod`. Node 20 is supported: no `path.matchesGlob`.
- A config without `quality` parses to the same `Config` as before plus `quality: undefined`, renders byte for byte the same files, and gets no handoff check.
- Do not edit this repository's `sdlc.config.yaml` or its managed files (`CLAUDE.md`, `AGENTS.md`, `.claude/skills/**`, `.agents/**`, `.sdlc/**`).
- `gate run` is never added to `QUEUEABLE_COMMANDS` (`src/outbox/outbox.ts`) and never gets a `queueArgv`.
- The state machine stays pure: no git, no process, no clock other than the `now` argument.
- A new worktree needs `npm ci` first. Quality gate before handoff: `npm run typecheck`, `npm test`, `npm run build`.
- Every commit message names `(#38)`, has the line `Related to #38`, and ends with the committing agent's `Co-Authored-By` trailer.
- English everywhere.

## Review Focus

- A file name with a space, a quote or a non-ASCII letter in `{changed}`: the command receives it as one argument. Tested in Task 2 (`shellQuote`) and Task 4 (real git).
- A file renamed from one scope into another: both scopes run. Tested in Task 2 and Task 4.
- `gate run --task` started in the main checkout or in another task's worktree: refused before any command runs. Tested in Task 4.
- No merge base (no `origin/<default>` ref, or a shallow clone): one error that names `git fetch origin`, nothing runs. Tested in Task 4.
- A second run on the same commit after a failed one: the record is replaced, and the handoff then passes. Tested in Task 3 and Task 5.

---

### Task 1: Glob matcher and the `quality` config block

**Files:**
- Create: `src/core/glob.ts`, `tests/core/glob.test.ts`
- Modify: `src/core/types.ts`, `src/config/schema.ts`
- Test: `tests/config/schema.test.ts`

**Interfaces:**
- Produces, in `src/core/glob.ts`:
  - `class GlobError extends Error`
  - `compileGlob(pattern: string): (path: string) => boolean`. Throws `GlobError` for an empty pattern, a leading `!` or `/`, a backslash, or any of `{ } [ ]`. `**` matches any number of path segments, including none; `*` any characters except `/`; `?` one character except `/`. Case-sensitive. A leading dot needs no special pattern.
  - `matchesAny(patterns: readonly string[], path: string): boolean`
- Produces, in `src/core/types.ts`:

```ts
export type GateLevel = 'unit' | 'integration' | 'e2e';
export type GateName = 'task' | 'release';
export interface QualityScope { name: string; paths: string[]; unit: string[]; integration: string[]; e2e: string[] }
export interface QualityConfig {
  always: string[];
  fullWhen: string[];
  skip: string[];
  scopes: QualityScope[];
  gates: Record<GateName, GateLevel[]>;
}
```

- Produces, in `src/config/schema.ts`: `GATE_LEVELS = ['unit', 'integration', 'e2e'] as const`; `Config.quality: QualityConfig | undefined`. YAML keys: `always`, `full_when`, `skip`, `scopes[].name|paths|unit|integration|e2e`, `gates.task`, `gates.release`. Every list defaults to empty; `gates.task` and `gates.release` default to all three levels; `scopes[].paths` needs at least one entry; `name` matches `SLUG`.

- [ ] **Step 1: Write the failing glob tests**

```ts
it.each([
  ['src/**', 'src/a.ts', true],
  ['src/**', 'src/a/b.ts', true],
  ['src/**', 'srcx/a.ts', false],
  ['**/*.md', 'README.md', true],
  ['**/*.md', 'docs/guide/a.md', true],
  ['tsconfig*.json', 'tsconfig.test.json', true],
  ['tsconfig*.json', 'sub/tsconfig.json', false],
  ['src/?.ts', 'src/a.ts', true],
  ['src/?.ts', 'src/ab.ts', false],
  ['src/**/x.ts', 'src/x.ts', true],
  ['.github/**', '.github/workflows/ci.yml', true],
  ['src/A.ts', 'src/a.ts', false],
])('%s against %s is %s', (pattern, path, expected) => {
  expect(compileGlob(pattern)(path)).toBe(expected);
});

it.each(['', '!src/**', '/src/**', 'src/{a,b}.ts', 'src/[ab].ts', 'src\\a.ts'])('rejects %j', pattern => {
  expect(() => compileGlob(pattern)).toThrow(GlobError);
});
```

- [ ] **Step 2: Run them and see them fail**

Run: `npx vitest run tests/core/glob.test.ts`
Expected: FAIL, `src/core/glob.ts` does not exist.

- [ ] **Step 3: Implement `src/core/glob.ts`**

Translate the pattern to one anchored `RegExp`, escaping every regex metacharacter of the literal parts. `**/` becomes `(?:.*/)?`, a trailing `/**` becomes `/.+` (so `src/**` does not match `src` itself), a lone `**` becomes `.*`. A `**` that is not a whole path segment (`a**b`) is a `GlobError`.

- [ ] **Step 4: Run the glob tests and see them pass**

Run: `npx vitest run tests/core/glob.test.ts`
Expected: PASS.

- [ ] **Step 5: Write the failing schema tests** in `tests/config/schema.test.ts`, with the file's `withSections` helper. Its `HEADER` has no `quality_gate`, so the block below sets one; `VALID` is `withSections('')`:

```ts
const QUALITY = `
quality_gate: [npm test]
quality:
  always: [npm run typecheck]
  full_when: [package.json]
  skip: ["docs/**"]
  scopes:
    - name: core
      paths: ["src/core/**"]
      unit: [npx vitest run tests/core]
`;

it('reads a quality block and fills the defaults', () => {
  const cfg = loadConfigFromString(withSections(QUALITY));
  expect(cfg.quality).toEqual({
    always: ['npm run typecheck'],
    fullWhen: ['package.json'],
    skip: ['docs/**'],
    scopes: [{ name: 'core', paths: ['src/core/**'], unit: ['npx vitest run tests/core'], integration: [], e2e: [] }],
    gates: { task: ['unit', 'integration', 'e2e'], release: ['unit', 'integration', 'e2e'] },
  });
});
it('has no quality without the block', () => {
  expect(loadConfigFromString(withSections('')).quality).toBeUndefined();
});
it('accepts an empty block, also without a quality_gate', () => {
  expect(loadConfigFromString(withSections('\nquality: {}\n')).quality?.scopes).toEqual([]);
});
```

and one test per error, each asserting the issue path and a fragment of the message:
  - two scopes named `core`: path `quality.scopes[1].name`, `duplicate scope name "core"`;
  - `paths: ["src/{a,b}/**"]`: path `quality.scopes[0].paths[0]`, `unsupported glob`;
  - a bad glob in `skip` and in `full_when`: paths `quality.skip[0]`, `quality.full_when[0]`;
  - scopes present and no `quality_gate` (or `quality_gate: []`): path `quality.scopes`, `needs a non-empty quality_gate to fall back to`;
  - `gates: { task: [smoke] }`: path `quality.gates.task[0]`;
  - an unknown key `quality.levels`: a strict-object error.

- [ ] **Step 6: Run them and see them fail**

Run: `npx vitest run tests/config/schema.test.ts`
Expected: FAIL, unrecognized key `quality`.

- [ ] **Step 7: Add the types and the schema**

`QualitySchema` is a `z.strictObject(...).optional()` on `RawConfigSchema`; the glob and name checks go in the existing `superRefine`, calling `compileGlob` and reporting a `GlobError`'s message as `unsupported glob "<pattern>": <reason>`. The transform maps `full_when` to `fullWhen`.

- [ ] **Step 8: Run the whole config and core suites**

Run: `npx vitest run tests/config tests/core`
Expected: PASS, including every test that existed before.

- [ ] **Step 9: Commit**

```bash
git add src/core/glob.ts src/core/types.ts src/config/schema.ts tests/core/glob.test.ts tests/config/schema.test.ts
git commit -m "feat: quality block in the config, with a glob matcher (#38)"
```

---

### Task 2: Plan selection

**Files:**
- Create: `src/core/gate.ts`, `tests/core/gate.test.ts`

**Interfaces:**
- Consumes: `compileGlob`, `QualityConfig`, `GateLevel`, `GateName` from Task 1.
- Produces, in `src/core/gate.ts`:

```ts
export type GateMode = 'scoped' | 'full' | 'skipped';
export interface GateCommand { command: string; origin: 'always' | 'full' | GateLevel; scope?: string }
export interface GatePlan {
  gate: GateName;
  mode: GateMode;
  /** One sentence: why this mode. */
  reason: string;
  /** Scopes with changed files, in config order; empty unless `scoped`. */
  scopes: { name: string; files: string[] }[];
  /** Levels of the gate with a command configured in a changed scope, also when that line ran under another entry; empty unless `scoped`. */
  levels: GateLevel[];
  commands: GateCommand[];
  /** Changed files dropped by `skip`. */
  skipped: string[];
}
export interface GateInput {
  quality: QualityConfig | undefined;
  /** `cfg.qualityGate`. */
  fullGate: readonly string[];
  gate: GateName;
  /** Repository-relative, forward slashes, as `git diff --name-only --no-renames` prints them. */
  changed: readonly string[];
  /** The changed files that exist at head. */
  existing: ReadonlySet<string>;
  base: string;
  head: string;
}
export function planGate(input: GateInput): GatePlan;
/** POSIX single-quote quoting: `a b's` becomes `'a b'\''s'`. */
export function shellQuote(text: string): string;
```

Rules, in this order (spec, section Selection):
1. `changed` empty: `skipped`, reason `no changed files`.
2. No `quality`: `full`, reason `no quality block: the full gate runs`, commands are `fullGate` with origin `full`.
3. Drop files matching `skip`. None left: `skipped`, reason `every changed file is skipped`.
4. A file left matches `full_when`: `full`, reason `<files> match full_when`. A file left matches no scope: `full`, reason `<files> are in no scope`. `<files>` lists at most five, then `and N more`. `full_when` is checked first.
5. Otherwise `scoped`: the `always` commands (origin `always`), then per scope with changed files, in config order, per level of `quality.gates[gate]` in the order `unit`, `integration`, `e2e`, its commands (origin the level, `scope` the name). Placeholders are replaced, then a command line already in the plan is dropped. Reason: `changes are in <scope names joined by ", ">`.
6. `{changed}`: the scope's changed files that are in `existing`, each through `shellQuote`, joined by a space; in an `always` command, all non-skipped changed files in `existing`. `{base}` and `{head}` are the commit ids. A command that contains `{changed}` and would get an empty list makes the plan `full`, reason `scope <name> changed only by deletions and its command needs {changed}` (for an `always` command: `only deletions and an always command needs {changed}`).

- [ ] **Step 1: Write the failing tests**

A fixture `QUALITY` with `always: ['tsc']`, `fullWhen: ['package.json']`, `skip: ['docs/**', '**/*.md']`, scopes `core` (`src/core/**`, `tests/core/**`; unit `vitest run tests/core`; e2e `e2e core`) and `hooks` (`src/hooks/**`; unit `vitest related {changed}`; integration `vitest run tests/core`), default gates. A helper `plan(changed, overrides?)` that fills `existing` with all of `changed`, `fullGate: ['npm test']`, `base: 'b'.repeat(40)`, `head: 'h'.repeat(40)`.

```ts
it('skips an empty change', () => {
  expect(plan([])).toMatchObject({ mode: 'skipped', reason: 'no changed files', commands: [] });
});
it('runs the full gate without a quality block', () => {
  expect(plan(['src/core/a.ts'], { quality: undefined })).toMatchObject({
    mode: 'full',
    commands: [{ command: 'npm test', origin: 'full' }],
  });
});
it('skips a change that is only skipped files', () => {
  expect(plan(['docs/a.md', 'README.md'])).toMatchObject({ mode: 'skipped', skipped: ['docs/a.md', 'README.md'] });
});
it('goes full for a full_when file, and says which', () => {
  expect(plan(['src/core/a.ts', 'package.json'])).toMatchObject({ mode: 'full', reason: 'package.json match full_when' });
});
it('goes full for a file in no scope, and says which', () => {
  expect(plan(['src/core/a.ts', 'scripts/x.mjs'])).toMatchObject({ mode: 'full', reason: 'scripts/x.mjs are in no scope' });
});
it('runs always, then the levels of the one scope', () => {
  const p = plan(['src/core/a.ts', 'docs/a.md']);
  expect(p.mode).toBe('scoped');
  expect(p.scopes).toEqual([{ name: 'core', files: ['src/core/a.ts'] }]);
  expect(p.levels).toEqual(['unit', 'e2e']);
  expect(p.commands.map(c => c.command)).toEqual(['tsc', 'vitest run tests/core', 'e2e core']);
});
it('runs two scopes in config order and a shared command once', () => {
  const p = plan(['src/hooks/h.ts', 'src/core/a.ts']);
  expect(p.commands.map(c => c.command)).toEqual([
    'tsc', 'vitest run tests/core', 'e2e core', "vitest related 'src/hooks/h.ts'",
  ]);
});
it('keeps to the levels of the gate', () => {
  const quality = { ...QUALITY, gates: { task: ['unit'], release: ['unit', 'integration', 'e2e'] } };
  expect(plan(['src/core/a.ts'], { quality }).commands.map(c => c.command)).toEqual(['tsc', 'vitest run tests/core']);
});
it('counts a rename in both scopes', () => {
  const p = plan(['src/core/a.ts', 'src/hooks/a.ts'], { existing: new Set(['src/hooks/a.ts']) });
  expect(p.scopes.map(s => s.name)).toEqual(['core', 'hooks']);
});
it('goes full when {changed} would be empty', () => {
  expect(plan(['src/hooks/gone.ts'], { existing: new Set() })).toMatchObject({
    mode: 'full',
    reason: 'scope hooks changed only by deletions and its command needs {changed}',
  });
});
it('quotes file names for the shell', () => {
  expect(shellQuote("a b's.ts")).toBe(`'a b'\\''s.ts'`);
  expect(plan(["src/hooks/a b's.ts"]).commands.find(c => c.origin === 'unit')?.command).toBe(`vitest related 'src/hooks/a b'\\''s.ts'`);
});
it('fills {base} and {head}', () => {
  const quality = { ...QUALITY, always: ['x {base} {head}'] };
  expect(plan(['src/core/a.ts'], { quality }).commands[0].command).toBe(`x ${'b'.repeat(40)} ${'h'.repeat(40)}`);
});
it('lists at most five files in a reason', () => {
  const files = Array.from({ length: 7 }, (_, i) => `other/${i}.ts`);
  expect(plan(files).reason).toBe('other/0.ts, other/1.ts, other/2.ts, other/3.ts, other/4.ts and 2 more are in no scope');
});
```

- [ ] **Step 2: Run them and see them fail**

Run: `npx vitest run tests/core/gate.test.ts`
Expected: FAIL, `src/core/gate.ts` does not exist.

- [ ] **Step 3: Implement `planGate` and `shellQuote`**

Compile each pattern list once per call. Replace placeholders with a function replacer, so a `$` in a file name is not read as a replacement pattern.

- [ ] **Step 4: Run them and see them pass**

Run: `npx vitest run tests/core/gate.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/core/gate.ts tests/core/gate.test.ts
git commit -m "feat: select the checks a change needs (#38)"
```

---

### Task 3: The gate record in the task state

**Files:**
- Modify: `src/core/types.ts`, `src/core/stateMachine.ts`, `src/core/stateComment.ts`, `src/core/gate.ts`
- Test: `tests/core/stateMachine.test.ts`, `tests/core/stateComment.test.ts`, `tests/core/gate.test.ts`

**Interfaces:**
- Consumes: `GateName`, `GateLevel`, `GateMode` from Tasks 1 and 2. `GateMode` moves to `src/core/types.ts` and `src/core/gate.ts` re-exports it.
- Produces, in `src/core/types.ts`:

```ts
export interface GateRecord {
  gate: GateName;
  /** Full commit id the checks ran on. */
  head: string;
  base: string;
  mode: GateMode;
  scopes: string[];
  levels: GateLevel[];
  passed: boolean;
  at: string;
}
// TaskState gains:        gates?: GateRecord[];
// TaskEvent gains:        | { kind: 'gate_recorded'; record: Omit<GateRecord, 'at'> }
// GapRule gains:          | 'gate-not-passed'
```

- Produces, in `src/core/stateMachine.ts`: `export const MAX_GATES = 10`. `gate_recorded` sets `at` to `now`, removes an entry with the same `gate` and the same `head` (compared without regard to case), appends the new one, keeps the last `MAX_GATES`, and updates `updatedAt`. It is added to `BLOCKED_WHILE_AWAITING_DEPLOYMENT`; the existing done-task rule already refuses it.
- Produces, in `src/core/stateComment.ts`: `parseStateComment` throws `StateCommentError('state comment has invalid "gates": ...')` when `gates` is present and is not an array of objects with string `gate`, `head`, `base`, `mode`, `at`, array `scopes` and `levels`, and boolean `passed`.
- Produces, in `src/core/gate.ts`: `findGate(state: TaskState, gate: GateName, head: string): GateRecord | undefined`, the entry for that gate and commit (case-insensitive), passed or not.

- [ ] **Step 1: Write the failing tests**

In `tests/core/stateMachine.test.ts`, with the file's helpers (`fresh`, `typeDef`, `ts`, `drive`, `featureInReview`), `const FEATURE = typeDef('feature')` and `REC = { gate: 'task', head: 'a'.repeat(40), base: 'b'.repeat(40), mode: 'scoped', scopes: ['core'], levels: ['unit'], passed: false } as const`:

```ts
it('records a gate run with the time', () => {
  const next = applyEvent(fresh('feature'), { kind: 'gate_recorded', record: REC }, FEATURE, ts(5));
  expect(next.gates).toEqual([{ ...REC, at: ts(5) }]);
  expect(next.updatedAt).toBe(ts(5));
});
it('replaces the record of the same gate and commit', () => {
  const passed = drive(FEATURE, fresh('feature'),
    [{ kind: 'gate_recorded', record: REC }, 5],
    [{ kind: 'gate_recorded', record: { ...REC, head: 'A'.repeat(40), passed: true } }, 6],
  );
  expect(passed.gates).toHaveLength(1);
  expect(passed.gates?.[0]).toMatchObject({ passed: true, at: ts(6) });
});
it('keeps a record per commit, the newest ten', () => {
  let s = fresh('feature');
  for (let i = 0; i < 12; i++) {
    s = applyEvent(s, { kind: 'gate_recorded', record: { ...REC, head: String(i).padStart(40, '0') } }, FEATURE, ts(i));
  }
  expect(s.gates).toHaveLength(MAX_GATES);
  expect(s.gates?.[0].head).toBe('2'.padStart(40, '0'));
});
it('refuses a gate record while awaiting deployment and when done', () => {
  const awaiting = drive(FEATURE, featureInReview(['web']), [{ kind: 'pr_merged', pr: 11, scope: 'final', mergeSha: 'c'.repeat(40) }, 20]);
  const done = drive(FEATURE, awaiting, [{ kind: 'targets_deployed', targets: ['web'], deploymentUrls: [] }, 30]);
  expect(awaiting.status).toBe('awaiting_deployment');
  expect(done.status).toBe('done');
  for (const state of [awaiting, done]) {
    expect(() => applyEvent(state, { kind: 'gate_recorded', record: REC }, FEATURE, ts(40))).toThrow(TransitionError);
  }
});
```

In `tests/core/stateComment.test.ts`: a state with a valid `gates` round-trips through `renderStateComment` and `parseStateComment`; `gates: 'x'` and `gates: [{ gate: 'task' }]` throw naming `"gates"`; a state without `gates` parses as before. In `tests/core/gate.test.ts`: `findGate` returns the entry for `('task', head in the other letter case)`, and `undefined` for another head or for `'release'`.

- [ ] **Step 2: Run them and see them fail**

Run: `npx vitest run tests/core`
Expected: FAIL on the new tests; TypeScript reports the unknown event kind.

- [ ] **Step 3: Implement the type, the event, the parser check and `findGate`**

- [ ] **Step 4: Run them and see them pass, with the type check**

Run: `npx vitest run tests/core && npm run typecheck`
Expected: PASS. `assertNever` in `applyEvent` proves the switch covers the new event.

- [ ] **Step 5: Commit**

```bash
git add src/core tests/core
git commit -m "feat: gate runs are recorded in the task state (#38)"
```

---

### Task 4: `sdlc gate plan` and `sdlc gate run`

**Files:**
- Create: `src/commands/gate.ts`, `src/commands/shell.ts`, `tests/commands/gate.test.ts`
- Modify: `src/commands/deploy.ts` (use `src/commands/shell.ts`), `src/cli.ts`, `README.md`, `docs/guide/cli-reference.md`
- Test: `tests/commands/gate.test.ts`, `tests/docs/readme.test.ts` (existing, must pass)

**Interfaces:**
- Consumes: `planGate`, `GatePlan`, `findGate` (Tasks 2, 3); `commit`, `runCommand`, `CommandContext`, `parseIssueNumber`, `parseChoice` (`src/commands/context.ts`); `GitRunner`, `createGitRunner` (`src/install/provision.ts`); `taskIssueOf` (`src/commands/githook.ts`).
- Produces, in `src/commands/shell.ts`: `runShellCommand(command: string): Promise<number>`, the body of today's `runShell` (stdin inherited, stdout to fd 2, 128 plus the signal number for a killed command), rejecting with the spawn error as it is. `runShell` in `deploy.ts` calls it and keeps its own message `verify command could not run: <reason>; no deployment recorded`.
- Produces, in `src/commands/gate.ts`:

```ts
export type GateRunner = (command: string) => Promise<number>;
export interface GateContext extends CommandContext { git: GitRunner; runGate: GateRunner }
export interface GateSelector { task?: number; range?: string; gate?: GateName }
/** `base` and `head` are empty strings for `gatePlan` with `files`. */
export interface GatePlanned { plan: GatePlan; base: string; head: string; issue?: number }
export interface GateRan extends GatePlanned {
  results: { command: string; exitCode: number; durationMs: number }[];
  passed: boolean;
  /** `--task` only: whether the record was written; `recordError` says why not. */
  recorded?: boolean;
  recordError?: string;
}
export function gatePlan(ctx: GateContext, input: GateSelector & { files?: string[] }): Promise<GatePlanned>;
export function gateRun(ctx: GateContext, input: GateSelector & { keepGoing?: boolean }): Promise<GateRan>;
export function describePlanned(result: GatePlanned): string;
export function describeRan(result: GateRan): string;
export function registerGateCommand(program: Command, makeContext: () => GateContext | Promise<GateContext>): void;
```

- `src/cli.ts`: `CliDeps.makeGateContext?`; the default takes `makeContext()`, adds `git: createGitRunner(<the current checkout's root>)` (the `root` of `gitRoots(process.cwd())`, not `mainRoot`) and `runGate: runShellCommand`; outside a git repository it throws `Not inside a git repository: run sdlc gate from the task's worktree`.

Behaviour:
- `run`: exactly one of `--task` and `--range`; otherwise `give --task <issue> or --range <base>..<head>`. `plan`: exactly one of `--task`, `--range` and `--files`; otherwise `give --task <issue>, --range <base>..<head> or --files <path...>`. `--gate` defaults to `task` with `--task` and `--files`, and to `release` with `--range`.
- `--files <path...>` (Decision 10): no git call; the paths, with a leading `./` removed, are `changed` and `existing`; `planGate` gets `base: '{base}'` and `head: '{head}'`, so those placeholders stay as written.
- `--task <issue>`: the branch (`git symbolic-ref --short HEAD`) must satisfy `taskIssueOf(branch) === issue`, else `branch <branch> is not the branch of #<issue>: run this in the task's worktree` (a detached HEAD reads as `a detached HEAD`). Head is `git rev-parse HEAD`. Base is `git merge-base HEAD origin/<default>`; a failure is `no merge base with origin/<default>: run git fetch origin (a shallow clone needs git fetch --unshallow)`.
- `--range <base>..<head>`: both sides resolved with `git rev-parse --verify <rev>^{commit}`; the diff base is their merge base, with the same error text naming the two revisions. A value without `..` is `--range needs <base>..<head>`.
- Changed files: `git diff --name-only --no-renames -z <merge-base> <head>`. Files existing at head: read once from `git ls-tree -r --name-only -z <head>`.
- Decision 5 for nothing configured.
- `gateRun` first: the resolved head must equal `git rev-parse HEAD`, else `the gate tests the checkout: check out <head, 12 characters> first`; `git status --porcelain --untracked-files=no` must be empty, else `uncommitted changes in tracked files: commit them first, the gate records the commit it tested`. Then each command through `ctx.runGate`, timed with `performance.now()`. It stops after the first non-zero exit unless `keepGoing`. `passed` is true when every command that ran exited 0 and none was left out; a `skipped` plan passes with no results.
- With `--task`, after the commands: `commit(ctx, issue, { kind: 'gate_recorded', record })`, where `scopes` are the plan's scope names. Success: `recorded: true`. Any rejection: `recorded: false`, `recordError` its message.
- `describeRan`, first line: `gate <gate>: <mode>[ (<scopes joined by ", ">)] on <head, 12 characters>: passed|FAILED`. Then the reason, one line per command with its exit code and seconds, and for `--task` either `recorded on #<issue>` or `NOT RECORDED on #<issue>: <recordError>; run it again when GitHub answers`. `describePlanned` prints the mode line without a verdict, the reason, the changed files by scope, the skipped files, and the commands.
- CLI action for `run`: `process.exitCode = 1` when `!passed` or `recorded === false`. No `queueArgv`.

- [ ] **Step 1: Write the failing tests** in `tests/commands/gate.test.ts`

A helper builds a repository with `createTestRepo()`: a commit on `main`, the ref `refs/remotes/origin/main` set to it with `git update-ref`, then a branch `task/7-x`. `ctx` has a `FakeTracker` with a tracked feature task #7 in `implementation`, the config `VALID + QUALITY` of Task 2's shape, `git: createGitRunner(repo.dir)` with the repository's isolated environment, and `runGate` a spy that returns exit codes from a queue (default 0). Tests:

  - `plans the scoped checks of a task branch`: commit `src/core/a.ts`; `gatePlan(ctx, { task: 7 })` has mode `scoped`, scope `core`, `base` the main commit, `head` the branch commit; `runGate` was not called.
  - `runs the commands in order and records a pass`: `gateRun` calls `runGate` with the plan's commands in order; the result has `passed: true, recorded: true`; the task's state has one `gates` entry with that `head`, `passed: true`, `scopes: ['core']`.
  - `stops at the first failure and records it`: second command exits 2; `runGate` called twice; `passed: false`; the record has `passed: false`.
  - `--keep-going runs them all`: three calls, still `passed: false`.
  - `a second run on the same commit replaces the record`: fail, then pass; one entry, `passed: true`.
  - `passes a file name with a space and a quote as one argument`: commit `src/hooks/a b's.ts`; the last command is `vitest related 'src/hooks/a b'\''s.ts'`.
  - `counts a rename in both scopes`: `git mv src/core/a.ts src/hooks/a.ts`; scopes `core` and `hooks`.
  - `refuses on another branch`: on `main`, `gateRun(ctx, { task: 7 })` rejects with `/is not the branch of #7/`; `runGate` not called.
  - `refuses a dirty checkout`: modify a tracked file without committing; rejects with `/uncommitted changes/`; `gatePlan` still resolves.
  - `says what to do without a merge base`: delete `refs/remotes/origin/main`; rejects with `/git fetch origin/`.
  - `a range records nothing and defaults to the release gate`: `gateRun(ctx, { range: 'origin/main..HEAD' })` has `plan.gate === 'release'`, `recorded` undefined, and the task has no `gates`.
  - `a range whose head is not HEAD is refused for run, not for plan`.
  - `prints the summary and fails when the record cannot be written`: `tracker.failNext('writeState')`; the result has `passed: true, recorded: false`; through the registered command (`buildProgram` with `makeGateContext`), stdout holds the summary with `NOT RECORDED on #7` and `process.exitCode` is 1.
  - `fails when nothing is configured`: config without `quality` and with `quality_gate: []`.
  - `plans from a list of files without git`: `gatePlan(ctx, { files: ['./src/core/a.ts', 'src/hooks/b.ts'] })` with a `git` that throws when called: scopes `core` and `hooks`, gate `task`, `base` and `head` empty.
  - `refuses two selectors`: `gatePlan(ctx, { task: 7, files: ['a'] })` rejects with `/give --task/`.
  - `skips a docs-only change and records the pass`: mode `skipped`, no `runGate` call, `passed: true`, a record with `mode: 'skipped'`.

- [ ] **Step 2: Run them and see them fail**

Run: `npx vitest run tests/commands/gate.test.ts`
Expected: FAIL, `src/commands/gate.ts` does not exist.

- [ ] **Step 3: Extract `runShellCommand`, implement `src/commands/gate.ts`, register it in `src/cli.ts`**

Options: `--task <issue>`, `--range <base>..<head>`, `--gate <name>`, `--json` on both; `--files <path...>` on `plan`; `--keep-going` on `run`. Descriptions: `gate` is `Run the checks a change needs`; `plan` is `Show which checks would run for a change, and why`; `run` is `Run them; for a task, record the result`.

- [ ] **Step 4: Add both commands to `README.md` and `docs/guide/cli-reference.md`**

In the README's command list and in the reference's section "Phases, evidence, review", with the options above, in the form the neighbouring rows use.

- [ ] **Step 5: Run the command, deploy and docs suites**

Run: `npx vitest run tests/commands tests/docs tests/cli.test.ts`
Expected: PASS, including the unchanged deploy tests and `lists every command that sdlc registers, and every subcommand`.

- [ ] **Step 6: Commit**

```bash
git add src/commands/gate.ts src/commands/shell.ts src/commands/deploy.ts src/cli.ts tests/commands/gate.test.ts README.md docs/guide/cli-reference.md
git commit -m "feat: sdlc gate plan and sdlc gate run (#38)"
```

---

### Task 5: The handoff checks the gate

**Files:**
- Modify: `src/tracker/types.ts`, `src/github/githubTracker.ts`, `tests/support/fakeTracker.ts`, `src/commands/review.ts`
- Test: `tests/github/githubTracker.test.ts`, `tests/commands/taskFlow.test.ts`

**Interfaces:**
- Consumes: `findGate` (Task 3); `persist`, `loadTask` (`src/commands/context.ts`); `applyEvent`.
- Produces: `PrInfo.headSha: string` (the PR's head commit; `headRefOid` added to `PR_FIELDS` and to `PrRow`). `FakePr.headSha?: string`, default `'0'.repeat(40)`.
- `reviewHandoff` keeps its signature. New behaviour only when `ctx.cfg.quality !== undefined`:
  - `record = findGate(state, 'task', pr.headSha)`. Passed: as today.
  - Otherwise the reason is `the gate failed on <head, 12 characters>` when a record exists, else `no gate run is recorded for <head, 12 characters>`, with ` (the last one ran on <that head, 12 characters>)` appended when the task has a `task` record for another commit.
  - `enforce`: throw `Error('PR #<n> of #<issue>: <reason>; run \`sdlc gate run --task <issue>\` in the task\'s worktree, push, and hand over again')`. Nothing is written.
  - `observe`: `ctx.err?.('warning: PR #<n>: <reason>; handed over without a passed gate (observe mode)')`, then one write that applies `{ kind: 'gap_recorded', gaps: [{ at: ctx.now(), rule: 'gate-not-passed', text: 'PR #<n>: <reason>', harness: 'cli', blocked: false }] }` and then the `review_handoff` event, through `persist`.

- [ ] **Step 1: Write the failing tests**

In `tests/github/githubTracker.test.ts`: `getPr` asks `gh` for `headRefOid` and returns it as `headSha`. In `tests/commands/taskFlow.test.ts`, a `describe('review handoff and the gate')` with a config that has `quality: { always: [], fullWhen: [], skip: [], scopes: [], gates: {...} }`, a task in `implementation` with an approved plan, and a PR whose `headSha` is `HEAD = 'c'.repeat(40)`:

  - `hands over with a passed gate for the PR head`: state has a passed `task` record for `HEAD`; status becomes `in_review`; no gap.
  - `enforce refuses without a record` and names the command: rejects with `/no gate run is recorded for cccccccccccc/` and `/sdlc gate run --task/`; the state is unchanged.
  - `enforce refuses a failed gate`: `/the gate failed on cccccccccccc/`.
  - `enforce refuses a record for an older commit and says which`: `/the last one ran on dddddddddddd/`.
  - `observe hands over, warns and records the gap`: status `in_review`; `err` holds one warning; `state.gaps` has one entry with `rule: 'gate-not-passed'`, `harness: 'cli'`, `blocked: false`; `tracker` saw exactly one `writeState`.
  - `a failed run followed by a passed one on the same commit hands over` (through `applyEvent` twice with `gate_recorded`).
  - `a partial PR is checked against its own head`.
  - `without a quality block nothing is checked`: the file's default config, no record, `enforce`: status `in_review`, no gap.

- [ ] **Step 2: Run them and see them fail**

Run: `npx vitest run tests/commands/taskFlow.test.ts tests/github/githubTracker.test.ts`
Expected: FAIL on the new tests.

- [ ] **Step 3: Implement**

- [ ] **Step 4: Run every suite and the type check**

Run: `npm run typecheck && npm test`
Expected: PASS. No existing test needed a `headSha`.

- [ ] **Step 5: Commit**

```bash
git add src/tracker/types.ts src/github/githubTracker.ts src/commands/review.ts tests/support/fakeTracker.ts tests/github/githubTracker.test.ts tests/commands/taskFlow.test.ts
git commit -m "feat: review handoff checks the gate of the PR head (#38)"
```

---

### Task 6: Instructions, skills and docs

**Files:**
- Modify: `src/render/instructions.ts`, `templates/instructions/block.md`, `templates/skills/sdlc-delivery/SKILL.md`, `templates/skills/sdlc-orientation/SKILL.md`, `templates/skills/sdlc-task-tracking/SKILL.md`, `docs/guide/configuration.md`, `docs/guide/task-lifecycle.md`, `INSTALL.md`, `CHANGELOG.md`
- Create: `tests/golden/instructions/quality/` (written by the test helper)
- Test: `tests/render/instructions.test.ts`

**Interfaces:**
- Produces: `RenderData.gateCommand: boolean`, true when `cfg.quality !== undefined`.

Texts (the `{{else}}` branches are today's text, unchanged):
- `block.md`, Review and pull requests, when `gateCommand`:
  `- Before handoff run \`sdlc gate run --task <issue>\` in the task's worktree and fix every failure. It runs only the checks of the files the branch changed and records the result for the commit it tested; \`sdlc gate plan --task <issue>\` shows what it would run. A file in no scope runs the full gate:` followed by the `qualityGate` list.
- `block.md`, the enforce line of the mode paragraph, when `gateCommand`: after the sentence that ends "`sdlc` refuses steps the rules do not allow" add `A review handoff needs a passed gate for the PR's head commit.`
- `sdlc-delivery`, section 1 step 1, when `gateCommand`: `Run \`sdlc gate run --task <issue>\` and fix every failure. Commit first: it refuses uncommitted changes, and the record names the commit. Run it again after every new commit, since the handoff looks for a passed gate on the PR's head commit.`
- `sdlc-orientation`, Commands, when `gateCommand`: `- Quality gate: \`sdlc gate run --task <issue>\` before every review handoff (scoped to the changed files). The full gate:` followed by the list.
- `sdlc-task-tracking`, at the end of section "2. Work a phase", when `gateCommand`: `When you write a plan, \`sdlc gate plan --files <path>...\` shows which checks the files it names bring; list them in the plan.`
- `docs/guide/configuration.md`: a section `### \`quality\`` after `quality_gate`, with the example of the spec, each key in one line, the glob syntax, the three modes, and the sentence that the block is what turns the handoff check on.
- `docs/guide/task-lifecycle.md`, step 4: one sentence on `sdlc gate run`.
- `INSTALL.md`, after the `quality_gate` question: two sentences on adding `quality` for scoped checks, with a link to the configuration page. The question order and headings stay, so `tests/docs/readme.test.ts` keeps passing.
- `CHANGELOG.md`, under `## [Unreleased]`: `### Added` with one entry for `quality`, `sdlc gate plan`, `sdlc gate run`, the gate record and the handoff check, saying that a config without `quality` behaves as before (#38).

- [ ] **Step 1: Write the failing tests** in `tests/render/instructions.test.ts`

```ts
const QUALITY = '\nquality:\n  scopes:\n    - name: core\n      paths: ["src/**"]\n      unit: [npm test]\n';

it('tells agents to run the gate command when quality is configured', () => {
  const text = blockText(full(QUALITY));
  expect(text).toMatch(/sdlc gate run --task <issue>/);
  expect(text).toMatch(/A file in no scope runs the full gate/);
  expect(text).not.toMatch(/Before handoff run the quality gate and fix every failure/);
});
it('keeps the list of commands without quality', () => {
  expect(blockText(full())).toMatch(/Before handoff run the quality gate and fix every failure/);
  expect(blockText(full())).not.toMatch(/sdlc gate/);
});
it('sets gateCommand from the quality block', () => {
  expect(renderData(full(QUALITY)).gateCommand).toBe(true);
  expect(renderData(full()).gateCommand).toBe(false);
});
it.each(HARNESSES)('%s: with a quality block (golden)', harness => {
  expectGolden(`instructions/quality/${harness}`, changesFor(full(QUALITY), harness));
});
```

- [ ] **Step 2: Run them and see them fail**

Run: `npx vitest run tests/render/instructions.test.ts`
Expected: FAIL: `gateCommand` is undefined and the golden directory does not exist.

- [ ] **Step 3: Add `gateCommand`, edit the four templates**

- [ ] **Step 4: Write the new goldens and check the old ones did not move**

Run: `UPDATE_GOLDEN=1 npx vitest run tests/render && git status --short tests/golden`
Expected: only new files under `tests/golden/instructions/quality/`. Any modified file elsewhere under `tests/golden/` means a template changed text for configs without `quality`: fix the template, not the golden.

- [ ] **Step 5: Write the docs and the changelog entry**

- [ ] **Step 6: Run the whole gate**

Run: `npm run typecheck && npm test && npm run build`
Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add src/render/instructions.ts templates tests/render tests/golden docs/guide INSTALL.md CHANGELOG.md
git commit -m "docs: instructions, skills and guides for the scoped gate (#38)"
```

---

## Corrections made during execution

The plan above is as approved, apart from the Task 2 test text fixed in commit 9650197. These points were decided while carrying it out; the design document has them in place.

- Task 1: a glob with an empty segment (`docs/`, `a//b`) is a `GlobError`.
- Task 2: every changed scope needs a command of its own at the gate, else the plan is `full`; `levels` are the gate's levels with a command configured in a changed scope.
- Task 3: record fixtures are typed `Omit<GateRecord, 'at'>`; the brief's `as const` does not compile.
- Task 4, Decision 5 widened: a `full` plan with no command is "nothing configured".
- Task 4, after the security review: a name that starts with `-` is passed as `./<name>`; `{changed}` inside quotes and a whitespace-only command are config errors; `git diff` gets `--ignore-submodules=none` and a trailing `--`; `gate run` also refuses untracked files that are not ignored, and fails a run whose checks changed the checkout; a file name that is not valid UTF-8 is an error; file names in the text summary are escaped; the task branch is read as a full ref.
- Task 4, the record: `recorded` is true when the state comment was written and only the board sync failed; "run it again when GitHub answers" is printed only for a transport error.
- Task 5: "(the last one ran on <head>)" names the newest task record, and only when it is for another commit than the PR head.
- Task 6: the docs warn against `-- {changed}` instead of recommending it.
- Final review: any `quality` block with an empty `quality_gate` is a config error, and the refusal reads `no quality gate is configured: add quality_gate to sdlc.config.yaml` (Decision 5 changed); `matchesAny` had no caller and was removed; the handoff validates the transition before the gate check and its refusal names push or pull; a command that cannot start is an error; globs are compiled with the `s` and `u` flags; the summary's first line also shows the base. The glob matcher's cost on very long paths is left for a follow-up before CI runs the gate on contributors' branches.
