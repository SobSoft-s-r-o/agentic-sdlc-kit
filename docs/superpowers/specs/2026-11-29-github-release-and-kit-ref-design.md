# GitHub release from the release workflow; kit_ref v0.4.0 (#19) — short design

Status: draft for the owner's approval.

## Why
- `release.yml` publishes to npm but creates no GitHub release. The releases for v0.3.1 and v0.4.0 were made by hand: the owner made 0.3.1, and the agent made 0.4.0 on 2026-11-29 at the owner's request. A forgotten step leaves GitHub's "Latest" release out of step with npm.
- This repo pins `kit_ref: v0.3.0`, so the generated instructions run `npx -y agentic-sdlc-kit@0.3.0`, while 0.4.0 has been on npm since 2026-11-29.

## Goals
- G1. A pushed `v*` tag that publishes to npm also creates the GitHub release `v<version>`. Its notes are the version's `CHANGELOG.md` section. A hyphenated version is marked as a prerelease. Any other version is left to GitHub's automatic Latest (by date and version), so a normal release becomes Latest and a backport does not (refined after review).
- G2. Re-running a tag is harmless. A release that already exists is left alone, as with the npm skip.
- G3. This repo pins `kit_ref: v0.4.0`. The managed files (CLAUDE.md block, manifest) are regenerated with `upgrade`, and the stale comment above `kit_ref` is fixed.

## Anti-goals
- A job that runs repository code (`npm ci`, tests or the build) gets write access. Write access stays out of the jobs that run that code.
- A new third-party action. The pins stay `checkout` and `setup-node`, and a test enforces that.

## Approach (one sensible way)
Add a third job, `github-release`, with `needs: publish` and `permissions: contents: write`. It must not ask for an OIDC token. Its steps:
1. `actions/checkout` (pinned, `persist-credentials: false`), only to read `CHANGELOG.md`.
2. A shell step: take the version from the tag. Cut the `## [<version>]` section with `awk`. Fail if that section is missing or empty. If `gh release view v<version>` finds a release, skip. Otherwise run `gh release create v<version> --verify-tag --title v<version> --notes-file …`, adding `--prerelease` for a hyphenated version and `--latest` otherwise. `GH_TOKEN` is `${{ github.token }}`.

The job never runs `npm` or any repository script, so write access is confined to `gh` and `awk` on a text file. It runs after `publish`, so a release appears only once npm has the version, or when the version was already there (the skip). Rejected: creating the release in `publish`, because that job holds the OIDC token and runs `npm run build`.

Tests (`tests/docs/oss.test.ts`): three jobs. Only `github-release` has `contents: write`, and it has no `id-token`, no `npm` and no `setup-node`. It needs `publish`. The step uses `--verify-tag`, skips an existing release, fails on a missing CHANGELOG section, and marks a hyphenated version as a prerelease. Update the workflow header and the CONTRIBUTING "Later releases" section: the release is created automatically.

## Constraints
Gate: `npm run typecheck`, `npm test`, `npm run build`. CHANGELOG entry under Unreleased.

## Builder's calls
Exact shell, step names, wording.

## Ends
Merging the final PR ends the task. The workflow change takes effect from the next tag.
