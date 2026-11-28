# Documentation and wiki Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Developer-facing guide in `docs/guide/` with real screenshots in `docs/images/`, a short README, and the same pages published to the GitHub wiki.

**Architecture:** A private demo repo `SobSoft-s-r-o/sdlc-kit-docs-demo` is installed with the kit by the agent and runs one real task end to end; terminal output is captured and rendered to PNG, GitHub pages are screenshotted from Chrome. Pages are written from the code and these runs, reviewed in this task's PR, then copied to the wiki after the merge.

**Tech Stack:** Markdown + Mermaid (rendered by GitHub), `gh`, `npx -y agentic-sdlc-kit@0.3.1`, headless Chrome for terminal renders, Claude in Chrome for GitHub screenshots.

**Spec:** `docs/superpowers/specs/2026-11-28-documentation-wiki-design.md`

> **Superseded 2026-11-28:** at the owner's request the demo used the single account `lubo08` for both roles, in `observe` mode with `--unverified` approvals, and switched to `enforce` only to capture a block. The separate agent account (`GH_CONFIG_DIR`, org invite) and the enforce-mode demo described below were not used.

## Global Constraints

- English; plain, short sentences; every claim checked against `src/` or a real run.
- Version documented and installed: `0.3.1`.
- Agent acts as the separate agent account (`GH_CONFIG_DIR=<scratchpad>/agent-gh`); owner is `lubo08`. Owner commands are never typed or posted by the agent.
- Demo runs in `enforce`; the owner switches it.
- No secrets, emails or unrelated repos/boards in images or text.
- Images: PNG, `docs/images/<page>-<nn>-<what>.png`, width ≤ 1600 px. README images use `https://raw.githubusercontent.com/SobSoft-s-r-o/agentic-sdlc-kit/main/docs/images/...`; guide pages use relative paths.
- Render tooling lives in the scratchpad, not in the repo.

## Review Focus

- A reader on the wiki follows a relative link → it must resolve to a wiki page (links rewritten at publish).
- A reader on npmjs.com views the README → images must load (absolute URLs).
- A reader uses Codex or Gemini → the text says what differs and that it comes from the code, not a run.
- A reader in Claude Code types `/approve` → FAQ explains the leading space and the worktree requirement (#12).
- A reader on observe mode expects blocks → control page states observe only warns.

Each is checked by Task 6's link/fact check.

---

### Task 1: Demo environment

- [ ] Verify the agent login: `GH_CONFIG_DIR=… gh api user -q .login` prints the agent login, not `lubo08`.
- [ ] Invite the agent to the org (`gh api -X PUT orgs/SobSoft-s-r-o/memberships/<login> -f role=member`) and accept as the agent (`PATCH user/memberships/orgs/SobSoft-s-r-o state=active`).
- [ ] As `lubo08`: `gh repo create SobSoft-s-r-o/sdlc-kit-docs-demo --private`, give the agent write access, push a tiny Node app (`src/sum.js`, `test/sum.test.js` with `node --test`, `npm test`, `npm run lint` as a no-op check) on `main`.
- [ ] Check: agent can clone and push a branch.

### Task 2: Install run (as the agent) and terminal captures

- [ ] In a clone under the scratchpad, run the INSTALL.md steps as the agent: `doctor --preflight`, `config suggest --write`, write answers (harness claude, new board, mode observe at first, types tooling+artifact, no targets, gate `npm test`, owner `lubo08`, agents `[<agent>]`, language en), `config validate`, `init --dry-run`, `init`, set project number, `npm i -D agentic-sdlc-kit@0.3.1`, `doctor`, commit on a branch, open the install PR.
- [ ] Save each command's real output to `<scratchpad>/captures/install-NN-<what>.txt` (command line + output), plus the agent's question/answer dialogue for the config step.
- [ ] Owner checkpoint: merge the install PR; run `npx --no-install sdlc config set mode enforce` + `sdlc upgrade` and push.

### Task 3: Terminal renderer

- [ ] `<scratchpad>/render/term.html` (dark terminal frame, monospace, prompt coloured) and `render.sh <capture.txt> <out.png>` using headless Chrome `--screenshot --window-size=1400,<h>`.
- [ ] Check: one render opened with Read looks right; no secrets in captures (`grep -iE 'gh[pousr]_|token|@' captures/*`).
- [ ] Render all captures into `docs/images/`.

### Task 4: Demo task lifecycle and GitHub screenshots

- [ ] As the agent: `task new --type tooling` ("Add a multiply function"), stage start/publish brainstorming `--needs-approval`. Screenshot: issue, state comment summary, board card (Paused / Waiting on owner).
- [ ] Owner checkpoint: `/approve` comment on the demo issue. Agent records it with `--comment-url`; screenshot.
- [ ] Planning → approval (owner) → implementation in `sdlc worktree start`, commit, verification, review; capture one real enforce block (e.g. an edit before plan approval attempted in a hook-enabled run, or `gh pr merge --admin`) as terminal output.
- [ ] PR with `Related to #`, `Scope: final`, `review handoff`; screenshots: PR, board in review, `sdlc status`.
- [ ] Owner checkpoint: merge. Agent runs `reconcile`, `worktree finish`; screenshots: issue closed, board Done.
- [ ] Crop/check every image for private data.

### Task 5: Write the guide

- [ ] Pages per the spec table: `docs/guide/{index,how-it-works,installation,task-lifecycle,board,control-and-safety,configuration,cli-reference,faq}.md`; rewrite `README.md` short with hero board image and links.
- [ ] Each page starts with one paragraph "what you will learn" and ends with "next" links; Mermaid for the architecture and lifecycle diagrams.
- [ ] Update `docs/plans/8-index.md`; commit per page group.

### Task 6: Verification

- [ ] Link/image check: every relative link and image path in `README.md` and `docs/guide/` exists (small node script in scratchpad); expected: 0 missing.
- [ ] Fact check: `sdlc-reviewer` compares pages with `src/` and INSTALL.md; fix every finding.
- [ ] Quality gate: `npm run typecheck`, `npm test`, `npm run build` all pass.

### Task 7: Review and handoff

- [ ] `sdlc-final-reviewer` on the branch; fix findings.
- [ ] PR to `main`, body `Related to #8`, `Scope: final`; `sdlc review handoff 8 --pr <n>`; publish creation/review results.

### Task 8: After the owner's merge

- [ ] Create the first wiki page in Chrome, clone the wiki, copy pages as `Home`, `How-it-works`, …, rewrite links, add `_Sidebar.md`, push; check in Chrome.
- [ ] Owner grants `delete_repo`; delete the demo repo and its board; remove the agent from the org; give the owner the account-deletion steps; `security`/gh cleanup of the agent login; `worktree finish 8`.
