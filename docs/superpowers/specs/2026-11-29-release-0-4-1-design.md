# Release 0.4.1 (#22): short design

Status: draft for the owner's approval.

## Why
#15 (PR #20) is merged but not on npm, which has 0.4.0. #15 is a `feature` task with the target `npm` (`deploy.via: release`), so it waits on the board as Awaiting deployment. This release ships it and is the first live check of that mechanism. The owner chose 0.4.1 and asked for a GitHub Release.

## Version: 0.4.1 (owner's choice)
#15 adds no breaking change: it improves detection in `config suggest`, `board ensure` and an `upgrade` hint, and adds documentation.

## What the release PR changes
- **`CHANGELOG.md`**:
  - `[Unreleased]` becomes `[0.4.1] - 2026-11-29`, with a one-line summary;
  - the compare links are updated.
- **`package.json` and `package-lock.json`**: version 0.4.1.
- **`kit_ref`**: `v0.3.0` becomes `v0.4.0` (published on npm), then `sdlc upgrade`. The generated commands then use `npx -y agentic-sdlc-kit@0.4.0`, which knows `--from-prompt`.
- **`docs/plans/22-index.md`**: the work index.

## Delivery
After the owner merges the PR, on the owner's confirmation in that turn:
1. Push the tag `v0.4.1` on the merge commit. `release.yml` tests the package and publishes it to npm through trusted publishing.
2. Create a **published** GitHub Release `v0.4.1` with the CHANGELOG section as its notes (`gh release create`).
3. Check `npm view agentic-sdlc-kit version`.
4. Run `sdlc reconcile`. The release contains #20's merge commit, so #15 moves to Done.

## Ends
Merging the final PR ends #22 (type `tooling`). The publish follows on the owner's confirmation.

## Approaches
- **A: one PR with the version bump and `kit_ref` v0.4.0 (proposed).** Fixes the outdated `npx` pin now.
- **B: version bump only,** and `kit_ref` in a later follow-up. Smaller, but this repo keeps generating commands for 0.3.0.
