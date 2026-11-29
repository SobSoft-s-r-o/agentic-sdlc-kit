# Release 0.5.0 (#26)

## Intent
Ship #24, Superpowers and graphify as required parts of the kit, to npm with a GitHub Release, so #24 can move to Done.

## Decisions
- **Version 0.5.0, a minor release.** #24 adds features and changes behaviour:
  - `init` now installs tools when a `stack` key is unset;
  - a `false` key now gives a `doctor` warning;
  - there is a fifth git hook.

  A patch version would hide that change.
- **`kit_ref` moves from v0.4.0 to v0.4.1** in the same PR, as in the 0.4.1 release, then `sdlc upgrade`.
- **The CHANGELOG** `[Unreleased]` section becomes `[0.5.0] - 2026-11-29`. Its "Upgrading from 0.4.1" notes stay, and the compare links are updated.
- **After the merge,** and only on the owner's confirmation:
  1. tag `v0.5.0` on main and push it, which starts the release workflow (npm with provenance, then the GitHub Release);
  2. check with `npm view` and `gh release view`;
  3. `sdlc deploy record`, if needed, and `reconcile`.

## Approaches
- **A, chosen:** 0.5.0, with `kit_ref` moved in the same PR.
- **B:** 0.4.2. Rejected, because the behaviour change does not fit a patch version.
- **C:** move `kit_ref` in a separate PR. Rejected as extra overhead with no benefit.
