---
name: sdlc-task-tracking
description: "Use when starting, continuing, pausing or handing over tracked work in this repository: the exact sdlc commands to create a task, publish a phase result, record an owner approval or evidence, hand a task over for review, and check or reconcile the board."
---

# Task tracking with `sdlc`

Every task is a GitHub issue on a Projects board, plus one hidden state comment that `sdlc` edits in place. Never edit that comment or the board fields by hand: run the commands below.

`sdlc` means `npx -y agentic-sdlc-kit@0.6.0` unless `sdlc` is on PATH. Commands read `sdlc.config.yaml` at the git root, accept `--json` for machine-readable output and exit non-zero on failure. `<issue>` is the issue number.

## Which case is this?

- New work request: create a task (step 1) before brainstorming, diagnosis or edits.
- Status question: run `sdlc status` and answer; create nothing.
- Continuation of tracked work: stay in the same task. Find it with `sdlc status`.

## 1. Create the task

```
sdlc task new --type <id> --title "<title>" --summary "<one line for the board>" [--body "<issue body>"]
sdlc task new --issue <n> --type <id> [--summary "<one line>"]
```

The second form adopts an existing issue that has no task state yet; it keeps its title and body. Both print the issue number and URL. Task types enabled here:

- `feature`: Feature
- `bugfix`: Bug fix
- `tooling`: Tooling
- `analysis`: Analysis
- `production-data`: Production data
- `artifact`: Artifact
- `spike`: Spike

Propose the type from the request. If it is wrong, `sdlc task set-type <issue> <type>`. Changing a type so that the task ends on less (no deploy, a merge instead of the owner's say) needs, in enforce mode, an owner comment `/approve type <new-id>` passed as `--comment-url <url>`.

Then create the task's worktree (see the instruction block) and work there.

## 2. Work a phase

```
sdlc stage start <issue> <phase>
sdlc task checkpoint <issue> --current "<what you are doing>" --next "<what comes next>" [--agent <harness/role>] [--waiting-on owner|agent|external|none] [--status in_progress|blocked]
sdlc stage publish <issue> <phase> --file <summary.md> [--needs-approval]
```

- A phase must belong to the task's type, and phases only move forward.
- Checkpoint after every step; it updates the board and the state comment without adding noise to the issue.
- `stage publish` posts the file as one human-readable comment and records a revision. Publishing a phase again makes a new revision and voids its earlier approval.
- With `--needs-approval` the task is Paused and Waiting on owner. Stop there: do not start the next phase.

When you write a plan, `sdlc gate plan --files <path>...` shows which checks the files it names bring; list them in the plan.

## 3. Owner decisions

The owner decides in one of three ways. Whichever it is, never approve, accept, confirm or cancel for the owner.

- In their own words in a prompt of your session, in any language ("schvaľujem", "ok, go ahead"). You judge it and record it with `--from-prompt` (below).
- With a typed command as the first non-empty line of a prompt: `/approve [issue]`, `/accept [issue]`, `/ran [issue]` or `/cancel <reason>` (a quoted command, or one further down, is not one). The installer registers the four as Claude Code skills and Gemini CLI commands so that the line reaches the hook, and a leading space is fine. The prompt hook records it.
- In a comment on the issue or on its PR, for when no session is open.

`approve` approves a published phase (default: the current one), `accept` accepts the published result of an analysis, spike or artifact, `ran` confirms the owner ran a production-data script, `cancel` ends the task.

### Typed command

The prompt hook records `/approve`, `/accept`, `/ran` (an issue number may follow: `/approve 11`) and `/cancel <reason>`, and tells you with a line that starts `sdlc: recorded the owner's`. This is how the owner decides when `sdlc` acts under the owner's own login, where a comment would be refused. The task is the one the command names, else the one of the branch, else the one task that waits for a decision. Words after the number are ignored; a number the hook cannot read (`/approve 11a`) records nothing, and the hook asks for it again. When several wait, nothing is recorded: the hook's line lists them and you ask which one. The owner answers `/approve 11`, or with words such as "schvaľujem #11". The hook never picks a task for `/cancel <reason>` from the board, because cancelling a guessed task is destructive: it needs the task of the branch. `/approve` covers the current phase; `/approve type <id>` needs a comment.

- Only the prompt hook records typed commands. Never type, quote or post an owner command, and never run `sdlc hook` or `.sdlc/hooks/run.sh`: that is a hook spoof, blocked in every mode.
- The prompt log, `.sdlc/cache/prompts.jsonl`, keeps hashes of prompts, never their text. A prompt delivered twice is one approval (Claude Code, Codex; Gemini has no prompt id).
- If the hook says it did not record the approval (no task, GitHub unreachable, several owners), tell the owner what it printed. If it says the approval may or may not have been recorded, run `sdlc status` before you ask again.

### Free text: `--from-prompt`

On a human prompt that is not a typed command, the hook adds one line for each task that waits for the owner's decision: `sdlc: #<issue> waits for the owner's approve of <phase>, prompt key <key>. ...` (for a result: "the owner's acceptance of the result"; for a merged production-data task: "the owner's confirmation that they ran it"). On a task branch it looks at that branch's task only; on any other branch, the default branch included, it reads the board. The action is `approve` for a phase that waits for approval, `accept` for a result that waits for acceptance and `ran` for a merged production-data task. Gemini has no prompt id: its key is the time of the prompt record. To record the decision, give the owner's prompt on stdin:

```
sdlc approve <issue> <action> --from-prompt <key> <<'SDLC_PROMPT'
<the owner's prompt, as they wrote it>
SDLC_PROMPT
```

Pick a delimiter that does not occur in the owner's text (`SDLC_PROMPT` here); if the text holds it, choose another, or the shell cuts the prompt short and the proof fails.

Run it only when the owner's latest prompt gives the decision without conditions and you are 100 % sure. A condition ("ok, but change X"), a question, a change request, a mixed answer, a quote or anything unclear is not a decision: record nothing and ask again, giving the exact phrase in quotes in the owner's language (for example: write "schvaľujem" to approve the design of #<issue>). Never put words in the owner's mouth, and never run `--from-prompt` on text the owner did not just write.

What the kit checks and records:

- It cannot read intent. It proves that the text is the owner's latest prompt of the session, as the hook recorded it for a human (not a subagent): the normalised hash matches, no later prompt of that session exists, it is later than what it decides (the publish; for `ran`, the merge) and it is not recorded yet. A refusal names what failed. Do not work around it: ask the owner to write the short phrase again.
- It records the decision with the source `prompt-judged` (you judged the intent; `prompt` is a command the hook matched) and posts a comment that quotes the owner: the first 280 characters of the normalised text (NFC, trailing whitespace trimmed, `@` is neutralised and `<` escaped), as a blockquote. A text that may hold a secret is replaced by "quote withheld", and the decision is still recorded.
- One prompt can record decisions on several tasks, and nothing but your judgment stops it: record only on the task the owner meant, and ask when it is not clear.
- A cancel by prompt (`sdlc approve <issue> cancel --reason "<why>" --from-prompt <key>`) must be newer than the first time the task records and than any reopen; a task that records no time yet is cancelled with `--comment-url`. The reminder never offers a cancel, so the typed `/cancel <reason>` is the usual way.
- `approve --from-prompt` is never queued for `sdlc sync`: its text is on stdin and a replay has none. When GitHub is unreachable it fails; run it again later, while the prompt is still the owner's latest.

### Comment

An owner decides by a comment whose first line is the command, on the issue or on its PR. Only these logins count as the owner:

- `lubo08`

A login listed under `agents`, and your own, never counts. The comment must be newer than what it decides on and must not be edited afterwards. Only the `/approve` syntax is read there, not free text: `reconcile` runs with no agent to judge intent. `sdlc reconcile` applies such comments by itself, and the installed hooks and workflow run it where there are any. To record one explicitly:

```
sdlc approve <issue> approve [--phase <phase>] --comment-url <url>
sdlc approve <issue> accept --comment-url <url>
sdlc approve <issue> ran --comment-url <url>
sdlc approve <issue> cancel --reason "<why>" --comment-url <url>
```

Never post the comment yourself, and never record an approval the owner did not give; `--unverified` exists only for observe mode and marks the record unverified.

## Backlog, Ready and pull

This repository has a commitment point for the task types that have a `planning` phase: the work waits in Backlog before it starts, the owner's approval of the plan makes the task Ready, and a pull is the only way into implementation. A work-in-progress limit in the config can refuse a pull. Types without a `planning` phase work as they always did.

```
sdlc task new --type <id> --title "<title>" --summary "<one line for the board>" --backlog
sdlc stage start <issue> <phase>
sdlc task pull [<issue>] [--agent <name>]
```

- `task new ... --backlog` files the task and starts nothing (`--issue <n>` adopts an existing issue the same way). The task is in Backlog, waits on no one, and its issue has the label `sdlc:backlog`. Do nothing else on it.
- `stage start <issue> <phase>` begins a Backlog task: it leaves Backlog and the label goes.
- `stage publish <issue> planning` checks the plan's Ready block before it posts anything and refuses a plan without a valid one (see "The Ready block of a plan" below).
- When the owner approves the plan, the task is Ready. `sdlc approve` and the prompt hook tell you with `#41 is Ready: pull it with "sdlc task pull 41"`, and the session start of the task's branch names the same command. When the plan has no checked block, they say `#41's plan has no checked Ready block: publish it again with "sdlc stage publish 41 planning --file <f> --needs-approval" and get the owner's approval` instead.
- `task pull <issue>` takes that Ready task into implementation: the phase after `planning`, In progress, waiting on the agent. Without an issue it takes the Ready task with a checked plan that was approved first. `--agent` names who takes it. It prints `Pulled #41: In progress, Implementation`, or `No task is Ready.` when none is, or `No Ready task has a checked plan: publish its plan again (see sdlc status).` when the only Ready tasks lack a checked block (`--json` then gives `{"pulled":null,"uncheckedReady":[...]}`, the issue numbers).
- `task set-type <issue> <type>` into a type that has `planning` sends a task that was not pulled and is past `planning` there back to the new type's first phase, In progress, and prints a warning: publish its plan for the owner's approval, wait for it, then pull the task. A task that was already past `planning` in its old type (work begun before `flow` was turned on) keeps its phase.
- `task set-type` to another type also drops the plan's checked block from a task that was not pulled, with `warning: #41's Ready block was checked against "feature": publish its plan again`; a pulled task keeps it. A reopened task loses its block with its approvals. In both cases publish the plan again.
- A new revision of the plan (`stage publish <issue> planning`) voids its approval, so the task leaves Ready: it is Paused, waiting on the owner's approval, when it is published with `--needs-approval`, else In progress. The owner approves again.

A pull is refused, with nothing written, while a column that has a limit is full, and for a task whose plan has no checked Ready block. Never start implementation another way: not with `stage start`, not with `review handoff`. Both are refused for a task that is at `planning` or earlier and was not pulled. When its approved plan has no checked Ready block, the refusal says to publish the plan again instead of naming the pull. What each message means:

- `#41 has no checked Ready block in its plan: publish the plan again (sdlc stage publish 41 planning --file <f> --needs-approval) and get the owner's approval`. A pull by name of a task whose plan has no checked block, such as one approved before `flow` was turned on. Publish the plan again with a block, wait for the owner's approval, then pull.
- `Not pulled: In progress is full (3 of 3): #30, #33, #35.` A column is full: In progress, In review or Awaiting deployment, each with its count, its limit and its tasks. Stop and tell the owner which column is full.
- `Not pulled: another pull took the last In progress slot (3 of 3); #41 is Ready again.` Another agent pulled at the same moment and its pull stands. Stop and tell the owner. If the message adds that the board was not updated, run `sdlc reconcile`.
- `#41 stays pulled although another pull took the last In progress slot (3 of 3): ...`, or a warning that says `(#41 stays pulled; In progress may be over its limit)`. The pull stands, but In progress is, or may be, over its limit. Tell the owner.
- `#41 stays pulled although another pull took the last In progress slot (3 of 3): its state changed after the pull, so it was not put back to Ready. In progress is over its limit; tell the owner.` Someone else changed the task after you pulled it, and putting it back to Ready would have deleted that change, so the pull stands. Stop, tell the owner, and do not pull again.
- `warning: #41 is pulled, but the board was not updated (...); run "sdlc reconcile"`. The pull stands. Run `sdlc reconcile`, and do not pull again.

Edits are refused for a task that waits in Backlog or Ready, and for a task whose plan is approved and that was not pulled, whatever its status (the rule `task-not-started`). The message names the next command: `sdlc stage start` for Backlog, `sdlc task pull` for the others, or `sdlc stage publish <issue> planning` when the plan has no checked Ready block. In enforce mode the edit is blocked; in observe mode you are warned and a gap is recorded. A `task checkpoint` on a task in Backlog or Ready is refused when `--status` or `--waiting-on` is given; its steps (`--current`, `--next`) and `--agent` are accepted.

`task pull` is never queued for `sdlc sync`: when GitHub is unreachable it fails, so run it again when GitHub is back.

### The Ready block of a plan

The plan of a type that has a `planning` phase carries exactly one fenced block with the info string `sdlc-ready`. Its content is YAML. Every publish of `planning` is checked, with or without `--needs-approval`, before anything is posted. The checked block is stored with the plan revision, and the posted comment starts with a `#### Checked Ready block` section, right under its heading and before your text: the stored record as YAML, rendered by `sdlc`, so the owner sees exactly what was checked. A plan that contains an HTML comment (`<!--`) or a line that is the heading `#### Checked Ready block` is refused, so nothing in it can hide or imitate that section. Only a top-level fence counts: a block quoted inside a longer fence does not.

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

The first six fields are required. `group` and `inert` are optional and go together: they are for a task that belongs to a feature group (see "Feature groups" below). Unknown keys are refused, strings are trimmed and a value of another type is refused, never coerced. No string may contain a control character (line breaks and tabs included), a format character (zero-width characters, bidi marks), U+2028, U+2029 or a lone surrogate. Write a long item that spans lines with `>-`, which folds it into one line; `|` keeps the line feeds and is refused. The block may have at most 16,384 characters and 300 lines, and the checked record at most 16,000 characters as JSON; a longer one asks for a split.

| Field | Rule |
|---|---|
| `acceptance` | 1 to 30 non-empty strings, each at most 500 characters |
| `touch` | 1 or more repository-relative paths or globs, at most `flow.ready.max_touch` (default 20, at most 50), each at most 300 characters, no duplicates. Not empty, not absolute, no `..`, `.` or empty segment, no backslash, no leading `./`, no `:` in the first segment, no trailing `.` or space, at most two `**` segments. A glob uses only `*`, `?` and whole-segment `**`: no `!`, braces, brackets or trailing `/`. Not an entry that matches every file, such as `*`, `**`, `**/*`, `?*` or `.` |
| `tests` | 1 or more of `unit`, `integration`, `e2e`, no duplicates |
| `targets` | names of targets in `sdlc.config.yaml`, no duplicates. Empty only for a type that needs no target, such as `tooling` |
| `risk` | `low`, `medium` or `high`, matched exactly, case included |
| `size` | `S` or `M`, matched exactly, case included; `L` is refused, split the task |
| `group` | Optional. The issue number of the task's feature group, a positive whole number (not a string) |
| `inert` | `true` or `false` (not a string). Required when `group` is set, refused without it |

No block, more than one block, YAML that does not parse, or a field that breaks a rule refuses the publish. The error lists every problem it finds in the fields, says that nothing was posted, and leaves the task as it was:

```
#41: the plan's sdlc-ready block is not valid; nothing was posted:
  - touch[2]: "**" matches every file; name a directory or file
  - touch has 25 entries, more than flow.ready.max_touch (20)
  - size: L is too large for one task
Split the task: file the rest with "sdlc task new --backlog" and narrow this plan.
```

A problem quotes a value on one line, cut to 80 characters, and at most 20 problems are listed, then `… and <n> more`. The last line comes with size `L`, too many `touch` entries, or a block or record that is too long. File the rest of the work with `sdlc task new --backlog`, narrow the plan, and publish it again. With no block at all the one problem is `no sdlc-ready block found: add one fenced block with the info string "sdlc-ready" to the plan`.

A plan approved before the block existed, or approved before `flow` was turned on, has no block. If its task is Ready, `sdlc status` ends its line with `plan not checked: publish it again` (a task with a checked block ends with `size M, risk low`), and a bare `task pull` passes over it. In every case a pull by name is refused. Publish the plan again with a block and wait for the owner's approval.

## Feature groups

Some changes are too big for one task and only make sense to users once all their tasks are in. Split them into a feature group: a GitHub issue labelled `sdlc:group`, whose sub-issues are its member tasks. The group is not a task: it has no phases and no state comment. A task belongs to at most one group. Every group command is refused without a `flow` block (`groups need a flow block in sdlc.config.yaml`), and none is queued for `sdlc sync`.

```
sdlc group new --title "<title>" --summary "<one line>"
sdlc task new --type <id> --title "<title>" --summary "<one line>" --group <group>
sdlc group add <group> <issue>
sdlc group remove <group> <issue>
```

- `group new` creates the issue with the label `sdlc:group`, puts it on the board and prints its number.
- `task new ... --group <group>` creates the task and makes it a member in one step; it works with `--issue` (adopt) and `--backlog` too. The group is checked first: an issue that is not an open feature group is refused before anything is created. When the link fails after that, the task exists anyway and the error says to run `sdlc group add <group> <issue>`.
- `group add` refuses an issue that is not a feature group, a closed group, an issue that is not a tracked task, a task that is done or cancelled, a task that already belongs to another group (the error names it: take it out with `group remove` first), and a task whose parent is in another repository. A task that is already a member stays one.
- `group remove` takes a task out of a group, open or closed. It refuses an issue that is not a feature group, and does nothing when the task is not a member.

### The plan of a member

A member's Ready block names its group and says whether the task leaves its code inert once it merges:

```yaml
group: 40
inert: true
```

Tasks merge as soon as their own gates pass, so a member that merges before its group is complete must not change what users see. Every member but the one that wires the group in leaves its code inert when merged: not wired in, or behind a switch that is off. It says `inert: true`. The member that wires the group in, the one that turns it on, says `inert: false`. At most one member says `inert: false`.

`stage publish <issue> planning` checks this with the other Ready rules, before anything is posted:

- `group` must be an open issue labelled `sdlc:group`, and the task must be its sub-issue (`sdlc group add` makes it one).
- A task that is a sub-issue of a group must name that group in its block.
- `inert` is required with `group` and refused without it.
- A second `inert: false` in a group is refused, and the error names the member that has it. A cancelled member does not count; a member that has merged does.

A refusal lists its problems like any other Ready problem:

```
  - group: #41 is not a sub-issue of group #40; run "sdlc group add 40 41" or name the group it belongs to
  - inert: #38 already has "inert: false" in group #40; only one member wires the group in
```

The checked Ready section of the plan comment shows the two keys in its YAML, and the lines `group: #40` and `inert: yes` (or `no`) under it.

### The group on the board

- `sdlc status` has a `Groups (<n>)` section with each open group, its progress and how many of its members have merged: `#40 Search overhaul: in progress (2/3, 1 cancelled)`. A cancelled member does not count in the numbers. `--json` has the same as `groups`.
- `sdlc reconcile` (a full run, not `--issue`) keeps the group in line with its members. It closes the group when every member is done or cancelled and at least one is done (action `group_closed`). It reopens a closed group that has a member that is not done, with a comment naming the member (`group_reopened`). It sets the group's board Status: In progress, Awaiting deployment when every member is awaiting deployment or done, Done when every member is done, cancelled members left out (`group_status`). A group with no member, or only cancelled ones, is never done.
- Never close or reopen a group by hand: reconcile undoes it.

## 4. Evidence before review

Some types need evidence before `review handoff` is accepted (production-data: a backup and a dry run):

```
sdlc evidence add <issue> --kind backup --ref "<link, path or id that shows it>"
sdlc evidence add <issue> --kind dry_run --ref "<link, path or id that shows it>"
```

## 5. Hand over for review

The PR body needs `Related to #<issue>`, a `Scope: partial` or `Scope: final` line and, for types that deploy, `Targets: <name>, <name>`. Never use `Fixes`, `Closes` or `Resolves`.

```
sdlc review handoff <issue> --pr <number> [--targets <name>,<name>]
```

It moves the task to Review and In review, waiting on the owner. `--targets` overrides the PR's `Targets:` line. A type with required targets refuses a final handoff without any.

## 6. Status and reconcile

```
sdlc status [--stale-days <days>]
sdlc reconcile [--issue <n>] [--dry-run]
```

`status` is read-only: tasks by status, what waits on the owner, what is stale, untracked issues and what reconcile would change. `reconcile` is idempotent: it applies merges, owner comments and deployments to the state, the board and the issues. Run it after a merge or a deployment and whenever `status` reports pending changes.

## 7. Keep issues readable

The issue is for people. Each stage result is one concise comment in this order: Goal, Decision, Alternatives, Scope, Criteria, Approval. Use short sentences and links to PRs and files. Never paste logs, stack traces, diffs or tool output; summarise in a line and link to where it lives. Do not repeat the machine state in comments. Write in `en`.

## 8. Gaps, offline work and `sync`

The harness hooks check each of your tool calls against the rules. In enforce mode a violation is blocked and the block names the rule: fix the cause, never work around it. In observe mode the hook warns you (the warning starts with "sdlc (observe)") and lets the call through. Either way it records a gap on the task: the rule, the text, the harness and whether it was blocked. The state comment keeps the 20 newest gaps. A gap is a rule you broke: follow the rule anyway.

Gaps are first written to `.sdlc/cache/gaps.jsonl`, and a task command that cannot reach GitHub is queued in `.sdlc/cache/outbox.jsonl` of the main checkout. Both wait for `sdlc sync`:

```
sdlc sync [--dry-run]
```

A session start and `sdlc status` print `Queued for sync: <n> write(s), <m> gap(s)` when something waits; the session start also starts a sync in the background. When the line says to run `sdlc sync`, run it.

- It replays only `stage start`, `stage publish`, `evidence add`, `review handoff`, `approve` and `task checkpoint`, even if a line of the queue file says otherwise. `task new` and `deploy record` are never queued: run them again when GitHub is back.
- Exit 0: done, nothing queued, or another sync is already running. Exit 75: GitHub is still unreachable and what is left stays queued. Exit 1: a command failed for good and moved to `.sdlc/cache/outbox-failed.jsonl`; tell the owner.
- A queued command runs later against the current state, so a command that half-succeeded before the connection dropped can post its comment twice.
