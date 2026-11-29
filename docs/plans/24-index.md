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
