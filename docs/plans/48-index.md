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

## Next
- Owner approves the plan.
- Then subagent-driven-development.
