import type { Config } from '../config/schema.js';
import { parsePrBody } from '../core/prBody.js';
import type { BoardFields } from '../core/projection.js';
import {
  parseStateComment,
  renderStateComment,
  STATE_MARKER,
  StateCommentError,
} from '../core/stateComment.js';
import type { MergeMethod, MergeSettings, TaskState } from '../core/types.js';
import {
  NoStateCommentError,
  StateChangedError,
  type DeploymentInfo,
  type ExpectedStateComment,
  type IssueComment,
  type IssueInfo,
  type MilestoneInfo,
  type OpenPrInfo,
  type PostedComment,
  type PrInfo,
  type ReleaseInfo,
  type ScanOptions,
  type TrackedTask,
  type TaskScan,
  type Tracker,
  type UntrackedIssue,
  backlogLabelIn,
  GROUP_LABEL,
  FOREIGN_PARENT,
  type ParentRef,
} from '../tracker/types.js';
import { trustedLogins } from '../core/trust.js';
import { BoardError, FIELD_NAMES, resolveFieldIds, type FieldMap } from './board.js';
import { GhError, ghJson, ghText, graphql, type GhRunner } from './gh.js';
import { readMergeSettings } from './mergeSettings.js';

/** What `gh api` prints when GitHub refuses to edit a comment: not the author's, or no longer there. */
const EDIT_REFUSED = /\bHTTP (?:403|404)\b/;
/** A 403 that is GitHub throttling, not refusing: posting a new comment instead would duplicate it. */
const RATE_LIMITED = /rate limit|secondary rate|abuse/i;
/** What `gh api` prints for a 404: for an issue's `/parent` it means the issue has no parent. */
const HTTP_404 = /\bHTTP 404\b/;
/** What `gh pr view` prints for a number that is not a pull request. */
const PR_NOT_FOUND = /could not resolve to a pullrequest|no pull requests? found/i;
/** What GitHub answers to `enablePullRequestAutoMerge` for a PR that can merge now: there is nothing to wait for. */
const CLEAN_STATUS = /clean status/i;
/** A full commit sha: the only form GitHub's `expectedHeadOid` guards on. */
const FULL_SHA = /^[0-9a-f]{40}$/i;
/** GitHub's name of each merge method in the `mergeMethod` argument of its merge mutations. */
const MERGE_METHODS: Record<MergeMethod, 'MERGE' | 'SQUASH' | 'REBASE'> = { merge: 'MERGE', squash: 'SQUASH', rebase: 'REBASE' };
const ENABLE_AUTO_MERGE_MUTATION = `mutation($input: EnablePullRequestAutoMergeInput!) {
  enablePullRequestAutoMerge(input: $input) {
    pullRequest {
      id
    }
  }
}`;
const MERGE_PULL_REQUEST_MUTATION = `mutation($input: MergePullRequestInput!) {
  mergePullRequest(input: $input) {
    pullRequest {
      id
    }
  }
}`;
/**
 * `gh issue list` and `gh pr list` cap their output; reaching the cap means results may be missing.
 * The closed list goes through GitHub's search, which serves at most 1000 results.
 */
const OPEN_ISSUE_LIMIT = 2000;
const CLOSED_ISSUE_LIMIT = 1000;
/** `scanTasks()` without a lookback: one query over open and closed issues. */
const ALL_ISSUE_LIMIT = 2000;
const PR_LIST_LIMIT = 100;
/** Largest page size of GitHub's REST list endpoints. */
const MAX_PER_PAGE = 100;
/** How many per-issue or per-deployment requests run at once. */
const FETCH_CONCURRENCY = 8;
/**
 * A deployment whose latest status is one of these has succeeded. GitHub marks a successful
 * deployment `inactive` once a later one to the same environment succeeds, and only adds that
 * status to deployments that had succeeded, so a past success stays visible.
 */
const SUCCEEDED = new Set(['success', 'inactive']);
/** Statuses read per deployment, newest first: the first decides success, the newest success gives the link. */
const RECENT_STATUSES = 10;
/** What a GraphQL write says when a field or option id no longer exists on the board. */
const STALE_ID_ERROR =
  /could not resolve to a node|\b(?:field|option)\b[^.\n]*\b(?:not found|does not exist|invalid|unknown)\b|\b(?:invalid|unknown)\b[^.\n]*\b(?:field|option)\b/i;

/** The board fields `syncFields` writes, in write order. */
const BOARD_FIELD_KEYS = Object.keys({
  status: 0,
  phase: 0,
  type: 0,
  waitingOn: 0,
  summary: 0,
  currentStep: 0,
  nextStep: 0,
  pendingTargets: 0,
  agent: 0,
  lastUpdate: 0,
} satisfies Record<keyof BoardFields, 0>) as (keyof BoardFields)[];

interface IssueRow {
  number: number;
  title: string;
  state: string;
  /** `COMPLETED`, `NOT_PLANNED`, `REOPENED`, or empty. */
  stateReason?: string | null;
  /** `gh` answers each label as an object (`id`, `name`, `description`, `color`); only the name is read. */
  labels?: { name: string }[] | null;
  /** ISO 8601; read only as a string. */
  createdAt?: unknown;
  /** ISO 8601, `null` (or empty) while the issue is open; read only as a string. */
  closedAt?: unknown;
}

const ISSUE_FIELDS = 'number,title,state,stateReason,labels,createdAt,closedAt';

/** A time of an issue row as given: a non-empty string, else unknown (never 0). */
const timeOf = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined);

const labelNames = (row: IssueRow): string[] => (row.labels ?? []).map(label => label.name);

const CLOSE_REASONS: Record<string, 'completed' | 'not_planned'> = { COMPLETED: 'completed', NOT_PLANNED: 'not_planned' };

/** The milestone of an issue payload, as far as the tracker reads it; `null` for an issue that is in none. */
interface RestMilestoneRef {
  number?: unknown;
  title?: unknown;
}

/** An issue as `repos/{repo}/issues` lists it; that list also holds pull requests, marked by `pull_request`. */
interface RestIssue {
  number: number;
  title: string;
  state: string;
  html_url: string;
  pull_request?: unknown;
  milestone?: RestMilestoneRef | null;
}

/** A milestone as `repos/{repo}/milestones` lists it. */
interface RestMilestone {
  number: number;
  title: string;
  state: string;
  open_issues?: unknown;
  closed_issues?: unknown;
}

/** An open pull request as `repos/{repo}/pulls` lists it. `head.repo` is `null` once the fork it came from is deleted. */
interface RestPull {
  number: number;
  html_url: string;
  body: string | null;
  head?: { ref?: unknown; repo?: { full_name?: unknown } | null };
}

/** A file of a pull request as `repos/{repo}/pulls/{n}/files` lists it; `previous_filename` is set for a rename. */
interface RestPrFile {
  filename?: unknown;
  previous_filename?: unknown;
}

interface RestComment {
  id: number;
  html_url: string;
  user: { login: string } | null;
  body: string | null;
  created_at: string;
  /** Equals `created_at` until the comment is edited. */
  updated_at?: string;
}

interface PrRow {
  /** The GraphQL node id, for the query that reads `lastEditedAt` (`gh pr` has no field for it). */
  id: string;
  number: number;
  url: string;
  mergedAt: string | null;
  mergeCommit: { oid: string } | null;
  baseRefName: string;
  /** The commit the PR's branch points at. */
  headRefOid: string;
  /** The name of the PR's head branch. */
  headRefName?: string;
  body: string | null;
  /** `gh` answers each label as an object (`id`, `name`, `description`, `color`); only the name is read. */
  labels?: { name: string }[] | null;
}

/** The `--json` fields of `gh pr list` and `gh pr view` that `toPrInfo` reads. */
const PR_FIELDS = 'id,number,url,mergedAt,mergeCommit,baseRefName,headRefOid,headRefName,body,labels';

/**
 * `gh pr list/view --json` offers no edit time of the body, GraphQL does: `PullRequest.lastEditedAt`
 * (null for a body never edited). One query reads any number of PRs, by node id; an id that
 * resolves to nothing is `null` in the answer.
 */
const PR_EDIT_TIMES_QUERY = `query($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on PullRequest {
      id
      lastEditedAt
    }
  }
}`;

interface DeploymentRow {
  id: number;
  sha: string;
  environment: string;
  url: string;
  created_at: string;
}

interface ReleaseRow {
  tag_name: string;
  html_url: string;
  draft: boolean;
  prerelease: boolean;
  published_at: string | null;
}

interface IssueBoard {
  issueId: string;
  projectId: string;
  /** The issue's item on the configured project, with its field values keyed by field id. */
  item?: { id: string; values: Map<string, string> };
}

interface BoardQueryData {
  repository: {
    issue: {
      id: string;
      projectItems: {
        pageInfo?: { hasNextPage: boolean };
        nodes: {
          id: string;
          project: { id: string };
          fieldValues: {
            pageInfo?: { hasNextPage: boolean };
            nodes: { text?: string; optionId?: string; field?: { id?: string } }[];
          };
        }[];
      };
    } | null;
  } | null;
  boardOwner: { projectV2: { id: string } | null } | null;
}

/** One board write: set a field value, or clear it. */
interface PlannedWrite {
  key: keyof BoardFields;
  clear: boolean;
  input: Record<string, unknown>;
}

export interface GitHubTrackerOptions {
  /** Directory holding `.sdlc/cache/` for board field ids; defaults to the git root of the working directory. */
  repoRoot?: string;
  /**
   * Where a warning goes: a read that failed and was skipped rather than failing the call (the edit
   * times of PR bodies, see `listTaskPrs`). Left out, such a failure is silent.
   */
  warn?: (message: string) => void;
}

/**
 * The top-level JSON values of `text`. `gh api --paginate` prints either one stitched array or one
 * array per page, depending on its version; this reads both. Brackets inside strings are skipped.
 */
function jsonValues(text: string): string[] {
  const values: string[] = [];
  let depth = 0;
  let start = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
    } else if (char === '"') {
      inString = true;
    } else if (char === '[' || char === '{') {
      if (depth === 0) start = i;
      depth += 1;
    } else if (char === ']' || char === '}') {
      depth -= 1;
      if (depth < 0) throw new Error('unbalanced brackets');
      if (depth === 0) values.push(text.slice(start, i + 1));
    }
  }
  if (depth !== 0 || inString) throw new Error('output ends inside a JSON value');
  return values;
}

/** Every item of a REST list endpoint, across all pages. */
async function ghPaginated<T>(run: GhRunner, endpoint: string): Promise<T[]> {
  const args = ['api', '--paginate', endpoint];
  const text = await ghText(run, args);
  const items: T[] = [];
  try {
    for (const value of jsonValues(text)) {
      const page: unknown = JSON.parse(value);
      if (!Array.isArray(page)) throw new Error('a page is not a JSON array');
      for (const item of page as T[]) items.push(item);
    }
  } catch (error) {
    throw new GhError(args, '', `gh api --paginate ${endpoint} returned unusable JSON: ${(error as Error).message}`);
  }
  return items;
}

/** Applies `fn` to the items `size` at a time, keeping the order of the results. */
async function mapInChunks<T, R>(items: readonly T[], size: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  for (let i = 0; i < items.length; i += size) {
    for (const result of await Promise.all(items.slice(i, i + size).map(fn))) results.push(result);
  }
  return results;
}

function assertNotCut(count: number, limit: number, what: string): void {
  if (count >= limit) {
    throw new Error(`${what} returned ${count} results, its limit of ${limit}; some may be missing`);
  }
}

const isStateMarker = (comment: RestComment): boolean =>
  (comment.body ?? '').trimStart().startsWith(STATE_MARKER);

const updatedAt = (comment: RestComment): number => Date.parse(comment.updated_at ?? comment.created_at);

/**
 * The state comment: of the state-marker comments written by a trusted author (lowercase logins in
 * `trusted`), the one updated last, the newer id winning a tie. Anyone else's are ignored.
 */
function stateCommentOf(comments: RestComment[], trusted: ReadonlySet<string>): RestComment | undefined {
  let newest: RestComment | undefined;
  for (const c of comments) {
    if (!isStateMarker(c) || !trusted.has((c.user?.login ?? '').toLowerCase())) continue;
    if (!newest || updatedAt(c) > updatedAt(newest) || (updatedAt(c) === updatedAt(newest) && c.id > newest.id)) {
      newest = c;
    }
  }
  return newest;
}

function readState(comment: RestComment): TaskState {
  const state = parseStateComment(comment.body ?? '');
  if (!state) throw new StateCommentError('comment is not a state comment');
  return state;
}

/** `IssueInfo.milestone` from an issue payload: its number and title, or nothing for an issue in no milestone. */
const milestoneOf = (milestone: RestMilestoneRef | null | undefined): Pick<IssueInfo, 'milestone'> =>
  typeof milestone?.number === 'number' && typeof milestone.title === 'string'
    ? { milestone: { number: milestone.number, title: milestone.title } }
    : {};

/** `patch` without the keys that are `undefined`, so the request carries only what is to change. */
const definedOnly = <T extends object>(patch: T): Partial<T> =>
  Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)) as Partial<T>;

const toIssueComment = (c: RestComment): IssueComment => ({
  id: String(c.id),
  url: c.html_url,
  author: c.user?.login ?? '',
  body: c.body ?? '',
  createdAt: c.created_at,
  updatedAt: c.updated_at ?? c.created_at,
});

/** `bodyEditedAt`: the PR's `lastEditedAt` from `bodyEditTimes`, when it has one. */
const toPrInfo = (pr: PrRow, bodyEditedAt?: string): PrInfo => ({
  number: pr.number,
  url: pr.url,
  merged: pr.mergedAt !== null,
  ...(pr.mergeCommit && { mergeSha: pr.mergeCommit.oid }),
  ...(pr.mergedAt !== null && { mergedAt: pr.mergedAt }),
  baseRef: pr.baseRefName,
  headSha: pr.headRefOid,
  ...(typeof pr.headRefName === 'string' && { headRef: pr.headRefName }),
  body: pr.body ?? '',
  ...(bodyEditedAt !== undefined && { bodyEditedAt }),
  labels: (pr.labels ?? []).map(label => label.name),
});

interface DeploymentStatusRow {
  state: string;
  environment_url?: string;
  log_url?: string;
}

/**
 * The deployment with a link a person can open, never the REST API URL: the `environment_url` of
 * its newest success status, else that status's `log_url`, else the environment's page on GitHub.
 */
function toDeploymentInfo(d: DeploymentRow, repo: string, statuses: readonly DeploymentStatusRow[] = []): DeploymentInfo {
  const success = statuses.find(s => s.state === 'success');
  const url =
    success?.environment_url ||
    success?.log_url ||
    `https://github.com/${repo}/deployments/${encodeURIComponent(d.environment)}`;
  return { id: d.id, sha: d.sha, environment: d.environment, url, createdAt: d.created_at };
}

function findOption(options: Record<string, string>, value: string): string | undefined {
  const wanted = value.trim().toLowerCase();
  return Object.entries(options).find(([name]) => name.trim().toLowerCase() === wanted)?.[1];
}

function isStaleIdError(error: unknown): boolean {
  return error instanceof GhError && STALE_ID_ERROR.test(error.message);
}

/**
 * The `Tracker` backed by GitHub: issues and comments through `gh issue`/`gh pr`/`gh api`, the
 * Projects v2 board through `gh api graphql`. Every failed GitHub call rejects; nothing is retried
 * or swallowed except where noted on a method.
 */
export class GitHubTracker implements Tracker {
  private login: Promise<string | undefined> | undefined;

  constructor(
    private readonly run: GhRunner,
    private readonly cfg: Config,
    private readonly options: GitHubTrackerOptions = {},
  ) {}

  private get repo(): string {
    return this.cfg.github.repo;
  }

  async createIssue(title: string, body: string, labels: string[]): Promise<{ number: number; url: string }> {
    const created = await this.send<{ number: number; html_url: string }>('POST', `repos/${this.repo}/issues`, {
      title,
      body,
      labels,
    });
    if (typeof created?.number !== 'number') throw new Error('GitHub did not return the created issue');
    return { number: created.number, url: created.html_url };
  }

  async addToBoard(issue: number): Promise<void> {
    const board = await this.loadIssueBoard(issue);
    if (!board.item) await this.addItem(board.projectId, board.issueId);
  }

  async listTrackedTasks(): Promise<TrackedTask[]> {
    return (await this.scanTasks()).tracked;
  }

  async listUntracked(): Promise<UntrackedIssue[]> {
    return (await this.scanTasks()).untracked;
  }

  async getTask(issue: number): Promise<TrackedTask> {
    const row = await ghJson<IssueRow>(this.run, [
      'issue', 'view', String(issue), '--repo', this.repo, '--json', ISSUE_FIELDS,
    ]);
    const comment = await this.findStateComment(issue);
    if (!comment) throw new NoStateCommentError(issue);
    return this.toTrackedTask(row, comment, readState(comment));
  }

  async getIssue(issue: number): Promise<IssueInfo> {
    const row = await ghJson<IssueRow & { url: string; milestone?: RestMilestoneRef | null }>(this.run, [
      'issue', 'view', String(issue), '--repo', this.repo, '--json', 'number,title,url,state,milestone',
    ]);
    return {
      number: row.number,
      title: row.title,
      url: row.url,
      open: row.state.toUpperCase() === 'OPEN',
      ...milestoneOf(row.milestone),
    };
  }

  /**
   * The sub-issues of `group` that are issues of this repository, paged, by issue number. GitHub allows a
   * sub-issue from another repository of the owner: its number means nothing here, so such a row is
   * left out. The endpoint is expected to list open and closed sub-issues, which is not verified, so
   * the rows are checked against the count GitHub gives for the group (`sub_issues_summary.total` of
   * `GET repos/{repo}/issues/{n}`, which counts every sub-issue): a shorter list rejects, as a group
   * judged on a part could be closed with a member still open. A row that does not say which
   * repository it is in rejects for the same reason.
   */
  async listSubIssues(group: number): Promise<number[]> {
    const rows = await ghPaginated<{ number: number; repository_url?: unknown }>(
      this.run,
      `repos/${this.repo}/issues/${group}/sub_issues?per_page=${MAX_PER_PAGE}`,
    );
    const total = await this.subIssueTotal(group);
    if (rows.length < total) {
      throw new Error(`GitHub listed ${rows.length} of ${total} sub-issues of #${group}; refusing to judge the group on a part`);
    }
    const members: number[] = [];
    for (const row of rows) {
      if (typeof row.repository_url !== 'string') {
        throw new Error(`GitHub did not say which repository sub-issue #${row.number} of #${group} is in; refusing to judge the group on a part`);
      }
      if (this.isThisRepo(row.repository_url)) members.push(row.number);
    }
    return members.sort((a, b) => a - b);
  }

  /**
   * `issue`'s parent from `GET .../issues/{n}/parent`: its number, or `FOREIGN_PARENT` when it is an issue
   * of another repository. GitHub answers 404 for an issue without a parent, and gives the same answer
   * for an issue that does not exist, so the two cannot be told apart here.
   */
  async getParent(issue: number): Promise<ParentRef | undefined> {
    let parent: { number?: unknown; repository_url?: unknown } | undefined;
    try {
      parent = await ghJson<typeof parent>(this.run, ['api', `repos/${this.repo}/issues/${issue}/parent`]);
    } catch (error) {
      if (error instanceof GhError && HTTP_404.test(error.stderr)) return undefined;
      throw error;
    }
    if (typeof parent?.number !== 'number') throw new Error(`GitHub did not return the parent issue of #${issue}`);
    if (typeof parent.repository_url !== 'string') {
      throw new Error(`GitHub did not say which repository the parent issue of #${issue} is in`);
    }
    return this.isThisRepo(parent.repository_url) ? parent.number : FOREIGN_PARENT;
  }

  /**
   * Links `issue` under `group`. The sub-issues API takes the issue's numeric id, not its number, so
   * the issue is read first. A link that already exists is not posted again, and an issue that has
   * another parent is refused here (GitHub would answer 422): the caller gets a message that names the
   * group, or says the parent is in another repository, where a number would name the wrong issue.
   */
  async addSubIssue(group: number, issue: number): Promise<void> {
    const id = await this.issueId(issue);
    const parent = await this.getParent(issue);
    if (parent === group) return;
    if (parent === FOREIGN_PARENT) throw new Error(`#${issue} already has a parent in another repository`);
    if (parent !== undefined) throw new Error(`#${issue} already belongs to group #${parent}`);
    await this.send('POST', `repos/${this.repo}/issues/${group}/sub_issues`, { sub_issue_id: id });
  }

  /** Unlinks `issue` from `group`; an issue that is not a sub-issue of `group` is left alone. */
  async removeSubIssue(group: number, issue: number): Promise<void> {
    if ((await this.getParent(issue)) !== group) return;
    const id = await this.issueId(issue);
    await this.send('DELETE', `repos/${this.repo}/issues/${group}/sub_issue`, { sub_issue_id: id });
  }

  /**
   * The issues labelled `sdlc:group`, open and closed, paged, by issue number. The REST issues list
   * also returns pull requests, which are left out.
   */
  async listGroups(): Promise<IssueInfo[]> {
    const rows = await ghPaginated<RestIssue>(
      this.run,
      `repos/${this.repo}/issues?labels=${encodeURIComponent(GROUP_LABEL)}&state=all&per_page=${MAX_PER_PAGE}`,
    );
    return rows
      .filter(row => row.pull_request === undefined)
      .sort((a, b) => a.number - b.number)
      .map(row => ({
        number: row.number,
        title: row.title,
        url: row.html_url,
        open: row.state.toUpperCase() === 'OPEN',
        ...milestoneOf(row.milestone),
      }));
  }

  /**
   * The milestones, paged, by number, with the counts GitHub keeps of their open and closed issues. A row
   * whose state is neither `open` nor `closed` rejects: reading it as one of them could reuse a milestone
   * that is not open for a release. So does a row whose `open_issues` or `closed_issues` is not a whole
   * number of at least 0: a count read as 0 could close a milestone that still has an open issue.
   */
  async listMilestones(state: 'open' | 'all'): Promise<MilestoneInfo[]> {
    const rows = await ghPaginated<RestMilestone>(
      this.run,
      `repos/${this.repo}/milestones?state=${state}&per_page=${MAX_PER_PAGE}`,
    );
    return rows
      .map((row): MilestoneInfo => {
        if (row.state !== 'open' && row.state !== 'closed') {
          throw new Error(`GitHub returned milestone #${row.number} with state "${String(row.state)}", neither open nor closed`);
        }
        const { open_issues: openIssues, closed_issues: closedIssues } = row;
        for (const [name, count] of [['open_issues', openIssues], ['closed_issues', closedIssues]] as const) {
          if (typeof count !== 'number' || !Number.isInteger(count) || count < 0) {
            throw new Error(`GitHub returned milestone #${row.number} with ${name} "${String(count)}", not a whole number`);
          }
        }
        return {
          number: row.number,
          title: row.title,
          state: row.state,
          openIssues: openIssues as number,
          closedIssues: closedIssues as number,
        };
      })
      .sort((a, b) => a.number - b.number);
  }

  /** GitHub refuses a title that another milestone has (422): the caller lists the milestones first. */
  async createMilestone(title: string): Promise<number> {
    const created = await this.send<{ number?: unknown }>('POST', `repos/${this.repo}/milestones`, { title });
    if (typeof created?.number !== 'number') throw new Error('GitHub did not return the created milestone');
    return created.number;
  }

  /** Sends only the keys the patch has; an empty patch makes no request. */
  async updateMilestone(number: number, patch: { title?: string; state?: 'open' | 'closed' }): Promise<void> {
    const change = definedOnly({ title: patch.title, state: patch.state });
    if (Object.keys(change).length === 0) return;
    await this.send('PATCH', `repos/${this.repo}/milestones/${number}`, change);
  }

  /** `milestone: null` is sent as it is: that clears the milestone, where a missing key would leave it. */
  async setMilestone(issue: number, milestone: number | null): Promise<void> {
    await this.send('PATCH', `repos/${this.repo}/issues/${issue}`, { milestone });
  }

  /**
   * The open PRs, paged (`state=open` is all the endpoint filters on), kept when the head branch starts
   * with `prefix` and the head repository is this one (letter case aside): a fork can use any branch
   * name, and a PR whose fork is deleted has no head repository to compare.
   */
  async listOpenPrsByHeadPrefix(prefix: string): Promise<OpenPrInfo[]> {
    const rows = await ghPaginated<RestPull>(this.run, `repos/${this.repo}/pulls?state=open&per_page=${MAX_PER_PAGE}`);
    const mine: OpenPrInfo[] = [];
    for (const row of rows) {
      const head = row.head?.ref;
      const fullName = row.head?.repo?.full_name;
      if (typeof head !== 'string' || !head.startsWith(prefix)) continue;
      if (typeof fullName !== 'string' || fullName.toLowerCase() !== this.repo.toLowerCase()) continue;
      mine.push({ number: row.number, url: row.html_url, head, body: row.body ?? '' });
    }
    return mine.sort((a, b) => a.number - b.number);
  }

  async createPr(input: {
    head: string;
    base: string;
    title: string;
    body: string;
  }): Promise<{ number: number; url: string }> {
    const created = await this.send<{ number?: unknown; html_url?: unknown }>('POST', `repos/${this.repo}/pulls`, {
      head: input.head,
      base: input.base,
      title: input.title,
      body: input.body,
    });
    if (typeof created?.number !== 'number' || typeof created.html_url !== 'string') {
      throw new Error('GitHub did not return the created pull request');
    }
    return { number: created.number, url: created.html_url };
  }

  /** Sends only the keys the patch has; an empty patch makes no request. */
  async updatePr(number: number, patch: { title?: string; body?: string; state?: 'closed' }): Promise<void> {
    const change = definedOnly({ title: patch.title, body: patch.body, state: patch.state });
    if (Object.keys(change).length === 0) return;
    await this.send('PATCH', `repos/${this.repo}/pulls/${number}`, change);
  }

  /**
   * Patches the state comment. Posts a new one when the issue has none (or only an untrusted one),
   * or when GitHub refuses the edit with 403 or 404 (an owner's comment the token may not edit): the
   * new comment is then the newest, so it is the one read from now on. Any other failure rejects.
   * With `expected`, a state comment that is not the one read (another id, edited since, or with a
   * different body, which catches an edit within the same second) is a `StateChangedError` and
   * nothing is written.
   */
  async writeState(issue: number, state: TaskState, expected?: ExpectedStateComment): Promise<void> {
    const body = renderStateComment(state);
    const existing = await this.findStateComment(issue);
    if (
      expected &&
      (!existing ||
        String(existing.id) !== expected.id ||
        updatedAt(existing) !== Date.parse(expected.updatedAt) ||
        (existing.body ?? '').trim() !== expected.body.trim())
    ) {
      throw new StateChangedError(issue);
    }
    if (existing) {
      try {
        await this.send('PATCH', `repos/${this.repo}/issues/comments/${existing.id}`, { body });
        return;
      } catch (error) {
        if (!(error instanceof GhError && EDIT_REFUSED.test(error.stderr)) || RATE_LIMITED.test(error.stderr)) {
          throw error;
        }
      }
    }
    await this.send('POST', `repos/${this.repo}/issues/${issue}/comments`, { body });
  }

  async postComment(issue: number, body: string): Promise<PostedComment> {
    const created = await this.send<{ id: number; created_at: string }>(
      'POST',
      `repos/${this.repo}/issues/${issue}/comments`,
      { body },
    );
    if (typeof created?.id !== 'number' || typeof created.created_at !== 'string') {
      throw new Error('GitHub did not return the created comment');
    }
    return { id: String(created.id), createdAt: created.created_at };
  }

  /**
   * Works for issues and pull requests. GitHub's `since` filters on update time, so the creation
   * time is checked here too; sending `since` as well only saves pages, because a comment created
   * after it was also updated after it.
   */
  async listComments(issue: number, sinceIso?: string): Promise<IssueComment[]> {
    const since = sinceIso === undefined ? undefined : Date.parse(sinceIso);
    if (since !== undefined && Number.isNaN(since)) throw new Error(`Invalid since timestamp "${sinceIso}"`);
    const sinceParam = since === undefined ? '' : `&since=${encodeURIComponent(new Date(since).toISOString())}`;
    const rows = await ghPaginated<RestComment>(
      this.run,
      `repos/${this.repo}/issues/${issue}/comments?per_page=${MAX_PER_PAGE}${sinceParam}`,
    );
    return rows
      .filter(c => since === undefined || Date.parse(c.created_at) > since)
      .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.id - b.id)
      .map(toIssueComment);
  }

  async setIssueOpen(issue: number, open: boolean, reason?: 'completed' | 'not_planned'): Promise<void> {
    const change = open ? { state: 'open' } : { state: 'closed', ...(reason && { state_reason: reason }) };
    await this.send('PATCH', `repos/${this.repo}/issues/${issue}`, change);
  }

  /** Removes first, so a label named in both lists ends up added. Removing an absent label is not an error. */
  async setLabels(issue: number, add: string[], remove: string[]): Promise<void> {
    for (const label of remove) {
      try {
        await this.send('DELETE', `repos/${this.repo}/issues/${issue}/labels/${encodeURIComponent(label)}`);
      } catch (error) {
        if (!(error instanceof GhError && /label does not exist/i.test(error.stderr))) throw error;
      }
    }
    if (add.length > 0) await this.send('POST', `repos/${this.repo}/issues/${issue}/labels`, { labels: add });
  }

  /**
   * Writes the fields that differ from the board to the issue's project item, adding the issue to
   * the board first when it is not there. A field set to an empty string is cleared. When a write
   * names a field or option id that no longer exists, the cached ids are refreshed once and the
   * remaining writes are planned again.
   */
  async syncFields(issue: number, fields: BoardFields): Promise<void> {
    const idOptions = { repoRoot: this.options.repoRoot };
    let map = await resolveFieldIds(this.run, this.cfg, idOptions);
    const board = await this.loadIssueBoard(issue);
    const itemId = board.item?.id ?? (await this.addItem(board.projectId, board.issueId));
    // Values are only known for an item that was read; one just added may be an existing item.
    const current = board.item?.values;
    const plan = (keys: (keyof BoardFields)[]): PlannedWrite[] =>
      this.planWrites(keys, map, fields, current, board.projectId, itemId);

    let pending = plan(BOARD_FIELD_KEYS);
    let refreshed = false;
    while (pending.length > 0) {
      const [write, ...rest] = pending;
      try {
        await this.applyWrite(write);
        pending = rest;
      } catch (error) {
        if (refreshed || !isStaleIdError(error)) throw error;
        refreshed = true;
        map = await resolveFieldIds(this.run, this.cfg, { ...idOptions, refresh: true });
        pending = plan(BOARD_FIELD_KEYS.slice(BOARD_FIELD_KEYS.indexOf(write.key)));
      }
    }
  }

  /**
   * PRs whose body links the issue with `Related to #N`. The search can miss PRs; the body is
   * parsed again here because search also matches text that is not a link (closing keywords, `#120`).
   * `bodyEditedAt` comes from one more query for all the PRs (`bodyEditTimes`).
   */
  async listTaskPrs(issue: number): Promise<PrInfo[]> {
    const rows =
      (await ghJson<PrRow[] | undefined>(this.run, [
        'pr', 'list', '--repo', this.repo, '--state', 'all',
        '--search', `"Related to #${issue}" in:body`,
        '--json', PR_FIELDS,
        '--limit', String(PR_LIST_LIMIT),
      ])) ?? [];
    assertNotCut(rows.length, PR_LIST_LIMIT, 'gh pr list');
    const linked = rows
      .filter(pr => parsePrBody(pr.body ?? '').issues.includes(issue))
      .sort((a, b) => a.number - b.number);
    const edited = await this.bodyEditTimes(linked);
    return linked.map(pr => toPrInfo(pr, edited.get(pr.id)));
  }

  /** `gh pr view`: no search index, so a PR opened seconds ago is found too. */
  async getPr(pr: number): Promise<PrInfo | undefined> {
    let row: PrRow;
    try {
      row = await ghJson<PrRow>(this.run, ['pr', 'view', String(pr), '--repo', this.repo, '--json', PR_FIELDS]);
    } catch (error) {
      if (error instanceof GhError && PR_NOT_FOUND.test(error.stderr)) return undefined;
      throw error;
    }
    return toPrInfo(row, (await this.bodyEditTimes([row])).get(row.id));
  }

  /**
   * When the bodies of `rows` were last edited, by node id; a PR whose body was never edited has no
   * entry. One GraphQL query for all of them. When it fails, every PR is left without a time and the
   * failure goes to `options.warn`: the call carries on, as it did before the times were read, so
   * a comment on a PR whose body was edited since can then not be told from one made on the current body.
   */
  private async bodyEditTimes(rows: readonly PrRow[]): Promise<Map<string, string>> {
    const times = new Map<string, string>();
    const ids = rows.map(row => row.id).filter(id => typeof id === 'string' && id !== '');
    if (ids.length === 0) return times;
    try {
      const data = await graphql<{ nodes?: ({ id?: string; lastEditedAt?: string | null } | null)[] | null }>(
        this.run,
        PR_EDIT_TIMES_QUERY,
        { ids },
      );
      for (const node of data?.nodes ?? []) {
        if (node?.id && typeof node.lastEditedAt === 'string') times.set(node.id, node.lastEditedAt);
      }
      return times;
    } catch (error) {
      const numbers = rows.map(row => `#${row.number}`).join(', ');
      this.options.warn?.(
        `could not read when the body of PR ${numbers} was last edited (${(error as Error).message}); ` +
          'owner commands on a PR whose body was edited after them are not caught',
      );
      return new Map();
    }
  }

  /**
   * The changed paths of a PR, paged, each once in GitHub's order, an old path of a rename after the new one. GitHub
   * lists at most 3,000 files, so the entries are checked against the PR's own count (`changed_files` of
   * `GET repos/{repo}/pulls/{n}`, a rename counted once as one entry): a shorter list rejects, as a PR judged on
   * a part could hide a file a gate looks for. An entry that names no file rejects for the same reason.
   */
  async listPrFiles(pr: number): Promise<string[]> {
    const rows = await ghPaginated<RestPrFile>(this.run, `repos/${this.repo}/pulls/${pr}/files?per_page=${MAX_PER_PAGE}`);
    const row = await ghJson<{ changed_files?: unknown } | undefined>(this.run, ['api', `repos/${this.repo}/pulls/${pr}`]);
    const total = row?.changed_files;
    if (typeof total !== 'number') {
      throw new Error(`GitHub did not return changed_files of PR #${pr}; refusing to judge the PR on a part`);
    }
    if (rows.length < total) {
      throw new Error(`GitHub listed ${rows.length} of ${total} files of PR #${pr}; refusing to judge the PR on a part`);
    }
    const paths = new Set<string>();
    for (const file of rows) {
      if (typeof file.filename !== 'string') {
        throw new Error(`GitHub listed a file of PR #${pr} with no filename; refusing to judge the PR on a part`);
      }
      paths.add(file.filename);
      if (typeof file.previous_filename === 'string') paths.add(file.previous_filename);
    }
    return [...paths];
  }

  /** What the repository and its default branch allow; see `readMergeSettings`. */
  getMergeSettings(): Promise<MergeSettings> {
    return readMergeSettings(this.run, this.repo, this.cfg.github.defaultBranch);
  }

  /**
   * `GET repos/{repo}/contents/{path}?ref=<default branch>`, decoded from base64. A 404 is no such file (`undefined`);
   * anything but a file whose content GitHub inlines as base64 rejects, so a caller never reads a part or a guess.
   */
  async readDefaultBranchFile(path: string): Promise<string | undefined> {
    const branch = this.cfg.github.defaultBranch;
    const route =
      `repos/${this.repo}/contents/${path.split('/').map(encodeURIComponent).join('/')}` +
      `?ref=${encodeURIComponent(branch)}`;
    let row: { type?: unknown; encoding?: unknown; content?: unknown } | undefined;
    try {
      row = await ghJson<typeof row>(this.run, ['api', route]);
    } catch (error) {
      if (error instanceof GhError && HTTP_404.test(error.stderr)) return undefined;
      throw error;
    }
    if (row?.type !== 'file' || row.encoding !== 'base64' || typeof row.content !== 'string') {
      throw new Error(`GitHub did not return ${path} on ${branch} as a file`);
    }
    return Buffer.from(row.content, 'base64').toString('utf8');
  }

  /**
   * Turns auto-merge on for the PR, for the head that was checked: GitHub refuses the call when the head is no longer
   * `expectedHeadOid`, and merges only once the branch protection's required checks pass. A push after auto-merge is on
   * is not stopped (the PR merges at the new head; `reconcile` records `merge-head-changed`). A PR that can merge right now is
   * refused with "clean status", as there is nothing to wait for; only after that report is it merged with
   * `mergePullRequest`, again for `expectedHeadOid`. Every other refusal rejects. Both mutations go out with the
   * token's own rights, which GitHub still applies; nothing here asks for an admin merge or a bypass.
   * `expectedHeadOid` must be a full 40-digit commit sha and `mergeMethod` one of `MergeMethod`: the mutations
   * would otherwise go without their head guard, or with GitHub's default method, so anything else rejects before
   * any `gh` call.
   */
  async enableAutoMerge(
    pr: number,
    input: { expectedHeadOid: string; mergeMethod: MergeMethod },
  ): Promise<'enabled' | 'merged'> {
    // JSON drops an undefined variable, so a head or method that is not what it should be must not reach the mutation.
    if (typeof input.expectedHeadOid !== 'string' || !FULL_SHA.test(input.expectedHeadOid)) {
      throw new Error(`enableAutoMerge needs the full 40-digit expectedHeadOid of PR #${pr}, got ${JSON.stringify(input.expectedHeadOid)}`);
    }
    if (typeof input.mergeMethod !== 'string' || !Object.hasOwn(MERGE_METHODS, input.mergeMethod)) {
      throw new Error(`enableAutoMerge needs a mergeMethod of merge, squash or rebase for PR #${pr}, got ${JSON.stringify(input.mergeMethod)}`);
    }
    const row = await ghJson<{ id?: unknown } | undefined>(this.run, [
      'pr', 'view', String(pr), '--repo', this.repo, '--json', 'id',
    ]);
    if (typeof row?.id !== 'string' || row.id === '') throw new Error(`GitHub did not return the node id of PR #${pr}`);
    const mutation = { input: { pullRequestId: row.id, expectedHeadOid: input.expectedHeadOid, mergeMethod: MERGE_METHODS[input.mergeMethod] } };
    try {
      await graphql(this.run, ENABLE_AUTO_MERGE_MUTATION, mutation);
      return 'enabled';
    } catch (error) {
      if (!(error instanceof GhError && CLEAN_STATUS.test(error.message))) throw error;
    }
    await graphql(this.run, MERGE_PULL_REQUEST_MUTATION, mutation);
    return 'merged';
  }

  /**
   * Looks at the newest `limit` deployments to `environment` (paging past GitHub's 100 per page
   * when needed) and returns those that succeeded, newest first.
   */
  async listSuccessfulDeployments(environment: string, limit: number): Promise<DeploymentInfo[]> {
    if (!(limit > 0)) return [];
    const perPage = Math.min(limit, MAX_PER_PAGE);
    const found: DeploymentInfo[] = [];
    let examined = 0;
    for (let page = 1; examined < limit; page += 1) {
      const rows =
        (await ghJson<DeploymentRow[] | undefined>(this.run, [
          'api',
          `repos/${this.repo}/deployments?environment=${encodeURIComponent(environment)}&per_page=${perPage}` +
            (page > 1 ? `&page=${page}` : ''),
        ])) ?? [];
      const batch = rows.slice(0, limit - examined);
      const statuses = await mapInChunks(batch, FETCH_CONCURRENCY, d => this.recentStatuses(d.id));
      batch.forEach((deployment, i) => {
        const recent = statuses[i] ?? [];
        if (SUCCEEDED.has(recent[0]?.state ?? '')) found.push(toDeploymentInfo(deployment, this.repo, recent));
      });
      examined += batch.length;
      if (rows.length < perPage) break;
    }
    return found.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.id - a.id);
  }

  /**
   * Looks through the newest releases (paging past GitHub's 100 per page when needed) until `limit`
   * published ones are found, skipping drafts and prereleases, and resolves each tag to its commit.
   */
  async listReleases(limit: number): Promise<ReleaseInfo[]> {
    if (!(limit > 0)) return [];
    const perPage = Math.min(limit, MAX_PER_PAGE);
    const published: (ReleaseRow & { published_at: string })[] = [];
    for (let page = 1; published.length < limit; page += 1) {
      const rows =
        (await ghJson<ReleaseRow[] | undefined>(this.run, [
          'api',
          `repos/${this.repo}/releases?per_page=${perPage}` + (page > 1 ? `&page=${page}` : ''),
        ])) ?? [];
      for (const row of rows) {
        if (!row.draft && !row.prerelease && row.published_at) {
          published.push({ ...row, published_at: row.published_at });
        }
      }
      if (rows.length < perPage) break;
    }
    const newest = published
      .sort((a, b) => Date.parse(b.published_at) - Date.parse(a.published_at))
      .slice(0, limit);
    const shas = await mapInChunks(newest, FETCH_CONCURRENCY, async row => {
      const tag = row.tag_name.split('/').map(encodeURIComponent).join('/');
      const sha = (await ghText(this.run, ['api', `repos/${this.repo}/commits/${tag}`, '--jq', '.sha'])).trim();
      if (!sha) throw new Error(`Could not resolve the tag "${row.tag_name}" to a commit`);
      return sha;
    });
    return newest.map((row, i) => ({
      tag: row.tag_name,
      sha: shas[i] as string,
      url: row.html_url,
      publishedAt: row.published_at,
    }));
  }

  /**
   * `a` is an ancestor of `b` when comparing `a...b` shows `b` ahead of `a` or identical. Only the
   * status is wanted, so the diff is cut to one commit and `--jq` keeps just that field.
   */
  async isAncestor(ancestorSha: string, descendantSha: string): Promise<boolean> {
    try {
      const status = await ghText(this.run, [
        'api',
        `repos/${this.repo}/compare/${ancestorSha}...${descendantSha}?per_page=1`,
        '--jq',
        '.status',
      ]);
      return status.trim() === 'ahead' || status.trim() === 'identical';
    } catch (error) {
      // Unrelated histories are not an error, just not ancestry; any other failure is.
      if (error instanceof GhError && /no common ancestor/i.test(error.stderr)) return false;
      throw error;
    }
  }

  async isOnDefaultBranch(sha: string): Promise<boolean> {
    const branch = this.cfg.github.defaultBranch.split('/').map(encodeURIComponent).join('/');
    const head = await ghJson<{ commit?: { sha?: string } } | undefined>(this.run, [
      'api',
      `repos/${this.repo}/branches/${branch}`,
    ]);
    const headSha = head?.commit?.sha;
    if (!headSha) throw new Error(`Could not read the head of branch "${this.cfg.github.defaultBranch}"`);
    return this.isAncestor(sha, headSha);
  }

  /** Creates the deployment without waiting for checks, then records it as successful. */
  async createDeployment(input: {
    environment: string;
    sha: string;
    target: string;
    description: string;
  }): Promise<DeploymentInfo> {
    const created = await this.send<DeploymentRow>('POST', `repos/${this.repo}/deployments`, {
      ref: input.sha,
      environment: input.environment,
      auto_merge: false,
      required_contexts: [],
      payload: { sdlc_target: input.target },
      description: input.description,
    });
    if (typeof created?.id !== 'number') {
      throw new Error(`GitHub did not create the deployment: ${JSON.stringify(created)}`);
    }
    let status: DeploymentStatusRow | undefined;
    try {
      status = await this.send<DeploymentStatusRow>('POST', `repos/${this.repo}/deployments/${created.id}/statuses`, {
        state: 'success',
      });
    } catch (error) {
      throw new Error(
        `Deployment ${created.id} was created but marking it successful failed: ${(error as Error).message}`,
        { cause: error },
      );
    }
    return toDeploymentInfo(created, this.repo, status ? [status] : []);
  }

  // --- internals -------------------------------------------------------------------------------

  /** Whether `repositoryUrl` (an issue object's `repository_url`, `.../repos/<owner>/<repo>`) is this repository; letter case does not matter. */
  private isThisRepo(repositoryUrl: string): boolean {
    return repositoryUrl.toLowerCase().endsWith(`/repos/${this.repo.toLowerCase()}`);
  }

  /** GitHub's count of the sub-issues of `group`, in every repository, open and closed (`sub_issues_summary.total`). */
  private async subIssueTotal(group: number): Promise<number> {
    const row = await ghJson<{ sub_issues_summary?: { total?: unknown } } | undefined>(this.run, [
      'api',
      `repos/${this.repo}/issues/${group}`,
    ]);
    const total = row?.sub_issues_summary?.total;
    if (typeof total !== 'number') {
      throw new Error(`GitHub did not return sub_issues_summary.total of #${group}; refusing to judge the group on a part`);
    }
    return total;
  }

  /** The numeric id of an issue (not its number), which the sub-issues API takes. */
  private async issueId(issue: number): Promise<number> {
    const row = await ghJson<{ id?: unknown } | undefined>(this.run, ['api', `repos/${this.repo}/issues/${issue}`]);
    if (typeof row?.id !== 'number') throw new Error(`GitHub did not return the id of #${issue}`);
    return row.id;
  }

  /** A REST write through `gh api`, with `body` as the JSON request body. */
  private send<T = unknown>(
    method: 'POST' | 'PATCH' | 'DELETE',
    endpoint: string,
    body?: unknown,
  ): Promise<T> {
    const args = ['api', '-X', method, endpoint, ...(body === undefined ? [] : ['--input', '-'])];
    return ghJson<T>(this.run, args, body);
  }

  /**
   * The logins whose state comments are trusted, lowercase: the authenticated user, the configured
   * owners and agents, and the Actions bot. Owners and agents may run `sdlc` under different
   * logins, and each must see the state the other wrote.
   */
  private async trustedAuthors(): Promise<ReadonlySet<string>> {
    const login = await this.authenticatedLogin();
    return trustedLogins(this.cfg, login);
  }

  /**
   * The login the tool comments as, looked up once per instance. A token that may not read
   * `/user` (the Actions `GITHUB_TOKEN`) yields `undefined`: only the owners, the agents and the
   * Actions bot are then trusted. Any other failure is not remembered, so the next call looks again.
   */
  authenticatedLogin(): Promise<string | undefined> {
    if (!this.login) {
      const lookup = ghText(this.run, ['api', 'user', '-q', '.login']).then(
        text => text.trim() || undefined,
        (error: unknown) => {
          if (error instanceof GhError && /HTTP 403|not accessible by integration/i.test(error.stderr)) {
            return undefined;
          }
          throw error;
        },
      );
      this.login = lookup;
      lookup.catch(() => {
        if (this.login === lookup) this.login = undefined;
      });
    }
    return this.login;
  }

  private fetchComments(issue: number): Promise<RestComment[]> {
    return ghPaginated<RestComment>(this.run, `repos/${this.repo}/issues/${issue}/comments?per_page=${MAX_PER_PAGE}`);
  }

  private async findStateComment(issue: number): Promise<RestComment | undefined> {
    const trusted = await this.trustedAuthors();
    return stateCommentOf(await this.fetchComments(issue), trusted);
  }

  private toTrackedTask(row: IssueRow, comment: RestComment, state: TaskState): TrackedTask {
    const issueOpen = row.state.toUpperCase() === 'OPEN';
    const closeReason = issueOpen ? undefined : CLOSE_REASONS[(row.stateReason ?? '').toUpperCase()];
    const issueCreatedAt = timeOf(row.createdAt);
    const issueClosedAt = issueOpen ? undefined : timeOf(row.closedAt);
    return {
      issue: row.number,
      title: row.title,
      issueOpen,
      ...(closeReason && { closeReason }),
      ...(issueCreatedAt !== undefined && { issueCreatedAt }),
      ...(issueClosedAt !== undefined && { issueClosedAt }),
      state,
      stateCommentId: String(comment.id),
      stateCommentUpdatedAt: comment.updated_at ?? comment.created_at,
      stateCommentBody: comment.body ?? '',
      labels: labelNames(row),
    };
  }

  /**
   * Reads the comments of the `sdlc:task` issues and sorts the issues into tracked and untracked.
   *
   * With `closedSince` that is every open issue (limit 2000) and then the closed issues updated on
   * or after that date (limit 1000), two queries each asserted not cut. An issue in both (closed
   * between the two reads) counts once, as the closed, later snapshot.
   *
   * A closed issue not updated since before `closedSince` has nothing left to converge, by
   * construction: reopening it updates it, so it is read again; a deployment never reopens a done
   * task; and a task that is not done under an issue someone closed has that issue reopened (and
   * so updated) by the first reconcile run after. Running reconcile at least once per lookback
   * period therefore misses nothing. Without `closedSince`, one `--state all` query reads
   * everything (limit 2000), the way `--all` asks.
   *
   * With `skipBacklog` the issues labelled `sdlc:backlog` are dropped from the listing here, before
   * their comments are read, so a long backlog costs nothing. The listing returns the labels and
   * the rows are filtered in code, never with a search qualifier: the search index can lag.
   */
  async scanTasks(opts: ScanOptions = {}): Promise<TaskScan> {
    const rows = await this.listTaskIssues(opts);
    const issues = rows
      .filter(row => !opts.skipBacklog || backlogLabelIn(labelNames(row)) === undefined)
      .sort((a, b) => a.number - b.number);
    const tracked: TrackedTask[] = [];
    const untracked: UntrackedIssue[] = [];
    if (issues.length === 0) return { tracked, untracked };

    const trusted = await this.trustedAuthors();
    const stateComments = await mapInChunks(issues, FETCH_CONCURRENCY, async row =>
      stateCommentOf(await this.fetchComments(row.number), trusted),
    );
    issues.forEach((row, i) => {
      const comment = stateComments[i];
      if (!comment) {
        untracked.push({ issue: row.number, title: row.title, reason: 'missing state comment' });
        return;
      }
      try {
        tracked.push(this.toTrackedTask(row, comment, readState(comment)));
      } catch (error) {
        if (!(error instanceof StateCommentError)) throw error;
        untracked.push({ issue: row.number, title: row.title, reason: error.message });
      }
    });
    return { tracked, untracked };
  }

  /** The `sdlc:task` issues of a scan, by issue number; see `scanTasks` for what is read. */
  private async listTaskIssues({ closedSince }: ScanOptions): Promise<IssueRow[]> {
    const list = async (state: string, limit: number, search?: string): Promise<IssueRow[]> => {
      const rows =
        (await ghJson<IssueRow[] | undefined>(this.run, [
          'issue', 'list', '--repo', this.repo, '--label', 'sdlc:task', '--state', state,
          ...(search === undefined ? [] : ['--search', search]),
          '--json', ISSUE_FIELDS, '--limit', String(limit),
        ])) ?? [];
      assertNotCut(rows.length, limit, 'gh issue list');
      return rows;
    };
    if (closedSince === undefined) return list('all', ALL_ISSUE_LIMIT);

    const open = await list('open', OPEN_ISSUE_LIMIT);
    const closed = await list('closed', CLOSED_ISSUE_LIMIT, `updated:>=${closedSince}`);
    const byNumber = new Map<number, IssueRow>();
    for (const row of [...open, ...closed]) byNumber.set(row.number, row);
    return [...byNumber.values()];
  }

  private async recentStatuses(deployment: number): Promise<DeploymentStatusRow[]> {
    const statuses = await ghJson<DeploymentStatusRow[] | undefined>(this.run, [
      'api',
      `repos/${this.repo}/deployments/${deployment}/statuses?per_page=${RECENT_STATUSES}`,
    ]);
    return statuses ?? [];
  }

  // --- board -----------------------------------------------------------------------------------

  /** The issue's node id, the configured project's id and the issue's item on that project, if any. */
  private async loadIssueBoard(issue: number): Promise<IssueBoard> {
    const { owner, ownerType, number } = this.cfg.github.project;
    if (number === undefined) {
      throw new BoardError('github.project.number is not set; run "sdlc board ensure" first');
    }
    const [repoOwner, repoName] = this.repo.split('/') as [string, string];
    const root = ownerType === 'org' ? 'organization' : 'user';
    const data = await graphql<BoardQueryData>(
      this.run,
      `query($repoOwner: String!, $repoName: String!, $issue: Int!, $projectOwner: String!, $projectNumber: Int!) {
        repository(owner: $repoOwner, name: $repoName) {
          issue(number: $issue) {
            id
            projectItems(first: 50) {
              pageInfo { hasNextPage }
              nodes {
                id
                project { id }
                fieldValues(first: 50) {
                  pageInfo { hasNextPage }
                  nodes {
                    ... on ProjectV2ItemFieldTextValue { text field { ... on ProjectV2FieldCommon { id } } }
                    ... on ProjectV2ItemFieldSingleSelectValue { optionId field { ... on ProjectV2FieldCommon { id } } }
                  }
                }
              }
            }
          }
        }
        boardOwner: ${root}(login: $projectOwner) { projectV2(number: $projectNumber) { id } }
      }`,
      { repoOwner, repoName, issue, projectOwner: owner, projectNumber: number },
    );
    const found = data.repository?.issue;
    if (!found) throw new Error(`Issue #${issue} not found in ${this.repo}`);
    const projectId = data.boardOwner?.projectV2?.id;
    if (!projectId) throw new BoardError(`Project #${number} not found for ${ownerType} "${owner}"`);

    if (found.projectItems.pageInfo?.hasNextPage) {
      throw new Error(
        `Issue #${issue} is on more than 50 project boards; cannot tell whether it is on project #${number}`,
      );
    }
    const node = found.projectItems.nodes.find(n => n.project.id === projectId);
    if (!node) return { issueId: found.id, projectId };
    if (node.fieldValues.pageInfo?.hasNextPage) {
      throw new Error(`Issue #${issue} has more than 50 field values on project #${number}; some are not visible`);
    }
    const values = new Map<string, string>();
    for (const value of node.fieldValues.nodes) {
      const fieldId = value.field?.id;
      if (fieldId === undefined) continue;
      if (typeof value.optionId === 'string') values.set(fieldId, value.optionId);
      else if (typeof value.text === 'string') values.set(fieldId, value.text);
    }
    return { issueId: found.id, projectId, item: { id: node.id, values } };
  }

  /** Adds the issue to the project (GitHub returns the existing item when it is already there). */
  private async addItem(projectId: string, issueId: string): Promise<string> {
    const data = await graphql<{ addProjectV2ItemById: { item: { id: string } | null } | null }>(
      this.run,
      `mutation($input: AddProjectV2ItemByIdInput!) {
        addProjectV2ItemById(input: $input) { item { id } }
      }`,
      { input: { projectId, contentId: issueId } },
    );
    const id = data.addProjectV2ItemById?.item?.id;
    if (!id) throw new Error('GitHub did not return the new board item');
    return id;
  }

  /**
   * The writes that bring `keys` in line with `fields`, given the item's `current` values. Throws
   * before anything is written when a single-select value has no option on the board. A read item
   * has no value where the board shows none, so an empty field needs no clear; when the item's
   * values were not read (`current` is undefined) a stale one may be there, so every empty field
   * is cleared.
   */
  private planWrites(
    keys: (keyof BoardFields)[],
    map: FieldMap,
    fields: BoardFields,
    current: Map<string, string> | undefined,
    projectId: string,
    itemId: string,
  ): PlannedWrite[] {
    const writes: PlannedWrite[] = [];
    for (const key of keys) {
      const entry = map[key];
      const value = fields[key];
      const have = current?.get(entry.id);
      const target = { projectId, itemId, fieldId: entry.id };
      if (value === '') {
        if (current === undefined || (have !== undefined && have !== '')) {
          writes.push({ key, clear: true, input: target });
        }
      } else if (entry.options) {
        const optionId = findOption(entry.options, value);
        if (optionId === undefined) {
          throw new Error(
            `Board field "${FIELD_NAMES[key]}" has no option "${value}"; run "sdlc board ensure" to add it`,
          );
        }
        if (have !== optionId) {
          writes.push({ key, clear: false, input: { ...target, value: { singleSelectOptionId: optionId } } });
        }
      } else if (have !== value) {
        writes.push({ key, clear: false, input: { ...target, value: { text: value } } });
      }
    }
    return writes;
  }

  private async applyWrite(write: PlannedWrite): Promise<void> {
    if (write.clear) {
      await graphql(
        this.run,
        `mutation($input: ClearProjectV2ItemFieldValueInput!) {
          clearProjectV2ItemFieldValue(input: $input) { projectV2Item { id } }
        }`,
        { input: write.input },
      );
    } else {
      await graphql(
        this.run,
        `mutation($input: UpdateProjectV2ItemFieldValueInput!) {
          updateProjectV2ItemFieldValue(input: $input) { projectV2Item { id } }
        }`,
        { input: write.input },
      );
    }
  }
}
