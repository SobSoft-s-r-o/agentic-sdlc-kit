import { join } from 'node:path';
import type { GitRunner } from '../../src/install/provision.js';

/** The main checkout of the fake repository. */
export const ROOT = '/repo';
/** The linked worktree `sdlc release candidate` builds the branch in. */
export const WT = join(ROOT, '.worktrees', 'release');
/** `origin/main` once fetched: the commit a candidate is built from. */
export const BASE = 'b'.repeat(40);
/** HEAD of the release branch once something was committed on it. */
export const COMMITTED = 'c'.repeat(40);
/** The root commit, where the gate range starts when no `v*` tag is reachable. */
export const ROOT_COMMIT = 'd'.repeat(40);
/** The release branch on `origin`, when it exists there. */
export const REMOTE_BRANCH = 'e'.repeat(40);
/** Any other revision the gate resolves (a tag). */
export const TAGGED = 'f'.repeat(40);

export interface GitCall {
  /** `main` for the main checkout, `release` for the release worktree. */
  where: 'main' | 'release';
  args: string[];
}

const ok = (stdout = ''): { stdout: string; code: number; stderr: string } => ({ stdout, code: 0, stderr: '' });
const fail = (code: number, stderr = ''): { stdout: string; code: number; stderr: string } => ({ stdout: '', code, stderr });

/**
 * A recorded git for the release commands: it answers the calls `release plan` and `release candidate` make,
 * and the calls of the release gate, from the fields below, and throws on any other call, so a test sees a
 * command it did not expect. The files the engine writes are kept in `written`, by repository-relative path.
 */
export class FakeReleaseGit {
  calls: GitCall[] = [];
  /** The files on `origin/main`. */
  base: Record<string, string> = {};
  /** The files at the head of the release branch on `origin`; `undefined` when the branch is not there. */
  branch: Record<string, string> | undefined;
  /** A local branch of that name is left from an earlier run. */
  localBranch = false;
  /**
   * The commits that local branch has that are not on the start point, newest first, as
   * `git log --format=%H%x00%P%x00%s` prints them: `[sha, parents, subject]`.
   */
  localCommits: [string, string, string][] = [];
  /** Commits reachable from `origin/main` besides the base, for `merge-base --is-ancestor <sha> origin/main`. */
  onDefault = new Set<string>();
  /**
   * The paths a local commit changes, by its sha, as git prints them (one per line): what
   * `diff --name-only <sha>^ <sha>` says of a commit with one parent, and `diff-tree --cc --name-only
   * --no-commit-id <sha>` of a merge (only the paths where the merge result differs from both parents). A commit
   * that is not listed here makes the fake throw, so a test names what each commit it plants changes.
   */
  commitPaths: Record<string, string[]> = {};
  /** Linked worktrees besides the main checkout. */
  worktrees: string[] = [];
  /** The tags on origin, as `git ls-remote` lists them: name to the commit it points at. None by default. */
  remoteTags: Record<string, string> = {};
  /** The newest `v*` tag reachable from the base; `undefined` when there is none. */
  tag: string | undefined = 'v0.5.2';
  /** What `merge --no-edit origin/main` does: its exit code and the paths it leaves unmerged. */
  merge: { code: number; unmerged: string[]; stderr?: string } = { code: 0, unmerged: [] };
  /** `git diff --cached --quiet` finds staged changes. */
  staged = true;
  /** How `worktree add` fails; `undefined` when it succeeds. */
  add: { code: number; stderr: string } | undefined;
  fetchCode = 0;
  pushCode = 0;
  removeCode = 0;
  /** What was written into the worktree, by repository-relative path. */
  written: Record<string, string> = {};
  private committed = false;

  runner(where: GitCall['where']): GitRunner {
    return async args => {
      this.calls.push({ where, args: [...args] });
      return this.answer(where, args);
    };
  }

  /** The `writeFile` of a release context: only files inside the worktree may be written. */
  writeFile = async (path: string, text: string): Promise<void> => {
    if (!path.startsWith(`${WT}/`)) throw new Error(`FakeReleaseGit: write outside the worktree: ${path}`);
    this.written[path.slice(WT.length + 1)] = text;
  };

  /** The calls in `where`, each as one string. */
  lines(where?: GitCall['where']): string[] {
    return this.calls.filter(call => where === undefined || call.where === where).map(call => call.args.join(' '));
  }

  private head(): string {
    return this.committed ? COMMITTED : this.branch !== undefined ? REMOTE_BRANCH : BASE;
  }

  private show(where: GitCall['where'], spec: string): { stdout: string; code: number; stderr: string } {
    const colon = spec.indexOf(':');
    const [rev, path] = [spec.slice(0, colon), spec.slice(colon + 1).replace(/^(?:\.\/)+/, '')];
    let files: Record<string, string> | undefined;
    if (rev === BASE || rev === 'origin/main') files = this.base;
    else if (rev === 'HEAD' && where === 'release') {
      files = { ...(this.branch ?? this.base), ...(this.committed ? this.written : {}) };
    }
    const text = files?.[path];
    return text === undefined ? fail(128, `fatal: path '${path}' does not exist in '${rev}'`) : ok(text);
  }

  private pathsOf(sha: string, line: string, where: GitCall['where']): { stdout: string; code: number; stderr: string } {
    const paths = this.commitPaths[sha];
    if (paths === undefined) throw new Error(`FakeReleaseGit: unexpected git ${line} in ${where}: no paths planted for ${sha}`);
    return ok(paths.map(path => `${path}\n`).join(''));
  }

  private answer(where: GitCall['where'], args: string[]): { stdout: string; code: number; stderr: string } {
    const line = args.join(' ');
    const [command] = args;
    if (line === 'worktree list --porcelain') {
      return ok([ROOT, ...this.worktrees].map(path => `worktree ${path}\nHEAD ${BASE}\nbranch refs/heads/main\n`).join('\n'));
    }
    if (command === 'ls-remote' && args[1] === '--tags' && args[2] === 'origin') {
      const ref = args[3] ?? '';
      const sha = this.remoteTags[ref.replace(/^refs\/tags\//, '')];
      return ok(sha === undefined ? '' : `${sha}\t${ref}\n`);
    }
    if (line === 'fetch origin') return this.fetchCode === 0 ? ok() : fail(this.fetchCode, 'fatal: could not read from remote');
    if (line === 'rev-parse --verify origin/main^{commit}') return ok(`${BASE}\n`);
    if (command === 'show' && args.length === 2) return this.show(where, args[1] ?? '');
    if (line.startsWith('rev-parse --verify --quiet refs/remotes/origin/release/')) {
      return this.branch !== undefined ? ok(`${REMOTE_BRANCH}\n`) : fail(1);
    }
    if (line.startsWith('rev-parse --verify --quiet refs/heads/release/')) return this.localBranch ? ok(`${BASE}\n`) : fail(1);
    if (line === `worktree add --detach .worktrees/release ${BASE}`) {
      return this.add === undefined ? ok() : fail(this.add.code, this.add.stderr);
    }
    if (command === 'log' && args[1] === '--format=%H%x00%P%x00%s' && (args[2] ?? '').includes('..refs/heads/release/')) {
      return ok(this.localCommits.map(commit => `${commit.join('\0')}\n`).join(''));
    }
    if (command === 'merge-base' && args[1] === '--is-ancestor' && args[3] === 'origin/main') {
      return args[2] === BASE || this.onDefault.has(args[2] ?? '') ? ok() : fail(1);
    }
    if (line === 'worktree remove .worktrees/release') {
      return this.removeCode === 0 ? ok() : fail(this.removeCode, "fatal: '.worktrees/release' contains modified or untracked files");
    }
    if (command === 'checkout') return ok();
    if (line === 'merge --no-edit origin/main') {
      return this.merge.code === 0 ? ok() : fail(this.merge.code, this.merge.stderr ?? 'CONFLICT (content)');
    }
    if (line === 'diff --name-only --diff-filter=U -z') return ok(this.merge.unmerged.map(path => `${path}\0`).join(''));
    if (line === 'merge --abort') return ok();
    if (command === 'add') return ok();
    if (line === 'diff --cached --quiet') return this.staged ? fail(1) : ok();
    if (command === 'commit') {
      this.committed = true;
      return ok();
    }
    if (line === `describe --tags --abbrev=0 --match v* ${BASE}`) {
      return this.tag !== undefined ? ok(`${this.tag}\n`) : fail(128, 'fatal: No names found, cannot describe anything.');
    }
    if (line === `rev-list --max-parents=0 ${BASE}`) return ok(`${ROOT_COMMIT}\n`);
    if (command === 'push') return this.pushCode === 0 ? ok() : fail(this.pushCode, '! [rejected] (fetch first)');
    // The release gate: resolving the range, the changed files, and the checks of the checkout.
    if (command === 'rev-parse' && args[1] === '--verify' && /\^\{commit\}$/.test(args[2] ?? '')) {
      const rev = (args[2] ?? '').replace(/\^\{commit\}$/, '');
      return ok(`${rev === 'HEAD' ? this.head() : rev === ROOT_COMMIT ? ROOT_COMMIT : TAGGED}\n`);
    }
    if (command === 'merge-base') return ok(`${args[1]}\n`);
    if (command === 'diff-tree' && args.length === 5 && args.slice(1, 4).join(' ') === '--cc --name-only --no-commit-id') {
      return this.pathsOf(args[4]!, line, where);
    }
    if (command === 'diff' && args.length === 4 && args[1] === '--name-only' && args[2] === `${args[3]}^`) {
      return this.pathsOf(args[3]!, line, where);
    }
    if (command === 'diff' && args.includes('--name-only')) return ok('package.json\0CHANGELOG.md\0');
    if (command === 'ls-tree') return ok('package.json\0CHANGELOG.md\0');
    if (line === 'rev-parse HEAD') return ok(`${this.head()}\n`);
    if (command === 'status') return ok('');
    throw new Error(`FakeReleaseGit: unexpected git ${line} in ${where}`);
  }
}
