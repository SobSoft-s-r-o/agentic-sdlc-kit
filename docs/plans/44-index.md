# #44 work index: feature groups and batched releases

**Goal:** steps 2c and 4 of #37: feature groups (parent issue + sub-issues) and batched releases (release plan, release candidate PR, automatic tag after the owner's merge, `deployment-manager` role).

**Spec:** `docs/superpowers/specs/2026-12-09-feature-groups-and-batched-releases-design.md` (approved 2026-12-09).
**Plan:** `docs/superpowers/plans/2026-12-09-feature-groups-and-batched-releases.md` (waiting for approval).
**Branch:** `task/44-feature-groups-and-batched-releases`.

## Owner decisions
1. 2c and step 4 in one task.
2. A: unfinished groups stay inert on `main`; `release plan` checks it.
3. 1: tag created automatically after the release PR merges.
4. I: logic in `sdlc` commands; `deployment-manager` role runs them.
5. a: groups need a `flow` block (the owner adds `flow` to `sdlc.config.yaml` after a release that brings it).

## Done
- Design: `cab6857`, flow decision commit after it; published, approved.
- Plan written (12 tasks, two PRs).

## Next
- Owner approves the plan.
- Wait for PR #43 (#42) to merge, then merge `main` into this branch and start Task 1 (subagent-driven).
