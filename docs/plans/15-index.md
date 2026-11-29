# #15 Mark merged tasks that wait for a release: work index

**Goal.** Tasks merged but not yet released stay on the board as Awaiting deployment (target `npm`) until a published GitHub Release contains them. New installs get this right from the start.

**Decisions (owner).**
- The board status is "Awaiting deployment"; there is no new status.
- Approach A: enable `feature` and `bugfix`, add the target `npm` with `deploy.via: release`, and keep `tooling` for work that never ships.
- Fix the install too.

**Spec.** `docs/superpowers/specs/2026-11-29-awaiting-release-design.md`, approved.

**Plan.** `docs/superpowers/plans/2026-11-29-awaiting-release.md`, approved; native execution.

**Done.**
- Task 1, release workflow detection (`src/install/detect.ts`): b269fd0.
- Task 2, the type line in the instruction block: 9b083ee.
- Task 3, INSTALL.md question 5 and the guide: dea482c.
- Task 4, config, upgrade, dogfood release steps, CHANGELOG.

**Next.**
- Full quality gate.
- Final review.
- PR and handoff.

**Refs.** Issue #15. Branch `task/15-mark-merged-tasks-that-wait-for-a`.
