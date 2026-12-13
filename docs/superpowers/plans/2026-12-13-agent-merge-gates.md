# Agents merge behind recorded gates Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A new `merge_policy: agent_when_green` under which `sdlc merge <issue> --pr <n>` checks every recorded gate at the PR's head commit and only then turns on GitHub auto-merge, with `sdlc task block` for escalation, hook rules that follow the policy, doctor checks, and instructions and skills that teach it.

**Architecture:** The gate logic is pure (`src/core/mergeGates.ts`) and reads the task state, the PR's files and the repository's merge settings; `src/commands/merge.ts` gathers those through three new `Tracker` methods, refuses with every problem listed before it writes anything, then enables auto-merge with GraphQL `enablePullRequestAutoMerge` (`expectedHeadOid` = the checked sha) and records the head on the PR's record. `reconcile` compares the merged head with the recorded one and records the gap `merge-head-changed`. The hook's shell rules receive the merge policy. Every rendered change sits behind `merge.agentWhenGreen`, so other configs render byte for byte as before.

**Tech Stack:** TypeScript, Node >= 20, commander, zod, yaml, vitest; the `gh` CLI behind `GitHubTracker`.

**Spec:** `docs/superpowers/specs/2026-12-13-agent-merge-gates-design.md`

## Global Constraints

- A config without `merge_policy: agent_when_green` renders exactly as before: every existing directory under `tests/golden/` stays unchanged, and `git status --porcelain tests/golden` lists only the new `agent-merge` directories.
- A config without `agent_when_green` behaves as before, with one decided exception (spec, call 4): under `owner_only` a direct `gh pr merge` is now the hook violation `agent-merge`.
- No force push and no admin merge anywhere: no code path calls `gh pr merge --admin`, `git push --force` or any bypass; auto-merge waits for the branch protection's required checks.
- Auto-merge is turned on with GraphQL `enablePullRequestAutoMerge` passing `expectedHeadOid` = the checked head sha; the immediate-merge fallback (Task 4) uses `mergePullRequest` with the same `expectedHeadOid`.
- `sdlc merge` writes nothing (no state, no comment, no auto-merge) until every gate and every repository setting passes. `FakeTracker.writes` stays 0 on every refusal.
- Observe mode does not soften `sdlc merge`: a failed gate refuses in `observe` exactly as in `enforce`.
- `sdlc merge` is never queued for `sdlc sync`; `sdlc evidence add` with `--pr` is never queued either (its head is read when it runs).
- New tracker methods (`listPrFiles`, `getMergeSettings`, `enableAutoMerge`) are added to `Tracker`, `GitHubTracker`, `runTracker` (src/engine/reconcile.ts) and `FakeTracker` (tests/support/fakeTracker.ts), with tests.
- New state comment fields are optional: `evidence[].head`, `prs[].autoMergeHead`, `prs[].autoMergeAt`. A state comment written before them parses, and a state with them parses in the same code.
- `requires_before_review` keeps accepting only `backup` and `dry_run`.
- The repository's own `sdlc.config.yaml` is not changed.
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`; never `--no-verify`.
- Quality gate after every task: `npm run typecheck`, `npm test`, `npm run build`.

## Review Focus

1. A push to the PR after `sdlc merge` that GitHub merges anyway (a writer's push keeps auto-merge on): `reconcile` must record `merge-head-changed` once, with both shas. Test in Task 7.
2. A file renamed out of a risk or security path (`infra/x.tf` to `src/x.tf`): the old path counts as touched, so the PR goes to the owner. Tests in Task 4 (`listPrFiles` lists `previous_filename`) and Task 5.
3. Branch protection that cannot be read (HTTP 403 without admin) while rulesets show no required check: `sdlc merge` refuses and names what it could not confirm, never enables auto-merge. Tests in Tasks 4 and 5.
4. Review evidence queued while GitHub is unreachable and replayed after a push: it would bind the review to a head nobody reviewed. `evidence add --pr` is refused by the queue. Test in Task 3.
5. A `touch` entry that is a plain directory (`src/core`) against `src/core/a.ts` and `src/core2/a.ts`, and a PR with more files than GitHub lists (over 3,000): inside only for the first; a cut list refuses. Tests in Tasks 4 and 5.

---

### Task 1: Config: `agent_when_green` and the `merge` block

**Files:**
- Modify: `src/config/schema.ts`
- Test: `tests/config/schema.test.ts`

**Interfaces:**
- Produces:
  - `merge_policy` enum `['owner_only', 'agent_on_request', 'agent_when_green']`; `export type MergePolicy = Config['mergePolicy']`.
  - `export interface MergeConfig { riskPaths: string[]; securityPaths: string[] }`; `Config.merge: MergeConfig | undefined` (present only when the YAML has a `merge` block; consumers use `cfg.merge?.riskPaths ?? []`).
  - Raw block `merge: { risk_paths: [glob] = [], security_paths: [glob] = [] }`, strict.

- [ ] **Step 1: Write the failing tests** in `tests/config/schema.test.ts`, `describe('merge policy agent_when_green')`:
  - `quality_gate: [npm test]` + `merge_policy: agent_when_green` + `merge: { risk_paths: ["infra/**"], security_paths: ["src/auth/**"] }` parses: `expect(cfg.mergePolicy).toBe('agent_when_green'); expect(cfg.merge).toEqual({ riskPaths: ['infra/**'], securityPaths: ['src/auth/**'] })`.
  - `agent_when_green` with no `merge` block parses and `cfg.merge` is `undefined`.
  - `agent_when_green` with no `quality_gate`: `messageOf(...)` contains `quality_gate: merge_policy agent_when_green needs a non-empty quality_gate`.
  - a `merge` block with `owner_only` (and with `agent_on_request`): message contains `merge: the merge block is only allowed with merge_policy: agent_when_green`.
  - `risk_paths: ["infra/"]`: message contains `merge.risk_paths[0]: unsupported glob "infra/"`; same check for `security_paths`.
  - unknown key `merge: { paths: [] }` is refused.
  - the existing `owner_only` defaults test still passes and `cfg.merge` is `undefined`.
- [ ] **Step 2: Run** `npx vitest run tests/config/schema.test.ts`; expect FAIL.
- [ ] **Step 3: Implement** in `src/config/schema.ts`: add the enum value, `RawMergeSchema`, the `merge` output key, and in `superRefine` hoist `checkGlobs` out of the `if (cfg.quality)` block (same body, same message) and use it for `['merge','risk_paths']` and `['merge','security_paths']`; add the two cross-field issues with the paths `['quality_gate']` and `['merge']` and the messages above.
- [ ] **Step 4: Run** `npx vitest run tests/config`; expect PASS.
- [ ] **Step 5: Commit** `git add src/config/schema.ts tests/config/schema.test.ts && git commit -m "feat: merge_policy agent_when_green and the merge block (#48)"`.

### Task 2: State model: head-bound evidence, auto-merge head, new gap rules

**Files:**
- Modify: `src/core/types.ts`, `src/core/stateMachine.ts`, `src/commands/context.ts` (`parseEvidenceKind`), `src/config/schema.ts` (`EVIDENCE_KINDS` typing), `src/render/instructions.ts` (`EVIDENCE_WORDS` typing)
- Test: `tests/core/stateMachine.test.ts`, `tests/core/stateComment.test.ts`

**Interfaces:**
- Consumes: nothing new.
- Produces (`src/core/types.ts`):
  - `export type HandoffEvidenceKind = 'backup' | 'dry_run'`; `export type HeadEvidenceKind = 'review' | 'security'`; `export type EvidenceKind = HandoffEvidenceKind | HeadEvidenceKind`.
  - `TaskTypeDef.requiresBeforeReview: HandoffEvidenceKind[]` (schema `EVIDENCE_KINDS` satisfies `Exhaustive<HandoffEvidenceKind, ...>`; `EVIDENCE_WORDS: Record<HandoffEvidenceKind, string>`).
  - `export interface EvidenceRecord { kind: EvidenceKind; ref: string; at: string; head?: string }`; `TaskState.evidence: EvidenceRecord[]`.
  - `PrRecord` gains `autoMergeHead?: string` (full sha) and `autoMergeAt?: string`.
  - `GapRule` gains `'agent-merge' | 'merge-head-changed'`.
  - `TaskEvent` `evidence_added` gains `head?: string`; new event `{ kind: 'auto_merge_enabled'; pr: number; head: string }`.
- `parseEvidenceKind` accepts `backup`, `dry_run`, `review`, `security`.

- [ ] **Step 1: Write the failing tests.** `tests/core/stateMachine.test.ts`, `describe('auto_merge_enabled')`:
  - after a `review_handoff` for PR 12, `applyEvent(s, { kind: 'auto_merge_enabled', pr: 12, head: 'a'.repeat(40) }, type, NOW)` gives `prs[0]` `{ number: 12, scope: 'final', autoMergeHead: 'a'.repeat(40), autoMergeAt: NOW }`, `status: 'in_review'`, `waitingOn: 'external'`.
  - without a PR record for 12 it throws `TransitionError` with `PR #12 is not handed over on #<issue>`.
  - in `awaiting_deployment` it throws `cannot apply "auto_merge_enabled" while awaiting deployment`; on a done task, `cannot apply "auto_merge_enabled" to a done task`.
  - `evidence_added` with `head: 'b'.repeat(40)` stores `{ kind: 'review', ref, at: NOW, head }`; without `head` the entry has no `head` key (`expect(Object.keys(entry)).toEqual(['kind','ref','at'])`).
  - `stateComment.test.ts`: a fixture comment from before (no `head`, no `autoMergeHead`) parses; `renderStateComment` then `parseStateComment` round-trips a state holding both fields.
- [ ] **Step 2: Run** `npx vitest run tests/core/stateMachine.test.ts tests/core/stateComment.test.ts`; expect FAIL.
- [ ] **Step 3: Implement** the types; `auto_merge_enabled` in `applyEvent` (add it to `BLOCKED_WHILE_AWAITING_DEPLOYMENT`; set `waitingOn = 'external'`, keep status); `evidence_added` copies `head` only when defined. Decision recorded here: after auto-merge is on, the task waits on GitHub's checks, not on the owner.
- [ ] **Step 4: Run** `npm run typecheck && npx vitest run tests/core tests/render/instructions.test.ts`; expect PASS (goldens unchanged).
- [ ] **Step 5: Commit** `feat: head-bound evidence and auto-merge head in the task state (#48)`.

### Task 3: `sdlc evidence add --kind review|security --pr <n>`

**Files:**
- Modify: `src/commands/evidence.ts`, `src/outbox/outbox.ts`
- Test: `tests/commands/evidence.test.ts` (new), `tests/outbox/outbox.test.ts`

**Interfaces:**
- Consumes: `EvidenceKind`, `HeadEvidenceKind`, `evidence_added.head` (Task 2); `ctx.tracker.getPr` (exists).
- Produces: `evidenceAdd(ctx, issue, input: { kind: EvidenceKind; ref: string; pr?: number }): Promise<TaskState>`; option `--pr <number>`; `--kind` help `backup, dry_run, review or security`.

- [ ] **Step 1: Write the failing tests** (`FakeTracker`, task in implementation, PR 12 with `issue: 7`, `body: 'Related to #7\nScope: final'`, `headSha: 'c'.repeat(40)`):
  - `--kind review --pr 12 --ref https://x/r` stores `evidence.at(-1)` `toMatchObject({ kind: 'review', ref: 'https://x/r', head: 'c'.repeat(40) })`.
  - `--kind review` without `--pr` rejects `--kind review needs --pr <number>: the evidence is bound to the PR's head commit`; same for `security`.
  - `--kind backup --pr 12` rejects `--pr is only for --kind review or security`.
  - a PR whose body does not link #7 rejects `PR #12 is not linked to #7 (add "Related to #7" to its body)`; a missing PR rejects `PR #12 was not found`. `tracker.writes` stays 0 in each refusal.
  - `outbox.test.ts`: `isQueueableArgv(['evidence','add','7','--kind','review','--pr','12','--ref','x'])` is `false` (also `--pr=12`); `isQueueableArgv(['evidence','add','7','--kind','backup','--ref','x'])` stays `true`; `review handoff 7 --pr 12` stays `true`.
- [ ] **Step 2: Run** `npx vitest run tests/commands/evidence.test.ts tests/outbox/outbox.test.ts`; expect FAIL.
- [ ] **Step 3: Implement** in `evidence.ts` (read the PR with `trackerStep('getPr', ...)`, check the link with `parsePrBody`, pass `head: pr.headSha`); in `outbox.ts` add `REFUSED_OPTIONS_BY_COMMAND: ReadonlyMap<string, readonly string[]> = new Map([['evidence add', ['--pr']]])` checked by `isQueueableArgv` in both `--x v` and `--x=v` forms.
- [ ] **Step 4: Run** the same tests; expect PASS.
- [ ] **Step 5: Commit** `feat: review and security evidence bound to the PR head (#48)`.

### Task 4: Tracker methods: PR files, merge settings, auto-merge

**Files:**
- Create: `src/github/mergeSettings.ts`
- Modify: `src/core/types.ts`, `src/tracker/types.ts`, `src/github/githubTracker.ts`, `src/engine/reconcile.ts` (`runTracker`), `tests/support/fakeTracker.ts`
- Test: `tests/github/githubTracker.merge.test.ts` (new), `tests/support/fakeTracker.merge.test.ts` (new), `tests/engine/reconcile.test.ts` (dry-run refusal of `enableAutoMerge`)

**Interfaces:**
- Produces (`src/core/types.ts`, plain data):
  ```ts
  export type MergeMethod = 'merge' | 'squash' | 'rebase';
  export interface MergeSettings {
    allowAutoMerge?: boolean;        // undefined: could not be read
    mergeMethods: MergeMethod[];     // allowed ones, in the order merge, squash, rebase
    branchProtected?: boolean;       // undefined: could not be read
    requiredChecks?: number;         // the larger count of the readable sources; undefined when none was readable
    unreadable: string[];            // e.g. 'branch protection (HTTP 403)', 'rulesets (HTTP 404)'
  }
  ```
- `src/github/mergeSettings.ts`: `readMergeSettings(run: GhRunner, repo: string, branch: string): Promise<MergeSettings>`. Calls: `gh api repos/{repo}` (`allow_auto_merge`, `allow_merge_commit`, `allow_squash_merge`, `allow_rebase_merge`; a missing boolean is unreadable), `gh api repos/{repo}/branches/{branch}` (`protected`), `gh api repos/{repo}/branches/{branch}/protection/required_status_checks` (count of distinct names in `contexts` and `checks[].context`; HTTP 404 counts 0), `gh api repos/{repo}/rules/branches/{branch}` (sum of `parameters.required_status_checks.length` over rules of type `required_status_checks`). Any other failure of a call adds to `unreadable` and leaves its field `undefined`; the function never throws for a `GhError`.
- `Tracker` (src/tracker/types.ts):
  - `listPrFiles(pr: number): Promise<string[]>`: every changed path, plus `previous_filename` of a rename, deduplicated, in GitHub's order. REST `repos/{repo}/pulls/{pr}/files` via `ghPaginated`; rejects `GitHub listed <k> of <n> files of PR #<pr>; refusing to judge the PR on a part` when the entries (renames counted once) are fewer than `changed_files` of `repos/{repo}/pulls/{pr}`.
  - `getMergeSettings(): Promise<MergeSettings>`: `readMergeSettings(this.run, repo, defaultBranch)`.
  - `enableAutoMerge(pr: number, input: { expectedHeadOid: string; mergeMethod: MergeMethod }): Promise<'enabled' | 'merged'>`: reads the PR's node id (`gh pr view <pr> --json id`), runs `enablePullRequestAutoMerge(input: { pullRequestId, expectedHeadOid, mergeMethod })` with `MERGE|SQUASH|REBASE`. When GitHub refuses because the PR can merge now (error matching `/clean status/i`), it runs `mergePullRequest(input: { pullRequestId, expectedHeadOid, mergeMethod })` and answers `'merged'`. Any other error rejects.
- `runTracker`: `listPrFiles` and `getMergeSettings` pass through; `enableAutoMerge` goes through `write(...)`.
- `FakeTracker`: `prFiles = new Map<number, string[]>()` (a PR not in the map has `[]`), `mergeSettings: MergeSettings` (default `{ allowAutoMerge: true, mergeMethods: ['merge','squash','rebase'], branchProtected: true, requiredChecks: 1, unreadable: [] }`), `autoMerges: { pr: number; expectedHeadOid: string; mergeMethod: MergeMethod }[]`, `mergeNow = new Set<number>()` (PRs that answer `'merged'`). `enableAutoMerge` counts as a write, honours `failNext`, and rejects `expected head <12> but PR #<n> is at <12>` when the PR's `headSha` differs, as GitHub would.

- [ ] **Step 1: Write the failing tests.** `githubTracker.merge.test.ts` with `fakeGh`:
  - `listPrFiles(12)`: one page `[{ filename: 'src/x.tf', previous_filename: 'infra/x.tf', status: 'renamed' }, { filename: 'a.ts' }]` and `changed_files: 2` gives `['src/x.tf', 'infra/x.tf', 'a.ts']`; `changed_files: 3001` with 3,000 entries rejects with `GitHub listed 3000 of 3001 files of PR #12`.
  - `getMergeSettings()`: repo `{ allow_auto_merge: true, allow_merge_commit: false, allow_squash_merge: true, allow_rebase_merge: true }`, branch `{ protected: true }`, protection 403, rulesets `[]` gives `{ allowAutoMerge: true, mergeMethods: ['squash','rebase'], branchProtected: true, requiredChecks: 0, unreadable: ['branch protection (HTTP 403)'] }`; protection `{ contexts: ['ci'], checks: [{ context: 'ci' }, { context: 'lint' }] }` gives `requiredChecks: 2`; protection 404 and rulesets with one check gives `requiredChecks: 1, unreadable: []`.
  - `enableAutoMerge(12, { expectedHeadOid: 'c'.repeat(40), mergeMethod: 'squash' })`: the GraphQL input (read from `gh.inputs`) has `expectedHeadOid` `'c'.repeat(40)` and `mergeMethod` `SQUASH`, answer `'enabled'`; a `clean status` error, then a `mergePullRequest` call with the same `expectedHeadOid`, answer `'merged'`; any other GraphQL error rejects.
  - `fakeTracker.merge.test.ts`: the defaults above; a moved head rejects and records nothing in `autoMerges`; `writes` grows by 1 on success.
  - `reconcile.test.ts`: `runTracker(fake, true).enableAutoMerge(...)` rejects `enableAutoMerge is not allowed in a dry run`.
- [ ] **Step 2: Run** `npx vitest run tests/github/githubTracker.merge.test.ts tests/support/fakeTracker.merge.test.ts tests/engine/reconcile.test.ts`; expect FAIL.
- [ ] **Step 3: Implement** the types, `readMergeSettings`, the three `GitHubTracker` methods, `runTracker` entries and the fake.
- [ ] **Step 4: Run** `npm run typecheck` and the tests above; expect PASS.
- [ ] **Step 5: Commit** `feat: tracker reads PR files and merge settings and enables auto-merge (#48)`.

### Task 5: The pure merge gates

**Files:**
- Create: `src/core/mergeGates.ts`
- Modify: `src/core/gate.ts` (move `gateProblem` from `src/commands/review.ts` as `taskGateProblem`), `src/commands/review.ts` (import it; behaviour and wording unchanged)
- Test: `tests/core/mergeGates.test.ts` (new); existing review handoff tests stay green

**Interfaces:**
- Consumes: `TaskState`, `GapRule`, `MergeSettings`, `MergeMethod` (Tasks 2, 4); `compileGlob`; `isAfter` (stateMachine).
- Produces:
  - `taskGateProblem(state: TaskState, head: string): string | undefined` (exact current `gateProblem` text).
  - `UNSAFE_GAP_RULES: ReadonlySet<GapRule>` = `no-verify`, `force-push`, `rm-rf`, `admin-merge`, `api-merge`, `agent-merge`, `plan-not-approved`.
  - `gapsSincePlan(state: TaskState): Gap[]`: unblocked gaps of those rules whose `at` is after `state.stages.planning?.approval?.at`; with no plan approval (a type without `planning`), every such gap on the task counts.
  - `insideTouch(file: string, touch: readonly string[]): boolean`: an entry matches by `compileGlob(entry)(file)` or as a directory (`file.startsWith(entry + '/')`).
  - `matchingFiles(files: readonly string[], globs: readonly string[]): string[]`.
  - `findHeadEvidence(state: TaskState, kind: HeadEvidenceKind, head: string): EvidenceRecord | undefined` (case-insensitive head, newest match).
  - `checkMergeGates(input: { state: TaskState; issue: number; pr: number; head: string; files: readonly string[]; riskPaths: readonly string[]; securityPaths: readonly string[] }): { missing: string[]; owner: string[] }`.
  - `mergeSettingProblems(settings: MergeSettings, branch: string): string[]`; `pickMergeMethod(settings: MergeSettings): MergeMethod | undefined` (first of merge, squash, rebase).
- Wording (12-character shas, `<files>` as `a, b and 3 more` after 8):
  - gate 1: the `taskGateProblem` text, then `: run "sdlc gate run --task <issue>" at the PR head`.
  - gate 2: `no review evidence for <sha>: a reviewer that wrote none of the code reviews the whole branch, then "sdlc evidence add <issue> --kind review --pr <pr> --ref <link>"`, plus ` (the last one is for <sha>)` when one exists for another head.
  - gate 3: `PR #<pr> touches security paths (<files>) and has no security evidence for <sha>: "sdlc evidence add <issue> --kind security --pr <pr> --ref <link>"`.
  - gate 4 (owner): `PR #<pr> touches risk paths: <files>`.
  - gate 5: `files outside the plan's touch list: <files>; escalate with "sdlc task block <issue> --question ..."`.
  - gate 6 (owner): `gaps since the plan was approved: <rule> at <at>, ...`.
  - settings: `"<branch>" is not protected`; `cannot confirm that "<branch>" is protected (<unreadable>)`; `"<branch>" has no required status check, so auto-merge would merge at once`; `cannot confirm a required status check on "<branch>" (<unreadable>), so auto-merge could merge at once`; `"Allow auto-merge" is off in the repository settings`; `cannot read "Allow auto-merge" from the repository settings`; `the repository allows no merge method`.

- [ ] **Step 1: Write the failing tests** in `tests/core/mergeGates.test.ts` (state helpers from `tests/core/stateMachine.test.ts` style; `H = 'd'.repeat(40)`):
  - all gates met (passed gate at `H`, review at `H`, no security files, files inside `READY.touch`, no gaps) gives `{ missing: [], owner: [] }`.
  - every gate failing at once gives 4 `missing` and 2 `owner` entries, in gate order (gate 1, 2, 3, 5 then 4, 6).
  - review evidence at another head: `missing[0]` ends with `(the last one is for dddd…)` of that head's 12 characters; upper-case head in the record still matches.
  - a rename listed as `['src/x.tf', 'infra/x.tf']` with `riskPaths: ['infra/**']` gives `owner: ['PR #12 touches risk paths: infra/x.tf']`.
  - `insideTouch('src/core/a.ts', ['src/core'])` true; `insideTouch('src/core2/a.ts', ['src/core'])` false; `insideTouch('src/core/a/b.ts', ['src/*.ts'])` false; `insideTouch('src/core/a/b.ts', ['src/**'])` true.
  - no Ready record: gate 5 is skipped.
  - `gapsSincePlan`: a `force-push` gap before the approval, a blocked `rm-rf` after it, a `subagent-tier` after it, and an unblocked `agent-merge` after it give only the `agent-merge` gap; with no planning stage, the earlier `force-push` counts.
  - `mergeSettingProblems({ allowAutoMerge: undefined, mergeMethods: [], branchProtected: true, requiredChecks: 0, unreadable: ['branch protection (HTTP 403)'] }, 'main')` equals the three texts for cannot-confirm checks, cannot-read auto-merge and no merge method, in that order; the default fake settings give `[]`.
  - `pickMergeMethod` on `['squash','rebase']` is `'squash'`.
- [ ] **Step 2: Run** `npx vitest run tests/core/mergeGates.test.ts`; expect FAIL.
- [ ] **Step 3: Implement** `src/core/mergeGates.ts`; move `gateProblem` into `src/core/gate.ts` with its comment.
- [ ] **Step 4: Run** `npx vitest run tests/core tests/engine/reconcile.test.ts tests/commands/taskFlow.test.ts`; expect PASS.
- [ ] **Step 5: Commit** `feat: merge gates checked at the PR head (#48)`.

### Task 6: `sdlc merge <issue> --pr <n>`

**Files:**
- Create: `src/commands/merge.ts`
- Modify: `src/cli.ts` (register; not in `QUEUEABLE_COMMANDS`)
- Test: `tests/commands/merge.test.ts` (new)

**Interfaces:**
- Consumes: Tasks 2 and 4 to 5; `loadTask`, `persist`, `trackerStep`, `parsePrBody`, `targetByName`, `applyEvent`.
- Produces:
  ```ts
  export type MergeResult = {
    issue: number; pr: number; head: string;
    outcome: 'auto_merge' | 'merged' | 'owner';
    owner?: string[];            // reasons, with outcome 'owner'
    state?: TaskState;           // the saved state, with 'auto_merge' and 'merged'
  };
  export async function agentMerge(ctx: CommandContext, issue: number, input: { pr: number }): Promise<MergeResult>;
  export function registerMergeCommand(program: Command, makeContext: ContextFactory): void;
  ```
- Order: refuse unless `cfg.mergePolicy === 'agent_when_green'` with `sdlc merge needs merge_policy: agent_when_green in sdlc.config.yaml (it is <policy>); the owner merges`. Read task and PR (`PR #<n> was not found`); collect problems: not linked (handoff wording), unrecognised `Scope:` (handoff wording), PR merged already (`PR #<n> is merged already: run "sdlc reconcile --issue <issue>"`), base not the default branch (`PR #<n> targets <base>, not <default>`), unknown targets, the `review_handoff` event applied to a copy when the task is not `in_review` (a `TransitionError` message is a problem), `checkMergeGates`, `mergeSettingProblems`, no merge method. Then:
  - any `missing` or setting problem: throw `PR #<pr> of #<issue> was not merged; nothing was written:` followed by one `  - <problem>` line each, owner reasons included. Exit 1.
  - only `owner` reasons: return `outcome: 'owner'`, write nothing. Printed: `PR #<pr> of #<issue> is the owner's merge: <reasons>. Hand it over with "sdlc review handoff <issue> --pr <pr>" and wait.` Exit 0.
  - all clear: `enableAutoMerge(pr, { expectedHeadOid: pr.headSha, mergeMethod })`, then one `persist` of handoff (when not `in_review`) plus `auto_merge_enabled`. A failed write after the enable says `auto-merge is on for PR #<pr> at <sha>, but the state of #<issue> was not saved: run "sdlc merge <issue> --pr <pr>" again (if GitHub says auto-merge is on already, run "gh pr merge --disable-auto <pr>" first)`.
  - printed: `PR #<pr> of #<issue>: auto-merge is on at <sha>; GitHub merges it once the required checks pass` or `PR #<pr> of #<issue> was merged at <sha>; run "sdlc reconcile --issue <issue>"`.

- [ ] **Step 1: Write the failing tests** (`FakeTracker`, a pulled `feature` task #7 with the `READY` plan, `agent_when_green` config with `risk_paths: ["infra/**"]`):
  - all gates met: result `outcome: 'auto_merge'`; `tracker.autoMerges` equals `[{ pr: 12, expectedHeadOid: H, mergeMethod: 'merge' }]`; saved state has `status: 'in_review'`, `waitingOn: 'external'`, `prs[0].autoMergeHead === H`.
  - already `in_review` from an earlier handoff: the handoff is not applied twice (`prs` has one entry) and the merge proceeds.
  - `mergeNow` has 12: `outcome: 'merged'`.
  - no review evidence and a file outside `touch`: rejects, the message lists both lines; `tracker.writes === 0`, `autoMerges` empty, the state comment body unchanged, no `gate-not-passed` gap.
  - the same config with `mode: observe`: identical rejection and `writes === 0`.
  - a risk-path file with every other gate met: `outcome: 'owner'`, `writes === 0`.
  - a risk-path file and a missing gate: rejects (exit 1), and the message also lists the risk line.
  - `mergeSettings.requiredChecks = 0`: rejects naming `has no required status check`; `writes === 0`.
  - `owner_only` config: rejects with the policy message before any tracker read (`tracker` read counters untouched: use `failNext('getTask')` and expect the policy message, not the getTask failure).
  - a task in Backlog: the handoff's `TransitionError` text is among the problems.
  - `failNext('writeState')` after a successful enable: rejects with `auto-merge is on for PR #12 at`.
  - CLI: `buildProgram()` knows `merge` with `--pr` and `--json`; `isQueueableCommandPath('merge')` is `false`.
- [ ] **Step 2: Run** `npx vitest run tests/commands/merge.test.ts`; expect FAIL.
- [ ] **Step 3: Implement** `src/commands/merge.ts` and the registration in `src/cli.ts` (`runCommand`, `--json` prints `MergeResult`).
- [ ] **Step 4: Run** `npx vitest run tests/commands tests/cli.test.ts`; expect PASS.
- [ ] **Step 5: Commit** `feat: sdlc merge enables auto-merge behind the recorded gates (#48)`.

### Task 7: `reconcile` records `merge-head-changed`

**Files:**
- Modify: `src/engine/reconcile.ts` (`applyMerges`, `ReconcileAction.kind` gains `'gap_recorded'`)
- Test: `tests/engine/reconcile.mergeHead.test.ts` (new)

**Interfaces:**
- Consumes: `PrRecord.autoMergeHead` (Task 2), `PrInfo.headSha` (exists: the merged PR's last head).
- Produces: before the `pr_merged` of a PR whose record has `autoMergeHead` different (case-insensitive) from `pr.headSha`, a `gap_recorded` with `{ at: pr.mergedAt ?? now, rule: 'merge-head-changed', text: 'PR #<n> merged at <sha12>, but sdlc merge checked <sha12>: code was pushed after the gates', harness: 'cli', blocked: false }` and the action `{ kind: 'gap_recorded', detail: 'PR #<n>: merge-head-changed' }`.

- [ ] **Step 1: Write the failing tests:**
  - recorded `autoMergeHead: A`, merged PR with `headSha: B`: the saved state has one gap with that rule and text, the task reaches Awaiting deployment as before, and the actions include `gap_recorded`.
  - a second reconcile adds no second gap (the merge is recorded, so the PR is skipped).
  - same head, or no `autoMergeHead` (an owner merge): no gap.
  - `dryRun: true`: the action is reported and nothing is written.
- [ ] **Step 2: Run** `npx vitest run tests/engine/reconcile.mergeHead.test.ts`; expect FAIL.
- [ ] **Step 3: Implement** in `applyMerges` through `applyOrReport`.
- [ ] **Step 4: Run** `npx vitest run tests/engine`; expect PASS.
- [ ] **Step 5: Commit** `feat: reconcile records a push after the merge gates (#48)`.

### Task 8: `sdlc task block <issue> --question "<q>"`

**Files:**
- Modify: `src/commands/task.ts`
- Test: `tests/commands/taskBlock.test.ts` (new)

**Interfaces:**
- Consumes: `commitLoaded` with `beforeWrite`, `checkpoint` event, `STATUS_LABELS`.
- Produces: `taskBlock(ctx: CommandContext, issue: number, input: { question: string }): Promise<TaskState>`; subcommand `task block <issue> --question <text> [--json]` (not queueable: a replay would post the question twice).
- Behaviour: trimmed question required (`task block needs a question for the owner`); refused for `backlog`, `ready`, `awaiting_deployment`, `done` with `#<n> is <label>: task block is for a task that is being worked on`; posts the comment, then `checkpoint { status: 'blocked', waitingOn: 'owner' }`. Comment body:
  ```
  ### Blocked: a question for the owner

  <question>

  The task waits on you. Answer here or in the agent's session.
  ```
  `writeHint`: `the question is posted; run "sdlc task checkpoint <n> --status blocked --waiting-on owner"`.

- [ ] **Step 1: Write the failing tests:** an `in_progress` task becomes `status: 'blocked'`, `waitingOn: 'owner'`, and the newest comment on the issue starts with `### Blocked: a question for the owner` and contains the question; an `in_review` task can be blocked; each of the four refused statuses rejects with its label and `writes === 0`; an empty question rejects; a `phase_started` afterwards moves it to `in_progress`; `agentMerge` on a blocked task (gates met) records the handoff and ends `in_review`.
- [ ] **Step 2: Run** `npx vitest run tests/commands/taskBlock.test.ts`; expect FAIL.
- [ ] **Step 3: Implement** `taskBlock` and its registration next to `checkpoint`.
- [ ] **Step 4: Run** `npx vitest run tests/commands`; expect PASS.
- [ ] **Step 5: Commit** `feat: sdlc task block asks the owner and waits (#48)`.

### Task 9: Hook rule `agent-merge` with the merge policy

**Files:**
- Modify: `src/hooks/shell.ts`, `src/commands/hook.ts` (`otherViolations` passes `env.cfg.mergePolicy`)
- Test: `tests/hooks/shell.test.ts`, `tests/commands/hook.test.ts`

**Interfaces:**
- Consumes: `MergePolicy` (Task 1), `GapRule 'agent-merge'` (Task 2).
- Produces: `shellViolations(command: string, mergePolicy: MergePolicy): Violation[]` (required parameter; nested `bash -c` and `eval` text get the same policy).
- Rule: `gh pr merge` (after `withoutTextValues`) without `--disable-auto` is `agent-merge` under `owner_only` (`only the owner merges a PR; hand it over with "sdlc review handoff" and wait`) and under `agent_when_green` (`merge through "sdlc merge <issue> --pr <n>", which checks the recorded gates; never gh pr merge`). Nothing new under `agent_on_request`. `admin-merge` and `api-merge` are unchanged under every policy.

- [ ] **Step 1: Write the failing tests:** existing table rows call `shellViolations(command, 'agent_on_request')` with unchanged expectations; a new table:
  - `owner_only`: `gh pr merge 12 --squash` gives `['agent-merge']`; `gh pr merge 12 --admin` gives `['admin-merge','agent-merge']`; `gh pr merge --disable-auto 12` gives `[]`; `bash -c "gh pr merge 3"` gives `['agent-merge']`; `git commit -m "gh pr merge 3"` gives `[]`.
  - `agent_when_green`: `gh pr merge 3 --auto --squash` gives `['agent-merge']`; `gh pr merge --disable-auto 3` gives `[]`; `gh api -X PUT repos/o/r/pulls/3/merge` gives `['api-merge']`; `sdlc merge 7 --pr 3` gives `[]`.
  - `agent_on_request`: `gh pr merge 3 --squash` gives `[]`.
  - `hook.test.ts`: a pre-tool `gh pr merge 3` with an `owner_only` enforce config is denied with the owner-only text; with `agent_on_request` it is allowed; observe mode records the gap `agent-merge` with `blocked: false`.
- [ ] **Step 2: Run** `npx vitest run tests/hooks/shell.test.ts tests/commands/hook.test.ts`; expect FAIL.
- [ ] **Step 3: Implement** the rule in `callViolations` (thread the policy through `violationsIn`).
- [ ] **Step 4: Run** `npx vitest run tests/hooks tests/commands/hook.test.ts tests/install/doctor.test.ts`; expect PASS (the doctor round trip on `gh pr merge 1 --admin` still denies).
- [ ] **Step 5: Commit** `feat: hooks follow the merge policy for gh pr merge (#48)`.

### Task 10: Doctor checks for `agent_when_green`

**Files:**
- Create: `src/install/doctor/merge.ts`
- Modify: `src/install/doctor.ts`
- Test: `tests/install/doctor.merge.test.ts` (new)

**Interfaces:**
- Consumes: `readMergeSettings`, `mergeSettingProblems` (Tasks 4, 5).
- Produces: `checkAgentMerge(env: DoctorEnv, cfg: Config): Promise<Check[]>` with ids `merge.protection`, `merge.requiredChecks`, `merge.autoMerge` (fail with the matching `mergeSettingProblems` text, `ok` otherwise) and `merge.quality` (warn `no quality block: sdlc gate run --task runs the whole quality_gate on every change` when `cfg.quality` is undefined). Added in `doctorChecks` after `labels`, through `viaGh` (the three GitHub ids) and `isolated` (`merge.quality`), only when `cfg.mergePolicy === 'agent_when_green'`. Changes nothing.

- [ ] **Step 1: Write the failing tests:** with `fakeGh` answering the four settings calls: protected with one check and auto-merge on gives three `ok` plus `merge.quality` warn; protection 403 with rulesets `[]` gives `merge.requiredChecks` fail containing `cannot confirm a required status check`; `allow_auto_merge: false` gives `merge.autoMerge` fail; an `owner_only` config has no `merge.*` check; `gh` not logged in gives `not checked` for the three GitHub ids.
- [ ] **Step 2: Run** `npx vitest run tests/install/doctor.merge.test.ts`; expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npx vitest run tests/install`; expect PASS.
- [ ] **Step 5: Commit** `feat: doctor reports what agent merges need from GitHub (#48)`.

### Task 11: Instructions, skills, the final reviewer's verdict line, `sdlc-execution`

**Files:**
- Create: `templates/skills/sdlc-execution/SKILL.md`, `tests/golden/instructions/agent-merge/{claude,codex,gemini,agents-md}/`, `tests/golden/agents/agent-merge/`
- Modify: `src/render/instructions.ts`, `src/render/agents.ts`, `templates/instructions/block.md`, `templates/skills/sdlc-delivery/SKILL.md`, `templates/agents/final-reviewer.md`
- Test: `tests/render/instructions.test.ts`, `tests/render/agents.test.ts`

**Interfaces:**
- Consumes: `cfg.mergePolicy`, `cfg.merge` (Task 1); commands from Tasks 3, 6, 8.
- Produces:
  - `RenderData.mergeOwnerOnly` is replaced by `merge: { policy: MergePolicy; ownerOnly: boolean; onRequest: boolean; agentWhenGreen: boolean; riskPaths: string[]; securityPaths: string[] }`; the two templates use `{{#if merge.ownerOnly}}`, `{{#if merge.onRequest}}`, `{{#if merge.agentWhenGreen}}` as standalone lines, so the `owner_only` and `agent_on_request` text is byte for byte the same.
  - The skill list is `SKILLS` plus `sdlc-execution` when `data.merge.agentWhenGreen && data.flow`.
  - `promptOf(def, flags: { verdictLine: boolean })`; role data gains `verdict_line`; `renderAgents` passes `cfg.mergePolicy === 'agent_when_green'`. `final-reviewer.md` gets, after "Give a verdict even when you have no findings.", a standalone `{{#if verdict_line}}` block: `- End your report with a line of its own: \`Verdict: ready\` when the branch can merge as it is, or \`Verdict: changes\` when anything must change first.`
- Text under `agent_when_green` (block and `sdlc-delivery` "2. Merge"): run `sdlc merge <issue> --pr <number>`, never `gh pr merge`; it writes nothing when a gate fails; push nothing after `sdlc merge`, and to change the PR first `gh pr merge --disable-auto <number>`, then gate, review and `sdlc merge` again; record `sdlc evidence add <issue> --kind review --pr <number> --ref <link>` only for `Verdict: ready` from a reviewer that wrote none of the code, and `--kind security` from `sdlc-security-reviewer` when the PR touches a security path (the configured paths listed); release PRs and PRs that `sdlc merge` hands to the owner (risk paths listed, or an unsafe gap since the plan) are the owner's: hand them over with `sdlc review handoff` and wait; block with `sdlc task block <issue> --question "<question>"` when the change needs files outside `touch`, the gate failed three times, the plan is wrong, or a gate cannot be met.
- `sdlc-execution` (front matter `name: sdlc-execution` and a description starting `Use when running one Ready task on your own`): pull one task (`sdlc task pull`), `sdlc worktree start <issue>`, build the plan inside `touch`, `sdlc gate run --task <issue>` at the head you push, open the PR (`Scope: final`, `Targets:`), dispatch `sdlc-final-reviewer` (and `sdlc-security-reviewer` for security paths), record evidence on `Verdict: ready`, `sdlc merge <issue> --pr <number>`, act on its outcome (auto-merge on: wait and `sdlc reconcile --issue <issue>`; owner: `sdlc review handoff` and stop; refused: fix or block), stop at Awaiting deployment and never deploy.

- [ ] **Step 1: Write the failing tests** in `instructions.test.ts`, `describe('agent merges')` with `const AGENT = '\nmerge_policy: agent_when_green\nmerge:\n  risk_paths: ["infra/**"]\n  security_paths: ["src/auth/**"]\n'`:
  - `renderData(full(AGENT)).merge` equals `{ policy: 'agent_when_green', ownerOnly: false, onRequest: false, agentWhenGreen: true, riskPaths: ['infra/**'], securityPaths: ['src/auth/**'] }`; the two existing `mergeOwnerOnly` assertions become `merge.ownerOnly`.
  - `blockText(full(AGENT))` contains `sdlc merge <issue> --pr <number>`, `gh pr merge --disable-auto`, `sdlc task block <issue> --question` and `infra/**`, and not `Only the owner merges`.
  - `sdlc-execution` is rendered for `full(FLOW + AGENT)` at `${SKILL_DIR[h]}/sdlc-execution/SKILL.md` for every harness, and not for `full(AGENT)` nor `full(FLOW)`.
  - the "commands the text shows exist" suite also runs over `full(FLOW + AGENT)`'s block and four skills.
  - goldens: `it.each(HARNESSES)('%s: with agent merges (golden)', h => expectGolden(\`instructions/agent-merge/${h}\`, changesFor(full(FLOW + AGENT), h)))`.
  - `agents.test.ts`: the `final-reviewer` prompt contains `Verdict: ready` with `agent_when_green` and does not with `owner_only`; `expectGolden('agents/agent-merge', renderAgents(cfgWith(AGENT_CFG), 'claude', library()))`.
- [ ] **Step 2: Run** `npx vitest run tests/render`; expect FAIL (no golden yet, missing text).
- [ ] **Step 3: Implement** the data change, templates, skill and agent flag.
- [ ] **Step 4: Write the new goldens only:** `UPDATE_GOLDEN=1 npx vitest run tests/render -t "agent merges|agent-merge"`, read what it wrote, then `git status --porcelain tests/golden` must list only `?? tests/golden/instructions/agent-merge/` and `?? tests/golden/agents/agent-merge/`. Run `npx vitest run tests/render tests/install`; expect PASS with every existing golden unchanged.
- [ ] **Step 5: Commit** `feat: instructions, skills and the verdict line for agent merges (#48)`.

### Task 12: Docs and CHANGELOG

**Files:**
- Modify: `CHANGELOG.md` (`## [Unreleased]`, `### Added`), `docs/guide/configuration.md`, `docs/guide/control-and-safety.md` (new section `## Agent merges`), `docs/guide/task-lifecycle.md`, `docs/guide/cli-reference.md`
- Test: `tests/docs/agentMerge.test.ts` (new)

**Interfaces:**
- Consumes: every name above, as the code has it.

- [ ] **Step 1: Write the failing test:** `configuration.md` contains `agent_when_green`, `merge.risk_paths`, `merge.security_paths` and `quality_gate`; `control-and-safety.md` has a heading `## Agent merges` and contains `expectedHeadOid`, `merge-head-changed`, `agent-merge`, `gh pr merge --disable-auto` and `observe`; `task-lifecycle.md` contains `sdlc task block`; `cli-reference.md` contains `sdlc merge <issue> --pr <n>`, `sdlc task block <issue> --question`, `--kind review` and `--kind security`; the CHANGELOG's `[Unreleased]` section mentions `#48`, `sdlc merge` and `agent_when_green`.
- [ ] **Step 2: Run** `npx vitest run tests/docs`; expect FAIL.
- [ ] **Step 3: Write the docs** from the code as it is: the policy and the `merge` block (only with `agent_when_green`, needs `quality_gate`); the six gates and the settings check; risk paths and unsafe gaps as the owner's merge (exit 0, nothing written); observe mode does not soften `sdlc merge`; a push after `sdlc merge` and the `merge-head-changed` gap; the hook rule per policy and the `--disable-auto` exemption; `sdlc task block`; the doctor ids; the verdict line and `sdlc-execution`; a note that `kit_ref` must point at the release that adds the policy before a config uses it. One CHANGELOG entry per user-visible change, in the style of the existing ones.
- [ ] **Step 4: Run** `npm run typecheck && npm test && npm run build`; expect all to pass.
- [ ] **Step 5: Commit** `docs: agent merges behind recorded gates (#48)`.
