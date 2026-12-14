# Turn on batched releases in the kit's own repository (#56)

## Intent
The next release of the kit should go the planned route (`sdlc release plan` → `sdlc release candidate` → owner merges the release PR → `release-tag.yml` tags and dispatches `release.yml`) instead of a hand-pushed tag.

## Owner setup (CONTRIBUTING.md, "Owner setup before the first batched release") — state on 2026-12-14
1. Environment `npm`: deployment rule "selected branches and tags" with the tag rule `v*`. Done (by the agent on the owner's request).
2. npm trusted publisher for `release.yml` now names the environment `npm`; it is the only entry (the old one without an environment was edited, not kept). Package publishing access is "Require two-factor authentication and disallow bypass 2fa tokens". Done in the browser, with the owner's security key.
3. Ruleset "Protect release tags v*": blocks update, deletion and non-fast-forward of `refs/tags/v*`; creation stays allowed so `release-tag.yml` can tag. Done.
4. Protected `main` requiring a review: **skipped by the owner's decision.** The owner is the only collaborator and opens the PRs under their own account, so a required approval could never be given except through the admin bypass. `main` keeps its protection (PR required, four CI checks, no force push, no deletion) and merging stays the owner's act.

Open check: npm must accept a `workflow_dispatch` run of `release.yml`. It can only be seen on the first batched release; the manual tag stays the fallback.

## Change
- `sdlc.config.yaml`: add `release: { setup: [npm ci] }` (version file `package.json` and changelog `CHANGELOG.md` are the defaults). `setup` runs only once a `quality` block exists (#57).
- `sdlc config validate`, then `sdlc upgrade` (with the 0.6.0 build) so the instructions and the delivery skill describe releases and the `deployment-manager` role is installed.
- `sdlc doctor` must stay green.

## Approaches
- Block now, in its own PR (chosen): the owner asked for points 1 and 2 separately.
- Fold into #57: one PR fewer, but mixes two decisions.

## Not in scope
Main review requirement; `SDLC_RELEASE_TOKEN` fallback; flow, quality, agent_when_green (#57).
