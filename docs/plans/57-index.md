# #57 work index — flow, quality and agent_when_green on

- Goal: dogfood the 0.6.0 blocks in the kit's repo.
- Design and plan approved (docs/superpowers/specs/2026-12-14-flow-quality-agent-merge-on-design.md, docs/superpowers/plans/2026-12-14-flow-quality-agent-merge-on.md).
- Done: config (flow {}, quality {}, agent_when_green, merge risk/security paths), sdlc upgrade (CLAUDE.md, skills incl. new sdlc-execution, final reviewer), board ensure (Backlog option, labels sdlc:backlog and sdlc:group), repo setting allow_auto_merge=true, doctor OK (only the old mcp.token warning), gate passed (6856 tests).
- Merged main after #56 (PR #58, d3ef9b1): config keeps merge, quality, flow and release; managed files regenerated, doctor 33 entries match; gate passed and recorded on 98590ae.
- Next: owner merges PR #60 (config change).
