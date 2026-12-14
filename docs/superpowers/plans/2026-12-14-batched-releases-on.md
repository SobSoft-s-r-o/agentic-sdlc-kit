# Batched releases on — Implementation Plan (#56)

**Goal:** `sdlc release plan|candidate` work in the kit's own repository.
**Spec:** docs/superpowers/specs/2026-12-14-batched-releases-on-design.md

## Global Constraints
- Run the kit as `node dist/cli.js` built from this worktree (0.6.0); `npx agentic-sdlc-kit@0.6.0` resolves to the repo itself here.
- Change only `sdlc.config.yaml` by hand; every other file comes from `sdlc upgrade`.

### Task 1: Add the release block
- [ ] `npm ci` in the worktree (builds `dist/`).
- [ ] Add after `targets:` in `sdlc.config.yaml`:
  ```yaml
  release: {setup: [npm ci]}
  ```
- [ ] `node dist/cli.js config validate` → valid.
- [ ] `node dist/cli.js upgrade` → instructions, delivery skill and the `deployment-manager` role updated; review the diff (release text only).
- [ ] `node dist/cli.js upgrade --dry-run` → up to date; `node dist/cli.js doctor` → no new failure.
- [ ] `node dist/cli.js release plan` runs (it may say there is nothing to release).
- [ ] Gate: `npm run typecheck`, `npm test`, `npm run build`.
- [ ] Commit `chore: turn on batched releases (#56)`, work index `docs/plans/56-index.md`, PR `Scope: final`, handoff.
