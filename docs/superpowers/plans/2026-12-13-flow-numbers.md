# Flow numbers Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `sdlc status --flow [--days N] [--json]` reports lead time, cycle time, wait for deploy, throughput and blocked work from recorded and GitHub times.

**Architecture:**
- The state machine records `doneAt` and blocked periods in one step after every event.
- The task scan carries the issue's `createdAt` and `closedAt` from the `gh issue list` read it already makes.
- A pure module computes the numbers from scanned tasks.
- `flowReport` runs one scan back to the window, and the status command prints its block or JSON.

**Tech Stack:** TypeScript (Node >= 20), commander, vitest.

**Spec:** docs/superpowers/specs/2026-12-13-flow-numbers-design.md

## Global Constraints

- An unknown time is reported as unknown, never as 0 (spec anti-goal).
- `sdlc status` without `--flow` makes no new GitHub read and prints exactly what it printed before. Its JSON is unchanged.
- New state fields are optional. State written before them must still parse, and a wrong type is refused with the field named, like `lastUnsafeGapAt`.
- Statistics: the median, the 85th percentile by nearest rank (`ceil(0.85 * n)`-th smallest) and `n`. With `n = 0` the text says `no tasks`.
- The window is `--days N`, default 30, a positive integer. A task counts when its end time is within `[now - N days, now]`.
- ISO weeks are in UTC.
- Quality gate before handoff: `npm run typecheck`, `npm test`, `npm run build`.
- Existing goldens under `tests/golden/` stay byte-identical.

## Review Focus

1. **A task reopened after Done:** `doneAt` is cleared, and the task leaves the throughput until it is done again. Pinned in Task 2.
2. **A task blocked at the moment it is cancelled or finished:** the open period is closed at that event's time, never left open on a done task. Pinned in Task 2.
3. **A closed issue with a `done` state but no `doneAt` and no `closedAt`:** it is not counted, and it is reported in the unknown count. Pinned in Task 4.
4. **Negative durations from clock skew** (for example `pulledAt` after `finalMergedAt`): clamp them to 0 and count them, never print a negative. Pinned in Task 4.
5. **`--days` larger than the closed-issue list can hold:** the scan's cut-list error reaches the user unchanged. Pinned in Task 5.

---

### Task 1: State fields `doneAt`, `blocked`, `blockedMs`

**Files:**
- Modify: `src/core/types.ts` (TaskState), `src/core/stateComment.ts` (parse and validate), `src/core/stateMachine.ts` (`newTask` writes `blocked: []`).
- Test: `tests/core/stateComment.test.ts`, `tests/core/stateMachine.test.ts`.

**Interfaces:**
- Produces:
  - `export interface BlockedPeriod { from: string; to?: string; waitingOn: WaitingOn }`
  - TaskState gains `doneAt?: string`, `blocked?: BlockedPeriod[]` (newest last) and `blockedMs?: number`. `blockedMs` is the total of closed periods pushed out by the cap.
  - `export const MAX_BLOCKED_PERIODS = 20` in stateMachine.ts.

- [ ] **Step 1: Write the failing tests**
  - `newTask(...)` returns `blocked: []` and has no `doneAt` or `blockedMs`.
  - A state comment without the three fields parses, and they stay undefined.
  - A state comment with `doneAt: 5` is refused with `invalid "doneAt"`.
  - `blocked: [{ from: 1 }]` is refused with `invalid "blocked"`.
  - `blockedMs: -1` and `blockedMs: "x"` are refused with `invalid "blockedMs"`.
  - A valid `blocked` value round-trips through write and read.
- [ ] **Step 2: Run them** with `npx vitest run tests/core/stateComment.test.ts tests/core/stateMachine.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the types, the validation (follow the `gaps`/`lastUnsafeGapAt` code) and `newTask`. Update any golden or fixture that holds a new task's state only if a test proves it changes; say so in the report.
- [ ] **Step 4: Run** `npx vitest run tests/core` and `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: state fields for flow numbers (#50)`.

### Task 2: Record `doneAt` and blocked periods after every event

**Files:**
- Modify: `src/core/stateMachine.ts`.
- Test: `tests/core/stateMachine.flow.test.ts` (new).

**Interfaces:**
- Consumes the fields from Task 1.
- Produces `export function recordFlow(before: TaskState, after: TaskState, now: string): TaskState`.
  - `applyEvent` returns `recordFlow(state, next, now)`; every return path goes through it.
  - Rules:
    - `after.status === 'done'` and `before.status !== 'done'`: set `doneAt = now`.
    - Event `reopened`: delete `doneAt`.
    - `after.blocked !== undefined`:
      - Entering `blocked`: append `{ from: now, waitingOn: after.waitingOn }`.
      - Leaving `blocked`: set `to = now` on the open period.
      - Over `MAX_BLOCKED_PERIODS`: drop the oldest closed periods and add their duration to `blockedMs`. Unparseable times add 0 (superseded by a controller ruling during implementation: an unreadable dropped period deletes `blocked` and `blockedMs`, so the time blocked becomes unknown).
    - `before.blocked === undefined`: record nothing about blocking.

- [ ] **Step 1: Write the failing tests** (through `applyEvent` with real events: checkpoint to `blocked`, checkpoint back to `in_progress`, `cancelled` while blocked, completion through `accepted`/`pr_merged` for a tooling task, `reopened`):
  - `doneAt` equals the `now` passed for each ending event.
  - `reopened` clears `doneAt`.
  - The block, then the unblock, gives one period with `from`, `to` and `waitingOn: 'owner'`.
  - Cancelling while blocked closes the period at the cancel's `now`.
  - A state without `blocked` (a pre-change task) gets no periods.
  - 21 block/unblock pairs keep 20 periods, and `blockedMs` equals the dropped period's length.
  - A gap or checkpoint on a done task does not move `doneAt`.
- [ ] **Step 2: Run** `npx vitest run tests/core/stateMachine.flow.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `recordFlow` and wire it into `applyEvent`.
- [ ] **Step 4: Run** `npx vitest run tests/core tests/engine` and `npm run typecheck`. Expected: PASS. Existing tests that compare whole states may need `doneAt`; update their expectations only for that field.
- [ ] **Step 5: Commit** `feat: the state machine records done time and blocked periods (#50)`.

### Task 3: Issue created and closed times in the task scan

**Files:**
- Modify:
  - `src/tracker/types.ts` (TrackedTask);
  - `src/github/githubTracker.ts` (`ISSUE_FIELDS`, `IssueRow`, `toTrackedTask`);
  - `tests/support/fakeTracker.ts` (seed values).
- Test: `tests/github/githubTracker.test.ts` (or the scan test file that exists), `tests/support/fakeTracker*.test.ts`.

**Interfaces:**
- Produces TrackedTask fields:
  - `issueCreatedAt?: string`;
  - `issueClosedAt?: string`, only for a closed issue.
- FakeTracker accepts both per issue.
- `ISSUE_FIELDS` becomes `number,title,state,stateReason,labels,createdAt,closedAt`.

- [ ] **Step 1: Write the failing tests:**
  - The `gh issue list` args contain `createdAt,closedAt`.
  - A row with both fills the TrackedTask.
  - An open issue's `closedAt` (null or empty) leaves `issueClosedAt` undefined.
  - A non-string value leaves the field undefined.
- [ ] **Step 2: Run** the scan tests. Expected: FAIL.
- [ ] **Step 3: Implement** it. The call count stays the same.
- [ ] **Step 4: Run** `npx vitest run tests/github tests/support tests/engine` and `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: the task scan carries the issue's created and closed times (#50)`.

### Task 4: Flow numbers from scanned tasks

**Files:**
- Create: `src/core/flowNumbers.ts`.
- Test: `tests/core/flowNumbers.test.ts`.

**Interfaces:**
- Consumes TrackedTask (Task 3), the TaskState fields (Task 1) and the task type definitions (`endsOn === 'deploy'` tells a deploy-ended type).
- Produces:
  ```ts
  export interface Durations { n: number; medianMs?: number; p85Ms?: number; clamped: number }
  export interface FlowNumbers {
    days: number; from: string; to: string;
    leadTime: Durations; cycleTime: Durations; deployWait: Durations;
    throughput: { weeks: { week: string; done: number }[]; averagePerWeek: number };
    blockedNow: { issue: number; title: string; sinceMs?: number; waitingOn: WaitingOn }[];
    blockedTime: { totalMs: number; tasks: number; unknown: number };
    cancelled: number;
    doneFromClosedAt: number;
    unknownDone: number;
  }
  export function computeFlow(tasks: TrackedTask[], types: ReadonlyMap<string, TaskTypeDef>, now: string, days: number): FlowNumbers
  ```
  - Done time: `state.doneAt ?? issueClosedAt`, only for `status === 'done'`. The fallback is counted in `doneFromClosedAt`. A done task with neither time is counted in `unknownDone`.
  - Cancelled tasks (`outcome === 'cancelled'`) count only in `cancelled`, for those whose done time is in the window.
  - Lead time: from `issueCreatedAt` to the done time.
  - Cycle time: from `pulledAt` to `finalMergedAt`, with `finalMergedAt` in the window.
  - Deploy wait: from `finalMergedAt` to the done time, for completed tasks whose type ends on a deploy.
  - Time blocked, for completed tasks in the window:
    - with `blocked` present: `blockedMs` plus the closed periods;
    - otherwise: `unknown++`.
  - `blockedNow`: tasks with `status === 'blocked'`, `sinceMs` from the open period, otherwise undefined.
  - Throughput: one entry per ISO week (`YYYY-Www`) that overlaps the window, including weeks with 0, oldest first. `averagePerWeek` is done divided by `days / 7`, rounded to one decimal.

- [ ] **Step 1: Write the failing tests** with exact values for a fixed set of 8 tasks: a new-style feature, a pre-change feature with only `closedAt`, a cancelled task, a tooling task, an analysis task, a blocked-now task, a skewed task with `pulledAt` after `finalMergedAt`, and a done task with no time. Assert:
  - the median and p85 (with `n` = 1, 2 and 7 cases);
  - `clamped`, `doneFromClosedAt`, `unknownDone`;
  - the throughput weeks, including an empty week;
  - `blockedTime.unknown`;
  - tasks outside the window are left out.
- [ ] **Step 2: Run** `npx vitest run tests/core/flowNumbers.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `computeFlow` as a pure function. It calls no tracker and no clock.
- [ ] **Step 4: Run** it again. Expected: PASS.
- [ ] **Step 5: Commit** `feat: flow numbers from task times (#50)`.

### Task 5: `sdlc status --flow`

**Files:**
- Modify:
  - `src/engine/status.ts` (add `flowReport`);
  - `src/commands/status.ts` (options, refusals, describe);
  - `README.md` (status line, if the README test lists options).
- Test: `tests/commands/status.flow.test.ts` (new), `tests/engine/status.test.ts`.

**Interfaces:**
- Consumes `computeFlow` from Task 4.
- Produces:
  - `export async function flowReport(ctx: CommandContext, options: { days: number }): Promise<{ flow: FlowNumbers }>`. It makes one `scanTasks({ closedSince: now - days })` call and nothing else.
  - `export function describeFlow(report: { flow: FlowNumbers }): string`.
  - `--flow` and `--days <n>` on `sdlc status`.
- Refusals, made before any read:
  - `--days` without `--flow`: `--days needs --flow`.
  - `--flow` with `--all` or a `--stale-days` that differs from the default: `--flow cannot be combined with --all or --stale-days`. Commander gives the default, so detect an explicit value.
  - A bad `--days`: `Invalid --days "<v>" (expected a positive integer such as 30)`.
- Text layout:
  - a heading `Flow, last <N> days (<from date> to <to date>)`;
  - one line each for lead time, cycle time and wait for deploy: `median 3.2d, 85% 6.0d, n=7` (`no tasks` when `n = 0`; `, 1 clamped` when clamped);
  - `Throughput: 2.3 per week` followed by the weeks;
  - `Blocked now:` with each task;
  - `Time blocked:` with the total days over the tasks, and `unknown for <k>` when `k > 0`;
  - `Cancelled: <c>`;
  - a note when `doneFromClosedAt` or `unknownDone` is above 0.
  - Days print with one decimal; under a day, hours print with one decimal.

- [ ] **Step 1: Write the failing tests:**
  - `flowReport` makes exactly one `scanTasks` call with `closedSince = now - days`. Check it with the FakeTracker call log.
  - `sdlc status --flow` prints the block and no normal status sections.
  - `--json` prints `{ "flow": { ... } }`.
  - The three refusals print their exact texts, with no tracker call.
  - `sdlc status` without `--flow` is unchanged: its JSON keys are as before, and the call log is unchanged.
  - A cut closed-issue list makes the command fail with the scan's error.
- [ ] **Step 2: Run** `npx vitest run tests/commands/status.flow.test.ts tests/engine/status.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** it.
- [ ] **Step 4: Run** `npm run typecheck && npm test && npm run build`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: sdlc status --flow (#50)`.

### Task 6: Docs and CHANGELOG

**Files:**
- Modify:
  - `docs/guide/cli-reference.md` (`status --flow`, `--days`);
  - `docs/guide/board.md` or `docs/guide/task-lifecycle.md` (what each number means, and the unknown and fallback notes);
  - `CHANGELOG.md` `[Unreleased]` (Added: `sdlc status --flow`, the new state fields).
- Test: `tests/docs/flowNumbers.test.ts` (new). It checks that each doc contains `sdlc status --flow`, `--days`, `lead time`, `cycle time` and `85`, and that the CHANGELOG names #50.

- [ ] **Step 1: Write the failing docs test.** Run `npx vitest run tests/docs/flowNumbers.test.ts`. Expected: FAIL.
- [ ] **Step 2: Write the docs** from the code as it is.
- [ ] **Step 3: Run** `npm run typecheck && npm test && npm run build`. Expected: PASS.
- [ ] **Step 4: Commit** `docs: flow numbers (#50)`.
