---
name: sdlc-delivery
description: "Use when a tracked task is ready for review, merge or deployment, or is being finished, split into several PRs, cancelled or reopened: review, merge{{#if merge.agentWhenGreen}} behind the recorded gates{{else}} by the owner{{/if}}, deploy on explicit confirmation, deploy record, reconcile, Done."
---

# Delivery

The path of a task to Done: review, merge{{#if merge.agentWhenGreen}} (yours behind the recorded gates, the owner's for a release PR, a risk path or an unsafe gap since the plan was approved){{else}} (owner){{/if}} and, for a type that ends on a deployment, deploy (explicit owner confirmation), record the deployment, reconcile, Done. Which steps a task needs depends on how its type ends (instruction block). `sdlc` means `{{kit.npx}}` unless `sdlc` is on PATH.

## 1. Review

{{#if gateCommand}}
1. Run `sdlc gate run --task <issue>` and fix every failure. Commit first: it refuses uncommitted changes and untracked files that are not ignored, and the record names the commit. Run it again after every new commit, since the handoff looks for a passed gate on the PR's head commit.
{{else}}
1. Run the quality gate and fix every failure:
{{#if qualityGate}}
{{#each qualityGate}}
   - `{{.}}`
{{/each}}
{{else}}
   - none is configured: run the project's tests and linters and report what you ran.
{{/if}}
{{/if}}
2. Open the PR from `task/<issue>-<slug>` against `{{defaultBranch}}`. Its body has `Related to #<issue>`, `Scope: partial` or `Scope: final`{{#if targets}}, `Targets: <name>, <name>`{{/if}}, and a short account of what you verified and the result. Never use `Fixes`, `Closes` or `Resolves`.
{{#if merge.agentWhenGreen}}
3. `sdlc merge` hands the PR over itself (section 2). Run `sdlc review handoff <issue> --pr <number>` only for a task PR that is the owner's merge, then wait. Answer review findings with new commits on the same branch; never rewrite published history and never `git push --force`.
{{else}}
3. `sdlc review handoff <issue> --pr <number>`, then wait. Answer review findings with new commits on the same branch; never rewrite published history and never `git push --force`.
{{/if}}

## 2. Merge

{{#if merge.ownerOnly}}
Only the owner merges. Never merge a PR yourself, even when it is green. When the owner has merged, run `sdlc reconcile --issue <issue>`.
{{/if}}
{{#if merge.onRequest}}
Merge only when the owner explicitly asks for that merge in the current turn and the required checks and reviews have passed. When it is merged, run `sdlc reconcile --issue <issue>`.
{{/if}}
{{#if merge.agentWhenGreen}}
You merge a task PR yourself, behind the gates recorded for its head commit, with `sdlc merge <issue> --pr <number>`, never `gh pr merge`. A release PR is never yours to merge: `sdlc merge` leaves it to the owner (it says so and writes nothing), `sdlc review handoff` does not apply to it, and the owner merges it.

1. Run `sdlc gate run --task <issue>` after your last commit. The record names the commit, so a later commit needs a new run.
2. Have the whole branch reviewed by `sdlc-final-reviewer`, a reviewer that wrote none of the code. It ends its report with `Verdict: ready` or `Verdict: changes`. Only for `Verdict: ready` record `sdlc evidence add <issue> --kind review --pr <number> --ref <link>`, where the link shows the verdict (a PR comment or a short summary), and push nothing between the review and this record: the evidence binds to the PR's head when `sdlc evidence add` runs. For `Verdict: changes` run `sdlc evidence revoke <issue> --kind review --pr <number> --reason "<one line>"`, also when no evidence was recorded for that commit: the revocation is what stops a later pass for it. Then fix every finding with new commits, run the gate again and have the branch reviewed again.
3. When the PR touches a security path, have `sdlc-security-reviewer` review it too. Record `sdlc evidence add <issue> --kind security --pr <number> --ref <link>` only when its report leaves no critical or important finding open; for a report that leaves one open, run `sdlc evidence revoke <issue> --kind security --pr <number> --reason "<one line>"` and, with any such finding, fix it, run the gate and have the new head reviewed again. The evidence belongs to the head commit it was recorded for; a push makes it stale.
{{#if merge.securityPaths}}

   Security paths:
{{#each merge.securityPaths}}
   - `{{.}}`
{{/each}}
{{else}}

   No security paths are configured.
{{/if}}

4. Run `sdlc sync`, then `sdlc merge <issue> --pr <number>`: it refuses while gaps of the task wait in the local log. It checks, at the PR's head commit, the gate run, the review (and the security review where one is needed), that every file of the PR is inside the plan's `touch` list, that no file is on a risk path and that no unsafe gap was recorded since the plan was approved. It lists every failure and writes nothing when one fails: fix the cause and run it again, except a reason that makes it the owner's merge (below), which is not yours to fix. When every gate passes it turns on GitHub auto-merge for exactly that commit, and GitHub merges once the required checks pass.
5. When GitHub has merged, run `sdlc reconcile --issue <issue>`.

Push nothing after `sdlc merge`: the gates were checked at one commit, and a PR that merges at another is recorded as a gap (`merge-head-changed`) for the owner. To change the PR, first run `gh pr merge --disable-auto <number>`, push, then repeat steps 1 to 4.

The owner's merge, not yours: a task PR for which `sdlc merge` says so and writes nothing. That is a PR that touches a risk path, a PR that changes `sdlc.config.yaml`, anything under `.sdlc/` (`.sdlc/agents/custom/` too), the harness settings, `.github/workflows/` or a role, instruction or skill file (`CLAUDE.md`, `AGENTS.md` or `GEMINI.md` in any directory, and `.claude/agents/`, `.claude/skills/`, `.codex/agents/`, `.gemini/agents/`, `.gemini/commands/` and `.agents/skills/` at any depth), all of them always the owner's merge, whatever the config says, or a task with an unsafe gap since the plan was approved (an unblocked gap of `no-verify`, `force-push`, `rm-rf`, `admin-merge`, `api-merge`, `agent-merge`, `plan-not-approved`, `ai-cli`, `mode-change`, `hook-spoof`, `kit-removal` or `worktree-prune`). Hand it over with `sdlc review handoff <issue> --pr <number>` and wait for the owner's merge, then run `sdlc reconcile --issue <issue>`.
{{#if merge.riskPaths}}

Risk paths:

{{#each merge.riskPaths}}
- `{{.}}`
{{/each}}
{{else}}

No risk paths are configured.
{{/if}}

Block instead of guessing: `sdlc task block <issue> --question "<question>"` posts your question and waits on the owner. Do it when the change needs files outside `touch`, the gate failed three times, the plan is wrong, or a gate cannot be met. Never widen `touch`, skip a gate or work around a refusal yourself.
{{/if}}

Never `gh pr merge --admin`; never bypass checks, reviews or branch protection. If they block you, say what blocks and stop.

What a final merge does depends on the type: it ends the task (merge), waits for the deployment of every target (deploy), or leaves the task Paused and Waiting on owner (acceptance or confirmation).

Partial PRs: a task may have several PRs. `Scope: partial` merges are recorded but end nothing. Only a merged `Scope: final` PR triggers the type's end. The task's targets are the union of the `Targets:` lines of its PRs, and a deployment satisfies the task only when it contains every merged PR of the task.
{{#if flow}}

Feature groups: a member of a group is merged and delivered like any other task, and its PR says `Related to #<member issue>`, not the group, which is no task. A member that merges before its group is complete must leave its code inert, as its plan said (`inert: true`); check that before the handoff. Only the member with `inert: false` wires the group in. Never close or reopen a group yourself: `sdlc reconcile` closes it when every member is done or cancelled and at least one is done, and reopens it, with a comment, if a member is not done. The rules are in `sdlc-task-tracking`, "Feature groups".
{{/if}}

## 3. Deploy

Only for types that end on deploy, and only after the owner's explicit confirmation in the current turn. A merge, a green check or an earlier "go ahead" is not confirmation.
{{#if targets}}

Deployment targets:

{{#each targets}}
- `{{name}}`: environment `{{environment}}`, {{deployText}}.
{{/each}}

Record a deployment that happened (it never deploys anything):

```
sdlc deploy record --target <name> --sha <commit> [--verify "<command that exits 0 when the deploy is live>"]
```

- The commit must be on `{{defaultBranch}}`; use the merge commit or a later one.
- A workflow that deploys through a GitHub environment records the deployment itself; `deploy record` is then only a fallback. For `release` targets a published GitHub Release counts.
- Recording is evidence, not authorization. Reconcile runs right after it: when every pending target has a successful deployment containing every merged PR, it posts the delivery comment, closes the issue and sets Done.
- A later rollback does not reopen a Done task. Track it as a new bugfix task.
{{else}}

No deployment targets are configured, so no type here ends on a deployment.
{{/if}}
{{#if release}}

## Releases

Tasks that wait on a `release` target (a published GitHub Release) ship together in one release PR that the kit prepares. The owner's merge of that PR is the only confirmation. The role `deployment-manager` runs the first two steps.

1. `sdlc release plan` shows the members, the version and why, the feature groups and what holds the release (exit code 1 means it is held). It writes only the milestone `v<version>`. `--release-version <x.y.z>` sets the version when the bump of the member types is not the one the owner wants; a major version only comes that way.
2. When the owner wants a release, `sdlc release candidate` builds `release/v<version>` in the worktree `.worktrees/release`, runs the release gate, pushes without force and opens or updates the PR `Release v<version>`. A failed gate still opens the PR and exits 1: name the member task whose change broke it and propose a bugfix task or a revert; never fix it in the release branch. When `{{defaultBranch}}` moved after the candidate was built, run it again before the merge.
3. Only the owner merges the release PR. Never merge it, never push or move a tag, never start a release workflow. The tag and the GitHub Release follow from the merge, and `sdlc reconcile` closes every member task and the milestone: record nothing for the release by hand.

The release PR's body says `Release:`, `Base:` and `Includes`, never `Related to`, so it is no task's PR.
{{/if}}

## 4. Types that end on the owner

- Acceptance (analysis, spike, artifact): publish the result with `sdlc stage publish <issue> <phase> --file <summary.md>` for the phase before `delivery`. The owner accepts with a `/accept` comment. An artifact may instead end on its merge.
- Confirmation (production-data): after the final merge the owner runs the script and posts `/ran`. You never run it; you only record the backup and dry-run evidence before review.

Do not mark any of these done yourself; reconcile applies the owner's comment, or run `sdlc approve <issue> accept|ran --comment-url <url>`. The owner can also decide in the session; see `sdlc-task-tracking` section 3.

## 5. Cancellation

Only the owner cancels, with a `/cancel <reason>` comment, recorded by reconcile or by `sdlc approve <issue> cancel --comment-url <url>`. It posts a cancel report, sets Done with the reason and closes the issue as not planned. Then stop work, leave open PRs to the owner's call, and ask the owner before discarding unmerged work. Clean up with `sdlc worktree finish <issue>` once the owner has decided about unmerged work: it keeps a branch `git branch -d` refuses to delete and says why. The owner can also decide in the session; see `sdlc-task-tracking` section 3.

## 6. After Done

Run `sdlc worktree finish <issue>` from the main checkout, never from inside the task's worktree. It fast-forwards the local `{{defaultBranch}}` when that checkout is on it and clean, then removes the worktree (`git worktree remove`) and the merged branch (`git branch -d`), never forced. `--dry-run` shows the plan first. A Claude Code session started in that worktree keeps its hooks after it is removed, but the app cannot reopen it; a session of another harness loses its hooks there. Either way, start the next task in a new session in its worktree.

- It refuses while the worktree has uncommitted or untracked changes or holds an ignored `.env` or `.env.*` file, and while the task is neither Awaiting deployment nor Done and none of its PRs has merged (after a reopen: no final PR has merged since). Move the `.env` file out and commit or discard the changes with the owner's say, then run it again.
- Other ignored files (`node_modules`, build output) are deleted together with the worktree. Anything you want to keep must be committed or moved out first.
- A refused `git branch -d` keeps the branch and is no failure: `finish` says how many commits are not in the branch's upstream (or in HEAD of the main checkout) and why (a squash merge, a cancelled or accepted task), or else quotes git. Tell the owner; never `git branch -D`.
- `sdlc status` lists orphan worktrees under `.worktrees/`: one whose task is done is due for `sdlc worktree finish`, and the others (no tracked task, detached HEAD, directory gone) are for the owner to look at.

To continue a Done task, `sdlc task reopen <issue>`: it restarts at the first phase and every earlier approval must be given again.
