# Work index: #54 Pin the kit's own repository to v0.6.0

## Goal
`kit_ref: v0.6.0` and `upgrade`, so the managed files carry the 0.6.0 text and `doctor` passes `files.managed`.

## Decisions
- Upgrade with `node dist/cli.js` (built from df6ea79 = v0.6.0), because npx in this repository runs 0.5.0.
- No new config blocks.

## Done
- Task created, worktree, design written.

## Next
- Owner approves the design, then the plan.
