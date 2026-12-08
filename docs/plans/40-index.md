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

- Owner, 2026-12-07: without an issue, `task pull` takes the Ready task whose plan was approved first; a named issue overrides. No priority field.
- Shown to the owner on 2026-12-07 as my proposals, not objected to: opt-in through a config block (`flow`); Ready only by the approval of the plan, types without `planning` work as today; the pull is a hard gate in the state machine; the agent that got the approval pulls at once and stops when refused; the In progress limit counts only work past planning; a full In review or Awaiting deployment column also stops pulls; a check after the write puts the later of two racing pulls back.
- Mine, in the design, for the owner to check: the label `sdlc:backlog` so that the prompt hook's scan does not grow with the backlog; `reconcile` treats Backlog tasks like any open task; a task whose final PR merged holds no In progress slot; `task set-type` on a Ready task gives In progress; a phase cannot be restarted on a Ready task; `Backlog` is a wanted board option only with `flow`, and is mapped whenever the board has it; no override for a full column and no command to give a pulled task back.
- This repository's `sdlc.config.yaml` is not changed in this task: `kit_ref` v0.5.1 would reject a new key.

## Files

- Spec: `docs/superpowers/specs/2026-12-07-backlog-ready-pull-design.md`.
- Plan: `docs/superpowers/plans/2026-12-07-backlog-ready-pull.md`.

## Done

- Task #40 (feature), worktree `.worktrees/40-backlog-ready-and-pull-one-commitment`, brainstorming started.
- Recon of the core read by me: `src/core/types.ts`, `projection.ts`, `stateMachine.ts`, `edits.ts`, `src/commands/task.ts`, `src/engine/status.ts`, `src/config/schema.ts`.

- Recon by a scout (2026-12-07), the facts the design must respect:
  - The board's Status options come from `STATUS_LABELS` (`src/github/board.ts:103`). A status added there without a condition breaks `syncFields`, `reconcile` and `doctor` on every existing board until `sdlc board ensure` runs. `Backlog` must be a desired option only when the feature is on. `ensureBoard` only appends options, so the new column lands after Done.
  - Every approval goes through `approvalEvent` and `applyEvent` case `stage_approved` (`sdlc approve`, the prompt hook, `reconcile`). `applyEvent` gets no config. "Plan approval" means `event.phase === 'planning'`; `analysis`, `spike` and `artifact` have no planning phase.
  - Nothing gates work on a task today: `stage start` works from any status, `worktree start` checks nothing, the edit guard reads only the phase and the plan approval. A pull that nothing enforces is only a note.
  - The current task is the branch name (`task/<n>-`); there is no claim or lock across tasks. Two pulls of different issues do not collide on `writeState`, so a limit counted from a scan can be overshot.
  - `scanTasks` is the only bulk read: one comments call per open issue. Every open task also costs about three calls in each `reconcile` run, and the prompt hook scans on every prompt off a task branch under a 6 s deadline. A large backlog makes all of that slower.
  - An older kit crashes on a status it does not know (`findOption` on `undefined`) and refuses an unknown config key: turning the feature on needs the new kit everywhere, including the reconcile workflow.
  - `task pull` must not be queueable (a replayed pull would be wrong). `approve` is queueable and `reconcile` applies old approvals, so a late approval moves a task to Ready without any limit check, which is fine: Ready has no limit.
  - Tests that pin today's shape: the Status option list (`tests/github/board.test.ts:166`), the command coverage of the templates and the README, six golden instruction sets.

- Design written (`636d353`). Builder check by `sdlc-architect`: no statement contradicted by the code; four questions, all settled in the design as my calls (what `reconcile` does for a Backlog task, the `/ran` wait and the limit, `set-type`, a restarted phase on a Ready task), and the scan filters labels in code, not through the search index.
- Design published for approval (brainstorming, revision 1).

- Owner approved the design (2026-12-07). Planning started.
- Plan written: `docs/superpowers/plans/2026-12-07-backlog-ready-pull.md`, six tasks (config, status and board option; state machine and edit guard; `task new --backlog` and the label; `task pull`; status and next-step lines; instructions and docs). Beyond the spec, as Decisions in the plan: any approval that leaves an approved plan makes a task Ready (Decision 3); a pulled task holds a slot also when its type ends at `planning` (Decision 4); a failed second scan leaves the pull standing with a warning (Decision 7).
- Plan published for approval (planning, revision 1).

- Owner approved the plan (2026-12-07). Implementation by subagents, one task at a time, each reviewed; the ledger is `.superpowers/sdd/2026-12-07-backlog-ready-pull/progress.md` (git-ignored).
- Task 1, config, status and board option: `c7f97e5`. Review clean.
- Task 2, state machine and edit guard: `fb02cc6`, fix `0ba45ca`. Ruling during the review: a publish on a Ready task leaves Ready only for `planning` (back to In progress) or when it needs approval (Paused); another phase without approval stays Ready. Spec and plan corrected in `875949b`.
- Task 3, `task new --backlog` and the label `sdlc:backlog`: `ace1661`, `88758df`, `59f935f`, `9f4b9f4`. Review clean.
- Task 4, `src/core/flow.ts` and `sdlc task pull`: `b32442e`, `2bed65e`, fix `3c64e40` (a failed write-back after a lost race now says whether the pull stands).
- Task 5, `sdlc status` and the next-step lines: `d319888`, `b417e82`. Review clean. Ruling: with `flow` set the Ready group is in pull order also without a limit (plan corrected in `ec445b9`).
- Task 6, instructions, skill, guide, README, CHANGELOG, goldens `tests/golden/instructions/flow/`: `1fec616`, `872a389`, `9c147be`, fix `adf3204` (a test that pinned nothing).
- Final review of the whole branch (`sdlc-final-reviewer`) and a security review (`sdlc-security-reviewer`), both on `411e35b..adf3204`. Two Important findings, one of them found by both:
  - A Ready task could leave the status `ready` with its plan approval intact (`stage publish <other phase> --needs-approval`, `task set-type`, a checkpoint), and the edit guard then allowed edits without a pull.
  - A board-sync failure after the pull's own state write skipped the check after the write and hid that the task was pulled.
- Fix wave, re-reviewed clean (a fuzz of 20,000 random command sequences found no way to edits, a later phase or a review handoff without a pull, apart from the type change named below):
  - `1523060`: `awaitsPull` (plan approved, not pulled, before the commitment point) blocks edits and phase starts whatever the status.
  - `727cb51`: `task pull` warns and goes on to the check after a board-sync failure.
  - `da64b99`: a pulled task keeps its slot when its type changes.
  - `1ee1671`: skill and guide wording.
- Design and plan corrected to match the fix wave.
- Quality gate on `ef10a17` green (80 files, 5133 tests); PR #41 opened (`Scope: final`, `Targets: npm`); `sdlc review handoff 40 --pr 41`.
- Owner, 2026-12-08: close the `task set-type` route in this PR. Ruling: a task that was not pulled, moved from a type without a commitment point into one with it, whose kept phase would be after `planning`, goes back to the new type's first phase, In progress, waiting on the agent, with a warning. Commits `6198ba8` (code and tests), `20c6e62` (skill, guide, CHANGELOG), `1f1bef2` (review round: the exemption follows the old type's commitment point, so custom types with another phase order are covered; four more tests; no hardcoded type list). Review (`sdlc-reviewer`): spec met, no Critical or Important.
- PR review on PR #41 (automated reviewer, on `ef10a17`): the write-back after a lost pull race used the second scan's comment as the expected one but wrote the state from before the pull, so a change another writer made between the pull's write and the second scan was erased. Fixed in `598df50`: the task is put back to Ready only while the scanned state is still exactly what the pull wrote; otherwise nothing is written and the command says the task stays pulled, In progress over its limit, tell the owner.

## Open

- Left from the set-type review, with reasons in the ledger: a merged spike or artifact keeps `finalMergedAt` after the reset, so once pulled it holds no slot; feature, spike, feature keeps the old plan approval, so the warning says to publish a plan while the task can be pulled at once (safe: edits and phase starts stay blocked); a type change while In review keeps the open PR, and an owner's merge then moves the task to delivery without a pull.
- Left as they are, with reasons in the ledger: the label `sdlc:backlog` on a started task hides it from the prompt hook until `reconcile` repairs it; the hook's 10-minute "edits allowed" cache outlives a move into Ready. Both are in `docs/guide/control-and-safety.md`.
- Minor, not fixed: the pull warning after a sync failure says `run "sdlc reconcile"` twice; `CHANGELOG.md` says edits are refused "in Backlog or Ready" and does not name the task that awaits the pull; a task that awaits the pull while In progress or Paused gets no pull hint and is not taken by a bare `sdlc task pull` (every refusal it meets names `sdlc task pull <n>`).

## Not verified

- Against a real GitHub board: every test uses the fake tracker or a fake `gh`.
- This repository does not turn `flow` on (`kit_ref` v0.5.1), so #40 itself did not pass through Ready and a pull.

## Next

- Wait for the owner's review and merge of PR #41.
- After the merge: `sdlc worktree finish 40` from the main checkout; the release to npm is the owner's.
