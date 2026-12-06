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

## Next

- Wait for the owner's approval of the plan.
- Then `npm ci` in the worktree and carry out the plan task by task (`subagent-driven-development`): `sdlc-developer` per task, `sdlc-reviewer` after each, `sdlc-final-reviewer` on the branch.
- After approval: plan (`writing-plans`), published for approval.

## Noted in passing

- `sdlc approve 37 accept` printed `setIssueOpen failed … HTTP 422` though #37 ended closed and `sdlc reconcile` found nothing to do. Not investigated; a candidate bugfix task.
