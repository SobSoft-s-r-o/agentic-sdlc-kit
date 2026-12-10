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
- 2026-12-10: plan approved (owner: subagent-driven). Done:
  - Task 1 `4b0fc8c`: Claude hook command walks up from `CLAUDE_PROJECT_DIR` to an existing dir; 0.5.x command in `LEGACY_COMMANDS`; repo settings regenerated.
  - Task 2 `b8fbba1`, `e2d67ad`: regression tests (prompt from a removed worktree records `/approve`); env isolation; spoof row for the new command.
  - Task 3 `1170175`, `7bcde69`: `src/hooks/finishNote.ts` pre-tool note before finishing the session's own worktree (never a block); reuses the shell parser; issue numbers read like the CLI.
  - Task 4 `55844bf`: docs sentences, owner-command hint, threat model, CHANGELOG.
  - Final review fixes `a9d35e8`, `2d543af`: docs and note say only Claude Code sessions keep their hooks (Codex/Gemini hook commands unchanged); upgrade test for the 0.5.x command.
- Not verified in a live Claude Code session (shell and kit level only): owner smoke test suggested.
- Next: PR, review handoff.
