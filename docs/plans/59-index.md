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

## Records plan (plan revision 2), 2026-12-15
- The owner approved the plan of revision 2 in the session (`/approve #59`); it is recorded as unverified, because the prompt route only answers the phase a task is in. `origin/main` with the guard fixes of #62 was merged in (`cdbea23`).
- Plan: `docs/superpowers/plans/2026-12-14-learning-loop-records.md`, two tasks, one developer, one whole-branch review at the end.
- Task 1, the store (`src/experience/ledgerStore.ts`, additions to `src/core/ledger.ts`): `7c942ed`, `204bc18`, `0de68ae`. Event keys, repeats counted once, builders for resolution, ruling and origin, `source` live or backfill; one write call per batch on a file opened for append; a torn last line is skipped and reported and the next record starts on its own line.
- Task 2, commands and metrics (`src/experience/switch.ts`, `src/experience/metrics.ts`, `src/commands/experience.ts`, one line in `src/cli.ts`): `1e241cd`, `8d63394`, `73b5b74`, `b377b15`. With `SDLC_EXPERIENCE=1`: `sdlc review record`, `sdlc review resolve`, `sdlc task origin`, `sdlc ruling add`, `sdlc metrics`, each with `--json`. Without the switch the CLI is as before.
- Decisions taken while building: a backfilled record never shares an id with a live one (the source enters the id only for backfill); a line longer than 65,536 characters is skipped unread; a short write is an error; two processes that record the same event at the same moment may both write it, and every reader counts it once.
- Developer's checks at `b377b15`: typecheck exit 0, `npm test` 7645 passed in 116 files, build exit 0.

## Review, 2026-12-15
- `sdlc gate run --task 59` passed on `2e48e06`. One whole-branch review (`sdlc-final-reviewer`, opus): `Verdict: ready`, no critical or important finding; every acceptance line met and proven.
- Its first minor finding was fixed anyway (`378c666`): an id that `review record` printed could become unknown when a simultaneous duplicate with an earlier time took its place, and one assertion of the multi-process test depended on timing. `dropRepeats` and `readLedger` now return `aliases` (dropped id to kept id) and `review resolve` accepts an alias. The rule which copy is kept did not change.
- Pull request 71 opened at `34eee82`; `sdlc merge 59 --pr 71` turned auto-merge on. CI then failed on `ubuntu-latest, node 22` (it passed on node 20): the six-process test counted 181 lines instead of 180. Auto-merge was turned off before any change.
- Cause: the line feed that heals a torn tail is decided from a read that can see another process's write in flight (Linux, a write that crosses a page boundary), which leaves an empty line between two batches. This was the review's second minor finding, left open at first on the evidence of macOS runs alone. Fixed in `4a5ff2a`: an empty line holds no record and the reader passes over it without a report; the concurrency tests count the lines that are not empty.
- Left as they are: a corrected origin counts as a second regression (a note for the pilot, #68); `repeatedCategories` in `src/core/ledger.ts` and three more helpers are not used yet; a ledger too large for one string was not probed.
- Lesson for the next tasks: the local gate runs on macOS only. A reviewer's "may stay" on a concurrency finding needs the Linux run, or the fix, before the merge is asked for.

## Next
- Gate and a scoped re-review on the new head, push, then `sdlc merge 59 --pr 71` again.
- After the merge: #63 (lessons) and #67 (optimization) are Ready and build on this ledger. A consumer that looks up a printed id uses `aliases` of `readLedger`.
