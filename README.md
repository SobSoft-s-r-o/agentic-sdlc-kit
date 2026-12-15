# agentic-sdlc-kit

**Agentic software development, under control.** Your coding agent tracks its own work as a task on a GitHub Projects board and follows a proven lifecycle: intake, brainstorming, planning, implementation, verification, review, delivery and deployment. It pauses for your approval at the decisions that matter. Merging, deploying and touching production data stay with you.

Works with Claude Code, OpenAI Codex, Gemini CLI and any `AGENTS.md`-aware agent. On npm as [`agentic-sdlc-kit`](https://www.npmjs.com/package/agentic-sdlc-kit); the binary is `sdlc`.

> Status: core CLI, installer and harness hooks available; on npm as `agentic-sdlc-kit` from version 0.3.0

![The Projects board the kit keeps current: one card per task, moved by the agent's own commands](https://raw.githubusercontent.com/SobSoft-s-r-o/agentic-sdlc-kit/main/docs/images/board-03-in-review.png)

## What you get

- **Every request becomes a task.** Before touching anything, the agent opens a GitHub issue with a hidden state comment and a card on your board.
- **A route, not improvisation.** The design and the plan are published on the issue, and the task pauses until you approve. You decide in the agent's session, in your own words or with `/approve`, or with an `/approve` comment on the issue. Only then does the agent write code, in its own worktree and branch.
- **A board that is always current.** Status, phase, who it waits on, the current and next step, pending deploy targets. `sdlc status` gives the same view in the terminal.
- **You hold the gates.** By default only you merge and deploy. Hooks refuse `gh pr merge` (the rule `agent-merge`), merges through the API, other AI CLIs and changes to the kit's own settings. In `observe` mode they warn; in `enforce` mode they block. With `merge_policy: agent_when_green` an agent merges a task PR only through `sdlc merge`, behind gates recorded for the PR's head commit; a PR on a risk path and a task with an unsafe gap stay yours, and so does a release PR. Use it where a merge is not itself a deploy.
- **Secrets stay out.** A commit and push guard blocks credentials in every mode, and push protection backs it up on GitHub.
- **Survives restarts.** A new session is told its task, phase and next step.
- **Releases you confirm once.** With a `release` block, the tasks that wait on a release target ship together: `sdlc release plan` works out the version and what holds it, `sdlc release candidate` prepares the release PR, and your merge of that PR is the only confirmation. The tag and the release follow, and a `deployment-manager` role runs the two commands without ever merging, tagging or deploying.

## Why Superpowers and graphify

The kit's phases rest on two tools, so the kit installs both, after you confirm.

- **[Superpowers](https://github.com/obra/superpowers)** gives the agent the discipline the phases expect: a design before code, a written plan, test-driven development, systematic debugging and code review. Without it the phases still run, but the agent has no skills for doing each one well.
- **graphify** (`graphifyy` on PyPI) gives the agent a map of the repository: a knowledge graph it queries instead of grepping the code base on every task. That is faster and saves tokens. The kit builds only the free AST graph; no model is called.

How it works:

- During install, the agent explains both tools and asks you to confirm each one. On a yes, `sdlc init` installs it (`stack.superpowers`, `stack.graphify`); on a no, the key is set to `false` and nothing is installed. `--skip-stack-install` lists the commands instead of running them, and `sdlc upgrade` never installs anything.
- After a commit, a merge or a branch checkout, the git hooks (`post-commit`, `post-merge`, `post-checkout`) start `graphify update .` in the background, so the graph stays current without slowing git down. They do it only when `stack.graphify` is on and graphify is on the PATH. Output goes to `.sdlc/cache/graphify.log`.
- `sdlc doctor` warns when either tool is missing or turned off, and when there is no graph. It never fails over them.

## Install

Ask your coding agent to install it. In the repository you want to set up, give it this prompt:

```text
Install agentic-sdlc-kit from https://github.com/SobSoft-s-r-o/agentic-sdlc-kit into this repository. Follow its INSTALL.md.
```

The agent runs the preflight, detects your setup, asks you the install questions one at a time (agents, board, mode, task types, deploy targets, quality gate, merge policy, MCP servers, where secrets live, models, stack, owners, language), shows you `sdlc.config.yaml` and the plan, installs, and opens a pull request for you to review. The steps only you can do (tokens, MCP approvals) are listed at the end. The full procedure is in [INSTALL.md](INSTALL.md); what it looks like for you, with screenshots, is in [the installation guide](docs/guide/installation.md).

## Requirements

- Node.js 20 or newer
- git 2.31 or newer
- the [GitHub CLI](https://cli.github.com) (`gh`), logged in (`gh auth login`)

The package is [`agentic-sdlc-kit` on npm](https://www.npmjs.com/package/agentic-sdlc-kit) and its binary is `sdlc`. Add it to a project with `npm install --save-dev agentic-sdlc-kit`, or run a release once with `npx -y agentic-sdlc-kit@<version> <command>`; the walkthrough below uses both.

## Guide

| | |
|---|---|
| [Overview](docs/guide/index.md) | What the kit is and the problem it solves |
| [How it works](docs/guide/how-it-works.md) | CLI, state comment, board, git and harness hooks, reconcile |
| [Installation](docs/guide/installation.md) | The install run step by step, and what changes |
| [Task lifecycle](docs/guide/task-lifecycle.md) | One real task from request to deployment |
| [Releases](docs/guide/releases.md) | Batched releases: the plan, the release PR, the tag after your merge |
| [The board](docs/guide/board.md) | Fields, views, how commands move cards |
| [Control and safety](docs/guide/control-and-safety.md) | Owner gates, `observe` and `enforce`, what is blocked, secrets |
| [Configuration](docs/guide/configuration.md) | `sdlc.config.yaml`, key by key |
| [CLI reference](docs/guide/cli-reference.md) | Every `sdlc` command |
| [FAQ](docs/guide/faq.md) | Troubleshooting, limits, upgrading |

What the layers guarantee, and what an agent with a shell can still do, is in [the threat model](docs/threat-model.md). The design behind it all is in [docs/superpowers/specs](docs/superpowers/specs/2026-11-27-agentic-sdlc-design.md).

## Two-minute walkthrough

Run these yourself instead, from the root of a git repository with `gh` logged in. `<version>` is a release on npm, from `0.3.0` on (for example `0.3.0`; `v0.1.0` and `v0.2.0` were never published). To try `main` or a commit instead, write `github:SobSoft-s-r-o/agentic-sdlc-kit#<ref>` where the commands say `agentic-sdlc-kit@<version>`.

```sh
npx -y agentic-sdlc-kit@<version> doctor --preflight       # git, Node, gh, repository
npx -y agentic-sdlc-kit@<version> config suggest --write   # sdlc.config.yaml from what it finds
$EDITOR sdlc.config.yaml                    # answer the questions of INSTALL.md; set kit_ref to v<version>
npx -y agentic-sdlc-kit@<version> init --dry-run           # the plan; nothing is written
npx -y agentic-sdlc-kit@<version> init                     # files, git hooks, board, labels, protection
$EDITOR sdlc.config.yaml                    # init printed "Created project #N": set github.project.number to N
npm install --save-dev agentic-sdlc-kit@<version>          # the git hooks need sdlc to resolve
npx --no-install sdlc doctor                # expect only actions.secret and mcp.token to complain (possibly also secrets.pushProtection, mcp.claude)
```

Those go away with the owner-only steps in [INSTALL.md](INSTALL.md): `gh secret set SDLC_TOKEN`, and a GitHub token in your OS keystore exported as `GITHUB_PERSONAL_ACCESS_TOKEN`. Then commit the result on a branch, open a pull request, and give the agents their work as tasks: `npx --no-install sdlc task new --type <type> --title "..." --summary "..."`.

## CLI

`sdlc` tracks each task as a GitHub issue with a hidden state comment and mirrors it onto a Projects v2 board. It needs the [GitHub CLI](https://cli.github.com) (`gh`), authenticated, and reads `sdlc.config.yaml` from the root of the git repository (override with `--config <path>`). Every command prints JSON with `--json` and exits non-zero on failure.

After the project install above, run it as `npx --no-install sdlc <command>`: a dev dependency is in `node_modules/.bin`, not on the PATH. Plain `sdlc <command>`, as written below, works after a global install (`npm install --global`).

Tasks and the board:

- `sdlc task new | set-type | checkpoint | block | reopen | pull` - create a tracked task, change its type, record progress, block a task on a question for the owner, reopen a done task, or pull a Ready task into implementation. `sdlc task new --backlog` files the task in the backlog instead (it needs a `flow` block in `sdlc.config.yaml`): nothing starts until a phase is started on it, and its issue carries the `sdlc:backlog` label while it waits. `sdlc task pull [<issue>]` (also needs `flow`) takes the Ready task with a checked plan that was approved first, or the one named, into implementation, and is refused with `Not pulled: ...` while a work-in-progress limit of `flow.wip` is reached, and for a task whose plan has no checked Ready block; it is never queued for `sdlc sync`. `sdlc task block <issue> --question "<text>"` posts the question on the issue, then records the status Blocked, waiting on the owner; it is refused, with nothing posted, for a task in Backlog, Ready, Awaiting deployment or Done, and for an empty question. The next phase start, a handoff or `sdlc merge`, or `sdlc task checkpoint <issue> --status in_progress --waiting-on agent`, ends the block (`--status in_progress` alone leaves the task waiting on the owner). It is never queued for `sdlc sync`.
- `sdlc group new | add | remove` - create a feature group (an issue labelled `sdlc:group`, put on the board), make a task a member of it (a sub-issue of the group), or take one out. All three need a `flow` block in `sdlc.config.yaml` and are refused without one. `add` refuses an issue that is not a feature group, a closed group, a task that is not tracked or is done or cancelled, a task that already belongs to another group (a task has at most one), and a task whose parent is in another repository; `remove` refuses an issue that is not a feature group. `sdlc task new --group <n>` files the new task in a group at once; an issue that is not an open feature group is refused before anything is created, and when the link fails after that the task stays created and the error says to run `sdlc group add`. None of these is queued for `sdlc sync`. A member's plan names its group in the Ready block (`group` and `inert`, see `stage publish`); every member but the one that wires the group in leaves its code inert when it merges.
- `sdlc stage start | publish` - start a phase, or post its result as an issue comment. With a `flow` block, `stage publish <issue> planning` first checks that the plan has one valid fenced `sdlc-ready` block (`acceptance`, `touch`, `tests`, `targets`, `risk` and `size`), and refuses it, with nothing posted, when it has none; a plan of size `L`, or whose `touch` list is longer than `flow.ready.max_touch` (default 20, at most 50), is told to split the task. A task that belongs to a feature group adds two optional keys, `group` (the group's issue number) and `inert` (`true`, or `false` for the one member that wires the group in); `inert` goes with `group` and nothing else, the group must be an open `sdlc:group` issue with the task as its sub-issue, and at most one member of a group may say `inert: false`.
- `sdlc evidence add` - record the evidence (a backup, a dry run) a task type requires before review, or, with `merge_policy: agent_when_green`, a `review` or `security` verdict bound to a PR's head commit (`--kind review|security --pr <n> --ref <link>`; a push makes it stale).
- `sdlc evidence revoke` - after a `Verdict: changes`, take back the `review` or `security` evidence of a PR's current head commit (`--kind review|security --pr <n> --reason "<one line>"`); no later evidence of that kind can be recorded for that commit, and a new commit is reviewed as usual.
- `sdlc review handoff` - hand a task over for review with a linked pull request.
- `sdlc merge <issue> --pr <n>` - with `merge_policy: agent_when_green` in `sdlc.config.yaml` on the default branch (read through GitHub, never from the checkout; `--config` is refused), turn GitHub auto-merge on for a task's PR once every gate holds at its head commit: a passed `task` gate run, `review` evidence, `security` evidence for the paths in `merge.security_paths`, no file on `merge.risk_paths`, every file inside the plan's `touch` list and no unsafe gap since the plan was approved (it refuses while gaps of the task are only in the local log, so run `sdlc sync` first, and the state keeps the time of the newest unsafe gap beyond the 20 newest gaps). The default branch must be protected with a required status check, and "Allow auto-merge" must be on. Auto-merge is turned on with `expectedHeadOid` set to the checked commit and merges only when GitHub's required checks pass; no `--admin`, no force. It writes nothing and exits 1 when a gate or a setting fails, and exits 0 and writes nothing when the PR is the owner's merge (a risk path, a change to `sdlc.config.yaml`, anything under `.sdlc/` (`.sdlc/agents/custom/` too), the harness settings, `.github/workflows/` or a role, instruction or skill file, an unsafe gap, a release PR). Observe mode does not soften it, and it is never queued for `sdlc sync`. A release PR is always the owner's merge. See [Agent merges](docs/guide/control-and-safety.md#agent-merges).
- `sdlc gate plan | run` - run only the checks a change needs. The `quality` block of `sdlc.config.yaml` maps changed files to scopes and their test commands; without it the whole `quality_gate` runs, and a config with neither is refused. `plan` shows what would run and why, for the checked-out task branch (`--task <issue>`), for `--range <base>..<head>`, or for a list of paths without reading git (`--files <path...>`); `--gate task|release` picks the gate (`task` by default, `release` for a range). `run` runs the commands in order and stops at the first failure (`--keep-going` runs them all); with `--task` it records the commit, the mode and whether it passed on the task, and a record that cannot be written fails the command (a board sync that fails after the record is saved does not). It tests the checkout, so the head must be `HEAD` and no tracked file modified or untracked file left that is not ignored, before the commands; a check that leaves the checkout different from the commit fails the run. A `--range` run records nothing. Neither is ever queued for `sdlc sync`.
- `sdlc approve` - record an owner decision: approve a stage, accept a result, confirm a run, or cancel. The source is the owner's comment (`--comment-url`) or, for an agent, the owner's latest prompt (`--from-prompt <key>`, the prompt text on stdin; the issue then quotes what the owner wrote).
- `sdlc deploy record` - record that a commit is deployed to a target.
- `sdlc reconcile` - bring tasks, the board and issues in line with merges, approvals and deployments (`--dry-run` only reports). It reads open tasks and those closed within `reconcile.closed_lookback_days` (default 30); `--all` reads every task. It also adds the `sdlc:partial` label to a task's PR whose body says `Scope: partial` and removes it from any other, keeps the `sdlc:backlog` label of a task's issue in line with the task (added while the task is in Backlog, removed otherwise; reported as `task_label`), closes a feature group once all its members are done or cancelled and at least one is done, and reopens a closed one that has a member that is not done (with a `flow` block, full runs only; reported as `group_closed`, `group_reopened` and `group_status`), closes an open release milestone `v<x.y.z>` whose issues are all closed (with a `release` block, full runs only; reported as `milestone_closed`), and records the gap `merge-head-changed` on a task whose PR `sdlc merge` turned auto-merge on for and that merged at another commit than the one it checked (`gap_recorded`; a partial PR merged that way puts the task back to waiting on the agent), and prints owner commands that did not count as one summary line (`--json` lists every action).
- `sdlc release plan` - plan the next batched release: the tasks awaiting deployment that wait on a target delivered by a release (`deploy.via: release`) are its members, the version is the highest bump of their types (`--release-version <x.y.z>` sets it), and with a `flow` block each feature group with a member among them is `complete`, `inert` or `holding`. A plan that is not held writes the milestone `v<version>`; a held one writes nothing and exits 1. Needs a `release` block in `sdlc.config.yaml` and is refused without one; `--json` prints the plan.
- `sdlc release candidate` - build the release candidate once the plan is not held: the branch `release/v<version>` from `origin/<default branch>` (or that branch with `origin/<default branch>` merged in), one commit `release: v<version>` with the new version and the changelog, the release gate on `<previous tag>..HEAD`, a push (never forced) and the PR `Release v<version>` opened or updated. The branch is built in the worktree `.worktrees/release`, so your checkout is not touched. Exits 1 when the gate fails, with the PR open all the same; `--release-version <x.y.z>` sets the version, `--json` prints the result. With a `release` block the `deployment-manager` role (deep, cannot edit) runs `release plan` and `release candidate`, explains the batch to the owner and never merges the release PR, pushes or moves a tag, or deploys; a config without the block has no such role.
- `sdlc status` - show tasks by status, what waits on the owner, what is stale (`--stale-days`, default 7), untracked issues, what reconcile would change, what waits for `sdlc sync` (`Queued for sync:`) and the orphan worktrees (`--all` also lists tasks closed before the lookback). With a `flow` block Backlog is a group of its own, the Ready group is in pull order with the size and risk of each plan (or `plan not checked: publish it again`), a "Work in progress" block shows each limit of `flow.wip` with its count, and a `Groups` section lists each open feature group with its progress and how many of its members have merged.
- `sdlc status --flow` - show the flow numbers instead of the status: lead time (issue created to Done), cycle time (pull to final merge) and the wait for a deploy, each as the median, the 85th percentile and the number of tasks; throughput per ISO week; the tasks blocked now and the time blocked. `--days <n>` sets the window (1 to 3650, default 30) and `--json` prints it for a script. A time that is not known is shown as unknown, never as 0. See [The board](docs/guide/board.md#flow-numbers).
- `sdlc sync` - replay the commands that were queued while GitHub was unreachable and record the gaps the harness hooks logged (`--dry-run` only lists them). The queue is `.sdlc/cache/outbox.jsonl` in the main checkout; only `stage start`, `stage publish`, `evidence add`, `review handoff`, `approve` and `task checkpoint` are ever replayed, and never one with `--from-prompt` (its prompt text is on stdin and a replay has none). `merge`, `task block` and `evidence add --pr` are never queued: they read GitHub as it is when they run.
- `sdlc worktree start | finish` - create the worktree `.worktrees/<issue>-<slug>` of a task from the fetched default branch, and after the merge remove it and its branch. Nothing is forced: `finish` refuses while the worktree has uncommitted or untracked changes or holds an ignored `.env*` file, while the task is neither Awaiting deployment nor Done and none of its PRs has merged (after a reopen: no final PR has merged since), and when run from inside the worktree (`--dry-run` shows the plan). A cancelled or accepted task finishes too; when `git branch -d` keeps the branch because it has commits that are not merged, `finish` says how many and why.
- `sdlc board ensure` - create the board or add its missing fields, options and views (add-only). With a `flow` block that includes the Backlog option and the `sdlc:backlog` and `sdlc:group` labels.

Installing and checking:

- `sdlc config validate | suggest` - check `sdlc.config.yaml`, or print one suggested from the repository (`suggest --write` creates it when it does not exist).
- `sdlc config set mode <observe|enforce>` - switch the enforcement mode (`--dry-run` only reports). Owners only: a login listed under `agents` is refused, and the harness hooks block an agent from running it. Run `sdlc upgrade` afterwards so the instructions and hooks match, and commit and push the config. The harness hooks read the mode and the merge policy from the main checkout, so run it there and it applies to all worktrees at once; the rest of the config is per checkout.
- `sdlc init` - install the managed files, git hooks and GitHub setup (board, labels, branch and push protection) for `sdlc.config.yaml`, and install Superpowers and graphify when their `stack` keys are on (`--dry-run` only reports, `--skip-github` leaves GitHub alone, `--skip-stack-install` lists the Superpowers and graphify commands instead of running them, `--overwrite-modified` replaces files you edited). It commits nothing.
- `sdlc upgrade` - bring the managed files up to the installed kit version and remove what it no longer generates (`--dry-run`, `--overwrite-modified`). It never touches GitHub.
- `sdlc uninstall` - remove the managed files and the git hooks path, keeping everything you wrote and edited (`--dry-run`). The board, labels and issues on GitHub remain.
- `sdlc doctor` - check the machine and the installation, with a fix for each failure (`--preflight` runs only the checks that need no config). With `merge_policy: agent_when_green` it also checks that GitHub is set up for agent merges (`merge.protection`, `merge.requiredChecks`, `merge.autoMerge`, and `merge.quality` as a warning).
- `sdlc githook <name>` - run one of the kit's git hooks, including the secret guard. The scripts in `.sdlc/githooks` call it; you do not run it by hand.
- `sdlc hook <harness> <event>` - run one of the kit's harness hooks (`claude`, `codex` or `gemini`; `session-start`, `prompt` or `pre-tool`). Claude Code, Codex and Gemini CLI call it through the launcher `.sdlc/hooks/run.sh`, which always exits 0; you do not run it by hand, and agents are blocked from running it.

Run `sdlc <command> --help` for the options of each command.

## Contributing, security and changes

Setup, tests and commit style are in [CONTRIBUTING.md](CONTRIBUTING.md); everyone taking part follows the [Code of Conduct](CODE_OF_CONDUCT.md). Report a vulnerability privately, as [SECURITY.md](SECURITY.md) describes. What changed in each release is in [CHANGELOG.md](CHANGELOG.md).

License: MIT
