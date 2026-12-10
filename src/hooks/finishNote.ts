import { isAbsolute, join, relative, sep } from 'node:path';
import { parseIssueNumber } from '../commands/context.js';
import { isPathUnder, WORKTREES_DIR } from '../git/worktrees.js';
import { realPathOf } from './resolve.js';
import { sdlcCommand, shellWords } from './shell.js';
import type { HookHarness } from './types.js';

/** The directory of a task worktree: `<issue>-<slug>`. */
const TASK_DIR = /^(\d+)-/;

/** `word` as the issue number `sdlc` reads (`42`, `#42`, `042`); `undefined` for any other word. */
function issueOf(word: string): number | undefined {
  try {
    return parseIssueNumber(word);
  } catch {
    return undefined;
  }
}

/**
 * The issues that `command` runs `sdlc worktree finish` for, without `--dry-run`, which removes
 * nothing. Each simple command is read like the shell rules do (`sdlcCommand`), so `time sdlc ...`,
 * `npx --no-install sdlc ...` and `node dist/cli.js ...` count and `echo sdlc ...` does not.
 */
function finishedIssues(command: string): number[] {
  const issues: number[] = [];
  for (const words of shellWords(command)) {
    const args = sdlcCommand(words);
    if (args?.[0] !== 'worktree' || args[1] !== 'finish') continue;
    const rest = args.slice(2);
    if (rest.includes('--dry-run')) continue;
    for (const word of rest) {
      const issue = word.startsWith('-') ? undefined : issueOf(word);
      if (issue !== undefined) issues.push(issue);
    }
  }
  return issues;
}

/**
 * The note for a shell `command` that is about to run `sdlc worktree finish <n>` on the very
 * worktree the session was started in: `projectDir` (the harness's project directory) is
 * `<mainRoot>/.worktrees/<n>-<slug>` or lies below it. Finishing removes that directory. A Claude
 * Code session survives it (its hook command walks up from the removed directory, see
 * `anchorCheckout`) but the app cannot reopen it later; a session of another `harness` runs its hook
 * command from its working directory and loses its hooks. Either way the agent should tell the
 * owner. `undefined` for any other command, project directory or issue number: `<n>` is read as the
 * CLI reads it (`42`, `#42` and `042` are the same issue) and compared as a number, so `finish 4`
 * leaves `45-x` alone, and a dry run, which removes nothing, says nothing. Both directories must be
 * absolute paths. The note starts with `sdlc: ` itself. Never throws.
 */
export function finishNote(
  command: string,
  projectDir: string | undefined,
  mainRoot: string,
  harness: HookHarness,
): string | undefined {
  if (projectDir === undefined || !isAbsolute(projectDir) || !isAbsolute(mainRoot)) return undefined;

  // The command is the cheap part to read, the real paths are not.
  const finished = finishedIssues(command);
  if (finished.length === 0) return undefined;

  const worktrees = realPathOf(join(mainRoot, WORKTREES_DIR));
  const here = realPathOf(projectDir);
  if (!isPathUnder(worktrees, here)) return undefined;
  const dir = relative(worktrees, here).split(sep)[0] as string;
  const issue = Number(TASK_DIR.exec(dir)?.[1]);
  if (!finished.includes(issue)) return undefined;

  const started = `sdlc: this session was started in ${WORKTREES_DIR}/${dir}, which "sdlc worktree finish ${issue}" removes. `;
  const next = 'start the next task in a new session in its worktree.';
  return harness === 'claude'
    ? `${started}The session keeps working from the main checkout, but the app cannot reopen it later: ${next}`
    : `${started}After that, this harness's hooks stop working in this session: ${next}`;
}
