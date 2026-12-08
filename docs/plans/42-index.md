# #42 Definition of Ready — work index

Goal: the plan of a task with a commitment point carries a machine-readable Ready block; `sdlc stage publish` checks it and stores it; a pull requires it. Step 2b of #37.

Worktree: `.worktrees/42-definition-of-ready-a-plan-is-checked`, branch `task/42-definition-of-ready-a-plan-is-checked`, from `b83e000`.

## Decisions (owner, 2026-12-08)
- The check stops at publish of the plan, not at the owner's approval (A).
- The data travels as a fenced `sdlc-ready` block inside the plan summary (approach 1).

## My calls (in the design, owner may correct)
- Only with `flow`; only types with a commitment point; refuses in observe mode too.
- Size `L` refused; `flow.ready.max_touch` default 20.
- Targets from config; empty only when the type does not require targets.

## Files
- Design: `docs/superpowers/specs/2026-12-08-definition-of-ready-design.md`

## Builder check calls (mine)
- readyQueue skips Ready tasks without a block; status shows "plan not checked".
- Pull without a block refused: behaviour change against #40 (unreleased).
- set-type on an unpulled task drops the block; reopen drops it.
- Top-level CommonMark fences only; strict value rules; caps 30×500 acceptance, 300 per touch entry.
- `status --json` gains optional `size`, `risk`. Plain Error at publish.

## Done
- Brainstorming questions settled; design written; builder check folded in.
- Design approved by the owner (2026-12-08). Planning started.
- Plan written: `docs/superpowers/plans/2026-12-08-definition-of-ready.md` (5 tasks), published for approval.

## Next
- Wait for the owner's approval of the plan, then subagent-driven implementation, Task 1.
