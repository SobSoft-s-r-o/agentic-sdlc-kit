export type Phase =
  | 'intake'
  | 'debugging'
  | 'brainstorming'
  | 'analysis'
  | 'exploration'
  | 'creation'
  | 'planning'
  | 'implementation'
  | 'verification'
  | 'review'
  | 'delivery';

export type Status =
  | 'backlog'
  | 'ready'
  | 'in_progress'
  | 'blocked'
  | 'paused'
  | 'in_review'
  | 'awaiting_deployment'
  | 'done';

export type WaitingOn = 'owner' | 'agent' | 'external' | 'none';

export type EndsOn =
  | 'deploy'
  | 'merge'
  | 'owner_acceptance'
  | 'owner_confirmation'
  | 'merge_or_acceptance';

/** Evidence a type can require before review; `requires_before_review` accepts only these. */
export type HandoffEvidenceKind = 'backup' | 'dry_run';

/** Evidence bound to the head commit of a PR: it counts only while the PR still has that head. */
export type HeadEvidenceKind = 'review' | 'security';

export type EvidenceKind = HandoffEvidenceKind | HeadEvidenceKind;

/** One piece of evidence recorded on a task; `head` is the full sha of the commit it was recorded for, when it was bound to one. */
export interface EvidenceRecord {
  kind: EvidenceKind;
  ref: string;
  at: string;
  head?: string;
}

/**
 * A `Verdict: changes` on one commit: review or security evidence of that kind for that commit was removed, and it
 * can never be recorded for it again. `head` is the sha as the revocation gave it; it is compared without regard to case.
 */
export interface RevokedEvidence {
  kind: HeadEvidenceKind;
  head: string;
  at: string;
  reason: string;
}

/** How GitHub merges a pull request. */
export type MergeMethod = 'merge' | 'squash' | 'rebase';

/**
 * What the repository and its default branch allow, as far as the token could read it. A field that could not be
 * read is `undefined` (and `unreadable` says which call failed), never a guess: a merge gate on a setting it could not
 * read must refuse, not assume.
 */
export interface MergeSettings {
  /** The repository allows auto-merge; `undefined`: could not be read. */
  allowAutoMerge?: boolean;
  /** The merge methods the repository allows, in the order merge, squash, rebase. */
  mergeMethods: MergeMethod[];
  /** The default branch is protected; `undefined`: could not be read. */
  branchProtected?: boolean;
  /** The larger count of required status checks among the readable sources (branch protection, rulesets); `undefined` when none was readable. */
  requiredChecks?: number;
  /** What could not be read, for the person, e.g. `branch protection (HTTP 403)`, `rulesets (HTTP 404)`. */
  unreadable: string[];
  /** The repository's default branch as GitHub names it (`default_branch`); left out when the answer has none. */
  defaultBranch?: string;
}

export interface TaskTypeDef {
  id: string;
  label: string;
  phases: Phase[];
  endsOn: EndsOn;
  requiresBeforeReview: HandoffEvidenceKind[];
  targetsRequired: boolean;
  /** The type has a commitment point: `flow` is configured and the type has a `planning` phase. Set by `typeRegistry` only. */
  commitment?: boolean;
}

/**
 * The `flow` section: work-in-progress limits (a missing key is no limit) and the Ready block rules.
 * `ready.maxTouch` is the most entries a plan's touch list may have; it is always set.
 */
export interface FlowConfig {
  wip: { inProgress?: number; inReview?: number; awaitingDeployment?: number };
  ready: { maxTouch: number };
}

/**
 * The `release` section: the files a release changes. Both paths are relative to the repository root.
 * `versionFile` is `package.json` or a text file that holds only the version; `changelog` is a Keep a
 * Changelog file with a `## [Unreleased]` section.
 */
export interface ReleaseConfig {
  versionFile: string;
  changelog: string;
  /**
   * Shell commands `sdlc release candidate` runs in the release worktree before the release gate, one after the
   * other (a fresh worktree has no installed dependencies). Empty by default; skipped without a `quality` block.
   */
  setup: string[];
}

/** How far a test run goes: unit tests, then integration tests, then end-to-end tests. */
export type GateLevel = 'unit' | 'integration' | 'e2e';

/** The two points the quality gate runs at: while a task is built, and before a release. */
export type GateName = 'task' | 'release';

/** `scoped`: only the commands of the scopes that changed. `full`: the whole `quality_gate`. `skipped`: nothing to check. */
export type GateMode = 'scoped' | 'full' | 'skipped';

/** A part of the repository (`paths`) and the commands that test it, per level. */
export interface QualityScope {
  name: string;
  paths: string[];
  unit: string[];
  integration: string[];
  e2e: string[];
}

/** The `quality` block of `sdlc.config.yaml`: which tests the gate runs for which changed files. */
export interface QualityConfig {
  /** Commands that run once whenever a scoped gate runs. */
  always: string[];
  /** Globs: a changed file that matches runs the full `quality_gate`. */
  fullWhen: string[];
  /** Globs: changed files that match need no check. */
  skip: string[];
  /** Needs a non-empty `quality_gate` to fall back to. */
  scopes: QualityScope[];
  /** The levels each gate runs. */
  gates: Record<GateName, GateLevel[]>;
}

/** One run of the quality gate on one commit, as kept in the task state. */
export interface GateRecord {
  gate: GateName;
  /** Full commit id the checks ran on. */
  head: string;
  base: string;
  mode: GateMode;
  scopes: string[];
  levels: GateLevel[];
  passed: boolean;
  at: string;
}

export interface Approval {
  /**
   * `prompt`: the prompt hook matched an owner command in a human prompt. `prompt-judged`: the agent
   * judged a free-form human prompt to be the decision, and the CLI proved the text is that prompt.
   * `comment`: an owner's comment. `unverified`: no proof (observe mode).
   */
  source: 'prompt' | 'prompt-judged' | 'comment' | 'unverified';
  ref: string;
  by: string;
  at: string;
}

export interface PrRecord {
  number: number;
  scope: 'partial' | 'final';
  mergeSha?: string;
  /** Full sha of the PR head auto-merge was turned on for; absent until `sdlc merge` turns it on, and in state written before it existed. */
  autoMergeHead?: string;
  /** When auto-merge was turned on. */
  autoMergeAt?: string;
}

/** The checked `sdlc-ready` block of a plan: what the task commits to. `L` never reaches it; such a plan is split first. */
export interface ReadyRecord {
  acceptance: string[];
  touch: string[];
  tests: GateLevel[];
  targets: string[];
  risk: 'low' | 'medium' | 'high';
  size: 'S' | 'M';
  /** The feature group the task belongs to: an open `sdlc:group` issue of which the task is a sub-issue. Set with `inert`. */
  group?: number;
  /** Whether the task, once merged, leaves its code inert; set exactly when `group` is. */
  inert?: boolean;
}

export interface StageRecord {
  revision: number;
  publishedAt?: string;
  approval?: Approval;
  /** The checked Ready block of this revision; set only for the `planning` phase of a type with a commitment point. */
  ready?: ReadyRecord;
}

/** A `task set-type` change that weakened how the task ends, with the approval that allowed it. */
export interface TypeChange {
  from: string;
  to: string;
  at: string;
  /** The owner's `/approve type <to>` comment URL, or `unverified` (observe mode). */
  ref: string;
  source: Approval['source'];
}

/** One stretch in which the task waited on someone else; `to` is absent while it still waits. */
export interface BlockedPeriod {
  from: string;
  to?: string;
  waitingOn: WaitingOn;
}

/** The harness-hook rules whose violations are recorded as gaps. */
export type GapRule =
  | 'no-task'
  | 'plan-not-approved'
  | 'task-done'
  | 'task-not-started'
  | 'protected-path'
  | 'subagent-role'
  | 'subagent-tier'
  | 'admin-merge'
  | 'api-merge'
  | 'ai-cli'
  | 'mode-change'
  | 'hook-spoof'
  | 'kit-removal'
  | 'no-verify'
  | 'force-push'
  | 'worktree-prune'
  | 'rm-rf'
  | 'gate-not-passed'
  | 'agent-merge'
  | 'merge-head-changed';

/** A rule an agent broke, or was stopped from breaking, as seen by a harness hook. */
export interface Gap {
  at: string;
  rule: GapRule;
  text: string;
  /** The harness that ran the hook (`claude`, `codex`, `gemini`), or `cli` for a gap an sdlc command records itself. */
  harness: string;
  /** True when enforce mode refused the action, false when observe mode only warned. */
  blocked: boolean;
}

export interface TaskState {
  schema: 1;
  issue: number;
  type: string;
  status: Status;
  phase: Phase;
  waitingOn: WaitingOn;
  summary: string;
  currentStep: string;
  nextStep: string;
  agent: string;
  targets: string[];
  pendingTargets: string[];
  prs: PrRecord[];
  stages: Partial<Record<Phase, StageRecord>>;
  evidence: EvidenceRecord[];
  /**
   * Commits whose review or security evidence was revoked, oldest first; new evidence of that kind for such a commit is
   * refused. Absent in state written before it existed: it reads as nothing revoked.
   */
  revoked?: RevokedEvidence[];
  outcome?: 'completed' | 'cancelled';
  cancelReason?: string;
  /** The owner action that ended the task: set by `accepted`, `confirmed_ran`, `cancelled`. */
  outcomeApproval?: Approval;
  resultPublishedAt?: string;
  /** When the latest final PR merged; set by `pr_merged` (final), cleared by `reopened`. */
  finalMergedAt?: string;
  /** When the task was last reopened; owner actions that end the task must be newer. */
  reopenedAt?: string;
  /** When the task was pulled past the commitment point; cleared by `reopened`. Absent in state written before it existed. */
  pulledAt?: string;
  deliveredBy?: string[];
  /** Weakening type changes and their approvals; absent in state written before it existed. */
  typeChanges?: TypeChange[];
  /** Rule gaps recorded by the harness hooks, newest last, capped; absent in state written before it existed. */
  gaps?: Gap[];
  /**
   * The newest `at` of an unblocked gap of an unsafe rule (`UNSAFE_GAP_RULES`) ever recorded, kept when the gap itself
   * is pushed out of the capped `gaps`; an unreadable time is kept over any other. Absent in state written before it
   * existed and on a task with no such gap.
   */
  lastUnsafeGapAt?: string;
  /** Quality gate runs, one per gate and commit, newest last, capped; absent in state written before it existed. */
  gates?: GateRecord[];
  /** When the task ended; absent in state written before it existed and while the task is open. */
  doneAt?: string;
  /** Stretches in which the task waited on someone else, newest last, capped; absent in state written before it existed. */
  blocked?: BlockedPeriod[];
  /** The total of closed `blocked` periods that were pushed out by the cap, in milliseconds. */
  blockedMs?: number;
  updatedAt: string;
}

export type TaskEvent =
  | { kind: 'phase_started'; phase: Phase }
  | {
      kind: 'stage_published';
      phase: Phase;
      needsApproval: boolean;
      /** The checked Ready block of the plan: required for `planning` of a type with a commitment point, ignored otherwise. */
      ready?: ReadyRecord;
    }
  | { kind: 'stage_approved'; phase: Phase; approval: Approval }
  | { kind: 'evidence_added'; evidenceKind: EvidenceKind; ref: string; head?: string }
  | { kind: 'evidence_revoked'; evidenceKind: HeadEvidenceKind; head: string; reason: string }
  | { kind: 'review_handoff'; pr: number; scope: 'partial' | 'final'; targets: string[] }
  | { kind: 'auto_merge_enabled'; pr: number; head: string }
  | {
      kind: 'pr_merged';
      pr: number;
      scope: 'partial' | 'final';
      mergeSha: string;
      /** Targets declared on the PR (its `Targets:` line); added to the task's targets. */
      targets?: string[];
    }
  | { kind: 'targets_deployed'; targets: string[]; deploymentUrls: string[] }
  | { kind: 'accepted'; approval: Approval }
  | { kind: 'confirmed_ran'; approval: Approval }
  | { kind: 'cancelled'; reason: string; approval: Approval }
  | { kind: 'reopened' }
  | { kind: 'task_pulled'; agent?: string }
  | { kind: 'gap_recorded'; gaps: Gap[] }
  | { kind: 'gate_recorded'; record: Omit<GateRecord, 'at'> }
  | {
      kind: 'checkpoint';
      currentStep?: string;
      nextStep?: string;
      agent?: string;
      waitingOn?: WaitingOn;
      status?: 'in_progress' | 'blocked';
    };
