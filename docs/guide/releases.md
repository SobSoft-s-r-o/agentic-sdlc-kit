# Releases

Batched releases let you confirm a release once. The tasks that wait on a release target are shipped together: the kit works out the version, prepares the release PR, and you merge it. Everything after that merge (the tag, the publish, the GitHub Release, closing every member task and the milestone) happens on its own.

Batched releases need the `release` block of `sdlc.config.yaml` ([Configuration](configuration.md#release)) and at least one target whose `deploy.via` is `release` ([targets](configuration.md#targets)). Without the block every `sdlc release` command is refused (`release needs a release block in sdlc.config.yaml`), and nothing else changes. Feature groups ([Task lifecycle](task-lifecycle.md#feature-groups)) are optional: the group check below applies only with a `flow` block.

## The `release` block

```yaml
release:
  version_file: package.json
  changelog: CHANGELOG.md
  setup: ["npm ci"]
```

- `version_file` (default `package.json`): where the version lives. For `package.json` it is the `version` field; any other file must hold only the version, `x.y.z`.
- `changelog` (default `CHANGELOG.md`): the Keep a Changelog file the candidate rebuilds. It needs a `## [Unreleased]` section.
- `setup` (default empty): shell commands that run in the release worktree before the release gate, one after the other, for example `npm ci`.

`release: {}` turns the feature on with the defaults. Both paths must stay inside the repository. [Configuration](configuration.md#release) has the details and how to turn it on.

## The route at a glance

1. Tasks merge as usual. A task of a type that ends on a deploy waits in Awaiting deployment for its targets.
2. `sdlc release plan` lists what a release would ship, proposes the version and says whether anything holds it.
3. When you want a release, `sdlc release candidate` builds the release branch, runs the release gate and opens the release PR.
4. You review the PR and merge it. This is the only confirmation: no agent merges it, tags or deploys.
5. A workflow tags the merge commit and starts the release. `sdlc reconcile` then closes every member task and the milestone.

The generated instructions tell the agents the same, and a `deployment-manager` role runs steps 2 and 3 (see [the role](#the-deployment-manager-role)).

## `sdlc release plan`

```sh
sdlc release plan [--release-version <x.y.z>] [--json]
```

It reads GitHub and the version file, and writes nothing but the milestone. The version file is read from `origin/<default branch>` after a `git fetch origin`, so the plan never depends on a stale or dirty checkout.

- **Members.** Every task that is Awaiting deployment and still waits on at least one target with `deploy.via: release`. A release is cut from your default branch, so it always contains everything merged: you decide when to release, not what goes in. A task that waits only on `script`, `actions` or `manual` targets is not a member, and is deployed as always. A task that waits on a release target and another target is a member: the release satisfies only the release target, and the task stays Awaiting deployment for the other.
- **Version.** The current version comes from the version file. The bump is the highest of the members: a `feature` is a minor bump, a `bugfix` and any other type that ends on a deploy a patch. `--release-version <x.y.z>` sets the version instead (the flag is not `--version`, which belongs to the program). It must be greater than the current version, and it is the only way to a major version.
- **Group check.** With a `flow` block, each [feature group](task-lifecycle.md#feature-groups) that has a member among the release members is checked, from the actual parent of each member:
  - `complete`: no member is still being worked on, so the whole group ships.
  - `inert`: the group is unfinished, and every merged member says `inert: true` in its stored Ready record. The merged code does nothing yet, so the release may go ahead.
  - `holding`: the group is unfinished and a merged member says `inert: false`, says nothing about `inert`, or has no stored Ready record (its plan was published before groups or before `flow`). That member holds the release and is named. Nothing is written while a group holds.
- **Milestone.** A plan that is not held creates the milestone `v<version>` if it is missing and puts every member in it, and each group that ships complete. A re-run with another version renames the open release milestone instead of making a second one, and a task in another open release milestone is moved. A milestone titled `v<current>` or a lower version belongs to a release that was cut and is never renamed. A closed `v<version>` is refused.
- **A release that is not finished.** After the release PR of `v<current>` merged and was tagged, its members stay Awaiting deployment until the release is published and `sdlc reconcile` has run. While the tag `v<current>` is on `origin` and the merge commits of a member are all in it, the plan (and so the candidate) is refused with exit code 1 and writes nothing: `v<current> is tagged but its release is not finished: wait for the release to publish and for sdlc reconcile, or re-run its release workflow`. Tasks merged after the tag are planned as usual once the tagged ones are reconciled.
- **Output and exit code.** The version and why, the members by type with the targets each waits on, the groups, the milestone, and either `Ready for a candidate.` or what holds the release. The exit code is 1 when the release is held, and 0 when it is ready or when nothing awaits a release target (`nothing awaits a release target`). `--json` prints the plan as JSON.

```text
Release plan: 0.5.2 -> 0.6.0 (minor: a feature is included)

Members (3)
  feature (2)
    #44 Feature groups and batched releases (waits on: npm)
    #51 Search index (waits on: npm)
  bugfix (1)
    #49 Fix the gate range (waits on: npm)

Groups (1)
  #40 Search overhaul: inert

Milestone: v0.6.0 (#7)

Ready for a candidate.
```

A held plan names what holds it:

```text
Held by group #40 Search overhaul: #52 merged without "inert: true" in a stored Ready record and the group is not finished.
No milestone was written.
```

## `sdlc release candidate`

```sh
sdlc release candidate [--release-version <x.y.z>] [--json]
```

It runs the plan first and refuses while the release is held, or when no task waits on a release target. Then, in this order:

1. **The branch.** It fetches `origin` and works on `release/v<version>` in the linked worktree `.worktrees/release` of the main checkout, so the checkout you work in is never touched. A new branch starts from `origin/<default branch>`. An existing one (the branch is already on `origin`) gets `origin/<default branch>` merged into it, and the branch is never force-pushed. A conflict only in the version file or the changelog is settled with the content the command writes; any other conflict is aborted and refused, and you merge it on the branch by hand.
2. **One commit `release: v<version>`.** The version file gets the new version, and the changelog is rebuilt from the one on `origin/<default branch>`: the `## [Unreleased]` section becomes `## [<version>] - <date>`, with a fresh empty `## [Unreleased]` above it. When `[Unreleased]` is empty, or holds only empty `###` headings, the section is made from the member tasks' titles, `### Added` for features and `### Fixed` for the rest. The changelog is always rebuilt from the one on `origin/<default branch>`, so a re-run picks up the entries that landed since and replaces a `## [<version>]` section that exists. When nothing changed, there is no new commit.
3. **The release gate.** With a `quality` block, it first runs the `release.setup` commands in the worktree, one after the other (a fresh worktree has no installed dependencies, so this is where `npm ci` goes), then `sdlc gate run --range <previous v* tag>..HEAD` (the root commit when no tag is reachable), with the levels of `quality.gates.release`. A failing setup command makes the gate failed. Without a `quality` block there is no gate: the setup is skipped and the PR body says `no release gate configured`.
4. **The push and the PR.** It pushes the branch (no force) and opens the PR `Release v<version>` into the default branch, or updates the open PR of that branch. A failed gate still pushes and opens the PR, which says it failed, and the command exits 1. The worktree is removed with `git worktree remove` at the end.

The PR body starts with three lines, then lists the members, the groups, the gate result and the plan's notes:

```text
Release: v0.6.0
Base: 3f9a2c1d5e7b9a0c2e4f6a8b0d1c3e5f7a9b1c3d
Includes #44, #49, #51
```

- `Release:` names the version, and `Base:` the commit of `origin/<default branch>` the candidate was built from. `Includes` lists the members. The body never says `Related to` and has no `Scope:` line, so `sdlc reconcile` never takes the release PR for a task's PR, and merging it moves no task. The issue references in member and group titles, and a closing keyword followed by a reference, are broken with an invisible word joiner, so a title such as `Fixes #13` or `Fixes https://github.com/o/r/issues/13` closes nothing when the PR merges.
- When the version changed since the last run (a feature landed and the patch became a minor release), the open PR of the earlier version is closed with a comment that names the new one, its branch is kept, and a new branch and PR are opened.
- A **stale candidate**: when the default branch moved after the candidate was built, the merge would ship tasks the PR does not list. The tag job (below) then refuses to tag and fails, and the log of its run names the reason (the kit's own job also comments on the PR); run `sdlc release candidate` again, which builds a new candidate on the current default branch. Run it again before you merge when you know `main` has moved.
- The command refuses a leftover `.worktrees/release`: check it with `git -C .worktrees/release status`, then remove it with `git worktree remove .worktrees/release`. If git refuses because setup or the gate left files in it, removing it with `--force` is your decision; the command never forces. A `.worktrees/release` directory that git does not list as a worktree is refused with its own message: look at it, then move or delete it yourself.
- A local branch `release/v<version>` left by a run whose push failed is reset when its only extra commits are the command's own `release: v<version>` commit and merges of `origin/<default branch>`. A local branch with any other commit is refused: push it or delete it yourself. A local branch is reset only when its extra commits change nothing but the version file and the changelog, so a merge you settled by hand, or a release commit you amended, is never dropped.

## After the merge: the tag and the release

Merging the release PR is the confirmation. What follows is a workflow of your repository, not a kit command:

- **The kit's own repository** ships `.github/workflows/release-tag.yml`. On a merged PR from `release/v<x.y.z>` it creates the tag `v<version>` at the merge commit and starts `release.yml` on that tag with a `workflow_dispatch` on the full ref `refs/tags/v<version>`. A tag created with the job's own token starts no workflow, but a dispatch sent with it does. The kit does not install or own release workflows: how a project publishes differs too much. `release.yml` still publishes on a pushed `v*` tag as well, and what the owner sets up (the environment `npm`, the trusted publisher, tag rules) is in [CONTRIBUTING.md](../../CONTRIBUTING.md#later-releases).
- **A project that uses the kit** adds its own tag job. The snippet below is the trigger and the checks; add your publish after the tag, or start your existing release workflow with the dispatch as shown. It is a trimmed copy of the kit's own `release-tag.yml`, which also comments on the PR why it refused, and goes on when an earlier run of the same merge made the tag and failed at the dispatch. The snippet fails the run with an error that names the reason and posts no comment.

```yaml
name: release-tag
on:
  pull_request:
    types: [closed]
    branches: [main]            # your default branch

permissions: {}

concurrency:
  group: release-tag-${{ github.event.pull_request.number }}
  cancel-in-progress: false

jobs:
  tag:
    # Only a merged release PR whose head is a branch of this repository: a fork never tags.
    if: >-
      github.event.pull_request.merged == true &&
      startsWith(github.event.pull_request.head.ref, 'release/v') &&
      github.event.pull_request.head.repo.full_name == github.repository
    runs-on: ubuntu-latest
    timeout-minutes: 10
    permissions:
      contents: write           # the tag
      actions: write            # gh workflow run
    env:
      GH_REPO: ${{ github.repository }}
      MERGE_SHA: ${{ github.event.pull_request.merge_commit_sha }}
      HEAD_REF: ${{ github.event.pull_request.head.ref }}
    steps:
      # Untrusted text (the branch name, the PR body) reaches a script only through env, never through ${{ }} in it.
      - name: Read the version and the Base commit
        id: read
        env:
          PR_BODY: ${{ github.event.pull_request.body }}
        run: |
          set -euo pipefail
          re='^release/v((0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*))$'
          [[ "$HEAD_REF" =~ $re ]] || { echo "::error::The head branch is not release/v<x.y.z>."; exit 1; }
          echo "version=${BASH_REMATCH[1]}" >> "$GITHUB_OUTPUT"
          [[ "$MERGE_SHA" =~ ^[0-9a-f]{40}$ ]] || { echo "::error::No merge commit."; exit 1; }
          body="$(printf '%s\n' "$PR_BODY" | tr -d '\r')"
          [ "$(printf '%s\n' "$body" | grep -c '^Base: ' || true)" = 1 ] || { echo "::error::Need exactly one Base: line."; exit 1; }
          line="$(printf '%s\n' "$body" | grep '^Base: ')"
          base_re='^Base: ([0-9a-f]{40})$'
          [[ "$line" =~ $base_re ]] || { echo "::error::Base: is not a 40-hex commit."; exit 1; }
          echo "base=${BASH_REMATCH[1]}" >> "$GITHUB_OUTPUT"

      - name: Check the merge commit, tag it and start the release
        env:
          GH_TOKEN: ${{ github.token }}
          VERSION: ${{ steps.read.outputs.version }}
          BASE_SHA: ${{ steps.read.outputs.base }}
        run: |
          set -euo pipefail
          # The version file at the merge commit says the version of the branch. Here it is package.json: use the same
          # path as release.version_file (for a plain text file: ... --jq .content | base64 --decode | tr -d '[:space:]').
          found="$(gh api "repos/$GH_REPO/contents/package.json?ref=$MERGE_SHA" --jq .content | base64 --decode | jq -r '.version // empty')"
          [ "$found" = "$VERSION" ] || { echo "::error::The version file does not say $VERSION."; exit 1; }
          # The first parent of the merge commit is the commit the candidate was built from.
          parent="$(gh api "repos/$GH_REPO/commits/$MERGE_SHA" --jq '.parents[0].sha')"
          [ "$parent" = "$BASE_SHA" ] || { echo "::error::main moved after the candidate was built; run sdlc release candidate again."; exit 1; }
          tag="v$VERSION"
          # A branch named like the tag would make the bare name ambiguous for anything that does not say refs/tags/.
          # Only a 404 says there is none; any other failure is a refusal, as the answer is not known.
          if out="$(gh api "repos/$GH_REPO/git/ref/heads/$tag" 2>&1)"; then
            echo "::error::A branch named $tag exists; a tag of the same name would be ambiguous."; exit 1
          fi
          case "$out" in
            *'HTTP 404'*) ;;
            *) printf '%s\n' "$out"; echo "::error::Whether a branch named $tag exists could not be checked."; exit 1 ;;
          esac
          # The tag is created at the merge commit; the call fails when the ref exists, so this job never moves one.
          gh api "repos/$GH_REPO/git/refs" -f "ref=refs/tags/$tag" -f "sha=$MERGE_SHA"
          # A tag made with the job token starts no workflow; a dispatch sent with it does. The full ref names the tag.
          gh workflow run release.yml --ref "refs/tags/$tag"
```

What the snippet enforces, and why:

- **The trigger and the guard.** A PR closes for many reasons and from forks, so the job runs only when the PR was merged, its head branch starts with `release/v`, and the head is in this repository.
- **The version.** The branch must be exactly `release/v<x.y.z>` (no leading zero in a part), and the version file at the merge commit must say the same version. The snippet reads `package.json`, which must be the same path as `release.version_file` in your config; if you use another file, change the path and the way it is read.
- **`Base:`.** The PR body must have exactly one `Base: <40-hex sha>` line, and the first parent of the merge commit must be that commit. This is what refuses a stale candidate.
- **The tag.** It is created at the merge commit through the API. The job never moves a tag: the call fails when the ref exists. What stops anyone else from moving or deleting one is the ruleset in the list below. A branch named like the tag stops the job too, since the bare name would be ambiguous, and so does a failure to find out whether one exists.
- **Untrusted fields only through `env`.** The branch name and the PR body are written by whoever opened the PR. They are read from environment variables, checked against a strict pattern, and never put into a script through `${{ }}`.
- **The start of the release.** `workflow_dispatch` must be a trigger of the workflow you start (here `release.yml`), and it must read the version from its ref (`refs/tags/v<version>`) like a pushed tag. If your registry or deploy step trusts only a push event, push the tag with a token you store as a secret instead, so that your existing `push: tags` trigger starts; that needs you, and the kit does not set it up. When the dispatch fails after the tag was made, a re-run of the job stops because the tag already exists: start the release by hand with `gh workflow run release.yml --ref refs/tags/v<version>`.

**Before you rely on it.** The tag job only starts a release; what decides who can publish are settings of your repository, which only you can make. This mirrors "Owner setup" in [CONTRIBUTING.md](../../CONTRIBUTING.md#later-releases):

1. The workflow you dispatch refuses a run whose ref is not a tag. A dispatch can be started on a branch, and a branch named `v<version>` would otherwise pass a check of the name. Put this step first in the job that publishes, before anything is read from the ref:

   ```yaml
   - name: Refuse a run that is not on a tag
     run: |
       if [ "${GITHUB_REF_TYPE}" != "tag" ]; then
         echo "::error::This run is on a ${GITHUB_REF_TYPE}, not on a tag"
         exit 1
       fi
   ```

2. The job that publishes runs in a GitHub environment whose deployment rule allows only the tags `v*` ("selected tags"), and the npm trusted publisher, or the other registry's trust entry, names that environment.
3. A ruleset blocks updating and deleting the tags that match `v*`, so a published tag cannot be moved or removed.
4. The default branch is protected and needs a review before a merge, so that merging a `release/v*` PR stays your act.

Once the release is published, `sdlc reconcile` closes every member as it does for any release target: the GitHub Release must be published, not a prerelease, and contain every merge commit of the task. In the same full run it closes the milestone `v<version>` when GitHub counts no open issue in it and at least one closed one. GitHub's counts can lag a moment behind the issues closed in the same run, so the milestone may close one run later. An agent records nothing for a release by hand.

## The `deployment-manager` role

A config with a `release` block gets a `deployment-manager` role next to the others (see [Control and safety](control-and-safety.md#roles-and-model-tiers)); a config without one has no such role and renders as before. It is a deep-tier role that cannot edit files. It runs `sdlc release plan`, explains the batch to you (members, groups, version, risk), runs `sdlc release candidate` when you want a release, and answers findings on the release PR.

It never merges the release PR, never pushes or moves a tag, and never deploys. For a target that is not a release it writes the deploy checklist and waits for your explicit confirmation, as `release-manager` does. When the release gate fails, it names the member task whose change broke it, from the gate output, and proposes a bugfix task or a revert. It does not fix it in the release branch.

## Limits

- **Releases are cut from the default branch.** A release always contains everything merged. There is no choosing of tasks, no group branch, no hotfix release from an older commit and no prerelease through the release PR (`0.4.0-rc.1` stays possible by hand).
- **Changelog compare links are not updated.** The kit keeps the link references at the bottom of a Keep a Changelog file as they are. Add the link for the new version by hand.
- **A rebase merge of a multi-commit release PR is refused.** The first-parent rule needs the merge commit to sit on the `Base:` commit. A merge commit or a squash merge does; a rebase merge of a PR with more than one commit does not, and nothing is tagged.
- **A stale candidate is refused at the tag, not at the merge.** Nothing stops you from merging a candidate that is behind, but then nothing is tagged and the version bump waits on the default branch for the next candidate, which builds on it.
- **A refused tag skips its version.** When the tag job refused a stale candidate `v<x>`, the version bump to `<x>` is already on the default branch, so the next candidate plans from `<x>` and moves to the version after it; `v<x>` is never tagged or released. If `[Unreleased]` is empty by then, the section the next candidate makes from the member titles repeats entries that are already under `## [<x>]`, so tidy the changelog by hand before you merge it.
- **The release gate is as good as your `quality` block.** Without one a candidate has no gate, and the PR says so.
- **A dispatched run must be accepted by your registry.** Whether npm trusted publishing accepts a publish from a `workflow_dispatch` run has to be seen once in your own setup; this repository's open check is in [CONTRIBUTING.md](../../CONTRIBUTING.md#later-releases).

Next: [The board](board.md)
