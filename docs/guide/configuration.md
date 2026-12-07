# Configuration

All of the kit's choices live in `sdlc.config.yaml` at the root of the repository. This page explains every key. After changing the file, run `sdlc config validate`, then `sdlc upgrade` so that the generated instructions, hooks and roles match. Commit the change through a task PR.

Do not edit the generated files between the kit's markers (in `CLAUDE.md` and the others). They are overwritten. Change the config instead.

## A complete example

```yaml
version: 1
harnesses: [claude, codex]
mode: observe                  # observe | enforce
kit_ref: v0.3.1                # the kit version the generated commands and workflow run
github:
  repo: acme/shop
  default_branch: main
  project: { owner: acme, owner_type: org, number: 7 }
owners: [alice]
agents: [acme-agent]
content_language: en
merge_policy: owner_only       # owner_only | agent_on_request
quality_gate: ["npm run typecheck", "npm test", "npm run build"]
task_types:
  enabled: [feature, bugfix, tooling, analysis, production-data, artifact, spike]
  custom: []
targets:
  - name: web
    environment: production
    deploy: { via: actions, workflow: .github/workflows/deploy-web.yml }
    paths: ["apps/web/**"]
models:
  claude: { deep: opus, standard: sonnet, fast: haiku }
stack: { superpowers: true, graphify: true, branch_protection: true, actions: true }
mcp:
  servers: [github]
  scope: project               # project | user
  github_transport: remote     # remote | local
secrets:
  local_store: auto
  production_store: "GitHub Actions environment secrets"
  allow: []
reconcile:
  closed_lookback_days: 30
```

## Keys

### `harnesses`

Which agents work in the repository: any of `claude` (Claude Code), `codex` (OpenAI Codex), `gemini` (Gemini CLI) and `agents-md` (any other agent that reads `AGENTS.md`). Each harness gets its instruction file, agent roles, hook settings and MCP config. `agents-md` gets instructions only: no hooks and no MCP wiring.

> Codex and Gemini CLI are described here from the kit's code and INSTALL.md; this guide's demo used Claude Code. Differences: Codex runs project hooks only after you trust the project and approve the hooks in `/hooks`. Gemini CLI runs them only in a trusted folder, and does not support them on Windows. Neither has default models.

### `mode`

`observe` warns and records gaps; `enforce` blocks. See [Control and safety](control-and-safety.md#observe-and-enforce). Change it with `sdlc config set mode <mode>` as an owner, not by editing the file.

### `kit_ref`

The kit version the generated `npx` commands and the reconcile workflow run. A release tag from `v0.3.0` on runs from npm, as `npx -y agentic-sdlc-kit@<version>`. `main`, a branch or a commit runs from git. `doctor` checks that the ref exists.

### `github`

`repo` (`owner/name`), `default_branch`, and `project`: `owner`, `owner_type` (`org` or `user`) and `number`. Leave `number` out the first time and `init` creates a board. Then add the number it prints.

### `owners` and `agents`

`owners`: logins whose `/approve`, `/accept`, `/ran` and `/cancel` count. `agents`: logins the agents and the reconcile workflow write as. A login cannot be both. See [Owner and agent accounts](control-and-safety.md#owner-and-agent-accounts).

### `content_language`

The language agents write issues, PRs and comments in (default `en`). The instruction files stay English.

### `merge_policy`

`owner_only` (default): only you merge. `agent_on_request`: the agent may merge after review and a green gate, but only when you explicitly ask in that turn.

### `quality_gate`

Commands the agent must run and pass before it hands a PR over for review. This is the full gate.

### `quality`

Optional. It makes the gate a command that runs only the checks of the files a change touched. Without it nothing changes: agents run `quality_gate` by hand, the rendered instructions are the same, and `review handoff` looks at no gate. Adding the block is what turns on the instructions for `sdlc gate run` and the handoff check below. The block needs a non-empty `quality_gate`: it is the full gate that runs when a change is in no scope or needs more than the scopes cover, so a block without one is a config error. `quality: {}` beside a `quality_gate` is the smallest block that turns the handoff check on. `sdlc gate run` also works without the block and then runs `quality_gate` in full.

Add the block only after `kit_ref` points at the release that adds `quality`. An older kit refuses the config, and then every `sdlc` command and hook fails.

```yaml
quality_gate: [npm run typecheck, npm test, npm run build]   # the full gate, as before

quality:
  always: [npm run typecheck]
  full_when: [package.json, package-lock.json, "tsconfig*.json"]
  skip: ["docs/**", "**/*.md"]
  scopes:
    - name: core
      paths: ["src/core/**", "tests/core/**"]
      unit: [npx vitest run tests/core]
    - name: hooks
      paths: ["src/hooks/**", "tests/hooks/**"]
      unit: ["npx vitest related --run {changed}"]
      e2e: [npm run test:e2e]
  gates:
    task: [unit, integration, e2e]
    release: [unit, integration, e2e]
```

- `always`: commands that run once whenever a scoped gate runs.
- `full_when`: globs. A changed file that matches runs the full gate.
- `skip`: globs. A changed file that matches needs no check, also when it matches `full_when`: `skip` wins.
- `scopes`: each has a `name` (kebab-case, unique), `paths` (globs, at least one) and, for each level it has, a list of commands: `unit`, `integration` and `e2e`.
- `gates`: which levels `task` and `release` run. Both default to all three. `sdlc gate run --task` uses `task`, `--range` uses `release`, and `--gate` chooses.

**Globs.** A pattern is a path relative to the repository root, with forward slashes. Matching is case-sensitive, and a dotfile is a file like any other. `**` as a whole path segment matches any number of segments, `*` any characters except `/`, `?` one character except `/`, and every other character stands for itself. Anything else is a config error, so a pattern never silently matches nothing: `{a,b}`, `[abc]`, a leading `!`, a leading `/`, a trailing `/` (write `docs/**`, not `docs/`), an empty segment (`a//b`), a backslash, and `**` inside a segment (`a**b`).

**What runs.** The gate takes the files the change touched, drops those that match `skip`, and picks one of three modes:

- `skipped`: no changed file is left. The gate passes and runs no command.
- `full`: `quality_gate` runs. That happens when a changed file matches `full_when`, when a changed file is in no scope, when a changed scope has no command at the gate (an `always` command does not count), and when a command takes `{changed}` but has no file to stand for. That is the case for a scope whose changes are all deletions, and for an `always` command when all the changes that are not skipped are deletions.
- `scoped`: the `always` commands run first. Then each scope with a changed file runs, in the order of the config, its commands for the levels of the gate, in the order `unit`, `integration`, `e2e`. A command line that appears twice runs once.

`sdlc gate plan` shows the mode, the reason and the commands. `sdlc gate` refuses to run when no `quality_gate` is configured.

**Placeholders.** In a command, `{changed}` is replaced by the scope's changed files that exist at the head commit, each quoted by the kit and separated by spaces. In an `always` command it stands for all the changed files that are not skipped, and it also leaves out the files that were deleted at the head. `{base}` and `{head}` are replaced by the commit ids of the merge base and of the head, but `sdlc gate plan --files` has no commits and leaves them as written. None of the placeholders is replaced in `quality_gate`: those commands run as written. Never put `{changed}` inside shell quotes: the config is refused, because the kit quotes each file name itself. The YAML quotes around a whole command are fine. The check reads POSIX shell quoting, so a rare valid form (the placeholder inside `"$( ... )"`, an apostrophe in a `#` comment ahead of it) is refused too. Move the placeholder out of the quotes. The body of a here-document (`<<EOF`) is refused for the same reason: the shell reads no quotes there. Any `{changed}` on a line after the operator is refused, even if the here-document has already ended. The check is a guard, not a proof: do not hand `{changed}` to anything that reads its arguments as shell text again, such as `eval`, `ssh host ...` or the text of `sh -c`. A file name that starts with `-` is passed as `./<name>`, so a tool cannot read it as an option. Do not add `--` before `{changed}`: with some tools (`vitest related --run -- a.ts`) the tool then runs no test and exits 0.

**The record.** `sdlc gate run --task <issue>` runs the commands in the task's worktree and records the result in the task's state, for the commit it tested and also when a check failed. It refuses uncommitted changes and untracked files that are not ignored, because the record names the commit. A later run of the same gate on the same commit replaces the record. The record is only as trustworthy as the shell the agent runs in: it replaces "the agent says the tests passed" with "the command recorded what it ran", not with proof.

**The handoff check.** `sdlc review handoff` looks at the gate only when a `quality` block is configured. It then needs a passed `task` gate run recorded for the PR's head commit, for every task type and for `Scope: partial` as well as `Scope: final` PRs. A run that only skipped files counts as passed. In `enforce` the handoff is refused, and the message names the command to run. In `observe` it goes on with a warning, and a `gate-not-passed` gap is recorded on the task. Run the gate again after every new commit.

**In CI.** `sdlc gate run --range <base>..<head>` is the form for CI and for a release (the head must be the commit that is checked out, and nothing is recorded). The commands inherit the environment, so do not run it on a branch from an untrusted fork with secrets in the environment. The config is read from the checked-out tree, so the branch under test defines what runs.

### Task types

`task_types.enabled` turns built-in types on: `feature`, `bugfix`, `tooling`, `analysis`, `production-data`, `artifact` and `spike` (routes in [Task lifecycle](task-lifecycle.md#routes-of-the-built-in-types)). Keep `tooling`, because the install is a tooling task. `feature` and `bugfix` need at least one target.

`task_types.custom` defines your own:

```yaml
task_types:
  custom:
    - id: migration
      label: Migration
      phases: [intake, brainstorming, planning, implementation, verification, review, delivery]
      ends_on: owner_confirmation       # deploy | merge | owner_acceptance | owner_confirmation | merge_or_acceptance
      requires_before_review: [backup, dry_run]
      targets_required: false
```

Phases are chosen from `intake`, `debugging`, `brainstorming`, `analysis`, `exploration`, `creation`, `planning`, `implementation`, `verification`, `review` and `delivery`.

### `targets`

Where the code is deployed. Each target has:

- `name` (kebab-case);
- `environment`, the GitHub environment. The default is `production` for one target, or `production-<name>` for several;
- `deploy.via`: `script` (with `command`), `actions` (with `workflow`), `manual`, or `release`;
- optional `paths`, globs that suggest which targets a PR touches.

A PR names its targets with a `Targets:` line, and the task stays in Awaiting deployment until each one is recorded as deployed.

A package or app that reaches users through a release gets a target with `deploy.via: release`, for example `{ name: npm, environment: npm, deploy: { via: release } }`. Its tasks wait in Awaiting deployment until a published GitHub Release contains their merge; a tag alone does not count. `config suggest` proposes such a target for a workflow that publishes on a tag or release.

### `models`

`models.<harness>: { deep, standard, fast }`. Claude defaults to `opus`, `sonnet` and `haiku`. Codex and Gemini have no default, so their agent files leave the model to the harness.

### `stack`

- `superpowers` (default on) adds the Superpowers skill route to the instructions, and `init` installs the plugin for each harness that has plugins. The kit relies on it: it gives the agent the design, plan, test-first, debugging and review skills the phases expect.
- `graphify` (default on) adds the graphify rules and ignores `graphify-out/`. `init` installs graphify, registers its skill and builds the first graph, and the git hooks keep the graph current. The kit relies on it: the agent queries a map of the repository instead of grepping it on every task.
- Set `superpowers` or `graphify` to `false` only when you refuse the tool. `init` then installs nothing, and `doctor` warns on every run (`turned off; the kit relies on it`). Set it back to `true` and run `sdlc init` to install it.
- `branch_protection` (default on): `init` protects the default branch.
- `actions` (default on) installs `.github/workflows/sdlc-reconcile.yml`, which needs the `SDLC_TOKEN` secret. It runs on closed PRs, `/` comments, successful deployments, published releases, closed or reopened issues, hourly, and by hand. On a private repository that is roughly 720 short runs a month against your Actions minutes.

### `mcp`

`servers` (catalog ids: `github` by default; optional `context7` and `playwright`), `scope` (`project` writes `.mcp.json` and the like; `user` prints commands for you to run), and `github_transport` (`remote` or `local`). The GitHub server reads its token from `GITHUB_PERSONAL_ACCESS_TOKEN`. The files only name the variable.

### `secrets`

`local_store`: `auto`, `keychain`, `secret-service`, `wincred`, or a password-manager CLI such as `op`. `production_store` is free text, shown to the agents. `allow` lists fingerprints of accepted secret-guard findings. Quote them.

### `reconcile`

`closed_lookback_days` (default 30): how far back `reconcile` reads closed tasks.

## Changing the config later

| Change | Then |
|---|---|
| mode | `sdlc config set mode enforce` (owner), then `sdlc upgrade` |
| types, targets, roles, models, stack, harnesses | `sdlc config validate`, then `sdlc upgrade` |
| board fields, options, views or labels missing (for example after enabling a task type) | `sdlc board ensure` |
| labels, branch protection | `sdlc init` (idempotent) |

Next: [CLI reference](cli-reference.md)
