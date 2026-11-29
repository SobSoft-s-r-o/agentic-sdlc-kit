# Merged work waits for its release: design

Task #15. Short design (small change).

## Intent

A merged task whose change reaches users only through a release (here: the npm package) must stay on the board as **Awaiting deployment**, with its target in Pending targets, until a published release contains it. Today it goes straight to Done on merge. This happened in the kit's own repository: #8, #9 and #11 are Done, but 0.3.2 is not released.

It must also be right from the install in a new project, so that it does not happen again.

## Root cause

1. **Install.** `config suggest` (`src/install/detect.ts`) derives targets only from workflows that name a GitHub `environment:`. It cannot see a release workflow, for example one triggered by a tag push that runs `npm publish`. With no target found, it disables `feature` and `bugfix`. INSTALL.md question 5 (deploy targets) is asked "only when a type that ends on a deploy is enabled", so after that suggestion the question is skipped. The project then has only types that end on merge.
2. **Type choice.** Nothing tells the agent which type to pick. Changes that ship were all filed as `tooling`, which ends on merge.
3. **This repository.** `targets: []`, and `feature` and `bugfix` are disabled. This is a consequence of 1.

The engine already does the rest (`src/engine/deployments.ts`). A type that ends on deploy goes to Awaiting deployment after the final merge. A target with `deploy.via: release` is satisfied by a published GitHub Release whose commit contains every merge commit, and `reconcile` then moves the task to Done. No engine change is needed.

## Decisions

- **The board shows "Awaiting deployment"**, owner's choice. No new status.
- **Approach A for this repository**, owner's choice:
  - enable `feature` and `bugfix`;
  - add the target `npm` with `deploy.via: release` and `environment: npm`;
  - `tooling` stays for work that never ships.

## Changes

1. **Detection** (`src/install/detect.ts`):
   - A workflow is recognised as a release workflow when both hold:
     - it is triggered by `push: tags` or by `release`;
     - it publishes: `npm publish`, `pnpm publish`, `yarn npm publish`, `twine upload`, `pypa/gh-action-pypi-publish`, `cargo publish`, `gh release create`, `softprops/action-gh-release` or `goreleaser`.
   - For such a workflow, suggest one target with `deploy.via: release`:
     - named after the registry (`npm`, `pypi`, `crates`), else `release`;
     - with `environment` the same name;
     - with a note saying that tasks wait on the board until a **published GitHub Release** contains their merge, so the release process must publish one.
   - `feature` and `bugfix` then stay enabled.
   - The no-target note says what it costs: every merged task goes straight to Done, with no wait for a deploy or release.
2. **INSTALL.md**:
   - Question 5 is always asked.
   - When nothing was detected, the agent asks whether merged work reaches users only after a deploy or a release (a package, a GitHub Release, an app build). If it does, the agent adds a target and enables `feature` and `bugfix`.
   - INSTALL.md states that `deploy.via: release` needs a published GitHub Release, not just a tag.
3. **Rendered instructions** (`templates/instructions/block.md`, so every harness gets it):
   - When a type that ends on deploy is enabled, one line on choosing the type.
   - Work that ships to users is `feature` or `bugfix`, and waits as Awaiting deployment until it is deployed or released.
   - `tooling` is for changes that never ship (CI, repository setup, dev scripts) and ends on merge.
   - The goldens are updated.
4. **This repository**:
   - `sdlc.config.yaml` per approach A, then `sdlc upgrade`.
   - `docs/notes/dogfood.md` release steps:
     - publish the GitHub Release for the tag;
     - run `sdlc reconcile` afterwards (the reconcile workflow is off until `SDLC_TOKEN` exists).
5. **Guide**: `docs/guide/configuration.md` and `installation.md` get a line each on release targets and on question 5 always being asked.

## Not in scope

- A separate "Awaiting release" status.
- Moving #8, #9 and #11 back from Done. They are listed in the 0.3.2 release notes.
- Turning on the reconcile workflow (needs the owner's `SDLC_TOKEN`).

## Approaches considered

- **A (chosen): built-in `feature` and `bugfix` plus a release target.** No new concepts. The type choice is guided by the instructions.
- **B: a custom type** with `tooling`'s phases that ends on deploy. Same effect under a new name; a type more to explain.
- **C: change `tooling`'s ending.** Built-in types cannot be changed by config, and it would break existing installs.

## Tests

- `tests/install/detect.test.ts`:
  - tag-push workflow with `npm publish`: target `npm` with `via: release`, and `feature` and `bugfix` enabled;
  - `release: published` workflow with a PyPI action: target `pypi`;
  - a tag workflow that does not publish: no target;
  - a workflow that publishes but is not tag-triggered: no target;
  - an environment target and a release target together.
- `tests/docs/readme.test.ts`: the INSTALL.md terms for question 5.
- Goldens for the instruction line, with and without deploy-ending types.
