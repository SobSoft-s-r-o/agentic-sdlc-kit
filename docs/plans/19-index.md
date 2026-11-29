# #19 GitHub release job and kit_ref v0.4.0 — work index

- Design: docs/superpowers/specs/2026-11-29-github-release-and-kit-ref-design.md (approved).
- Plan: docs/superpowers/plans/2026-11-29-github-release-and-kit-ref.md (approved).
- Branch: task/19-github-release-from-the-release-workflow, in .worktrees/19-github-release-from-the-release-workflow.

## Decisions

- The `github-release` job has `needs: publish`, `permissions: contents: write`, no OIDC token, and runs no repository code: a checkout with `persist-credentials: false`, then one shell step with `awk`, `grep` and `gh`. `GH_TOKEN` is `${{ github.token }}` and `GH_REPO` is `${{ github.repository }}`.
- The version is `${GITHUB_REF_NAME#v}`. The notes are cut with `awk` using `index($0, "## [" v "]") == 1` (text compare, so the dots of a version are not patterns, and the closing bracket keeps 0.4.0 apart from 0.4.0-rc.1) up to the next `## [`. A missing or empty section exits 1 before `gh` is called.
- An existing release (`gh release view`) is skipped. Otherwise one `gh release create "$TAG" "${args[@]}"` with `--verify-tag --title "$TAG" --notes-file "$notes"`, plus `--prerelease` for a hyphenated version. Any other version gets no flag: GitHub ranks Latest by date and version, so a release of an older line does not take Latest (the owner's ruling after review; it refines G1, since a normal release still becomes Latest; the approved spec text still says "becomes Latest").
- Fix wave after review: the `test` job has the step "Check CHANGELOG.md has a section for this version" before `npm ci`, so a missing section fails before anything reaches npm; `github-release` starts with the same script (a test asserts it is a prefix) and then adds `gh`. Both refuse a CHANGELOG.md that is not a regular file or is a symlink (`[ ! -f ] || [ -L ]`), with an `::error::` message, before the awk.
- Tests pin the job's shape from the parsed YAML, and run the step scripts under `bash --noprofile --norc -eo pipefail -c` with a fake `gh` and a fixture CHANGELOG (create, prerelease, existing release, missing section, empty section, a heading that only looks like the version, a symlinked CHANGELOG, no CHANGELOG), for the `github-release` script and for the `test` job's check.
- `kit_ref: v0.4.0`, regenerated with `upgrade`: CLAUDE.md, the `sdlc-delivery` and `sdlc-task-tracking` skills and `.sdlc/manifest.json` changed, nothing else. `upgrade --dry-run` says "Everything is up to date"; `doctor` says "kit.ref: kit_ref v0.4.0 is published on npm".

## Files touched

- Task 1: `.github/workflows/release.yml`, `tests/docs/oss.test.ts`, `CONTRIBUTING.md` (Later releases), `CHANGELOG.md` (Unreleased, Added).
- Task 2: `sdlc.config.yaml`, `CLAUDE.md`, `.claude/skills/sdlc-delivery/SKILL.md`, `.claude/skills/sdlc-task-tracking/SKILL.md`, `.sdlc/manifest.json`, this index.
- Fix wave: `.github/workflows/release.yml`, `tests/docs/oss.test.ts`, `CONTRIBUTING.md`, `CHANGELOG.md` (Added reworded, Changed added), `docs/notes/dogfood.md` (kit_ref v0.4.0), this index.

## Done

- Task 1: github-release job, tests, CONTRIBUTING and CHANGELOG (commit ffe6f41).
- Task 2: kit_ref v0.4.0 and the regenerated managed files (commit 2f7185c).
- Fix wave after review (one commit, the one that carries this index): dogfood note, CHANGELOG Changed line, CHANGELOG check in the `test` job, symlink guard, no explicit `--latest`, tests run the runner's bash flags.
- Gate after the fix wave: `npm run typecheck`, `npm test`, `npm run build`, all clean.

## Next

- Final review again if the reviewers want it, then the PR (`Related to #19`, `Scope: final`) and `sdlc review handoff`.
- The runner runs a `run` step without `shell:` as `bash -e {0}`; the tests use the stricter `--noprofile --norc -eo pipefail` that `shell: bash` gives. The scripts have no pipes, so the two behave the same; `shell: bash` was not added.

- PR #21 opened; handed over for review. Next: owner merge.
