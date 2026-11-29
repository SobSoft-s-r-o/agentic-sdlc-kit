# Package discoverability: npm description and keywords (#28)

## Goal

People who search npm for tools around AI coding agents can find this package and see in one line what it does and which tools it works with.

## Today

- `description`: "Track agentic SDLC tasks on GitHub Issues and Projects." It names no coding agent.
- `keywords`: `sdlc`, `agents`, `claude-code`, `codex`, `gemini-cli`, `github-projects`, `hooks`.

## Decision

Change two fields in `package.json`:

- `description`: "Gated SDLC for AI coding agents (Claude Code, Codex, Gemini CLI): task tracking on GitHub Issues and Projects, owner approvals."
- `keywords`: keep the seven and add `ai-agents`, `coding-agents`, `guardrails`.

Add one line under `[Unreleased]` in `CHANGELOG.md`.

## Approaches

| Approach | Trade-off | Verdict |
|---|---|---|
| Description and keywords | Small change; the description is what a search result shows | Chosen |
| Keywords only | Even smaller, but a reader of the search result still sees no tool names | Rejected |
| Also publish a release now | Reaches npm at once, but a release only for metadata needs its own task and tag | Left to the owner, outside this task |

## Non-goals

- No version bump or release. The task is a `feature` with target `npm`: after the merge it waits as Awaiting deployment until the next release ships it.
- No change to the CLI help text, the README or the behaviour of the kit.
- GitHub topics, website and social preview are repository settings, already changed; they are not part of this branch.

## Acceptance criteria

- `package.json` holds the description and the ten keywords above.
- `CHANGELOG.md` names the change under `[Unreleased]`.
- `npm run typecheck`, `npm test` and `npm run build` pass.
