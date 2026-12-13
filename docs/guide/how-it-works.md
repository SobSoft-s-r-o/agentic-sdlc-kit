# How it works

This page explains the parts of the kit and how they fit together: the `sdlc` CLI, the config file, the task state on GitHub, the board, the two kinds of hooks, reconcile, and the offline queue. No part needs a server of its own. Everything lives in your repository and on GitHub.

## The picture

```mermaid
flowchart LR
  subgraph Session["Agent session (Claude Code, Codex, Gemini CLI)"]
    A[Agent] -->|tool calls| HH["Harness hooks<br/>session-start · prompt · pre-tool"]
    A -->|runs| CLI["sdlc CLI"]
  end
  O[Owner] -->|"/approve, merge, deploy"| GH
  CLI -->|gh| GH
  subgraph GH["GitHub"]
    I["Issue + hidden state comment"]
    B["Projects v2 board"]
    PR["Pull requests"]
    D["Deployments"]
  end
  HH -->|reads task, records gaps| CLI
  G["Git hooks<br/>pre-commit · post-commit · pre-push · post-merge · post-checkout"] -->|secret guard, branch rules, reconcile, graph update| CLI
  W["Reconcile workflow (GitHub Actions)"] -->|merges, comments, deployments| GH
  C[(sdlc.config.yaml)] --> CLI
```

## `sdlc`, the CLI

`sdlc` is the only thing that writes task state. The agent runs it at every step: `task new`, `stage start`, `stage publish`, `review handoff`, `deploy record`, and so on. It talks to GitHub through the GitHub CLI (`gh`), so it acts as whatever account `gh` is logged in as. It reads `sdlc.config.yaml` at the root of the repository. Every command accepts `--json` and exits non-zero on failure. The [CLI reference](cli-reference.md) lists them all.

Installed as a dev dependency, it runs as `npx --no-install sdlc <command>`. Before installation it runs as `npx -y agentic-sdlc-kit@<version> <command>`.

## `sdlc.config.yaml`

One file holds every choice the kit needs. It covers which agents work here, the board, the mode, the enabled task types, deploy targets, the quality gate, owners and agent accounts, the merge policy, MCP servers, models and the language. `init` and `upgrade` render the instruction files, hooks and agent roles from it. You change the config, not the generated files: edits between the managed markers are overwritten. See [Configuration](configuration.md).

## A task on GitHub

Each task is one GitHub issue with:

- **labels**: `sdlc:task` and `type:<type>`, and `sdlc:backlog` while the task waits in Backlog (only with a `flow` block);
- **parent**: with a `flow` block, a task can be a sub-issue of a feature group, an issue labelled `sdlc:group` (see [Task lifecycle](task-lifecycle.md#feature-groups)). The link is GitHub's own sub-issue link, not a field of the state;
- **one hidden state comment**, a JSON document that `sdlc` edits in place. It ends with *"Managed by agentic-sdlc-kit. Do not edit."* It holds the type, status, phase, who the task waits on, a summary, the current and next step, the PRs, each phase's revisions and approvals, deploy targets, evidence and the recorded gaps;
- **one readable comment per published phase**, such as "Brainstorming — revision 1", in a fixed order: Goal, Decision, Alternatives, Scope, Criteria, Approval;
- **a card on the board**, whose fields are a projection of the state.

![The board's side panel for a task: the state comment (JSON) on the left, the projected fields on the right](../images/board-05-item-fields.png)

The state is the source of truth. The board is a view of it, which `sdlc` updates on every write and `reconcile` repairs if someone moves a card by hand.

## The board

`init` creates a GitHub Projects (v2) board, or uses an existing one. It adds the fields Phase, Task type, Waiting on, Summary, Current step, Next step, Pending targets, Agent, Last update, Start and Target date. It adds the statuses Ready, Blocked, Paused, In review and Awaiting deployment, and, with a `flow` block, Backlog. It adds the views Board, In flight, Awaiting deployment and Waiting on owner. See [The board](board.md).

## Git hooks

`init` points `core.hooksPath` at `.sdlc/githooks`. The hooks call `sdlc githook <name>`:

| Hook | What it does |
|---|---|
| `pre-commit` | The **secret guard** scans staged lines and file names, and blocks in every mode. In `enforce` it also refuses commits on the default branch. |
| `post-commit` | Starts `graphify update .` in the background, so the graph includes the commit (see below). It does nothing else. |
| `pre-push` | Scans the pushed commits for secrets, which catches a `--no-verify` commit. In `enforce` it refuses pushes to the default branch and pushes of a `task/<n>-…` branch whose task is not tracked. |
| `post-merge` | After a merge on the default branch, starts `sdlc reconcile` in the background (log: `.sdlc/cache/reconcile.log`). After any merge it also starts the graph update. |
| `post-checkout` | Prints the task of the branch you switched to, for example `task #12: In progress · Planning · next: Write the plan`. After a branch checkout (not a file checkout) it also starts the graph update. |

The graph update runs only when `stack.graphify` is on and graphify is on the PATH. It starts detached, never makes git wait, and writes to `.sdlc/cache/graphify.log`. While a run is still going (its pid is in `.sdlc/cache/graphify.lock`), the next hook does not start a second one; a lock whose process is gone is overwritten. Nothing it does can block or fail a commit, a merge or a checkout.

`core.hooksPath` is local git config, so every clone sets it once. Hooks that were already in `.git/hooks` keep running: the kit's hook calls them after its own step.

## Harness hooks

For each configured harness, `init` writes the hook settings: `.claude/settings.json`, `.codex/hooks.json` or `.gemini/settings.json`. It also writes a launcher, `.sdlc/hooks/run.sh`, which runs `sdlc hook <harness> <event>` and always exits 0.

- **Session start.** The agent is told the task of its branch, the mode and the next step. Queued writes are synced in the background. For example: `sdlc: mode enforce. Task #3 "Add a multiply function": task #3: Done · Delivery · next: —.`
- **Prompt.** If the first line of your prompt is `/approve`, `/accept`, `/ran` or `/cancel <reason>`, the hook records it as your decision: on the task the command names (`/approve 11`), else on the task of the current branch, else, off a task branch, on the one task the board shows waiting for you. Any other prompt gets a line for each decision that waits for you, naming the command the agent runs to record a decision you wrote in words (`sdlc approve <issue> <action> --from-prompt <key>`, recorded as `prompt-judged`). The agent runs it only when it is sure your prompt is a plain yes. See [Control and safety](control-and-safety.md#how-a-decision-is-recorded).
- **Pre-tool.** Every edit, shell command and subagent dispatch is checked against the rules (listed in [Control and safety](control-and-safety.md)). `enforce` blocks a breach, `observe` warns, and both record a gap on the task.

The hooks **fail open**: an error of their own lets the action through, with `sdlc: hook skipped: <reason>`. They are a referee for an agent that follows the rules, not a sandbox. The hard guarantees come from branch protection and from merging being yours. The [threat model](../threat-model.md) spells this out.

## Reconcile

`sdlc reconcile` brings the state, the board and the issues in line with what happened on GitHub. That covers merged PRs, owner comments (`/approve` and the rest), and successful deployments. It also records the gap `merge-head-changed` on a task whose PR `sdlc merge` turned auto-merge on for and that merged at another commit than the one checked (see [Agent merges](control-and-safety.md#agent-merges)). It also keeps the `sdlc:backlog` label of an issue in line with its task and, with a `flow` block, closes a feature group whose members are all done or cancelled, at least one done (and reopens one that has a member that is not). With a `release` block it also closes a release milestone `v<x.y.z>` once all its issues are closed (see [Releases](releases.md)). It is idempotent: a second run reports `0 action(s)`.

It runs from three places:

1. The **reconcile workflow** `.github/workflows/sdlc-reconcile.yml` (when `stack.actions` is on). It runs when a pull request from the repository is closed, on issue comments that start with `/`, on successful deployment statuses, on published releases, when an issue is closed or reopened, hourly, and by hand (`workflow_dispatch`). It needs the `SDLC_TOKEN` secret.
2. The **post-merge git hook**, in the background, after you pull a merge.
3. **By hand**, or by the agent after a merge or deployment.

## Offline queue

If GitHub cannot be reached, these commands are queued in `.sdlc/cache/outbox.jsonl` instead of failing: `stage start`, `stage publish`, `evidence add`, `review handoff`, `approve` (never one with `--from-prompt`) and `task checkpoint`. Gaps recorded by the hooks wait in `.sdlc/cache/gaps.jsonl`. `sdlc sync` replays both. Session start and `sdlc status` show `Queued for sync: <n> write(s), <m> gap(s)` while something waits. `task new`, `task pull`, `task block`, `merge`, `deploy record` and `evidence add --pr` are never queued: they read GitHub as it is when they run, or would act on a changed state when replayed.

## Roles and the Superpowers route

The generated instructions give the agent a set of roles, rendered as subagents for harnesses that have them. The roles are analyst, architect, developer, tester, reviewer, final reviewer, security reviewer, diagnostician, release manager, docs writer and scout. Each has a model tier: `deep`, `standard` or `fast`. With `stack.superpowers` on, the instructions also name a [Superpowers](https://github.com/obra/superpowers) skill for each phase: see [Superpowers and graphify](#superpowers-and-graphify).

## Superpowers and graphify

The kit installs two tools for the agent and relies on both. `sdlc init` installs them when you confirm, and `sdlc doctor` warns when one is missing or turned off (`stack.superpowers`, `stack.graphify`).

**Superpowers** gives the agent the discipline the phases expect: a design before code, a written plan, test-driven development, systematic debugging and review. The instructions name the skill for each phase, and the outcome of each skill is published as the phase result:

| Phase | Superpowers skill |
|---|---|
| brainstorming | `brainstorming`: the design, before any code |
| debugging | `systematic-debugging`: the root cause, before any fix |
| planning | `writing-plans` |
| implementation | `subagent-driven-development`: carries out the plan, task by task |
| verification | `verification-before-completion`: before the agent says it is done or opens the PR |
| review | `requesting-code-review` |

**graphify** gives the agent a map of the repository. It builds a knowledge graph in `graphify-out/` (not committed), and the instructions tell the agent to query it (`graphify query "<question>"`) before grepping, in any phase that reads code: finding where something lives while designing or debugging, which files a plan touches, what a change affects in review. That replaces a search of the whole code base on every task, and saves tokens. The kit builds only the AST graph, which calls no model. The git hooks keep it current (see [Git hooks](#git-hooks)); `doctor` warns when `graphify-out/graph.json` does not exist yet, as in a fresh clone.

Next: [Installation](installation.md)
