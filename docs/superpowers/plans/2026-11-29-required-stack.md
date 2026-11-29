# Required Superpowers and graphify: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task by task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal.** `init` installs Superpowers and graphify once the owner has confirmed, git hooks keep the graph current, `doctor` warns when anything is missing or turned off, and the docs explain why both tools matter.

**Architecture.**
- A new module, `src/install/stackInstall.ts`, runs the install commands, which already exist in `src/install/stack.ts`.
- It runs them through an injected `exec`/`which`, without a shell.
- `init` calls it as a new report step, `stack`.
- The githook command starts `graphify update .` detached.
- The doctor checks in `src/install/doctor/stack.ts` are extended.

**Tech stack.** TypeScript, commander, vitest.

**Spec.** `docs/superpowers/specs/2026-11-29-required-stack-design.md`

## Global constraints
- Commands run as fixed argument lists (`exec(cmd, args)`), never through a shell.
- Neither `init` nor the hooks fail or block because of the stack. A failure becomes a warning with `run yourself: <command>`.
- Neither `upgrade` nor `--dry-run` installs anything.
- `doctor` reports these checks as `warn`, never `fail`.
- Quality gate: `npm run typecheck`, `npm test`, `npm run build`.

## Review focus
1. **No network, or uv missing.** `uv` fails, so `pipx` is tried. When both fail, `init` exits 0 and prints the manual command.
2. **A harness CLI is not on the PATH** (for example only Claude is installed while `harnesses` also lists Gemini). Gemini goes to `run yourself`; Claude installs.
3. **`stack.graphify: false`.** The hooks never start graphify, and `doctor` warns that the key is turned off.
4. **graphify is installed but the graph is missing**, for example in a fresh clone. `doctor` warns with `graphify update .`.
5. **A hook in a repository without `sdlc.config.yaml`, or with an invalid config.** It does nothing and stays silent.

---

### Task 1: The stack installer
**Files:**
- Create: `src/install/stackInstall.ts`
- Test: `tests/install/stackInstall.test.ts`

**Interfaces:**
- Produces:
  - `export interface StackRunner { which(cmd: string): Promise<boolean>; exec(cmd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> }`
  - `export interface StackInstallResult { installed: string[]; manual: string[] }` (commands as display strings)
  - `export async function installStack(cfg: Config, runner: StackRunner): Promise<StackInstallResult>`

**Behaviour:**
- **Superpowers** (when `cfg.stack.superpowers` is on), for each harness other than `agents-md`:
  - if the harness CLI is on the PATH, run `superpowersInstall(harness)` split into words;
  - code 0 goes to `installed`; otherwise, or when the CLI is missing, the command goes to `manual`.
- **graphify** (when `cfg.stack.graphify` is on):
  - if `graphify` is not on the PATH, try `uv tool install graphifyy` when `uv` is on the PATH, else `pipx install graphifyy` when `pipx` is;
  - if graphify still cannot be installed, put every command from `graphifyInstall` plus `graphify update .` in `manual` and stop;
  - otherwise run `graphify install [--platform …]` for each harness, then `graphify update .`.
- A rejected `exec` counts as a failure, never as a throw.

- [ ] Step 1: Write the tests:
  - `installs superpowers for each harness whose CLI is on the PATH`
  - `lists the command for a harness whose CLI is missing`
  - `falls back from uv to pipx`
  - `puts graphify commands in manual when neither uv nor pipx works`
  - `builds the graph with graphify update . after installing`
  - `does nothing for a stack key that is off`
  - `treats a rejected exec as a failure`

  Use a fake runner that records the calls.
- [ ] Step 2: `npx vitest run tests/install/stackInstall.test.ts`. Expected: FAIL (module missing).
- [ ] Step 3: Implement.
- [ ] Step 4: Run again. Expected: PASS.
- [ ] Step 5: Commit `feat: stack installer for Superpowers and graphify (#24)`.

### Task 2: `init` installs the stack
**Files:**
- Modify: `src/commands/install.ts` (`InstallContext` gets an optional `stack?: StackRunner`; the real factory wires `which` and `execFile`)
- Modify: `src/commands/init.ts`
- Modify: `src/render/plan.ts` (`renderAll` returns `stackCommands` separately from `userCommands`; `upgrade` keeps printing both as `run yourself:`)
- Test: `tests/commands/install.test.ts`

**Behaviour:**
- `InitOptions.skipStackInstall`, with the flag `--skip-stack-install`.
- New step `stack`, after the hooks path and before GitHub:
  - dry run: `skipped`, with `dry run: would run <cmd>` for each command;
  - `--skip-stack-install` or no `ctx.stack`: `skipped`, and the commands go to next steps as `run yourself:`;
  - otherwise: `installStack`, details `installed: <cmd>` and `run yourself: <cmd>`. The status is `ok` even when something is manual.
- A key that is off adds the note `stack.<tool> is off: <one-line why>; doctor will keep warning`.

- [ ] Step 1: Tests:
  - `init runs the stack install and reports installed commands`
  - `init --dry-run lists but does not run`
  - `init --skip-stack-install prints run yourself lines`
  - `a failed stack command does not fail init`
  - `upgrade does not install the stack`
- [ ] Step 2: Run. Expected: FAIL.
- [ ] Step 3: Implement.
- [ ] Step 4: `npm test`. Expected: PASS. Update any `init` golden output the new step changes.
- [ ] Step 5: Commit `feat: init installs Superpowers and graphify (#24)`.

### Task 3: Git hooks keep the graph current
**Files:**
- Modify: `src/render/github.ts` (`GIT_HOOKS` adds `post-commit`)
- Modify: `src/commands/githook.ts` (`HOOK_NAMES` adds `post-commit`; `GitHookContext.spawnGraphifyUpdate(logPath: string): void | Promise<void>`; `GitHookContext.which(cmd): Promise<boolean>`)
- Modify: the CLI wiring that builds `GitHookContext`
- Golden files: `tests/golden/**/.sdlc/githooks/post-commit`
- Test: `tests/commands/githook.test.ts`, `tests/render/githooks.test.ts`

**Behaviour:**
- After the existing work of `post-commit`, `post-merge` and `post-checkout`, when the config loads, `cfg.stack.graphify` is on and `which('graphify')` is true, call `spawnGraphifyUpdate('.sdlc/cache/graphify.log')`.
- The process is detached, `graphify update .` in the repository root, with output appended to the log.
- `post-commit` does nothing else.
- Any error is swallowed (exit 0).

- [ ] Step 1: Tests:
  - `post-commit starts graphify update when graphify is on and installed`
  - `does not start it when stack.graphify is off`
  - `does not start it when graphify is not on the PATH`
  - `stays silent and exits 0 when the config cannot be read`
  - `renders five git hooks including post-commit`
- [ ] Step 2: Run. Expected: FAIL.
- [ ] Step 3: Implement, and regenerate the goldens as the repository's golden tests expect.
- [ ] Step 4: `npm test`. Expected: PASS.
- [ ] Step 5: Commit `feat: git hooks keep the graphify graph current (#24)`.

### Task 4: `doctor` warns
**Files:**
- Modify: `src/install/doctor/stack.ts`
- Test: `tests/install/doctor.test.ts`

**Behaviour:**
- **`stack.superpowers` and `stack.graphify` with the key off:**
  - message `turned off; the kit relies on it: <why>`;
  - status `warn`;
  - fix `set stack.<tool>: true in sdlc.config.yaml and run sdlc init`.
  - The why lines:
    - superpowers: "it gives the agent the design, plan, TDD, debugging and review skills the phases expect";
    - graphify: "it gives the agent a map of the repository instead of grepping it on every task".
- **`stack.graphify` with graphify installed but no `graphify-out/graph.json`** (via `env.fs`):
  - status `warn`;
  - message `graphify <version> is installed, but there is no graph (graphify-out/graph.json)`;
  - fix `graphify update .`.

- [ ] Step 1: Tests: replace the two `skipped` expectations with the warnings above, and add `warns when graph.json is missing` and `is ok when graph.json exists`.
- [ ] Step 2: Run. Expected: FAIL.
- [ ] Step 3: Implement.
- [ ] Step 4: Run `npm test`. Expected: PASS.
- [ ] Step 5: Commit `feat: doctor warns when Superpowers or graphify is off or the graph is missing (#24)`.

### Task 5: Documentation and this repository
**Files:**
- `README.md`: new section "Why Superpowers and graphify".
- `INSTALL.md`:
  - question 11: the agent explains both tools, asks the owner to confirm each separately, sets `true`/`false`, and never answers for the owner; it states that `init` installs on `true`;
  - Step 7: adjust;
  - the `doctor` paragraph: adjust;
  - Troubleshooting: adjust.
- `docs/guide/how-it-works.md`: where each tool is used in the phases.
- `templates/instructions/block.md`: the graphify section says the hooks update the graph automatically.
- `CHANGELOG.md`: Unreleased entry.
- `sdlc.config.yaml`: remove `stack.graphify: false` and its comment. Run `node dist/cli.js upgrade` so the managed files and `.gitignore` follow.
- Doc tests (`tests/docs/*`), if they pin the text.

- [ ] Step 1: Write the docs. Keep them short: the why for each tool comes first, then how.
- [ ] Step 2: `npm run build && node dist/cli.js upgrade`, then `git status`. Expected: `.gitignore` gains `graphify-out/` and the instruction blocks change.
- [ ] Step 3: Run the quality gate. Expected: all green.
- [ ] Step 4: Commit `docs: why Superpowers and graphify are part of the kit (#24)`.
