# Owner approval leftovers (#12) — short design

Status: draft for the owner's approval.

## Why
Issue #12 lists four reasons the owner could not approve on #8. PR #14 (task #11, merged 2026-11-29) fixed most of them:

| #12 point | State after #14 |
|---|---|
| 1. `/approve` swallowed as an unknown slash command | Fixed: the owner commands are registered as Claude Code skills and Gemini commands. Owner checks it live. |
| 2. Hook says "could not reach GitHub; approval not recorded" although the write happened | Fixed: the deadline is 20 s, and after a write starts the hook says the outcome is unknown, never "not recorded". |
| 3. An `/approve` comment by the owner is refused because `gh` runs as the owner | By design (non-goal of #11). Deciding in the session is the route. A separate agent account is recommended. The FAQ and `control-and-safety.md` explain it, and the refusal message points to the prompt. |
| 4. The hook takes the task only from the branch | Fixed: the task named in the command, then the branch, then the waiting task on the board. |

What remains are three small gaps found in #11's final review. Each one makes approving still confusing.

## Goals
- G1. `README.md` says the owner approves in the agent's session (in words or `/approve`) or by a comment, not only "until you comment `/approve`".
- G2. `/approve 11.`, `/approve #11,` and `/approve 11!` name #11. Punctuation stuck to the number is ignored, like words after it. Garbage such as `11a` is still refused.
- G3. `reconcile` lists a comment command that names another task, or a number it cannot read, as `ignored_approval` with its reason. It is no longer dropped silently, so the owner sees why the comment did nothing.

## Non-goals
- Trusting own-login comments (point 3). This would let the agent approve its own work, so it stays as designed.
- The hypothetical double record when a harness sends the typed line and the expanded body as two events. No harness does this.

## Approaches
One sensible way, because each fix is local:
- G1: reword one README line.
- G2: change the parser lookahead to `(?=[.,;:!?)]*(\s|$))`.
- G3: in `parseApprovalCommands`, keep those commands with a reason (`names #<n>, not this task` / `the task number cannot be read`), and have reconcile report them.
The alternative for G2 is to document "the number must stand alone". It was rejected because the owner naturally writes "/approve 11." in a sentence.

## Constraints
Gate: `npm run typecheck`, `npm test`, `npm run build`. Update CHANGELOG. Docs must match the code.

## Builder's calls
Exact wording, test layout.

## Ends
Merging the final PR ends #12, as for type `tooling`.
