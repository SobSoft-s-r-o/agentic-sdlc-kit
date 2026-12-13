# #50 Flow numbers: work index

Goal: step 5 of #37. `sdlc status --flow` reports lead time, cycle time, wait for deploy, throughput and blocked work.

## Decisions
- 2026-12-13, owner: record new times in the state and read the issue's created and closed times from GitHub for older tasks.
- 2026-12-13, owner: approved the short design in conversation.
- My calls are in the spec under "Calls I made".

## Files
- Spec: docs/superpowers/specs/2026-12-13-flow-numbers-design.md
- Plan: docs/superpowers/plans/2026-12-13-flow-numbers.md (6 tasks)

## Done
- Design written; builder check answered in the spec.
- Design approved by the owner on 2026-12-13 ("schvaľujem #50").
- Plan written.

- Plan approved by the owner on 2026-12-13 ("schvaľujem #50").
- Tasks 1-6 implemented with subagent-driven-development, each reviewed:
  - b302b9e state fields `doneAt`, `blocked`, `blockedMs`;
  - 2d590ac + a2eae92 `recordFlow` in the state machine and in `task set-type`;
  - c0c262e issue `createdAt`/`closedAt` in the task scan;
  - 015541c `computeFlow`;
  - 1503b68 `sdlc status --flow`;
  - 215985b docs and CHANGELOG.
- Final whole-branch review: ready, small fixes only.
- Final fix wave 3d1a08c (done time after now clamps to now; unknownDone only for completed tasks) and 769dd4f (docs), re-review clean.
- Gate at 769dd4f: typecheck clean, 111 files and 6856 tests pass, build clean.

## Files touched
src/core/{types,stateComment,stateMachine,flowNumbers}.ts, src/commands/{status,task}.ts, src/engine/status.ts, src/tracker/types.ts, src/github/githubTracker.ts, tests/support/{fakeTracker,recordCalls}.ts, docs/guide/{board,cli-reference}.md, README.md, CHANGELOG.md.

## Next
- PR (`Scope: final`, `Targets: npm`), verification, review handoff. The owner merges, then releases to npm.
