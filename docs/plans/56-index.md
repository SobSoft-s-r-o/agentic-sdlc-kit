# #56 work index — batched releases on

- Goal: release block on in the kit's repo, after the owner setup (env npm tags v*, tag ruleset, trusted publisher with env npm; main review skipped by the owner).
- Design: docs/superpowers/specs/2026-12-14-batched-releases-on-design.md (approved). Plan: docs/superpowers/plans/2026-12-14-batched-releases-on.md (approved).
- Done: release block, sdlc upgrade (CLAUDE.md Releases section, sdlc-delivery skill, sdlc-deployment-manager agent), doctor OK (only the old mcp.token warning), release plan runs, gate passed (111 files / 6856 tests).
- Next: PR Scope final, handoff, owner merges. #57 also edits sdlc.config.yaml: whichever merges second is updated from main and regenerated.
