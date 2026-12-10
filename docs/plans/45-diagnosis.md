## Debugging: a session started in a task worktree loses its hooks after `worktree finish`

### Goal
A session started in a task worktree must keep working after the task finishes and its worktree is removed. Moving from one worktree to the next is the normal flow.

### Symptom
A session started in `.worktrees/42-…` ran `sdlc worktree finish 42` from the main checkout after PR #43 merged. After that:
- no hook gave any context, and the owner's `/approve 44` was not recorded;
- the app could not reopen the session, because its working folder was gone.

### Root cause
1. **The hook command needs the project directory to exist.** Claude Code runs every kit hook as
   `"$(cd "${CLAUDE_PROJECT_DIR:-.}" && git rev-parse --show-toplevel)/.sdlc/hooks/run.sh" claude <event>` (`src/render/hooks.ts`, `hookCommand`).
   `CLAUDE_PROJECT_DIR` is fixed when the session starts. Once that folder is removed, `cd` fails, the root is empty and the shell looks for `/.sdlc/hooks/run.sh`. The hook fails before the kit runs, so nothing is logged and the agent gets no `sdlc:` line.
   Reproduced: with a missing `CLAUDE_PROJECT_DIR` the root is empty. Walking up to the nearest existing parent gives the main checkout.
2. **The hook's own checkout lookup has the same hole.** `anchorCheckout` (`src/commands/hook.ts`) tries the payload `cwd`, then `CLAUDE_PROJECT_DIR`. When both point at the removed folder, nothing resolves, and a prompt or session-start event is skipped as "not inside a git repository".
3. **`worktree finish` cannot see the session's folder.** Its guard compares only the command's own working directory with the worktree (`src/commands/worktree.ts`). The agent ran it from the main checkout, so the guard passed. `CLAUDE_PROJECT_DIR` reaches hooks, not the agent's shell, so the check belongs in the pre-tool hook.

### Decision (proposed fix)
- **A. Hook command finds the nearest existing directory.** `hookCommand` for Claude walks up from `CLAUDE_PROJECT_DIR` to the first directory that exists, then runs `git rev-parse --show-toplevel`. A removed `.worktrees/<n>-…` resolves to the main checkout. The current command goes into the list of earlier commands, so `sdlc upgrade` replaces it and `doctor` still recognises it.
- **B. `anchorCheckout` does the same.** The payload `cwd` and the project directory each resolve through their nearest existing parent, so a prompt in such a session still reaches the main checkout's config and board, and `/approve <n>` is recorded.
- **C. The pre-tool hook warns before the session's own worktree goes.** On a shell command `sdlc worktree finish <n>` whose worktree holds `CLAUDE_PROJECT_DIR`, the hook allows the command and adds a note: this session was started in that worktree; after the removal it keeps working from the main checkout, but the app cannot reopen it, so continue the next task in a new session in its worktree. No block in any mode, because this is the normal flow.
- **D. Documentation.** The worktree section of the rendered instructions and the `sdlc-delivery` skill say the same in one line. The `/approve` skill says: when no `sdlc:` line came, the hook did not run; check the session's folder and use the comment route.

### Alternatives considered
- **Refuse `finish` while a session lives in the worktree.** Rejected: it blocks the normal flow, and the kit cannot tell whether that session is still open.
- **Have `finish` leave an empty folder behind.** Rejected: it hides the problem and leaves clutter in `.worktrees/`.
- **Start sessions in the main checkout only.** Rejected: the owner works in worktree sessions on purpose.

### Scope
`src/render/hooks.ts`, `src/commands/hook.ts` (anchor lookup and the finish note), rendered instructions and skills, the golden files for hook settings, and tests: a hook command with a missing project dir, an anchor lookup from a removed worktree, and the finish note. The app not reopening a session whose folder is gone is outside the kit; the kit only tells the owner.

### Criteria
- With `CLAUDE_PROJECT_DIR` set to a removed worktree, the rendered command finds `.sdlc/hooks/run.sh` of the main checkout.
- A prompt event whose `cwd` and project dir are a removed worktree resolves the main checkout, and a typed `/approve <n>` is recorded.
- `sdlc worktree finish <n>` run from a session started in that worktree gets the note and is not blocked.
- `sdlc upgrade` replaces the old hook command, and `doctor` reports no unknown hook.
- `npm run typecheck`, `npm test` and `npm run build` pass.

### Approval
The owner approves this diagnosis and fix design before planning starts.
