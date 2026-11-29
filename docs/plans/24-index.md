# #24 work index
Goal: Superpowers + graphify required parts of the kit (owner chose B: install after confirmation, false on refusal, doctor warns).
Design: docs/superpowers/specs/2026-11-29-required-stack-design.md (waiting for owner approval).
Done: intake, design. Next: owner approval → plan.
Design approved. Plan: docs/superpowers/plans/2026-11-29-required-stack.md (waiting for owner approval).
Tasks 1-2 done: ac43e41 (stack installer), 9b70060 (init stack step). Gate green, 4470 tests. Rulings: upgrade prints no stack commands (never printed userCommands); GRAPHIFY_UPDATE + STACK_WHY in src/install/stack.ts; skip flag beats dry-run; off-key note in next steps; real exec timeout 10 min.
Tasks 3-4 in progress (developer agent).
Tasks 3-4 done: 878981f (post-commit hook + graphify update), 270b72c (doctor warnings). Gate green, 4499 tests. Rulings: reuse existing which; absolute log path; start after hook body; post-merge keeps its config warning; doctor uses fs.list for graph.json.
Follow-up in progress: post-checkout starts graphify only on branch checkouts.
Next: Task 5 docs (also fix "four hooks" in INSTALL.md:167, docs/guide/installation.md:86, how-it-works.md:22,63), final review, PR.
Task 5 docs done (docs commit "why Superpowers and graphify are part of the kit"). Gate green, 4501 tests. README section, INSTALL.md q11/Step 4/6/7/troubleshooting, guide (how-it-works, installation, configuration, cli-reference), threat model, dogfood note, block.md graphify section (4 instruction goldens regenerated), CHANGELOG Unreleased, sdlc.config.yaml (graphify: false removed) and `upgrade` (.gitignore gets graphify-out/, post-commit hook, CLAUDE.md graphify section). Next: final review, PR.
Fix pass after the final review (developer agent), commits after 6317cab:
- Item 1 (673f4b5): installSuperpowers reads the plugin list first (superpowersInstalled, Claude roots from StackRunner.repoRoot, wired in cli.ts); an installed plugin is skipped and reported as `already installed: <cmd>` (new StackInstallResult.already); an unreadable list falls through to the install.
- Item 2 (4b76e7f): `.sdlc/cache/graphify.lock` holds the pid of the running update; a live pid means no spawn, a stale or unreadable lock is overwritten; GitHookContext.graphifyLock (read/write/alive) is injected, nodeGraphifyLock is the real one; spawnDetachedLogged and spawnGraphifyUpdate return the pid.
- Item 4 (b63cd8c): the stack step runs after GitHub provisioning; installStack has an onRun option, init prints `running: <cmd>` through Reporter.progress (nothing extra with --json); INSTALL.md Step 4 says to run init with a long timeout.
- Item 3 (7266862): CHANGELOG Unreleased has "Upgrading from 0.4.1".
- Item 5 (7cd893d and the last commit): windowsHide, graphify.log started afresh over 1 MB (GRAPHIFY_LOG_MAX_BYTES), `graphify update . --force` after deleting code in block.md (4 goldens regenerated, `upgrade` run, CLAUDE.md follows), INSTALL.md question 11 (user scope, `uv tool update-shell`).
