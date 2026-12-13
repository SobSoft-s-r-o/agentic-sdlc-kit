# Agents merge behind recorded gates (#48)

Step 3 of analysis #37. Status: draft for the owner's approval.

## Intent

The owner decided on 2026-12-06 that a task PR is merged by the agent, behind recorded gates, so a task runs on its own from the commitment point (Ready) to Awaiting deployment. The owner's attention moves to the release, where nothing reaches users without the owner's confirmation. The owner keeps the merge for changes on configured risk paths.

On 2026-12-13 the owner chose where the gate lives: **in a `sdlc` command** (approach A), not in a CI workflow.

## Goals

- A new `merge_policy: agent_when_green`. Under it the agent runs `sdlc merge <issue> --pr <n>`, which checks every gate at the PR's head commit and only then turns on GitHub auto-merge. GitHub merges once the branch protection's required checks pass.
- Gates checked by `sdlc merge`, all at the PR head sha:
  1. a passed `task` gate record (`sdlc gate run --task`), as `review handoff` already checks;
  2. `review` evidence: a `ready` verdict on the whole branch from a reviewer that wrote none of the code;
  3. `security` evidence when the PR touches `merge.security_paths`;
  4. no PR file on `merge.risk_paths` (those stay the owner's merge);
  5. with a Ready record: every PR file is inside the plan's `touch` list;
  6. no gap recorded on the task since its plan was approved.
- An escalation command, `sdlc task block <issue> --question "<q>"`, for an agent that leaves the plan.
- `sdlc doctor` reports what GitHub needs for `agent_when_green`.
- Instructions, skills and hooks follow the policy.

## Non-goals

- A CI workflow that runs or records the gate (approach B, not chosen).
- Auto-merge for release PRs. A release PR stays the owner's merge.
- Changing branch protection or repository settings. `sdlc` only reports what is missing.
- This repository's own config. It stays `owner_only` until the owner changes it.

## Anti-goals

- Unreviewed code merging. A push after `sdlc merge` must not merge silently.
- A merge on a claim. Every gate is a record at a sha, never "the agent said so".
- An agent guessing past a broken plan instead of stopping.

## Approaches

- **A, chosen by the owner:** a `sdlc merge` command checks the recorded gates and turns on auto-merge. The independent part is GitHub's required status checks, which run the CI tests. Small, and in line with the owner's earlier rule "logic lives in `sdlc`". Cost: the review verdict is recorded by the agent's session. It is a record of a subagent's verdict, not proof of one.
- **B, not chosen:** a workflow reruns the gate in CI, records it and decides through a required status check. Real enforcement, but it needs a write token in CI and is about twice the work.
- **C, dropped:** `sdlc review handoff` enables auto-merge by itself. This mixes two steps and hides the merge decision inside a handoff.

## Design

### Config

- `merge_policy` gains `agent_when_green`.
- New optional block `merge`, accepted only with `agent_when_green` (otherwise a config error):
  - `risk_paths: [glob]` (default empty). A PR touching one is refused by `sdlc merge`, and the owner merges it.
  - `security_paths: [glob]` (default empty). A PR touching one needs `security` evidence.
  - Both lists are validated like other globs (`checkGlobs`, `compileGlob`).
- `agent_when_green` needs a non-empty `quality_gate`, so that `sdlc gate run` has something to run and record. A `quality` block is not required: without one, `sdlc gate run --task` records a full-gate run, and `sdlc merge` checks that record anyway, unlike `review handoff`.

### Evidence bound to a commit

- `EvidenceKind` gains `review` and `security`. A custom type cannot list them in `requires_before_review`, because they are bound to a head sha and the handoff check does not look at one. The schema keeps accepting only `backup` and `dry_run` there.
- An evidence entry gains an optional `head` (full sha).
- `sdlc evidence add <issue> --kind review|security --pr <n> --ref <ref>` stores `head` = the PR's current head sha, read from GitHub. `--pr` is required for these two kinds and refused for the others. `backup` and `dry_run` are unchanged.
- An entry means a `ready` verdict. A reviewer that asks for changes leads to new commits, and the new head needs a new entry.
- `ref` points at where the verdict can be read, for example the review comment's URL or a short summary.

### `sdlc merge <issue> --pr <n>`

1. It refuses unless `merge_policy` is `agent_when_green`.
2. It checks the PR as `review handoff` does: `Related to`, `Scope:`, targets. It checks every gate (steps 3 to 5) before it writes anything. Only when all pass does it record the handoff (if the task is not in review yet), so a refused `sdlc merge` leaves no `gate-not-passed` gap behind.
3. It reads the PR's head sha and changed files, through the new tracker method `listPrFiles(pr)`.
4. It checks gates 1 to 6. Every failure is listed, not only the first.
   - **Risk paths:** it refuses, names the files, and leaves the task in review waiting on the owner. This is the normal outcome for such a task, not an error to fix.
   - **Anything else:** it refuses with the missing record and exits 1. The agent fixes it, or escalates.
5. It checks the repository: the default branch is protected with at least one required status check, and "Allow auto-merge" is on. If either is missing it refuses and names the setting.
6. It turns on auto-merge with GraphQL `enablePullRequestAutoMerge`, passing `expectedHeadOid` = the checked sha. The merge method is the first of merge, squash, rebase that the repository allows. The call runs in-process, so the `api-merge` hook rule does not see it.
7. It stores the checked head on the PR's record in the task state (a new optional field `autoMergeHead` on `PrRecord`, with `autoMergeAt`). The state comment stays readable by older versions, because the field is optional.

The merge itself is recorded later by `reconcile`, as today. If the merged PR's head differs from the recorded `head`, `reconcile` records the gap `merge-head-changed`. That gap says code was pushed after the gates.

### Gaps since the plan

A gap counts against the merge when all of these hold:

- its `at` is after the planning approval. A task type without a planning phase uses the `startedAt` of its first stage instead.
- it was not blocked (`blocked: false`). A blocked gap means the action never happened.
- its rule is one that says the agent did something unsafe: `no-verify`, `force-push`, `rm-rf`, `admin-merge`, `api-merge`, `agent-merge` and `plan-not-approved`. Other rules, such as `gate-not-passed` (covered by gate 1), `subagent-tier` and `protected-path`, do not count.

There is no "resolve gap" command: a task with such a gap goes to the owner, as with risk paths.

### Escalation

`sdlc task block <issue> --question "<q>"` (the existing `sdlc task checkpoint --status blocked` stays; `block` adds the question and the waiting on the owner):

- sets the status to `blocked`, waiting on the owner;
- posts the question as an issue comment;
- refuses for tasks in Backlog, Ready, awaiting deployment or done.

A later `phase_started`, handoff or `sdlc merge` lifts the block, as a checkpoint does today.

The instructions name when to block:

- the change needs files outside `touch`;
- the gate failed three times;
- the plan is wrong;
- a gate cannot be met.

### Hooks

- Under `owner_only`, any `gh pr merge` becomes a hook violation (new rule `agent-merge`). Today only `--admin` is caught.
- Under `agent_when_green`, a direct `gh pr merge` (with or without `--auto`) is a violation: the agent must use `sdlc merge`. `gh pr merge --disable-auto` is exempt under every policy, because it only stops a merge.
- The `gh api` merge routes (`api-merge`) stay caught under every policy, as today.
- The shell rules learn the merge policy. Today `shellViolations` takes no config, so the hook passes the policy in.
- `agent_on_request` is unchanged.
- Observe mode records a gap and enforce mode blocks, as for every other rule.

### Instructions and skills

- `mergeOwnerOnly` becomes the policy itself, with three template branches.
  - Under `agent_when_green`, the instruction block says: run `sdlc merge`, never `gh pr merge`; push nothing after `sdlc merge` (to change the PR, first `gh pr merge --disable-auto`); release PRs and risk-path PRs are the owner's.
- `sdlc-delivery` is updated the same way.
- `final-reviewer` gets the duty to end with an explicit verdict line, `Verdict: ready` or `Verdict: changes`. The session records `review` evidence only for `ready`.
- New skill `sdlc-execution`, rendered only with `agent_when_green` and a `flow` block. The task lead pulls one Ready task, runs the plan, records gate and review evidence, runs `sdlc merge`, escalates instead of guessing, and stops at Awaiting deployment.

### Observe mode

`sdlc merge` refuses on a failed gate in observe mode too. Observe mode softens the harness hooks and `review handoff`; it never turns on a merge that the gates refuse, because that merge is the gate's whole purpose.

### Repository settings that cannot be read

Required checks may come from classic branch protection or from a ruleset. `sdlc merge` reads both: `GET repos/{o}/{r}/rules/branches/{branch}` for rulesets (readable without admin rights) and the branch protection endpoint. When neither shows at least one required status check, or neither can be read, it refuses and names what it could not confirm. Auto-merge on a branch with no required checks would merge at once, so an unreadable setting is treated as missing.

### Doctor

With `agent_when_green`, `sdlc doctor` checks:

- protection on the default branch;
- at least one required status check;
- "Allow auto-merge";
- a `quality` block.

It names each missing item. It changes nothing.

### Docs

- CHANGELOG
- `docs/guide/configuration.md`
- `docs/guide/control-and-safety.md`
- `docs/guide/task-lifecycle.md`
- a new section on agent merges

## Constraints

- A config without `agent_when_green` renders exactly as before. Existing goldens are unchanged.
- No force push and no admin merge, anywhere.
- New tracker methods get fakes in `tests/support`.

## Left to the builder

- Names of the internal helpers, and the exact wording of refusals.
- How the repository settings are read (REST `repos/{o}/{r}` for `allow_auto_merge` and the merge methods; branch protection endpoint).

## Calls I made (for the owner to check)

1. `merge.risk_paths` and `merge.security_paths` live in a new `merge` block, allowed only with `agent_when_green`.
2. `agent_when_green` requires a non-empty `quality_gate` (not a `quality` block).
3. An unblocked gap of an unsafe-action rule after plan approval sends the merge to the owner, with no resolve command.
4. A direct `gh pr merge` becomes a hook violation under `owner_only` and `agent_when_green`.
5. `expectedHeadOid`, plus the `reconcile` gap `merge-head-changed`, guard against a push after the gates.
6. The `sdlc-execution` skill is part of this task. The `flow-manager` role is not.
7. `sdlc merge` refuses on a failed gate in observe mode too, and checks every gate before it writes anything.
8. Required checks that cannot be read count as missing: `sdlc merge` refuses.
9. `gh pr merge --disable-auto` is exempt from the hook rule.
10. `review` and `security` cannot be listed in `requires_before_review`.
