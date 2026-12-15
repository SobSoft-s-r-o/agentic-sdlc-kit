---
name: sdlc-execution
description: "Use when running one Ready task on your own, from the pull to the merge: pull it, build its plan inside touch, run the gate, get the review, merge with sdlc merge, and stop at Awaiting deployment."
---

# Running one task on your own

For the agent that takes one Ready task and carries it to Awaiting deployment with no owner in between. The owner's approvals bracket the work: they approved the plan before you started, and they confirm the release after. Between the two you do what the plan says and decide nothing it did not. `sdlc` means `{{kit.npx}}` unless `sdlc` is on PATH.

## 1. Pull and prepare

1. `sdlc task pull` takes the Ready task whose plan was approved first; `sdlc task pull <issue>` names one. It is refused while a work-in-progress limit is reached: stop and tell the owner which column is full. Run one task at a time and pull no second one before this one is merged or blocked.
2. `sdlc worktree start <issue>` creates the task's worktree from fresh `origin/{{defaultBranch}}`. Work and commit there, never in the main checkout.
3. Read the plan's `sdlc-ready` block (`acceptance`, `touch`, `tests`, `targets`, `risk`, `size`). It is your scope: the files in `touch`, the tests in `tests`, the criteria in `acceptance`.

## 2. Build inside the plan

- Carry out the plan test-first, in small commits that name the issue, and keep to the files in `touch`. A file outside `touch` stops the merge: block (section 6) instead of editing it.
- `sdlc task checkpoint <issue> --current "<step>" --next "<step>"` after every step.
- Run `sdlc gate run --task <issue>` after your last commit and fix every failure. Run it again after every new commit: `sdlc merge` looks for a passed run at the commit you push.

## 3. Open the PR

Push the branch `task/<issue>-<slug>` and open the PR against `{{defaultBranch}}`. Its body has `Related to #<issue>`, `Scope: final`{{#if targets}}, `Targets: <name>, <name>` (the plan's `targets`){{/if}} and a short account of what you verified. Never `Fixes`, `Closes` or `Resolves`.

## 4. Review

1. Dispatch `sdlc-final-reviewer` on the whole branch. It must be a reviewer that wrote none of the code, and it ends its report with `Verdict: ready` or `Verdict: changes`.
2. For `Verdict: ready` record it: `sdlc evidence add <issue> --kind review --pr <number> --ref <link>`, where the link shows the verdict (a PR comment or a short summary). Push nothing between the review and this record: the evidence binds to the PR's head when `sdlc evidence add` runs. For `Verdict: changes` run `sdlc evidence revoke <issue> --kind review --pr <number> --reason "<one line>"`, so no later pass can be recorded for that commit; then fix every finding with new commits, run the gate again and dispatch the reviewer again.
3. When the PR touches a security path, dispatch `sdlc-security-reviewer` too. Record `sdlc evidence add <issue> --kind security --pr <number> --ref <link>` only when its report leaves no critical or important finding open; for a report that leaves one open, run `sdlc evidence revoke <issue> --kind security --pr <number> --reason "<one line>"` and, with any such finding, fix it, run the gate and have the new head reviewed again.
{{#if merge.securityPaths}}

   Security paths:
{{#each merge.securityPaths}}
   - `{{.}}`
{{/each}}
{{else}}

   No security paths are configured.
{{/if}}

Evidence belongs to the head commit it was recorded for: a push after it makes it stale, so the gate and the review start again.

## 5. Merge

Run `sdlc sync`, then `sdlc merge <issue> --pr <number>`, never `gh pr merge`. Act on what it says:

- Auto-merge is on: GitHub merges once the required checks pass. Push nothing now. To change the PR, first run `gh pr merge --disable-auto <number>`, push, then repeat sections 2 and 4 and run `sdlc merge` again. Wait for the merge, then run `sdlc reconcile --issue <issue>`.
- Merged: run `sdlc reconcile --issue <issue>`.
- The owner's merge (it names a risk path, a change to `sdlc.config.yaml`, `.sdlc/` (`.sdlc/agents/custom/` too), the harness settings, `.github/workflows/` or a role, instruction or skill file, or an unsafe gap since the plan was approved, and writes nothing): run `sdlc review handoff <issue> --pr <number>`, then stop and wait for the owner. Never merge it another way.
- Refused (it lists what is missing and writes nothing): fix every item it names and run it again, or block (section 6) when you cannot. A refusal can also list owner reasons (a risk path, an unsafe gap since the plan was approved): those are not yours to fix. Fix the rest and run it again; it then ends in the owner outcome above, and you run `sdlc review handoff <issue> --pr <number>`.
{{#if merge.riskPaths}}

Risk paths, the owner's merge:

{{#each merge.riskPaths}}
- `{{.}}`
{{/each}}
{{else}}

No risk paths are configured.
{{/if}}

A release PR is always the owner's merge: never merge it, and never prepare or start a release unless the owner asked for it.

## 6. Block instead of guessing

Run `sdlc task block <issue> --question "<question>"` when the change needs files outside `touch`, the gate failed three times, the plan is wrong, or a gate cannot be met. It posts your question and waits on the owner. Then stop. Never widen `touch`, skip a gate or work around a refusal yourself.

## 7. Stop at Awaiting deployment

After the reconcile the task is Awaiting deployment (a type that ends on a deploy) or Done. You never deploy: no deploy command, no release workflow, no tag, and never merge a release PR. A deployment needs the owner's explicit confirmation in the current turn, and a merge is not one. Run `sdlc worktree finish <issue>` from the main checkout, and start the next task in a new session in its own worktree.
