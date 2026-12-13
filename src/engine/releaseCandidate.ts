import { join } from 'node:path';
import { reasonOf, shortSha, trackerStep, type CommandContext } from '../commands/context.js';
import { gateRun, type GateRan, type GateRunner } from '../commands/gate.js';
import { readVersion, rebuildChangelog, writeVersion } from '../core/release.js';
import type { GitRunner } from '../install/provision.js';
import {
  NOTHING_TO_RELEASE,
  planRelease,
  repoRelativePath,
  requireRelease,
  type ReleaseGroup,
  type ReleaseMember,
} from './releasePlan.js';

/** The linked worktree the release branch is built in, relative to the main checkout. The user's checkout is never touched. */
export const RELEASE_WORKTREE = '.worktrees/release';

/** The head branches of release PRs start with this; the open release PR is found by it. */
export const RELEASE_BRANCH_PREFIX = 'release/v';

/** A release branch, `release/v<x.y.z>`; another branch with the prefix is no release PR of this command's. */
const RELEASE_BRANCH = /^release\/v\d+\.\d+\.\d+$/;

/** What `sdlc release candidate` needs beyond a command's context. */
export interface ReleaseContext extends CommandContext {
  /** The root of the main checkout, where `.worktrees/release` is made. */
  root: string;
  /** Git, run in the main checkout. */
  git: GitRunner;
  /** Git and the gate's shell, run in `dir` (the release worktree). */
  inDir: (dir: string) => { git: GitRunner; runGate: GateRunner };
  /** Writes a file, by its absolute path. */
  writeFile: (path: string, text: string) => Promise<void>;
}

export type ReleaseContextFactory = () => ReleaseContext | Promise<ReleaseContext>;

export type GateOutcome = 'passed' | 'failed' | 'not configured';

export interface ReleaseCandidate {
  pr: { number: number; url: string };
  /** The PR was opened by this run; `false` when the open PR of the branch was updated. */
  created: boolean;
  version: string;
  /** The commit of `origin/<default>` the candidate was built from. */
  base: string;
  branch: string;
  /** A `release: v<version>` commit was made; `false` when the branch already had the files. */
  committed: boolean;
  gate: GateOutcome;
  /** The gate result as one line, as the PR body has it. */
  gateSummary: string;
  /** The PR of an earlier version, closed in favour of this one; its branch is kept. */
  closedPr?: number;
}

/** How the body of every release PR starts (`releasePrBody`); `sdlc merge` leaves a PR whose body starts so to the owner. */
export const RELEASE_PR_BODY_PREFIX = 'Release: v';

export interface ReleasePrBodyInput {
  version: string;
  base: string;
  members: readonly ReleaseMember[];
  groups: readonly ReleaseGroup[];
  /** The gate result, one line. */
  gate: string;
  /** The plan's notes, one line each. */
  notes?: readonly string[];
}

/** Text from an issue, a config or a tool on one line, so it can never start a line of the body. */
const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();

/**
 * GitHub's closing keywords (close, closes, closed, fix, fixes, fixed, resolve, resolves, resolved) as whole words,
 * where an issue reference follows: `#13`, `GH-13`, `owner/repo#13` or an issue URL, after an optional colon.
 */
const CLOSING_KEYWORD =
  /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b(?=:?\s+(?:#|GH-|https?:\/\/|[\w.-]+\/[\w.-]+#))/gi;

/**
 * A title on one line, with a word joiner (U+2060) after the first letter of each closing keyword and after each
 * `#` or `GH-` that a digit follows. GitHub then reads neither a closing keyword nor an issue reference in it, so a
 * title such as `Fixes #13` or `Fixes https://github.com/o/r/issues/13` closes nothing when the release PR merges.
 */
const titleLine = (text: string): string =>
  oneLine(text)
    .replace(CLOSING_KEYWORD, (word: string) => `${word[0]}\u2060${word.slice(1)}`)
    .replace(/(#|\bGH-)(?=\d)/gi, '$1\u2060');

/**
 * The body of the release PR. It starts with `Release: v<version>`, `Base: <sha>` and `Includes #a, #b`, then
 * lists the members, the groups, the gate and the notes. It never says `Related to` and has no `Scope:` line, so
 * `reconcile` never takes the release PR for a task's PR. Titles and the gate text are put on one line after a
 * fixed prefix, so a title that reads `Related to #12` cannot start a line either, and the issue references in
 * titles are broken (`titleLine`), so a title that reads `Fixes #13` closes nothing when the PR merges.
 */
export function releasePrBody(input: ReleasePrBodyInput): string {
  const lines = [
    `${RELEASE_PR_BODY_PREFIX}${input.version}`,
    `Base: ${input.base}`,
    `Includes ${input.members.map(member => `#${member.issue}`).join(', ')}`,
    '',
    '### Members',
    '',
    ...input.members.map(
      member => `- #${member.issue} ${titleLine(member.title)} (${member.type}; waits on ${member.targets.join(', ')})`,
    ),
  ];
  if (input.groups.length > 0) {
    lines.push('', '### Groups', '', ...input.groups.map(group => `- #${group.issue} ${titleLine(group.title)}: ${group.state}`));
  }
  lines.push('', '### Release gate', '', `- ${oneLine(input.gate)}`);
  if (input.notes !== undefined && input.notes.length > 0) {
    lines.push('', '### Notes', '', ...input.notes.map(note => `- ${oneLine(note)}`));
  }
  return `${lines.join('\n')}\n`;
}

/** The first line of git's complaint, or the exit code. */
const complaint = (result: { code: number; stderr: string }): string =>
  result.stderr.trim().split('\n')[0] || `exit ${result.code}`;

/** The output of a git call that must succeed. */
async function must(git: GitRunner, args: string[]): Promise<string> {
  const result = await git(args);
  if (result.code !== 0) throw new Error(`git ${args.join(' ')} failed: ${complaint(result)}`);
  return result.stdout;
}

/** The trimmed output of a git call, `undefined` when it failed or printed nothing. */
async function answer(git: GitRunner, args: string[]): Promise<string | undefined> {
  const result = await git(args);
  const text = result.code === 0 ? result.stdout.trim() : '';
  return text === '' ? undefined : text;
}

/** Whether git printed paths, and all of them are `own`; a failed call proves nothing, so it is `false`. */
async function touchesOnly(git: GitRunner, args: string[], own: ReadonlySet<string>): Promise<boolean> {
  const result = await git(args);
  if (result.code !== 0) return false;
  return result.stdout.split('\n').filter(path => path !== '').every(path => own.has(path));
}

/**
 * How many commits of `range` this command did not make and cannot make again. A commit is its own only when it
 * changes nothing but `ownFiles` (the version file and the changelog), which the command writes again anyway:
 * - its `release: v<version>` commit (one parent) whose diff against that parent names no other path, so a commit
 *   amended by hand is the owner's; or
 * - a merge whose second parent is reachable from `remote` (the merge of `origin/<default>` it makes, conflicts in
 *   the two files settled or not) and whose `diff-tree --cc` names no other path: that lists the paths where the
 *   merge result differs from both parents, which are the ones somebody resolved by hand.
 */
async function foreignCommits(
  git: GitRunner,
  range: string,
  version: string,
  remote: string,
  ownFiles: readonly string[],
): Promise<number> {
  const own = new Set(ownFiles);
  const log = await must(git, ['log', '--format=%H%x00%P%x00%s', range]);
  let foreign = 0;
  for (const line of log.split('\n').filter(entry => entry.trim() !== '')) {
    const [sha = '', parentList = '', subject = ''] = line.split('\0');
    const parents = parentList.split(' ').filter(Boolean);
    if (parents.length === 1 && subject === `release: v${version}`) {
      if (await touchesOnly(git, ['diff', '--name-only', `${sha}^`, sha], own)) continue;
    } else if (parents.length === 2 && (await git(['merge-base', '--is-ancestor', parents[1]!, remote])).code === 0) {
      if (await touchesOnly(git, ['diff-tree', '--cc', '--name-only', '--no-commit-id', sha], own)) continue;
    }
    foreign += 1;
  }
  return foreign;
}

/** The git path of a config path: `./a` and `a` are one file. */
const gitPath = (path: string): string => path.replace(/^(?:\.\/)+/, '');

/**
 * How the owner removes a left release worktree. Setup or the gate can leave untracked files in it, and then
 * `git worktree remove` refuses: forcing it is the owner's call, never this command's.
 */
const REMOVE_WORKTREE =
  `check it with git -C ${RELEASE_WORKTREE} status, then remove it with git worktree remove ${RELEASE_WORKTREE}; ` +
  "if git refuses because of leftover files, removing it with --force is the owner's decision";

const STALE_WORKTREE = `${RELEASE_WORKTREE} is left from an earlier run: ${REMOVE_WORKTREE}. Then run sdlc release candidate again`;

/** `.worktrees/release` is there, but as a plain directory: git cannot remove it, the owner looks at it. */
const UNLISTED_WORKTREE = (why: string): string =>
  `${RELEASE_WORKTREE} exists but git does not list it as a worktree (${why}): ` +
  'look at what is in it, then move or delete the directory yourself, and run sdlc release candidate again';

/** The worktree paths of `git worktree list --porcelain`. */
const worktreePaths = (listing: string): string[] =>
  listing
    .split('\n')
    .filter(line => line.startsWith('worktree '))
    .map(line => line.slice('worktree '.length));

function heldMessage(groups: readonly ReleaseGroup[]): string {
  const holding = groups
    .filter(group => group.state === 'holding')
    .map(group => `group #${group.issue} ${group.title} by ${group.holding.map(issue => `#${issue}`).join(', ')}`);
  return `the release is held: ${holding.join('; ')} (merged without "inert: true" while the group is unfinished); see sdlc release plan`;
}

/** The gate result as one line: what passed, or the first check that failed. */
function describeGate(ran: GateRan, range: string): string {
  const where = `release gate on ${range}, ${ran.plan.mode}`;
  if (ran.passed) return `passed: ${where}, ${ran.results.length} check(s)`;
  const failed = ran.results.find(result => result.exitCode !== 0);
  if (failed !== undefined) return `failed: ${failed.command} exited ${failed.exitCode} (${where})`;
  if (ran.checkoutChanged === true) return `failed: the checks changed the checkout (${ran.checkoutChange}) (${where})`;
  return `failed: not every check ran (${where})`;
}

/**
 * Runs the release gate in the worktree on `<previous tag>..HEAD`; the previous tag is the newest `v*` tag
 * reachable from `base`, or the root commit when there is none. The `release.setup` commands run first, in the
 * worktree, one after the other (a fresh worktree has no installed dependencies); the first that fails, or cannot
 * start, makes the gate failed and runs nothing more. Without a `quality` block there is no release gate, setup
 * is skipped, and the step passes. A gate that cannot run at all counts as failed: the PR says why.
 */
async function releaseGate(
  ctx: ReleaseContext,
  inWorktree: { git: GitRunner; runGate: GateRunner },
  base: string,
): Promise<{ gate: GateOutcome; summary: string }> {
  if (ctx.cfg.quality === undefined) return { gate: 'not configured', summary: 'no release gate configured' };
  for (const command of ctx.cfg.release?.setup ?? []) {
    let exitCode: number;
    try {
      exitCode = await inWorktree.runGate(command);
    } catch (error) {
      return { gate: 'failed', summary: `failed: setup command ${command} could not run: ${reasonOf(error)}` };
    }
    if (exitCode !== 0) return { gate: 'failed', summary: `failed: setup command ${command} exited ${exitCode}` };
  }
  const tag = await answer(inWorktree.git, ['describe', '--tags', '--abbrev=0', '--match', 'v*', base]);
  const root = tag === undefined ? (await answer(inWorktree.git, ['rev-list', '--max-parents=0', base]))?.split('\n')[0] : undefined;
  const from = tag ?? root;
  if (from === undefined) return { gate: 'failed', summary: `failed: no v* tag and no root commit found from ${shortSha(base)}` };
  const range = `${from}..HEAD`;
  const shown = `${tag ?? shortSha(from)}..HEAD`;
  try {
    const ran = await gateRun({ ...ctx, ...inWorktree }, { range });
    return { gate: ran.passed ? 'passed' : 'failed', summary: describeGate(ran, shown) };
  } catch (error) {
    return { gate: 'failed', summary: `failed: the release gate could not run on ${shown}: ${reasonOf(error)}` };
  }
}

/**
 * Builds the release candidate: the branch `release/v<version>` with one commit `release: v<version>`, the
 * release gate run on it, and the release PR into the default branch opened or updated.
 *
 * 1. The plan runs first (`write`: it assigns the milestone); a held plan, or one with no member, is refused
 *    before any git command, and the plan itself refuses while `v<current>` is tagged and its release is not
 *    finished. `readFile` is the plan's reader of the version file.
 * 2. `git fetch origin`; the base is `origin/<default>`. The version file and the changelog are read from it,
 *    so neither depends on the user's checkout. A version that is not the one the plan read is refused.
 * 3. The work is done in the linked worktree `.worktrees/release`, detached at the base: a new branch from the
 *    base, or the branch from `origin` with `origin/<default>` merged into it. A local branch of that name is reset
 *    to the start point only when every commit the start point lacks is one this command makes (`foreignCommits`):
 *    its own `release: v<version>` commit, or a merge of `origin/<default>`, and only when that commit changes
 *    nothing but the version file and the changelog; otherwise the run is refused. A merge
 *    that conflicts only in the two release files is settled with the content written anyway; any other conflict
 *    is aborted and refused.
 * 4. The version file gets the version; the changelog is rebuilt from the base's (`rebuildChangelog`), so a
 *    re-run keeps entries that landed since. One commit, none when nothing changed.
 * 5. The `release.setup` commands and the release gate (`releaseGate`), then `git push origin release/v<version>`:
 *    never a force-push. A failed setup or gate still pushes and opens the PR, which says it failed.
 * 6. The worktree is removed (`git worktree remove`, never forced), also when a step failed; one that cannot be
 *    removed is named in the error.
 * 7. The open PR of the branch is updated, or a new one opened. An open PR of another release version is then
 *    closed, and a comment on it names the new one; its branch is kept.
 */
export async function releaseCandidate(
  ctx: ReleaseContext,
  input: { version?: string; readFile: (path: string) => Promise<string> },
): Promise<ReleaseCandidate> {
  const release = requireRelease(ctx.cfg);
  const versionFile = gitPath(repoRelativePath('release.version_file', release.versionFile));
  const changelog = gitPath(repoRelativePath('release.changelog', release.changelog));
  const plan = await planRelease(ctx, {
    ...(input.version !== undefined && { version: input.version }),
    readFile: input.readFile,
    git: ctx.git,
    write: true,
  });
  if (plan.held) throw new Error(heldMessage(plan.groups));
  if (plan.members.length === 0) throw new Error(`${NOTHING_TO_RELEASE}: there is no release candidate to build`);
  const { version } = plan;

  const worktree = join(ctx.root, ...RELEASE_WORKTREE.split('/'));
  const listed = worktreePaths(await must(ctx.git, ['worktree', 'list', '--porcelain']));
  if (listed.some(path => path === worktree || path.replace(/\\/g, '/').endsWith(`/${RELEASE_WORKTREE}`))) {
    throw new Error(STALE_WORKTREE);
  }

  await must(ctx.git, ['fetch', 'origin']);
  const defaultBranch = ctx.cfg.github.defaultBranch;
  const remote = `origin/${defaultBranch}`;
  const base = await answer(ctx.git, ['rev-parse', '--verify', `${remote}^{commit}`]);
  if (base === undefined) throw new Error(`cannot resolve ${remote}: is the remote origin there?`);
  const baseVersionText = await must(ctx.git, ['show', `${base}:${versionFile}`]);
  if (readVersion(versionFile, baseVersionText) !== plan.current) {
    throw new Error(`${remote} moved while the release was planned (${versionFile} changed): run sdlc release candidate again`);
  }
  const changelogText = rebuildChangelog(await must(ctx.git, ['show', `${base}:${changelog}`]), {
    version,
    date: ctx.now().slice(0, 10),
    members: plan.members,
    file: changelog,
  });

  const branch = `${RELEASE_BRANCH_PREFIX}${version}`;
  const onRemote = (await ctx.git(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`])).code === 0;
  const onLocal = (await ctx.git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])).code === 0;

  const added = await ctx.git(['worktree', 'add', '--detach', RELEASE_WORKTREE, base]);
  if (added.code !== 0) {
    // `git worktree list` did not name it above, so a path that already exists is no worktree of this repository.
    if (/already exists/i.test(added.stderr)) throw new Error(UNLISTED_WORKTREE(complaint(added)));
    throw new Error(`git worktree add ${RELEASE_WORKTREE} failed: ${complaint(added)}`);
  }
  const inWorktree = ctx.inDir(worktree);
  const wt = inWorktree.git;
  const write = (path: string, text: string): Promise<void> => ctx.writeFile(join(worktree, ...path.split('/')), text);

  let committed = false;
  let gate: { gate: GateOutcome; summary: string };
  try {
    // A local branch of that name is this command's own, left by a run that did not push it (a failed push): it is
    // reset, but only when that loses nothing this command cannot make again. Any other commit on it is the owner's.
    const start = onRemote ? `origin/${branch}` : base;
    if (onLocal) {
      const foreign = await foreignCommits(wt, `${start}..refs/heads/${branch}`, version, remote, [versionFile, changelog]);
      if (foreign > 0) {
        throw new Error(
          `the local branch ${branch} has ${foreign} commit(s) that are not on ${start} and were not made by sdlc release candidate: ` +
            'push it or delete it yourself, then run sdlc release candidate again',
        );
      }
    }
    await must(wt, ['checkout', onLocal ? '-B' : '-b', branch, start]);
    if (onRemote) {
      const merged = await wt(['merge', '--no-edit', remote]);
      if (merged.code !== 0) {
        const unmerged = (await must(wt, ['diff', '--name-only', '--diff-filter=U', '-z'])).split('\0').filter(Boolean);
        const ours = new Set([versionFile, changelog]);
        if (unmerged.length === 0 || unmerged.some(path => !ours.has(path))) {
          await wt(['merge', '--abort']);
          const why = unmerged.length > 0 ? `conflicts in ${unmerged.join(', ')}` : complaint(merged);
          throw new Error(
            `merging ${remote} into ${branch} failed: ${why}; merge it on ${branch} by hand and push it, then run sdlc release candidate again`,
          );
        }
        // The two files are rewritten below anyway: the conflict is settled with that content.
        if (unmerged.includes(versionFile)) await write(versionFile, writeVersion(versionFile, baseVersionText, version));
        if (unmerged.includes(changelog)) await write(changelog, changelogText);
        await must(wt, ['add', '--', ...unmerged]);
        await must(wt, ['commit', '--no-edit']);
      }
    }

    await write(versionFile, writeVersion(versionFile, await must(wt, ['show', `HEAD:${versionFile}`]), version));
    await write(changelog, changelogText);
    await must(wt, ['add', '--', versionFile, changelog]);
    const staged = await wt(['diff', '--cached', '--quiet']);
    if (staged.code === 1) {
      await must(wt, ['commit', '-m', `release: v${version}`]);
      committed = true;
    } else if (staged.code !== 0) {
      throw new Error(`git diff --cached --quiet failed: ${complaint(staged)}`);
    }

    gate = await releaseGate(ctx, inWorktree, base);
    await must(wt, ['push', 'origin', branch]);
  } catch (error) {
    const removed = await ctx.git(['worktree', 'remove', RELEASE_WORKTREE]);
    if (removed.code === 0) throw error;
    throw new Error(`${reasonOf(error)}; ${RELEASE_WORKTREE} is left behind: ${REMOVE_WORKTREE}`, { cause: error });
  }
  const removed = await ctx.git(['worktree', 'remove', RELEASE_WORKTREE]);
  if (removed.code !== 0) {
    ctx.err?.(`warning: ${RELEASE_WORKTREE} could not be removed (${complaint(removed)}): ${REMOVE_WORKTREE}`);
  }

  const notes = [`Version ${plan.current} -> ${version}: ${plan.reason}.`];
  const viaRelease = new Set(ctx.cfg.targets.filter(target => target.deploy.via === 'release').map(target => target.name));
  for (const member of plan.members) {
    const others = member.targets.filter(target => !viaRelease.has(target));
    if (others.length > 0) notes.push(`#${member.issue} stays awaiting deployment for ${others.join(', ')} after the release.`);
  }
  const title = `Release v${version}`;
  const body = releasePrBody({ version, base, members: plan.members, groups: plan.groups, gate: gate.summary, notes });

  const open = await trackerStep('listOpenPrsByHeadPrefix', undefined, () =>
    ctx.tracker.listOpenPrsByHeadPrefix(RELEASE_BRANCH_PREFIX),
  );
  const same = open.find(pr => pr.head === branch);
  let pr: { number: number; url: string };
  if (same !== undefined) {
    await trackerStep('updatePr', same.number, () => ctx.tracker.updatePr(same.number, { title, body }));
    pr = { number: same.number, url: same.url };
  } else {
    pr = await trackerStep('createPr', undefined, () =>
      ctx.tracker.createPr({ head: branch, base: defaultBranch, title, body }),
    );
  }

  // The comment names the new PR, so it comes once that PR exists, and after the close: a close that fails posts
  // no comment, so a re-run cannot post it again and again. The old branch stays.
  const superseded = open.filter(old => old.head !== branch && RELEASE_BRANCH.test(old.head));
  for (const old of superseded) {
    const comment =
      `Superseded by #${pr.number}: the release is now v${version}. ` +
      `This PR is closed by sdlc release candidate; its branch ${old.head} is kept.`;
    await trackerStep('updatePr', old.number, () => ctx.tracker.updatePr(old.number, { state: 'closed' }));
    await trackerStep('postComment', old.number, () => ctx.tracker.postComment(old.number, comment));
  }

  return {
    pr,
    created: same === undefined,
    version,
    base,
    branch,
    committed,
    gate: gate.gate,
    gateSummary: gate.summary,
    ...(superseded.length > 0 && { closedPr: superseded[0]!.number }),
  };
}
