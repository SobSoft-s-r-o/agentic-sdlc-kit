import {
  parseStateComment,
  renderStateComment,
  STATE_MARKER,
  StateCommentError,
} from '../../src/core/stateComment.js';
import type { BoardFields } from '../../src/core/projection.js';
import { ACTIONS_BOT, trustedLogins } from '../../src/core/trust.js';
import type { MergeMethod, MergeSettings, TaskState } from '../../src/core/types.js';
import {
  backlogLabelIn,
  FOREIGN_PARENT,
  GROUP_LABEL,
  NoStateCommentError,
  StateChangedError,
  type DeploymentInfo,
  type ExpectedStateComment,
  type IssueComment,
  type IssueInfo,
  type MilestoneInfo,
  type OpenPrInfo,
  type ParentRef,
  type PostedComment,
  type PrInfo,
  type ReleaseInfo,
  type ScanOptions,
  type TrackedTask,
  type TaskScan,
  type Tracker,
  type UntrackedIssue,
} from '../../src/tracker/types.js';

export interface FakeIssue {
  number: number;
  title: string;
  body: string;
  labels: string[];
  open: boolean;
  closeReason?: 'completed' | 'not_planned';
  onBoard: boolean;
  /** The number of the milestone the issue is in, one of `FakeTracker.milestones`; left out for an issue in none. */
  milestone?: number;
  /**
   * GitHub's `updated_at`, ISO 8601. `scanTasks({ closedSince })` drops a closed issue last updated
   * before that date. Left out, the issue counts as updated just now, so only a test about the
   * lookback needs to set it. The fake never moves it on its own writes.
   */
  updatedAt?: string;
  /** GitHub's `createdAt`, ISO 8601; left out when a test does not care. It reaches `TrackedTask.issueCreatedAt`. */
  createdAt?: string;
  /** GitHub's `closedAt`, ISO 8601. It reaches `TrackedTask.issueClosedAt` for a closed issue only, as GitHub gives none for an open one. */
  closedAt?: string;
}

/**
 * A comment on an issue or pull request, keyed by its number. `updatedAt` is GitHub's `updated_at`:
 * the creation time until the comment is edited.
 */
export type FakeComment = IssueComment & { issue: number; updatedAt: string };
/**
 * A pull request linked to the task issue `issue` (the real tracker finds these by PR body); `issue` is left
 * out for a PR that is no task's, such as a release PR.
 * `labels` is left out for a PR without labels; `setLabels` on the PR's number changes it.
 * `headSha` is left out for a PR whose head commit does not matter to the test: it reads as 40 zeros.
 * `listOpenPrsByHeadPrefix` lists a PR that is not merged and not `closed`, has a `head` (the name of its head
 * branch; left out when the test does not care) and is not `fromFork` (its head branch is in another
 * repository, or in none because the fork is deleted); `getPr` reads it as `headRef`. `title` is what `updatePr` changes, as `PrInfo` has none.
 */
export type FakePr = Omit<PrInfo, 'labels' | 'headSha' | 'headRef'> & {
  issue?: number;
  labels?: string[];
  headSha?: string;
  title?: string;
  head?: string;
  fromFork?: boolean;
  closed?: boolean;
};
/** A milestone as the fake holds it; the issue counts of `MilestoneInfo` are read off the issues when it is listed. */
export type FakeMilestone = Omit<MilestoneInfo, 'openIssues' | 'closedIssues'>;
/** `target` and `description` record what `createDeployment` was given. */
export type FakeDeployment = DeploymentInfo & { target?: string; description?: string };

const CLOCK_START = Date.UTC(2026, 0, 1);
const MINUTE = 60_000;

const toPrInfo = ({
  number,
  url,
  merged,
  mergeSha,
  mergedAt,
  baseRef,
  headSha,
  body,
  bodyEditedAt,
  labels,
  head,
}: FakePr): PrInfo => ({
  number,
  url,
  merged,
  ...(mergeSha !== undefined && { mergeSha }),
  ...(mergedAt !== undefined && { mergedAt }),
  baseRef,
  headSha: headSha ?? '0'.repeat(40),
  ...(head !== undefined && { headRef: head }),
  body,
  ...(bodyEditedAt !== undefined && { bodyEditedAt }),
  labels: [...(labels ?? [])],
});

const maxOf = (numbers: number[]): number => numbers.reduce((max, n) => Math.max(max, n), 0);

/**
 * In-memory `Tracker` for tests. State is held in public fields so tests can seed and assert on
 * it directly. Task state is stored as the real hidden state comment, so the fake exercises the
 * same render/parse format as production. All timestamps come from one fake clock that advances
 * one minute per use, starting at 2026-01-01T00:01:00.000Z. As in production, only a state-marker
 * comment written by `login` (when it is defined), one of `owners` or `agents`, or the Actions bot
 * (compared case-insensitively) holds state, and when several do, the one updated last is the state;
 * anyone else's is an ordinary comment. With `login` undefined, as with the Actions `GITHUB_TOKEN`, the
 * tracker comments as the Actions bot and no state comment is trusted on its account.
 */
export class FakeTracker implements Tracker {
  issues: FakeIssue[] = [];
  /** Includes the hidden state comments, as GitHub would. */
  comments: FakeComment[] = [];
  prs: FakePr[] = [];
  /** Every entry counts as a successful deployment. */
  deployments: FakeDeployment[] = [];
  /** Every entry counts as a published release (no drafts or prereleases). */
  releases: ReleaseInfo[] = [];
  fields = new Map<number, BoardFields>();
  /**
   * The milestones, numbered by the fake from 1, apart from the issues; `FakeIssue.milestone` points at one.
   * Their issue counts are not stored: `listMilestones` works them out from the issues in each, by open or closed.
   */
  milestones: FakeMilestone[] = [];
  /** Sub-issue links: an issue's number to the number of its parent, the group it is a member of. An issue has at most one. */
  parents = new Map<number, number>();
  /**
   * Issues whose parent is in another repository (GitHub allows one of the same owner): `getParent` answers
   * `FOREIGN_PARENT` for them, and `addSubIssue` refuses them. List an issue here or in `parents`, not in
   * both. A sub-issue of a group that is in another repository is not modelled: `listSubIssues` leaves it out.
   */
  foreignParents = new Set<number>();
  /** Ancestry facts as `"<ancestorSha>><descendantSha>"` pairs; a commit is its own ancestor. */
  ancestors = new Set<string>();
  defaultBranchShas = new Set<string>();
  /** The changed paths of each PR, by PR number, for `listPrFiles`; a PR not in the map has none. */
  prFiles = new Map<number, string[]>();
  /** What `getMergeSettings` answers: a repository whose default branch is `main`, that allows auto-merge and every method, with a protected branch and one required check. */
  mergeSettings: MergeSettings = {
    allowAutoMerge: true,
    mergeMethods: ['merge', 'squash', 'rebase'],
    branchProtected: true,
    requiredChecks: 1,
    unreadable: [],
    defaultBranch: 'main',
  };
  /** The files on the default branch, by path, for `readDefaultBranchFile`; a path not in the map is no file. */
  defaultBranchFiles = new Map<string, string>();
  /** The calls of `enableAutoMerge` that GitHub would have accepted, in order. */
  autoMerges: { pr: number; expectedHeadOid: string; mergeMethod: MergeMethod }[] = [];
  /** PRs that can merge right now: `enableAutoMerge` merges them and answers `'merged'`, as GitHub does for a PR in clean status. */
  mergeNow = new Set<number>();
  /** Mutating calls that were attempted and not failed by `failNext`; reads are not counted. */
  writes = 0;
  /**
   * Author of the comments the tracker itself posts, and the answer of `authenticatedLogin`. `undefined`
   * is a token that may not read its login (the Actions `GITHUB_TOKEN`): the tracker then comments as
   * `github-actions[bot]`, and its own login vouches for no state comment.
   */
  login: string | undefined = 'sdlc-bot';
  /** The configured owners; their state comments are trusted as well. */
  owners: string[] = [];
  /** The configured agent logins; their state comments are trusted as well. */
  agents: string[] = [];

  private pendingFailures = new Map<keyof Tracker, number>();
  private concurrentWrites = new Set<number>();
  private clock = 0;
  private clockStart = CLOCK_START;

  /**
   * Makes the next `writeState` on `issue` find its state comment edited by someone else since it
   * was read (its `updatedAt` moves on), as a concurrent writer would leave it.
   */
  concurrentWriteBeforeNextWriteState(issue: number): void {
    this.concurrentWrites.add(issue);
  }

  /** Makes the next call of `method` (once per `failNext` call) reject, without applying it. */
  failNext(method: keyof Tracker): void {
    this.pendingFailures.set(method, (this.pendingFailures.get(method) ?? 0) + 1);
  }

  /**
   * Adds an issue carrying `state` as its state comment, bypassing the `Tracker` interface (no
   * write is counted). The issue number is `state.issue`.
   */
  seedTask(
    state: TaskState,
    options: {
      title?: string;
      labels?: string[];
      open?: boolean;
      /** For a closed issue; defaults to the reason the state's outcome closes it with. */
      closeReason?: 'completed' | 'not_planned';
      onBoard?: boolean;
      /** The issue's `updated_at`; see `FakeIssue.updatedAt`. */
      updatedAt?: string;
      /** The issue's `createdAt`; see `FakeIssue.createdAt`. */
      createdAt?: string;
      /** The issue's `closedAt`; see `FakeIssue.closedAt`. */
      closedAt?: string;
    } = {},
  ): void {
    if (this.issues.some(i => i.number === state.issue)) {
      throw new Error(`FakeTracker: issue #${state.issue} already exists`);
    }
    const open = options.open ?? true;
    const closeReason = options.closeReason ?? (state.outcome === 'cancelled' ? 'not_planned' : 'completed');
    this.issues.push({
      number: state.issue,
      title: options.title ?? state.summary,
      body: '',
      labels: options.labels ?? ['sdlc:task', `type:${state.type}`],
      open,
      ...(!open && { closeReason }),
      onBoard: options.onBoard ?? true,
      ...(options.updatedAt !== undefined && { updatedAt: options.updatedAt }),
      ...(options.createdAt !== undefined && { createdAt: options.createdAt }),
      ...(options.closedAt !== undefined && { closedAt: options.closedAt }),
    });
    this.comments.push(this.newComment(state.issue, renderStateComment(state), this.ownAuthor));
  }

  /** Adds a comment on an issue or PR, bypassing the `Tracker` interface; returns its id. */
  seedComment(
    thread: number,
    comment: { body: string; author: string; createdAt?: string; updatedAt?: string },
  ): string {
    const created = this.newComment(thread, comment.body, comment.author, comment.createdAt);
    if (comment.updatedAt !== undefined) created.updatedAt = comment.updatedAt;
    this.comments.push(created);
    return created.id;
  }

  /** Always `login`, which may be `undefined`; a failure can be injected like any other call. */
  async authenticatedLogin(): Promise<string | undefined> {
    this.begin('authenticatedLogin');
    return this.login;
  }

  async createIssue(
    title: string,
    body: string,
    labels: string[],
  ): Promise<{ number: number; url: string }> {
    this.begin('createIssue', true);
    const number = maxOf([...this.issues.map(i => i.number), ...this.prs.map(p => p.number)]) + 1;
    this.issues.push({ number, title, body, labels: [...labels], open: true, onBoard: false });
    return { number, url: `https://github.test/issues/${number}` };
  }

  async addToBoard(issue: number): Promise<void> {
    this.begin('addToBoard', true);
    this.issue(issue).onBoard = true;
  }

  /** `sdlc:task` issues, oldest first; one whose state comment is missing or corrupt is skipped. */
  async listTrackedTasks(): Promise<TrackedTask[]> {
    this.begin('listTrackedTasks');
    return this.trackedOf();
  }

  /**
   * Both lists from one call, as the real tracker reads them from one scan. With `closedSince`,
   * every open issue and the closed ones updated on or after that date (an issue with no
   * `updatedAt` counts as updated just now). With `skipBacklog`, the issues labelled
   * `sdlc:backlog` (in any letter case) are left out of both lists.
   */
  async scanTasks(opts: ScanOptions = {}): Promise<TaskScan> {
    this.begin('scanTasks');
    const [tracked, untracked] = [this.trackedOf(opts), this.untrackedOf(opts)];
    return { tracked, untracked };
  }

  /** `sdlc:task` issues without a parseable state comment, oldest issue first. */
  async listUntracked(): Promise<UntrackedIssue[]> {
    this.begin('listUntracked');
    return this.untrackedOf();
  }

  async getTask(issue: number): Promise<TrackedTask> {
    this.begin('getTask');
    const found = this.issue(issue);
    const stateComment = this.findStateComment(issue);
    if (!stateComment) throw new NoStateCommentError(issue);
    return this.toTrackedTask(found, stateComment);
  }

  async getIssue(issue: number): Promise<IssueInfo> {
    this.begin('getIssue');
    return this.toIssueInfo(this.issue(issue));
  }

  /** The members of `group` in `parents`, ascending. An issue that does not exist rejects, as `getIssue` does. */
  async listSubIssues(group: number): Promise<number[]> {
    this.begin('listSubIssues');
    this.issue(group);
    return [...this.parents]
      .filter(([, parent]) => parent === group)
      .map(([member]) => member)
      .sort((a, b) => a - b);
  }

  /**
   * `FOREIGN_PARENT` for an issue in `foreignParents`, `undefined` for an issue without a parent. An issue that
   * does not exist rejects, which GitHub cannot tell from "no parent".
   */
  async getParent(issue: number): Promise<ParentRef | undefined> {
    this.begin('getParent');
    this.issue(issue);
    return this.parents.get(issue) ?? (this.foreignParents.has(issue) ? FOREIGN_PARENT : undefined);
  }

  /**
   * Links `issue` under `group` without checking that `group` is labelled `sdlc:group`, as GitHub
   * does not. Already linked to `group` is no change; linked to another group, or to an issue in another
   * repository (`foreignParents`), throws.
   */
  async addSubIssue(group: number, issue: number): Promise<void> {
    this.begin('addSubIssue', true);
    this.issue(group);
    this.issue(issue);
    const parent = this.parents.get(issue);
    if (parent === group) return;
    if (parent !== undefined) throw new Error(`#${issue} already belongs to group #${parent}`);
    if (this.foreignParents.has(issue)) throw new Error(`#${issue} already has a parent in another repository`);
    this.parents.set(issue, group);
  }

  /** Unlinks `issue` when it is a member of `group`; any other case changes nothing. */
  async removeSubIssue(group: number, issue: number): Promise<void> {
    this.begin('removeSubIssue', true);
    this.issue(group);
    this.issue(issue);
    if (this.parents.get(issue) === group) this.parents.delete(issue);
  }

  /** Open and closed issues labelled `sdlc:group` (in any letter case), oldest issue first. */
  async listGroups(): Promise<IssueInfo[]> {
    this.begin('listGroups');
    return this.issues
      .filter(issue => issue.labels.some(label => label.toLowerCase() === GROUP_LABEL))
      .sort((a, b) => a.number - b.number)
      .map(issue => this.toIssueInfo(issue));
  }

  /**
   * Every milestone for `'all'`, the open ones for `'open'`, by number; copies, so a caller cannot change
   * them. The counts are those of the issues whose `milestone` it is, open or closed (the fake holds no PR
   * in a milestone), whatever the state of the milestone.
   */
  async listMilestones(state: 'open' | 'all'): Promise<MilestoneInfo[]> {
    this.begin('listMilestones');
    return this.milestones
      .filter(milestone => state === 'all' || milestone.state === 'open')
      .sort((a, b) => a.number - b.number)
      .map(milestone => {
        const inside = this.issues.filter(issue => issue.milestone === milestone.number);
        return {
          ...milestone,
          openIssues: inside.filter(issue => issue.open).length,
          closedIssues: inside.filter(issue => !issue.open).length,
        };
      });
  }

  /** An open milestone numbered after the highest; a title another milestone has is refused, as GitHub does (422). */
  async createMilestone(title: string): Promise<number> {
    this.begin('createMilestone', true);
    this.requireFreeTitle(title);
    const number = maxOf(this.milestones.map(milestone => milestone.number)) + 1;
    this.milestones.push({ number, title, state: 'open' });
    return number;
  }

  /** A milestone that does not exist rejects, and so does a new title that another milestone has. */
  async updateMilestone(number: number, patch: { title?: string; state?: 'open' | 'closed' }): Promise<void> {
    this.begin('updateMilestone', true);
    const found = this.milestone(number);
    if (patch.title !== undefined && patch.title !== found.title) this.requireFreeTitle(patch.title);
    if (patch.title !== undefined) found.title = patch.title;
    if (patch.state !== undefined) found.state = patch.state;
  }

  /** The issue and the milestone must exist, as GitHub refuses a milestone that does not (422); `null` clears it. */
  async setMilestone(issue: number, milestone: number | null): Promise<void> {
    this.begin('setMilestone', true);
    const found = this.issue(issue);
    if (milestone === null) delete found.milestone;
    else found.milestone = this.milestone(milestone).number;
  }

  /** By number. See `FakePr` for which PRs count. */
  async listOpenPrsByHeadPrefix(prefix: string): Promise<OpenPrInfo[]> {
    this.begin('listOpenPrsByHeadPrefix');
    return this.prs
      .flatMap(pr =>
        pr.head !== undefined && pr.head.startsWith(prefix) && !pr.fromFork && !pr.merged && !pr.closed
          ? [{ number: pr.number, url: pr.url, head: pr.head, body: pr.body }]
          : [],
      )
      .sort((a, b) => a.number - b.number);
  }

  /**
   * An open PR into `base` that is no task's, numbered after every issue and PR. Refused, as GitHub refuses it
   * with 422, while an open PR from the same head into the same base exists; nothing else checks the branches.
   */
  async createPr(input: { head: string; base: string; title: string; body: string }): Promise<{ number: number; url: string }> {
    this.begin('createPr', true);
    if (this.prs.some(pr => pr.head === input.head && pr.baseRef === input.base && !pr.merged && !pr.closed)) {
      throw new Error(`FakeTracker: a pull request for ${input.head} into ${input.base} already exists`);
    }
    const number = maxOf([...this.issues.map(i => i.number), ...this.prs.map(p => p.number)]) + 1;
    const url = `https://github.test/pull/${number}`;
    this.prs.push({
      number,
      url,
      merged: false,
      baseRef: input.base,
      body: input.body,
      title: input.title,
      head: input.head,
    });
    return { number, url };
  }

  /** `state: 'closed'` closes the PR, which `listOpenPrsByHeadPrefix` then leaves out. */
  async updatePr(number: number, patch: { title?: string; body?: string; state?: 'closed' }): Promise<void> {
    this.begin('updatePr', true);
    const found = this.prs.find(pr => pr.number === number);
    if (!found) throw new Error(`FakeTracker: PR #${number} not found`);
    if (patch.title !== undefined) found.title = patch.title;
    if (patch.body !== undefined) found.body = patch.body;
    if (patch.state === 'closed') found.closed = true;
  }

  async writeState(issue: number, state: TaskState, expected?: ExpectedStateComment): Promise<void> {
    this.begin('writeState', true);
    this.issue(issue);
    const body = renderStateComment(state);
    const existing = this.findStateComment(issue);
    if (existing && this.concurrentWrites.delete(issue)) existing.updatedAt = this.tick();
    if (
      expected &&
      (!existing ||
        existing.id !== expected.id ||
        existing.updatedAt !== expected.updatedAt ||
        existing.body.trim() !== expected.body.trim())
    ) {
      throw new StateChangedError(issue);
    }
    if (existing) {
      existing.body = body;
      existing.updatedAt = this.tick();
    } else this.comments.push(this.newComment(issue, body, this.ownAuthor));
  }

  async postComment(issue: number, body: string): Promise<PostedComment> {
    this.begin('postComment', true);
    this.requireThread(issue);
    const comment = this.newComment(issue, body, this.ownAuthor);
    this.comments.push(comment);
    return { id: comment.id, createdAt: comment.createdAt };
  }

  /** Oldest first; `sinceIso` keeps only comments created strictly after it. */
  async listComments(issue: number, sinceIso?: string): Promise<IssueComment[]> {
    this.begin('listComments');
    this.requireThread(issue);
    const since = sinceIso === undefined ? -Infinity : Date.parse(sinceIso);
    if (Number.isNaN(since)) throw new Error(`FakeTracker: invalid since timestamp "${sinceIso}"`);
    return this.comments
      .filter(c => c.issue === issue && Date.parse(c.createdAt) > since)
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
      .map(({ id, url, author, body, createdAt, updatedAt }) => ({ id, url, author, body, createdAt, updatedAt }));
  }

  async setIssueOpen(
    issue: number,
    open: boolean,
    reason?: 'completed' | 'not_planned',
  ): Promise<void> {
    this.begin('setIssueOpen', true);
    const found = this.issue(issue);
    found.open = open;
    if (open || reason === undefined) delete found.closeReason;
    else found.closeReason = reason;
  }

  /** Issues and pull requests share GitHub's labels API, so `issue` may be a PR's number too. */
  async setLabels(issue: number, add: string[], remove: string[]): Promise<void> {
    this.begin('setLabels', true);
    const pr = this.prs.find(candidate => candidate.number === issue);
    const found = pr ?? this.issue(issue);
    found.labels = [...new Set([...(found.labels ?? []).filter(l => !remove.includes(l)), ...add])];
  }

  async syncFields(issue: number, fields: BoardFields): Promise<void> {
    this.begin('syncFields', true);
    this.issue(issue);
    this.fields.set(issue, { ...fields });
  }

  async listTaskPrs(issue: number): Promise<PrInfo[]> {
    this.begin('listTaskPrs');
    return this.prs.filter(pr => pr.issue === issue).map(toPrInfo);
  }

  /** Any PR by number, whatever `issue` it is filed under (as `gh pr view` reads it directly). */
  async getPr(pr: number): Promise<PrInfo | undefined> {
    this.begin('getPr');
    const found = this.prs.find(candidate => candidate.number === pr);
    return found && toPrInfo(found);
  }

  /** Newest first by creation time, ties broken by id. */
  async listSuccessfulDeployments(environment: string, limit: number): Promise<DeploymentInfo[]> {
    this.begin('listSuccessfulDeployments');
    return this.deployments
      .filter(d => d.environment === environment)
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.id - a.id)
      .slice(0, Math.max(0, limit))
      .map(({ id, sha, environment: env, url, createdAt }) => ({ id, sha, environment: env, url, createdAt }));
  }

  /** Newest first by publication time, ties kept in the order they were added. */
  async listReleases(limit: number): Promise<ReleaseInfo[]> {
    this.begin('listReleases');
    return [...this.releases]
      .sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt))
      .slice(0, Math.max(0, limit))
      .map(({ tag, sha, url, publishedAt }) => ({ tag, sha, url, publishedAt }));
  }

  /** The paths in `prFiles`, as a copy; `[]` for a PR that has none there. */
  async listPrFiles(pr: number): Promise<string[]> {
    this.begin('listPrFiles');
    return [...(this.prFiles.get(pr) ?? [])];
  }

  /** The text in `defaultBranchFiles`, `undefined` for a path not there. */
  async readDefaultBranchFile(path: string): Promise<string | undefined> {
    this.begin('readDefaultBranchFile');
    return this.defaultBranchFiles.get(path);
  }

  /** `mergeSettings`, as a copy. */
  async getMergeSettings(): Promise<MergeSettings> {
    this.begin('getMergeSettings');
    return { ...this.mergeSettings, mergeMethods: [...this.mergeSettings.mergeMethods], unreadable: [...this.mergeSettings.unreadable] };
  }

  /**
   * Refused, as GitHub refuses it, when the PR is not at `expectedHeadOid` (a PR with no `headSha` is at 40 zeros, as
   * `getPr` reads it); nothing is recorded then. Otherwise recorded in `autoMerges`, and answers `'merged'` for a PR
   * in `mergeNow`, `'enabled'` for any other. The PR itself is not changed.
   */
  async enableAutoMerge(
    pr: number,
    input: { expectedHeadOid: string; mergeMethod: MergeMethod },
  ): Promise<'enabled' | 'merged'> {
    this.begin('enableAutoMerge', true);
    const found = this.prs.find(candidate => candidate.number === pr);
    if (!found) throw new Error(`FakeTracker: PR #${pr} not found`);
    const head = found.headSha ?? '0'.repeat(40);
    if (head !== input.expectedHeadOid) {
      throw new Error(`FakeTracker: expected head ${input.expectedHeadOid.slice(0, 12)} but PR #${pr} is at ${head.slice(0, 12)}`);
    }
    this.autoMerges.push({ pr, expectedHeadOid: input.expectedHeadOid, mergeMethod: input.mergeMethod });
    return this.mergeNow.has(pr) ? 'merged' : 'enabled';
  }

  async isAncestor(ancestorSha: string, descendantSha: string): Promise<boolean> {
    this.begin('isAncestor');
    return ancestorSha === descendantSha || this.ancestors.has(`${ancestorSha}>${descendantSha}`);
  }

  async isOnDefaultBranch(sha: string): Promise<boolean> {
    this.begin('isOnDefaultBranch');
    return this.defaultBranchShas.has(sha);
  }

  async createDeployment(input: {
    environment: string;
    sha: string;
    target: string;
    description: string;
  }): Promise<DeploymentInfo> {
    this.begin('createDeployment', true);
    const id = maxOf(this.deployments.map(d => d.id)) + 1;
    const deployment: FakeDeployment = {
      id,
      sha: input.sha,
      environment: input.environment,
      url: `https://github.test/deployments/${id}`,
      createdAt: this.tick(),
      target: input.target,
      description: input.description,
    };
    this.deployments.push(deployment);
    return {
      id,
      sha: deployment.sha,
      environment: deployment.environment,
      url: deployment.url,
      createdAt: deployment.createdAt,
    };
  }

  /** Runs at the start of every interface method; throwing here rejects the (async) call. */
  private begin(method: keyof Tracker, mutating = false): void {
    const pending = this.pendingFailures.get(method) ?? 0;
    if (pending > 0) {
      this.pendingFailures.set(method, pending - 1);
      throw new Error(`FakeTracker.${method} failed (injected by failNext)`);
    }
    if (mutating) this.writes += 1;
  }

  /** Who the tracker's own comments are by: its login, or the Actions bot when it has none. */
  private get ownAuthor(): string {
    return this.login ?? ACTIONS_BOT;
  }

  private tick(): string {
    this.clock += 1;
    return new Date(this.clockStart + this.clock * MINUTE).toISOString();
  }

  /** Restarts the fake clock (GitHub's clock) at `iso`: the next timestamp is one minute after it. */
  startClockAt(iso: string): void {
    this.clockStart = Date.parse(iso);
    this.clock = 0;
  }

  private sortedIssues(opts: ScanOptions = {}): FakeIssue[] {
    const since = opts.closedSince === undefined ? -Infinity : Date.parse(opts.closedSince);
    if (Number.isNaN(since)) throw new Error(`FakeTracker: invalid closedSince "${opts.closedSince}"`);
    return this.issues
      .filter(issue => issue.open || issue.updatedAt === undefined || Date.parse(issue.updatedAt) >= since)
      .filter(issue => !opts.skipBacklog || backlogLabelIn(issue.labels) === undefined)
      .sort((a, b) => a.number - b.number);
  }

  private toIssueInfo(issue: FakeIssue): IssueInfo {
    const milestone = issue.milestone === undefined ? undefined : this.milestone(issue.milestone);
    return {
      number: issue.number,
      title: issue.title,
      url: `https://github.test/issues/${issue.number}`,
      open: issue.open,
      ...(milestone && { milestone: { number: milestone.number, title: milestone.title } }),
    };
  }

  private milestone(number: number): FakeMilestone {
    const found = this.milestones.find(m => m.number === number);
    if (!found) throw new Error(`FakeTracker: milestone #${number} not found`);
    return found;
  }

  private requireFreeTitle(title: string): void {
    if (this.milestones.some(m => m.title === title)) {
      throw new Error(`FakeTracker: milestone title "${title}" already exists`);
    }
  }

  private issue(number: number): FakeIssue {
    const found = this.issues.find(i => i.number === number);
    if (!found) throw new Error(`FakeTracker: issue #${number} not found`);
    return found;
  }

  /** Issue comments are served for pull requests too, so a PR number is a valid thread. */
  private requireThread(number: number): void {
    if (!this.issues.some(i => i.number === number) && !this.prs.some(p => p.number === number)) {
      throw new Error(`FakeTracker: issue or PR #${number} not found`);
    }
  }

  private newComment(thread: number, body: string, author: string, createdAt?: string): FakeComment {
    const id = String(maxOf(this.comments.map(c => Number(c.id) || 0)) + 1);
    const created = createdAt ?? this.tick();
    return {
      issue: thread,
      id,
      url: `https://github.test/issues/${thread}#issuecomment-${id}`,
      author,
      body,
      createdAt: created,
      updatedAt: created,
    };
  }

  /**
   * The state comment: among the state-marker comments by a trusted author (`login`, an owner, an
   * agent or the Actions bot, in any letter case), the one updated last; the newer id wins a tie.
   */
  private findStateComment(issue: number): FakeComment | undefined {
    const trusted = trustedLogins({ owners: this.owners, agents: this.agents }, this.login);
    return this.comments
      .filter(
        c =>
          c.issue === issue &&
          c.body.trimStart().startsWith(STATE_MARKER) &&
          trusted.has(c.author.toLowerCase()),
      )
      .reduce<FakeComment | undefined>(
        (newest, c) =>
          !newest || Date.parse(c.updatedAt) > Date.parse(newest.updatedAt) ||
          (Date.parse(c.updatedAt) === Date.parse(newest.updatedAt) && Number(c.id) > Number(newest.id))
            ? c
            : newest,
        undefined,
      );
  }

  private trackedOf(opts?: ScanOptions): TrackedTask[] {
    return this.sortedIssues(opts)
      .filter(issue => issue.labels.includes('sdlc:task'))
      .flatMap(issue => {
        const stateComment = this.findStateComment(issue.number);
        if (!stateComment) return [];
        try {
          return [this.toTrackedTask(issue, stateComment)];
        } catch (error) {
          if (error instanceof StateCommentError) return [];
          throw error;
        }
      });
  }

  private untrackedOf(opts?: ScanOptions): UntrackedIssue[] {
    return this.sortedIssues(opts)
      .filter(issue => issue.labels.includes('sdlc:task'))
      .flatMap(issue => {
        const stateComment = this.findStateComment(issue.number);
        if (!stateComment) return [{ issue: issue.number, title: issue.title, reason: 'missing state comment' }];
        try {
          this.toTrackedTask(issue, stateComment);
          return [];
        } catch (error) {
          if (!(error instanceof StateCommentError)) throw error;
          return [{ issue: issue.number, title: issue.title, reason: error.message }];
        }
      });
  }

  private toTrackedTask(issue: FakeIssue, stateComment: FakeComment): TrackedTask {
    const state = parseStateComment(stateComment.body);
    if (!state) throw new Error(`FakeTracker: comment ${stateComment.id} is not a state comment`);
    return {
      issue: issue.number,
      title: issue.title,
      issueOpen: issue.open,
      ...(!issue.open && issue.closeReason && { closeReason: issue.closeReason }),
      ...(issue.createdAt !== undefined && { issueCreatedAt: issue.createdAt }),
      ...(!issue.open && issue.closedAt !== undefined && { issueClosedAt: issue.closedAt }),
      state,
      stateCommentId: stateComment.id,
      stateCommentUpdatedAt: stateComment.updatedAt,
      stateCommentBody: stateComment.body,
      labels: [...issue.labels],
    };
  }
}
