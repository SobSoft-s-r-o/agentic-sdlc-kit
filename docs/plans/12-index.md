# #12 Owner approval leftovers — work index

- Goal: README wording, `/approve 11.`, reconcile reports comments for another task.
- Design: docs/superpowers/specs/2026-11-29-owner-approval-leftovers-design.md (approved 2026-11-29, prompt-judged).
- Plan: docs/superpowers/plans/2026-11-29-owner-approval-leftovers.md (3 tasks).

## Done (implementation, on branch task/12-owner-cannot-approve-from-claude-code)
- Task 1 (G2), commit a21e29e: `ISSUE_NUMBER` in `src/core/ownerCommand.ts` is `/^\s+#?(\d+)[.,;:!?)]*(?=\s|$)/`. `/approve 11.`, `#11,`, `7!`, `11?`, `11) thanks` name the task; `11a`, `11.5`, `#11x` stay unreadable. Tests: `tests/core/ownerCommand.test.ts`; `tests/commands/hook.test.ts` pinned `/ran 11, done` as unreadable, now `/ran 11.5`, plus a new test that `/approve 11.` records on #11.
- Task 2 (G3), commit 0777d37: `parseApprovalCommands` (`src/core/approvals.ts`) keeps a command that does not fit the task (another task, unreadable number) in `ignored`, whoever wrote it, instead of dropping it. Reconcile already validates every ignored command, so no change was needed there beyond a doc comment. Tests: `tests/core/approvals.test.ts`, `tests/engine/reconcile.test.ts` (detail lines `names #12, not #1` and `its task number cannot be read`).
- Task 3 (G1): README line 14 reworded; CHANGELOG `Fixed` entry under Unreleased.

## Next
- `sdlc review handoff` with the PR (main agent): review, then the owner merges.
- Not touched, still true but not exhaustive: "Words after the number are ignored" in docs/guide/faq.md, task-lifecycle.md, control-and-safety.md, threat-model.md and the sdlc-task-tracking skill template (with its goldens). They do not mention punctuation stuck to the number.
