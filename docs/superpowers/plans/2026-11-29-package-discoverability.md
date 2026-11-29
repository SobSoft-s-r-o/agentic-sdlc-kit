# Package Discoverability Implementation Plan (#28)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task by task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** the npm search result says what the package does and which coding agents it works with.

**Architecture:** two fields of the manifest and one changelog entry. No code changes.

**Tech Stack:** npm package manifest, Keep a Changelog.

**Spec:** docs/superpowers/specs/2026-11-29-package-discoverability-design.md

## Global Constraints

- `description` is exactly: `Gated SDLC for AI coding agents (Claude Code, Codex, Gemini CLI): task tracking on GitHub Issues and Projects, owner approvals.`
- `keywords` is exactly, in this order: `sdlc`, `agents`, `claude-code`, `codex`, `gemini-cli`, `github-projects`, `hooks`, `ai-agents`, `coding-agents`, `guardrails`.
- No version bump, release, CLI help, README or behaviour change.

## Review Focus

- `package-lock.json` stays unchanged: it mirrors neither field.
- `## [Unreleased]` stays the first release heading (`tests/docs/oss.test.ts`).
- No other manifest field changes.

No test is added: it would only repeat the manifest. The check below proves the exact values.

---

### Task 1: Manifest and changelog

**Files:**
- Modify: `package.json` (`description`, `keywords`)
- Modify: `CHANGELOG.md` (under `## [Unreleased]`)

- [ ] **Step 1: Install dependencies**

Run: `npm ci`
Expected: exit 0.

- [ ] **Step 2: Write the check and see it fail**

```bash
node -e "const a=require('node:assert'),p=require('./package.json');
a.strictEqual(p.description,'Gated SDLC for AI coding agents (Claude Code, Codex, Gemini CLI): task tracking on GitHub Issues and Projects, owner approvals.');
a.deepStrictEqual(p.keywords,['sdlc','agents','claude-code','codex','gemini-cli','github-projects','hooks','ai-agents','coding-agents','guardrails'])"
```

Expected: `AssertionError` on `description`.

- [ ] **Step 3: Set the two fields in `package.json`** to the values in Global Constraints.

- [ ] **Step 4: Add the changelog entry**

```markdown
## [Unreleased]

### Changed

- The npm description names the coding agents the kit works with, and the package has three more keywords: `ai-agents`, `coding-agents`, `guardrails` (#28).
```

- [ ] **Step 5: Run the check again**

Expected: exit 0, no output.

- [ ] **Step 6: Quality gate**

Run: `npm run typecheck`, `npm test`, `npm run build`
Expected: all pass.

- [ ] **Step 7: Check the scope**

Run: `git diff --stat origin/main`
Expected: only `package.json`, `CHANGELOG.md` and files under `docs/`.

- [ ] **Step 8: Commit**

```bash
git add package.json CHANGELOG.md
git commit -m "feat: clearer npm description and more keywords (#28)"
```

## Delivery

After the task and its review: update `docs/plans/28-index.md`, push the branch, open a PR to `main` with `Related to #28`, `Scope: final` and `Targets: npm`, then run `sdlc review handoff 28 --pr <number>`. The owner merges. The release is not part of this task.
