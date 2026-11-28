# agentic-sdlc-kit

**Agentic software development, under control.** Your coding agent tracks its own work as a task on a GitHub Projects board and follows a proven lifecycle: intake, brainstorming, planning, implementation, verification, review, delivery and deployment. It pauses for your approval at the decisions that matter. Merging, deploying and touching production data stay with you.

Works with Claude Code, OpenAI Codex, Gemini CLI and any `AGENTS.md`-aware agent. On npm as [`agentic-sdlc-kit`](https://www.npmjs.com/package/agentic-sdlc-kit); the binary is `sdlc`.

![The Projects board the kit keeps current: one card per task, moved by the agent's own commands](https://raw.githubusercontent.com/SobSoft-s-r-o/agentic-sdlc-kit/main/docs/images/board-03-in-review.png)

## What you get

- **Every request becomes a task.** Before touching anything, the agent opens a GitHub issue with a hidden state comment and a card on your board.
- **A route, not improvisation.** The design and the plan are published on the issue, and the task pauses until you comment `/approve`. Only then does the agent write code, in its own worktree and branch.
- **A board that is always current.** Status, phase, who it waits on, the current and next step, pending deploy targets. `sdlc status` gives the same view in the terminal.
- **You hold the gates.** Only you merge and deploy. Hooks refuse `gh pr merge --admin`, merges through the API, other AI CLIs and changes to the kit's own settings. In `observe` mode they warn; in `enforce` mode they block.
- **Secrets stay out.** A commit and push guard blocks credentials in every mode, and push protection backs it up on GitHub.
- **Survives restarts.** A new session is told its task, phase and next step.

## Install

Ask your coding agent, in the repository you want to set up:

```text
Install agentic-sdlc-kit from https://github.com/SobSoft-s-r-o/agentic-sdlc-kit into this repository. Follow its INSTALL.md.
```

It checks your setup, asks you 13 short questions one at a time, shows you the config and the plan, installs, and opens the install pull request for you to merge. The procedure the agent follows is [INSTALL.md](INSTALL.md); what it looks like for you is in [the installation guide](docs/guide/installation.md).

Requirements: Node.js 20 or newer, git 2.31 or newer, and the [GitHub CLI](https://cli.github.com) logged in (`gh auth login`).

## Guide

| | |
|---|---|
| [Overview](docs/guide/index.md) | What the kit is and the problem it solves |
| [How it works](docs/guide/how-it-works.md) | CLI, state comment, board, git and harness hooks, reconcile |
| [Installation](docs/guide/installation.md) | The install run step by step, and what changes |
| [Task lifecycle](docs/guide/task-lifecycle.md) | One real task from request to deployment |
| [The board](docs/guide/board.md) | Fields, views, how commands move cards |
| [Control and safety](docs/guide/control-and-safety.md) | Owner gates, `observe` and `enforce`, what is blocked, secrets |
| [Configuration](docs/guide/configuration.md) | `sdlc.config.yaml`, key by key |
| [CLI reference](docs/guide/cli-reference.md) | Every `sdlc` command |
| [FAQ](docs/guide/faq.md) | Troubleshooting, limits, upgrading |

What the layers guarantee, and what an agent with a shell can still do, is in [the threat model](docs/threat-model.md). The design behind it all is in [docs/superpowers/specs](docs/superpowers/specs/2026-11-27-agentic-sdlc-design.md).

## Contributing, security and changes

Setup, tests and commit style are in [CONTRIBUTING.md](CONTRIBUTING.md); everyone taking part follows the [Code of Conduct](CODE_OF_CONDUCT.md). Report a vulnerability privately, as [SECURITY.md](SECURITY.md) describes. What changed in each release is in [CHANGELOG.md](CHANGELOG.md).

License: MIT
