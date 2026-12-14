# #57 work index — flow, quality and agent_when_green on

- Goal: dogfood the 0.6.0 blocks in the kit's repo.
- Design and plan approved (docs/superpowers/specs/2026-12-14-flow-quality-agent-merge-on-design.md, docs/superpowers/plans/2026-12-14-flow-quality-agent-merge-on.md).
- Done: config (flow {}, quality {}, agent_when_green, merge risk/security paths), sdlc upgrade (CLAUDE.md, skills incl. new sdlc-execution, final reviewer), board ensure (Backlog option, labels sdlc:backlog and sdlc:group), repo setting allow_auto_merge=true, doctor OK (only the old mcp.token warning), gate passed (6856 tests).
- Next: PR Scope final, sdlc gate run --task 57 on the head, handoff; owner merges (config change). #56 (PR #58) also edits sdlc.config.yaml: whichever merges second is updated from main and regenerated.
