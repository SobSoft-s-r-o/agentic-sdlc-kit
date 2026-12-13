# Control and safety

This page covers who decides what. It explains how the kit keeps the agent on the route, what `observe` and `enforce` change, what the hooks block, how secrets are guarded, and where the limits are.

## What stays with you

| Decision | How the kit keeps it yours |
|---|---|
| Approving a design or plan | The phase is published with `--needs-approval`, and the task pauses. Only a comment from an `owners` login, or your own prompt in the agent's session, counts (see the table below). |
| Accepting a result (`analysis`, `spike`, `artifact`) | The task waits for your acceptance: in words in the session, `/accept`, or an `/accept` comment. |
| Merging | `merge_policy: owner_only` (the default) tells the agent never to merge. Hooks block `gh pr merge --admin` and merges through `gh api`. Branch protection set by `init` requires a pull request (no required reviews; administrators exempt). |
| Deploying | The instructions forbid deploying without your explicit confirmation in the current turn. |
| Releasing | With a `release` block, a release is the merge of the release PR that `sdlc release candidate` prepares, and only you merge it. The instructions and the `deployment-manager` role forbid merging it and pushing or moving a tag, and an agent records nothing for a release by hand (see [Releases](releases.md)). |
| Running a script against production data | A `production-data` task needs backup and dry-run evidence before review. You run the script and confirm with `/ran`. |
| Changing the kit's settings | `sdlc config set` refuses an agent login, and the hooks block an agent that tries. |

The agent may never approve, accept or confirm for you, and never posts or types an owner command itself.

### How a decision is recorded

| You write | Recorded by | Source on the issue |
|---|---|---|
| `/approve`, `/accept`, `/ran` or `/cancel <reason>` as the first line of a prompt | the prompt hook, at once | `prompt` |
| A decision in your own words, in any language ("schvaľujem", "ok, go ahead") | the agent, with `sdlc approve <issue> <action> --from-prompt <key>` and your prompt text on stdin | `prompt-judged`, with a quote of what you wrote |
| `/approve` (and the others) as the first line of a comment on the issue or the task's PR | the agent with `--comment-url`, or `reconcile` | `comment` (or `unverified`) |

- **Registered commands.** `init` and `upgrade` register `/approve`, `/accept`, `/ran` and `/cancel` as Claude Code skills and Gemini CLI commands, so the harness hands the typed line to the hook instead of answering "Unknown command". Codex has none: write the decision in words.
- **Which task.** A command that names a task (`/approve 11`) is for that task, from any branch; words after the number are ignored, and a number the hook cannot read records nothing. Without a number, a task branch means its own task; any other branch reads the board (at most 6 seconds) and takes the one task that waits. When several wait, or the board does not answer in time, nothing is recorded and the agent asks which one. `/cancel` is never resolved from the board. A comment that names another task (`/approve 12` on #11 or its PR) never counts for the task it sits on.
- **The certainty rule.** For a decision in words, the prompt hook tells the agent which task waits and the command to run; the kit proves only that the text is your latest prompt, and the agent judges it. The agent records it only when the prompt gives the decision without conditions and it is 100 % sure. A condition, a question, a change request, a mixed answer or a quote is not a decision: the agent records nothing and asks again with the exact phrase in quotes, in your language. `--from-prompt` refuses a decision the task does not wait for, and the issue quotes the first 280 characters of your prompt, so you can check what was taken for your yes.

## Owner and agent accounts

`sdlc` tells your decisions apart from the agent's work by GitHub login.

- **Recommended: a separate account for the agent.** List it under `agents:` in the config, and log `gh` in as that account in the agent's environment. In `enforce` an approval from an agent's login (or from the PR's author) is refused; in `observe` it is recorded as unverified. Your own `/approve` comments are verified.
- **One account for both** (what the demo in this guide did). Your `/approve` comment comes from the same login the agent acts as, so the kit cannot tell it from the agent approving its own work. In `enforce` mode such a comment is refused. In `observe` mode it is recorded as *unverified*. Decide instead in the agent's session: type `/approve` as the first line of a prompt, or write your decision in words. The prompt hook sees what you typed, not what the agent did. A decision in words (`prompt-judged`) still rests on the agent's judgement of your prompt; a separate agent account limits the damage of a misjudgement but does not stop it from being recorded. See the [threat model](../threat-model.md).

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
- **Editing a non-doc file for a task that waits in Backlog or Ready, or whose plan is approved and that has not been pulled** (rule `task-not-started`; a `flow` block is what puts tasks there). A task whose plan is approved and that has not been pulled waits for `sdlc task pull` in whatever status it has: Ready, but also Paused or In progress (a task whose plan approval stayed after a later publish, or whose plan was approved before `flow` was turned on). The message names the next command: `sdlc stage start` for Backlog, `sdlc task pull` for the others. When the plan has no checked Ready block, the task cannot be pulled, and the message says so instead: `#41's plan has no checked Ready block: publish it again with "sdlc stage publish 41 planning --file <f> --needs-approval" and get the owner's approval`. This holds in the debugging phase and for task types without a planning phase too. A debugging phase that is under way, with no approved plan yet, stays open for edits. `docs/` and `*.md` files stay exempt.
- **Editing the kit's own control files** (`enforce` only; `observe` does nothing here): `sdlc.config.yaml`, `.git`, `.sdlc/` (except custom roles), the harness settings and `.mcp.json`.
- **A subagent without a role and model tier.**
- **`gh pr merge --admin`**, and merges through `gh api` (REST merge, GraphQL `mergePullRequest` or `enablePullRequestAutoMerge`).
- **Launching another AI CLI** (`claude`, `codex`, `gemini`, `aider`, and similar). `--version` and listing MCP servers or plugins are allowed.
- **`--no-verify`**, and turning the git hooks off through git config.
- **Force pushes**, `git worktree prune`, forced `git worktree remove`, `rm -rf`.
- **`sdlc config set`** (changing the mode).
- **Removing or overwriting the kit**: `sdlc uninstall` and `sdlc init --overwrite-modified`. Blocked in both modes; `uninstall --dry-run` is allowed.
- **Running the hooks by hand.** Blocked in both modes.

The pull is not a hook. With a `flow` block, `sdlc` itself refuses `stage start` into a phase after `planning` and `review handoff` for a task that is at `planning` or earlier and was not pulled (and `stage start` into any phase once its plan is approved: publish the plan again to change it), and it refuses `task pull` while a work-in-progress limit is reached, and for a task whose plan has no checked Ready block. `sdlc stage publish <issue> planning` also refuses a plan that has no valid `sdlc-ready` block (see [Task lifecycle](task-lifecycle.md#3-you-approve)), before it posts anything. These refusals come from the commands, so they hold in `observe` as well as `enforce`, for every harness. Only the edit rule above is advice in `observe`. A type change does not get around them: `sdlc task set-type` sends a task that was not pulled back to the new type's first phase, with a warning, when the new type has a commitment point and the task's phase is past `planning` there, unless the task was already past `planning` in its old type.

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
| deployment-manager | deep | only with a `release` block: plans batched releases and opens the release PR; never merges it, tags or deploys; never edits |
| docs-writer | standard | documentation |
| scout | fast | quick read-only lookups |

The tier maps to a model per harness under `models:` (Claude: `opus`, `sonnet`, `haiku`). Add your own roles in `.sdlc/agents/custom/<role>.md`.

## Limits, plainly

- **The hooks are a referee, not a sandbox.** They fail open on their own errors, and an agent with a shell could work around them. The hard guarantees come from GitHub's side: branch protection, merges being yours, push protection and the account split. See the [threat model](../threat-model.md).
- **`observe` never blocks**, except the secret guard. If you expect blocks, switch to `enforce`.
- **A pull takes a slot, not a lock.** Two sessions can still work on one task. The In progress limit is checked when a task is pulled: two agents that pull at the same moment are sorted out by a second read, and the later pull is put back, unless the task's state changed after the pull wrote it: then it stays pulled, with an error that says so, rather than lose that change. That is best effort. A slow write can leave one task too many, and when the second read fails the pull stands with a warning. `sdlc status` shows a column over its limit as `over the limit`.
- **The task lookup before a tool call has a 3-second deadline.** On a slow network an edit can be let through with a warning.
- **An "edits allowed" verdict is remembered for 10 minutes.** The edit hook keeps the state of a task it found open for edits in a cache on that machine (`.sdlc/cache/hook-tasks.json` of the main checkout) and trusts it for up to 10 minutes. A task that just became Ready, or was just closed, can still accept edits there for that long. A refusal is never cached.
- **A label can hide a started task from the prompt hook.** A started task that carries the label `sdlc:backlog` (a failed write left it behind, or someone with triage rights set it) is left out of the prompt hook's reminders of decisions that wait for you, and out of the choice a bare `/approve` makes, when the prompt is not on a task branch. It stays left out until `sdlc reconcile` removes the label. Name the task (`/approve 7`) or type the prompt in its branch meanwhile. The state comment, not the label, decides everything else.
- **A harness must trust the project** before it runs project hooks. Nothing in the repository can do that for you.
- **Branch protection** from `init` requires a pull request and blocks force pushes and branch deletion, but requires no reviews and exempts administrators, so you (or an admin token) can still push around it. It is set only when the branch has none, and repositories using rulesets keep their own rules.

Next: [Configuration](configuration.md)
