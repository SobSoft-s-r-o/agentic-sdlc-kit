import type { BoardFields } from '../core/projection.js';
import type { MergeMethod, MergeSettings, TaskState } from '../core/types.js';

/** On the issue of a task that is in Backlog; the task state is the truth, the label lets a scan leave such issues out. */
export const BACKLOG_LABEL = 'sdlc:backlog';

/** The name `BACKLOG_LABEL` has in `labels`, or `undefined`: GitHub compares label names without regard to case. */
export const backlogLabelIn = (labels: readonly string[]): string | undefined =>
  labels.find(label => label.toLowerCase() === BACKLOG_LABEL);

/** On the issue of a feature group; the member tasks are its sub-issues. */
export const GROUP_LABEL = 'sdlc:group';

/** A task as stored on the tracker: the issue plus the state read from its hidden state comment. */
export interface TrackedTask {
  issue: number;
  title: string;
  issueOpen: boolean;
  /** Why a closed issue was closed, when GitHub says; `undefined` for an open issue. */
  closeReason?: 'completed' | 'not_planned';
  /** When the issue was created (GitHub's `createdAt`, ISO 8601); left out when the read did not say. */
  issueCreatedAt?: string;
  /** When the issue was closed (GitHub's `closedAt`); only for a closed issue, and left out when the read did not say. */
  issueClosedAt?: string;
  state: TaskState;
  stateCommentId: string;
  /** The state comment's `updated_at` when read: `writeState` refuses to write over a newer one. */
  stateCommentUpdatedAt: string;
  /** The state comment's body when read: `writeState` also refuses when it differs, whatever the time says. */
  stateCommentBody: string;
  /** The names of the labels on the issue when it was read. */
  labels: string[];
}

/** The issue has no trusted state comment: it is not a tracked task (yet). */
export class NoStateCommentError extends Error {
  constructor(issue: number) {
    super(`Issue #${issue} has no state comment`);
    this.name = 'NoStateCommentError';
  }
}

/** An issue as `getIssue` reads it. */
export interface IssueInfo {
  number: number;
  title: string;
  url: string;
  open: boolean;
  /** The milestone the issue is in, when the GitHub payload says it has one. */
  milestone?: { number: number; title: string };
}

/** A milestone of the repository. */
export interface MilestoneInfo {
  number: number;
  title: string;
  state: 'open' | 'closed';
  /** The open issues (and pull requests) in the milestone, as GitHub counts them (`open_issues`). */
  openIssues: number;
  /** The closed issues (and pull requests) in the milestone, as GitHub counts them (`closed_issues`). */
  closedIssues: number;
}

/** An open pull request from a branch of this repository, as `listOpenPrsByHeadPrefix` reads it. */
export interface OpenPrInfo {
  number: number;
  url: string;
  /** The name of the head branch, without a repository prefix. */
  head: string;
  body: string;
}

/** The state comment a write expects to replace, as it was read. */
export interface ExpectedStateComment {
  id: string;
  updatedAt: string;
  /**
   * Its body. GitHub's `updated_at` has one-second resolution, so a second writer inside the same
   * second leaves id and time unchanged; comparing the body (trimmed) closes that window.
   */
  body: string;
}

/** The state comment changed between reading and writing it: re-running reads the new state. */
export class StateChangedError extends Error {
  constructor(issue: number) {
    super(`state of #${issue} changed since it was read; re-run`);
    this.name = 'StateChangedError';
  }
}

/** A `sdlc:task` issue the tool cannot read state from; `reason` says why, for the user. */
export interface UntrackedIssue {
  issue: number;
  title: string;
  /** `missing state comment`, or the message of the error from reading a corrupt state comment. */
  reason: string;
}

/** Which `sdlc:task` issues `scanTasks` reads. */
export interface ScanOptions {
  /**
   * A date (`YYYY-MM-DD`, UTC). Read every open issue, and of the closed ones only those updated on
   * or after this date. Left out, every issue is read, however long ago it was closed.
   */
  closedSince?: string;
  /** Leave out issues labelled `sdlc:backlog`, before their comments are read. */
  skipBacklog?: boolean;
}

/** The `sdlc:task` issues that were read, sorted into those with readable state and those without. */
export interface TaskScan {
  tracked: TrackedTask[];
  untracked: UntrackedIssue[];
}

export interface IssueComment {
  id: string;
  url: string;
  author: string;
  body: string;
  createdAt: string;
  /** GitHub's `updated_at`: equals `createdAt` until the comment is edited. */
  updatedAt: string;
}

export interface PrInfo {
  number: number;
  url: string;
  merged: boolean;
  mergeSha?: string;
  /** When the PR merged, ISO 8601. */
  mergedAt?: string;
  baseRef: string;
  /** The commit the PR's branch points at when it was read (`headRefOid`): what `review handoff` checks the gate against. */
  headSha: string;
  /** The name of the PR's head branch (`headRefName`), when the tracker read it. */
  headRef?: string;
  body: string;
  /**
   * When the PR body was last edited, ISO 8601 (GitHub's `lastEditedAt`); `undefined` when it never
   * was, or when the tracker could not tell. A comment older than this was made on a body that may
   * have said something else, such as another task (see `prBodyEditedAfter`).
   */
  bodyEditedAt?: string;
  /** The names of the labels on the PR when it was read (`sdlc:partial` among them, or not). */
  labels: string[];
}

/** A comment just posted: its id and GitHub's creation time. */
export interface PostedComment {
  id: string;
  createdAt: string;
}

export interface DeploymentInfo {
  id: number;
  sha: string;
  environment: string;
  /** A page a person can open: the environment URL, else the log URL, else the environment on GitHub. */
  url: string;
  createdAt: string;
}

/** A published GitHub Release: not a draft, not a prerelease. */
export interface ReleaseInfo {
  tag: string;
  /** The commit the tag points to (an annotated tag is resolved to its commit). */
  sha: string;
  /** The release page (`html_url`). */
  url: string;
  /** When the release was published, ISO 8601. */
  publishedAt: string;
}

/**
 * What `getParent` answers for an issue whose parent is in another repository (GitHub allows a parent
 * of the same owner anywhere). The parent's number there is no issue of this repository and must never
 * be compared with a local one, so it is not reported: this is.
 */
export const FOREIGN_PARENT = 'another-repository' as const;

/** The parent of an issue as `getParent` reports it: its number in this repository, or `FOREIGN_PARENT`. */
export type ParentRef = number | typeof FOREIGN_PARENT;

/**
 * The I/O boundary to the issue tracker, the project board and the repository. The production
 * implementation talks to GitHub through the `gh` CLI; tests use an in-memory fake.
 */
export interface Tracker {
  /**
   * The login the tool writes as, or `undefined` when the token may not read it (the Actions
   * `GITHUB_TOKEN`). Recorded as `by` on approvals the tool records itself.
   */
  authenticatedLogin(): Promise<string | undefined>;
  createIssue(title: string, body: string, labels: string[]): Promise<{ number: number; url: string }>;
  addToBoard(issue: number): Promise<void>;
  /**
   * `sdlc:task` issues with a readable state comment, oldest issue first. A state comment counts
   * only when its author is the tracker's own login, a configured owner or the Actions bot (any
   * letter case); of several, the one updated last is the state. Issues whose state comment is
   * missing or corrupt are skipped, never thrown on; `listUntracked` reports them.
   */
  listTrackedTasks(): Promise<TrackedTask[]>;
  /** `sdlc:task` issues with no state comment, or one that cannot be parsed, oldest issue first. */
  listUntracked(): Promise<UntrackedIssue[]>;
  /**
   * `listTrackedTasks` and `listUntracked` from one scan of the `sdlc:task` issues: all of them, or
   * with `closedSince` the open ones plus the recently closed ones (see `ScanOptions`). A scan that
   * may have missed issues because a list hit its size limit rejects instead of returning a part.
   */
  scanTasks(opts?: ScanOptions): Promise<TaskScan>;
  /** Throws `NoStateCommentError` when the issue has no state comment, and `StateCommentError` when it is corrupt. */
  getTask(issue: number): Promise<TrackedTask>;
  /** Reads one issue, tracked or not. */
  getIssue(issue: number): Promise<IssueInfo>;
  /**
   * The issue numbers of the sub-issues of `group` that are issues of this repository, ascending: a
   * feature group's members. A sub-issue in another repository is left out, as its number is no issue
   * here. Expected to list open and closed sub-issues; a list shorter than GitHub's own count for the
   * group (`sub_issues_summary.total`) rejects, as the group must not be judged on a part.
   */
  listSubIssues(group: number): Promise<number[]>;
  /**
   * The issue `issue` is a sub-issue of: its number, `FOREIGN_PARENT` when that issue is in another
   * repository, or `undefined` when `issue` has no parent.
   */
  getParent(issue: number): Promise<ParentRef | undefined>;
  /**
   * Makes `issue` a sub-issue of `group`. Does nothing when it already is one of this group; throws
   * `Error('#<issue> already belongs to group #<other>')` when it is a sub-issue of another issue of
   * this repository, and `Error('#<issue> already has a parent in another repository')` when its parent
   * is in another one.
   */
  addSubIssue(group: number, issue: number): Promise<void>;
  /** Unlinks `issue` from `group`. Does nothing when `issue` is not a sub-issue of `group`. */
  removeSubIssue(group: number, issue: number): Promise<void>;
  /** The issues labelled `sdlc:group` (`GROUP_LABEL`), open and closed, oldest issue first. */
  listGroups(): Promise<IssueInfo[]>;
  /** The milestones of the repository with their issue counts, by number: only the open ones for `'open'`, every one for `'all'`. */
  listMilestones(state: 'open' | 'all'): Promise<MilestoneInfo[]>;
  /** Creates an open milestone and returns its number. Rejects when GitHub refuses it, as for a title that exists already. */
  createMilestone(title: string): Promise<number>;
  /** Renames and/or opens or closes a milestone; a key left out stays as it is, and an empty patch changes nothing. */
  updateMilestone(number: number, patch: { title?: string; state?: 'open' | 'closed' }): Promise<void>;
  /** Puts `issue` in milestone `milestone`, or takes it out of its milestone with `null`. */
  setMilestone(issue: number, milestone: number | null): Promise<void>;
  /**
   * The open pull requests whose head branch starts with `prefix` and lives in this repository, by
   * number. A PR from a fork is left out, whatever its branch is called, and so is one whose head
   * repository is gone (a deleted fork): the branch name alone does not say whose branch it is.
   */
  listOpenPrsByHeadPrefix(prefix: string): Promise<OpenPrInfo[]>;
  /** Opens a pull request from branch `head` into `base`. Rejects when GitHub refuses it. */
  createPr(input: { head: string; base: string; title: string; body: string }): Promise<{ number: number; url: string }>;
  /** Changes the title and/or body of a pull request, or closes it; a key left out stays as it is, and an empty patch changes nothing. */
  updatePr(number: number, patch: { title?: string; body?: string; state?: 'closed' }): Promise<void>;
  /**
   * Updates the state comment in place, or posts one when there is none (or an edit is refused).
   * With `expected`, the state comment is read again first and `StateChangedError` is thrown,
   * writing nothing, unless it is still that comment with that `updated_at` and that body
   * (compared after trimming).
   */
  writeState(issue: number, state: TaskState, expected?: ExpectedStateComment): Promise<void>;
  /** Posts a comment and returns its id and the time GitHub created it. */
  postComment(issue: number, body: string): Promise<PostedComment>;
  /**
   * Lists comments oldest first. `issue` may be an issue or a pull request number: GitHub's
   * issue-comments API serves both. With `sinceIso`, only comments created after it are returned.
   */
  listComments(issue: number, sinceIso?: string): Promise<IssueComment[]>;
  setIssueOpen(issue: number, open: boolean, reason?: 'completed' | 'not_planned'): Promise<void>;
  setLabels(issue: number, add: string[], remove: string[]): Promise<void>;
  syncFields(issue: number, fields: BoardFields): Promise<void>;
  listTaskPrs(issue: number): Promise<PrInfo[]>;
  /** Reads one pull request directly (not through search); `undefined` when `pr` is not a pull request. */
  getPr(pr: number): Promise<PrInfo | undefined>;
  /**
   * Every path a pull request changes, plus the old path of a rename, each once, in GitHub's order. GitHub lists at most
   * 3,000 files of a PR: a list shorter than the PR's own file count rejects, as a PR must not be judged on a part.
   */
  listPrFiles(pr: number): Promise<string[]>;
  /**
   * What the repository allows and what the protection of its default branch requires (auto-merge, merge methods,
   * protection, required checks), read for the default branch only. A part that cannot be read is `undefined` and named
   * in `unreadable`; a failed call does not reject.
   */
  getMergeSettings(): Promise<MergeSettings>;
  /**
   * The text of the file at `path` on the repository's default branch, as GitHub holds it (not the checkout's copy);
   * `undefined` when there is no such file. Rejects on any other failure, and when GitHub does not answer with the
   * file's content (a directory, a symlink, a file too large to inline).
   */
  readDefaultBranchFile(path: string): Promise<string | undefined>;
  /**
   * Turns auto-merge on for `pr` with GitHub's `enablePullRequestAutoMerge`; answers `'enabled'`, and GitHub merges the
   * PR once the required checks pass. GitHub refuses the call when the PR's head is no longer `expectedHeadOid`, but a
   * push after auto-merge is on is not stopped: the PR then merges at the new head once its checks pass (`reconcile`
   * records that as the gap `merge-head-changed`). Only when GitHub reports that the PR can merge now (clean status)
   * does it merge it with `mergePullRequest`, for the same head, and answer `'merged'`. Any other refusal, a moved
   * head included, rejects. `expectedHeadOid` must be a full 40-digit sha and
   * `mergeMethod` a `MergeMethod`, or it rejects before any call. It asks for no admin merge and no bypass; GitHub
   * still applies the token's own rights.
   */
  enableAutoMerge(pr: number, input: { expectedHeadOid: string; mergeMethod: MergeMethod }): Promise<'enabled' | 'merged'>;
  /** Successful deployments to `environment`, newest first, at most `limit`. */
  listSuccessfulDeployments(environment: string, limit: number): Promise<DeploymentInfo[]>;
  /**
   * Published releases (no drafts, no prereleases), newest first, at most `limit`, each with its
   * tag resolved to a commit sha.
   */
  listReleases(limit: number): Promise<ReleaseInfo[]>;
  isAncestor(ancestorSha: string, descendantSha: string): Promise<boolean>;
  isOnDefaultBranch(sha: string): Promise<boolean>;
  createDeployment(input: {
    environment: string;
    sha: string;
    target: string;
    description: string;
  }): Promise<DeploymentInfo>;
}
