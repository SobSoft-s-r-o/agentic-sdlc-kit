# Owner approval leftovers (#12) implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:subagent-driven-development. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Close the three approval gaps left after #11: README wording, punctuation stuck to the task number, and silently dropped comments.

**Architecture:** Three local changes: one doc line, one parser regex, and one branch in `parseApprovalCommands`. Reconcile already reports every command in `ignored` that validation refuses, and `validateOwnerComment` already refuses a command that names another task or an unreadable number with a reason. So G3 only needs those commands kept in `ignored` instead of dropped.

**Spec:** docs/superpowers/specs/2026-11-29-owner-approval-leftovers-design.md

## Global constraints
- Gate: `npm run typecheck`, `npm test`, `npm run build`.
- CHANGELOG entry under Unreleased.
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review focus
- `/approve 11.` names #11, and `/approve 11a`, `/approve 11.5` and `/approve #11x` stay unreadable.
- A `/approve 12` comment on #11 appears once as `ignored_approval` with "names #12, not #11", and is never recorded.
- A command that fits (no number, or this task's number) behaves exactly as before.

---

### Task 1: punctuation after the number (G2)
**Files:** `src/core/ownerCommand.ts:30`, `tests/core/ownerCommand.test.ts`
- [ ] Failing tests:
  - `parseOwnerCommand('/approve 11.')` → `{action:'approve', issue:11}`;
  - the same for `'/approve #11,'`, `'/accept 7!'`, `'/ran 11?'`, `'/approve 11) thanks'` and `'/approve 11. Thanks'`;
  - `'/approve 11.5'`, `'/approve 11a'` and `'/approve #11x'` → `unreadableIssue: true`.
- [ ] Change `ISSUE_NUMBER` to `/^\s+#?(\d+)[.,;:!?)]*(?=\s|$)/` and update its doc comment.
- [ ] Run `npx vitest run tests/core/ownerCommand.test.ts` and confirm it passes, then commit.

### Task 2: reconcile reports a comment for another task (G3)
**Files:** `src/core/approvals.ts:105-135`, `tests/core/approvals.test.ts`, `tests/engine/reconcile.test.ts`
- [ ] Failing tests:
  - `parseApprovalCommands` puts an owner's `/approve 12` on issue 11 in `ignored`, not in the array. The same holds for `/approve 11a`.
  - Reconcile, given an owner comment `/approve 12` on #11 while #11 waits for approval, pushes one `ignored_approval` containing `names #12, not #11` and records no approval. For `/approve 11a`, the line contains `cannot be read`.
- [ ] In `parseApprovalCommands`, push a command that does not fit (`!commandFitsIssue`) to `ignored` instead of `continue`. Update the doc comment.
- [ ] Run the two test files, confirm they pass, and commit.

### Task 3: README and changelog (G1)
**Files:** `README.md:14`, `CHANGELOG.md`, `tests/docs/readme.test.ts` (only if an assertion quotes the line)
- [ ] Reword the README line: the task pauses until you approve. You decide in the agent's session, in your own words or with `/approve`, or with an `/approve` comment on the issue.
- [ ] Add the CHANGELOG entry for G1-G3.
- [ ] Run the full gate, then commit.
