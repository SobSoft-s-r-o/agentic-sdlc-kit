# #44 work index: feature groups and batched releases

**Goal:** steps 2c and 4 of #37: feature groups (parent issue + sub-issues) and batched releases (release plan, release candidate PR, automatic tag after the owner's merge, `deployment-manager` role).

**Spec:** `docs/superpowers/specs/2026-12-09-feature-groups-and-batched-releases-design.md` (approved 2026-12-09).
**Plan:** `docs/superpowers/plans/2026-12-09-feature-groups-and-batched-releases.md` (approved 2026-12-10).
**Branch:** `task/44-feature-groups-and-batched-releases`.

## Owner decisions
1. 2c and step 4 in one task.
2. A: unfinished groups stay inert on `main`; `release plan` checks it.
3. 1: tag created automatically after the release PR merges.
4. I: logic in `sdlc` commands; `deployment-manager` role runs them.
5. a: groups need a `flow` block (the owner adds `flow` to `sdlc.config.yaml` after a release that brings it).

## Done
- Design: `cab6857`, flow decision commit after it; published, approved.
- Plan: `49b9b1e`, 12 tasks in two PRs; approved.
- `main` (with #42) merged in: `d9f2b02`.
- Part 1 (Tasks 1-5, groups): `d4f7ffe`, `1b25b37`, `33d9ef0`, `6d05ef5`, `6a4470c`, `5ee1020`; whole-branch review fix wave `f97863a`, `3d5c126`, `82d1cb9`, `0197296`; re-review clean.
- Gate on `0197296`: typecheck OK, 5694 tests passed, build OK.
- PR #47 (part 1, `Scope: partial`) opened. No `review handoff` yet: a handoff moves the task to the review phase, and implementation cannot go back; the hand-off comes with the final PR. Reconcile records the partial merge from the PR body.

## Decisions during implementation
- Cancelled members do not count (inert check, group progress); an all-cancelled group stays in progress.
- Cross-repository sub-issues and parents are ignored; a short sub-issue list (vs `sub_issues_summary.total`) is refused.
- Full list of rulings: the SDD ledger (`.superpowers/sdd/...`, git-ignored).

## Next
- Part 2 (Tasks 6-12, releases) while the owner reviews PR #47.
- Then whole-branch review of part 2, verification, PR 2 (`Scope: final`), `sdlc review handoff 44` for both PRs.
