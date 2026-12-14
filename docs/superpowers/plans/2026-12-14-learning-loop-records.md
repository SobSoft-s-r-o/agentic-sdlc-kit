# Learning Loop records (#59) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Reviews, findings, fix rounds, rulings and the causes of regressions are recorded in a local file and counted by `sdlc metrics`, behind a contributor switch.

**Architecture:** The record shapes of `src/core/ledger.ts` (built and reviewed under the plan of revision 1) are stored as one append-only JSONL file in the main checkout's `.sdlc/cache/`, shared by all worktrees of the clone. New commands write and read that file and call no tracker. The ledger has no authority: no gate reads it.

**Tech Stack:** TypeScript, Node 22, commander, vitest. No new dependency.

**Spec:** `docs/superpowers/specs/2026-12-14-learning-loop-program.md` (revision 3, section 3.2), with the owner's remark of 2026-12-14: concurrent writes from several worktrees and subagents, an interrupted write and a repeated recording of the same event must be tested.

This plan replaces Tasks 2 to 14 of `2026-12-14-learning-loop-phase-1.md`. Task 1 of that plan is done (commits `687587e`, `2233f6d`, `7be89a5`).

## Global Constraints

- The commands exist only when the environment variable `SDLC_EXPERIENCE` is `1`. Without it the CLI's command list, help text and behaviour are the same as before, and no file is written.
- No command of this plan calls the tracker or the network. Each works with GitHub unreachable and without `gh`.
- The store path is `cachePath(repoRoot, 'ledger.jsonl')` (`src/hooks/localLog.ts`), where `repoRoot` is the main checkout. The file is never rewritten, truncated or reordered: only appended to.
- A batch (a review and its findings) is written with one write call on a file opened for append.
- Reading never throws on a bad line: it is skipped and reported with its line number.
- Stored text is untrusted. It goes through the limits and `oneLine` of `src/core/ledger.ts` and is only ever printed, never executed or interpolated into a command.
- Do not change `src/hooks/**`, `src/commands/review.ts`, `src/commands/task.ts`, `src/config/**`, `src/core/mergeGates.ts`, `src/core/stateMachine.ts` or anything under `templates/`. If the work needs one of them, stop and report.
- Commit messages: `feat: <what> (#59)` or `test: <what> (#59)`.
- Before the report: `npm run typecheck`, `npm test`, `npm run build`, all green.

## Review Focus

- Two processes that append at the same moment: no line is lost and no line holds parts of two records.
- A process killed in the middle of a write leaves a torn last line: the next append must not join onto it, and the reader must skip it and say so.
- The same review recorded again after a timeout, by a retry or by a second subagent: counted once everywhere, with its findings once.
- A ledger file that is unreadable, a directory, or huge: the commands say what is wrong and exit without a stack trace; metrics of other commands are unaffected.
- A findings file with hostile content (control characters, very long titles, paths with `..`): refused or cut by the rules of `src/core/ledger.ts`, never written raw.

---

### Task 1: Store, repeats and concurrency

**Files:**
- Modify: `src/core/ledger.ts`
- Create: `src/experience/ledgerStore.ts`
- Test: `tests/core/ledger.test.ts`, `tests/experience/ledgerStore.test.ts`

**Interfaces:**
- Consumes: `LedgerRecord`, `ReviewRecord`, `FindingRecord`, `readRecord`, `mergeRecords`, `buildReview`, `LedgerError` from `src/core/ledger.ts`; `cachePath` from `src/hooks/localLog.ts`.
- Produces, in `src/core/ledger.ts`:
  - `buildReview(input)` takes an optional `source: 'live' | 'backfill'` (default `'live'`) and sets it on the review and its findings.
  - Three builders beside `buildReview`, each with the same optional `source`, each returning a record that `readRecord` accepts and throwing `LedgerError` otherwise:
    `buildResolution(input: { issue: number; at: string; finding: string; status: 'fixed' | 'rejected' | 'accepted'; by?: string }): ResolutionRecord`,
    `buildRuling(input: { issue: number; at: string; text: string; costIfWrong: 'low' | 'medium' | 'high'; decidedBy: 'agent' | 'owner'; step?: string }): RulingRecord`,
    `buildOrigin(input: { issue: number; at: string; causedBy: number | 'unknown' | 'none'; reason?: string }): OriginRecord`.
  - `eventKey(record: LedgerRecord, findings?: readonly FindingRecord[]): string`: a digest of the record's content without `id` and `at`. For a review it also covers its findings (severity, title, paths, category), sorted by title, and it does not cover the ids of those findings.
  - `dropRepeats(records: readonly LedgerRecord[]): { records: LedgerRecord[]; repeats: number }`: for records with the same `eventKey` keeps the earliest (by `at`, then `id`). A dropped review takes its findings with it. A resolution that points at a dropped finding is kept and re-pointed to the kept finding with the same content.
  - `OriginRecord` gains an optional `reason?: string` (one line, at most `LIMITS.reason`), read and validated like the other text fields.
- Produces, in `src/experience/ledgerStore.ts`:
  - `export const LEDGER_FILE = 'ledger.jsonl'`
  - `readLedger(root: string): Promise<{ records: LedgerRecord[]; skipped: { line: number; problem: string }[]; repeats: number }>`: missing file gives empty lists; every line goes through `readRecord`; the result goes through `mergeRecords` and `dropRepeats`.
  - `appendRecords(root: string, records: readonly LedgerRecord[]): Promise<{ written: LedgerRecord[]; repeated: LedgerRecord[] }>`: creates the directory; when the event of a record is already in the ledger, that record (and for a review its findings) is not written and is returned in `repeated`; the rest is serialised as one string of `JSON.stringify(record) + '\n'` lines and written with one write call on a handle opened with flag `a`; when the file exists and does not end with a line feed, the string starts with a line feed.

- [ ] **Step 1: Write the failing tests for `eventKey` and `dropRepeats`** in `tests/core/ledger.test.ts`

```ts
const f1 = { severity: 'important', title: 'Lost update when two writers flush', paths: ['src/a.ts'], category: 'concurrency' } as const;
const f2 = { severity: 'important', title: 'Empty input is not refused', paths: ['src/a.ts'], category: 'boundary' } as const;

it('gives the same key to one review recorded at two times, and another key when a finding differs', () => {
  const a = buildReview({ issue: 7, at: '2026-12-14T10:00:00.000Z', head: 'a'.repeat(40), kind: 'task', verdict: 'changes', step: 's1', findings: [f1] });
  const b = buildReview({ issue: 7, at: '2026-12-14T10:05:00.000Z', head: 'a'.repeat(40), kind: 'task', verdict: 'changes', step: 's1', findings: [f1] });
  const c = buildReview({ issue: 7, at: '2026-12-14T10:05:00.000Z', head: 'a'.repeat(40), kind: 'task', verdict: 'changes', step: 's1', findings: [f2] });
  expect(a.review.id).not.toBe(b.review.id);
  expect(eventKey(a.review, a.findings)).toBe(eventKey(b.review, b.findings));
  expect(eventKey(a.review, a.findings)).not.toBe(eventKey(c.review, c.findings));
});

it('drops the later copy of a review with its findings and keeps a resolution', () => {
  const resolution = buildResolution({ issue: 7, at: '2026-12-14T11:00:00.000Z', finding: b.findings[0].id, status: 'fixed' });
  const { records, repeats } = dropRepeats([a.review, ...a.findings, b.review, ...b.findings, resolution]);
  expect(repeats).toBe(1); // `a` and `b` are the two reviews of the test above
  expect(records.filter(r => r.type === 'review')).toHaveLength(1);
  expect(records.filter(r => r.type === 'finding')).toHaveLength(a.findings.length);
  expect(records.find(r => r.type === 'resolution')).toMatchObject({ finding: a.findings[0].id });
});
```

Also: a ruling and an origin recorded twice collapse to one; two reviews of different head commits do not; a review with `source: 'backfill'` and the same content as a live one is a different event; an origin with `reason` round-trips through `readRecord`, and a `reason` longer than `LIMITS.reason` or with a control character is refused like other text.

- [ ] **Step 2: Run them and see them fail**

Run: `npx vitest run tests/core/ledger.test.ts`
Expected: FAIL, `eventKey` and `dropRepeats` are not exported.

- [ ] **Step 3: Implement `eventKey`, `dropRepeats`, the three builders, the `source` input and `reason` on origins in `src/core/ledger.ts`**

- [ ] **Step 4: Write the failing tests of the store** in `tests/experience/ledgerStore.test.ts`, each in a fresh temporary directory:

  - append then read returns the records in time order; the file ends with a line feed;
  - 200 `appendRecords` calls started together with `Promise.all`, each with a different review and two findings: `readLedger` returns 200 reviews and 400 findings, `skipped` is empty, and every line of the file parses as JSON;
  - a file whose last line is `{"v":1,"id":"rev-` with no line feed: `appendRecords` succeeds, the file then holds that torn line alone on its line, `readLedger` returns the new record and one `skipped` entry with the right line number;
  - the same review appended twice: the second call writes nothing and returns it in `repeated`; the file has one copy;
  - two copies of one event written straight into the file with different `at`: `readLedger` returns one review and its findings once, `repeats` is 1;
  - a line of valid JSON that is no record, an empty line and a line of 2 MB: skipped and reported, the rest is read;
  - the ledger path is a directory: `readLedger` and `appendRecords` reject with a `LedgerError` whose message names the path.

- [ ] **Step 5: Run them and see them fail**

Run: `npx vitest run tests/experience/ledgerStore.test.ts`
Expected: FAIL, the module does not exist.

- [ ] **Step 6: Implement `src/experience/ledgerStore.ts`**

- [ ] **Step 7: Run the three checks**

Run: `npm run typecheck && npm test && npm run build`
Expected: all pass.

- [ ] **Step 8: Commit**

```bash
git add src/core/ledger.ts src/experience/ledgerStore.ts tests/core/ledger.test.ts tests/experience/ledgerStore.test.ts
git commit -m "feat: local ledger store, repeats counted once (#59)"
```

---

### Task 2: Commands, metrics, the switch

**Files:**
- Create: `src/experience/switch.ts`, `src/experience/metrics.ts`, `src/commands/experience.ts`
- Modify: `src/cli.ts`
- Test: `tests/experience/metrics.test.ts`, `tests/commands/experience.test.ts`, `tests/experience/ledgerStore.concurrent.test.ts`, `tests/cli.test.ts`

**Interfaces:**
- Consumes: everything Task 1 produces.
- Produces:
  - `src/experience/switch.ts`: `export const EXPERIENCE_ENV = 'SDLC_EXPERIENCE'` and `experienceOn(env: NodeJS.ProcessEnv = process.env): boolean`, true only for the value `1`.
  - `src/experience/metrics.ts`: `computeMetrics(records: readonly LedgerRecord[]): Metrics`, pure. `Metrics` has `tasks: TaskMetrics[]` (sorted by issue) and `total: TaskMetrics`; `TaskMetrics` has, each split into `live` and `backfill`: `findings` by severity and by category, `openFindings`, `fixRounds` (per step: the number of reviews with verdict `changes`), `rulings`, and `origins` (the issues this task is named as the cause of, with their `reason`). `Metrics.repeatedCategories` lists each category found in two or more issues, with the issues.
  - `src/commands/experience.ts`: `registerExperienceCommands(program: Command, context: { repoRoot: () => string | undefined; now: () => string; out: (text: string) => void; cwd: string }): void`. It adds subcommands to the existing `review` and `task` commands by finding them on `program`, and the new top-level commands `ruling` and `metrics`.
- Commands (each takes `--json`):
  - `sdlc review record <issue> --kind <task|final|external> --verdict <pass|changes> [--step <label>] [--findings <file>] [--reviewer <name>] [--model <name>] [--tokens <n>] [--pr <n>] [--head <sha>] [--backfill --at <iso>]`. The findings file is a JSON array of `{ severity, title, paths, category? }`. `--head` defaults to `git rev-parse HEAD` in the working directory; with `--backfill`, `--at` and `--head` must be given. Prints the review id and the finding ids, or `already recorded` with the ids of the kept records.
  - `sdlc review resolve <issue> <finding> --status <fixed|rejected|accepted> [--by <text>]`; an unknown finding id is refused.
  - `sdlc ruling add <issue> --text <text> --cost <low|medium|high> [--by <agent|owner>] [--step <label>]`.
  - `sdlc task origin <issue> --caused-by <issue|unknown|none> [--reason <text>]`.
  - `sdlc metrics [--issue <n>]`: one table per task and one total; live and imported numbers in separate columns; a line `skipped <n> unreadable line(s)` and `<n> repeat(s) counted once` when there are any.
- `src/cli.ts`: after the existing commands are registered, `if (experienceOn()) registerExperienceCommands(...)`. Nothing else in the file changes.

- [ ] **Step 1: Write the failing tests of `computeMetrics`** in `tests/experience/metrics.test.ts`

```ts
it('counts fix rounds per step from changes verdicts and keeps imported records apart', () => {
  const m = computeMetrics([...review(7, 's1', 'changes', [critical]), ...review(7, 's1', 'changes', [important], 'b'.repeat(40)), ...review(7, 's1', 'pass', [], 'c'.repeat(40)), ...review(8, 's1', 'changes', [important], 'd'.repeat(40), 'backfill')]);
  const task7 = m.tasks.find(t => t.issue === 7)!;
  expect(task7.live.fixRounds).toEqual({ s1: 2 });
  expect(task7.live.findings.bySeverity).toMatchObject({ critical: 1, important: 1 });
  expect(m.tasks.find(t => t.issue === 8)!.backfill.fixRounds).toEqual({ s1: 1 });
  expect(m.tasks.find(t => t.issue === 8)!.live.fixRounds).toEqual({});
});
```

Also: a finding with a `fixed` resolution is not open; a category in issues 7 and 8 is in `repeatedCategories`, one in issue 7 only is not; an origin with `causedBy: 7` shows under task 7 with its reason; no records gives empty tasks and a zero total.

- [ ] **Step 2: Run and see them fail**, then **implement `src/experience/metrics.ts` and `src/experience/switch.ts`**

Run: `npx vitest run tests/experience/metrics.test.ts`

- [ ] **Step 3: Write the failing command tests** in `tests/commands/experience.test.ts`, calling the registered commands in-process with a temporary `repoRoot`:

  - `review record` with a findings file writes a review and its findings; the printed ids are the stored ones; a second identical call prints `already recorded` and the file is unchanged;
  - a findings file that is not JSON, not an array, has more findings than `LIMITS.findings`, or a path with `..`: refused with a message that names the problem; nothing is written;
  - `--backfill` without `--at` or `--head` is refused; with them the records carry `source: 'backfill'`;
  - `review resolve` of an unknown finding is refused; of a known one writes a resolution; `metrics` then shows no open finding;
  - `ruling add` and `task origin --reason` write their records;
  - `metrics --json` equals `computeMetrics` of the stored records;
  - no `repoRoot`: every command fails with `the ledger needs a git repository`;
  - none of the commands touches a tracker: the test passes no tracker at all.

- [ ] **Step 4: Implement `src/commands/experience.ts` and the one registration in `src/cli.ts`**

- [ ] **Step 5: Write the test of the switch** in `tests/cli.test.ts`, following how that file runs the built CLI: without `SDLC_EXPERIENCE`, `sdlc --help` does not contain `metrics` or `ruling`, `sdlc review --help` does not contain `record`, and `sdlc metrics` exits with commander's unknown-command error; with `SDLC_EXPERIENCE=1` all of them are there.

- [ ] **Step 6: Write the multi-process test** in `tests/experience/ledgerStore.concurrent.test.ts`, with the built CLI (as `tests/cli.test.ts` runs it): create a temporary git repository with one commit and three linked worktrees (`git worktree add`); start six processes at once, two per worktree, each running `sdlc review record` ten times with different steps and a findings file of two findings, `SDLC_EXPERIENCE=1`. Then, from the main checkout: the file `.sdlc/cache/ledger.jsonl` exists only there; it has 180 lines; every line parses; `sdlc metrics --json` reports 60 reviews and 120 findings and no skipped line. A second part starts two processes that record the same review at once: `metrics --json` counts it once. Skip the test where the other multi-process tests of the suite are skipped.

- [ ] **Step 7: Run the three checks**

Run: `npm run typecheck && npm test && npm run build`
Expected: all pass.

- [ ] **Step 8: Commit**

```bash
git add src/experience src/commands/experience.ts src/cli.ts tests/experience tests/commands/experience.test.ts tests/cli.test.ts
git commit -m "feat: review record, resolve, ruling, origin and metrics behind the contributor switch (#59)"
```

---

## Ready block

```sdlc-ready
acceptance:
  - with SDLC_EXPERIENCE unset the command list, the help text and the behaviour of the CLI are the same as before and no file is written
  - sdlc review record writes a review and its findings with one append to .sdlc/cache/ledger.jsonl of the main checkout, from any worktree, without a tracker call
  - six processes recording at once from three worktrees leave every record readable and none lost
  - a torn last line is skipped and reported by the reader, and the next record starts on its own line
  - the same event recorded twice, one after the other or at the same moment, is counted once
  - review resolve, ruling add and task origin write their records, and sdlc metrics prints findings by severity and category, fix rounds per step, regressions with their cause and repeated categories, with live and imported records counted apart
touch:
  - src/core/ledger.ts
  - src/experience/ledgerStore.ts
  - src/experience/metrics.ts
  - src/experience/switch.ts
  - src/commands/experience.ts
  - src/cli.ts
  - tests/core/ledger.test.ts
  - tests/experience/ledgerStore.test.ts
  - tests/experience/ledgerStore.concurrent.test.ts
  - tests/experience/metrics.test.ts
  - tests/commands/experience.test.ts
  - tests/cli.test.ts
  - docs/plans/59-index.md
  - docs/plans/learning-loop-program-index.md
  - docs/superpowers/plans/2026-12-14-learning-loop-phase-1.md
  - docs/superpowers/plans/2026-12-14-learning-loop-records.md
  - docs/superpowers/specs/2026-12-14-learning-loop-design.md
  - docs/superpowers/specs/2026-12-14-learning-loop-program.md
tests: [unit, integration]
targets: [npm]
risk: low
size: M
group: 61
inert: true
```
