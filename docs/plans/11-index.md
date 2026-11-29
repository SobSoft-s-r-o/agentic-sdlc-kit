# #11 Free-form owner approvals — work index

- Goal: owner approves in free text, any language, any branch; `/approve` etc. work in Claude Code; hook never falsely says "not recorded".
- Design: docs/superpowers/specs/2026-11-28-free-form-owner-approvals-design.md (approved 2026-11-28 by prompt).
- Plan: docs/superpowers/plans/2026-11-28-free-form-owner-approvals.md (7 tasks).
- Done: task, brainstorming (approved), plan; tasks 1 to 6 (prompt hook, `--from-prompt`, owner-command skills and commands); task 7 (instruction block, `sdlc-task-tracking` skill, threat model items 17 to 22, README FAQ, INSTALL, CHANGELOG, goldens, this repo's managed files regenerated with `node dist/cli.js upgrade`).
- Done: final whole-branch review (4 Important), one fix wave 2e8600c..2231d8c (merged `main` ce053c8 and moved the FAQ into `docs/guide`, a named task is never dropped, the command line comes first in the skill and the Gemini prompt, board reads under 6 s, `--from-prompt` requires the pending decision), scoped re-review ready. Gate on 2231d8c passes: 4379 tests, typecheck and build clean.
- Parked minors: README:14 wording, `/approve 11.` refused, reconcile drops another-task comments silently, a hypothetical double record.
- Next: PR (`Related to #11`, `Scope: final`), `sdlc review handoff`, then the owner's live check of `/approve` in Claude Code and Gemini after the merge.
