# #44 work index: feature groups and batched releases

**Goal:** steps 2c and 4 of #37: feature groups (parent issue + sub-issues) and batched releases (release plan, release candidate PR, automatic tag after the owner's merge, `deployment-manager` role).

**Spec:** `docs/superpowers/specs/2026-12-09-feature-groups-and-batched-releases-design.md` (approved 2026-12-09).
**Plan:** `docs/superpowers/plans/2026-12-09-feature-groups-and-batched-releases.md` (approved 2026-12-10).
**Branch:** `task/44-feature-groups-and-batched-releases`.

## Owner decisions
1. 2c and step 4 in one task.
2. A: unfinished groups stay inert on `main`; `release plan` checks it.
3. 1: tag created automatically after the release PR merges.
4. I: logic in `sdlc` commands; `deployment-manager` role runs them.
5. a: groups need a `flow` block (the owner adds `flow` to `sdlc.config.yaml` after a release that brings it).
6. One PR for both parts: PR #47 becomes the single `Scope: final` PR (2026-12-10), after Part 2 commits were pushed to its branch by mistake.

## Done
- Design: `cab6857`, flow decision commit after it; published, approved.
- Plan: `49b9b1e`, 12 tasks in two PRs; approved.
- `main` (with #42) merged in: `d9f2b02`.
- Part 1 (Tasks 1-5, groups): `d4f7ffe`, `1b25b37`, `33d9ef0`, `6d05ef5`, `6a4470c`, `5ee1020`; whole-branch review fix wave `f97863a`, `3d5c126`, `82d1cb9`, `0197296`; re-review clean.
- Gate on `0197296`: typecheck OK, 5694 tests passed, build OK.
- PR #47 opened for part 1; now draft, retitled "Feature groups and batched releases (#44)", to become `Scope: final`.
- Part 2 (Tasks 6-12, releases), each reviewed: `d8b2253` (release config), `9b41edf` (tracker milestones/PRs), `fa6257d` (release plan), `4bcc537` (spec: `--release-version`), `fad98d1` + `d6c4dd0` (release candidate; `release.setup`, safe local branch), `20050ac` (reconcile closes milestone), `5136c9f` + `e1fb65f` (tag workflow; hardening after a security review), `b86c2b7` + `5816b68` (deployment-manager role, docs).
- Final whole-branch review of Part 2 (3710367..5816b68): with fixes; one fix wave running (I1: plan must not rename a shipped milestone; minors M1-M8).

## Decisions during implementation
- Cancelled members do not count (inert check, group progress); an all-cancelled group stays in progress.
- Cross-repository sub-issues and parents are ignored; a short sub-issue list (vs `sub_issues_summary.total`) is refused.
- Release version flag is `--release-version` (commander owns `--version`).
- `release plan`/`candidate` read the version file and changelog from `origin/<default>`; the candidate builds in `.worktrees/release`, never in the owner's checkout, never force-pushes.
- `release.setup`: commands run in the release worktree before the gate (e.g. `npm ci`).
- `release.yml`: `environment: npm` on publish/github-release, `GITHUB_REF_TYPE` must be `tag`; release-tag.yml dispatches on `refs/tags/v<version>` and refuses a same-named branch.
- Owner setup before the first batched release is in CONTRIBUTING.md ("Owner setup").
- Full list of rulings: the SDD ledger (`.superpowers/sdd/...`, git-ignored).

## Next
- Fix wave, scoped re-review, gate, push.
- PR #47: body `Related to #44`, `Scope: final`, `Targets: npm`; ready for review; `sdlc review handoff 44 --pr 47`.
- Owner before merging: verify npm trusted publishing accepts a `workflow_dispatch` run of `release.yml` (fallback `SDLC_RELEASE_TOKEN`); the owner setup list.
