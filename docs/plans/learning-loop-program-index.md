# Work index: Learning Loop program (group #61)

Read this first after a compaction or in a new session. The index of phase 1 is `59-index.md`.

## Goal
The owner extended #59 on 2026-12-14: build the whole Learning Loop (seven phases), pilot it, audit it independently and prepare one common release. Three results must be shown: learning between tasks, workflow experiments, automatic optimization of skills and agents. **No release, npm publish, tag, merge of a release PR or deploy before the owner's final approval.**

## Standing rules of the program (from the owner's brief)
- The main session orchestrates; demanding work goes to native subagents on Opus. No other AI CLI.
- A reviewer never reviews code it wrote.
- Changes of scope or architecture go to the owner for approval under the SDLC.
- Control mechanisms (gates, approvals, permissions, hooks, merge rules) change only with a separate review and the owner's merge.
- Details of the private reference project never enter this public repository, its issues or its pull requests.
- The owner's brief, word for word, is kept outside the repository (the owner has the path).

## Documents
- `docs/superpowers/specs/2026-12-14-learning-loop-design.md`: design, revision 1 (approved 2026-12-14).
- `docs/superpowers/specs/2026-12-14-learning-loop-program.md`: program plan, design revision 2 (this is what waits for approval).
- `docs/superpowers/plans/2026-12-14-learning-loop-phase-1.md`: plan of phase 1, revision 1 (approved; to be revised after the program plan is approved).

## Tasks
| Task | Issue | State |
|---|---|---|
| Group "Learning Loop" | #61 | open |
| Phase 1, member 1a: record and measure | #59 | Implementation; Task 1 of 14 done; waits for the program plan's approval |
| Phase 2: deterministic guards | #62 | Backlog |
| Phase 3: lessons and reflection | #63 | Backlog |
| Phase 4: context for agents | #64 | Backlog |
| Phase 5: workflow experiments | #65 | Backlog |
| Phase 6: continuous improvement | #66 | Backlog |
| Phase 7: automatic optimization | #67 | Backlog |
| Pilot | #68 | Backlog |
| G0 to G3, 1b to 1f, 2b, 3b, 3c, 4b, L1, 5b to 5d, 7b, pilot part B, experiment tasks, final audit, W | not filed | filed after the program plan is approved; the cut is section 7 of the program plan |

## Decisions so far
- 2026-12-14: #59's plan (revision 1) approved by the owner; implementation started.
- 2026-12-14: `origin/main` (flow, groups, agent merge, batched releases: #56, #57) merged into `task/59-…` (`b97f578`).
- 2026-12-14: group #61 created; #59 added; #62 to #68 filed in Backlog.
- 2026-12-14: three independent Opus critiques of the design and a verification of the owner's seven code-review findings. All seven hold (three in part). Findings 1, 3, 4, 5 are fixed in Task 1 with regression tests. Finding 2 needs a merge-gate change (guard task G1). Findings 6 and 7 change the plan of the transport and of the metrics.
- 2026-12-14: independent check of the program plan by an Opus architect: 4 blockers, 20 major findings, all folded into the plan (phase 2 guards on only with the block and three always-on fixes moved out of the group as guard tasks G1 to G3; smaller tasks; the wiring member last; which kit runs what; experiments as tasks of an existing type; a weakened variant must lose by the adoption margin).
- 2026-12-14: program plan (design revision 2) written; four principles: gates read only the state; active things come only from the default branch through the owner's merge; the kit conducts every experiment; every number says how it was obtained.

## Done
- Phase 1, Task 1 (ledger record shapes): commits `687587e`, `2233f6d`, `7be89a5`; task review, one fix round, independent re-review on Opus: approved. Full suite 7181 tests passed, typecheck and build clean (developer's run after the last commit).

## Next
1. The program plan is published on #59 (`brainstorming`, revision 2) and waits for the owner's approval. Nothing else starts before it.
2. After approval: file the remaining tasks (section 7 of the program plan), start wave 0 (G0 first, then G1 to G3), and revise the plan of phase 1 with a Ready block per member (1a to 1f).
3. Until the release, this repository merges with kit 0.6.0: run `sdlc merge` only after the last final review of the head commit; on a later `changes`, `gh pr merge --disable-auto <n>` and review the new head.

## Cost log (reported by the harness; "not recorded" where it printed nothing)
| Date | Dispatch | Agent, model | Tokens | Seconds |
|---|---|---|---|---|
| 2026-12-14 | Task 1 developer | sdlc-developer, Sonnet | not recorded here | not recorded here |
| 2026-12-14 | Task 1 review | sdlc-reviewer, Sonnet | not recorded here | not recorded here |
| 2026-12-14 | Verification of seven findings | sdlc-diagnostician, Opus | 195,530 | 358 |
| 2026-12-14 | Critique 1, learning and memory | general-purpose, Opus | 187,007 | 381 |
| 2026-12-14 | Critique 2, experiments and optimization | general-purpose, Opus | 210,511 | 463 |
| 2026-12-14 | Critique 3, security and integration | general-purpose, Opus | 234,712 | 534 |
| 2026-12-14 | Task 1 fix round 1 | sdlc-developer, Opus | 175,963 | 493 |
| 2026-12-14 | Task 1 re-review | sdlc-reviewer, Opus | 130,059 | 153 |
| 2026-12-14 | Check of the program plan | sdlc-architect, Opus | 244,502 | 488 |

## Growth log
- Managed instruction block (`CLAUDE.md` of this repository): 17,799 bytes on 2026-12-14; template block 16,933 bytes. Program budget: plus 600 characters for all phases.
