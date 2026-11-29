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

Commands the agent must run and pass before it hands a PR over for review.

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
