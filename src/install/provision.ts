import { execFile, type ExecFileException } from 'node:child_process';
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { typeRegistry, type Config } from '../config/schema.js';
import { ConfigError } from '../core/taskTypes.js';
import { GhError, ghJson, ghText, type GhRunner } from '../github/gh.js';
import { GIT_HOOKS } from '../render/github.js';
import { BACKLOG_LABEL, GROUP_LABEL } from '../tracker/types.js';

/**
 * What `sdlc init` sets up on GitHub and in git config: labels, default-branch protection, push
 * protection and `core.hooksPath`. Every function is add-only: it never edits or removes what the
 * owner already has. With `dryRun` each one still reads, reports what a real run would report,
 * and writes nothing.
 */

export interface ProvisionOptions {
  dryRun: boolean;
}

/** Where `sdlc init` writes the git hooks, relative to the repository root. */
export const HOOKS_PATH = '.sdlc/githooks';

const DRY_RUN = 'dry run: ';

/** GitHub limits a label description to 100 characters and a label name to 50. */
const DESCRIPTION_LIMIT = 100;
const NAME_LIMIT = 50;

/** The error text of a failed `gh` call; `gh` writes it to stderr, sometimes with the body on stdout. */
const failureText = (result: { stdout: string; stderr: string }): string =>
  [result.stderr, result.stdout].map(text => text.trim()).filter(Boolean).join('\n');

/** The first line of `text` with `gh: ` and the `(HTTP nnn)` suffix removed, for a message. */
function firstLine(text: string): string {
  const line = text.split('\n')[0]?.trim() ?? '';
  return line.replace(/^gh:\s*/, '').replace(/\s*\(HTTP \d+\)\s*$/, '');
}

const isRateLimit = (text: string): boolean => /rate limit|abuse detection|secondary rate/i.test(text);

// -- labels ---------------------------------------------------------------------------------------

interface LabelSpec {
  name: string;
  color: string;
  description: string;
}

/** Every label, checked before any `gh` call: a name GitHub would refuse is a config problem, named here. */
function labelSpecs(cfg: Config): LabelSpec[] {
  const types = [...typeRegistry(cfg).values()].map((def): LabelSpec => {
    const name = `type:${def.id}`;
    if (name.length > NAME_LIMIT) {
      throw new ConfigError(
        `task type "${def.id}" is too long for its GitHub label: "${name}" is ${name.length} characters and GitHub allows ${NAME_LIMIT}; shorten the type id`,
      );
    }
    return { name, color: '1d76db', description: `Task type: ${def.label}`.slice(0, DESCRIPTION_LIMIT) };
  });
  return [
    { name: 'sdlc:task', color: '0e8a16', description: 'Tracked by agentic-sdlc-kit' },
    { name: 'sdlc:partial', color: 'fbca04', description: 'A partial PR landed; the task stays open' },
    // Only with the opt-in `flow` block: without it no task is ever filed to the backlog, and no feature group exists.
    ...(cfg.flow === undefined
      ? []
      : [
          { name: BACKLOG_LABEL, color: 'c5def5', description: 'In the backlog: filed, not started' },
          { name: GROUP_LABEL, color: 'd4c5f9', description: 'A feature group: its sub-issues are its member tasks' },
        ]),
    ...types,
  ];
}

/**
 * Creates the labels the tracker puts on issues and PRs: `sdlc:task`, `sdlc:partial`, `sdlc:backlog`
 * and `sdlc:group` (only when the config has a `flow` block) and `type:<id>` for every enabled task
 * type. A label that exists (GitHub compares names without regard to case) is left exactly as it
 * is. On a dry run `created` lists the labels a real run would create.
 */
export async function ensureLabels(
  run: GhRunner,
  cfg: Config,
  opts: ProvisionOptions,
): Promise<{ created: string[]; existing: string[] }> {
  const repo = cfg.github.repo;
  const specs = labelSpecs(cfg);
  // `--jq` runs per page, so the output is every label name, one per line, however many pages there are.
  const listed = await ghText(run, ['api', `repos/${repo}/labels?per_page=100`, '--paginate', '--jq', '.[].name']);
  const have = new Set(
    listed
      .split('\n')
      .map(name => name.trim().toLowerCase())
      .filter(name => name !== ''),
  );

  const created: string[] = [];
  const existing: string[] = [];
  for (const spec of specs) {
    if (have.has(spec.name.toLowerCase())) {
      existing.push(spec.name);
      continue;
    }
    if (!opts.dryRun) {
      const args = [
        'label', 'create', spec.name, '--repo', repo, '--color', spec.color, '--description', spec.description,
      ];
      const result = await run(args);
      if (result.code !== 0) {
        // Created by someone else since the listing: it exists, which is the goal.
        if (/already exists/i.test(result.stderr)) {
          existing.push(spec.name);
          continue;
        }
        throw new GhError(args, result.stderr);
      }
    }
    created.push(spec.name);
  }
  return { created, existing };
}

// -- branch protection ----------------------------------------------------------------------------

export interface ProvisionResult<S extends string> {
  status: S;
  message: string;
}

/**
 * A 403 that says the plan or the caller's rights cannot have the feature: a private repository
 * on a free plan ("Upgrade to GitHub Pro ..."), or a token without admin rights. A rate limit is
 * also a 403, but a later run works, so it is an error.
 */
function isUnavailable(text: string): boolean {
  if (!/\bHTTP 403\b/.test(text) || isRateLimit(text)) return false;
  return /upgrade to|github (?:pro|team|enterprise)|make this repository public|enable this feature|not available|admin rights/i.test(
    text,
  );
}

/** The branch name for a URL path: slashes stay, every other special character is escaped. */
const branchPath = (branch: string): string => branch.split('/').map(encodeURIComponent).join('/');

/**
 * Protects the default branch with the lightest rule that still forces changes through a pull
 * request: no approvals required, admins exempt, no force pushes or deletions. A branch that
 * already has protection of any kind is never touched. A plan or rights restriction is reported
 * as `unavailable`, not as an error.
 */
export async function ensureBranchProtection(
  run: GhRunner,
  cfg: Config,
  opts: ProvisionOptions,
): Promise<ProvisionResult<'created' | 'exists' | 'skipped' | 'unavailable'>> {
  if (!cfg.stack.branchProtection) {
    return { status: 'skipped', message: 'stack.branch_protection is false; branch protection left alone' };
  }
  const branch = cfg.github.defaultBranch;
  const url = `repos/${cfg.github.repo}/branches/${branchPath(branch)}/protection`;

  const readArgs = ['api', url];
  const read = await run(readArgs);
  if (read.code === 0) {
    return { status: 'exists', message: `${branch} already has branch protection; left unchanged` };
  }
  const readText = failureText(read);
  if (isUnavailable(readText)) return { status: 'unavailable', message: firstLine(readText) };
  if (!(/\bHTTP 404\b/.test(readText) && /branch not protected/i.test(readText))) {
    throw new GhError(readArgs, read.stderr || read.stdout);
  }

  if (opts.dryRun) {
    return { status: 'created', message: `${DRY_RUN}would protect ${branch}: pull request required, no force pushes or deletions` };
  }
  const body = {
    required_pull_request_reviews: { required_approving_review_count: 0 },
    enforce_admins: false,
    required_status_checks: null,
    restrictions: null,
    allow_force_pushes: false,
    allow_deletions: false,
  };
  const putArgs = ['api', '-X', 'PUT', url, '--input', '-'];
  const put = await run(putArgs, JSON.stringify(body));
  if (put.code === 0) {
    return { status: 'created', message: `protected ${branch}: pull request required (0 approvals), no force pushes or deletions` };
  }
  const putText = failureText(put);
  if (isUnavailable(putText)) return { status: 'unavailable', message: firstLine(putText) };
  throw new GhError(putArgs, put.stderr || put.stdout);
}

// -- push protection ------------------------------------------------------------------------------

const PUSH_PROTECTION_UNAVAILABLE =
  'GitHub push protection unavailable for this repository; the local commit guard still blocks secrets';

interface SecurityAndAnalysis {
  secret_scanning?: { status?: string };
  secret_scanning_push_protection?: { status?: string };
}

/** What GitHub says about secret scanning and push protection; read-only. */
export interface PushProtectionState {
  /** Both are on. */
  enabled: boolean;
  /** False when GitHub shows no security settings to this caller (not an admin, or a plan without them). */
  visible: boolean;
  /** `enabled`, `disabled` or `unknown` (not shown). */
  secretScanning: string;
  pushProtection: string;
}

/** Reads `security_and_analysis` of the repository; a failed `gh` call throws `GhError`. */
export async function readPushProtection(run: GhRunner, cfg: Config): Promise<PushProtectionState> {
  const current = await ghJson<SecurityAndAnalysis | null | undefined>(run, [
    'api', `repos/${cfg.github.repo}`, '--jq', '.security_and_analysis',
  ]);
  const secretScanning = current?.secret_scanning?.status ?? 'unknown';
  const pushProtection = current?.secret_scanning_push_protection?.status ?? 'unknown';
  return {
    enabled: secretScanning === 'enabled' && pushProtection === 'enabled',
    visible: current !== null && current !== undefined && Object.keys(current).length > 0,
    secretScanning,
    pushProtection,
  };
}

/**
 * Turns on GitHub secret scanning and push protection. GitHub shows `security_and_analysis` to
 * repository admins only, so an empty answer is not "off": the PATCH decides. A plan without
 * secret protection, or a caller who is not an admin (403/422), is `unavailable`, not an error.
 */
export async function ensurePushProtection(
  run: GhRunner,
  cfg: Config,
  opts: ProvisionOptions,
): Promise<ProvisionResult<'enabled' | 'already' | 'unavailable'>> {
  const repoUrl = `repos/${cfg.github.repo}`;
  if ((await readPushProtection(run, cfg)).enabled) {
    return { status: 'already', message: 'secret scanning and push protection are already enabled' };
  }

  if (opts.dryRun) {
    return { status: 'enabled', message: `${DRY_RUN}would enable secret scanning and push protection` };
  }
  const body = {
    security_and_analysis: {
      secret_scanning: { status: 'enabled' },
      secret_scanning_push_protection: { status: 'enabled' },
    },
  };
  const args = ['api', '-X', 'PATCH', repoUrl, '--input', '-'];
  const patch = await run(args, JSON.stringify(body));
  if (patch.code === 0) {
    return { status: 'enabled', message: 'enabled secret scanning and push protection' };
  }
  const text = failureText(patch);
  if (/\bHTTP (?:403|422)\b/.test(text) && !isRateLimit(text)) {
    return { status: 'unavailable', message: PUSH_PROTECTION_UNAVAILABLE };
  }
  throw new GhError(args, patch.stderr || patch.stdout);
}

// -- git ------------------------------------------------------------------------------------------

/** Runs `git` with the given arguments. A non-zero exit is returned, not thrown. */
export type GitRunner = (args: string[]) => Promise<{ stdout: string; code: number; stderr: string }>;

const MAX_BUFFER = 16 * 1024 * 1024;

export interface GitRunnerOptions {
  /** Kills a git that runs longer than this many milliseconds: a failing result (code 1, "terminated by SIGTERM"). No limit by default. */
  timeoutMs?: number;
}

/**
 * The real `git`, run in `cwd` (the current directory by default). It rejects only when `git`
 * cannot run at all; a git that is killed (on `timeoutMs`) is a failing result.
 */
export function createGitRunner(cwd?: string, options: GitRunnerOptions = {}): GitRunner {
  return args =>
    new Promise((resolve, reject) => {
      const limit = options.timeoutMs === undefined ? {} : { timeout: options.timeoutMs };
      execFile('git', args, { cwd, maxBuffer: MAX_BUFFER, encoding: 'utf8', ...limit }, (error, stdout, stderr) => {
        if (!error) {
          resolve({ stdout, code: 0, stderr });
          return;
        }
        const failure = error as ExecFileException;
        if (failure.code === 'ENOENT') {
          reject(new Error('git not found; install https://git-scm.com'));
        } else if (typeof failure.code === 'number') {
          resolve({ stdout, code: failure.code, stderr });
        } else if (failure.signal) {
          resolve({ stdout, code: 1, stderr: stderr || `terminated by ${failure.signal}` });
        } else {
          reject(new Error(`could not run git ${args.join(' ')}: ${failure.message}`));
        }
      });
    });
}

export const defaultGitRunner: GitRunner = createGitRunner();

/** `./.sdlc/githooks/` and `.sdlc/githooks` name the same directory. */
export const normalizeHooksPath = (value: string): string => value.trim().replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');

/** The value of `core.hooksPath` (any scope), `undefined` when it is unset; throws when git cannot say. */
export async function readHooksPath(git: GitRunner): Promise<string | undefined> {
  const read = await git(['config', '--get', 'core.hooksPath']);
  // Exit 1 with no output is how `git config --get` says the key is unset.
  if (read.code !== 0 && !(read.code === 1 && read.stdout.trim() === '')) {
    throw new Error(`git config --get core.hooksPath failed: ${read.stderr.trim() || `exit code ${read.code}`}`);
  }
  const value = read.code === 0 ? read.stdout.trim() : '';
  return value === '' ? undefined : value;
}

export interface HooksPathOptions extends ProvisionOptions {
  /** Called with the explanation when another `core.hooksPath` is already set. */
  notice?: (message: string) => void;
}

/**
 * Points `core.hooksPath` at `.sdlc/githooks`. An unset value becomes that path (`set`); the same
 * path is `already`. Any other value is left alone (`conflict`): the kit's hooks are then not
 * active, which `notice` explains with both paths.
 */
export async function setHooksPath(git: GitRunner, opts: HooksPathOptions): Promise<'set' | 'already' | 'conflict'> {
  const current = (await readHooksPath(git)) ?? '';
  if (current !== '') {
    if (normalizeHooksPath(current) === HOOKS_PATH) return 'already';
    opts.notice?.(
      `core.hooksPath is already set to "${current}", so the sdlc git hooks in ${HOOKS_PATH} are not active and nothing was changed. ` +
        `Run them from your own hooks, or point core.hooksPath at ${HOOKS_PATH}.`,
    );
    return 'conflict';
  }
  if (opts.dryRun) return 'set';
  const write = await git(['config', 'core.hooksPath', HOOKS_PATH]);
  if (write.code !== 0) {
    throw new Error(`git config core.hooksPath ${HOOKS_PATH} failed: ${write.stderr.trim() || `exit code ${write.code}`}`);
  }
  return 'set';
}

// -- legacy hooks ---------------------------------------------------------------------------------

/** What is at a path where git looks for a hook. */
export type HookFileState = 'executable' | 'not-executable' | 'missing';

/** Looks at one absolute path; injected so tests need no real files. */
export type HookProbe = (path: string) => HookFileState;

/** The real file system: a regular file, and whether it can be executed. */
export const nodeHookProbe: HookProbe = path => {
  try {
    if (!statSync(path).isFile()) return 'missing';
  } catch {
    return 'missing';
  }
  try {
    accessSync(path, constants.X_OK);
    return 'executable';
  } catch {
    return 'not-executable';
  }
};

/** Whether two paths are one directory, through symlinks (`.git/hooks` linked to `.sdlc/githooks`); paths that do not exist compare as text. */
function sameDirectory(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return a === b;
  }
}

/** The repository's own hooks that the kit's hook scripts run after the sdlc step. */
export interface LegacyHooks {
  /** The hooks directory, relative to the repository root when it is inside it (`.git/hooks`). */
  dir: string;
  /** Hook names the scripts run, in the kit's order. */
  chained: string[];
  /** Hook names present but not executable: the scripts skip them, as git itself would. */
  notExecutable: string[];
}

/**
 * The hooks in `$(git rev-parse --git-common-dir)/hooks` with the names of the kit's hooks: while
 * `core.hooksPath` points at `.sdlc/githooks` git no longer runs them, so the kit's scripts do,
 * after the sdlc step. Empty when that directory is the kit's own. Throws when git cannot say.
 */
export async function findLegacyHooks(git: GitRunner, root: string, probe: HookProbe = nodeHookProbe): Promise<LegacyHooks> {
  const read = await git(['rev-parse', '--git-common-dir']);
  const common = read.stdout.trim();
  if (read.code !== 0 || common === '') {
    throw new Error(`git rev-parse --git-common-dir failed: ${read.stderr.trim() || `exit code ${read.code}`}`);
  }
  const absolute = resolve(isAbsolute(common) ? common : resolve(root, common), 'hooks');
  const rel = relative(resolve(root), absolute);
  const inside = rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
  const dir = inside ? rel.split(sep).join('/') : absolute;
  if (sameDirectory(absolute, resolve(root, HOOKS_PATH))) return { dir, chained: [], notExecutable: [] };
  const chained: string[] = [];
  const notExecutable: string[] = [];
  for (const name of GIT_HOOKS) {
    const state = probe(resolve(absolute, name));
    if (state === 'executable') chained.push(name);
    else if (state === 'not-executable') notExecutable.push(name);
  }
  return { dir, chained, notExecutable };
}
