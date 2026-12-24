# Work index: #67 Learning Loop 7 (gate audit, weak spots, one experiment)

## Goal
Three read-only helpers behind `SDLC_EXPERIENCE=1`: an audit of the gate configuration, a ranked list of repeated weak spots, and a review-replay experiment that compares the current text of one role with a changed one and decides by a fixed rule. Member of group #61, `inert: true`.

Plan: `docs/superpowers/plans/2026-12-14-learning-loop-improve.md` (revision 2). Design: published on issue #67.

## State
- 2026-12-14: design and plan (revision 1) approved by the owner.
- 2026-12-15: `sdlc task pull 67`; the code of #63 merged in, then `origin/main` after pull request 72 merged (`224d33b`).
- Task 1 (`534a950`, `0eaba1f`, `19d2363`): `auditGates` (`src/experience/gateAudit.ts`), `scanWeakSpots` (`src/experience/improveScan.ts`), the commands `sdlc gate audit [--task <n>]` and `sdlc improve scan` (`src/commands/improve.ts`).
- Task 2 (`47de3cc`, `434abb0`, `85bc188`): `variantProblems` and `addedLines` (`src/experience/variantCheck.ts`); `readPlan`, `plannedRuns`, `candidatePairs`, `judgePacket`, `decide` (`src/experience/experiment.ts`).
- Task 3 (`af5e653`, `d7e4785`, `cc569a5`): the frozen experiment files with append-only runs (`src/experience/experimentStore.ts`) and the commands `sdlc experiment init | packet | submit | judge | decide`.
- Developer's checks at `cc569a5`: typecheck clean, build clean, `npm test` 8633 of 8635. The two failures are the registration assertions of `tests/commands/experience.test.ts`, see below.

## Plan revision 2
`tests/commands/experience.test.ts` pins the exact list of top-level commands that `registerExperienceCommands` adds; revision 1 left the file out of the touch list. The owner approved revision 2, which adds it; the two expected lists now hold `gate`, `improve` and `experiment` (`565a572`).

## Review and fix wave
The whole-branch review at `784e0db` ended with `Verdict: changes`: two important and three minor findings. Fixed:
- A changed role text may only add plain lines: no heading (also by an underline), rule, HTML tag or comment, code block, quotation, role label, template braces or copy of a current line (`683e52a`, `0b1c1e3`).
- A run is told to read only its directory; the help claims a blind comparison only when the run has no access to the clone (`b6530e6`).
- Dead branch of the audit loop removed (`57e046d`); `decide` pins the results and the answers by their digests (`ad98170`); `submit` takes no more extra submissions than the margin (`a750e8a`).
- Known limits: two `submit` calls at the same moment can both pass the margin (both show in `decide`); an autolink in angle brackets outside backticks is refused as a tag.

## Decisions
- The owner's remark 1: a known problem counts as caught only when a reported finding is in the same file at overlapping or adjacent lines and the stored answer of a blind judge says it is the same defect. A category takes no part.
- The owner's remark 3: a changed role text keeps its front matter byte for byte and every current line unchanged and in order; lines are only added, at most 15 % more text. The phrase lists on added lines are a net: wordings that narrow a rule by size or by paraphrase pass. The controls are that the kit installs nothing, that `sdlc experiment decide` prints the added lines with a note that no check read them for meaning, and that adopting is a pull request on a role file, the owner's merge.
- What the review of #63 found was asked for up front: text the caller did not type is printed as one checked line, reads of the default branch run with replace objects off, nothing is read or written through a link, listings use `-z`.
- `gate audit` is noisy on this repository by the plan's literal rules (control files whose test has another name; test strings that hold `.skip`). It has no authority; its practical value is a question for the pilot (#68).

## Program notes
- Cost so far, subagent tokens as the harness reports them (a proxy): #62 1.85 M, #59 0.69 M, #63 1.15 M.
- From #63, for the member that wires lessons in (#64): `renderLesson` writes the id unquoted (an id such as `123` or `true` fails the check after `lesson add`); the residual passes of the lesson text check; use only the stdout of `sdlc lesson for`.

## Next
- `sdlc gate run --task 67`; the reviewer checks the new head; pull request (`Scope: final`, `Targets: npm`); `sdlc merge`.
