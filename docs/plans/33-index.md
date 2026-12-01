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
- Rulings made during implementation; they amend decision 3 of the plan:
  - A task reads as accepted only with an owner decision on record, no merge on record and no final merge recorded. After a reopen the note says `was accepted with no final PR merged since the reopen`.
  - The squash or rebase hint appears only when this run fetched `origin/<default>`; otherwise the note says it was not fetched and may be out of date.
  - The docs state the refusal by status (neither Awaiting deployment nor Done) and say a branch is kept when `git branch -d` refuses it.
- Left as it is, for the owner to know: a reopened task that ships by deploy, whose merge from before the reopen was never recorded and is recorded afterwards, becomes Awaiting deployment and `finish` accepts it. It needs a cancel with an unrecorded merge, then a reopen.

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

- Owner approved the plan; implementation with `superpowers:subagent-driven-development`. Ledger: `.superpowers/sdd/2026-11-30-worktree-finish-unmerged-tasks/progress.md` (ignored by git).
- Task 1 done and reviewed (`7e49c1b`).
- Task 2 done and reviewed after one fix round (`bad6d6d`, `468a4d8`, `b012b0a`).
- Task 3 done and reviewed after one fix round (`91b1179`, `3b04660`, `8ccb575`). Docs state the rule by status (Awaiting deployment or Done pass).
- Whole-branch review by `sdlc-final-reviewer`: no critical or important findings. Four small text findings fixed and re-reviewed (`01efb20`).
- Verification passed at `d0b95a9`: typecheck, 4559 tests and build; 22 worktree tests fail with the old source.
- PR #34 opened (`Related to #33`, `Scope: final`, `Targets: npm`) and handed over for review.

## Next

1. The owner reviews and merges PR #34. Review findings get new commits on this branch.
2. After the merge: `sdlc reconcile --issue 33`. The task then awaits the `npm` release, which needs the owner's explicit confirmation.
3. From the main checkout: `sdlc worktree finish 33`.

## Refs

- Issue: https://github.com/SobSoft-s-r-o/agentic-sdlc-kit/issues/33
- Found while cancelling #32.
- PR: https://github.com/SobSoft-s-r-o/agentic-sdlc-kit/pull/34
