# Work index: Learning Loop program (group #61)

Read this first after a compaction or in a new session. The index of phase 1 is `59-index.md`.

## Goal
The owner extended #59 on 2026-12-14 into a program, then rejected the plan of revision 2 as too large and asked for revision 3: a first usable version that improves everyday agentic development, in one to two working days and about 5 million further subagent tokens (never past 10 million without the owner's explicit word). All three goals stay in their smallest working cut: learning between tasks, one kind of workflow experiment, and a tested change proposal for one skill or agent. **No release, npm publish, tag, merge of a release PR or deploy before the owner's final approval.**

## Standing rules of the program (from the owner's briefs)
- The main session orchestrates. Model routing is adaptive: Haiku for lookups and mechanical edits; Sonnet for implementation, tests, docs and step reviews; Opus for critical architecture, hard problems, security decisions and final independent reviews. No other AI CLI.
- No further subagent run where existing analysis already answers the question.
- Before each larger stage the owner gets: runs, tokens, time, the running total, the expected benefit. Stop and ask when the forecast passes 7 million; dispatch nothing that could pass 9 million.
- As few tasks, pull requests and approvals as the SDLC rules allow; never around the `touch` limit or an approval.
- A reviewer never reviews code it wrote; one consolidated final review instead of eight audits.
- Changes of scope or architecture go to the owner for approval under the SDLC.
- Control mechanisms (gates, approvals, permissions, hooks, merge rules) change only with a separate review and the owner's merge.
- Details of the private reference project never enter this public repository, its issues or its pull requests.
- The owner's briefs, word for word, are kept outside the repository (the owner has the path).

## Documents
- `docs/superpowers/specs/2026-12-14-learning-loop-design.md`: design, revision 1 (approved 2026-12-14).
- `docs/superpowers/specs/2026-12-14-learning-loop-program.md`: program plan, design revision 3 (this is what waits for approval). Revision 2 is in the file's history at commit `c16c84c`; it was not approved and is the detail behind the roadmap.
- `docs/superpowers/plans/2026-12-14-learning-loop-phase-1.md`: plan of phase 1, revision 1 (approved; replaced by a smaller plan of #59 once revision 3 is approved).

## Tasks
| Task | Issue | State |
|---|---|---|
| Group "Learning Loop" | #61 | open |
| Records and metrics | #59 | Implementation; Task 1 done and re-reviewed; waits for the approval of revision 3 |
| Guard fixes G0 to G3 | #62 | Backlog; becomes a bug fix and leaves the group after approval |
| Reflection, lesson library, serving | #63 | Backlog |
| Wiring: templates, skills, configuration, docs | #64 | Backlog; last, after the pilot |
| Gate audit, scan, one experiment | #67 | Backlog |
| Pilot before the wiring | #68 | Backlog |
| Roadmap: workflow experiments, continuous improvement | #65, #66 | Backlog; leave the group after approval |

## Decisions so far
- 2026-12-14: #59's plan (revision 1) approved by the owner; implementation started.
- 2026-12-14: `origin/main` (flow, groups, agent merge, batched releases: #56, #57) merged into `task/59-…` (`b97f578`).
- 2026-12-14: group #61 created; #59 added; #62 to #68 filed in Backlog.
- 2026-12-14: three independent Opus critiques of the design and a verification of the owner's seven code-review findings. All seven hold (three in part). Findings 1, 3, 4, 5 are fixed in Task 1 with regression tests. Finding 2 needs a merge-gate change (guard task G1). Findings 6 and 7 change the plan of the transport and of the metrics.
- 2026-12-14: the owner did not approve revision 2 (weeks of work and 150 to 250 million tokens for an unproven benefit) and asked for revision 3. Revision 3 written by the main session with no further subagent: five pull requests and one analysis on existing issues, about 55 runs and 5.0 to 6.4 million subagent tokens, records in a local file per clone, lessons active only from the default branch through the owner's merge, one review-replay experiment, the pilot before the wiring.
- 2026-12-14: independent check of the program plan by an Opus architect: 4 blockers, 20 major findings, all folded into the plan (phase 2 guards on only with the block and three always-on fixes moved out of the group as guard tasks G1 to G3; smaller tasks; the wiring member last; which kit runs what; experiments as tasks of an existing type; a weakened variant must lose by the adoption margin).
- 2026-12-14: program plan (design revision 2) written; four principles: gates read only the state; active things come only from the default branch through the owner's merge; the kit conducts every experiment; every number says how it was obtained.

## Done
- Phase 1, Task 1 (ledger record shapes): commits `687587e`, `2233f6d`, `7be89a5`; task review, one fix round, independent re-review on Opus: approved. Full suite 7181 tests passed, typecheck and build clean (developer's run after the last commit).

## Next
1. Revision 3 of the program plan is published on #59 (`brainstorming`) and waits for the owner's approval. Nothing else starts before it.
2. After approval: `sdlc task set-type 62 bugfix`, `sdlc group remove 61 62`, `sdlc group remove 61 65`, `sdlc group remove 61 66`; then one approval round: diagnosis of #62, designs of #63, #67 and #64, plan of #59 with a Ready block.
3. Then the plans of #62, #63, #67 and #64 in one round; implementation in the order #62 and #59, #63, #67, pilot #68, #64.
4. Until the release, this repository merges with kit 0.6.0: run `sdlc merge` only after the last final review of the head commit; on a later `changes`, `gh pr merge --disable-auto <n>` and review the new head.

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
| 2026-12-14 | Revision 3 of the program plan | main session, no subagent | 0 | 0 |

Running total of subagent tokens reported by the harness: 1,378,284 before revision 3. The budget of revision 3 counts from zero after its approval.

## Growth log
- Managed instruction block (`CLAUDE.md` of this repository): 17,799 bytes on 2026-12-14; template block 16,933 bytes. Program budget: plus 600 characters for all phases.
