# #22 Release 0.4.1: work index

**Goal.** Publish 0.4.1 with #15 to npm, with a published GitHub Release, so that #15 moves from Awaiting deployment to Done.

**Decisions (owner).**
- Version 0.4.1, released after #15.
- A GitHub Release.
- Approach A: `kit_ref` moves to v0.4.0 in the same PR.

**Spec.** `docs/superpowers/specs/2026-11-29-release-0-4-1-design.md`, approved.

**Plan.** `docs/superpowers/plans/2026-11-29-release-0-4-1.md`, approved.

**Done.**
- Version 0.4.1 and the CHANGELOG.
- `kit_ref` v0.4.0, then `upgrade`.
- Gate green: 4418 tests.

**Next.**
- PR and handoff.
- After the merge and the owner's confirmation:
  1. tag `v0.4.1`;
  2. check the GitHub Release (the workflow creates it, #19);
  3. `npm view`;
  4. reconcile, after which #15 is Done.

**Refs.** Issue #22. Branch `task/22-release-0-4-1`.
