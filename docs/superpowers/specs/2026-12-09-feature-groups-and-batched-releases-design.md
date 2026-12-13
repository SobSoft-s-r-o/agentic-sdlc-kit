# Feature groups and batched releases (#44)

Steps 2c and 4 of analysis #37, built together at the owner's choice.

## Intent

The goal of #37 is agents that carry prepared work on their own up to Awaiting deployment, and one deployment manager who plans releases in batches that make sense together. Two pieces are missing:

- **Feature groups.** Some changes are too big for one task. They are split into several tasks that only make sense to users once all of them are in.
- **Batched releases.** Today the owner bumps the version and the changelog by hand and pushes a tag (CONTRIBUTING.md, "Later releases"). Nothing plans the release, checks that half-done groups are safe to ship, or tells the owner what a release contains.

After this change, the owner confirms a release once, by merging a release PR that the kit prepared. Everything after that merge (tag, publish, GitHub Release, closing every member task and the milestone) happens on its own.

## Owner decisions

1. **Scope:** 2c (feature groups) and step 4 (batched releases) in one task.
2. **Unfinished groups on `main` (A):** tasks merge to `main` as soon as their own gates pass. A group member that is merged while its group is unfinished must leave its code inert: not wired in, or behind a switch that is off. `sdlc release plan` checks this before a release. No group branches, no releases cut from an older commit.
3. **After the release PR merges (1):** the tag is created automatically, and the release follows from it. The owner's merge of the release PR is the only confirmation.
4. **Approach (I):** the logic lives in `sdlc` commands, tested in code. A new `deployment-manager` role runs them and never deploys.
5. **Groups need `flow` (a):** the group commands refuse without a `flow` block. This repository has none today; the owner adds it to `sdlc.config.yaml` once a release that brings `flow` is installed.

## How the code works today (facts the design builds on)

- A final PR merge of a type that ends on deploy makes the task Awaiting deployment with `pendingTargets` (src/core/stateMachine.ts). `reconcile` closes it when, for each pending target, a successful deployment or (for `via: release`) a published, non-prerelease GitHub Release contains every merge commit of the task (src/engine/deployments.ts, ancestry through `tracker.isAncestor`, lookback 50).
- There is no list of what a release contains: a release closes every awaiting task merged before its commit.
- The PR body parser records any PR whose body says `Related to #n` as that task's PR (src/core/prBody.ts, src/engine/reconcile.ts `applyMerges`), for PRs into the default branch only.
- No code uses milestones, sub-issues or parent issues. The `Tracker` interface (src/tracker/types.ts) has no method to create a PR, a branch, a tag, a milestone or a sub-issue link.
- The release gate exists: `quality.gates.release` and `sdlc gate run --range base..head` (#38). A range run is not recorded on a task.
- The `sdlc-ready` block (#42) carries `acceptance`, `touch`, `tests`, `targets`, `risk`, `size`, stored at `stages.planning.ready`. Its schema is strict, so new keys must be added on purpose.
- This repository publishes from `.github/workflows/release.yml` on a pushed `v*` tag. npm trusts that file by name (trusted publishing). The version lives in `package.json`, the notes in the `## [<version>]` section of `CHANGELOG.md` (Keep a Changelog).
- A tag pushed with the workflow's own `GITHUB_TOKEN` does not start other workflows (GitHub behaviour).

## Goals

- A feature group is a GitHub parent issue whose member tasks are its sub-issues. `sdlc` creates groups, links members and shows a group's progress.
- A member's plan says which group it belongs to and whether it leaves its code inert. `sdlc` checks this when the plan is published.
- `sdlc release plan` reads every task awaiting deployment, proposes the next version, assigns the milestone `v<version>` and reports whether the release may go ahead. A merged member of an unfinished group that is not inert holds the release.
- `sdlc release candidate` opens or updates the release PR: version bump, changelog section, the list of member tasks, and the result of the release gate for the union of the members' changes.
- When the owner merges the release PR, the tag `v<version>` is created and the existing release follows. `reconcile` then closes every member and the milestone.
- A `deployment-manager` role that runs these commands, writes the release plan for the owner and never deploys, tags or merges.

## Non-goals

- Choosing which awaiting tasks go into a release. A release is cut from `main`, so it always contains everything merged; the deployment manager decides *when* to release, not *what*.
- Group branches, cherry-picked or hotfix releases, releases from an older commit.
- Automatic deploys for targets with `via: script`, `actions` or `manual`. For those, plan, milestone and release PR work the same, and deploying stays as today: the owner's explicit confirmation, then `sdlc deploy record`.
- Prereleases (`-rc.N`) through the release PR. They stay possible by hand.
- Computing `risk` (step 3).

## Anti-goals (failure even if it works)

- An agent merges the release PR, pushes a tag, publishes or deploys.
- A release goes out without the owner's merge of the release PR.
- A merged member of an unfinished group, wired in, ships silently.
- The release PR is recorded as a task PR (it links several tasks), or a release PR merge moves any task on its own.
- History is rewritten: no force-push of the release branch.

## Design

### Feature groups

- **What a group is.** A plain issue with the label `sdlc:group`, not a task: it has no phases and no state comment. It is done when every member is Done or cancelled; `reconcile` then closes it (my call: a group cannot be closed by hand while a member is open, `reconcile` reopens it with a comment).
- **Commands.**
  - `sdlc group new --title "<title>" --summary "<one line>"` creates the group issue, labelled, on the board.
  - `sdlc task new ... --group <n>` and `sdlc group add <group> <issue>` link a task as a sub-issue (GitHub REST `POST /repos/{owner}/{repo}/issues/{group}/sub_issues`, which takes the member's issue id, not its number). `sdlc group remove <group> <issue>` unlinks.
  - A task belongs to at most one group (GitHub allows one parent).
- **Source of truth.** GitHub's sub-issue link. `sdlc` reads it with new tracker methods (`listSubIssues(group)`, `getParent(issue)`); no copy in the task state.
- **Status.** `sdlc status` gets a Groups section: each open group with its members and their statuses, and "ready to ship" when every member awaits deployment or is done.
- **Board.** The group issue goes on the board with the label; its Status follows its members (my call: In progress while any member is not awaiting deployment or done, Awaiting deployment when all are, Done when all are done).

### The Ready block

Two new optional keys in the `sdlc-ready` block:

- `group: <issue number>`: the group this task belongs to.
- `inert: true | false`: whether this task, once merged, leaves its code inert. Required when `group` is set: `true` for every member but the one that wires the group in, `false` for that one.

Checked at plan publish, with the other Ready rules:

- `group` must be an open `sdlc:group` issue, and the task must be its sub-issue. A task that is a sub-issue of a group must name that group. A mismatch refuses the publish and names the fix (`sdlc group add` or the right number).
- `inert` without `group` is refused.
- At most one member of a group may say `inert: false`. The check reads the group's sub-issues and their stored Ready records; a second `inert: false` refuses the publish and names the member that already has it (my call). There is no rule on when the wiring member may merge: if it merges before the others, the release plan holds until the group is complete.
- **Groups need `flow`.** The Ready block is checked and stored only with a `flow` block (#42), so `sdlc group new`, `--group` and `group add` refuse without one.
- The checked Ready block section of the plan comment shows both.

### `sdlc release plan [--json]`

- **Members.** Every task Awaiting deployment that still waits on at least one `via: release` target, and whose merge commits are on the default branch. All of them, since the release is cut from `main`. A task that waits only on `script`, `actions` or `manual` targets is not a member: it is deployed as today (my call; a repository with several products would otherwise list another product's work in this changelog). A task that waits on a release target and another target is a member; the release satisfies only the release target, and it stays Awaiting deployment for the other.
- **Version.** The current version is read from the version file (below). The bump is the highest of the members: a type `feature` gives minor, `bugfix` gives patch; any other type that ends on deploy gives patch. `--release-version <x.y.z>` overrides it (must be greater than the current one; named so because `--version` is the CLI's own). A major bump only by `--release-version`.
- **Group check.** For each group with a member among the release members:
  - every member done or awaiting deployment: ships;
  - otherwise every merged member must have `inert: true` in its stored Ready record. A merged member with `inert: false`, or with no Ready record, **holds** the release and is named.
- **Milestone.** Creates the milestone `v<version>` if missing and assigns it to every member (and to each group issue that ships complete). A re-run with a different version renames the open milestone instead of making a second one. Tasks already in another open release milestone are moved.
- **Output.** Version and reason, members by type, groups (complete, inert, holding), the targets each member waits on, and either "ready for a candidate" or what holds it. Exit code 0 when ready, 1 when held. Writes nothing but the milestone.

### `sdlc release candidate`

Runs the plan first and refuses while it is held. Then:

- Fetches `origin/<default>` and works on the branch `release/v<version>`: created from `origin/<default>` if missing, otherwise updated by merging `origin/<default>` into it (never a force-push).
- One commit "release: v<version>":
  - version file: the new version;
  - changelog: the `## [Unreleased]` section becomes `## [<version>] - <date>`, with a fresh empty `## [Unreleased]` above it. When the Unreleased section is empty, the section is generated from the member tasks' titles, grouped by type (Added for features, Fixed for bugfixes). On an update the existing version section is rebuilt from scratch.
- Runs the release gate (`sdlc gate run --range <previous tag>..HEAD`); without a `quality` block this step reports "no release gate configured" and passes.
- Pushes the branch and opens or updates the PR into the default branch:
  - title `Release v<version>`;
  - body: the line `Release: v<version>`, the members as `Includes #a, #b, ...` (never `Related to`, so `reconcile` does not record it as a task PR), the groups, the gate result, and the plan's notes. No `Scope:` line.
- The body also records `Base: <sha>`, the default-branch commit the candidate was built from.
- **Finding the open release PR.** By its head branch prefix `release/v`. If the version changed since the last run (a feature landed and patch became minor), the old PR is closed with a comment naming the new one, its branch is kept, and a new branch and PR are opened (my call: renaming a branch under an open PR is not possible).
- **A stale candidate.** If `main` moved after the candidate was built, the merge would ship tasks the PR does not list. The tag job (below) refuses when the merge commit's first parent is not the recorded `Base:` commit, and comments on the PR that the owner should have `candidate` re-run; the owner can also re-run it before merging. Nothing is tagged then, and the version bump on `main` waits for the next candidate, which builds on it (my call).
- Prints the PR link. The owner reviews and merges.

### After the merge: the tag

- **Configuration.** A new optional `release` block in `sdlc.config.yaml`:
  - `version_file`: `package.json` (default) or a plain text file holding only the version;
  - `changelog`: path, default `CHANGELOG.md`.
  Without the block, `sdlc release` refuses with a pointer to it.
- **A small tag workflow starts the existing release.** A tag pushed with `GITHUB_TOKEN` starts no other workflow, but a `workflow_dispatch` sent with it does. npm trusts this repository's `release.yml` by name, so that file keeps publishing and its jobs keep reading the version from the tag as today:
  - new `.github/workflows/release-tag.yml`, trigger `pull_request: types: [closed]` on the default branch. It runs only when the PR was merged, its head branch is `release/v*` in this repository (not a fork), the head version equals the version file at the merge commit, and the merge commit's first parent is the PR's `Base:` commit;
  - it creates the tag `v<version>` at the merge commit and dispatches `release.yml` on that tag (`gh workflow run release.yml --ref v<version>`). Permissions `contents: write` and `actions: write`, no repository code run, actions pinned to a commit SHA;
  - `release.yml` gains only a `workflow_dispatch` trigger. Dispatched on the tag, its `GITHUB_REF` is `refs/tags/v<version>`, so the OIDC token names `release.yml` at a tag ref, as a pushed tag does today. A pushed `v*` tag keeps working.
  - To verify before PR 2 merges: npm trusted publishing accepts a `workflow_dispatch` run of the trusted file (it checks the repository and the workflow file, not the event). If it does not, the tag job falls back to a token the owner stores (`SDLC_RELEASE_TOKEN`) to push the tag; that needs the owner.
- **For projects using the kit**, the docs give the same trigger as a snippet for their own release workflow. The kit does not install or own release workflows (my call: their publish steps differ too much).
- **Closing.** The existing `reconcile` closes every member when the GitHub Release is published (ancestry, as today). New in `reconcile`: an open milestone named `v<x.y.z>` whose members are all done is closed, and a group whose members are all done is closed.

### The `deployment-manager` role

- New built-in role, tier deep, cannot edit code. Template beside `release-manager`.
- Runs `sdlc release plan`, explains the batch to the owner (members, groups, version, risk), runs `sdlc release candidate` when the owner wants a release, and answers findings on the release PR.
- Never merges the release PR, never pushes a tag, never deploys. For non-release targets it writes the deploy checklist and waits for the owner's explicit confirmation, as `release-manager` does today.
- When the release gate fails, it names the member task whose change broke it, from the gate's output, and proposes a bugfix task or a revert. It does not fix it in the release branch.

### Rendered instructions

The instructions block and the `sdlc-delivery` skill gain a short section on groups (the inert rule, `--group`) and on releases (plan, candidate, only the owner merges the release PR). Only with a `release` block or a `flow` block present, so other configs render as before.

## Delivery

One task, two PRs:

1. **Groups** (`Scope: partial`): group commands and tracker methods, Ready block keys, status and board, reconcile closing groups.
2. **Releases** (`Scope: final`): `release` config, `release plan` and `candidate`, milestones, the release workflow trigger in this repository, the role, docs.

PR 1 needs the `sdlc-ready` block of #42, so its implementation starts after #42 merges; this task's branch then merges `main` in (my call: no stacked branch). Each leaves `main` releasable on its own. The first is inert for users until they run `sdlc group new`.

## Constraints

- Node >= 20, no new runtime dependency.
- Every new tracker method is added to `Tracker`, `GitHubTracker`, `FakeTracker` and the `gh` fake, with tests.
- A config without `release` and without groups behaves as before, and its rendered files do not change.
- No secret in any file; the workflow uses only `GITHUB_TOKEN` and npm OIDC.
- The state comment must stay under its 65,536-character limit (no member lists in task state).

## Left to the builder

- Names of internal functions and modules, the exact output layout of `release plan`.
- How the changelog section is parsed and rebuilt, within Keep a Changelog.
- Retry and error wording for the GitHub sub-issue and milestone calls.

## Open questions for step 3 and later

- `risk` is still self-declared; the release plan only shows it.
- Prereleases through the release PR.
- A merge queue in front of `main`.
