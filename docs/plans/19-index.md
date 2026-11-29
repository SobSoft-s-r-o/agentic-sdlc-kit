# #19 GitHub release job and kit_ref v0.4.0 — work index

- Design: docs/superpowers/specs/2026-11-29-github-release-and-kit-ref-design.md (approved).
- Plan: docs/superpowers/plans/2026-11-29-github-release-and-kit-ref.md (approved).
- Branch: task/19-github-release-from-the-release-workflow, in .worktrees/19-github-release-from-the-release-workflow.

## Decisions

- The `github-release` job has `needs: publish`, `permissions: contents: write`, no OIDC token, and runs no repository code: a checkout with `persist-credentials: false`, then one shell step with `awk`, `grep` and `gh`. `GH_TOKEN` is `${{ github.token }}` and `GH_REPO` is `${{ github.repository }}`.
- The version is `${GITHUB_REF_NAME#v}`. The notes are cut with `awk` using `index($0, "## [" v "]") == 1` (text compare, so the dots of a version are not patterns, and the closing bracket keeps 0.4.0 apart from 0.4.0-rc.1) up to the next `## [`. A missing or empty section exits 1 before `gh` is called.
- An existing release (`gh release view`) is skipped. Otherwise one `gh release create "$TAG" --verify-tag --title "$TAG" --notes-file "$notes" "$kind"`, with `kind` `--prerelease` for a hyphenated version and `--latest` otherwise.
- Tests pin the job's shape from the parsed YAML, and run the step's script under `bash -e` with a fake `gh` and a fixture CHANGELOG (create, prerelease, existing release, missing section, empty section, a heading that only looks like the version).
- `kit_ref: v0.4.0`, regenerated with `upgrade`: CLAUDE.md, the `sdlc-delivery` and `sdlc-task-tracking` skills and `.sdlc/manifest.json` changed, nothing else. `upgrade --dry-run` says "Everything is up to date"; `doctor` says "kit.ref: kit_ref v0.4.0 is published on npm".

## Files touched

- Task 1: `.github/workflows/release.yml`, `tests/docs/oss.test.ts`, `CONTRIBUTING.md` (Later releases), `CHANGELOG.md` (Unreleased, Added).
- Task 2: `sdlc.config.yaml`, `CLAUDE.md`, `.claude/skills/sdlc-delivery/SKILL.md`, `.claude/skills/sdlc-task-tracking/SKILL.md`, `.sdlc/manifest.json`, this index.

## Done

- Task 1: github-release job, tests, CONTRIBUTING and CHANGELOG (commit ffe6f41).
- Task 2: kit_ref v0.4.0 and the regenerated managed files (the commit that carries this index).
- Gate: `npm run typecheck`, `npm test` (71 files, 4408 tests), `npm run build`, all clean.

## Next

- Security review and final review, then the PR (`Related to #19`, `Scope: final`) and `sdlc review handoff`.
- Left alone on purpose: `docs/notes/dogfood.md` still says `kit_ref: v0.3.0` (outside the plan).
