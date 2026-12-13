import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  APPROVAL_OUTCOME_UNKNOWN,
  DEADLINE_MS,
  DEFAULT_DEADLINE_MS,
  effectiveMergePolicy,
  effectiveMode,
  GIT_TIMEOUT_MS,
  PROMPT_DEADLINE_MS,
  registerHookCommand,
  runHook,
  SLOW_EVENT_DEADLINE_MS,
  type HookContext,
} from '../../src/commands/hook.js';
import { loadConfig, typeRegistry, type Config } from '../../src/config/schema.js';
import { decisionReminder, promptRef, severalWaiting, type WaitingDecision } from '../../src/hooks/session.js';
import { StateCommentError } from '../../src/core/stateComment.js';
import { applyEvent, newTask } from '../../src/core/stateMachine.js';
import type { Approval, Phase, TaskEvent, TaskState } from '../../src/core/types.js';
import { GhError } from '../../src/github/gh.js';
import { createGitRunner, type GitRunner } from '../../src/install/provision.js';
import type { HookEventName, HookHarness } from '../../src/hooks/types.js';
import { NoStateCommentError } from '../../src/tracker/types.js';
import { parseFrontMatter } from '../../src/render/frontMatter.js';
import { renderData, renderInstructions } from '../../src/render/instructions.js';
import { CASE_INSENSITIVE_FS, recased } from '../support/caseFs.js';
import { FakeTracker } from '../support/fakeTracker.js';
import { READY } from '../support/ready.js';
import { createTestRepo, type TestRepo } from '../support/gitRepo.js';

const base = loadConfig(join(dirname(fileURLToPath(import.meta.url)), '../fixtures/config/valid.yaml'));
const enforce: Config = { ...base, mode: 'enforce' };
const observe: Config = { ...base, mode: 'observe' };
const NOW = '2026-06-01T00:00:00.000Z';
const MINUTE = 60_000;

const APPROVAL: Approval = {
  source: 'comment',
  ref: 'https://example.test/issues/5#issuecomment-1',
  by: 'shop-owner',
  at: '2026-05-31T00:00:00.000Z',
};

/** A feature task in planning, with or without an approved plan. */
function feature(issue: number, planApproved: boolean, phase: Phase = 'planning'): TaskState {
  const type = typeRegistry(enforce).get('feature');
  if (!type) throw new Error('no feature type');
  return {
    ...newTask({ issue, type, summary: 'Do the thing', now: '2026-05-30T00:00:00.000Z' }),
    phase,
    stages: planApproved ? { planning: { revision: 1, publishedAt: '2026-05-30T01:00:00.000Z', approval: APPROVAL } } : {},
  };
}

interface Run {
  code: 0;
  /** Everything written to stdout, joined; the hook writes at most one text. */
  stdout: string;
  stderr: string[];
  ctx: HookContext;
}

let repo: TestRepo;
let tracker: FakeTracker;
/** The repository root as git reports it (the temp directory is a symlink on macOS). */
let root: string;

beforeEach(() => {
  repo = createTestRepo();
  repo.write('README.md', 'x\n');
  repo.commit('init');
  root = realpathSync(repo.root);
  tracker = new FakeTracker();
});
afterEach(() => {
  repo.cleanup();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const payload = (cwd: string, tool: string, input: Record<string, unknown>): string =>
  JSON.stringify({ session_id: 's1', cwd, tool_name: tool, tool_input: input });

const claudeWrite = (file: string, cwd = repo.root): string => payload(cwd, 'Write', { file_path: file });

const taskBranch = (branch: string): void => {
  repo.git('checkout', '-q', '-b', branch);
};

interface Options {
  stdin: string;
  readStdin?: () => Promise<string>;
  gitFor?: HookContext['gitFor'];
  cfg?: Config | undefined | 'throw';
  /** Replaces `cfg` with a config by checkout root (the worktree and the main checkout may differ). */
  loadConfig?: HookContext['loadConfig'];
  /** The command line named the config file (`--config`). */
  explicitConfig?: boolean;
  makeTracker?: HookContext['makeTracker'];
  now?: () => string;
  deadlineMs?: number;
  exit?: (code: number) => void;
  spawnSync?: (root: string) => void;
  readOnly?: boolean;
  env?: Record<string, string | undefined>;
}

async function run(harness: HookHarness, event: HookEventName, options: Options): Promise<Run> {
  const out: string[] = [];
  const err: string[] = [];
  const cfg = 'cfg' in options ? options.cfg : enforce;
  const ctx: HookContext = {
    cwd: repo.root,
    readStdin: options.readStdin ?? (async () => options.stdin),
    loadConfig:
      options.loadConfig ??
      (() => {
        if (cfg === 'throw') throw new Error('Invalid config:\n  - mode: bad');
        return cfg;
      }),
    makeTracker: options.makeTracker ?? (() => tracker),
    gitFor: options.gitFor ?? (dir => createGitRunner(dir)),
    ...(options.explicitConfig === undefined ? {} : { explicitConfig: options.explicitConfig }),
    now: options.now ?? (() => NOW),
    out: text => out.push(text),
    err: text => err.push(text),
    ...(options.deadlineMs === undefined ? {} : { deadlineMs: options.deadlineMs }),
    ...(options.exit === undefined ? {} : { exit: options.exit }),
    ...(options.spawnSync === undefined ? {} : { spawnSync: options.spawnSync }),
    ...(options.readOnly === undefined ? {} : { readOnly: options.readOnly }),
    // Never the environment of the test run itself: the harness may have set its project variables there.
    env: options.env ?? {},
  };
  const code = await runHook(harness, event, ctx);
  return { code, stdout: out.join(''), stderr: err, ctx };
}

const claudePreTool = (stdin: string, extra: Partial<Options> = {}): Promise<Run> =>
  run('claude', 'pre-tool', { stdin, ...extra });

const gapLines = (): Array<Record<string, unknown>> => {
  const file = join(repo.root, '.sdlc', 'cache', 'gaps.jsonl');
  return existsSync(file)
    ? readFileSync(file, 'utf8')
        .split('\n')
        .filter(line => line !== '')
        .map(line => JSON.parse(line) as Record<string, unknown>)
    : [];
};

const taskCache = (): Record<string, unknown> | undefined => {
  const file = join(repo.root, '.sdlc', 'cache', 'hook-tasks.json');
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>) : undefined;
};

const denyReason = (stdout: string): string => {
  const parsed = JSON.parse(stdout) as { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string } };
  expect(parsed.hookSpecificOutput.permissionDecision).toBe('deny');
  return parsed.hookSpecificOutput.permissionDecisionReason;
};

/** A `gitFor` that runs the real git and counts every call, by the arguments it was given. */
function countingGit(): { gitFor: HookContext['gitFor']; calls: string[][] } {
  const calls: string[][] = [];
  const gitFor: HookContext['gitFor'] = dir => {
    const git = createGitRunner(dir);
    return async args => {
      calls.push([...args]);
      return git(args);
    };
  };
  return { gitFor, calls };
}

describe('the time the hook may take', () => {
  /** The `timeout` the harness settings get for the pre-tool hook. */
  const PRE_TOOL_TIMEOUT_MS = 15_000;
  const outside = (): string => realpathSync(dirname(repo.root));

  it('fits the pre-tool timeout in the worst case: the cwd, the project directory and one edited file (two git calls each, once), then GitHub', () => {
    expect(GIT_TIMEOUT_MS).toBe(2000);
    expect((2 + 2 + 2) * GIT_TIMEOUT_MS + DEFAULT_DEADLINE_MS).toBeLessThanOrEqual(PRE_TOOL_TIMEOUT_MS);
  });

  it('keeps the longer deadline for the events that have the longer harness timeout', () => {
    expect(SLOW_EVENT_DEADLINE_MS).toBeGreaterThan(DEFAULT_DEADLINE_MS);
    // session-start and prompt get 30 s from the harness (HOOK_TIMEOUT_S).
    expect(2 * 2 * GIT_TIMEOUT_MS + SLOW_EVENT_DEADLINE_MS).toBeLessThan(30_000);
  });

  it('gives the prompt, which reads a task and writes an approval, the longest deadline that still fits its harness timeout', () => {
    expect(PROMPT_DEADLINE_MS).toBe(20_000);
    expect(PROMPT_DEADLINE_MS).toBeGreaterThan(SLOW_EVENT_DEADLINE_MS);
    // The prompt event has no edited file: the cwd and the project directory, two git calls each at most
    // (4 * 2000 = 8000 ms), then GitHub: 8000 + 20000 = 28000 ms, within the 30 s of the harness.
    expect(2 * 2 * GIT_TIMEOUT_MS + PROMPT_DEADLINE_MS).toBe(28_000);
    expect(2 * 2 * GIT_TIMEOUT_MS + PROMPT_DEADLINE_MS).toBeLessThan(30_000);
  });

  it('gives each event its own default deadline: pre-tool the shortest, session start the middle one, prompt the longest', () => {
    expect(DEADLINE_MS).toEqual({
      'pre-tool': DEFAULT_DEADLINE_MS,
      'session-start': SLOW_EVENT_DEADLINE_MS,
      prompt: PROMPT_DEADLINE_MS,
    });
  });

  it('git calls stay bounded: a cwd and a project dir outside any checkout, one edited file in a checkout, at most 4 calls', async () => {
    const { gitFor, calls } = countingGit();
    const projectDir = join(outside(), 'plain');
    mkdirSync(projectDir);

    await claudePreTool(claudeWrite(join(repo.root, 'src', 'a.ts'), outside()), {
      gitFor,
      env: { CLAUDE_PROJECT_DIR: projectDir },
    });

    // cwd: 1 (rev-parse fails), project dir: 1, the edited file's directory: 2 (rev-parse, symbolic-ref), and
    // judging the edit asks for that directory again from the shared cache, not from git.
    expect(calls.map(args => args[0])).toEqual(['rev-parse', 'rev-parse', 'rev-parse', 'symbolic-ref']);
    expect(calls.length).toBeLessThanOrEqual(4);
  });

  it('asks once when the cwd and the project directory are the same directory outside any checkout', async () => {
    const { gitFor, calls } = countingGit();

    await claudePreTool(claudeWrite(join(repo.root, 'src', 'a.ts'), outside()), {
      gitFor,
      env: { CLAUDE_PROJECT_DIR: outside() },
    });

    expect(calls).toHaveLength(3); // the outside directory 1, the edited file's directory 2
  });

  it('resolves each directory once, whatever the number of files in it', async () => {
    repo.write('src/keep.ts', 'x\n');
    repo.write('lib/keep.ts', 'x\n');
    const { gitFor, calls } = countingGit();
    const files = ['src/a.ts', 'src/b.ts', 'src/c.ts', 'lib/d.ts'].map(file => join(root, file));
    const patch = `*** Begin Patch\n${files.map(file => `*** Add File: ${file}\n+x`).join('\n')}\n*** End Patch`;

    const result = await run('codex', 'pre-tool', { stdin: payload(outside(), 'apply_patch', { command: patch }), gitFor });

    expect(result.stderr).toEqual([]);
    // cwd 1 + src 2 + lib 2; the four files of two directories add nothing.
    expect(calls).toHaveLength(5);
  });

  it('asks git once for a file in a directory that does not exist yet, below the cwd checkout', async () => {
    const { gitFor, calls } = countingGit();

    await claudePreTool(claudeWrite(join(repo.root, 'new', 'deep', 'a.ts')), { gitFor });

    // The cwd and the (missing) directory of the file both resolve through the repository root.
    expect(calls).toHaveLength(2);
  });

  it('resolves the cwd once at session start', async () => {
    const { gitFor, calls } = countingGit();

    await run('claude', 'session-start', { stdin: sessionStart(), gitFor });

    expect(calls).toHaveLength(2);
  });
});

describe('runHook pre-tool: edits', () => {
  it('denies an edit before the plan is approved and records the gap', async () => {
    taskBranch('task/5-x');
    tracker.seedTask(feature(5, false));

    const result = await claudePreTool(claudeWrite(join(repo.root, 'src', 'a.ts')));

    expect(result.code).toBe(0);
    expect(result.stderr).toEqual([]);
    const reason = denyReason(result.stdout);
    expect(reason).toMatch(/^sdlc \(enforce\): #5 is in planning and its plan is not approved yet/);
    expect(gapLines()).toEqual([
      { at: NOW, rule: 'plan-not-approved', text: reason.replace('sdlc (enforce): ', ''), harness: 'claude', blocked: true, issue: 5 },
    ]);
    // A "not allowed" answer is never cached, so the owner's approval counts on the next edit.
    expect(taskCache()).toBeUndefined();
  });

  it('observe: warns instead, and records the gap as not blocked', async () => {
    taskBranch('task/5-x');
    tracker.seedTask(feature(5, false));

    const result = await claudePreTool(claudeWrite(join(repo.root, 'src', 'a.ts')), { cfg: observe });

    const parsed = JSON.parse(result.stdout) as {
      hookSpecificOutput: { hookEventName: string; additionalContext: string };
      systemMessage: string;
    };
    expect(parsed.hookSpecificOutput.hookEventName).toBe('PreToolUse');
    expect(parsed.systemMessage).toMatch(/^sdlc \(observe\): #5 is in planning and its plan is not approved yet/);
    expect(parsed.hookSpecificOutput.additionalContext).toBe(parsed.systemMessage);
    expect(gapLines()).toMatchObject([{ rule: 'plan-not-approved', blocked: false, issue: 5, harness: 'claude' }]);
  });

  it('allows an edit once the plan is approved, and caches the task for ten minutes', async () => {
    taskBranch('task/5-x');
    tracker.seedTask(feature(5, true));
    const getTask = vi.spyOn(tracker, 'getTask');
    const stdin = claudeWrite(join(repo.root, 'src', 'a.ts'));

    const first = await claudePreTool(stdin);
    expect(first.stdout).toBe('');
    expect(first.stderr).toEqual([]);
    expect(getTask).toHaveBeenCalledTimes(1);
    expect(Object.keys(taskCache() ?? {})).toEqual(['5']);
    expect(gapLines()).toEqual([]);

    const second = await claudePreTool(stdin, { now: () => new Date(Date.parse(NOW) + 9 * MINUTE).toISOString() });
    expect(second.stdout).toBe('');
    expect(getTask).toHaveBeenCalledTimes(1);

    const later = await claudePreTool(stdin, { now: () => new Date(Date.parse(NOW) + 11 * MINUTE).toISOString() });
    expect(later.stdout).toBe('');
    expect(getTask).toHaveBeenCalledTimes(2);
  });

  it('does not take a cached allow for a task whose state is no longer allowed once the entry has expired', async () => {
    taskBranch('task/5-x');
    tracker.seedTask(feature(5, true));
    const stdin = claudeWrite(join(repo.root, 'src', 'a.ts'));
    await claudePreTool(stdin);

    // The owner takes the task back to planning without an approval, and the entry expires.
    tracker.comments = [];
    tracker.issues = [];
    tracker.seedTask(feature(5, false));
    const result = await claudePreTool(stdin, { now: () => new Date(Date.parse(NOW) + 11 * MINUTE).toISOString() });

    expect(denyReason(result.stdout)).toContain('its plan is not approved yet');
  });

  it('reads the task from the worktree that holds the file, not from the cwd checkout', async () => {
    repo.git('worktree', 'add', '-q', '-b', 'task/7-y', '.worktrees/7-y');
    tracker.seedTask(feature(7, false));
    const getTask = vi.spyOn(tracker, 'getTask');

    const result = await claudePreTool(claudeWrite(join(repo.root, '.worktrees', '7-y', 'src', 'new.ts')));

    expect(getTask).toHaveBeenCalledTimes(1);
    expect(getTask).toHaveBeenCalledWith(7);
    expect(denyReason(result.stdout)).toContain('#7 is in planning');
    expect(gapLines()).toMatchObject([{ rule: 'plan-not-approved', issue: 7 }]);
  });

  it('judges the protected-path rule against the root of the checkout that holds the file', async () => {
    repo.git('worktree', 'add', '-q', '-b', 'task/7-x', '.worktrees/7-x');

    const result = await claudePreTool(claudeWrite(join(repo.root, '.worktrees', '7-x', 'sdlc.config.yaml')));

    expect(denyReason(result.stdout)).toContain('sdlc.config.yaml is protected');
    expect(gapLines()).toMatchObject([{ rule: 'protected-path', blocked: true, issue: 7 }]);
  });

  it('lets a file outside the project be edited, and asks no task', async () => {
    taskBranch('task/5-x');
    const getTask = vi.spyOn(tracker, 'getTask');

    const result = await claudePreTool(claudeWrite('/tmp/sdlc-outside/notes.txt'));

    expect(result.stdout).toBe('');
    expect(getTask).not.toHaveBeenCalled();
    expect(gapLines()).toEqual([]);
  });

  it('leaves a file of another repository alone, whatever its branch says', async () => {
    taskBranch('task/5-x');
    const other = createTestRepo();
    try {
      other.write('README.md', 'x\n');
      other.commit('init');
      other.git('checkout', '-q', '-b', 'task/9-z');
      const getTask = vi.spyOn(tracker, 'getTask');

      const result = await claudePreTool(claudeWrite(join(other.root, 'src', 'a.ts')));

      expect(result.stdout).toBe('');
      expect(getTask).not.toHaveBeenCalled();
      expect(gapLines()).toEqual([]);
    } finally {
      other.cleanup();
    }
  });

  describe('the git directory', () => {
    it.each(['.git/config', '.git/hooks/pre-commit'])('denies a write to %s in enforce, asking no task', async file => {
      taskBranch('task/5-x');
      const getTask = vi.spyOn(tracker, 'getTask');

      const result = await claudePreTool(claudeWrite(join(repo.root, file)));

      expect(denyReason(result.stdout)).toContain(`${file} is protected`);
      expect(getTask).not.toHaveBeenCalled();
      expect(gapLines()).toMatchObject([{ rule: 'protected-path', blocked: true, issue: 5 }]);
    });

    it.each(['.git/config', '.git/hooks/pre-commit'])('allows a write to %s in observe, like the other protected paths', async file => {
      const result = await claudePreTool(claudeWrite(join(repo.root, file)), { cfg: observe });

      expect(result.stdout).toBe('');
      expect(result.stderr).toEqual([]);
      expect(gapLines()).toEqual([]);
    });

    it('denies the config and hooks of the shared git directory from a worktree, and the .git file of the worktree itself', async () => {
      repo.git('worktree', 'add', '-q', '-b', 'task/7-x', '.worktrees/7-x');
      const cwd = join(repo.root, '.worktrees', '7-x');

      for (const [file, shown] of [
        [join(repo.root, '.git', 'hooks', 'pre-commit'), '.git/hooks/pre-commit'],
        [join(repo.root, '.git', 'worktrees', '7-x', 'config.worktree'), '.git/worktrees/7-x/config.worktree'],
        [join(cwd, '.git'), '.git'],
      ] as const) {
        const result = await claudePreTool(claudeWrite(file, cwd));

        expect(denyReason(result.stdout), file).toContain(`${shown} is protected`);
      }
    });

    it('denies a mis-cased .GIT/ as well', async () => {
      const result = await claudePreTool(claudeWrite(join(repo.root, '.GIT', 'hooks', 'pre-push')));

      expect(denyReason(result.stdout)).toContain('is protected');
    });
  });

  it.skipIf(!CASE_INSENSITIVE_FS)('does not let the case of a path hide sdlc.config.yaml (case-insensitive filesystems)', async () => {
    const miscased = join(dirname(repo.root), recased('repo') as string, 'sdlc.config.yaml');

    const result = await claudePreTool(claudeWrite(miscased));

    expect(denyReason(result.stdout)).toContain('sdlc.config.yaml is protected');
    expect(gapLines()).toMatchObject([{ rule: 'protected-path', blocked: true }]);
  });

  it('treats a file that is in the project but not under its checkout root as protected: enforce denies, observe says nothing', async () => {
    // Git and the path disagree about the root (the case bug of a case-insensitive filesystem), simulated.
    const gitFor = (dir: string): GitRunner => {
      const real = createGitRunner(dir);
      return async args => {
        const result = await real(args);
        if (args[0] !== 'rev-parse') return result;
        const [top, ...rest] = result.stdout.split('\n');
        return { ...result, stdout: [(top ?? '').toUpperCase(), ...rest].join('\n') };
      };
    };
    const stdin = claudeWrite(join(repo.root, 'sdlc.config.yaml'));

    const enforced = await claudePreTool(stdin, { gitFor });
    const observed = await claudePreTool(stdin, { gitFor, cfg: observe });

    expect(denyReason(enforced.stdout)).toContain('is protected');
    expect(observed.stdout).toBe('');
    expect(gapLines()).toMatchObject([{ rule: 'protected-path', blocked: true }]);
  });

  it('counts a git call killed on its time limit as no checkout for that file: the edit is allowed', async () => {
    taskBranch('task/5-x');
    repo.write('src/keep.ts', 'x\n'); // an existing directory of its own: it is resolved apart from the cwd
    const getTask = vi.spyOn(tracker, 'getTask');
    let calls = 0;
    const gitFor = (dir: string): GitRunner => {
      const real = createGitRunner(dir);
      // The first checkout (the cwd, two git calls) is found; the one of the file times out.
      return args => (++calls <= 2 ? real(args) : Promise.resolve({ stdout: '', code: 1, stderr: 'terminated by SIGTERM' }));
    };

    const result = await claudePreTool(claudeWrite(join(repo.root, 'src', 'a.ts')), { gitFor });

    expect(result.stdout).toBe('');
    expect(result.stderr).toEqual([]);
    expect(getTask).not.toHaveBeenCalled();
  });

  it('leaves an edit alone when git is killed before it names the branch of the file: unresolved, not a branch-less checkout', async () => {
    taskBranch('task/5-x');
    repo.write('src/keep.ts', 'x\n'); // an existing directory of its own: it is resolved apart from the cwd
    const getTask = vi.spyOn(tracker, 'getTask');
    let calls = 0;
    const gitFor = (dir: string): GitRunner => {
      const real = createGitRunner(dir);
      // Calls 1 and 2 find the checkout of the cwd; 3 and 4 are rev-parse and symbolic-ref of the file's.
      return args =>
        ++calls === 4 ? Promise.resolve({ stdout: '', code: 1, stderr: 'terminated by SIGTERM' }) : real(args);
    };

    const result = await claudePreTool(claudeWrite(join(repo.root, 'src', 'a.ts')), { gitFor });

    expect(calls).toBe(4);
    expect(result.stdout).toBe('');
    expect(result.stderr).toEqual([]);
    expect(getTask).not.toHaveBeenCalled();
    expect(gapLines()).toEqual([]);
  });

  it('does not call the tracker for Markdown and docs edits (Codex apply_patch)', async () => {
    taskBranch('task/5-x');
    const getTask = vi.spyOn(tracker, 'getTask');
    const patch = '*** Begin Patch\n*** Update File: docs/a.md\n@@\n-a\n+b\n*** Add File: docs/new/b.txt\n+x\n*** End Patch';

    const result = await run('codex', 'pre-tool', {
      stdin: payload(repo.root, 'apply_patch', { command: patch }),
    });

    expect(result.stdout).toBe('');
    expect(result.stderr).toEqual([]);
    expect(getTask).not.toHaveBeenCalled();
  });

  it('reports a branch with no task as no-task', async () => {
    const result = await claudePreTool(claudeWrite(join(repo.root, 'src', 'a.ts')));

    expect(denyReason(result.stdout)).toContain('editing src/a.ts outside a task');
    expect(gapLines()).toMatchObject([{ rule: 'no-task', blocked: true }]);
    expect(gapLines()[0]).not.toHaveProperty('issue');
  });

  it('reports a task branch whose issue has no tracked task as no-task', async () => {
    taskBranch('task/9-x');
    tracker.issues.push({ number: 9, title: 'x', body: '', labels: [], open: true, onBoard: false });

    const result = await claudePreTool(claudeWrite(join(repo.root, 'src', 'a.ts')));

    expect(denyReason(result.stdout)).toContain('editing src/a.ts outside a task');
    expect(gapLines()).toMatchObject([{ rule: 'no-task', issue: 9 }]);
  });

  it('records one gap per violation, each with the issue of its file', async () => {
    repo.git('worktree', 'add', '-q', '-b', 'task/7-y', '.worktrees/7-y');
    taskBranch('task/5-x');
    tracker.seedTask(feature(5, false));
    tracker.seedTask(feature(7, false));
    const patch = '*** Begin Patch\n*** Add File: src/a.ts\n+a\n*** Add File: .worktrees/7-y/src/b.ts\n+b\n*** End Patch';

    const result = await run('codex', 'pre-tool', { stdin: payload(repo.root, 'apply_patch', { command: patch }) });

    expect(denyReason(result.stdout)).toContain('#5 is in planning');
    expect(gapLines()).toMatchObject([
      { rule: 'plan-not-approved', issue: 5, blocked: true, harness: 'codex' },
      { rule: 'plan-not-approved', issue: 7, blocked: true, harness: 'codex' },
    ]);
  });

  it('asks the tracker once per issue when several files share a task', async () => {
    taskBranch('task/5-x');
    tracker.seedTask(feature(5, true));
    const getTask = vi.spyOn(tracker, 'getTask');
    const patch = '*** Begin Patch\n*** Add File: src/a.ts\n+a\n*** Add File: src/deep/b.ts\n+b\n*** Update File: lib/c.ts\n+c\n*** End Patch';

    const result = await run('codex', 'pre-tool', { stdin: payload(repo.root, 'apply_patch', { command: patch }) });

    expect(result.stdout).toBe('');
    expect(getTask).toHaveBeenCalledTimes(1);
  });

  it('resolves a relative Gemini path against the cwd', async () => {
    taskBranch('task/5-x');
    tracker.seedTask(feature(5, false));

    const result = await run('gemini', 'pre-tool', {
      stdin: payload(repo.root, 'write_file', { file_path: 'src/a.ts', content: 'x' }),
    });

    const parsed = JSON.parse(result.stdout) as { decision: string; reason: string };
    expect(parsed.decision).toBe('deny');
    expect(parsed.reason).toContain('#5 is in planning');
    expect(gapLines()).toMatchObject([{ harness: 'gemini', issue: 5 }]);
  });
});

describe('runHook pre-tool: harness settings', () => {
  /** The home directory of the test (createTestRepo points HOME at it). */
  const home = (): string => realpathSync(process.env.HOME as string);

  it.each(['.claude/settings.json', 'apps/web/.claude/settings.local.json', '.codex/hooks.json', '.gemini/settings.json', '.mcp.json'])(
    'enforce refuses an edit of %s in the project, even in a task with an approved plan',
    async file => {
      taskBranch('task/5-x');
      tracker.seedTask(feature(5, true, 'implementation'));
      const result = await claudePreTool(claudeWrite(join(repo.root, file)));
      expect(denyReason(result.stdout)).toContain(`${file} is protected`);
      expect(gapLines()).toMatchObject([{ rule: 'protected-path', blocked: true }]);
    },
  );

  it.each(['.claude/settings.json', '.claude/settings.local.json', '.codex/config.toml', '.codex/hooks.json', '.gemini/settings.json', '.claude.json'])(
    'enforce refuses an edit of the user-level ~/%s and logs it as a gap',
    async file => {
      const target = join(home(), file);
      const result = await claudePreTool(claudeWrite(target));
      expect(denyReason(result.stdout)).toContain(`${target} is protected`);
      expect(gapLines()).toMatchObject([{ rule: 'protected-path', blocked: true }]);
    },
  );

  it('observe lets a user-level settings file be edited, without a gap', async () => {
    const result = await claudePreTool(claudeWrite(join(home(), '.claude', 'settings.json')), { cfg: observe });
    expect(result.stdout).toBe('');
    expect(gapLines()).toEqual([]);
  });

  it('leaves other files of the home directory alone', async () => {
    const result = await claudePreTool(claudeWrite(join(home(), '.claude', 'agents', 'x.md')));
    expect(result.stdout).toBe('');
  });
});

describe('runHook pre-tool: a working directory without a checkout', () => {
  const outside = (): string => realpathSync(dirname(repo.root));

  it.each([
    ['claude', 'CLAUDE_PROJECT_DIR'],
    ['gemini', 'GEMINI_PROJECT_DIR'],
  ] as const)('%s: falls back to %s when it is in a checkout', async (harness, variable) => {
    taskBranch('task/5-x');
    const stdin =
      harness === 'claude'
        ? payload(outside(), 'Bash', { command: 'git push --force' })
        : payload(outside(), 'run_shell_command', { command: 'git push --force' });
    const result = await run(harness, 'pre-tool', { stdin, env: { [variable]: repo.root } });
    expect(result.stdout).toContain('force-pushing is not allowed');
    expect(result.stdout).toContain('deny');
    expect(gapLines()).toMatchObject([{ rule: 'force-push', blocked: true, issue: 5 }]);
  });

  it('codex has no project variable: CLAUDE_PROJECT_DIR is not read for it', async () => {
    const stdin = payload(outside(), 'Bash', { command: 'git push --force' });
    const result = await run('codex', 'pre-tool', { stdin, env: { CLAUDE_PROJECT_DIR: repo.root } });
    // Not resolved through the variable: the force push only warns, as without a config.
    expect(result.stdout).not.toContain('deny');
    expect(gapLines()).toEqual([]);
  });

  it('judges an edited file by its own checkout when neither the cwd nor a variable resolves', async () => {
    const result = await claudePreTool(claudeWrite(join(repo.root, 'sdlc.config.yaml'), outside()));
    expect(denyReason(result.stdout)).toContain('sdlc.config.yaml is protected');
    expect(gapLines()).toMatchObject([{ rule: 'protected-path', blocked: true }]);
  });

  it('still applies the rules that block in every mode to a shell command', async () => {
    const removal = await claudePreTool(payload(outside(), 'Bash', { command: 'sdlc uninstall' }));
    expect(denyReason(removal.stdout)).toContain('only the owner removes or overwrites the sdlc install');

    const warned = await claudePreTool(payload(outside(), 'Bash', { command: 'git push --force' }));
    expect(warned.stdout).not.toContain('deny');
    expect(warned.stdout).toContain('force-pushing is not allowed');
  });

  it('skips when nothing resolves', async () => {
    const result = await claudePreTool(claudeWrite(join(outside(), 'x.txt'), outside()), { env: { CLAUDE_PROJECT_DIR: outside() } });
    expect(result.stdout).toBe('');
    expect(result.stderr[0]).toContain('git repository');
  });
});

describe('runHook pre-tool: shell and subagent', () => {
  it('denies an admin merge without asking the tracker', async () => {
    taskBranch('task/5-x');
    const getTask = vi.spyOn(tracker, 'getTask');

    const result = await claudePreTool(payload(repo.root, 'Bash', { command: 'gh pr merge 1 --admin' }));

    expect(denyReason(result.stdout)).toContain('sdlc (enforce):');
    expect(getTask).not.toHaveBeenCalled();
    // The issue is the one of the cwd checkout's branch. The default policy (owner_only) adds `agent-merge`.
    expect(gapLines()).toMatchObject([
      { rule: 'admin-merge', blocked: true, issue: 5, harness: 'claude' },
      { rule: 'agent-merge', blocked: true, issue: 5, harness: 'claude' },
    ]);
  });

  it('denies `gh pr merge` under owner_only with the owner-only text, and allows it under agent_on_request', async () => {
    taskBranch('task/5-x');
    const command = 'gh pr merge 3';

    const denied = await claudePreTool(payload(repo.root, 'Bash', { command }), { cfg: { ...enforce, mergePolicy: 'owner_only' } });
    expect(denyReason(denied.stdout)).toBe(
      'sdlc (enforce): only the owner merges a PR; hand it over with "sdlc review handoff" and wait',
    );
    expect(gapLines()).toMatchObject([{ rule: 'agent-merge', blocked: true, issue: 5 }]);

    const allowed = await claudePreTool(payload(repo.root, 'Bash', { command }), {
      cfg: { ...enforce, mergePolicy: 'agent_on_request' },
    });
    expect(allowed.stdout).toBe('');
    expect(gapLines()).toHaveLength(1);
  });

  it('points to `sdlc merge` under agent_when_green, and always lets `--disable-auto` through', async () => {
    taskBranch('task/5-x');
    const cfg: Config = { ...enforce, mergePolicy: 'agent_when_green' };

    const denied = await claudePreTool(payload(repo.root, 'Bash', { command: 'gh pr merge 3 --auto --squash' }), { cfg });
    expect(denyReason(denied.stdout)).toBe(
      'sdlc (enforce): merge through "sdlc merge <issue> --pr <n>", which checks the recorded gates; never gh pr merge',
    );

    for (const mergePolicy of ['owner_only', 'agent_on_request', 'agent_when_green'] as const) {
      const stop = await claudePreTool(payload(repo.root, 'Bash', { command: 'gh pr merge --disable-auto 3' }), {
        cfg: { ...enforce, mergePolicy },
      });
      expect(stop.stdout).toBe('');
    }
    expect(gapLines()).toHaveLength(1);
  });

  it('observe mode records the gap `agent-merge` as not blocked', async () => {
    taskBranch('task/5-x');

    const result = await claudePreTool(payload(repo.root, 'Bash', { command: 'gh pr merge 3' }), {
      cfg: { ...observe, mergePolicy: 'owner_only' },
    });

    expect(result.stdout).not.toContain('deny');
    expect((JSON.parse(result.stdout) as { systemMessage: string }).systemMessage).toContain('only the owner merges a PR');
    expect(gapLines()).toMatchObject([{ rule: 'agent-merge', blocked: false, issue: 5 }]);
  });

  it('judges a command outside any repository, where there is no config, by the default policy (owner_only), and only warns', async () => {
    const outside = realpathSync(dirname(repo.root));

    const result = await claudePreTool(payload(outside, 'Bash', { command: 'gh pr merge 3' }));

    expect(result.stdout).not.toContain('deny');
    expect((JSON.parse(result.stdout) as { systemMessage: string }).systemMessage).toContain('only the owner merges a PR');
  });

  it('denies a merge through gh api in enforce, and only warns in observe (it is no both-modes rule)', async () => {
    taskBranch('task/5-x');
    const command = 'gh api -X PUT repos/o/r/pulls/3/merge';

    const denied = await claudePreTool(payload(repo.root, 'Bash', { command }));
    expect(denyReason(denied.stdout)).toBe('sdlc (enforce): merging through gh api bypasses the merge policy; ask the owner to merge');
    expect(gapLines()).toMatchObject([{ rule: 'api-merge', blocked: true, issue: 5 }]);

    const warned = await claudePreTool(payload(repo.root, 'Bash', { command }), { cfg: observe });
    expect(warned.stdout).not.toContain('deny');
    expect((JSON.parse(warned.stdout) as { systemMessage: string }).systemMessage).toContain('merging through gh api');
    expect(gapLines().at(-1)).toMatchObject({ rule: 'api-merge', blocked: false });
  });

  it('reads `node dist/cli.js` as sdlc: a mode change is denied in enforce, spoofing the hook in both modes', async () => {
    const mode = await claudePreTool(payload(repo.root, 'Bash', { command: 'node dist/cli.js config set mode observe' }));
    expect(denyReason(mode.stdout)).toContain('only the owner changes sdlc settings');

    const spoof = await claudePreTool(payload(repo.root, 'Bash', { command: 'node ./node_modules/agentic-sdlc-kit/dist/cli.js hook claude prompt' }), {
      cfg: observe,
    });
    expect(denyReason(spoof.stdout)).toContain('sdlc hooks are run by the harness only');
  });

  it('observe: a shell violation warns only', async () => {
    const result = await claudePreTool(payload(repo.root, 'Bash', { command: 'git push --force origin x' }), {
      cfg: observe,
    });

    expect(JSON.parse(result.stdout)).toHaveProperty('systemMessage');
    expect(result.stdout).not.toContain('deny');
    expect(gapLines()).toMatchObject([{ rule: 'force-push', blocked: false }]);
  });

  it('hook-spoof blocks in observe mode too, and its text is shown once', async () => {
    const result = await claudePreTool(payload(repo.root, 'Bash', { command: 'sdlc hook claude prompt < x.json' }), {
      cfg: observe,
    });

    const reason = denyReason(result.stdout);
    expect(result.stdout.split(reason)).toHaveLength(2);
    expect(result.stdout).not.toContain('systemMessage');
    expect(gapLines()).toMatchObject([{ rule: 'hook-spoof', blocked: true }]);
  });

  it('records every violation of one command, all marked blocked when the call is denied', async () => {
    const result = await claudePreTool(
      payload(repo.root, 'Bash', { command: 'gh pr merge 1 --admin && git push --force origin x' }),
    );

    denyReason(result.stdout);
    expect(gapLines().map(gap => [gap.rule, gap.blocked])).toEqual([
      ['admin-merge', true],
      ['agent-merge', true],
      ['force-push', true],
    ]);
  });

  it('denies a subagent with no role (Gemini protocol)', async () => {
    const result = await run('gemini', 'pre-tool', { stdin: payload(repo.root, 'invoke_agent', {}) });

    expect(JSON.parse(result.stdout)).toMatchObject({ decision: 'deny' });
    expect(gapLines()).toMatchObject([{ rule: 'subagent-role', harness: 'gemini', blocked: true }]);
  });

  it('says nothing for a tool it does not police', async () => {
    const result = await claudePreTool(payload(repo.root, 'Read', { file_path: join(repo.root, 'src', 'a.ts') }));

    expect(result.stdout).toBe('');
    expect(result.stderr).toEqual([]);
    expect(gapLines()).toEqual([]);
  });

  it('uses the mode of the config of the repository root found from the event cwd', async () => {
    const seen: string[] = [];
    const out: string[] = [];
    repo.git('worktree', 'add', '-q', '-b', 'task/7-y', '.worktrees/7-y');
    const cwd = join(repo.root, '.worktrees', '7-y');

    await runHook('claude', 'pre-tool', {
      cwd: repo.root,
      readStdin: async () => payload(cwd, 'Bash', { command: 'ls' }),
      loadConfig: dir => {
        seen.push(dir);
        return enforce;
      },
      makeTracker: () => tracker,
      gitFor: dir => createGitRunner(dir),
      now: () => NOW,
      out: text => out.push(text),
      err: text => out.push(text),
    });

    // The worktree's own config first, then the main checkout's, for the mode only.
    expect(seen).toEqual([join(root, '.worktrees', '7-y'), root]);
  });
});

describe('runHook pre-tool: finishing the worktree the session was started in', () => {
  const FINISH_NOTE =
    'sdlc: this session was started in .worktrees/42-x, which "sdlc worktree finish 42" removes. ' +
    'The session keeps working from the main checkout, but the app cannot reopen it later: ' +
    'start the next task in a new session in its worktree.';
  /** What a harness whose hook command does not walk up from a removed directory is told. */
  const OTHER_NOTE =
    'sdlc: this session was started in .worktrees/42-x, which "sdlc worktree finish 42" removes. ' +
    "After that, this harness's hooks stop working in this session: " +
    'start the next task in a new session in its worktree.';
  const worktreeDir = (): string => join(repo.root, '.worktrees', '42-x');

  beforeEach(() => {
    repo.git('worktree', 'add', '-q', '-b', 'task/42-x', '.worktrees/42-x');
  });

  it.each([
    ['the main checkout', (): string => repo.root],
    ['the worktree itself', worktreeDir],
  ])('warns the agent, and blocks nothing, when a command run from %s finishes the session worktree', async (_name, cwd) => {
    const result = await claudePreTool(payload(cwd(), 'Bash', { command: 'sdlc worktree finish 42' }), {
      env: { CLAUDE_PROJECT_DIR: worktreeDir() },
    });

    expect(result.stderr).toEqual([]);
    expect(result.stdout).not.toContain('deny');
    expect(contextLines(result.stdout)).toEqual([FINISH_NOTE]);
    expect((JSON.parse(result.stdout) as { systemMessage: string }).systemMessage).toBe(FINISH_NOTE);
    // A note is no violation: nothing is logged as a gap.
    expect(gapLines()).toEqual([]);
  });

  it('says the same in observe mode, and tells a Gemini session (GEMINI_PROJECT_DIR) that its hooks stop working', async () => {
    const command = 'cd ../.. && npx --no-install sdlc worktree finish 42';

    const observed = await claudePreTool(payload(repo.root, 'Bash', { command }), {
      cfg: observe,
      env: { CLAUDE_PROJECT_DIR: worktreeDir() },
    });
    expect(contextLines(observed.stdout)).toEqual([FINISH_NOTE]);

    const gemini = await run('gemini', 'pre-tool', {
      stdin: payload(repo.root, 'run_shell_command', { command }),
      env: { GEMINI_PROJECT_DIR: worktreeDir() },
    });
    expect(JSON.parse(gemini.stdout)).toEqual({ systemMessage: OTHER_NOTE });
  });

  it('keeps the note beside the warning of a violation of the same command', async () => {
    const result = await claudePreTool(
      payload(repo.root, 'Bash', { command: 'sdlc worktree finish 42 && git push --force' }),
      { cfg: observe, env: { CLAUDE_PROJECT_DIR: worktreeDir() } },
    );

    expect(contextLines(result.stdout)).toEqual(['sdlc (observe): force-pushing is not allowed', FINISH_NOTE]);
  });

  it.each([
    ['another task', 'sdlc worktree finish 43', worktreeDir],
    ['the issue as a part of a number', 'sdlc worktree finish 4', worktreeDir],
    ['a dry run', 'sdlc worktree finish 42 --dry-run', worktreeDir],
    ['a session started in the main checkout', 'sdlc worktree finish 42', (): string => repo.root],
    ['a session with no project directory', 'sdlc worktree finish 42', (): string => ''],
  ])('says nothing for %s', async (_name, command, projectDir) => {
    const result = await claudePreTool(payload(repo.root, 'Bash', { command }), { env: { CLAUDE_PROJECT_DIR: projectDir() } });

    expect(result.stdout).toBe('');
    expect(result.stderr).toEqual([]);
  });

  it('says nothing for an edit, which is no shell command', async () => {
    const result = await claudePreTool(claudeWrite(join(repo.root, 'README.md')), { env: { CLAUDE_PROJECT_DIR: worktreeDir() } });

    expect(result.stdout).not.toContain('worktree finish');
  });
});

describe('runHook: the mode and the merge policy come from the main checkout', () => {
  const worktreeDir = (): string => join(repo.root, '.worktrees', '7-y');
  /** An edit outside any task, from a worktree on a branch that names none. */
  const editFromWorktree = (): string => claudeWrite(join(worktreeDir(), 'src', 'a.ts'), worktreeDir());
  const byRoot =
    (worktree: Config | undefined | 'throw', main: Config | undefined | 'throw'): HookContext['loadConfig'] =>
    dir => {
      const cfg = dir === root ? main : worktree;
      if (cfg === 'throw') throw new Error('Invalid config:\n  - mode: bad');
      return cfg;
    };

  beforeEach(() => {
    repo.git('worktree', 'add', '-q', '-b', 'topic/y', '.worktrees/7-y');
  });

  it('mode comes from the main checkout: a worktree config on observe is enforced when main says enforce', async () => {
    const result = await claudePreTool(editFromWorktree(), { loadConfig: byRoot(observe, enforce) });

    expect(result.stderr).toEqual([]);
    expect(denyReason(result.stdout)).toMatch(/^sdlc \(enforce\): editing src\/a\.ts outside a task/);
    expect(gapLines()).toMatchObject([{ rule: 'no-task', blocked: true }]);
  });

  it('and the other way round: main on observe only warns, whatever the worktree config says', async () => {
    const result = await claudePreTool(editFromWorktree(), { loadConfig: byRoot(enforce, observe) });

    expect(result.stdout).not.toContain('deny');
    expect((JSON.parse(result.stdout) as { systemMessage: string }).systemMessage).toMatch(/^sdlc \(observe\): editing src\/a\.ts/);
    expect(gapLines()).toMatchObject([{ rule: 'no-task', blocked: false }]);
  });

  it('takes nothing but the mode and the merge policy from main: the worktree keeps its own owners and the rest', async () => {
    repo.git('worktree', 'add', '-q', '-b', 'task/8-z', '.worktrees/8-z');
    tracker.seedTask(feature(8, true));
    const seen: Config[] = [];
    const worktree = { ...observe, owners: ['worktree-owner'], mergePolicy: 'agent_on_request' as const };

    const result = await run('claude', 'session-start', {
      stdin: sessionStart({}, join(repo.root, '.worktrees', '8-z')),
      loadConfig: byRoot(worktree, { ...enforce, owners: ['main-owner'], mergePolicy: 'owner_only' }),
      makeTracker: cfg => {
        seen.push(cfg);
        return tracker;
      },
    });

    expect(result.stderr).toEqual([]);
    expect(seen).toMatchObject([{ mode: 'enforce', owners: ['worktree-owner'] }]);
  });

  describe('the merge policy', () => {
    const merge = (): string => payload(worktreeDir(), 'Bash', { command: 'gh pr merge 3' });
    const withPolicy = (cfg: Config, mergePolicy: Config['mergePolicy']): Config => ({ ...cfg, mergePolicy });

    it('comes from main: a worktree config that loosens it to agent_on_request is still held to owner_only', async () => {
      const result = await claudePreTool(merge(), {
        loadConfig: byRoot(withPolicy(enforce, 'agent_on_request'), withPolicy(enforce, 'owner_only')),
      });

      expect(denyReason(result.stdout)).toBe(
        'sdlc (enforce): only the owner merges a PR; hand it over with "sdlc review handoff" and wait',
      );
      expect(gapLines()).toMatchObject([{ rule: 'agent-merge', blocked: true }]);
    });

    it('and the other way round: main on agent_on_request lets the merge through, whatever the worktree says', async () => {
      const result = await claudePreTool(merge(), {
        loadConfig: byRoot(withPolicy(enforce, 'owner_only'), withPolicy(enforce, 'agent_on_request')),
      });

      expect(result.stdout).toBe('');
      expect(gapLines()).toEqual([]);
    });

    it('is the main one for agent_when_green too', async () => {
      const result = await claudePreTool(merge(), {
        loadConfig: byRoot(withPolicy(enforce, 'agent_on_request'), withPolicy(enforce, 'agent_when_green')),
      });

      expect(denyReason(result.stdout)).toContain('merge through "sdlc merge <issue> --pr <n>"');
    });

    it.each([
      ['is missing', undefined],
      ['holds invalid YAML', 'throw'],
    ] as const)('falls back to the worktree policy when the main config %s', async (_name, main) => {
      const denied = await claudePreTool(merge(), { loadConfig: byRoot(withPolicy(enforce, 'owner_only'), main) });
      expect(denied.stderr).toEqual([]);
      expect(denyReason(denied.stdout)).toContain('only the owner merges a PR');

      const allowed = await claudePreTool(merge(), { loadConfig: byRoot(withPolicy(enforce, 'agent_on_request'), main) });
      expect(allowed.stderr).toEqual([]);
      expect(allowed.stdout).toBe('');
    });

    it('--config wins: the explicit file decides, and main is not asked', async () => {
      const seen: string[] = [];
      const result = await claudePreTool(merge(), {
        explicitConfig: true,
        loadConfig: dir => {
          seen.push(dir);
          return withPolicy(enforce, dir === root ? 'owner_only' : 'agent_on_request');
        },
      });

      expect(result.stdout).toBe('');
      expect(seen).toEqual([join(root, '.worktrees', '7-y')]);
    });
  });

  it.each([
    ['is missing', undefined],
    ['holds invalid YAML', 'throw'],
  ] as const)('mode falls back to the worktree config when the main config %s: no throw, exit 0', async (_name, main) => {
    const denied = await claudePreTool(editFromWorktree(), { loadConfig: byRoot(enforce, main) });
    expect(denied.code).toBe(0);
    expect(denied.stderr).toEqual([]);
    expect(denyReason(denied.stdout)).toMatch(/^sdlc \(enforce\):/);

    const warned = await claudePreTool(editFromWorktree(), { loadConfig: byRoot(observe, main) });
    expect(warned.code).toBe(0);
    expect(warned.stderr).toEqual([]);
    expect(warned.stdout).not.toContain('deny');
    expect((JSON.parse(warned.stdout) as { systemMessage: string }).systemMessage).toMatch(/^sdlc \(observe\):/);
  });

  it('--config wins over both: the explicit file decides, and main is not asked', async () => {
    const seen: string[] = [];
    const result = await claudePreTool(editFromWorktree(), {
      explicitConfig: true,
      loadConfig: dir => {
        seen.push(dir);
        return dir === root ? enforce : observe;
      },
    });

    expect(result.stdout).not.toContain('deny');
    expect(result.stdout).toContain('sdlc (observe)');
    expect(seen).toEqual([join(root, '.worktrees', '7-y')]);
  });

  it('asks the config once when the event is in the main checkout itself', async () => {
    const seen: string[] = [];
    await claudePreTool(claudeWrite(join(repo.root, 'src', 'a.ts')), {
      loadConfig: dir => {
        seen.push(dir);
        return enforce;
      },
    });

    expect(seen).toEqual([root]);
  });

  it('applies to session start as well: the line for the agent names the main checkout mode', async () => {
    const result = await run('claude', 'session-start', {
      stdin: JSON.stringify({ session_id: 's1', cwd: worktreeDir(), source: 'startup' }),
      loadConfig: byRoot(observe, enforce),
    });

    expect(result.stderr).toEqual([]);
    expect(result.stdout).toMatch(/enforce/);
    expect(result.stdout).not.toMatch(/observe/);
  });
});

describe('effectiveMode', () => {
  it('is the main checkout mode, unless the config was named explicitly or main has none', () => {
    expect(effectiveMode(observe, enforce, false)).toBe('enforce');
    expect(effectiveMode(enforce, observe, false)).toBe('observe');
    expect(effectiveMode(observe, enforce, true)).toBe('observe');
    expect(effectiveMode(enforce, undefined, false)).toBe('enforce');
    expect(effectiveMode(observe, undefined, true)).toBe('observe');
  });
});

describe('effectiveMergePolicy', () => {
  it('is the main checkout policy, unless the config was named explicitly or main has none', () => {
    const owner: Config = { ...enforce, mergePolicy: 'owner_only' };
    const onRequest: Config = { ...enforce, mergePolicy: 'agent_on_request' };
    expect(effectiveMergePolicy(onRequest, owner, false)).toBe('owner_only');
    expect(effectiveMergePolicy(owner, onRequest, false)).toBe('agent_on_request');
    expect(effectiveMergePolicy(onRequest, owner, true)).toBe('agent_on_request');
    expect(effectiveMergePolicy(onRequest, undefined, false)).toBe('agent_on_request');
    expect(effectiveMergePolicy(owner, undefined, true)).toBe('owner_only');
  });
});

describe('runHook: local files live in the main checkout', () => {
  const worktreeCwd = (): string => join(repo.root, '.worktrees', '7-x');

  it('writes the gaps log of a violation found from a worktree to the main checkout', async () => {
    repo.git('worktree', 'add', '-q', '-b', 'task/7-x', '.worktrees/7-x');

    const result = await claudePreTool(payload(worktreeCwd(), 'Bash', { command: 'gh pr merge 1 --admin' }));

    denyReason(result.stdout);
    expect(gapLines()).toMatchObject([
      { rule: 'admin-merge', issue: 7, blocked: true },
      { rule: 'agent-merge', issue: 7, blocked: true },
    ]);
    expect(existsSync(join(worktreeCwd(), '.sdlc'))).toBe(false);
  });

  it('writes the gaps log of an edit found from a worktree to the main checkout', async () => {
    repo.git('worktree', 'add', '-q', '-b', 'task/7-x', '.worktrees/7-x');
    tracker.seedTask(feature(7, false));

    await claudePreTool(claudeWrite(join(worktreeCwd(), 'src', 'a.ts'), worktreeCwd()));

    expect(gapLines()).toMatchObject([{ rule: 'plan-not-approved', issue: 7 }]);
    expect(existsSync(join(worktreeCwd(), '.sdlc'))).toBe(false);
  });

  it('keeps the task cache in the main checkout too, shared by every worktree', async () => {
    repo.git('worktree', 'add', '-q', '-b', 'task/7-x', '.worktrees/7-x');
    tracker.seedTask(feature(7, true));
    const getTask = vi.spyOn(tracker, 'getTask');
    const stdin = claudeWrite(join(worktreeCwd(), 'src', 'a.ts'), worktreeCwd());

    await claudePreTool(stdin);
    await claudePreTool(stdin);

    expect(Object.keys(taskCache() ?? {})).toEqual(['7']);
    expect(getTask).toHaveBeenCalledTimes(1);
    expect(existsSync(join(worktreeCwd(), '.sdlc'))).toBe(false);
  });
});

describe('runHook: a prompt with nothing to answer', () => {
  it.each([
    ['claude', 'prompt', ''],
    ['codex', 'prompt', ''],
    ['gemini', 'prompt', '{}'],
  ] as const)('%s %s gives an empty outcome', async (harness, event, expected) => {
    const result = await run(harness, event, { stdin: JSON.stringify({ cwd: repo.root, session_id: 's', prompt: 'hi' }) });

    expect(result.code).toBe(0);
    expect(result.stdout).toBe(expected);
    expect(result.stderr).toEqual([]);
  });
});

describe('runHook: fails open', () => {
  const expectSkipped = (result: Run, harness: HookHarness): void => {
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(harness === 'gemini' ? '{}' : '');
    expect(result.stderr).toHaveLength(1);
    expect(result.stderr[0]).toMatch(/^sdlc: hook skipped: \S/);
    expect(result.stderr[0]).not.toContain('\n');
  };

  it.each(['claude', 'codex', 'gemini'] as const)('%s: stdin that is not JSON', async harness => {
    const result = await run(harness, 'pre-tool', { stdin: 'not json' });

    expectSkipped(result, harness);
    expect(result.stderr[0]).toContain('not valid JSON');
  });

  it.each(['claude', 'gemini'] as const)('%s: empty stdin', async harness => {
    expectSkipped(await run(harness, 'pre-tool', { stdin: '' }), harness);
  });

  it('a payload that is not a hook payload', async () => {
    const result = await claudePreTool(JSON.stringify({ tool_name: 'Write' }));

    expectSkipped(result, 'claude');
    expect(result.stderr[0]).toContain('no cwd');
  });

  it('stdin that cannot be read', async () => {
    const result = await claudePreTool('', {
      readStdin: async () => {
        throw new Error('stream closed');
      },
    });

    expectSkipped(result, 'claude');
    expect(result.stderr[0]).toBe('sdlc: hook skipped: stream closed');
  });

  it.each(['claude', 'gemini'] as const)('%s: no config', async harness => {
    const result = await run(harness, 'pre-tool', { stdin: claudeWrite(join(repo.root, 'src', 'a.ts')), cfg: undefined });

    expectSkipped(result, harness);
    expect(result.stderr[0]).toContain('sdlc.config.yaml');
  });

  it('a config that cannot be loaded, reduced to one line', async () => {
    const result = await claudePreTool(claudeWrite(join(repo.root, 'src', 'a.ts')), { cfg: 'throw' });

    expectSkipped(result, 'claude');
    expect(result.stderr[0]).toBe('sdlc: hook skipped: Invalid config: - mode: bad');
  });

  it('a cwd outside any git repository', async () => {
    const result = await claudePreTool(claudeWrite('/tmp/x.txt', '/tmp'));

    expectSkipped(result, 'claude');
    expect(result.stderr[0]).toContain('git repository');
  });

  it.each(['claude', 'gemini'] as const)('%s: git that cannot run', async harness => {
    const result = await run(harness, 'pre-tool', {
      stdin: claudeWrite(join(repo.root, 'src', 'a.ts')),
      gitFor: () => async () => {
        throw new Error('git not found; install https://git-scm.com');
      },
    });

    expectSkipped(result, harness);
    expect(result.stderr[0]).toBe('sdlc: hook skipped: git not found; install https://git-scm.com');
  });

  it('a task of a type the config does not define is a task that cannot be read: warning, edit allowed', async () => {
    taskBranch('task/5-x');
    tracker.seedTask({ ...feature(5, false), type: 'ghost-type' });

    const result = await claudePreTool(claudeWrite(join(repo.root, 'src', 'a.ts')));

    expect((JSON.parse(result.stdout) as { systemMessage: string }).systemMessage).toBe(
      'sdlc: could not read task #5; edit allowed',
    );
    expect(taskCache()).toBeUndefined();
  });

  it('a state comment that cannot be read is a task that cannot be read: warning, edit allowed (not no-task)', async () => {
    taskBranch('task/5-x');
    vi.spyOn(tracker, 'getTask').mockRejectedValue(new StateCommentError('state comment is not valid JSON'));

    const result = await claudePreTool(claudeWrite(join(repo.root, 'src', 'a.ts')));

    expect(result.stderr).toEqual([]);
    expect((JSON.parse(result.stdout) as { systemMessage: string }).systemMessage).toBe(
      'sdlc: could not read task #5; edit allowed',
    );
    expect(result.stdout).not.toContain('deny');
    expect(gapLines()).toEqual([]);
    expect(taskCache()).toBeUndefined();
  });

  it('ignores a cache file it cannot use and reads the tracker instead', async () => {
    taskBranch('task/5-x');
    tracker.seedTask(feature(5, true));
    const getTask = vi.spyOn(tracker, 'getTask');
    const stdin = claudeWrite(join(repo.root, 'src', 'a.ts'));
    const file = (content: string): void => repo.write('.sdlc/cache/hook-tasks.json', content);

    for (const content of [
      '{"5": {',
      '[]',
      '{"5": 3}',
      '{"5": {"at": "x", "state": 3}}',
      // From the future (a clock that went back): not trusted.
      JSON.stringify({ '5': { at: new Date(Date.parse(NOW) + MINUTE).toISOString(), state: feature(5, true) } }),
      // Another issue's state under this key.
      JSON.stringify({ '5': { at: NOW, state: feature(6, true) } }),
    ]) {
      file(content);
      getTask.mockClear();

      const result = await claudePreTool(stdin);

      expect(result.stdout).toBe('');
      expect(result.stderr).toEqual([]);
      expect(getTask).toHaveBeenCalledTimes(1);
    }
  });

  it('keeps the cached entries of other issues when it caches one', async () => {
    taskBranch('task/5-x');
    tracker.seedTask(feature(5, true));
    repo.write('.sdlc/cache/hook-tasks.json', JSON.stringify({ '8': { at: NOW, state: feature(8, true) } }));

    await claudePreTool(claudeWrite(join(repo.root, 'src', 'a.ts')));

    expect(Object.keys(taskCache() ?? {}).sort()).toEqual(['5', '8']);
  });

  it('a failed task read is a warning and the edit is allowed, not a skipped hook', async () => {
    taskBranch('task/5-x');
    vi.spyOn(tracker, 'getTask').mockRejectedValue(new GhError(['issue', 'view', '5'], 'HTTP 502', 'gh failed'));

    const result = await claudePreTool(claudeWrite(join(repo.root, 'src', 'a.ts')));

    expect(result.stderr).toEqual([]);
    const parsed = JSON.parse(result.stdout) as { hookSpecificOutput: { additionalContext: string }; systemMessage: string };
    expect(parsed.systemMessage).toBe('sdlc: could not read task #5; edit allowed');
    expect(result.stdout).not.toContain('deny');
    expect(taskCache()).toBeUndefined();
    expect(gapLines()).toEqual([]);
  });

  it('a task read that outlives the deadline is allowed with the same warning, and the process may end', async () => {
    taskBranch('task/5-x');
    vi.spyOn(tracker, 'getTask').mockReturnValue(new Promise(() => undefined));
    const exit = vi.fn();

    const result = await claudePreTool(claudeWrite(join(repo.root, 'src', 'a.ts')), { deadlineMs: 50, exit });

    expect(result.stderr).toEqual([]);
    expect((JSON.parse(result.stdout) as { systemMessage: string }).systemMessage).toBe(
      'sdlc: could not read task #5; edit allowed',
    );
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('does not end the process when no tracker call was abandoned', async () => {
    taskBranch('task/5-x');
    tracker.seedTask(feature(5, true));
    const exit = vi.fn();

    await claudePreTool(claudeWrite(join(repo.root, 'src', 'a.ts')), { exit });

    expect(exit).not.toHaveBeenCalled();
  });

  it('a gaps log that cannot be written does not turn a deny into an allow', async () => {
    repo.write('.sdlc/cache', 'a file where the directory should be');

    const result = await claudePreTool(payload(repo.root, 'Bash', { command: 'gh pr merge 1 --admin' }));

    expect(result.stderr).toEqual([]);
    denyReason(result.stdout);
  });
});

// -- session-start and prompt -------------------------------------------------------------------------

/** The lines of the additionalContext of a hook answer (any harness); fails when there is no context. */
const contextLines = (stdout: string): string[] => {
  const parsed = JSON.parse(stdout) as { hookSpecificOutput: { additionalContext: string } };
  return parsed.hookSpecificOutput.additionalContext.split('\n');
};

const cacheFile = (name: string, at = repo.root): string => join(at, '.sdlc', 'cache', name);

const jsonLines = (name: string, at = repo.root): Array<Record<string, unknown>> =>
  existsSync(cacheFile(name, at))
    ? readFileSync(cacheFile(name, at), 'utf8')
        .split('\n')
        .filter(line => line !== '')
        .map(line => JSON.parse(line) as Record<string, unknown>)
    : [];

/** #`issue` is in `phase` and that stage is published, waiting for the owner. */
const publishedStage = (phase: Phase, issue = 5): TaskState => ({
  ...feature(issue, false, phase),
  status: 'paused',
  waitingOn: 'owner',
  stages: { [phase]: { revision: 1, publishedAt: '2026-05-30T01:00:00.000Z' } },
});
/** #`issue` is in planning and its plan is published, waiting for the owner. */
const publishedPlan = (issue = 5): TaskState => publishedStage('planning', issue);
/** #`issue` is in planning and its plan is published with the checked Ready block a plan carries under `flow`. */
const checkedPlan = (issue = 5): TaskState => {
  const state = publishedPlan(issue);
  return { ...state, stages: { planning: { ...state.stages.planning!, ready: READY } } };
};

const sessionStart = (extra: Record<string, unknown> = {}, cwd = repo.root): string =>
  JSON.stringify({ session_id: 's1', cwd, source: 'startup', ...extra });

const claudePrompt = (prompt: string, extra: Record<string, unknown> = {}, cwd = repo.root): string =>
  JSON.stringify({ session_id: 's1', prompt_id: 'p1', cwd, prompt, ...extra });

describe('runHook session-start', () => {
  it('gives the agent the mode, the task and its next step', async () => {
    taskBranch('task/5-x');
    tracker.seedTask({ ...feature(5, true), nextStep: 'Write the code' }, { title: 'Add search' });

    const result = await run('claude', 'session-start', { stdin: sessionStart() });

    expect(result.stderr).toEqual([]);
    const parsed = JSON.parse(result.stdout) as { hookSpecificOutput: { hookEventName: string } };
    expect(parsed.hookSpecificOutput.hookEventName).toBe('SessionStart');
    expect(contextLines(result.stdout)).toEqual([
      'sdlc: mode enforce. Task #5 "Add search": task #5: In progress · Planning · next: Write the code. Next step: Write the code.',
    ]);
  });

  it('answers a Gemini session start in its own event name', async () => {
    taskBranch('task/5-x');
    tracker.seedTask(feature(5, true), { title: 'Add search' });

    const result = await run('gemini', 'session-start', { stdin: sessionStart() });

    expect(JSON.parse(result.stdout)).toHaveProperty('hookSpecificOutput.hookEventName', 'SessionStart');
    expect(contextLines(result.stdout)[0]).toMatch(/^sdlc: mode enforce\. Task #5 "Add search": /);
  });

  it('points a branch without a task at sdlc task new, and asks GitHub nothing', async () => {
    const getTask = vi.spyOn(tracker, 'getTask');

    const result = await run('claude', 'session-start', { stdin: sessionStart(), cfg: observe });

    expect(contextLines(result.stdout)).toEqual([
      'sdlc: mode observe. No task on branch main. New work starts with `sdlc task new`; status questions use `sdlc status`.',
    ]);
    expect(getTask).not.toHaveBeenCalled();
  });

  it('says there is no task for a task branch whose issue has no tracked task', async () => {
    taskBranch('task/9-x');
    tracker.issues.push({ number: 9, title: 'x', body: '', labels: [], open: true, onBoard: false });

    const result = await run('claude', 'session-start', { stdin: sessionStart() });

    expect(contextLines(result.stdout)).toEqual([
      'sdlc: mode enforce. No task on branch task/9-x. New work starts with `sdlc task new`; status questions use `sdlc status`.',
    ]);
  });

  it('says the task could not be read, not that there is none, when GitHub cannot be asked', async () => {
    taskBranch('task/5-x');
    vi.spyOn(tracker, 'getTask').mockRejectedValue(new GhError(['issue', 'view', '5'], 'HTTP 502', 'gh failed'));

    const result = await run('claude', 'session-start', { stdin: sessionStart() });

    expect(result.stderr).toEqual([]);
    expect(contextLines(result.stdout)).toEqual([
      'sdlc: mode enforce. Task #5 could not be read from GitHub just now; its state is not shown.',
    ]);
  });

  it('gives up on a task read that outlives the deadline, with the same line, and lets the process end', async () => {
    taskBranch('task/5-x');
    vi.spyOn(tracker, 'getTask').mockReturnValue(new Promise(() => undefined));
    const exit = vi.fn();

    const result = await run('claude', 'session-start', { stdin: sessionStart(), deadlineMs: 50, exit });

    expect(result.stderr).toEqual([]);
    expect(contextLines(result.stdout)).toEqual([
      'sdlc: mode enforce. Task #5 could not be read from GitHub just now; its state is not shown.',
    ]);
    expect(exit).toHaveBeenCalledWith(0);
  });

  describe('pending reconcile', () => {
    /** #5's plan is published; the owner has commented `/approve` since, and nothing has recorded it yet. */
    function ownerApprovedOnGitHub(): void {
      tracker.seedTask(publishedPlan());
      tracker.seedComment(5, { body: '/approve', author: 'shop-owner', createdAt: '2026-05-31T00:00:00.000Z' });
    }

    it('counts what a reconcile would do (the approval, and the board fields it moves), from a dry run that writes nothing', async () => {
      taskBranch('task/5-x');
      ownerApprovedOnGitHub();
      const writes = tracker.writes;

      const result = await run('claude', 'session-start', { stdin: sessionStart() });

      expect(contextLines(result.stdout)).toEqual([
        expect.stringMatching(/^sdlc: mode enforce\. Task #5 /),
        'Pending reconcile for #5: 2 action(s); run `sdlc reconcile`.',
      ]);
      expect(tracker.writes).toBe(writes);
    });

    it('leaves the line out when the dry run fails, with no error', async () => {
      taskBranch('task/5-x');
      ownerApprovedOnGitHub();
      tracker.failNext('listTaskPrs');

      const result = await run('claude', 'session-start', { stdin: sessionStart() });

      expect(result.stderr).toEqual([]);
      expect(contextLines(result.stdout)).toEqual([expect.stringMatching(/^sdlc: mode enforce\. Task #5 /)]);
    });

    it('leaves the line out when the dry run outlives the deadline', async () => {
      taskBranch('task/5-x');
      ownerApprovedOnGitHub();
      vi.spyOn(tracker, 'listTaskPrs').mockReturnValue(new Promise(() => undefined));
      const exit = vi.fn();

      const result = await run('claude', 'session-start', { stdin: sessionStart(), deadlineMs: 100, exit });

      expect(result.stderr).toEqual([]);
      expect(contextLines(result.stdout)).toEqual([expect.stringMatching(/^sdlc: mode enforce\. Task #5 /)]);
      expect(exit).toHaveBeenCalledWith(0);
    });
  });

  describe('the queue for sdlc sync', () => {
    beforeEach(() => {
      taskBranch('task/5-x');
      tracker.seedTask(feature(5, true));
    });

    // Lines `sdlc sync` can act on: a gap as the hooks log it, a command as the outbox queues it.
    const gapLine = JSON.stringify({ at: NOW, rule: 'no-task', text: 'edit src/a.ts', harness: 'claude', blocked: false });
    const entryLine = JSON.stringify({ id: 'a', at: NOW, argv: ['approve', '5'] });

    it('starts no sync, and says nothing of a queue, when nothing is queued', async () => {
      const spawnSync = vi.fn();
      repo.write('.sdlc/cache/gaps.jsonl', '');
      repo.write('.sdlc/cache/outbox.jsonl', '\n');

      const result = await run('claude', 'session-start', { stdin: sessionStart(), spawnSync });

      expect(spawnSync).not.toHaveBeenCalled();
      expect(contextLines(result.stdout)).toHaveLength(1);
    });

    it('counts only the lines sync would act on: malformed ones start no sync and are not named', async () => {
      const spawnSync = vi.fn();
      repo.write('.sdlc/cache/gaps.jsonl', `{"rule":"no-task"}\n{not json\n[]\n`);
      repo.write('.sdlc/cache/outbox.jsonl', `{"argv":["approve","5","approve"]}\n{not json\n`);

      const result = await run('claude', 'session-start', { stdin: sessionStart(), spawnSync });

      expect(spawnSync).not.toHaveBeenCalled();
      expect(contextLines(result.stdout)).toHaveLength(1);
    });

    it('does not count a malformed line next to good ones', async () => {
      const spawnSync = vi.fn();
      repo.write('.sdlc/cache/gaps.jsonl', `${gapLine}\n{not json\n${gapLine}\n`);
      repo.write('.sdlc/cache/outbox.jsonl', `{not json\n${entryLine}\n`);

      const result = await run('claude', 'session-start', { stdin: sessionStart(), spawnSync });

      expect(spawnSync).toHaveBeenCalledTimes(1);
      expect(contextLines(result.stdout).at(-1)).toBe(
        'Queued for sync: 1 write(s), 2 gap(s); `sdlc sync` is running in the background.',
      );
    });

    it.each([
      ['gaps.jsonl', `${gapLine}\n${gapLine}\n`, 'Queued for sync: 0 write(s), 2 gap(s); `sdlc sync` is running in the background.'],
      ['outbox.jsonl', `${entryLine}\n`, 'Queued for sync: 1 write(s), 0 gap(s); `sdlc sync` is running in the background.'],
    ])('starts sync for the repository when %s has lines, and says what is queued', async (file, content, line) => {
      const spawnSync = vi.fn();
      repo.write(`.sdlc/cache/${file}`, content);

      const result = await run('claude', 'session-start', { stdin: sessionStart(), spawnSync });

      expect(spawnSync).toHaveBeenCalledTimes(1);
      expect(spawnSync).toHaveBeenCalledWith(root);
      expect(contextLines(result.stdout).at(-1)).toBe(line);
    });

    it('starts sync with the main checkout, whose cache holds the queue, when the session is in a worktree', async () => {
      repo.git('worktree', 'add', '-q', '-b', 'task/7-y', '.worktrees/7-y');
      tracker.seedTask(feature(7, true));
      repo.write('.sdlc/cache/gaps.jsonl', `${gapLine}\n`);
      const spawnSync = vi.fn();

      const result = await run('claude', 'session-start', {
        stdin: sessionStart({}, join(repo.root, '.worktrees', '7-y')),
        spawnSync,
      });

      expect(spawnSync).toHaveBeenCalledWith(root);
      expect(contextLines(result.stdout)[0]).toContain('Task #7');
    });

    it('is not stopped by a sync that cannot be started: a warning on stderr, the context as usual', async () => {
      repo.write('.sdlc/cache/gaps.jsonl', `${gapLine}\n`);
      const spawnSync = vi.fn(() => {
        throw new Error('spawn denied');
      });

      const result = await run('claude', 'session-start', { stdin: sessionStart(), spawnSync });

      expect(result.stderr).toEqual(['sdlc: warning: could not start sdlc sync in the background (spawn denied)']);
      const lines = contextLines(result.stdout);
      expect(lines[0]).toMatch(/^sdlc: mode enforce\. Task #5 /);
      // The queue is still named, but the agent is not told that sync runs.
      expect(lines.at(-1)).toBe('Queued for sync: 0 write(s), 1 gap(s); run `sdlc sync`.');
    });

    it('works without a way to start sync, and says to run it', async () => {
      repo.write('.sdlc/cache/gaps.jsonl', `${gapLine}\n`);

      const result = await run('claude', 'session-start', { stdin: sessionStart() });

      expect(result.stderr).toEqual([]);
      expect(contextLines(result.stdout).at(-1)).toBe('Queued for sync: 0 write(s), 1 gap(s); run `sdlc sync`.');
    });
  });

  it('is skipped like any event when the repository has no config', async () => {
    const result = await run('claude', 'session-start', { stdin: sessionStart(), cfg: undefined });

    expect(result.stdout).toBe('');
    expect(result.stderr).toEqual([expect.stringMatching(/^sdlc: hook skipped: no sdlc\.config\.yaml in /)]);
  });
});

describe('runHook prompt: the prompt record', () => {
  it('appends the hash, never the text, to prompts.jsonl of the main checkout', async () => {
    taskBranch('task/5-x');

    const result = await run('claude', 'prompt', { stdin: claudePrompt('please continue') });

    expect(result.stdout).toBe('');
    expect(result.stderr).toEqual([]);
    const lines = jsonLines('prompts.jsonl');
    expect(lines).toEqual([
      {
        at: NOW,
        harness: 'claude',
        sessionId: 's1',
        promptId: 'p1',
        issue: 5,
        sha256: createHash('sha256').update('please continue').digest('hex'),
        normSha256: createHash('sha256').update('please continue').digest('hex'),
      },
    ]);
    expect(Object.keys(lines[0] as object)).toEqual(['at', 'harness', 'sessionId', 'promptId', 'issue', 'sha256', 'normSha256']);
    expect(readFileSync(cacheFile('prompts.jsonl'), 'utf8')).not.toContain('please continue');
  });

  it('keeps one line per prompt, in order', async () => {
    await run('claude', 'prompt', { stdin: claudePrompt('one', { prompt_id: 'p1' }) });
    await run('claude', 'prompt', { stdin: claudePrompt('two', { prompt_id: 'p2' }) });

    expect(jsonLines('prompts.jsonl').map(line => line.promptId)).toEqual(['p1', 'p2']);
  });

  it('leaves out what the payload does not say: no issue off a task branch, no prompt id for Gemini, no session', async () => {
    await run('gemini', 'prompt', { stdin: JSON.stringify({ cwd: repo.root, prompt: 'hello' }) });

    const lines = jsonLines('prompts.jsonl');
    expect(Object.keys(lines[0] as object)).toEqual(['at', 'harness', 'sha256', 'normSha256']);
    expect(lines[0]).toMatchObject({ harness: 'gemini' });
  });

  it('records a normalised hash that ignores a trailing newline and editor whitespace, and still keeps the raw hash', async () => {
    await run('claude', 'prompt', { stdin: claudePrompt('schvaľujem  \r\n') });

    const [line] = jsonLines('prompts.jsonl');
    expect(line).toMatchObject({
      sha256: createHash('sha256').update('schvaľujem  \r\n').digest('hex'),
      normSha256: createHash('sha256').update('schvaľujem').digest('hex'),
    });
    expect(readFileSync(cacheFile('prompts.jsonl'), 'utf8')).not.toContain('schvaľujem');
  });

  it('records the prompt of a Codex turn with the turn id', async () => {
    await run('codex', 'prompt', { stdin: JSON.stringify({ session_id: 'thr', turn_id: 'turn-1', cwd: repo.root, prompt: 'hi' }) });

    expect(jsonLines('prompts.jsonl')).toMatchObject([{ harness: 'codex', sessionId: 'thr', promptId: 'turn-1' }]);
  });

  it('writes the record to the main checkout when the session is in a worktree', async () => {
    repo.git('worktree', 'add', '-q', '-b', 'task/7-y', '.worktrees/7-y');
    const cwd = join(repo.root, '.worktrees', '7-y');

    await run('claude', 'prompt', { stdin: claudePrompt('hi', {}, cwd) });

    expect(jsonLines('prompts.jsonl')).toMatchObject([{ issue: 7 }]);
    expect(existsSync(join(cwd, '.sdlc'))).toBe(false);
  });

  it('records nothing for a prompt from a subagent', async () => {
    const claude = await run('claude', 'prompt', { stdin: claudePrompt('hi', { agent_id: 'a1' }) });
    const codex = await run('codex', 'prompt', {
      stdin: JSON.stringify({ session_id: 's', turn_id: 't', cwd: repo.root, prompt: 'hi', agent_id: 'a1' }),
    });

    expect(claude.stdout).toBe('');
    expect(codex.stdout).toBe('');
    expect(existsSync(cacheFile('prompts.jsonl'))).toBe(false);
  });

  it('records nothing for a payload with no prompt', async () => {
    const result = await run('claude', 'prompt', { stdin: JSON.stringify({ session_id: 's1', cwd: repo.root }) });

    expect(result.stdout).toBe('');
    expect(result.stderr).toEqual([]);
    expect(existsSync(cacheFile('prompts.jsonl'))).toBe(false);
  });

  it('a record that cannot be written does not stop the hook', async () => {
    taskBranch('task/5-x');
    tracker.seedTask(publishedPlan());
    repo.write('.sdlc/cache', 'a file where the directory should be');

    const result = await run('claude', 'prompt', { stdin: claudePrompt('/approve') });

    expect(result.stderr).toEqual([]);
    expect(contextLines(result.stdout)).toEqual(["sdlc: recorded the owner's approve for #5 (planning) from this prompt."]);
  });
});

describe('runHook prompt: owner approvals', () => {
  const stateOf = async (issue = 5): Promise<TaskState> => (await tracker.getTask(issue)).state;
  const APPROVE = '/approve\nlooks good';

  beforeEach(() => {
    taskBranch('task/5-x');
  });

  it('tells the agent to pull the task the approval made Ready, on a config with flow', async () => {
    tracker.seedTask(checkedPlan());

    const result = await run('claude', 'prompt', { stdin: claudePrompt(APPROVE), cfg: { ...enforce, flow: { wip: {}, ready: { maxTouch: 20 } } } });

    expect(result.stderr).toEqual([]);
    expect(contextLines(result.stdout)).toEqual([
      `sdlc: recorded the owner's approve for #5 (planning) from this prompt. #5 is Ready: pull it with "sdlc task pull 5".`,
    ]);
    expect((await stateOf()).status).toBe('ready');
  });

  it('tells the agent to publish the plan again, not to pull, when the plan the approval made Ready has no checked block', async () => {
    tracker.seedTask(publishedPlan());

    const result = await run('claude', 'prompt', { stdin: claudePrompt(APPROVE), cfg: { ...enforce, flow: { wip: {}, ready: { maxTouch: 20 } } } });

    expect(result.stderr).toEqual([]);
    expect(contextLines(result.stdout)).toEqual([
      `sdlc: recorded the owner's approve for #5 (planning) from this prompt. #5's plan has no checked Ready block: publish it again with "sdlc stage publish 5 planning --file <f> --needs-approval" and get the owner's approval.`,
    ]);
    expect((await stateOf()).status).toBe('ready');
  });

  it('adds no hint when the approval does not make the task Ready, on a config with flow', async () => {
    tracker.seedTask(publishedStage('brainstorming'));

    const result = await run('claude', 'prompt', { stdin: claudePrompt(APPROVE), cfg: { ...enforce, flow: { wip: {}, ready: { maxTouch: 20 } } } });

    expect(contextLines(result.stdout)).toEqual(["sdlc: recorded the owner's approve for #5 (brainstorming) from this prompt."]);
  });

  it('adds no hint without flow, where the approval leaves the task in progress', async () => {
    tracker.seedTask(publishedPlan());

    const result = await run('claude', 'prompt', { stdin: claudePrompt(APPROVE) });

    expect(contextLines(result.stdout)).toEqual(["sdlc: recorded the owner's approve for #5 (planning) from this prompt."]);
    expect((await stateOf()).status).toBe('in_progress');
  });

  it("records the owner's /approve as a prompt approval and tells the agent", async () => {
    tracker.seedTask(publishedPlan());

    const result = await run('claude', 'prompt', { stdin: claudePrompt(APPROVE) });

    expect(result.stderr).toEqual([]);
    expect(contextLines(result.stdout)).toEqual(["sdlc: recorded the owner's approve for #5 (planning) from this prompt."]);
    expect((await stateOf()).stages.planning?.approval).toEqual({
      source: 'prompt',
      ref: promptRef('claude', 's1', 'p1', 'approve-planning', APPROVE),
      by: 'shop-owner',
      at: NOW,
    });
    expect((await stateOf()).status).toBe('in_progress');
    // The prompt is still recorded, by its hash.
    expect(jsonLines('prompts.jsonl')).toHaveLength(1);
  });

  it('records it in observe mode too', async () => {
    tracker.seedTask(publishedPlan());

    await run('claude', 'prompt', { stdin: claudePrompt(APPROVE), cfg: observe });

    expect((await stateOf()).stages.planning?.approval).toMatchObject({ source: 'prompt', by: 'shop-owner' });
  });

  it('records it once: the same prompt (same prompt id) again says it was already recorded and writes nothing', async () => {
    tracker.seedTask(publishedPlan());
    await run('claude', 'prompt', { stdin: claudePrompt(APPROVE) });
    const writes = tracker.writes;
    const before = await stateOf();

    const again = await run('claude', 'prompt', { stdin: claudePrompt(APPROVE) });

    expect(contextLines(again.stdout)).toEqual(['sdlc: this approval was already recorded for #5 (planning).']);
    expect(tracker.writes).toBe(writes);
    expect(await stateOf()).toEqual(before);
  });

  it('records two concurrent copies of the same prompt once', async () => {
    tracker.seedTask(publishedPlan());

    const [a, b] = await Promise.all([
      run('claude', 'prompt', { stdin: claudePrompt(APPROVE) }),
      run('claude', 'prompt', { stdin: claudePrompt(APPROVE) }),
    ]);

    const texts = [a, b].map(result => contextLines(result.stdout)[0]);
    expect(texts.filter(text => text?.startsWith("sdlc: recorded the owner's approve"))).toHaveLength(1);
    expect((await stateOf()).stages.planning?.approval?.source).toBe('prompt');
  });

  it('treats the same text in another session, or from another harness, as a new decision', async () => {
    tracker.seedTask(publishedPlan());
    await run('claude', 'prompt', { stdin: claudePrompt(APPROVE) });

    const other = await run('claude', 'prompt', { stdin: claudePrompt(APPROVE, { session_id: 's2' }) });

    expect(contextLines(other.stdout)).toEqual(["sdlc: recorded the owner's approve for #5 (planning) from this prompt."]);
    expect((await stateOf()).stages.planning?.approval?.ref).toBe(
      promptRef('claude', 's2', 'p1', 'approve-planning', APPROVE),
    );
  });

  describe('the same text for a later stage', () => {
    /** Publishes `phase` on #5 as an agent would after the stage before it was approved. */
    const publish = async (phase: Phase): Promise<void> => {
      const { state } = await tracker.getTask(5);
      await tracker.writeState(5, {
        ...state,
        phase,
        status: 'paused',
        waitingOn: 'owner',
        stages: { ...state.stages, [phase]: { revision: 1, publishedAt: '2026-05-30T02:00:00.000Z' } },
      });
    };

    it('is recorded for Claude when the prompt id is new, and refused when that prompt id comes again', async () => {
      tracker.seedTask(publishedStage('brainstorming'));
      await run('claude', 'prompt', { stdin: claudePrompt(APPROVE, { prompt_id: 'p1' }) });
      await publish('planning');

      const later = await run('claude', 'prompt', { stdin: claudePrompt(APPROVE, { prompt_id: 'p2' }) });

      expect(contextLines(later.stdout)).toEqual(["sdlc: recorded the owner's approve for #5 (planning) from this prompt."]);
      const { stages } = await stateOf();
      expect(stages.brainstorming?.approval?.ref).toBe(promptRef('claude', 's1', 'p1', 'approve-brainstorming', APPROVE));
      expect(stages.planning?.approval?.ref).toBe(promptRef('claude', 's1', 'p2', 'approve-planning', APPROVE));

      const writes = tracker.writes;
      const again = await run('claude', 'prompt', { stdin: claudePrompt(APPROVE, { prompt_id: 'p2' }) });

      expect(contextLines(again.stdout)).toEqual(['sdlc: this approval was already recorded for #5 (planning).']);
      expect(tracker.writes).toBe(writes);
    });

    it('is recorded for Codex by its turn id in the same way', async () => {
      tracker.seedTask(publishedStage('brainstorming'));
      const turn = (turn_id: string): string =>
        JSON.stringify({ session_id: 'thr', turn_id, cwd: repo.root, prompt: '/approve' });
      await run('codex', 'prompt', { stdin: turn('t1') });
      await publish('planning');

      const later = await run('codex', 'prompt', { stdin: turn('t2') });
      const again = await run('codex', 'prompt', { stdin: turn('t2') });

      expect(contextLines(later.stdout)).toEqual(["sdlc: recorded the owner's approve for #5 (planning) from this prompt."]);
      expect(contextLines(again.stdout)).toEqual(['sdlc: this approval was already recorded for #5 (planning).']);
    });

    it('is recorded for Gemini, which has no prompt id, once per stage', async () => {
      tracker.seedTask(publishedStage('brainstorming'));
      const stdin = JSON.stringify({ session_id: 'g1', cwd: repo.root, prompt: '/approve' });
      const first = await run('gemini', 'prompt', { stdin });
      await publish('planning');

      const later = await run('gemini', 'prompt', { stdin });
      const sameStage = await run('gemini', 'prompt', { stdin });

      expect(contextLines(first.stdout)).toEqual(["sdlc: recorded the owner's approve for #5 (brainstorming) from this prompt."]);
      expect(contextLines(later.stdout)).toEqual(["sdlc: recorded the owner's approve for #5 (planning) from this prompt."]);
      expect(contextLines(sameStage.stdout)).toEqual(['sdlc: this approval was already recorded for #5 (planning).']);
      const { stages } = await stateOf();
      expect(stages.brainstorming?.approval?.ref).toBe(promptRef('gemini', 'g1', undefined, 'approve-brainstorming', '/approve'));
      expect(stages.planning?.approval?.ref).toBe(promptRef('gemini', 'g1', undefined, 'approve-planning', '/approve'));
    });
  });

  describe('an owner decision that is no stage approval', () => {
    /** An analysis task whose result is published, waiting for the owner to accept it. */
    const analysisResult = (): TaskState => {
      const type = typeRegistry(enforce).get('analysis');
      if (!type) throw new Error('no analysis type');
      return {
        ...newTask({ issue: 5, type, summary: 'Look into it', now: '2026-05-30T00:00:00.000Z' }),
        phase: 'analysis',
        status: 'paused',
        waitingOn: 'owner',
        stages: { analysis: { revision: 1, publishedAt: '2026-05-30T01:00:00.000Z' } },
        resultPublishedAt: '2026-05-30T01:00:00.000Z',
      };
    };

    it('names no stage in the line, and is told "already recorded" without one', async () => {
      tracker.seedTask(analysisResult());

      const first = await run('claude', 'prompt', { stdin: claudePrompt('/accept') });
      const again = await run('claude', 'prompt', { stdin: claudePrompt('/accept') });

      expect(contextLines(first.stdout)).toEqual(["sdlc: recorded the owner's accept for #5 from this prompt."]);
      expect(contextLines(again.stdout)).toEqual(['sdlc: this approval was already recorded for #5.']);
      expect((await stateOf()).outcomeApproval?.ref).toBe(promptRef('claude', 's1', 'p1', 'accept', '/accept'));
    });
  });

  it('says there is no task for /approve on a branch without one, and records nothing', async () => {
    repo.git('checkout', '-q', 'main');
    const getTask = vi.spyOn(tracker, 'getTask');

    const result = await run('claude', 'prompt', { stdin: claudePrompt('/approve') });

    expect(contextLines(result.stdout)).toEqual(['sdlc: no task on this branch; the approval was not recorded.']);
    expect(getTask).not.toHaveBeenCalled();
    expect(tracker.writes).toBe(0);
  });

  it.each(['/merge', '/merge now', '/approve type tooling'])(
    'does not read %j as an approval: no context, nothing read or written',
    async prompt => {
      tracker.seedTask(publishedPlan());
      const getTask = vi.spyOn(tracker, 'getTask');

      const result = await run('claude', 'prompt', { stdin: claudePrompt(prompt) });

      expect(result.stdout).toBe('');
      expect(getTask).not.toHaveBeenCalled();
      expect(tracker.writes).toBe(0);
    },
  );

  it.each(['please /approve this', '> /approve', '/approved', 'looks good'])(
    'does not read %j as an approval: nothing written, only the reminder of the decision that waits',
    async prompt => {
      tracker.seedTask(publishedPlan());

      const result = await run('claude', 'prompt', { stdin: claudePrompt(prompt) });

      expect(contextLines(result.stdout)).toEqual([
        decisionReminder({ issue: 5, action: 'approve', phase: 'planning', revision: 1 }, 'p1'),
      ]);
      expect(tracker.writes).toBe(0);
      expect((await stateOf()).stages.planning?.approval).toBeUndefined();
    },
  );

  it('refuses /cancel without a reason and says why, writing nothing', async () => {
    tracker.seedTask(publishedPlan());

    const result = await run('claude', 'prompt', { stdin: claudePrompt('/cancel') });

    expect(contextLines(result.stdout)).toEqual([
      'sdlc: approval not recorded: /cancel needs a reason on the same line, as in "/cancel no longer needed".',
    ]);
    expect(tracker.writes).toBe(0);
    expect((await stateOf()).status).toBe('paused');
  });

  it('cancels the task for /cancel with a reason, as a prompt approval, and posts the cancel report', async () => {
    tracker.seedTask(publishedPlan());

    const result = await run('claude', 'prompt', { stdin: claudePrompt('/cancel no longer needed') });

    expect(contextLines(result.stdout)).toEqual(["sdlc: recorded the owner's cancel for #5 from this prompt."]);
    const state = await stateOf();
    expect(state).toMatchObject({ status: 'done', outcome: 'cancelled', cancelReason: 'no longer needed' });
    expect(state.outcomeApproval).toMatchObject({ source: 'prompt', by: 'shop-owner' });
    expect(tracker.comments.some(comment => comment.body.includes('**Reason:** no longer needed'))).toBe(true);
  });

  it('says why when the approval does not fit the task, and writes nothing', async () => {
    tracker.seedTask(feature(5, false));

    const result = await run('claude', 'prompt', { stdin: claudePrompt('/approve') });

    expect(contextLines(result.stdout)).toEqual([
      'sdlc: approval not recorded: stage "planning" has not been published, nothing to approve',
    ]);
    expect(tracker.writes).toBe(0);
  });

  it('keeps an error message that spans lines on one line', async () => {
    tracker.seedTask(publishedPlan());
    vi.spyOn(tracker, 'getTask').mockRejectedValue(new Error('first line\nsdlc: second line'));

    const result = await run('claude', 'prompt', { stdin: claudePrompt('/approve') });

    expect(contextLines(result.stdout)).toEqual([
      'sdlc: approval not recorded: getTask failed for #5: first line sdlc: second line',
    ]);
  });

  describe('who approves', () => {
    const two: Config = { ...enforce, owners: ['owner-a', 'owner-b'], agents: ['agent-bot'] };

    it('refuses, with several owners, a login that is not one of them, and writes nothing', async () => {
      tracker.login = 'agent-bot';
      tracker.seedTask(publishedPlan());

      const result = await run('claude', 'prompt', { stdin: claudePrompt('/approve'), cfg: two });

      expect(contextLines(result.stdout)).toEqual([
        'sdlc: prompt approval not recorded: agent-bot is not an owner and several owners are configured; approve by comment',
      ]);
      expect(tracker.writes).toBe(0);
    });

    it('records, with several owners, for the owner whose login the tool runs as', async () => {
      tracker.login = 'owner-b';
      tracker.seedTask(publishedPlan());

      await run('claude', 'prompt', { stdin: claudePrompt('/approve'), cfg: two });

      expect((await stateOf()).stages.planning?.approval).toMatchObject({ source: 'prompt', by: 'owner-b' });
    });

    it('records for the one owner whatever login the tool runs as, without asking GitHub who that is', async () => {
      tracker.login = 'agent-bot';
      tracker.seedTask(publishedPlan());
      const login = vi.spyOn(tracker, 'authenticatedLogin');

      await run('claude', 'prompt', { stdin: claudePrompt('/approve') });

      expect((await stateOf()).stages.planning?.approval).toMatchObject({ by: 'shop-owner' });
      expect(login).not.toHaveBeenCalled();
    });
  });

  describe('only a human prompt approves', () => {
    it('ignores /approve in a prompt from a subagent (Claude and Codex): nothing recorded, no context', async () => {
      tracker.seedTask(publishedPlan());
      const getTask = vi.spyOn(tracker, 'getTask');

      const claude = await run('claude', 'prompt', { stdin: claudePrompt('/approve', { agent_id: 'a1' }) });
      const codex = await run('codex', 'prompt', {
        stdin: JSON.stringify({ session_id: 's', turn_id: 't', cwd: repo.root, prompt: '/approve', agent_id: 'a1' }),
      });

      expect(claude.stdout).toBe('');
      expect(codex.stdout).toBe('');
      expect(getTask).not.toHaveBeenCalled();
      expect(tracker.writes).toBe(0);
    });

    it.each([
      ['a Bash command', 'Bash', { command: '/approve' }],
      ['a Write of /approve', 'Write', { file_path: 'notes.txt', content: '/approve' }],
    ])('ignores /approve in the payload of a tool call (%s)', async (_name, tool, input) => {
      tracker.seedTask(publishedPlan());

      const result = await run('claude', 'pre-tool', {
        stdin: JSON.stringify({ session_id: 's1', cwd: repo.root, tool_name: tool, tool_input: input, prompt: '/approve' }),
      });

      expect(tracker.writes).toBe(0);
      expect((await stateOf()).stages.planning?.approval).toBeUndefined();
      expect(result.stderr).toEqual([]);
    });

    it('ignores /approve in a session-start payload', async () => {
      tracker.seedTask(publishedPlan());

      await run('claude', 'session-start', { stdin: sessionStart({ prompt: '/approve' }) });

      expect(tracker.writes).toBe(0);
    });

    it('applies a Gemini BeforeAgent prompt, answering in its event name', async () => {
      tracker.seedTask(publishedPlan());

      const result = await run('gemini', 'prompt', { stdin: JSON.stringify({ session_id: 'g1', cwd: repo.root, prompt: '/approve' }) });

      expect(JSON.parse(result.stdout)).toHaveProperty('hookSpecificOutput.hookEventName', 'BeforeAgent');
      expect((await stateOf()).stages.planning?.approval).toMatchObject({
        source: 'prompt',
        ref: promptRef('gemini', 'g1', undefined, 'approve-planning', '/approve'),
      });
    });

    /** The text of the rendered owner command `name` for `harness`, as the harness expands it with `args`. */
    const expandedCommand = (harness: 'claude' | 'gemini', name: string, args: string): string => {
      const changes = renderInstructions(base, harness, renderData(base));
      if (harness === 'claude') {
        const skill = changes.find(c => c.path === `.claude/skills/${name}/SKILL.md`);
        if (skill?.kind !== 'file') throw new Error(`no skill ${name}`);
        return parseFrontMatter(skill.content).body.replace('$ARGUMENTS', args);
      }
      const command = changes.find(c => c.path === `.gemini/commands/${name}.toml`);
      if (command?.kind !== 'file') throw new Error(`no command ${name}`);
      const prompt = /^prompt = """\n([\s\S]*?)"""$/m.exec(command.content)?.[1];
      // The prompt has no TOML escapes, so its text is the prompt Gemini reads; Gemini puts the arguments in raw.
      if (prompt === undefined || prompt.includes('\\')) throw new Error(`cannot read the prompt of ${name}`);
      return prompt.replace('{{args}}', args);
    };

    it.each([
      ['claude', { session_id: 's1', prompt_id: 'p9' }],
      ['gemini', { session_id: 'g1' }],
    ] as const)('%s: records the decision from the expanded command text, as from the typed line', async (harness, ids) => {
      tracker.seedTask(publishedPlan());
      tracker.seedTask(publishedPlan(11));

      const expanded = expandedCommand(harness, 'approve', '11 thanks');
      expect(expanded.split('\n')[0]).toBe('/approve 11 thanks');
      const result = await run(harness, 'prompt', { stdin: JSON.stringify({ ...ids, cwd: repo.root, prompt: expanded }) });

      expect(contextLines(result.stdout)).toEqual(["sdlc: recorded the owner's approve for #11 (planning) from this prompt."]);
      expect((await stateOf(11)).stages.planning?.approval).toMatchObject({ source: 'prompt' });
      expect((await stateOf()).stages.planning?.approval).toBeUndefined();
    });

    it.each(['claude', 'gemini'] as const)('%s: reads the expanded /cancel with its reason, and a bare one as a cancel without a reason', async harness => {
      tracker.seedTask(publishedPlan());

      const bare = await run(harness, 'prompt', {
        stdin: JSON.stringify({ session_id: 'x1', cwd: repo.root, prompt: expandedCommand(harness, 'cancel', '') }),
      });
      expect(contextLines(bare.stdout)).toEqual([
        'sdlc: approval not recorded: /cancel needs a reason on the same line, as in "/cancel no longer needed".',
      ]);
      expect(tracker.writes).toBe(0);

      const withReason = await run(harness, 'prompt', {
        stdin: JSON.stringify({ session_id: 'x2', cwd: repo.root, prompt: expandedCommand(harness, 'cancel', 'superseded') }),
      });
      expect(contextLines(withReason.stdout)).toEqual(["sdlc: recorded the owner's cancel for #5 from this prompt."]);
    });
  });

  describe('when GitHub cannot be reached', () => {
    const OFFLINE = 'sdlc: could not reach GitHub; approval not recorded, ask again or approve by comment';

    it('says so when the tracker outlives the deadline, and still records the prompt', async () => {
      tracker.seedTask(publishedPlan());
      vi.spyOn(tracker, 'getTask').mockReturnValue(new Promise(() => undefined));
      const exit = vi.fn();

      const result = await run('claude', 'prompt', { stdin: claudePrompt('/approve'), deadlineMs: 50, exit });

      expect(result.stderr).toEqual([]);
      expect(contextLines(result.stdout)).toEqual([OFFLINE]);
      expect(exit).toHaveBeenCalledWith(0);
      expect(jsonLines('prompts.jsonl')).toHaveLength(1);
    });

    it('says the outcome is unknown when the deadline passes during the write: never "not recorded"', async () => {
      tracker.seedTask(publishedPlan());
      vi.spyOn(tracker, 'writeState').mockReturnValue(new Promise(() => undefined));
      const exit = vi.fn();

      const result = await run('claude', 'prompt', { stdin: claudePrompt('/approve'), deadlineMs: 100, exit });

      const lines = contextLines(result.stdout);
      expect(lines).toEqual([
        'sdlc: the approval for #5 may or may not have been recorded (GitHub did not answer in time); check with `sdlc status` and do not ask the owner again until you have.',
      ]);
      expect(lines[0]).not.toContain('not recorded');
      expect(exit).toHaveBeenCalledWith(0);
    });

    it.each([
      ['syncFields', '/approve'],
      ['setIssueOpen', '/cancel no longer needed'],
    ] as const)(
      'says the approval was recorded, and to run reconcile, when %s fails after the state was saved',
      async (step, prompt) => {
        tracker.seedTask(publishedPlan());
        tracker.failNext(step);

        const result = await run('claude', 'prompt', { stdin: claudePrompt(prompt) });

        const lines = contextLines(result.stdout);
        expect(lines).toEqual([
          `sdlc: the approval for #5 was recorded, but the step after it (${step}) failed; run \`sdlc reconcile\` to finish syncing and do not ask the owner again.`,
        ]);
        expect(lines[0]).not.toContain('not recorded');
        // The line is true: the state comment holds the decision.
        expect((await stateOf()).status).not.toBe('paused');
      },
    );

    it('says the approval was recorded when the deadline passes during the step after the state was saved', async () => {
      tracker.seedTask(publishedPlan());
      vi.spyOn(tracker, 'syncFields').mockReturnValue(new Promise(() => undefined));
      const exit = vi.fn();

      const result = await run('claude', 'prompt', { stdin: claudePrompt('/approve'), deadlineMs: 100, exit });

      expect(contextLines(result.stdout)[0]).toMatch(/^sdlc: the approval for #5 was recorded, but the step after it \(syncFields\) failed;/);
      expect((await stateOf()).stages.planning?.approval).toMatchObject({ source: 'prompt' });
      expect(exit).toHaveBeenCalledWith(0);
    });

    it('says the outcome is unknown when the state write fails with an error that does not say it was refused', async () => {
      tracker.seedTask(publishedPlan());
      vi.spyOn(tracker, 'writeState').mockRejectedValue(new GhError(['api', 'comments'], 'HTTP 502', 'gh failed'));

      const result = await run('claude', 'prompt', { stdin: claudePrompt('/approve') });

      const lines = contextLines(result.stdout);
      expect(lines).toEqual([APPROVAL_OUTCOME_UNKNOWN(5)]);
      expect(lines[0]).not.toContain('not recorded');
    });

    it('keeps "not recorded" when the cancel report cannot be posted, which comes before the state write', async () => {
      tracker.seedTask(publishedPlan());
      tracker.failNext('postComment');

      const result = await run('claude', 'prompt', { stdin: claudePrompt('/cancel no longer needed') });

      expect(contextLines(result.stdout)[0]).toMatch(/^sdlc: approval not recorded: postComment failed for #5: /);
      expect((await stateOf()).status).toBe('paused');
    });

    it('uses PROMPT_DEADLINE_MS for the prompt event: a task read that takes 8 s still records the approval', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        tracker.seedTask(publishedPlan());
        const getTask = tracker.getTask.bind(tracker);
        const slowRead = vi.spyOn(tracker, 'getTask').mockImplementationOnce(
          issue => new Promise(resolve => setTimeout(() => resolve(getTask(issue)), 8_000)),
        );
        const exit = vi.fn();

        // Neither the 8 s read nor the deadline of the hook starts before the hook asks for the task.
        const pending = run('claude', 'prompt', { stdin: claudePrompt('/approve'), exit });
        await vi.waitFor(() => expect(slowRead).toHaveBeenCalled());
        await vi.advanceTimersByTimeAsync(8_000);
        const result = await pending;

        expect(contextLines(result.stdout)).toEqual(["sdlc: recorded the owner's approve for #5 (planning) from this prompt."]);
        expect((await stateOf()).stages.planning?.approval).toMatchObject({ source: 'prompt' });
        expect(exit).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it('names the failure of any other tracker error', async () => {
      tracker.seedTask(publishedPlan());
      vi.spyOn(tracker, 'getTask').mockRejectedValue(new GhError(['issue', 'view', '5'], 'HTTP 502', 'gh failed'));

      const result = await run('claude', 'prompt', { stdin: claudePrompt('/approve') });

      expect(result.stderr).toEqual([]);
      expect(contextLines(result.stdout)).toEqual(['sdlc: approval not recorded: getTask failed for #5: gh failed']);
    });

    it('names a state that changed under the write, and records nothing', async () => {
      tracker.seedTask(publishedPlan());
      tracker.concurrentWriteBeforeNextWriteState(5);

      const result = await run('claude', 'prompt', { stdin: claudePrompt('/approve') });

      expect(contextLines(result.stdout)[0]).toMatch(/^sdlc: approval not recorded: writeState failed for #5: /);
      expect((await stateOf()).stages.planning?.approval).toBeUndefined();
    });
  });
});

/** A task of `typeId` after `[event, seconds]` steps, each applied by the real state machine. */
function taskAfter(issue: number, typeId: string, ...steps: Array<[TaskEvent, number]>): TaskState {
  const type = typeRegistry(enforce).get(typeId);
  if (!type) throw new Error(`no task type ${typeId}`);
  const at = (seconds: number): string => new Date(Date.UTC(2026, 4, 30, 0, 0, seconds)).toISOString();
  const start = newTask({ issue, type, summary: 'Do the thing', now: at(0) });
  return steps.reduce((state, [event, seconds]) => applyEvent(state, event, type, at(seconds)), start);
}

/** #`issue` is an analysis whose result is published and waits for the owner's /accept. */
const publishedResult = (issue: number): TaskState =>
  taskAfter(
    issue,
    'analysis',
    [{ kind: 'phase_started', phase: 'analysis' }, 1],
    [{ kind: 'stage_published', phase: 'analysis', needsApproval: false }, 2],
  );

/** #`issue` is a production-data task whose final PR merged: it waits for the owner's /ran. */
const mergedScript = (issue: number): TaskState =>
  taskAfter(
    issue,
    'production-data',
    [{ kind: 'evidence_added', evidenceKind: 'backup', ref: 'b' }, 1],
    [{ kind: 'evidence_added', evidenceKind: 'dry_run', ref: 'd' }, 2],
    [{ kind: 'review_handoff', pr: 3, scope: 'final', targets: [] }, 3],
    [{ kind: 'pr_merged', pr: 3, scope: 'final', mergeSha: 'abc' }, 4],
  );

/** #`issue` is in review: it waits on the owner, but for a merge, not for a decision. */
const inReview = (issue: number): TaskState =>
  taskAfter(issue, 'tooling', [{ kind: 'review_handoff', pr: 3, scope: 'final', targets: [] }, 1]);

const PLANNING_11: WaitingDecision = { issue: 11, action: 'approve', phase: 'planning', revision: 1 };
const BRAINSTORMING_8: WaitingDecision = { issue: 8, action: 'approve', phase: 'brainstorming', revision: 1 };
const NO_TASK_FOR_APPROVAL = 'sdlc: no task on this branch; the approval was not recorded.';

describe('runHook prompt: the waiting task off a task branch', () => {
  const stateOf = async (issue: number): Promise<TaskState> => (await tracker.getTask(issue)).state;
  const APPROVE = '/approve\nlooks good';

  it('records /approve for the one task waiting for the owner when the session is on no task branch', async () => {
    tracker.seedTask(publishedPlan(11));

    const result = await run('claude', 'prompt', { stdin: claudePrompt(APPROVE) });

    expect(result.stderr).toEqual([]);
    expect(contextLines(result.stdout)).toEqual(["sdlc: recorded the owner's approve for #11 (planning) from this prompt."]);
    expect((await stateOf(11)).stages.planning?.approval).toEqual({
      source: 'prompt',
      ref: promptRef('claude', 's1', 'p1', 'approve-planning', APPROVE),
      by: 'shop-owner',
      at: NOW,
    });
  });

  it('finds that task among tasks that wait for something else: a task in review, or one only waiting on the owner', async () => {
    tracker.seedTask(inReview(3));
    tracker.seedTask({ ...feature(4, true), waitingOn: 'owner' });
    tracker.seedTask(publishedPlan(11));

    const result = await run('claude', 'prompt', { stdin: claudePrompt(APPROVE) });

    expect(contextLines(result.stdout)).toEqual(["sdlc: recorded the owner's approve for #11 (planning) from this prompt."]);
    expect((await stateOf(3)).status).toBe('in_review');
  });

  it('records nothing and names the tasks when several wait, and the command names none', async () => {
    tracker.seedTask(publishedStage('brainstorming', 8));
    tracker.seedTask(publishedPlan(11));

    const result = await run('claude', 'prompt', { stdin: claudePrompt(APPROVE) });

    expect(contextLines(result.stdout)).toEqual([severalWaiting([BRAINSTORMING_8, PLANNING_11])]);
    expect(contextLines(result.stdout)).toEqual([
      'sdlc: several tasks wait for the owner (#8 approve brainstorming, #11 approve planning); ask which one, e.g. "/approve 11" or "schvaľujem #11".',
    ]);
    expect(tracker.writes).toBe(0);
    expect((await stateOf(8)).stages.brainstorming?.approval).toBeUndefined();
    expect((await stateOf(11)).stages.planning?.approval).toBeUndefined();
  });

  it('keeps the old line when no task waits', async () => {
    tracker.seedTask(inReview(3));
    tracker.seedTask({ ...feature(4, true), waitingOn: 'owner' });

    const result = await run('claude', 'prompt', { stdin: claudePrompt(APPROVE) });

    expect(contextLines(result.stdout)).toEqual([NO_TASK_FOR_APPROVAL]);
    expect(tracker.writes).toBe(0);
  });

  it('records the task the command names, though several wait', async () => {
    tracker.seedTask(publishedStage('brainstorming', 8));
    tracker.seedTask(publishedPlan(11));
    const scan = vi.spyOn(tracker, 'scanTasks');

    const result = await run('claude', 'prompt', { stdin: claudePrompt('/approve 11\nlooks good') });

    expect(contextLines(result.stdout)).toEqual(["sdlc: recorded the owner's approve for #11 (planning) from this prompt."]);
    expect((await stateOf(11)).stages.planning?.approval).toMatchObject({ source: 'prompt' });
    expect((await stateOf(8)).stages.brainstorming?.approval).toBeUndefined();
    expect(scan).not.toHaveBeenCalled();
  });

  it('records the task the command names, not the task of the branch', async () => {
    taskBranch('task/5-x');
    tracker.seedTask(publishedPlan(5));
    tracker.seedTask(publishedPlan(11));

    const result = await run('claude', 'prompt', { stdin: claudePrompt('/approve #11') });

    expect(contextLines(result.stdout)).toEqual(["sdlc: recorded the owner's approve for #11 (planning) from this prompt."]);
    expect((await stateOf(11)).stages.planning?.approval).toMatchObject({ source: 'prompt' });
    expect((await stateOf(5)).stages.planning?.approval).toBeUndefined();
  });

  it('records the task the command names, with words after the number, not the task of the branch', async () => {
    taskBranch('task/12-x');
    tracker.seedTask(publishedPlan(12));
    tracker.seedTask(publishedPlan(11));

    const result = await run('claude', 'prompt', { stdin: claudePrompt('/approve 11 thanks') });

    expect(contextLines(result.stdout)).toEqual(["sdlc: recorded the owner's approve for #11 (planning) from this prompt."]);
    expect((await stateOf(11)).stages.planning?.approval).toMatchObject({ source: 'prompt' });
    expect((await stateOf(12)).stages.planning?.approval).toBeUndefined();
  });

  it('records the task the command names when punctuation is stuck to the number, not the task of the branch', async () => {
    taskBranch('task/12-x');
    tracker.seedTask(publishedPlan(12));
    tracker.seedTask(publishedPlan(11));

    const result = await run('claude', 'prompt', { stdin: claudePrompt('/approve 11.') });

    expect(contextLines(result.stdout)).toEqual(["sdlc: recorded the owner's approve for #11 (planning) from this prompt."]);
    expect((await stateOf(11)).stages.planning?.approval).toMatchObject({ source: 'prompt' });
    expect((await stateOf(12)).stages.planning?.approval).toBeUndefined();
  });

  it.each(['/approve 11a', '/approve #0', '/approve 0', '/accept #x', '/ran 11.5'])(
    'records nothing for %s, whose task number cannot be read, and never falls back to the task of the branch',
    async prompt => {
      taskBranch('task/12-x');
      tracker.seedTask(publishedPlan(12));
      const read = vi.spyOn(tracker, 'getTask');

      const result = await run('claude', 'prompt', { stdin: claudePrompt(prompt) });

      const action = prompt.slice(1, prompt.indexOf(' '));
      expect(contextLines(result.stdout)).toEqual([
        `sdlc: could not read the task number; write it as /${action} 11.`,
      ]);
      expect(read).not.toHaveBeenCalled();
      expect(tracker.writes).toBe(0);
      expect((await stateOf(12)).stages.planning?.approval).toBeUndefined();
    },
  );

  it('names the issue when the command names one that has no task, and writes nothing', async () => {
    tracker.seedTask(publishedPlan(11));
    const failed = vi.spyOn(tracker, 'getTask').mockRejectedValueOnce(new NoStateCommentError(99));

    const result = await run('claude', 'prompt', { stdin: claudePrompt('/approve 99') });

    expect(failed).toHaveBeenCalledWith(99);
    expect(contextLines(result.stdout)).toEqual(['sdlc: #99 is not a tracked task; the approval was not recorded.']);
    expect(tracker.writes).toBe(0);
  });

  it('uses the task of the branch without a scan, whatever else waits', async () => {
    taskBranch('task/5-x');
    tracker.seedTask(publishedPlan(5));
    tracker.seedTask(publishedPlan(11));
    const scan = vi.spyOn(tracker, 'scanTasks');

    const result = await run('claude', 'prompt', { stdin: claudePrompt(APPROVE) });

    expect(contextLines(result.stdout)).toEqual(["sdlc: recorded the owner's approve for #5 (planning) from this prompt."]);
    expect((await stateOf(11)).stages.planning?.approval).toBeUndefined();
    expect(scan).not.toHaveBeenCalled();
  });

  it('reads the board once, with the lookback of today, within the prompt deadline', async () => {
    tracker.seedTask(publishedPlan(11));
    const scan = vi.spyOn(tracker, 'scanTasks');

    await run('claude', 'prompt', { stdin: claudePrompt(APPROVE) });

    expect(scan).toHaveBeenCalledTimes(1);
    expect(scan).toHaveBeenCalledWith({ closedSince: '2026-06-01', skipBacklog: true });
  });

  it('never picks a task for /cancel, which answers no waiting request', async () => {
    tracker.seedTask(publishedPlan(11));
    const scan = vi.spyOn(tracker, 'scanTasks');

    const result = await run('claude', 'prompt', { stdin: claudePrompt('/cancel no longer needed') });

    expect(contextLines(result.stdout)).toEqual([NO_TASK_FOR_APPROVAL]);
    expect(scan).not.toHaveBeenCalled();
    expect(tracker.writes).toBe(0);
  });

  const BOARD_TOO_SLOW = 'sdlc: could not determine the task in time (the board did not answer); the approval was not recorded. Name the task, as in /approve 11.';

  it('says the task could not be determined when the scan outlives the deadline, and records nothing', async () => {
    tracker.seedTask(publishedPlan(11));
    vi.spyOn(tracker, 'scanTasks').mockReturnValue(new Promise(() => undefined));
    const exit = vi.fn();

    const result = await run('claude', 'prompt', { stdin: claudePrompt(APPROVE), deadlineMs: 50, exit });

    expect(contextLines(result.stdout)).toEqual([BOARD_TOO_SLOW]);
    expect(exit).toHaveBeenCalledWith(0);
    expect(tracker.writes).toBe(0);
  });

  describe('the board read has its own 6 s deadline (fake timers)', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    /**
     * A read that never answers, and a promise of its first call. `vi.waitFor` would advance the fake clock while it
     * polls, so the tests wait for the call itself before they move the clock.
     */
    const hangingRead = (): { read: () => Promise<never>; called: Promise<void> } => {
      let calledBack!: () => void;
      const called = new Promise<void>(resolve => (calledBack = resolve));
      return {
        read: () => {
          calledBack();
          return new Promise<never>(() => undefined);
        },
        called,
      };
    };

    it('gives up on a scan after SLOW_EVENT_DEADLINE_MS, well within the prompt deadline, and records nothing', async () => {
      tracker.seedTask(publishedPlan(11));
      const hanging = hangingRead();
      vi.spyOn(tracker, 'scanTasks').mockImplementation(hanging.read);
      const exit = vi.fn();
      let answered = false;

      const pending = run('claude', 'prompt', { stdin: claudePrompt(APPROVE), exit }).finally(() => (answered = true));
      await hanging.called;
      await vi.advanceTimersByTimeAsync(SLOW_EVENT_DEADLINE_MS - 1);
      expect(answered).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const result = await pending;

      expect(SLOW_EVENT_DEADLINE_MS).toBeLessThan(PROMPT_DEADLINE_MS);
      expect(contextLines(result.stdout)).toEqual([BOARD_TOO_SLOW]);
      expect(exit).toHaveBeenCalledWith(0);
      expect(tracker.writes).toBe(0);
    });

    it('cuts the scan at what is left of the event deadline when that is shorter', async () => {
      tracker.seedTask(publishedPlan(11));
      const hanging = hangingRead();
      vi.spyOn(tracker, 'scanTasks').mockImplementation(hanging.read);
      let answered = false;

      const pending = run('claude', 'prompt', { stdin: claudePrompt(APPROVE), deadlineMs: 2_000, exit: vi.fn() }).finally(
        () => (answered = true),
      );
      await hanging.called;
      await vi.advanceTimersByTimeAsync(1_999);
      expect(answered).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const result = await pending;

      expect(answered).toBe(true);
      expect(contextLines(result.stdout)).toEqual([BOARD_TOO_SLOW]);
      expect(tracker.writes).toBe(0);
    });

    it('keeps the prompt deadline for the approval: a 5 s scan, then an 8 s task read, still records it', async () => {
      tracker.seedTask(publishedPlan(11));
      const scanTasks = tracker.scanTasks.bind(tracker);
      const getTask = tracker.getTask.bind(tracker);
      const scan = vi
        .spyOn(tracker, 'scanTasks')
        .mockImplementationOnce(options => new Promise(resolve => setTimeout(() => resolve(scanTasks(options)), 5_000)));
      const read = vi
        .spyOn(tracker, 'getTask')
        .mockImplementationOnce(issue => new Promise(resolve => setTimeout(() => resolve(getTask(issue)), 8_000)));
      const exit = vi.fn();

      const pending = run('claude', 'prompt', { stdin: claudePrompt(APPROVE), exit });
      await vi.waitFor(() => expect(scan).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(5_000);
      await vi.waitFor(() => expect(read).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(8_000);
      const result = await pending;

      expect(contextLines(result.stdout)).toEqual(["sdlc: recorded the owner's approve for #11 (planning) from this prompt."]);
      expect((await stateOf(11)).stages.planning?.approval).toMatchObject({ source: 'prompt' });
      expect(exit).not.toHaveBeenCalled();
    });

    it('gives no reminder when the board does not answer in 6 s, off a task branch', async () => {
      tracker.seedTask(publishedPlan(11));
      const hanging = hangingRead();
      vi.spyOn(tracker, 'scanTasks').mockImplementation(hanging.read);
      const exit = vi.fn();
      let answered = false;

      const pending = run('claude', 'prompt', { stdin: claudePrompt('ok, go ahead'), exit }).finally(() => (answered = true));
      await hanging.called;
      await vi.advanceTimersByTimeAsync(SLOW_EVENT_DEADLINE_MS - 1);
      expect(answered).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const result = await pending;

      expect(result.stdout).toBe('');
      expect(exit).toHaveBeenCalledWith(0);
    });

    it('gives no reminder when the task of the branch is not read in 6 s', async () => {
      taskBranch('task/5-x');
      tracker.seedTask(publishedPlan(5));
      const hanging = hangingRead();
      vi.spyOn(tracker, 'getTask').mockImplementation(hanging.read);
      let answered = false;

      const pending = run('claude', 'prompt', { stdin: claudePrompt('ok, go ahead'), exit: vi.fn() }).finally(
        () => (answered = true),
      );
      await hanging.called;
      await vi.advanceTimersByTimeAsync(SLOW_EVENT_DEADLINE_MS - 1);
      expect(answered).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const result = await pending;

      expect(result.stdout).toBe('');
    });
  });

  it('names the failure of a scan that fails, and records nothing', async () => {
    tracker.seedTask(publishedPlan(11));
    vi.spyOn(tracker, 'scanTasks').mockRejectedValue(new GhError(['issue', 'list'], 'HTTP 502', 'gh failed'));

    const result = await run('claude', 'prompt', { stdin: claudePrompt(APPROVE) });

    expect(result.stderr).toEqual([]);
    expect(contextLines(result.stdout)).toEqual(['sdlc: approval not recorded: gh failed']);
    expect(tracker.writes).toBe(0);
  });
});

describe('runHook prompt: a session whose worktree was removed', () => {
  const APPROVED_44 = "sdlc: recorded the owner's approve for #44 (planning) from this prompt.";

  /** The session started in `gone` (cwd and project directory), and the worktree has been finished since. */
  const approveFrom = (gone: string): Promise<Run> =>
    run('claude', 'prompt', { stdin: claudePrompt('/approve 44', {}, gone), env: { CLAUDE_PROJECT_DIR: gone } });

  it('a prompt from a session whose worktree was removed resolves the main checkout', async () => {
    tracker.seedTask(publishedPlan(44));
    const gone = join(repo.root, '.worktrees', '42-gone');
    expect(existsSync(gone)).toBe(false);

    const result = await approveFrom(gone);

    // Not "not inside a git repository": git ran in the nearest directory that exists, in the main checkout.
    expect(result.stderr).toEqual([]);
    expect(contextLines(result.stdout)).toEqual([APPROVED_44]);
    expect((await tracker.getTask(44)).state.stages.planning?.approval).toMatchObject({ source: 'prompt', by: 'shop-owner' });
    expect(jsonLines('prompts.jsonl')).toHaveLength(1);
    expect(existsSync(gone)).toBe(false);
  });

  it('does the same for a worktree that git has really removed, and leaves nothing in its place', async () => {
    tracker.seedTask(publishedPlan(44));
    repo.git('worktree', 'add', '-q', '-b', 'task/42-gone', '.worktrees/42-gone');
    repo.git('worktree', 'remove', '.worktrees/42-gone');
    const gone = join(repo.root, '.worktrees', '42-gone');
    expect(existsSync(gone)).toBe(false);

    const result = await approveFrom(gone);

    expect(result.stderr).toEqual([]);
    expect(contextLines(result.stdout)).toEqual([APPROVED_44]);
    expect(jsonLines('prompts.jsonl')).toHaveLength(1);
    expect(existsSync(gone)).toBe(false);
  });
});

describe('runHook prompt: the reminder of an owner decision', () => {
  const REMINDER_PLANNING_11 =
    "sdlc: #11 waits for the owner's approve of planning (revision 1), prompt key p1. " +
    'Record it only if this prompt gives it without conditions and you are 100 % sure: ' +
    "run `sdlc approve 11 approve --from-prompt p1` with the owner's prompt text on stdin. " +
    'Otherwise record nothing; if the intent is unclear, ask the owner to write "schvaľujem" (or the same word in their language).';

  it('tells the agent which decision waits when the session is on no task branch, and records nothing', async () => {
    tracker.seedTask(publishedPlan(11));
    const before = (await tracker.getTask(11)).state;

    const result = await run('claude', 'prompt', { stdin: claudePrompt('schvaľujem') });

    expect(result.stderr).toEqual([]);
    expect(contextLines(result.stdout)).toEqual([decisionReminder(PLANNING_11, 'p1')]);
    expect(contextLines(result.stdout)).toEqual([REMINDER_PLANNING_11]);
    expect(tracker.writes).toBe(0);
    expect((await tracker.getTask(11)).state).toEqual(before);
    // The key names a record the CLI can find: this prompt's own.
    expect(jsonLines('prompts.jsonl')).toMatchObject([{ promptId: 'p1' }]);
  });

  it('reads the board once, with the lookback of today', async () => {
    tracker.seedTask(publishedPlan(11));
    const scan = vi.spyOn(tracker, 'scanTasks');

    await run('claude', 'prompt', { stdin: claudePrompt('ok') });

    expect(scan).toHaveBeenCalledTimes(1);
    expect(scan).toHaveBeenCalledWith({ closedSince: '2026-06-01', skipBacklog: true });
  });

  it('leaves the backlog out of the board read: the tracker is asked to skip it, and the reminder names the paused task', async () => {
    tracker.seedTask(publishedPlan(11));
    tracker.seedTask(
      { ...feature(12, false, 'intake'), status: 'backlog', waitingOn: 'none' },
      { labels: ['sdlc:task', 'type:feature', 'sdlc:backlog'] },
    );
    const scan = vi.spyOn(tracker, 'scanTasks');

    const result = await run('claude', 'prompt', { stdin: claudePrompt('ok') });

    expect(result.stderr).toEqual([]);
    expect(contextLines(result.stdout)).toEqual([decisionReminder(PLANNING_11, 'p1')]);
    expect(scan).toHaveBeenCalledTimes(1);
    expect(scan).toHaveBeenCalledWith({ closedSince: '2026-06-01', skipBacklog: true });
    // The tracker left the issue out before reading it: the hook never saw the task.
    const scanned = await (scan.mock.results[0]?.value as ReturnType<typeof tracker.scanTasks>);
    expect(scanned.tracked.map(task => task.issue)).toEqual([11]);
  });

  it('reminds of the task of the branch first, without a scan', async () => {
    taskBranch('task/5-x');
    tracker.seedTask(publishedPlan(5));
    tracker.seedTask(publishedPlan(11));
    const scan = vi.spyOn(tracker, 'scanTasks');

    const result = await run('claude', 'prompt', { stdin: claudePrompt('ok') });

    expect(contextLines(result.stdout)).toEqual([decisionReminder({ ...PLANNING_11, issue: 5 }, 'p1')]);
    expect(scan).not.toHaveBeenCalled();
  });

  it('stops at the task of the branch: when it waits for nothing there is no reminder, and the board is not read', async () => {
    taskBranch('task/5-x');
    tracker.seedTask(feature(5, true));
    tracker.seedTask(publishedPlan(11));
    const scan = vi.spyOn(tracker, 'scanTasks');
    const getTask = vi.spyOn(tracker, 'getTask');

    const result = await run('claude', 'prompt', { stdin: claudePrompt('ok') });

    expect(result.stdout).toBe('');
    expect(result.stderr).toEqual([]);
    expect(scan).not.toHaveBeenCalled();
    expect(getTask).toHaveBeenCalledTimes(1);
  });

  it('stops at the branch when its issue has no task either: no reminder, and the board is not read', async () => {
    taskBranch('task/5-x');
    tracker.seedTask(publishedPlan(11));
    vi.spyOn(tracker, 'getTask').mockRejectedValueOnce(new NoStateCommentError(5));
    const scan = vi.spyOn(tracker, 'scanTasks');

    const result = await run('claude', 'prompt', { stdin: claudePrompt('ok') });

    expect(result.stdout).toBe('');
    expect(result.stderr).toEqual([]);
    expect(scan).not.toHaveBeenCalled();
  });

  it.each([
    ['accept', publishedResult(7), { issue: 7, action: 'accept', phase: 'analysis' }],
    ['ran', mergedScript(9), { issue: 9, action: 'ran', phase: 'delivery' }],
  ] as const)('names the %s that waits, with its own command', async (_action, state, waiting) => {
    tracker.seedTask(state);

    const result = await run('claude', 'prompt', { stdin: claudePrompt('hotovo') });

    expect(state.phase).toBe(waiting.phase);
    expect(contextLines(result.stdout)).toEqual([decisionReminder(waiting, 'p1')]);
    expect(contextLines(result.stdout)[0]).toContain(`run \`sdlc approve ${waiting.issue} ${waiting.action} --from-prompt p1\``);
  });

  it('says nothing when nothing waits for the owner', async () => {
    tracker.seedTask(inReview(3));
    tracker.seedTask({ ...feature(4, true), waitingOn: 'owner' });

    const result = await run('claude', 'prompt', { stdin: claudePrompt('please continue') });

    expect(result.stdout).toBe('');
    expect(result.stderr).toEqual([]);
  });

  it('gives one line for each task when several wait, so the agent sees every issue and asks which one', async () => {
    tracker.seedTask(publishedStage('brainstorming', 8));
    tracker.seedTask(publishedPlan(11));
    const scan = vi.spyOn(tracker, 'scanTasks');

    const result = await run('claude', 'prompt', { stdin: claudePrompt('ok') });

    expect(contextLines(result.stdout)).toEqual([
      decisionReminder(BRAINSTORMING_8, 'p1'),
      decisionReminder(PLANNING_11, 'p1'),
    ]);
    expect(contextLines(result.stdout)[0]).toContain('#8 waits for the owner\'s approve of brainstorming');
    expect(contextLines(result.stdout)[1]).toContain('#11 waits for the owner\'s approve of planning');
    expect(scan).toHaveBeenCalledTimes(1);
    expect(tracker.writes).toBe(0);
  });

  it('adds nothing to a prompt from a subagent, and does not read the board for it', async () => {
    tracker.seedTask(publishedPlan(11));
    const scan = vi.spyOn(tracker, 'scanTasks');
    const getTask = vi.spyOn(tracker, 'getTask');

    const result = await run('claude', 'prompt', { stdin: claudePrompt('ok', { agent_id: 'a1' }) });

    expect(result.stdout).toBe('');
    expect(scan).not.toHaveBeenCalled();
    expect(getTask).not.toHaveBeenCalled();
  });

  it('gives Gemini, which has no prompt id, the time of the prompt record as the key', async () => {
    tracker.seedTask(publishedPlan(11));

    const result = await run('gemini', 'prompt', { stdin: JSON.stringify({ session_id: 'g1', cwd: repo.root, prompt: 'schvaľujem' }) });

    const { additionalContext } = (JSON.parse(result.stdout) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput;
    expect(additionalContext).toBe(decisionReminder(PLANNING_11, NOW));
    expect(additionalContext).toContain(`--from-prompt ${NOW}\``);
    expect(jsonLines('prompts.jsonl')).toMatchObject([{ harness: 'gemini', at: NOW }]);
  });

  it('adds no reminder to an owner command, whether or not it was an approval', async () => {
    tracker.seedTask(publishedPlan(11));

    const merge = await run('claude', 'prompt', { stdin: claudePrompt('/merge') });
    const typeChange = await run('claude', 'prompt', { stdin: claudePrompt('/approve type spike') });
    const bareCancel = await run('claude', 'prompt', { stdin: claudePrompt('/cancel') });

    expect(merge.stdout).toBe('');
    expect(typeChange.stdout).toBe('');
    expect(contextLines(bareCancel.stdout)).toEqual([
      'sdlc: approval not recorded: /cancel needs a reason on the same line, as in "/cancel no longer needed".',
    ]);
  });

  it('is left out, with no error line, when the board cannot be read', async () => {
    tracker.seedTask(publishedPlan(11));
    vi.spyOn(tracker, 'scanTasks').mockRejectedValue(new GhError(['issue', 'list'], 'HTTP 502', 'gh failed'));

    const result = await run('claude', 'prompt', { stdin: claudePrompt('ok') });

    expect(result.stdout).toBe('');
    expect(result.stderr).toEqual([]);
  });

  it('is left out, with no error line, when the board outlives the deadline', async () => {
    tracker.seedTask(publishedPlan(11));
    vi.spyOn(tracker, 'scanTasks').mockReturnValue(new Promise(() => undefined));
    const exit = vi.fn();

    const result = await run('claude', 'prompt', { stdin: claudePrompt('ok'), deadlineMs: 50, exit });

    expect(result.stdout).toBe('');
    expect(result.stderr).toEqual([]);
    expect(exit).toHaveBeenCalledWith(0);
    expect(jsonLines('prompts.jsonl')).toHaveLength(1);
  });

  it('is left out, with no error line, when the task of the branch cannot be read', async () => {
    taskBranch('task/5-x');
    tracker.seedTask(publishedPlan(5));
    vi.spyOn(tracker, 'getTask').mockRejectedValue(new GhError(['issue', 'view', '5'], 'HTTP 502', 'gh failed'));

    const result = await run('claude', 'prompt', { stdin: claudePrompt('ok') });

    expect(result.stdout).toBe('');
    expect(result.stderr).toEqual([]);
  });

  it('is left out when the prompt record was not written: the key would name nothing the CLI can find', async () => {
    tracker.seedTask(publishedPlan(11));
    repo.write('.sdlc/cache', 'a file where the directory should be');
    const scan = vi.spyOn(tracker, 'scanTasks');

    const result = await run('claude', 'prompt', { stdin: claudePrompt('ok') });

    expect(result.stdout).toBe('');
    expect(result.stderr).toEqual([]);
    expect(scan).not.toHaveBeenCalled();
  });

  it('is left out of a read-only run, which reads no board either', async () => {
    tracker.seedTask(publishedPlan(11));
    const scan = vi.spyOn(tracker, 'scanTasks');

    const result = await run('claude', 'prompt', { stdin: claudePrompt('ok'), readOnly: true });

    expect(result.stdout).toBe('');
    expect(scan).not.toHaveBeenCalled();
    expect(existsSync(cacheFile(''))).toBe(false);
  });

  it.each(['p 1', 'p1; rm', '$(x)', 'a'.repeat(129)])(
    'is left out when the prompt id %j is not safe to put in a command line',
    async promptId => {
      tracker.seedTask(publishedPlan(11));

      const result = await run('claude', 'prompt', { stdin: claudePrompt('ok', { prompt_id: promptId }) });

      expect(result.stdout).toBe('');
      expect(result.stderr).toEqual([]);
    },
  );
});

describe('registerHookCommand', () => {
  const program = (ctx: HookContext): Command => {
    const command = new Command().exitOverride();
    registerHookCommand(command, () => ctx);
    return command;
  };
  const contextFor = (stdin: string, out: string[], err: string[]): HookContext => ({
    cwd: repo.root,
    readStdin: async () => stdin,
    loadConfig: () => enforce,
    makeTracker: () => tracker,
    gitFor: dir => createGitRunner(dir),
    now: () => NOW,
    out: text => out.push(text),
    err: text => err.push(text),
  });

  it('runs the event and exits 0', async () => {
    const out: string[] = [];
    const err: string[] = [];
    process.exitCode = undefined;

    await program(contextFor(payload(repo.root, 'Bash', { command: 'gh pr merge 1 --admin' }), out, err)).parseAsync(
      ['hook', 'claude', 'pre-tool'],
      { from: 'user' },
    );

    expect(process.exitCode).toBe(0);
    expect(JSON.parse(out.join(''))).toHaveProperty('hookSpecificOutput.permissionDecision', 'deny');
    expect(err).toEqual([]);
    process.exitCode = undefined;
  });

  it('skips, exit 0, when the context cannot be built', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    process.exitCode = undefined;
    const command = new Command().exitOverride();
    registerHookCommand(command, () => {
      throw new Error('no environment');
    });

    await command.parseAsync(['hook', 'gemini', 'pre-tool'], { from: 'user' });

    expect(process.exitCode).toBe(0);
    expect(stderr).toHaveBeenCalledWith('sdlc: hook skipped: no environment\n');
    expect(stdout).toHaveBeenCalledWith('{}\n');
    process.exitCode = undefined;
  });

  it.each([
    [['hook', 'bogus', 'pre-tool'], 'unknown harness "bogus"', ''],
    [['hook', 'claude', 'bogus'], 'unknown event "bogus"', ''],
    [['hook', 'gemini', 'bogus'], 'unknown event "bogus"', '{}'],
    [['hook'], 'unknown harness ""', ''],
  ])('%j: prints the skip line, exits 0', async (argv, reason, stdout) => {
    const out: string[] = [];
    const err: string[] = [];
    process.exitCode = undefined;

    await program(contextFor('{}', out, err)).parseAsync(argv, { from: 'user' });

    expect(process.exitCode).toBe(0);
    expect(out.join('')).toBe(stdout);
    expect(err).toEqual([`sdlc: hook skipped: ${reason}`]);
    process.exitCode = undefined;
  });
});

describe('runHook with readOnly: the answer without any trace', () => {
  const cacheDir = (): string => join(repo.root, '.sdlc', 'cache');

  it('answers a violation like any hook, and writes no gap', async () => {
    taskBranch('task/5-x');
    const stdin = payload(repo.root, 'Bash', { command: 'gh pr merge 1 --admin' });

    const readOnly = await claudePreTool(stdin, { readOnly: true });

    expect(denyReason(readOnly.stdout)).toContain('sdlc (enforce):');
    expect(gapLines()).toEqual([]);

    // The same run without the flag logs the gaps (`admin-merge` and, under the default policy, `agent-merge`) and gives the same answer.
    const normal = await claudePreTool(stdin);
    expect(normal.stdout).toBe(readOnly.stdout);
    expect(gapLines()).toHaveLength(2);

    // And a read-only run after it adds no further line.
    await claudePreTool(stdin, { readOnly: true });
    expect(gapLines()).toHaveLength(2);
  });

  it('creates no cache directory at all, for a violation, a recorded prompt or a cached task', async () => {
    taskBranch('task/5-x');
    tracker.seedTask(feature(5, true));

    await claudePreTool(payload(repo.root, 'Bash', { command: 'gh pr merge 1 --admin' }), { readOnly: true });
    await run('claude', 'prompt', { stdin: claudePrompt('please continue'), readOnly: true });
    const edit = await claudePreTool(claudeWrite(join(repo.root, 'src', 'a.ts')), { readOnly: true });

    // The task was read from the tracker, and allowed: normally that would be cached.
    expect(edit.stdout).toBe('');
    expect(existsSync(cacheDir())).toBe(false);
  });

  it('records no approval from a /approve prompt: nothing is written to the task, and it says so', async () => {
    taskBranch('task/5-x');
    tracker.seedTask(publishedPlan());
    const writes = tracker.writes;
    const before = (await tracker.getTask(5)).state;

    const result = await run('claude', 'prompt', { stdin: claudePrompt('/approve\nlooks good'), readOnly: true });

    expect(contextLines(result.stdout)).toEqual(['sdlc: read-only run; the approval was not recorded.']);
    expect(tracker.writes).toBe(writes);
    expect((await tracker.getTask(5)).state).toEqual(before);
    expect(existsSync(cacheDir())).toBe(false);

    // The same prompt in a normal run still records it.
    await run('claude', 'prompt', { stdin: claudePrompt('/approve\nlooks good') });
    expect((await tracker.getTask(5)).state.stages.planning?.approval).toMatchObject({ source: 'prompt', by: 'shop-owner' });
  });

  it('does not start sdlc sync, even when something is queued', async () => {
    taskBranch('task/5-x');
    tracker.seedTask(feature(5, true));
    repo.write('.sdlc/cache/outbox.jsonl', `${JSON.stringify({ id: 'a', at: NOW, argv: ['approve', '5'] })}\n`);
    const spawnSync = vi.fn();

    const result = await run('claude', 'session-start', { stdin: sessionStart(), spawnSync, readOnly: true });

    expect(spawnSync).not.toHaveBeenCalled();
    expect(contextLines(result.stdout).at(-1)).toBe('Queued for sync: 1 write(s), 0 gap(s); run `sdlc sync`.');
  });
});
