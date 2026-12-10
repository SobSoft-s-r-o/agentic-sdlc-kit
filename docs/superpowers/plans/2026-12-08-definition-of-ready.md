# Definition of Ready Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** With `flow`, the plan of a task with a commitment point must carry one valid `sdlc-ready` block. `sdlc stage publish <n> planning` checks the block before anything is posted, the state stores it, and `sdlc task pull` requires it.

**Architecture:**
- A pure module, `src/core/ready.ts`, finds and validates the block.
- `stagePublish` calls the module and puts the record on the `stage_published` event.
- The state machine refuses that event without the record, stores it in `stages.planning.ready`, and refuses `task_pulled` without it.
- `readyQueue` skips Ready tasks that have no record.
- `taskSetType` and `reopened` drop the record.
- `sdlc status` shows size and risk.

**Tech Stack:** TypeScript (Node >= 20), zod, yaml, vitest. Tests use `FakeTracker` (`tests/support/fakeTracker.ts`).

**Spec:** `docs/superpowers/specs/2026-12-08-definition-of-ready-design.md` (approved by the owner on 2026-12-08). Work index: `docs/plans/42-index.md`.

```sdlc-ready
acceptance:
  - with flow, sdlc stage publish <n> planning refuses a plan without one valid sdlc-ready block and posts nothing
  - size L and more touch entries than flow.ready.max_touch are refused with "split the task"
  - the checked block is stored in stages.planning.ready and replaced by each new revision
  - sdlc task pull refuses a task without a stored block; a bare pull skips it
  - task set-type on a task that was not pulled and reopen drop the block
  - sdlc status shows size and risk of Ready tasks, or "plan not checked"
  - without flow nothing changes; the six non-flow golden sets are byte for byte the same
touch:
  - src/core/ready.ts
  - src/core/types.ts
  - src/core/stateMachine.ts
  - src/core/flow.ts
  - src/config/schema.ts
  - src/commands/stage.ts
  - src/commands/task.ts
  - src/commands/status.ts
  - src/engine/status.ts
  - templates/instructions/block.md
  - templates/skills/sdlc-task-tracking/SKILL.md
  - tests/**
  - docs/guide/**
  - README.md
  - CHANGELOG.md
  - docs/plans/42-index.md
tests: [unit, integration]
targets: [npm]
risk: medium
size: M
```

## Decisions

These settle what the spec leaves open. All of them are mine.

1. **The record is stored for `planning` only.** `StageRecord.ready` is optional. `stage_published` sets `ready` only when the phase is `planning` and `type.commitment === true`. In every other case it writes the stage without `ready`, as today.
2. **The check runs in `stagePublish` only when** `ctx.config.flow !== undefined`, the phase is `planning` and `type.commitment === true`. Without `flow` no type has `commitment`, so the second condition implies the first. Both are tested anyway.
3. **The error text of a failed check.** The first line is `#<issue>: the plan's sdlc-ready block is not valid; nothing was posted:`. One line follows for each problem, as `  - <problem>`. When the size is `L` or the touch list is too long, the last line is `Split the task: file the rest with "sdlc task new --backlog" and narrow this plan.`
4. **The touch limit has its own problem text:** `touch has <n> entries, more than flow.ready.max_touch (<max>)`.
5. **Fence scanning** is a line scanner in `ready.ts`, with no markdown library:
   - A fence opens on a line of at least three backticks or tildes, indented by at most three spaces.
   - It closes on a line of the same character, at least as long, with nothing after it but spaces.
   - A fence that is never closed runs to the end of the text.
   - Only a fence opened outside any other fence counts. Its info string, trimmed, must equal `sdlc-ready`.
6. **YAML parsing** uses `parse` from `yaml` with `{ uniqueKeys: true }`. Validation uses a zod `strictObject`. `parse` errors and zod issues all become problem lines; zod issues give the path, for example `touch[2]: ...`.
7. **Status text.** A Ready task's line gets two more details after the age: `size M, risk low`. A Ready task without a block gets `plan not checked: publish it again` in their place. The JSON summary gains the optional `size` and `risk` fields, set only when `stages.planning.ready` exists, whatever the status.
8. **The `task_pulled` refusal is checked after the existing checks:** commitment, already pulled, `awaitsPull`, status. The existing messages keep their order.
9. **`taskSetType` drops the block** whenever `typeId` differs from the old type and `state.pulledAt === undefined`. When a block was there, it warns on stderr: `warning: #<n>'s Ready block was checked against "<old>": publish its plan again`.
10. **Goldens** are rewritten with `UPDATE_GOLDEN=1 npx vitest run tests/render`. Only `tests/golden/instructions/flow/**` may change.

## Global Constraints

- Runtime dependencies stay `commander`, `yaml` and `zod`. Node 20 is supported.
- Without `flow`:
  - every command behaves as before;
  - the six golden sets other than `flow` show no diff;
  - `sdlc status --json` has no new keys for tasks without a stored block.
- The state machine stays pure: no config object, no tracker, no clock other than `now`.
- `ReadyRecord` is exactly the following:
  - `acceptance: string[]`
  - `touch: string[]`
  - `tests: GateLevel[]`
  - `targets: string[]`
  - `risk: 'low' | 'medium' | 'high'`
  - `size: 'S' | 'M'` (`L` never reaches the record)
- The field rules are exactly the following:
  - `acceptance`: 1 to 30 items, each non-empty after trimming and at most 500 characters.
  - `touch`: at least 1 item and at most `maxTouch`, no duplicates. Each item is at most 300 characters and must not be empty, `/` only, absolute, start with `./`, contain a backslash, or have a `..` segment.
  - `tests`: non-empty, no duplicates, values from `GateLevel`.
  - `targets`: no duplicates, each a configured target name. Empty only when `type.targetsRequired` is false.
  - `risk`: `low`, `medium` or `high`. `size`: `S`, `M` or `L`. Both match exactly.
  - Items are not coerced, and unknown keys are refused.
- `flow.ready.max_touch` is an optional positive integer, default 20. `FlowConfig.ready.maxTouch` is always set when `flow` is present.
- Do not edit this repository's `sdlc.config.yaml` or its managed files (`CLAUDE.md`, `AGENTS.md`, `.claude/**`, `.agents/**`, `.sdlc/**`).
- Quality gate: `npm run typecheck`, `npm test`, `npm run build`.
- Never run `rm -rf`, `sdlc` or `gh`. Remove scratch files one by one with `rm`.

## Review Focus

1. **A quoted block inside a longer fence** (````markdown … ```sdlc-ready … ````) must not count. A plan that only quotes an example is refused as having no block. Test in Task 1.
2. **CRLF line endings** in a plan written on Windows must still find and parse the block. Test in Task 1.
3. **A replayed publish after `max_touch` was lowered** fails with a plain `Error`, not a `TransitionError`, and nothing is posted. Test in Task 3.
4. **A plan approved before `flow`** (an approval with no block) must not stop a bare `sdlc task pull` from taking the next checked task. Test in Task 3.
5. **A new revision of the plan without `flow`** (flow turned off again) keeps working, and a stale `ready` from an earlier revision is not carried over. Test in Task 2.

---

### Task 1: The Ready block parser and its configuration

**Files:**
- Create: `src/core/ready.ts`
- Modify: `src/core/types.ts` (`ReadyRecord`, `FlowConfig.ready`, `StageRecord.ready`)
- Modify: `src/config/schema.ts` (`RawFlowSchema`, `toFlowConfig`)
- Test: `tests/core/ready.test.ts`, `tests/config/schema.test.ts`

**Interfaces:**
- Produces:
  - `interface ReadyRecord` (Global Constraints), exported from `src/core/types.ts`.
  - `StageRecord.ready?: ReadyRecord`.
  - `FlowConfig.ready: { maxTouch: number }`.
  - `type ReadyCheck = { ok: true; record: ReadyRecord } | { ok: false; problems: string[]; split: boolean }`.
  - `checkReadyBlock(markdown: string, rules: { targets: readonly string[]; targetsRequired: boolean; maxTouch: number }): ReadyCheck` in `src/core/ready.ts`. `split` is true when the size is `L` or the touch list is over the limit.
  - `DEFAULT_MAX_TOUCH = 20`.

- [ ] **Step 1: Write the failing tests** in `tests/core/ready.test.ts`. Base fixture: the block from this plan's header, with `targets: [npm]`. Rules: `targets: ['npm']`, `targetsRequired: true`, `maxTouch: 20`.
  - The valid fixture → `ok: true`, and the record equals the parsed fields, trimmed.
  - No block → one problem containing `no sdlc-ready block`. Two blocks → `more than one sdlc-ready block`.
  - A block inside a 4-backtick ` ```markdown ` fence → no block. A `~~~sdlc-ready` fence → found.
  - The same text with `\r\n` line endings → `ok: true`.
  - YAML that does not parse, and a duplicate key → a problem each.
  - An unknown key `owner:` → a problem naming `owner`.
  - `acceptance: []`, 31 items, a 501-character item, `- 42`, `- "  "` → a problem each.
  - `touch` entries `/abs`, `./a`, `a\\b`, `a/../b`, `""`, `/`, a duplicate, a 301-character entry → a problem each.
  - 21 touch entries → `touch has 21 entries, more than flow.ready.max_touch (20)` and `split: true`.
  - `size: L` → `split: true`. `size: m` → refused. `risk: High` → refused.
  - `tests: []`, `tests: [smoke]`, `tests: [unit, unit]` → a problem each.
  - `targets: [prod]` → refused, naming `prod`. `targets: []` with `targetsRequired: true` → refused; with `targetsRequired: false` → `ok: true`.
  - Several faults at once → every problem is listed.

  In `tests/config/schema.test.ts`:
  - `flow: { wip: {} }` → `flow.ready.maxTouch === 20`.
  - `flow: { ready: { max_touch: 5 } }` → `5`.
  - `max_touch: 0` and `ready: { other: 1 }` → the parse fails.

- [ ] **Step 2: Run the tests and see them fail.** Run `npx vitest run tests/core/ready.test.ts tests/config/schema.test.ts`. Expected: FAIL, because the module does not exist.
- [ ] **Step 3: Implement** the types, the schema (`ready: z.strictObject({ max_touch: z.number().int().positive().optional() }).optional()`), `toFlowConfig` with the default, and `checkReadyBlock` (Decisions 5 and 6).
- [ ] **Step 4: Run the tests and see them pass.** Run the same command, then `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit.** `feat: the Ready block parser and flow.ready.max_touch (#42)`

### Task 2: The state machine stores and requires the block

**Files:**
- Modify: `src/core/types.ts` (`stage_published` event gains `ready?: ReadyRecord`)
- Modify: `src/core/stateMachine.ts` (`stage_published`, `task_pulled`, `reopened`)
- Test: `tests/core/stateMachine.test.ts`, plus every test that applies `stage_published` for `planning` on a type with a commitment point (find them with `grep -rn "phase: 'planning'" tests`)

**Interfaces:**
- Consumes: `ReadyRecord` (Task 1).
- Produces: `TaskEvent` `{ kind: 'stage_published'; phase; needsApproval; ready?: ReadyRecord }`. Add a shared test fixture `READY: ReadyRecord` in `tests/support/ready.ts` for later tasks.

- [ ] **Step 1: Write the failing tests:**
  - `stage_published` of `planning` on a commitment type without `ready` → `TransitionError` containing `sdlc-ready`.
  - With `ready` → `stages.planning.ready` deep-equals it.
  - A second revision with another record replaces the first.
  - On a type without `commitment`, `ready` is not stored, even when given (Review Focus 5).
  - `stage_published` of `brainstorming` keeps `stages.planning.ready`.
  - `task_pulled` on a Ready task without `stages.planning.ready` → a `TransitionError` whose message is `#<n> has no checked Ready block in its plan: publish the plan again (sdlc stage publish <n> planning --file <f> --needs-approval) and get the owner's approval`.
  - `task_pulled` with a stored block → as before.
  - `reopened` deletes `stages.planning.ready`.
- [ ] **Step 2: Run the tests and see them fail.** Run `npx vitest run tests/core/stateMachine.test.ts`.
- [ ] **Step 3: Implement** the three changes (Decisions 1 and 8). Then add `ready: READY` to the existing test events that now fail for that reason only. Do not weaken any other assertion.
- [ ] **Step 4: Run all tests and see them pass.** Run `npm test` and `npm run typecheck`.
- [ ] **Step 5: Commit.** `feat: a plan revision stores its Ready block and a pull requires it (#42)`

### Task 3: Publish, pull queue and type change use the block

**Files:**
- Modify: `src/commands/stage.ts` (`stagePublish`)
- Modify: `src/core/flow.ts` (`readyQueue`)
- Modify: `src/commands/task.ts` (`taskSetType`, and the `taskPull` docstring)
- Test: `tests/commands/stage.test.ts` (or the file that tests `stagePublish` now), `tests/commands/taskPull.test.ts`, `tests/commands/taskFlow.test.ts`, `tests/core/flow.test.ts`, and the command tests that publish a plan under `flow` (their summary files gain the block)

**Interfaces:**
- Consumes: `checkReadyBlock`, `DEFAULT_MAX_TOUCH` (Task 1); the event's `ready` field and the pull refusal (Task 2).

- [ ] **Step 1: Write the failing tests:**
  - Publish of a plan with `flow` and no block:
    - throws a plain `Error` (not `instanceof TransitionError`) whose first line follows Decision 3;
    - posts no comment (`FakeTracker` comments unchanged);
    - leaves the state unchanged.
  - The same with `size: L` → the message ends with the split line.
  - A valid block:
    - the comment is posted and contains the block verbatim;
    - `stages.planning.ready` is set.
  - `max_touch: 2` in the config and 3 touch entries → refused, nothing posted (Review Focus 3).
  - Without `flow`, a plan with no block publishes as before.
  - With `flow`, `brainstorming` with no block publishes as before.
  - `readyQueue` with a Ready task that has an approval but no block, approved first, and a checked one: returns only the checked one. A bare `taskPull` pulls the checked task (Review Focus 4).
  - `taskPull(<issue>)` on the unchecked task → the Task 2 refusal, nothing written.
  - `taskSetType` of an unpulled task with a block → the block is gone and the warning from Decision 9 is printed. On a pulled task → the block is kept. Same type → no change.
- [ ] **Step 2: Run the tests and see them fail.**
- [ ] **Step 3: Implement:**
  - `stagePublish` runs the check before the preview `applyEvent` (Decision 2), with `targets` from `ctx.config.targets` names and `maxTouch` from `ctx.config.flow.ready.maxTouch`.
  - The `readyQueue` filter.
  - `taskSetType` (Decision 9).
  - Rewrite the `taskPull` docstring: a task whose plan was approved before `flow` must be published again and approved again; remove the "so it is not stuck" route.
  - Update the #40 test that pulls such a task so it expects the refusal.
- [ ] **Step 4: Run all tests and see them pass.** Run `npm test` and `npm run typecheck`.
- [ ] **Step 5: Commit.** `feat: stage publish checks the Ready block; the pull queue and set-type follow it (#42)`

### Task 4: Status shows size and risk

**Files:**
- Modify: `src/engine/status.ts` (`TaskSummary`, `summarize`)
- Modify: `src/commands/status.ts` (`taskLine`)
- Test: `tests/engine/status.test.ts`, `tests/commands/status.test.ts`

**Interfaces:**
- Produces: `TaskSummary.size?: 'S' | 'M'` and `TaskSummary.risk?: 'low' | 'medium' | 'high'`.

- [ ] **Step 1: Write the failing tests:**
  - A task with a block → the summary has `size` and `risk`. Without a block → neither key is present (`'size' in summary === false`).
  - Text output for a Ready task with a block: `#41 Title (feature, Implementation…, 0d, size M, risk low)`. Follow the existing detail order: type, phase, age, then size and risk.
  - A Ready task without a block → `…, 0d, plan not checked: publish it again)`.
  - A non-Ready task → no new details.
- [ ] **Step 2: Run the tests and see them fail.**
- [ ] **Step 3: Implement** Decision 7.
- [ ] **Step 4: Run the tests and see them pass.** Run `npm test`.
- [ ] **Step 5: Commit.** `feat: sdlc status shows the size and risk of Ready tasks (#42)`

### Task 5: Instructions, skill, guide and changelog

**Files:**
- Modify: `templates/instructions/block.md` (the `{{#if flow}}` paragraph after the approvals)
- Modify: `templates/skills/sdlc-task-tracking/SKILL.md` (the flow section)
- Regenerate: `tests/golden/instructions/flow/**`
- Modify: `docs/guide/task-lifecycle.md`, `docs/guide/configuration.md`, `README.md` (where it describes `flow`), `CHANGELOG.md` (Unreleased)

- [ ] **Step 1: Write the text.**
  - **Instruction block:** one paragraph inside `{{#if flow}}`, before the pull paragraph. It says:
    - a plan needs one fenced `sdlc-ready` block with the six fields;
    - `stage publish` refuses a plan without a valid block;
    - size `L`, or more than `max_touch` touch entries, means splitting the task (`sdlc task new --backlog` for the rest);
    - a task whose plan is "not checked" needs its plan published again.
  - **Skill:** the field table from the spec, an example block, and the error text.
  - **Guide:**
    - `task-lifecycle.md`: where the check sits;
    - `configuration.md`: `flow.ready.max_touch`.
  - **CHANGELOG:**
    - the check;
    - the behaviour change against the unreleased #40 pull of a pre-`flow` approval;
    - the `status --json` fields `size` and `risk`;
    - that an older `sdlc` reads a state with `ready` but drops it when it publishes a plan, and that the pull check then catches it.
- [ ] **Step 2: Regenerate the goldens.** Run `UPDATE_GOLDEN=1 npx vitest run tests/render`, then `git status --short tests/golden`. Expected: only paths under `tests/golden/instructions/flow/` changed.
- [ ] **Step 3: Run the quality gate.** Run `npm run typecheck && npm test && npm run build`. Expected: all exit 0.
- [ ] **Step 4: Commit.** `docs: the Ready block in the instructions, skill, guide and changelog (#42)`

## Corrections (during execution, 2026-12-08)

- **Task order:** the `stagePublish` wiring and its tests moved from Task 3 into Task 2. Once the state machine requires the record, Task 2 could not end green without it.
- **Task 1:** the fence scanner follows CommonMark for the closing fence too (indent of at most 3 spaces), and a backtick fence whose info string contains a backtick is not a fence. A drive-letter path (`C:/x`) is refused as absolute. YAML uses `parseDocument`: every error and warning becomes a problem, nothing is written to stderr, and an unresolved alias gets the hint `(quote an entry that starts with *)`.
- **Task 3:** `flow.ready.max_touch` has a maximum of 50. `carriesReady(type, phase)` is the one predicate for "this publish carries a Ready record".
- **Touch list of this plan:** the work also touched `src/core/edits.ts`, `src/core/summary.ts`, `src/commands/approve.ts`, `src/commands/context.ts`, `src/commands/hook.ts`, `src/hooks/session.ts` and `docs/superpowers/**`. Those were the review follow-ups. The block above is kept as it was approved.
- **Final fix wave (after the whole-branch review and the security review):**
  - stricter input rules: no control or invisible characters; a size cap on the block and on the record; no touch entry that matches everything; touch entries checked with `compileGlob`; at most two `**`;
  - error output that is sanitised and truncated;
  - a kit-rendered "Checked Ready block" section in the plan comment;
  - one predicate for all the hints.
- **Task 4:** the bare-pull message for unchecked Ready tasks and `uncheckedReady` in `--json`. `lacksReadyBlock(state, type)` and `noReadyBlockHint(issue)` live in `src/core/stateMachine.ts`. The approval, session-start and `phase_started` hints use them.
