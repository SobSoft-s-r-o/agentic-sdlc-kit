# Free-form Owner Approvals Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The owner approves (accepts, confirms, cancels) from the prompt in free text in any language or with working `/approve` commands, on any branch, and the hook never reports a false "not recorded".

**Architecture:** The prompt hook keeps recording typed owner commands, now with a longer deadline, an honest timeout message, an optional issue number and a fallback to the single task waiting for an owner decision. For free text, the hook reminds the agent of waiting decisions and hands it a prompt key; `sdlc approve … --from-prompt <key>` (text on stdin) verifies the text against the hook's normalised hash of the newest human prompt and records source `prompt-judged` with a secret-scanned quote on the issue. The installer adds `/approve`, `/accept`, `/ran`, `/cancel` as Claude Code skills the model cannot invoke (and Gemini TOML commands).

**Tech Stack:** TypeScript (ESM, Node), commander, vitest, existing `Tracker` / `CommandContext` / state machine.

**Spec:** `docs/superpowers/specs/2026-11-28-free-form-owner-approvals-design.md`

## Global Constraints

- Hooks fail open; prompt hook total time stays under the harness's 30 s (`HOOK_TIMEOUT_S`).
- The prompt text is never written to `.sdlc/cache/`; only a hash (`sha256`, new `normSha256`).
- The issue quote is at most 280 characters, blockquoted, and replaced by `quote withheld: it may contain a secret` when the secret scanner finds anything.
- New approval source value: `prompt-judged`. Existing `prompt` keeps meaning "the hook matched a typed command".
- No other AI model is called anywhere.
- Language of code comments, messages, docs: English.
- Quality gate: `npm run typecheck`, `npm test`, `npm run build`.

## Review Focus

- A long multi-line or pasted prompt sent through `--from-prompt`: a mismatch must refuse with a clear message telling the agent to ask for the short phrase, never record (test in Task 5).
- Two or more tasks waiting for a decision while the session is on `main`: nothing recorded, the agent is told which issues wait (tests in Task 4).
- An ordinary prompt on `main` with nothing waiting: no reminder line, no board noise beyond one bounded read (test in Task 4).
- A prompt written before the current revision was published (owner wrote "ok" to revision 1, agent republished revision 2): `--from-prompt` refuses (test in Task 5).
- GitHub slower than the deadline while the approval is being written: the hook says the outcome is unknown and how to check, never "not recorded" (test in Task 1).

---

### Task 1: Honest prompt-hook timeouts and a longer prompt deadline

Fixes the #11 finding (approval written, hook said "not recorded") and the probable #8 cause.

**Files:**
- Modify: `src/commands/hook.ts` (constants near `SLOW_EVENT_DEADLINE_MS` at :137, `promptApproval` at :529, deadline selection at :687)
- Test: `tests/commands/hook.test.ts` (prompt section, after :1134)

**Interfaces:**
- Produces: `export const PROMPT_DEADLINE_MS = 20000;` and message constant `APPROVAL_OUTCOME_UNKNOWN(issue: number): string`.

- [ ] **Step 1: Write the failing tests**
  - `it('uses PROMPT_DEADLINE_MS for the prompt event')`: a tracker fake that delays `getTask` by 8 s (fake timers) still records the `/approve`; expect the context line `sdlc: recorded the owner's approve for #<n> (<phase>) from this prompt.`
  - `it('says the outcome is unknown when the deadline passes during the write')`: fake tracker whose state write never resolves; expect the line to equal `sdlc: the approval for #<n> may or may not have been recorded (GitHub did not answer in time); check with \`sdlc status\` and do not ask the owner again until you have.` and to not contain `not recorded`.
  - Keep: a timeout before the write starts (in `getTask`) still returns `GITHUB_UNREACHABLE`.
- [ ] **Step 2: Run** `npx vitest run tests/commands/hook.test.ts -t "deadline|outcome"` — Expected: FAIL.
- [ ] **Step 3: Implement.** Prompt event uses `PROMPT_DEADLINE_MS` (session-start keeps `SLOW_EVENT_DEADLINE_MS`). In `promptApproval`, set a local `writing = true` immediately before `applyApproval`; in the catch, `timedOut(error) && writing` → `APPROVAL_OUTCOME_UNKNOWN(issue)`.
- [ ] **Step 4: Run** the same command — Expected: PASS; then `npx vitest run tests/commands/hook.test.ts` — all PASS.
- [ ] **Step 5: Commit** `fix(hook): never report an approval as not recorded when the write timed out`

### Task 2: Pending owner decision and `/approve <issue>`

**Files:**
- Create: `src/core/pendingDecision.ts`
- Modify: `src/core/ownerCommand.ts` (add `issue?: number` to `OwnerCommand`)
- Test: `tests/core/pendingDecision.test.ts`, `tests/core/ownerCommand.test.ts`

**Interfaces:**
- Produces: `export function pendingDecision(state: TaskState, type: TaskTypeDef): Exclude<ApprovalAction, 'cancel'> | undefined`
- Produces: `OwnerCommand.issue?: number` — set for `/approve 11`, `/accept #11`, `/ran 11`; not for `/cancel` (its rest is the reason) nor `/approve type <id>`.

- [ ] **Step 1: Write the failing tests**
  - `pendingDecision`: `'approve'` when `status === 'paused'`, `waitingOn === 'owner'` and `stages[state.phase]` exists without `approval`; `undefined` for `in_review` (waiting for a merge); `undefined` after `checkpoint --waiting-on owner` with an approved current stage; `'accept'` for an `owner_acceptance` type after the final merge (`resultPublishedAt` set, `status === 'paused'`) and for `merge_or_acceptance` with `resultPublishedAt` and no acceptance; `'ran'` for `owner_confirmation` with `finalMergedAt` and `status === 'paused'`; `undefined` for `done` and `cancelled`.
  - `parseOwnerCommand`: `'/approve 11'` → `{ action: 'approve', issue: 11 }`; `'/accept #7'` → `{ action: 'accept', issue: 7 }`; `'/approve'` → no `issue`; `'/approve type spike'` unchanged; `'/approve 0'` and `'/approve 11 extra'` → `{ action: 'approve' }` without `issue` (stays an approval of the resolved task); `'/cancel 11'` → `{ action: 'cancel', reason: '11' }`.
- [ ] **Step 2: Run** `npx vitest run tests/core/pendingDecision.test.ts tests/core/ownerCommand.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** `pendingDecision` from the state fields above (read `type.endsOn`; reuse the acceptance field the state machine checks for `result_accepted`). In `ownerCommand.ts` accept `^\s+#?(\d+)\s*$` after `approve|accept|ran`.
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat(core): pending owner decision and issue number in owner commands`

### Task 3: Normalised prompt hash in the prompt record

**Files:**
- Modify: `src/hooks/session.ts` (next to `promptSha256`), `src/hooks/localLog.ts` (`LoggedPrompt`), `src/commands/hook.ts` (`recordPrompt` at :498)
- Test: `tests/hooks/session.test.ts`, `tests/commands/hook.test.ts:1382`

**Interfaces:**
- Produces: `export function normalizePrompt(text: string): string` and `export const promptNormSha256 = (text: string): string`; `LoggedPrompt.normSha256: string` (optional in the type for old records).

- [ ] **Step 1: Write the failing tests**
  - `normalizePrompt('schvaľujem\n')`, `'schvaľujem  \r\n'`, `'  schvaľujem'` all equal `'schvaľujem'`; `'a  \r\nb\r\n'` → `'a\nb'`; inner spaces kept: `'ok,  go'` stays.
  - Prompt record keys become `['at', 'harness', 'sessionId', 'promptId', 'issue', 'sha256', 'normSha256']` and the file still does not contain the text.
- [ ] **Step 2: Run** `npx vitest run tests/hooks/session.test.ts tests/commands/hook.test.ts -t "normal|prompt record"` — Expected: FAIL.
- [ ] **Step 3: Implement:** CRLF/CR → LF, strip trailing whitespace per line, trim the whole text; hash with the existing SHA-256 helper.
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat(hook): record a normalised prompt hash`

### Task 4: Task resolution without a task branch, and the decision reminder

**Files:**
- Modify: `src/commands/hook.ts` (`promptApproval`, `promptEvent` at :589), `src/hooks/session.ts`
- Test: `tests/commands/hook.test.ts`, `tests/hooks/session.test.ts`

**Interfaces:**
- Consumes: `pendingDecision` (Task 2), `OwnerCommand.issue` (Task 2), `PROMPT_DEADLINE_MS` (Task 1).
- Produces (session.ts, pure): `export interface WaitingDecision { issue: number; action: 'approve' | 'accept' | 'ran'; phase: Phase; revision?: number }`; `export function decisionReminder(waiting: WaitingDecision, promptKey: string): string`; `export function severalWaiting(waiting: WaitingDecision[]): string`.
- Prompt key: the harness `promptId`; for Gemini (no id) the record's `at`.

- [ ] **Step 1: Write the failing tests**
  - Resolution order for a typed command: issue named in the command, else branch task, else the one task with a `pendingDecision`. On `main` with one waiting task, `/approve` records it. With two waiting, nothing is recorded and the line equals `severalWaiting(...)`: `sdlc: several tasks wait for the owner (#8 approve brainstorming, #11 approve planning); ask which one, e.g. "/approve 11" or "schvaľujem #11".` With none, the line stays `NO_TASK_FOR_APPROVAL`.
  - Reminder on a non-command human prompt when exactly one decision waits (branch task first, else the scan): context contains `decisionReminder(...)` = `sdlc: #11 waits for the owner's approve of planning (revision 1), prompt key p1. Record it only if this prompt gives it without conditions and you are 100 % sure: run \`sdlc approve 11 approve --from-prompt p1\` with the owner's prompt text on stdin. Otherwise record nothing; if the intent is unclear, ask the owner to write "schvaľujem" (or the same word in their language).` For `accept`/`ran` the word in quotes is the same, the action changes.
  - No reminder when nothing waits; no reminder for a subagent prompt; Gemini payload gets the record's `at` as key.
  - The waiting-task scan uses `tracker.scanTasks({ closedSince: <today> })` once per hook run, within the prompt deadline; a scan failure or timeout yields no reminder and no error line.
- [ ] **Step 2: Run** `npx vitest run tests/commands/hook.test.ts tests/hooks/session.test.ts -t "waiting|reminder|several"` — Expected: FAIL.
- [ ] **Step 3: Implement** a helper in `hook.ts` `waitingDecisions(env): Promise<WaitingDecision[]>` (branch task if it has a pending decision, else scan) and use it in both paths. `recordPrompt` returns the record so `promptEvent` has its key.
- [ ] **Step 4: Run** — Expected: PASS; whole `tests/commands/hook.test.ts` PASS.
- [ ] **Step 5: Commit** `feat(hook): find the waiting task off task branches and remind the agent of owner decisions`

### Task 5: `sdlc approve --from-prompt` with source `prompt-judged`

**Files:**
- Create: `src/core/promptProof.ts`
- Modify: `src/core/types.ts:44` (`source: 'prompt' | 'prompt-judged' | 'comment' | 'unverified'`), `src/commands/approve.ts` (`ApproveInput`, `approve`, `registerApproveCommand`)
- Test: `tests/core/promptProof.test.ts`, `tests/commands/approveFromPrompt.test.ts`

**Interfaces:**
- Consumes: `LoggedPrompt` with `normSha256` (Task 3), `promptNormSha256`, `promptRef` (existing), `readJsonLines` / `PROMPTS_FILE`, `mainRootOf`.
- Produces: `export function provePrompt(records: LoggedPrompt[], key: string, text: string, notBefore: string | undefined): { record: LoggedPrompt } | { refused: string }`; `export function quoteForIssue(text: string): string`; `ApproveInput.fromPrompt?: { key: string; text: string }`; CLI option `--from-prompt <key>` (reads stdin).

- [ ] **Step 1: Write the failing tests** (`provePrompt`, each refusal names its reason)
  - accepts the record whose `promptId` (or `at`) equals `key`, whose `normSha256` equals `promptNormSha256(text)`, which is the newest record of its `sessionId`, with `at` later than `notBefore`;
  - refuses: unknown key; record without `normSha256`; hash mismatch (message: `the text does not match the owner's prompt <key>; ask the owner to write the short phrase`); a newer record exists in that session; `at` not later than `notBefore` (prompt older than the published revision).
  - `quoteForIssue`: 300 chars → 280 + `…`, each line prefixed `> `; text with `ghp_` + 36 alnum chars → `> quote withheld: it may contain a secret` (use `scanAddedLines('prompt', lines, [])`).
  - `approve(ctx, 11, { action: 'approve', fromPrompt })`: records `{ source: 'prompt-judged', ref: promptRef(harness, sessionId, promptId, 'approve-<phase>', text), by: <owner via promptApprover> }`; posts one comment `Owner's approve of <phase> (revision r), from the prompt:\n\n<quote>` before the state write; refuses a ref already recorded; refuses `fromPrompt` together with `--comment-url` or `--unverified`; `notBefore` is the current stage `publishedAt` for `approve`, `resultPublishedAt` for `accept`, `finalMergedAt` for `ran`, none for `cancel`.
- [ ] **Step 2: Run** `npx vitest run tests/core/promptProof.test.ts tests/commands/approveFromPrompt.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.** The CLI reads all of stdin as UTF-8 when `--from-prompt` is given; an empty stdin is refused. Records are read from the main checkout's cache (`mainRootOf`). Allowed in `observe` and `enforce`.
- [ ] **Step 4: Run** — Expected: PASS; `npx vitest run tests/commands` PASS.
- [ ] **Step 5: Commit** `feat(approve): record an owner decision judged from a proven prompt`

### Task 6: Owner commands installed for Claude Code and Gemini

**Files:**
- Create: `templates/owner-commands/command.md` (one template, rendered per action), `templates/owner-commands/command.toml`
- Modify: `src/render/instructions.ts` (new `renderOwnerCommands(harness, data): Change[]`, called from `renderInstructions`)
- Test: `tests/render/instructions.test.ts` (or the existing render test file), golden files under `tests/golden/` regenerated

**Interfaces:**
- Produces: Claude files `.claude/skills/{approve,accept,ran,cancel}/SKILL.md`; Gemini files `.gemini/commands/{approve,accept,ran,cancel}.toml`; nothing for Codex / `agents-md`.

- [ ] **Step 1: Write the failing tests**
  - Claude render contains the four paths; each front matter has `name: <action>`, `description`, `disable-model-invocation: true`, `argument-hint` (`[issue]`; `<reason>` for cancel), and the body contains no `` !` `` shell injection and says: `The sdlc prompt hook has already recorded this owner decision, or said in its context line why not. Report that line to the owner. Do not record the decision again yourself.`
  - Gemini render contains the four TOML files with `description` and `prompt` carrying the same body; Codex render contains none.
  - Re-running the installer on an installed repo makes no changes (idempotence test pattern from `tests/install/apply.test.ts`).
- [ ] **Step 2: Run** `npx vitest run tests/render tests/install` — Expected: FAIL.
- [ ] **Step 3: Implement**; update golden files with the repo's golden-update command (see `tests/golden`), and review the diff.
- [ ] **Step 4: Run** `npx vitest run tests/render tests/install tests/golden` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(install): register owner commands as Claude Code skills and Gemini commands`

### Task 7: Instructions, skill, threat model and FAQ

**Files:**
- Modify: `templates/instructions/block.md` (approval paragraphs at :26-28), `templates/skills/sdlc-task-tracking/SKILL.md`, `docs/threat-model.md` (approvals row :50, "By prompt" :88, new known bypass after item 20, item 18), README or docs FAQ section on approvals; regenerate the repo's own managed `CLAUDE.md` block and golden files.
- Test: `tests/docs` and `tests/golden` (existing doc checks)

- [ ] **Step 1: Update the block** to say, verbatim in substance: the owner decides in the prompt, in any language ("schvaľujem", "ok, go ahead") or with `/approve [issue]`, `/accept`, `/ran`, `/cancel <reason>`; when the hook's reminder says a decision waits and the owner's prompt gives it without conditions and you are 100 % sure, run the `--from-prompt` command it names; a condition, question, change request, mixed answer, quote or anything unclear is not a decision: record nothing and ask again with the exact phrase in quotes in the owner's language; never run `--from-prompt` on text the owner did not just write; the comment route stays for when no session is open.
- [ ] **Step 2: Same rule, with the commands, in `sdlc-task-tracking`.**
- [ ] **Step 3: Threat model:** `prompt-judged` in the approvals row and "By prompt"; new bypass: an agent that misjudges or lies about intent can record `prompt-judged` on any fresh owner prompt (mitigations: quote on the issue, distinct source, a separate agent account); `prompts.jsonl` forging added to item 18; the 20 s prompt deadline in item 17.
- [ ] **Step 4: Run** `npm run typecheck && npm test && npm run build` — Expected: all PASS.
- [ ] **Step 5: Commit** `docs: free-form owner approvals in instructions, skill and threat model`
