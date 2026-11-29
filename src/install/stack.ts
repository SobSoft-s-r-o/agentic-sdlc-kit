import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Config, Harness } from '../config/schema.js';
import type { HookHarness } from '../hooks/types.js';

/**
 * The commands and outputs of the stack the kit recommends next to itself: Superpowers (a plugin of
 * each harness) and graphify (one tool, registered as a skill per harness), and the `mcp list`
 * commands of the harness CLIs. The install commands are what `sdlc init` runs, through
 * `installStack`, once the owner has confirmed, and lists for the owner when it does not
 * (`renderAll` returns them as `stackCommands`); the list commands and their parsers are what
 * `sdlc doctor` checks the result with. The formats are the ones recorded in
 * `docs/notes/harness-hooks-2026-11.md`.
 */

/** The install command of Superpowers for one harness. */
export function superpowersInstall(harness: HookHarness): string {
  switch (harness) {
    case 'claude':
      return 'claude plugin install superpowers@claude-plugins-official';
    case 'codex':
      return 'codex plugin add superpowers@openai-curated';
    case 'gemini':
      return 'gemini extensions install https://github.com/obra/superpowers --consent';
  }
}

const GRAPHIFY_PLATFORM: Record<HookHarness, string[]> = {
  claude: [],
  codex: ['--platform', 'codex'],
  gemini: ['--platform', 'gemini'],
};

/**
 * Installs graphify (the PyPI package is `graphifyy`) and registers its skill for each of the
 * harnesses, once each; `agents-md` has no skill directory of its own, so it adds nothing.
 */
export function graphifyInstall(harnesses: readonly Harness[]): string[] {
  const registered = new Set<HookHarness>();
  for (const harness of harnesses) {
    if (harness !== 'agents-md') registered.add(harness);
  }
  return [
    'uv tool install graphifyy',
    ...[...registered].map(harness => ['graphify', 'install', ...GRAPHIFY_PLATFORM[harness]].join(' ')),
  ];
}

/** Builds the graph of the repository (AST only, no model is called); run in the repository root. */
export const GRAPHIFY_UPDATE = 'graphify update .';

/** Why each stack tool is part of the kit, in one line; `init` and `doctor` say it when the owner has turned the tool off. */
export const STACK_WHY = {
  superpowers: 'it gives the agent the design, plan, TDD, debugging and review skills the phases expect',
  graphify: 'it gives the agent a map of the repository instead of grepping it on every task',
} as const;

/**
 * Every command `sdlc init` runs for the stack keys that are on, in the order it runs them:
 * Superpowers once per harness that has plugins, then graphify (the tool, its skill for each
 * harness, the first graph). `installStack` works through these (graphify's tool with `pipx`
 * when `uv` is missing or fails); what it does not run, the owner does.
 */
export function stackCommands(cfg: Config): string[] {
  const commands: string[] = [];
  if (cfg.stack.superpowers) {
    for (const harness of new Set(cfg.harnesses)) {
      if (harness !== 'agents-md') commands.push(superpowersInstall(harness));
    }
  }
  if (cfg.stack.graphify) commands.push(...graphifyInstall(cfg.harnesses), GRAPHIFY_UPDATE);
  return commands;
}

/** The arguments of the plugin list command, in the form `superpowersInstalled` reads (JSON). */
export function superpowersListArgs(harness: HookHarness): string[] {
  return harness === 'gemini' ? ['extensions', 'list', '-o', 'json'] : ['plugin', 'list', '--json'];
}

/** The arguments of the MCP list command, in the form `mcpNames` reads. Only Codex has a JSON form. */
export function mcpListArgs(harness: HookHarness): string[] {
  return harness === 'codex' ? ['mcp', 'list', '--json'] : ['mcp', 'list'];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** `text` as JSON; throws a one-line error when it is not. */
function parseJson(text: string, what: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${what} is not JSON`);
  }
}

function jsonArray(text: string, what: string): unknown[] {
  const value = parseJson(text, what);
  if (!Array.isArray(value)) throw new Error(`${what} is not a JSON array`);
  return value;
}

/** `path` with symbolic links resolved; as written (made absolute) when it does not exist. */
function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

const sameDirectory = (a: string, b: string): boolean => realPath(a) === realPath(b);

/**
 * Whether the Claude plugin entry is in use in a repository at one of `repoRoots`: user scope is
 * for every repository; project and local scope only for the one in `projectPath` (by real path).
 */
function claudePluginInUse(plugin: Record<string, unknown>, repoRoots: readonly string[]): boolean {
  if (plugin.enabled === false) return false;
  if (plugin.scope !== 'project' && plugin.scope !== 'local') return true;
  const { projectPath } = plugin;
  return typeof projectPath === 'string' && repoRoots.some(root => sameDirectory(projectPath, root));
}

/**
 * Whether the plugin list of `harness` (the stdout of `superpowersListArgs`) holds Superpowers, in
 * use: Claude a JSON array with an `id` that starts `superpowers@` that is not `enabled: false` (and,
 * for project or local scope, was installed for a repository at one of `repoRoots`), Codex
 * `{installed: [{name}]}` with the plugin not `enabled: false` (what is merely `available` does not
 * count), Gemini a JSON array with an extension named `superpowers` that is not `isActive: false`.
 * Throws when the text is not the list it expects, which is not the same as Superpowers missing.
 */
export function superpowersInstalled(harness: HookHarness, stdout: string, repoRoots: readonly string[] = []): boolean {
  const what = `${harness} plugin list`;
  if (harness === 'codex') {
    const value = parseJson(stdout, what);
    if (!isRecord(value) || !Array.isArray(value.installed)) throw new Error(`${what} has no installed list`);
    return value.installed.some(plugin => isRecord(plugin) && plugin.name === 'superpowers' && plugin.enabled !== false);
  }
  const entries = jsonArray(stdout, what);
  return harness === 'claude'
    ? entries.some(
        plugin => isRecord(plugin) && typeof plugin.id === 'string' && plugin.id.startsWith('superpowers@') && claudePluginInUse(plugin, repoRoots),
      )
    : entries.some(plugin => isRecord(plugin) && plugin.name === 'superpowers' && plugin.isActive !== false);
}

/** `<name>: ...` per line, the name being everything before the first `: ` (Claude). */
function claudeNames(stdout: string): string[] {
  return stdout.split('\n').flatMap(line => {
    const at = line.indexOf(': ');
    return at > 0 ? [line.slice(0, at).trim()] : [];
  });
}

/** `<glyph> <name>: ...` per line, whichever glyph the status has (Gemini); the header line has none. */
function geminiNames(stdout: string): string[] {
  return stdout.split('\n').flatMap(line => {
    const name = /^\s*\S\s+([^:\s]+):/.exec(line)?.[1];
    return name === undefined ? [] : [name];
  });
}

/**
 * The names of the MCP servers `harness` lists (the stdout of `mcpListArgs`): the word before `: `
 * on each line for Claude, the `name` of each entry of the `--json` array for Codex (throws when it
 * is not one), the name after the status glyph for Gemini. A name counts only as a whole word.
 */
export function mcpNames(harness: HookHarness, stdout: string): Set<string> {
  if (harness === 'codex') {
    return new Set(
      jsonArray(stdout, 'codex mcp list').flatMap(entry =>
        isRecord(entry) && typeof entry.name === 'string' ? [entry.name] : [],
      ),
    );
  }
  return new Set(harness === 'claude' ? claudeNames(stdout) : geminiNames(stdout));
}
