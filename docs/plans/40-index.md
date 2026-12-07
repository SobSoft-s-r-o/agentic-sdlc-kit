# Work index: #40 Backlog, Ready and pull: one commitment point with WIP limits

## Goal

Make Kanban's commitment point real. A task can be filed to a backlog without starting work; an approved plan moves it to Ready; an agent pulls a ready task, and the pull is refused above a WIP limit. Step 2a of the accepted analysis #37.

## Context

- #37 (analysis, accepted 2026-12-06) is the parent. Step 1 (scoped quality gate, #38) is merged and awaits an npm release.
- Owner, 2026-12-07: step 2 is split into three tasks. 2a is this one. 2b is the Definition of Ready (checked when the plan is approved). 2c is the feature group, best done with step 4 (release as Milestone plus release PR).
- Owner decisions from #37 that bind later steps: task PRs are merged by the agent behind recorded gates; a release is a Milestone plus a release PR.

## What the code does today

- `Status` has `ready`, with the board label `Ready`, but nothing ever sets it. There is no `backlog`.
- `newTask` starts every task `in_progress`, phase `intake`, waiting on the agent.
- `stage_approved` puts a task back to `in_progress`, waiting on the agent, for any phase; the agent starts the next phase itself.
- The `agent` field exists on the state and the board; `phase_started` and `checkpoint` set it.
- There is no order among tasks besides the issue number, and no limit on how many are in progress.

## Decisions

- None yet. Open for the owner: when a task becomes Ready for types without a planning phase; how `task pull` picks the next task; what the WIP limit counts; what happens to a board provisioned before `Backlog` existed.
- Mine, to carry into the design: the feature is opt-in through a new config block, so a config without it behaves exactly as before (the #38 pattern). This repository's `sdlc.config.yaml` is not changed in this task: `kit_ref` v0.5.1 would reject a new key.

## Files

- Spec: not written yet (`docs/superpowers/specs/2026-12-07-backlog-ready-pull-design.md`).

## Done

- Task #40 (feature), worktree `.worktrees/40-backlog-ready-and-pull-one-commitment`, brainstorming started.
- Recon of the core read by me: `src/core/types.ts`, `projection.ts`, `stateMachine.ts`, `edits.ts`, `src/commands/task.ts`, `src/engine/status.ts`, `src/config/schema.ts`.

## Next

- Recon of the board provisioning, the approval paths, the hooks, reconcile and worktrees (scout, running).
- Put the approaches and the open questions to the owner.
- Then: design doc, builder check, publish with `--needs-approval`.
