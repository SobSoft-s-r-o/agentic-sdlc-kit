# Flow numbers: `sdlc status --flow` (#50)

Step 5 of the Kanban analysis #37. Design approved in conversation by the owner on 2026-12-13; this document writes it down.

## Why

With steps 1 to 4, agents take a Ready task to Awaiting deployment on their own, and releases ship in batches. The owner then manages flow, not individual tasks. They need to see whether work flows, where it waits and how much gets done, without counting issues by hand. Kanban's standard numbers answer that: lead time, cycle time, the wait for a deploy, throughput and blocked work.

## Goals

- `sdlc status --flow` reports, for a window of recent days:
  - **Lead time:** from the task's creation (Backlog) to Done.
  - **Cycle time:** from the pull (`pulledAt`) to Awaiting deployment (`finalMergedAt`).
  - **Wait for deploy:** from `finalMergedAt` to Done.
  - **Throughput:** tasks done per week.
  - **Blocked:** how many tasks are blocked now, and the time tasks spent blocked.
- Each duration shows the median, the 85th percentile and the number of tasks it was computed from.
- `--json` gives the same numbers for a machine.
- The numbers are exact for tasks recorded after this change and filled from GitHub for older ones.

## Non-goals

- No charts, no cumulative flow diagram, no forecasting. Text and JSON only.
- No time per phase (Brainstorming, Planning, ...).
- No read of an issue's timeline or events from GitHub: it costs a call per task and gives only an estimate.
- No change to the board, to WIP limits or to how a task moves.

## Anti-goals

- A number that looks exact but is not: an unknown time is reported as unknown, never as zero.
- More GitHub reads for `sdlc status` without `--flow`.

## Data

### What the state already has

| Time | Field |
|---|---|
| Pulled | `pulledAt` |
| Ready (plan approved) | `stages.planning.approval.at` |
| Final PR merged, start of Awaiting deployment | `finalMergedAt` |

### New fields on the task state

- `doneAt?: string`: when the task became `done` (completed or cancelled). Set in one place for every event whose result is `done`, from the `now` that `applyEvent` already receives. Cleared by `reopened`. That `now` is the event's own time where the kit learns it from GitHub: reconcile applies a deployment at its `createdAt` (a release at its `publishedAt`), a merge at `mergedAt` and an owner comment at its `createdAt`; `sdlc approve` and other CLI commands use the current time. So for a deploy-ended task `doneAt` is normally the deployment time.
- `blocked?: { from: string; to?: string; waitingOn: WaitingOn }[]`: blocked periods, newest last, capped like `gaps` (a cap is fine: the total time blocked is kept separately).
  - `newTask()` writes `blocked: []`. Periods are recorded only when the field exists, so the field doubles as the marker "tracked from creation": a task without it (written before this change, including one in flight at the upgrade) has an **unknown** time blocked, even if it is blocked later. A task with `blocked: []` and no periods was never blocked: its time blocked is 0.
  - A period opens when the status becomes `blocked`, and closes when it leaves `blocked`, both at the event's `now`.
  - `blockedMs?: number`: the total time of closed periods, kept when an old period is pushed out by the cap.
- Both are optional: state written before them stays valid, and parsing refuses a wrong type as it does for the other optional fields.

Where: one step at the end of `applyEvent` compares the old and the new status, so no event's own case needs to know about it.

### From GitHub, for older tasks

- `createdAt` and `closedAt` are added to the fields `gh issue list` already reads in the task scan (`ISSUE_FIELDS`). No new call.
- Creation: always the issue's `createdAt` (the state has no creation time).
- Done: `doneAt` when present; otherwise the issue's `closedAt` when the issue is closed and the task is `done`. `closedAt` is when reconcile closed the issue, which can be later than the deployment, so the output says how many Done times came from this fallback.
- Time blocked: from `blocked`/`blockedMs` when present; otherwise **unknown** for that task.

## Rules for each number

- **Window:** `--days N`, default 30. A task counts when its end time is in the window: Done for lead time, wait for deploy and throughput; `finalMergedAt` for cycle time.
- **Which tasks:**
  - Cancelled tasks count in none of the durations and not in throughput; their number is shown on its own line.
  - Cycle time counts tasks with both `pulledAt` and `finalMergedAt`. Types without a PR (`analysis`, `spike`) are left out by that rule, not by name.
  - Wait for deploy counts tasks whose type ends on a deploy and that reached Done.
- **Statistics:** median and 85th percentile (nearest rank) and `n`. With `n = 0` the line says "no tasks".
- **Throughput:** per ISO week in the window, oldest first, plus the weekly average.
- **Blocked:** the tasks blocked now, with how long (from the open period; "unknown" without one) and on whom. The total time blocked over tasks done in the window, with how many tasks had an unknown time.
- **Reads:** `--flow` runs its own report (`flowReport`), not `statusReport`: one task scan with closed tasks back to the window (`--days`), and none of the dry-run reconcile, groups or worktree reads. A closed-issue list the scan would cut (`assertNotCut`) fails the command with that error.
- **Output:** `--flow` prints only the flow block, never the normal status. `--json` prints `{ "flow": { ... } }`. `--flow` with `--all` or `--stale-days` is refused; `--days` without `--flow` is refused.

## Approaches considered

1. **Record new times and read GitHub's issue times for older tasks** (chosen by the owner). Exact from now on, and old tasks still get lead time, deploy wait and throughput.
2. Record new times only. Simpler, but the numbers start empty and the board's history is lost.
3. Reconstruct everything from GitHub's issue timeline. Works for every task, but costs a call per task and still guesses at blocked time.

## Left to the builder

- Names of the helper module and functions (`src/core/flowNumbers.ts` is a fair start).
- Exact text layout of the block, within the rules above.
- The cap for `blocked` periods (the same as `gaps` is fine).

## Calls I made

- `doneAt` is the event's time as `applyEvent` gets it (the deployment time for a deploy-ended task), and the `closedAt` fallback is flagged in the output.
- `blocked: []` from `newTask()` marks a task whose blocked time is known; tasks without it report unknown, never 0.
- Cancelled tasks are excluded from every number but shown as a count.
- The window is by end time, and `--days` widens the closed-issue read.
- `--flow` replaces the normal status output, with its own report and JSON shape.
