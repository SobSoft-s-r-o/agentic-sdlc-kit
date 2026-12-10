# Installation

This page shows how the kit gets into a repository. You will see what your agent asks you, what each command prints, what changes in your repository and on GitHub, and the few steps only you can do. The screenshots come from a real install of 0.3.1 into a small Node.js demo repository.

## Requirements

- Node.js 20 or newer
- git 2.31 or newer
- the [GitHub CLI](https://cli.github.com) (`gh`), logged in with the scopes `repo` and `project`, plus `workflow` if the reconcile workflow is installed (`gh auth refresh -s repo -s project -s workflow`)
- a GitHub repository. Admin rights let `init` set branch protection and push protection; without them those steps are reported as unavailable and skipped.

## The short version: ask your agent

In the repository you want to set up, give your coding agent this prompt:

```text
Install agentic-sdlc-kit from https://github.com/SobSoft-s-r-o/agentic-sdlc-kit into this repository. Follow its INSTALL.md.
```

[INSTALL.md](../../INSTALL.md) is written for the agent. It runs the preflight, detects your setup, asks you questions one at a time, shows you the config and the plan, installs, opens the install pull request, and ends with a list of the steps only you can do. The installer never commits, pushes or writes outside the repository. The agent commits, and you merge.

What follows is the same run, step by step.

## Step 1: Preflight

The agent checks the machine and the repository before anything is written.

![doctor --preflight: git, Node, gh and the repository are fine; the token lacks the workflow scope and there is no config yet](../images/installation-01-preflight.png)

Each line starts with `✓` (ok), `!` (warning) or `✗` (failure), with a `fix:` line under it. Here the token lacked the `workflow` scope, and there was no `sdlc.config.yaml` yet, as expected.

## Step 2: Detect, then ask

`config suggest` reads the repository and proposes a config: harness from `CLAUDE.md`, `AGENTS.md`, `GEMINI.md` or `.codex/`; quality gate from the `test` script; owner from the `gh` login; deploy targets from workflows that name an environment.

![config suggest --write and config validate](../images/installation-02-config.png)

Then the agent asks you **13 questions, one at a time**, each with the detected default:

| # | Question | Key | Default |
|---|---|---|---|
| 1 | Which agents work here? | `harnesses` | detected; `claude` if nothing is found |
| 2 | Use an existing board or create one? | `github.project` | create `<repo> SDLC tasks` |
| 3 | Warn or block? | `mode` | `observe` |
| 4 | Which task types? | `task_types.enabled` | all that need no deploy target |
| 5 | Where do you deploy or release, and how? | `targets` | always asked; a release workflow → a `release` target; none → `feature` and `bugfix` off, merged tasks go straight to Done |
| 6 | What must pass before review? | `quality_gate` | the `test` script |
| 7 | Who merges? | `merge_policy` | `owner_only` |
| 8 | Which MCP servers, project or user scope? | `mcp` | `github`, project scope, remote |
| 9 | Where do secrets live? | `secrets` | OS keystore; GitHub Actions environment secrets |
| 10 | Which models per tier? | `models` | Claude: `opus`, `sonnet`, `haiku` |
| 11 | Superpowers and graphify (each confirmed on its own), branch protection, Actions? | `stack` | all on |
| 12 | Owner logins and agent logins | `owners`, `agents` | the `gh` login; no agent account |
| 13 | Language of issues and PRs | `content_language` | `en` |

`observe` is a safe first answer to question 3: you can switch to `enforce` later with one command. For question 11 the agent first tells you why the kit relies on Superpowers (the design, plan, test-first, debugging and review skills the phases expect) and on graphify (a map of the repository, so the agent does not grep it on every task), then asks you to confirm each one. A yes means `init` installs it; a no sets the key to `false`, installs nothing, and `doctor` keeps warning. For question 12, a **separate GitHub account for the agent** is recommended. See [Owner and agent accounts](control-and-safety.md#owner-and-agent-accounts).

The agent writes the answers into `sdlc.config.yaml`, runs `config validate`, shows you the file and waits for your yes.

## Step 3: See the plan, then install

`init --dry-run` lists everything that would change, and writes nothing.

![init --dry-run: 24 files, the git hooks path, the board with its fields and views, labels, branch and push protection](../images/installation-03-init-dry-run.png)

After your OK, the agent runs `init`:

![init: files written, project #3 created, labels, branch protection and push protection set](../images/installation-04-init.png)

`init` also installs Superpowers and graphify when you said yes, and builds the first graph. It does that last, after the board and the other GitHub setup, because it can take minutes; it prints `running: <command>` before each command. A harness that already has Superpowers is not installed again (`already installed: <command>`). A step that fails (no network, no `uv` or `pipx`) is printed as `run yourself: <command>` and does not fail `init`. `--dry-run` lists these commands without running them, and so does `--skip-stack-install`.

`init` never edits your config. If it created a board, it prints `Created project #N`, and the agent adds `number: N` under `github.project`. Without the number, every later `init` would create another board. Run `init` again and the files do not change.

The agent then adds the kit as a dev dependency (`npm install --save-dev agentic-sdlc-kit@<version>`, or the pnpm or yarn equivalent). The git hooks call `sdlc`, and without it the secret guard is not active.

## What the install changes

**In your repository**, all of it in the install PR for you to review:

| Path | What it is |
|---|---|
| `sdlc.config.yaml` | Your answers |
| `CLAUDE.md`, `AGENTS.md`, `GEMINI.md` | A managed instruction block for each configured harness: the rules of this page set, in short |
| `.claude/agents/sdlc-*.md` (and the Codex, Gemini equivalents) | The 11 agent roles with their model tiers |
| `.claude/skills/sdlc-*` | Skills for task tracking, delivery and orientation |
| `.claude/settings.json`, `.codex/hooks.json`, `.gemini/settings.json` | Harness hooks: session start, prompt, pre-tool |
| `.sdlc/hooks/run.sh` | The hook launcher. **It must be committed**, or new clones and worktrees run no hooks |
| `.sdlc/githooks/*` | `pre-commit`, `post-commit`, `pre-push`, `post-merge`, `post-checkout` |
| `.sdlc/manifest.json` | What the kit manages, so `upgrade` and `uninstall` know |
| `.mcp.json`, `.codex/config.toml`, `.gemini/settings.json` | MCP servers (project scope); they only name the token variable |
| `.github/pull_request_template.md` | `Related to #`, `Scope:`, and `Targets:` when targets are configured |
| `.github/workflows/sdlc-reconcile.yml` | The reconcile workflow (when `stack.actions` is on) |
| `.gitignore` | A managed block: `.env*`, `.worktrees/`, `.sdlc/cache/`, and `graphify-out/` when `stack.graphify` is on |
| `package.json`, lockfile | The dev dependency |

**In git config** (local, not committed): `core.hooksPath = .sdlc/githooks`.

**On GitHub**: the board with its fields, statuses and views; the labels `sdlc:task`, `sdlc:partial` and one `type:<id>` per enabled task type, and `sdlc:backlog` and `sdlc:group` with a `flow` block; default-branch protection (pull request required, no required reviews, administrators exempt, no force pushes or deletions), set only when the branch has none; secret scanning push protection, where your plan allows it.

## Step 4: Verify

![doctor after init: every check passes except the token variable for MCP and the launcher that is not yet committed](../images/installation-05-doctor.png)

`doctor` checks the machine, the files, the hooks, the board and the secrets setup. Until you finish the owner-only steps, expect `mcp.token` to warn (and `actions.secret` to fail if the workflow is installed). `hooks.claude` warns until the launcher is committed. Note `hooks.roundtrip`: doctor runs the hook code on `gh pr merge 1 --admin` and checks that it is caught.

## Step 5: The install is the first task

The install is tracked like any other work, as a `tooling` task. The agent creates the task, commits on `task/<n>-install-agentic-sdlc-kit`, opens the PR and hands it over to you:

![task new, commit, pull request and review handoff for the install](../images/installation-06-install-pr.png)

![The install pull request: Related to #1, Scope: final, and a list of what the install added](../images/installation-07-install-pr.png)

You review and merge it. The task then moves to Done on the next reconcile.

> In the demo, `task new` once failed with a temporary GitHub conflict while adding the card to the board. The issue had been created, so the agent adopted it with `task new --issue 1 --type tooling`. See the [FAQ](faq.md#task-new-failed-half-way).

## Step 6: Owner-only steps

The agent ends by giving you this list. It does none of these itself, and never asks for a secret value:

1. `gh secret set SDLC_TOKEN`, if the reconcile workflow is installed. Use a token with `repo` and `project` for the agent account.
2. Create a GitHub token for the MCP server, store it in your OS keystore, and export `GITHUB_PERSONAL_ACCESS_TOKEN` from it in your shell profile. For example, on macOS: `export GITHUB_PERSONAL_ACCESS_TOKEN="$(security find-generic-password -s github-mcp -w)"`.
3. Approve the project MCP servers when Claude Code asks; trust the project in Codex.
4. Run the commands `init` printed as `run yourself:`, if any: Superpowers (`claude plugin install superpowers@claude-plugins-official` for Claude Code) and graphify (`uv tool install graphifyy`, then `graphify install` and `graphify update .`). `doctor` shows when both are in place.
5. Trust the project in each harness, so it runs the hooks.
6. Turn on push protection if `doctor` says it is off.
7. When you want blocks instead of warnings: `npx --no-install sdlc config set mode enforce`, then `npx --no-install sdlc upgrade`, and commit through a task PR. See [Control and safety](control-and-safety.md#observe-and-enforce).

**Every clone** also runs once: `git config core.hooksPath || git config core.hooksPath .sdlc/githooks`, then the package install.

## The manual route

You can run the same steps yourself, from the root of a repository with `gh` logged in:

```sh
npx -y agentic-sdlc-kit@0.3.1 doctor --preflight
npx -y agentic-sdlc-kit@0.3.1 config suggest --write
$EDITOR sdlc.config.yaml                      # answer the questions above
npx -y agentic-sdlc-kit@0.3.1 config validate
npx -y agentic-sdlc-kit@0.3.1 init --dry-run
npx -y agentic-sdlc-kit@0.3.1 init
$EDITOR sdlc.config.yaml                      # set github.project.number from "Created project #N"
npm install --save-dev agentic-sdlc-kit@0.3.1
npx --no-install sdlc doctor
```

Then commit on a branch, open a PR and merge it.

Next: [Task lifecycle](task-lifecycle.md)
