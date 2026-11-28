# Control and safety

This page covers who decides what. It explains how the kit keeps the agent on the route, what `observe` and `enforce` change, what the hooks block, how secrets are guarded, and where the limits are.

## What stays with you

| Decision | How the kit keeps it yours |
|---|---|
| Approving a design or plan | The phase is published with `--needs-approval`, and the task pauses. Only a comment from an `owners` login, or your typed prompt, counts. |
| Accepting a result (`analysis`, `spike`, `artifact`) | The task waits for your `/accept`. |
| Merging | `merge_policy: owner_only` (the default) tells the agent never to merge. Hooks block `gh pr merge --admin` and merges through `gh api`. Branch protection set by `init` requires a pull request (no required reviews; administrators exempt). |
| Deploying | The instructions forbid deploying without your explicit confirmation in the current turn. |
| Running a script against production data | A `production-data` task needs backup and dry-run evidence before review. You run the script and confirm with `/ran`. |
| Changing the kit's settings | `sdlc config set` refuses an agent login, and the hooks block an agent that tries. |

The agent may never approve, accept or confirm for you, and never posts or types an owner command itself.

## Owner and agent accounts

`sdlc` tells your decisions apart from the agent's work by GitHub login.

- **Recommended: a separate account for the agent.** List it under `agents:` in the config, and log `gh` in as that account in the agent's environment. In `enforce` an approval from an agent's login (or from the PR's author) is refused; in `observe` it is recorded as unverified. Your own `/approve` comments are verified.
- **One account for both** (what the demo in this guide did). Your `/approve` comment comes from the same login the agent acts as, so the kit cannot tell it from the agent approving its own work. In `enforce` mode such a comment is refused. In `observe` mode it is recorded as *unverified*. Approve instead by typing `/approve` as the first line of a prompt in the agent's session. The prompt hook sees what you typed, not what the agent did.

The reconcile workflow's `SDLC_TOKEN` should belong to the agent account as well, not to you.

## `observe` and `enforce`

| | `observe` (default) | `enforce` |
|---|---|---|
| Harness hooks on a rule breach | warn the agent (`sdlc (observe): …`) and let the action through | block the action (`sdlc (enforce): …`) |
| Gap recorded on the task | yes | yes |
| Git hooks: commits and pushes to the default branch, pushes of untracked task branches | allowed | refused |
| Secret guard | **blocks** | **blocks** |
| Owner comment from the agent's own login | recorded as unverified | refused |

Start in `observe` to see what the rules would catch, then switch. Only an owner can switch, from the main checkout:

```sh
npx --no-install sdlc config set mode enforce
npx --no-install sdlc upgrade      # instructions and hooks match the new mode
```

Then commit the result through a task PR. The harness hooks read the mode from the main checkout, so the change reaches every task worktree at once.

Here is the same rule in both modes, from the demo. The agent tried to change the mode itself:

![enforce blocks the call; observe only warns and records a gap](../images/control-and-safety-01-enforce-block.png)

To check that your harness really runs the hooks, switch to `enforce`, ask the agent to run `npx --no-install sdlc config set mode observe --dry-run`, and see it refused. If it prints a plan instead, the hooks are not running (see [FAQ](faq.md#the-hooks-do-not-seem-to-run)).

## What the harness hooks check

Before every tool call, these are checked. Unless a line says otherwise, `enforce` blocks them, `observe` warns, and both record a gap:

- **Editing a non-doc file outside a tracked task** (on `main`, or on a branch whose issue has no task), **for a finished task, or before the plan is approved.** Exempt: everything under `docs/` and any `*.md` file, the debugging phase, and task types without a planning phase.
- **Editing the kit's own control files** (`enforce` only; `observe` does nothing here): `sdlc.config.yaml`, `.git`, `.sdlc/` (except custom roles), the harness settings and `.mcp.json`.
- **A subagent without a role and model tier.**
- **`gh pr merge --admin`**, and merges through `gh api` (REST merge, GraphQL `mergePullRequest` or `enablePullRequestAutoMerge`).
- **Launching another AI CLI** (`claude`, `codex`, `gemini`, `aider`, and similar). `--version` and listing MCP servers or plugins are allowed.
- **`--no-verify`**, and turning the git hooks off through git config.
- **Force pushes**, `git worktree prune`, forced `git worktree remove`, `rm -rf`.
- **`sdlc config set`** (changing the mode).
- **Removing or overwriting the kit**: `sdlc uninstall` and `sdlc init --overwrite-modified`. Blocked in both modes; `uninstall --dry-run` is allowed.
- **Running the hooks by hand.** Blocked in both modes.

## Secrets

- **The secret guard** runs in `pre-commit` and `pre-push`, in every mode. It finds credentials in added lines and blocks files such as `.env`, private keys, keystores, `credentials*.json`, cloud credential files, kubeconfig and Terraform state. It prints only a masked value and a fingerprint, never the secret. It fails closed: if it cannot scan, it blocks. If `gitleaks` is installed, it runs too.
- **False positives**: put `sdlc:allow-secret` on the line, or add the fingerprint (quoted) to `secrets.allow` in the config.
- **Local secrets** live in the OS keystore and are exported into the shell at run time. They are never written to a repository file and never pasted into the chat.
- **Production secrets** live in the store named in the config (default: GitHub Actions environment secrets). An agent that needs one asks you to put it there.
- **GitHub push protection** is the server-side backstop for a `--no-verify` commit. `init` enables it where your plan allows.

## Roles and model tiers

The generated instructions tell the agent to delegate to these roles, rendered as subagents where the harness has them. Agents never spawn agents.

| Role | Tier | Use |
|---|---|---|
| analyst | standard | requirements, acceptance criteria, questions for you |
| architect | deep | design decisions and planning; never edits code |
| developer | standard | implements one scoped task with tests |
| tester | standard | tests from the acceptance criteria |
| reviewer | standard | reviews one task's change |
| final-reviewer | deep | reviews the whole branch before handover |
| security-reviewer | standard | changes touching auth, input, secrets, permissions, dependencies |
| diagnostician | deep | root cause of a bug; never edits |
| release-manager | standard | delivery readiness and deploy checklist; never decides to deploy |
| docs-writer | standard | documentation |
| scout | fast | quick read-only lookups |

The tier maps to a model per harness under `models:` (Claude: `opus`, `sonnet`, `haiku`). Add your own roles in `.sdlc/agents/custom/<role>.md`.

## Limits, plainly

- **The hooks are a referee, not a sandbox.** They fail open on their own errors, and an agent with a shell could work around them. The hard guarantees come from GitHub's side: branch protection, merges being yours, push protection and the account split. See the [threat model](../threat-model.md).
- **`observe` never blocks**, except the secret guard. If you expect blocks, switch to `enforce`.
- **The task lookup before a tool call has a 3-second deadline.** On a slow network an edit can be let through with a warning.
- **A harness must trust the project** before it runs project hooks. Nothing in the repository can do that for you.
- **Branch protection** from `init` requires a pull request and blocks force pushes and branch deletion, but requires no reviews and exempts administrators, so you (or an admin token) can still push around it. It is set only when the branch has none, and repositories using rulesets keep their own rules.

Next: [Configuration](configuration.md)
