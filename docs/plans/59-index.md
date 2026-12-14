# Work index: #59 Learning loop: cross-task lessons, workflow experiments and skill/agent optimization

## Goal
Every finished task should improve how agents solve the next ones: fewer defects found only at the final review, fewer repeated mistakes, fewer owner corrections, with the owner's control kept. Inspiration: Google Research's Harness² (arXiv 2610.14224). Quality has priority over token cost.

## Owner's brief (2026-12-14)
Fifteen expected outputs of the brainstorming (executive summary, comparison with Harness², weak points, findings from the history of a private reference project, at least two variants, recommended architecture with Mermaid, data model, CLI and config, phase integration, examples, metrics, cost, security, phased delivery, what not to build). Suggested delivery order: metrics, memory and reflection, serving lessons, gates, experiments, kit optimization.

## Sources studied
- Harness² code at commit 6868817 (read-only clone in the session scratchpad): `core/library.py`, `ledger.py`, `recursion.py`, `selection.py`, `prompts.py`, `context.py`, `tree.py`, `schedule.py`, `docs/EXPERIMENTS.md`.
- Harness² paper (arXiv HTML) and project page: ablations (Table 3, Table 6, Figure 7), failure analysis (Appendix E.6), limitations (Appendix F, G).
- This kit: scout map of state, hooks, templates, config, CLI; architect's deep analysis.
- A private reference project developed with this kit (read-only): two forensic analyses of finished tasks. Its details stay outside this public repository.

## Decisions
- Approach A: records about a task (reviews, findings, rulings, gate runs) are kept with the task on the tracker, synced like gaps; lessons are files under `.sdlc/experience/lessons/`, active only after the owner's merge.
- Everything in the repository was rejected after the builder check: a committed record moves the head that gate runs and review evidence are bound to, and `.sdlc/` is an owner-merge path.
- Phase order: record and measure, deterministic guards, lessons and reflection, context for subagents, probes, improving the kit.
- #59 continues as phase 1; phases 2 to 6 and the pilot become separate tasks in a group (owner decides).
- Details of the private reference project stay outside this public repository; the owner has them in a local file.
- The owner approved the design on 2026-12-14 (brainstorming revision 1).
- Plan, phase 1 (builder's calls, open to the owner's correction):
  - The ledger queue is `.sdlc/cache/ledger.jsonl` in the main checkout; the ledger comment is `<!-- sdlc:ledger -->`, edited in place, a new one after 60,000 characters. Each login appends to its own comment, so no edit is ever refused.
  - `getTask` and `scanTasks` hand the ledger comments over with the task: reading a ledger costs no extra GitHub call.
  - Record ids are content hashes, so a repeated write adds nothing.
  - One command more than the design lists: `sdlc review resolve`, because the design's `resolution` record had no writer.
  - An imported review thread has the severity `unrated`: the kit does not guess a severity from a bot's wording.
  - The handoff check covers partial and final PRs alike.
  - Only a final `pass` with `--pr` adds review evidence; a `changes` adds none, so the merge gates are untouched.
  - `sdlc metrics` is its own command; time stays in `sdlc status --flow`.
  - The `doctor` check `instructions.size` runs for every project: 16,000 characters for the managed block, 32,768 bytes for an `AGENTS.md` that Codex reads.
  - This repository's own config does not get the `experience` block in this task: it pins kit 0.6.0, which would refuse the key. That follows the release, as a `tooling` task.

## Files
- `docs/superpowers/specs/2026-12-14-learning-loop-design.md`: the design.
- `docs/superpowers/plans/2026-12-14-learning-loop-phase-1.md`: the plan of phase 1, 14 tasks.

## Done
- Task #59 created, brainstorming started, worktree `task/59-learning-loop-cross-task-lessons`.
- Harness² code and paper studied; kit architecture analysed; reference project analysed (two forensic reports).
- Design written; builder check done and its seven questions answered in the design.

- Design published and approved by the owner (commit `9dd78b2`).
- Planning started; the code that phase 1 touches was read; the plan of phase 1 is written and self-reviewed.

## Program
On 2026-12-14 the owner extended this task into the Learning Loop program (group #61). The program's index is `learning-loop-program-index.md`; the program plan is `docs/superpowers/specs/2026-12-14-learning-loop-program.md`. This task is phase 1, member 1a.

## Implementation log
- Plan (revision 1) approved by the owner on 2026-12-14; implementation started; `origin/main` merged into the branch (`b97f578`).
- Task 1, ledger record shapes (`src/core/ledger.ts`, `tests/core/ledger.test.ts`): `687587e`; fix round 1 `2233f6d`, `7be89a5` (stricter time, paths, invisible characters, severity, category; a backfilled review is never the current final review; a `pass` cannot carry serious counts; the review id covers reviewer, model and tokens; link and own-task-origin checks). Reviewed, one fix round, re-reviewed on Opus: approved. Three minor findings deferred (listed in the SDD ledger).
- The owner's seven code-review findings were verified: all hold. Four are fixed in Task 1. The others change the plan: see the program plan, section 5.

## Next
- Tasks 2 to 14 wait for the owner's decision on the program plan (design revision 2), because it changes the transport (Tasks 3 and 4), the review commands and the handoff check (Tasks 6 and 7), the import and the metrics (Tasks 10 and 11) and the size check (Task 13), and splits this plan into members 1a to 1d with a Ready block each.
- After the approval: revise this plan for member 1a, publish it with `--needs-approval`, and continue with subagent-driven development.
