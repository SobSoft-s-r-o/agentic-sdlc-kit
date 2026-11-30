# Work index: #33 Status suggests worktree finish for a cancelled task, which it refuses

## Goal

The orphan worktree hint of `sdlc status` and `sdlc doctor` and the behaviour of `sdlc worktree finish` agree. No fix before the owner approves the diagnosis.

## Diagnosis

The issue as filed is wrong: `worktree finish 32 --dry-run` (kit 0.5.0) passes. `merged()` (`src/commands/worktree.ts:167`) is true for every task that is `done` or awaiting deployment.

Real defects:

1. Docs say `finish` refuses without a merged PR; the code lets a cancelled or accepted task finish.
2. A kept branch with never-merged commits gets the note "(squash merge?)" (`src/commands/worktree.ts:327`).
3. `reopened` keeps `prs[].mergeSha` (`src/core/stateMachine.ts`), so `finish` passes for a live task.

Tests that pin today's behaviour: `tests/commands/worktree.test.ts` around lines 569-605.

## Decisions

- Approved by the owner: fix 2 and 3, align the docs, leave the `status` and `doctor` hint as it is.

## Files

- To change (proposed): `src/commands/worktree.ts`, `tests/commands/worktree.test.ts`, `templates/instructions/block.md` and goldens, delivery skill template, `INSTALL.md`, `docs/guide/`.

## Done

- Task #33 (bugfix), worktree, debugging.
- Diagnosis by `sdlc-diagnostician`; key lines checked.
- Debugging result published for approval.

- Owner approved the diagnosis (2026-11-30); issue title and body corrected.
- Planning started.

- Plan by `sdlc-architect`: `docs/superpowers/plans/2026-11-30-worktree-finish-unmerged-tasks.md`. Amended before publishing: after a reopen `finalMergedAt` must be later than `reopenedAt` (one more test).
- Plan published for approval.

## Next

1. Wait for the owner's approval of the plan.
2. `npm ci`, then implementation with `superpowers:subagent-driven-development` (three tasks).

## Refs

- Issue: https://github.com/SobSoft-s-r-o/agentic-sdlc-kit/issues/33
- Found while cancelling #32.
