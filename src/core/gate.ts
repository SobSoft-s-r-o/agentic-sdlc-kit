import { compileGlob } from './glob.js';
import { shortSha } from './text.js';
import type { GateLevel, GateMode, GateName, GateRecord, QualityConfig, TaskState } from './types.js';

export type { GateMode };

export interface GateCommand {
  command: string;
  origin: 'always' | 'full' | GateLevel;
  scope?: string;
}

export interface GatePlan {
  gate: GateName;
  mode: GateMode;
  /** One sentence: why this mode. */
  reason: string;
  /** Scopes with changed files, in config order; empty unless `scoped`. */
  scopes: { name: string; files: string[] }[];
  /**
   * Levels of the gate with at least one configured command in a scope that has changed files, in the
   * order unit, integration, e2e; empty unless `scoped`. A level counts even when its command line was
   * dropped as a repeat of another level's, because that check still ran.
   */
  levels: GateLevel[];
  commands: GateCommand[];
  /** Changed files dropped by `skip`. */
  skipped: string[];
}

export interface GateInput {
  quality: QualityConfig | undefined;
  /** `cfg.qualityGate`. */
  fullGate: readonly string[];
  gate: GateName;
  /** Repository-relative, forward slashes, as `git diff --name-only --no-renames` prints them. */
  changed: readonly string[];
  /** The changed files that exist at head. */
  existing: ReadonlySet<string>;
  base: string;
  head: string;
}

/** The order a scope's levels run in, whatever order `gates` lists them. */
const LEVEL_ORDER: readonly GateLevel[] = ['unit', 'integration', 'e2e'];

/** A reason names at most this many files. */
const MAX_LISTED_FILES = 5;

/** POSIX single-quote quoting: `a b's` becomes `'a b'\''s'`. */
export function shellQuote(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

const CHANGED_PLACEHOLDER = '{changed}';

/**
 * Whether a `{changed}` in the command template would defeat the quoting the kit puts around each file
 * name (a `$(...)` in a file name would run): it sits inside an open single or double quote, or right
 * after a backslash, which would escape the opening quote of the substituted name. One pass, as a POSIX
 * shell reads quotes: inside single quotes nothing escapes; inside double quotes and outside quotes a
 * backslash escapes the next character, but a `{changed}` is still replaced there, so the place the
 * backslash escapes is looked at too, whatever the quote state.
 */
export function changedInQuotes(template: string): boolean {
  let quote: "'" | '"' | undefined;
  for (let i = 0; i < template.length; i += 1) {
    if (quote !== undefined && template.startsWith(CHANGED_PLACEHOLDER, i)) return true;
    const ch = template[i];
    if (quote === "'") {
      if (ch === "'") quote = undefined;
    } else if (ch === '\\') {
      i += 1;
      if (template.startsWith(CHANGED_PLACEHOLDER, i)) return true;
    } else if (ch === quote) {
      quote = undefined;
    } else if (quote === undefined && (ch === "'" || ch === '"')) {
      quote = ch;
    }
  }
  return false;
}

/**
 * Whether a `{changed}` in the command template would land in the body of a here-document, where the shell
 * reads no quotes at all, so the quoting the kit puts around each file name does nothing (a `$(...)` in a
 * file name would run). One pass, with the quote and backslash reading of `changedInQuotes`: outside
 * quotes, an unescaped `<<` that is not `<<<` (a here-string, whose word is quoted as usual) starts a
 * here-document, and any `{changed}` after the first newline that follows it is refused. The terminator is
 * not looked for, so a `{changed}` on a later line is refused even where the here-document has ended. A
 * quoted delimiter (`<<'EOF'`) is refused as well: the names would arrive with literal quote characters.
 */
export function changedInHereDocument(template: string): boolean {
  let quote: "'" | '"' | undefined;
  let operatorSeen = false;
  let inBody = false;
  for (let i = 0; i < template.length; i += 1) {
    if (inBody && template.startsWith(CHANGED_PLACEHOLDER, i)) return true;
    const ch = template[i];
    if (ch === '\n' && operatorSeen) inBody = true;
    if (quote === "'") {
      if (ch === "'") quote = undefined;
    } else if (ch === '\\') {
      i += 1;
      if (inBody && template.startsWith(CHANGED_PLACEHOLDER, i)) return true;
    } else if (ch === quote) {
      quote = undefined;
    } else if (quote === undefined && (ch === "'" || ch === '"')) {
      quote = ch;
    } else if (quote === undefined && ch === '<' && template[i + 1] === '<') {
      if (template[i + 2] === '<') i += 2;
      else {
        operatorSeen = true;
        i += 1;
      }
    }
  }
  return false;
}

/** The files for a reason: the first five, then `and N more`. */
function listFiles(files: readonly string[]): string {
  if (files.length <= MAX_LISTED_FILES) return files.join(', ');
  return `${files.slice(0, MAX_LISTED_FILES).join(', ')} and ${files.length - MAX_LISTED_FILES} more`;
}

/** Compiles a list of globs once into one predicate. */
function compileAll(patterns: readonly string[]): (path: string) => boolean {
  const matchers = patterns.map(pattern => compileGlob(pattern));
  return path => matchers.some(matches => matches(path));
}

/**
 * Decides which commands a change needs, from the files it touches and the `quality` block. Pure: it
 * reads no repository and runs nothing.
 *
 * In order: no changed files is `skipped`; no `quality` block means the full gate; files that match
 * `skip` are dropped, and if none are left the plan is `skipped`; a file that matches `full_when`, or
 * that is in no scope, means the full gate; so does a changed scope with no command at this gate (an
 * `always` command does not count); otherwise the plan is `scoped`: the `always` commands, then the
 * commands of each changed scope, per level of the gate. A `{changed}` placeholder that has no
 * existing file to stand for (every changed file was deleted) falls back to the full gate.
 */
export function planGate(input: GateInput): GatePlan {
  const { quality, fullGate, gate, changed, existing, base, head } = input;

  const skippedPlan = (reason: string, files: string[]): GatePlan => ({
    gate,
    mode: 'skipped',
    reason,
    scopes: [],
    levels: [],
    commands: [],
    skipped: files,
  });
  const fullPlan = (reason: string, skippedFiles: string[]): GatePlan => ({
    gate,
    mode: 'full',
    reason,
    scopes: [],
    levels: [],
    commands: fullGate.map(command => ({ command, origin: 'full' as const })),
    skipped: skippedFiles,
  });

  if (changed.length === 0) return skippedPlan('no changed files', []);
  if (!quality) return fullPlan('no quality block: the full gate runs', []);

  const isSkipped = compileAll(quality.skip);
  const dropped = changed.filter(file => isSkipped(file));
  const kept = changed.filter(file => !isSkipped(file));
  if (kept.length === 0) return skippedPlan('every changed file is skipped', dropped);

  const forcesFull = compileAll(quality.fullWhen);
  const forcing = kept.filter(file => forcesFull(file));
  if (forcing.length > 0) return fullPlan(`${listFiles(forcing)} match full_when`, dropped);

  const scopes = quality.scopes.map(scope => ({ scope, inScope: compileAll(scope.paths) }));
  const unscoped = kept.filter(file => !scopes.some(({ inScope }) => inScope(file)));
  if (unscoped.length > 0) return fullPlan(`${listFiles(unscoped)} are in no scope`, dropped);

  const hit = scopes
    .map(({ scope, inScope }) => ({ scope, files: kept.filter(file => inScope(file)) }))
    .filter(({ files }) => files.length > 0);

  // A change must never run nothing: every changed scope needs a command of its own at this gate
  // (an `always` command does not count), or the full gate runs instead.
  const gateLevels = LEVEL_ORDER.filter(level => quality.gates[gate].includes(level));
  const silent = hit.filter(({ scope }) => gateLevels.every(level => scope[level].length === 0));
  if (silent.length > 0) {
    const names = silent.map(({ scope }) => scope.name);
    const subject = names.length === 1 ? `scope ${names[0]} has` : `scopes ${names.join(', ')} have`;
    return fullPlan(`${subject} no command at the ${gate} gate`, dropped);
  }

  const commands: GateCommand[] = [];
  const planned = new Set<string>();
  /** Adds the command unless the plan already has that line. */
  const add = (command: GateCommand): void => {
    if (planned.has(command.command)) return;
    planned.add(command.command);
    commands.push(command);
  };
  /** One pass with a function replacer, so a file name is never read as a placeholder or a `$` pattern. */
  const fill = (template: string, changedList: string): string =>
    template.replace(/\{(changed|base|head)\}/g, (_match, name: string) =>
      name === 'changed' ? changedList : name === 'base' ? base : head,
    );
  /**
   * Existing files as arguments, each one quoted. A name that starts with `-` would be read by the tool
   * as an option (`--config=evil.mjs`), and `--` is no fix (`vitest related --run -- a.ts` runs nothing),
   * so it is handed over as `./<name>`; only here: the plan keeps every real name.
   */
  const quoted = (files: readonly string[]): string =>
    files
      .filter(file => existing.has(file))
      .map(file => shellQuote(file.startsWith('-') ? `./${file}` : file))
      .join(' ');

  const allChanged = quoted(kept);
  for (const template of quality.always) {
    if (template.includes('{changed}') && allChanged === '') {
      return fullPlan('only deletions and an always command needs {changed}', dropped);
    }
    add({ command: fill(template, allChanged), origin: 'always' });
  }

  const checked = new Set<GateLevel>();
  for (const { scope, files } of hit) {
    const scopeChanged = quoted(files);
    for (const level of gateLevels) {
      if (scope[level].length > 0) checked.add(level);
      for (const template of scope[level]) {
        if (template.includes('{changed}') && scopeChanged === '') {
          return fullPlan(
            `scope ${scope.name} changed only by deletions and its command needs {changed}`,
            dropped,
          );
        }
        add({ command: fill(template, scopeChanged), origin: level, scope: scope.name });
      }
    }
  }

  return {
    gate,
    mode: 'scoped',
    reason: `changes are in ${hit.map(({ scope }) => scope.name).join(', ')}`,
    scopes: hit.map(({ scope, files }) => ({ name: scope.name, files })),
    levels: gateLevels.filter(level => checked.has(level)),
    commands,
    skipped: dropped,
  };
}

/**
 * The recorded run of `gate` on the commit `head` (case-insensitive), passed or not; `undefined` if there
 * is none. The newest run goes last in the list (see the `gate_recorded` event), so the last match wins.
 */
export function findGate(state: TaskState, gate: GateName, head: string): GateRecord | undefined {
  const wanted = head.toLowerCase();
  const gates = state.gates ?? [];
  // The lib target has no `findLast`.
  for (let i = gates.length - 1; i >= 0; i -= 1) {
    const record = gates[i]!;
    if (record.gate === gate && record.head.toLowerCase() === wanted) return record;
  }
  return undefined;
}

/**
 * Why the task has no passed `task` gate for `head`, or `undefined` when it has one (a run that
 * only skipped checks counts). `(the last one ran on <commit>)` is added when the newest run of the
 * gate was on another commit: the usual cause is a push after the run.
 */
export function taskGateProblem(state: TaskState, head: string): string | undefined {
  const record = findGate(state, 'task', head);
  if (record?.passed) return undefined;
  const reason = record
    ? `the gate failed on ${shortSha(head)}`
    : `no gate run is recorded for ${shortSha(head)}`;
  // The newest run goes last (see the `gate_recorded` event).
  const last = state.gates?.filter(entry => entry.gate === 'task').at(-1);
  return last && last.head.toLowerCase() !== head.toLowerCase()
    ? `${reason} (the last one ran on ${shortSha(last.head)})`
    : reason;
}
