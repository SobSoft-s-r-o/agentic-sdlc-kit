# #42 Definition of Ready — work index

Goal: the plan of a task with a commitment point carries a machine-readable Ready block; `sdlc stage publish` checks it and stores it; a pull requires it. Step 2b of #37.

Worktree: `.worktrees/42-definition-of-ready-a-plan-is-checked`, branch `task/42-definition-of-ready-a-plan-is-checked`, from `b83e000`.

## Decisions (owner, 2026-12-08)
- The check stops at publish of the plan, not at the owner's approval (A).
- The data travels as a fenced `sdlc-ready` block inside the plan summary (approach 1).

## My calls (in the design, owner may correct)
- Only with `flow`; only types with a commitment point; refuses in observe mode too.
- Size `L` refused; `flow.ready.max_touch` default 20.
- Targets from config; empty only when the type does not require targets.

## Files
- Design: `docs/superpowers/specs/2026-12-08-definition-of-ready-design.md`

## Builder check calls (mine)
- readyQueue skips Ready tasks without a block; status shows "plan not checked".
- Pull without a block refused: behaviour change against #40 (unreleased).
- set-type on an unpulled task drops the block; reopen drops it.
- Top-level CommonMark fences only; strict value rules; caps 30×500 acceptance, 300 per touch entry.
- `status --json` gains optional `size`, `risk`. Plain Error at publish.

## Rulings during implementation (mine)
- The `stagePublish` wiring moved from Task 3 to Task 2, so Task 2 ends green.
- `flow.ready.max_touch` has a maximum of 50, to keep the state comment under GitHub's limit.
- A bare pull with only unchecked Ready tasks prints its own message, and `task pull --json` gains `uncheckedReady`.
- `carriesReady`, `lacksReadyBlock` and `noReadyBlockHint` live in `src/core/stateMachine.ts`. Every hint that would say "pull" says "publish the plan again" when the block is missing.
- From the security review, these go to step 3: a plan republished after the pull replaces the record; risk is self-declared; the record is not re-validated on read; `compileGlob` backtracking (many `**`, and any run of `*` in a segment); the case of touch paths. Step 3 must accept a record only when the plan's approval is newer than its publish, and must compute risk itself.
- An offline publish is queued before the check, so the agent learns of a bad block only at `sdlc sync`. Left as it is.

## Files touched
- Code:
  - `src/core/ready.ts` (new), `src/core/types.ts`, `src/core/stateMachine.ts`, `src/core/flow.ts`, `src/core/edits.ts`, `src/core/summary.ts`
  - `src/config/schema.ts`
  - `src/commands/stage.ts`, `src/commands/task.ts`, `src/commands/status.ts`, `src/commands/context.ts`, `src/commands/approve.ts`, `src/commands/hook.ts`
  - `src/engine/status.ts`, `src/hooks/session.ts`
- Docs:
  - `templates/instructions/block.md`, `templates/skills/sdlc-task-tracking/SKILL.md`
  - `docs/guide/*` (task-lifecycle, configuration, cli-reference, control-and-safety, board), `README.md`, `CHANGELOG.md`
- Tests: under `tests/**`, plus the `flow` goldens.

## Done
- Brainstorming questions settled; design written; builder check folded in.
- Design approved by the owner (2026-12-08). Planning started.
- Plan written: `docs/superpowers/plans/2026-12-08-definition-of-ready.md` (5 tasks). The owner approved it on 2026-12-08.
- Task 1, the parser and `max_touch`: `3601451`, `7f8848b`.
- Task 2, the state machine and the publish check: `ec5cbbb`.
- Task 3, the pull queue and set-type: `34cdba5`, `ae5cdfa`.
- Task 4, status and the pull hints: `644051b`, `dc95c04`.
- Task 5, docs: `8fd9f56`, `3763097`. The spec and plan corrections are in `55898f8` and `eecacd8`.
- Every task was reviewed and approved. The whole-branch review and the security review ran; their fix wave is on top of `3763097`.
- Fix wave: `b1fd817`, `e386034`, `3ed0487`, `7adef96`, `357a8b8`, `51aa996`. Its re-review found the kit section could be swallowed by an unclosed `<!--`. Fixed in `c72aa72`: the section now comes first, and a plan with `<!--` or a forged heading is refused. I verified it myself.
- Gate on `c72aa72`: typecheck ok; 82 files and 5454 tests passed; build ok. Only the `flow` goldens changed.

## Next
- Re-review the fix wave, then run the quality gate. After that, open the PR (`Related to #42`, `Scope: final`, `Targets: npm`), hand it over with `sdlc review handoff 42 --pr <n>`, and wait for the owner.
