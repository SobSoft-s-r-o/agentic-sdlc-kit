# FAQ and troubleshooting

Answers to the questions and problems you are most likely to meet, including the ones we hit while making this guide. The full table of `doctor` checks and their fixes is in [INSTALL.md, Troubleshooting](../../INSTALL.md#troubleshooting-and-limits).

## Approvals

### How do I approve a phase, accept a result or confirm a run?

Write it in the agent's session in your own words, in any language: "schvaľujem", "ok, go ahead", "looks good, continue". When a decision waits for you, the prompt hook tells the agent which task it is and how to record it, and the agent records it only if your message is a plain yes. You can also type `/approve`, `/accept` or `/ran`, or `/cancel <reason>`; the hook records those itself. Which task a decision goes to depends on the branch the session is on (see the next question). When no session is open, comment `/approve` on the issue instead. An approval given in words is recorded as `prompt-judged`, and the issue quotes what you wrote (the first 280 characters, normalised), so you can see what was taken for your yes.

### I am not on the task's branch. Which task does my approval go to?

On a task branch (`task/<n>-…`) the hook looks only at that branch's task: a bare `/approve` goes to it, and a free-text "ok" for another task gets no reminder for that task. On any other branch, `main` included, it reads the board and takes the one task that waits for you; when several wait it adds one line per task, a typed command records nothing and the agent asks which one: answer `/approve 11` or "schvaľujem #11". To decide another task from a task branch, name it: `/approve 11` works from any branch. Words after the number are ignored (`/approve 11 thanks` approves #11), but a number the hook cannot read (`/approve 11a`, `/approve #0`) records nothing: it never falls back to another task. The board is read for at most 6 seconds; when it does not answer in time, a typed command records nothing and the hook asks you to name the task. `/cancel <reason>` is the exception: it applies to the task of the branch only, never to one picked from the board, because cancelling a guessed task is destructive.

### The agent asked me to write a phrase instead of recording my answer. Why?

It was not 100 % sure that your message was an unconditional approval. A condition ("ok, but change X"), a question, a request for changes, a quote or a mixed answer is not an approval, so nothing is recorded and the agent asks again with the exact phrase in quotes, in your language, for example: write "schvaľujem" to approve the design of #11. Write that phrase and it is recorded.

### Claude Code says "Unknown command" when I type `/approve`.

`sdlc init` and `sdlc upgrade` register `/approve`, `/accept`, `/ran` and `/cancel` as Claude Code skills (and as Gemini CLI commands), so that the harness delivers the line to the hook instead of answering itself. Run `sdlc upgrade` to write them. Codex has no commands of this kind: write your decision in words.

### The hook said it did not record my approval

It says why: no task on the branch, GitHub unreachable or too slow, or the `gh` login is not one of the `owners` while several are configured. Write your decision again once the cause is gone, or name the task (`/approve 11`). When no session is open, comment `/approve` on the issue.

### My `/approve` comment was refused or marked "unverified"

The agent's `gh` runs under your own account, so the kit cannot tell your comment from the agent approving itself. In `enforce` mode it is refused; in `observe` mode it is recorded as unverified. Give the agent its own account under `agents:`, or decide in the agent's session as above. See [Owner and agent accounts](control-and-safety.md#owner-and-agent-accounts).

### My comment on the PR was ignored

A command on a PR counts only while the PR body links that one task (`Related to #<n>`) and has not been edited since your comment. Post it again after the body is final, or comment on the issue. An edited comment never counts, and an approval must be newer than the phase result it approves: if the agent published the phase again, approve again. Commands in a review body or an inline review comment are never read. Use a plain comment.

## Tasks and the board

### `task new` failed half-way

GitHub sometimes answers a board write with a temporary conflict. The issue may already exist without its task state. Adopt it rather than creating a second one:

```sh
npx --no-install sdlc task new --issue <n> --type <type> --summary "<one line>"
```

### `task new --group` created the task but not the link

The task exists and is tracked. Only the link to the group failed, for example because the group is closed or is not a feature group, and the error says why. Fix the cause, then link the task by hand:

```sh
npx --no-install sdlc group add <group> <issue>
```

### A feature group I closed was reopened

A group stays open until every member is done or cancelled and at least one is done. `sdlc reconcile` reopens a closed group that has a member that is not done, and posts a comment that names it. Finish or cancel the member, or take it out of the group with `sdlc group remove <group> <issue>`. Then `reconcile` closes the group itself.

### `sdlc release plan` exits 1

The release is held. A feature group that is not finished has a merged member that does not say `inert: true` in its stored Ready record, so its code could reach users before the group is complete. The output names the group and the members. The member that wires the group in (`inert: false`) holds the release until every other member is merged or cancelled, so finish the group, then run the plan again. Nothing was written while it was held.

### The release PR was merged and no tag appeared

The tag job refuses a PR it cannot trust, tags nothing and fails: open the failed run of the workflow, which names the reason (the kit's own job also comments on the PR; the snippet in [Releases](releases.md#after-the-merge-the-tag-and-the-release) does not). The usual cause is a stale candidate: the default branch moved after `sdlc release candidate` built the PR, so the first parent of the merge commit is not the `Base:` commit of the PR body. Nothing is tagged. Run `sdlc release candidate` again, which builds a new candidate on the current default branch, and merge that. Other causes it names: the version file at the merge commit does not say the version of the branch, or a branch named like the tag exists. A rebase merge of a release PR with several commits always fails the first-parent rule: use a merge commit or a squash.

### `sdlc release candidate` says `.worktrees/release` is left from an earlier run

A failed run could not remove its worktree. Check it with `git -C .worktrees/release status`, then remove it with `git worktree remove .worktrees/release` (the command names both), and run the candidate again. If git refuses because setup or the gate left files in it, removing it with `--force` is your decision; the command never forces. A local branch `release/v<version>` left by a failed push is reset when it holds only the command's own commits; one with any other commit is refused: push it or delete it yourself.

### `reconcile` says "state of #N changed since it was read"

Two reconciles ran at once, for example yours and the one the `post-merge` hook started in the background after a pull. The state is protected against concurrent writes, so one of them gives up. Run `sdlc reconcile` again: it is idempotent and reports `0 action(s)` once everything is applied.

### I moved a card by hand and it jumped back

The board is a projection of the state comment. The next write or reconcile puts the card where the state says. Change the state with `sdlc` instead, for example with `task checkpoint --status blocked`.

### The status columns are in an odd order

GitHub keeps the built-in Todo, In Progress and Done first, and appends the kit's statuses after them. Drag the columns into the order you like. `sdlc` matches options by name, not position.

With a `flow` block the Backlog column is one of them. On a board that already has the other statuses, `sdlc board ensure` adds Backlog after the options the board has, so it comes last. Drag it to the left, before Ready, or wherever you want the work to start.

### `sdlc status` lists an orphan worktree

The task is done but its worktree is still there. Run `npx --no-install sdlc worktree finish <issue>` from the main checkout.

### `worktree finish` printed "main checkout not updated: it has changes"

The worktree was removed (and the branch too, unless the output says it was kept), but the main checkout was not fast-forwarded, because it has uncommitted changes or is not on the default branch. Commit or stash them, then `git pull`. (If it refused completely, check that you are not standing inside the worktree.)

### `worktree finish` kept the branch

The output has a line that starts `branch task/<issue>-<slug> kept:`. The command did not fail. The worktree is removed, but `git branch -d` refused to delete the branch, and `finish` never forces it.

Usually the branch has commits that are missing from the ref git compares it with: the branch's upstream while that ref exists, otherwise `HEAD` of the main checkout. The line counts those commits and names the ref, for example `it has 2 commits that are not in origin/main`. git checks only that ref. So a branch pushed in full with `git push -u`, which makes its remote branch the upstream, is deleted even when nothing was merged into the default branch.

The line then says how the task stands (`main` stands for your default branch):

| The line goes on | What it means |
|---|---|
| `and #<issue> was cancelled` | The task was cancelled. |
| `and #<issue> was accepted without a merged PR` | An owner decision ended the task, and no merge is on record. |
| `and #<issue> was accepted with no final PR merged since the reopen` | An owner decision ended a reopened task. A partial PR, or a PR from before the reopen, may have merged. |
| `though #<issue> has a merged PR (a squash or rebase merge leaves the original commits out)` | git compared with `origin/main`, fetched in this run. You can expect this after a squash or rebase merge, but it does not prove that these commits were in the merged PR. |
| `though #<issue> has a merged PR (origin/main was not fetched in this run, so it may be out of date)` | The line `main checkout not updated: …` says why. Run `git fetch origin main` before you look at the commits. |
| `though #<issue> has a merged PR`, with no brackets after it | git compared with another ref, for example the task's own remote branch (you have commits you did not push) or `HEAD` of the main checkout. |

A line that says `git branch -d refused (…)` quotes git instead: it refused for another reason, or the commits could not be counted.

What to do, from the main checkout:

1. Look at the commits. Use the ref the line names, or `HEAD` for `HEAD of the main checkout`: `git log origin/main..task/<issue>-<slug>`. A line that quotes git (`git branch -d refused (…)`) names no ref. For such a line the ref is `HEAD`, unless the branch has an upstream whose ref exists: git then compares with the upstream, so use that. Resolve what git reports in the brackets, too.
2. To keep the work, push the branch: `git push -u origin task/<issue>-<slug>`. After that, `git branch -d task/<issue>-<slug>` deletes the local branch.
3. To drop the work, the owner runs `git branch -D task/<issue>-<slug>`. This discards the commits that exist only on that branch. It is the owner's decision, and the agent never runs this command.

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
