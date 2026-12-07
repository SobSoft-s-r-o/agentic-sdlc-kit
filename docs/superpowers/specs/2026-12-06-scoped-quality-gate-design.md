# Scoped quality gate: design

Task #38. Step 1 of the accepted analysis #37.

## Intent

A task should be short, and so should its checks. Today `quality_gate` is a flat list (here: typecheck, the whole test suite, build) that the agent runs by hand, in full, before every handoff. Nothing maps a change to the tests it needs, and the result is prose in a PR.

This task makes the gate a command. It runs only the tests of the code a change touched, for one task or for a commit range, and records the result on the task. Later steps of #37 build on that record: an agent may merge only behind a passed gate (step 3), and a release is tested once for the union of its tasks' changes (step 4).

## Goals

- A `quality` block in `sdlc.config.yaml` that maps paths to test commands by scope and level.
- `sdlc gate plan` shows what would run for a change and why. `sdlc gate run` runs it.
- A run for a task is recorded in the task's state, tied to the commit it ran on.
- `sdlc review handoff` checks that the PR's head commit has a passed gate.
- The rendered instructions and skills tell agents to run `sdlc gate run`.
- An existing config with only `quality_gate` keeps working, unchanged.

## Non-goals

- The release object, `sdlc release`, and the release gate as a command of its own (step 4). This task only provides the commit-range form they will call.
- Agent merge and a CI-run gate as a required status check (step 3).
- A generated CI workflow. The docs show how to call `sdlc gate run` in CI.
- `sdlc config suggest` proposing scopes.
- Changing this repository's own `sdlc.config.yaml`. The pinned `kit_ref` (v0.5.1) reads the config with a strict schema, so a `quality` key would make every `sdlc` command and hook fail here until `kit_ref` points at the release that knows it. The scopes for this repository come with that release task.

## Anti-goals

- A change that silently runs nothing. A file no scope knows runs the full gate.
- The kit analysing code dependencies itself. Paths come from the config; finer selection is the test tool's job.
- A gate result that is text an agent typed. The record is written by the command that ran the checks.

## Constraints

- Runtime dependencies stay `commander`, `yaml`, `zod`. Node 20 is supported, so `path.matchesGlob` (Node 22.5) cannot be used.
- The task state is one issue comment, so the record is small and capped.
- Commands run through `/bin/sh -c`, as `sdlc deploy record --verify` does (`runShell` in `src/commands/deploy.ts`).
- The state machine stays a pure function; running commands and reading git stay in the command layer, with injected runners, as `deployRecord` takes its `runVerify`.
- `CommandContext` has no git runner today, and the one in `makeWorktreeContext` (`src/cli.ts`) is rooted at the main checkout. The gate needs a `GitRunner` rooted at the current checkout: with the main checkout's `HEAD`, the dirty check and the recorded `head` would both be wrong for a task worktree.
- `runShell` says "no deployment recorded" when a command cannot start; the gate needs its own wording.

## Approaches

1. **Explicit scopes in the config.** Paths map to commands. Works for any stack and gives the same answer twice. The map needs upkeep.
2. **Selection left to the test tool.** One command gets the changed files (`vitest related`, `nx affected`). No upkeep, but the tool sees only imports: `tests/cli.test.ts` and `tests/packaging.test.ts` run the built `dist/`, so a change under `src/commands` would not select them. A stack without such a tool gets nothing.
3. **Both.** Explicit scopes as in 1, and a scope's command may take `{changed}`, so the tool narrows the run inside the scope.

The owner chose 3 on 2026-12-06.

## Design

### Config

```yaml
quality_gate: [npm run typecheck, npm test, npm run build]   # unchanged: the full gate

quality:
  always: [npm run typecheck]
  full_when: [package.json, package-lock.json, "tsconfig*.json"]
  skip: ["docs/**", "**/*.md"]
  scopes:
    - name: core
      paths: ["src/core/**", "tests/core/**"]
      unit: [npx vitest run tests/core]
    - name: hooks
      paths: ["src/hooks/**", "tests/hooks/**"]
      unit: ["npx vitest related --run {changed}"]
      e2e: [npm run test:e2e]
  gates:
    task: [unit, integration, e2e]
    release: [unit, integration, e2e]
```

- `quality` is optional. Without it, `sdlc gate run` runs `quality_gate` in full for any change that is not empty.
- The full gate is `quality_gate`. A `quality` block with an empty `quality_gate` is a config error: there would be nothing to fall back to, and no handoff could ever pass. (The first version said this only for a block with scopes.)
- Levels are fixed: `unit`, `integration`, `e2e`. A scope lists commands for the levels it has. `gates.task` and `gates.release` say which levels each gate runs; both default to all three.
- `always`: commands that run once whenever a scoped gate runs.
- `full_when`: a changed file that matches runs the full gate.
- `skip`: changed files that need no check.
- Globs know `**`, `*`, `?` and literal characters, on repository-relative paths with forward slashes, case-sensitive, dotfiles included. Any other glob syntax (`{a,b}`, `[abc]`, a leading `!`) is a config error, so a pattern never silently matches nothing. A pattern with an empty segment (`docs/`, `a//b`) is an error for the same reason. The matcher is written in the kit (my call: no new dependency).
- A scope name is a slug and unique.
- A command that is empty or only whitespace is a config error.
- `{changed}` inside single or double quotes is a config error: the kit quotes each file name itself, and a second pair of quotes would turn a file name into shell code. The same holds right after a backslash and in the body of a here-document, where the shell does not read quotes. The check is a guard, not a proof: a command that reads its arguments as shell text again (`eval`, `ssh`, the text of `sh -c`) is the owner's to avoid.

### Selection

Input: the changed files between two commits, and the config. Output: a plan. This is one pure function.

1. Changed files: `git diff --name-only --no-renames --ignore-submodules=none -z <merge-base> <head> --`, so a rename counts with its old and its new path, a moved submodule cannot be hidden by the branch's `.gitmodules`, and a name with a quote or non-ASCII characters arrives as it is. A name that is not valid UTF-8 is an error.
2. Drop files that match `skip`. Nothing left: the plan is `skipped`, which passes.
3. A file left that matches `full_when`, or that matches no scope: the plan is `full`, and names those files as the reason.
4. Otherwise the plan is `scoped`: `always`, then for each scope with at least one changed file, in config order, the commands of each level of the gate, in the order `unit`, `integration`, `e2e`. An identical command line runs once. Every changed scope must bring a command of its own at the gate (`always` does not count): a scope with no command at the gate's levels turns the plan into `full`, so a `scoped` plan never tests nothing for a scope that changed.
5. `{changed}` becomes the scope's changed files that exist at `head`, shell-quoted and separated by spaces. A name that starts with `-` is passed as `./<name>`, so a tool cannot read it as an option. `{base}` and `{head}` become the commit ids. A command whose `{changed}` would be empty (the scope's changes are all deletions) turns the whole plan into `full`.
6. The plan's `levels` are the levels of the gate for which a changed scope has a command, also when that command line was dropped as a duplicate.

### Commands

```
sdlc gate plan (--task <issue> | --range <base>..<head> | --files <path...>) [--gate task|release] [--json]
sdlc gate run  (--task <issue> | --range <base>..<head>) [--gate task|release] [--keep-going] [--json]
```

- `--task <issue>`: head is `HEAD` of the current checkout, whose branch must be the task's (`task/<issue>-…`); base is the merge base with `origin/<default branch>` as it is locally (no fetch; the base commit is printed). The gate defaults to `task`.
- `--range`: any two commits; nothing is recorded. `--gate` defaults to `release`. This is what the release gate and CI call.
- `plan` prints the changed files by scope, the reason for the mode, and the commands. It runs nothing.
- `run` executes the plan in order and stops at the first failing command; `--keep-going` runs them all. Command output goes to stderr, as with `--verify`; the summary (mode, scopes, each command with its exit code and duration) goes to stdout, as text or JSON. Exit code 1 when a command failed.
- `--files <path...>` (`plan` only): the plan for a list of paths, without git. It is for planning, before a diff exists.
- `run` tests the checkout, so the head it is given must be the checkout's `HEAD`, for `--task` and `--range` alike.
- `run` refuses when tracked files have uncommitted changes or when untracked files are not ignored: the record names a commit, and the commit must be what was tested. (The first version of this design said tracked files only; a forgotten `git add` would let a commit pass that CI cannot pass.)
- After the commands, `run` reads `HEAD` and the status again. If a check moved `HEAD` or changed the checkout, the run fails and is recorded as failed.
- Nothing configured is an error, not a pass: an empty `quality_gate`. Only a `skipped` plan passes without running anything. A command that cannot start is an error that says nothing was recorded.
- File names in the text summary have control characters escaped.

### The record

A new field on the task state, beside `evidence`:

```ts
gates?: {
  gate: 'task' | 'release';
  head: string;      // full commit id
  base: string;
  mode: 'scoped' | 'full' | 'skipped';
  scopes: string[];
  levels: string[];
  passed: boolean;
  at: string;
}[]
```

- Written by `sdlc gate run --task` through a new event `gate_recorded`, for a failed run too.
- One entry per `gate` and `head`: a later run replaces it. Only the newest 10 are kept (my call).
- Refused on a done task and while awaiting deployment, like `evidence_added`.
- When GitHub cannot be reached, the checks still run and the summary is printed, but nothing is recorded and the command exits with an error that says so; run it again when GitHub answers. `gate run` is not queued in the outbox (my call): a replay would run the checks again later, the reason `deploy record` is not queued either, and a stored result would be a file an agent can edit. A handoff queued in the same offline spell is replayed without a record and is treated as any handoff without one.
- When the state comment was written and only the board sync failed, the run counts as recorded and the summary says the board is not synced. The advice to run it again is given only when GitHub could not be reached, not for a refusal that will not clear (a done task).
- It is not a new `EvidenceKind`: evidence is a link someone gives, and a type lists the kinds it requires before review. A gate result has its own shape and its own check.

Limit to state plainly: locally the record is as trustworthy as the shell the agent runs in. It replaces "the agent says the tests passed" with "the command recorded what it ran", not with proof. Proof is step 3, where CI runs the same command as a required check.

### Handoff check

`sdlc review handoff <issue> --pr <n>` looks for a `gates` entry with `gate: task`, `passed: true` and `head` equal to the PR's head commit. `PrInfo` gets a `headSha` field for this.

- Found: the handoff goes on as today.
- Missing, failed or for an older commit: in `enforce` mode the handoff is refused: the message says the PR head must be the commit the gate passed on, and to push or pull, run the gate there and hand over again. A handoff the task does not allow (a done task, missing evidence) is refused for that reason first. In `observe` mode it goes on with a warning (my call, following `task set-type`), and the miss is recorded as a gap on the task under a new rule `gate-not-passed`. The message names the commit of the newest gate run when that run was on another commit.
- **Only a repository with a `quality` block is checked** (my call). A config with only `quality_gate`, which is what `sdlc init` writes, behaves exactly as before an upgrade: no check, the same rendered instructions. `sdlc gate run` still works there and runs the full gate; nothing requires it. Opting in is adding a `quality` block beside the `quality_gate`; `quality: {}` is the smallest one. The block needs a kit that knows it: an older pinned `kit_ref` refuses the whole config. The other choice, checking every repository that has a `quality_gate`, would make `enforce` installs refuse handoffs after an upgrade.
- Where it is checked, every handoff is: any task type, `Scope: partial` and `Scope: final` alike, each against its own PR head. A PR that changes only skipped paths (docs on an `artifact` task) passes with a `skipped` record, which costs one command and no test run.

### Instructions, skills, docs

- `templates/instructions/block.md` and the `sdlc-delivery` and `sdlc-orientation` skills: where a `quality` block is configured, "run `sdlc gate run --task <issue>` and fix every failure" replaces the list of commands, and the full gate stays listed for reference. Without a `quality` block the rendered text is byte for byte what it is today.
- `sdlc-task-tracking`: `sdlc gate plan` at planning, to see which tests a plan's files bring.
- `docs/guide/configuration.md`, `docs/guide/cli-reference.md`, `INSTALL.md`, `CHANGELOG.md`.
- Golden files under `tests/golden/` follow the templates.

## Left to the builder

- The module layout (suggested: `src/core/gate.ts` for globs and selection, `src/commands/gate.ts` for git, the runner and the CLI).
- How the `observe` gap is written from a CLI command: `Gap.harness` names a harness today, and the handoff has none.
- Whether `gate plan --task` needs the tracker at all, or only the branch name.
- The exact wording of the summary and of the refusal messages.
- Shell quoting of `{changed}` for file names with spaces or quotes; a test must cover it.

## How it is verified

- Selection: table-driven unit tests over changed files and config (skipped, full by `full_when`, full by an unmatched file, scoped with two scopes, a shared command, deletions only, a rename across scopes).
- Globs: unit tests for each supported form and a config error for each unsupported one.
- `gate run`: an injected runner and an injected `GitRunner`; stop at first failure, `--keep-going`, dirty checkout refused, the record written for pass and fail.
- State machine: `gate_recorded` replaces by gate and head, keeps 10, is refused when done or awaiting deployment.
- Handoff: found, missing, stale, failed, in both modes; no check without a `quality` block; a partial PR; a `skipped` record.
- `gate run --task` with the tracker failing: summary printed, nothing recorded, non-zero exit.
- Config: valid and invalid `quality` blocks; a config without `quality` parses exactly as before.
- Rendering: goldens with and without a configured gate.
