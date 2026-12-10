import { join, relative, sep } from 'node:path';
import { isPathUnder, WORKTREES_DIR } from '../git/worktrees.js';
import { realPathOf } from './resolve.js';
import { shellWords } from './shellWords.js';

/** A `VAR=value` word in front of a command. */
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
/** The runners that start `sdlc` as a package binary (`npx --no-install sdlc`, `npx -y agentic-sdlc-kit@0.5.1`). */
const PACKAGE_RUNNERS: ReadonlySet<string> = new Set(['npx', 'bunx']);
/** `sdlc` itself (by path too), or the kit as a package spec: `agentic-sdlc-kit[@version]`, `github:<owner>/agentic-sdlc-kit#<ref>`. */
const SDLC_WORD = /(?:^|[/\\])sdlc(?:\.exe)?$|^agentic-sdlc-kit(?:@[^/]*)?$|^github:.*agentic-sdlc-kit/;
/** The kit's own entry file, which `node` runs as `sdlc` (`node dist/cli.js`). */
const KIT_ENTRY = /(?:^|[/\\])dist[/\\]cli\.js$/;
/** The directory of a task worktree: `<issue>-<slug>`. */
const TASK_DIR = /^(\d+)-/;

/** The words `sdlc` gets, or `undefined` when this simple command does not run it (`echo sdlc ...` does not). */
function sdlcArguments(words: readonly string[]): readonly string[] | undefined {
  let i = 0;
  while (i < words.length && ENV_ASSIGNMENT.test(words[i] as string)) i += 1;
  const first = words[i];
  if (first === undefined) return undefined;

  if (first === 'node') {
    const script = words[i + 1];
    return script !== undefined && KIT_ENTRY.test(script) ? words.slice(i + 2) : undefined;
  }
  if (PACKAGE_RUNNERS.has(first)) {
    i += 1;
    while ((words[i] ?? '').startsWith('-')) i += 1;
  }
  const program = words[i];
  return program !== undefined && SDLC_WORD.test(program) ? words.slice(i + 1) : undefined;
}

/** The arguments of `finish` when `words` are `sdlc [options] worktree finish ...`; `undefined` for any other command. */
function finishArguments(words: readonly string[]): readonly string[] | undefined {
  const args = sdlcArguments(words);
  if (args === undefined) return undefined;
  let i = 0;
  while ((args[i] ?? '').startsWith('-')) i += args[i] === '--config' ? 2 : 1;
  return args[i] === 'worktree' && args[i + 1] === 'finish' ? args.slice(i + 2) : undefined;
}

/**
 * The note for a shell `command` that is about to run `sdlc worktree finish <n>` on the very
 * worktree the session was started in: `projectDir` (the harness's project directory) is
 * `<mainRoot>/.worktrees/<n>-<slug>` or lies below it. Finishing removes that directory, which the
 * session survives (its hooks find the main checkout, see `anchorCheckout`) but the app cannot
 * reopen later, so the agent should tell the owner. `undefined` for any other command, project
 * directory or issue number: `<n>` is matched as a whole number, so `finish 4` leaves `45-x`
 * alone, and a dry run, which removes nothing, says nothing. The note starts with `sdlc: ` itself.
 */
export function finishNote(command: string, projectDir: string | undefined, mainRoot: string): string | undefined {
  if (projectDir === undefined || projectDir === '') return undefined;

  const worktrees = realPathOf(join(mainRoot, WORKTREES_DIR));
  const here = realPathOf(projectDir);
  if (!isPathUnder(worktrees, here)) return undefined;
  const dir = relative(worktrees, here).split(sep)[0] as string;
  const issue = TASK_DIR.exec(dir)?.[1];
  if (issue === undefined) return undefined;

  for (const words of shellWords(command)) {
    const args = finishArguments(words);
    if (args === undefined || args.includes('--dry-run') || !args.includes(issue)) continue;
    return (
      `sdlc: this session was started in ${WORKTREES_DIR}/${dir}, which "sdlc worktree finish ${issue}" removes. ` +
      'The session keeps working from the main checkout, but the app cannot reopen it later: ' +
      'start the next task in a new session in its worktree.'
    );
  }
  return undefined;
}
