# flow, quality and agent_when_green on — Implementation Plan (#57)

**Goal:** the kit's own repository runs with `flow`, `quality` and `agent_when_green`.
**Spec:** docs/superpowers/specs/2026-12-14-flow-quality-agent-merge-on-design.md

## Global Constraints
- Run the kit as `node dist/cli.js` built from this worktree (0.6.0).
- Change only `sdlc.config.yaml` by hand; every other file comes from `sdlc upgrade`.
- Turn "Allow auto-merge" on only through the repository settings API; change no other repository setting.

### Task 1: Config and regeneration
- [ ] `npm ci` in the worktree.
- [ ] In `sdlc.config.yaml`: `merge_policy: agent_when_green`, and add
  ```yaml
  merge:
    risk_paths: [package.json, package-lock.json, "scripts/**"]
    security_paths: ["src/secrets/**", "src/hooks/**"]
  quality: {}
  flow: {}
  ```
- [ ] `node dist/cli.js config validate` → valid.
- [ ] `node dist/cli.js upgrade` → review the diff: merge text becomes the `sdlc merge` route, gate and flow text added, final reviewer prompt names the paths.
- [ ] `node dist/cli.js board ensure` → label `sdlc:group` present.
- [ ] `gh api -X PATCH repos/SobSoft-s-r-o/agentic-sdlc-kit -F allow_auto_merge=true`.
- [ ] `node dist/cli.js doctor` → no failure (merge checks see required checks and auto-merge).

### Task 2: Gate through the new route and hand over
- [ ] `npm run typecheck`, `npm test`, `npm run build`.
- [ ] Commit `chore: turn on flow, quality and agent_when_green (#57)`, push, open PR `Scope: final`.
- [ ] `node dist/cli.js gate run --task 57` on the head commit → passed and recorded.
- [ ] `sdlc review handoff 57 --pr <n>` (the handoff now checks the recorded gate). The owner merges: the PR changes `sdlc.config.yaml`.
