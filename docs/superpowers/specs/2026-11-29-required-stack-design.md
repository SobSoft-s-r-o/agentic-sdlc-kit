# Superpowers and graphify as required parts of the kit (#24)

## Intent
The kit's workflow is built on two tools:
- **Superpowers** gives the agent the discipline the phases expect: a design before code, a plan, TDD, systematic debugging and review.
- **graphify** gives the agent a map of the repository. It can then query structure instead of grepping the whole code base on every task.

Without them the phases still run, but the work the kit asks for is weaker and costs more. Today both are optional, `init` installs neither, and the docs never explain why they matter. The owner wants both required. The kit installs them after the owner confirms. When the owner refuses, the kit turns them off and `doctor` keeps warning.

## Goals
- Before the install, the owner is told why each tool is needed and asked to confirm.
- On a yes, `init` installs the tools itself and builds the first graph.
- On a no, `init` installs nothing and the key is set to `false`.
- The graph stays current without LLM cost.
- `doctor` warns whenever a tool is missing, turned off, or there is no graph.
- README, INSTALL.md, the guide and CHANGELOG explain why both are part of the kit.

## Non-goals
- No semantic (LLM) graph extraction by the kit. It builds the AST graph only, which is free.
- No hard failure. `doctor` warns and never fails because of these tools.

## Anti-goals
- Installing anything the owner did not confirm.
- A commit or checkout that blocks or slows down because of graphify.

## Approaches
- **A: the kit only lists commands, keeps the graph current and checks.** Rejected: the owner wants the kit to install.
- **B, chosen by the owner: the kit installs after the owner confirms.** On a refusal it sets `false`.
- **C: like A, but `doctor` fails.** Rejected: the owner wants a warning.

## Design
1. **Confirmation (INSTALL.md, question 11).**
   - The installing agent explains to the owner, in the owner's language, why Superpowers and graphify are needed.
   - It asks the owner to confirm each one separately.
   - Yes: `stack.<tool>: true`. No: `stack.<tool>: false`.
   - It never answers for the owner.
   - The config keys keep their names and their default `true`.
2. **Install by `init`.**
   - When a key is `true` and `--dry-run` is not given, `init` runs the install commands it prints today, one by one, without a shell:
     - Superpowers through each configured harness CLI that is on the PATH;
     - graphify through `uv tool install graphifyy`, falling back to `pipx install graphifyy`, then `graphify install [--platform …]`.
   - It then builds the graph with `graphify update .`.
   - A missing CLI or a failed command is reported as `run yourself: <command>`. It never fails `init`.
   - A new `--skip-stack-install` flag keeps the old behaviour for CI and tests.
   - `upgrade` installs nothing.
3. **Graph freshness.** The managed git hooks start `graphify update .` detached, without waiting, after a commit, a merge or a checkout. This needs a new managed `post-commit` hook. It runs only when `stack.graphify` is on and graphify is on the PATH. Otherwise it does nothing.
4. **`doctor`.**
   - `stack.superpowers` warns when the plugin is missing, as today.
   - `stack.graphify` warns when graphify is missing, as today, and also when `graphify-out/graph.json` does not exist (fix: `graphify update .`).
   - A key set to `false` now gives a warning instead of `ok … skipped`: "turned off; the kit relies on it: <why>", with the fix "set stack.<tool>: true and run sdlc init".
5. **Documentation.**
   - README gets a short section, "Why Superpowers and graphify", and INSTALL.md question 11 gets the explanation the agent reads to the owner.
   - The guide (`docs/guide/how-it-works.md`) shows where each tool is used in the phases.
   - Troubleshooting is updated, and CHANGELOG gets an entry.
6. **This repository.** Set `stack.graphify: true` and add `graphify-out/` to `.gitignore`.

## Constraints
- Commands are fixed argument lists run without a shell. Nothing is downloaded by the hooks.
- The repository stays offline-safe: with no network, the install steps report a warning.
- Quality gate: `npm run typecheck`, `npm test`, `npm run build`.

## My calls (for the owner to check)
- A key set to `false` still warns in `doctor`, so a refusal stays visible.
- The fallback from `uv` to `pipx`, and `--skip-stack-install` for CI.
- A new `post-commit` git hook for graph freshness.
- `init` runs `claude plugin install` (and the Codex and Gemini equivalents). These are plugin-management commands, not a model session. `doctor` already runs `claude plugin list` the same way.

## Left to the builder
The exact wording of the warnings, the module layout of the installer, and the test fakes for the CLIs.
