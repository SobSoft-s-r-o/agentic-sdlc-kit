# Work index: #38 Scoped quality gate: run only the tests a change touches

## Goal

`quality.scopes` in the config map changed paths to test commands. `sdlc gate run` runs the affected scopes for a task or a commit range and records the result on the task. Step 1 of the accepted analysis #37.

## Context

- #37 (analysis, accepted 2026-12-06) is the parent. Its five steps: scoped gate (this task), backlog and Ready with pull and WIP limits, agent merge behind gates, release as Milestone plus release PR with a deployment manager, flow numbers.
- Owner decisions from #37: task PRs are merged by the agent behind recorded gates; a release is a Milestone plus a release PR.

## Decisions

- Owner, 2026-12-06: selection approach 3 (explicit scopes, and a scope's command may take `{changed}`).
- Mine, in the design, for the owner to check: `quality_gate` stays and is the full gate; the handoff check warns in observe and refuses in enforce; globs are matched by the kit, no new dependency; the record is a new `gates` field, capped at 10, not an evidence kind.
- This repository's `sdlc.config.yaml` is not changed in this task: `kit_ref` v0.5.1 would reject a `quality` key.

## Files

- Spec: `docs/superpowers/specs/2026-12-06-scoped-quality-gate-design.md`.
- To change (proposed): `src/config/schema.ts`, `src/core/types.ts`, `src/core/stateMachine.ts`, `src/core/stateComment.ts`, `src/tracker/types.ts` and `src/github/githubTracker.ts` (`PrInfo.headSha`), `src/commands/review.ts`, new `src/core/gate.ts` and `src/commands/gate.ts`, `src/cli.ts`, `src/render/instructions.ts`, `templates/instructions/block.md`, the three skill templates, `docs/guide/`, `INSTALL.md`, `CHANGELOG.md`, tests and goldens.

## Done

- Task #38 (feature), worktree `.worktrees/38-scoped-quality-gate-run-only-the-tests-a`, brainstorming started.
- Recon: `quality_gate` is only rendered text; evidence kinds are `backup` and `dry_run`; `PrInfo` has no head commit; CI runs the whole suite on every PR.
- Design written.

- Builder check by `sdlc-architect`: three questions, all settled in the design as my calls (the handoff check only with a `quality` block; `gate run` is not queued offline; every handoff is checked where it applies), and one correction (no git runner in `CommandContext`; it must be rooted at the current checkout).
- Design published for approval (brainstorming, revision 1).

- Owner approved the design (2026-12-06). Planning started.
- Plan written: `docs/superpowers/plans/2026-12-06-scoped-quality-gate.md`, six tasks (glob and config; selection; state record; `gate plan|run`; handoff check; instructions and docs). It adds `gate plan --files` to the spec (Decision 10) and requires `gate run` to test the checkout's own HEAD (Decision 2).
- Plan published for approval (planning, revision 1).

- Owner approved the plan (2026-12-06). Implementation by subagents, one task at a time, each reviewed:
  - Task 1 `c1f9f96`, `6ecaa86`: the `quality` block and the glob matcher.
  - Task 2 `be80c6e`..`a14c390`: `planGate` (skipped, full, scoped).
  - Task 3 `eaecd4d`: the gate record in the task state.
  - Task 4 `0f271cb`..`267eb74`: `sdlc gate plan|run`. A security review of this task led to: `./` for names that start with `-`, no `{changed}` inside quotes, untracked files refused, the checkout re-checked after the run.
  - Task 5 `a74ff12`: the handoff check and `PrInfo.headSha`.
  - Task 6 `f873df4`: instructions, skills, guides, changelog, goldens for a config with `quality`.
- Final review of the branch (`sdlc-final-reviewer`): no Critical, 7 Important, 8 Minor, all fixed in one wave `a1e0452`..`85c8d9a`. Main change: any `quality` block needs a non-empty `quality_gate`.
- Design and plan updated with every decision made while building (`1870583` and the commit after the fix wave).

- PR #39 opened and handed over (2026-12-06). CI green. The automated review on the PR found that `{changed}` in a here-document body was accepted; fixed in `b8e4af2`, `259da2e`.

## Decisions made while building (mine, for the owner to check)

They are listed with their cost in the pull request and in the plan's last section. The ones that change behaviour the approved design described: `gate run` refuses untracked files that are not ignored; a run whose checks change the checkout fails; a `quality` block needs a `quality_gate`; `{changed}` must not be quoted in the config; the docs warn against `-- {changed}`.

## Left open

- The glob matcher is polynomial on very long paths with patterns of three or more `**`. Not a blocker now (patterns are the owner's); a segment-wise matcher must land before CI runs the gate on contributors' branches (step 3 of #37).
- This repository's own `quality` scopes come with the `kit_ref` bump after the release.

## Next

- Wait: only the owner merges PR #39. Answer review findings with new commits on the branch. After the merge the task waits as Awaiting deployment for an npm release.

## Noted in passing

- `sdlc approve 37 accept` printed `setIssueOpen failed … HTTP 422` though #37 ended closed and `sdlc reconcile` found nothing to do. Not investigated; a candidate bugfix task.
