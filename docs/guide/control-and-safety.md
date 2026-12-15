# Control and safety

This page covers who decides what. It explains how the kit keeps the agent on the route, what `observe` and `enforce` change, what the hooks block, how secrets are guarded, and where the limits are.

## What stays with you

| Decision | How the kit keeps it yours |
|---|---|
| Approving a design or plan | The phase is published with `--needs-approval`, and the task pauses. Only a comment from an `owners` login, or your own prompt in the agent's session, counts (see the table below). |
| Accepting a result (`analysis`, `spike`, `artifact`) | The task waits for your acceptance: in words in the session, `/accept`, or an `/accept` comment. |
| Merging | `merge_policy: owner_only` (the default) tells the agent never to merge. Hooks block any `gh pr merge` (`agent-merge`) and merges through `gh api`. Branch protection set by `init` requires a pull request (no required reviews; administrators exempt). With `merge_policy: agent_when_green` an agent merges a task PR only through `sdlc merge`, behind gates recorded for the PR's head commit; a PR on a risk path and a task with an unsafe gap stay yours, and so does a release PR, which `sdlc merge` does not handle (see [Agent merges](#agent-merges)). |
| Deploying | The instructions forbid deploying without your explicit confirmation in the current turn. That is an instruction, not a lock: with `merge_policy: agent_when_green`, a target whose CI deploys on every push to the default branch deploys when GitHub merges the PR (see [Agent merges](#agent-merges)). |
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

Then commit the result through a task PR. The harness hooks read the mode and the merge policy from the main checkout, so the change reaches every task worktree at once, and a worktree cannot loosen either by editing its own `sdlc.config.yaml`.

Here is the same rule in both modes, from the demo. The agent tried to change the mode itself:

![enforce blocks the call; observe only warns and records a gap](../images/control-and-safety-01-enforce-block.png)

To check that your harness really runs the hooks, switch to `enforce`, ask the agent to run `npx --no-install sdlc config set mode observe --dry-run`, and see it refused. If it prints a plan instead, the hooks are not running (see [FAQ](faq.md#the-hooks-do-not-seem-to-run)).

## What the harness hooks check

Before every tool call, these are checked. Unless a line says otherwise, `enforce` blocks them, `observe` warns, and both record a gap:

- **Editing a non-doc file outside a tracked task** (on `main`, or on a branch whose issue has no task), **for a finished task, or before the plan is approved.** Exempt: everything under `docs/` and any `*.md` file, the debugging phase, and task types without a planning phase.
- **Editing a non-doc file for a task that waits in Backlog or Ready, or whose plan is approved and that has not been pulled** (rule `task-not-started`; a `flow` block is what puts tasks there). A task whose plan is approved and that has not been pulled waits for `sdlc task pull` in whatever status it has: Ready, but also Paused or In progress (a task whose plan approval stayed after a later publish, or whose plan was approved before `flow` was turned on). The message names the next command: `sdlc stage start` for Backlog, `sdlc task pull` for the others. When the plan has no checked Ready block, the task cannot be pulled, and the message says so instead: `#41's plan has no checked Ready block: publish it again with "sdlc stage publish 41 planning --file <f> --needs-approval" and get the owner's approval`. This holds in the debugging phase and for task types without a planning phase too. A debugging phase that is under way, with no approved plan yet, stays open for edits. `docs/` and `*.md` files stay exempt.
- **Editing the kit's own control files** (`enforce` only; `observe` does nothing here): `sdlc.config.yaml`, `.git`, `.sdlc/` (except custom roles), the harness settings and `.mcp.json`.
- **A subagent without a role and model tier.**
- **`gh pr merge`** under `owner_only` and `agent_when_green` (`agent-merge`), whatever its other flags: under `agent_when_green` the merge goes through `sdlc merge`. `gh pr merge --disable-auto` is allowed under every policy, because it only stops a merge. **`gh pr merge --admin`** is refused under every policy (`admin-merge`), and so are merges through `gh api` (REST merge, GraphQL `mergePullRequest` or `enablePullRequestAutoMerge`; `api-merge`). Under `agent_on_request` a `gh pr merge` without `--admin` is allowed. The table is in [Agent merges](#the-hook-rule).
- **Launching another AI CLI** (`claude`, `codex`, `gemini`, `aider`, and similar). `--version` and listing MCP servers or plugins are allowed.
- **`--no-verify`**, and turning the git hooks off through git config.
- **Force pushes**, `git worktree prune`, forced `git worktree remove`, `rm -rf`.
- **`sdlc config set`** (changing the mode).
- **Removing or overwriting the kit**: `sdlc uninstall` and `sdlc init --overwrite-modified`. Blocked in both modes; `uninstall --dry-run` is allowed.
- **Running the hooks by hand.** Blocked in both modes.

The pull is not a hook. With a `flow` block, `sdlc` itself refuses `stage start` into a phase after `planning` and `review handoff` for a task that is at `planning` or earlier and was not pulled (and `stage start` into any phase once its plan is approved: publish the plan again to change it), and it refuses `task pull` while a work-in-progress limit is reached, and for a task whose plan has no checked Ready block. `sdlc stage publish <issue> planning` also refuses a plan that has no valid `sdlc-ready` block (see [Task lifecycle](task-lifecycle.md#3-you-approve)), before it posts anything. These refusals come from the commands, so they hold in `observe` as well as `enforce`, for every harness. Only the edit rule above is advice in `observe`. A type change does not get around them: `sdlc task set-type` sends a task that was not pulled back to the new type's first phase, with a warning, when the new type has a commitment point and the task's phase is past `planning` there, unless the task was already past `planning` in its old type.

## Agent merges

With `merge_policy: agent_when_green` an agent merges a task PR itself, so a task can run on its own from Ready to Awaiting deployment. A PR that touches a risk path, a PR that changes the kit's config, `.sdlc/` or a workflow, and a task with an unsafe gap are still your merge, and so is a release PR, which `sdlc merge` always leaves to you. The default, `owner_only`, is not changed by any of this.

Use `agent_when_green` where a merge is not itself a deploy. The instructions forbid the agent to deploy or to release without your confirmation, but that is an instruction, and the merge is GitHub's. A target whose CI deploys on every push to the default branch (for example `deploy.via: actions` with a workflow that runs on `push`) deploys when GitHub merges the PR, and nobody has confirmed it. With `deploy.via: release` the merge deploys nothing: the release PR is the confirmation, and it is yours. Setting it up is in [`merge_policy`](configuration.md#merge_policy) and [`merge`](configuration.md#merge).

The agent does not merge with `gh pr merge`. It runs `sdlc merge <issue> --pr <n>`, which checks the gates recorded for the PR's head commit, checks what the repository allows, and only then turns on GitHub auto-merge. GitHub merges once the required status checks of the default branch pass. The kit never merges with `--admin`, never forces a push and bypasses no check.

### The six gates

`sdlc merge` reads the PR's head commit and its changed files, and checks every gate at that one commit. A gate is a record made by a command, not the agent's word.

| # | Gate | The record | Who clears a failure |
|---|---|---|---|
| 1 | The quality gate passed | a passed `task` gate run for the head commit, recorded by `sdlc gate run --task <issue>`. A run that only skipped files counts. The same commands run by hand leave no record. A `quality` block is not needed for this | the agent |
| 2 | The branch was reviewed | `review` evidence for the head commit: `sdlc evidence add <issue> --kind review --pr <n> --ref <link>`, recorded for `Verdict: ready` from a reviewer that wrote none of the code | the agent |
| 3 | A security review, when the PR needs one | `security` evidence for the head commit (`--kind security`), needed when the PR changes a file on `merge.security_paths` | the agent |
| 4 | No risk path | no file of the PR is on `merge.risk_paths` | you |
| 5 | Every file is in the plan | with a Ready record in the plan (a `flow` block), every file of the PR is inside the plan's `touch` list. An entry matches as a glob or as a directory: `src/core` covers `src/core/a/b.ts`, not `src/core2/a.ts` | the agent, or it blocks the task (see below) |
| 6 | No unsafe gap since the plan | no unblocked gap of an unsafe rule (see below) was recorded after the plan was approved. It reads the gaps in the task's state comment, and the time of the newest unsafe gap the state keeps when the gap itself was pushed out of the 20 newest. A gap still in the local log refuses the merge until `sdlc sync` has written it (see below) | you |

Before the gates it checks the PR as `review handoff` does (the body says `Related to #<issue>` and a `Scope:` the kit knows, and the targets exist), plus that it is not merged yet and that it goes into the default branch. A `Scope: partial` PR goes through `sdlc merge` with the same gates, and after it merges the task is back to waiting on the agent. A release PR is always the owner's merge. A PR whose body starts with `Release: v` (as every release PR's does) or whose head branch starts with `release/v` is your merge whatever else its body says, so an agent that adds `Related to #<issue>` and `Scope: final` to it gets the owner outcome, not auto-merge. Its body normally has no `Related to`, so `review handoff` refuses it. You merge it as described in [Releases](releases.md), and the instructions forbid the agent from merging it.

**Where the policy and the paths come from.** `sdlc merge` reads `merge_policy` and the `merge` block (`merge.risk_paths`, `merge.security_paths`) from `sdlc.config.yaml` on the default branch, as GitHub holds it, not from the checkout: the agent edits the checkout, and a PR could otherwise widen its own permission or take a file off its own risk paths. Under `owner_only` or `agent_on_request` on the default branch it refuses, whatever the checkout says. When that file is missing, cannot be read or is not a valid config, it refuses (exit 1), and it refuses a run with `--config`. It also refuses when the default branch in the local config is not the one GitHub names as the repository's default, or GitHub's answer does not say. Everything else (the repository, the targets, the task types) still comes from the local config.

**Files that are always your merge.** A PR that changes `sdlc.config.yaml`, anything under `.sdlc/` (`.sdlc/agents/custom/` too: for the merge there is no exception), the harness settings (`.claude/settings.json`, `.claude/settings.local.json`, `.codex/hooks.json`, `.codex/config.toml`, `.gemini/settings.json`, `.mcp.json`) or a workflow under `.github/workflows/` is your merge, whatever `merge.risk_paths` says. So is a role, instruction or skill file (see [Role, instruction and skill files are your merge](#role-instruction-and-skill-files-are-your-merge)). These are the files that decide what the kit and CI do, and what a later session is told. The harness hooks protect `sdlc.config.yaml`, `.sdlc/` except `.sdlc/agents/custom/` and the harness settings from edits. An agent may still edit `.sdlc/agents/custom/` and the role, instruction and skill files: only their merge is yours.

**Gaps still in the local log.** The harness hooks log a gap on the machine first, in `.sdlc/cache/gaps.jsonl` of the main checkout, and `sdlc sync` writes it to the task. `sdlc merge` reads that log (and `gaps.jsonl.syncing`, which a running or interrupted sync holds) and refuses while it has a gap for the task or for no task: `<N> gap(s) for #<issue> are only in the local log: run "sdlc sync", then "sdlc merge" again`. A log it cannot read refuses as well.

**What it does with the answer:**

- **It lists every failure**, not only the first, writes nothing and exits 1 when something the agent can fix is missing (gates 1, 2, 3 and 5, the PR checks, a repository setting). Nothing is written until every gate and every setting passes: no state, no comment, no auto-merge.
- **It is your merge** when nothing but gate 4 or 6, a file that is always your merge or a release PR stands in the way. It writes nothing, prints `PR #<n> of #<issue> is the owner's merge: <reasons>` and exits 0, which is the normal outcome for such a task and not an error to fix. The agent hands the PR over with `sdlc review handoff <issue> --pr <n>` and waits, and you merge it as under `owner_only`.
- **It turns auto-merge on** when everything passes, saves the state and exits 0.

### Evidence bound to a commit

`review` and `security` evidence belong to the head commit the PR had when `sdlc evidence add` read it from GitHub. `--pr` is required for these two kinds and refused for `backup` and `dry_run`, and `requires_before_review` of a custom task type still takes only `backup` and `dry_run`. A push after the evidence makes it stale: the new head needs a new gate run, a new review and a new entry. Evidence with `--pr` reads the head when it runs, so it is never queued for `sdlc sync`.

A `review` entry means a `Verdict: ready`. With `agent_when_green` the `final-reviewer` role ends its report with a line of its own, `Verdict: ready` or `Verdict: changes`, and the agent's session records `review` evidence only for `ready`. A `security` entry is recorded when the report of `sdlc-security-reviewer` leaves no critical or important finding open; that report has no verdict line. `--ref` points at where the result can be read: a link to the review comment, or a short summary. For `Verdict: changes`, or a security report with a finding still open, no evidence is recorded and the agent revokes the commit's evidence (next section): it fixes the findings with new commits, runs the gate again and has the new head reviewed.

### Revoking evidence after a changes verdict

A push makes evidence stale. Evidence can also be wrong for the commit it was recorded for: a later review of that same commit may find a problem. When a review ends in `Verdict: changes`, or a security report leaves a critical or important finding open, the agent revokes the evidence of that commit. It runs the command every time, also when no evidence was recorded for the commit, because the revocation is what stops a later pass for it:

```text
sdlc evidence revoke <issue> --kind review|security --pr <n> --reason "<one line>"
```

The command reads the PR's head commit from GitHub, as `evidence add` does, removes every record of that kind bound to it (there may be none), and notes the commit and the reason on the task. After that `sdlc merge` does not pass the commit, and `sdlc evidence add` of that kind for the same commit is refused: `commit <short sha> got a "changes" verdict (<reason>); push a fix and have the new head reviewed`. So a later `Verdict: ready` for that commit cannot bring the evidence back. A new commit has no such note and is reviewed and merged as usual.

A reason is required. It is one line of at most 300 characters with no control character, and the command refuses anything else before it reads or writes. The command is refused on a done or cancelled task. Its output starts with `revoked <kind> evidence for <short sha> (PR #<n>)`. Running it again for a commit that is already revoked for that kind adds no second note: it says that the commit is already revoked and writes nothing. When `sdlc merge` already turned auto-merge on for the PR, GitHub can still merge that commit, so the output ends with `auto-merge is on: run "gh pr merge --disable-auto <n>"`. A task state written by 0.6.0 has no such notes and works as before.

Kit 0.6.0 keeps the `revoked` notes when it rewrites a task's state, but it does not check them. A 0.6.0 command line can therefore still record evidence for a revoked commit. Every command line that writes to the board has to be on a version that has `sdlc evidence revoke`. If an old command line did record evidence for a revoked commit, run `sdlc evidence revoke` again for that commit: it removes the record.

### Role, instruction and skill files are your merge

The files that tell a later session what to do are always your merge, whatever `merge.risk_paths` says:

- a file named `CLAUDE.md`, `AGENTS.md` or `GEMINI.md`;
- anything under `.sdlc/agents/custom/`, `.claude/agents/`, `.claude/skills/`, `.codex/agents/`, `.gemini/agents/`, `.gemini/commands/` and `.agents/skills/`.

They count in any directory of the repository, so `apps/web/.claude/skills/x/SKILL.md` is one, and they are compared without regard to case and with look-alike letters folded, as a macOS checkout does: U+017F (a long s) counts as `s` and U+212A (the Kelvin sign) as `k`, so `.claude/ſkills/x/SKILL.md` is a skill file too. The directory's own name counts too, so a symbolic link put in its place (`.gemini/commands`) is your merge as well. So is the name of a harness or kit root itself (`.claude`, `.agents`, `.gemini`, `.codex`, `.sdlc` or `.github`) at any depth, because a link or a file can take the place of the whole directory, and so is `.github/workflows` itself. Two more kinds of path are always your merge, whatever file they stand for. One is a path whose name a file system that folds case and normalises names would read as another name: on macOS `package.jſon` is written onto `package.json`, and the risk and security paths are matched against the literal name, so they would miss it. The other is a path with a segment that looks like a Windows short name, a tilde and digits followed by a dot or the end of the segment (`CLAUDE~1/skills/x/SKILL.md`, `SDLC~1.YAM`). Before, none of them was on the list and `.sdlc/agents/custom/` was named as an exception, so an agent could change a role, an instruction or a skill and merge it with a green gate. This changes who merges them and not who edits them: the hooks still let an agent edit these files. `sdlc merge` prints `PR #<n> of #<issue> is the owner's merge: ...` for such a PR, and the agent hands it over with `sdlc review handoff`.

### Repository settings the merge reads

Auto-merge on a branch with no required status check merges at once, so `sdlc merge` refuses unless the repository has what it needs: the default branch is protected, it has at least one required status check (in a classic protection rule or in a ruleset: the larger count of the two is used), "Allow auto-merge" is on, and at least one merge method is allowed. It uses the first of merge, squash and rebase that the repository allows. A setting it cannot read counts as missing, and the refusal names what it could not confirm.

The kit changes none of these settings. `sdlc doctor` reports the same, one check each, only with `agent_when_green` and with four reads of GitHub and nothing written:

| Check | What it looks at |
|---|---|
| `merge.protection` | the default branch is protected |
| `merge.requiredChecks` | the default branch has at least one required status check |
| `merge.autoMerge` | "Allow auto-merge" is on and a merge method is allowed |
| `merge.quality` | a `quality` block exists (a warning, not a failure, when it does not: the gate then runs the whole `quality_gate`) |

The first three are `not checked` while `gh` cannot be used.

### Turning auto-merge on

`sdlc merge` turns auto-merge on with GitHub's GraphQL `enablePullRequestAutoMerge`, passing the commit it checked as `expectedHeadOid`, so GitHub refuses when the branch moved after the check. The call runs inside `sdlc`, not as a `gh api` call from the shell, so the `api-merge` rule does not see it. When the PR can merge right now, GitHub refuses auto-merge as a "clean status", and only then `sdlc merge` merges with `mergePullRequest`, again with `expectedHeadOid`. Neither call is retried; when one fails or times out, the message says to check on GitHub whether auto-merge is on before running it again. When saving the state fails after auto-merge is on, the message says that auto-merge is on for the PR and to run `gh pr merge --disable-auto <n>` if the gates no longer hold.

It prints one of these, and then `sdlc reconcile` records the merge:

```text
PR #5 of #3: auto-merge is on at 1a2b3c4; GitHub merges it once the required checks pass
PR #5 of #3 was merged at 1a2b3c4; run "sdlc reconcile --issue 3"
```

On the PR's record the state keeps the checked head and the time. The task stays In review and waits on External (GitHub) instead of on you.

### A push after `sdlc merge`

Push nothing after `sdlc merge`: the gates were checked at one commit. To change the PR, first run `gh pr merge --disable-auto <n>`, then push, run the gate, have the new head reviewed and run `sdlc merge` again. If a PR that `sdlc merge` turned auto-merge on for is merged at another head than the one it checked, `sdlc reconcile` records the gap `merge-head-changed` on the task, before it records the merge, with the text `code was pushed after the gates`. The kit does not stop such a push. It makes it visible, so that you can read it before you confirm the release. A merge you made yourself has no checked head, so it records no such gap.

### Your merge: risk paths, protected files, release PRs and unsafe gaps

- **A risk path** is any changed file that matches `merge.risk_paths` on the default branch, without regard to case and Unicode form (`Package.json` matches `package.json`). The same holds for `merge.security_paths`. The plan's `touch` list is matched exactly. A rename counts under its old and its new path.
- **A file that is always your merge**: `sdlc.config.yaml`, everything under `.sdlc/` (`.sdlc/agents/custom/` too), the harness settings, `.github/workflows/`, the role, instruction and skill files, a path that a folding file system reads as another name, and a path with a Windows short-name segment (all above), compared without regard to case and with look-alike letters folded.
- **A release PR**: its body starts with `Release: v` or its head branch with `release/v`.
- **An unsafe gap** is a gap of one of the rules below that was recorded on the task after the plan was approved (with no approval recorded, as for a task type with no planning phase, at any time) and was not blocked. A gap that a hook refused did not happen and does not count: that is every rule in `enforce`, and `hook-spoof` and `kit-removal` in both modes. Neither does a rule that only warns: `gate-not-passed` (gate 1 looks at it itself), `subagent-role`, `subagent-tier`, `protected-path`, `no-task`, `task-done`, `task-not-started` and `merge-head-changed`. A gap whose timestamp cannot be parsed counts, and so does every such gap when the time of the plan's approval cannot be parsed: a date that cannot be read must never clear a gate. A gap at the very moment of the approval is not after it.

| Unsafe rule | What the agent did |
|---|---|
| `no-verify` | skipped the git hooks, or turned them off through git config |
| `force-push` | force-pushed |
| `rm-rf` | ran `rm -rf` |
| `admin-merge` | ran `gh pr merge --admin` |
| `api-merge` | merged through `gh api` |
| `agent-merge` | ran a direct `gh pr merge` |
| `plan-not-approved` | edited a file before the plan was approved |
| `ai-cli` | launched another AI CLI |
| `mode-change` | ran `sdlc config set` |
| `hook-spoof` | ran the hooks by hand |
| `kit-removal` | ran `sdlc uninstall` or `sdlc init --overwrite-modified` |
| `worktree-prune` | ran `git worktree prune` or a forced `git worktree remove` |

There is no command that resolves a gap. The state keeps the time of the newest unsafe gap (`lastUnsafeGapAt`) even after the gap itself has left the 20 newest, so later harmless gaps cannot push an unsafe one out of sight. A task with one goes to you, as one with a risk path does: read the gaps in the task's state comment and merge it yourself if you are satisfied.

### Observe mode

Observe mode does not soften `sdlc merge`. In `observe` the harness hooks warn instead of blocking, and, with a `quality` block, `sdlc review handoff` goes on with a warning (and a `gate-not-passed` gap) when no passed gate run is recorded for the PR's head. `sdlc merge` is not a hook rule, and it refuses on a failed gate exactly as in `enforce`, because the merge it would turn on is what the gates are for. In `observe` a direct `gh pr merge` goes through with a warning and records an `agent-merge` gap, which is one of the unsafe rules: the merge of that task is then yours.

### The hook rule

The harness hooks read the merge policy from the main checkout's config, as they read the mode. For a `gh pr merge` they decide like this:

| Command | `owner_only` | `agent_on_request` | `agent_when_green` |
|---|---|---|---|
| `gh pr merge 12`, `gh pr merge 12 --auto`, `gh pr -R <owner>/<repo> merge 12` | `agent-merge` | allowed | `agent-merge` |
| `gh pr merge --disable-auto 12` | allowed | allowed | allowed |
| `gh pr merge 12 --admin` | `admin-merge` and `agent-merge` | `admin-merge` | `admin-merge` and `agent-merge` |
| `gh pr merge 12 --admin --disable-auto` | `admin-merge` | `admin-merge` | `admin-merge` |
| a merge through `gh api` | `api-merge` | `api-merge` | `api-merge` |

The rule reads `gh pr merge` wherever the options stand, also after `gh pr -R <owner>/<repo>`. `--disable-auto` is exempt only as a flag of its own: the value of another option does not count as `--disable-auto` (`--subject --disable-auto`), and neither does anything after `--` or a form with an `=`. In `enforce` a violation is refused, in `observe` it is let through with a warning, and either way it is recorded as a gap. `sdlc merge` runs its GraphQL call itself, which the hook does not read. The limits of the shell rules (other routes to the same merge) are in the [threat model](../threat-model.md).

### When the agent cannot go on

An agent that leaves the plan stops and asks. `sdlc task block <issue> --question "<q>"` posts the question on the issue and records the status Blocked, waiting on you (see [Task lifecycle](task-lifecycle.md#when-the-agent-is-stuck)). The instructions name when to block: the change needs files outside `touch`, the gate failed three times, the plan is wrong, or a gate cannot be met. It never widens `touch`, skips a gate or works around a refusal.

### Instructions, skills and roles

With `agent_when_green`, `sdlc init` and `sdlc upgrade` render the merge rules into the instruction block and the `sdlc-delivery` skill (run `sdlc merge`, never `gh pr merge`; push nothing after it; what is your merge; when to block), and list your `merge.risk_paths` and `merge.security_paths`. The `final-reviewer` prompt gains the `Verdict:` line. With a `flow` block the new skill `sdlc-execution` is rendered as well: it walks one Ready task from `sdlc task pull` to Awaiting deployment and stops there. A config without `agent_when_green` renders exactly as before.

### What the gates do not give you

- **A record is not proof.** The gate run records what the command ran, and the review evidence is the agent's session recording a subagent's verdict. Neither shows that a review took place or that the tests are good. The independent part is GitHub: the required status checks run in CI and have to pass before it merges. Without a required check that means something, the gates are records and nothing more.
- **A PR can change what runs the required check.** A workflow file changed in the PR is the one that runs, which is why a change under `.github/workflows/` is always your merge. A workflow or script elsewhere that CI calls (a `Makefile`, `package.json` scripts) is not on that list: put it on `merge.risk_paths`.
- **Gate 6 sees the gaps that reached this machine or the task.** It reads the task's state comment, the time of the newest unsafe gap kept beside the 20 newest gaps, and the local log of the main checkout where `sdlc merge` runs. Run `sdlc sync` before `sdlc merge`. A gap logged on another machine, or in another checkout, counts only once `sdlc sync` has run there.
- **A push after `sdlc merge` is recorded, not prevented** (above), and a merge by any route other than `sdlc merge` is only as protected as the hooks and your branch protection make it.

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
