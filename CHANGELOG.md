# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- A scoped quality gate (#38). The new optional `quality` block in `sdlc.config.yaml` maps changed files to the tests they need, by scope and level. `sdlc gate plan` shows which checks a change brings and why, and `sdlc gate run` runs them, for a task or for a commit range; a run for a task is recorded on the task, for the commit it tested. With a `quality` block `sdlc review handoff` needs a passed gate run for the PR's head commit: `enforce` refuses the handoff, `observe` warns and records a `gate-not-passed` gap. The rendered instructions and skills tell agents to run `sdlc gate run`. A config without `quality` behaves as before, and its rendered files do not change. Add the block only after `kit_ref` points at the release that adds `quality`: an older kit refuses the config, and every `sdlc` command and hook fails.
- A commitment point: the new optional `flow` block in `sdlc.config.yaml` (#40). With it, the task types that have a `planning` phase (`feature`, `bugfix`, `tooling`, `production-data`, and custom types with one) get a Backlog before the work and a Ready status after the plan. The owner's approval of the plan makes the task Ready instead of In progress, and `sdlc task pull` is the only way from Ready into implementation: `stage start` into a later phase and `review handoff` are refused for a task that was not pulled, in `observe` as well as `enforce`. A type change into a type with a commitment point sends a task that was not pulled and is past `planning` there back to the new type's first phase, with a warning, unless the task was already past `planning` in its old type, so `sdlc task set-type` is no way around the pull. The optional limits `flow.wip.in_progress`, `in_review` and `awaiting_deployment` (whole numbers of at least 1; `flow: {}` sets none) refuse a pull while a column is full. `sdlc board ensure` adds the Backlog status option and the `sdlc:backlog` label. A config without `flow` behaves as before: its board options, its commands and its rendered files do not change. Add the block only after `kit_ref` and every installed `sdlc` point at the release that adds `flow`: an older kit refuses the config, and every `sdlc` command and hook fails. Then run `sdlc board ensure`.
- `sdlc task new --backlog` files a task in Backlog and starts nothing until a `stage start` (#40). The issue carries the `sdlc:backlog` label while the task waits, which `reconcile` keeps in line with the task (the action is `task_label`) and which keeps the prompt hook's scan for pending decisions from reading the comments of a long backlog. It is refused without a `flow` block.
- `sdlc task pull [<issue>] [--agent <name>]` takes the Ready task whose plan was approved first, or the one named, into implementation (#40). It prints `Not pulled: ...` and writes nothing while a limit is reached. With an In progress limit it reads the tasks again after the write, and a pull that lost a race with another agent's pull is put back to Ready, unless the task changed after the pull wrote it: then it stays pulled and the command says In progress is over its limit, so the change is not lost. It is never queued for `sdlc sync`. `sdlc approve` and the prompt hook tell the agent when an approval made a task Ready, and the session start of that task's branch names the pull.
- `sdlc status` shows the limits (#40). With a `flow` block Backlog is a group, the Ready group is in pull order, and when a limit is set a "Work in progress" block lists each limit with its count (`full`, or `over the limit`). `--json` adds a `wip` list, with the column, count, limit and tasks of each limited column.
- The edit guard refuses edits for a task in Backlog or Ready, with the new rule `task-not-started`, in `enforce` and (as a warning with a recorded gap) in `observe` (#40). The rendered instructions and the `sdlc-task-tracking` skill tell agents to file to the backlog, to pull an approved plan and to stop and tell the owner when a pull is refused.
- A Definition of Ready: with a `flow` block, a plan is checked before it is published (#42). The plan of a task type that has a `planning` phase must carry exactly one fenced block with the info string `sdlc-ready`, a YAML mapping with six required fields: `acceptance` (1 to 30 criteria), `touch` (the repository-relative paths or globs the change will touch), `tests` (`unit`, `integration` or `e2e`), `targets` (names of configured targets; empty only for a type that needs none), `risk` (`low`, `medium` or `high`) and `size` (`S`, `M` or `L`). `sdlc stage publish <issue> planning` checks the block before it posts anything, in `observe` as well as `enforce`, and refuses a plan with no block, more than one, YAML that does not parse or a field that breaks a rule. The error lists every problem it finds in the fields, says `nothing was posted` and leaves the state alone, so an incomplete plan never reaches the owner. Size `L`, or a `touch` list longer than the new `flow.ready.max_touch`, adds `Split the task: file the rest with "sdlc task new --backlog" and narrow this plan.` `flow.ready.max_touch` is a whole number from 1 to 50 and defaults to 20; the ceiling keeps the stored block under GitHub's 65,536-character limit for the task's state comment. The checked block is stored in the state with the plan revision, and `sdlc task pull` needs it. A config without `flow` behaves as before, and only the rendered files of a `flow` config change: the instruction block and the `sdlc-task-tracking` skill describe the block, its fields, the limit and the split.
- The Ready block has input rules beyond its fields (#42). An `acceptance`, `touch` or `targets` string that contains a control character (line breaks and tabs included), a format character (zero-width characters, bidi marks such as U+202E), U+2028, U+2029 or a lone surrogate is refused with `<field>[i]: must not contain control or invisible characters`; a long item that spans lines is written with `>-`, as `|` keeps the line feeds. A block over 16,384 characters or 300 lines is refused before it is parsed (`the sdlc-ready block is too long (...)`), and a checked record over 16,000 characters as JSON is refused too (`the Ready block is too large to store (...)`); both ask for a split. Every `touch` entry must be a pattern the kit's own glob matcher accepts: no `!`, braces, brackets, `//` or trailing `/`, no empty or `.` segment, no `:` in the first segment, no trailing `.` or space (before or after trimming) and at most two `**` segments. An entry that matches every file (`*`, `**`, `**/*`, `?*`, `.`, or only segments of `**` or of `*` and `?` with at least one `*`) is refused with `touch[i]: "**" matches every file; name a directory or file`. A problem echoes a value on one line, without control characters and cut to 80 characters; at most 20 problems are listed, then `… and <n> more`. A duplicate test level is reported together with an unknown one.
- The comment of a checked plan starts with a `#### Checked Ready block` section (#42): a fenced `yaml` block that the kit renders from the record it stored, right under the comment's heading and before the plan's own text. A plan that contains an HTML comment (`<!--`) or a line that is the heading `#### Checked Ready block` is refused, so the plan's text can neither hide that section nor imitate it. The owner sees exactly what was stored.
- Every command's `--json` output of a task state carries the checked block as `stages.planning.ready` when the plan has one (#42).
- `sdlc status` shows what a pull would commit to (#42). A Ready line ends with `size M, risk low`, or with `plan not checked: publish it again` when the plan has no checked block. In `sdlc status --json`, a task summary has the optional fields `size` and `risk`, present whenever the task's plan has a stored block.
- A bare `sdlc task pull` passes over a Ready task whose plan has no checked block, so it cannot hold up the queue, and says so when no other task is Ready (#42): `No Ready task has a checked plan: publish its plan again (see sdlc status).`, exit code 0. With `--json` the result is `{"pulled":null,"uncheckedReady":[...]}`, the issue numbers; it is `No task is Ready.` and `{"pulled":null}` when no Ready task exists at all.
- Feature groups (#44): `sdlc group new --title <t> --summary <s>` creates a group, an issue labelled `sdlc:group` that is put on the board, and `sdlc group add <group> <issue>` and `sdlc group remove <group> <issue>` make a task a member of it, that is a GitHub sub-issue of the group, or take it out. `sdlc task new ... --group <n>` files the new task in a group at once; the group is checked first, so an issue that is not an open feature group is refused before anything is created, and when the link fails after that the task stays created and the error says to run `sdlc group add`. A group is not a task: it has no phases and no state comment, and its members are its sub-issues, which GitHub allows one parent for, so a task belongs to at most one group (`group add` names the group a task already belongs to). `group add` also refuses an issue that is not a feature group, a closed group, a task that is not tracked, a task that is done or cancelled, and a task whose parent is in another repository (`#<issue> already has a parent in another repository`); `group remove` refuses an issue that is not a feature group and does nothing for a task that is not a member. A sub-issue in another repository is not a member of a group, as its number is no issue here. All three commands, and `--group`, need a `flow` block and are refused without one, before anything is created: `groups need a flow block in sdlc.config.yaml`. None is queued for `sdlc sync`. A config without `flow` behaves as before.
- The label `sdlc:group` (#44). With a `flow` block, `sdlc init` and `sdlc board ensure` create it, and a config without `flow` does not get it. On a repository that already has `flow`, `sdlc doctor` reports `missing labels: sdlc:group` after the upgrade until `sdlc board ensure` (or `sdlc init`) has created it, so run `sdlc board ensure` once after you move `kit_ref` and the dev dependency to the release that adds groups.
- Two optional keys in the `sdlc-ready` block, for a task of a feature group (#44): `group`, the issue number of the group, and `inert`, `true` or `false`, whether the task leaves its code inert once it merges. Tasks merge as soon as their gates pass, so every member of a group but the one that wires the group in must leave its code inert (not wired in, or behind a switch that is off) and says `inert: true`; the wiring member says `inert: false`. `stage publish <issue> planning` checks them with the other Ready rules, before anything is posted: `inert` is required with `group` and refused without it, `group` must be an open `sdlc:group` issue and the task its sub-issue, a task that is a sub-issue of a group must name it in its block, and at most one member of a group may say `inert: false` (a second one is refused and the error names the member that has it; a cancelled member does not count). The checked section of the plan comment shows `group: #<n>` and `inert: yes` or `no` under the YAML. The rendered files of a `flow` config change: the instruction block and the skills `sdlc-task-tracking` and `sdlc-delivery` describe groups, the two keys and the rule. A config without `flow` renders as before.
- `sdlc status` has a `Groups (<n>)` section with `flow` (#44): each open feature group with its progress (In progress, Awaiting deployment or Done) and how many of its members have merged, as `#40 Search overhaul: in progress (2/3, 1 cancelled)`; a cancelled member is left out of the numbers. `sdlc status --json` has a `groups` list with the members of each group. A group whose members cannot be read is left out of the report and shows as an `error` in the pending reconcile actions.
- `sdlc reconcile` looks after feature groups with `flow`, in full runs only, not with `--issue` (#44). It closes a group when every member is done or cancelled and at least one is done (`group_closed`), reopens a closed group that has a member that is not done, with a comment that names it (`group_reopened`), and keeps the group's board Status in line with its members: In progress, Awaiting deployment when every member is awaiting deployment or done, Done when every member is done (`group_status`, reported when the run changed the progress). A group with no member, or only cancelled ones, is not done and stays open. A closed group is reopened first and then commented on, so a reopen that fails posts no comment. GitHub's list of a group's sub-issues must be as long as the count it gives for the group (`sub_issues_summary.total`): a shorter list is an `error` for that group (`GitHub listed <k> of <total> sub-issues of #<n>; refusing to judge the group on a part`) and the group is neither closed nor reopened.
- The new optional `release` block in `sdlc.config.yaml` (#44) names the files a release changes: `version_file` (default `package.json`; any other file holds only the version as `x.y.z`) and `changelog` (default `CHANGELOG.md`, with a `## [Unreleased]` section); both default when the block is `release: {}`, and an unknown key is refused. Only the `sdlc release` commands read it, and a config without `release` behaves as before. Add the block only after `kit_ref` points at the release that adds `release`: an older kit refuses the config, and every `sdlc` command and hook fails.
- `sdlc release plan [--release-version <x.y.z>] [--json]` plans the next batched release (#44). It needs the `release` block and is refused without one (`release needs a release block in sdlc.config.yaml`). The members are the tasks awaiting deployment that still wait on at least one target whose `deploy.via` is `release`; a task that waits on script, actions or manual targets only is deployed as before, and one that waits on a release target and another stays awaiting deployment for the other. The version is the bump of the member types from the version file, the highest winning: a `feature` is a minor bump and any other type a patch; a major version only comes from `--release-version`, which must be greater than the current one (the flag is not `--version`, as the program keeps that for itself wherever it stands). With `flow`, each group with a member among the release members is `complete` when no member is still being worked on, `inert` when it is unfinished and every merged member says `inert: true` in its stored Ready record, and `holding` otherwise: a merged member with `inert: false`, with a record that has no `inert`, or with no stored record holds the release and is named. A group is found from the actual parent of each member, never from the `group` key of a Ready record, so a task taken out of a group after its plan was published holds nothing; a cancelled member counts as done and never holds. A plan that is not held writes the milestone `v<version>` and puts the members and each complete group in it; a re-run with another version renames the open release milestone that holds members instead of making a second one, and tasks in another open release milestone are moved. The plan prints the version and why, the members by type with the targets they wait on, the groups, and `Ready for a candidate.` or what holds it. The exit code is 1 when it is held; with no member it prints `nothing awaits a release target` and exits 0. A `version_file` that is absolute or has a `..` segment is refused before it is read. The version file is read from `origin/<default branch>` after a `git fetch origin`, never from the checkout.
- `sdlc release candidate [--release-version <x.y.z>] [--json]` builds the release candidate (#44). It runs the plan first and refuses a held plan, naming the members that hold it, or one with no member, before any branch work. It fetches `origin/<default branch>` and builds the branch `release/v<version>` in the linked worktree `.worktrees/release`, so the checkout you work in is never touched: from `origin/<default branch>` when the branch is new, else the branch from `origin` with `origin/<default branch>` merged into it (a local branch of that name with commits the start point lacks is refused, to be pushed or deleted by you) (a conflict only in the version file or the changelog is settled with the content the command writes; any other conflict is aborted and refused). One commit `release: v<version>`, none when nothing changed: the version file gets the new version and the changelog is rebuilt from the one on `origin/<default branch>`, so a re-run keeps entries that landed since. With a `quality` block it runs the commands of the new optional `release.setup` list (default empty; for example `npm ci`, since the fresh worktree has no installed dependencies) in the worktree, one after the other, and then the release gate on `<previous v* tag>..HEAD`; a failing setup command makes the gate failed (the root commit when no tag is reachable); without one the body says `no release gate configured`. It pushes the branch (never forced) and opens the PR `Release v<version>` into the default branch, or updates the open PR of that branch. The body starts with `Release: v<version>`, `Base: <sha>` and `Includes #a, #b` and lists the members, the groups, the gate and the notes; it never says `Related to` and has no `Scope:` line, so `reconcile` never takes it for a task's PR. When the version changed since the last run, the open PR of the earlier version is closed with a comment naming the new one, and its branch is kept. A failed gate still pushes and opens the PR, which says it failed, and the command exits 1. The worktree is removed at the end with `git worktree remove`; when `.worktrees/release` is left from a failed run, the command refuses and tells you to remove it with `git worktree remove .worktrees/release`. `release plan`'s override reason now reads `set with --release-version`.
- `sdlc reconcile` closes a finished release milestone (#44). With a `release` block, a full run (no `--issue`, not the deployments check) closes each open milestone titled `v<x.y.z>` that has no open issue and at least one closed one, by GitHub's own count for the milestone (`milestone_closed`, with the title in the detail and `0` where the task issue goes, as it belongs to no single task). It runs after the tasks and the groups, so the members this run closed count, and the milestone is closed in the same run that publishes the release; a milestone with another title, an empty one and a closed one are left alone. A dry run reports the milestone and closes nothing, but it judges from what GitHub holds now, so it does not count a member that it would only close itself: that milestone shows up in the run that follows. A milestone that cannot be closed is an `error` that names it, and the other milestones still run. A merged release PR changes no task, as before: its body says `Release:`, `Base:` and `Includes`, never `Related to`. A config without `release` makes no call for any of this.

### Changed

- `sdlc status --json` has `byStatus.backlog`, a list that is empty without a `flow` block (#40).
- `sdlc task pull <issue>` refuses a task whose plan has no checked Ready block (#42). This changes the unreleased #40, which let a pull by name take a task whose plan was approved before `flow` was turned on, so that it would not be stuck. #40 is not released, so no release has the old behaviour. Such a task needs its plan published again, with a block, and approved again; the pull says `#41 has no checked Ready block in its plan: publish the plan again (sdlc stage publish 41 planning --file <f> --needs-approval) and get the owner's approval`.
- The hints that told the agent to pull a Ready task say to publish its plan again when the plan has no checked block (#42): the notice after `sdlc approve` and in the prompt hook, the session start of the task's branch, the edit guard (rule `task-not-started`), the refusal of `stage start` and the refusal of `review handoff` for a task whose approved plan was not pulled. The text is `#41's plan has no checked Ready block: publish it again with "sdlc stage publish 41 planning --file <f> --needs-approval" and get the owner's approval`.
- `sdlc task set-type` drops the checked block of a task that was not pulled when its type changes, with `warning: #41's Ready block was checked against "feature": publish its plan again`, because the block was checked against the old type's rules (`targets: []` is valid for `tooling`, not for `feature`). A reopened task loses its block together with its approvals. A pulled task keeps its block (#42).
- The state schema stays `1`, and the block is an optional field of the planning stage (#42). An older `sdlc` reads a state that has a block without trouble, but when it publishes a plan it writes the stage without the block, so the task has no checked block and the pull check above refuses it until a current `sdlc` publishes the plan again. An older `sdlc` also refuses a config that sets `flow.ready`.

## [0.5.2] - 2026-12-01

A bug-fix release for `sdlc worktree finish`.

### Fixed

- `sdlc worktree finish` no longer counts a merge from before a reopen. A kept branch is described by how many commits are not in its upstream (or `HEAD` of the main checkout) and whether the task merged, was cancelled or was accepted, instead of "squash merge?". The docs say that cancelled and accepted tasks finish too (#33).

### Changed

- The kit's own configuration pins `kit_ref: v0.5.1`.

## [0.5.1] - 2026-11-29

A metadata release: the npm page says what the kit does and which coding agents it works with. Behaviour does not change.

### Changed

- The npm description names the coding agents the kit works with, and the package has three more keywords: `ai-agents`, `coding-agents`, `guardrails` (#28).
- The kit's own configuration pins `kit_ref: v0.5.0`.

## [0.5.0] - 2026-11-29

Superpowers and graphify become required parts of the kit: the install explains them, asks the owner to confirm each, installs them, keeps the graph current and warns when they are off.

### Added

- `sdlc init` installs Superpowers and graphify for the `stack` keys that are on (#24). Superpowers goes in through each configured harness CLI that is on the PATH. graphify goes in with `uv tool install graphifyy`, falling back to `pipx install graphifyy`; then `graphify install [--platform <harness>]` registers its skill and `graphify update .` builds the first graph (AST only, no model is called). The commands run one at a time, without a shell. The stack step runs last, after the board and the other GitHub setup, so a long install cannot keep the board from being provisioned; it prints `running: <command>` before each command (not with `--json`). A harness whose plugin list already shows Superpowers in use is not installed again and is reported as `already installed: <command>`; a list that cannot be read falls through to the install. A command that fails or a program that is missing is printed as `run yourself: <command>` and never fails `init`. `--dry-run` lists the commands, and the new `--skip-stack-install` lists them as `run yourself:` and installs nothing, for CI. `upgrade` installs nothing.
- A fifth managed git hook, `post-commit` (#24). With `post-merge` and `post-checkout` (branch checkouts only) it starts `graphify update .` in the background, so the graph stays current without making git wait. It runs only when `stack.graphify` is on and graphify is on the PATH, never blocks or fails git, and logs to `.sdlc/cache/graphify.log` (started afresh when it is over 1 MB). The pid of the running update is kept in `.sdlc/cache/graphify.lock`: a hook that finds it alive starts nothing, and a stale lock is overwritten.
- `doctor` (`stack.graphify`) warns when `graphify-out/graph.json` does not exist, with `graphify update .` as the fix (#24).

### Changed

- INSTALL.md question 11 has the installing agent explain both tools to the owner, in the owner's language, and ask for a confirmation of each one separately. A yes sets the key to `true` and `init` installs the tool; a no sets it to `false`; the agent never answers for the owner. The manual commands, including Codex's `/plugins` route, stay as the fallback (#24).
- A `stack.superpowers` or `stack.graphify` key set to `false` is now a `doctor` warning, `turned off; the kit relies on it: <why>`, instead of `ok ... skipped`, and `init` prints the same reason in its next steps. These checks never fail (#24).
- README has a section, "Why Superpowers and graphify". The guide says where each tool is used in the phases, and the instruction block tells the agent that the git hooks update the graph, to query it before grepping and to run `graphify update . --force` after deleting code (#24).
- The kit's own configuration no longer sets `stack.graphify: false`; `graphify-out/` joins its managed `.gitignore` block (#24).

### Upgrading from 0.4.1

- An unset `stack.superpowers` or `stack.graphify` key now means `init` installs the tool (it used to mean nothing was installed). If the owner has not confirmed the tools, set the keys to `false` in `sdlc.config.yaml`, or pass `--skip-stack-install`, before you run `init` again.
- After the package bump, the `post-merge` and `post-checkout` hooks already in the repository start graphify in the background when it is installed and its key is on: their scripts call `sdlc githook`, which now does this. `sdlc upgrade` adds the new `post-commit` hook, the `graphify-out/` line in the managed `.gitignore` block and the graphify section of the instruction block.
- A `false` key and a missing `graphify-out/graph.json` are now `doctor` warnings. They never fail.

## [0.4.1] - 2026-11-29

Merged work waits for its release: release targets from the install on, `board ensure` adds missing labels, and the release workflow creates the GitHub release.

### Added

- The `release` workflow creates the GitHub release `v<version>` after it publishes to npm (#19). The notes are the version's `CHANGELOG.md` section, so that section must exist before the tag is pushed: the `test` job checks it first, so a tag without it fails before anything reaches npm. A hyphenated version is marked as a prerelease, and any other version is left for GitHub to rank as Latest by date and version, so a release of an older line does not take Latest. A release that already exists is left alone, so running a tag again is harmless. The new `github-release` job is the only one with write access to the repository, and it runs no repository code; it refuses a `CHANGELOG.md` that is a symlink.
- `config suggest` proposes a target with `deploy.via: release` for a workflow that publishes on a tag push or a release (`npm`, `pypi` or `crates` after the registry, else `release`), and keeps `feature` and `bugfix` on (#15). Its note says that tasks wait until a published GitHub Release contains the merge. A publish in a comment or with `--dry-run` does not count.
- The instruction block says which type ships when a type that ends on a deploy is enabled: work that reaches users is such a type and waits as Awaiting deployment after the merge; `tooling` is for changes that never ship (#15).
- `sdlc board ensure` also creates the missing `type:<id>` labels, so a task type enabled after the install gets its board options and its label in one step. `sdlc upgrade`, which never touches GitHub, says to run it when it changed files (#15).

### Changed

- INSTALL.md always asks about deploy and release targets (question 5), also when none was detected, and says that a release target needs a published GitHub Release, not a tag. The no-target note of `config suggest` says that every merged task then goes straight to Done (#15).
- The kit's own configuration pins `kit_ref: v0.4.0`.

## [0.4.0] - 2026-11-29

Free-form owner approvals: decide in your own words, in any language, or with registered `/approve` commands; plus a developer guide.

### Added

- A developer guide under `docs/guide` (installation, configuration, task lifecycle, control and safety, CLI reference, FAQ) with screenshots, and a short README (#8).
- Free-form owner approvals (#11). The owner approves, accepts, confirms a run or cancels in words, in any language. When a decision waits, the prompt hook reminds the agent of each task that waits for the owner (on a task branch only that branch's task, on any other branch the board; it words the decision as the approve of a phase, "the owner's acceptance of the result" or "the owner's confirmation that they ran it") and the agent records a plain yes with `sdlc approve <issue> <action> --from-prompt <key>`, the owner's prompt text on stdin. `--from-prompt` records only the decision the task waits for (`cancel` aside) and names it when it refuses. The kit proves that the text is the owner's latest prompt and later than what it decides; the agent judges the intent, and when it is not sure it asks again with the exact phrase in quotes. The approval has the new source `prompt-judged` (it counts in `observe` and `enforce`), and the issue quotes the first 280 characters of the normalised text.
- Typed owner commands can name a task (`/approve 11`, `/accept 11`, `/ran 11`, also in an issue or PR comment). A named task is never swapped for another: the hook records on the task the command names, a comment that names another task does not count, and a number that cannot be read (`/approve 11a`) records nothing. Off a task branch the hook takes the one task that waits for a decision; with several waiting it records nothing and the agent asks which one. `/cancel <reason>` never takes a task from the board.
- `init` and `upgrade` register `/approve`, `/accept`, `/ran` and `/cancel` as Claude Code skills and Gemini CLI commands, so the harness delivers the typed line to the hook instead of answering "Unknown command". In both harnesses the expanded command starts with its command line (`/approve <arguments>`), so the hook reads it as typed.
- Approval entries in the guide's FAQ (`docs/guide/faq.md`) and a section on how a decision is recorded in `docs/guide/control-and-safety.md`; threat-model items 21 (an agent that misjudges or lies about intent can record `prompt-judged`, and a prompt sent by an SDK or orchestrator such as `claude -p` counts as the owner's) and 22 (one prompt can record decisions on several tasks); the old items 21 to 30 are now 23 to 32.

### Changed

- The prompt hook's deadline is 20 s (it was 6 s), for writing an approval; finding the waiting task (the task of the branch, or the board) still has 6 s of it. When that read does not answer in time, the reminder is left out, and a typed command that names no task records nothing and asks for the task to be named. A deadline that passes while an approval is being written says that the outcome is unknown instead of "not recorded".
- The outbox never queues a command with `--from-prompt`: its prompt text is on stdin, and a replay has none.
- The prompt log keeps a normalised hash of each prompt, which `--from-prompt` checks the text against; forging the log is now part of threat-model item 18.
- The instruction block and the `sdlc-task-tracking` skill describe the three ways the owner decides, the certainty rule and the comment route for when no session is open; their example phrase names `#<issue>`.
- The package author in `package.json` carries the SobSoft s.r.o. website, and the package is managed by the `sobsoft` organization on npm.

### Fixed

- Owner approval leftovers (#12). A typed command reads the task number even with sentence punctuation stuck to it (`/approve 11.`, `/approve #11,`, `/accept 7!` name the task); `11a`, `11.5` and `#11x` still cannot be read and record nothing. `sdlc reconcile` no longer drops a comment command that names another task (`/approve 12` on #11) or a number it cannot read: it lists the comment as `ignored_approval` with its reason, and records nothing. The README says the owner approves in the agent's session (in words or with `/approve`) or with a comment, not only with a comment.

## [0.3.1] - 2026-11-28

The first release published by the workflow through trusted publishing, so it carries npm provenance.

### Fixed

- The test that keeps email addresses out of the root Markdown files no longer takes an npm package spec such as `agentic-sdlc-kit@0.3.0` for an address.

### Changed

- `CONTRIBUTING.md`: the bootstrap publish with a security key or passkey (`npx -y npm@11 ... --auth-type=web`), and the deadline npm sets for the first trusted publish.
- The kit's own configuration pins `kit_ref: v0.3.0` and records its board.

## [0.3.0] - 2026-11-28

Open-source packaging: the kit is published on npm, has CI and a release workflow, runs on itself in observe mode, and closes the hook and robustness items deferred from 0.2.0.

### Added

- The package is published on npm as `agentic-sdlc-kit` (from 0.3.0). Releases published by the workflow carry npm provenance; 0.3.0, the bootstrap publish by hand, has none. `v0.1.0` and `v0.2.0` were GitHub releases only and never reached npm.
- CI on every push to `main` and every pull request: typecheck, tests, build and a pack smoke test (`scripts/pack-smoke.mjs`: pack, install the tarball into an empty project, run the installed `sdlc`), on Ubuntu with Node 20, 22 and 24 and on macOS with Node 22.
- A release workflow that publishes to npm from a version tag through trusted publishing (OIDC), without an npm token. It checks that the tag matches `package.json`, runs typecheck, tests, build and the pack smoke test first, publishes a version containing `-` (a prerelease such as `0.4.0-rc.1`) under the `next` dist-tag instead of `latest`, and skips a version that is already published. The first publish is manual (`npm publish --provenance=false`, then `npm trust`); `CONTRIBUTING.md` has the steps.
- `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md` (Contributor Covenant 2.1) and `SECURITY.md` (reports through GitHub private reporting).
- An opt-in end-to-end suite, `npm run test:e2e`, that walks a task through `task new`, `stage publish`, an owner approval, `reconcile`, `task checkpoint` and a cancel against a real sandbox repository. It is skipped unless `SDLC_E2E_REPO` is set and is never part of `npm test`.
- A shell rule `api-merge` (enforce only) for merging through `gh api .../merge` or a GraphQL `mergePullRequest` or `enablePullRequestAutoMerge` mutation (`gh pr merge --auto` without `--admin` stays allowed: branch protection governs it, see the threat model); owner-only commands are recognised when run as `node .../dist/cli.js` or `node_modules/.bin/sdlc`.
- `reconcile` mirrors a PR body's `Scope: partial` to the `sdlc:partial` label on that PR, and removes it otherwise.
- `gh` calls time out after 60 s (SIGTERM, then SIGKILL); a timed-out call is not counted as GitHub unreachable, because GitHub may already have applied the request: the command fails (exit non-zero) with a message saying so, instead of being queued and replayed. Network timeouts that `gh` itself reports are still queued.

### Changed

- A `kit_ref` that is a release tag from `v0.3.0` on now renders the registry form `npx -y agentic-sdlc-kit@<version>` in the instructions, skills and reconcile workflow. A branch, a commit and the git-only tags `v0.1.0` and `v0.2.0` keep the `github:SobSoft-s-r-o/agentic-sdlc-kit#<ref>` form.
- `sdlc doctor` checks a release `kit_ref` from `v0.3.0` on with `npm view`, and a branch or a tag below `v0.3.0` with `git ls-remote`, as before; `v0.1.0` and `v0.2.0` pass with a note to move to `v0.3.0` or later.
- The npm package contains only `dist`, `templates`, `INSTALL.md`, `CHANGELOG.md`, `README.md` and `LICENSE`.
- `README.md` and `INSTALL.md` describe the npm install and the requirements.
- Hooks read `mode` from the main checkout's `sdlc.config.yaml`, so a worktree follows a mode change without a commit. Task-state lookups share a checkout cache and have tighter deadlines.
- An owner approval is refused when the PR body was edited after the approving comment, and `--unverified` approvals are stamped no earlier than GitHub's own timestamps.
- `reconcile` prints ignored owner commands, untracked issues and skipped tasks as one summary line; `--json` still lists each of them.
- `sdlc upgrade` and `sdlc uninstall` own only the exact hook commands the kit rendered, so a user hook that merely resembles the kit's is no longer replaced or removed.
- Labels are listed with pagination, so repositories with more than 500 labels are checked correctly (the old code listed at most 500).
- `sdlc doctor` reads Codex hook switches written as inline tables (`features = { hooks = false }`) and is split into per-area modules.
- `sdlc sync` takes over a stale lock atomically, so concurrent syncs never run together, and releases a lock it cannot read back.
- JSON items appended to a one-line array stay on one line; `worktree finish` names an ignored `.env/` directory correctly; a reused `stage publish` comment is reported.

## [0.2.0] - 2026-11-28

Harness hooks: the kit now guards agent tool calls in Claude Code, Codex and Gemini CLI, not only git operations.

### Added

- Harness hooks: `sdlc hook <harness> <event>` runs at session start, on each prompt and before each tool call. The launcher `.sdlc/hooks/run.sh` is installed next to your own hooks, always exits 0 and fails open.
- `mode: observe | enforce`. In `observe` a violation is a warning and a gap recorded on the task; in `enforce` the call is refused. Only the owner changes the mode, with `sdlc config set mode`.
- Shell rules: `gh pr merge --admin`, force pushes and `--no-verify`; launching other AI CLIs; `sdlc config set`; running the hooks by hand; and `sdlc uninstall` and `init --overwrite-modified`, which block in both modes.
- Edit policy: no code edits outside a task or before its plan is approved; protected paths (`sdlc.config.yaml`, `.sdlc/`, `.git`, `.mcp.json`, and harness settings in the repository and in the home directory); a subagent dispatch must name a role and a model tier.
- Owner approvals: `/approve` is accepted from the owner's prompt as well as from issue comments.
- Offline work: an outbox queues commands while GitHub cannot be reached, and `sdlc sync` replays them and records gaps.
- Worktrees: `sdlc worktree start | finish <issue>`, and a radar for orphaned worktrees in `sdlc status`.
- `sdlc doctor` checks for the stack, MCP servers, hooks per harness, hook switches, a hook round trip, the outbox, orphaned worktrees and the git version.
- A [threat model](docs/threat-model.md) with the known bypasses, and updated INSTALL and README.

## [0.1.0] - 2026-11-28

First release. It installs an agentic SDLC into any repository: the task lifecycle is tracked on GitHub Issues and a Projects v2 board, and coding agents (Claude Code, Codex, Gemini) work under shared rules.

### Added

- Core CLI: task lifecycle and stages, approvals, review handoff, deploy and evidence records, and reconcile.
- Installer: `sdlc config suggest | validate` and `sdlc init | upgrade | uninstall`. It renders the instruction block, the skills, 11 agent roles, the MCP config, the PR template, the reconcile workflow and the git hooks, never overwrites your content, and provisions the GitHub board, labels and protection.
- Secret guard: the pre-commit and pre-push hooks run 76 content rules and 10 file-name rules. Output is masked and the guard fails closed; gitleaks is optional.
- `sdlc doctor`: preflight and install checks.

[Unreleased]: https://github.com/SobSoft-s-r-o/agentic-sdlc-kit/compare/v0.5.2...HEAD
[0.5.2]: https://github.com/SobSoft-s-r-o/agentic-sdlc-kit/compare/v0.5.1...v0.5.2
[0.5.1]: https://github.com/SobSoft-s-r-o/agentic-sdlc-kit/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/SobSoft-s-r-o/agentic-sdlc-kit/compare/v0.4.1...v0.5.0
[0.4.1]: https://github.com/SobSoft-s-r-o/agentic-sdlc-kit/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/SobSoft-s-r-o/agentic-sdlc-kit/compare/v0.3.1...v0.4.0
[0.3.1]: https://github.com/SobSoft-s-r-o/agentic-sdlc-kit/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/SobSoft-s-r-o/agentic-sdlc-kit/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/SobSoft-s-r-o/agentic-sdlc-kit/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/SobSoft-s-r-o/agentic-sdlc-kit/releases/tag/v0.1.0
