# Guard fixes G0 to G3 (#62) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Close three holes in merge authority of the released kit and put the kit's own control files under the owner's merge.

**Architecture:** Review and security evidence can be revoked for a commit, and a revoked commit cannot get that evidence again. Role, instruction and skill files join the paths that are always the owner's merge. Control lines of a PR body are read only outside fenced blocks and HTML comments. This repository's `merge.risk_paths` get the kit's control files.

**Tech Stack:** TypeScript, Node 22, commander, vitest. No new dependency.

**Spec:** the diagnosis published on issue #62 (approved 2026-12-14) and section 3.1 of the Learning Loop program plan, revision 3.

## Global Constraints

- Every change makes a control stricter or leaves it as it is. Nothing here may let a merge, an approval or an edit through that is refused today.
- A task state written by kit 0.6.0 must read and behave exactly as before. Kit 0.6.0 reads a state with an unknown optional field without an error (`parseStateComment` checks only the fields it names), so the new field is optional and never required; the protection must hold even where the old kit ignores it, because the evidence itself is removed.
- `sdlc merge`, `sdlc review handoff`, `src/core/mergeGates.ts` and the approval code are not changed.
- No new owner command, no change of who may approve.
- Text from a PR body is untrusted. It is only matched, never executed or echoed without the existing quoting.
- Commit messages: `fix: <what> (#62)`, `test: <what> (#62)`, `docs: <what> (#62)`.
- Before each report: `npm run typecheck`, `npm test`, `npm run build`, all green.

## Review Focus

- A `pass` recorded again for a revoked commit by any route (`evidence add`, a queued command replayed by `sdlc sync`, upper-case commit id).
- Revoking for a PR whose head moved since the evidence was recorded: only the current head is revoked, older evidence stays as it was.
- A state that kit 0.6.0 rewrites after a revocation: the evidence must stay removed.
- Paths that differ only in case or in `./` and `//` from an owner-merge path.
- A PR body whose real `Scope:` line follows a forged one inside a fence, a fence that is never closed, a tilde fence, nested fences, a comment that is never closed.

---

### Task 1: G1, revoking review and security evidence

**Files:**
- Modify: `src/core/types.ts`, `src/core/stateMachine.ts`, `src/core/stateComment.ts`, `src/commands/evidence.ts`, `templates/instructions/block.md`, `templates/skills/sdlc-delivery/SKILL.md`
- Test: `tests/core/stateMachine.test.ts`, `tests/core/stateComment.test.ts`, `tests/core/mergeGates.test.ts`, `tests/commands/evidence.test.ts`, the golden files under `tests/golden/instructions/agent-merge/`

**Interfaces:**
- `TaskState` gains `revoked?: { kind: 'review' | 'security'; head: string; at: string; reason: string }[]`. Absent on old states; never required. `parseStateComment` treats it like the other optional fields: a `revoked` that is not an array of such entries is a `StateCommentError` that names the field, so a mistyped value can never read as "nothing revoked".
- New event `{ kind: 'evidence_revoked'; evidenceKind: 'review' | 'security'; head: string; reason: string }`. It removes every evidence record of that kind whose `head` equals the given one (compared without regard to case), and appends one entry to `revoked`. It is allowed in every status except `done` and `cancelled`.
- `evidence_added` for `review` or `security` with a `head` that has a `revoked` entry of the same kind throws: `commit <short sha> got a "changes" verdict (<reason>); push a fix and have the new head reviewed`.
- `evidenceRevoke(ctx, issue, input: { kind: 'review' | 'security'; pr: number; reason: string }): Promise<TaskState>` in `src/commands/evidence.ts`, registered as `sdlc evidence revoke <issue> --kind <review|security> --pr <number> --reason <text>`. It reads the PR's current head the way `evidenceAdd` does, refuses an empty reason, and prints the state line. When nothing was recorded for that head it still records the revocation, so a later `evidence add` for it is refused. When auto-merge is already on for the PR, its output ends with `auto-merge is on: run "gh pr merge --disable-auto <number>"`.
- `templates/instructions/block.md`: the sentence "Record nothing for `Verdict: changes`: fix it and have the new head reviewed." becomes "For `Verdict: changes` run `sdlc evidence revoke <issue> --kind review --pr <number> --reason \"<one line>\"`, fix it and have the new head reviewed." The security sentence gets the same command with `--kind security`. No other line of the block changes. `templates/skills/sdlc-delivery/SKILL.md`, step 2 of the review procedure: "For `Verdict: changes` record nothing" becomes "For `Verdict: changes` record nothing, and when evidence is already recorded for that commit, revoke it with `sdlc evidence revoke <issue> --kind review --pr <number> --reason \"<one line>\"`". The execution skill is not changed: it covers the first review of a head, where nothing is recorded yet.

- [ ] **Step 1: Write the failing state-machine tests**

```ts
it('removes the review evidence of the revoked head and refuses it afterwards', () => {
  let state = apply(base, { kind: 'evidence_added', evidenceKind: 'review', ref: 'r1', head: HEAD_A });
  state = apply(state, { kind: 'evidence_revoked', evidenceKind: 'review', head: HEAD_A.toUpperCase(), reason: 'second review found a lost update' });
  expect(state.evidence.filter(e => e.kind === 'review')).toEqual([]);
  expect(state.revoked).toEqual([{ kind: 'review', head: HEAD_A.toUpperCase(), at: NOW, reason: 'second review found a lost update' }]);
  expect(() => apply(state, { kind: 'evidence_added', evidenceKind: 'review', ref: 'r2', head: HEAD_A })).toThrow(/got a "changes" verdict/);
  expect(apply(state, { kind: 'evidence_added', evidenceKind: 'review', ref: 'r3', head: HEAD_B }).evidence).toHaveLength(1);
});
```

Also: security evidence of the same head stays when only review is revoked, and the other way round; evidence of another head stays; a state without `revoked` behaves as today (every existing test still passes unchanged); the event is refused on a done and on a cancelled task; a state with `revoked` survives the state comment round trip unchanged.

- [ ] **Step 2: Run them and see them fail**

Run: `npx vitest run tests/core/stateMachine.test.ts`
Expected: FAIL, the event kind is unknown.

- [ ] **Step 3: Implement the field, the event and the refusal**

- [ ] **Step 4: Write the failing gate and command tests**

  - `tests/core/mergeGates.test.ts`: pass then revoke on one head: the review gate is missing; revoke then a pass on a new head: the gate is met; the same two cases for a PR that touches a security path and `security` evidence.
  - `tests/commands/evidence.test.ts`: `evidence revoke` reads the PR head, writes the event, refuses an empty reason and a PR that does not link the task; `evidence add` for the revoked head is refused and writes nothing.

- [ ] **Step 5: Implement `evidenceRevoke` and its registration; change the two sentences of the instruction block; change the sentence of the delivery skill; regenerate the golden files of `tests/golden/instructions/agent-merge/` the way the golden tests document; add the `revoked` cases to `tests/core/stateComment.test.ts`**

- [ ] **Step 6: Run the three checks and commit**

```bash
npm run typecheck && npm test && npm run build
git add -A src/core src/commands/evidence.ts templates tests
git commit -m "fix: a changes verdict revokes the review evidence of its commit (#62)"
```

---

### Task 2: G2, G3, G0 and the docs

**Files:**
- Modify: `src/hooks/policy.ts`, `src/core/prBody.ts`, `sdlc.config.yaml`, `docs/guide/cli-reference.md`, `docs/guide/control-and-safety.md`, `CHANGELOG.md`
- Test: `tests/hooks/policy.test.ts`, `tests/core/prBody.test.ts`, `tests/core/mergeGates.test.ts`

**Interfaces:**
- `isOwnerMergePath(relPath)` in `src/hooks/policy.ts` is also true, without regard to case, for: anything under `.sdlc/agents/custom/`; a file named `CLAUDE.md`, `AGENTS.md` or `GEMINI.md` in any directory; anything under `.claude/agents/`, `.claude/skills/`, `.codex/agents/`, `.gemini/agents/`, `.gemini/commands/` and `.agents/skills/`. `isProtectedPath` is not changed: agents may still edit these files; only merging them is the owner's.
- `parsePrBody(body)` in `src/core/prBody.ts` reads `Related to`, `Scope:` and `Targets:` only from text outside fenced code blocks (backtick and tilde fences of three or more, closed by a fence of the same character and at least the same length, an unclosed fence running to the end) and outside HTML comments (an unclosed one running to the end). Everything else about the parser stays.
- `sdlc.config.yaml`, `merge.risk_paths` gains: `templates/**`, `CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `.claude/agents/**`, `.claude/skills/**`, `src/config/**`, `src/render/**`, `src/engine/**`, `src/core/mergeGates.ts`, `src/core/stateMachine.ts`, `src/core/approvals.ts`, `src/core/promptProof.ts`, `src/core/pendingDecision.ts`, `src/core/ready.ts`, `src/core/prBody.ts`, `src/core/gate.ts`, `src/commands/merge.ts`, `src/commands/approve.ts`, `src/commands/evidence.ts`, `src/commands/review.ts`, `src/commands/gate.ts`. `security_paths` is not changed.

- [ ] **Step 1: Write the failing tests**

  - `tests/hooks/policy.test.ts`: each new path, in lower and mixed case and with `./` in front, is an owner-merge path; `src/a.ts`, `docs/x.md` and `.claude/other/file.md` are not; `isProtectedPath('.sdlc/agents/custom/final-reviewer.md')` is still false.
  - `tests/core/mergeGates.test.ts`: a PR whose files include `.sdlc/agents/custom/final-reviewer.md`, and one that includes `.claude/agents/sdlc-reviewer.md`, each get an owner reason; a PR without such a file gets the same result as before.
  - `tests/core/prBody.test.ts`, one table of hostile bodies: `Scope: partial`, `Targets: npm` and `Related to #1` inside a backtick fence, a tilde fence, a fence that is never closed, a fence nested in a longer one, an HTML comment over several lines and one that is never closed. In every case the forged line is ignored and the real lines outside are read. A body with only the plain forms used today parses to the same result as before (keep the existing tests unchanged).

- [ ] **Step 2: Run them and see them fail**

Run: `npx vitest run tests/hooks/policy.test.ts tests/core/prBody.test.ts tests/core/mergeGates.test.ts`

- [ ] **Step 3: Implement both changes**

- [ ] **Step 4: Add the risk paths to `sdlc.config.yaml`** and check the file with `sdlc config validate` (prints `Config OK`).

- [ ] **Step 5: Docs.** `docs/guide/cli-reference.md`: `sdlc evidence revoke`. `docs/guide/control-and-safety.md`: the three behaviour changes in one short section each. `CHANGELOG.md` under `Unreleased`, section `Fixed`: three lines, and under `Changed` one line that role, instruction and skill files are now always the owner's merge.

- [ ] **Step 6: Run the three checks and commit**

```bash
npm run typecheck && npm test && npm run build
git add -A src tests sdlc.config.yaml docs CHANGELOG.md
git commit -m "fix: role files are the owner's merge; fenced text cannot forge PR control lines (#62)"
```

---

## Progress

The work index of this task (kept here, so the touch list stays inside its limit).

- 2026-12-14: diagnosis approved by the owner; this plan published for approval.
- 2026-12-14: plan approved by the owner; task pulled.
- Task 1 done (66144e9, 88e8e5f): `revoked` in the task state, the event `evidence_revoked`, `sdlc evidence revoke`, the two sentences of the instruction block and the delivery skill. Task review: approved.
- Task 2 done (3c6480b, 3ea6c35, c236be0, 1ee6c19): owner-merge paths for role, instruction and skill files; PR body control lines outside fences and comments; this repository's risk paths; docs.
- The plan missed files. The owner decided in the session (the question is on issue #62) that these join the pull request although they are outside the touch list: `README.md`, `templates/skills/sdlc-execution/SKILL.md`, `docs/guide/task-lifecycle.md`, `tests/commands/merge.test.ts`, `docs/guide/configuration.md`, `docs/threat-model.md`. Addendum (55dd0e8, 68465f5): one wording for a `Verdict: changes` and one owner-merge list on every surface; role directories at any depth; a control line starts its own line.
- Task review of Task 2 found one important problem: four constructions where GitHub shows a forged control line as code and the scan still read it. Fix round 1 (463b9ec, e06031f): the scan hides the rest of the body when a fence or a comment is not plainly formed; a symlinked role directory is the owner's merge; the security revoke in the execution skill.
- Known limits, in the docs: raw HTML that shows text as code or hides it and inline code spans over several lines are not recognised by the scan. The repository's own rendered files keep the old text until the owner runs `sdlc upgrade`.
- Final review and security review of 6474d20 (both by reviewers that wrote none of the code): G1 sound; findings on G2 and G0; G3 not converged after three review rounds (a line scan cannot match GitHub's Markdown renderer, and its fail-closed state changed what an owner command on a PR counts for).
- The owner decided in the session (the question is on issue #62) that G3 leaves this task. `src/core/prBody.ts` and its test are back at the default branch's version, the docs no longer describe a scan, and backlog task #69 holds G3. Acceptance line 4 of the Ready block below and the G3 parts of this plan (the Architecture line, Task 2's `parsePrBody` interface and tests) are therefore not delivered here.
- Final fix wave (49c3b96, 9cf673e, d89ee4d, b96892a, f033255): G3 taken out; owner-merge paths fold Unicode case and match a harness root replaced by a link; 16 more control files on this repository's risk paths; `evidence revoke` checks its reason (one line, at most 300 characters), adds no second entry for the same commit and names the commit it revoked.
- Re-review of ce5bf96: final review `Verdict: ready`; security review one important finding left (risk and security paths are matched without Unicode folding, so `package.jſon` was nobody's path).
- Second round (6a3c518): a path that a case-folding file system would open under another name, a path with a Windows short-name segment and `.github/workflows` as one path are the owner's merge; the revoke reason refuses every control and format character.
- Re-review of b758b07: final review `Verdict: ready`; security review one important finding left (risk and security paths are matched with exact case, so `Package.json` was nobody's path). The fix belongs in `src/core/mergeGates.ts`, which this plan froze; the owner allowed that file for this one change (the question is on issue #62).
- Third round (8f26926): `matchingFiles` also matches a path against the risk and security paths after case folding. The plan's `touch` list is still matched exactly.
- Next: gate run, re-review of the third round, pull request, handoff to the owner (this pull request is the owner's merge).

## Ready block

```sdlc-ready
acceptance:
  - after sdlc evidence revoke for a pull request's head commit the review gate of that commit is not met and sdlc evidence add refuses new evidence of that kind for it, while a new commit can be reviewed and merged
  - a task state written by kit 0.6.0 reads and behaves as before
  - a pull request that changes .sdlc/agents/custom or a rendered instruction, role or skill file gets an owner reason from sdlc merge
  - Related to, Scope and Targets inside a fenced block or an HTML comment of a pull request body are ignored, and the plain forms parse as before
  - this repository's merge.risk_paths list the kit's control files
  - the instruction block tells the agent to revoke evidence on a changes verdict, and the golden files match
touch:
  - src/core/types.ts
  - src/core/stateMachine.ts
  - src/core/stateComment.ts
  - src/commands/evidence.ts
  - src/hooks/policy.ts
  - src/core/prBody.ts
  - templates/instructions/block.md
  - templates/skills/sdlc-delivery/SKILL.md
  - tests/golden/instructions/agent-merge/**
  - tests/core/stateMachine.test.ts
  - tests/core/stateComment.test.ts
  - tests/core/mergeGates.test.ts
  - tests/commands/evidence.test.ts
  - tests/hooks/policy.test.ts
  - tests/core/prBody.test.ts
  - sdlc.config.yaml
  - docs/guide/cli-reference.md
  - docs/guide/control-and-safety.md
  - CHANGELOG.md
  - docs/superpowers/plans/2026-12-14-guard-fixes.md
tests: [unit, integration]
targets: [npm]
risk: high
size: M
```
