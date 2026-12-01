# Work index: #35 Release 0.5.2

## Goal

Publish 0.5.2 to npm with the `worktree finish` fix of #33.

## Decisions

- Approved by the owner (2026-12-01): patch release cut like 0.5.1; `kit_ref: v0.5.1` and `upgrade` for the managed files. Design: `docs/superpowers/specs/2026-12-01-release-0-5-2-design.md`.
- The tag `v0.5.2` is pushed only after the owner's explicit confirmation, after the merge.

## Done

- Task #35 (feature), worktree from `e4fba5c`.
- Design published on the issue and approved by the owner.
- Planning started; `sdlc-architect` drafted the plan: `docs/superpowers/plans/2026-12-01-release-0-5-2.md`.
- Plan published for approval.
- Owner approved the plan; implementation with `superpowers:subagent-driven-development`. Ledger: `.superpowers/sdd/2026-12-01-release-0-5-2/progress.md` (ignored by git).
- Task 1 done and reviewed (`e02b145`): version 0.5.2, changelog, `kit_ref: v0.5.1`, `upgrade`.
- Whole-branch review by `sdlc-final-reviewer`: no critical finding; the release conditions hold. Its one important finding was this index, now updated.

- Verification passed at `3030de2`: typecheck, 4559 tests, build and the release checks.
- PR #36 opened (`Related to #35`, `Scope: final`, `Targets: npm`) and handed over for review.

## Next

1. The owner reviews and merges PR #36. Review findings get new commits on this branch.
2. After the merge: `sdlc reconcile --issue 35`.
3. Only on the owner's explicit confirmation: `git tag v0.5.2 <merge sha>`, push the tag, watch the `release` workflow, check npm and the GitHub release. The changelog says 2026-12-01: on a later day, tell the owner first.
4. After publishing: `sdlc reconcile` (#33 and #35 Done), then `sdlc worktree finish 35` from the main checkout.

## Refs

- Issue: https://github.com/SobSoft-s-r-o/agentic-sdlc-kit/issues/35
- Previous release: #30, `docs/superpowers/plans/2026-11-29-release-0-5-1.md`
- PR: https://github.com/SobSoft-s-r-o/agentic-sdlc-kit/pull/36
