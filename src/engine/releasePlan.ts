import { isAbsolute } from 'node:path';
import { reasonOf, trackerStep, type CommandContext } from '../commands/context.js';
import type { Config } from '../config/schema.js';
import { groupProgress, isCancelled, memberOf } from '../core/groups.js';
import { nextVersion, readVersion, RELEASE_MILESTONE, versionAbove } from '../core/release.js';
import type { ReleaseConfig } from '../core/types.js';
import type { GitRunner } from '../install/provision.js';
import type { IssueInfo, MilestoneInfo, TrackedTask } from '../tracker/types.js';
import { mergeShasOf } from './deployments.js';
import { lookbackScan, memberTasks } from './reconcile.js';

/** What every `sdlc release` command is refused with when the config has no `release` block. */
export const RELEASE_NEEDS_BLOCK = 'release needs a release block in sdlc.config.yaml';

/** The reason of a plan that has no member: there is nothing to release. */
export const NOTHING_TO_RELEASE = 'nothing awaits a release target';

/** A task that goes into the release. */
export interface ReleaseMember {
  issue: number;
  title: string;
  /** The task type id. */
  type: string;
  /** Every target the task still waits on, by name: the release one and any other. The release delivers only its own. */
  targets: string[];
}

/**
 * How a feature group stands in the plan:
 * - `complete`: no member is still being worked on, so the whole group ships;
 * - `inert`: the group is unfinished, and every merged member says it leaves its code inert;
 * - `holding`: the group is unfinished and a merged member is not known to be inert; it holds the release.
 */
export type GroupState = 'complete' | 'inert' | 'holding';

/** A group with a member among the release members. */
export interface ReleaseGroup {
  issue: number;
  title: string;
  state: GroupState;
  /** The merged members that hold the release, by issue number; empty unless `state` is `holding`. */
  holding: number[];
}

export interface ReleasePlan {
  /** The version in the version file. */
  current: string;
  /** The version the release gets. With no member there is no release, and it is `current`. */
  version: string;
  /** One short line: why the bump is what it is (`NOTHING_TO_RELEASE` when there is no member). */
  reason: string;
  /** Tasks awaiting deployment that wait on a target delivered by a release, by issue number. */
  members: ReleaseMember[];
  /** Groups with a member among `members`, by issue number. Empty without a `flow` block. */
  groups: ReleaseGroup[];
  /** A group holds the release: nothing was written, and no candidate can be cut. */
  held: boolean;
  /** The milestone of the release; only when the plan wrote it (`write`, not held, at least one member). */
  milestone?: { number: number; title: string };
}

/** The refusal of a plan while the current version is tagged and a member that the tag holds still waits. */
export const unfinishedRelease = (current: string): string =>
  `v${current} is tagged but its release is not finished: wait for the release to publish and for sdlc reconcile, ` +
  'or re-run its release workflow';

/** The `release` block of the config, or a refusal that points at the file. */
export function requireRelease(cfg: Config): ReleaseConfig {
  if (cfg.release === undefined) throw new Error(RELEASE_NEEDS_BLOCK);
  return cfg.release;
}

/**
 * A path of the config that must stay inside the repository: `value` as it is, or an error naming `key`
 * when it is absolute (also in the Windows forms) or has a `..` segment (with `/` or `\`). It is checked
 * before any file is read, since the file is read and later written.
 */
export function repoRelativePath(key: string, value: string): string {
  const escapes =
    isAbsolute(value) || /^[A-Za-z]:/.test(value) || value.startsWith('\\') || value.split(/[\\/]/).includes('..');
  if (escapes) {
    throw new Error(`${key} must be a path inside the repository, not an absolute one or one with "..": "${value}"`);
  }
  return value;
}

async function currentVersion(readFile: (path: string) => Promise<string>, file: string): Promise<string> {
  let text: string;
  try {
    text = await readFile(file);
  } catch (error) {
    throw new Error(`cannot read the version file ${file}: ${reasonOf(error)}`, { cause: error });
  }
  return readVersion(file, text);
}

/**
 * The tasks a release ships: awaiting deployment and still waiting on at least one target that a release
 * delivers (`deploy.via: release`). A task that waits on other targets only is deployed as always. No git
 * check: a task is awaiting deployment because reconcile saw its PR merged into the default branch, and
 * reconcile records no other merge.
 */
function releaseMembers(cfg: Config, tasks: readonly TrackedTask[]): TrackedTask[] {
  const viaRelease = new Set(cfg.targets.filter(target => target.deploy.via === 'release').map(target => target.name));
  return tasks
    .filter(
      ({ state }) => state.status === 'awaiting_deployment' && state.pendingTargets.some(target => viaRelease.has(target)),
    )
    .sort((a, b) => a.issue - b.issue);
}

/** A member that merged: awaiting deployment or done, and not a cancelled task, which never ships. */
const merged = ({ issue, state }: TrackedTask): boolean =>
  (state.status === 'awaiting_deployment' || state.status === 'done') && !isCancelled(memberOf(issue, state));

/**
 * The commit the tag `v<version>` points at on origin (an annotated tag peeled), or `undefined` when origin has
 * no such tag. Asked with `git ls-remote`, so a tag that was not fetched counts; a failed call is an error.
 */
async function taggedCommit(git: GitRunner, version: string): Promise<string | undefined> {
  const ref = `refs/tags/v${version}`;
  const result = await git(['ls-remote', '--tags', 'origin', ref, `${ref}^{}`]);
  if (result.code !== 0) {
    const why = result.stderr.trim().split('\n')[0] || `exit ${result.code}`;
    throw new Error(`cannot check whether v${version} is tagged on origin: ${why}`);
  }
  const shas = new Map<string, string>();
  for (const line of result.stdout.split('\n')) {
    const [sha, name] = line.trim().split(/\s+/);
    if (sha && name) shas.set(name, sha);
  }
  return shas.get(`${ref}^{}`) ?? shas.get(ref);
}

/**
 * Refuses the plan while `v<current>` is tagged on origin and a release member is in that tag: the release PR of
 * `v<current>` merged, but the release was not published yet (or its workflow failed), or `sdlc reconcile` has not
 * run since, so the members it shipped still await deployment. Planning on would bump past `v<current>` and list
 * them again. A member is in the tag when every merge commit of its PRs is an ancestor of the tagged commit, the
 * rule reconcile uses to mark a release target deployed. Members merged after the tag are not in it and are planned.
 */
async function refuseUnfinishedRelease(
  ctx: CommandContext,
  git: GitRunner,
  current: string,
  tasks: readonly TrackedTask[],
): Promise<void> {
  const tagged = await taggedCommit(git, current);
  if (tagged === undefined) return;
  for (const task of tasks) {
    const shas = mergeShasOf(task.state);
    if (shas.length === 0) continue;
    let inTag = true;
    for (const sha of shas) {
      if (!(await trackerStep('isAncestor', task.issue, () => ctx.tracker.isAncestor(sha, tagged)))) {
        inTag = false;
        break;
      }
    }
    if (inTag) throw new Error(unfinishedRelease(current));
  }
}

interface GroupCheck {
  groups: ReleaseGroup[];
  /** The group issues as `listGroups` read them, by number: the milestone each is in. */
  issues: Map<number, IssueInfo>;
}

/**
 * The check of every group with a member among the release members. A group is found from the actual
 * parent of each release member, never from the `group` key of its Ready record (the task may have left
 * the group since its plan was published), and only with a `flow` block, since groups need one.
 *
 * A group whose progress is not `in_progress` is `complete`. Otherwise it is unfinished, and every merged
 * member must have `inert: true` in its stored Ready record: one with `inert: false`, with a record that
 * says nothing about `inert`, or with no record at all (published before groups, or before `flow`) holds,
 * and is named. Cancelled members count as done and never hold; a sub-issue that is no task is skipped.
 */
async function checkGroups(
  ctx: CommandContext,
  members: readonly TrackedTask[],
  scanned: readonly TrackedTask[],
): Promise<GroupCheck> {
  const result: GroupCheck = { groups: [], issues: new Map() };
  if (ctx.cfg.flow === undefined) return result;

  const parents = new Set<number>();
  for (const { issue } of members) {
    const parent = await trackerStep('getParent', issue, () => ctx.tracker.getParent(issue));
    // A parent in another repository is no group of this one; its number must not be compared with a local one.
    if (typeof parent === 'number') parents.add(parent);
  }
  if (parents.size === 0) return result;

  const known = new Map(scanned.map(task => [task.issue, task]));
  const listed = await trackerStep('listGroups', undefined, () => ctx.tracker.listGroups());
  // A closed group is judged on its members too: reconcile reopens it while one is not done.
  for (const info of listed.filter(group => parents.has(group.number)).sort((a, b) => a.number - b.number)) {
    const numbers = await trackerStep('listSubIssues', info.number, () => ctx.tracker.listSubIssues(info.number));
    const tasks = await memberTasks(ctx.tracker, numbers, known);
    const progress = groupProgress(tasks.map(task => memberOf(task.issue, task.state)));
    const holding =
      progress === 'in_progress'
        ? tasks.filter(task => merged(task) && task.state.stages.planning?.ready?.inert !== true).map(task => task.issue)
        : [];
    const state: GroupState = progress !== 'in_progress' ? 'complete' : holding.length > 0 ? 'holding' : 'inert';
    result.groups.push({ issue: info.number, title: info.title, state, holding });
    result.issues.set(info.number, info);
  }
  return result;
}

/**
 * Writes the milestone of the release and puts the members in it, and each group that ships complete.
 * The milestone is, in this order:
 * 1. the open `v<version>`, when there is one (a re-run);
 * 2. else the one open release milestone (`v<x.y.z>`) above `current` that holds any member, renamed to
 *    `v<version>`: a re-run with another version must not leave a second milestone. When members sit in two or
 *    more, none is renamed; a milestone of `current` or a lower version is never renamed;
 * 3. else a new one.
 * A member in another open release milestone is moved. An issue already in the milestone is left alone, so a
 * re-run writes nothing. A closed `v<version>` is refused, as GitHub refuses a second milestone with that title.
 */
async function writeMilestone(
  ctx: CommandContext,
  current: string,
  version: string,
  members: readonly TrackedTask[],
  check: GroupCheck,
): Promise<{ number: number; title: string }> {
  const title = `v${version}`;
  const all = await trackerStep('listMilestones', undefined, () => ctx.tracker.listMilestones('all'));
  const closed = all.find(milestone => milestone.title === title && milestone.state === 'closed');
  if (closed !== undefined) {
    throw new Error(`milestone ${title} is closed (#${closed.number}); reopen it, or release another version`);
  }

  const read = new Map<number, number | undefined>();
  for (const { issue } of members) {
    read.set(issue, (await trackerStep('getIssue', issue, () => ctx.tracker.getIssue(issue))).milestone?.number);
  }

  const open = all.filter(milestone => milestone.state === 'open');
  let target: MilestoneInfo | undefined = open.find(milestone => milestone.title === title);
  if (target === undefined) {
    // A milestone of `v<current>` or a lower version belongs to a release that was cut: it is never renamed.
    const holding = open.filter(
      milestone =>
        RELEASE_MILESTONE.test(milestone.title) &&
        versionAbove(milestone.title.slice(1), current) &&
        [...read.values()].includes(milestone.number),
    );
    if (holding.length === 1) {
      await trackerStep('updateMilestone', undefined, () => ctx.tracker.updateMilestone(holding[0].number, { title }));
      target = { ...holding[0], title };
    } else {
      const number = await trackerStep('createMilestone', undefined, () => ctx.tracker.createMilestone(title));
      target = { number, title, state: 'open', openIssues: 0, closedIssues: 0 };
    }
  }

  const { number } = target;
  const assign = async (issue: number, current: number | undefined): Promise<void> => {
    if (current !== number) await trackerStep('setMilestone', issue, () => ctx.tracker.setMilestone(issue, number));
  };
  for (const [issue, current] of read) await assign(issue, current);
  for (const group of check.groups.filter(candidate => candidate.state === 'complete')) {
    await assign(group.issue, check.issues.get(group.issue)?.milestone?.number);
  }
  return { number, title };
}

/**
 * The plan of the next release, read from GitHub and the version file; writes nothing but the milestone.
 *
 * The members are the tasks awaiting deployment that wait on a release target. With none, the plan says so
 * and nothing is written. Otherwise the version is the bump of their types (a feature is a minor one, any
 * other type a patch) from the version in the version file, or `input.version`, which must be greater. The
 * groups are checked as `checkGroups` says; a plan with a `holding` group is `held`.
 *
 * With `write`, a plan that is not held writes the milestone (`writeMilestone`) and names it; a held plan
 * writes nothing. A plan that is not held is refused, with nothing written, while `v<current>` is tagged on origin
 * and a member is in that tag (`refuseUnfinishedRelease`); `git` runs in the main checkout for that check.
 * `readFile` reads a file relative to the repository root; the version file's path is refused before it is read
 * when it is absolute or has a `..` segment. Needs the `release` block.
 */
export async function planRelease(
  ctx: CommandContext,
  input: { version?: string; readFile: (path: string) => Promise<string>; git: GitRunner; write: boolean },
): Promise<ReleasePlan> {
  const release = requireRelease(ctx.cfg);
  const versionFile = repoRelativePath('release.version_file', release.versionFile);
  const current = await currentVersion(input.readFile, versionFile);

  const scan = await trackerStep('scanTasks', undefined, () => ctx.tracker.scanTasks(lookbackScan(ctx.cfg, ctx.now())));
  const tasks = releaseMembers(ctx.cfg, scan.tracked);
  if (tasks.length === 0) {
    return { current, version: current, reason: NOTHING_TO_RELEASE, members: [], groups: [], held: false };
  }

  const { version, reason } = nextVersion(
    current,
    tasks.map(task => task.state.type),
    input.version,
  );
  const check = await checkGroups(ctx, tasks, scan.tracked);
  const held = check.groups.some(group => group.state === 'holding');
  const members = tasks.map(
    (task): ReleaseMember => ({
      issue: task.issue,
      title: task.title,
      type: task.state.type,
      targets: [...task.state.pendingTargets].sort(),
    }),
  );
  if (!held) await refuseUnfinishedRelease(ctx, input.git, current, tasks);
  const milestone = input.write && !held ? await writeMilestone(ctx, current, version, tasks, check) : undefined;
  return { current, version, reason, members, groups: check.groups, held, ...(milestone && { milestone }) };
}
