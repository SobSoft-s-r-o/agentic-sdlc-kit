# Release 0.6.0 (#52)

## Goal

The work of analysis #37 is on npm, and the seven tasks that wait for it stop waiting: #38, #40, #42, #44, #45, #48 and #50.

## Today

- npm `latest` is 0.5.2. `main` is 94017f9, the merge of PR #51, and its CI is green.
- `## [Unreleased]` in `CHANGELOG.md` holds `Added`, `Changed` and `Fixed` entries for those seven tasks.
- The repository pins `kit_ref: v0.5.1`. That kit has no `sdlc release` command, and the batched release (#44) needs a `release` block, which only a kit of 0.6.0 or later accepts.

## Decision

A minor release, 0.6.0, because it adds features. It is cut the way 0.5.2 was:

1. Set version 0.6.0 in `package.json` and `package-lock.json`.
2. In `CHANGELOG.md`, move the `[Unreleased]` entries under `## [0.6.0] - <date>` with a one-line summary. Add the `[0.6.0]` compare link and point `[Unreleased]` at `v0.6.0...HEAD`.
3. Pin the repository's own config at `kit_ref: v0.5.2`, the last published version, as 0.5.2 pinned 0.5.1. Then run `sdlc upgrade` to regenerate the managed files.
4. Run the quality gate, check `kit.ref` with `doctor`, and open the pull request.
5. After the owner merges, and only on the owner's explicit confirmation, put the tag `v0.6.0` on the merge commit. The `release` workflow publishes to npm and creates the GitHub release. `sdlc deploy record --target npm` then records the release, and `reconcile` moves all seven tasks and this one to Done.

The date in the changelog is the day the tag is pushed. If that is later than the merge, the date is corrected first.

## Approaches

| Approach | Trade-off | Verdict |
|---|---|---|
| Manual tag, as for 0.5.2 | Proven. It needs no new config and runs on the `push` trigger. | Chosen |
| Batched release with `sdlc release candidate` (#44) | This is the new route. It needs a `release` block, which the pinned kit 0.5.1 refuses, so every `sdlc` command and hook would fail. It also needs the owner's setup and the open `workflow_dispatch` check from CONTRIBUTING.md. | Next release, after this one |

## Owner setup

The manual tag does not need the setup listed under "Owner setup before the first batched release". `publish` and `github-release` now run in the environment `npm`:
- GitHub creates the environment on the first run if it does not exist.
- The present npm trusted-publisher entry names no environment, so npm accepts the run.

If the owner has already re-registered the entry with the environment `npm`, the run also passes, because it runs in that environment.

## Task type

The type is `feature` with target `npm`, so the task is Done only when the version is on npm.

## Non-goals

- No code or behaviour change beyond the release itself.
- No `release` block in the config yet.
- No publishing without the owner's confirmation.
