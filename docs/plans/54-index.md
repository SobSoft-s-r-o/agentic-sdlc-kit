# Work index: #54 Pin the kit's own repository to v0.6.0

## Goal
`kit_ref: v0.6.0` and `upgrade`, so the managed files carry the 0.6.0 text and `doctor` passes `files.managed`.

## Decisions
- Upgrade with `node dist/cli.js` (built from df6ea79 = v0.6.0), because npx in this repository runs 0.5.0.
- No new config blocks.

## Done
- Task created, worktree, design approved by the owner ("schvaľujem #54").
- Plan written: docs/superpowers/plans/2026-12-13-pin-0-6-0.md.

- Plan approved by the owner ("schvaľujem #54").
- `ab06d50`: `kit_ref: v0.6.0`, `node dist/cli.js upgrade` (0.6.0). The #45 sentences are back, and `.claude/settings.json` needed no overwrite.
- `upgrade --dry-run`: everything up to date. `doctor`: every check passes; the `mcp.token` warning comes from the shell environment, as before.
- Gate: typecheck clean, 111 files / 6856 tests, build clean. The diff (version strings and the #45 sentences only) was reviewed by the controller.

## Next
- PR, handoff; the owner merges. Tooling: Done at the merge.
