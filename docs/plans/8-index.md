# Task #8 work index — documentation and wiki

- Goal: complete developer docs in `docs/guide/` + GitHub wiki mirror, with real screenshots from a private demo repo.
- Design: docs/superpowers/specs/2026-11-28-documentation-wiki-design.md (approach B; superseded: single account lubo08, observe demo, enforce only for the block shot).
- Done: task created, brainstorming, design written, builder check sorted.
- Next: owner approves design → writing-plans → creation.
- Approval of design: recorded --unverified (owner approved in chat; prompt approval failed, see #12).
- Plan: docs/superpowers/plans/2026-11-28-documentation-wiki.md. Phase: creation.
- Revised: single account lubo08 in demo; agent plays both roles there on owner request; observe + --unverified, enforce at end for a block.
- Screenshots: 21 images in docs/images (1c8157b). Demo repo SobSoft-s-r-o/sdlc-kit-docs-demo (private) + org project #3 — delete at cleanup.
- Guide: docs/guide/{index,how-it-works,installation,task-lifecycle,board,control-and-safety,configuration,cli-reference,faq}.md (3459b1e).
- README: new pitch + guide table on top; tested sections (Status, Install, Requirements, Two-minute walkthrough, CLI) kept, since tests/docs/readme.test.ts locks them (701cd58).
- Verification: link check 0 problems; quality gate green (4107 tests; worktree needed its own `npm ci`); fact check by reviewer → 8 corrections applied.
- Next: final review → PR (Related to #8, Scope: final) → review handoff → owner merges → wiki mirror with _Sidebar → cleanup (demo repo needs `gh auth refresh -s delete_repo` by owner; worktree finish 8).
- PR #13 opened and handed over (review). Waiting for owner merge.
