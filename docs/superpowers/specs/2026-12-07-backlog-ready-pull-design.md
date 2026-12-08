# Backlog, Ready and pull: design

Task #40. Step 2a of the accepted analysis #37.

## Intent

The owner wants agents to work without them from an approved plan up to Awaiting deployment. That needs one clear line, Kanban's commitment point. Left of it the work is cheap and the owner decides everything: what is filed, the design, the plan. Right of it the agent runs alone, so the amount of started work has to be limited by a rule and not by the owner watching.

Today the line does not exist. Every task is In progress from the moment it is created. A request that should wait cannot be filed without looking like work. An approved plan flows straight into implementation, in any number of tasks at once. The status `ready` is on every board and nothing sets it.

This task adds the line: a task can wait in a **Backlog**, an approved plan makes it **Ready**, and the only way from Ready into implementation is `sdlc task pull`, which is refused while a work-in-progress limit is reached.

## Goals

- `sdlc task new --backlog` files a task without starting work on it.
- The owner's approval of the plan moves the task to Ready. That approval is the last thing the task needs from the owner before Awaiting deployment.
- `sdlc task pull [<issue>]` moves a Ready task into implementation. Without an issue it takes the task whose plan was approved first.
- Limits for In progress, In review and Awaiting deployment in the config. A pull is refused while any of them is reached.
- A task cannot reach implementation or review around the pull.
- `sdlc status` shows the Backlog, the Ready queue in pull order, and each limit with its count.
- The rendered instructions and skills tell agents to file to the backlog, to pull after an approval, and to stop when a pull is refused.
- A config without the new block behaves exactly as before.

## Non-goals

- The Definition of Ready, checked when the plan is approved (step 2b).
- The feature group of a task (step 2c, with the release object of step 4).
- A priority or a rank. The owner chose first-approved-first on 2026-12-07; a named issue overrides the order.
- A limit on preparation (design and planning).
- An override for a full column. The owner raises the limit in the config.
- An exclusive claim. Two sessions can still work on one task; the pull takes a slot, it does not lock the task.
- A command that gives a pulled task back. A task that stalls is continued or cancelled.
- Flow numbers and warnings about a task that sits in Ready (step 5).
- A `flow-manager` agent role.
- Changing this repository's own `sdlc.config.yaml`. The pinned `kit_ref` (v0.5.1) refuses an unknown key.

## Anti-goals

- An installation that did not turn the feature on notices it: a failing board sync, a changed instruction text, a new required step.
- A limit an agent can pass with an ordinary command (`stage start`, `review handoff`, `task checkpoint --status`).
- A fact that is not recorded because a task was not pulled. A merged PR and a deployment are recorded in every status.
- A backlog that makes the kit slow enough that the owner's approval reminder goes missing.

## Constraints

- Runtime dependencies stay `commander`, `yaml`, `zod`.
- The state machine stays a pure function of state, event, task type and time. It gets no config object; what it needs from the config travels on the resolved task type.
- The task state is one issue comment with `schema: 1`. New fields are optional, as `gates` and `gaps` are.
- The board's Status options are derived from `STATUS_LABELS` (`desiredFieldEntries`, `src/github/board.ts`). An option the kit wants and the board lacks makes every `syncFields` fail until `sdlc board ensure` runs. `ensureBoard` only appends options and never reorders them.
- All three approval routes (`sdlc approve`, the prompt hook, `reconcile` reading a comment) end in `applyEvent` case `stage_approved`. The rule lives there.
- GitHub gives no lock across issues. Two pulls of different tasks write different comments, so `writeState`'s optimistic check does not see the other pull.
- `scanTasks` is the only bulk read. It costs one comments call per open task. The prompt hook scans on every human prompt off a task branch, under a 6 second deadline.
- A kit older than this feature refuses a config with the new block (strict schema), and would fail on a status it does not know. So the feature is turned on only where every `sdlc` that reads the repository is new enough, including the pinned `kit_ref` of the reconcile workflow. The strict schema makes a mixed setup fail loudly at the first command.

## Approaches

1. **A gate in the state machine.** `backlog` and `ready` are real statuses. The step from planning to anything later needs the pull, and the state machine refuses it otherwise. It holds for every harness and for every command, because `sdlc` enforces it and not a hook.
2. **Advice only.** Labels, board columns and instruction text; no rule. Cheap, but an agent passes it with a plain `stage start`, so the limit promises nothing.
3. **Ready as a phase.** A new phase in each type's list. It changes the phases of every built-in type and of custom types in other people's configs, and a phase is not a place where a task waits.

The owner was shown 1 as my proposal on 2026-12-07 ("the pull is a hard gate") and did not object; I go with 1.

## Design

### Config

```yaml
flow:
  wip:
    in_progress: 3
    in_review: 5
    awaiting_deployment: 12
```

- The `flow` block turns the feature on. Without it nothing in this document applies, except where a line says so.
- `wip` and each of its three keys are optional. A missing key means no limit for that column. `flow: {}` gives the commitment point with no limits.
- Each limit is a whole number of at least 1.

### Which tasks have a commitment point

A task type has a commitment point when `flow` is set and the type has a `planning` phase. With the built-in types that is `feature`, `bugfix`, `tooling` and `production-data`. `analysis`, `spike` and `artifact` have no plan to approve; they work as today and are never Ready, never pulled and never counted as In progress work.

The resolved type carries this as one boolean (`commitment`), set where the type registry is built from the config. The state machine reads only that.

### Statuses

| Status | Label | Set by | Waiting on |
|---|---|---|---|
| `backlog` (new) | Backlog | `task new --backlog` | none |
| `ready` (exists, unused) | Ready | approval of the plan, for a type with a commitment point | none |

A task leaves Backlog when a phase is started on it (`sdlc stage start <issue> <phase>`), which is what `phase_started` already does. It leaves Ready by a pull, or by publishing its plan again.

### State

One new optional field: `pulledAt`, the time of the pull. The time a task became Ready is the plan's approval time, already in `stages.planning.approval.at`.

New event `task_pulled`, with an optional agent name. Rules, for a type with a commitment point unless a line says otherwise:

- **`stage_approved`** for the phase `planning`, on a task that was not pulled: status `ready`, waiting on `none`. Any other approval is as today.
- **`task_pulled`**: needs status `ready`, or the transitional case below. Sets `pulledAt`, starts the phase that follows `planning` in the type, status `in_progress`, waiting on the agent, and the agent name when one is given.
- **The gate.** `phase_started` into a phase after `planning`, from `planning` or an earlier phase, is refused on a task that was not pulled. So is `review_handoff` from `planning` or an earlier phase. The message names `sdlc task pull <issue>`.
- **`phase_started` on a Ready task** is refused for every phase, `planning` included: a task leaves Ready by a pull or by a new revision of its plan, never by restarting a phase.
- **A task that awaits the pull.** A task whose plan is approved, that was not pulled and is before the commitment point awaits the pull whatever its status says (Ready, or Paused after a publish with `--needs-approval`, or In progress after a checkpoint or a type change). `phase_started` is refused for it in every phase, the edit guard refuses edits, and `task_pulled` on it while it is Paused or Blocked says so. It moves on by the pull, by the owner's approval that makes it Ready again, or by a new revision of its plan. (Added after the final review on 2026-12-07: the rules hung on the status `ready`, and a publish of another phase with `--needs-approval` took a task out of that status with its plan approval intact, which lifted the edit guard without a pull.)
- **`stage_published`** on a Ready task: with `--needs-approval` it is Paused and waits on the owner, as today. A new revision of the plan without it puts the task back In progress in its phase: the revision has dropped the approval, so a Ready task always has an approved plan. A publish of another phase without `--needs-approval` leaves the task Ready, as such a publish leaves any status alone today. (Corrected during implementation on 2026-12-07: the first wording took a Ready task out of Ready on any publish, which lifted the edit guard without a pull.)
- **`checkpoint`** on a Backlog or Ready task records the steps and the agent text. A `--status` or `--waiting-on` there is refused. This holds for every type.
- **`stage_published`, `review_handoff` and `evidence_added`** on a Backlog task are refused: start a phase first. This holds for every type.
- **`reopened`** clears `pulledAt`. Approvals are cleared already, so a reopened task goes through the approval and the pull again.
- **Facts are never refused** for the lack of a pull: `pr_merged`, `targets_deployed`, `gap_recorded`, `gate_recorded`, `cancelled`.

**Tasks already in flight when `flow` is turned on.** A task past `planning` is not touched by the gate and counts as In progress work. A task still in `planning` or earlier whose plan was approved before the feature existed is In progress, not Ready; `sdlc task pull <issue>` accepts it when it is named, so it is not stuck. The automatic choice only looks at Ready tasks.

**`flow` turned off again.** No type has a commitment point, so the gate is gone and `stage start` moves a Ready task on as it moves any task. Backlog tasks still start with `stage start`.

**`sdlc task set-type`.** It writes the state without the state machine, so it gets its own rule: a Ready task whose type is changed goes back to In progress, waiting on the agent, because the change resets the phase and preparation starts again under the new type. A Backlog task stays in Backlog. A pulled task keeps its slot when its type is changed, also to a type without a commitment point (final review, 2026-12-07: without this a type change freed the slot while the work went on). A task that was not pulled, is moved into a type with a commitment point, and would keep a phase after `planning` there goes back to the new type's first phase, In progress, waiting on the agent, with a warning: its plan needs the owner's approval and a pull before implementation. A task that was already past the commitment point in its old type (work begun before `flow` was turned on) and a pulled task keep their phase. (Owner, 2026-12-08: closed in this PR. Before, such a task kept its phase past `planning` without a plan approval or a pull, and the limit counted it only after the fact; the first wording had called that accepted on the premise that "a weakening type change needs the owner's approval in enforce mode", which `weakensEnd` does not cover for these pairs.)

### `sdlc task new --backlog`

Creates the issue and the board item as today, with status `backlog`, the type's first phase, waiting on `none`, and the extra label `sdlc:backlog`. It also works with `--issue <n>` (adoption). It is refused without a `flow` block, because the board has no Backlog option then; the message says to add the block and run `sdlc board ensure`. It is not queued when GitHub is unreachable, like `task new`.

### `sdlc task pull [<issue>] [--agent <name>] [--json]`

1. Refused without a `flow` block.
2. Reads every open task with one scan.
3. The task: the named issue, which must be Ready (or the transitional case above) and of a type with a commitment point. Without an issue, the Ready task of such a type with the oldest plan approval; the lower issue number wins a tie. When nothing is Ready it prints `No task is Ready.` and exits 0.
4. Limits, each only when configured. The pull is refused when the count has reached the limit:
   - **In progress**: tasks of a type with a commitment point whose status is `in_progress`, `blocked` or `paused`, that were pulled or whose phase is after `planning`, and whose final PR has not merged (`finalMergedAt` is not set); a pulled task counts whatever its type is now. Preparation does not count. A blocked task counts: it still holds a slot. A `production-data` task that waits for the owner's `/ran` after its merge does not: the agent has nothing left to do on it.
   - **In review**: tasks with status `in_review`, of any type.
   - **Awaiting deployment**: tasks with status `awaiting_deployment`.
   The refusal names each full column, its count and limit, and the tasks in it, and exits 1:
   `Not pulled: In progress is full (3 of 3): #30, #33, #35.`
5. Applies `task_pulled` and writes the state, with the usual optimistic check on the task's own comment. When the state is written and the board sync after it fails, the pull stands: the command warns (`#41 is pulled, but the board was not updated`) and goes on to step 6.
6. **Check after the write**, only when `wip.in_progress` is set: scans again. If In progress is now over its limit, the counted tasks are ordered by `pulledAt` (tasks without one first, then the issue number), and the tasks past the limit lose. If this task is one of them, the command writes back the state it read in step 2, so the task is Ready exactly as before, and refuses. Otherwise it keeps the pull. This closes the usual race of two agents pulling at once: the later one goes back. It is a best effort: a write that takes longer than the other agent's write and second scan together can still leave one task too many, and `sdlc status` shows a column over its limit.
7. Prints `Pulled #41: In progress, Implementation`.

The command is never queued: a pull replayed later would act on a board that has changed.

`--agent` is optional. The slot is what the pull takes; the name is a note on the board until step 3 of #37 gives it a meaning.

### After an approval

Every route that records a plan approval for a type with a commitment point says what comes next: `sdlc approve` and the prompt hook's line end with `#41 is Ready: pull it with "sdlc task pull 41"`. The agent that got the approval pulls at once. When the pull is refused it stops and tells the owner which column is full.

The session-start line of a task branch whose task is Ready names the pull as the next step.

### Edit guard

`editsAllowed` refuses edits for a task in Backlog or Ready, in every type, and for a task that awaits the pull (plan approved, not pulled, before the commitment point) whatever its status, with a new gap rule `task-not-started`. The text names the next command: `sdlc stage start` for Backlog, `sdlc task pull` for Ready (or `sdlc stage start` when the type has no commitment point). As with the other edit rules, enforce mode blocks and observe mode warns and records a gap.

### Board

- `Backlog` is a wanted Status option only when `flow` is set. A board without `flow` is never asked for it, so nothing changes there.
- When the board has the option, the kit maps it whether or not `flow` is set, so turning `flow` off does not break the sync of a task that is still in Backlog.
- Turning `flow` on needs one `sdlc board ensure`: it adds the option and the `sdlc:backlog` label. Until then `sdlc doctor` reports the missing option with that fix, as it does for any missing option.
- The new option lands after Done, because options are only appended. The owner drags the column to the left once; the guide says so.

### The backlog label and what it saves

A Backlog task carries the label `sdlc:backlog`. The task state stays the truth; the label only lets a listing leave Backlog tasks out without reading each one.

- Set when the task is created in Backlog; removed by the command that takes the task out of Backlog, in its sync step. `reconcile` repairs it from the state in both directions.
- The prompt hook's scan for tasks that wait for a decision leaves labelled issues out. A Backlog task never waits for a decision, so the hook's cost does not grow with the backlog.
- The scan leaves them out in code: the issue listing also returns each issue's labels, and labelled issues are dropped before their comments are read. It does not use a search qualifier, because the search index can lag and a task that has just paused for an approval must not be missed.
- `task pull`, `sdlc status` and `reconcile` read everything: they need the true counts, the list, and the facts.
- `reconcile` treats a Backlog task like any open task (an owner's `/cancel` comment, an issue closed by hand, a merged PR, the board sync), so the hint after a failed sync stays true. The sweep gets longer with the backlog, about three calls per task; it runs in the background and has no deadline to miss. The guide says so.

A label that stays on a started task by mistake, or that someone with triage rights sets by hand, hides that task from the off-branch approval reminder, and from the choice a bare `/approve` makes there, until `reconcile` repairs it. The label never grants or changes anything: the state comment decides. On the task's own branch the hook reads the task directly and is not affected.

### `sdlc status`

Backlog and Ready are sections like the other statuses, Backlog first. Ready is listed in pull order. With limits configured a last block shows them:

```
Backlog (2)
  #44 Export to CSV (feature, Intake, 3d)
  #45 Login redirect loops (bugfix, Intake, 1d)
Ready (2), in pull order
  #41 Add search (feature, Planning, 2d)
  #43 Dark mode (feature, Planning, 0d)
In progress (4)
  ...
Work in progress
  In progress, past planning: 3 of 3, full
  In review: 1 of 5
  Awaiting deployment: 4 of 12
```

`In progress (4)` counts every task with that status, preparation included; the limit counts only work past planning, and the block says so. A column over its limit reads `4 of 3, over the limit`.

`--json` gains `byStatus.backlog` (always present, empty without the feature: an additive change) and, when `flow` sets a limit, a `wip` list with the count, the limit and the issues of each limited column.

### Instructions, skills, docs

- A render flag `flow`, like `gateCommand`. Without it the rendered block and skills are byte for byte what they are today; the existing golden sets prove it. A new golden set covers a config with `flow`.
- With the flag, the block says: file work that is not to start now with `--backlog` and do nothing else on it; an approved plan makes the task Ready; pull it with `sdlc task pull <issue>`; when the pull is refused, stop and tell the owner; never reach implementation another way; "take the next task" means `sdlc task pull`.
- `sdlc-task-tracking` gets the commands and the refusal texts.
- Guide pages: board (statuses, the Backlog column, views), task lifecycle (the route with the commitment point), configuration (the `flow` key, turning it on and off, the needed kit version), CLI reference, FAQ (column order), control and safety (the new edit rule). README command list. CHANGELOG.

## Left to the builder

- Names inside the code, and how `commitment` gets onto the resolved type without changing the shared built-in definitions.
- The exact wording of messages not quoted above.
- The name of the scan option that leaves labelled issues out.
- How the field cache learns the Backlog option id when `flow` is off and the board has the option.
- Whether writing the earlier state back in step 6 reuses `writeState` directly or goes through an event; the result must be the state read in step 2.
- Colour of the new board option and label.

## How it is verified

- State machine tests for each rule above, including: an approval of a phase other than `planning` does not make a task Ready; a type without `planning` is never Ready; the gate refuses `phase_started` and `review_handoff` and lets a task past `planning` through; a merge is recorded on a task that was not pulled; a reopen clears the pull.
- All three approval routes move a task to Ready (command, prompt hook, reconcile).
- `task pull`: the order with two Ready tasks, a named issue, nothing Ready, each limit refusing on its own, the transitional case, and the race (a concurrent pull appears between the write and the second scan: the later one is put back, the earlier one stays).
- Without `flow`: the wanted Status options are the list pinned today (`tests/github/board.test.ts`), the six existing golden sets are unchanged, `task new --backlog` and `task pull` are refused, an approval of a plan gives In progress as today.
- Board: `Backlog` is wanted with `flow`; a board that has it is mapped without `flow`.
- Reconcile: the label is repaired in both directions; an owner's `/cancel` comment on a Backlog task is applied.
- The prompt hook's scan does not read the comments of labelled issues.
- The In progress count leaves out a task whose final PR has merged.
- `task set-type` on a Ready task gives In progress; a restarted phase on a Ready task is refused.
- The templates' command check and the README command check pass with `task pull` and `--backlog` registered.
- The quality gate of this repository: `npm run typecheck`, `npm test`, `npm run build`.
