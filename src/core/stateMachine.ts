import { STATUS_LABELS } from './projection.js';
import { shortSha } from './text.js';
import type {
  Approval,
  BlockedPeriod,
  EndsOn,
  Gap,
  HeadEvidenceKind,
  Phase,
  PrRecord,
  RevokedEvidence,
  TaskEvent,
  TaskState,
  TaskTypeDef,
} from './types.js';
import { UNSAFE_GAP_RULES } from './unsafeGaps.js';

export class TransitionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TransitionError';
  }
}

const ACCEPTANCE_ENDS: readonly EndsOn[] = ['owner_acceptance', 'merge_or_acceptance'];

/** The state is one comment, so it keeps only this many recorded gaps (the newest). */
export const MAX_GAPS = 20;

/** The state is one comment, so it keeps only this many gate runs (the newest). */
export const MAX_GATES = 10;

/** The state is one comment, so it keeps only this many blocked periods (the newest). */
export const MAX_BLOCKED_PERIODS = 20;

export function newTask(input: {
  issue: number;
  type: TaskTypeDef;
  summary: string;
  now: string;
  /** The task waits in Backlog until a phase is started, instead of starting at intake. */
  backlog?: boolean;
}): TaskState {
  const backlog = input.backlog === true;
  return {
    schema: 1,
    issue: input.issue,
    type: input.type.id,
    status: backlog ? 'backlog' : 'in_progress',
    phase: 'intake',
    waitingOn: backlog ? 'none' : 'agent',
    summary: input.summary,
    currentStep: '',
    nextStep: '',
    agent: '',
    targets: [],
    pendingTargets: [],
    prs: [],
    stages: {},
    evidence: [],
    blocked: [],
    updatedAt: input.now,
  };
}

/**
 * Whether the stage `phase` of a task of `type` carries a checked Ready block: the `planning` phase
 * of a type with a commitment point (which only exists with `flow`). The plan of such a type is
 * checked when it is published, and the checked record is stored with the revision.
 */
export function carriesReady(type: TaskTypeDef, phase: Phase): boolean {
  return phase === 'planning' && type.commitment === true;
}

/**
 * True while the task's phase is in the type's list and not after `planning`: the work the
 * commitment point stands in front of. False for a type without `planning`, and for a phase the
 * type does not list (it counts as past the commitment point).
 */
export function beforeCommitment(state: Pick<TaskState, 'phase'>, type: TaskTypeDef): boolean {
  const planning = type.phases.indexOf('planning');
  const phase = type.phases.indexOf(state.phase);
  return planning >= 0 && phase >= 0 && phase <= planning;
}

/** The task's plan is approved and the task was not pulled yet, while it is before the commitment point: it waits for `sdlc task pull`, whatever its status says. */
export function awaitsPull(state: Pick<TaskState, 'phase' | 'pulledAt' | 'stages'>, type: TaskTypeDef): boolean {
  return (
    type.commitment === true &&
    state.pulledAt === undefined &&
    beforeCommitment(state, type) &&
    state.stages.planning?.approval !== undefined
  );
}

/**
 * Whether the task is Ready but its plan has no checked Ready block: a task of a type with a commitment
 * point whose plan was approved before `flow` was configured, or before the block existed. Such a plan is
 * no commitment: the pull queue leaves the task out, and a pull refuses it until the plan is published again.
 * False for a type that is not known.
 */
export function lacksReadyBlock(state: TaskState, type: TaskTypeDef | undefined): boolean {
  return state.status === 'ready' && type?.commitment === true && state.stages.planning?.ready === undefined;
}

/**
 * What to do with a plan that has no checked Ready block: the one guidance every hint gives where it would
 * otherwise say to pull the task, as a pull of it is refused.
 */
export const noReadyBlockHint = (issue: number): string =>
  `#${issue}'s plan has no checked Ready block: publish it again with "sdlc stage publish ${issue} planning --file <f> --needs-approval" and get the owner's approval`;

/**
 * Whether a task waits for the pull but its plan has no checked Ready block, so a pull of it is refused:
 * the hints that would say to pull it say to publish the plan again instead. Unlike `lacksReadyBlock`
 * it holds whatever the status says (Paused, In progress), as `awaitsPull` does.
 */
const awaitsPullWithoutBlock = (state: TaskState, type: TaskTypeDef): boolean =>
  awaitsPull(state, type) && state.stages.planning?.ready === undefined;

/**
 * Refuses a task of a type with a commitment point that is still before it and was never pulled:
 * its next step into implementation (a later phase, a review handoff) waits for `sdlc task pull`.
 */
function assertPulled(state: TaskState, type: TaskTypeDef): void {
  if (type.commitment === true && state.pulledAt === undefined && beforeCommitment(state, type)) {
    throw new TransitionError(
      awaitsPullWithoutBlock(state, type)
        ? noReadyBlockHint(state.issue)
        : `#${state.issue} has not been pulled: an approved plan makes it Ready, then run "sdlc task pull ${state.issue}"`,
    );
  }
}

/** True when `later` is strictly after `earlier`; false if either is not a parseable date. */
export function isAfter(later: string, earlier: string): boolean {
  const a = Date.parse(later);
  const b = Date.parse(earlier);
  return !Number.isNaN(a) && !Number.isNaN(b) && a > b;
}

/** Milliseconds for ordering gaps; an unreadable `at` sorts as the oldest. */
function gapTime(gap: Gap): number {
  const time = Date.parse(gap.at);
  return Number.isNaN(time) ? Number.NEGATIVE_INFINITY : time;
}

/**
 * Merges `incoming` gaps into `existing`: one entry per rule and text (the one with the newest
 * `at`; the later one wins a tie), oldest first, only the newest `MAX_GAPS` kept.
 */
function mergeGaps(existing: readonly Gap[], incoming: readonly Gap[]): Gap[] {
  const newest = new Map<string, Gap>();
  for (const gap of [...existing, ...incoming]) {
    const key = JSON.stringify([gap.rule, gap.text]);
    const seen = newest.get(key);
    if (!seen || gapTime(gap) >= gapTime(seen)) newest.set(key, { ...gap });
  }
  const merged = [...newest.values()].sort((a, b) => gapTime(a) - gapTime(b));
  return merged.slice(-MAX_GAPS);
}

/**
 * The new `lastUnsafeGapAt`: the newest `at` of `previous` and the unblocked gaps of an unsafe rule in `incoming`, or
 * `undefined` when there is none. A time that cannot be read is kept over any other (the first one met, `previous`
 * first), so a date that cannot be ordered never clears the owner gate.
 */
function newestUnsafeGapAt(previous: string | undefined, incoming: readonly Gap[]): string | undefined {
  const times = [
    ...(previous === undefined ? [] : [previous]),
    ...incoming.filter(gap => !gap.blocked && UNSAFE_GAP_RULES.has(gap.rule)).map(gap => gap.at),
  ];
  const unreadable = times.find(at => Number.isNaN(Date.parse(at)));
  if (unreadable !== undefined) return unreadable;
  return times.reduce<string | undefined>((newest, at) => (newest === undefined || isAfter(at, newest) ? at : newest), undefined);
}

/** De-duplicated concatenation, keeping first-seen order. */
function union(...lists: readonly string[][]): string[] {
  return [...new Set(lists.flat())];
}

/**
 * Publishing this phase publishes the task's result: always for `delivery`, and for acceptance
 * types also the phase directly before `delivery` (e.g. an analysis report, a spike's findings).
 */
function publishesResult(type: TaskTypeDef, phase: Phase): boolean {
  if (phase === 'delivery') return true;
  if (!ACCEPTANCE_ENDS.includes(type.endsOn)) return false;
  const delivery = type.phases.indexOf('delivery');
  return delivery > 0 && type.phases[delivery - 1] === phase;
}

function upsertPr(state: TaskState, number: number, fields: Omit<PrRecord, 'number'>): void {
  const existing = state.prs.find(pr => pr.number === number);
  if (existing) {
    Object.assign(existing, fields);
  } else {
    state.prs.push({ number, ...fields });
  }
}

/** After a reopen, an owner action that ends the task must be newer than the reopen itself. */
function requireNewerThanReopen(state: TaskState, approval: Approval, action: string): void {
  if (state.reopenedAt && !isAfter(approval.at, state.reopenedAt)) {
    throw new TransitionError(`${action} at ${approval.at} is not newer than the reopen at ${state.reopenedAt}`);
  }
}

/** The events that record an owner decision. */
export type ApprovalEvent = Extract<TaskEvent, { kind: 'stage_approved' | 'accepted' | 'confirmed_ran' | 'cancelled' }>;

/**
 * Throws `TransitionError` unless the owner decision in `event` is newer than what it acts on: the
 * published stage (`stage_approved`, which also needs the stage to be published), the published
 * result (`accepted`, which also needs a result) and, for decisions that end the task, the last
 * reopen. The one timing check for `applyEvent` and for owner comments read from GitHub.
 */
export function assertApprovalTiming(state: TaskState, event: ApprovalEvent): void {
  const { approval } = event;
  switch (event.kind) {
    case 'stage_approved': {
      const publishedAt = state.stages[event.phase]?.publishedAt;
      if (!publishedAt) {
        throw new TransitionError(`stage "${event.phase}" has not been published, nothing to approve`);
      }
      if (!isAfter(approval.at, publishedAt)) {
        throw new TransitionError(
          `approval at ${approval.at} is not newer than stage "${event.phase}" published at ${publishedAt}`,
        );
      }
      return;
    }
    case 'accepted':
      if (!state.resultPublishedAt) {
        throw new TransitionError('cannot accept: no result has been published');
      }
      if (!isAfter(approval.at, state.resultPublishedAt)) {
        throw new TransitionError(
          `acceptance at ${approval.at} is not newer than the result published at ${state.resultPublishedAt}`,
        );
      }
      requireNewerThanReopen(state, approval, 'acceptance');
      return;
    case 'confirmed_ran':
      requireNewerThanReopen(state, approval, 'confirmation');
      return;
    case 'cancelled':
      requireNewerThanReopen(state, approval, 'cancellation');
      return;
  }
}

function complete(state: TaskState, approval?: Approval): void {
  state.status = 'done';
  state.outcome = 'completed';
  state.waitingOn = 'none';
  if (approval) state.outcomeApproval = { ...approval };
}

/** Events that record work on a task, which a task still waiting in Backlog has not started. */
const NEEDS_A_STARTED_TASK: ReadonlySet<TaskEvent['kind']> = new Set<TaskEvent['kind']>([
  'stage_published',
  'review_handoff',
  'evidence_added',
]);

/** Events that would pull a task back out of `awaiting_deployment` or start new work on it. */
const BLOCKED_WHILE_AWAITING_DEPLOYMENT: ReadonlySet<TaskEvent['kind']> = new Set<TaskEvent['kind']>([
  'phase_started',
  'stage_published',
  'stage_approved',
  'evidence_added',
  'review_handoff',
  'auto_merge_enabled',
  'gate_recorded',
]);

function assertNever(event: never): never {
  throw new TransitionError(`unknown event: ${JSON.stringify(event)}`);
}

/**
 * Records what the move from `before` to `after` means for flow numbers, with the event's own `now` (never a
 * wall clock): `doneAt` when the task ends and not when it is open again, and the blocked periods when the
 * status enters or leaves `blocked`. The state is the only record, so every transition goes through this.
 * A state without `blocked` (written before the field existed) records nothing about blocking. `after` is not
 * changed; the result shares nothing with it that this function writes.
 */
export function recordFlow(before: TaskState, after: TaskState, now: string): TaskState {
  const result: TaskState = { ...after };

  if (after.status !== 'done') delete result.doneAt;
  else if (before.status !== 'done') result.doneAt = now;

  if (before.blocked === undefined || after.blocked === undefined) return result;

  const periods = after.blocked.map(period => ({ ...period }));
  if (before.status !== 'blocked' && after.status === 'blocked') {
    periods.push({ from: now, waitingOn: after.waitingOn });
  } else if (before.status === 'blocked' && after.status !== 'blocked') {
    const open = periods.filter(period => period.to === undefined).at(-1);
    if (open) open.to = now;
  }

  let droppedMs = 0;
  let dropped = false;
  // The oldest closed periods go first; the open one (always the newest) is never dropped.
  while (periods.length > MAX_BLOCKED_PERIODS) {
    const oldest = periods.findIndex(period => period.to !== undefined);
    if (oldest < 0) break;
    const [gone] = periods.splice(oldest, 1);
    const length = periodMs(gone);
    if (length === undefined) {
      // A length that cannot be read is unknown, never 0: the task no longer knows its time blocked, and
      // without `blocked` nothing more is recorded about blocking for it.
      delete result.blocked;
      delete result.blockedMs;
      return result;
    }
    droppedMs += length;
    dropped = true;
  }
  result.blocked = periods;
  if (dropped) result.blockedMs = (after.blockedMs ?? 0) + droppedMs;
  return result;
}

/** The length of a closed period in milliseconds; `undefined` when a time cannot be read. A period that runs backwards counts 0. */
function periodMs(period: BlockedPeriod): number | undefined {
  if (period.to === undefined) return undefined;
  const length = Date.parse(period.to) - Date.parse(period.from);
  return Number.isNaN(length) ? undefined : Math.max(0, length);
}

/**
 * The revocation of `kind` evidence for the commit `head` that `state` holds, if any. A commit is compared without
 * regard to case, and the oldest entry is the one that counts.
 */
export function revokedEntry(state: TaskState, kind: HeadEvidenceKind, head: string): RevokedEvidence | undefined {
  const wanted = head.toLowerCase();
  return state.revoked?.find(entry => entry.kind === kind && entry.head.toLowerCase() === wanted);
}

/**
 * Applies one event and returns a new state; `state` is never mutated. Throws `TransitionError`
 * when the event is not valid for the current state or task type. The new state carries the flow
 * record of the move (`recordFlow`).
 */
export function applyEvent(state: TaskState, event: TaskEvent, type: TaskTypeDef, now: string): TaskState {
  return recordFlow(state, transition(state, event, type, now), now);
}

/** The transition itself: the state after `event`, before the flow record is added. */
function transition(state: TaskState, event: TaskEvent, type: TaskTypeDef, now: string): TaskState {
  // A gap is a note about the task, not work on it: it is recorded in any status (an edit on a done task is a gap).
  if (
    state.status === 'done' &&
    event.kind !== 'reopened' &&
    event.kind !== 'checkpoint' &&
    event.kind !== 'gap_recorded'
  ) {
    throw new TransitionError(`cannot apply "${event.kind}" to a done task`);
  }
  if (state.status === 'awaiting_deployment' && BLOCKED_WHILE_AWAITING_DEPLOYMENT.has(event.kind)) {
    throw new TransitionError(`cannot apply "${event.kind}" while awaiting deployment`);
  }
  if (state.status === 'backlog' && NEEDS_A_STARTED_TASK.has(event.kind)) {
    throw new TransitionError(
      `#${state.issue} is in Backlog: start a phase first with "sdlc stage start ${state.issue} <phase>"`,
    );
  }

  const next = structuredClone(state);

  switch (event.kind) {
    case 'phase_started': {
      const target = type.phases.indexOf(event.phase);
      if (target < 0) {
        throw new TransitionError(`phase "${event.phase}" is not part of task type "${type.id}"`);
      }
      const current = type.phases.indexOf(state.phase);
      if (current >= 0 && target < current) {
        throw new TransitionError(`cannot go back from phase "${state.phase}" to "${event.phase}"`);
      }
      if (type.commitment === true && state.status === 'ready') {
        throw new TransitionError(
          lacksReadyBlock(state, type)
            ? noReadyBlockHint(state.issue)
            : `#${state.issue} is Ready: pull it with "sdlc task pull ${state.issue}", or publish its plan again`,
        );
      }
      // Whatever the status says (Paused, Blocked, In progress), an approved plan that was not pulled waits for the pull.
      if (awaitsPull(state, type)) {
        throw new TransitionError(
          awaitsPullWithoutBlock(state, type)
            ? noReadyBlockHint(state.issue)
            : `#${state.issue} has an approved plan and has not been pulled: a phase cannot be started before "sdlc task pull ${state.issue}"; publish its plan again to change the plan`,
        );
      }
      if (target > type.phases.indexOf('planning')) assertPulled(state, type);
      next.phase = event.phase;
      next.status = 'in_progress';
      next.waitingOn = 'agent';
      break;
    }

    case 'stage_published': {
      if (!type.phases.includes(event.phase)) {
        throw new TransitionError(`phase "${event.phase}" is not part of task type "${type.id}"`);
      }
      // The plan of a type with a commitment point carries the checked Ready block: the stage stores it, and a pull needs it.
      const { ready } = event;
      const storesReady = carriesReady(type, event.phase);
      if (storesReady && ready === undefined) {
        throw new TransitionError(
          `the plan of #${state.issue} needs its checked sdlc-ready block: publish it with "sdlc stage publish ${state.issue} planning", which checks the block`,
        );
      }
      const revision = (next.stages[event.phase]?.revision ?? 0) + 1;
      // A new revision drops the previous approval and block: they belong to a result that no longer stands.
      next.stages[event.phase] = {
        revision,
        publishedAt: now,
        ...(storesReady && ready !== undefined && { ready: structuredClone(ready) }),
      };
      if (event.needsApproval) {
        next.status = 'paused';
        next.waitingOn = 'owner';
      } else if (state.status === 'ready' && event.phase === 'planning') {
        // A new plan revision dropped the plan's approval, so the task is no longer Ready. Another phase leaves it Ready.
        next.status = 'in_progress';
        next.waitingOn = 'agent';
      }
      if (publishesResult(type, event.phase)) {
        next.resultPublishedAt = now;
      }
      break;
    }

    case 'stage_approved': {
      assertApprovalTiming(state, event);
      const stage = next.stages[event.phase];
      if (!stage) throw new TransitionError(`stage "${event.phase}" has not been published, nothing to approve`);
      stage.approval = { ...event.approval };
      // Any approval can make a task Ready, once its plan is approved: while it is before the commitment point and not pulled.
      const ready = awaitsPull(next, type);
      next.status = ready ? 'ready' : 'in_progress';
      next.waitingOn = ready ? 'none' : 'agent';
      break;
    }

    case 'evidence_added': {
      // A commit that got a "changes" verdict never gets that kind of evidence again, whichever route records it.
      if ((event.evidenceKind === 'review' || event.evidenceKind === 'security') && event.head !== undefined) {
        const verdict = revokedEntry(state, event.evidenceKind, event.head);
        if (verdict !== undefined) {
          throw new TransitionError(
            `commit ${shortSha(event.head)} got a "changes" verdict (${verdict.reason}); push a fix and have the new head reviewed`,
          );
        }
      }
      next.evidence.push({
        kind: event.evidenceKind,
        ref: event.ref,
        at: now,
        ...(event.head !== undefined && { head: event.head }),
      });
      break;
    }

    case 'evidence_revoked': {
      // Every record of that kind for that commit goes, so an old kit that does not read `revoked` still finds none.
      const head = event.head.toLowerCase();
      const recorded = next.evidence.length;
      next.evidence = next.evidence.filter(
        record => record.kind !== event.evidenceKind || record.head?.toLowerCase() !== head,
      );
      // A commit is revoked once for each kind: the first entry stays, with its time and its reason, so a repeated
      // command cannot grow the state comment. When nothing else changed, the state stays as it is, `updatedAt` too.
      if (revokedEntry(state, event.evidenceKind, event.head) !== undefined) {
        if (next.evidence.length === recorded) return next;
        break;
      }
      next.revoked = [...(next.revoked ?? []), { kind: event.evidenceKind, head: event.head, at: now, reason: event.reason }];
      break;
    }

    case 'review_handoff': {
      assertPulled(state, type);
      const have = new Set(next.evidence.map(e => e.kind));
      const missing = type.requiresBeforeReview.filter(kind => !have.has(kind));
      if (missing.length > 0) {
        throw new TransitionError(`missing evidence: ${missing.join(', ')}`);
      }
      const targets = union(next.targets, event.targets);
      if (type.targetsRequired && event.scope === 'final' && targets.length === 0) {
        throw new TransitionError(`task type "${type.id}" requires at least one target for a final review handoff`);
      }
      upsertPr(next, event.pr, { scope: event.scope });
      next.targets = targets;
      next.phase = 'review';
      next.status = 'in_review';
      next.waitingOn = 'owner';
      break;
    }

    case 'auto_merge_enabled': {
      const pr = next.prs.find(record => record.number === event.pr);
      if (!pr) throw new TransitionError(`PR #${event.pr} is not handed over on #${state.issue}`);
      pr.autoMergeHead = event.head;
      pr.autoMergeAt = now;
      // Auto-merge is on: the task waits on GitHub's required checks, not on the owner. The status stays.
      next.waitingOn = 'external';
      break;
    }

    case 'pr_merged': {
      const autoMerged = state.prs.some(pr => pr.number === event.pr && pr.autoMergeHead !== undefined);
      upsertPr(next, event.pr, { scope: event.scope, mergeSha: event.mergeSha });
      next.targets = union(next.targets, event.targets ?? []);
      if (event.scope === 'final') next.finalMergedAt = now;
      // A partial PR that `sdlc merge` turned auto-merge on for is merged: the task stays in progress and no longer
      // waits on GitHub, the agent carries on. While awaiting deployment it waits on the deployment, not on this PR.
      if (event.scope === 'partial' && autoMerged && state.status !== 'awaiting_deployment' && next.waitingOn === 'external') {
        next.waitingOn = 'agent';
      }
      // While awaiting deployment a merge is only recorded: it must not reset pending targets.
      if (event.scope === 'partial' || state.status === 'awaiting_deployment') break;

      next.phase = 'delivery';
      switch (type.endsOn) {
        case 'merge':
        case 'merge_or_acceptance':
          complete(next);
          break;
        case 'deploy':
          // Nothing could ever complete the task: refuse, so the merge is picked up once targets exist.
          if (next.targets.length === 0) {
            throw new TransitionError(
              `no targets declared on PR #${event.pr}; add a Targets: line or run review handoff --targets`,
            );
          }
          next.status = 'awaiting_deployment';
          next.pendingTargets = [...next.targets];
          next.waitingOn = 'external';
          break;
        case 'owner_acceptance':
          // The merged report is the result the owner accepts, unless one was published earlier.
          next.resultPublishedAt ??= now;
          next.status = 'paused';
          next.waitingOn = 'owner';
          break;
        case 'owner_confirmation':
          next.status = 'paused';
          next.waitingOn = 'owner';
          break;
        default:
          assertNever(type.endsOn);
      }
      break;
    }

    case 'targets_deployed': {
      if (next.status !== 'awaiting_deployment') {
        throw new TransitionError(`targets can only be deployed while awaiting deployment, not "${next.status}"`);
      }
      const deployed = new Set(event.targets);
      next.pendingTargets = next.pendingTargets.filter(target => !deployed.has(target));
      next.deliveredBy = union(next.deliveredBy ?? [], event.deploymentUrls);
      if (next.pendingTargets.length === 0) complete(next);
      break;
    }

    case 'accepted': {
      if (!ACCEPTANCE_ENDS.includes(type.endsOn)) {
        throw new TransitionError(`task type "${type.id}" does not end on owner acceptance`);
      }
      assertApprovalTiming(state, event);
      complete(next, event.approval);
      break;
    }

    case 'confirmed_ran': {
      if (type.endsOn !== 'owner_confirmation') {
        throw new TransitionError(`task type "${type.id}" does not end on owner confirmation`);
      }
      if (!next.finalMergedAt) {
        throw new TransitionError('cannot confirm: the final PR has not been merged');
      }
      assertApprovalTiming(state, event);
      complete(next, event.approval);
      break;
    }

    case 'cancelled': {
      assertApprovalTiming(state, event);
      next.status = 'done';
      next.outcome = 'cancelled';
      next.cancelReason = event.reason;
      next.outcomeApproval = { ...event.approval };
      next.pendingTargets = [];
      next.waitingOn = 'none';
      break;
    }

    case 'reopened': {
      if (state.status !== 'done') {
        throw new TransitionError(`only a done task can be reopened, not "${state.status}"`);
      }
      // An accepted result must not be able to re-close the task with the same approval.
      if (state.outcome === 'completed') delete next.resultPublishedAt;
      delete next.outcome;
      delete next.cancelReason;
      delete next.outcomeApproval;
      delete next.finalMergedAt;
      delete next.pulledAt;
      // Approvals were for the work before the reopen; each stage must be approved again.
      for (const stage of Object.values(next.stages)) if (stage) delete stage.approval;
      // The plan was checked for the work before the reopen: it must be published, and checked, again.
      if (next.stages.planning) delete next.stages.planning.ready;
      // Back to the start so work can resume at any phase; owner actions must now postdate the reopen.
      next.phase = type.phases[0];
      next.reopenedAt = now;
      next.status = 'in_progress';
      next.waitingOn = 'agent';
      break;
    }

    case 'task_pulled': {
      if (type.commitment !== true) {
        throw new TransitionError(
          `task type "${type.id}" has no commitment point: start its phases with "sdlc stage start"`,
        );
      }
      if (state.pulledAt !== undefined) throw new TransitionError(`#${state.issue} was pulled already`);
      if (!awaitsPull(state, type)) {
        throw new TransitionError(`#${state.issue} is not Ready: its plan needs the owner's approval first`);
      }
      // A Paused or Blocked task keeps its approved plan but is not ready to be taken on: the pull waits for Ready or In progress.
      if (state.status !== 'ready' && state.status !== 'in_progress') {
        throw new TransitionError(
          `#${state.issue} is ${STATUS_LABELS[state.status]}, not Ready: it can be pulled once it is Ready or In progress again`,
        );
      }
      // The plan was approved, but only a plan with a checked Ready block is a commitment: one approved before `flow` has none.
      if (state.stages.planning?.ready === undefined) {
        throw new TransitionError(
          `#${state.issue} has no checked Ready block in its plan: publish the plan again (sdlc stage publish ${state.issue} planning --file <f> --needs-approval) and get the owner's approval`,
        );
      }
      // The pull starts the phase after `planning`; a type that ends on `planning` stays in it.
      next.phase = type.phases.at(type.phases.indexOf('planning') + 1) ?? state.phase;
      next.pulledAt = now;
      next.status = 'in_progress';
      next.waitingOn = 'agent';
      if (event.agent !== undefined) next.agent = event.agent;
      break;
    }

    case 'checkpoint': {
      // A task that waits in Backlog or Ready leaves it by its own events (a phase start, the pull), not by a checkpoint.
      const parked = state.status === 'backlog' || state.status === 'ready';
      if (parked && (event.status !== undefined || event.waitingOn !== undefined)) {
        const where = state.status === 'backlog' ? 'in Backlog' : 'Ready';
        throw new TransitionError(
          `#${state.issue} is ${where}: a checkpoint cannot change its status or who it waits on`,
        );
      }
      if (event.currentStep !== undefined) next.currentStep = event.currentStep;
      if (event.nextStep !== undefined) next.nextStep = event.nextStep;
      if (event.agent !== undefined) next.agent = event.agent;
      // Terminal and externally-driven statuses are owned by their own events, not by checkpoints.
      if (next.status !== 'done' && next.status !== 'awaiting_deployment') {
        if (event.waitingOn !== undefined) next.waitingOn = event.waitingOn;
        if (event.status !== undefined) next.status = event.status;
      }
      break;
    }

    case 'gap_recorded': {
      next.gaps = mergeGaps(state.gaps ?? [], event.gaps);
      const unsafeAt = newestUnsafeGapAt(state.lastUnsafeGapAt, event.gaps);
      if (unsafeAt !== undefined) next.lastUnsafeGapAt = unsafeAt;
      // A note is not work on the task: `updatedAt` stays, so a flush of old gaps never makes a stale task look fresh.
      return next;
    }

    case 'gate_recorded': {
      const { record } = event;
      const head = record.head.toLowerCase();
      // The run on the same commit is replaced, not kept beside the new one; the newest goes last.
      const others = (next.gates ?? []).filter(entry => entry.gate !== record.gate || entry.head.toLowerCase() !== head);
      const entry = { ...record, scopes: [...record.scopes], levels: [...record.levels], at: now };
      next.gates = [...others, entry].slice(-MAX_GATES);
      break;
    }

    default:
      return assertNever(event);
  }

  next.updatedAt = now;
  return next;
}
