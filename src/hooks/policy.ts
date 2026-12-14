import { posix, relative, sep } from 'node:path';
import type { Config } from '../config/schema.js';
import { editsAllowed } from '../core/edits.js';
import type { GapRule, TaskState, TaskTypeDef } from '../core/types.js';
import type { HookOutcome, ToolCall } from './types.js';

export type HookMode = Config['mode'];

/** A rule an agent broke, as the hook found it. The text is what the agent is told. */
export interface Violation {
  rule: GapRule;
  text: string;
}

/**
 * The subagent rule: a dispatch names a role, and either names a model or uses a rendered
 * `sdlc-<role>` agent, whose file pins the model.
 */
export function subagentViolation(tool: Extract<ToolCall, { category: 'subagent' }>): Violation | undefined {
  const role = tool.role?.trim();
  if (!role) {
    return { rule: 'subagent-role', text: 'subagent dispatch needs a role: use an sdlc-<role> agent' };
  }
  if (role.startsWith('sdlc-') || tool.model?.trim()) return undefined;
  return {
    rule: 'subagent-tier',
    text: `subagent ${role} needs a model tier: pass a model or use an sdlc-<role> agent`,
  };
}

/** One edited file, resolved by the hook entrypoint before the edit rule looks at it. */
export interface PathCheck {
  /** Absolute path of the file. */
  path: string;
  /** The file is in this repository or one of its worktrees. */
  inProject: boolean;
  /** The file is a user-level harness settings file (`isUserHarnessFile`), wherever the project is. */
  userHarnessFile?: boolean;
  /** Path relative to the root of the checkout that holds the file; set when `inProject`. */
  relPath?: string;
  /** The task issue of that checkout's branch, when it names one. */
  issue?: number;
  branch?: string;
  /** `ok`: the task was read; `none`: there is no tracked task; `failed`: reading it failed. */
  lookup: 'ok' | 'none' | 'failed';
  state?: TaskState;
  type?: TaskTypeDef;
}

/** Normalized for matching: forward slashes, no `./` or `..` segments. Case is kept. */
const normalizePath = (relPath: string): string => posix.normalize(relPath.replace(/\\/g, '/'));

/** A path that leaves its checkout root (`../x`) or is not relative to it at all: nothing to judge it by. */
function escapesCheckout(path: string): boolean {
  return path === '..' || path.startsWith('../') || posix.isAbsolute(path) || /^[a-z]:\//i.test(path);
}

/**
 * The harness settings files, at any depth of a checkout (a subproject may hold its own): they say
 * which hooks run and how, so an agent that edits them can switch the kit's hooks off.
 */
const HARNESS_SETTINGS: readonly string[] = [
  '.claude/settings.json',
  '.claude/settings.local.json',
  '.codex/hooks.json',
  '.codex/config.toml',
  '.gemini/settings.json',
];

/** The same files at user level, relative to the home directory, and the user's MCP config `~/.claude.json`. */
const USER_HARNESS_FILES: readonly string[] = [
  '.claude/settings.json',
  '.claude/settings.local.json',
  '.codex/config.toml',
  '.codex/hooks.json',
  '.gemini/settings.json',
  '.claude.json',
];

/** `path` (normalized, lower case) is a harness settings file or the project's MCP config `.mcp.json`. */
const isHarnessSettings = (path: string): boolean =>
  path === '.mcp.json' || HARNESS_SETTINGS.some(file => path === file || path.endsWith(`/${file}`));

/**
 * Whether `path` is one of the user-level harness files under `home`. Both are absolute paths with
 * their symlinks resolved; they are compared without regard to case, like the project paths.
 */
export function isUserHarnessFile(path: string, home: string): boolean {
  const rel = relative(home.toLowerCase(), path.toLowerCase()).split(sep).join('/');
  return USER_HARNESS_FILES.includes(rel);
}

/**
 * The files only the owner changes: `sdlc.config.yaml`, everything under `.sdlc/` except
 * `.sdlc/agents/custom/`, the git directory (`.git`, whose hooks and config switch the kit's git
 * hooks off) and the harness settings (`isHarnessSettings`). A path that does not sit under its
 * checkout root counts as protected too, so a checkout root and a file path that disagree (on case,
 * say) can never let a protected file pass. Matched without regard to case, since the default macOS
 * filesystem would open the same file.
 */
export function isProtectedPath(relPath: string): boolean {
  const path = normalizePath(relPath).toLowerCase();
  return (
    escapesCheckout(path) ||
    path === 'sdlc.config.yaml' ||
    path === '.git' ||
    path.startsWith('.git/') ||
    (path.startsWith('.sdlc/') && !path.startsWith('.sdlc/agents/custom/')) ||
    isHarnessSettings(path)
  );
}

/**
 * Directories whose files steer the agents: custom roles and the rendered roles, instructions and skills of
 * each harness. An agent may edit them (they are not protected), but a change to one is the owner's merge: they
 * are what a later session is told to do. Lower case. Matched at any depth of a checkout, since a subproject may
 * hold its own, as the harness settings and the instruction files are.
 */
const OWNER_MERGE_DIRS: readonly string[] = [
  '.sdlc/agents/custom/',
  '.claude/agents/',
  '.claude/skills/',
  '.codex/agents/',
  '.gemini/agents/',
  '.gemini/commands/',
  '.agents/skills/',
];

/** The instruction files the harnesses read, at any depth of a checkout. Lower case. */
const INSTRUCTION_FILES: readonly string[] = ['claude.md', 'agents.md', 'gemini.md'];

/**
 * Whether `path` (normalized, lower case) is `dir` (one of `OWNER_MERGE_DIRS`, with its trailing slash) or something
 * under it, at the root of the checkout or at any depth. The directory's own name counts too: a symbolic link put in
 * its place is one path, `.gemini/commands`, with no slash after it.
 */
function inDirectory(path: string, dir: string): boolean {
  const name = dir.slice(0, -1);
  return path.startsWith(dir) || path.includes(`/${dir}`) || path === name || path.endsWith(`/${name}`);
}

/**
 * The roots of the harnesses and of the kit. A symbolic link or a file can take the place of one of these
 * directories, and git then lists the root itself as one changed path. Lower case.
 */
const OWNER_MERGE_ROOTS: readonly string[] = ['.claude', '.agents', '.gemini', '.codex', '.sdlc', '.github'];

/**
 * `relPath` as a filesystem that folds names would see it: normalized, then in Unicode compatibility form (NFKC),
 * then upper case and lower case. A plain `toLowerCase()` keeps U+017F (long s) and U+212A (Kelvin sign), and a
 * macOS checkout opens `.claude/\u017fkills/x` as `.claude/skills/x`, so a name that only looks different would
 * pass for another file. Full-width letters fold to the plain ones too.
 */
export const foldPath = (relPath: string): string => normalizePath(relPath).normalize('NFKC').toUpperCase().toLowerCase();

/**
 * Whether a file system that folds case and normalises names would open `relPath` under another name: the folded path
 * is not the plain lower-case path. `package.j` + long s + `on` is such a path, and a PR that adds it overwrites
 * `package.json` in a macOS checkout, while the globs of `merge.risk_paths` and `merge.security_paths` match the literal
 * path and miss it. A name that folds to itself is not one. U+1E9E (capital sharp s) lower-cases to the same letter as
 * the plain path does, but that letter folds to `ss`, so the folded form of the lower-case path is checked too.
 */
function opensAsAnotherName(relPath: string): boolean {
  const plain = normalizePath(relPath).toLowerCase();
  return foldPath(relPath) !== plain || foldPath(plain) !== plain;
}

/**
 * On Windows a long name has a short alias (`CLAUDE~1`, `SDLC~1.YAM`), and git can list a changed file under either.
 * A path segment that looks like one: a tilde and digits, then a dot or the end of the segment.
 */
const SHORT_NAME = /~\d+(\.|$)/;

/** `relPath`, normalized, has a segment that looks like a Windows short name (`SHORT_NAME`). */
const hasShortNameSegment = (relPath: string): boolean => normalizePath(relPath).split('/').some(segment => SHORT_NAME.test(segment));

/**
 * Whether a change to `relPath` is always the owner's merge, whatever the config says: a protected file
 * (`isProtectedPath`: `sdlc.config.yaml`, `.sdlc/` except `.sdlc/agents/custom/`, the harness settings), a
 * GitHub Actions workflow under `.github/workflows/` (or the directory itself, replaced by a link), which runs with the
 * repository's tokens, a file that tells the agents what to do: a `CLAUDE.md`, `AGENTS.md` or `GEMINI.md` and the role,
 * skill and command directories of the harnesses, `.sdlc/agents/custom/` among them (`OWNER_MERGE_DIRS`), all at any
 * depth, or a harness or kit root itself (`OWNER_MERGE_ROOTS`), at any depth. The path is folded first (`foldPath`), so
 * it is judged by what a filesystem that folds names would open, and without regard to case. A path whose name such a
 * filesystem would read as another one (`opensAsAnotherName`) and a path with a Windows short-name segment
 * (`hasShortNameSegment`) are the owner's merge too, whatever they are called: the files they stand for may be on the
 * risk or security paths, which are matched against the literal path.
 */
export function isOwnerMergePath(relPath: string): boolean {
  const path = foldPath(relPath);
  // The path as given stays on the list too: folding can only add to it. A folded name can change shape (`c:/\u2024`
  // becomes `c:/.`, which no longer looks like a path outside the checkout), and that must not drop what was caught.
  if (isProtectedPath(relPath) || isProtectedPath(path)) return true;
  if (opensAsAnotherName(relPath) || hasShortNameSegment(relPath)) return true;
  const last = path.replace(/\/$/, '');
  return (
    path.startsWith('.github/workflows/') ||
    last === '.github/workflows' ||
    last.endsWith('/.github/workflows') ||
    OWNER_MERGE_DIRS.some(dir => inDirectory(path, dir)) ||
    INSTRUCTION_FILES.some(file => path === file || path.endsWith(`/${file}`)) ||
    OWNER_MERGE_ROOTS.some(root => last === root || last.endsWith(`/${root}`))
  );
}

const protectedText = (path: string): string =>
  `${path} is protected: only the owner changes sdlc.config.yaml, .sdlc/ (except .sdlc/agents/custom/), the .git directory and the harness settings (.claude/settings*.json, .codex/hooks.json, .codex/config.toml, .gemini/settings.json, .mcp.json, ~/.claude.json); ask the owner`;

/** Files that never need a task: anything under `docs/` and any Markdown file. */
function isDocsPath(relPath: string): boolean {
  const path = normalizePath(relPath);
  return path.startsWith('docs/') || /\.md$/i.test(path);
}

/**
 * Whether the edit rule needs the task of a file at all: protected and docs paths are decided by
 * their path alone, so the entrypoint skips reading the task for them.
 */
export function needsTask(relPath: string): boolean {
  return !isProtectedPath(relPath) && !isDocsPath(relPath);
}

/**
 * The edit rule, per edited file, in this order:
 * 1. a user-level harness settings file is a `protected-path` violation in enforce and nothing in
 *    observe, though it lies outside the project;
 * 2. any other file outside the project is not ours to police;
 * 3. a protected file (`isProtectedPath`: the config, `.sdlc/`, the git directory, the harness
 *    settings, a path outside the checkout) is a `protected-path` violation in enforce and nothing
 *    in observe; either way the checks below do not apply to it;
 * 4. `docs/**` and `*.md` need no task;
 * 5. no issue, or no tracked task for it, is `no-task`;
 * 6. a failed task lookup is a warning, never a violation: the edit is allowed;
 * 7. otherwise `editsAllowed` decides.
 * Identical violations and warnings across files appear once.
 */
export function editViolations(
  checks: PathCheck[],
  mode: HookMode,
): { violations: Violation[]; warnings: string[] } {
  const violations = new Map<string, Violation>();
  const warnings = new Set<string>();
  const add = (v: Violation): void => void violations.set(`${v.rule}:${v.text}`, v);

  for (const check of checks) {
    if (check.userHarnessFile === true) {
      if (mode === 'enforce') add({ rule: 'protected-path', text: protectedText(check.path) });
      continue;
    }
    if (!check.inProject) continue;
    const relPath = check.relPath ?? check.path;

    if (isProtectedPath(relPath)) {
      if (mode === 'enforce') add({ rule: 'protected-path', text: protectedText(relPath) });
      continue;
    }
    if (isDocsPath(relPath)) continue;

    if (check.issue === undefined || check.lookup === 'none') {
      const where = check.branch === undefined ? '' : ` (current branch: ${check.branch})`;
      add({
        rule: 'no-task',
        text: `editing ${relPath} outside a task: create one with \`sdlc task new\` and work in its worktree${where}`,
      });
    } else if (check.lookup === 'failed') {
      warnings.add(`could not read task #${check.issue}; edit allowed`);
    } else if (check.state !== undefined && check.type !== undefined) {
      const verdict = editsAllowed(check.state, check.type);
      if (!verdict.allowed) add({ rule: verdict.rule, text: verdict.text });
    }
  }
  return { violations: [...violations.values()], warnings: [...warnings] };
}

/**
 * Rules that block in observe mode too: running the hooks by hand (`hook-spoof`) and removing or
 * overwriting the install (`kit-removal`), either of which would leave nothing to observe with.
 */
const BLOCKS_IN_BOTH_MODES: ReadonlySet<GapRule> = new Set<GapRule>(['hook-spoof', 'kit-removal']);

/**
 * What the hook does about the violations it found. Enforce blocks on the first one. Observe
 * warns about every one and blocks nothing, except the `BLOCKS_IN_BOTH_MODES` rules.
 * `harnessWarnings` (a failed task lookup, say) are appended to the warnings either way.
 */
export function decide(violations: Violation[], mode: HookMode, harnessWarnings: string[] = []): HookOutcome {
  const blocking = mode === 'enforce' ? violations[0] : violations.find(v => BLOCKS_IN_BOTH_MODES.has(v.rule));
  const warnings = [
    ...(mode === 'observe' ? violations.map(v => `sdlc (observe): ${v.text}`) : []),
    ...harnessWarnings.map(w => `sdlc: ${w}`),
  ];
  return {
    ...(blocking === undefined ? {} : { block: `sdlc (${mode}): ${blocking.text}` }),
    context: [],
    warnings,
  };
}
