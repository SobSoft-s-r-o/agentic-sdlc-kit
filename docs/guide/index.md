# agentic-sdlc-kit guide

**agentic-sdlc-kit puts agentic software development under control.** Your coding agent tracks its own work as a task on a GitHub Projects board, without being reminded. It follows a proven software development lifecycle: intake, brainstorming, planning, implementation, verification, review, then delivery and deployment. The decisions that matter stay with you, the owner: approving a design, merging, deploying, and running scripts against production data.

This guide is for developers who are evaluating or adopting the kit. It explains what the kit is, how to install it, and what daily work with it looks like. Every screenshot comes from a real run of version 0.3.1 against a small demo repository.

![The Projects board the kit maintains: one card per task, moved by the agent's own commands](../images/board-03-in-review.png)

## The problem

Coding agents are fast. They are also easy to lose track of:

- Work starts without anyone writing down what was asked or why.
- The agent jumps from a vague request straight to code, skipping design and planning.
- Nobody can see at a glance what each agent is doing, what waits on you, and what is stuck.
- An eager agent merges its own pull request, deploys or touches production data.
- Context is lost when a session ends or is compacted, and the next session starts from scratch.

## What the kit does about it

| Without the kit | With the kit |
|---|---|
| A request lives only in a chat | Every request becomes a GitHub issue, created by the agent before it touches anything |
| Progress is in the agent's head | A hidden state comment on the issue holds the phase, status, PRs, approvals and deployments; the board mirrors it |
| The agent decides when the design is good enough | Design and plan are published on the issue and the task **pauses** until you approve it, in the agent's session or with an `/approve` comment |
| Anything can be merged or deployed | By default only you merge and deploy; hooks refuse `gh pr merge`, merges through the API, and other forbidden actions. With `merge_policy: agent_when_green` an agent merges only through `sdlc merge`, behind recorded gates, and a release PR stays yours; use it where a merge is not itself a deploy |
| Status reports are manual | `sdlc status` and the board show what is in progress, in review, waiting on you or stale |
| A lost session loses the thread | The next session is told its task, phase and next step at start |

## The core idea in four parts

1. **A task is an issue, a board card and a state comment.** The `sdlc` CLI writes all three, so they never disagree. You never edit them by hand. See [How it works](how-it-works.md).
2. **A task type fixes the route.** A `feature` goes from intake to deployment; a `spike` goes from intake to exploration and ends when you accept the result. See [Task lifecycle](task-lifecycle.md).
3. **You hold the gates.** Phases before implementation need your `/approve`; merging and deploying are yours. See [Control and safety](control-and-safety.md).
4. **Hooks referee the agent's session.** Before every tool call the kit checks the rules. In `observe` mode it warns, in `enforce` mode it blocks, and either way it records the breach on the task. Git hooks block secrets in every mode.

## Words used in this guide

- **Harness**: the coding agent's program, such as Claude Code, Codex or Gemini CLI. The kit installs instructions and hooks into it.
- **Owner**: you, a GitHub login listed under `owners`. Only owners approve, accept, merge and deploy.
- **Phase**: one step of a task's route, such as brainstorming, planning or review.
- **Worktree**: a separate checkout of the repository for one task, on its own branch `task/<issue>-<slug>`, so tasks never mix.
- **Gap**: a rule the agent broke, recorded on the task by the hooks.
- **Feature group**: an issue that holds several tasks which only make sense together. Its member tasks are its sub-issues (needs a `flow` block).
- **Release PR**: the pull request that `sdlc release candidate` prepares for the tasks that wait on a release target. Merging it is your one confirmation of a release (needs a `release` block).
- **Reconcile**: the command that applies merges, owner comments and deployments to the task and the board.

## Who it is for

- Teams and solo developers who let Claude Code, OpenAI Codex, Gemini CLI or another `AGENTS.md`-aware agent write real code in a GitHub repository.
- Owners who want the agent to work on its own, but within a route they can audit, with a board they can glance at.

It needs a GitHub repository, a GitHub Projects (v2) board, Node.js 20 or newer, git 2.31 or newer and the GitHub CLI. Claude Code is the harness exercised in this guide's screenshots. Codex and Gemini CLI are supported by the same code, and the differences are described from the code and [INSTALL.md](../../INSTALL.md), not from a recorded run.

## Pages

| Page | What you learn |
|---|---|
| [How it works](how-it-works.md) | The parts: CLI, config, state comment, board, git hooks, harness hooks, reconcile, offline queue |
| [Installation](installation.md) | Installing by asking your agent, what it asks you, what changes in your repository and on GitHub |
| [Task lifecycle](task-lifecycle.md) | One real task from request to deployment, with every command and screenshot |
| [Releases](releases.md) | Batched releases: `sdlc release plan` and `candidate`, the release PR, the tag after your merge |
| [The board](board.md) | Fields, views, and how each command moves a card |
| [Control and safety](control-and-safety.md) | What only you can do, `observe` and `enforce`, what the hooks block, secrets, roles |
| [Configuration](configuration.md) | `sdlc.config.yaml`, key by key |
| [CLI reference](cli-reference.md) | Every `sdlc` command in one line |
| [FAQ and troubleshooting](faq.md) | Common problems, limits, upgrading and uninstalling |

Next: [How it works](how-it-works.md)
