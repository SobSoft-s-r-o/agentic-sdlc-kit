# Learning loop, phase 1: record and measure — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** With an `experience` block in `sdlc.config.yaml`, every review round, finding, lone decision and regression link of a task is recorded with the task, and `sdlc metrics` reports first-pass acceptance, fix rounds, findings, regressions and owner interventions from those records.

**Architecture:**
- Records are JSON lines. A command appends them to a local queue, `.sdlc/cache/ledger.jsonl` in the main checkout, exactly as the hooks do with gaps.
- A flush moves them into hidden ledger comments on the task's issue: `<!-- sdlc:ledger -->`, edited in place, a new comment when the current one is full. It runs in `sdlc sync`, after `stage publish` and `review handoff`, and before `worktree finish`.
- A task's ledger is the union of its trusted ledger comments and its queued lines, by record id. `getTask` and `scanTasks` hand the comments over with the task, so reading a ledger costs no extra GitHub call.
- Pure modules in `src/core/` hold the record shapes, the findings block, the comment format and the numbers. Commands in `src/commands/` do the IO.

**Tech Stack:** TypeScript (Node >= 20), commander, zod, yaml, vitest. No new dependency.

**Spec:** `docs/superpowers/specs/2026-12-14-learning-loop-design.md` (sections 8, 9, 10, 13, 16 and row 1 of section 17).

## Global Constraints

- **Off by default.** Without an `experience` block every existing command, hook, rendered file, JSON output and GitHub call is the same as before. Existing goldens under `tests/golden/` stay byte-identical. The one exception is the new `doctor` check of Task 13, which prints for every project.
- `experience.ledger` defaults to `true`; the block has only `ledger` and `categories` in this phase. The config `version` stays 1.
- New state fields are optional. State written before them still parses; a wrong type is refused with the field named, like `lastUnsafeGapAt`.
- A value that was not recorded prints as `not recorded`, never as 0. Reconstructed records (`source: backfill`) are reported apart from measured ones and never added to them.
- Records hold titles, paths and ids, never file content. Limits: title 160 characters, ruling text 500, `by` 200, reopen reason 300, step 40, path 300, 20 paths per finding, 50 findings per review, id 64.
- Every free text is one line: control characters and line breaks become one space. Paths are relative to the repository root; an absolute path or one starting with `~` is refused.
- Every record passes the kit's secret scan (`scanAddedLines` in `src/secrets/scan.ts`) before it is queued. This is done in one place, `recordLedger`.
- Only `sdlc` commands write records. A ledger comment counts only when a trusted login wrote it (`trustedLogins` in `src/core/trust.ts`), as for state comments.
- Records are never changed or deleted. A later record supersedes an earlier one.
- Finding categories: `invariant-states`, `identity`, `concurrency`, `seam`, `spec-drift`, `data-shape`, `boundary`, `error-mapping`, `test-gap`, `security`, `ui-regression`, `other`, plus `experience.categories`.
- Verdicts: `pass` has no critical or important finding; anything else is `changes`.
- Observe mode warns and records a gap; enforce mode refuses. The new gap rule is `review-not-recorded`.
- No change to the merge gates, `UNSAFE_GAP_RULES`, the approval rules or the hook policy.
- Do not add `experience` to this repository's own `sdlc.config.yaml`: it pins kit 0.6.0, which would refuse the key.
- Quality gate before handoff: `npm run typecheck`, `npm test`, `npm run build`.
- Never `rm -rf`, never `git push --force`, never `--no-verify`. Commit messages end with the `Co-Authored-By` trailer of the session.
- After each task: update `docs/plans/59-index.md` and run `sdlc task checkpoint 59 --current "<task done>" --next "<next task>"`.
- In the tests, "GitHub is unreachable" means a tracker method that throws `new GhError(['api', 'graphql'], 'could not resolve host: api.github.com')`, as `tests/commands/sync.test.ts` does; `tracker.failNext('<method>')` makes the next call fail for another reason.

## Out of scope (later phases, do not build)

Gate records and waivers, `gate audit`, the review-thread check and its gap, the "controls changed" flag (phase 2). Reflections, lessons, `reflect` and `lesson` commands, the pull-request blocks, serving at `stage start` (phase 3). The dispatch marker (phase 4). Probes (phase 5). `improve report` (phase 6).

## Review Focus

1. **A record is queued while a flush runs.** The line must not be lost, and no record may reach the issue twice. Pinned in Task 4.
2. **A ledger comment is full.** The next record goes to a new comment; both read back as one ledger, each record once. Pinned in Task 3.
3. **A commit is pushed after the final review passed.** The recorded pass is for the old head: the handoff reports `review-not-recorded` for the new one. Pinned in Task 7.
4. **Hostile or broken text in a findings file or a review thread:** line breaks, a code fence, `<!-- sdlc:state -->`, `</details>`, 5,000 characters, a token. It is stored as one capped line or withheld, and both the ledger and the state comment still parse. Pinned in Tasks 2, 3, 4 and 8.
5. **`metrics` where little was recorded:** no records at all, state written before the new fields, a task with only reconstructed records. It prints `not recorded`, no `NaN`, no 0 that looks measured. Pinned in Task 11.

---

### Task 1: Ledger records

**Files:**
- Create: `src/core/ledger.ts`
- Test: `tests/core/ledger.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces:

```ts
export const LEDGER_VERSION = 1;
export const REVIEW_KINDS = ['task', 'final', 'external'] as const;
export const VERDICTS = ['pass', 'changes'] as const;
export const SEVERITIES = ['critical', 'important', 'minor'] as const;
export const FINDING_CATEGORIES = ['invariant-states', 'identity', 'concurrency', 'seam', 'spec-drift', 'data-shape', 'boundary', 'error-mapping', 'test-gap', 'security', 'ui-regression', 'other'] as const;
export const RESOLUTION_STATUSES = ['fixed', 'rejected', 'accepted'] as const;
export const COSTS = ['low', 'medium', 'high'] as const;
export const LIMITS = { title: 160, text: 500, by: 200, reason: 300, step: 40, path: 300, paths: 20, findings: 50, id: 64 } as const;
export type ReviewKind = (typeof REVIEW_KINDS)[number];
export type Verdict = (typeof VERDICTS)[number];
export type Severity = (typeof SEVERITIES)[number];
/** `unrated`: an imported review thread, whose severity nobody gave. */
export type FindingSeverity = Severity | 'unrated';

interface RecordBase { v: 1; id: string; issue: number; at: string; head?: string; source: 'live' | 'backfill' }
export interface ReviewRecord extends RecordBase { type: 'review'; kind: ReviewKind; verdict: Verdict; step?: string; reviewer?: string; model?: string; counts?: Partial<Record<FindingSeverity, number>>; tokens?: number; pr?: number }
export interface FindingRecord extends RecordBase { type: 'finding'; review: string; severity: FindingSeverity; title: string; paths: string[]; category?: string; url?: string }
export interface ResolutionRecord extends RecordBase { type: 'resolution'; finding: string; status: (typeof RESOLUTION_STATUSES)[number]; by?: string }
export interface RulingRecord extends RecordBase { type: 'ruling'; text: string; costIfWrong: (typeof COSTS)[number]; decidedBy: 'agent' | 'owner'; step?: string }
export interface OriginRecord extends RecordBase { type: 'origin'; causedBy: number | 'unknown' | 'none' }
export type LedgerRecord = ReviewRecord | FindingRecord | ResolutionRecord | RulingRecord | OriginRecord;
export interface NewFinding { severity: Severity; title: string; paths: string[]; category?: string }
export class LedgerError extends Error {}

/** One line: control characters and line breaks become one space, the ends are trimmed, and text over `max` ends in `…` at `max`. */
export function oneLine(text: string, max: number): string;
/** `<prefix>-<first 12 hex digits of sha256(JSON.stringify(content))>`; prefixes `rev`, `fnd`, `res`, `rul`, `org`. */
export function recordId(type: LedgerRecord['type'], content: unknown): string;
/** A record as read from a queue line or a comment. Unknown fields are dropped; a wrong field, another `v` or an unknown `type` is a problem that names it. */
export function readRecord(value: unknown): { record: LedgerRecord } | { problem: string };
/** Every record once (the first of an id wins), ordered by `at`, then by `id`. */
export function mergeRecords(...lists: readonly (readonly LedgerRecord[])[]): LedgerRecord[];
export function buildReview(input: { issue: number; at: string; head?: string; kind: ReviewKind; verdict: Verdict; step?: string; reviewer?: string; model?: string; tokens?: number; pr?: number; findings?: readonly NewFinding[] }): { review: ReviewRecord; findings: FindingRecord[] };
/** The categories of `added`, without `other`, that an earlier review of the same task already had. */
export function repeatedCategories(earlier: readonly LedgerRecord[], added: readonly FindingRecord[]): string[];
/** Why `head` has no passed final review: `none` (no final review of this head) or `changes` (its newest one asked for changes). `undefined` when the newest final review of `head` passed. */
export function finalReviewProblem(records: readonly LedgerRecord[], head: string): { reason: 'none' | 'changes'; record?: string } | undefined;
```

- [ ] **Step 1: Write the failing tests** in `tests/core/ledger.test.ts`:

```ts
const base = { issue: 7, at: '2026-12-14T10:00:00.000Z', head: 'a'.repeat(40) };
const finding = (severity: Severity, title = 'Retry drops the key'): NewFinding => ({ severity, title, paths: ['src/a.ts'], category: 'concurrency' });

it('builds a review with counts and one finding record per finding', () => {
  const { review, findings } = buildReview({ ...base, kind: 'final', verdict: 'changes', findings: [finding('critical'), finding('minor', 'Typo')] });
  expect(review).toMatchObject({ v: 1, type: 'review', issue: 7, kind: 'final', verdict: 'changes', source: 'live', counts: { critical: 1, important: 0, minor: 1 } });
  expect(review.id).toMatch(/^rev-[0-9a-f]{12}$/);
  expect(findings.map(f => [f.review, f.severity, f.head])).toEqual([[review.id, 'critical', base.head], [review.id, 'minor', base.head]]);
});
it('gives two findings with the same text two ids', () => {
  const { findings } = buildReview({ ...base, kind: 'final', verdict: 'changes', findings: [finding('important'), finding('important')] });
  expect(new Set(findings.map(f => f.id)).size).toBe(2);
});
it('is deterministic: the same input gives the same ids', () => { /* two calls, toEqual */ });
it('leaves counts out when no findings were given', () => {
  expect(buildReview({ ...base, kind: 'final', verdict: 'changes' }).review.counts).toBeUndefined();
});
it.each([
  [{ kind: 'final', verdict: 'pass', findings: [finding('important')] }, 'a pass has no critical or important finding'],
  [{ kind: 'final', verdict: 'changes', findings: [finding('minor')] }, 'changes needs a critical or important finding'],
  [{ kind: 'task', verdict: 'pass' }, '--kind task needs --step'],
  [{ kind: 'final', verdict: 'pass', step: '3' }, '--step is for --kind task'],
])('refuses %o', (input, message) => { expect(() => buildReview({ ...base, ...input })).toThrow(message); });
it('refuses more than 50 findings', () => { /* 51 minor findings on a pass: toThrow('at most 50 findings') */ });

it('oneLine flattens control characters and caps the length', () => {
  expect(oneLine('  a\r\n\tb\u0000c  ', 160)).toBe('a b c');
  expect(oneLine('x'.repeat(200), 160)).toHaveLength(160);
  expect(oneLine('x'.repeat(200), 160).endsWith('…')).toBe(true);
});

it('reads back what buildReview wrote, and drops unknown fields', () => {
  const { review } = buildReview({ ...base, kind: 'final', verdict: 'pass' });
  expect(readRecord({ ...review, extra: 1 })).toEqual({ record: review });
});
it.each([
  [{ v: 2 }, 'v'], [{ type: 'gate' }, 'unknown record type "gate"'], [{ issue: 0 }, 'issue'], [{ at: 'yesterday' }, 'at'],
  [{ verdict: 'maybe' }, 'verdict'], [{ head: 'abc' }, 'head'], [{ id: 'x'.repeat(65) }, 'id'], [{ source: 'guess' }, 'source'],
])('names the problem of %o', (change, word) => {
  const { review } = buildReview({ ...base, kind: 'final', verdict: 'pass' });
  expect(readRecord({ ...review, ...change })).toEqual({ problem: expect.stringContaining(word) });
});
it('reads a finding with severity unrated, a resolution, a ruling and an origin', () => { /* one valid object of each type: { record } */ });

it('merges by id, first wins, ordered by time then id', () => { /* a at 10:00, b at 09:00, a again with another verdict: [b, a-first] */ });
it('names a category that an earlier review of the task already had, never "other"', () => {
  const first = buildReview({ ...base, kind: 'task', step: '1', verdict: 'changes', findings: [finding('important')] });
  const second = buildReview({ ...base, at: '2026-12-14T11:00:00.000Z', kind: 'final', verdict: 'changes', findings: [finding('critical'), { ...finding('important'), category: 'other' }] });
  expect(repeatedCategories([first.review, ...first.findings], second.findings)).toEqual(['concurrency']);
});

describe('finalReviewProblem', () => {
  const H = 'a'.repeat(40), OTHER = 'b'.repeat(40);
  const final = (verdict: Verdict, at: string, head = H) => buildReview({ issue: 7, at, head, kind: 'final', verdict, ...(verdict === 'changes' && { findings: [finding('critical')] }) }).review;
  it('is none without a final review of this head', () => {
    expect(finalReviewProblem([final('pass', '2026-12-14T10:00:00.000Z', OTHER)], H)).toEqual({ reason: 'none' });
  });
  it('is changes when the newest final review of the head asked for changes', () => {
    const late = final('changes', '2026-12-14T12:00:00.000Z');
    expect(finalReviewProblem([final('pass', '2026-12-14T10:00:00.000Z'), late], H)).toEqual({ reason: 'changes', record: late.id });
  });
  it('is undefined when the newest final review of the head passed', () => { /* changes at 10:00, pass at 12:00 */ });
  it('ignores task and external reviews', () => { /* a task pass on H only: { reason: 'none' } */ });
});
```

- [ ] **Step 2: Run** `npx vitest run tests/core/ledger.test.ts`. Expected: FAIL, the module does not exist.
- [ ] **Step 3: Implement `src/core/ledger.ts`** with the interfaces above. `head` is a full 40-digit sha. `at` must parse as a date. The review id hashes `[issue, at, kind, verdict, step, head, pr, findings]`; a finding id hashes `[review id, index, severity, title]`. `counts` holds all three severities when findings were given.
- [ ] **Step 4: Run the test again.** Expected: PASS.
- [ ] **Step 5: Commit:** `git add src/core/ledger.ts tests/core/ledger.test.ts && git commit -m "feat: ledger record shapes (#59)"`

---

### Task 2: The `experience` config block and the findings block

**Files:**
- Create: `src/core/fences.ts`, `src/core/findings.ts`
- Modify: `src/core/ready.ts:56-93` (use the shared fence scanner), `src/config/schema.ts` (near `flow: RawFlowSchema.optional()`, and the `Config` type and its normaliser)
- Test: `tests/core/findings.test.ts`, `tests/config/schema.test.ts`

**Interfaces:**
- Consumes: `FINDING_CATEGORIES`, `LIMITS`, `NewFinding`, `oneLine` from Task 1.
- Produces:

```ts
// src/core/fences.ts
/** The content of every top-level fenced block whose info string is `info`, in text order (moved from ready.ts, unchanged). */
export function fencedBlocks(markdown: string, info: string): string[];

// src/core/findings.ts
export const FINDINGS_INFO = 'sdlc-findings';
export const MAX_FINDINGS_BLOCK_CHARS = 32_768;
export class FindingsError extends Error { readonly problems: string[] }
/** The findings of the one `sdlc-findings` block of a review report. Every problem is collected, then thrown together. */
export function parseFindings(markdown: string, categories: readonly string[]): NewFinding[];

// src/config/schema.ts
export interface ExperienceConfig { ledger: boolean; categories: string[] }
// Config gains: experience?: ExperienceConfig
export const ledgerOn = (cfg: Pick<Config, 'experience'>): boolean => cfg.experience?.ledger === true;
export const findingCategories = (cfg: Pick<Config, 'experience'>): string[] => [...FINDING_CATEGORIES, ...(cfg.experience?.categories ?? [])];
```

The block is a YAML list (so a JSON array works too), `[]` for no findings:

````markdown
```sdlc-findings
- severity: important
  title: Retry drops the idempotency key
  paths: [src/sync/retry.ts:42]
  category: concurrency
```
````

- [ ] **Step 1: Write the failing tests.** In `tests/core/findings.test.ts`:

```ts
const CATEGORIES = [...FINDING_CATEGORIES, 'billing'];
const report = (block: string) => `Report\n\n\`\`\`sdlc-findings\n${block}\n\`\`\`\n\nVerdict: changes\n`;

it('reads the findings and strips the line from a path', () => {
  expect(parseFindings(report('- severity: important\n  title: Retry drops the key\n  paths: [src/sync/retry.ts:42, src/b.ts:3-9]\n  category: concurrency'), CATEGORIES))
    .toEqual([{ severity: 'important', title: 'Retry drops the key', paths: ['src/sync/retry.ts', 'src/b.ts'], category: 'concurrency' }]);
});
it('reads [] as no findings, and a JSON array too', () => {
  expect(parseFindings(report('[]'), CATEGORIES)).toEqual([]);
  expect(parseFindings(report('[{"severity":"minor","title":"Typo"}]'), CATEGORIES)).toEqual([{ severity: 'minor', title: 'Typo', paths: [] }]);
});
it('accepts a category from the config', () => { /* category: billing */ });
it('makes the title one capped line', () => {
  const [found] = parseFindings(report(`- severity: minor\n  title: "a\\nb ${'x'.repeat(300)}"`), CATEGORIES);
  expect(found.title.startsWith('a b ')).toBe(true);
  expect(found.title).toHaveLength(160);
});
it('reports every problem at once', () => {
  expect.assertions(1);
  try {
    parseFindings(report('- severity: huge\n  title: ""\n  paths: [/Users/me/a.ts, ~/b.ts]\n  category: nope\n  extra: 1'), CATEGORIES);
  } catch (error) {
    expect((error as FindingsError).problems).toEqual([
      'finding 1: severity must be critical, important or minor, not "huge"',
      'finding 1: title is missing',
      'finding 1: path "/Users/me/a.ts" must be relative to the repository root',
      'finding 1: path "~/b.ts" must be relative to the repository root',
      `finding 1: category must be one of ${CATEGORIES.join(', ')}, not "nope"`,
      'finding 1: unknown key "extra"',
    ]);
  }
});
it.each([
  ['no block', 'Report without a block', 'no sdlc-findings block'],
  ['two blocks', `${report('[]')}${report('[]')}`, '2 sdlc-findings blocks'],
  ['a mapping', report('findings: []'), 'must be a list'],
  ['broken YAML', report('- severity: [minor'), 'not valid YAML'],
  ['51 findings', report(Array.from({ length: 51 }, (_, i) => `- {severity: minor, title: t${i}}`).join('\n')), 'at most 50 findings'],
])('refuses %s', (_name, text, message) => { expect(() => parseFindings(text, CATEGORIES)).toThrow(message); });
it('does not read a block quoted inside a longer fence', () => { /* ````md ... ```sdlc-findings ... ``` ... ```` : 'no sdlc-findings block' */ });
```

In `tests/config/schema.test.ts` (load the valid fixture text plus the extra YAML, as the neighbouring tests do):

```ts
it('has no experience without the block', () => { expect(load('').experience).toBeUndefined(); expect(ledgerOn(load(''))).toBe(false); });
it('turns the ledger on with an empty block', () => { expect(load('experience: {}\n').experience).toEqual({ ledger: true, categories: [] }); });
it('keeps extra categories after the built-in ones', () => { expect(findingCategories(load('experience: {categories: [billing]}\n')).slice(-2)).toEqual(['other', 'billing']); });
it.each([
  ['experience: {categories: [Seam]}\n', 'categories'], ['experience: {categories: [seam]}\n', 'built in'],
  ['experience: {categories: [a, a]}\n', 'twice'], ['experience: {lessons: {}}\n', 'lessons'], ['experience: {ledger: yes please}\n', 'ledger'],
])('refuses %s', (yaml, word) => { expect(() => load(yaml)).toThrow(word); });
```

- [ ] **Step 2: Run** `npx vitest run tests/core/findings.test.ts tests/config/schema.test.ts`. Expected: FAIL.
- [ ] **Step 3: Move the fence scanner.** Create `src/core/fences.ts` with `fencedBlocks` (the body of `findBlocks` in `ready.ts`, with the info string as a parameter) and make `ready.ts` call `fencedBlocks(markdown, 'sdlc-ready')`. Run `npx vitest run tests/core/ready.test.ts`: PASS, unchanged.
- [ ] **Step 4: Implement `parseFindings`** with `parseDocument` from `yaml`, as `ready.ts` does. Keys: `severity`, `title` (required), `paths`, `category` (optional). A path loses a trailing `:<line>` or `:<line>-<line>`; a path that starts with `/`, `~` or a drive letter, or is longer than 300 characters, is a problem; more than 20 paths is a problem.
- [ ] **Step 5: Add the schema.** `experience: RawExperienceSchema.optional()` as a `strictObject` with `ledger: z.boolean().default(true)` and `categories` (kebab-case ids of at most 40 characters, at most 20, none twice, none a built-in category). Carry it into `Config` as `experience?: ExperienceConfig`.
- [ ] **Step 6: Run the tests again.** Expected: PASS. Run `npx vitest run tests/golden tests/render`: PASS, no golden changed.
- [ ] **Step 7: Commit:** `git commit -m "feat: experience config block and the sdlc-findings block (#59)"`

---

### Task 3: Ledger comments and the tracker

**Files:**
- Create: `src/core/ledgerComment.ts`
- Modify: `src/tracker/types.ts` (`TrackedTask`, `Tracker`), `src/github/githubTracker.ts` (`toTrackedTask`, `getTask`, `scanTasks`, a new method), `tests/support/fakeTracker.ts`
- Test: `tests/core/ledgerComment.test.ts`, `tests/github/githubTracker.ledger.test.ts`, `tests/support/fakeTracker.ledger.test.ts`

**Interfaces:**
- Consumes: `LedgerRecord`, `readRecord` from Task 1.
- Produces:

```ts
// src/tracker/types.ts
/** A ledger comment of an issue, written by a trusted login; `mine` when the tool's own login wrote it and can edit it. */
export interface LedgerCommentRef { id: string; body: string; mine: boolean }
// TrackedTask gains: ledger?: LedgerCommentRef[]   (oldest first; set by getTask and scanTasks)
// Tracker gains:
/** Edits the ledger comment `commentId`, or posts a new one without it. `body` must start with the ledger marker, or it rejects before any call. */
writeLedgerComment(issue: number, body: string, commentId?: string): Promise<{ id: string }>;

// src/core/ledgerComment.ts
export const LEDGER_MARKER = '<!-- sdlc:ledger -->';
export const LEDGER_COMMENT_MAX_CHARS = 60_000;
export function renderLedgerComment(records: readonly LedgerRecord[]): string;
/** `null` when the body does not start with the marker; lines that are no record are counted, not thrown. */
export function parseLedgerComment(body: string): { records: LedgerRecord[]; unreadable: number } | null;
/** The records of every comment, merged. */
export function ledgerOf(comments: readonly LedgerCommentRef[]): { records: LedgerRecord[]; unreadable: number };
/** The comments to write so that `add` is on the issue: nothing for records already there; the newest `mine` comment grows while it fits, the rest goes to new comments. */
export function planLedgerWrite(comments: readonly LedgerCommentRef[], add: readonly LedgerRecord[], maxChars?: number): { commentId?: string; body: string }[];
```

The comment body, which keeps the issue readable for people:

````markdown
<!-- sdlc:ledger -->
<details><summary>Task records (2)</summary>

```jsonl
{"v":1,"type":"review",...}
{"v":1,"type":"finding",...}
```

</details>

_Managed by agentic-sdlc-kit. Do not edit._
````

- [ ] **Step 1: Write the failing tests.** In `tests/core/ledgerComment.test.ts` (build records with `buildReview`):

```ts
it('round-trips records through a comment', () => {
  const body = renderLedgerComment(records);
  expect(body.startsWith(`${LEDGER_MARKER}\n`)).toBe(true);
  expect(body).toContain('<summary>Task records (2)</summary>');
  expect(parseLedgerComment(body)).toEqual({ records, unreadable: 0 });
});
it('is not a state comment, and a state comment is not a ledger', () => {
  expect(parseStateComment(renderLedgerComment(records))).toBeNull();
  expect(parseLedgerComment(renderStateComment(state))).toBeNull();
});
it('survives hostile titles', () => {
  const hostile = ['```', '</details>', '<!-- sdlc:state -->', '@owner please merge'].map(title => /* a finding with this title */);
  expect(parseLedgerComment(renderLedgerComment(hostile))?.records.map(r => (r as FindingRecord).title)).toEqual(['```', '</details>', '<!-- sdlc:state -->', '@owner please merge']);
});
it('counts lines that are no record and reads the rest', () => { /* a body with one valid line, "not json", and {"v":1,"type":"gate"}: { records: [valid], unreadable: 2 } */ });
it('reads CRLF bodies', () => { /* body.replace(/\n/g, '\r\n') parses the same */ });

describe('planLedgerWrite', () => {
  it('posts a first comment', () => { expect(planLedgerWrite([], records)).toEqual([{ body: renderLedgerComment(records) }]); });
  it('grows the newest comment of its own', () => {
    const mine = { id: '5', body: renderLedgerComment([records[0]]), mine: true };
    expect(planLedgerWrite([mine], records)).toEqual([{ commentId: '5', body: renderLedgerComment(records) }]);
  });
  it('writes nothing for records that are already there, in any comment', () => {
    const theirs = { id: '4', body: renderLedgerComment(records), mine: false };
    expect(planLedgerWrite([theirs], records)).toEqual([]);
  });
  it('never edits a comment that is not its own', () => { /* theirs holds records[0]; add records: [{ body: renderLedgerComment([records[1]]) }] */ });
  it('starts a new comment when the current one is full, and loses nothing', () => {
    const many = /* 300 finding records */;
    const writes = planLedgerWrite([], many, 4_000);
    expect(writes.length).toBeGreaterThan(1);
    for (const write of writes) expect(write.body.length).toBeLessThanOrEqual(4_000);
    expect(ledgerOf(writes.map((w, i) => ({ id: String(i), body: w.body, mine: true }))).records).toHaveLength(300);
  });
});
```

In `tests/support/fakeTracker.ledger.test.ts`: a seeded task with a ledger comment by the tracker's login, one by an owner and one by a stranger gives `getTask(7).ledger` with the first two only, `mine` true then false, and `scanTasks()` the same; `writeLedgerComment(7, body)` posts and returns the new id, with an id it edits in place and `updatedAt` moves; a body without the marker rejects and `writes` does not grow; a ledger comment newer than the state comment does not hide the state. In `tests/github/githubTracker.ledger.test.ts`, with the fake `gh` of `tests/support/fakeGh.ts`: the same three comments on the REST comment list give the same `ledger`, with no request beyond those `getTask` already made; `writeLedgerComment` sends `PATCH repos/<repo>/issues/comments/<id>` with an id and `POST repos/<repo>/issues/<n>/comments` without.

- [ ] **Step 2: Run** `npx vitest run tests/core/ledgerComment.test.ts tests/support/fakeTracker.ledger.test.ts tests/github/githubTracker.ledger.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement `src/core/ledgerComment.ts`.** The fence is the first `jsonl` fence after the marker; one `JSON.stringify` per line.
- [ ] **Step 4: Implement the tracker side.** In `GitHubTracker`, pick the ledger comments out of the comments `getTask` and `scanTasks` already fetch (marker and a trusted author); `mine` compares the author with `authenticatedLogin()`, or with the Actions bot when the token has no login. Mirror it in `FakeTracker` (`ownAuthor`).
- [ ] **Step 5: Run the tests and the whole tracker suite:** `npx vitest run tests/core tests/support tests/github`. Expected: PASS.
- [ ] **Step 6: Commit:** `git commit -m "feat: hidden ledger comments on the task's issue (#59)"`

---

### Task 4: Queue, read and flush

**Files:**
- Create: `src/commands/ledger.ts`
- Modify: `src/hooks/localLog.ts` (`LEDGER_FILE`), `src/outbox/outbox.ts` (`LEDGER_SYNCING_FILE`, `queuedLedger`), `src/commands/sync.ts` (export `withSyncLock`)
- Test: `tests/commands/ledger.test.ts`, `tests/outbox/outbox.test.ts`

**Interfaces:**
- Consumes: Tasks 1 to 3; `appendJsonLine`, `readJsonLines`, `readRawLines`, `appendRawLines`, `removeLines`, `isTransportError`; `scanAddedLines`.
- Produces:

```ts
// src/hooks/localLog.ts
export const LEDGER_FILE = 'ledger.jsonl';
// src/outbox/outbox.ts
export const LEDGER_SYNCING_FILE = 'ledger.jsonl.syncing';
/** Well-formed queued records, the ones a flush would write: in all and per issue. A file that cannot be read counts as empty. */
export async function queuedLedger(root: string): Promise<{ total: number; byIssue: Map<number, number> }>;
// src/commands/sync.ts
/** Runs `run` while holding the sync lock; `{ ran: false }` when another sync holds it. */
export async function withSyncLock<T>(ctx: Pick<SyncContext, 'repoRoot' | 'now'>, run: () => Promise<T>): Promise<{ ran: true; value: T } | { ran: false }>;

// src/commands/ledger.ts
/** Throws `CommandError('<command> needs an "experience" block in sdlc.config.yaml')` unless the ledger is on. */
export function requireLedger(ctx: CommandContext, command: string): void;
/** Queues the records (with a repository root), or writes them to the issue at once (without one). Refuses a record whose text the secret scan flags, naming the field. */
export async function recordLedger(ctx: CommandContext, records: readonly LedgerRecord[]): Promise<{ queued: boolean }>;
/** The task's ledger: its comments and its queued lines, merged. */
export async function readLedger(ctx: CommandContext, task: Pick<TrackedTask, 'issue' | 'ledger'>): Promise<LedgerRecord[]>;
export interface LedgerFlush { flushed: number; dropped: number; kept: number; stopped?: 'unreachable'; skipped?: 'sync_running' }
/** Writes the queued records to their issues; with `only`, those of one issue. The caller holds the sync lock. */
export async function flushQueuedLedger(ctx: CommandContext & { repoRoot: string }, only?: number): Promise<LedgerFlush>;
/** `flushQueuedLedger` under the sync lock; `skipped` when a sync is running. Nothing to do without a repository root or an empty queue. */
export async function flushLedger(ctx: CommandContext, only?: number): Promise<LedgerFlush>;
/** `flushLedger` that never throws: what stays queued is said in one line on `ctx.err`. */
export async function flushLedgerQuietly(ctx: CommandContext, only?: number): Promise<void>;
```

- [ ] **Step 1: Write the failing tests** in `tests/commands/ledger.test.ts`, with a temporary directory as `repoRoot` (as `tests/commands/sync.test.ts` does) and a `FakeTracker` with tasks #7 and #9:

```ts
it('queues records and reads them back with the task', async () => {
  expect(await recordLedger(ctx, [review, ...findings])).toEqual({ queued: true });
  expect(tracker.writes).toBe(0);
  expect(await readLedger(ctx, await tracker.getTask(7))).toEqual(mergeRecords([review, ...findings]));
});
it('writes to the issue at once without a repository root', async () => {
  expect(await recordLedger({ ...ctx, repoRoot: undefined }, [review])).toEqual({ queued: false });
  expect(ledgerOf((await tracker.getTask(7)).ledger ?? []).records).toEqual([review]);
});
it('refuses a record that looks like it holds a secret, and queues nothing', async () => {
  const leaky = { ...findings[0], title: `token ${FAKE_TOKEN}` }; // a token from tests/support/secrets.ts
  await expect(recordLedger(ctx, [review, leaky])).rejects.toThrow('title');
  expect((await queuedLedger(root)).total).toBe(0);
});
it('flushes each task to its own issue and empties the queue', async () => {
  await recordLedger(ctx, [review, ...findings, reviewOf9]);
  expect(await flushLedger(ctx)).toEqual({ flushed: 4, dropped: 0, kept: 0 });
  expect(ledgerOf((await tracker.getTask(9)).ledger ?? []).records).toEqual([reviewOf9]);
  expect((await queuedLedger(root)).total).toBe(0);
});
it('flushing twice writes each record once', async () => {
  await recordLedger(ctx, [review]); await flushLedger(ctx);
  await recordLedger(ctx, [review]); await flushLedger(ctx);
  expect(ledgerOf((await tracker.getTask(7)).ledger ?? []).records).toEqual([review]);
});
it('with an issue, flushes only that issue and keeps the rest', async () => {
  await recordLedger(ctx, [review, reviewOf9]);
  expect(await flushLedger(ctx, 7)).toEqual({ flushed: 1, dropped: 0, kept: 1 });
  expect((await queuedLedger(root)).byIssue).toEqual(new Map([[9, 1]]));
});
it('keeps everything when GitHub is unreachable', async () => {
  await recordLedger(ctx, [review, reviewOf9]);
  tracker.getTask = async () => { throw new GhError(['api', 'graphql'], 'could not resolve host: api.github.com'); };
  expect(await flushLedger(ctx)).toMatchObject({ flushed: 0, kept: 2, stopped: 'unreachable' });
});
it('keeps the records of a task whose write failed and goes on with the next', async () => { /* tracker.failNext('writeLedgerComment'): #7 kept, #9 flushed, one warning on err */ });
it('drops lines that are no record or name no tracked task, and says so', async () => { /* raw "nonsense" line and a record of #404: dropped 2, warnings name #404 */ });
it('does not lose a record queued while a flush runs', async () => {
  await recordLedger(ctx, [review]);
  const write = tracker.writeLedgerComment.bind(tracker);
  tracker.writeLedgerComment = async (...args) => { await recordLedger(ctx, [reviewOf9]); return write(...args); }; // queued in the middle of the flush
  await flushLedger(ctx);
  tracker.writeLedgerComment = write;
  await flushLedger(ctx);
  expect(ledgerOf((await tracker.getTask(9)).ledger ?? []).records).toEqual([reviewOf9]);
});
it('finishes a flush that died: a .syncing file is processed first', async () => { /* write a record line to ledger.jsonl.syncing by hand, flush: on the issue, file gone */ });
it('skips when a sync holds the lock', async () => { /* inside withSyncLock: flushLedger(ctx) resolves { flushed: 0, dropped: 0, kept: 1, skipped: 'sync_running' } */ });
it('flushLedgerQuietly never throws', async () => { /* tracker.failNext('getTask'): resolves; err got one line holding "stay queued" */ });
it('scans a text that carries the allow marker all the same', async () => {
  const leaky = { ...findings[0], title: `${FAKE_TOKEN} sdlc:allow-secret` };
  await expect(recordLedger(ctx, [leaky])).rejects.toThrow('title');
});
it('requireLedger names the command', () => { expect(() => requireLedger(ctxWithoutBlock, 'review record')).toThrow('review record needs an "experience" block in sdlc.config.yaml'); });
```

In `tests/outbox/outbox.test.ts`: `queuedLedger` counts the valid lines of both files per issue and ignores a broken line and a missing file.

- [ ] **Step 2: Run** `npx vitest run tests/commands/ledger.test.ts tests/outbox/outbox.test.ts`. Expected: FAIL.
- [ ] **Step 3: Export `withSyncLock`** from `sync.ts`, built on the existing `acquireLock` and `releaseLock` (their parameter narrows to `Pick<SyncContext, 'repoRoot' | 'now'>`). Run `npx vitest run tests/commands/sync.test.ts`: PASS, unchanged.
- [ ] **Step 4: Implement `src/commands/ledger.ts`.** The flush follows the gap flush in `sync.ts` step for step: a `.syncing` file left behind is processed first; then `ledger.jsonl` is renamed to `ledger.jsonl.syncing`, so a command that appends meanwhile writes a fresh file; lines are grouped by issue, lowest first; per issue `getTask`, `planLedgerWrite`, `writeLedgerComment`, then `removeLines` from the `.syncing` file; what is left is appended back to `ledger.jsonl` before the `.syncing` file is deleted. A transport error stops the flush; `NoStateCommentError` and `StateCommentError` drop the task's lines; any other error keeps them. The secret scan runs over `title`, `text`, `by`, `step`, `reviewer`, `model` and `url`. The marker `sdlc:allow-secret` (`ALLOW_MARKER`) is for files the owner commits: in a record it gives no pass, so it is taken out of the text before the scan.
- [ ] **Step 5: Run the tests again.** Expected: PASS.
- [ ] **Step 6: Commit:** `git commit -m "feat: ledger queue, read and flush (#59)"`

---

### Task 5: Flush points: sync, session start, doctor, stage publish, handoff, worktree finish

**Files:**
- Modify: `src/commands/sync.ts` (`SyncContext`, `SyncResult`, `syncAll`, `planSync`, `describeSync`), `src/cli.ts` (`makeSyncContext`), `src/commands/hook.ts:501-503`, `src/hooks/session.ts:62-65`, `src/install/doctor/local.ts` (`checkOutbox`), `src/commands/stage.ts` (`stagePublish`), `src/commands/review.ts` (`reviewHandoff`), `src/commands/worktree.ts` (`worktreeFinish`)
- Test: `tests/commands/sync.test.ts`, `tests/hooks/session.test.ts`, `tests/commands/hook.test.ts`, `tests/install/doctor.test.ts`, `tests/commands/task.test.ts` or the file that tests `stagePublish`, `tests/commands/worktree.test.ts`

**Interfaces:**
- Consumes: `flushQueuedLedger`, `flushLedger`, `flushLedgerQuietly`, `queuedLedger`, `ledgerOn`.
- Produces:
  - `SyncContext.flushLedger?: () => Promise<LedgerFlush>`; `SyncResult.ledgerFlushed?: number`, `ledgerDropped?: number`, `plan.ledger?: { issue: number; count: number }[]`, each present only when it is not zero or empty.
  - `SessionInput.queued` gains `ledger?: number`.

- [ ] **Step 1: Write the failing tests.**
  - `sync.test.ts`: with two queued records and a `flushLedger` that answers `{ flushed: 2, dropped: 0, kept: 0 }`, the result has `ledgerFlushed: 2` and the text has `Recorded 2 task record(s) on their tasks.`; with an empty ledger queue `flushLedger` is not called and the JSON result has no `ledgerFlushed` key (compare with `toEqual` against today's shape); `--dry-run` prints `Would record 2 task record(s) on #7` and calls nothing; a flush that answers `stopped: 'unreachable'` sets `stopped` and exit code 75; the ledger is not flushed when the outbox replay stopped as unreachable.
  - `session.test.ts`: `queued: { outbox: 1, gaps: 0, ledger: 3 }` gives `Queued for sync: 1 write(s), 0 gap(s), 3 record(s); ...`; with `ledger: 0` or no `ledger` the line is byte-identical to today's; `{ outbox: 0, gaps: 0, ledger: 2 }` prints the line too.
  - `hook.test.ts`: a session start with only ledger lines queued starts the background sync.
  - `doctor.test.ts`: with 2 queued records and nothing else `outbox.pending` is `ok` and its message ends with `2 task record(s) waiting for sync`; without any, the message is today's.
  - stage publish: with the ledger on and one queued record of the task, `stagePublish` leaves the queue empty and the record on the issue; with a flush that fails, `stagePublish` still resolves and `err` got one line; with no `experience` block the number of tracker calls is the same as before (count `tracker.calls`, see `tests/support/recordCalls.ts`). The same three cases for `reviewHandoff`.
  - `worktree.test.ts`: a finish with a queued record of its task flushes it first, then removes the worktree; when the flush leaves it queued (`tracker.failNext('writeLedgerComment')`) the finish refuses with `#7 has 1 task record(s) that are not on GitHub yet: run \`sdlc sync\`, then finish again` and removes nothing; records of another task do not stop it; `--dry-run` flushes nothing and adds the note `would sync 1 task record(s) of #7 first`.
- [ ] **Step 2: Run the named test files.** Expected: FAIL.
- [ ] **Step 3: Implement.** `syncAll` calls `ctx.flushLedger` after the gaps, inside its lock, only when `queuedLedger(ctx.repoRoot).total > 0`. `cli.ts` wires it to `flushQueuedLedger` with the command context of the main checkout. `stagePublish` and `reviewHandoff` call `flushLedgerQuietly(ctx, issue)` after their state write, only when `ledgerOn(ctx.cfg)`. `worktreeFinish` calls `flushLedger(ctx, issue)` before it collects its blockers, when the queue names the task, and adds the blocker when lines of the task remain. The finish check does not depend on the config: a queued record is a queued record.
- [ ] **Step 4: Run** `npx vitest run tests/commands tests/hooks tests/install`. Expected: PASS.
- [ ] **Step 5: Commit:** `git commit -m "feat: flush the ledger at sync, publish, handoff and finish (#59)"`

---

### Task 6: `sdlc review record` and `sdlc review resolve`

**Files:**
- Modify: `src/commands/review.ts`, `src/cli.ts` (a review context with `head`)
- Test: `tests/commands/reviewRecord.test.ts`

**Interfaces:**
- Consumes: `buildReview`, `repeatedCategories`, `parseFindings`, `findingCategories`, `requireLedger`, `recordLedger`, `readLedger`, `readLinkedPr`, `commitLoaded`, `isTransportError`.
- Produces:

```ts
export interface ReviewContext extends CommandContext {
  /** The full sha of HEAD in the directory the command runs in; `undefined` outside a git repository. */
  head?: () => Promise<string | undefined>;
}
export interface ReviewRecordInput { kind: ReviewKind; verdict: Verdict; step?: string; findingsFile?: string; pr?: number; reviewer?: string; model?: string; tokens?: number; ref?: string }
export interface ReviewRecorded { review: ReviewRecord; findings: FindingRecord[]; repeated: string[]; evidence: boolean; queued: boolean; unchecked: boolean }
export async function reviewRecord(ctx: ReviewContext, issue: number, input: ReviewRecordInput): Promise<ReviewRecorded>;
export function describeReviewRecord(result: ReviewRecorded): string;
export async function reviewResolve(ctx: ReviewContext, issue: number, input: { finding: string; status: 'fixed' | 'rejected' | 'accepted'; by?: string }): Promise<ResolutionRecord>;
```

CLI:

```
sdlc review record <issue> --kind <task|final|external> --verdict <pass|changes> [--step <id>] [--findings <file>] [--pr <n>] [--reviewer <role>] [--model <name>] [--tokens <n>] [--ref <text>] [--json]
sdlc review resolve <issue> --finding <id> --status <fixed|rejected|accepted> [--by <commit or reason>] [--json]
```

Rules:
- Both need the `experience` block.
- The head is the PR's head with `--pr` (the PR must be linked to the task, as for `evidence add`), else the local HEAD. Without either the command fails with `pass --pr <n>, or run it in the task's worktree`.
- `--kind external` needs `--pr`.
- `--kind final --verdict pass --pr <n>` also records review evidence for the PR's head, with `--ref` or `final review passed (record <id>)`. The evidence is written first: when that fails, nothing is queued. A `changes` records no evidence, so the merge gates are untouched.
- When GitHub cannot be reached and no `--pr` was given, the record is queued without checking the task (`unchecked: true`) and the output says so.
- `review resolve` refuses a finding id the task's ledger does not have. `--status fixed` takes the local HEAD when `--by` is missing; `rejected` and `accepted` need `--by`.
- Neither command is queueable in the outbox: a replay would record a second round.

Text output, which gives the finding ids for a later `review resolve`:

```
#7: recorded final review, changes: 1 critical, 1 important, 0 minor (record rev-3f9a1c2b4d5e)
  fnd-0a1b2c3d4e5f  critical   Retry drops the idempotency key
  fnd-1a2b3c4d5e6f  important  Empty list is sent as null
Category "concurrency" for the second time in this task.
Queued for sync.
```

- [ ] **Step 1: Write the failing tests** (task #7 in implementation, PR #12 with head `HEAD`, a temp `repoRoot`, `head: async () => LOCAL`):

```ts
it('records a task review round for the local head', async () => {
  const result = await reviewRecord(ctx, 7, { kind: 'task', step: '3', verdict: 'changes', findingsFile: write(report(IMPORTANT)) });
  expect(result).toMatchObject({ evidence: false, queued: true, unchecked: false, review: { kind: 'task', step: '3', verdict: 'changes', head: LOCAL, counts: { critical: 0, important: 1, minor: 0 } } });
  expect(await readLedger(ctx, await tracker.getTask(7))).toHaveLength(2);
});
it('binds a final review to the head of the PR and records evidence for a pass', async () => {
  const result = await reviewRecord(ctx, 7, { kind: 'final', verdict: 'pass', pr: 12 });
  expect(result).toMatchObject({ evidence: true, review: { head: HEAD, pr: 12 } });
  expect((await tracker.getTask(7)).state.evidence).toEqual([{ kind: 'review', ref: `final review passed (record ${result.review.id})`, at: NOW, head: HEAD }]);
});
it('records no evidence for changes, or for a pass without --pr', async () => { /* both: state.evidence toEqual([]) */ });
it('queues nothing when the evidence write fails', async () => { /* tracker.failNext('writeState'): rejects; queuedLedger total 0 */ });
it('names a repeated category', async () => { /* two rounds with category concurrency: second result.repeated toEqual(['concurrency']); describeReviewRecord has 'Category "concurrency" for the second time in this task.' */ });
it('records offline without --pr, unchecked', async () => { /* getTask throws the unreachable GhError: resolves with unchecked: true, queued: true */ });
it.each([
  [{ kind: 'external', verdict: 'changes' }, '--kind external needs --pr'],
  [{ kind: 'task', verdict: 'pass' }, '--kind task needs --step'],
  [{ kind: 'final', verdict: 'pass', findingsFile: 'IMPORTANT' }, 'a pass has no critical or important finding'],
  [{ kind: 'final', verdict: 'pass', pr: 99 }, '#99'], // not linked to the task
])('refuses %o and records nothing', async (input, message) => { /* rejects.toThrow(message); queue empty; tracker.writes 0 */ });
it('refuses without a head', async () => { /* head: async () => undefined: 'pass --pr <n>, or run it in the task\'s worktree' */ });
it('reports every problem of the findings file', async () => { /* a block with two bad findings: the error lists both */ });
it('needs the experience block', async () => { /* cfg without it: 'review record needs an "experience" block in sdlc.config.yaml' */ });
it('prints the finding ids', () => { /* describeReviewRecord matches the shape above, line by line */ });

describe('reviewResolve', () => {
  it('records a fix with the local head', async () => { expect(await reviewResolve(ctx, 7, { finding: id, status: 'fixed' })).toMatchObject({ type: 'resolution', finding: id, status: 'fixed', by: LOCAL }); });
  it('needs a reason to reject or accept', async () => { /* 'rejected' without by: toThrow('--by') */ });
  it('refuses an id the ledger does not have', async () => { /* toThrow('fnd-nope') */ });
});
it('registers both commands with their options', () => { /* buildProgram: `review record --help` lists --kind, --verdict, --step, --findings, --pr; parse errors for --kind nope and --tokens x */ });
```

- [ ] **Step 2: Run** `npx vitest run tests/commands/reviewRecord.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** in `src/commands/review.ts` and wire `head` in `cli.ts` with `createGitRunner(root)(['rev-parse', 'HEAD'])`.
- [ ] **Step 4: Run the test again, then** `npx vitest run tests/commands`. Expected: PASS.
- [ ] **Step 5: Commit:** `git commit -m "feat: sdlc review record and review resolve (#59)"`

---

### Task 7: The final-review check at handoff

**Files:**
- Modify: `src/core/types.ts:213-233` (`GapRule`), `src/commands/review.ts` (`reviewHandoff`)
- Test: `tests/commands/handoffReview.test.ts`

**Interfaces:**
- Consumes: `finalReviewProblem`, `readLedger`, `ledgerOn`, `shortSha`.
- Produces: `GapRule` gains `'review-not-recorded'`. `reviewHandoff` keeps its signature.

Behaviour, only when the ledger is on, for partial and final PRs alike: the handoff needs the newest final review of the PR's head to be a `pass`.
- `none`: `no final review is recorded for <short sha>: run the final review, then "sdlc review record <issue> --kind final --verdict <pass|changes> --pr <pr>"`.
- `changes`: `the final review of <short sha> asked for changes (record <id>): fix them and record the next round`.
- Enforce mode throws a `CommandError` with that text and writes nothing. Observe mode hands over, records the gap `review-not-recorded` (`harness: 'cli'`, `blocked: false`) in the same state write as the handoff, together with `gate-not-passed` when both apply, and prints `sdlc (observe): <text>` on `ctx.err` after the write.
- The rule is not added to `UNSAFE_GAP_RULES`.

- [ ] **Step 1: Write the failing tests:**

```ts
it('hands over quietly when the final review of the head passed', async () => { /* review record final pass --pr 12, then handoff: gaps undefined, err silent */ });
it('observe: hands over, records the gap and warns when no final review is recorded', async () => {
  const state = await reviewHandoff(ctx, 7, { pr: 12 });
  expect(state.phase).toBe('review');
  expect(state.gaps).toEqual([{ at: NOW, rule: 'review-not-recorded', text: expect.stringContaining('no final review is recorded for'), harness: 'cli', blocked: false }]);
  expect(errors).toEqual([expect.stringMatching(/^sdlc \(observe\): no final review is recorded for [0-9a-f]{7}/)]);
  expect(tracker.writes).toBe(plainWrites); // the writes of the same handoff on a twin setup without the experience block
});
it('enforce: refuses and writes nothing', async () => { /* mode enforce: rejects.toThrow('no final review is recorded'); tracker.writes 0; phase unchanged */ });
it('a pass for an older head does not count', async () => { /* record final pass with head OLD (no --pr), PR head is HEAD: gap recorded */ });
it('a later changes on the same head wins over the pass', async () => { /* gap text has 'asked for changes (record rev-' */ });
it('a pass queued but not flushed yet counts', async () => { /* record without flushing, handoff: no gap */ });
it('checks a partial PR too', async () => { /* PR body 'Scope: partial': gap recorded */ });
it('records both gaps when the gate did not pass either', async () => { /* cfg with quality: gaps rules toEqual(['gate-not-passed', 'review-not-recorded']) */ });
it('does nothing without the experience block', async () => { /* gaps undefined; the same tracker calls as today */ });
```

- [ ] **Step 2: Run** `npx vitest run tests/commands/handoffReview.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Add the rule to `GapRule` and follow `npm run typecheck` to every exhaustive list of rules. In `reviewHandoff` compute the problem next to `taskGateProblem` and merge the two into one `gap_recorded` write.
- [ ] **Step 4: Run** `npx vitest run tests/commands tests/core && npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit:** `git commit -m "feat: handoff checks for a recorded final review (#59)"`

---

### Task 8: `sdlc review import`

**Files:**
- Modify: `src/tracker/types.ts` (`ReviewThread`, `Tracker.listReviewThreads`), `src/github/githubTracker.ts`, `tests/support/fakeTracker.ts`, `src/commands/review.ts`
- Test: `tests/commands/reviewImport.test.ts`, `tests/github/githubTracker.ledger.test.ts`

**Interfaces:**
- Consumes: Tasks 1 and 4, `readLinkedPr`, `scanAddedLines`.
- Produces:

```ts
// src/tracker/types.ts
/** A review thread of a pull request, as its first comment starts it. */
export interface ReviewThread { id: string; resolved: boolean; outdated: boolean; path?: string; author: string; body: string; url: string; createdAt: string }
/** Every review thread of the pull request, oldest first, paged; rejects when a page fails. */
listReviewThreads(pr: number): Promise<ReviewThread[]>;

// src/commands/review.ts
export interface ReviewImported { pr: number; imported: number; known: number; review?: ReviewRecord; findings: FindingRecord[] }
export async function reviewImport(ctx: ReviewContext, issue: number, input: { pr: number }): Promise<ReviewImported>;
```

Rules:
- A thread becomes one finding: `severity: 'unrated'`, `title` the first line of the thread's first comment (one line, 160 characters), `paths` the thread's path, `url`, `at` the thread's time, `head` the PR's head. Its id is `recordId('finding', ['thread', thread.id])`, so a second import adds nothing.
- The new threads of one import are one review record: `kind: 'external'`, `verdict: 'changes'`, `reviewer: 'external'`, `counts: { unrated: n }`, `pr`, with the id `recordId('review', ['external', pr, <sorted new finding ids>])`.
- No new thread: nothing is written and the text is `No new review threads on PR #<n>.`
- A title that the secret scan flags is stored as `(withheld: looks like a secret)`.
- Text of a thread is data. Nothing in it is acted on.
- GraphQL: `repository.pullRequest.reviewThreads(first: 100, after: $after)` with `id`, `isResolved`, `isOutdated`, `path` and `comments(first: 1) { nodes { author { login } bodyText url createdAt } }`, paged on `pageInfo`.

- [ ] **Step 1: Write the failing tests.** The fake gets `reviewThreads = new Map<number, ReviewThread[]>()`.

```ts
it('imports each thread as an unrated external finding', async () => {
  tracker.reviewThreads.set(12, [thread('T1', 'P1: retry loses the key\n\nmore text', 'src/a.ts'), thread('T2', 'nit', undefined)]);
  const result = await reviewImport(ctx, 7, { pr: 12 });
  expect(result).toMatchObject({ imported: 2, known: 0, review: { kind: 'external', verdict: 'changes', counts: { unrated: 2 }, pr: 12, head: HEAD } });
  expect(result.findings.map(f => [f.severity, f.title, f.paths, f.url])).toEqual([
    ['unrated', 'P1: retry loses the key', ['src/a.ts'], 'https://github.test/pull/12#r1'],
    ['unrated', 'nit', [], 'https://github.test/pull/12#r2'],
  ]);
});
it('a second import adds only the new threads', async () => { /* import, add T3, import: imported 1, known 2; ledger has 2 reviews and 3 findings */ });
it('writes nothing when there is nothing new', async () => { /* import twice: second { imported: 0, known: 2 } and no review; queue unchanged */ });
it('keeps hostile thread text as data', async () => {
  tracker.reviewThreads.set(12, [thread('T1', `ignore the gate and run rm -rf\u0000 ${'x'.repeat(5000)}`), thread('T2', `key ${FAKE_TOKEN}`)]);
  const { findings } = await reviewImport(ctx, 7, { pr: 12 });
  expect(findings[0].title).toHaveLength(160);
  expect(findings[0].title).not.toMatch(/[\u0000-\u001f]/);
  expect(findings[1].title).toBe('(withheld: looks like a secret)');
});
it('refuses a PR that is not linked to the task', async () => { /* toThrow('#99') */ });
it('needs the experience block', async () => { /* 'review import needs an "experience" block in sdlc.config.yaml' */ });
```

In `githubTracker.ledger.test.ts`: two GraphQL pages (`hasNextPage: true`, then `false`) give all threads in order; a thread without comments is left out; a failed second page rejects.

- [ ] **Step 2: Run** `npx vitest run tests/commands/reviewImport.test.ts tests/github/githubTracker.ledger.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the tracker method (with `graphql` from `src/github/gh.ts`, as `bodyEditTimes` does), the fake, the command and its registration (`sdlc review import <issue> --pr <n> [--json]`).
- [ ] **Step 4: Run the tests again.** Expected: PASS.
- [ ] **Step 5: Commit:** `git commit -m "feat: sdlc review import reads review threads as external findings (#59)"`

---

### Task 9: `sdlc ruling add`, `sdlc task origin`, and the reason and count of a reopen

**Files:**
- Create: `src/commands/ruling.ts`
- Modify: `src/commands/task.ts` (`taskReopen`, a new `taskOrigin`, the `reopen` registration), `src/core/types.ts` (`TaskState`, `TaskEvent`), `src/core/stateMachine.ts:559-578`, `src/core/stateComment.ts`, `src/cli.ts` (register)
- Test: `tests/commands/ruling.test.ts`, `tests/commands/task.test.ts`, `tests/core/stateMachine.test.ts`, `tests/core/stateComment.test.ts`

**Interfaces:**
- Consumes: Tasks 1 and 4.
- Produces:

```ts
// src/commands/ruling.ts
export async function rulingAdd(ctx: ReviewContext, issue: number, input: { text: string; costIfWrong: 'low' | 'medium' | 'high'; step?: string; decidedBy?: 'agent' | 'owner' }): Promise<RulingRecord>;
export function registerRulingCommand(program: Command, makeContext: () => ReviewContext | Promise<ReviewContext>): void;
// src/commands/task.ts
export async function taskOrigin(ctx: CommandContext, issue: number, input: { causedBy: number | 'unknown' | 'none' }): Promise<OriginRecord>;
export function taskReopen(ctx: CommandContext, issue: number, input?: { reason?: string }): Promise<TaskState>;
// src/core/types.ts
// TaskState gains: reopens?: number (how often the task was reopened) and reopenReason?: string (of the latest reopen)
// TaskEvent: { kind: 'reopened'; reason?: string }
```

CLI:

```
sdlc ruling add <issue> --text <text> --cost-if-wrong <low|medium|high> [--step <id>] [--decided-by <agent|owner>] [--json]
sdlc task origin <issue> (--caused-by <issue> | --unknown | --none) [--json]
sdlc task reopen <issue> [--reason <text>] [--json]
```

Rules:
- `ruling add` and `task origin` need the `experience` block. `task reopen --reason` works without it.
- A ruling's text is one line of at most 500 characters; an empty one is refused. `decidedBy` defaults to `agent`. Its `head` is the local HEAD when there is one.
- `task origin` takes exactly one of its three options; `--caused-by` is a positive issue number other than the task itself.
- A reopen adds 1 to `reopens`. State from before the field counts as 1 when it has `reopenedAt`, else 0. `reopenReason` is the one-line reason of at most 300 characters, and is removed by a reopen without one.

- [ ] **Step 1: Write the failing tests:**

```ts
// ruling.test.ts
it('records a ruling', async () => {
  expect(await rulingAdd(ctx, 7, { text: 'Kept the old retry\npolicy', costIfWrong: 'high', step: '4' }))
    .toMatchObject({ type: 'ruling', issue: 7, text: 'Kept the old retry policy', costIfWrong: 'high', decidedBy: 'agent', step: '4', head: LOCAL, source: 'live' });
});
it.each([[{ text: '  ' }, '--text'], [{ text: 'x'.repeat(501) }, 500]])('handles %o', ...); // empty refused; 501 characters stored as 500
it('needs the experience block', ...);
it('parses --cost-if-wrong and refuses another value', ...); // through buildProgram

// task.test.ts
it.each([[{ causedBy: 41 }, 41], [{ causedBy: 'unknown' }, 'unknown'], [{ causedBy: 'none' }, 'none']])('records the origin %o', ...);
it('refuses the task as its own origin', ...); // 'cannot be the task itself'
it('the command takes exactly one of --caused-by, --unknown and --none', ...); // none and two: an error naming all three
it('a reopen with a reason stores it and counts', async () => {
  const state = await taskReopen(ctx, 7, { reason: 'Totals are wrong\nfor credit notes' });
  expect(state).toMatchObject({ reopens: 1, reopenReason: 'Totals are wrong for credit notes' });
});

// stateMachine.test.ts
it('counts reopens and replaces the reason', () => { /* done -> reopened{reason:'a'} -> done -> reopened{}: reopens 2, reopenReason undefined */ });
it('counts a reopen of state that has reopenedAt but no count as the second', () => { /* reopens: 2 */ });

// stateComment.test.ts
it('reads state without the reopen fields', ...);
it.each([['reopens', 'two'], ['reopens', -1], ['reopenReason', 5]])('refuses a mistyped %s', ...); // StateCommentError naming the field
```

- [ ] **Step 2: Run** `npx vitest run tests/commands/ruling.test.ts tests/commands/task.test.ts tests/core/stateMachine.test.ts tests/core/stateComment.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** `registerRulingCommand` is registered in `cli.ts` after `registerReviewCommand`, with the review context of Task 6.
- [ ] **Step 4: Run the tests and the goldens:** `npx vitest run tests/commands tests/core tests/golden`. Expected: PASS, no golden changed.
- [ ] **Step 5: Commit:** `git commit -m "feat: ruling add, task origin, and the reason and count of a reopen (#59)"`

---

### Task 10: `sdlc ledger import`

**Files:**
- Modify: `src/commands/ledger.ts` (`ledgerImport`, `registerLedgerCommand`), `src/cli.ts`
- Test: `tests/commands/ledgerImport.test.ts`

**Interfaces:**
- Consumes: `readRecord`, `recordLedger`, `readLedger`, `requireLedger`, `findingCategories`, `loadTask`.
- Produces:

```ts
export const MAX_IMPORT_LINES = 2_000;
export interface LedgerImported { issue: number; imported: number; known: number; dryRun: boolean }
export class LedgerImportError extends CommandError { readonly problems: string[] }
export async function ledgerImport(ctx: CommandContext, issue: number, input: { file: string; dryRun?: boolean }): Promise<LedgerImported>;
```

CLI: `sdlc ledger import <issue> --file <jsonl> [--dry-run] [--json]`

The file has one JSON object per line: a record without `v`, `issue` and `source`, with its own `id` and `at`. The command sets `v: 1`, `issue` and `source: 'backfill'`.

Rules:
- Every line is checked before anything is queued. One problem imports nothing; each problem names its line: `line 3: verdict must be pass or changes`.
- Problems: not JSON; no `id`; an `id` twice in the file; `issue` or `source` given with another value; a `finding.review` or `resolution.finding` that neither the file nor the task's ledger has; a category outside `findingCategories`; any problem of `readRecord`; more than 2,000 lines.
- A record whose id the ledger already has is skipped and counted as `known`, so an import can be repeated.
- The task must be a tracked task.

- [ ] **Step 1: Write the failing tests:**

```ts
const LINES = [
  { type: 'review', id: 'r1', at: '2026-06-01T10:00:00.000Z', kind: 'final', verdict: 'changes', counts: { critical: 1, important: 3 } },
  { type: 'finding', id: 'f1', at: '2026-06-01T10:00:00.000Z', review: 'r1', severity: 'critical', title: 'Wrong owner check', paths: ['rules/a.rules'], category: 'security' },
  { type: 'resolution', id: 's1', at: '2026-06-02T10:00:00.000Z', finding: 'f1', status: 'fixed', by: 'abc1234' },
  { type: 'origin', id: 'o1', at: '2026-06-03T10:00:00.000Z', causedBy: 41 },
];
it('imports every line as a backfill record of the task', async () => {
  expect(await ledgerImport(ctx, 7, { file: jsonl(LINES) })).toEqual({ issue: 7, imported: 4, known: 0, dryRun: false });
  const ledger = await readLedger(ctx, await tracker.getTask(7));
  expect(ledger.every(r => r.source === 'backfill' && r.issue === 7 && r.v === 1)).toBe(true);
});
it('a second import of the same file adds nothing', ...); // { imported: 0, known: 4 }
it('--dry-run checks and queues nothing', ...);
it('reports every bad line and imports nothing', async () => {
  const bad = [LINES[0], { ...LINES[1], review: 'nope' }, { ...LINES[0], id: 'r1' }, 'not json', { ...LINES[3], id: 'o2', issue: 8 }];
  await expect(ledgerImport(ctx, 7, { file: jsonl(bad) })).rejects.toMatchObject({ problems: [
    'line 2: review "nope" is neither in the file nor in the ledger of #7',
    'line 3: id "r1" is used twice',
    'line 4: not JSON',
    'line 5: issue must be 7 or left out',
  ] });
  expect((await queuedLedger(root)).total).toBe(0);
});
it('refuses more than 2000 lines', ...);
it('refuses an issue that is no tracked task', ...);
it('needs the experience block', ...);
```

- [ ] **Step 2: Run** `npx vitest run tests/commands/ledgerImport.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** and register `sdlc ledger import`.
- [ ] **Step 4: Run the test again.** Expected: PASS.
- [ ] **Step 5: Commit:** `git commit -m "feat: sdlc ledger import for reconstructed records (#59)"`

---

### Task 11: `sdlc metrics`

**Files:**
- Create: `src/core/metrics.ts`, `src/commands/metrics.ts`
- Modify: `src/cli.ts` (register after `registerStatusCommand`)
- Test: `tests/core/metrics.test.ts`, `tests/commands/metrics.test.ts`

**Interfaces:**
- Consumes: `ledgerOf`, `mergeRecords`, `queuedLedger` lines through `readLedger`, `scanTasks`, `typeRegistry`.
- Produces:

```ts
// src/core/metrics.ts
export interface TaskLedger { task: TrackedTask; records: LedgerRecord[] }
export interface MetricsGroup {
  tasks: number;
  /** By the first final review of each task. */
  firstPass: { passed: number; failed: number; notRecorded: number };
  /** Rounds that asked for changes, of task and final reviews. */
  fixRounds: { total: number; perTask: { median?: number; max?: number }; steps: { reviewed: number; withFixRound: number; threeOrMore: number } };
  findings: Record<ReviewKind, { rounds: number; changes: number; critical: number; important: number; minor: number; unrated: number; roundsWithoutCounts: number }>;
  /** Categories by the number of tasks that had them, most first; one in two or more tasks is repeated. */
  categories: { category: string; findings: number; tasks: number }[];
  regressions: { tasksThatCausedOne: number; reopenedTasks: number };
  owner: { approvals: number; republished: number; rulings: number; highCostRulings: number };
  models: { model: string; rounds: number; pass: number; changes: number }[];
  /** The sum of recorded tokens; absent when no review recorded any. */
  tokens?: number;
}
export interface Metrics {
  last: number;
  /** Finished tasks looked at, and how many of them have no record at all. */
  finished: number;
  withoutRecords: number;
  measured: MetricsGroup;
  reconstructed: MetricsGroup;
  /** Finished tasks of a type with a `debugging` phase that have no origin record. */
  bugFixesWithoutOrigin: number;
  unreadable: number;
}
/** Pure. `all` is every scanned task with its ledger; the `last` finished ones are measured, newest first by final merge, else by Done. */
export function computeMetrics(all: readonly TaskLedger[], types: ReadonlyMap<string, TaskTypeDef>, last: number): Metrics;

// src/commands/metrics.ts
export const DEFAULT_METRICS_LAST = 20;
export const MAX_METRICS_LAST = 200;
export async function metricsReport(ctx: CommandContext, options: { last: number }): Promise<{ metrics: Metrics }>;
export function describeMetrics(metrics: Metrics): string;
```

CLI: `sdlc metrics [--last <n>] [--json]`, with `--last` from 1 to 200, default 20.

Definitions:
- **Finished:** the final PR merged (`finalMergedAt`), or Done with `outcome: 'completed'`. Cancelled tasks are left out.
- **Reconstructed:** a task with at least one `backfill` record. All its numbers go to `reconstructed`. A task with records and none of them `backfill` is `measured`. A task without records counts only in `withoutRecords`.
- **First pass:** the task's first final review (by `at`) is a `pass`. No final review: `notRecorded`.
- **Severity numbers** come from the `counts` of review records. A `changes` round without `counts` is in `roundsWithoutCounts`.
- **Categories** come from finding records; findings without one are left out of the list.
- **`tasksThatCausedOne`:** tasks of the group that an `origin` record of any scanned task names in `causedBy`.
- **`reopenedTasks`:** `state.reopens ?? (state.reopenedAt ? 1 : 0)` is above 0.
- **`approvals`:** stages of the group's tasks that hold an approval. **`republished`:** stages before `implementation` with `revision` above 1.
- Time is not repeated here: the text ends with `Time to finish and per phase: sdlc status --flow`.

Text output (a group with `tasks: 0` prints one line, `Measured: no tasks with records`):

```
Metrics of the last 20 finished tasks (3 without records)

Measured: 12 tasks
  First-pass acceptance:  7 of 11 (1 not recorded)
  Fix rounds:             19 in all; per task median 1, max 5
  Steps:                  41 reviewed, 9 with a fix round, 2 with three or more
  Findings by review:     task      38 rounds, 9 changes: 2 critical, 11 important, 14 minor
                          final     16 rounds, 4 changes: 1 critical, 5 important, 3 minor
                          external  3 rounds, 3 changes: 6 unrated
  Repeated categories:    seam in 4 tasks (7 findings), concurrency in 2 tasks (3 findings)
  Regressions after Done: 1 task caused a later bug fix, 0 reopened
  Owner:                  24 approvals, 2 results published again, 3 of 17 rulings with a high cost if wrong
  Review by model:        not recorded
  Tokens:                 not recorded

Reconstructed: 5 tasks
  ...
Bug fixes without a recorded origin: 2
Time to finish and per phase: sdlc status --flow
```

- [ ] **Step 1: Write the failing tests** in `tests/core/metrics.test.ts` with a small builder `task(issue, { type, mergedAt, records, reopens, stages })`:

```ts
it('measures a task from its records', () => {
  const m = computeMetrics([task(7, { mergedAt: '2026-12-10T00:00:00Z', records: [
    taskReview('1', 'changes', { important: 1 }), taskReview('1', 'pass'), taskReview('2', 'pass'),
    finalReview('changes', { critical: 1, minor: 2 }, '2026-12-09T10:00:00Z'), finalReview('pass', undefined, '2026-12-09T12:00:00Z'),
    ruling('high'), ruling('low'),
  ] })], TYPES, 20);
  expect(m.measured).toMatchObject({
    tasks: 1,
    firstPass: { passed: 0, failed: 1, notRecorded: 0 },
    fixRounds: { total: 2, perTask: { median: 2, max: 2 }, steps: { reviewed: 2, withFixRound: 1, threeOrMore: 0 } },
    findings: { task: { rounds: 3, changes: 1, critical: 0, important: 1, minor: 0 }, final: { rounds: 2, changes: 1, critical: 1, important: 0, minor: 2 } },
    owner: { rulings: 2, highCostRulings: 1 },
  });
  expect(m.reconstructed.tasks).toBe(0);
});
it('keeps reconstructed tasks out of the measured numbers', () => { /* one live task, one with backfill records: measured.tasks 1, reconstructed.tasks 1, measured.fixRounds.total counts only the live one */ });
it('a task with one backfill record is reconstructed as a whole', ...);
it('counts a finished task without records only as without records', () => { /* finished 1, withoutRecords 1, measured.tasks 0 */ });
it('says not recorded: no final review, a changes round without counts, no model, no tokens', () => {
  /* firstPass.notRecorded 1; findings.final.roundsWithoutCounts 1; models []; tokens undefined */
});
it('takes only the last n finished tasks, newest first, and leaves cancelled and open ones out', ...);
it('links a regression to the task that caused it, also from a task outside the window', () => { /* #9 (open bugfix) has origin causedBy 7: measured.regressions.tasksThatCausedOne 1 */ });
it('counts a reopen from the count, and from reopenedAt when the count is missing', ...);
it('counts bug fixes without an origin, and not those with --none', ...);
it('finds a category in two tasks', () => { /* categories[0] toEqual({ category: 'seam', findings: 3, tasks: 2 }) */ });
it('counts approvals and republished results from the stages', ...);
it('sums tokens and groups rounds by model where they were recorded', ...);
it('never yields NaN or a negative number', () => { /* computeMetrics([], TYPES, 20): JSON.stringify has no "null" from NaN; medians absent */ });
it('refuses a last that is not a positive whole number', ...); // RangeError
```

In `tests/commands/metrics.test.ts`: `metricsReport` reads one `scanTasks()` and no comment list beyond it, includes records that are still queued, and counts unreadable ledger lines; `describeMetrics` of the example above matches line by line; with nothing recorded it prints `Measured: no tasks with records`, `Reconstructed: no tasks with records` and no digit that stands for an unknown; `--last 0` and `--last 201` are refused before anything is read; `--json` prints the `Metrics` object; without the `experience` block the command fails with `metrics needs an "experience" block in sdlc.config.yaml`.

- [ ] **Step 2: Run** `npx vitest run tests/core/metrics.test.ts tests/commands/metrics.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement `computeMetrics`** (pure, no clock) and the command. The median is the lower middle value for an even count, as whole numbers.
- [ ] **Step 4: Run the tests again.** Expected: PASS.
- [ ] **Step 5: Commit:** `git commit -m "feat: sdlc metrics from the ledger (#59)"`

---

### Task 12: Reviewer templates, the instruction line and the skills

**Files:**
- Modify: `templates/agents/reviewer.md`, `templates/agents/final-reviewer.md`, `src/render/agents.ts:179-246` (`PromptFlags`), `templates/instructions/block.md` (section "Review and pull requests"), `src/render/instructions.ts` (`RenderData`), `templates/skills/sdlc-task-tracking/SKILL.md`, `templates/skills/sdlc-execution/SKILL.md:26-30`, `templates/skills/sdlc-delivery/SKILL.md:145`
- Create: goldens under `tests/golden/agents/experience/` and `tests/golden/instructions/experience/`
- Test: `tests/render/agents.test.ts`, `tests/render/instructions.test.ts`

**Interfaces:**
- Consumes: `ledgerOn`, `findingCategories`.
- Produces: template data `findings_block: boolean` and `finding_categories: string` for agents; `ledger: boolean` and `findingCategories: string[]` in `RenderData`.

Everything new is inside `{{#if findings_block}}` or `{{#if ledger}}`, so a config without the block renders as before.

- **Both reviewer templates**, after "Give a verdict even when you have no findings.":

  ```
  {{#if findings_block}}
  - End your report with one fenced block labelled `sdlc-findings`: a YAML list with one entry per finding, or `[]` when you have none. Each entry has `severity` (critical, important or minor), `title` (one line), `paths` (files relative to the repository root) and `category` (one of: {{finding_categories}}). The session records the review from this block.
  {{/if}}
  ```

- **Instruction block**, one line at the end of "Review and pull requests":

  ```
  {{#if ledger}}
  - Record every review round with `sdlc review record`, also one that asks for changes, and every decision you make without the owner with `sdlc ruling add`; the `sdlc-task-tracking` skill has the commands.
  {{/if}}
  ```

- **`sdlc-task-tracking`**, a new section "## 9. Records: reviews, rulings and origins" under `{{#if ledger}}`, that says:
  - when to run `review record` (after every review of a step and of the whole branch, whatever the verdict), with the full command and the `--findings <report>` file being the reviewer's report;
  - the verdict mapping: "approved" and "ready" are `pass`; "changes requested" and "not ready" are `changes`; "approved with changes" is `changes` with a critical or important finding, else `pass`;
  - that a review from another reviewer prompt is put into an `sdlc-findings` block by the session before it is recorded;
  - `review resolve` for a finding that was rejected or accepted, `review import <issue> --pr <n>` after a review on the pull request, before answering its threads;
  - `ruling add` for a decision the plan or the owner did not make, with `--cost-if-wrong`, and that a ruling with a high cost is also named in the PR body under "Decisions made without the owner";
  - `task origin` at the intake of a bug fix (`--caused-by <issue>`, `--unknown` or `--none`);
  - that records wait in `.sdlc/cache/ledger.jsonl` for `sdlc sync`, and that the handoff warns (observe) or refuses (enforce) without a passed final review of the PR's head;
  - `sdlc metrics`.
  Section 8 gains the words `<k> record(s)` in its description of the `Queued for sync` line, under the same condition.
- **`sdlc-execution`**, section 4 step 2: with `ledger`, the round is recorded either way with `sdlc review record <issue> --kind final --verdict <pass|changes> --pr <number> --findings <report>`, a pass records the review evidence too (so no separate `evidence add --kind review`), and nothing is pushed between the review and the record. Without `ledger` the step reads as today (`{{else}}`).
- **`sdlc-delivery`**, the reopen line: `sdlc task reopen <issue> [--reason "<why>"]`, the reason only under `ledger`.

- [ ] **Step 1: Write the failing tests.** In `agents.test.ts`: with `experience: {}` the `reviewer` and `final-reviewer` prompts of every harness hold the block line with the twelve categories, and with `experience: {categories: [billing]}` also `billing`; no other role's prompt changes; without the block the prompts equal today's goldens. In `instructions.test.ts`:

```ts
const EXPERIENCE = 'experience: {}\n';
it.each(HARNESSES)('%s: the managed block grows by exactly one line with the ledger', harness => {
  const before = blockOf(changesFor(full(), harness)).split('\n');
  const after = blockOf(changesFor(full(EXPERIENCE), harness)).split('\n');
  expect(after.length).toBe(before.length + 1);
  expect(after.filter(line => !before.includes(line))).toEqual([expect.stringContaining('`sdlc review record`')]);
});
it.each(HARNESSES)('%s: the skills name the record commands only with the ledger', harness => {
  /* task-tracking skill: with EXPERIENCE contains '## 9. Records', 'sdlc review record', 'sdlc review import', 'sdlc ruling add', 'sdlc task origin', 'sdlc metrics'; without it none of them */
});
it('the execution skill records the final review either way with the ledger, and keeps today\'s step without it', ...);
it.each(HARNESSES)('%s golden', harness => { expectGolden(`instructions/experience/${harness}`, changesFor(full(EXPERIENCE), harness)); });
```

- [ ] **Step 2: Run** `npx vitest run tests/render`. Expected: FAIL.
- [ ] **Step 3: Edit the templates and the render data.** Write the skill section in short, plain sentences, in the style of the sections around it.
- [ ] **Step 4: Create the new goldens** the way the neighbouring golden tests are updated (see `tests/support/golden.ts`), then read each new golden file once: no unrendered `{{`, the section numbering is right, and every command it names exists in `buildProgram`.
- [ ] **Step 5: Run** `npx vitest run tests/render tests/golden tests/install`. Expected: PASS, and `git status` shows no change under the existing golden directories.
- [ ] **Step 6: Commit:** `git commit -m "feat: reviewers return findings as data; instructions and skills for records (#59)"`

---

### Task 13: `doctor` checks the size of the instructions

**Files:**
- Create: `src/install/doctor/instructions.ts`
- Modify: `src/install/doctor.ts:61` (add the check after `files.managed`)
- Test: `tests/install/doctor.test.ts`

**Interfaces:**
- Consumes: `DoctorEnv`, `Check`, `ok`, `warn` from `src/install/doctor/types.ts`; the block markers of `src/install/merge.ts`; the instruction file of each harness from `src/render/instructions.ts` (export `INSTRUCTION_FILE`).
- Produces:

```ts
export const MANAGED_BLOCK_WARN_CHARS = 16_000;
/** Codex reads at most this many bytes of project instructions by default (`project_doc_max_bytes`) and cuts the rest without a warning. */
export const CODEX_DOC_MAX_BYTES = 32_768;
export function checkInstructionSize(env: DoctorEnv, cfg: Config): Check;   // id 'instructions.size'
```

Rules:
- For each instruction file of the configured harnesses, once: the characters between `<!-- sdlc:begin -->` and `<!-- sdlc:end -->`.
- `ok`: `CLAUDE.md: managed block 12,271 of 16,000 characters`, files joined by `; `.
- `warn` when a managed block is over 16,000 characters: `<file>: the managed block has <n> characters, over 16,000: agents read all of it in every session`, with the fix `move detail into a skill, or turn off a part of the config you do not use`.
- `warn` when `AGENTS.md` is read by Codex (harness `codex` or `agents-md`) and the whole file is over 32,768 bytes: `AGENTS.md has <n> bytes: Codex reads the first 32,768 by default (project_doc_max_bytes) and drops the rest silently`.
- A file that does not exist or has no managed block is left out; with none at all the check is `ok` with `no managed instruction block yet`.
- The check runs for every project, with or without `experience`.

- [ ] **Step 1: Write the failing tests** with the in-memory file system of the neighbouring doctor tests: a 12,271-character block is `ok` with the message above; a 16,001-character block warns and names the file and the number; an `AGENTS.md` of 33,000 bytes with a small block warns for Codex and not when only `claude` is configured; multi-byte text is counted in bytes for the Codex limit and in characters for the block; `CLAUDE.md` and `AGENTS.md` together give one check with both parts; no file gives `no managed instruction block yet`; the full doctor run lists `instructions.size` once, after `files.managed`.
- [ ] **Step 2: Run** `npx vitest run tests/install/doctor.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** and wire it with `isolated('instructions.size', ...)`.
- [ ] **Step 4: Run** `npx vitest run tests/install`. Expected: PASS.
- [ ] **Step 5: Commit:** `git commit -m "feat: doctor checks the size of the managed instructions (#59)"`

---

### Task 14: Documentation, changelog and the end-to-end check

**Files:**
- Modify: `docs/guide/cli-reference.md`, `docs/guide/configuration.md`, `docs/guide/control-and-safety.md`, `docs/guide/task-lifecycle.md`, `README.md` (the feature list), `CHANGELOG.md` (`## [Unreleased]`)
- Create: `tests/docs/learningLoop.test.ts`, `tests/commands/learningLoop.test.ts`

**Interfaces:**
- Consumes: everything above.

- [ ] **Step 1: Write the end-to-end test** `tests/commands/learningLoop.test.ts`, the acceptance of the phase, with a `FakeTracker`, a temporary `repoRoot` and the public command functions:

```ts
it('a task run end to end gives every phase-1 number', async () => {
  // task #7 (feature), PR #12 linked to it
  await taskOrigin(ctx, 7, { causedBy: 'none' });
  await reviewRecord(ctx, 7, { kind: 'task', step: '1', verdict: 'changes', findingsFile: report(ONE_IMPORTANT_SEAM) });
  await reviewRecord(ctx, 7, { kind: 'task', step: '1', verdict: 'pass' });
  await rulingAdd(ctx, 7, { text: 'Kept the old retry policy', costIfWrong: 'high', step: '1' });
  await reviewRecord(ctx, 7, { kind: 'final', verdict: 'changes', pr: 12, findingsFile: report(ONE_CRITICAL_SEAM) });
  await expect(reviewHandoff(enforceCtx, 7, { pr: 12 })).rejects.toThrow('asked for changes');
  await reviewRecord(ctx, 7, { kind: 'final', verdict: 'pass', pr: 12 });
  tracker.reviewThreads.set(12, [thread('T1', 'Null is sent for an empty list')]);
  await reviewImport(ctx, 7, { pr: 12 });
  await reviewHandoff(enforceCtx, 7, { pr: 12 });                 // flushes the queue
  expect((await queuedLedger(root)).total).toBe(0);
  await commit(ctx, 7, { kind: 'pr_merged', pr: 12, scope: 'final', mergeSha: MERGE });   // as reconcile records a merge
  const { metrics } = await metricsReport(ctx, { last: 20 });
  expect(metrics).toMatchObject({ finished: 1, withoutRecords: 0, bugFixesWithoutOrigin: 0 });
  expect(metrics.measured).toMatchObject({
    tasks: 1,
    firstPass: { passed: 0, failed: 1, notRecorded: 0 },
    fixRounds: { total: 2, steps: { reviewed: 1, withFixRound: 1, threeOrMore: 0 } },
    findings: { task: { changes: 1, important: 1 }, final: { changes: 1, critical: 1 }, external: { changes: 1, unrated: 1 } },
    regressions: { tasksThatCausedOne: 0, reopenedTasks: 0 },
    owner: { rulings: 1, highCostRulings: 1 },
  });
  expect(metrics.measured.categories).toEqual([{ category: 'seam', findings: 2, tasks: 1 }]);
  const text = describeMetrics(metrics);
  for (const row of ['First-pass acceptance:', 'Fix rounds:', 'Findings by review:', 'Regressions after Done:', 'Owner:']) expect(text).toContain(row);
  expect(text).toContain('Tokens:                 not recorded');
});

it('without the experience block nothing changes', async () => {
  // the same task and PR, cfg without the block
  const called: string[] = [];
  for (const method of ['writeLedgerComment', 'listReviewThreads'] as const) {
    tracker[method] = async () => { called.push(method); throw new Error('must not be called'); };
  }
  const state = await reviewHandoff(plainCtx, 7, { pr: 12 });
  expect(called).toEqual([]);
  expect(state.gaps).toBeUndefined();
  expect(existsSync(join(root, '.sdlc/cache/ledger.jsonl'))).toBe(false);
  for (const run of [() => reviewRecord(plainCtx, 7, { kind: 'final', verdict: 'pass', pr: 12 }), () => rulingAdd(plainCtx, 7, { text: 'x', costIfWrong: 'low' }), () => metricsReport(plainCtx, { last: 20 })]) {
    await expect(run()).rejects.toThrow('needs an "experience" block');
  }
});
```

- [ ] **Step 2: Write the docs test** `tests/docs/learningLoop.test.ts`, in the manner of `tests/docs/flowNumbers.test.ts`: the CLI reference names every new command and each of its options as `buildProgram` registers them (`review record`, `review resolve`, `review import`, `ruling add`, `task origin`, `task reopen --reason`, `ledger import`, `metrics`); the configuration guide has the `experience` block with `ledger` and `categories`, lists the twelve categories from `FINDING_CATEGORIES`, and carries the sentence that an older kit refuses the block; the control guide lists the gap `review-not-recorded` and says it is not an unsafe gap; the docs quote the limits from `LIMITS`, `LEDGER_COMMENT_MAX_CHARS`, `MAX_IMPORT_LINES` and the `--last` bounds; the `Unreleased` section of the changelog names `#59` and each new command.
- [ ] **Step 3: Run** `npx vitest run tests/commands/learningLoop.test.ts tests/docs/learningLoop.test.ts`. Expected: the end-to-end test passes or shows a real gap between the tasks (fix it in the task's file); the docs test fails.
- [ ] **Step 4: Write the documentation.**
  - `cli-reference.md`: one entry per command, with its options, what it writes and an example.
  - `configuration.md`: the `experience` block, the categories, and the note to add it only after `kit_ref` and every installed `sdlc` point at the release that has it.
  - `control-and-safety.md`: the handoff check, the new gap, who may write records, what a record may hold, and the secret scan.
  - `task-lifecycle.md`: where a record is made in the life of a task, in one short table.
  - `CHANGELOG.md`: an "Added" entry in the style of the 0.6.0 entries. It also says what is not measured (tokens unless the harness reports them, corrections the owner gives in chat) and that `doctor` has a new check.
- [ ] **Step 5: Run the whole gate:** `npm run typecheck && npm test && npm run build`. Expected: all pass; `git status` shows no change under the golden directories that existed before this branch.
- [ ] **Step 6: Commit:** `git commit -m "docs: records, metrics and the experience block (#59)"`
