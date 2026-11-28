# The board

The board is where you see all the agents' work at a glance. This page covers what `init` sets up on it, what each field means, which command moves a card where, and how to read `sdlc status` in the terminal.

The board is a normal GitHub Projects (v2) board, owned by your organization or user account. `sdlc` writes it. You can read, filter and comment on it, but do not move cards by hand: the next write or `reconcile` puts them back where the task state says.

![The Board view: one column per status](../images/board-03-in-review.png)

## Statuses

`init` adds five options to the built-in Status field: Ready, Blocked, Paused, In review and Awaiting deployment. Todo, In Progress and Done already exist. GitHub keeps the existing options first, so the columns appear in the order Todo, In Progress, Done, Ready, Blocked, Paused, In review, Awaiting deployment. You can reorder the columns in the view.

| Status | Meaning | Typical cause |
|---|---|---|
| In progress | The agent is working on a phase | `stage start`, an approval |
| Paused | A result waits for your decision | `stage publish --needs-approval` |
| Blocked | The agent cannot go on | `task checkpoint --status blocked` |
| In review | A PR is handed over to you | `review handoff` |
| Awaiting deployment | Merged; a deploy target is still pending | the merge of a final PR, for types that end on a deploy |
| Done | The task ended; the issue is closed | merge, deploy record, `/accept`, `/ran` or `/cancel` |
| Ready | Ready to be picked up | an option for your own use; no `sdlc` command sets it |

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

The "Backlog" pill in the panel header is GitHub's own issue field, not one the kit sets; the kit's status is the **Status** field.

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
| owner merges; `reconcile` | Awaiting deployment | Delivery | External |
| `deploy record --target web --sha <commit>` | Done (issue closed) | Delivery | — |

![The design waits for approval: Paused](../images/board-02-paused.png)

![Merged, not yet deployed: Awaiting deployment](../images/board-04-awaiting-deployment.png)

## `sdlc status`

The terminal view of the same board. It is read-only and creates nothing:

![sdlc status: tasks grouped by status, and what waits for sync](../images/board-01-status.png)

It lists tasks by status, what waits on you, what is stale (awaiting deployment, or paused on the agent, for longer than `--stale-days`, default 7), issues that are not tracked, what `reconcile` would change, what waits for `sdlc sync`, and worktrees that no live task needs. Ask your agent "what is the status?" and it answers from this, without creating a task.

Next: [Control and safety](control-and-safety.md)
