# Task lifecycle

This page follows one real task from request to deployment. It covers what the agent runs at each step, what appears on GitHub, where it stops for you, and how the task closes. It ends with the routes of all built-in task types.

The task: *"Add a multiply function"* to a small calculator, type `feature`, deployed to a target named `web`.

> **About the demo.** To keep the demo self-contained, one GitHub account played both roles: the agent's work and the owner's approvals and merge. So the screenshots show the same login everywhere. In a real setup, the agent writes under its own account listed under `agents:`, and you approve and merge under yours. See [Owner and agent accounts](control-and-safety.md#owner-and-agent-accounts).

## The route at a glance

```mermaid
flowchart LR
  R([Request]) --> IN[intake]
  IN --> BR[brainstorming]
  BR -->|"publish --needs-approval<br/>⏸ owner: /approve"| PL[planning]
  PL -->|"publish --needs-approval<br/>⏸ owner: /approve"| IM[implementation]
  IM --> VE[verification]
  VE --> RV[review]
  RV -->|"PR + review handoff<br/>⏸ owner: merge"| DE[delivery]
  DE -->|"owner deploys<br/>deploy record"| DONE([Done])
```

The phases only move forward. Each one is started with `stage start` and its result posted with `stage publish`. A result that needs your decision is published with `--needs-approval`. The task then **pauses** and waits on you, and the agent must not start the next phase.

With a `flow` block in the config the route has a commitment point at the plan. The work before it is yours to decide. A pull starts the work after it, and a limit can cap how much is started. A task type has a commitment point when it has a `planning` phase. The route then looks like this (see [`flow`](configuration.md#flow)):

```mermaid
flowchart LR
  R([Request]) -->|"task new"| IN[intake → brainstorming → planning]
  R -->|"task new --backlog"| BL([Backlog])
  BL -->|"stage start"| IN
  IN -->|"plan published --needs-approval<br/>⏸ owner: /approve"| RD([Ready])
  RD -->|"task pull<br/>refused while a limit is reached"| IM[implementation → verification → review]
  IM -->|"PR + review handoff<br/>⏸ owner: merge"| DE[delivery]
  DE -->|"owner deploys<br/>deploy record"| DONE([Done])
```

## 1. The request becomes a task

You ask your agent for the change in plain words. Before it brainstorms, diagnoses or edits anything, the agent creates the task. It picks the type itself, and you can correct it with `sdlc task set-type`. It then makes a worktree for the task and starts the first phase:

![task new, worktree start, stage start brainstorming, stage publish --needs-approval](../images/task-lifecycle-01-start.png)

- `task new` creates the issue with the labels `sdlc:task` and `type:feature`, writes the state comment, and puts a card on the board.
- `worktree start 3` creates `.worktrees/3-add-a-multiply-function` on the branch `task/3-add-a-multiply-function` from freshly fetched `main`. The task's work stays out of your main checkout.
- `stage start` moves the card to In progress and sets the Phase field.

With a `flow` block, work you want filed and not started is created with `task new --backlog` (or `task new --issue <n> --type <id> --backlog` for an existing issue). The card is in **Backlog**, waiting on no one, and the issue has the label `sdlc:backlog`. The agent does nothing else on it. The first `stage start <issue> <phase>` takes it out of Backlog, and the label goes.

## 2. Design, then wait for you

The agent works out the design (with Superpowers, the brainstorming skill) and publishes it on the issue as one readable comment:

![The design on the issue: Goal, Decision, Alternatives, Scope, Criteria, Approval; the card is Paused](../images/task-lifecycle-05-design-comment.png)

With `--needs-approval`, the task is now **Paused, waiting on Owner**. It appears in the board's *Waiting on owner* view:

![The board while the design waits for approval: the task sits in Paused](../images/board-02-paused.png)

## 3. You approve

You read the design and approve it in one of three ways:

- **Write it in your own words** in the agent's session, in any language: "schvaľujem", "ok, go ahead". The prompt hook tells the agent that #3 waits for your approval and which command records it; the agent records it as `prompt-judged`, with a quote of what you wrote, only when your message is a plain yes. Otherwise it asks again with the exact phrase to write.
- **Type `/approve` as the first line of your next prompt** in the agent's session. The prompt hook records it on the task of the current branch (or the task you name, `/approve 3`). Typing or writing in the session is the way to approve when the agent's `gh` runs under your own account, because then a comment cannot be told apart from the agent approving itself.
- **Comment `/approve`** as the first line of a comment on the issue. The agent records it with `sdlc approve 3 approve --comment-url <url>`, or `reconcile` picks it up by itself.

Then the same happens for the plan:

![approve, planning published with --needs-approval, approved again, implementation started](../images/task-lifecycle-02-approved.png)

Only a login listed under `owners` counts. In `enforce`, a comment from a login listed under `agents`, or from the PR's author, is refused; in `observe` it is recorded as unverified. An edited comment never counts. An approval must be newer than what it approves. Publishing a phase again creates a new revision and voids its earlier approval.

With a `flow` block, a plan reaches you only with a **Ready block**: a short piece of YAML that says what will be done and where, in a form `sdlc` can read. The agent puts it in the plan as a fenced block with the info string `sdlc-ready`:

````markdown
```sdlc-ready
acceptance:
  - multiply(a, b) returns the product of two numbers
  - the function is exported from the package
touch:
  - src/multiply.ts
  - tests/multiply.test.ts
tests: [unit]
targets: [web]
risk: low
size: S
```
````

All six fields are required. Two more keys, `group` and `inert`, are optional and go together: they say that the task is a member of a [feature group](#feature-groups).

| Field | Rule |
|---|---|
| `acceptance` | 1 to 30 non-empty strings, each at most 500 characters |
| `touch` | 1 or more repository-relative paths or globs, at most [`flow.ready.max_touch`](configuration.md#flow) (default 20), each at most 300 characters, no duplicates. Not absolute, no `..`, `.` or empty segment, no backslash, no leading `./`, no `:` in the first segment, no trailing `.` or space, at most two `**` segments. A glob uses only `*`, `?` and whole-segment `**`: no `!`, braces, brackets or trailing `/`. Not an entry that matches every file, such as `*`, `**`, `**/*`, `?*` or `.` |
| `tests` | 1 or more of `unit`, `integration`, `e2e`, no duplicates |
| `targets` | names of targets in `sdlc.config.yaml`. Empty only for a task type that needs no target, such as `tooling` |
| `risk` | `low`, `medium` or `high`, matched exactly, case included |
| `size` | `S` or `M`, matched exactly, case included. `L` is refused |
| `group` | Optional. The issue number of the task's feature group, a positive whole number, not a string |
| `inert` | `true` or `false`. Required when `group` is set, refused without it |

No string may contain a control character (line breaks and tabs included), a format character such as a zero-width space or a bidi mark, U+2028, U+2029 or a lone surrogate: `acceptance[1]: must not contain control or invisible characters`. A long item that spans lines is written with `>-`, which folds it into one line; `|` keeps the line feeds and is refused. The block may have at most 16,384 characters and 300 lines, and the checked record at most 16,000 characters as JSON. A longer one is refused with `the sdlc-ready block is too long (...)` or `the Ready block is too large to store (...)` and asks for a split.

The check sits at the publish, before you are asked. `sdlc stage publish 3 planning` reads the block first and refuses a plan with no block, more than one block, YAML that does not parse, or a field that breaks a rule. It lists every problem it finds in the fields, says that nothing was posted, and leaves the task as it was, so you are never asked to approve a plan that failed the check. For a plan that is too big it reads:

```text
#3: the plan's sdlc-ready block is not valid; nothing was posted:
  - touch[2]: "**" matches every file; name a directory or file
  - touch has 25 entries, more than flow.ready.max_touch (20)
  - size: L is too large for one task
Split the task: file the rest with "sdlc task new --backlog" and narrow this plan.
```

A problem quotes a value of the plan on one line, cut to 80 characters, and at most 20 problems are listed, then `… and <n> more`.

A plan of size `L`, or with more `touch` entries than `max_touch`, is too big for one task. The agent files the rest of the work in the Backlog, narrows the plan and publishes it again, so a task that is too big never becomes Ready. Every publish of `planning` is checked, with or without `--needs-approval`, in `observe` as well as `enforce`: this is a check of the data, not a hook. The checked block is stored with the plan, and the comment on the issue starts with a `#### Checked Ready block` section, right under its heading and before the plan's own text: the stored record as YAML, rendered by `sdlc`. That is what you approve. A plan that contains an HTML comment (`<!--`) or a line that is the heading `#### Checked Ready block` is refused at the publish, so the plan's text can neither hide that section nor imitate it.

Your approval of the plan then makes the task **Ready**, not In progress, for a task type with a `planning` phase. Ready means the plan is approved and nothing has been started. `sdlc approve` and the prompt hook tell the agent so with `#3 is Ready: pull it with "sdlc task pull 3"`, and a new session on the task's branch is told the same. Publishing the plan again voids its approval and takes the task out of Ready. `sdlc status` ends the line of a Ready task with its `size M, risk low`, so you see what a pull would commit to.

## 4. Implement, verify, hand over

With a `flow` block one step comes first: the agent pulls the task. `sdlc task pull 3` takes a Ready task into implementation: it becomes In progress, waiting on the agent. Without a number, `sdlc task pull` takes the Ready task with a checked plan that was approved first. That is what "take the next task" means. While a task is at `planning` or earlier and was not pulled, `stage start` into a later phase and `review handoff` are refused, so a pull is the only way in. Once its plan is approved, no `stage start` works until the pull, whatever status the task has: publish the plan again if it has to change. Changing the type does not get around this: `sdlc task set-type` sends a task that was not pulled back to the new type's first phase, with a warning, when the new type has a commitment point and the task's phase is past `planning` there (a spike at `delivery` moved to `feature`, say). It then needs its plan approved and a pull like any other. A task that was not pulled also loses the checked block of its plan when its type changes, with a warning, because the block was checked against the old type (`targets: []` is valid for `tooling`, not for `feature`): its plan is published again. A reopened task loses its block too. Work that was already past `planning` in its old type, begun before `flow` was turned on, keeps its phase.

A task whose plan has no checked block cannot be pulled. Its plan was published before `flow` was turned on, or by an older `sdlc`, or its type changed while the plan waited for your approval and you approved it after that (the type change dropped the block). If the task is Ready, `sdlc status` ends its line with `plan not checked: publish it again`, and a bare `sdlc task pull` passes over it, so it does not hold up the queue. When it is the only Ready task, the command says `No Ready task has a checked plan: publish its plan again (see sdlc status).` and exits 0. A pull of any such task by name is refused:

```text
#3 has no checked Ready block in its plan: publish the plan again (sdlc stage publish 3 planning --file <f> --needs-approval) and get the owner's approval
```

The agent publishes the plan again with a block, and you approve it again. The notices that tell the agent a task is Ready, the session start, the edit guard and the refusals of `stage start` and `review handoff` give the same advice, in place of `pull it with "sdlc task pull 3"`.

A pull can be refused. The agent then stops and tells you, and the task stays Ready:

```text
Not pulled: In progress is full (3 of 3): #30, #33, #35.
```

That says a column that has a limit in `flow.wip` is full. It names the column (In progress, In review or Awaiting deployment), its count, its limit and the tasks in it. Nothing is written. A slot is free again when a task moves on (a handoff, a merge, a deployment), or when you raise the limit in the config. Then the agent pulls again. With an In progress limit, when two agents pull at the same moment and only one slot is free, the later pull is put back and refused with `Not pulled: another pull took the last In progress slot (3 of 3); #41 is Ready again.` If someone else changed the task after the pull wrote it, it is not put back, so that change is not lost: the pull stands and the command says `#41 stays pulled although another pull took the last In progress slot (3 of 3): its state changed after the pull, so it was not put back to Ready.` In progress is then over its limit, and the agent tells you.

With the plan approved, the agent implements in the worktree. It writes the test first, then the code, in small commits. It runs the quality gate from the config, publishes the verification result, opens the pull request and hands it over:

![commit, verification with the quality gate, review, pull request, review handoff](../images/task-lifecycle-03-handoff.png)

With a `quality` block in the config, the agent runs `sdlc gate run --task <issue>` instead: it runs only the checks of the files the branch changed, records the result for the commit it tested, and `review handoff` then needs a passed run for the PR's head commit (see [`quality`](configuration.md#quality)).

The PR body links the task without closing it, and states the scope and targets:

```text
Related to #3
Scope: final
Targets: web
```

`Fixes`, `Closes` and `Resolves` are never used: the kit closes the issue itself when the task really ends. `Scope: partial` marks one PR of several. `review handoff` moves the task to **In review, waiting on Owner**.

![The pull request: Related to #3, Scope: final, Targets: web](../images/task-lifecycle-06-feature-pr.png)

![The board with the task In review](../images/board-03-in-review.png)

## 5. You merge, you deploy

You review the PR and merge it. The agent never merges, unless `merge_policy: agent_on_request` is set and you ask it to in that turn, or `merge_policy: agent_when_green` is set and the PR passes its recorded gates (see [With `agent_when_green`](#with-agent_when_green)). `reconcile` notices the merge. A `feature` ends on a deploy, so the task now moves to **Awaiting deployment** with `web` as a pending target:

![The board with the task Awaiting deployment](../images/board-04-awaiting-deployment.png)

You deploy, or confirm the deploy in the current turn. Then the deployment is recorded with `sdlc deploy record`, which creates a GitHub deployment for the target's environment, posts a delivery report and closes the issue:

![reconcile after the merge, deploy record, reconcile again, worktree finish](../images/task-lifecycle-04-delivered.png)

With `deploy.via: actions`, a successful deployment of your own workflow is picked up by the reconcile workflow instead.

With `deploy.via: release`, the task waits for a published GitHub Release that contains its merge. With a `release` block, the tasks that wait on such a target are shipped together in one release PR that you merge: see [Releases](releases.md).

![The issue timeline: the card moved to In review, then Awaiting deployment, then the Delivered report; the issue is Done](../images/task-lifecycle-07-delivered-issue.png)

Finally `worktree finish 3`, run from the main checkout, removes the task's worktree and branch. It never forces anything. It refuses while there are uncommitted changes, an ignored `.env` file, a task that is neither Awaiting deployment nor Done and has no merged PR (after a reopen, no final PR has merged since), or when you run it from inside the worktree. A cancelled or accepted task finishes too; when `git branch -d` keeps the branch because it has commits that are not merged, `finish` says how many and why.

### With `agent_when_green`

With `merge_policy: agent_when_green` the agent merges a task PR itself, and the route changes after the verification. The default policy does not change anything above.

1. After its last commit the agent runs `sdlc gate run --task 3`, which records the result for that commit, and opens the PR.
2. `sdlc-final-reviewer` reviews the whole branch. It is a reviewer that wrote none of the code, and it ends its report with `Verdict: ready` or `Verdict: changes`. For `ready` the agent records `sdlc evidence add 3 --kind review --pr 5 --ref <link>`. For `changes` it runs `sdlc evidence revoke 3 --kind review --pr 5 --reason "<one line>"`, so no later pass can be recorded for that commit, fixes the findings with new commits, and the new head is reviewed. When the PR touches a file on `merge.security_paths`, `sdlc-security-reviewer` reviews it too, and `--kind security` is recorded when its report leaves no critical or important finding open (it has no verdict line). A report that leaves one open is revoked the same way, with `--kind security`, and the new head is reviewed again.
3. `sdlc merge 3 --pr 5` checks the gates at the PR's head commit and the settings of the repository, and then turns on GitHub auto-merge. The card stays In review and now waits on External, GitHub, instead of on you. GitHub merges once the required status checks pass.
4. `reconcile` records the merge, and the task is Awaiting deployment, as above. The agent stops there: its instructions forbid it to deploy or to release without your confirmation. That is an instruction, not a lock. A target whose CI deploys on every push to the default branch (for example `deploy.via: actions` with a workflow that runs on `push`) deploys when GitHub merges the PR, so use `agent_when_green` where a merge is not itself a deploy.

The merge is yours instead when the PR touches a file on `merge.risk_paths`, when it changes `sdlc.config.yaml`, anything under `.sdlc/` (`.sdlc/agents/custom/` too), the harness settings, `.github/workflows/` or a role, instruction or skill file (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md` and the agent, skill and command directories of the harnesses), and when the task has an unsafe gap since its plan was approved. `sdlc merge` then says so, writes nothing and exits 0, and the agent hands the PR over with `sdlc review handoff` and waits, as under `owner_only`. A release PR is a different case: `sdlc merge` always leaves it to you, even when its body was edited to say `Related to #<issue>`, and `sdlc review handoff` refuses it, so the agent hands nothing over and you merge it as described in [Releases](releases.md). A push after `sdlc merge` is the agent's to avoid and is recorded as the gap `merge-head-changed` when the PR merges at another commit. The gates, the settings they need and the limits are in [Agent merges](control-and-safety.md#agent-merges).

## Feature groups

Some changes are too big for one task, and only make sense to users once all of their parts are in. You split such a change into a **feature group**: a GitHub issue labelled `sdlc:group`, whose sub-issues are its member tasks. The group is not a task. It has no phases, no state comment and nothing for you to approve; it is a way to see the parts together. A task belongs to at most one group.

Groups are part of `flow`, so every group command needs a [`flow`](configuration.md#flow) block and is refused without one (`groups need a flow block in sdlc.config.yaml`). Ask your agent to split the work, or run the commands yourself:

```sh
sdlc group new --title "Search overhaul" --summary "Index, API and UI of the new search"
sdlc task new --type feature --title "Search index" --summary "Build the index" --group 40
sdlc group add 40 52
sdlc group remove 40 52
```

- `group new` creates the issue with the label `sdlc:group`, puts it on the board and prints its number.
- `task new ... --group 40` creates the task and makes it a member in one step. The group is checked first, so a number that is not an open group creates nothing. When the link fails after that, the task still exists and the error says to run `sdlc group add 40 <issue>`.
- `group add` makes an existing task a member. It refuses an issue that is not a group, a closed group, an issue that is not a tracked task, a task that is done or cancelled, a task that already belongs to another group (the error names the group; take the task out of it with `group remove` first), and a task whose parent is in another repository.
- `group remove` takes a task out of a group, open or closed. It refuses an issue that is not a group, and does nothing when the task is not a member.

### The rule: every member but one stays inert

Tasks merge to your default branch as soon as their own checks pass. A member that merges before its group is complete must therefore not change what your users see. So every member but the one that wires the group in leaves its code **inert** when it merges: not wired in, or behind a switch that is off. The member that wires it in, the one that turns the group on, does not. The keys record the promise, and you check it when you read the plan and the PR. With a `release` block, `sdlc release plan` checks it again before a release: a merged member of an unfinished group that does not say `inert: true` holds the release (see [Releases](releases.md#sdlc-release-plan)). Without one, nothing stops a member that is not inert from being released before its group is complete.

The agent says so in each member's Ready block, with two keys:

```yaml
group: 40
inert: true
```

`inert: true` is for every member but one. The member that wires the group in says `inert: false`. `stage publish <issue> planning` checks the keys with the other Ready rules, before anything is posted, and refuses a plan that breaks one:

- `group` must be an open issue labelled `sdlc:group`, and the task must be its sub-issue.
- A task that is a sub-issue of a group must name that group in its block, so a member cannot forget it.
- `inert` is required with `group` and refused without it.
- At most one member of a group may say `inert: false`. A second one is refused, and the error names the member that has it. A cancelled member does not count, and a member that has merged does.

```text
#52: the plan's sdlc-ready block is not valid; nothing was posted:
  - group: #52 is not a sub-issue of group #40; run "sdlc group add 40 52" or name the group it belongs to
  - inert: #51 already has "inert: false" in group #40; only one member wires the group in
```

The `#### Checked Ready block` section of the plan comment shows what was stored, and adds the two lines `group: #40` and `inert: yes` (or `no`) under the YAML, so you see them before you approve. When you read a member's plan, check that `inert: true` is a promise the change can keep.

### The group on the board and in `status`

`sdlc status` has a `Groups (<n>)` section with each open group, its progress and how many of its members have merged (awaiting deployment or done). A cancelled member is left out of the numbers:

```text
Groups (1)
  #40 Search overhaul: in progress (2/3, 1 cancelled)
```

`sdlc reconcile` keeps the group in line with its members:

- It closes the group when every member is done or cancelled and at least one is done.
- It reopens a closed group that has a member that is not done, with a comment that names the member. Closing a group by hand does not stick while a member is open.
- It sets the Status of the group's card: In progress, Awaiting deployment when every member is awaiting deployment or done, Done when every member is done. A group with no member, or only cancelled ones, is not done.

## When the agent is stuck

An agent that cannot go on does not guess. `sdlc task block 3 --question "src/billing/tax.ts is not in the plan's touch list: widen the plan or split the task?"` posts the question on the issue and records the status **Blocked, waiting on Owner**. The comment reads:

```text
### Blocked: a question for the owner

src/billing/tax.ts is not in the plan's touch list: widen the plan or split the task?

The task waits on you. Answer here or in the agent's session.
```

The command works under every merge policy. With `agent_when_green` the instructions tell the agent to use it when the change needs files outside the plan's `touch` list, when the gate failed three times, when the plan is wrong and when a gate cannot be met, and to stop instead of widening `touch`, skipping a gate or working around a refusal.

You answer on the issue or in the agent's session. The block ends with the next `stage start`, with a `review handoff` or `sdlc merge`, or when the agent runs `sdlc task checkpoint 3 --status in_progress --waiting-on agent`: a checkpoint with `--status in_progress` alone leaves the task waiting on you. `task block` is refused, with nothing posted, for a task in Backlog, Ready, Awaiting deployment or Done, which has nothing to be blocked on, and for an empty question. When GitHub cannot be reached it fails and is not queued for `sdlc sync`, because a replay would post the question twice.

## What the agent keeps up to date along the way

- `sdlc task checkpoint <issue> --current "<step>" --next "<step>"` after every step. It updates the Current step and Next step fields without adding comments.
- A work index file next to the plan, which the agent re-reads after a restart or context compaction.
- Gaps: each rule broken (or blocked) is recorded on the task.

## Routes of the built-in types

| Type | Phases | Ends when |
|---|---|---|
| `feature` | intake → brainstorming → planning → implementation → verification → review → delivery | the final PR is merged **and** every target is deployed |
| `bugfix` | intake → **debugging** → planning → implementation → verification → review → delivery | the final PR is merged and deployed |
| `tooling` | intake → brainstorming → planning → implementation → verification → review → delivery | the final PR is merged |
| `production-data` | same as `tooling`; needs `backup` and `dry_run` evidence before review | merged **and** you confirm with `/ran` that you ran the script |
| `artifact` | intake → brainstorming → creation → review → delivery | the final PR is merged, or you `/accept` the attached result |
| `analysis` | intake → analysis → delivery | you `/accept` the published result |
| `spike` | intake → exploration → delivery | you `/accept` the published result |

`feature` and `bugfix` need at least one deploy target in the config. Custom types can be defined under `task_types.custom` (see [Configuration](configuration.md#task-types)).

With a `flow` block, `feature`, `bugfix`, `tooling` and `production-data` have a commitment point at `planning`, and so does a custom type that has a `planning` phase. `artifact`, `analysis` and `spike` have no plan to approve: they are never Ready, never pulled and never counted as In progress work. They can still be filed with `--backlog`.

## Owner commands

| Command | Where | What it does |
|---|---|---|
| `/approve` | issue comment, PR comment, or first line of a prompt | approves the current published phase |
| `/approve type <id>` | comment only | approves changing to a type that ends on less |
| `/accept` | issue comment, PR comment, or first line of a prompt | accepts the result of an `analysis`, `spike` or `artifact` |
| `/ran` | issue comment, PR comment, or first line of a prompt | confirms you ran a `production-data` script |
| `/cancel <reason>` | issue comment, PR comment, or first line of a prompt | ends the task |

`/approve`, `/accept` and `/ran` may name the task: `/approve 11` or `/accept #11`. Words after the number are ignored; a number that cannot be read records nothing. A comment that names another task does not count for the task it sits on. In a prompt you can also give the decision in your own words (see step 3).

Put the command on the first line of a plain comment, not in a review. A command on a PR counts only while the PR body links that one task and has not been edited since.

## Other moves

- `sdlc task reopen <issue>` reopens a done task.
- `sdlc task checkpoint <issue> --status blocked --waiting-on external` marks a task blocked.
- `sdlc task block <issue> --question "<q>"` blocks a task on a question for you and posts the question (see [When the agent is stuck](#when-the-agent-is-stuck)).
- A task split across several PRs uses `Scope: partial` on all but the last.

Next: [Releases](releases.md)
