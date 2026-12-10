# CLI reference

Every `sdlc` command in one line each, with the options you will use most. For the full set, run `sdlc <command> --help`.

**How to run it.** After installation, as a dev dependency: `npx --no-install sdlc <command>`. Before installation, or without the dependency: `npx -y agentic-sdlc-kit@<version> <command>`. Plain `sdlc` works after `npm install --global agentic-sdlc-kit`.

**Common to all commands.** `--json` prints machine-readable output. `--config <path>` reads another config file. A failure exits non-zero. The commands use `gh`, so they act as the account `gh` is logged in as.

## Tasks

| Command | What it does |
|---|---|
| `task new --type <id> --title "<t>" --summary "<s>" [--body "<b>"]` | Create a task: issue, labels, state comment, board card, first phase |
| `task new --issue <n> --type <id> [--summary "<s>"]` | Adopt an existing issue as a task |
| `task new ... --backlog` | With either form: file the task in the backlog. The task is Backlog, waits on no one and starts nothing until a `stage start`, and its issue gets the label `sdlc:backlog`. Needs a `flow` block; without one it is refused before anything is created. Never queued |
| `task new ... --group <n>` | With either form: make the new task a member of feature group `<n>` once it is tracked. Needs a `flow` block; without one it is refused before anything is created. The group is checked first: an issue that is not an open feature group is refused before anything is created. When the link fails after that (for example an adopted issue already belongs to another group), the task stays created and the error says to run `sdlc group add <n> <issue>` |
| `task set-type <issue> <type> [--comment-url <url>]` | Change the type of a task that is not done. A type that ends on less needs an owner `/approve type <id>` in `enforce`. With a `flow` block, a task that was not pulled loses the checked Ready block of its plan when its type changes, with a warning, and its plan must be published again |
| `task checkpoint <issue> --current "<step>" --next "<step>" [--agent <harness/role>] [--waiting-on owner\|agent\|external\|none] [--status in_progress\|blocked]` | Record progress on the board without adding a comment |
| `task reopen <issue>` | Reopen a done task |
| `task pull [<issue>] [--agent <name>]` | Needs a `flow` block. Pull a Ready task into implementation: the one named, else the Ready task with a checked plan that was approved first. It is then In progress, waiting on the agent. Prints `Pulled #<n>: In progress, Implementation`, or `No task is Ready.` and exits 0 when none is. When the only Ready tasks have no checked Ready block in their plan, it prints `No Ready task has a checked plan: publish its plan again (see sdlc status).` and exits 0; with `--json` the result is `{"pulled":null,"uncheckedReady":[<issue>,...]}`. A pull by name of a task whose plan has no checked block is refused with `#<n> has no checked Ready block in its plan: publish the plan again (...) and get the owner's approval`, and nothing is written. Refused with `Not pulled: ...` while a column that has a limit in `flow.wip` is full (In progress, In review or Awaiting deployment), and nothing is written. `--agent` names who takes the task. Never queued for `sync`: when GitHub is unreachable it fails |

## Feature groups

A feature group is an issue labelled `sdlc:group` whose sub-issues are its member tasks (see [Task lifecycle](task-lifecycle.md#feature-groups)). All three commands need a `flow` block and are refused without one (`groups need a flow block in sdlc.config.yaml`). None is queued for `sdlc sync`.

| Command | What it does |
|---|---|
| `group new --title "<t>" --summary "<s>"` | Create the group issue with the label `sdlc:group` and put it on the board. A group that was created but could not be put on the board says so |
| `group add <group> <issue>` | Make a task a member (a sub-issue) of the group. Refuses an issue that is not a feature group, a closed group, an issue that is not a tracked task, a task that is done or cancelled, a task that already belongs to another group (the error names it), and a task whose parent is in another repository (`#<issue> already has a parent in another repository`). A task that is already a member stays one |
| `group remove <group> <issue>` | Take a task out of the group, open or closed. Refuses an issue that is not a feature group, and does nothing when the task is not a member |

## Releases

Batched releases (see [Releases](releases.md)): the tasks that wait on a `deploy.via: release` target ship together in one release PR that the owner merges. Both commands need a `release` block and are refused without one (`release needs a release block in sdlc.config.yaml`). Neither is queued for `sdlc sync`. The flag is `--release-version`, not `--version`, which belongs to the program.

| Command | What it does |
|---|---|
| `release plan [--release-version <x.y.z>] [--json]` | Show what the next release ships, after a `git fetch origin`: the members (tasks Awaiting deployment that wait on a release target), the version and why (the highest bump of the member types, a `feature` minor and any other type a patch; `--release-version` sets it, must be greater than the current version, and is the only way to a major one), the targets each member waits on, and with a `flow` block each feature group with a member as `complete`, `inert` or `holding` (a merged member that is not `inert: true` holds the release and is named). A plan that is not held creates or renames the milestone `v<version>` and puts the members and the complete groups in it; that is all it writes. The version is read from `origin/<default branch>`. Refused, with nothing written, while the tag `v<current>` is on `origin` and holds a member (its release is not published or reconciled yet). Exits 1 when the release is held or refused, 0 when it is ready or nothing awaits a release target |
| `release candidate [--release-version <x.y.z>] [--json]` | Run the plan and refuse while it is held or empty. Then, in the linked worktree `.worktrees/release` (never your checkout): build `release/v<version>` from `origin/<default branch>` (or merge `origin/<default branch>` into the branch that is already on `origin`), make one commit `release: v<version>` with the new version and the rebuilt changelog, run the `release.setup` commands and the release gate (`<previous v* tag>..HEAD`; none without a `quality` block), push without force, and open or update the PR `Release v<version>`. The body has the lines `Release:`, `Base:` and `Includes`, never `Related to`. A changed version closes the open PR of the earlier one with a comment and keeps its branch. A failed gate still opens the PR and exits 1. Refuses a leftover `.worktrees/release`, a local release branch with commits the command did not make, and a plan refused while `v<current>` is tagged but its release is not finished |

## Phases, evidence, review

| Command | What it does |
|---|---|
| `stage start <issue> <phase>` | Start a phase of the task's type. Phases only move forward |
| `stage publish <issue> <phase> --file <summary.md> [--needs-approval]` | Post the phase result as an issue comment and record a revision. With `--needs-approval` the task pauses until the owner approves. With a `flow` block, the `planning` result of a type that has a `planning` phase must carry one valid fenced `sdlc-ready` block (fields in [Task lifecycle](task-lifecycle.md#3-you-approve)): it is checked first, in `observe` too, and a plan without a valid block is refused with the problems it finds in the fields listed, nothing posted and the state unchanged. A plan of size `L`, or with more `touch` entries than `flow.ready.max_touch`, is also told to split the task, as is a block over 16,384 characters or 300 lines. The checked block is stored with the revision, and the comment starts with a `#### Checked Ready block` section that shows it as YAML, before the plan's text. A plan that contains `<!--` or a line `#### Checked Ready block` is refused. With `group` and `inert` in the block (a member of a [feature group](task-lifecycle.md#feature-groups)), the group must be an open `sdlc:group` issue and the task its sub-issue, a sub-issue of a group must name it, `inert` goes with `group` and nothing else, and at most one member of a group says `inert: false`; the checked section then also shows `group: #<n>` and `inert: yes` or `no` |
| `evidence add <issue> --kind backup\|dry_run --ref "<link>"` | Record evidence a type requires before review (`production-data`) |
| `review handoff <issue> --pr <n> [--targets a,b]` | Link the PR and move the task to In review, waiting on the owner |
| `gate plan --task <issue>\|--range <base>..<head>\|--files <path...> [--gate task\|release]` | Show which checks a change needs, and why: the mode (`scoped`, `full` or `skipped`), the changed files by scope, the skipped files and the commands. Runs nothing and writes nothing. `--task` reads the changes of the checked-out branch, which must be the branch of that task, from its merge base with `origin/<default branch>` as it is locally (nothing is fetched), `--range` the changes from the merge base of the two revisions to the second, `--files` a list of paths without reading git. `--gate` defaults to `task`, and to `release` with `--range`. A config without `quality_gate` is refused |
| `gate run --task <issue>\|--range <base>..<head> [--gate task\|release] [--keep-going]` | Run those commands in the root of the current checkout, in order, and stop at the first failure unless `--keep-going`. The command output goes to stderr, the summary to stdout. It refuses a checkout that is not the commit it tests: the head must be `HEAD`, and no tracked file may be modified and no untracked file that is not ignored may be there. A check that leaves the checkout different from the commit (HEAD moved, a file changed or left behind) fails the run. A `skipped` plan passes without running anything. `--gate` defaults to `task`, and to `release` with `--range`. With `--task` (the checked-out branch must be the task's) the result (commit, mode, scopes, levels, passed) is recorded on the task, for a `skipped` plan too; a record that cannot be written fails the command, and the summary says `NOT RECORDED` (with advice to run it again only when GitHub did not answer); when only the board sync failed after the record was saved, the summary says so and the exit code follows the checks. A `--range` run records nothing. In CI the commands inherit the environment and the config is read from the checked-out tree, so the branch under test defines what runs: do not run it on an untrusted branch with secrets in the environment. Exits 1 when a check failed or the record was not written. Never queued for `sync` |
| `approve <issue> approve\|accept\|ran\|cancel --comment-url <url> [--phase <p>] [--reason "<r>"]` | Record an owner decision from the owner's comment. `--unverified` is accepted only in `observe` mode |
| `approve <issue> approve\|accept\|ran\|cancel --from-prompt <key>` | Record an owner decision the agent judged from the owner's latest prompt, recorded as `prompt-judged`. The prompt text comes on stdin; `<key>` is the one the prompt hook's reminder names. Refused when the text is not the owner's latest prompt in this checkout's session, when the prompt is older than the phase result, when the task does not wait for that decision (`approve`, `accept`, `ran`; the reason names what waits), when it was already recorded, and together with `--comment-url` or `--unverified`. Never queued for `sync` |

## Delivery and state

| Command | What it does |
|---|---|
| `deploy record --target <name> --sha <sha> [--verify "<cmd>"]` | Record a deployment that already happened: a GitHub deployment, a delivery report, and Done once every target is deployed. `--target` and `--sha` are required; the commit must be on the default branch |
| `reconcile [--issue <n>] [--dry-run] [--all]` | Apply merges, owner comments and deployments to the state, the board and the issues, and keep the `sdlc:backlog` label of each issue in line with its task (`task_label`). With a `flow` block, a full run (no `--issue`) also closes a feature group whose members are all done or cancelled, at least one done (`group_closed`), reopens a closed group that has a member that is not done, with a comment (`group_reopened`), and sets the group's board Status (`group_status` when its progress changed). With a `release` block, a full run also closes each open milestone titled `v<x.y.z>` that has no open issue and at least one closed one (`milestone_closed`). Idempotent |
| `status [--stale-days <n>] [--all]` | Read-only overview: tasks by status, what waits on the owner, stale tasks, untracked issues, pending reconcile changes, the sync queue, orphan worktrees. With a `flow` block the Ready group is in pull order, each Ready line ends with `size M, risk low` or, when its plan has no checked block, `plan not checked: publish it again`, and when a limit is set a "Work in progress" block shows each limit with its count (see [The board](board.md#sdlc-status)). With a `flow` block a `Groups (<n>)` section lists each open feature group with its progress and how many of its members have merged. With `--json`, a task summary has the optional fields `size` (`S` or `M`) and `risk` (`low`, `medium` or `high`) when its plan has a stored Ready block, and `groups` lists the open groups with their members |
| `sync [--dry-run]` | Replay commands queued while GitHub was unreachable, and record the gaps the hooks logged. Exit 0 done, 75 still offline, 1 a command failed for good |

## Worktrees and board

| Command | What it does |
|---|---|
| `worktree start <issue> [--dry-run]` | Create `.worktrees/<issue>-<slug>` on `task/<issue>-<slug>` from the fetched default branch |
| `worktree finish <issue> [--dry-run]` | After the merge, or once the task is cancelled or accepted, from the main checkout: fast-forward the default branch when it can, remove the worktree, delete the branch. Never forced; a branch `git branch -d` refuses to delete is kept, and the output says why |
| `board ensure` | Create the board, or add its missing fields, options, views and labels. Add-only. Run it after enabling a task type or the `flow` block, which adds the Backlog option and the labels `sdlc:backlog` and `sdlc:group` |

## Install and maintenance

| Command | What it does |
|---|---|
| `doctor [--preflight]` | Check the machine and the installation, with a fix per failure. `--preflight` needs no config |
| `config suggest [--write]` | Print a config detected from the repository. `--write` creates the file when there is none |
| `config validate` | Check the config: `Config OK` or the issues |
| `config set mode observe\|enforce [--dry-run]` | Switch the mode. Owners only; the hooks block an agent from running it |
| `init [--dry-run] [--skip-github] [--skip-stack-install] [--overwrite-modified]` | Install the managed files, git hooks, board, labels, branch and push protection, and Superpowers and graphify for the `stack` keys that are on. `--skip-stack-install` and `--dry-run` list the stack commands instead of running them. Commits nothing; the files are idempotent |
| `upgrade [--dry-run] [--overwrite-modified]` | Re-render the managed files from the installed kit version. Never touches GitHub |
| `uninstall [--dry-run]` | Remove the managed files and the git hooks path. Keeps your config, custom roles and edits. GitHub is left alone |

## Called for you

| Command | Called by |
|---|---|
| `githook <name>` | the scripts in `.sdlc/githooks` |
| `hook <harness> <event>` | the harness hooks, through `.sdlc/hooks/run.sh`. Running it by hand is blocked as a hook spoof |

Next: [FAQ and troubleshooting](faq.md)
