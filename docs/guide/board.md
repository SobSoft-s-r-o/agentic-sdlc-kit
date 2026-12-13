# The board

The board is where you see all the agents' work at a glance. This page covers what `init` sets up on it, what each field means, which command moves a card where, and how to read `sdlc status` in the terminal.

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

Next: [Control and safety](control-and-safety.md)
