import type { Config } from '../config/schema.js';
import type { HookHarness } from '../hooks/types.js';
import { GRAPHIFY_UPDATE, graphifyInstall, superpowersInstall, superpowersInstalled, superpowersListArgs } from './stack.js';

/**
 * What `installStack` needs from the machine, injected: whether a program is on the PATH, and a
 * program run with its arguments (never through a shell) in the repository root. A non-zero exit is
 * returned; a program that cannot run rejects. `repoRoot` is that repository: a Claude plugin
 * installed for one project counts as installed only there; without it only a user-scope plugin does.
 */
export interface StackRunner {
  repoRoot?: string;
  which(cmd: string): Promise<boolean>;
  exec(cmd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }>;
}

/**
 * The commands of the stack as display strings: what ran and exited 0 (`installed`), what the
 * harness already had, so that nothing ran (`already`; the install command it makes unnecessary),
 * and what the owner has to run (`manual`).
 */
export interface StackInstallResult {
  installed: string[];
  already: string[];
  manual: string[];
}

/** What the install steps share: the machine, and who is told before each command runs. */
interface Env {
  runner: StackRunner;
  onRun: (command: string) => void;
}

/** What a caller of `installStack` can add. */
export interface StackInstallOptions {
  /**
   * Called with a command line (what `succeeds` would run, as a display string) just before it runs,
   * for a progress line: installing can take minutes. Not called for the plugin lists that are read
   * first, nor for a command that is skipped. A throw is ignored.
   */
  onRun?: (command: string) => void;
}

/** The tools that install graphify, in the order they are tried. */
const GRAPHIFY_INSTALLERS: ReadonlyArray<{ program: string; args: string[] }> = [
  { program: 'uv', args: ['tool', 'install', 'graphifyy'] },
  { program: 'pipx', args: ['install', 'graphifyy'] },
];

/** `runner.which`, where a rejection means the program is not there. */
async function onPath(runner: StackRunner, cmd: string): Promise<boolean> {
  try {
    return await runner.which(cmd);
  } catch {
    return false;
  }
}

/** Runs one command line (words split on a space, as every command of the stack is written); true when it exits 0. A program that cannot run is a failure, not a throw. */
async function succeeds({ runner, onRun }: Env, line: string): Promise<boolean> {
  const [cmd, ...args] = line.split(' ');
  if (cmd === undefined) return false;
  try {
    onRun(line);
    return (await runner.exec(cmd, args)).code === 0;
  } catch {
    return false;
  }
}

/** Installs graphify with the first installer that is on the PATH and works; the command it ran, else `undefined`. */
async function installGraphifyTool(env: Env): Promise<string | undefined> {
  for (const { program, args } of GRAPHIFY_INSTALLERS) {
    if (!(await onPath(env.runner, program))) continue;
    const line = [program, ...args].join(' ');
    if (await succeeds(env, line)) return line;
  }
  return undefined;
}

/**
 * Whether `harness` already has Superpowers in use here, from its plugin list. A list that cannot
 * be had (it does not run, exits non-zero, or is not the list the harness prints) is not an answer:
 * false, so the install runs.
 */
async function hasSuperpowers(runner: StackRunner, harness: HookHarness): Promise<boolean> {
  try {
    const list = await runner.exec(harness, superpowersListArgs(harness));
    if (list.code !== 0) return false;
    return superpowersInstalled(harness, list.stdout, runner.repoRoot === undefined ? [] : [runner.repoRoot]);
  } catch {
    return false;
  }
}

async function installSuperpowers(cfg: Config, env: Env, result: StackInstallResult): Promise<void> {
  const harnesses = [...new Set(cfg.harnesses)].filter((harness): harness is HookHarness => harness !== 'agents-md');
  for (const harness of harnesses) {
    const command = superpowersInstall(harness);
    if (!(await onPath(env.runner, harness))) {
      result.manual.push(command);
    } else if (await hasSuperpowers(env.runner, harness)) {
      result.already.push(command);
    } else {
      (await succeeds(env, command) ? result.installed : result.manual).push(command);
    }
  }
}

async function installGraphify(cfg: Config, env: Env, result: StackInstallResult): Promise<void> {
  // The first command installs the tool, the rest register its skill for each harness.
  const [, ...skills] = graphifyInstall(cfg.harnesses);
  if (!(await onPath(env.runner, 'graphify'))) {
    const installer = await installGraphifyTool(env);
    if (installer === undefined) {
      // Without the tool, the skill and the graph cannot be done either: hand all of it over.
      result.manual.push(...graphifyInstall(cfg.harnesses), GRAPHIFY_UPDATE);
      return;
    }
    result.installed.push(installer);
  }
  for (const command of [...skills, GRAPHIFY_UPDATE]) {
    (await succeeds(env, command) ? result.installed : result.manual).push(command);
  }
}

/**
 * Installs the stack for the keys of `cfg.stack` that are on: Superpowers through each harness CLI
 * that is on the PATH (unless its plugin list says it is already there), then graphify (with `uv`, else `pipx`), its skill for each harness and the
 * first graph. Never throws and never stops at a failure: whatever could not be done is returned in
 * `manual`, for the owner to run.
 */
export async function installStack(
  cfg: Config,
  runner: StackRunner,
  options: StackInstallOptions = {},
): Promise<StackInstallResult> {
  const result: StackInstallResult = { installed: [], already: [], manual: [] };
  const env: Env = {
    runner,
    onRun: command => {
      try {
        options.onRun?.(command);
      } catch {
        // A progress line that cannot be printed is no reason to stop installing.
      }
    },
  };
  if (cfg.stack.superpowers) await installSuperpowers(cfg, env, result);
  if (cfg.stack.graphify) await installGraphify(cfg, env, result);
  return result;
}
