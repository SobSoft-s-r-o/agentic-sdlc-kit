# Release 0.5.1 (#30)

## Goal

npm shows the description and keywords from #28, and #28 stops waiting for a deployment.

## Today

- npm `latest` is 0.5.0. `main` is d4f8a60, the merge of PR #29, with green CI.
- `## [Unreleased]` in `CHANGELOG.md` holds one entry: the npm description and keywords.
- The repository pins `kit_ref: v0.4.1`; the last published version is 0.5.0.

## Decision

A patch release 0.5.1, cut like the earlier releases:

1. Version 0.5.1 in `package.json` and `package-lock.json`.
2. `CHANGELOG.md`: the `[Unreleased]` entry moves under `## [0.5.1] - 2026-11-29` with a one-line summary that behaviour does not change; the compare links follow.
3. `kit_ref: v0.5.0`, then `upgrade` for the managed files.
4. Quality gate, `doctor` check of `kit.ref`, pull request.
5. After the owner merges, and only on the owner's explicit confirmation: tag `v0.5.1` on the merge commit. The `release` workflow publishes to npm and creates the GitHub release.

## Approaches

| Approach | Trade-off | Verdict |
|---|---|---|
| Patch release 0.5.1 now | npm shows the new text at once; one more version for metadata only | Chosen |
| Release it with the next change | No extra version, but npm keeps the old description for an unknown time and #28 stays open | Rejected |
| Add the wording left open in #28 first ("OpenAI Codex", an `agents-md` keyword, the `sdlc --help` description) | One release with all the text, but it needs its own task and review | Not part of this release |

## Task type

`feature` with target `npm`, so the task is Done only when the version is on npm. The earlier release tasks were `tooling`; the current instructions give work that reaches users a type that ends on a deployment.

## Non-goals

No code, behaviour or text change beyond the release itself. No publishing without the owner's confirmation.

## Acceptance criteria

- `package.json` and `package-lock.json` say 0.5.1.
- `CHANGELOG.md` has a non-empty `## [0.5.1]` section and an empty `## [Unreleased]` above it.
- `kit_ref` is `v0.5.0`, the managed files follow, and `doctor` reports `kit.ref` as ok.
- `npm run typecheck`, `npm test` and `npm run build` pass.
- After publishing: npm has 0.5.1 with the new description, the GitHub release `v0.5.1` exists, and #28 and #30 are Done.
