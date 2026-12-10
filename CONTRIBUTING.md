# Contributing to agentic-sdlc-kit

Thank you for helping. This page is what you need to build, test and change the kit. By taking part you agree to follow the [Code of Conduct](CODE_OF_CONDUCT.md). Report a security problem as described in [SECURITY.md](SECURITY.md), not in a public issue.

## Setup

You need Node.js 20 or newer and git 2.31 or newer. The tests use a fake `gh`, so they need no GitHub account and no network.

```sh
npm ci                  # install the locked dependencies
npm run typecheck       # TypeScript in strict mode; this is the project's lint, there is no ESLint
npm test                # the whole test suite
npm run build           # compile src/ to dist/
```

CI runs the same four commands, then `node scripts/pack-smoke.mjs`, on Ubuntu with Node 20, 22 and 24 and on macOS with Node 22. Run the smoke yourself after a build to see what an npm user gets: it packs the package, installs the tarball into an empty project and runs the installed `sdlc` (`--version` and `config validate`). It needs the npm registry for the dependencies.

Run one test file with `npx vitest run tests/docs/readme.test.ts`.

## Golden files

The renderers (instructions, skills, agent roles, hooks, MCP config, git hooks, the GitHub files) are tested against golden output in `tests/golden/`. When you change a template or a renderer on purpose, rewrite the goldens, then read the diff before you commit it:

```sh
UPDATE_GOLDEN=1 npx vitest run tests/render
git diff tests/golden
```

`UPDATE_GOLDEN=1` rewrites each golden directory the run touches and removes files the renderer no longer produces. A golden diff you did not expect is a bug, not something to commit.

## End-to-end tests

An opt-in suite runs the task flow against a real GitHub repository with the real `gh`. It is never part of `npm test`: `vitest.config.ts` only includes `tests/**/*.test.ts`, and the e2e files are `tests/e2e/*.e2e.ts`, run with `vitest.e2e.config.ts`. Use a throwaway repository you own, never a repository you care about:

```sh
SDLC_E2E_REPO=<owner>/<name> npm run test:e2e
```

Without `SDLC_E2E_REPO` every e2e test is skipped and the command exits 0.

| Variable | Meaning |
| --- | --- |
| `SDLC_E2E_REPO` | Required. The sandbox repository, `owner/name`. |
| `SDLC_E2E_PROJECT_OWNER` | The login that owns the project. Defaults to the owner of the repository. |
| `SDLC_E2E_PROJECT` | The number of an existing Projects v2 board to use. Optional: without it the suite creates a project named `sdlc-e2e-<random>` with `gh project create` and prints its number. |

You need `gh` logged in with the `repo` and `project` scopes (`gh auth refresh -s project` adds the second). The logged-in user becomes the only owner in the suite's config, which runs in `observe` mode with the task types `tooling` and `spike`. The commands run in-process, as `src/cli.ts` calls them, through a runner that fails closed (`tests/e2e/guard.ts`, unit-tested by `tests/e2eGuard.test.ts`, which is part of `npm test`). It runs a `gh` call only when it is one of these, and refuses anything it does not recognise:

- `gh issue|pr|label|repo|release|run|workflow|secret|variable ...` with `--repo <sandbox>` (or `-R`). Without it, or with another repository, the call is refused, and so is `delete`, `transfer`, `archive`, `rename` or `lock`, and every `gh repo` subcommand but `view`.
- `gh api` on `repos/<sandbox>/...` (never the repository itself with a method other than GET, never `transfer` or `archive`), on `/users/<owner>/projectsV2/<n>` or `/orgs/<owner>/projectsV2/<n>` for a project the suite owns, `gh api user` and `gh api users/<owner>` (reads only), and `gh api graphql` with its request on stdin, naming only the sandbox repository, the project owner and a project the suite owns, and never a `delete...`, `archive...` or `transfer...` mutation.
- `gh project create|list --owner <owner>`, and `gh project view|field-list|item-list <n> --owner <owner>` for a project the suite owns. A project the suite owns is the one in `SDLC_E2E_PROJECT` or the one it created. `delete`, `close`, `edit` and the rest are refused.

Any call with a URL argument that is not inside the sandbox repository (`https://github.com/<sandbox>/...`) is refused, even when the rest of the call would be allowed. A repeated `-X`/`--method` counts as the last one, as `gh` reads it. A `gh api` path with a `.` or `..` segment, an empty segment, an encoded dot or slash, a backslash or a fragment is refused, and trailing slashes are ignored when the repository root is recognised, so `-X DELETE repos/<sandbox>/` is refused like `-X DELETE repos/<sandbox>`.

GraphQL calls by node id (the item and field ids the tool reads from the owner's project) cannot be checked beyond that; the runner does not set `GH_REPO`, because it has no environment to pass.

The one test, `issue lifecycle`, walks a spike task through `task new`, `stage publish`, an owner `/approve` comment followed by `reconcile` (recorded as `unverified`, since the comment is by the tool's own login in `observe` mode), `task checkpoint` and a cancel with the reason `e2e`. It checks the issue, its labels, the state comment and the board item at each step. A test has 180 seconds, because every step is a real network round trip.

The suite writes to the sandbox repository (it creates the labels `sdlc:task`, `sdlc:partial`, `type:tooling`, `type:spike` and `e2e`) and to one board: the one you name or the one it creates. Every issue it opens carries the label `e2e` and a title starting with `sdlc-e2e-`, and `afterAll` closes any of them still open: first the ones it saw being created, each on its own so one failure leaves the others closed, then, best-effort, any other open `e2e` issue of the run. If an issue could not be closed, the run fails and lists it. It never deletes the repository, the issues or the project; delete a throwaway project and repository yourself when you are done. It never touches a project it did not create or that you did not name.

## Commit style

Short, imperative subject in the form `type: what changed`, with an optional scope: `feat:`, `fix:`, `docs:`, `test:`, `refactor(doctor):`, `build:`, `ci:`, `chore:`. Say why in the body when the diff does not. One logical change per commit. Do not rewrite history that others have pulled.

## Pull requests

- Work on a branch, not on `main`, and keep the pull request to one change.
- Add or update tests with the code. A bug fix starts with a test that fails for the bug.
- A behaviour change updates its docs in the same pull request: README, INSTALL, and `docs/threat-model.md` when a guard or a known bypass changes. Add a line to `CHANGELOG.md` under `## [Unreleased]`.
- Fill in the pull request template. Owner commands such as `/approve` go in a plain comment, never in a review.
- `npm run typecheck`, `npm test` and `npm run build` must pass.

## Dependencies

The runtime dependencies are `commander`, `yaml` and `zod`, and that is deliberate: the package is installed into other people's repositories and run by git hooks. Do not add a runtime dependency, or a dev dependency that changes how the project is built, without opening an issue to discuss it first.

## Secrets and personal data

Never commit a secret, a token, a personal email address or a private name. Test fixtures build fake tokens at run time instead of containing them, so the secret guard does not flag the repository itself. Write code, comments and docs in English.

## This repository uses the kit

The kit is installed in its own repository, in `observe` mode, so its hooks and secret guard watch your commits too. The hooks run `npx --no-install sdlc`, which resolves this checkout's `dist/`. A new clone or task worktree has no `node_modules/` and no `dist/` yet, so run `npm ci && npm run build` there before its hooks can run. Until `dist/` is built, the git hooks print a warning that the secret guard is NOT active and let the commit through, and the harness hooks skip with a one-line notice. After you edit `src/`, build again, or the hooks enforce the old code.

`CLAUDE.md`, `.claude/` and `.mcp.json` are the maintainers' agent workflow. You do not need them to contribute, and the hooks only warn in `observe` mode.

## Releases

Releases are cut by the maintainers. The package is published to npm by the `release` workflow, through trusted publishing: npm trusts the workflow file, so no npm token is stored in the repository.

### Later releases

A release starts from a tag `v<version>` that matches `package.json`. The tag comes from a merged release PR, or, as the fallback, from you.

**Batched release.** The tasks that wait on a release target are shipped together:

1. `sdlc release plan` lists them, works out the version and says whether anything holds the release.
2. `sdlc release candidate` builds the branch `release/v<version>` (the version bump in `package.json` and the `## [<version>]` section of `CHANGELOG.md`) and opens the PR `Release v<version>`. Its body records `Base: <sha>`, the commit of main the candidate was built from.
3. The owner merges the release PR. Nobody else does, and no agent.
4. The workflow `.github/workflows/release-tag.yml` then creates the tag `v<version>` at the merge commit and starts the `release` workflow on it with a `workflow_dispatch` on the full ref `refs/tags/v<version>`, because a tag created with the job token starts no workflow of its own. From there the release is the one below: it publishes to npm and creates the GitHub release, and `sdlc reconcile` closes the tasks.

The tag job runs only for a merged PR from a `release/v*` branch of this repository (a fork never tags). It tags when the branch is exactly `release/v<major>.<minor>.<patch>` (no leading zero in a part), `package.json` at the merge commit says that version, and the PR body has exactly one `Base: <40-hex sha>` line that is the first parent of the merge commit. Otherwise nothing is tagged: it comments on the PR with the reason and fails. When main moved after the candidate was built (the first parent is not the `Base:` commit), have `sdlc release candidate` run again; it builds a new candidate on the current main. A branch named `v<version>` stops it too, since a tag of the same name would be ambiguous. A tag is never moved: one at another commit fails the job, and one at the merge commit, made by an earlier run of this same merge, is kept. If the dispatch fails after the tag was made, re-run the failed job (it finds the tag at the merge commit and starts the release), or run `gh workflow run release.yml --ref refs/tags/v<version>` yourself. The merge must be a merge commit or a squash: the first parent of a rebased multi-commit release PR is another commit of the PR, so it is refused. Everything the job reads comes through the GitHub API with the job token, given only to the steps that call `gh` (`contents: write`, `actions: write` and `pull-requests: write` for the comment): it checks out and runs no code of the PR.

**Owner setup before the first batched release.** The tag check in `release.yml` (the ref is a tag named like the version) is a safety net against a run on the wrong ref, not access control. Who can publish is decided by these settings, which only the owner can make:

1. The GitHub environment `npm`, created or kept, with the deployment rule "selected tags" and the pattern `v*`; the owner as a required reviewer is optional. The `publish` and `github-release` jobs run in this environment.
2. The npm trusted publisher for `release.yml` registered again with the environment `npm`: run the command of bootstrap step 4 below once more with the environment `npm` added (`npm trust github --help` shows the flag; the npm version is the one of that step), and remove the entry that names no environment, so that the old one does not stay valid.
3. A ruleset that blocks updating and deleting the tags that match `v*`, so a published tag cannot be moved or removed.
4. A protected `main` that requires a review before a merge, so that merging a `release/v*` PR stays the owner's act.

**Open check, before the first batched release.** npm trusted publishing must accept a `workflow_dispatch` run of `release.yml`: it checks the repository, the workflow file and, once the entry names one, the environment, and should not mind the event, but that has to be seen once. If npm refuses it, the fallback is a token the owner stores as the secret `SDLC_RELEASE_TOKEN`, which the tag job would use to push the tag so that the `push` trigger starts the release. This change does not configure it (not configured: no secret is added, and the workflow does not read one).

**Manual tag, the fallback.** Bump the version in `package.json`, move the `## [Unreleased]` entries of `CHANGELOG.md` under the new version, and push a `v*` tag, `v<version>`, that matches `package.json`. This still works as it always did, with or without a release PR. The `release` workflow checks that the tag matches, runs the tests, the typecheck, the build and the pack smoke test, and publishes. A version with a hyphen in it (a prerelease such as `0.4.0-rc.1`) is published under the `next` dist-tag instead of the default one. The workflow skips a version that is already on npm, so running a tag again is harmless.

Once npm has the version, the workflow also creates the GitHub release `v<version>`, with the `## [<version>]` section of `CHANGELOG.md` as its notes. That section must exist before you push the tag: the `test` job reads the tagged commit and fails when the section is missing or empty (or when `CHANGELOG.md` is not a regular file), so the release fails before anything reaches npm, and you fix the section and tag again. A prerelease is marked as a prerelease on GitHub. Any other version is left for GitHub to rank as the Latest release by date and version, so a release of an older line does not take Latest from a newer one. A GitHub release that already exists is left as it is.

### First publish (bootstrap)

npm needs the package to exist before it can trust a workflow, so the owner publishes the first version by hand. `publishConfig.provenance: true` in `package.json` makes a local `npm publish` fail, because provenance needs the OIDC token of a CI run, so the first publish turns it off:

1. Make a clean checkout of the version's tag: a fresh clone, then `git checkout v<version>`, with no local edits or stray files.
2. `npm ci` (it also builds `dist/`).
3. `npm publish --provenance=false`. npm asks for a second factor: with an authenticator app it takes a one-time password; with a security key or passkey only, run it as `npx -y npm@11 publish --provenance=false --auth-type=web` from an interactive terminal and approve the link it prints in the browser (npm 10 asks for a one-time password it has no way to get).
4. `npm trust github agentic-sdlc-kit --file release.yml --repo SobSoft-s-r-o/agentic-sdlc-kit --allow-publish`. This needs npm 11.15.0 or newer, and takes `--auth-type=web` the same way.
5. In the package settings on npmjs.com, enable "Require two-factor authentication and disallow tokens".

The tag of the first version can be pushed before the manual publish: its `release` run fails at the publish step, and re-running it after step 3 turns it green, because the version is then skipped. npm marks the trust configuration as pending until the workflow has published once, and drops it if that does not happen within a few days (the package settings show the deadline), so release the next version from a tag soon after the bootstrap. From then on, every release is a pushed tag, as above.
