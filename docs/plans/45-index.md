# #45 work index: session started in a task worktree loses its hooks after `worktree finish`

- Goal: a session started in a task worktree keeps working after the worktree is removed.
- Diagnosis and fix design: `docs/plans/45-diagnosis.md` (debugging, revision 1, waits for the owner's approval).
- Decisions: A) hook command walks up to the nearest existing dir; B) `anchorCheckout` does the same; C) pre-tool note on `worktree finish` of the session's own worktree, never a block; D) docs and `/approve` skill hint.
- Files to touch: `src/render/hooks.ts`, `src/commands/hook.ts`, rendered instructions and skills, hook golden files, tests.
- Done: task created, worktree, diagnosis written and reproduced (empty root with a missing `CLAUDE_PROJECT_DIR`).
- Next: owner approves the diagnosis, then planning.
- Workaround used for the stuck session: an empty `.worktrees/42-definition-of-ready-a-plan-is-checked` folder in the main checkout; remove with `rmdir` when that session is done.
- 2026-12-10: diagnosis approved (owner, in the session). Planning: `docs/superpowers/plans/2026-12-10-hooks-survive-worktree-finish.md`. Correction: fix B already exists in `checkoutOf` (nearestDirectory); only a regression test.
- Next: owner approves the plan, then Task 1.
