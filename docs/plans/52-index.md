# Work index: #52 Release 0.6.0

## Goal
Publish 0.6.0 to npm with the work of analysis #37 (#38, #40, #42, #44, #45, #48, #50).

## Decisions
- Minor release 0.6.0, cut like 0.5.2 (manual tag); the batched `sdlc release` route waits for the next release.
- `kit_ref: v0.5.2`, then `upgrade` with the published 0.5.2 kit.
- The tag `v0.6.0` is pushed only after the owner's explicit confirmation, after the merge.

## Done
- Task created, worktree `.worktrees/52-release-0-6-0`, design approved by the owner ("schvaľujem #52").
- Plan approved by the owner ("schvaľujem #52").
- `96d3fac` release commit: version 0.6.0, changelog `[0.6.0] - 2026-12-13`, `kit_ref: v0.5.2`, `upgrade`.
- `c0eddfb` three changelog tests (agentMerge, flowNumbers, releaseTag) read the `[0.6.0]` section instead of `[Unreleased]`. The plan did not list them: they fail once `[Unreleased]` is emptied.
- Gate: typecheck clean, 111 files / 6856 tests, build clean. The `release.yml` extraction prints a non-empty `[0.6.0]` section.
- Final review: ready.

## Known
- `doctor` reports `files.managed` for the three `.claude/settings.json` hooks. #45's newer hook command is kept on purpose, and main shows the same report with 0.5.1.
- The 0.5.2 kit's managed files lack #45's sentences until `kit_ref` moves to v0.6.0.

## Next
1. The owner merges the PR.
2. Only on the owner's explicit confirmation:
   - `git tag v0.6.0 <merge sha>`, push the tag, and watch the `release` workflow;
   - check npm and the GitHub release.
   If the tag goes out after 2026-12-13, correct the changelog date first.
3. `sdlc deploy record --target npm --sha <merge sha>`, `sdlc reconcile`, `sdlc worktree finish 52`.
4. Follow-up: `kit_ref: v0.6.0` and `upgrade` (restores #45's text, clears the doctor report, enables `quality`/`flow`/`release`).
