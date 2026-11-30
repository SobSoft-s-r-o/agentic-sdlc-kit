# Work index: #33 Status suggests worktree finish for a cancelled task, which it refuses

## Goal

The orphan worktree hint of `sdlc status` and `sdlc doctor` and the behaviour of `sdlc worktree finish` agree. No fix before the owner approves the diagnosis.

## Decisions

- None yet.

## Files

- To look at: `src/commands/status.ts`, `src/install/doctor/local.ts`, `src/git/worktrees.ts`, `src/engine/status.ts`, `src/commands/worktree.ts`.

## Done

- Task #33 (bugfix), worktree, debugging started.

## Next

1. Diagnosis by `sdlc-diagnostician`.
2. Publish the debugging result with `--needs-approval` and wait for the owner.

## Refs

- Issue: https://github.com/SobSoft-s-r-o/agentic-sdlc-kit/issues/33
- Found while cancelling #32.
