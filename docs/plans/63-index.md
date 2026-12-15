# Work index: #63

Goal: Reflection triggers, checked lesson files, serving from the default branch. Member of group #61, inert until #64.

- Program plan and program index: branch `task/59-learning-loop-cross-task-lessons`, `docs/superpowers/specs/2026-12-14-learning-loop-program.md` and `docs/plans/learning-loop-program-index.md`.
- Plan: `docs/superpowers/plans/2026-12-14-learning-loop-lessons.md`.

## State
- 2026-12-14: design approved by the owner; plan published and approved.
- 2026-12-15: #59 merged (pull request 71); `sdlc task pull 63`; the code of #59 and then `origin/main` merged into the branch (`8c1cb67`).
- Task 1 (`8851f3d`, `b04e962`, `c700cab`, `7522bb6`): `reflectionReasons` (`src/experience/reflect.ts`), the guard words and the lesson file with its check (`src/experience/guardWords.ts`, `src/experience/lessonFile.ts`), the commands `sdlc reflect due`, `sdlc lesson check`, `sdlc lesson add`, `sdlc lesson retire` (`src/commands/lesson.ts`), and the reflection hint of `sdlc review record`.
- Task 2 (`5d10fb6`, `bc0e338`, `0147814`): selection and the fixed frame (`src/experience/lessonSelect.ts`), the `served` record (`src/core/ledger.ts`), `lessonMetrics`, `sdlc lesson for --role --issue [--files]`, lessons read only from `refs/remotes/origin/<default branch>`.
- A fault of #59 found on its pull request is fixed here (`a4eb4e7`): `sdlc metrics --issue <n>` lists only task n, with its own origin as `caused by #<m>`.
- Developer's checks at `0147814`: typecheck exit 0, `npm test` 8032 passed in 120 files, build exit 0.

- Whole-branch and security review at `7cecc76`: `Verdict: changes`. One important finding: the raw name of a skipped lesson file on the default branch was printed outside the frame. Fix wave (`d217ab1`, `626d3cd`, `a558e85`, `c3815a2`, `1cf33b8`): a file is named in an output only when its name is a lesson id, the rest are counted; the text check also refuses a fake end of the frame, role labels, headings, double braces and more command lines; the default branch is read with replace objects off; `lesson add`, `retire` and `check` follow no link in place of `.sdlc` or `.sdlc/lessons`; the metrics label says `came back (category and path) in`.
- Developer's checks at `1cf33b8`: typecheck exit 0, `npm test` 8094 passed in 120 files, build exit 0.

## Decisions
- The check of a lesson's text is a tripwire, stricter than the plan (schemes, entities, the frame's own sentences, mixed scripts, invisible characters, word forms). It does not catch synonyms or an imperative sentence. The controls are the fixed frame with indented lesson text and the owner's merge of every change under `.sdlc/lessons/`.
- A lesson that does not pass the check on the default branch is skipped; the warning names the file and never its content.
- Reading from the default branch is bounded: 200 files, 64 KiB each, regular files, valid UTF-8.

- Left as they are: `compareText` is defined three times; the eight new tool words of the command check match only in lower case; `lesson check` and `lesson add` quote at most 60 characters of a failing file to whoever runs them; a link swapped in between the check and the write of `lesson add`.
- The plan's acceptance line says "where its category came back"; the command says `came back (category and path) in`, which is what `lessonMetrics` compares.

## Program notes (the program index is on main and outside this task's touch list)
- Cost so far, subagent tokens as the harness reports them (a proxy): #62 1.85 M, #59 0.69 M.
- From #59: the local gate proves macOS only; concurrency and cross-platform findings of a review are fixed before `sdlc merge`.
- Left from #59 for the pilot (#68): a corrected origin counts as a second regression.

## Next
- `sdlc gate run --task 63`, the reviewer's check of the new head, pull request (`Scope: final`, `Targets: npm`), `sdlc merge`.
- Then #67 (optimization), which needs this task on `main`.
