# Learning Loop: program plan (design, revision 3)

Status: for the owner's approval. Revision 2 was not approved: too large, too slow and too expensive for a benefit nobody has measured yet. Its text stays in the history of this file (commit `c16c84c`) and is the detail behind the roadmap in section 6. Revision 1 (`2026-12-14-learning-loop-design.md`) stays the base where this document is silent.

Nothing here releases anything. The release candidate, the tag, the npm package and any deploy stay with the owner.

## 1. Summary

- **Aim:** better results of everyday agentic development, shown on real tasks, before any larger investment.
- **Size:** five pull requests and one analysis, on issues that already exist. About 55 subagent runs, 5.0 to 6.4 million subagent tokens, 8 to 10 hours of agent time, two working days with the owner's approvals. Revision 2 was 32 to 36 tasks, about a thousand runs and 150 to 250 million tokens.
- **All three goals stay,** each as its smallest working cut:
  - A. Reviews leave structured records; a serious or repeated problem triggers a reflection; the owner approves lessons into a project library; the kit gives each role the lessons that fit its files.
  - B. One kind of experiment: a review replay of the current and the changed version of one role file on a few past cases, same model, same inputs, a decision rule fixed in advance.
  - C. The kit names the weak spot from the records, the variant is tested by B, and the result is a concrete diff for the owner or "keep the current version".
- **Before anything is wired in for users,** a pilot on past tasks says whether the lessons would have been served where they were needed and whether the variant beat the current version. The owner decides on the wiring with those numbers.
- No new subagent run was used for this revision. It is built from the three critiques, the verification of the seven findings and the check of revision 2.

## 2. Approaches considered

| | Approach | Cost | Why / why not |
|---|---|---|---|
| A | Revision 2 with phases cut | 30+ million tokens | Still a platform: tracker-synced ledger, conductor, sandbox, blind judging. Most of it serves rigour that 4 to 6 cases cannot use |
| B | Instructions only: lessons as Markdown that agents maintain, no kit code | about 1 million | Cheapest, but selection is not deterministic, nothing is auditable, and an agent could write its own instructions. Breaks the owner's rules |
| **C** | **Thin deterministic core in the kit, procedure in skills** | **about 5 to 6 million** | **Chosen. The kit stores, selects, counts and decides by fixed rules; agents do the judging work; the owner's merge activates anything** |

## 3. What is built now

| Owner's priority | Mechanism | Task |
|---|---|---|
| 1. Fixes G0 to G3 | See 3.1 | #62 |
| 2. Structured records | `sdlc review record`, `review resolve`, `ruling add`, `task origin`; fix rounds are counted from the recorded verdicts; `sdlc metrics` | #59 |
| 3. Reflection | `sdlc reflect due` and a line printed by `review record` when a trigger fires | #63 |
| 4. Library of verified lessons | Files in `.sdlc/lessons/`, changed only by a pull request the owner merges; `sdlc lesson check` | #63 |
| 5. Lessons for the roles | `sdlc lesson for --role`, run by the role agent itself at the start of its work | #63, #64 |
| 6. Gate audit | `sdlc gate audit`, read-only | #67 |
| 7. Weak spots and proposals | `sdlc improve scan` | #67 |
| Goals B and C | `sdlc experiment`, review replay only, and the skill `sdlc-improvement` | #67, #68 |

### 3.1 Guard fixes (#62, bug fix, not part of the group)

Each changes a control for every project, so the pull request is the owner's merge and each fix is a line in the release notes.

- **G0.** This repository's `merge.risk_paths` get the kit's control files (templates, rendered instruction and role files, the code of gates, merge, approvals, configuration and rendering). Today a task PR that edits them can be merged by the agent.
- **G1.** Recording a `changes` verdict for a commit removes the review evidence of that commit, keeps an audit entry and refuses new review evidence for the same commit. Today an old `pass` outlives a later `changes`.
- **G2.** `.sdlc/agents/custom/**` and the rendered instruction, role and skill files are the owner's merge in every project. Today a task PR can replace a reviewer's prompt and permissions and merge itself.
- **G3.** `Related to`, `Scope:` and `Targets:` are no longer matched inside quoted or fenced text of a PR body.

### 3.2 Records (#59)

- Task 1 is built and reviewed and stays: record shapes for reviews, findings, resolutions, rulings and origins, twelve fixed finding categories, strict validation.
- **Storage is a local append-only JSONL file per clone, shared by its worktrees, never committed and never uploaded.** This replaces the comments on issues of revision 1. It needs no network, no queue and no merge of concurrent edits, and no finding text is published on a public issue. The price: records are not shared between machines or people and are lost with the clone. What must last, the lessons, lives in the repository.
- The ledger has no authority. Gates keep reading only the task's state; review evidence is recorded as today.
- `sdlc metrics`: per task and in total, findings by severity and category, fix rounds per step, regressions and reopens with their cause, lessons served. Records imported from history are counted apart from live ones, per record.
- The owner's seven code-review findings: 1, 3, 4 and 5 are fixed in Task 1; 2 is G1; 6 cannot occur with a local file; 7 is the per-record counting above.
- The thirteen remaining steps of the phase-1 plan approved under revision 1 are replaced by two larger steps: the store with the recording commands, then metrics, docs and the end-to-end test.

### 3.3 Reflection, library, serving (#63)

- **Reflection is due** on a critical finding; an important finding first seen at the final review; a category that already appeared in an earlier task; a regression or reopen traced to a task; three `changes` verdicts on one step. The `diagnostician` writes it. It must first ask for a regression test or a deterministic check, and proposes a lesson only when neither fits.
- **A lesson** is one small file: title, plain text of at most 600 characters, roles, path globs, categories, the issues and findings it rests on. `sdlc lesson check` refuses code fences, command lines, links, a missing basis, and a basis weaker than two issues or one critical finding.
- **Activation.** A lesson is active when its file is on the default branch. Lesson files travel in a pull request that changes nothing else; `.sdlc/` is already the owner's merge. Retiring is the same route. A file on a task branch is never served.
- **Serving.** `sdlc lesson for --role <role>` takes the files from the task's `touch` list and the branch diff, filters by role, ranks by path overlap, then category, then age, and prints at most five lessons and 2,000 characters inside a fixed frame that says they are advice from earlier tasks and never a permission. Same input, same output. Each serving is recorded.
- **Usefulness, as far as it can be counted:** how often a lesson was served, and whether a finding of its categories and paths came back in a task it was served to. No agent opinion is stored as a measurement.

### 3.4 Gate audit, weak spots, one experiment (#67)

- **`sdlc gate audit`** reports, from the existing configuration and git: files in no gate scope, scope and path globs that match nothing, risk and security paths without a test file, and for one task's branch deleted tests and added `.skip` or `.only`. It changes nothing.
- **`sdlc improve scan`** lists, with record ids: categories found in two or more tasks; findings the step review passed and a later review found; steps with three or more fix rounds; causes of regressions; lessons served while their category came back. A fixed table maps each kind to the role or skill file to change. The top entry is the hypothesis.
- **`sdlc experiment`**, review replay only:
  - `init` checks and freezes the plan: hypothesis, role file, digests of the current and the changed version, the cases (commit range and known problems with path, lines and category), the model class, the margin, the run limit. The digest is posted on the task before the first run.
  - The changed version must keep its front matter and grow by at most 15 %. It is never installed: both versions are given as text to the same kind of subagent on the same diff, in a copy outside the repository that holds no answer key.
  - `submit` takes one run per case and version. A repeat is kept and shown, never swapped in.
  - `decide` refuses while a planned run is missing. A known problem counts as caught when a reported finding names the same path with overlapping lines or the same category. **Adopt only if** the changed version catches no fewer known problems on every case, at least two more in total, and reports at most half as many more unmatched findings. The current version is run twice on two cases; if those two runs differ by the margin, the result is "not discriminating". Otherwise: keep the current version.
  - Output: caught, missed and unmatched counts per case and version, tokens per run, the decision, and the diff. The pull request with the diff is opened only when the owner says so.

### 3.5 Wiring (#64, last)

The public `experience` block in the configuration (off by default), one line in the role templates of architect, developer, tester and the three reviewers, the findings block in the reviewer templates, the steps in the execution skill (record each review, check for a due reflection), at most 300 bytes in the always-on instruction block, the guide, the migration notes and the known limits. Until then every new command works only with a contributor switch, so every intermediate `main` can be released.

## 4. Tasks, order, who merges

| Order | Issue | Type | Content | Size | Merge |
|---|---|---|---|---|---|
| 1 | #62 | bug fix (was feature; leaves the group) | G0 to G3 | M | owner |
| 1, in parallel | #59 | feature, inert | records, metrics | M | `sdlc merge` |
| 2 | #63 | feature, inert | reflection, library, serving | M | `sdlc merge` |
| 3 | #67 | feature, inert | gate audit, scan, experiment | M | `sdlc merge` |
| 4 | #68 | analysis | pilot, run with the build of #67 | | owner's `/accept` |
| 5 | #64 | feature, wires the group in | templates, skills, configuration, docs | M | owner |
| if the pilot adopts a variant | new | feature | the tested diff of one role file | S | owner |

- `sdlc merge` decides who merges. The three inert tasks are new modules, command registration, tests and docs; if it names an owner reason, the PR is handed to the owner.
- Until G1 is released, this repository merges with kit 0.6.0: `sdlc merge` runs only after the last final review of the head commit.
- **Approvals:** this plan; then one round for the diagnosis of #62, the designs of #63, #67 and #64 and the plan of #59; then one round for the four remaining plans. The owner can name several issues in one message.
- **Reviews:** one step review per implementation step (Sonnet), one independent final review per pull request (Opus), a security review where a security path or untrusted text is involved (#62, #63). The final and security review of #64 are the one consolidated review of the whole program: architecture, code quality, security, learning, experiment method, optimization, integration and regression, release readiness. It replaces the eight audits.
- **Development build:** this repository keeps running kit 0.6.0. The new commands are used from the build of the task branch with the contributor switch; they write only the local file.
- Release preparation (`sdlc release plan`, notes, migration, known limits, the draft of the release PR body) follows #64. No release candidate without the owner's word.

## 5. How the practical benefit is checked

**Before the wiring, in the pilot (#68).** Every number is labelled reconstructed, simulated or measured.

1. Past tasks of the authorised private project, already analysed in this program, and of the kit's own history are imported as records, offline and into a private directory. Does the scan name the repeated problems that the manual analysis found?
2. In time order: lessons are drafted only from tasks before task T. Would `lesson for` have served a lesson that matches a finding T really had? Reported as hits, misses and served-but-unrelated, against "newest five".
3. One experiment on the top entry of the scan, 4 to 6 cases, two runs per case and two repeats: 10 to 14 runs. If fewer than four cases qualify, it is reported as not run.
4. Live records from the tasks of this program.

Details of the private project stay private; the public issue gets counts only.

**After the release, on new work,** `sdlc metrics` gives three numbers per task: serious findings first seen at the final review; findings that came back in a category and path covered by an active lesson; fix rounds per step. After ten tracked tasks with the loop on, the owner compares them with the ten before and decides: extend, keep, or switch off.

## 6. Deferred (roadmap)

Kept as backlog issues #65 (workflow experiments) and #66 (continuous improvement), which leave group #61, and as revision 2 in the history of this file.

- Records synced to the tracker and shared between machines; provenance of each step.
- Delivery of lessons checked by a hook; acknowledgements; the seven usefulness states; automatic lesson audit.
- One rule set for handoff and merge, "controls changed" as owner reasons, waivers.
- The general experiment platform: kit-issued runs, sandbox, blind judging, identical-copy and weakened-variant controls, statistics, many runs.
- Replays of testing, debugging, planning and architecture; optimization of every role, of the split of work and of model routing.
- Watch and rollback after an adoption; fixed blocks in role files.
- Eight separate audits; the pilot on twelve or more tasks.

## 7. What this gives, and what it does not yet

**Gives:** three holes in merge authority closed; every review leaves data instead of chat text; repeated and serious problems are noticed by a rule, not by memory; lessons the owner approved reach the four roles at the start of their work; a list of weak spots with evidence; one worked example from weak spot to tested diff; numbers for the decision on further investment.

**Not yet:** evidence that lessons reduce defects on future work, which needs weeks of real tasks; confidence beyond an indication, since four to six cases show only clear differences; experiments other than review replay; records shared between machines; enforced delivery of lessons; an isolated sandbox; anything automatic after an adoption.

## 8. Cost

**Spent so far (measured):** seven Opus dispatches, 1,378,284 subagent tokens as reported by the harness, about 48 minutes of agent time. Two earlier Sonnet dispatches were not recorded. Revision 3 used no subagent.

| Stage | Runs | Tokens, estimate | Agent time | Expected benefit |
|---|---|---|---|---|
| #62 guards | 8 | 0.8 to 1.0 M | 1 to 1.5 h | three confirmed holes closed |
| #59 records | 7 | 0.8 to 1.0 M | 1 to 1.5 h | reviews leave data |
| #63 lessons | 10 | 1.0 to 1.3 M | 1.5 to 2 h | goal A works end to end |
| #67 audit, scan, experiment | 9 | 0.9 to 1.2 M | 1.5 h | weak spots; goals B and C as a mechanism |
| #68 pilot | 13 to 17 | 0.8 to 1.0 M | 1.5 to 2 h | numbers for the wiring decision; a diff or "keep" |
| #64 wiring, consolidated review, release preparation | 6 | 0.7 to 0.9 M | 1 h | usable by projects after a release |
| **Total** | **53 to 57** | **5.0 to 6.4 M** | **8 to 10 h** | |

- **Basis of the estimate:** measured dispatches of this program (130,000 to 245,000 tokens and 2.5 to 9 minutes each), two or three large steps per task, one fix round per task. It is an estimate, not a measurement. The first check comes early: if #62 and #59 together cost more than 2.0 million, the forecast is redone and shown to the owner before #63 starts.
- **The 5 million target** is the low end of the estimate and holds only if fix rounds stay rare. To hold it firmly, `gate audit` and the repeated baseline runs would be deferred (about 0.4 million); the gate audit is on the owner's list, so this is not proposed.
- **Routing:** Haiku for lookups and mechanical edits; Sonnet for implementation, tests, docs, step reviews and both sides of every replay; Opus for the five final reviews, three security reviews, the one variant, and a step that fails twice. That is 9 to 11 Opus runs instead of all of them.
- **What cannot be measured:** the harness reports tokens per subagent dispatch; how it counts cached input is not visible, and the orchestrating session's own use is not reported as a number. The estimates above are in the same unit as those of revision 2. As a second, countable limit: at most 65 subagent runs in all, 14 of them experiment runs.
- **Reporting and stops:** before each stage the owner gets runs, tokens, time, the running total and the expected benefit. If the forecast for the whole program passes 7 million, the remaining replays stop first and the decision goes to the owner. Nothing is dispatched that could take the total past 9 million without the owner's explicit word; the owner's limit is 10 million.
- **Calendar:** one working day is not realistic for five pull requests with independent reviews. Two are, if each approval round and the two owner merges take about an hour.

## 9. Revision 2 against revision 3

| | Revision 2 | Revision 3 |
|---|---|---|
| Tracked tasks | 32 to 36, most of them new | 6 existing issues, 1 more only if a variant is adopted |
| Pull requests | about 30 | 5 |
| Approval rounds | two per task, batched by wave | 3 in all, plus 2 merges and 1 acceptance |
| Subagent runs | about 1,000 | about 55, limit 65 |
| Subagent tokens | 150 to 250 million | 5.0 to 6.4 million |
| Models | Opus for everything | Sonnet by default, Opus for 9 to 11 runs, Haiku for lookups |
| Time | several weeks | 8 to 10 hours of agent time, two working days |
| Final audit | eight audits | one consolidated review |
| Goal A | complete, with seven usefulness states | complete in its simple form |
| Goals B and C | general platform, four replay kinds | one replay kind, one worked example |
| Proof of benefit | pilot on 12 or more tasks, after everything is built | pilot before the wiring, then ten real tasks |

## 10. Safety and compatibility

Unchanged from the owner's rules: off by default, and a project without the block behaves as before except for the guard fixes; gates never read the ledger; a lesson or a variant becomes active only through the owner's merge; stored text is untrusted, served as plain text in a fixed frame and never executed; nothing leaves the clone; the kit calls no model and needs no service; every new check only reports, in both modes; a broken file or record is skipped with a warning; everything is commands and files, so all four harnesses can use it. No sandbox or security mechanism is switched off.

## 11. Decisions this approval covers

1. The scope of sections 3 and 4; everything in section 6 waits for real results.
2. Records in a local file per clone instead of comments on issues.
3. The budget and stops of section 8: expected 5.0 to 6.4 million, target 5, a new forecast after the first two tasks, stop and ask at a forecast of 7, never past 9 without the owner.
4. Model routing as in section 8.
5. #62 and #64 are the owner's merge; #59, #63 and #67 merge with `sdlc merge` when the gate and the independent review are recorded.
6. #62 becomes a bug fix and leaves group #61; #65 and #66 leave the group and stay in the backlog as the roadmap.
7. The pilot reads the private project's local clone; only counts are published.
8. The wiring (#64) is decided after the pilot. If the pilot shows no value, the code stays inert and nothing changes for users.
9. No release without the owner's explicit approval.
