import { foldPath, isOwnerMergePath } from '../hooks/policy.js';
import { taskGateProblem } from './gate.js';
import { compileGlob, GlobError } from './glob.js';
import { isAfter } from './stateMachine.js';
import { shortSha } from './text.js';
import type { EvidenceRecord, Gap, HeadEvidenceKind, MergeMethod, MergeSettings, TaskState } from './types.js';
import { UNSAFE_GAP_RULES } from './unsafeGaps.js';

export { UNSAFE_GAP_RULES } from './unsafeGaps.js';

/** A message names at most this many files; the rest are counted. */
const MAX_LISTED_FILES = 8;

/** Whether `at` is a date that can be ordered against another. */
const readable = (at: string): boolean => !Number.isNaN(Date.parse(at));

/**
 * The unblocked gaps of the unsafe rules recorded after the plan was approved, as recorded (oldest first). A gap that
 * was blocked did not happen, so it does not count. A task with no plan approval (a type without a `planning` phase)
 * counts every such gap on the task. A gap is also counted when its time, or the time of the approval, cannot be read:
 * a date that cannot be ordered must never clear the owner gate. A gap at the very moment of the approval is not after it.
 */
export function gapsSincePlan(state: TaskState): Gap[] {
  const approvedAt = state.stages.planning?.approval?.at;
  return (state.gaps ?? []).filter(
    gap =>
      !gap.blocked &&
      UNSAFE_GAP_RULES.has(gap.rule) &&
      (approvedAt === undefined || !readable(gap.at) || !readable(approvedAt) || isAfter(gap.at, approvedAt)),
  );
}

/**
 * `lastUnsafeGapAt` of the task when it counts against the plan: after the plan was approved, or with no approval, or
 * when either time cannot be read; otherwise `undefined`. It outlives the gap list, which keeps only the newest gaps.
 */
export function unsafeGapAtSincePlan(state: TaskState): string | undefined {
  const at = state.lastUnsafeGapAt;
  if (at === undefined) return undefined;
  const approvedAt = state.stages.planning?.approval?.at;
  return approvedAt === undefined || !readable(at) || !readable(approvedAt) || isAfter(at, approvedAt) ? at : undefined;
}

/**
 * Whether `file` is inside the plan's touch list: an entry matches the file as a glob (or by its name), or as a
 * directory, so `src/core` covers `src/core/a/b.ts` but not `src/core2/a.ts`.
 */
export function insideTouch(file: string, touch: readonly string[]): boolean {
  return touch.some(entry => compileGlob(entry)(file) || file.startsWith(`${entry}/`));
}

/**
 * A glob as folded names are compared: Unicode form (NFKC), then upper and lower case, as `foldPath` does for a path. Path
 * normalisation is left out: the glob matcher takes `.` and `..` segments as ordinary characters, and a glob is checked
 * for slashes and backslashes when it is compiled.
 */
const foldGlob = (glob: string): string => glob.normalize('NFKC').toUpperCase().toLowerCase();

/**
 * The files that match at least one of the globs, as given and in the order given, each once. A file matches when a glob
 * matches the path as it is, or when the folded glob matches the folded path (`foldPath`): the risk and security paths
 * are about the files a pull request changes, and a macOS or Windows checkout writes `Package.json` or `src/Hooks/x.ts`
 * onto `package.json` or `src/hooks/x.ts`. Folding only adds matches. A glob that cannot be compiled once folded (a
 * look-alike of a brace, say) only keeps its literal matcher.
 */
export function matchingFiles(files: readonly string[], globs: readonly string[]): string[] {
  const matchers = globs.map(glob => compileGlob(glob));
  const folded = globs.flatMap(glob => {
    try {
      return [compileGlob(foldGlob(glob))];
    } catch (error) {
      if (error instanceof GlobError) return [];
      throw error;
    }
  });
  return files.filter(file => {
    if (matchers.some(matches => matches(file))) return true;
    const key = foldPath(file);
    return folded.some(matches => matches(key));
  });
}

/** The newest evidence of `kind` that was recorded for the commit `head` (case-insensitive), or `undefined`. */
export function findHeadEvidence(state: TaskState, kind: HeadEvidenceKind, head: string): EvidenceRecord | undefined {
  const wanted = head.toLowerCase();
  // The newest record goes last; the lib target has no `findLast`.
  for (let i = state.evidence.length - 1; i >= 0; i -= 1) {
    const record = state.evidence[i]!;
    if (record.kind === kind && record.head?.toLowerCase() === wanted) return record;
  }
  return undefined;
}

/** The files for a message: the first eight, then `and N more`. */
function listFiles(files: readonly string[]): string {
  if (files.length <= MAX_LISTED_FILES) return files.join(', ');
  return `${files.slice(0, MAX_LISTED_FILES).join(', ')} and ${files.length - MAX_LISTED_FILES} more`;
}

export interface MergeGateInput {
  state: TaskState;
  issue: number;
  pr: number;
  /** Full sha of the PR head the gates are checked at. */
  head: string;
  /** Every path the PR changes; a rename lists both its old and its new path. */
  files: readonly string[];
  riskPaths: readonly string[];
  securityPaths: readonly string[];
}

export interface MergeGateResult {
  /** What the agent can still do itself, in gate order: gate run, review, security evidence, touch list. */
  missing: string[];
  /** What only the owner can clear: files always the owner's merge, risk paths touched, gaps since the plan. */
  owner: string[];
}

/**
 * Checks the merge gates of a PR at its head. Pure: it reads nothing and writes nothing.
 *
 * `missing` (the agent's to fix, in this order): a passed `task` gate run at the head; review evidence for the head;
 * security evidence for the head when the PR touches a security path; every changed file inside the plan's touch list
 * (skipped when the plan has no Ready record). `owner` (not the agent's to clear): the PR changes a file that is
 * always the owner's merge (`isOwnerMergePath`: the config, `.sdlc/`, the harness settings, the workflows); the PR
 * touches a risk path; an unsafe gap was recorded since the plan was approved (one listed in `gaps`, or one only
 * `lastUnsafeGapAt` still remembers). A merge goes ahead only when both lists are empty.
 */
export function checkMergeGates(input: MergeGateInput): MergeGateResult {
  const { state, issue, pr, head, files, riskPaths, securityPaths } = input;
  const sha = shortSha(head);
  const missing: string[] = [];
  const owner: string[] = [];

  const gate = taskGateProblem(state, head);
  if (gate !== undefined) missing.push(`${gate}: run "sdlc gate run --task ${issue}" at the PR head`);

  if (findHeadEvidence(state, 'review', head) === undefined) {
    // The newest review evidence that was bound to a commit; one for another head is not a review of this one.
    const last = state.evidence.filter(record => record.kind === 'review' && record.head !== undefined).at(-1);
    const hint = last?.head === undefined ? '' : ` (the last one is for ${shortSha(last.head)})`;
    missing.push(
      `no review evidence for ${sha}: a reviewer that wrote none of the code reviews the whole branch, then ` +
        `"sdlc evidence add ${issue} --kind review --pr ${pr} --ref <link>"${hint}`,
    );
  }

  const security = matchingFiles(files, securityPaths);
  if (security.length > 0 && findHeadEvidence(state, 'security', head) === undefined) {
    missing.push(
      `PR #${pr} touches security paths (${listFiles(security)}) and has no security evidence for ${sha}: ` +
        `"sdlc evidence add ${issue} --kind security --pr ${pr} --ref <link>"`,
    );
  }

  const ready = state.stages.planning?.ready;
  if (ready !== undefined) {
    const outside = files.filter(file => !insideTouch(file, ready.touch));
    if (outside.length > 0) {
      missing.push(
        `files outside the plan's touch list: ${listFiles(outside)}; escalate with "sdlc task block ${issue} --question ..."`,
      );
    }
  }

  const ownerFiles = files.filter(file => isOwnerMergePath(file));
  if (ownerFiles.length > 0) owner.push(`PR #${pr} changes files only the owner merges: ${listFiles(ownerFiles)}`);

  const risky = matchingFiles(files, riskPaths);
  if (risky.length > 0) owner.push(`PR #${pr} touches risk paths: ${listFiles(risky)}`);

  const gaps = gapsSincePlan(state);
  const stickyAt = unsafeGapAtSincePlan(state);
  if (gaps.length > 0) {
    owner.push(`gaps since the plan was approved: ${gaps.map(gap => `${gap.rule} at ${gap.at}`).join(', ')}`);
  } else if (stickyAt !== undefined) {
    // The gap itself was pushed out of the capped list by later ones; the time it was recorded at was kept.
    owner.push(`an unsafe gap was recorded at ${stickyAt}, after the plan was approved; it is no longer among the task's last gaps`);
  }

  return { missing, owner };
}

/**
 * The `unreadable` entries that start with one of `prefixes`; all of them when none does, so a reason is never lost;
 * `no reason given` when there is none at all, so the message never shows empty parentheses.
 */
function reasons(settings: MergeSettings, prefixes: readonly string[]): string {
  const own = settings.unreadable.filter(entry => prefixes.some(prefix => entry.startsWith(prefix)));
  const shown = own.length > 0 ? own : settings.unreadable;
  return shown.length > 0 ? shown.join(', ') : 'no reason given';
}

/**
 * Why the repository is not set up for an agent to turn auto-merge on, as one message per problem, or `[]`. A setting
 * that could not be read (`undefined`) is a problem of its own, never taken as fine: auto-merge on a branch with no
 * required status check merges at once.
 */
export function mergeSettingProblems(settings: MergeSettings, branch: string): string[] {
  const problems: string[] = [];

  if (settings.branchProtected === undefined) {
    problems.push(`cannot confirm that "${branch}" is protected (${reasons(settings, ['branch ('])})`);
  } else if (!settings.branchProtected) {
    problems.push(`"${branch}" is not protected`);
  }

  // The count is the larger of the readable sources, so a source that could not be read may still hold a check.
  const checksUnreadable = settings.unreadable.some(entry => entry.startsWith('branch protection (') || entry.startsWith('rulesets ('));
  if (settings.requiredChecks === undefined || (settings.requiredChecks === 0 && checksUnreadable)) {
    problems.push(
      `cannot confirm a required status check on "${branch}" (${reasons(settings, ['branch protection (', 'rulesets ('])}), ` +
        'so auto-merge could merge at once',
    );
  } else if (settings.requiredChecks === 0) {
    problems.push(`"${branch}" has no required status check, so auto-merge would merge at once`);
  }

  if (settings.allowAutoMerge === undefined) problems.push('cannot read "Allow auto-merge" from the repository settings');
  else if (!settings.allowAutoMerge) problems.push('"Allow auto-merge" is off in the repository settings');

  // An empty list says "no method" only when the repository was read; otherwise it says nothing at all.
  const repositoryUnreadable = settings.unreadable.some(entry => entry.startsWith('repository ('));
  if (settings.mergeMethods.length === 0) {
    if (!repositoryUnreadable) problems.push('the repository allows no merge method');
    // "Allow auto-merge" read fine, so no other line names the repository: say what could not be read.
    else if (settings.allowAutoMerge !== undefined) {
      problems.push(`cannot read the merge methods from the repository settings (${reasons(settings, ['repository ('])})`);
    }
  }

  return problems;
}

/** The merge method to use: the first of merge, squash, rebase that the repository allows. */
export function pickMergeMethod(settings: MergeSettings): MergeMethod | undefined {
  return (['merge', 'squash', 'rebase'] as const).find(method => settings.mergeMethods.includes(method));
}
