# Merged work waits for its release: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** New installs suggest a `deploy.via: release` target for repositories that publish through a release workflow, keep `feature` and `bugfix` on, always ask about deploy targets, and tell the agent which type to pick. This repository is configured the same way.

**Architecture:**
- `config suggest` gains a second detector next to the environment scan. It reads each workflow's triggers with the `yaml` parser and its publish step with a line scan.
- The instruction template gains one conditional line driven by a new `RenderData.deployTypes` flag.
- No engine change: `src/engine/deployments.ts` already satisfies release targets from published releases.

**Tech Stack:** TypeScript (ESM), vitest, `yaml`, Handlebars-like templates in `templates/`, golden files in `tests/golden/` (rewrite with `UPDATE_GOLDEN=1`).

**Spec:** `docs/superpowers/specs/2026-11-29-awaiting-release-design.md`

## Global Constraints

- Quality gate: `npm run typecheck`, `npm test` and `npm run build` must all pass. In a fresh worktree run `npm ci` first.
- Release target names:
  - `npm`, for `npm publish`, `pnpm publish` or `yarn npm publish`;
  - `pypi`, for `twine upload` or `pypa/gh-action-pypi-publish`;
  - `crates`, for `cargo publish`;
  - `release` otherwise (for `gh release create`, `softprops/action-gh-release` or `goreleaser`).
  - `environment` equals the name.
- A workflow counts only when both hold:
  - it is triggered by `push` with `tags`, or by `release`;
  - a non-comment line publishes.
- The note for a release target must say that tasks wait on the board until a **published GitHub Release** contains their merge commit.
- The no-target note must say that every merged task then goes straight to Done.
- `owner_only` merge policy: never merge. Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Docs in plain English, short sentences (the repository's doc tests lock wording in places).

## Review Focus

1. **Triggers in flow or list form:** `on: [push, release]` without tags (release counts), `on: { push: { tags: ['v*'] } }` (counts) and `on: push` without tags (does not count). Pinned in Task 1.
2. **A publish command only in a comment** (`# npm publish`), or `npm publish --dry-run`: not a publish. Pinned in Task 1.
3. **A release target name that is already taken** by an environment target (e.g. an environment named `npm`): no duplicate name. Fall back to `npm-2`, as `deriveTargets` does. Pinned in Task 1.
4. **Two release workflows** publishing to the same registry: one target, plus a note naming both workflows. Pinned in Task 1.
5. **A workflow file that is not valid YAML:** skipped without throwing, as unreadable files are today. Pinned in Task 1.

---

### Task 1: Detect release workflows and suggest a release target

**Files:**
- Modify: `src/install/detect.ts`
- Test: `tests/install/detect.test.ts`

**Interfaces:**
- Produces:
  - `export function scanReleaseWorkflow(text: string): string | undefined`. It returns the target name (`npm`, `pypi`, `crates` or `release`), or `undefined` when the workflow is not tag- or release-triggered, does not publish, or does not parse.
  - New field `RepoProbe.releaseWorkflows: Array<{ workflow: string; name: string }>`, filled by `probeRepo` from `.github/workflows/*.y{a,}ml`.
  - `TargetSuggestion.deploy` becomes `{ via: 'actions'; workflow: string } | { via: 'release' }`.

- [ ] **Step 1: Write the failing tests.** Add `releaseWorkflows: []` to the test's base probe. Then:
  - Under `describe('scanReleaseWorkflow')`:
    - `on: { push: { tags: ['v*'] } }` with a `run: npm publish` step returns `'npm'`.
    - `on: { release: { types: [published] } }` with `uses: pypa/gh-action-pypi-publish@release/v1` returns `'pypi'`.
    - `on: [push, release]` with `run: cargo publish` returns `'crates'`.
    - Tag-triggered with `uses: softprops/action-gh-release@v2` returns `'release'`.
    - `on: push` (no tags) with `npm publish` returns `undefined`.
    - Tag-triggered with only `# npm publish` returns `undefined`.
    - Tag-triggered with only `npm publish --dry-run` returns `undefined`.
    - Tag-triggered with no publish step returns `undefined`.
    - Text `on: [` (invalid YAML) returns `undefined` without throwing.
  - Under `describe('targets')`:
    - `releaseWorkflows: [{ workflow: '.github/workflows/release.yml', name: 'npm' }]` gives the target `{ name: 'npm', environment: 'npm', deploy: { via: 'release' } }`. A note matches `/published GitHub Release/`.
    - An environment target named `npm` plus a release workflow named `npm` gives the names `['npm', 'npm-2']`.
    - Two release workflows with name `npm` give one target, and a note names both workflow paths.
  - Under `describe('task types')`: with only a release workflow, `enabled` contains `feature` and `bugfix`.
  - Update the existing no-target test: the note matches `/straight to Done/`.
  - Under `describe('round trip')`: a probe with one environment target and one release target round-trips through `loadConfigFromString`.

- [ ] **Step 2: Run them and see them fail.** Run `npx vitest run tests/install/detect.test.ts`. Expected: FAIL, because `scanReleaseWorkflow` is not exported and `releaseWorkflows` is unknown.

- [ ] **Step 3: Implement.**
  - **`scanReleaseWorkflow`:**
    - Parse with `parse` from `yaml` inside try/catch. Read the `on` key, falling back to the key `true`, in case a YAML 1.1 reader turned `on` into a boolean.
    - It is triggered when either holds:
      - `on` is a string equal to `release`, or an array containing `release`;
      - `on` is an object with a `release` key, or a `push` object with a `tags` key.
    - Publish scan: over lines whose trimmed form does not start with `#`, drop the trailing `#` comment. Skip lines containing `--dry-run`. Match in this order:
      - `/\b(npm|pnpm) publish\b|\byarn npm publish\b/` gives `npm`;
      - `/\btwine upload\b|pypa\/gh-action-pypi-publish/` gives `pypi`;
      - `/\bcargo publish\b/` gives `crates`;
      - `/\bgh release create\b|softprops\/action-gh-release|goreleaser/` gives `release`.
      - The first registry match wins over `release`, i.e. a workflow with both `npm publish` and `gh release create` gives `npm`.
  - **`probeRepo`:** read the workflow files once and build both `workflowEnvironments` and `releaseWorkflows` from the same text.
  - **`deriveTargets`:** after the environment targets, add one release target per distinct name, in the order first seen. Use the same `taken` set and the `-<n>` fallback. When several workflows share a name, add the note `release target "<name>" is published by several workflows (<a>, <b>)`.
  - **Notes:**
    - Each release target gets `target "<name>" waits for a published GitHub Release that contains the merge; publish one for every version (a tag alone does not count)`.
    - `NO_TARGETS_NOTE` becomes `no deploy or release target detected: feature/bugfix are off and every merged task goes straight to Done; add a target if merged work reaches users only after a deploy or a release`.
  - **YAML output:** the `deploy` flow-map visit already covers `{ via: release }`.

- [ ] **Step 4: Run the tests and see them pass.** Run `npx vitest run tests/install/detect.test.ts`. Expected: PASS.

- [ ] **Step 5: Commit.** `feat(install): suggest a release target for workflows that publish on a tag or release`.

### Task 2: Tell the agent which type to pick

**Files:**
- Modify: `src/render/instructions.ts` (`RenderData`, `renderData`), `templates/instructions/block.md`
- Test: `tests/render/instructions.test.ts`; goldens under `tests/golden/instructions/*`

**Interfaces:**
- Produces: `RenderData.deployTypes: boolean`, true when an enabled type has `endsOn === 'deploy'`.

- [ ] **Step 1: Write the failing tests.**
  - `renderData(full()).deployTypes` is `true`, and `renderData(minimal()).deployTypes` is `false`.
  - The rendered block of `full()` contains: ``- Work that reaches users (code, a package, an app) is a type that ends on a deploy, such as `feature` or `bugfix`: after the merge it waits as Awaiting deployment until its targets are deployed or released. Use `tooling` only for changes that never ship (CI, repository setup, dev scripts).``
  - The block of `minimal()` does not contain `Awaiting deployment`.

- [ ] **Step 2: Run them and see them fail.** Run `npx vitest run tests/render/instructions.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement.**
  - Add the field and compute it from `types`.
  - In `block.md`, add the line above under `### Starting work`, right after the "New work request" bullet, wrapped in `{{#if deployTypes}}…{{/if}}`.

- [ ] **Step 4: Rewrite the goldens.** Run `UPDATE_GOLDEN=1 npx vitest run tests/render`, then `git diff tests/golden`. The only change must be the new line in the goldens whose config enables `feature` or `bugfix`. Then run `npx vitest run tests/render`. Expected: PASS.

- [ ] **Step 5: Commit.** `feat(instructions): say which type ships and waits for a deploy or release`.

### Task 3: Install guide always asks about targets

**Files:**
- Modify: `INSTALL.md` (sections 4 and 5), `docs/guide/configuration.md`, `docs/guide/installation.md`
- Test: `tests/docs/readme.test.ts` (or the doc test that already covers INSTALL.md, whichever it is)

- [ ] **Step 1: Write the failing test.** INSTALL.md section "5. Deploy targets":
  - does not contain `Only when a type that ends on a deploy is enabled`;
  - contains `Always ask`;
  - contains `published GitHub Release`;
  - contains `config suggest`.

- [ ] **Step 2: Run it and see it fail.** Run `npx vitest run tests/docs`. Expected: FAIL.

- [ ] **Step 3: Edit the docs.**
  - **Section 5:**
    - It opens with "Always ask, even when nothing was detected: does merged work reach users only after a deploy or a release (a package, a GitHub Release, an app build)? If it does, add a target and enable `feature` and `bugfix`; without one, every merged task goes straight to Done."
    - The `release` bullet becomes: "`deploy.via: release`: a published GitHub Release whose commit contains the merge; a tag alone does not count. `config suggest` proposes one for a workflow that publishes on a tag or release."
  - **Section 4:** replace "so they are off when no target was detected" with "so `config suggest` turns them off when it found no target; question 5 decides".
  - **`configuration.md` and `installation.md`:** one sentence each with the same facts.

- [ ] **Step 4: Run the tests and see them pass.** Run `npx vitest run tests/docs`. Expected: PASS.

- [ ] **Step 5: Commit.** `docs(install): always ask about deploy and release targets`.

### Task 4: Configure this repository and record the release steps

**Files:**
- Modify:
  - `sdlc.config.yaml`;
  - managed files re-rendered by the build of this branch (`CLAUDE.md`, `.claude/skills/*`);
  - `docs/notes/dogfood.md`;
  - `CHANGELOG.md` (Unreleased);
  - `docs/plans/15-index.md`.

- [ ] **Step 1: Update `sdlc.config.yaml`.**
  - `task_types.enabled: [feature, bugfix, tooling, analysis, production-data, artifact, spike]`.
  - `targets: [{ name: npm, environment: npm, deploy: { via: release } }]`.
  - Run `npm run build && node dist/cli.js config validate`. Expected: valid.

- [ ] **Step 2: Re-render the managed files.** Run `node dist/cli.js upgrade` (the build of this branch, so the new instruction line renders). Then `git diff --stat`:
  - `CLAUDE.md` shows `feature`, `bugfix`, the target `npm` and the new line;
  - nothing outside the managed files changed.

- [ ] **Step 3: Edit `dogfood.md`.**
  - Under "Configuration choices", record the target and why.
  - Add a "Releasing" list:
    - bump the version;
    - push the tag `v<version>`;
    - publish the GitHub Release for that tag (`gh release create v<version> --verify-tag --notes-from-tag` or from the CHANGELOG);
    - run `sdlc reconcile` from the main checkout, since the reconcile workflow is off until `SDLC_TOKEN` exists.
  - Note that #8, #9, #11 and #12 were Done before this change and are covered by the 0.3.2 notes.

- [ ] **Step 4: Update `CHANGELOG.md`.** Add an Unreleased entry for the release target detection, the type line and the install question.

- [ ] **Step 5: Run the full gate.** `npm run typecheck && npm test && npm run build`. Expected: all pass.

- [ ] **Step 6: Commit.** `chore(dogfood): the npm package is a release target; tasks wait for the release`.
