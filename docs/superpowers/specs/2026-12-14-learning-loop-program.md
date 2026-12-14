# Learning Loop: program plan (design, revision 2)

Status: for the owner's approval. Base: `2026-12-14-learning-loop-design.md` (revision 1, approved). This document says what changes, cuts the work into tracked tasks, and fixes the order, the pilot, the final audit and the release preparation. Where it is silent, revision 1 stands.

Nothing here releases anything. The release candidate, the tag, the npm package and any deploy stay with the owner.

## 1. Summary

- The owner extended #59 into a program: seven phases, a pilot, a final audit and one common release. Three results must be shown, not only built: (A) lessons from finished tasks reach later relevant tasks, (B) workflow variants are compared under controlled conditions, (C) the kit finds a weak spot of a skill or agent, creates variants, tests them, picks the better one or keeps the current one, and prepares the change for the owner.
- Three independent critiques of revision 1 (learning and memory; experiments and optimization; security, reliability and integration), a verification of the owner's seven code-review findings and an independent check of this plan came back. All seven findings hold, three of them in part. The critiques found twelve blockers and the check four more. Each has a fix in this plan.
- Four principles change:
  1. **Gates read only the task's state, never the ledger.** The ledger is input for measuring and learning. A backfilled or queued record can then never open a gate.
  2. **Anything "active" is read from the default branch and becomes active only through a pull request the owner merges.** Lessons, role variants and optimizations on a task branch are proposals and are never served.
  3. **The kit conducts every experiment; the agent only relays.** The kit issues each run, fixes the order from a seed, keeps the answer key, counts every started run and refuses a decision while one is missing. The kit still calls no model.
  4. **Every number says how it was obtained:** synthetic test, reconstructed history, simulated experiment, or measured on new tasks. The columns are never added together.
- Three defects of the released kit are fixed first, each as its own task with the owner's merge, because each changes a control: review evidence for a commit outlives a later `changes` verdict; a task PR can replace a role's prompt and permissions; quoted text in a PR body can forge a control line.
- The work is cut into small tasks, because the kit accepts only plans of size S or M with at most 20 files: 4 guard tasks, 21 members of group #61 (20 that build the phases inert, and 1 that wires them in last), one task for the first lessons pull request, the pilot in two parts, the final audit, and 3 to 7 experiment tasks. That is 32 to 36 tracked tasks, before the fixes the audit asks for. It is several weeks of work across many sessions, not one sitting. Section 12 has the cost so far and the estimate; section 14 says where it could be made smaller.
- What the program cannot prove: section 13. Decisions that are the owner's: section 14.

## 2. What counts as met

| Goal | Built | Tested | Shown |
|---|---|---|---|
| A. Learning between tasks | records, reflection, lessons, serving, usefulness states | unit, integration and end-to-end tests per task | On frozen history: lessons built only from tasks before T, and only those with target paths, are selected for T and match its labelled findings at least as often as "newest first" within the same budget. On new work: tasks of wave 3 receive lessons that were built from waves 0 to 2 and merged by the owner, recorded with the development build |
| B. Workflow experiments | pre-registration, isolated replay, blind judging, controls, decision | same | At least two experiments on past cases end in a decision whose table accounts for every issued run; an identical copy does not win; a deliberately weakened variant loses by the margin an adoption needs; a planted leak is detected |
| C. Automatic optimization | scan, variants, validation, runs, decision, patch, pull request, watch, rollback | same | For one skill and one agent of the kit's own templates the loop runs from real records to a decision, with up to three pre-registered hypotheses per target. Each adoption has a pull request for the owner whose bytes equal the tested variant |

If selection does not beat "newest first", A is reported as not shown. If no hypothesis is adopted, C is reported as "mechanism complete and tested, not shown". A decision rule is never loosened after the fact, and a report, a recommendation or a list never counts as C. "Shown" never means "proven to help on future work"; section 13 says why.

## 3. Sources of this revision

- The owner's extended brief of 2026-12-14 (kept outside the repository).
- Critique 1, learning and memory: 2 blockers, 12 major findings.
- Critique 2, experiment method and optimization: 4 blockers, 12 major findings.
- Critique 3, security, reliability, integration: 6 blockers, 17 major findings.
- Verification of the owner's seven code-review findings against the code and the plan.
- Independent check of this plan against the brief, the critiques, the kit's rules and the code: 4 blockers, 20 major findings.
- The kit as it is on `main` after #56 and #57: Ready blocks, pull, `sdlc gate run`, `sdlc merge`, feature groups and batched releases. Revision 1 was written before these were turned on.

## 4. Architecture

```mermaid
flowchart TD
  subgraph Authority
    ST[Task state comment<br/>gate runs, review evidence, waivers,<br/>pre-registration, tested variant hash]
    MAIN[Default branch<br/>active lessons, role files, config]
    OWN[Owner's merge and approvals]
  end
  subgraph Learning input
    LG[Ledger: reviews, findings, rulings,<br/>context, steps, served, acks]
    EX[Experiment records<br/>on the experiment's own task]
  end
  W[Agents and subagents at work] -->|sdlc review record, ruling add ...| LG
  W -->|gate run, final review verdict| ST
  ST --> DG[deliveryGates<br/>one rule set for handoff and merge]
  DG -->|owner reasons| OWN
  LG --> RF[Reflection] --> CA[Lesson candidates<br/>ledger records, never served]
  CA -->|sdlc lesson propose: kit-built PR| OWN
  OWN --> MAIN
  MAIN -->|sdlc lesson for: deterministic ranking, budget| W
  LG --> SC[optimize scan: weak spots, ranked hypotheses]
  SC --> PR[Pre-registration<br/>approved by the owner, frozen in the state]
  PR --> CO[Conductor: issued runs, seeded order,<br/>sandbox, answer key, blind packets]
  CO -->|exact dispatch lines| W
  CO --> EX --> DE[Decision: adopt, keep baseline,<br/>inconclusive, aborted]
  DE -->|patch = tested bytes, optimization PR| OWN
  MAIN --> WA[Watch after adoption] -->|alarm, revert PR| OWN
```

Trust boundaries:

- **State comment:** the only input of gates. Written at once, never queued. It also holds what a gate must compare against: waivers, the approved pre-registration of an experiment, the hash of the tested variant.
- **Ledger:** self-reported by agents. It never carries authority: the `decidedBy` field of a ruling is information for counting, and no code treats it as an approval. Text in it is untrusted: it never reaches a shell, a template renderer or a control line of a pull-request body.
- **Default branch:** the only source of active lessons, role files and the baseline of an experiment.
- **Local cache (`.sdlc/cache/`):** the queue, raw experiment outputs, variant texts and answer keys. Git-ignored, never synced, never read by a gate.
- **Experiment workspace:** outside the repository, stripped of configuration, harness settings, instruction files and environment files. Under its marker `sdlc` refuses every tracker write.

## 5. Changes against revision 1

| # | Revision 1 | Revision 2 | Why |
|---|---|---|---|
| 1 | The handoff check reads the ledger; a final `changes` records no evidence | Gates read only the state. A final `changes` removes the review evidence of that commit and remembers the commit (guard task G1) | Owner's findings 1 and 2. Removal is the only fix an older kit in CI also respects |
| 2 | One ledger comment per login, edited in place | Append-only: every flush posts new comments, nothing is edited; unknown lines are never dropped; size counted in bytes; flush at phase boundaries and `sdlc sync` | Owner's finding 6: two checkouts under one login lose records; an older kit rewrites away newer lines |
| 3 | Records describe the reviewer only | Optional provenance from phase 1: a `context` record (kit version, harness, mode, base commit, digests of the configuration, the instruction block, rendered roles and skills, active lessons), a `step` record (role, tier, model, brief digest, reported tokens, duration), `author` on reviews, line ranges and `sameAs` / `introducedIn` on findings, the fix commit on resolutions and origins, paths and category on rulings, and optional experiment, run and variant ids on every record | Phases 4 to 7 cannot attribute any outcome without it, and it cannot be added to old records later |
| 4 | Unknown record type is a problem; sources `live` and `backfill`; all types in one file | The reader skips and counts unknown types and sources; sources add `replay` and `simulated`, which never enter measured numbers; a record registry lets each later phase add its types in its own module | Forward compatibility; four kinds of evidence; eight tasks would otherwise edit one file |
| 5 | A task with one backfill record is "reconstructed" as a whole | Numbers are classified by record: measured uses live records only; a task with both kinds is shown as `mixed`; `ledger import` refuses a task that is not Done or Cancelled | Owner's finding 7 |
| 6 | Lesson candidates are files in the task's pull request | A candidate is a ledger record. Files hold only `active` and `retired` lessons and change only through a kit-built `lessons/<date>` pull request that the owner merges | Lesson files in a task PR are outside the plan's `touch` list and under `.sdlc/`, so every reflection would block the task and take the agent merge away |
| 7 | Lessons are read from the working tree | Read from the default branch only | A branch could add an `active` file and have it served before any merge |
| 8 | "Not applicable" marked at a reflection | Stored: `served` (what the kit observed), `ack` (what an agent claims), the owner's retirement for `wrong`. The seven states are computed, and every report prints the basis | Keeps an agent's opinion apart from a measurement |
| 9 | Probe 1 (review replay), run by the agent | An experiment is a tracked task of an existing type whose plan carries a pre-registration the owner approves; kit-issued runs, a sandbox, blind judging, mandatory controls and a decision rule fixed in advance | Without it results can be reported selectively |
| 10 | Probe 2 (second design) and `sdlc risk` | Dropped from this program | A second design on live work has no comparison and does not serve goal B |
| 11 | Graph expansion for lesson selection, lesson export, export of aggregates to the kit | Dropped until a measured need | No measured need; nothing moves between projects |
| 12 | Phase 6 is an improvement report | Phase 6 is the deterministic scan that phase 7 consumes: weak spots and ranked hypotheses, every statement with record ids | A report alone does not meet goal C |
| 13 | Automatic edits of skills and agents rejected (18.2) | Still no edit becomes active on its own. New: the kit creates the variant and tests it before it proposes, and prepares the pull request. Activation stays the owner's merge | The owner's goal C |
| 14 | "Controls changed" is a line in the PR body | Each signal is an owner reason in the shared gate function, so it stops `sdlc merge` | A line of text stops nothing |
| 15 | Instruction-size warning at 16,000 characters | Threshold from the measured size (this repository's block: 17,799 bytes) plus a program budget of 600 for all seven phases; the check names its unit; a test pins the size of the template block | The block already exceeds 16,000 through flow, merge, groups and releases |
| 16 | The pilot writes records to the reference project's issues | The pilot runs offline from local clones into a private directory; nothing is written to the reference project; the public issue gets aggregate numbers only | The reference project is read-only, and its details are private |

Unchanged from revision 1: approach A, no embeddings or service, no reflection after every step, no randomised trials on live tasks, no implementation of a live task twice, no model choosing mandatory checks, no automatic sharing between projects, no project override for kit skills, the `diagnostician` writes reflections, observe mode only warns.

## 6. Phases

Every phase lists what it adds to revision 1 and the acceptance criterion that unit tests alone cannot meet. Section 7 has the task cut.

### Guard tasks, before the phases

These are not members of the group: each changes behaviour for every project as soon as it is released, so none of them is inert. Each is the owner's merge and a line in the release notes.

**G0, owner-merge coverage in this repository (`tooling`).** `sdlc.config.yaml` adds to `merge.risk_paths` the kit's control files: the templates agents are told to follow, the rendered files that drive this repository's own agents (`CLAUDE.md`, `.claude/agents/**`, `.claude/skills/**`), and the code of gates, approvals, merge, trust, configuration and rendering; and to `merge.security_paths` the learning-input code. Today `templates/**` and the gate code can be merged with `sdlc merge`. `sdlc merge` reads these lists from the default branch, so G0 protects the program's own pull requests from the moment it merges. Every later task needs G0.

**G1, a later `changes` verdict revokes the review evidence of the same commit (`bugfix`).** A final `changes` removes every review evidence record of that commit from the state, keeps an audit entry of the removal, and remembers the commit; `sdlc evidence add --kind review` refuses that commit afterwards. A way to record a `changes` verdict without the ledger closes the same hole for projects that never turn the loop on. If auto-merge is already on for the pull request, the command says how to turn it off. The managed instruction line "record nothing for `Verdict: changes`" changes with it. Regression tests: pass then changes on one commit refuses the merge; changes then a new commit with a pass merges; state written by an older kit reads unchanged.

**G2, role and instruction files are the owner's merge (`bugfix`).** `.sdlc/agents/custom/**` and the rendered instruction, role and skill files become owner-merge paths in every project. Today a task PR can replace the final reviewer's prompt, including its permission to edit, and merge itself.

**G3, quoted text cannot forge a control line of a PR body (`bugfix`).** `Related to`, `Scope:` and `Targets:` are matched as bullets anywhere in the body today. The parser is tightened, untrusted text is rendered behind a fixed key and escaped, and one hostile-string corpus runs through every parser of the kit.

### Phase 1: record and measure (#59 and five new members)

The approved plan stays the base (Task 1 is built and reviewed; the owner's findings 1, 3, 4 and 5 are fixed in it with regression tests). Changes: rows 1 to 5 and 15 of section 5, and:

- A file store beside the tracker store: the same records in a JSONL file (`--ledger-file`), used by the pilot, by offline work and by the development build.
- `sdlc review record --kind final` needs `--pr`. A pass writes review evidence to the state; a `changes` revokes it through G1. Task 7 of the old plan (handoff check from the ledger) is dropped; phase 2 gives handoff and merge one rule set.
- A finding of category `security` and its resolutions stay in the local queue until the finding is resolved as fixed and the task's final pull request is merged, or the owner releases it. An unfixed security finding is then not published on an issue of a public repository. The review's counts are synced.
- The execution skill keeps a digest of each step brief, so step-level replays are possible for tasks recorded from now on.
- **The contributor switch.** Until the wiring member merges, the configuration accepts the `experience` block only when a contributor switch is set, and every part of the old plan that ran for all projects (the reopen reason, the `doctor` size check) sits behind the same switch. Every intermediate `main` can then be released without exposing half of the program.

Accepted when: at least three program tasks that merged after the recording commands exist carry live records (a step review, a final review, a finding with its resolution) in the development ledger file, and `sdlc metrics --ledger-file` prints their measured rows, with unknown values printed as unknown (checked in pilot part A); without the block, rendered files are byte-identical to the previous release except the one managed line that G1 changes (golden test); a ledger fixture written by a "newer" kit loses no line when this kit flushes; adding backfill records changes no measured number.

### Phase 2: deterministic guards (#62 and one new member)

All of it is on only with the block, so it is inert until the wiring member.

- One pure function, `deliveryGates`, for `sdlc review handoff` and `sdlc merge`. The merge keeps today's behaviour. With the guards on and `merge_policy: agent_when_green`, handoff uses the same function: enforce mode refuses what merge would report as missing, observe mode records a gap for each.
- "Controls changed" signals, computed from the PR's files and diff, each an owner reason: a control path changed; a test file deleted; `.skip`, `.only`, `xit`, `xdescribe`, `eslint-disable`, `@ts-ignore` or `@ts-nocheck` added; an npm script that a gate command runs changed; a waiver on the task.
- Unresolved review threads are checked at handoff and merge.
- Gate runs are recorded with the commands that ran, their scope and result.
- `sdlc gate audit`: files in no scope, risk and security paths without a test, proposed scopes. It never changes the configuration.
- Waivers: an entry in the task's state with what, why and until when. A waiver is an owner reason; the owner's merge is its approval.

Accepted when: with the guards on, handoff in enforce mode refuses exactly when merge reports something missing (table test over all fixtures); a PR fixture that deletes a test or adds `.skip` gets an owner reason from `sdlc merge`; the audit runs on a fixture configuration with scopes and on the kit's own merged pull requests, with the counts of what it and the thread check would have flagged reported (reconstructed).

### Phase 3: lessons and reflection (#63 and two new members)

- Lesson files: `active` and `retired` only, with `targets` (finding categories and paths), evidence in ledger ids with a computed strength, and the commit at activation.
- One pure function `matches(finding, lesson)`. Confirmation, recurrence, miss rate and the pilot all use it.
- Evidence strength is computed: verified by an external review thread, by a fix commit on the default branch that touches the finding's paths, by a regression traced to the task, or agent-only. Activation counts only verified evidence: two issues, or one serious finding verified externally or by a regression.
- Reflection is due on a serious finding, a reopen, a regression or three fix rounds, and on a decision that went well: a recorded ruling that held on a risky task raises the confidence of the lessons served for it. No free-text "success lessons". The kit lists due reflections when the review phase starts and at handoff; a due reflection without a record is a gap (not an unsafe one).
- Remedy ladder: a regression test, then a deterministic check or gate scope, then a lesson. A lesson must say why a higher rung does not fit. A remedy outside the task's `touch` list becomes a backlog task with an origin link.
- `sdlc lesson propose` builds the `lessons/<date>` branch and pull request the way `sdlc release candidate` builds a release; `sdlc merge` and `sdlc reconcile` treat it like a release PR: the owner's, with no task of its own.
- `sdlc lesson audit --propose` puts retirements and narrowings into the same kind of PR by fixed rules: ineffective twice, off target in most servings, paths renamed or gone, duplicate of another lesson, contradiction with another lesson.

Accepted when: on the pilot's frozen labels, candidates with at least one target path that were built only from tasks before T are counted against the labelled findings of later tasks, with hits, misses and selected-but-not-matching reported; a branch that adds an `active` lesson file gets none served; `sdlc merge` leaves a lessons PR to the owner.

### Phase 4: context for agents (#64 and one new member)

- `sdlc lesson for --role --phase --type --files` ranks by role, phase, task type, overlap of the files with a lesson's paths, the history of those files and a confidence computed from the lesson file alone. Same input, same output.
- Files per phase: the plan's `touch` list first, then the diff; at brainstorming a second pass after the architect names the modules.
- A budget in lessons and characters per serving, and the program budget for the always-on instruction block.
- A `served` record per serving with lesson and block digests, and how delivery was observed: verified by the hook, printed by the kit, or claimed.
- The seven states, computed: provided, used, unusable, ignored (meaning unacknowledged), effective, ineffective, wrong. "Effective" is reported as correlation, never as prevention. "Wrong" needs the owner's merge of a retirement; until then it is shown as disputed.
- A capability table per harness: where delivery to a subagent can be verified (Claude Code), where it is printed or claimed (Codex, Gemini CLI), and where only instructions apply (`agents-md`).

Accepted when: goal A's two "shown" conditions of section 2 hold or are reported as not shown; delivery is recorded as `printed` on a real task of this program and as verified by the hook in the end-to-end test with a Claude Code payload; the always-on block stayed inside its budget.

### Phase 5: workflow experiments (#65 and three new members)

- An experiment is a task of an existing type whose plan carries, beside the Ready block, a fenced `sdlc-experiment` block: hypothesis, component, `phase_from`, baseline, number of variants, case pool, seeded split into development and validation cases, primary measure and guards, decision rule, controls, budget in runs and wall time, model classes. The owner's approval of the plan approves the budget. The parsed block is stored in the task's state like the Ready record, and `prepare`, `next` and `decide` refuse once the stored revision differs from the one the first run was issued under. A change after approval is a new experiment.
- Records: experiment, variant, run, judgment, decision, with ids for the experiment, the run and the variant, digests of the workflow, role and skill versions, the model, the input digest, results and the decision with reasons. They live on the experiment task's own issue. Nothing is written to the ledger of a replayed task.
- The conductor: `prepare` (cases, split, seeded run plan, budget check), `next` (one workspace and one exact dispatch line; the arm is in neither), `submit` (digests, leak tripwire, oracle tests), `judge-next` and `judge-submit` (blind packets with seeded anonymous ids, structured answers), `decide` (refused while a run or packet is unaccounted for).
- The sandbox: a workspace outside the repository from `git archive`, without history, configuration, harness settings, instruction files or environment files; the answer key never inside; `sdlc` refuses tracker writes under the marker on every harness; commands run with an environment allowlist that passes no token. On Claude Code the hook also refuses a subagent dispatch that is not an issued line and a read of the answer-key directory. Network isolation is not enforced, and the documentation says so.
- **A change is tested from the phase it changes.** The kit refuses to count a review replay as evidence for a planning or design change. Built kinds: review replay; testing replay (the test must fail before the fix and pass after it); debugging replay; a planning slice replay on a few small cases, which also covers a change of how the implementation is split. Changes at brainstorming and architecture are possible only as a labelled surrogate. The model class of a role and the serving of lessons are factors of the same kinds.
- Mandatory controls in every experiment: baseline against a byte-identical copy must not produce a winner, and a deliberately weakened variant must lose by the margin an adoption needs. If either fails, the outcome is `aborted: not discriminating`.
- Outcomes: adopt, keep baseline, inconclusive (treated as keep baseline), aborted. Reported: per-case win, tie and loss counts, instability between repeats, an exact sign test as a description, known findings missed (false negatives), false positives as judged plausibility, regressions on the cases the baseline passed, runs and wall time. With ten paired cases only nine or ten wins are below 0.05, and the report says so. No percentages of small counts.

Accepted when: goal B's "shown" conditions of section 2 hold on at least six eligible past cases, with one review-replay and one testing-replay experiment.

### Phase 6: continuous improvement (#66)

`sdlc optimize scan`, deterministic, on development cases only: categories of serious findings that came back across tasks and the phase they escaped from; roles whose steps need many fix rounds; findings a step review missed and a later review found; lessons served while their category returned; causes of reopens and regressions. A fixed table maps a phase to the component to change. Hypotheses are ranked by the strength and number of their evidence, the tasks affected, the risk (a control path means the owner) and the cost in runs. Every printed statement carries record ids; one without is refused.

Accepted when: from the program's own records and the kit's history the scan names at least one weak spot with its evidence ids, and the hypothesis that phase 7 runs is the top-ranked one or the reason it was skipped is recorded.

### Phase 7: automatic optimization of skills and agents (#67 and one new member)

The owner's twelve steps, as one loop:

1. `optimize scan` finds the weak spot in real records.
2. The kit prepares an experiment task with the pre-registration filled in. The owner approves it, with the budget.
3. An architect subagent writes up to three variants into the local variant store. The kit validates each: front matter unchanged (the tier only in a model-class experiment, never the permission to edit), fixed blocks around approval, merge, gate, security and secret rules byte-identical, command lines a subset of the baseline's, size at most the baseline plus 15 %, no "controls changed" signal.
4. Isolated runs, on development cases and then on validation cases, with both controls.
5. Comparison with the current version, per case.
6. Independent blind judging.
7. Regression check on the cases the baseline passed, and the kit's own tests with the variant rendered.
8. Decision: the best variant, or the current version. `decide` writes the hash of the tested variant into the task's state.
9. `optimize patch` writes the diff. Its bytes must hash to the value in the state, or handoff and merge refuse the PR.
10. A pull request on the experiment task with the hypothesis, the decision, the per-case table, the controls, the guards, the runs spent and the rollback command. It is always the owner's merge.
11. After adoption `optimize watch` compares the target and guard measures on later tasks with the window fixed in advance. It is labelled as observation.
12. A guard over its threshold raises an alarm at session start, and `optimize rollback` prepares a bug-fix task with the revert PR for the owner.

What may be optimized, and where the result lands: role prompts and reviewer checklists (role templates in the kit; a validated `.sdlc/agents/custom/<role>.md` in a project), skill content and structure (the kit's templates), the split of work between roles, the coordination of subagents, the order and frequency of reviews and the way context is served (the text of the execution skill and of the role templates), the model class of a role (a configuration change). Each of these is a control path, so each is the owner's merge.

Never, and enforced by the validator, the control paths and the owner's merge: changing approval rules, widening permissions, weakening gates or security rules, bypassing the sandbox, removing a control, switching off a mandatory test, approving its own change, publishing the kit, moving private data between projects.

Accepted when: goal C's "shown" conditions of section 2 hold or are reported as not shown; a variant that edits a fixed block or grants the permission to edit is refused; an adoption followed by a seeded worse measure raises the alarm and prepares the revert PR, on a fake tracker and labelled as simulated, never as a real public issue.

### Wiring member, last

It removes the contributor switch: the public configuration schema for all phases in one step (unknown sub-keys are a `doctor` warning, not a parse error that switches every hook off), the `doctor` size check and the reopen reason for every project, `doctor` reporting a running kit older than `kit_ref`, the guide, the migration guide, the installation guide, examples, the capability table per harness and the known limits. It is the group's one member with `inert: false`, and it merges after the pilot, the audit and the audit's fixes, so only reviewed and audited code is wired in.

## 7. Task cut and order

Rules of the cut: every plan is size S or M; every `touch` entry is a file or a new leaf directory, never `src`, `src/core`, `tests` or `templates` as a whole; each member writes the reference section of its own commands and its line under `Unreleased` in the changelog, marked as behind the contributor switch. Each task has its own worktree, branch `task/<issue>-<slug>` and pull request to `main`.

| Wave | Task | Issue | Type | Content | Merges after |
|---|---|---|---|---|---|
| 0 | G0 | new | tooling | owner-merge coverage in this repository | |
| 0 | G1 | new | bugfix | `changes` revokes review evidence | G0 |
| 0 | G2 | new | bugfix | role and instruction files are the owner's merge | G0 |
| 0 | G3 | new | bugfix | PR-body control lines, hostile-text corpus | G0 |
| 1 | 1a | #59 | feature | record reader and registry, provenance and experiment fields, configuration block behind the switch, findings block | G0 |
| 1 | 1b | new | feature | append-only comments, queue, flush points, file store, security hold | 1a |
| 1 | 1c | new | feature | `review record`, `resolve`, `import` | 1b, G1 |
| 1 | 1d | new | feature | `ruling add`, `task origin`, reopen reason, `context` and `step` records | 1b |
| 1 | 1e | new | feature | `ledger import`, `metrics` | 1b |
| 1 | 1f | new | feature | reviewer templates and skills that return findings as data, `doctor` size check, end-to-end test | 1c, 1d, 1e |
| 1 | P-A | #68 | analysis | pilot part A: eligibility audit, frozen labels, baseline | 1e |
| 2 | 2a | #62 | feature | `deliveryGates`, flush at handoff, "controls changed", review threads | 1c, G2 |
| 2 | 2b | new | feature | gate records, `gate audit`, waivers | 1b, 2a |
| 2 | 3a | #63 | feature | lesson files, matching, evidence strength, candidates | 1c |
| 2 | 3b | new | feature | reflection, due reflections | 3a, 1d |
| 2 | 3c | new | feature | lessons PR, lesson audit | 3a |
| 2 | 4a | #64 | feature | selection, ranking, budget, `lesson for` | 3a |
| 2 | 4b | new | feature | `served` and `ack`, marker, hook check, states, usefulness | 4a |
| 2 | L1 | new | tooling | lessons from waves 0 to 2: reflection and the first lessons PR for the owner | 3b, 3c, 4a |
| 3 | 5a | #65 | feature | pre-registration in the state, experiment records, `prepare`, `decide` | 1b |
| 3 | 5b | new | feature | sandbox, write refusal, environment allowlist, hook rules | 5a |
| 3 | 5c | new | feature | `next`, `submit`, scorers, leak tripwire | 5a, 5b |
| 3 | 5d | new | feature | blind judging | 5c |
| 3 | 6 | #66 | feature | `optimize scan`, ranked hypotheses | 1e, 3a, 5a |
| 3 | 7a | #67 | feature | variant validator and store, tested hash in the state, patch, optimization PR rule | 5d, 6, 2a |
| 3 | 7b | new | feature | watch, rollback | 7a |
| 4 | P-B | new | analysis | pilot part B: lessons, experiments, optimization on past tasks | all of the above |
| 4 | E1 to E3, up to E7 | new | tooling | one experiment each, outside the group, with its pre-registration as the plan | P-B started |
| 4 | A | new | analysis | final independent audit, eight reviews; fixes as members of the group | P-B |
| 5 | W | new | feature | wiring | A and its fixes |

Members of group #61: #59, #62 to #67, the new feature tasks of waves 1 to 3, the audit's fix tasks and W. Every member except W merges with `inert: true`. The guard tasks, L1, the experiment tasks, the pilot and the audit are not feature members: they either change behaviour for everyone (guards) or never ship code.

Who merges: `sdlc merge` decides from the lists on the default branch. After G0 most program pull requests touch a control or risk path and are the owner's merge; the rest merge when the gate run, the independent final review and, on a security path, the security review are recorded for the head commit.

Shared files: 1a adds the record registry so later record types live in their own modules. `src/commands/review.ts` and `src/core/mergeGates.ts` are owned by G1, then 1c (new commands in their own files), then 2a. State types are owned by G1, then 1d, then 2b, then 5a. One file has one owner at a time; rebase conflicts in `src/cli.ts` and `CHANGELOG.md` are expected and trivial.

Approvals are batched by wave: the designs of a wave are published together, then its plans. The owner can approve several in one message by naming the issues.

## 8. How the work is run

| Role in the brief | Agent | Model |
|---|---|---|
| Software Architect | `sdlc-architect` | Opus |
| Learning Systems Architect | `sdlc-architect`, separate instance with the learning brief | Opus |
| Experiment Design Specialist | `sdlc-analyst` | Opus |
| Senior TypeScript Developer | `sdlc-developer`, one per step | Opus |
| Test Engineer | `sdlc-tester` | Opus |
| Independent Code Reviewer | `sdlc-reviewer`, after every step | Opus |
| Security Reviewer | `sdlc-security-reviewer`, on every PR that touches input handling, hooks, records or permissions | Opus |
| Final Reviewer | `sdlc-final-reviewer`, whole branch, wrote none of the code | Opus |
| Release Manager | `sdlc-deployment-manager` for `sdlc release plan`, `sdlc-release-manager` for the checklist | Opus |

The main session orchestrates and writes no product code. A reviewer never reviews code it wrote, and review evidence is recorded only for `Verdict: ready` from a final reviewer that wrote none of the code. No other AI CLI is started. Each step follows test-driven development; each task ends with `sdlc gate run`, the final review and, where it applies, the security review. Every task has unit, integration, end-to-end, backward-compatibility, error-path and offline tests where its code has such a path.

One deviation from the kit's own advice is proposed: the kit says to start each task in a new session in its worktree. Here one session orchestrates all tasks and sends subagents into each task's worktree. The hooks judge an edit by the worktree of the edited file, so edits are attributed to the right task.

### Which kit runs what during the program

This repository's own process runs the released kit 0.6.0, and its configuration cannot carry the `experience` block: the 0.6.0 schema would refuse it, and an invalid configuration switches every hook off. So:

- **Tracker, gates, merges, hooks:** the released kit, as today. The guard tasks protect the program's own pull requests only after a release, except G0, which is configuration. Until then a written rule holds: `sdlc merge` runs only after the last final review of the head commit, and on any later `changes` auto-merge is turned off with `gh pr merge --disable-auto` and the new head is reviewed.
- **Recording, metrics, lessons, experiments:** the development build's CLI, with a copy of the configuration outside the repository that sets the contributor switch, and the file store. The development build writes nothing to the tracker.
- **Hooks of the development build are not installed anywhere.** Delivery of lessons on live tasks is recorded as `printed`; verification by the hook is proven in end-to-end tests with real payloads.
- **Lessons on new work:** after wave 2, task L1 reflects on the tasks of waves 0 to 2 and opens the first lessons PR. Once the owner merges it, the tasks of wave 3 receive lessons from the default branch.

## 9. Pilot (#68 and one new task)

- Data: the kit's own public history, and at least 12 past tasks of different size from the authorised private project. Results from the private project leave it only as aggregate numbers; the detailed report stays in a private local directory and is never committed or posted.
- Offline: local clones, the file store, no write to any tracker of the reference project.
- Part A (#68), after 1e. First an eligibility audit: how many past tasks have a merged final PR, fix commits, a test that can run offline and fail before the fix, and a committed design. "At least 12" is promised per ability only where the audit finds them. Then labels: for each task a subagent that sees only that task writes its reconstructed records; the labels are hashed and the hash is posted before any lesson exists.
- Part B (its own task), in time order: lessons are built only from tasks that ended before the target task started; briefs are generated by the kit, never written by the controlling session; sibling tasks on one base commit are hidden from each other. Each experiment is its own `tooling` task whose plan is the pre-registration; for cases of the private project the pre-registration's hash is posted before the first run and its text stays private.
- The eleven abilities and how each is checked: repeated mistakes (labels alone); relevant lessons (candidates from earlier tasks); right lessons for a new task (selection against two baselines); missed mistakes caught (review and testing replays with and without the served block); workflow comparison (the same experiments, reported per variant with cost); a better skill and a better agent (phase 7 loop, up to three hypotheses each); a worse variant rejected (weakened-variant control); the original kept (identical-copy control); regression detected and rollback prepared (seeded, on a fake tracker, labelled as simulated).
- Every number carries one of four labels: synthetic, reconstructed, simulated, measured on new tasks. What needs longer observation gets its measuring mechanism and a follow-up task, not a number.

## 10. Final audit, release preparation, final report

- **Audit.** Eight independent Opus audits by agents that built none of the audited part: architecture, code quality, security, learning effectiveness, experiment method, automatic optimization, integration and regression, release readiness. Every finding has a severity, file, line, reproduction, impact and proposed fix. Confirmed problems are fixed in tracked tasks, each audit is repeated on the fixed code, and the full quality gate and the end-to-end suite run on `main` at the final commit.
- **Release preparation.** `sdlc release plan`; a version proposal (0.7.0: features that are off by default, plus the behaviour changes of G1, G2, G3 and the `doctor` size check to list); changelog, release notes, migration guide, installation guide, documentation, configuration changes, examples, breaking changes, the results of all checks and of the pilot, known limits, and a draft of the release PR's body.
- **Rollback order.** Remove the `experience` block (owner's merge), run `sdlc upgrade`, only then lower `kit_ref`. Ledger comments stay on issues and are ignored; lesson files stay in the repository and are inert.
- **Final report**, in Slovak, kept outside the repository, before the release candidate: every task and pull request, the architecture with a diagram, before against after, the eight audits, test results, experiment results, real examples of the optimization loop, cost and limits, open problems, recommendations, release readiness, and the owner's table with one row per goal. Each cell names the mechanism and how it was verified, and is labelled implemented, tested or shown, with the basis of every number.
- `sdlc release candidate` runs only after the owner's final approval.

## 11. Compatibility

- A project without the block: rendered files byte-identical to the previous release except the one managed line of G1; no new GitHub call, no new prompt text. A golden test holds this. Behaviour changes for every project are exactly G1, G2, G3 and, from the wiring member, the `doctor` size warning; each is in the release notes.
- Observe and enforce: every new check warns and records a gap in observe mode and refuses in enforce mode.
- No model is called by the kit, no service is needed, GitHub may be unreachable (writes queue; reads that would steer a decision print unknown and the decision is not taken), and a broken store or lesson file never blocks a phase.
- Harnesses: recording, guards, lessons as files, metrics and the scan work on all four. Verified delivery to subagents, the hook rules of an experiment run and model-class experiments need Claude Code today; the capability table states what each harness can claim, and an experiment that a harness cannot isolate refuses to adopt without the owner's explicit override.

## 12. Cost and growth

- Measured so far in this program: seven subagent dispatches on Opus (three critiques, the verification, the check of this plan, the first task's fix round and its re-review) used 1.38 million subagent tokens as reported by the harness, and about 48 minutes of agent time, part of it in parallel. The two dispatches before them (the first task's developer and reviewer) are not in this number.
- Estimate, not a measurement: about 25 implementation tasks of 5 to 10 steps, each step with a developer, a reviewer and on average one fix round, plus the reviews of each branch and experiments of 60 to 80 runs each, come to the order of a thousand subagent runs and 150 to 250 million subagent tokens.
- Each experiment's budget in runs is approved by the owner in its pre-registration. Tokens are reported where the harness prints them and are otherwise "not recorded".
- Tracked for the whole program in the work index: the size of the always-on instruction block (17,799 bytes at the start, budget plus 600), context per dispatch, wall time and reported tokens per dispatch.

## 13. What this program cannot prove

- That a lesson or an adopted variant prevents defects on future work. With 10 to 20 tasks per project, before and after is a description. Only the watch after adoption can suggest it, over months.
- Effects smaller than large ones: six to ten paired cases detect only near-unanimous wins.
- That an agent used a lesson. There is a claim, and a correlation with the files it changed.
- "Ignored" against "forgot to acknowledge".
- False-positive rates. No past commit has a complete list of its defects; there is only judged plausibility.
- That a review happened or was honest. Records are self-reported; only required checks in CI are independent.
- Blindness of the controlling session. It is bounded by kit-fixed assignment and full accounting, not by blindness.
- Network isolation of experiment runs.
- That a variant tested as text in a brief behaves the same as the same text installed as a role file.
- Verified delivery of lessons on live work, and any measurement in other projects, before the release: this repository runs the released kit, and the pilot is offline.

## 14. Decisions

**For the owner**

1. The three guard fixes G1, G2 and G3 as their own tasks with the owner's merge. Each changes a control for every project; G2 is stricter for existing users of custom roles.
2. G0: this repository's owner-merge lists get the kit's control files. Most program pull requests then wait for the owner's merge.
3. Security findings and their resolutions stay in the local queue until fixed and merged (phase 1).
4. Scope removed: the risk score and the second design, graph expansion, lesson export, export of aggregates to the kit. Changes at brainstorming and architecture only as labelled surrogates. Phase 6 is the scan.
5. What "shown" means (section 2): if selection does not beat "newest first", or no hypothesis is adopted within three per target, the goal is reported as not shown, and no rule is loosened.
6. Members merge to `main` as they pass, inert behind the contributor switch; the wiring member merges last, after the pilot and the audit. The alternative is to hold everything on branches until the final check, at the price of one very large review.
7. One orchestrating session for all tasks; the development build runs only as a CLI with the file store, and its hooks are installed nowhere.
8. No early patch release. Until the release, the stale-evidence hole stays open for this repository's own merges and the written rule of section 8 holds. The alternative is a 0.6.1 with G1 alone, which is a release and therefore the owner's call.

**My calls, open to correction**

- Append-only ledger comments instead of one comment per checkout: no residual race, at the price of more hidden comments, bounded by flushing only at phase boundaries.
- The guards of phase 2 are on only with the block, so nothing changes for a project that does not opt in; unified handoff applies only under `agent_when_green`.
- An experiment is a task of an existing type with the pre-registration in its plan; no new task type.
- The pilot uses the kit's public history beside the private project, so that full results can be published for one data set.
- Thresholds of the evidence rule, the decision rule and the scan are set in each phase's design.

**Where the program could be made smaller, if the owner wants that**

- Drop the debugging replay kind (the brief lists debugging among the experiments).
- Reduce `lesson audit` to three rules: ineffective twice, paths gone, wrong (the brief lists duplicates and contradictions too).
- Raise `flow.ready.max_touch` for this program so that fewer, larger tasks pass the plan check. It would cut the number of tasks and approvals by about a third and make each review larger. It is the owner's process limit, so it is listed, not recommended.
