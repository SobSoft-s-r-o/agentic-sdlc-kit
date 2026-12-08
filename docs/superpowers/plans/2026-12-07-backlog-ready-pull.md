# Backlog, Ready and Pull Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A task can wait in a Backlog, an approved plan makes it Ready, and `sdlc task pull` is the only way from Ready into implementation, refused while a work-in-progress limit is reached.

**Architecture:** A `flow` config block turns the feature on and marks each task type that has a `planning` phase with `commitment: true` where the type registry is built. The state machine reads only that flag: it sets `ready` on a plan approval, refuses the step past `planning` without a pull, and applies the new `task_pulled` event. A pure module `src/core/flow.ts` counts work in progress and orders the Ready queue; `taskPull` in `src/commands/task.ts` scans, checks the limits, writes, and checks again. A label `sdlc:backlog` lets the prompt hook's scan skip Backlog issues.

**Tech Stack:** TypeScript (Node >= 20), commander, zod, yaml, vitest. Tests use `FakeTracker` (`tests/support/fakeTracker.ts`) and `fakeGh` (`tests/support/fakeGh.ts`).

**Spec:** `docs/superpowers/specs/2026-12-07-backlog-ready-pull-design.md` (approved by the owner on 2026-12-07). Background: `docs/plans/40-index.md`.

## Decisions

These settle what the spec leaves open. Each is mine unless marked.

1. **`commitment` is an optional field of `TaskTypeDef`**, set only by `typeRegistry(cfg)`. Without a `flow` block `typeRegistry` returns the same objects as today (no `commitment` key), so nothing that compares type definitions changes. With `flow` it returns copies; `BUILTIN_TYPES` is never mutated.
2. **"Before the commitment point"** is one helper, `beforeCommitment(state, type)`: the task's phase is in the type's list and is not after `planning`. A phase the type does not list (`review` after a handoff in a custom type) counts as past it, so a task in flight is never caught by the gate.
3. **Any approval can make a task Ready, not only the plan's.** After a `stage_approved` on a type with a commitment point, a task that was not pulled, is before the commitment point and has an approved plan is `ready`. This is the spec's rule for the usual case (the approval is the plan's) and also brings a task back to Ready when an earlier stage was published again and approved again. It keeps the spec's invariant: a Ready task has an approved plan.
4. **A slot is held by** a task of a type with a commitment point whose status is `in_progress`, `blocked` or `paused`, that was pulled or is past the commitment point, and whose final PR has not merged. "Was pulled" is added to the spec's wording so that a custom type whose last phase is `planning` still counts after its pull.
5. **`task pull` on a type whose last phase is `planning`** keeps the phase and sets the rest.
6. **The scan of `task pull`** is `scanTasks({ closedSince: <today> })`: every open task, and only the tasks closed today.
7. **A failed second scan does not undo the pull.** The pull stands and a warning goes to stderr: the limit was checked before the write.
8. **The label is `sdlc:backlog`**, constant `BACKLOG_LABEL` in `src/tracker/types.ts`. `TrackedTask` gains `labels: string[]`. Label names are compared without regard to case, as GitHub does.
9. **`reconcile` reports a label repair as a new action kind `task_label`**; it is not a quiet kind.
10. **The Ready heading** in `sdlc status` is `Ready, in pull order (2)`, because every heading is built as `<heading> (<count>)`. The spec's sketch had the count first.
11. **`report.wip`** holds only the columns that have a limit, and is absent without `flow` or when no limit is set.
12. **The README lists `task pull` in Task 4**, because `tests/docs/readme.test.ts` fails as soon as a command is registered that the README does not list.
13. **Goldens:** rewritten with `UPDATE_GOLDEN=1 npx vitest run tests/render`. The six existing directories come from configs without `flow` and must show no diff. A new directory `tests/golden/instructions/flow` covers the new text.

## Global Constraints

- Runtime dependencies stay `commander`, `yaml`, `zod`. Node 20 is supported.
- A config without `flow` parses to the same `Config` as before plus `flow: undefined`, wants the same board options, renders byte for byte the same files, and behaves the same in every command, except that `sdlc status --json` has an empty `byStatus.backlog`.
- Do not edit this repository's `sdlc.config.yaml` or its managed files (`CLAUDE.md`, `AGENTS.md`, `.claude/**`, `.agents/**`, `.sdlc/**`).
- `task pull` and `task new` are never added to `QUEUEABLE_COMMANDS` (`src/outbox/outbox.ts`).
- The state machine stays pure: no config object, no tracker, no clock other than the `now` argument.
- Facts are never refused for the lack of a pull: `pr_merged`, `targets_deployed`, `gap_recorded`, `gate_recorded`, `cancelled`.
- A new worktree needs `npm ci` first. Quality gate before handoff: `npm run typecheck`, `npm test`, `npm run build`.
- Never run `rm -rf`, `sdlc` or `gh`. Remove scratch files one by one with `rm`.
- Every commit message names `(#40)`, has the line `Related to #40`, and ends with the committing agent's `Co-Authored-By` trailer.
- English everywhere.

## Review Focus

Inputs the spec implies and no happy-path test would meet. Each has its test in the task named.

1. A state comment written before this feature (no `pulledAt`), task already in `implementation`, `flow` then turned on: the next phase starts, and the task holds a slot. (Tasks 2 and 4)
2. A label written in another case (`SDLC:Backlog`) on the issue: the scan still leaves the issue out and `reconcile` does not add a second label. (Task 3)
3. A Ready task whose plan approval time cannot be read (a hand-edited state): it sorts last and nothing throws. (Task 4)
4. A board whose option is spelled `backlog`, and a board without the option while `flow` is off: mapped in the first case, no error in the second. (Task 1)
5. A custom type whose last phase is `planning`: the pull works and the task holds a slot. (Tasks 2 and 4)

---

### Task 1: The `flow` block, the `backlog` status and the board option

**Files:**
- Modify: `src/core/types.ts`, `src/config/schema.ts`, `src/core/projection.ts`, `src/github/board.ts`, `src/engine/status.ts`
- Test: `tests/config/schema.test.ts`, `tests/github/board.test.ts`, `tests/core/projection.test.ts`, `tests/engine/status.test.ts`

**Interfaces:**
- Produces, in `src/core/types.ts`:
  ```ts
  export type Status = 'backlog' | 'ready' | 'in_progress' | 'blocked' | 'paused' | 'in_review' | 'awaiting_deployment' | 'done';
  /** Work-in-progress limits; a missing key is no limit. */
  export interface FlowConfig { wip: { inProgress?: number; inReview?: number; awaitingDeployment?: number } }
  // TaskTypeDef gains:
  /** The type has a commitment point: `flow` is configured and the type has a `planning` phase. Set by `typeRegistry` only. */
  commitment?: boolean;
  ```
- Produces, in `src/config/schema.ts`: `Config.flow: FlowConfig | undefined`; `typeRegistry(cfg)` as in Decision 1.
- Produces, in `src/core/projection.ts`: `STATUS_LABELS.backlog === 'Backlog'`, the first key.

- [ ] **Step 1: Failing tests for the config** in `tests/config/schema.test.ts`, with the file's existing way of loading a config from text:
  - `flow:\n  wip:\n    in_progress: 3\n    in_review: 5\n    awaiting_deployment: 12\n` gives `cfg.flow` equal to `{ wip: { inProgress: 3, inReview: 5, awaitingDeployment: 12 } }`.
  - `flow: {}\n` gives `{ wip: {} }`; a config without the key gives `cfg.flow === undefined`.
  - Each of these is a config error naming the path: `in_progress: 0`, `in_progress: 1.5`, `in_progress: "3"`, an unknown key under `flow`, an unknown key under `wip`.
  - `typeRegistry` without `flow`: `typeRegistry(cfg).get('feature')` is the very object in `BUILTIN_TYPES` (`toBe`).
  - `typeRegistry` with `flow: {}`: `feature`, `bugfix`, `tooling`, `production-data` have `commitment === true`; `analysis`, `spike`, `artifact` have `commitment === false`; a custom type with `planning` in its phases has `true`; `BUILTIN_TYPES.every(t => !('commitment' in t))`.
- [ ] **Step 2: Run them.** `npx vitest run tests/config/schema.test.ts`. Expected: FAIL (unknown key `flow`).
- [ ] **Step 3: Implement.** `RawFlowSchema = z.strictObject({ wip: z.strictObject({ in_progress, in_review, awaiting_deployment }).prefault({}) })`, each limit `z.number().int().min(1).optional()`; `flow: RawFlowSchema.optional()` beside `quality`; the transform maps the three keys to camelCase. Add `'backlog'` to `Status`, the label, and `'backlog'` first in `STATUS_ORDER` (`src/engine/status.ts`).
- [ ] **Step 4: Failing tests for the board** in `tests/github/board.test.ts`:
  - The existing test that pins the Status option list (`describe('desiredFields')`) stays as it is and passes: without `flow` the list has no `Backlog`.
  - With `flow`: the Status options are `['Backlog', 'Ready', 'In progress', 'Blocked', 'Paused', 'In review', 'Awaiting deployment', 'Done']`.
  - `resolveFieldIds`, `flow` on, board without the option: rejects with a `BoardError` whose message contains `Status: Backlog` and `sdlc board ensure`.
  - `resolveFieldIds`, `flow` off, board has an option named `backlog` (lower case): the returned map has `status.options.Backlog` set to that option's id. (Review Focus 4)
  - `resolveFieldIds`, `flow` off, board has no such option: resolves, and `'Backlog' in map.status.options` is false. (Review Focus 4)
  - `planBoardChanges` with `flow` on and a board that has the seven old options: one option to add, `Backlog`.
- [ ] **Step 5: Implement in `src/github/board.ts`.** `desiredFieldEntries` leaves `STATUS_LABELS.backlog` out of the Status options unless `cfg.flow !== undefined`, and then carries it on the entry as an option that is mapped when the board has it and never reported missing. `buildFieldMap` maps such an option when present. `coversDesired` stays about the wanted options only.
- [ ] **Step 6: Fix what the new status breaks.** `npm run typecheck`; every `Record<Status, ...>` gets its `backlog` entry. In `tests/core/projection.test.ts` add: a state with status `backlog` projects `fields.status === 'Backlog'` and `issueOpen === true`. In `tests/engine/status.test.ts` update the expected `byStatus` keys: `backlog` is first and empty.
- [ ] **Step 7: Run.** `npx vitest run tests/config tests/github/board.test.ts tests/core/projection.test.ts tests/engine/status.test.ts tests/commands/status.test.ts`, then `npm run typecheck`. Expected: PASS.
- [ ] **Step 8: Commit.** `feat: flow config block, backlog status and its board option (#40)`

### Task 2: The rules in the state machine and the edit guard

**Files:**
- Modify: `src/core/types.ts`, `src/core/stateMachine.ts`, `src/core/edits.ts`
- Test: `tests/core/stateMachine.test.ts`, `tests/core/edits.test.ts`

**Interfaces:**
- Consumes: `TaskTypeDef.commitment` (Task 1).
- Produces, in `src/core/types.ts`:
  ```ts
  // TaskState gains:
  /** When the task was pulled past the commitment point; cleared by `reopened`. Absent in state written before it existed. */
  pulledAt?: string;
  // TaskEvent gains:
  | { kind: 'task_pulled'; agent?: string }
  // GapRule gains: 'task-not-started'
  ```
- Produces, in `src/core/stateMachine.ts`:
  ```ts
  export function newTask(input: { issue: number; type: TaskTypeDef; summary: string; now: string; backlog?: boolean }): TaskState;
  /** True while the task's phase is in the type's list and not after `planning`; false for a type without `planning`. */
  export function beforeCommitment(state: Pick<TaskState, 'phase'>, type: TaskTypeDef): boolean;
  ```
- Produces, in `src/core/edits.ts`: `EditVerdict` rule union gains `'task-not-started'`.

Test helpers to add at the top of `tests/core/stateMachine.test.ts`:

```ts
const committed = (id: string): TaskTypeDef => ({ ...typeDef(id), commitment: true });
const publishPlan: TaskEvent = { kind: 'stage_published', phase: 'planning', needsApproval: true };
const approvePlan = (at: number): TaskEvent => ({ kind: 'stage_approved', phase: 'planning', approval: approval(ts(at)) });
/** A feature task of a type with a commitment point, Ready: plan published at 10, approved at 20. */
const readyFeature = (): TaskState =>
  drive(committed('feature'), fresh('feature'), [{ kind: 'phase_started', phase: 'planning' }, 5], [publishPlan, 10], [approvePlan(20), 20]);
```

- [ ] **Step 1: Failing tests**, one `describe('the commitment point')`. Messages are matched with `toThrow(/.../)` on the quoted part.

  | Test | Arrange | Assert |
  |---|---|---|
  | a backlog task starts in Backlog | `newTask({ ..., backlog: true })` | `status === 'backlog'`, `waitingOn === 'none'`, `phase === 'intake'` |
  | starting a phase takes a task out of Backlog | backlog task, `phase_started` `brainstorming` | `status === 'in_progress'`, `waitingOn === 'agent'` |
  | a Backlog task refuses publish, handoff and evidence | each of `stage_published`, `review_handoff`, `evidence_added`, with `typeDef('feature')` (no commitment) | throws `/is in Backlog: start a phase first/` |
  | the plan approval makes the task Ready | `readyFeature()` | `status === 'ready'`, `waitingOn === 'none'`, `phase === 'planning'`, `pulledAt === undefined` |
  | without a commitment point the approval is as today | same steps with `typeDef('feature')` | `status === 'in_progress'`, `waitingOn === 'agent'` |
  | an approval of another phase does not make it Ready | commitment type; publish and approve `brainstorming` only | `status === 'in_progress'` |
  | a type without planning is never Ready | `{ ...typeDef('analysis'), commitment: false }`; publish and approve `analysis` | `status === 'in_progress'` |
  | a second approval brings a task back to Ready | `readyFeature()`, then `stage_published` `brainstorming` with `needsApproval: true` at 30, then `stage_approved` `brainstorming` at 40 | after the publish `status === 'paused'`; after the approval `status === 'ready'` |
  | a new plan revision takes the task out of Ready | `readyFeature()`, `stage_published` `planning` with `needsApproval: false` at 30 | `status === 'in_progress'`, `waitingOn === 'agent'`, `stages.planning.approval === undefined` |
  | a phase cannot be started on a Ready task | `readyFeature()`, `phase_started` for `planning` and for `implementation` | both throw `/is Ready: pull it with "sdlc task pull 7"/` |
  | the pull moves a Ready task into implementation | `readyFeature()`, `{ kind: 'task_pulled', agent: 'claude/lead' }` at 50 | `status === 'in_progress'`, `phase === 'implementation'`, `waitingOn === 'agent'`, `pulledAt === ts(50)`, `agent === 'claude/lead'` |
  | a pull without an agent leaves the agent text alone | `readyFeature()`, `{ kind: 'task_pulled' }` | `agent === ''` |
  | without a commitment point a Ready task moves on with a phase start | `readyFeature()`, then `phase_started` `implementation` applied with `typeDef('feature')` (`flow` turned off) | `status === 'in_progress'`, `phase === 'implementation'` |
  | the pull needs a commitment point | Ready state, `task_pulled` applied with `typeDef('feature')` | throws `/has no commitment point/` |
  | the pull needs an approved plan | commitment type, task in `planning`, plan published and not approved | throws `/is not Ready/` |
  | a task cannot be pulled twice | pull, then pull again | throws `/was pulled already/` |
  | the transitional case can be pulled | a state built with `typeDef('feature')` up to an approved plan (status `in_progress`), then `task_pulled` with `committed('feature')` | `phase === 'implementation'`, `pulledAt` set |
  | the gate refuses implementation without a pull | that same transitional state, `phase_started` `implementation` with `committed('feature')` | throws `/has not been pulled/` |
  | the gate refuses a handoff without a pull | same state, `review_handoff` | throws `/has not been pulled/` |
  | a task past planning is not gated (Review Focus 1) | a state built with `typeDef('feature')` and `phase_started` `implementation`; then `phase_started` `verification` with `committed('feature')` | `phase === 'verification'` |
  | a merge is recorded without a pull | transitional state after a `review_handoff` made with `typeDef('tooling')`, then `pr_merged` with `committed('tooling')` | no throw; `prs[0].mergeSha` set |
  | a pulled task moves on freely | pulled state, `phase_started` `verification`, then `review_handoff` | `status === 'in_review'` |
  | a checkpoint cannot move a Backlog or Ready task | on each: `checkpoint` with `currentStep: 'x'` is applied; with `status: 'in_progress'`, and with `waitingOn: 'owner'`, throws `/a checkpoint cannot change its status or who it waits on/` |
  | a reopen clears the pull | pulled `tooling` task driven to done, then `reopened` | `pulledAt === undefined` |
  | a type whose last phase is planning (Review Focus 5) | custom type `{ id: 'plan-only', label: 'Plan only', phases: ['intake', 'planning'], endsOn: 'merge', requiresBeforeReview: [], targetsRequired: false, commitment: true }`, Ready, `task_pulled` | `phase === 'planning'`, `pulledAt` set, `status === 'in_progress'`; then `review_handoff` does not throw |
  | `beforeCommitment` | feature type | true for `intake`, `brainstorming`, `planning`; false for `implementation`, `review`; false for every phase of `analysis`; false for a phase the type does not list |

  The existing `newTask` test stays as it is: without `backlog` the state has no new key.

- [ ] **Step 2: Run.** `npx vitest run tests/core/stateMachine.test.ts`. Expected: FAIL (`task_pulled` is unknown, `backlog` is not an input).
- [ ] **Step 3: Implement in `src/core/stateMachine.ts`.** Messages, with `N` the issue:
  - Backlog refusals: `#N is in Backlog: start a phase first with "sdlc stage start N <phase>"`.
  - A phase on a Ready task of a type with a commitment point: `#N is Ready: pull it with "sdlc task pull N", or publish its plan again`.
  - The gate (`phase_started` into a phase after `planning`, and `review_handoff`, when `type.commitment`, no `pulledAt`, and `beforeCommitment`): `#N has not been pulled: an approved plan makes it Ready, then run "sdlc task pull N"`.
  - `stage_approved`: after recording the approval, Decision 3 decides between `ready` with `waitingOn: 'none'` and today's `in_progress` with `waitingOn: 'agent'`.
  - `stage_published` on status `ready`: `paused` and owner with `needsApproval` (as today), else `in_progress` and agent.
  - `task_pulled`: refuses without `type.commitment` (`task type "<id>" has no commitment point: start its phases with "sdlc stage start"`), with `pulledAt` set (`#N was pulled already`), and unless the status is `ready` or `in_progress`, the task is before the commitment point and `stages.planning.approval` exists (`#N is not Ready: its plan needs the owner's approval first`). Then sets `pulledAt` to `now`, the phase after `planning` when the type has one, `in_progress`, agent, and `agent` when given.
  - `checkpoint` on `backlog` or `ready` with `status` or `waitingOn`: `#N is in Backlog: a checkpoint cannot change its status or who it waits on` (or `is Ready`).
  - `reopened` deletes `pulledAt`.
- [ ] **Step 4: Failing tests for the edit guard** in `tests/core/edits.test.ts`:
  - Backlog, any type: `{ allowed: false, rule: 'task-not-started' }`, text contains `` `sdlc stage start 7 <phase>` ``. Also for `analysis`, where edits are otherwise always allowed.
  - Ready, type with a commitment point: `rule: 'task-not-started'`, text contains `` `sdlc task pull 7` ``.
  - Ready, type without one: text contains `` `sdlc stage start 7 <phase>` `` and not `task pull`.
  - A pulled task in `implementation`: allowed.
  - A done task still answers `task-done` (the done check stays first).
- [ ] **Step 5: Implement in `src/core/edits.ts`**, after the done check. Texts: `#N is in Backlog; start it with \`sdlc stage start N <phase>\` before changing files for it`, `#N is Ready; pull it with \`sdlc task pull N\` before changing files for it`, `#N is Ready; start its next phase with \`sdlc stage start N <phase>\` before changing files for it`. Follow the compile errors to every place that lists the edit rules (`src/hooks/policy.ts`, `src/commands/hook.ts`) and add the new rule there, with the same handling as `plan-not-approved`.
- [ ] **Step 6: Run.** `npx vitest run tests/core tests/hooks tests/commands/hook.test.ts`, then `npm run typecheck`. Expected: PASS.
- [ ] **Step 7: Commit.** `feat: Ready, the pull and the gate in the state machine (#40)`

### Task 3: Filing to the backlog, the label, and what keeps it true

**Files:**
- Modify: `src/tracker/types.ts`, `src/github/githubTracker.ts`, `src/install/provision.ts`, `src/commands/task.ts`, `src/commands/context.ts`, `src/engine/reconcile.ts`, `src/commands/hook.ts`, `tests/support/fakeTracker.ts`, `README.md`
- Test: `tests/commands/taskFlow.test.ts`, `tests/github/githubTracker.test.ts`, `tests/engine/reconcile.test.ts`, `tests/commands/hook.test.ts`, `tests/install/provision.test.ts` (or the file that tests `ensureLabels`)

**Interfaces:**
- Consumes: `newTask({ backlog })`, `cfg.flow`.
- Produces, in `src/tracker/types.ts`:
  ```ts
  /** On the issue of a task that is in Backlog; the task state is the truth, the label lets a scan leave such issues out. */
  export const BACKLOG_LABEL = 'sdlc:backlog';
  // TrackedTask gains:
  /** The names of the labels on the issue when it was read. */
  labels: string[];
  // ScanOptions gains:
  /** Leave out issues labelled `sdlc:backlog`, before their comments are read. */
  skipBacklog?: boolean;
  ```
- Produces, in `src/commands/task.ts`: `taskNew(ctx, input)` where `input` gains `backlog?: boolean`.
- Produces, in `src/engine/reconcile.ts`: action kind `'task_label'`.

- [ ] **Step 1: Failing tests for the tracker.**
  - `tests/support/fakeTracker.ts`: `toTrackedTask` fills `labels`; `scanTasks({ skipBacklog: true })` leaves out issues with the label, compared without regard to case.
  - `tests/github/githubTracker.test.ts`, with `fakeGh`: a scan with `skipBacklog` over two open issues, one labelled `SDLC:Backlog`, makes no comments call for the labelled one and returns one tracked task (Review Focus 2); without the option both are read; `getTask` and the scan fill `labels`. The `gh issue list` and `gh issue view` scripts now ask for the `labels` field.
- [ ] **Step 2: Implement.** `labels` joins `ISSUE_FIELDS` and the fields `getTask` reads; rows are filtered in code, never with a search qualifier.
- [ ] **Step 3: Failing tests for `task new --backlog`** in `tests/commands/taskFlow.test.ts`, with `flowCfg: Config = { ...cfg, flow: { wip: {} } }`:
  - Creates the issue with labels `['sdlc:task', 'type:feature', 'sdlc:backlog']`; the state is `backlog`, phase `intake`, waiting on `none`; the board field `status` is `Backlog`.
  - With `--issue` (adoption): `setLabels` adds the three labels; same state.
  - Without `flow`: rejects with `--backlog needs a "flow" block in sdlc.config.yaml; add it and run "sdlc board ensure"`, and creates no issue.
  - CLI: `task new --type feature --title T --summary S --backlog` prints `Created #1 in Backlog: <url>`.
  - `stageStart(ctx, issue, 'brainstorming')` on that task: status `in_progress`, and the issue no longer has the label.
  - A `/cancel` of a Backlog task through `applyApproval` works and removes the label.
- [ ] **Step 4: Implement.** `taskNew` and `adoptIssue` take `backlog`. In `persist` (`src/commands/context.ts`), after `saveAndSync`: when the loaded state was `backlog`, the next is not, and the task's labels hold the label, one `trackerStep('setLabels', ...)` removes it, with the same "state is saved; run `sdlc reconcile`" hint. `labelSpecs` (`src/install/provision.ts`) adds `{ name: 'sdlc:backlog', color: 'c5def5', description: 'In the backlog: filed, not started' }` only when `cfg.flow` is set; test both. Register `--backlog` on `task new` ("file the task in the backlog: nothing starts until a phase is started on it") and mention it in the README's line for `task new`.
- [ ] **Step 5: Failing test for `task set-type`:** a Ready `feature` task changed to `tooling` has status `in_progress`, waiting on `agent`; a Backlog task changed to `bugfix` stays `backlog`.
- [ ] **Step 6: Implement** in `taskSetType`.
- [ ] **Step 7: Failing tests for `reconcile`** in `tests/engine/reconcile.test.ts`:
  - A Backlog task without the label: action `task_label` with detail `+sdlc:backlog`, and the label is on the issue; on a dry run the action is reported and nothing is written.
  - A task in progress that carries `SDLC:Backlog`: action `task_label` with detail `-sdlc:backlog`; the label is gone, and no second label was added (Review Focus 2).
  - A Backlog task with the label: no `task_label` action.
  - An owner's `/cancel` comment on a Backlog task is applied: the task is done, cancelled.
  - Under a config with `flow`, an owner's `/approve` comment on a task paused with a published plan gives status `ready`, waiting on `none` (the third approval route; the other two are tested in Task 5).
- [ ] **Step 8: Implement** `applyBacklogLabel` in `reconcileTask`, after the events and before `project`, only when `opts.only === 'all'`; a failure is an `error` action, as in `applyPartialLabels`.
- [ ] **Step 9: Failing test for the prompt hook** in `tests/commands/hook.test.ts`: off a task branch, with one paused task that waits for an approval and one Backlog task, the reminder names the paused task, and the tracker was asked with `skipBacklog: true` (spy on `scanTasks`).
- [ ] **Step 10: Implement** in `waitingDecisions` (`src/commands/hook.ts`).
- [ ] **Step 11: Run.** `npx vitest run tests/commands tests/engine tests/github tests/install tests/docs`, then `npm run typecheck`. Expected: PASS.
- [ ] **Step 12: Commit.** `feat: task new --backlog and the sdlc:backlog label (#40)`

### Task 4: `sdlc task pull`

**Files:**
- Create: `src/core/flow.ts`
- Modify: `src/commands/task.ts`, `README.md`
- Test: `tests/core/flow.test.ts`, `tests/commands/taskPull.test.ts`, `tests/outbox/outbox.test.ts` (or the file that tests `QUEUEABLE_COMMANDS`)

**Interfaces:**
- Consumes: `beforeCommitment`, the `task_pulled` event, `cfg.flow`, `scanTasks`, `commitLoaded`, `saveAndSync`, `expectedOf`.
- Produces, in `src/core/flow.ts`:
  ```ts
  type Types = ReadonlyMap<string, TaskTypeDef>;
  type Item = { issue: number; state: TaskState };
  export type WipColumn = 'inProgress' | 'inReview' | 'awaitingDeployment';
  export const WIP_COLUMN_LABELS: Record<WipColumn, string>; // 'In progress', 'In review', 'Awaiting deployment'
  export interface WipCount { column: WipColumn; count: number; limit?: number; issues: number[] }
  /** Decision 4. False when the type is unknown. */
  export function holdsSlot(state: TaskState, type: TaskTypeDef | undefined): boolean;
  /** Always the three columns, in the order above; `issues` ascending. */
  export function wipCounts(tasks: readonly Item[], types: Types, flow: FlowConfig): WipCount[];
  /** Ready tasks of a type with a commitment point: oldest plan approval first, then the lower issue; an approval time that cannot be read sorts last. */
  export function readyQueue<T extends Item>(tasks: readonly T[], types: Types): T[];
  /** The issues that must give their slot back: the slot holders ordered by `pulledAt` (none first, then the lower issue), past the first `limit`. */
  export function pullLosers(tasks: readonly Item[], types: Types, limit: number): number[];
  ```
- Produces, in `src/commands/task.ts`:
  ```ts
  export type PullResult = { pulled: number; state: TaskState } | { pulled: null };
  export function taskPull(ctx: CommandContext, input: { issue?: number; agent?: string }): Promise<PullResult>;
  ```

- [ ] **Step 1: Failing tests** in `tests/core/flow.test.ts`. Build states with `newTask` and `applyEvent`, types with `{ ...def, commitment: true }`.
  - `holdsSlot`: true for a pulled task in `implementation` with status `in_progress`, `blocked`, `paused`; false for a task in `planning` not pulled; false for `in_review`, `awaiting_deployment`, `done`, `ready`, `backlog`; false for an `analysis` task in `analysis`; false for a `production-data` task with `finalMergedAt` set and status `paused`; true for a task in `implementation` with no `pulledAt` (Review Focus 1); true for the plan-only custom type after its pull (Review Focus 5); false for an unknown type.
  - `wipCounts` with `{ wip: { inProgress: 3 } }` over two slot holders (#30, #33), one `in_review` (#12), none awaiting: `[{ column: 'inProgress', count: 2, limit: 3, issues: [30, 33] }, { column: 'inReview', count: 1, issues: [12] }, { column: 'awaitingDeployment', count: 0, issues: [] }]`. In review and Awaiting deployment count every type.
  - `readyQueue`: #43 approved at second 10 and #41 at second 20 give `[43, 41]`; equal times give the lower issue first; a Ready task whose `stages.planning.approval.at` is `'not a date'` is last (Review Focus 3); a Ready task of a type without a commitment point is left out.
  - `pullLosers` with limit 2: holders pulled at 10 (#30), 20 (#33), 30 (#35) give `[35]`; a holder with no `pulledAt` (#31) and two pulled give the later pulled one; equal `pulledAt` on #33 and #35 gives `[35]`; within the limit gives `[]`.
- [ ] **Step 2: Implement `src/core/flow.ts`.**
- [ ] **Step 3: Failing tests** in `tests/commands/taskPull.test.ts`, with the `setup()` pattern of `taskFlow.test.ts` and a helper that drives a task to Ready through `taskNew`, `stageStart`, `stagePublish`, `applyApproval`:
  - Without `flow`: rejects with `task pull needs a "flow" block in sdlc.config.yaml`.
  - Two Ready tasks, #1 approved after #2: `taskPull(ctx, {})` gives `{ pulled: 2 }`; #2 is `in_progress` in `implementation` with `pulledAt`; the board field `status` of #2 is `In progress`; #1 is still Ready.
  - A named issue: `taskPull(ctx, { issue: 1 })` pulls #1 although #2 is older.
  - `agent: 'claude/lead'` is written to the state.
  - Nothing Ready: `{ pulled: null }`, and nothing is written.
  - A named issue that is not Ready (in `brainstorming`): rejects with `/#\d+ is not Ready/`. A named issue the scan does not have: `#99 is not an open tracked task`. A named issue of type `analysis`: `/has no commitment point/`.
  - The transitional case: a task whose plan was approved under a config without `flow` (status `in_progress`, phase `planning`) is pulled when named, and is not chosen when no issue is named (Review Focus 1).
  - In progress full: limit 1, one pulled task #1, Ready #2: rejects with exactly `Not pulled: In progress is full (1 of 1): #1.`; #2 is still Ready and no state was written.
  - In review full (limit 1, one task `in_review`) and Awaiting deployment full (limit 1) each refuse on their own; two full columns are joined with `; ` in the order In progress, In review, Awaiting deployment.
  - A column without a limit never refuses: `flow: { wip: {} }` with ten slot holders pulls.
  - The race: limit 1, Ready #1 and #2. Spy on `tracker.scanTasks`: before the second call returns, write a pulled state for #2 whose `pulledAt` is earlier than #1's. `taskPull(ctx, { issue: 1 })` rejects with `Not pulled: another pull took the last In progress slot (1 of 1); #1 is Ready again.`; the state of #1 deep-equals the state read by the first scan; its board `status` is `Ready`.
  - The race, won: the same with #2's `pulledAt` later than #1's: #1 stays pulled.
  - The second scan fails (`failNext('scanTasks')` after the write): the pull stands, and `err` holds a line that starts `warning: the limit could not be checked after the pull`.
  - No second scan without `wip.inProgress`: `scanTasks` is called once.
  - CLI: `task pull` prints `Pulled #2: In progress, Implementation`; with nothing Ready prints `No task is Ready.` and leaves `process.exitCode` unset; `--json` prints the `PullResult`; a refusal sets exit code 1.
  - `isQueueable('task pull')` is false.
- [ ] **Step 4: Implement `taskPull` and register `task pull [issue]`** with `--agent <text>` and `--json`. Order: the `flow` check; one scan (Decision 6); the choice (named issue, else `readyQueue(...)[0]`); the limits (`wipCounts`, refuse when `count >= limit` for any column with a limit); `commitLoaded` with `task_pulled`; then, only when `wip.inProgress` is set, the second scan and `pullLosers`. A loser writes the first scan's state back with `saveAndSync`, expecting the state comment the second scan read. No `queueArgv`.
- [ ] **Step 5: README.** Add `task pull` to the command list.
- [ ] **Step 6: Run.** `npx vitest run tests/core/flow.test.ts tests/commands tests/docs tests/outbox`, then `npm run typecheck`. Expected: PASS.
- [ ] **Step 7: Commit.** `feat: sdlc task pull with work-in-progress limits (#40)`

### Task 5: `sdlc status` and the next-step lines

**Files:**
- Modify: `src/engine/status.ts`, `src/commands/status.ts`, `src/commands/context.ts`, `src/commands/approve.ts`, `src/commands/hook.ts`, `src/hooks/session.ts`
- Test: `tests/engine/status.test.ts`, `tests/commands/status.test.ts`, `tests/commands/taskFlow.test.ts`, `tests/commands/hook.test.ts`, `tests/hooks/session.test.ts`

**Interfaces:**
- Consumes: `wipCounts`, `readyQueue`, `WIP_COLUMN_LABELS`, `WipCount` (Task 4).
- Produces, in `src/engine/status.ts`: `StatusReport.wip?: WipCount[]` (Decision 11).
- Produces, in `src/commands/context.ts`: `export const readyHint = (issue: number): string` giving `#41 is Ready: pull it with "sdlc task pull 41"`.

- [ ] **Step 1: Failing tests for the report** in `tests/engine/status.test.ts`:
  - With `flow` and limits: `report.byStatus.ready` is in pull order (an older approval on the higher issue comes first); `report.wip` holds only the columns that have a limit, with counts and issues.
  - With `flow: { wip: {} }` and without `flow`: `'wip' in report` is false, and `byStatus.ready` is by issue number.
- [ ] **Step 2: Failing tests for the text** in `tests/commands/status.test.ts`, on a built report:
  - Sections come in the order Backlog, Ready, In progress; with `report.wip` set the Ready heading is `Ready, in pull order (2)`, without it `Ready (2)`.
  - The block, exactly:
    ```
    Work in progress
      In progress, past planning: 3 of 3, full
      In review: 1 of 5
      Awaiting deployment: 4 of 12
    ```
    It follows the status groups and comes before `Waiting on the owner`. A count above the limit reads `4 of 3, over the limit`. Without `report.wip` there is no block.
- [ ] **Step 3: Implement** both.
- [ ] **Step 4: Failing tests for the next-step lines.**
  - `tests/commands/taskFlow.test.ts`, CLI `approve` of a plan under `flowCfg`: the output is `#1: Ready, Planning, waiting on —` followed by a line `#1 is Ready: pull it with "sdlc task pull 1"`. Under `cfg` the output is the one line of today.
  - `tests/commands/hook.test.ts`, a typed `/approve` in the prompt under a config with `flow`: the line is `sdlc: recorded the owner's approve for #N (planning) from this prompt. #N is Ready: pull it with "sdlc task pull N".` (take the part before the hint from the existing test). Without `flow` the line is today's.
  - `tests/hooks/session.test.ts`: for a Ready task and a config with `flow`, `sessionContext` has the extra line `#N is Ready: pull it with \`sdlc task pull N\`.`; for a config without `flow`, or a task that is not Ready, it has not.
- [ ] **Step 5: Implement.** The hint is added where the state returned by the approval has status `ready`.
- [ ] **Step 6: Run.** `npx vitest run tests/engine tests/commands tests/hooks`, then `npm run typecheck`. Expected: PASS.
- [ ] **Step 7: Commit.** `feat: status shows the backlog, the Ready queue and the limits (#40)`

### Task 6: Instructions, skills and docs

**Files:**
- Modify: `src/render/instructions.ts`, `templates/instructions/block.md`, `templates/skills/sdlc-task-tracking/SKILL.md`, `docs/guide/board.md`, `docs/guide/task-lifecycle.md`, `docs/guide/how-it-works.md`, `docs/guide/configuration.md`, `docs/guide/cli-reference.md`, `docs/guide/faq.md`, `docs/guide/control-and-safety.md`, `README.md`, `CHANGELOG.md`
- Create: `tests/golden/instructions/flow/` (written by the golden run)
- Test: `tests/render/instructions.test.ts`

**Interfaces:**
- Produces, in `RenderData`: `/** A `flow` block is configured: tasks can be filed to a backlog, and an approved plan is pulled. */ flow: boolean` (`cfg.flow !== undefined`).

- [ ] **Step 1: Failing tests** in `tests/render/instructions.test.ts`, with `const FLOW = '\nflow:\n  wip:\n    in_progress: 3\n';` beside `QUALITY`:
  - `renderData(full(FLOW)).flow` is true; `renderData(full()).flow` is false.
  - `blockText(full(FLOW))` contains each sentence of Step 2; `blockText(full())` contains neither `task pull` nor `--backlog`.
  - `skill('sdlc-task-tracking', full(FLOW))` contains `sdlc task pull` and `Not pulled:`; without `flow` it contains neither.
  - Goldens: `it.each(HARNESSES)('%s: with a flow block (golden)', ...)` writing `instructions/flow/<harness>`.
  - The existing test that every `sdlc ...` span in the templates is a real command with real options also runs over `full(FLOW)`.
- [ ] **Step 2: Templates.** In `templates/instructions/block.md`, inside `{{#if flow}}`:
  - Under "Starting work", a new bullet: ``- Work the owner wants filed and not started: add `--backlog` to `sdlc task new`, then do nothing else on it. It starts later with `sdlc stage start <issue> <phase>`.``
  - Under "Phases and approvals", after the paragraph about owner decisions: ``An approved plan makes the task Ready. Pull it with `sdlc task pull <issue>`: that is the only way into implementation, and it is refused while a work-in-progress limit is reached. When it is refused, stop and tell the owner which column is full; never start implementation another way. Asked to take the next task, run `sdlc task pull`: it takes the Ready task whose plan was approved first.``
  In `templates/skills/sdlc-task-tracking/SKILL.md`, inside `{{#if flow}}`, a section "Backlog, Ready and pull": the three commands (`task new ... --backlog`, `stage start` to begin a Backlog task, `task pull [<issue>] [--agent <name>]`), the two refusal lines quoted from Task 4 and what to do on each (stop, tell the owner), and that edits are refused for a Backlog or Ready task.
- [ ] **Step 3: Goldens.** `UPDATE_GOLDEN=1 npx vitest run tests/render`, then `git status --short tests/golden`: only `tests/golden/instructions/flow/` is new, and no existing golden file changed.
- [ ] **Step 4: Docs.** Write each from the code as it now is:
  - `board.md`: the Statuses table (Backlog; Ready is set by a plan approval when `flow` is on), that the Backlog column is added last and is dragged to the left once, "How the commands move a card", the `sdlc status` section with the limits block.
  - `task-lifecycle.md`: the route with the commitment point (the diagram and steps 1, 3, 4), filing to the backlog, what a refused pull means.
  - `configuration.md`: the `flow` key with the example of the spec; turning it on (every `sdlc` that reads the repository must be this version or newer, `kit_ref` included; then `sdlc board ensure`); turning it off; a row in "Changing the config later"; that `reconcile` takes about three calls per open task, Backlog tasks included.
  - `cli-reference.md`: `task new --backlog`, `task pull`.
  - `faq.md`: the column order answer names Backlog.
  - `control-and-safety.md`: the edit rule `task-not-started`, and that the pull is enforced by `sdlc` in both modes.
  - `how-it-works.md`: the list of statuses.
  - `CHANGELOG.md`, under Unreleased, Added: the `flow` block, `task new --backlog`, `task pull`, the limits in `sdlc status`; Changed: `sdlc status --json` has `byStatus.backlog`.
- [ ] **Step 5: Run the whole gate.** `npm run typecheck && npm test && npm run build`. Expected: PASS.
- [ ] **Step 6: Commit.** `docs: instructions, skills and guide for backlog, Ready and pull (#40)`

## Corrections made during execution

- **Task 2, `stage_published` on a Ready task** (found by the task review, ruled by the controller): Step 3 said a publish without `needsApproval` gives `in_progress` for any phase. Only a publish of `planning` does; a publish of another phase without `needsApproval` leaves the task Ready. With `needsApproval` every publish gives `paused`, as before. The first wording let a non-plan publish lift the edit guard without a pull. Commit `0ba45ca`; the spec's sentence is corrected to match.
- **Task 5, the Ready group with `flow` and no limit** (found by the implementer): Step 1 said that with `flow: { wip: {} }` `byStatus.ready` is by issue number. It is in pull order whenever `flow` is set, limits or not, because `sdlc task pull` takes the oldest approval first in both cases; only a config without `flow` lists the group by issue number. The heading stays `Ready (N)` without limits (Decision 10: the text sees only `report.wip`). Commit `d319888`.
- **Final review, a task that awaits the pull** (found by the whole-branch review and the security review, ruled by the controller): the rules of Task 2 hung on the status `ready`. A publish of another phase with `--needs-approval`, a `task set-type` or a checkpoint took a Ready task out of that status with its plan approval intact, and the edit guard then allowed edits without a pull. Now "plan approved, not pulled, before the commitment point" is one condition (`awaitsPull`): `phase_started` and the edit guard refuse on it whatever the status. Commit `1523060`.
- **Final review, a board-sync failure after the pull's own write** (Task 4): the pull stood but the command rethrew before the check after the write. It now warns that the task is pulled and runs the check. Commit `727cb51`.
- **Final review, Decision 4** (security review): a pulled task holds its slot whatever its type is now; before, a type change to a type without a commitment point freed the slot. Commit `da64b99`.
- **After the handoff, the type change into a commitment type** (parked by the controller at the final review, decided by the owner on 2026-12-08): `task set-type` from a type without a commitment point into one with it kept a phase after `planning` without a plan approval or a pull. Now such a task, when it was not pulled, goes back to the new type's first phase, In progress, waiting on the agent, with a warning; a task already past `planning` in its old type, and a pulled task, keep their phase. Commits `6198ba8`, `20c6e62`, `1f1bef2`.
- **PR review, the write-back after a lost race** (Task 4): it could erase a change made by another writer between the pull's write and the second scan. Now it writes back only while the scanned state is what the pull wrote; otherwise the pull stands with an error that says In progress is over its limit. Commit `598df50`.
