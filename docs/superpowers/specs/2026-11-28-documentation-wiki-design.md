# Documentation and GitHub wiki — design

Task: #8 (type `artifact`). Date: 2026-11-28.

## Intent and why

`agentic-sdlc-kit` has accurate but dense docs: `README.md` (a CLI listing) and `INSTALL.md` (a procedure written for the installing agent). A developer who finds the kit on npm or GitHub cannot quickly learn what it is for, what installing it does to their repository, and what daily work with it looks like.

The docs must make one message unmistakable: **the kit puts agentic application development fully under control.** The agent tracks its own task on a GitHub Projects board automatically and follows a proven SDLC route (intake, brainstorming, planning, implementation, verification, review, delivery/deployment), while the decisions that matter (approving a design, merging, deploying, running production scripts) stay with the human owner.

Audience: potential users of the library, i.e. developers evaluating or adopting it.

## Goals

- A developer can tell within a minute what the kit is, why it exists and whether it fits them.
- They can install it by asking their agent, knowing what will be asked and what will change (files, hooks, board, labels, branch protection).
- They understand what happens after install: how a task is born, moves through phases, waits for `/approve`, gets a PR, is handed over, merged, reconciled and closed, and how the board mirrors it.
- Real screenshots: the install run in a terminal, the issue with its phase comments, the Projects board, a PR handed over for review.
- The same content is browsable as a GitHub wiki.

## Non-goals

- No changes to the kit's code or behaviour.
- No replacement of `INSTALL.md`: it stays the agent's procedure; the guide links to it.
- No exhaustive per-flag reference: the CLI page summarises commands and points to `sdlc <cmd> --help`.
- No docs site generator (Docusaurus, MkDocs) or automated wiki sync.

## Anti-goals

- Docs that describe behaviour the code does not have. Every statement is checked against the code and a real run.
- Marketing tone without substance; each claim is shown by a screenshot or an example.
- Leaking anything private in screenshots (tokens, emails, the owner's other repositories/boards).

## Constraints

- Language: English (`language: en` in `sdlc.config.yaml`).
- Rules of this repo: no other AI CLI may be launched, so the "install via agent" screenshots come from me (the agent) running the INSTALL.md procedure in a test repository, not from a recorded `claude` session in another terminal.
- The test repository is **private**, in the `SobSoft-s-r-o` org, and is **deleted when the task ends**, together with its org-level Projects board. Deleting needs the `delete_repo` scope; the owner runs `gh auth refresh -s delete_repo` when asked.
- Screenshots therefore must not depend on the test repo staying alive: images are committed to this repo.
- The GitHub wiki git repo does not exist until a first page is created via the web UI.

## Approaches

- **A. Wiki as the primary docs.** Fastest and easy to browse; but no PR or review, not versioned with the kit, drifts from the code — inconsistent with a kit whose point is "everything goes through review".
- **B. Docs in the repo, wiki as a copy. (Chosen by the owner.)** Pages in `docs/guide/`, images in `docs/images/`, reviewed through this task's PR; the same pages then published to the wiki with a sidebar. Cost: two copies; the wiki is re-copied on later releases, and the guide says so.
- **C. Repo docs only, wiki as a one-page signpost.** Single source, but not the wiki the owner asked for.

## Design

### Structure (repo `docs/guide/`, mirrored to the wiki)

| Page | Content |
|---|---|
| `README.md` (rewritten, short) | One-paragraph pitch ("agentic development under control"), a hero screenshot of the board, 3-line install prompt, links into the guide. Keeps requirements and badges. |
| `docs/guide/index.md` → wiki `Home` | What the kit is, the problem it solves, the core idea (task = issue + board card + state comment; phases; owner gates; hooks as referee), who it is for, page map. |
| `how-it-works.md` | Architecture in plain words with a diagram: `sdlc` CLI, `sdlc.config.yaml`, hidden state comment, Projects v2 board fields, git hooks, harness hooks (session-start / prompt / pre-tool), reconcile workflow, outbox/sync. |
| `installation.md` | Requirements; installing by asking the agent (the prompt, the 13 questions in plain words, config review, dry-run plan, init, PR); manual two-minute route; what install changes in the repo and on GitHub; owner-only steps; verify with `doctor`. Terminal screenshots throughout. |
| `task-lifecycle.md` | One task end-to-end with screenshots: `task new` → issue + card, phases per type, `stage publish --needs-approval` → paused, owner `/approve` (comment or first line of prompt), worktree and branch, quality gate, PR (`Related to #`, `Scope:`), `review handoff`, owner merges, `reconcile` → Done, `worktree finish`. Includes the phase table of all five built-in types. |
| `board.md` | The board: fields (Status, Phase, Waiting on, Type…), views, how each command moves the card, `sdlc status` output. Board screenshots. |
| `control-and-safety.md` | What the agent may and may not do: owner-only merge/deploy/production data, observe vs enforce mode and gaps, secret guard, forbidden commands, roles and model tiers, Superpowers route. |
| `configuration.md` | `sdlc.config.yaml` annotated: harnesses, mode, task types (built-in and custom), targets, quality gate, merge policy, owners/agents, MCP, stack, language. |
| `cli-reference.md` | Every command, one line each plus the common options; link to `--help`. |
| `faq.md` | Troubleshooting and limits (from INSTALL.md), upgrading, uninstalling, offline work, Codex/Gemini differences. |
| wiki `_Sidebar.md` | Page navigation. |

### Screenshots

Stored in `docs/images/`, PNG, named by page and step (e.g. `install-03-config-review.png`).

1. **Terminal (install and CLI).** In a fresh private test repo `SobSoft-s-r-o/sdlc-kit-docs-demo` (a tiny Node app so the quality gate is real), I run the INSTALL.md procedure as the installing agent: preflight, `config suggest`, the questions and answers, `init --dry-run`, `init`, `doctor`, opening the install PR. Real command output is captured to text and rendered in a terminal-styled HTML template, then screenshotted with headless Chrome. Where the agent's dialogue (questions to the owner) is shown, it is labelled as the agent conversation, using the real wording from INSTALL.md.
2. **GitHub (issue, comments, PR, board).** In the same test repo, run one real task through a full lifecycle (a small `tooling` change: intake → … → delivery), with the owner's `/approve` comments posted by the owner on request (I never post owner commands). Screenshots of the issue, phase comments, the paused/waiting state, the PR handed over, the board at several moments, and `sdlc status`, taken from the logged-in Chrome. Images are cropped to the relevant part and checked for private data.

### Decisions on the demo

> **Revised 2026-11-28 by the owner:** no separate agent account (GitHub accounts cannot be created from the command line). The demo runs under the single account `lubo08`; on the owner's explicit request the agent plays both roles in the throwaway demo repo (agent work, and the owner's approvals and merges) and cleans up afterwards. Approvals there are recorded `--unverified` in `observe`; `enforce` is switched on at the end only to capture a real block. Captions and the guide say plainly that the demo used one account and that a real setup gives the agent its own account under `agents:`. The bullets below on the agent account are superseded.

- **Separate agent account (owner's choice).** In the demo repo the agent acts under its own GitHub account, listed under `agents:` in the demo `sdlc.config.yaml`; `lubo08` is the owner. The agent's token comes from the OS keystore into `GH_TOKEN` at run time, never into a file. So the screenshots show the agent writing phase comments and PRs, and the owner posting `/approve` and merging. The owner provides the account and stores its token in the keychain.
- **`enforce` mode (owner's choice).** The demo runs in `enforce`; the owner runs `sdlc config set mode enforce` in the demo repo (owner-only). At least one real refusal is captured (for example an edit before the plan is approved, or `gh pr merge --admin`). The docs still say plainly that hooks are a referee, not a sandbox: an agent with a shell can work around them, and the hard guarantees come from branch protection and owner-only merge (see `docs/threat-model.md`).
- **Version (my call).** The docs describe `0.3.1`, the version on `main`; the demo installs it from npm. No release is part of this task. README images use absolute `raw.githubusercontent.com/.../main/` URLs so they also render on npmjs.com after the next release.
- **Codex and Gemini (my call).** They are described from the code and INSTALL.md, and the text says so; they are not run (this repo forbids launching other AI CLIs).
- **Reconcile in the demo (my call).** The card moves to Done through a local `sdlc reconcile`; no `SDLC_TOKEN` or MCP token is set in a repo that is deleted afterwards. The docs explain that in a real repo the reconcile workflow does this.
- **Owner checkpoints in the demo:** provide the agent account and token; switch mode to enforce; merge the install PR; post `/approve` on the demo task's design and plan; merge the demo task PR; grant `delete_repo` at the end. I ask for each at the moment it is needed.

### Wiki publishing

After the PR content is final: create the first wiki page in the browser, clone `agentic-sdlc-kit.wiki.git`, copy the guide pages under wiki names (`Home`, `How-it-works`, …), rewrite relative links to wiki links, reference images by their raw `main` URLs (so they work once merged), add `_Sidebar.md`, push. Wiki is published only after the owner merges the PR, because the image URLs point to `main`.

### Delivery and cleanup

- One PR `task/8-…` → `main`, `Scope: final`, reviewed by `sdlc-reviewer` and `sdlc-final-reviewer`, quality gate run, `review handoff`.
- After merge: publish the wiki, then delete the test repo and its board (owner grants `delete_repo` scope), `worktree finish 8`.

## Left to the builder

- Exact page wording, diagram form (Mermaid, rendered natively by GitHub in both repo and wiki).
- Which screenshots best illustrate each step (target roughly 12–20 images).
- The demo app's content and the demo task's subject.
- Cropping and terminal theme.
