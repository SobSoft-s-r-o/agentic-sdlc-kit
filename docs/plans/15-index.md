# #15 Mark merged tasks that wait for a release: work index

**Goal.** Tasks merged but not yet released stay on the board as Awaiting deployment (target `npm`) until a published GitHub Release contains them. New installs get this right from the start.

**Decisions (owner).**
- The board status is "Awaiting deployment"; there is no new status.
- Approach A: enable `feature` and `bugfix`, add the target `npm` with `deploy.via: release`, and keep `tooling` for work that never ships.
- Fix the install too: release workflows are detected, question 5 is always asked, and the instructions guide the type choice.

**Spec.** `docs/superpowers/specs/2026-11-29-awaiting-release-design.md`

**Done.**
- Analysis.
- Approaches.
- Design doc.

**Next.**
- The owner approves the design.
- Then the plan (writing-plans).

**Refs.** Issue #15. Branch `task/15-mark-merged-tasks-that-wait-for-a`.
