# Release 0.4.0 (#17) — short design

Status: draft for the owner's approval.

## Why
Four merged tasks are not on npm yet (it has 0.3.1), so repos that install the kit with `npx agentic-sdlc-kit@<version>` do not get them:

| Task | PR | Content |
|---|---|---|
| #9 Add package author | #10 | `package.json` author, managed by the `sobsoft` org on npm |
| #8 Project documentation and wiki | #13 | short README, developer guide under `docs/guide` with screenshots |
| #11 Free-form owner approvals | #14 | approvals in words in any language, registered `/approve` and the other owner commands, `--from-prompt` |
| #12 Approval leftovers | #16 | `/approve 11.`, reconcile reports comments for another task, README, a 30 s test timeout on CI |

## Version: 0.4.0 (proposed)
The release adds features: new commands, a new approval source and new installed skills. SemVer for 0.x puts features in the minor number, so the version is **0.4.0**, not 0.3.2. Nothing is removed: configs and installed repos keep working, and `upgrade` adds the four owner-command skills.

## What the release PR changes
- `CHANGELOG.md`: `[Unreleased]` becomes `[0.4.0] - <date>` with a one-line summary. Add the missing entry for #8, the developer guide (`docs/guide`) and the short README. Update the compare links.
- `package.json` and `package-lock.json`: version 0.4.0.
- Nothing else. `kit_ref` in this repo's `sdlc.config.yaml` stays `v0.3.0` until 0.4.0 is actually on npm, because a pin to an unpublished version breaks the generated `npx` commands. Moving it to `v0.4.0` is a small follow-up after publication. The guide's screenshots stay on 0.3.1, the version they were taken with.

## Delivery: publishing
- After the owner merges the PR, publishing is a pushed tag `v0.4.0` on the merge commit. `release.yml` runs the tests, typecheck, build and pack smoke, then publishes through trusted publishing with provenance.
- This is the deployment. The agent pushes the tag only on the owner's explicit confirmation in that turn, or the owner pushes it.
- Then `sdlc` records the deployment, and the agent checks `npm view agentic-sdlc-kit version` and the GitHub release.

## Ends
Merging the final PR ends this task, as for type `tooling`. The publish follows on the owner's confirmation and is recorded on the task.
