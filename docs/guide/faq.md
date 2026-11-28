# FAQ and troubleshooting

Answers to the questions and problems you are most likely to meet, including the ones we hit while making this guide. The full table of `doctor` checks and their fixes is in [INSTALL.md, Troubleshooting](../../INSTALL.md#troubleshooting-and-limits).

## Approvals

### Claude Code says "Unknown command: /approve"

Claude Code treats a prompt that starts with `/` as one of its own slash commands. Type the command with a leading space: ` /approve`. The prompt hook reads the first non-empty line, so it still sees `/approve`.

Two more conditions apply:

- The session must be on the task's branch, usually in its worktree. The hook records the approval on the task of the *current branch*. From `main` it finds no task.
- The hook needs GitHub. If it prints that it did not record the approval (for example no task on the branch, GitHub unreachable, or the `gh` login is not one of the `owners`), approve with a comment on the issue instead.

Making this smoother is tracked in [issue #12](https://github.com/SobSoft-s-r-o/agentic-sdlc-kit/issues/12).

### My `/approve` comment was refused or marked "unverified"

The agent's `gh` runs under your own account, so the kit cannot tell your comment from the agent approving itself. In `enforce` mode it is refused; in `observe` mode it is recorded as unverified. Give the agent its own account under `agents:`, or approve from the prompt as above. See [Owner and agent accounts](control-and-safety.md#owner-and-agent-accounts).

### My comment on the PR was ignored

A command on a PR counts only while the PR body links that one task (`Related to #<n>`) and has not been edited since your comment. Post it again after the body is final, or comment on the issue. An edited comment never counts, and an approval must be newer than the phase result it approves: if the agent published the phase again, approve again. Commands in a review body or an inline review comment are never read. Use a plain comment.

## Tasks and the board

### `task new` failed half-way

GitHub sometimes answers a board write with a temporary conflict. The issue may already exist without its task state. Adopt it rather than creating a second one:

```sh
npx --no-install sdlc task new --issue <n> --type <type> --summary "<one line>"
```

### `reconcile` says "state of #N changed since it was read"

Two reconciles ran at once, for example yours and the one the `post-merge` hook started in the background after a pull. The state is protected against concurrent writes, so one of them gives up. Run `sdlc reconcile` again: it is idempotent and reports `0 action(s)` once everything is applied.

### I moved a card by hand and it jumped back

The board is a projection of the state comment. The next write or reconcile puts the card where the state says. Change the state with `sdlc` instead, for example with `task checkpoint --status blocked`.

### The status columns are in an odd order

GitHub keeps the built-in Todo, In Progress and Done first, and appends the kit's statuses after them. Drag the columns into the order you like. `sdlc` matches options by name, not position.

### `sdlc status` lists an orphan worktree

The task is done but its worktree is still there. Run `npx --no-install sdlc worktree finish <issue>` from the main checkout.

### `worktree finish` printed "main checkout not updated: it has changes"

The worktree and branch were removed, but the main checkout was not fast-forwarded, because it has uncommitted changes or is not on the default branch. Commit or stash them, then `git pull`. (If it refused completely, check that you are not standing inside the worktree.)

## Hooks and modes

### The hooks do not seem to run

1. Is `.sdlc/hooks/run.sh` committed with mode 100755? A clone or worktree without it runs no hooks (`doctor`: `hooks.<harness>`).
2. Does `git config core.hooksPath` print `.sdlc/githooks`? It is local config, set once per clone.
3. Did you trust the project in the harness? Claude Code asks once; Codex needs `/hooks` approval; Gemini CLI needs a trusted folder.
4. Is a switch turning them off (`disableAllHooks`, `[features] hooks = false`, `hooksConfig.enabled: false`)? `doctor` checks this (`hooks.switches`).

Then, in `enforce`, ask the agent to run `npx --no-install sdlc config set mode observe --dry-run`. It must be refused.

### Nothing is blocked

`observe` mode only warns. Switch to `enforce` (as an owner). The secret guard blocks in both modes.

### I see "sdlc: hook skipped: …"

A hook failed on its own, for example because it could not find `sdlc` or GitHub was slow, so it let the action through. The hooks fail open by design. Check `doctor`.

### "Queued for sync: 0 write(s), 2 gap(s)"

Commands or gaps are waiting to be written to GitHub, usually after a network problem. Run `npx --no-install sdlc sync`. Session start also starts one in the background.

## Secrets

### My commit was blocked by the secret guard

It found a credential or a credential-like file name. Remove it, rotate the secret if it was real, and never use `--no-verify`. If it is a false positive, put `sdlc:allow-secret` on the line or add the printed fingerprint (quoted) to `secrets.allow`.

### The hook says the secret guard is NOT active

The git hooks cannot find `sdlc`. Install the dev dependency (`npm install --save-dev agentic-sdlc-kit@<version>`) or a global install.

## Harnesses

### Does it work with Codex and Gemini CLI?

Yes. The same code renders their instructions, roles, hooks and MCP config. This guide's demo used Claude Code. What differs, from the code and INSTALL.md:

- **Codex** loads project hooks and `.codex/config.toml` only after you trust the project, and each hook after you approve it in `/hooks`. An upgrade can require a new review.
- **Gemini CLI** loads project hooks only in a trusted folder. Hooks are not supported on Windows.
- Neither has default models. Set `models.codex` or `models.gemini` to pin them.
- Any other agent that reads `AGENTS.md` (`agents-md`) gets the instructions only, with no hooks.

### Can the agent run another AI tool as a helper?

No. Launching `claude`, `codex`, `gemini`, `aider` and the like is a rule breach. The agent uses its own harness's subagents.

## Upgrading and uninstalling

**Upgrade:** set `kit_ref` to the new version, move the dev dependency to it, then run `npx --no-install sdlc upgrade --dry-run` and `npx --no-install sdlc upgrade`. Commit through a task PR. Your edits outside the managed blocks and your custom roles are kept.

**Uninstall:** `npx --no-install sdlc uninstall --dry-run`, then `npx --no-install sdlc uninstall`. This removes the managed files and the git hooks path. Your config, custom roles and edited files stay. The board, labels, issues and protections stay on GitHub. Remove the dev dependency yourself, and re-add any `.gitignore` lines you need.

## About this guide

The guide lives in the kit's repository under `docs/guide/` and is copied to the GitHub wiki for each release. If the two differ, the repository is current.

Back to [Overview](index.md)
