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

## Owner's remarks for the implementation (2026-12-14, after approving revision 3; no plan revision)
1. Experiment: a category match alone never counts as catching a known problem; the concrete defect must match (in the design of #67: same file and lines, confirmed by a blind judge).
2. Test concurrent writes to the local ledger from several worktrees and subagents, an interrupted write and a repeated recording of the same event (in the plan of #59).
3. A changed role keeps the original permissions, security rules and mandatory checks in its text (in the design of #67: a variant may only add lines).
4. After #62 and #59 recompute the real consumption; inside the approved budget, continue under the existing approval rules without a separate question.
5. As little further analysis and documentation as possible; build and verify the practical benefit.

## Calls made while planning (2026-12-14)
- Lessons: an agent never edits `.sdlc/lessons/` with an edit tool (the edit guard protects `.sdlc/` and stays as it is); `sdlc lesson add` writes the checked file. `sdlc lesson for` makes no tracker call.
- Role variants: besides the relaxing phrases, added lines with an exception phrase (`unless`, `except`, `does not apply`, ...) are refused. The lists are a net; the control is the owner's merge of the role file.
- #62: the sentence about a `changes` verdict changes in the instruction block and the delivery skill only; the work index of #62 lives in its plan file, so the touch list stays at 20 entries without broad globs.
- Plans: `task/62-…/docs/superpowers/plans/2026-12-14-guard-fixes.md`, `task/63-…/docs/superpowers/plans/2026-12-14-learning-loop-lessons.md`, `task/67-…/docs/superpowers/plans/2026-12-14-learning-loop-improve.md`.

## Documents
- `docs/superpowers/specs/2026-12-14-learning-loop-design.md`: design, revision 1 (approved 2026-12-14).
- `docs/superpowers/specs/2026-12-14-learning-loop-program.md`: program plan, design revision 3 (this is what waits for approval). Revision 2 is in the file's history at commit `c16c84c`; it was not approved and is the detail behind the roadmap.
- `docs/superpowers/plans/2026-12-14-learning-loop-phase-1.md`: plan of phase 1, revision 1; only its Task 1 was built.
- `docs/superpowers/plans/2026-12-14-learning-loop-records.md`: the plan of #59 under revision 3 (two tasks, with the Ready block).

## Tasks
| Task | Issue | State |
|---|---|---|
| Group "Learning Loop" | #61 | open |
| Records and metrics | #59 | Implementation; Task 1 done and re-reviewed; new plan published, waits for approval |
| Guard fixes G0 to G3 | #62 | bug fix, outside the group; diagnosis approved, plan published, waits for approval |
| Reflection, lesson library, serving | #63 | design approved, plan published, waits for approval |
| Wiring: templates, skills, configuration, docs | #64 | design approved; planned and built last, after the pilot |
| Gate audit, scan, one experiment | #67 | design approved, plan published, waits for approval |
| Pilot before the wiring | #68 | Backlog |
| Roadmap: workflow experiments, continuous improvement | #65, #66 | Backlog, outside the group |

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
1. Round 1 is approved (2026-12-14): design revision 3 on #59 (recorded as unverified, the kit takes no prompt for an earlier phase), diagnosis of #62, designs of #63, #64 and #67.
2. Waiting for the owner, round 2: the plans of #59, #62, #63 and #67 (all published on 2026-12-14). The plan of #59 needs the owner's `/approve` comment on the issue; the others can be approved in the session. #64's plan comes after the pilot.
3. Implementation in the order #62 and #59, #63, #67, pilot #68, #64. #63 needs #59 on `main`; #67 needs #59 and #63.
4. After #62 and #59: recompute the real consumption and report it.
5. Until the release, this repository merges with kit 0.6.0: run `sdlc merge` only after the last final review of the head commit; on a later `changes`, `gh pr merge --disable-auto <n>` and review the new head.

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

## State on 2026-12-14, evening (read this first after a restart)

- Plans of #62, #63 and #67 approved by the owner in the session ("Schvaľujem všetky 3") and recorded from the prompt. #63 and #67 are Ready and not pulled.
- Plan of #59 (revision 2 of the planning comment): still not approved. The task is in implementation and the kit refuses to go back to planning, so the approval can only come from the owner's `/approve` comment on issue #59 (`sdlc approve 59 approve --phase planning --comment-url <url>`). #63 and #67 need #59 on main first.
- #62: pulled, implemented in its worktree, branch `task/62-learning-loop-2-deterministic-guards`. The run's ledger is `.superpowers/sdd/2026-12-14-guard-fixes/progress.md` in that worktree (git-ignored); the work index is the Progress section of its plan. Head 6474d20, gate passed and recorded. Final review and security review (both opus) were dispatched on that head. After them: fix wave if needed, gate, push, PR (`Related to #62`, `Scope: final`, `Targets: npm`), evidence, `sdlc review handoff 62 --pr <n>`: the owner's merge.
- Owner's decisions on #62 in the session: the files `README.md`, `templates/skills/sdlc-execution/SKILL.md`, `docs/guide/task-lifecycle.md`, `tests/commands/merge.test.ts`, `docs/guide/configuration.md` and `docs/threat-model.md` join the pull request although they are outside the plan's touch list (26 entries instead of 20). The PR body must name them.
- Lesson for the next plans: before a touch list is final, run the docs and command tests against the idea (a new always-on command needs `README.md`; a changed rule needs every test and guide that pins it). The plans of #59, #63 and #67 are not affected by the README test, because their commands exist only with `SDLC_EXPERIENCE=1`.
- Cost so far (subagent tokens as the harness reports them): #62 used 6 runs and between 0.93 M and 1.40 M (the resumed developer's numbers may be cumulative; decisions use 1.40 M), before the two opus reviews. The estimate for #62 was 0.8 to 1.0 M. A run costs about 0.2 M, not 0.125 M as estimated, so the program forecast must be redone before #59, #63 and #67 start, and put to the owner (stop-and-ask line: forecast 7 M).
- The account's weekly limit for all models was at 67 % on 2026-12-14 in the evening (resets 2026-12-17).

### Later the same evening

- Final review (opus) and security review (opus) of #62 at 6474d20: G1 sound; G2 and G0 with fixable findings (Unicode case folding of owner-merge paths, more control files on the risk paths, validation of the revoke reason); G3 (control lines of a PR body) did not converge in three review rounds.
- Owner's decision in the session: G3 leaves #62. Its code and docs are reverted on the branch, and backlog task #69 holds it (needs a design of its own: control lines only at the top of the body, and the "links only this task" checks of the approval code).
- #62 now: one final fix wave (brief `final-fix-wave.md`, report `final-fix-wave-report.md` in the run's workspace), then gate, one re-review by both reviewers, push, PR, evidence, `sdlc review handoff 62 --pr <n>`. The PR body names: the files outside the touch list, that acceptance line 4 (G3) moved to #69, the wider risk-path list, and that the owner runs `sdlc upgrade` after the merge.
- Cost of #62 after 8 runs: between 1.38 M and 1.85 M subagent tokens (sum of the reported numbers is the upper one). The wave and the re-reviews add about 0.5 to 0.7 M.
- Before #59, #63 and #67 start: put the new forecast to the owner (about 0.2 M per run; proposal: one consolidated opus review per task instead of a sonnet review per step plus a final one; check docs and command tests before a touch list is final).

## State on 2026-12-14, night (read this first after a restart)

- #62: pull request 70 (`task/62-learning-loop-2-deterministic-guards`, head 829e1a4) is open and handed over to the owner (`sdlc review handoff 62 --pr 70`): In review, waiting on the owner. Gate passed and recorded at the head; review and security evidence recorded for the head (the verdicts are in a comment on the pull request). It is the owner's merge (risk paths, `sdlc.config.yaml`). Push nothing to that branch: a new commit makes the gate record and both evidences stale.
- What the pull request holds: G1 (evidence revoke), G2 (role, instruction and skill files are the owner's merge, with Unicode folding, Windows short names and replaced harness roots), risk and security paths matched also after case folding (`matchingFiles` in `src/core/mergeGates.ts`, allowed by the owner in the session), G0 (38 risk-path entries). G3 is out: backlog task #69.
- Owner's decisions on #62 in the session, all on the issue as block questions: six files outside the touch list; G3 moved to #69; `src/core/mergeGates.ts` for the one matching change (27 touch entries in the end).
- After the owner merges 70: `sdlc reconcile --issue 62`, then `sdlc worktree finish 62` from the main checkout; the owner runs `sdlc upgrade` (the rendered `CLAUDE.md` and skills of this repository still say to record nothing for a `changes` verdict).
- Effect on the next tasks: with the wider risk paths on main, a pull request of #59, #63 or #67 that changes `src/config/**`, `src/render/**`, `templates/**`, `src/commands/context.ts` or another listed file is the owner's merge.
- Still open for the owner: the plan of #59 needs the owner's `/approve` comment on issue #59 (then `sdlc approve 59 approve --phase planning --comment-url <url>`). #63 and #67 wait for #59 on main.
- Cost of #62, measured: 7 subagents, 1.85 M tokens by the per-agent totals the harness reports (a resumed agent's number is its running total; a resume adds 30 to 100 thousand, a fresh agent 160 to 320 thousand). The estimate was 0.8 to 1.0 M. Main-session tokens are not measurable here. Reasons for the overrun: a plan that missed pinned tests and docs, and G3, which took three review rounds and was then removed.
- Forecast for the rest of revision 3, with these numbers: per task one developer resumed across the plan's steps (about 0.35 M), one consolidated opus review (about 0.3 M), a security review only where a security path changes (about 0.3 M), fix rounds by resume (about 0.15 M): 0.8 to 1.1 M per task, so 2.4 to 3.3 M for #59, #63 and #67, plus 0.5 to 1.0 M for the pilot #68 and #64. Program total 4.8 to 6.2 M: above the 5 M target at the upper end, below the 7 M stop-and-ask line.
- Savings to apply from now on: resume instead of fresh agents for fix rounds and follow-up steps; no sonnet review per step where one consolidated opus review follows; check pinned tests and docs before a brief goes out; a design question that does not converge in one review round goes to the owner at once.

### 2026-12-15, after the handoff of pull request 70

- CI of pull request 70 is green (4 checks) at 829e1a4; the external review bot reported no findings. Auto-fix is on for it in the session's app.
- The owner wrote "urob merge ty a pokracuj". `sdlc merge 62 --pr 70` was run and refused, nothing written: seven files are outside the stored touch list (the ones the owner allowed in the session; the stored Ready block still has the 20 planned entries) and the pull request changes `sdlc.config.yaml`. The kit has no route for a merge by the agent here. `gh pr merge` was not run: the kit records it as the unsafe gap `agent-merge`, and there is no command that clears a gap. The owner was told and asked to merge on GitHub, or to say in so many words that `gh pr merge` should be used with the gap.
- Pre-flight of the plans of #59, #63 and #67 against pinned tests and docs (the lesson of #62): nothing missing. They change no template, guide, README, config or hook; `tests/packaging.test.ts` compares `dist/` with `src/` dynamically; the README command test builds the program without `SDLC_EXPERIENCE`, so it does not see the new commands.
- Still needed from the owner: the merge of pull request 70 and the approval of the plan of #59 (the `/approve` comment on issue #59).
- Why `sdlc merge` cannot merge pull request 70 (diagnosed on 2026-12-15 from the 0.6.0 code on main): (1) `isOwnerMergePath` is hard-coded, "whatever the config says": a pull request that changes `sdlc.config.yaml`, `.sdlc/`, the harness settings or a workflow is always the owner's merge, and 70 carries the risk-path list (G0) in `sdlc.config.yaml`; (2) gate 5 reads the touch list stored with the approved plan (20 entries); the owner's answers to `sdlc task block` in the session are stored nowhere, and the only way to widen the list is a new plan revision, which drops the approval. No pull request has been merged through `sdlc merge` in this repository yet; 70 is the first one opened after the policy was turned on.
- Planning rule from this: a change to `sdlc.config.yaml` or another always-owner file goes into its own small pull request (`Scope: partial`), so the rest of the task stays mergeable by the agent; and a touch list is checked against pinned tests and docs before the plan is published, because it cannot be widened without a new approval.
- The pull requests of #59, #63 and #67 as planned change no always-owner file, no security path and no file on the risk paths that 70 adds, so `sdlc merge` can merge them once their gates pass.

### 2026-12-15, #62 merged

- The owner merged pull request 70 (merge commit bc02209). `sdlc reconcile --issue 62`: #62 is Awaiting deployment (pending: npm). `sdlc worktree finish 62` done: worktree and branch removed, the main checkout is at bc02209. The run's ledger, briefs and reports were copied out of the repository first (the owner has the path).
- What is live now: only the wider `merge.risk_paths` (kit 0.6.0 reads them from `sdlc.config.yaml` on main). `sdlc evidence revoke`, the wider owner-merge rules and the case-folded matching are code on main and reach the installed `sdlc` (a global install of 0.6.0, not a link) only with the next release. So `sdlc upgrade` changes nothing until then; the note in the description of pull request 70 that says to run it after the merge was wrong.
- `sdlc release plan` was run once to read the state: 0.6.0 -> 0.6.1, member #62, "Ready for a candidate". The command writes the milestone `v0.6.1`. No candidate, tag or release: only on the owner's explicit approval.
- The worktrees of #59, #63 and #67 are still based on 9c3d751: merge `origin/main` into each (no rebase) before its work starts.
- Blocked on the owner: the approval of the plan of #59 (the `/approve` comment on issue #59).

### 2026-12-15, #59 implemented

- The owner typed `/approve #59`; the prompt hook could not record it (it answers the phase a task is in, and #59 was in implementation), so the approval of the plan of revision 2 is recorded with `--unverified`. The merge gates do not look at the source of the approval, and no gap is recorded on #59.
- Both tasks of the records plan are built (`cdbea23..b377b15`); the task's index `59-index.md` has the detail. Touch list: all 18 changed files are inside it.
- Cost: one developer, fresh for Task 1 (245 K tokens) and resumed for Task 2 (the harness reported 154 K for the resume, less than the earlier total, so it is counted as the resume's own): about 0.40 M. Program total: about 2.25 M subagent tokens.
- Next: gate, one whole-branch review (opus), pull request, `sdlc merge`.
