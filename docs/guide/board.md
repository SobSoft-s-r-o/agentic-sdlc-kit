# The board

The board is where you see all the agents' work at a glance. This page covers what `init` sets up on it, what each field means, which command moves a card where, how to read `sdlc status` in the terminal, and how to read the flow numbers of `sdlc status --flow`.

The board is a normal GitHub Projects (v2) board, owned by your organization or user account. `sdlc` writes it. You can read, filter and comment on it, but do not move cards by hand: the next write or `reconcile` puts them back where the task state says.

![The Board view: one column per status](../images/board-03-in-review.png)

## Statuses

`init` adds five options to the built-in Status field: Ready, Blocked, Paused, In review and Awaiting deployment. Todo, In Progress and Done already exist. GitHub keeps the existing options first, so the columns appear in the order Todo, In Progress, Done, Ready, Blocked, Paused, In review, Awaiting deployment. You can reorder the columns in the view.

With a `flow` block in the config, Backlog is a sixth option, added by `sdlc board ensure` (see [`flow`](configuration.md#flow)). On a board that already has the other options, `ensure` only appends, so the Backlog column comes last. Drag it to the left once. `sdlc` matches options by name, not position.

| Status | Meaning | Typical cause |
|---|---|---|
| In progress | The agent is working on a phase | `stage start`, an approval |
| Paused | A result waits for your decision | `stage publish --needs-approval` |
| Blocked | The agent cannot go on | `task checkpoint --status blocked` |
| In review | A PR is handed over to you | `review handoff` |
| Awaiting deployment | Merged; a deploy target is still pending | the merge of a final PR, for types that end on a deploy |
| Done | The task ended; the issue is closed | merge, deploy record, `/accept`, `/ran` or `/cancel` |
| Backlog | Filed, not started | `task new --backlog` |
| Ready | The plan is approved; the task waits to be pulled | your approval of the plan |

Backlog and Ready are set only when the config has a `flow` block. Your approval of a plan makes a task Ready only for a task type with a `planning` phase, and `task pull` takes it from Ready into implementation. Without `flow`, Ready is an option for your own use that no `sdlc` command sets, and no command files a task in Backlog.

**Feature groups.** With a `flow` block a feature group (see [Task lifecycle](task-lifecycle.md#feature-groups)) is on the board too, as a card that has a Status and none of the other fields: a group has no phase, type, steps or targets. Its Status follows its members: In progress while a member has not merged, Awaiting deployment when every member is awaiting deployment or done, Done when every member is done (cancelled members are left out). `sdlc group new` puts the card on the board, and the next full `sdlc reconcile` sets and keeps its Status. The issue carries the label `sdlc:group`, which `sdlc board ensure` creates with the `flow` block.

## Fields

| Field | Filled from |
|---|---|
| Status | the task's status |
| Phase | the current phase: Intake, Brainstorming, Planning, … |
| Task type | Feature, Bug fix, Tooling, Analysis, Production data, Artifact, Spike, or a custom type |
| Waiting on | Owner, Agent, External or — |
| Summary | the one-line summary from `task new --summary` |
| Current step, Next step | the agent's last `task checkpoint` |
| Pending targets | deploy targets not yet deployed |
| Agent | who is working on it, for example `claude/developer` |
| Last update | when the state last changed |
| Start, Target date | created for your own planning; `sdlc` does not fill them |

Open a card to see the issue, the state comment and the fields side by side:

![A card's side panel: the state JSON and the fields Phase, Task type, Waiting on, Summary](../images/board-05-item-fields.png)

The "Backlog" pill in the panel header is GitHub's own issue field, not one the kit sets; the kit's status is the **Status** field. With a `flow` block the Status field has a Backlog option too.

## Views

| View | Layout | Shows |
|---|---|---|
| Board | board, columns by Status | everything |
| In flight | table, newest update first | every task that is not Done |
| Awaiting deployment | table, grouped by Pending targets | what is merged but not deployed |
| Waiting on owner | table | what needs you: designs, plans, PRs, results to accept |

![The In flight view](../images/board-06-in-flight-view.png)

In the demo the table views were created with GitHub's default columns. Add Phase, Waiting on and the kit's other fields with *View → Fields* if you want them as columns.

## How the commands move a card

The demo task from [Task lifecycle](task-lifecycle.md), card by card:

| Command | Status | Phase | Waiting on |
|---|---|---|---|
| `task new` | In progress | Intake | Agent |
| `stage start 3 brainstorming` | In progress | Brainstorming | Agent |
| `stage publish 3 brainstorming --needs-approval` | Paused | Brainstorming | Owner |
| owner `/approve`, recorded | In progress | Brainstorming | Agent |
| `stage start 3 planning` … `implementation` … `review` | In progress | each phase | Agent |
| `review handoff 3 --pr 5` | In review | Review | Owner |
| `merge 3 --pr 5` instead of the handoff, with `agent_when_green`: auto-merge is on | In review | Review | External |
| owner merges, or GitHub does after `merge`; `reconcile` | Awaiting deployment | Delivery | External |
| `deploy record --target web --sha <commit>` | Done (issue closed) | Delivery | — |

With a `flow` block the route changes at the plan. A task can start in Backlog, and your approval of the plan makes it Ready until it is pulled:

| Command | Status | Phase | Waiting on |
|---|---|---|---|
| `task new --backlog` | Backlog | Intake | — |
| `stage start 3 brainstorming` … `planning`, the design approved on the way | In progress | each phase | Agent |
| `stage publish 3 planning --needs-approval` | Paused | Planning | Owner |
| owner `/approve` of the plan, recorded | Ready | Planning | — |
| `task pull 3` | In progress | Implementation | Agent |

The rows after that, from `review handoff 3 --pr 5` on, are the same as above. The task leaves Backlog with the first `stage start`, and its issue loses the label `sdlc:backlog`. A pull is refused while a work-in-progress limit is reached, and the card stays in Ready.

![The design waits for approval: Paused](../images/board-02-paused.png)

![Merged, not yet deployed: Awaiting deployment](../images/board-04-awaiting-deployment.png)

## `sdlc status`

The terminal view of the same board. It is read-only and creates nothing:

![sdlc status: tasks grouped by status, and what waits for sync](../images/board-01-status.png)

It lists tasks by status, what waits on you, what is stale (awaiting deployment, or paused on the agent, for longer than `--stale-days`, default 7), issues that are not tracked, what `reconcile` would change, what waits for `sdlc sync`, and worktrees that no live task needs. Ask your agent "what is the status?" and it answers from this, without creating a task.

With a `flow` block, Backlog comes first among the groups, and Ready lists the tasks in pull order: the task with a checked plan that was approved first is at the top, and `sdlc task pull` takes from the top. A Ready line ends with the size and risk of the plan's Ready block (`size M, risk low`). A Ready task whose plan has no checked block comes after the others and ends with `plan not checked: publish it again`: a pull passes over it until the agent publishes its plan again and you approve it. When `flow` sets a limit, the Ready heading reads `Ready, in pull order (2)`, and a block follows the groups:

```text
Backlog (2)
  #44 Export to CSV (feature, Intake, 3d)
  #45 Login redirect loops (bugfix, Intake, 1d)
Ready, in pull order (2)
  #41 Add search (feature, Planning, 2d, size M, risk low)
  #43 Dark mode (feature, Planning, 0d, plan not checked: publish it again)
In progress (4)
  ...

Work in progress
  In progress, past planning: 3 of 3, full
  In review: 1 of 5
  Awaiting deployment: 4 of 12
```

The block lists only the columns that have a limit, and appears as soon as one limit is set, also when no task is tracked. A column at its limit reads `full`, and one over it reads `over the limit` (`4 of 3, over the limit`). The In progress group counts every task with that status, preparation included. Its limit counts only work past planning: a task that was pulled (it keeps its slot if its type is changed later), or that was already past planning when `flow` was turned on, that is In progress, Blocked or Paused and whose final PR is not merged. In review and Awaiting deployment count every task with that status. Without a limit the Ready group is still in pull order, but its heading stays `Ready (2)` and there is no block.

With a `flow` block, a `Groups (<n>)` section lists each open feature group after the tasks and the work-in-progress block: its progress and how many of its members have merged (awaiting deployment or done), with the cancelled ones counted apart. A closed group is not listed, and the section is left out when no group is open:

```text
Groups (2)
  #40 Search overhaul: in progress (2/3, 1 cancelled)
  #47 Dark mode: awaiting deployment (2/2)
```

`sdlc status --json` has `byStatus.backlog`, and with a limit a `wip` list: the column, its count, its limit and its tasks. With a `flow` block it also has `groups`, the open groups with their members. A task summary has the optional fields `size` and `risk` when the task's plan has a stored Ready block, whatever the task's status.

For how long work takes and how much gets done, not where each task is now, see [Flow numbers](#flow-numbers).

## Flow numbers

`sdlc status` shows where each task is. `sdlc status --flow` shows whether work flows: how long a task takes from the request to Done, how long from the pull to the merge, how long a merged task waits for its deploy, how many tasks get done each week, and how much time goes to waiting on others. It is read-only, makes one scan of the tasks on GitHub and prints only the flow block, not the normal status.

```bash
sdlc status --flow              # the last 30 days
sdlc status --flow --days 90    # the last 90 days
sdlc status --flow --json       # the same numbers for a script
```

This is the block for a window of 30 days (`--days` sets another):

```text
Flow, last 30 days (2026-11-13 to 2026-12-13)

Lead time:       median 3.2d, 85% 6.0d, n=9
Cycle time:      median 1.4d, 85% 2.9d, n=8
Wait for deploy: median 18.0h, 85% 2.1d, n=7, 1 clamped

Throughput: 2.1 per week
  2026-W46: 1
  2026-W47: 2
  2026-W48: 1
  2026-W49: 3
  2026-W50: 2

Blocked now:
  #61 Choose the export format (blocked for 2.5d, waiting on owner)
  #58 Run the data fix (blocked for 7.5h, waiting on external)
  #47 Move the billing job (blocked for an unknown time, waiting on owner)

Time blocked: 3.5d over 6 tasks, unknown for 3
Cancelled: 1

Note: Done time taken from the issue's close time for 3 of the tasks above.
Note: 1 done task has no readable done time and is not counted.
```

### What each number means

| Number | Starts | Ends | A task counts when |
|---|---|---|---|
| Lead time | the task's issue is created (a task filed in Backlog starts there) | the task is Done | it was completed, not cancelled, and became Done in the window |
| Cycle time | `sdlc task pull` pulled it into implementation | its final PR merged, which is the start of Awaiting deployment | it was pulled, was not cancelled, and its final PR merged in the window. It need not be Done yet |
| Wait for deploy | its final PR merged | the task is Done | its type ends on a deploy (`feature` and `bugfix`, or a custom type with `ends_on: deploy`), it was completed, and became Done in the window |

- **The window** is the last `--days` days up to now, both ends included. A task counts when the end of its span is inside it: the Done time for lead time, wait for deploy and throughput, the merge time for cycle time. A task Done a day before the window starts is not counted, however long it took.
- **The statistics** are the median, the 85th percentile and `n`, the number of tasks the line is computed from. The 85th percentile is by nearest rank: sort the `n` durations from shortest and take the one at position `ceil(0.85 * n)`. At least 85% of the tasks took that long or less. With few tasks it is the longest one or close to it, so read it together with `n`. With no task the line says `no tasks`.
- **A length of time** is days with one decimal (`3.2d`), or hours when it is under a day (`18.0h`).
- **`1 clamped`** says that one of the durations would have been negative, because the two times come from clocks that disagree (the machine of the agent and GitHub). A negative duration counts as 0. The line shows `clamped` only when there was one.
- **Cycle time needs a pull.** The pull time is recorded by `sdlc task pull`, so a task that was never pulled (no `flow` block, or a type with no commitment point) is in no cycle time. A reopened task leaves cycle time too, until it is pulled and its final PR is merged again: reopening clears both times. A type with no PR (`analysis`, `spike`) has no final merge, so it is left out of cycle time and of the wait for deploy by that rule, not by its name. A type that does not end on a deploy (`tooling`, for one) has no wait for deploy.
- **Throughput** is the completed tasks that became Done in the window, per ISO week (Monday to Sunday, UTC), oldest first, and the average per week: the number of tasks divided by `days / 7`, with one decimal. A week in which no task became Done shows 0. The first and the last week are usually partial.
- **Blocked now** lists every task whose status is Blocked, whatever the window: the longest blocked first, those blocked for an unknown time last. It says how long the task has been blocked, and on whom it waits (`owner`, `agent` or `external`; nothing when it waits on no one).
- **Time blocked** is the time the completed tasks that became Done in the window spent blocked, in total (`3.5d over 6 tasks`). A cancelled task is not in it. A task that was never blocked counts as a task with 0. `unknown for 3` counts the tasks whose time blocked is not recorded. The tasks and the unknown ones together are the completed tasks done in the window.
- **Cancelled** counts the cancelled tasks that ended in the window. They are in no other number: not in the durations and not in throughput. A cancelled task whose Done time cannot be read is counted nowhere.
- **Untracked issues**, those with the `sdlc:task` label but no readable state, are in no number: the flow numbers are about the tasks the kit tracks.

### Unknown is not 0

A time the state does not hold is shown as unknown. It is never counted as 0, so a number never looks more exact than it is.

- **Time blocked** is recorded for tasks created with this version. A task created before it has no record and none is started for it, so its time blocked stays unknown, even if it is blocked later. It is counted in `unknown for <n>`, and in Blocked now it reads `blocked for an unknown time`. `sdlc status --flow` does not guess it from GitHub's issue events, which would cost a call per task and give only an estimate.
- **The Done time** of a task that became Done before this version is not in its state. The flow numbers take the issue's close time instead, and say how many tasks they did that for: `Note: Done time taken from the issue's close time for 3 of the tasks above.` `reconcile` closes the issue, and can do it later than the deployment, so these tasks look a little slower than they were. A completed task whose Done time cannot be read from either place is in no number that needs it, and a second note says how many. A Done time after now (the clock of GitHub is a little ahead of yours) counts as now: the task is in the window.
- **A start that is missing** (an issue with no creation time, a task with no pull time) leaves that task out of that one duration. `n` is the count of what was measured.

### Where the times come from

The state of each task is the hidden comment on its issue (see [How it works](how-it-works.md)). `sdlc` records these times in it, and the optional fields are absent from a state written before them, which stays valid:

- `pulledAt` and `finalMergedAt`: the pull and the merge of the final PR.
- `doneAt`: when the task became Done, completed or cancelled. It is the time of the event that ended the task, as `sdlc` learned it. `reconcile` applies a deployment at the time GitHub made it (a release at its publish time), a merge at its merge time and an owner's comment at its time, so for a task that ends on a deploy `doneAt` is normally the deployment time. A command such as `sdlc approve` uses the time it ran. Reopening a task removes `doneAt`.
- `blocked`: the periods in which the task was Blocked, each with `from`, `to` (absent while it lasts) and `waitingOn`. A period opens when the status becomes Blocked and closes when it leaves Blocked, at the time of the event that changes the status, whichever command or `reconcile` applies it. `sdlc task set-type` closes the open period too, when it takes a Blocked task back to In progress. A new task starts with an empty list, and the empty list is what says that the time blocked is known. A task keeps at most 20 periods, newest last. When an older one is pushed out, its length is added to `blockedMs`, so the total stays right.

The issue's creation and close times come from the same `gh issue list` call that reads the tasks for `sdlc status`, so they cost no new call.

### Options and what is read

| Option | Meaning |
|---|---|
| `--flow` | Print the flow numbers instead of the status. |
| `--days <n>` | The window: a whole number of days from 1 to 3650 (default 30). |
| `--json` | Print `{ "flow": { ... } }` instead of text. |

`--days` needs `--flow`, and `--flow` cannot be combined with `--all` or `--stale-days` (not even with the default value, once typed). A refusal exits with 1, before the config is read or anything is asked of GitHub.

`--flow` does one task scan: the open `sdlc:task` issues, and the closed ones that were *updated* since the first day of the window, so a little more than the window is read: a long-closed issue that got a comment or a label since then is read too, though it is in no number. It does not run the dry-run `reconcile`, read the groups or the worktrees, or look at the local queue, and it writes nothing. If GitHub cut the list of closed issues at its limit of 1000, the command fails with `gh issue list returned 1000 results, its limit of 1000; some may be missing`, instead of printing numbers that may leave tasks out. An update counts toward that limit as well as a close does, so a repository whose old issues keep being touched can reach it sooner than its closes alone would. A shorter `--days` reads fewer. `sdlc status` without `--flow` reads and prints what it did before.

With `--json` the durations are in milliseconds (`medianMs` and `p85Ms` are absent when `n` is 0). `days`, `from` and `to` are the window of the heading. The lines of the text are these fields: Lead time is `leadTime`, Cycle time `cycleTime`, Wait for deploy `deployWait`, Throughput `throughput`, Blocked now `blockedNow`, Time blocked `blockedTime`, Cancelled `cancelled`, the note about the close time `doneFromClosedAt` and the note about done tasks with no readable time `unknownDone`. `blockedNow` is sorted by issue number, where the text lists the longest blocked first:

```json
{
  "flow": {
    "days": 30,
    "from": "2026-11-13T12:00:00.000Z",
    "to": "2026-12-13T12:00:00.000Z",
    "leadTime": { "n": 9, "medianMs": 276480000, "p85Ms": 518400000, "clamped": 0 },
    "cycleTime": { "n": 8, "medianMs": 120960000, "p85Ms": 250560000, "clamped": 0 },
    "deployWait": { "n": 7, "medianMs": 64800000, "p85Ms": 181440000, "clamped": 1 },
    "throughput": { "weeks": [{ "week": "2026-W46", "done": 1 }, "..."], "averagePerWeek": 2.1 },
    "blockedNow": [
      { "issue": 47, "title": "Move the billing job", "waitingOn": "owner" },
      { "issue": 58, "title": "Run the data fix", "sinceMs": 27000000, "waitingOn": "external" },
      { "issue": 61, "title": "Choose the export format", "sinceMs": 216000000, "waitingOn": "owner" }
    ],
    "blockedTime": { "totalMs": 302400000, "tasks": 6, "unknown": 3 },
    "cancelled": 1,
    "doneFromClosedAt": 3,
    "unknownDone": 1
  }
}
```

(The weeks of `throughput` are shortened here: `--json` prints them all. `sinceMs` is absent for a task whose blocked time is unknown, like #47.)

Next: [Control and safety](control-and-safety.md)
