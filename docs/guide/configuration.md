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
merge_policy: owner_only       # owner_only | agent_on_request | agent_when_green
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

- `owner_only` (default): only you merge. The agent hands the PR over and waits.
- `agent_on_request`: the agent may merge after review and a green gate, but only when you explicitly ask in that turn.
- `agent_when_green`: the agent merges a task PR itself, through `sdlc merge <issue> --pr <n>`, which checks the gates recorded for the PR's head commit and then turns on GitHub auto-merge. A PR that touches a risk path, a PR that changes `sdlc.config.yaml`, anything under `.sdlc/` (`.sdlc/agents/custom/` too), the harness settings, `.github/workflows/` or a role, instruction or skill file (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md` and the agent, skill and command directories of the harnesses), and a task with an unsafe gap stay your merge, and so does a release PR, which `sdlc merge` always leaves to you. It needs a non-empty `quality_gate`, and it takes the optional [`merge`](#merge) block. The whole route is in [Agent merges](control-and-safety.md#agent-merges).

`sdlc merge` reads `merge_policy` and the `merge` block from `sdlc.config.yaml` on the default branch (through GitHub), never from the checkout it runs in, and refuses a run with `--config`. A change to either takes effect for `sdlc merge` once it is merged; until then the policy on the default branch decides. The harness hooks and the rendered instructions still read the local config.

Use `agent_when_green` where a merge is not itself a deploy. The instructions forbid the agent to deploy, but the merge is GitHub's: a target whose CI deploys on every push to the default branch (for example `deploy.via: actions` with a workflow that runs on `push`) deploys when GitHub merges the PR.

The harness hooks follow the policy: under `owner_only` and `agent_when_green` a direct `gh pr merge` is a violation (`agent-merge`), under `agent_on_request` it is not (see [What the harness hooks check](control-and-safety.md#what-the-harness-hooks-check)).

Use `agent_when_green` only after `kit_ref` and every installed `sdlc` point at the release that adds it. An older kit refuses the config, and then every `sdlc` command and hook fails. Then run `sdlc config validate` and `sdlc upgrade`, so the instructions and skills describe `sdlc merge`, and `sdlc doctor` to see what GitHub still needs.

### `merge`

Optional, and allowed only with `merge_policy: agent_when_green`. It says which files make a merge the owner's, and which need a security review. Without it both lists are empty.

```yaml
merge_policy: agent_when_green
quality_gate: [npm run typecheck, npm test, npm run build]
merge:
  risk_paths: [".github/workflows/**", "sdlc.config.yaml", ".sdlc/**", "package.json"]
  security_paths: ["src/auth/**", "src/secrets/**"]
```

- `merge.risk_paths` (default empty): globs. A PR that changes one of these files is your merge: `sdlc merge` names the files, writes nothing and leaves it to you. Put the files that decide what runs or what ships here: the dependency manifests, scripts that CI calls and anything else you want to read before it merges. `sdlc.config.yaml`, everything under `.sdlc/` (`.sdlc/agents/custom/` too), the harness settings, `.github/workflows/` and the role, instruction and skill files (`CLAUDE.md`, `AGENTS.md` and `GEMINI.md` in any directory, and the agent, skill and command directories of the harnesses, at any depth) are always your merge, listed here or not. An agent may still edit `.sdlc/agents/custom/` and those role, instruction and skill files: only their merge is yours.
- `merge.security_paths` (default empty): globs. A PR that changes one of these files needs `security` evidence for its head commit, from a security review, before `sdlc merge` turns auto-merge on.

A changed path matches `merge.risk_paths` and `merge.security_paths` without regard to case and Unicode form: `Package.json` counts as `package.json`, because a macOS or Windows checkout writes it onto that file. The plan's `touch` list is matched exactly.
- Both lists take the globs of [`quality`](#quality), with the same rules, and a pattern that breaks one is a config error. A renamed file counts under its old and its new path.
- `merge: {}` is the smallest block, with both lists empty. A bare `merge:` with nothing after it is a config error, and so is any other key.
- Without `agent_when_green` the block is a config error: `the merge block is only allowed with merge_policy: agent_when_green`.
- `agent_when_green` needs a non-empty `quality_gate`, because `sdlc gate run` has to run something and record it: without one the config is refused with `merge_policy agent_when_green needs a non-empty quality_gate`. A [`quality`](#quality) block is not required, but without one `sdlc gate run --task` runs the whole `quality_gate` on every change, and `sdlc doctor` warns about it (`merge.quality`).

**What the repository needs.** The kit changes none of this; `sdlc merge` and `sdlc doctor` only report it. The default branch needs a protection rule or a ruleset with at least one required status check (the independent part of the gate: your CI tests), "Allow auto-merge" has to be on (Settings > General > Pull Requests), and at least one merge method has to be allowed. `sdlc init` sets a protection that requires a pull request and no status checks, so add the check yourself. See [Repository settings](control-and-safety.md#repository-settings-the-merge-reads).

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

### `flow`

Optional. It adds a commitment point, the line between the work you decide and the work an agent runs alone. A task can be filed in a Backlog. A plan must carry a checked Ready block before it reaches you (see [Task lifecycle](task-lifecycle.md#3-you-approve)). Your approval of a plan makes the task Ready. `sdlc task pull` is the only way from Ready into implementation, and it is refused while a work-in-progress limit is reached. Without the block nothing changes: the lifecycle, the board options, the rendered instructions and `sdlc status` stay as they were.

```yaml
flow:
  wip:
    in_progress: 3
    in_review: 5
    awaiting_deployment: 12
  ready:
    max_touch: 20
```

- `flow` turns the feature on. `flow: {}` turns it on with no work-in-progress limit and the default `max_touch`.
- `wip` and each of its three keys are optional. A key you leave out is no limit for that column. A limit is a whole number of at least 1.
- `ready.max_touch` is the most entries the `touch` list of a plan's Ready block may have. It is a whole number from 1 to 50 and defaults to 20 when `ready` or `max_touch` is left out. A plan with more entries is refused when it is published, with the instruction to split the task. The ceiling keeps the stored block well inside the one state comment of the task, which GitHub limits to 65,536 characters. A plan that was published under a higher limit is not touched: the new limit applies to the next publish of a plan, and a task that is already Ready stays Ready.
- A bare `flow:`, `wip:` or `ready:` with nothing after it is a config error, because YAML reads it as null: write `flow: {}`. So is a bare `max_touch:`, a value out of range or not a whole number, and any other key under `flow`, `wip` or `ready`.
- A task type has a commitment point when `flow` is set and the type has a `planning` phase. That is `feature`, `bugfix`, `tooling` and `production-data`, and a custom type with a `planning` phase. `analysis`, `spike` and `artifact` have no plan to approve and work as before.
- `in_progress` limits the work past planning: tasks that were pulled (a task keeps its slot if its type is changed later), or that were already past planning when `flow` was turned on (tasks of a type with a commitment point), and that are In progress, Blocked or Paused until their final PR is merged. Design and plan do not count. `in_review` limits the tasks In review, and `awaiting_deployment` the tasks Awaiting deployment, of any type.
- A pull is refused while any column that has a limit has reached it. The message names the column, its count, its limit and its tasks. There is no override: to pull anyway, raise the limit.
- `flow` also turns on [feature groups](task-lifecycle.md#feature-groups): `sdlc group new | add | remove`, `sdlc task new --group <n>` and the optional `group` and `inert` keys of the Ready block. `sdlc group` and `sdlc task new --group` are refused without a `flow` block; without one no Ready block is checked either, so `group` and `inert` in a plan are ignored. There is nothing to configure for groups.

`sdlc status` shows each limit with its count (see [The board](board.md#sdlc-status)).

**Turning it on.** Every `sdlc` that reads the repository must be the release that adds `flow` or newer: the dev dependency, any global install, and the `kit_ref` that the reconcile workflow runs. An older kit refuses a config with a key it does not know, and then every `sdlc` command and hook fails. So move `kit_ref` and the dev dependency first, and add the block after that. Then:

1. Run `sdlc config validate`, then `sdlc upgrade`, so the instructions and skills tell agents to file to the backlog, to put a Ready block in every plan and to pull. Commit the result through a task PR.
2. Run `sdlc board ensure`. It adds the Backlog option to the Status field and the labels `sdlc:backlog` and `sdlc:group`. Until the board has the option, writes to the board fail and name `sdlc board ensure`, and `sdlc doctor` reports the missing option. The option is added after the existing ones, so the Backlog column comes last: drag it to the left once.

**A repository that already has `flow`** gets feature groups with the release that adds them. After you move `kit_ref` and the dev dependency to that release, run `sdlc upgrade`, so the instructions and skills tell agents about groups, and `sdlc board ensure`, which creates the label `sdlc:group`. Until the label exists, `sdlc doctor` reports `missing labels: sdlc:group`. Nothing else changes for tasks that are not in a group.

A task that was already past `planning` when you turned `flow` on is not held up by the pull, and counts as In progress work. A task still at `planning` or earlier whose plan was approved before `flow` was turned on is In progress, not Ready, and its plan has no Ready block, so it cannot be pulled: `sdlc task pull <issue>` refuses it. The agent publishes the plan again with a block, and you approve it again.

**Turning it off.** Remove the block, then run `sdlc upgrade`. No type has a commitment point then, so nothing needs a pull: `stage start` moves a Ready task on like any task, and `task new --backlog` and `task pull` are refused. A task still in Backlog starts with `stage start` as before, and its card keeps syncing, because the kit maps the Backlog option while the board has it. `sdlc group` and `task new --group` are refused too, and `reconcile` no longer closes or reopens feature groups. The Backlog option, the `sdlc:backlog` and `sdlc:group` labels and any group issues stay on GitHub until you remove them.

**What a backlog costs.** `sdlc reconcile` reads every open task, Backlog tasks included, at about three calls per task. A long backlog makes it slower. It runs in the background, from the `post-merge` hook and the workflow, so you see it only as a longer run. `reconcile` also keeps the `sdlc:backlog` label of an issue in line with the task: it adds it to a task in Backlog and removes it from any other (the action is `task_label`). The prompt hook leaves issues with that label out when it looks for decisions that wait for you, so a long backlog does not slow your prompts.

### `release`

Optional. It turns on [batched releases](releases.md): `sdlc release plan` and `sdlc release candidate`, which ship the tasks that wait on a `deploy.via: release` target in one release PR that you merge, and the `deployment-manager` role. Without the block both commands are refused (`release needs a release block in sdlc.config.yaml`), no role is added, and nothing the kit renders changes.

```yaml
release:
  version_file: package.json
  changelog: CHANGELOG.md
  setup: ["npm ci"]
```

- `release` turns the feature on. `release: {}` turns it on with the defaults below.
- `version_file` (default `package.json`): the file that holds the version. For `package.json` it is the `version` field; any other file must hold only the version, `x.y.z`. A release version is three whole numbers: a prerelease suffix is not one.
- `changelog` (default `CHANGELOG.md`): the changelog in the Keep a Changelog form. It must have a `## [Unreleased]` section, which the candidate moves under the new version.
- `setup` (default empty): shell commands run one after the other in the release worktree `.worktrees/release` before the release gate, for example `npm ci`, since a fresh worktree has no installed dependencies. A command that fails makes the gate failed. They run only with a `quality` block: without one there is no release gate and the setup is skipped.
- Both paths must stay inside the repository: an absolute path, or one with a `..` segment, is refused before a file is read. A bare `release:` with nothing after it is a config error (write `release: {}`), and so is any other key.
- The workflow that tags the merged release PR is not configured here. This repository has one, and [Releases](releases.md#after-the-merge-the-tag-and-the-release) gives the checks for yours.

**Turning it on.** Every `sdlc` that reads the repository must be the release that adds `release` or newer: the dev dependency, any global install, and the `kit_ref` that the reconcile workflow runs. An older kit refuses a config with a key it does not know, and then every `sdlc` command and hook fails. So move `kit_ref` and the dev dependency first, and add the block after that. Then run `sdlc config validate` and `sdlc upgrade`, so the instructions and the delivery skill tell agents about releases and the `deployment-manager` role is installed. Commit the result through a task PR. The group check of a release needs a `flow` block, and works only for tasks whose plan has a stored Ready block.

**Turning it off.** Remove the block, then run `sdlc upgrade`: the release text leaves the instructions and the skill, and the role file is removed unless you edited it. Release PRs, branches and milestones that exist stay on GitHub.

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
| `flow` turned on | move `kit_ref` and the dev dependency to the release that adds `flow`, add the block, `sdlc config validate`, `sdlc upgrade`, then `sdlc board ensure` |
| `flow` turned off | `sdlc config validate`, then `sdlc upgrade` |
| `release` turned on | move `kit_ref` and the dev dependency to the release that adds `release`, add the block, `sdlc config validate`, then `sdlc upgrade` |
| `release` turned off | `sdlc config validate`, then `sdlc upgrade` |
| `release.version_file`, `changelog` or `setup` changed | `sdlc config validate`. Nothing is generated from them |
| a `flow` limit or `flow.ready.max_touch` changed | `sdlc config validate`. Nothing is generated from a limit |
| `merge_policy` or `merge` changed | `sdlc config validate`, then `sdlc upgrade`: the instructions, the skills and the final reviewer's prompt are rendered from the policy and the paths. Moving to `agent_when_green` needs `kit_ref` and the installed `sdlc` at the release that adds it first |
| board fields, options, views or labels missing (for example after enabling a task type) | `sdlc board ensure` |
| labels, branch protection | `sdlc init` (idempotent) |

Next: [CLI reference](cli-reference.md)
