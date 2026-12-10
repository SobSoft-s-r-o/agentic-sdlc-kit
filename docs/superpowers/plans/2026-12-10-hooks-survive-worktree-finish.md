# Hooks survive `worktree finish` Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Claude Code session started in a task worktree keeps its kit hooks after `sdlc worktree finish` removes that worktree, and is told before it happens.

**Architecture:** The Claude hook command resolves the git root from the nearest existing ancestor of `CLAUDE_PROJECT_DIR`, not from the directory itself. The pre-tool hook adds a warning (never a block) when a shell command finishes the worktree that holds the session's project directory. Docs say the same in one line each.

**Tech Stack:** TypeScript, vitest, POSIX `sh` for the rendered hook command.

**Spec:** `docs/plans/45-diagnosis.md` (debugging, approved).

## Correction to the diagnosis

Reading `src/hooks/resolve.ts` showed that `checkoutOf` and `cachedCheckoutOf` already start git in the nearest existing ancestor (`nearestDirectory`). So decision **B** needs no code: once the hook command reaches `run.sh`, a removed `.worktrees/<n>-…` already resolves to the main checkout. The only cause of the lost hooks is the shell command (root cause 1). Task 2 pins B with a regression test instead of changing it.

## Global Constraints

- The rendered command is POSIX `sh`, quoted for a root with spaces, and stays one line.
- The command for Codex and Gemini does not change.
- Never block `sdlc worktree finish` for this reason, in any mode: it is the normal flow.
- Issue, PR, comments and docs in English.

## Review Focus

- `CLAUDE_PROJECT_DIR` unset: the command must behave as today (starts from `.`).
- `CLAUDE_PROJECT_DIR` with spaces in the path: still resolves (Task 1 test uses a path with a space).
- An install made with the 0.5.x command: `upgrade` replaces it and `isKitHookItem` still recognises it (Task 1).
- `sdlc worktree finish 4` must not warn a session in `.worktrees/45-…` (prefix `45-` vs `4-`; Task 3 test).
- A session whose project dir is the main checkout gets no warning (Task 3 test).

---

### Task 1: Hook command walks up to an existing directory

**Files:**
- Modify: `src/render/hooks.ts` (`hookCommand`, `LEGACY_COMMANDS`)
- Modify: `tests/render/hooks.test.ts`, golden files under `tests/golden/hooks/**/.claude/settings.json`
- Modify: this repo's `.claude/settings.json` (regenerated, not hand-edited)

**Interfaces:**
- Produces: `hookCommand('claude', event)` returns
  `"$(d="${CLAUDE_PROJECT_DIR:-.}"; while [ ! -d "$d" ]; do d=$(dirname "$d"); done; cd "$d" && git rev-parse --show-toplevel)/.sdlc/hooks/run.sh" claude <event>`

- [ ] **Step 1: Write the failing tests** in `tests/render/hooks.test.ts`:
  - `hookCommand('claude', 'prompt')` equals the string above (update the existing expectation at line 60 and the helper at line 48).
  - `it('the claude command finds the git root when CLAUDE_PROJECT_DIR was removed')`: in a temp git repo whose path contains a space, take the `$(…)` part of `hookCommand('claude', 'prompt')`, run it with `sh -c 'printf %s "$(…)"'` and `CLAUDE_PROJECT_DIR=<repo>/.worktrees/42-gone/sub`; expect stdout to be the repo's real path. Same with `CLAUDE_PROJECT_DIR` unset and `cwd` = repo.
  - `isKitHookItem` is true for the 0.5.x command `"$(cd "${CLAUDE_PROJECT_DIR:-.}" && git rev-parse --show-toplevel)/.sdlc/hooks/run.sh" claude prompt`.
- [ ] **Step 2: Run** `npx vitest run tests/render/hooks.test.ts` — expected FAIL on the new command.
- [ ] **Step 3: Implement**: change the claude `root` in `hookCommand`; add the 0.5.x claude commands (all three events) to `LEGACY_COMMANDS`, keeping the older `git rev-parse` ones; update the doc comment to say why the command walks up (a session whose folder was removed by `worktree finish`).
- [ ] **Step 4: Run** `npx vitest run tests/render` — PASS after regenerating golden files the way the golden test describes.
- [ ] **Step 5: Regenerate** this repo's `.claude/settings.json` with `npm run build && node dist/cli.js upgrade`; check that `git diff` shows only the three hook commands changing (revert anything else the upgrade touched and note it in the index).
- [ ] **Step 6: Commit** `fix: the claude hook command survives a removed project directory (#45)`.

### Task 2: Regression test for the anchor checkout of a removed worktree

**Files:**
- Test: `tests/commands/hook.test.ts`

**Interfaces:**
- Consumes: the existing hook test harness (`env: { CLAUDE_PROJECT_DIR }` at line 219).

- [ ] **Step 1: Write the test** `it('a prompt from a session whose worktree was removed resolves the main checkout')`: payload `cwd` and `CLAUDE_PROJECT_DIR` both `<main>/.worktrees/42-gone`; prompt `/approve 44` on a task waiting for approval; expect the decision recorded and the `sdlc: recorded the owner's` line.
- [ ] **Step 2: Run** `npx vitest run tests/commands/hook.test.ts` — expected PASS without code changes (proves B). If it fails, stop and report: the diagnosis correction is wrong.
- [ ] **Step 3: Commit** `test: a removed worktree still resolves the main checkout in hooks (#45)`.

### Task 3: Pre-tool warning before finishing the session's own worktree

**Files:**
- Create: `src/hooks/finishNote.ts`
- Modify: `src/commands/hook.ts` (`judgeOther` adds the warning)
- Test: `tests/hooks/finishNote.test.ts`, `tests/commands/hook.test.ts`

**Interfaces:**
- Produces: `finishNote(command: string, projectDir: string | undefined, mainRoot: string): string | undefined` in `src/hooks/finishNote.ts`. It reads `shellWords(command)` and looks for a word list containing `worktree`, `finish`, `<n>` after a `sdlc` word (also behind `npx --no-install` / `npx -y agentic-sdlc-kit@…`). It returns the note when `realPathOf(projectDir)` is `<realPathOf(mainRoot)>/.worktrees/<n>-<anything>` or below it; otherwise `undefined`. `mainRoot` is `dirname(checkout.commonDir)`.
- Note text (exact): `sdlc: this session was started in .worktrees/<dir>, which "sdlc worktree finish <n>" removes. The session keeps working from the main checkout, but the app cannot reopen it later: start the next task in a new session in its worktree.`

- [ ] **Step 1: Write the failing tests** in `tests/hooks/finishNote.test.ts`:
  - project dir `<main>/.worktrees/42-x`, command `sdlc worktree finish 42` → the note with `.worktrees/42-x` and `finish 42`.
  - same with `cd /main && sdlc worktree finish 42 2>&1 | tail -6` and with `npx --no-install sdlc worktree finish 42` → the note.
  - project dir `<main>/.worktrees/45-x`, command `sdlc worktree finish 4` → `undefined`.
  - project dir `<main>` → `undefined`; `projectDir` undefined → `undefined`; `sdlc worktree finish 42 --dry-run` → `undefined` (nothing is removed).
- [ ] **Step 2: Run** `npx vitest run tests/hooks/finishNote.test.ts` — FAIL (module missing).
- [ ] **Step 3: Implement** `finishNote`; in `judgeOther`, for a shell tool, push its result into `warnings` using `CLAUDE_PROJECT_DIR`/`GEMINI_PROJECT_DIR` from `PROJECT_DIR_VARIABLE`.
- [ ] **Step 4: Add** to `tests/commands/hook.test.ts`: a pre-tool Bash payload `sdlc worktree finish 42` with `CLAUDE_PROJECT_DIR` in that worktree, in `enforce` mode → output has the note in `additionalContext` and no block.
- [ ] **Step 5: Run** `npx vitest run tests/hooks tests/commands/hook.test.ts` — PASS.
- [ ] **Step 6: Commit** `feat: warn before worktree finish removes the session's own folder (#45)`.

### Task 4: Docs

**Files:**
- Modify: `templates/instructions/block.md` (Worktrees section), `templates/skills/sdlc-delivery/SKILL.md` (finish paragraph, line 80), `templates/owner-commands/command.md` (line 11), the docs page that lists hook behaviour if it names the command (`grep -rn "CLAUDE_PROJECT_DIR" docs`), `CHANGELOG.md` if the repo keeps one under Unreleased.
- Regenerate: this repo's `CLAUDE.md` block and skills with `node dist/cli.js upgrade`; golden instruction files.

- [ ] **Step 1: Write** in the Worktrees section, after "when run from inside the worktree": `A session started in that worktree keeps working after it is removed, but the app cannot reopen it: start the next task in a new session in its worktree.` Same sentence in the delivery skill.
- [ ] **Step 2: Write** in `command.md`: `If no line starting "sdlc:" came with this prompt, the hook did not run: tell the owner, check that the session's folder still exists, and offer the comment route.`
- [ ] **Step 3: Run** `npx vitest run tests/render` — update golden files; PASS.
- [ ] **Step 4: Commit** `docs: sessions in a finished worktree and a missing hook line (#45)`.

### Task 5: Quality gate

- [ ] **Step 1: Run** `npm run typecheck`, `npm test`, `npm run build` — all pass.
- [ ] **Step 2: Update** `docs/plans/45-index.md`, `sdlc task checkpoint 45`.
