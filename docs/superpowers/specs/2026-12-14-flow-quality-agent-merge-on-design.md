# Turn on flow, quality and agent_when_green in the kit's own repository (#57)

## Intent
The kit's repository uses the 0.6.0 features it ships (dogfood), so their rough edges show here first. The owner chose all three: `flow`, `quality` and `agent_when_green`.

## Change
- `sdlc.config.yaml`:
  - `flow: {}` — Backlog, Ready and pull with no WIP limit and `max_touch` 20; feature groups. New plans of feature, bugfix, tooling and production-data tasks carry a Ready block. Tasks already past planning are not held up.
  - `quality: {}` — the full `quality_gate` stays the gate (no scopes yet: the doc tests read docs and the changelog, so skipping docs would be wrong); `sdlc gate run --task` records it and `review handoff` checks it for the PR's head commit.
  - `merge_policy: agent_when_green` with
    ```yaml
    merge:
      risk_paths: [package.json, package-lock.json, "scripts/**"]
      security_paths: ["src/secrets/**", "src/hooks/**"]
    ```
    The agent merges a task PR through `sdlc merge` only when the recorded gate passed for the head commit; `sdlc.config.yaml`, `.sdlc/`, the harness settings, `.github/workflows/`, the risk paths and release PRs stay the owner's merge. `security_paths` need `security` evidence (secret guard, harness hooks). A merge here is not a deploy: npm publishes only from a `v*` tag.
- Repository setting "Allow auto-merge" turned on (`sdlc merge` uses GitHub auto-merge). `main` already requires the four CI checks.
- `sdlc config validate`, `sdlc upgrade` (0.6.0 build), `sdlc board ensure` (label `sdlc:group`), `sdlc doctor` green.

## Effect on the rules
CLAUDE.md is regenerated: "Only the owner merges" becomes the `sdlc merge` route; never `gh pr merge` directly, never `--admin`, never bypass checks. This PR itself changes `sdlc.config.yaml`, so the owner merges it.

## Approaches
- All three in one PR (chosen): they are one dogfooding step and touch the same file; #56 adds `release` separately, as the owner asked.
- One PR per block: three regenerations of the same managed files for no extra safety.

## Order with #56
Both edit `sdlc.config.yaml` and the managed files. Whichever merges second is brought up to date with `main` and regenerated with `sdlc upgrade`.
