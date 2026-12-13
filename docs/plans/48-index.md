# #48 Agents merge behind recorded gates: work index

Goal: step 3 of #37. `merge_policy: agent_when_green` with `sdlc merge`, which checks the recorded gates at the PR head and then turns on auto-merge. `risk_paths` stay the owner's merge, and `sdlc task block` handles escalation.

## Decisions
- 2026-12-13, owner: the gate lives in a `sdlc` command (approach A), not in a CI workflow.
- My calls are listed in the spec under "Calls I made".

## Files
- Spec: docs/superpowers/specs/2026-12-13-agent-merge-gates-design.md
- Plan: docs/superpowers/plans/2026-12-13-agent-merge-gates.md (12 tasks)

## Done
- Recon of the current code.
- Spec written, with the builder check answered in it.

- Design approved by the owner on 2026-12-13.
- Plan written.

- Plan approved by the owner on 2026-12-13.
- Tasks 1-12 implemented with subagent-driven-development; each task reviewed, fix rounds on Tasks 4, 5, 9, 11 and 12.
- Final whole-branch review (opus): a critical finding (policy read from the agent's checkout) and the gap-log blind spot fixed in one wave (73e46ee..47df620), then a default-branch check (1fe1afc).
  - `sdlc merge` reads `merge_policy` and the `merge` block from `sdlc.config.yaml` on GitHub's default branch, refuses `--config`, and refuses when GitHub's default branch differs from the config.
  - Changes to `sdlc.config.yaml`, `.sdlc/**` (except custom agents), `.github/workflows/**` and harness settings, and every release PR, are always the owner's merge.
  - Gaps still in the local log refuse the merge until `sdlc sync`; `lastUnsafeGapAt` survives the 20-gap cap.

## Known limits left
- `.github/actions/**` and `CODEOWNERS` are not in the always-owner set.
- The quality gate record proves only that the local quality commands passed; the required GitHub check is the independent gate.

## Next
- Full gate, PR (`Scope: final`, `Targets: npm`), verification, review handoff. The owner merges.
