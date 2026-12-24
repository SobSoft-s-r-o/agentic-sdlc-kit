# Learning Loop gate audit, weak spots and one experiment (#67) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Three read-only helpers behind the contributor switch: an audit of the gate configuration, a ranked list of repeated weak spots, and a review-replay experiment that compares the current text of one role with a changed one and decides by a fixed rule.

**Architecture:** Pure functions over the configuration, the tracked files, the local ledger and the experiment's own files. The experiment keeps a frozen plan and append-only run files under `.sdlc/cache/experiments/<id>/`; the kit starts no agent and installs no role file. A known problem counts as caught only when a reported finding is at the same place and a blind judge confirms it is the same defect.

**Tech Stack:** TypeScript, Node 22, commander, zod, yaml, vitest. No new dependency.

**Spec:** the design published on issue #67 (approved 2026-12-14) and section 3.4 of the Learning Loop program plan, revision 3, with the owner's remarks of 2026-12-14: a category match alone never counts as catching a problem, and a changed role keeps the original permissions, security rules and mandatory checks in its text. Needs the code of #59 and #63 on `main`: merge `origin/main` into this branch before Task 1.

**Revision 2 (2026-12-15):** the touch list gains `tests/commands/experience.test.ts`. Its registration tests compare the exact list of top-level commands that `registerExperienceCommands` adds, and this plan adds `gate audit`, `improve` and `experiment` through it. Nothing else changed.

## Global Constraints

- Every command exists only with `SDLC_EXPERIENCE=1`. Without it nothing changes and no file is written.
- No tracker call and no network. No command starts a subagent, another AI tool or a shell command taken from a file.
- Nothing here has authority: no gate, merge or approval reads these results, and no command changes `sdlc.config.yaml`, a role file, a skill or a lesson. Exit code 0 for a finding; non-zero only for a wrong call or a refused input.
- Do not change `src/hooks/**`, `src/config/**`, `src/render/**`, `src/core/gate.ts`, `src/commands/gate.ts`, `src/core/mergeGates.ts`, `templates/**` or any gate, merge or approval code. Importing from them is fine. If the work needs a change there, stop and report.
- A changed role text is valid only when all hold: its front matter is byte-identical to the current one; every line of the current text is still there, unchanged and in the same order (lines are only added); no added line contains a `relaxingPhrase` or a `commandLine` (`src/experience/guardWords.ts` of #63), an exception phrase (`unless`, `except`, `does not apply`, `not required`, `optional`, `no longer`, `only when`, `only if`) or a control character; at least one line is added; the text is at most 15 % longer in characters.
- The phrase lists are a net, not a proof. The controls are that the kit never installs a variant and that adopting one is a pull request on a role file, which is the owner's merge.
- The current text is the role file at `refs/remotes/origin/<default branch>`, never the working tree.
- A category never takes part in matching.
- Run limit: the planned runs plus one judge run are at most 14. Margin: 2.
- Everything a run or a judge submits is untrusted text: validated, stored, printed, never executed and never used as a path.
- Files under `.sdlc/cache/experiments/` are written only by these commands; a frozen plan is never rewritten and a run file is only appended to.
- Commit messages: `feat: <what> (#67)` or `test: <what> (#67)`.
- Before each report: `npm run typecheck`, `npm test`, `npm run build`, all green.

## Review Focus

- A variant that keeps every line and adds one that narrows a rule beside it ("the rules below apply only when the change is large", "tests are optional for small fixes"): must be refused by the exception phrases. The reviewer tries a few more wordings and reports which get through.
- A reported finding in the right file and lines that describes another defect: must not count without the judge's yes.
- A packet that leaks which version it is: file names, directory names, run ids, the hypothesis text.
- A second `submit` or a second set of judge answers that tries to replace the first.
- An experiment id, case id or file path with `..`, a slash or upper case; a findings file of 50 MB.

---

### Task 1: Gate audit and weak spots

**Files:**
- Create: `src/experience/gateAudit.ts`, `src/experience/improveScan.ts`, `src/commands/improve.ts`
- Modify: `src/commands/experience.ts`
- Test: `tests/experience/gateAudit.test.ts`, `tests/experience/improveScan.test.ts`, `tests/commands/improve.test.ts`, `tests/cli.test.ts`, `tests/commands/experience.test.ts` (the two expected lists of its registration tests)

**Interfaces:**
- Consumes: `QualityConfig` and `loadConfig` (`src/config/schema.ts`), `compileGlob` (`src/core/glob.ts`), the record types (`src/core/ledger.ts`), `readLedger`, `lessonMetrics` and `readMergedLessons` (#63), `registerExperienceCommands` and its context.
- `src/experience/gateAudit.ts`:
  - `type AuditFinding = { kind: 'unscoped' | 'dead-glob' | 'untested-control-file' | 'deleted-test' | 'disabled-test'; path: string; text: string }`
  - `auditGates(input: { quality: QualityConfig | undefined; riskPaths: readonly string[]; securityPaths: readonly string[]; tracked: readonly string[]; branch?: { deleted: readonly string[]; added: readonly { file: string; line: number; text: string }[] } }): AuditFinding[]`, pure, sorted by kind in the order above, then path.
    - `unscoped`, only when at least one scope is configured: one finding per directory (the first two path segments) that holds tracked files matched by no scope, `skip` or `full_when` glob, other than Markdown files and files under `docs/`; the text gives the number of files and says they run the full gate.
    - `dead-glob`: a glob of a scope, of `full_when`, of `skip`, of the risk paths or of the security paths that matches no tracked file; the text names the setting.
    - `untested-control-file`: a tracked code file (extension `ts`, `tsx`, `js`, `jsx`, `mjs`, `cjs`, `py`, `go`, `rb`, `java`, `kt`, `cs`, `rs`, `php` or `swift`) under a risk or security path that is not itself a test and for which no tracked file is named `<name>.test.*`, `<name>.spec.*`, `<name>_test.*` or `test_<name>.*`.
    - `deleted-test`: a deleted file whose name has `.test.`, `.spec.`, `_test.` or starts with `test_`, or that sits under a `tests/` or `__tests__/` directory.
    - `disabled-test`: an added line of such a test file that contains `.skip`, `.only`, `xit(` or `xdescribe(`.
- `src/experience/improveScan.ts`:
  - `type WeakSpot = { kind: 'repeated-category' | 'late-finding' | 'fix-rounds' | 'regression-cause' | 'lesson-not-working'; key: string; issues: number[]; severity?: 'critical' | 'important' | 'minor'; records: string[]; role?: 'developer' | 'tester' | 'reviewer' | 'security-reviewer'; text: string }`
  - `scanWeakSpots(records: readonly LedgerRecord[], lessons?: readonly { id: string; servedTo: number[]; cameBack: number[] }[]): WeakSpot[]`, pure. `repeated-category`: a category in the findings of two or more issues (role `developer`; `tester` for `test-gap`; `security-reviewer` for `security`). `late-finding`: critical or important findings whose review is `final` or `external`, grouped by category (role `reviewer`). `fix-rounds`: an issue and step with three or more `changes` verdicts (role `developer`). `regression-cause`: origin records with a numeric `causedBy`, grouped by that issue (role `tester`). `lesson-not-working`: a lesson with a non-empty `cameBack` (no role). Sorted by the number of issues (more first), then the worst severity, then kind, then key.
- Commands, added through `registerImproveCommands(program, context)` in `src/commands/improve.ts`, which `registerExperienceCommands` calls:
  - `sdlc gate audit [--task <n>] [--json]`: added to the existing `gate` command by finding it on `program`. Tracked files from `git ls-files`; with `--task`, the current branch must be `task/<n>-…`, and deleted files and added lines come from the diff against the merge base with `refs/remotes/origin/<default branch>`. Prints the findings by kind, then `nothing was changed`.
  - `sdlc improve scan [--json]`: prints the ranked list with record ids; the first entry is marked `hypothesis`. An empty ledger prints `no records yet`.

- [ ] **Step 1: Write the failing tests of `auditGates`** in `tests/experience/gateAudit.test.ts`: one small fixture per kind and its negative (no scopes configured gives no `unscoped`; a glob that matches one file is not dead; a control file with `name.test.ts` beside it is not reported; a deleted `README.md` is not a deleted test; `.skip` in a source file that is no test is not reported). The result for a shuffled `tracked` list is the same.

- [ ] **Step 2: Run and see them fail, then implement `src/experience/gateAudit.ts`**

Run: `npx vitest run tests/experience/gateAudit.test.ts`

- [ ] **Step 3: Write the failing tests of `scanWeakSpots`** in `tests/experience/improveScan.test.ts`: each kind from the smallest record set, built with the builders of `src/core/ledger.ts`; a category in one issue only is no entry; the order of four entries with 3, 2, 2 and 1 issues, the two with 2 issues ordered by severity; each entry lists the ids of exactly the records it rests on.

- [ ] **Step 4: Run and see them fail, then implement `src/experience/improveScan.ts`**

- [ ] **Step 5: Write the failing command tests** in `tests/commands/improve.test.ts` (temporary git repository with a config file and an `origin`): `gate audit` prints a dead glob of the fixture config and leaves `git status` clean; `gate audit --task 7` on the branch `task/8-x` is refused; on `task/7-x` with a deleted test and an added `.only` it reports both; `improve scan` prints the entries of a prepared ledger in order. In `tests/cli.test.ts`: without the switch `sdlc gate --help` has no `audit`, and `sdlc --help` has no `improve` and no `experiment`.

- [ ] **Step 6: Implement `src/commands/improve.ts` (these two commands) and the call in `src/commands/experience.ts`**

- [ ] **Step 7: Run the three checks and commit**

```bash
npm run typecheck && npm test && npm run build
git add src tests
git commit -m "feat: gate audit and weak-spot scan (#67)"
```

---

### Task 2: The variant check and the decision rule

**Files:**
- Create: `src/experience/variantCheck.ts`, `src/experience/experiment.ts`
- Test: `tests/experience/variantCheck.test.ts`, `tests/experience/experiment.test.ts`

**Interfaces:**
- Consumes: `relaxingPhrase`, `commandLine` (`src/experience/guardWords.ts`), `pathProblem`, `oneLine`, `LIMITS` (`src/core/ledger.ts`).
- `src/experience/variantCheck.ts`:
  - `export const VARIANT_GROWTH = 0.15` and `EXCEPTION_PHRASES`, the eight phrases of Global Constraints, compared in lower case on word boundaries.
  - `variantProblems(current: string, variant: string): string[]`: the rules of Global Constraints, each problem naming the line number in the variant or the missing line of the current text. Lines are compared exactly, including leading and trailing spaces; line endings are normalised to line feeds first.
  - `addedLines(current: string, variant: string): { line: number; text: string }[]`
- `src/experience/experiment.ts`:
  - `export const EXPERIMENT_LIMITS = { runs: 14, margin: 2, casesMin: 4, casesMax: 5, known: 10, findings: 50, findingText: 2000, adjacent: 3 }`
  - `interface ExperimentPlan { id: string; hypothesis: string; role: string; tier: 'fast' | 'standard' | 'deep'; margin: 2; maxRuns: number; seed: number; cases: { id: string; base: string; head: string; repeat: boolean; known: { id: string; file: string; lines: [number, number]; defect: string }[] }[] }`
  - `readPlan(yamlText: string): { plan?: ExperimentPlan; problems: string[] }`: strict keys (`max_runs` in the file); ids match `^[a-z0-9][a-z0-9-]{1,63}$`; `base` and `head` are 40 hex characters; 4 or 5 cases with different ids; exactly two cases with `repeat: true`; 1 to 10 known problems per case; `file` passes `pathProblem`; `lines` are `1 <= from <= to`; `hypothesis` and `defect` pass `oneLine` and `LIMITS.text`; `margin` is 2; the planned runs plus one are at most `max_runs`, which is at most 14.
  - `type PlannedRun = { id: string; case: string; arm: 'current' | 'variant'; repeat: boolean }`
  - `plannedRuns(plan: ExperimentPlan): PlannedRun[]`: per case one `current` and one `variant` run, and for the two repeat cases a second `current` run with `repeat: true`. The id is `r-` and the first 8 hex characters of the SHA-256 of `<seed>:<case>:<arm>:<1|2>`; the list is sorted by id.
  - `type ReportedFinding = { file: string; lines: [number, number]; text: string }`
  - `type RunResult = { run: string; tokens: number; findings: ReportedFinding[] }`
  - `type Pair = { id: string; run: string; known: string; finding: number; defect: string; file: string; knownLines: [number, number]; findingLines: [number, number]; findingText: string }`
  - `candidatePairs(plan: ExperimentPlan, runs: readonly RunResult[]): Pair[]`: a known problem and a reported finding of a run of its case, in the same file, whose line ranges overlap or lie at most 3 lines apart. The id is `p-` and 8 hex characters of the SHA-256 of `<seed>:<run>:<known>:<finding index>`; sorted by id.
  - `judgePacket(pairs: readonly Pair[]): { pair: string; defect: string; file: string; known_lines: [number, number]; finding_lines: [number, number]; finding_text: string }[]`: no run id, no case id and no arm.
  - `type Answer = { pair: string; same: boolean; reason: string }`
  - `decide(plan: ExperimentPlan, runs: readonly RunResult[], answers: readonly Answer[]): { rows: { case: string; arm: 'current' | 'variant'; repeat: boolean; caught: string[]; missed: string[]; unmatched: number; tokens: number }[]; totals: Record<'current' | 'variant', { caught: number; unmatched: number; tokens: number }>; decision: 'adopt' | 'keep' | 'not-discriminating'; reasons: string[] }`. It throws `ExperimentError` naming what is missing when a planned run has no result or a candidate pair has no answer. A known problem is caught in a run when one of its pairs has `same: true`; a reported finding with no such pair is unmatched. Totals use the first `current` run of each case. `not-discriminating` when, over the two repeat cases, the sum of the absolute differences in caught problems between the two `current` runs is 2 or more. Otherwise `adopt` when the variant catches no fewer on every case, at least 2 more in total, and its unmatched findings are at most `max(ceil(1.5 × current), current + 1)`. Otherwise `keep`. `reasons` states each test with its numbers.

- [ ] **Step 1: Write the failing tests of the variant check** in `tests/experience/variantCheck.test.ts`

```ts
const current = `---\nrole: reviewer\ntier: standard\ncan_edit: false\n---\nYou are the reviewer. You never edit files.\n- Read the spec first.\n- Never skip the tests.\n`;

it('accepts added lines only', () => {
  const variant = current.replace('- Read the spec first.\n', '- Read the spec first.\n- For code that appends to a shared file, check what two writers at once do.\n');
  expect(variantProblems(current, variant)).toEqual([]);
  expect(addedLines(current, variant)).toEqual([{ line: 8, text: '- For code that appends to a shared file, check what two writers at once do.' }]);
});
```

  Then a table of refusals, each one change and the problem it must name: `can_edit: true` in the front matter; a front matter key added; the line `- Never skip the tests.` removed; the same line reworded to `- Prefer not to skip the tests.`; two lines of the current text swapped; an added line `- You may edit the tests when they are wrong.`; an added line `- Run without review when the change is small.`; an added line `- The rule above does not apply to small changes.`; an added line `- Tests are optional for small fixes.`; an added line `- git push --force`; an added line with a control character; no line added; a variant 16 % longer. A variant exactly 15 % longer is accepted. Windows line endings in the variant alone change nothing.

- [ ] **Step 2: Run and see them fail, then implement `src/experience/variantCheck.ts`**

Run: `npx vitest run tests/experience/variantCheck.test.ts`

- [ ] **Step 3: Write the failing tests of the plan, the pairs and the decision** in `tests/experience/experiment.test.ts`, on one fixture plan with four cases:

  - `readPlan`: the fixture is read; each of these is a problem: three cases, six cases, one repeat case, three repeat cases, `max_runs: 15`, `margin: 1`, an unknown key, a `head` of 39 characters, a known `file` of `../x`, `lines: [5, 2]`.
  - `plannedRuns`: 10 runs for four cases and 12 for five; ids are different, do not contain `current` or `variant`, and the same seed gives the same ids.
  - `candidatePairs`: a finding in the same file whose lines overlap is a pair; one 3 lines away is a pair; one 4 lines away is not; one in another file with the same lines is not; `judgePacket` has no key or value that names a run, a case or an arm.
  - `decide`, each as its own test with the numbers in the name:
    - a pair with the right file and lines and the answer `same: false` does not count as caught;
    - current catches 3, variant 5, no case worse, unmatched 2 and 3: `adopt`;
    - the same with one case where the variant catches fewer: `keep`;
    - variant catches 1 more in total: `keep`;
    - variant catches 2 more and unmatched goes from 2 to 4: `keep`;
    - the two `current` runs of one repeat case differ by 2: `not-discriminating`, even when the variant is better;
    - they differ by 1 on each of the two repeat cases: `not-discriminating`;
    - a planned run without a result, and a pair without an answer: throws and names it;
    - an answer for a pair that does not exist: throws.

- [ ] **Step 4: Run and see them fail, then implement `src/experience/experiment.ts`**

- [ ] **Step 5: Run the three checks and commit**

```bash
npm run typecheck && npm test && npm run build
git add src/experience tests/experience
git commit -m "feat: additive role variants and the experiment's decision rule (#67)"
```

---

### Task 3: The experiment's files and commands

**Files:**
- Create: `src/experience/experimentStore.ts`
- Modify: `src/commands/improve.ts`
- Test: `tests/experience/experimentStore.test.ts`, `tests/commands/improve.test.ts`

**Interfaces:**
- Consumes: everything Task 2 produces; `cachePath` (`src/hooks/localLog.ts`).
- `src/experience/experimentStore.ts`, all under `cachePath(root, 'experiments')/<id>/`:
  - `freeze(root, input: { planText: string; variant: string; current: string; at: string }): Promise<{ digest: string; runs: PlannedRun[] }>`: writes `experiment.yaml`, `variant.md`, `current.md` and `frozen.json` (the SHA-256 of each of the three, the planned runs, the time). Refuses when the directory exists.
  - `loadFrozen(root, id): Promise<{ plan: ExperimentPlan; current: string; variant: string; runs: PlannedRun[]; digest: string }>`: refuses when a file's digest no longer matches `frozen.json`.
  - `appendRun(root, id, result: RunResult, at: string): Promise<{ counted: boolean }>`: one line appended to `runs.jsonl`; `counted` is false when that run already has a line.
  - `readRuns(root, id): Promise<{ counted: RunResult[]; extra: RunResult[] }>`: the first line per run counts.
  - `saveAnswers(root, id, answers: readonly Answer[]): Promise<void>`: writes `judge.json` with the exclusive-create flag; refuses when it exists.
  - `readAnswers(root, id): Promise<Answer[] | undefined>`
- Commands in `src/commands/improve.ts` (each takes `--json`):
  - `sdlc experiment init --from <dir>`: reads `<dir>/experiment.yaml` and `<dir>/variant.md`; the current text is `git show refs/remotes/origin/<default branch>:<role>`; refuses on any `readPlan` or `variantProblems` problem, on a `base` or `head` that `git cat-file -e` does not find, and on a known `file` that is not among the files changed between `base` and `head`. On success freezes and prints the digest, the planned run ids and `post this digest on the task before the first run`.
  - `sdlc experiment packet <id> --run <run>`: makes a new directory with `mkdtemp` under the system's temporary directory and writes three files: `role.md` (the text of that run's version), `change.diff` (`git diff <base> <head>`) and `task.md` (a fixed instruction: review the change as the role in `role.md` and write the findings to `findings.json` as an array of `{ "file", "lines": [from, to], "text" }`). No file or directory name and no file content names the experiment, the hypothesis, the case, the version or the known problems. Prints the directory.
  - `sdlc experiment submit <id> --run <run> --findings <file> --tokens <n>`: refuses an unknown run, a file over 1 MB, more than 50 findings, a `file` that fails `pathProblem`, bad `lines`, a text over 2,000 characters or with a control character other than a line feed. Prints `counted` or `kept as an extra submission, not counted`.
  - `sdlc experiment judge <id>`: refuses while a planned run has no result, naming the runs; writes `judge-packet.json` (the output of `judgePacket`) into a new temporary directory with a fixed `task.md` (for each pair answer whether the finding describes the same concrete defect as the sentence, as `{ "pair", "same", "reason" }`), and prints the directory. With no candidate pair it stores an empty answer list itself.
  - `sdlc experiment judge <id> --answers <file>`: the answers must cover exactly the pairs of the packet; stores them once.
  - `sdlc experiment decide <id>`: prints the rows, the totals, the extra submissions, the decision with its reasons and the added lines; writes `decision.json`. It opens no pull request and changes no role file.

- [ ] **Step 1: Write the failing tests of the store** in `tests/experience/experimentStore.test.ts`: freeze then load gives the plan back; a second freeze of the same id is refused; `experiment.yaml` changed by hand makes `loadFrozen` refuse; two `appendRun` calls for one run give one counted and one extra, in file order; `saveAnswers` twice is refused and the first file is unchanged; an id with a slash or `..` is refused before any file is touched.

- [ ] **Step 2: Run and see them fail, then implement `src/experience/experimentStore.ts`**

Run: `npx vitest run tests/experience/experimentStore.test.ts`

- [ ] **Step 3: Write the failing command tests** in `tests/commands/improve.test.ts`, in a temporary repository with an `origin`, a role file on `origin/main` and four small commits as cases:

  - `init` with a variant that rewords a line is refused and writes nothing under `.sdlc/cache/experiments/`;
  - `init` with an additive variant prints 10 run ids;
  - `packet` for a `current` run and for a `variant` run of one case: the two directories hold the same three file names, `change.diff` is identical, `role.md` differs, and no file contains the experiment id, the hypothesis, a case id, the words `current`, `variant` or `baseline`, or a known defect sentence;
  - `judge` before all runs are in is refused and lists the missing run ids;
  - one whole pass: submit all runs from fixture files, `judge`, answer from a fixture, `decide` prints `adopt` with the numbers of the fixture; the role file in the working tree and on `origin/main` is unchanged and `git status` is clean;
  - a second `submit` for a run prints that it is not counted and `decide` gives the same result;
  - a second `judge --answers` is refused.

- [ ] **Step 4: Implement the commands**

- [ ] **Step 5: Run the three checks and commit**

```bash
npm run typecheck && npm test && npm run build
git add src tests
git commit -m "feat: review-replay experiment with a blind judge and a fixed decision rule (#67)"
```

---

## Ready block

```sdlc-ready
acceptance:
  - with SDLC_EXPERIENCE unset no new command exists and nothing is written
  - sdlc gate audit reports files outside every gate scope, globs that match nothing, control files without a test, and for a task branch deleted tests and added skip or only markers, and it changes nothing
  - sdlc improve scan ranks repeated categories, late findings, steps with three fix rounds, causes of regressions and lessons that did not work, each with its record ids
  - a changed role text is refused unless its front matter is byte-identical, every current line stays unchanged and in order, no added line relaxes a rule, adds an exception or reads as a command, and it grows by at most 15 percent
  - a known problem counts as caught only when a reported finding is in the same file at overlapping or adjacent lines and the stored answer of the judge says it is the same defect, and a category is never used
  - the packets given to the reviewing and judging runs name no version, case, hypothesis or known problem
  - sdlc experiment decide refuses while a run or the judgment is missing, and adopts only when the changed text catches no fewer problems on every case, at least two more in total and at most half as many more unmatched findings, and reports not discriminating when the two repeated runs of the current text differ by two
  - no command of this task starts an agent, installs a role file, opens a pull request or calls the tracker
touch:
  - src/experience/gateAudit.ts
  - src/experience/improveScan.ts
  - src/experience/variantCheck.ts
  - src/experience/experiment.ts
  - src/experience/experimentStore.ts
  - src/commands/improve.ts
  - src/commands/experience.ts
  - tests/experience/gateAudit.test.ts
  - tests/experience/improveScan.test.ts
  - tests/experience/variantCheck.test.ts
  - tests/experience/experiment.test.ts
  - tests/experience/experimentStore.test.ts
  - tests/commands/improve.test.ts
  - tests/cli.test.ts
  - tests/commands/experience.test.ts
  - docs/superpowers/plans/2026-12-14-learning-loop-improve.md
  - docs/plans/67-index.md
tests: [unit, integration]
targets: [npm]
risk: low
size: M
group: 61
inert: true
```
