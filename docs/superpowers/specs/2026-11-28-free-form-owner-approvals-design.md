# Free-form owner approvals — design

Task: #11. Status: draft for the owner's approval.

## Why

Approving a phase from the prompt does not work in practice. On 2026-11-28 the owner typed `/approve` for task #8:

1. Claude Code treats a line that starts with `/` as one of its own commands. `/approve` is not one, so the interactive terminal answers `Unknown command` and sends nothing: neither the model nor the kit's prompt hook sees it.
2. The session was on `main`. The prompt hook takes the task only from the branch (`task/<issue>-…`), so on `main` it finds none.
3. The suggested workaround (a leading space, ` /approve`) reached the hook (prompt record at 19:01:32 with `issue: 8`), yet no `prompt` approval was recorded; the stage ended up approved as `unverified` by another route. Why the hook did not take it is not known yet.
   Finding on #11 (19:13, after the design was approved): the owner's ` /approve` was recorded on the issue (source `prompt`), yet the hook told the agent "could not reach GitHub; approval not recorded". The 6 s prompt deadline ran out after or during the write, so the hook reports a failure it cannot know about. On #8 the write probably did not finish in time. The fix must cover this: on a timeout the hook re-reads the state, or says the outcome is unknown and tells the agent how to check (`sdlc status`). It never says "not recorded" without knowing.
4. A `/approve` comment on the issue does not help when `gh` runs as the owner: the tool cannot tell the owner's comment from the agent's.

The owner's verdict: "this must not happen, it is unusable". Approving must be as natural as answering a colleague: free text, any language, any branch.

## Goals

- G1. The owner approves (accepts, confirms a run, cancels) by writing naturally in the prompt, in any language: "schvaľujem", "ok, pokračuj", "looks good, go ahead".
- G2. Typed `/approve`, `/accept`, `/ran`, `/cancel <reason>` work in Claude Code as real commands, with a leading space too.
- G3. Both work whatever branch the session is on, the default branch included.
- G4. When the agent is not 100 % sure that a message is an unconditional approval, it records nothing and asks again, giving the exact phrase in quotes, in the owner's language: *write "schvaľujem" to approve the brainstorming of #11*.
- G5. Every approval stays traceable to a real human prompt, and the issue shows what the owner wrote.

## Non-goals

- Free text in GitHub comments. Comments are read by `reconcile`, often in Actions, with no agent to judge intent; they keep the `/approve` syntax.
- Changing how comments by the agent's own login are treated (a separate agent account remains the recommendation).
- Repo-level commands for Codex (its custom prompts are user-level and deprecated); Codex gets G1 and G3 through the natural-language route.

## Anti-goals (a failure even if it technically works)

- The agent records an approval the owner did not give: a conditional answer ("ok, but change X"), a question, a quote, or a message about something else.
- The agent can record an approval with no fresh human prompt behind it.
- The model can run the owner commands itself.

## Decisions

### Owner's decisions

- The agent may judge from the owner's free text whether it is an approval; the kit only proves the text came from a real human prompt (owner, 2026-11-28).
- A conditional or mixed answer is not an approval; the agent reworks and asks again (proposed, not contradicted).
- If the agent is not 100 % sure, it asks for approval again with the exact phrase in quotes (owner).
- Register the commands in Claude Code if needed, but natural approval like "schvaľujem" must work too (owner).

### Approaches considered

- **A. CLI bound to the prompt.** The agent runs `sdlc approve … --from-prompt`; the CLI proves the text is a recorded human prompt. Works in every language, but the agent can forget.
- **B. A + hook reminder (chosen).** As A, and the prompt hook tells the agent on each prompt which tasks wait for the owner and how to record a decision. Solves forgetting and the branch problem.
- **C. Keyword matching in the hook.** Rejected: cannot cover "any language" and misfires ("neschvaľujem").

Plus, independently of A/B: register the owner commands in Claude Code so `/approve` is delivered at all.

## Design

### 1. Owner commands registered in Claude Code

The installer writes four skills, `.claude/skills/{approve,accept,ran,cancel}/SKILL.md`, managed like the other kit skills:

- frontmatter `disable-model-invocation: true` (the model cannot invoke them through the Skill tool, and their description is kept out of its context), `argument-hint` (`[issue]`, `<reason>` for cancel);
- no `!` shell execution: recording stays in the prompt hook, which is the one place that already knows the prompt is human;
- the body tells the agent: the prompt hook has recorded this decision or said why not; report its line to the owner, and do not record it again yourself.

Per the Claude Code hooks reference, a typed skill reaches `UserPromptSubmit` as the line typed (`/approve 11`), not the expanded body, so the existing parser keeps working. Gemini gets the same four as `.gemini/commands/*.toml` when Gemini is enabled.

`parseOwnerCommand` accepts an optional issue number after `/approve`, `/accept`, `/ran` (`/approve 11`), so a session on another branch can name the task. `/approve type <id>` stays as it is.

The ` /approve` failure on #8 is diagnosed first (systematic debugging, from a captured hook payload) and gets a regression test, whatever the cause.

### 2. Finding the task without a task branch

When the prompt needs a task (a command, or the reminder below):

1. the issue named in the command, if any;
2. else the task of the branch;
3. else the tasks that wait for an owner **decision**, read from the board through the existing tracker with the 6 s prompt deadline. Exactly one: that task. Several: nothing is recorded and the agent is told to ask which one (the owner answers `/approve 11` or "schvaľujem #11"). None: as today.

A task waits for a decision (builder's call, from `src/core/stateMachine.ts`) only when:

- `approve`: the current stage was published with `--needs-approval` and has no approval of its revision;
- `accept`: the type ends on acceptance (`owner_acceptance`, or `merge_or_acceptance` with a published result) and the result waits on the owner;
- `ran`: an `owner_confirmation` type whose final PR is merged and not yet confirmed.

`waitingOn: owner` alone does not count: a task in review waits for a merge, and `checkpoint --waiting-on owner` is set by the agent.

### 3. Natural-language decisions

**Hook reminder.** On a human prompt that is not an owner command, if task(s) resolved as above wait on the owner, the hook adds one context line per task, e.g.

> sdlc: #11 waits for the owner's approval of brainstorming (revision 1), prompt id `<id>`. If this prompt approves it without conditions and you are 100 % sure, run `sdlc approve 11 approve --from-prompt <id>` with the prompt text on stdin. Otherwise record nothing; if the owner's intent is unclear, ask them to write "<phrase>" in their language.

The action follows the stage: `approve` for a phase waiting on approval, `accept` for a result waiting on acceptance, `ran` for a merged production-data task.

**CLI `--from-prompt <promptId>`** (for `approve`, `accept`, `ran`, `cancel`): reads the prompt text from stdin and records the decision only if all hold:

- `.sdlc/cache/prompts.jsonl` has a record with that prompt id, written by the prompt hook for a human prompt (not a subagent);
- the SHA-256 of the **normalised** stdin text equals the record's normalised hash. Builder's call: the prompt hook adds a field `normSha256` to each prompt record, the hash after CRLF/CR → LF, trimming each line's trailing whitespace and the whole text. A heredoc's trailing newline or editor whitespace then does not matter. Records without the field (written before this change) cannot be used for `--from-prompt`. If the text still does not match (a long pasted prompt retyped wrongly), the CLI refuses and the agent asks the owner to write the short phrase;
- it is the newest prompt record of its session (an older prompt cannot be reused once the owner has written again);
- it is later than the publish of what it approves (stage `publishedAt`, or the merge for `ran`);
- its reference (`prompt:<harness>:<session>:<promptId>:<hash16>`, as today) is not recorded yet.

Otherwise it refuses with the reason. On success the approval is recorded with the new source **`prompt-judged`** (the agent judged the intent; distinct from `prompt`, where the hook matched a command), and the issue comment quotes the owner's words verbatim, the first 280 characters, as a blockquote, so anyone reading the issue sees what was approved. Builder's call: the quote first goes through the kit's secret scanner (`src/secrets/`); on a hit it is replaced by "quote withheld: it may contain a secret" and the approval is still recorded.

Gemini has no prompt id (builder's call): the reminder hands Gemini the record's timestamp (`at`) as the key, and the CLI looks it up as the newest record of that session with that timestamp. The approval reference falls back as today (`approve-<phase>`), with the same limits (threat model item 20).

**Certainty rule** (instructions block and `sdlc-task-tracking` skill): record only an unconditional, unambiguous approval of the waiting result, in any language. A condition, a question, a request for changes, a mixed answer, a quote or anything unclear is not one: record nothing, and ask again with the exact phrase in quotes in the owner's language. Never put words in the owner's mouth or run `--from-prompt` on text the owner did not just write.

### 4. Mode

`prompt-judged` counts as an owner approval in `observe` and `enforce`. The owner accepted that the agent judges intent; the proof is that a fresh human prompt exists and is quoted on the issue.

### 5. Docs and threat model

- Instructions block (`templates/instructions/block.md`): replace "the owner approves with a `/approve` comment" by: the owner answers in the prompt, in any language; the certainty rule; the comment route stays for when no session is open.
- Threat model: the approvals row and "By prompt" get the judged route; new known bypass: an agent that misjudges or lies about intent can record `prompt-judged` on any fresh owner prompt (mitigation: the quote on the issue, the distinct source, a separate agent account); forging `prompts.jsonl` joins item 18.
- FAQ: how to approve; `/approve 11` from another branch.

## Constraints

- Hooks fail open and must answer within 30 s (prompt); the board read uses the existing 6 s deadline.
- The prompt text is still never stored locally; only the issue comment quotes it, on the owner's own issue.
- No other AI model may be called (rule of the kit), so intent is judged by the session's agent.
- Quality gate: `npm run typecheck`, `npm test`, `npm run build`.

## Left to the builder

- Module layout, names of helpers, exact wording of messages and skill bodies.
- How the board query for waiting tasks is cached within one hook run.
- Test structure; a captured Claude Code payload for a typed skill and for a leading-space prompt is wanted as a fixture.
