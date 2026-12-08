# Definition of Ready: a plan is checked before it can be Ready

Task #42, step 2b of the analysis #37. It builds on #40 (Backlog, Ready and pull, the `flow` block).

## Intent

The goal of #37 is for agents to work as autonomously as possible up to Awaiting deployment. An agent can do that safely only when its plan says, in a form the kit can read, what will be done and where. Today the kit never reads a plan: `stage publish` posts the summary as a raw comment, and the state keeps only the revision, the time and the approval. Each approval route checks only the timing.

This change makes the plan carry a short, machine-readable **Ready block**. `sdlc` checks the block when the plan is published, so an incomplete or oversized plan never reaches the owner. It then stores the block in the task state, where later steps of #37 use it. Step 3 (merge by an agent) will check that the diff stayed inside the touch list and will use the risk class with `risk_paths`.

## Goals

- When the plan of a task with a commitment point is published, `sdlc` refuses it unless it has a valid Ready block: acceptance criteria, a touch list, test levels, targets, a risk class and a size.
- A plan with size `L`, or with more touch entries than the limit allows, is refused with the instruction to split the task. An oversized task never becomes Ready.
- The checked block is stored in the state with the plan revision. A pull requires it, so a task cannot be pulled into implementation without a checked plan. The exceptions that #40 already allows for `task set-type` stay: a pulled task, and a task already past the commitment point in its old type, keep their phase.
- The owner sees the block in the posted plan comment, exactly as it was checked.

## Non-goals

- No use of the block after the pull: the touch-list diff check, `risk_paths` and the risk class at merge belong to step 3.
- No comparison of the plan's targets with the targets given at `review handoff`. The handoff stays as it is.
- Feature groups (a split task becoming a group of tasks) belong to 2c. Here the agent splits by hand: it files new tasks (`sdlc task new --backlog`) and narrows this one.
- No check of plans for types without a commitment point, and no change at all without `flow`.
- The prose of the plan is not judged. Only the block is checked.

## Anti-goals

- The owner's approval must never be refused because of the block. The check sits at publish, before the owner is asked (owner's decision A, 2026-12-08).
- No second file for the agent to keep in step with the plan.
- Without a `flow` block, behaviour and the six existing golden instruction sets stay byte for byte the same.

## Approaches

1. **A fenced block inside the plan summary (chosen by the owner, 2026-12-08).** One file. The comment shows exactly what was checked.
2. A separate file, `--ready plan.yaml`, next to the summary. The data is cleanly apart, but the agent keeps two files, and the owner does not see the data unless the kit renders it.
3. Options on the command (`--risk low --size M --touch ...`). This is awkward and error-prone for lists such as criteria and paths.

When the check stops: (A, chosen) at `stage publish <n> planning`, or (B) at the owner's approval. A was chosen so an incomplete plan never reaches the owner and the agent learns about the problem at once.

## Design

### The block

The plan summary contains exactly one fenced code block whose info string is `sdlc-ready`. Its content is YAML:

````markdown
```sdlc-ready
acceptance:
  - sdlc stage publish refuses a plan without a Ready block
  - the block is stored with the plan revision
touch:
  - src/core/ready.ts
  - src/commands/stage.ts
  - tests/core/**
tests: [unit, integration]
targets: [npm]
risk: low
size: M
```
````

The fields, all of them required:

| Field | Rule |
|---|---|
| `acceptance` | a list of 1 to 30 non-empty strings, each at most 500 characters |
| `touch` | a list of at least one repository-relative path or glob, each at most 300 characters: not absolute, no `..` segment, no backslash, no leading `./`, not empty and not only `/`, no duplicates; at most `flow.ready.max_touch` entries. The glob syntax itself is not validated now. |
| `tests` | a non-empty list, without duplicates, of the existing gate levels (`GateLevel`: `unit`, `integration`, `e2e`) |
| `targets` | a list of names of targets in `sdlc.config.yaml`; empty only for a type that does not require targets (`targetsRequired` false, such as `tooling`) |
| `risk` | `low`, `medium` or `high` |
| `size` | `S`, `M` or `L`; `L` is refused: "split the task" |

Unknown keys are refused. Strings are trimmed. List items must be strings: `- 42` or `- true` is refused, never coerced. `risk` and `size` match exactly (case included). The limits on counts and lengths keep the block well inside the one state comment, which GitHub caps at 65,536 characters.

Only a top-level fence counts. A `sdlc-ready` block quoted inside a longer fence, as in this document, does not. Fences follow CommonMark: three or more backticks or tildes, closed by the same character at least as many times.

No block, more than one block, YAML that does not parse, or a block that breaks a rule refuses the publish. The error names every problem at once, so the agent fixes them in one go, and says that nothing was posted.

### Configuration

`flow` gets an optional `ready` part:

```yaml
flow:
  wip: { in_progress: 3 }
  ready:
    max_touch: 20   # default 20, a positive integer
```

The check runs only when `flow` is present, because Ready exists only with `flow` (#40). With `flow`, every type with a commitment point (`commitment: true`, which means a type with a `planning` phase) is checked.

### Where the check lives

- **`src/core/ready.ts` (new), pure:** finds the block in the markdown, parses it, validates it against the type and the configuration (target names, `max_touch`), and returns a `ReadyRecord` or a list of problems.
- **`stagePublish`:** for the `planning` phase of a type with a commitment point, it calls the check before anything is posted and before the preview `applyEvent`. Problems throw a plain `Error`, not a `TransitionError`, and nothing is posted. When the check passes, the record goes on the `stage_published` event. A queued publish that is replayed after its file or the configuration changed (for example `max_touch`) can fail the check; `sdlc sync` then reports it as a permanent failure, like any other refused replay.
- **State machine:** `stage_published` with `phase: 'planning'` on a type with `commitment: true` requires `event.ready` and refuses the event without it. Only `stagePublish` applies this event, so the rule is a guard. It stores the record in `stages.planning.ready`. A new revision replaces it, like the approval it already drops. `task_pulled` refuses a task whose `stages.planning.ready` is missing: "#41 has no checked Ready block in its plan: publish the plan again (`sdlc stage publish 41 planning --file <f> --needs-approval`) and get the owner's approval". `task_pulled` is applied only by `sdlc task pull`.
- **The approval routes** (CLI `approve`, the prompt hook, reconcile reading `/approve`) are not changed and never refuse, as decision A requires. They can still make a task Ready whose plan has no block: a plan published before `flow` was turned on, or by an older `sdlc` (which writes the stage as `{revision, publishedAt}` and so drops `ready`). Such a task must not block the queue, so `readyQueue` (`src/core/flow.ts`) skips a task without `stages.planning.ready`, and a bare `sdlc task pull` passes over it. `sdlc status` lists it under Ready as `plan not checked: publish it again`.
- **Behaviour change against #40.** #40 lets `sdlc task pull <issue>` take a task whose plan was approved before `flow`, "so it is not stuck" (its design and the `taskPull` docstring). This design refuses that pull: the task needs a new plan revision and a new approval. Since #40 has not been released yet, no such task exists outside tests. The docstring, the #40 tests, the guide and the CHANGELOG are updated to match.
- **`task set-type`** writes the state without the state machine. When the type changes and the task was not pulled, it deletes `stages.planning.ready` and warns that the plan must be published again, because the block was checked against the old type (for example `targets: []` is valid for `tooling` but not for `feature`). A pulled task keeps its block.
- **Reopen** deletes `ready` together with the approvals it already deletes, so the old block cannot come back with an old approval.
- **Mode:** the check refuses in observe mode as well. It is a check of the data, like missing evidence at review handoff, not a harness hook.
- The check applies to every publish of `planning`, with or without `--needs-approval`, so a plan published under `flow` and then approved always has a checked block.

### State

```ts
export interface ReadyRecord {
  acceptance: string[];
  touch: string[];
  tests: ('unit' | 'integration' | 'e2e')[];
  targets: string[];
  risk: 'low' | 'medium' | 'high';
  size: 'S' | 'M';
}
export interface StageRecord { revision: number; publishedAt?: string; approval?: Approval; ready?: ReadyRecord }
```

The state schema stays `1`, because the field is optional. An older `sdlc` reads a state with `ready` without trouble: `parseStateComment` checks only that `stages` is an object and never looks inside a stage record. An older `sdlc` also refuses any config with a `flow` block (strict schema), so in practice none runs where the check applies. The CHANGELOG records both points.

`FlowConfig` gets `ready: { maxTouch: number }`, with the default 20 applied in `toFlowConfig`. `RawFlowSchema` is a `strictObject`, so `ready` is added there as a strict object too.

### What the agent and the owner see

- The plan comment is posted as now, block included.
- `sdlc status` shows, for a Ready task, its size and risk in the Ready list (for example `size M, risk low`). In `sdlc status --json`, a task summary gains the optional fields `size` and `risk` when its plan has a stored block. The JSON is a public interface, so the CHANGELOG names them.
- The `flow` part of the instruction block and the `sdlc-task-tracking` skill explain the block, its fields, the limit and that `L` means splitting. The guide (`docs/guide/task-lifecycle.md`, `docs/guide/configuration.md`), README where it lists `flow`, and CHANGELOG are updated. Only the `flow` golden set changes.

## Constraints

- Node >= 20, TypeScript, zod and yaml, which are already dependencies. No new dependency.
- Quality gate: `npm run typecheck`, `npm test`, `npm run build`.
- Issue, PR, code and doc text in English.

## Left to the builder

- The exact error wording, within the rules above.
- How the block is found in the markdown (a small fence scanner is enough; no markdown library).
- Whether `ready.ts` also exports a helper for step 3 to match paths against `touch`. That is not needed now, so YAGNI.
- Test layout, following the existing files (`tests/core/`, `tests/commands/`).

## Corrections during implementation (2026-12-08)

- `flow.ready.max_touch` has a maximum of 50. A full record is then about 32,000 characters, and about 62,000 in the worst case of characters JSON must escape, which stays under GitHub's 65,536-character limit for the one state comment (Task 2 review).
- A bare `sdlc task pull` that finds only Ready tasks without a block says `No Ready task has a checked plan: publish its plan again (see sdlc status).`. `--json` then adds `uncheckedReady` (Task 3 review).
- Every hint that told the agent to pull a Ready task now says to publish the plan again when the block is missing. This covers the edit guard, the approval and prompt-hook hint, the session-start hint and the `phase_started` refusal (Task 4 review).
- **Security review, rules added to the block:**
  - no control or invisible characters in any string;
  - a block body of at most 16,384 characters and 300 lines;
  - a stored record of at most 16,000 characters;
  - no touch entry that matches every file;
  - each touch entry must compile with the kit's glob matcher, has no empty or `.` segment, no `:` in its first segment, and at most two `**`.
- **Errors** echo values on one line, cut to 80 characters, and list at most 20 problems.
- **The plan comment** starts, right under its heading, with a "Checked Ready block" section that the kit renders from the stored record. A plan that contains `<!--` or the heading `#### Checked Ready block` is refused, so the author's markdown can neither hide nor forge that section.
- **Deferred to step 3:**
  - a plan republished after the pull replaces the record, so step 3 accepts a record only when the plan's approval is newer than its publish;
  - risk is self-declared, so step 3 computes it from the diff;
  - the record is not re-validated when it is read;
  - `compileGlob` backtracks on many `**`, and on any run of `*` in one segment;
  - touch paths are case-sensitive.
