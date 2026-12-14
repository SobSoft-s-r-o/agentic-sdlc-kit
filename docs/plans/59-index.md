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

## Files
- `docs/superpowers/specs/2026-12-14-learning-loop-design.md`: the design.

## Done
- Task #59 created, brainstorming started, worktree `task/59-learning-loop-cross-task-lessons`.
- Harness² code and paper studied; kit architecture analysed; reference project analysed (two forensic reports).
- Design written; builder check done and its seven questions answered in the design.

## Next
- Publish the design for the owner's approval and wait.
- After approval: `writing-plans` for phase 1.
