# Feature groups and batched releases Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Feature groups (a `sdlc:group` parent issue with member tasks as sub-issues) and batched releases (`sdlc release plan`, `sdlc release candidate`, a tag workflow after the owner merges the release PR, and a `deployment-manager` role).

**Architecture:** GitHub stays the source of truth: sub-issue links for membership, milestones for release membership, a release PR for the owner's single confirmation. New `Tracker` methods carry every GitHub call, so the engine is tested with `FakeTracker`. Pure logic (version bump, changelog rebuild, group hold check) lives in `src/core/` modules without I/O. The commands live in `src/commands/group.ts` and `src/commands/release.ts`.

**Tech Stack:** TypeScript, Node >= 20, commander, zod, yaml, vitest. The `gh` CLI behind `GitHubTracker`.

**Spec:** `docs/superpowers/specs/2026-12-09-feature-groups-and-batched-releases-design.md`

## Global Constraints

- Node >= 20; no new runtime dependency.
- Every new tracker method is added to `Tracker` (src/tracker/types.ts), `GitHubTracker` (src/github/githubTracker.ts), `FakeTracker` (tests/support/fakeTracker.ts) and the `gh` fake (tests/support/fakeGh.ts), with tests.
- A config without `release` and without `flow` behaves as before; its rendered files and goldens do not change.
- Group commands refuse without a `flow` block: message `groups need a flow block in sdlc.config.yaml`.
- Label `sdlc:group` (constant `GROUP_LABEL` in src/tracker/types.ts).
- Ready block keys: `group` (positive integer) and `inert` (boolean); `inert` is required when `group` is set and refused without it; at most one member of a group has `inert: false`.
- Release members: tasks Awaiting deployment with at least one pending target whose `deploy.via` is `release`.
- Version bump: `feature` → minor, `bugfix` → patch, any other member type → patch; the highest wins; `--release-version` overrides and must be greater than the current version; major only by `--release-version`.
- Milestone title `v<version>`. Release branch `release/v<version>`. Release PR title `Release v<version>`; body lines `Release: v<version>`, `Base: <40-hex sha>`, `Includes #a, #b`; never `Related to`, never a `Scope:` line.
- `release` config block: `version_file` (default `package.json`; otherwise a text file holding only the version), `changelog` (default `CHANGELOG.md`). `sdlc release` without it refuses: `release needs a release block in sdlc.config.yaml`.
- Never a force-push; the release branch is updated by merging `origin/<default>` into it.
- No secret in any file; workflows use only `GITHUB_TOKEN` and npm OIDC; actions pinned to a full commit SHA.
- The state comment gets no member lists (65,536-character limit).
- Implementation starts after #42 (PR #43) merges and `main` is merged into this branch.
- Commits end with the `Co-Authored-By` trailer; the CHANGELOG `[Unreleased]` gets one entry per user-visible change.

## Review Focus

1. A merged member of an unfinished group whose stored Ready record is missing (published before this change, or before `flow`): the release plan must hold and name it, not crash or ship. Test in Task 8.
2. A release PR body or an old PR that says `Related to #n` next to `Includes`: `reconcile` must not record the release PR as a task PR. Test in Task 9 (the body builder never writes `Related to`) and Task 10 (reconcile ignores a merged release PR).
3. A changelog with no `## [Unreleased]` heading, an empty one, or CRLF line endings: the rebuild must refuse with a clear message (missing heading) or generate from titles (empty), never drop text. Test in Task 6.
4. A group with a cancelled member, or a member removed from the group after its plan was published: the group check and the "done" rule count cancelled as done, and a stale `group` key in a Ready record of a task that is no longer a sub-issue does not hold a release. Tests in Tasks 4 and 8.
5. The tag workflow on a PR from a fork whose head branch is named `release/v9.9.9`, or a merged release PR whose base moved: no tag. Test in Task 11 (workflow guard expression checked by a test that reads the YAML).

---

## Part 1: Feature groups (PR 1, `Scope: partial`)

### Task 1: Tracker methods for groups

**Files:**
- Modify: `src/tracker/types.ts`, `src/github/githubTracker.ts`, `tests/support/fakeTracker.ts`, `tests/support/fakeGh.ts`
- Test: `tests/github/githubTracker.groups.test.ts`, `tests/support/fakeTracker.groups.test.ts`

**Interfaces:**
- Produces:
  - `export const GROUP_LABEL = 'sdlc:group'`
  - `listSubIssues(group: number): Promise<number[]>`: member issue numbers, ascending.
  - `getParent(issue: number): Promise<number | undefined>`
  - `addSubIssue(group: number, issue: number): Promise<void>`: idempotent when already linked to this group; throws `Error('#<issue> already belongs to group #<other>')` when linked elsewhere.
  - `removeSubIssue(group: number, issue: number): Promise<void>`: no-op when not linked.
  - `listGroups(): Promise<IssueInfo[]>`: open and closed issues labelled `sdlc:group`.
- GitHub REST (verify paths against the GitHub sub-issues docs before coding): `GET repos/{repo}/issues/{n}/sub_issues`, `POST repos/{repo}/issues/{n}/sub_issues` with `{ sub_issue_id: <issue id> }` (the numeric id from `GET repos/{repo}/issues/{issue}`, not the number), `DELETE repos/{repo}/issues/{n}/sub_issue` with the same body, parent from the issue's `parent` endpoint or field.

- [ ] **Step 1: Write failing tests** for `FakeTracker`: add then list returns `[issue]`; add twice is one link; add to a second group throws the message above; remove then `getParent` is `undefined`. For `GitHubTracker` with the `gh` fake: `addSubIssue` reads the issue id first and posts `sub_issue_id`; `listSubIssues` pages past 100.
- [ ] **Step 2: Run** `npx vitest run tests/github/githubTracker.groups.test.ts tests/support/fakeTracker.groups.test.ts`; expect FAIL.
- [ ] **Step 3: Implement** the five methods and the constant in all four places. `failNext` covers the new names.
- [ ] **Step 4: Run** the same tests and `npm run typecheck`; expect PASS.
- [ ] **Step 5: Commit** `feat: tracker methods for feature groups (#44)`.

### Task 2: `sdlc group` commands and `task new --group`

**Files:**
- Create: `src/commands/group.ts`
- Modify: `src/cli.ts` (register), `src/commands/task.ts` (`--group` on `new`), `src/commands/board.ts` / label list (`sdlc:group` created by `board ensure` when `flow` is set)
- Test: `tests/commands/group.test.ts`, `tests/commands/task.test.ts`

**Interfaces:**
- Consumes: Task 1 methods.
- Produces:
  - `groupNew(ctx: CommandContext, input: { title: string; summary: string }): Promise<{ number: number; url: string }>`: creates the issue with label `sdlc:group`, body = summary plus a line `Feature group: members are this issue's sub-issues.`, adds it to the board.
  - `groupAdd(ctx, input: { group: number; issue: number }): Promise<void>`: the group must be an open issue labelled `sdlc:group`; the issue must be a tracked task that is not done or cancelled.
  - `groupRemove(ctx, input: { group: number; issue: number }): Promise<void>`
  - `requireGroups(cfg: Config): void`: throws the Global Constraints message without `flow`.
  - `taskNew` input gains `group?: number`; it links after the issue is created, and a failed link leaves the task created and says `run "sdlc group add <g> <n>"`.

- [ ] **Step 1: Write failing tests:** without `flow` each command throws `groups need a flow block in sdlc.config.yaml` and writes nothing; `groupNew` creates one issue with label `sdlc:group`; `groupAdd` refuses a non-group issue (`#<n> is not a feature group`), a closed group, a done task; `task new --group 7` links #new to #7; `board ensure --dry-run` lists `sdlc:group` only with `flow`.
- [ ] **Step 2: Run** `npx vitest run tests/commands/group.test.ts tests/commands/task.test.ts`; expect FAIL.
- [ ] **Step 3: Implement** the commands (`--json` on each, like `deploy record`) and the registration.
- [ ] **Step 4: Run** the tests and typecheck; expect PASS.
- [ ] **Step 5: Commit** `feat: sdlc group new, add and remove (#44)`.

### Task 3: Ready block keys `group` and `inert`

**Files:**
- Modify: `src/core/ready.ts` (schema), `src/core/types.ts` (`ReadyRecord.group?: number; inert?: boolean`), `src/commands/stage.ts` (membership check after the pure check), `src/core/summary.ts` (checked section shows them)
- Test: `tests/core/ready.test.ts`, `tests/commands/stage.test.ts`, `tests/core/summary.test.ts`

**Interfaces:**
- Consumes: `getParent`, `listSubIssues`, `getTask` (Task 1 and existing).
- Produces: `checkGroupMembership(ctx: CommandContext, issue: number, record: ReadyRecord): Promise<string[]>`: problems, empty when fine. Rules: `group` set → must be an open `sdlc:group` issue and `getParent(issue) === group`; `group` unset but `getParent(issue)` is a group → problem naming it; `inert: false` while another member's stored record (`stages.planning.ready`) has `inert: false` → problem naming that member. Problems join the existing "not valid; nothing was posted" error.

- [ ] **Step 1: Write failing tests:** pure schema: `group: 7, inert: true` accepted and stored; `group: 7` without `inert` → `inert: required when group is set`; `inert: true` without `group` → `inert: only allowed with group`; `group: 0`, `group: "7"` refused. Stage: plan naming #7 while the task is not its sub-issue → refused, nothing posted, message names `sdlc group add 7 <issue>`; sub-issue of #7 with no `group` key → refused naming #7; second `inert: false` → refused naming the first member; valid → posted and record carries both keys. Summary: checked section lists `group: #7` and `inert: yes`.
- [ ] **Step 2: Run** the three test files; expect FAIL.
- [ ] **Step 3: Implement.** The membership check runs before the preview and before posting, like the pure check.
- [ ] **Step 4: Run** tests and typecheck; expect PASS.
- [ ] **Step 5: Commit** `feat: the Ready block names the group and whether the task stays inert (#44)`.

### Task 4: Groups in status, on the board and in reconcile

**Files:**
- Create: `src/core/groups.ts`
- Modify: `src/engine/status.ts`, `src/commands/status.ts`, `src/engine/reconcile.ts`
- Test: `tests/core/groups.test.ts`, `tests/engine/status.test.ts`, `tests/engine/reconcile.groups.test.ts`

**Interfaces:**
- Produces:
  - `groupProgress(members: { issue: number; status: Status }[]): 'in_progress' | 'awaiting_deployment' | 'done'`: `done` when every member is done or cancelled (and at least one is done); `awaiting_deployment` when every member is awaiting deployment, done or cancelled; otherwise `in_progress`.
  - `StatusReport.groups?: { issue: number; title: string; progress: ...; members: TaskSummary[] }[]` (absent without `flow`).
  - Reconcile action kinds `group_closed`, `group_reopened`, `group_status`: closes a group whose progress is `done`; reopens a closed group with an open member, with a comment; syncs the board Status of the group issue to the progress.

- [ ] **Step 1: Write failing tests:** `groupProgress` table (all done; done + cancelled; one in review; all awaiting; all cancelled → `in_progress`, since nothing shipped); status text shows `Groups (1)` with `#7 <title>: awaiting deployment (2/2)`; reconcile closes a done group, reopens a closed one with an open member, and a dry run only reports.
- [ ] **Step 2: Run** the three test files; expect FAIL.
- [ ] **Step 3: Implement.** Reconcile reads groups once per run (`listGroups`, `listSubIssues`), using the cached tracker.
- [ ] **Step 4: Run** tests and typecheck; expect PASS.
- [ ] **Step 5: Commit** `feat: groups in status, on the board and closed by reconcile (#44)`.

### Task 5: Docs and rendered instructions for groups

**Files:**
- Modify: the instructions template and `sdlc-delivery`/`sdlc-task-tracking` skill templates (group rules only when `flow` is set), the plan template's Ready block section, `docs/guide/*` (groups page or section), README command list, `CHANGELOG.md` `[Unreleased]`, `flow` goldens.
- Test: `tests/render/*.test.ts` goldens.

- [ ] **Step 1:** Add the text: what a group is, `sdlc group new`, `--group`, the `group`/`inert` keys and the rule that every member but the wiring one stays inert.
- [ ] **Step 2: Run** `npm test -- -u` only for the `flow` goldens, then `npm test`; expect only `flow` goldens changed (`git diff --stat tests/golden`).
- [ ] **Step 3: Run** the gate: `npm run typecheck && npm test && npm run build`.
- [ ] **Step 4: Commit** `docs: feature groups (#44)`. PR 1 opens here (`Scope: partial`, `Targets: npm`).

## Part 2: Batched releases (PR 2, `Scope: final`)

### Task 6: `release` config, version and changelog

**Files:**
- Create: `src/core/release.ts`
- Modify: `src/config/schema.ts`, `src/core/types.ts` (`Config.release?: { versionFile: string; changelog: string }`)
- Test: `tests/core/release.test.ts`, `tests/config/schema.test.ts`

**Interfaces:**
- Produces:
  - `readVersion(file: string, text: string): string`: `package.json` → its `version`; any other file → trimmed content; must match `^\d+\.\d+\.\d+$` or throws `<file>: version "<v>" is not x.y.z`.
  - `writeVersion(file: string, text: string, version: string): string`: for JSON keeps formatting by replacing only the `"version": "<old>"` value.
  - `nextVersion(current: string, types: string[], override?: string): { version: string; reason: string }`
  - `rebuildChangelog(text: string, input: { version: string; date: string; members: { issue: number; title: string; type: string }[] }): string`: moves `## [Unreleased]` content under `## [<version>] - <date>`, puts an empty `## [Unreleased]` above; empty Unreleased → generated `### Added` (features) and `### Fixed` (others) with `- <title> (#<n>)`; an existing `## [<version>]` section is replaced; no `## [Unreleased]` → throws `<file> has no "## [Unreleased]" section`; CRLF kept as CRLF.

- [ ] **Step 1: Write failing tests:** schema accepts `release: {}` with defaults and refuses unknown keys; `nextVersion('0.5.2', ['bugfix'])` → `0.5.3`; `['feature','bugfix']` → `0.6.0`; override `0.5.1` → throws `must be greater than 0.5.2`; override `1.0.0` accepted; `readVersion` for both file kinds and a bad value; `writeVersion` changes one line of a formatted package.json; changelog cases from Review Focus 3 plus "rebuild twice gives the same text".
- [ ] **Step 2: Run** the two test files; expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** tests and typecheck; expect PASS.
- [ ] **Step 5: Commit** `feat: release config, version bump and changelog rebuild (#44)`.

### Task 7: Tracker methods for milestones and release PRs

**Files:**
- Modify: `src/tracker/types.ts`, `src/github/githubTracker.ts`, `tests/support/fakeTracker.ts`, `tests/support/fakeGh.ts`
- Test: `tests/github/githubTracker.release.test.ts`, `tests/support/fakeTracker.release.test.ts`

**Interfaces:**
- Produces:
  - `listMilestones(state: 'open' | 'all'): Promise<{ number: number; title: string; state: 'open' | 'closed' }[]>`
  - `createMilestone(title: string): Promise<number>`; `updateMilestone(number: number, patch: { title?: string; state?: 'open' | 'closed' }): Promise<void>`
  - `setMilestone(issue: number, milestone: number | null): Promise<void>`; `IssueInfo` gains `milestone?: { number: number; title: string }`
  - `listOpenPrsByHeadPrefix(prefix: string): Promise<{ number: number; url: string; head: string; body: string }[]>`
  - `createPr(input: { head: string; base: string; title: string; body: string }): Promise<{ number: number; url: string }>`; `updatePr(number: number, patch: { title?: string; body?: string; state?: 'closed' }): Promise<void>`
- REST: `repos/{repo}/milestones`, `PATCH repos/{repo}/issues/{n}` with `{ milestone }`, `repos/{repo}/pulls?state=open` (paged, filtered on `head.ref` and `head.repo.full_name === repo`).

- [ ] **Step 1: Write failing tests** for each method on the fake and with the `gh` fake (pagination for PRs, fork PRs excluded).
- [ ] **Step 2: Run**; expect FAIL.
- [ ] **Step 3: Implement** in all four places.
- [ ] **Step 4: Run** tests and typecheck; expect PASS.
- [ ] **Step 5: Commit** `feat: tracker methods for milestones and release PRs (#44)`.

### Task 8: `sdlc release plan`

**Files:**
- Create: `src/engine/releasePlan.ts`, `src/commands/release.ts`
- Modify: `src/cli.ts`
- Test: `tests/engine/releasePlan.test.ts`, `tests/commands/release.test.ts`

**Interfaces:**
- Consumes: Tasks 1, 4, 6, 7; `groupProgress`.
- Produces:
  - `planRelease(ctx: CommandContext, input: { version?: string; readFile: (path: string) => Promise<string>; write: boolean }): Promise<ReleasePlan>`
  - `ReleasePlan = { current: string; version: string; reason: string; members: { issue: number; title: string; type: string; targets: string[] }[]; groups: { issue: number; title: string; state: 'complete' | 'inert' | 'holding'; holding: number[] }[]; held: boolean; milestone?: { number: number; title: string } }`
  - Group check per spec: a group with a member among the release members is `complete` when its progress is not `in_progress`; otherwise each merged member (awaiting deployment or done) needs a stored record with `inert: true`; a missing record or `inert: false` puts the member in `holding`. A task whose record names a group it is no longer a sub-issue of is checked against its actual parent only.
  - Milestone (only when `write` and not held): find open `v<version>`; else rename the single open milestone matching `^v\d+\.\d+\.\d+$` that holds any member; else create. Assign to members and complete group issues.
  - CLI `sdlc release plan [--release-version <x.y.z>] [--json]`; exit code 1 when held; refuses without `release`.

- [ ] **Step 1: Write failing tests:** no members → `nothing awaits a release target`, exit 0, no milestone; members of script-only targets excluded; version from types; a group with one merged inert member and one in progress → `inert`, not held; merged member without record → holding, held, exit 1, no milestone written; `inert: false` merged while another member is in progress → holding; re-run with a new version renames the milestone instead of creating a second; `--json` shape.
- [ ] **Step 2: Run**; expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** tests and typecheck; expect PASS.
- [ ] **Step 5: Commit** `feat: sdlc release plan (#44)`.

### Task 9: `sdlc release candidate`

**Files:**
- Create: `src/engine/releaseCandidate.ts`
- Modify: `src/commands/release.ts`
- Test: `tests/engine/releaseCandidate.test.ts`

**Interfaces:**
- Consumes: `planRelease`, `rebuildChangelog`, `writeVersion`, `gateRun` (src/commands/gate.ts) with `range`, Task 7 PR methods, a `GitRunner` (src/install/provision.ts).
- Produces:
  - `releasePrBody(input: { version: string; base: string; members: ...; groups: ...; gate: string }): string`: the Global Constraints lines plus sections; never `Related to`, no `Scope:`.
  - `releaseCandidate(ctx: ReleaseContext, input: { version?: string }): Promise<{ pr: { number: number; url: string }; version: string; base: string; gate: 'passed' | 'failed' | 'not configured'; closedPr?: number }>`
  - Steps: plan (refuse when held, listing the holding members); `git fetch origin`; base = `origin/<default>` sha; branch `release/v<version>` from base, or checkout and `git merge --no-edit origin/<default>` when it exists remotely; rewrite version file and changelog; one commit `release: v<version>` (skipped when nothing changed); gate on `<previous tag>..HEAD` (previous tag = newest `v*` tag reachable from base, `git describe --tags --abbrev=0 --match 'v*'`), recorded as text in the body; `git push origin release/v<version>` (no force flag ever); find open PRs with prefix `release/v`: same branch → `updatePr`; other branch → `updatePr(state: closed)` with a comment naming the new PR, then `createPr`.

- [ ] **Step 1: Write failing tests** with a recorded fake git runner: held plan → throws and runs no git command; new branch path issues exactly `fetch`, `checkout -b`, `commit`, `push origin release/vX` (assert no `--force`/`-f` in any call); existing branch path merges `origin/main`; version change closes the old PR and opens a new one; body contains `Release: v0.6.0`, `Base: <sha>`, `Includes #38, #40` and does not match `/related to/i` or `/^scope:/im`; gate failure still opens the PR with `failed` and returns exit code 1.
- [ ] **Step 2: Run**; expect FAIL.
- [ ] **Step 3: Implement**, CLI `sdlc release candidate [--release-version <x.y.z>] [--json]`.
- [ ] **Step 4: Run** tests and typecheck; expect PASS.
- [ ] **Step 5: Commit** `feat: sdlc release candidate (#44)`.

### Task 10: Reconcile closes the release milestone

**Files:**
- Modify: `src/engine/reconcile.ts`
- Test: `tests/engine/reconcile.release.test.ts`

**Interfaces:**
- Produces: action kind `milestone_closed`: an open milestone titled `^v\d+\.\d+\.\d+$` whose issues are all closed is closed. A merged PR whose body has `Release: v` and no `Related to` is never recorded on a task (assert existing behaviour holds).

- [ ] **Step 1: Write failing tests:** all members done → milestone closed; one awaiting → open; dry run reports only; merged release PR changes no task.
- [ ] **Step 2: Run**; expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** tests and typecheck; expect PASS.
- [ ] **Step 5: Commit** `feat: reconcile closes a finished release milestone (#44)`.

### Task 11: Tag workflow and the release trigger

**Files:**
- Create: `.github/workflows/release-tag.yml`
- Modify: `.github/workflows/release.yml` (add `workflow_dispatch`; header comment explains it), `CONTRIBUTING.md` "Later releases"
- Test: `tests/workflows/releaseTag.test.ts` (parses the YAML with `yaml`)

**Interfaces:**
- `release-tag.yml`: `on: pull_request: types: [closed], branches: [main]`; job `if:` requires `github.event.pull_request.merged == true`, `startsWith(github.event.pull_request.head.ref, 'release/v')` and `github.event.pull_request.head.repo.full_name == github.repository`; `permissions: contents: write, actions: write`; steps (no checkout of PR code; a checkout of the merge commit to read `package.json` is allowed, no `npm` run): read version from head ref, compare with `package.json` at `github.event.pull_request.merge_commit_sha`, compare `Base:` in the PR body with the merge commit's first parent, create tag `v<version>` at the merge commit through `gh api`, then `gh workflow run release.yml --ref v<version>`. On a mismatch: comment on the PR and fail, no tag.
- `release.yml`: `on:` gains `workflow_dispatch:`; jobs unchanged.

- [ ] **Step 1: Write failing test:** the YAML has the three guard conditions in the job `if`, permissions exactly `contents: write` and `actions: write`, every `uses:` pinned to a 40-hex SHA, no `npm` or `node` command in any step, and `release.yml` has both `push.tags` and `workflow_dispatch`.
- [ ] **Step 2: Run**; expect FAIL.
- [ ] **Step 3: Implement** the workflow and the trigger; update CONTRIBUTING.
- [ ] **Step 4: Run** the test and `npm test`; expect PASS.
- [ ] **Step 5: Commit** `ci: tag a merged release PR and start the release (#44)`.

### Task 12: `deployment-manager` role, instructions and docs

**Files:**
- Create: `templates/agents/deployment-manager.md`
- Modify: `src/render/agents.ts` (`BUILTIN_ROLES`, the "eleven" comment), instructions template and `sdlc-delivery` skill (release section only with a `release` block), `docs/guide/*` (releases page with the trigger snippet for other projects), README, `CHANGELOG.md`, goldens, `tests/render/agents.test.ts` and `tests/render/instructions.test.ts` counts.
- Test: render tests and goldens.

- [ ] **Step 1:** Write the role: tier deep, `can_edit: false`; runs `sdlc release plan` and `candidate`; never merges, tags or deploys; on a failed release gate names the member task and proposes a bugfix task or revert.
- [ ] **Step 2: Run** `npm test`; update only goldens that list roles or carry a `release` block; check `git diff --stat tests/golden`.
- [ ] **Step 3: Run** the gate: `npm run typecheck && npm test && npm run build`.
- [ ] **Step 4: Commit** `feat: deployment-manager role and release docs (#44)`. PR 2 opens here (`Scope: final`, `Targets: npm`).

## Before PR 2 merges (owner)

- Verify that npm trusted publishing accepts a `workflow_dispatch` run of `release.yml` (first real release through the release PR, or a dry run the owner chooses). If not, the fallback in the spec needs the owner's token.
