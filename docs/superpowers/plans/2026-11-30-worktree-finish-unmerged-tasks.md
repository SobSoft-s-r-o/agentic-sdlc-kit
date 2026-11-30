# Worktree Finish for Unmerged Tasks Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `sdlc worktree finish` stops counting a merge from before a reopen, says truthfully why it keeps a branch, and the docs describe the rule the code applies.

**Architecture:** Everything stays in `src/commands/worktree.ts`. One state helper decides whether a merge is on record (it is reopen-aware). A second helper names the outcome (merged, cancelled, accepted). When `git branch -d` refuses, two read-only git calls find out what it compared against and how many commits are missing there. The task state schema and the state machine do not change.

**Tech Stack:** TypeScript (Node >= 20), commander, vitest. Tests run real git in throwaway repos (`tests/support/gitRepo.ts`, isolated git config).

**Spec:** the approved diagnosis, the debugging comment on https://github.com/SobSoft-s-r-o/agentic-sdlc-kit/issues/33. Background: `docs/plans/33-index.md`.

## Decisions

1. **Rule after a reopen.** A `PrRecord` holds only `number`, `scope` and `mergeSha`, with no merge time (`src/core/types.ts:55`). The task-level times are `reopenedAt`, set by `reopened` to "now", and `finalMergedAt`, set by a final `pr_merged` to the merge time and deleted by `reopened` (`src/core/stateMachine.ts:249,338-343`). The rule:
   - The task passes if its status is `awaiting_deployment` or `done`. This is unchanged, and it covers cancelled and accepted tasks, including a task that was reopened and then cancelled or accepted again.
   - Otherwise, with no `reopenedAt`: any PR with a `mergeSha`, or a `finalMergedAt`, counts. A merged partial PR on a task that was never reopened keeps working.
   - Otherwise, with a `reopenedAt`: only a `finalMergedAt` later than `reopenedAt` counts. The comparison matters because `reconcile` may record, after a reopen, a merge that happened before it and was never recorded. A partial PR merged after a reopen does not count: no field records when it merged, and adding one would change the state schema, which is outside the spec's scope.
   - Task states from older kits: `reopenedAt` and `finalMergedAt` came in together in commit 102e1ff, and every tag from v0.1.0 to v0.5.1 contains that commit. A state without `reopenedAt` was never reopened, so older states need no special case.
   - Refusal texts. With no reopen, the text stays `#<issue> has no merged PR yet`. After a reopen it is `#<issue> was reopened at <reopenedAt> and no final PR has merged since; a merge from before the reopen no longer counts`.
2. **What a kept branch means.** `git branch -d` compares the branch with its upstream when that ref exists, and with HEAD of the repository it runs in otherwise. `finish` runs it in the main checkout. `worktree start` uses `worktree add -b <branch> <dir> origin/<default>`, and with git's default `branch.autoSetupMerge` that sets the upstream to `origin/<default>`. After `git push -u origin <branch>` the upstream becomes `origin/<branch>`, and `-d` then succeeds even though nothing merged into the default branch: the commits are on the remote. So the note must name the ref that git actually compared against. It must not claim the branch was never merged anywhere, or that it is the only copy. After a refused `-d`, `finish` runs:
   - `git rev-parse --symbolic-full-name <branch>@{upstream}`. On success that full ref is what git compared against. On failure (no upstream, or the upstream ref is gone) git used `HEAD`.
   - `git rev-list --count <ref>..refs/heads/<branch>`. If the count is above 0, the note gives the count and the ref. If the count is 0 or either call fails, `-d` refused for some other reason, and the note quotes git's own reason instead.
   - Label for the ref: the full ref without `refs/remotes/` or `refs/heads/` (for example `origin/main`), or `HEAD of the main checkout`.
   - The note never parses git's localized error text.
3. **Note texts.** `<n commits that are>` is `1 commit that is` or `N commits that are`.
   - Cancelled (`outcome === 'cancelled'`), checked first: `branch <branch> kept: it has <n commits that are> not in <ref>, and #<issue> was cancelled; push the branch to keep the work, or delete it yourself`
   - Accepted without a merge (no merge on record per Decision 1, status not `awaiting_deployment`, not cancelled). `accepted` is the only transition that completes a task without a merge: `confirmed_ran` needs `finalMergedAt`, and `targets_deployed` needs `awaiting_deployment`. Text: `branch <branch> kept: it has <n commits that are> not in <ref>, and #<issue> was accepted without a merged PR; push the branch to keep the work, or delete it yourself`
   - Merged (anything else), when the ref is `refs/remotes/origin/<default>`: `branch <branch> kept: it has <n commits that are> not in origin/<default>, though #<issue> has a merged PR (a squash or rebase merge leaves the original commits out); check it and delete it yourself`
   - Merged, when the ref is anything else: `branch <branch> kept: it has <n commits that are> not in <ref>, though #<issue> has a merged PR; check it and delete it yourself`
   - Fallback: `branch <branch> kept: git branch -d refused (<first line of git's reason>); check it and delete it yourself`
4. **Dry run.** The output does not change: the plan still lists `git branch -d <branch>`. Predicting a refusal would need the same reads against refs the real run may first fetch, and a refused `-d` loses nothing, because the real run reports it. `--json` gets no new field: `notes` already carries the text.
5. **Golden files.** They are rewritten by the test helper, not by a script: `UPDATE_GOLDEN=1 npx vitest run tests/render` (`tests/support/golden.ts`, CONTRIBUTING.md). No test compares this repository's own managed files (`CLAUDE.md`, `.claude/skills/...`) with the templates. Release commits regenerate them with the `kit_ref` pin (for example 3f023f0), and the instruction block says to leave them alone. Do not edit them in this task.
6. **CHANGELOG.** Each change gets an entry under `## [Unreleased]`, naming its issue (see #15 and #24). Add a `### Fixed` entry in Task 3.

## Global Constraints

- Scope: `worktree finish`, its tests, and the texts that describe it. Those texts are the instruction block template, the delivery skill template and their goldens, `INSTALL.md`, `README.md`, `docs/guide/` and `CHANGELOG.md`. No change to `status`, `doctor`, the state machine, `TaskState` or `PrRecord`. No new flag or config key.
- Do not edit this repository's managed files (`CLAUDE.md`, `AGENTS.md`, `.claude/skills/**`, `.agents/**`, `.sdlc/manifest.json`).
- `finish` never runs a forced or pruning git command. The two new git calls are read-only, and the test helper `expectNoDestructiveGit` must keep passing.
- Quality gate before handoff: `npm run typecheck`, `npm test`, `npm run build`. A new worktree needs `npm ci` first (it has no `node_modules`).
- Every commit message names (#33) and ends with the line `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>`.
- English everywhere.

## Review Focus

- A task that was reopened, then cancelled again: `finish` must pass and give the cancelled note, not the merged one, even though the old `mergeSha` is still on record. Tested in Task 2.
- A reopened task whose old merged PR is still in `prs` and that is now in review: `finish` must refuse with the reopen text and remove nothing. Tested in Task 1.
- A branch pushed with `-u` to its own remote branch: if fully pushed, `-d` deletes it. If it has an unpushed commit, the note names `origin/<branch>` and gives no squash hint. Tested in Task 2.
- A branch without an upstream: the note names `HEAD of the main checkout`. Tested in Task 2.
- `-d` refusing for a reason other than missing commits: git's reason is quoted and the command still exits 0. Tested in Task 2.

---

### Task 1: A merge from before a reopen no longer counts

**Files:**
- Modify: `src/commands/worktree.ts:167-172` (replace `PAST_MERGE` and `merged`), `:240-265` (doc comment, blocker)
- Test: `tests/commands/worktree.test.ts` (next to the tests at lines 569-589)

**Interfaces:**
- Consumes: `isAfter(later: string, earlier: string): boolean`, exported by `src/core/stateMachine.ts`.
- Produces, in `src/commands/worktree.ts` (module-private):
  - `mergeOnRecord(state: TaskState): boolean`. With no `state.reopenedAt` it is true when any PR has a `mergeSha` or `finalMergedAt` is set. With a `reopenedAt` it is true only when `finalMergedAt` is set and `isAfter(finalMergedAt, reopenedAt)`.
  - `finishRefusal(task: TrackedTask): string | undefined`. It returns `undefined` when the status is `awaiting_deployment` or `done`, or when `mergeOnRecord` is true. Otherwise it returns one of the two refusal texts from Decision 1.
  - `worktreeFinish` keeps the fetched task in a local `task` constant, for Task 2 to use.

- [ ] **Step 1: Write the failing tests** (they use `REOPENED = '2026-06-02T00:00:00.000Z'` and `SHA2 = 'b'.repeat(40)`)

```ts
it('refuses a reopened task whose only merged PR is older than the reopen', async () => {
  const h = setup({ ...merged, reopenedAt: REOPENED, status: 'in_review', phase: 'review' });
  await started(h);
  await run(h, 'finish', '5');
  expect(process.exitCode).toBe(1);
  expect(h.err).toEqual([
    `#5 was reopened at ${REOPENED} and no final PR has merged since; a merge from before the reopen no longer counts`,
  ]);
  expect(has(h.calls, 'worktree', 'remove')).toBe(false);
  expect(existsSync(h.worktree)).toBe(true);
});

it('does not count a partial PR merged after a reopen', async () => {
  const h = setup({
    prs: [{ number: 50, scope: 'final', mergeSha: SHA }, { number: 51, scope: 'partial', mergeSha: SHA2 }],
    reopenedAt: REOPENED, status: 'in_progress',
  });
  await started(h);
  await run(h, 'finish', '5');
  expect(h.err[0]).toContain('#5 was reopened at');
});

it('does not count a final merge older than the reopen that was recorded after it', async () => {
  const h = setup({
    prs: [{ number: 50, scope: 'final', mergeSha: SHA }],
    reopenedAt: REOPENED, finalMergedAt: '2026-06-01T00:00:00.000Z', status: 'paused', waitingOn: 'owner',
  });
  await started(h);
  await run(h, 'finish', '5');
  expect(h.err[0]).toContain('#5 was reopened at');
  expect(existsSync(h.worktree)).toBe(true);
});

it('lets a reopened task finish once a final PR merged after the reopen', async () => {
  const h = setup({
    prs: [{ number: 50, scope: 'final', mergeSha: SHA }, { number: 51, scope: 'final', mergeSha: SHA2 }],
    reopenedAt: REOPENED, finalMergedAt: '2026-06-03T00:00:00.000Z', status: 'paused', waitingOn: 'owner',
  });
  await started(h);
  await run(h, 'finish', '5');
  expect(h.err).toEqual([]);
  expect(existsSync(h.worktree)).toBe(false);
});

it('still lets a merged partial PR count on a task that was never reopened', async () => {
  const h = setup({ prs: [{ number: 50, scope: 'partial', mergeSha: SHA }] });
  await started(h);
  await run(h, 'finish', '5');
  expect(h.err).toEqual([]);
  expect(existsSync(h.worktree)).toBe(false);
});
```

- [ ] **Step 2: Run them to verify the three refusal tests fail**

Run: `npx vitest run tests/commands/worktree.test.ts -t "reopen"`
Expected: the three refusal tests FAIL (finish passes and removes the worktree). The other two PASS, because they pin behaviour that already exists.

- [ ] **Step 3: Implement `mergeOnRecord` and `finishRefusal`**

Replace `merged` with these helpers. Keep the `PAST_MERGE` constant and use it inside `finishRefusal`. In the blocker line, `fetchTask` is called once, and the result goes into `const task`. Update the doc comment of `worktreeFinish` to state the rule from Decision 1.

- [ ] **Step 4: Run the worktree tests**

Run: `npx vitest run tests/commands/worktree.test.ts`
Expected: PASS, including the existing `#5 has no merged PR yet` tests, which stay unchanged.

- [ ] **Step 5: Commit**

```bash
git add src/commands/worktree.ts tests/commands/worktree.test.ts
git commit -m "fix: worktree finish ignores a merge from before a reopen (#33)" -m "Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>"
```

### Task 2: A kept branch names what git checked and why

**Files:**
- Modify: `src/commands/worktree.ts:322-328` (the branch note), plus new helpers above `worktreeFinish`
- Test: `tests/commands/worktree.test.ts` (rewrite the expectation at lines 794-796; add tests next to it)

**Interfaces:**
- Consumes: `mergeOnRecord(state)` and the local `task` from Task 1.
- Produces (module-private):
  - `type FinishOutcome = 'merged' | 'cancelled' | 'accepted'`
  - `outcomeOf(task: TrackedTask): FinishOutcome`. It returns `cancelled` when `state.outcome === 'cancelled'`, `merged` when `mergeOnRecord(state)` is true or the status is `awaiting_deployment`, and `accepted` otherwise.
  - `async function unmergedCommits(git: GitRunner, branch: string): Promise<{ ref: string; label: string; count: number } | undefined>`. `ref` is the full upstream ref, or `'HEAD'`. `label` is described in Decision 2. It returns `undefined` when `rev-list` fails.
  - `keptBranchNote(branch: string, issue: number, outcome: FinishOutcome, defaultBranch: string, unmerged: { ref: string; label: string; count: number } | undefined, refusal: GitResult): string`. It produces the texts of Decision 3: when `unmerged` is undefined or its count is 0, the fallback quotes `firstLine(reasonOf(refusal))`.
  - Neither the `WorktreeFinishResult` shape nor the dry-run output changes.

- [ ] **Step 1: Write the failing tests** (`cancelled` is `{ status: 'done', phase: 'delivery', waitingOn: 'none', outcome: 'cancelled', cancelReason: 'not needed' }`; `accepted` is the same with `outcome: 'completed'` and no PRs)

```ts
it('says a squash-merged branch has commits not in origin/main', async () => {
  // the existing squash-merge test, with this assertion:
  expect(h.out.join('\n')).toContain(
    `branch ${BRANCH} kept: it has 1 commit that is not in origin/main, though #5 has a merged PR (a squash or rebase merge leaves the original commits out); check it and delete it yourself`,
  );
});

it('finishes a cancelled task, keeps its branch and says why', async () => {
  const h = setup(cancelled);
  await started(h);
  commitInWorktree(h);
  commitInWorktree(h, 'second.txt');
  await run(h, 'finish', '5');
  expect(h.err).toEqual([]);
  expect(existsSync(h.worktree)).toBe(false);
  expect(branches(h)).toEqual([BRANCH]);
  expect(h.out.join('\n')).toContain(
    `branch ${BRANCH} kept: it has 2 commits that are not in origin/main, and #5 was cancelled; push the branch to keep the work, or delete it yourself`,
  );
  expect(h.out.join('\n')).not.toContain('squash');
  expectNoDestructiveGit(h.calls);
});

it('says an accepted task without a merged PR was accepted, not merged', async () => {
  // setup(accepted), one commit -> '... it has 1 commit that is not in origin/main, and #5 was accepted without a merged PR; push the branch to keep the work, or delete it yourself'
});

it('gives the cancelled note for a task reopened and cancelled again', async () => {
  // setup({ ...cancelled, ...merged, reopenedAt: REOPENED }), one commit -> contains 'and #5 was cancelled', not 'merged PR'
});

it('names the pushed task branch when the commit missing there is unpushed', async () => {
  // setup(cancelled); commitInWorktree; h.git(['push', '-q', '-u', 'origin', BRANCH], h.worktree); commitInWorktree(h, 'later.txt')
  // -> contains `it has 1 commit that is not in origin/${BRANCH}, and #5 was cancelled`
});

it('deletes a cancelled branch that is fully pushed to its own remote branch', async () => {
  // as above without the later commit -> contains `deleted branch ${BRANCH}`; branches(h) is []
});

it('names HEAD of the main checkout when the branch has no upstream', async () => {
  // setup(cancelled); commitInWorktree; h.git(['branch', '--unset-upstream', BRANCH])
  // -> contains 'it has 1 commit that is not in HEAD of the main checkout'
});

it('quotes git when branch -d refuses for another reason, and exits 0', async () => {
  // setup(merged); started; wrap h.ctx.git so ['branch','-d',BRANCH] resolves { code: 1, stdout: '', stderr: 'error: boom\n' }
  // -> contains `branch ${BRANCH} kept: git branch -d refused (error: boom); check it and delete it yourself`; process.exitCode unchanged
});
```

- [ ] **Step 2: Run them to verify they fail**

Run: `npx vitest run tests/commands/worktree.test.ts -t "kept|cancelled|accepted|pushed|upstream|another reason|squash"`
Expected: FAIL, with the output still showing `git branch -d refused (squash merge?)`. The fully-pushed deletion test already passes; it pins git's upstream rule.

- [ ] **Step 3: Implement `outcomeOf`, `unmergedCommits` and `keptBranchNote`, and use them when `branch -d` refuses**

`unmergedCommits` runs `['rev-parse', '--symbolic-full-name', `${branch}@{upstream}`]`. If that exits 0 with output, it uses the trimmed output as the ref; otherwise it uses `'HEAD'`. Then it runs `['rev-list', '--count', `${ref}..refs/heads/${branch}`]`. Call it only when `deleted.code !== 0`. Update the doc comment of `worktreeFinish`, replacing "(a squash merge leaves the commits unmerged)".

- [ ] **Step 4: Run the whole worktree suite**

Run: `npx vitest run tests/commands/worktree.test.ts`
Expected: PASS, including `never runs a destructive git command` and `says in the JSON that the branch was kept`.

- [ ] **Step 5: Commit**

```bash
git add src/commands/worktree.ts tests/commands/worktree.test.ts
git commit -m "fix: worktree finish says what a kept branch holds and why (#33)" -m "Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>"
```

### Task 3: Docs state the rule the code applies

**Files:**
- Modify: `templates/instructions/block.md:78`
- Modify: `templates/skills/sdlc-delivery/SKILL.md:72` (section 5, Cancellation) and `:78-80` (section 6)
- Regenerate: `tests/golden/instructions/{claude,codex,gemini,agents-md,minimal}/**` (only the lines above may change)
- Modify: `INSTALL.md:362`, `README.md:101`, `docs/guide/task-lifecycle.md:93`, `docs/guide/cli-reference.md:44`, `docs/guide/faq.md` (after line 63), `CHANGELOG.md` (under `## [Unreleased]`)

**Interfaces:**
- Consumes: the behaviour from Tasks 1 and 2. No code interface.

- [ ] **Step 1: Edit the templates**
  - `block.md`: replace "when the task has no merged PR," with "while the task is open and none of its PRs has merged (after a reopen: no final PR since the reopen)," and, after "ignored build output goes with the worktree.", add: "A cancelled or accepted task finishes too; when `git branch -d` keeps the branch because it has commits that are not merged, `finish` says how many and why."
  - Delivery skill, section 6: the first bullet's "or none of the task's PRs has merged" becomes the same open-task and reopen rule. The third bullet becomes: "A refused `git branch -d` keeps the branch and is no failure: `finish` says how many commits are not in the branch's upstream and why (a squash merge, a cancelled or accepted task). Tell the owner; never `git branch -D`."
  - Delivery skill, section 5: replace "Remove the worktree only with `git worktree remove` (no force) and the branch only with `git branch -d`; if either is refused, say so." with "Clean up with `sdlc worktree finish <issue>` once the owner has decided about unmerged work: it keeps a branch with unmerged commits and says so."

- [ ] **Step 2: Run the render tests to see the golden diffs**

Run: `npx vitest run tests/render`
Expected: FAIL only on the golden instruction files and the delivery skill files.

- [ ] **Step 3: Rewrite the goldens and read the diff**

Run: `UPDATE_GOLDEN=1 npx vitest run tests/render && git diff --stat tests/golden`
Expected: only `CLAUDE.md`, `AGENTS.md`, `GEMINI.md` and `sdlc-delivery/SKILL.md` under `tests/golden/instructions/*` change, and only on the edited lines.

- [ ] **Step 4: Edit the prose docs to the same rule**
  - `INSTALL.md:362` and `README.md:101`: same refusal wording as `block.md`, plus the kept-branch sentence.
  - `task-lifecycle.md:93`: "no merged PR" becomes "an open task with no merged PR (after a reopen, none since the reopen)", followed by the kept-branch sentence.
  - `cli-reference.md:44`: "After the merge, from the main checkout" becomes "After the merge, or once the task is cancelled or accepted, from the main checkout", and the line ends with "a branch with unmerged commits is kept, and the output says why".
  - `faq.md`: a new entry, `### \`worktree finish\` kept the branch`, explaining that `git branch -d` found commits missing from the branch's upstream (or from HEAD), what each reason means, and that the owner pushes or deletes the branch.
  - `CHANGELOG.md`: under `## [Unreleased]`, add a `### Fixed` list with one entry: `sdlc worktree finish` no longer counts a merge from before a reopen; a kept branch is described by how many commits are not in its upstream (or HEAD) and whether the task merged, was cancelled or was accepted, instead of "squash merge?"; the docs say that cancelled and accepted tasks finish too (#33).

- [ ] **Step 5: Run the quality gate**

Run: `npm run typecheck && npm test && npm run build`
Expected: all three exit 0.

- [ ] **Step 6: Commit**

```bash
git add templates tests/golden INSTALL.md README.md docs/guide CHANGELOG.md
git commit -m "docs: worktree finish rule for reopened, cancelled and accepted tasks (#33)" -m "Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>"
```

## Not built, and when to revisit

- No merge time per PR, so a partial merge after a reopen does not let `finish` pass. Revisit if owners split reopened work into partial PRs and want to clean up between them.
- No dry-run prediction of a kept branch, and no new JSON field. Revisit if a script needs the commit count without parsing `notes`.
- The `status` and `doctor` hints are untouched, as the spec decides.
- This repository's own managed files pick up the new texts at the next release regeneration.
