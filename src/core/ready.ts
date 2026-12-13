import { parseDocument, YAMLError } from 'yaml';
import { z } from 'zod';
import { compileGlob, GlobError } from './glob.js';
import { CHECKED_READY_HEADING } from './summary.js';
import { oneLine } from './text.js';
import type { GateLevel, ReadyRecord } from './types.js';

/** The most entries a plan's touch list may have when `flow.ready.max_touch` is not set. */
export const DEFAULT_MAX_TOUCH = 20;

/** What the plan is checked against: the repository's target names, the type, and the touch limit. */
export interface ReadyRules {
  targets: readonly string[];
  targetsRequired: boolean;
  maxTouch: number;
}

/**
 * The outcome of checking a plan for its `sdlc-ready` block. `split` is true when the task is too big:
 * the size is `L`, or the touch list is over the limit.
 */
export type ReadyCheck = { ok: true; record: ReadyRecord } | { ok: false; problems: string[]; split: boolean };

/** The longest block body that is parsed at all, in characters and in lines. A longer one asks for a split. */
export const MAX_BLOCK_CHARS = 16_384;
export const MAX_BLOCK_LINES = 300;
/** The longest checked record, as JSON, that is stored in the task state. A longer one asks for a split. */
export const MAX_RECORD_CHARS = 16_000;
/** The most problems listed; the rest are counted. */
const MAX_PROBLEMS = 20;
/** The longest value a problem echoes back, ellipsis included. */
const MAX_ECHO = 80;

/** A control or format character (zero-width, bidi), a line or paragraph separator, or a lone surrogate. */
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u;
const INVISIBLE_MESSAGE = 'must not contain control or invisible characters';

/** At most `max` code points of `text`, the last one an ellipsis when it was cut. */
function cut(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : text;
}

/**
 * A value of the author's, quoted as JSON for a problem: on one line, without control or invisible characters,
 * and at most 80 characters, so the error cannot pose as lines of ours or hide what it says.
 */
function echo(value: string): string {
  // JSON quoting, so a double quote in the value cannot end it and read as more of the problem.
  return JSON.stringify(cut(visible(value), MAX_ECHO));
}

/** `text` on one line, without control characters, format characters or lone surrogates. */
const visible = (text: string): string => oneLine(text).replace(/[\p{Cf}\p{Cs}]/gu, '');

/** The fence label of the block. */
const INFO_STRING = 'sdlc-ready';

/** A fence opens on three or more backticks or tildes, indented by at most three spaces. */
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
/** A fence closes on the same character, as many times or more, with nothing after it but spaces. */
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;

/**
 * The content of every top-level fenced block whose info string is `sdlc-ready`, in text order.
 * A fence opened inside another fence is content, not a fence, so a block quoted in a longer fence does not count.
 * A fence that is never closed runs to the end of the text, as in CommonMark.
 */
function findBlocks(markdown: string): string[] {
  const blocks: string[] = [];
  let open: { char: string; length: number; wanted: boolean; lines: string[] } | undefined;
  for (const line of markdown.split(/\r\n|\r|\n/)) {
    if (open === undefined) {
      const match = FENCE_OPEN.exec(line);
      const info = match?.[2] ?? '';
      // A backtick fence has no backtick in its info string; such a line is inline code.
      if (match && !(match[1]!.startsWith('`') && info.includes('`'))) {
        open = { char: match[1]![0]!, length: match[1]!.length, wanted: info.trim() === INFO_STRING, lines: [] };
      }
      continue;
    }
    const close = FENCE_CLOSE.exec(line);
    if (close && close[1]![0] === open.char && close[1]!.length >= open.length) {
      if (open.wanted) blocks.push(open.lines.join('\n'));
      open = undefined;
    } else if (open.wanted) {
      open.lines.push(line);
    }
  }
  if (open?.wanted) blocks.push(open.lines.join('\n'));
  return blocks;
}

/** Type-level guard: resolves to `never` unless `V` lists every member of the union `T`. Same as in the config schema. */
type Exhaustive<T extends string, V extends readonly T[]> = Exclude<T, V[number]> extends never ? V : never;

/** The same levels as `GATE_LEVELS` in the config schema, which `core` does not import. */
const TEST_LEVELS = ['unit', 'integration', 'e2e'] as const;
const LEVELS: readonly GateLevel[] = TEST_LEVELS satisfies Exhaustive<GateLevel, typeof TEST_LEVELS>;

/** Whether a touch entry names every file of the repository: `.`, or only segments that match any name. */
const matchesEverything = (entry: string): boolean =>
  entry === '.' || entry.split('/').every(matchesAnyName);

/**
 * Whether a segment matches any name: `**`, or only `*` and `?` with at least one `*` (`*`, `?*`, `*?`).
 * `*.*` is not caught: it needs a dot. A `**` inside a segment is left to the glob matcher, which refuses it.
 */
const matchesAnyName = (segment: string): boolean =>
  segment === '**' || (/^[*?]+$/.test(segment) && segment.includes('*') && !segment.includes('**'));

/** A message of the glob matcher with every quoted value in it echoed safely. */
const globProblem = (message: string): string => message.replace(/"([^"]*)"/g, (_quoted, inner: string) => echo(inner));

/**
 * Why a touch entry, as written (`raw`, before trimming), is not a repository-relative path or glob that
 * the kit's own matcher accepts, or `undefined` when it is one. The first fault found is the one given.
 */
function touchFault(raw: string): string | undefined {
  if (INVISIBLE.test(raw)) return INVISIBLE_MESSAGE;
  const entry = raw.trim();
  if (entry === '') return 'must not be empty';
  if (entry.length > 300) return 'must be at most 300 characters';
  if (entry === '/') return 'must not be only a slash';
  if (entry.startsWith('/') || /^[A-Za-z]:\//.test(entry)) return 'must be relative to the repository root, not absolute';
  if (entry.startsWith('./')) return 'must not start with ./';
  if (entry.includes('\\')) return 'must not contain a backslash';
  const segments = entry.split('/');
  if (segments.includes('..')) return 'must not have a .. segment';
  if (matchesEverything(entry)) return `${echo(entry)} matches every file; name a directory or file`;
  // Before and after trimming: a name that ends in a dot or a space is not one Windows can check out.
  if (/[. ]$/.test(raw) || entry.endsWith('.')) return 'must not end in "." or a space';
  try {
    compileGlob(entry);
  } catch (error) {
    if (error instanceof GlobError) return globProblem(error.message);
    throw error;
  }
  if (segments.includes('')) return 'must not have an empty segment';
  if (segments.includes('.')) return 'must not have a "." segment';
  if (segments[0]!.includes(':')) return 'must not have a ":" in the first segment';
  if (segments.filter(segment => segment === '**').length > 2) return 'at most two "**" segments';
  return undefined;
}

/** A string as written, refused when it has a control or invisible character, then trimmed. */
const visibleString = () =>
  z
    .string()
    .refine(text => !INVISIBLE.test(text), INVISIBLE_MESSAGE)
    .trim();

/** Adds an issue at the place of every string that an earlier item of the list repeats. */
function refuseDuplicates(items: readonly unknown[], noun: string, ctx: z.RefinementCtx): void {
  const seen = new Set<string>();
  items.forEach((item, index) => {
    if (typeof item !== 'string') return;
    if (seen.has(item)) ctx.addIssue({ code: 'custom', path: [index], message: `duplicate ${noun} ${echo(item)}` });
    seen.add(item);
  });
}

/**
 * The shape of the block. Strings are trimmed, nothing is coerced and unknown keys are refused.
 * A custom issue with `params.split` asks for the task to be split; one with `params.bare` has a message
 * that stands alone, without the path in front.
 */
function readySchema(rules: ReadyRules) {
  const configured = rules.targets.length > 0 ? rules.targets.join(', ') : 'none';
  return z.strictObject({
    acceptance: z
      .array(visibleString().min(1, 'must not be empty').max(500, 'must be at most 500 characters'))
      .min(1, 'must have at least 1 item')
      .max(30, 'must have at most 30 items'),
    touch: z
      .array(
        z
          .string()
          // Checked as written, before the trim: a trailing space or a line feed must not be trimmed away unseen.
          .superRefine((raw, ctx) => {
            const fault = touchFault(raw);
            if (fault !== undefined) ctx.addIssue({ code: 'custom', message: fault });
          })
          .trim(),
      )
      .min(1, 'must have at least 1 entry')
      .superRefine((entries, ctx) => {
        if (entries.length > rules.maxTouch) {
          ctx.addIssue({
            code: 'custom',
            message: `touch has ${entries.length} entries, more than flow.ready.max_touch (${rules.maxTouch})`,
            params: { split: true, bare: true },
          });
        }
        refuseDuplicates(entries, 'entry', ctx);
      }),
    // Strings with a check of their own, not an enum: a duplicate is then reported together with an unknown level.
    tests: z
      .array(
        z
          .string()
          .refine((level): level is GateLevel => (LEVELS as readonly string[]).includes(level), {
            error: issue => `${echo(String(issue.input))} is not a test level (${LEVELS.join(', ')})`,
          }),
      )
      .min(1, 'must name at least 1 test level')
      .superRefine((levels, ctx) => refuseDuplicates(levels, 'level', ctx)),
    targets: z
      .array(
        visibleString().superRefine((name, ctx) => {
          if (!rules.targets.includes(name)) {
            ctx.addIssue({ code: 'custom', message: `${echo(name)} is not a configured target (configured: ${configured})` });
          }
        }),
      )
      .superRefine((names, ctx) => {
        if (names.length === 0 && rules.targetsRequired) {
          ctx.addIssue({ code: 'custom', message: `must name at least 1 target (configured: ${configured})` });
        }
        refuseDuplicates(names, 'target', ctx);
      }),
    risk: z.enum(['low', 'medium', 'high']),
    size: z
      .enum(['S', 'M', 'L'])
      .refine((size): size is 'S' | 'M' => size !== 'L', {
        message: 'L is too large for one task',
        params: { split: true },
      }),
    // The feature group of the task, as an issue number; whether the group is a real one is checked against the tracker.
    group: z.number('must be an issue number').int('must be an issue number').positive('must be an issue number').optional(),
    inert: z.boolean('must be true or false').optional(),
  })
    // The two keys go together. The messages stand under the path `inert`, so each reads `inert: ...`.
    .superRefine((block, ctx) => {
      if (block.group !== undefined && block.inert === undefined) {
        ctx.addIssue({ code: 'custom', path: ['inert'], message: 'required when group is set' });
      }
      if (block.group === undefined && block.inert !== undefined) {
        ctx.addIssue({ code: 'custom', path: ['inert'], message: 'only allowed with group' });
      }
    });
}

/** `touch[2]` or `size`: where an issue is, the way an author finds it in the block. */
function describePath(path: readonly PropertyKey[]): string {
  return path.reduce<string>((text, segment) => {
    if (typeof segment === 'number') return `${text}[${segment}]`;
    return text === '' ? String(segment) : `${text}.${String(segment)}`;
  }, '');
}

/** The keys an unknown-keys issue lists at most; the rest are counted. */
const MAX_KEYS = 5;

/** The message of an issue, with every value of the author's in it echoed safely. */
function issueMessage(issue: z.core.$ZodIssue): string {
  if (issue.code !== 'unrecognized_keys') return issue.message;
  const keys = issue.keys.slice(0, MAX_KEYS).map(echo).join(', ');
  const more = issue.keys.length > MAX_KEYS ? ` and ${issue.keys.length - MAX_KEYS} more` : '';
  return `Unrecognized key${issue.keys.length === 1 ? '' : 's'}: ${keys}${more}`;
}

/** One line for an issue; the line never has a line break or a control character. */
function describeIssue(issue: z.core.$ZodIssue): string {
  const message = oneLine(issueMessage(issue));
  if (issue.code === 'custom' && issue.params?.bare === true) return message;
  return `${describePath(issue.path) || 'block'}: ${message}`;
}

/** Whether an issue asks for the task to be split. */
const asksForSplit = (issue: z.core.$ZodIssue): boolean => issue.code === 'custom' && issue.params?.split === true;

/** A refusal; past 20 problems the rest are counted in one more line. */
const refused = (problems: string[], split = false): ReadyCheck => ({
  ok: false,
  problems:
    problems.length > MAX_PROBLEMS
      ? [...problems.slice(0, MAX_PROBLEMS), `… and ${problems.length - MAX_PROBLEMS} more`]
      : problems,
  split,
});

/** The longest message of the yaml library a problem quotes: it can name a tag or an anchor of the author's. */
const MAX_YAML_MESSAGE = 200;

/** Whether an error is an alias (`*name`) with no anchor: what an unquoted entry that starts with `*` becomes. */
const isUnresolvedAlias = (error: unknown): boolean =>
  (error instanceof YAMLError && error.code === 'BAD_ALIAS') ||
  (error instanceof ReferenceError && error.message.startsWith('Unresolved alias'));

/** One line for an error or warning of the yaml library: the rest of its message is a copy of the offending source lines. */
function yamlProblem(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  const first = cut(visible(text.split('\n')[0]!.replace(/:\s*$/, '')), MAX_YAML_MESSAGE);
  const hint = isUnresolvedAlias(error) ? ' (quote an entry that starts with *)' : '';
  return `the sdlc-ready block is not valid YAML: ${first} (lines count from the first line of the block)${hint}`;
}

/**
 * What the plan around the block must not contain, as it could hide or forge what the owner is shown:
 * an HTML comment (an unclosed one hides everything after it on GitHub) and the heading of the kit section.
 */
function planProblems(markdown: string): string[] {
  const problems: string[] = [];
  if (markdown.includes('<!--')) problems.push('the plan must not contain an HTML comment ("<!--")');
  if (markdown.split(/\r\n|\r|\n/).some(line => line.trim() === CHECKED_READY_HEADING)) {
    problems.push(`the plan must not contain the heading "${CHECKED_READY_HEADING}"; the kit adds it`);
  }
  return problems;
}

/**
 * Finds the one `sdlc-ready` block of a plan and checks it, and the plan around it, against the rules.
 * Pure: returns the record, or every problem found at once.
 */
export function checkReadyBlock(markdown: string, rules: ReadyRules): ReadyCheck {
  const around = planProblems(markdown);
  const block = checkBlock(markdown, rules);
  if (around.length === 0) return block.ok ? block : refused(block.problems, block.split);
  return refused([...around, ...(block.ok ? [] : block.problems)], !block.ok && block.split);
}

/** The block of `markdown` checked against the rules, with every problem, not yet capped at 20. */
function checkBlock(markdown: string, rules: ReadyRules): ReadyCheck {
  const refused = (problems: string[], split = false): ReadyCheck => ({ ok: false, problems, split });
  const blocks = findBlocks(markdown);
  if (blocks.length === 0) {
    return refused(['no sdlc-ready block found: add one fenced block with the info string "sdlc-ready" to the plan']);
  }
  if (blocks.length > 1) {
    return refused([`more than one sdlc-ready block found (${blocks.length}): the plan must have exactly one`]);
  }

  // The size is capped before parsing, so a huge block never reaches the YAML parser.
  const body = blocks[0]!;
  const lines = body.split('\n').length;
  if (body.length > MAX_BLOCK_CHARS) {
    return refused([`the sdlc-ready block is too long (${body.length} characters, at most ${MAX_BLOCK_CHARS})`], true);
  }
  if (lines > MAX_BLOCK_LINES) {
    return refused([`the sdlc-ready block is too long (${lines} lines, at most ${MAX_BLOCK_LINES})`], true);
  }

  // `parseDocument` (not `parse`) so that nothing is printed: warnings, like an unknown tag, are problems too.
  const doc = parseDocument(body, { uniqueKeys: true });
  const yamlProblems = [...doc.errors, ...doc.warnings].map(yamlProblem);
  if (doc.errors.length > 0) return refused(yamlProblems);

  let raw: unknown;
  try {
    raw = doc.toJS();
  } catch (error) {
    return refused([...yamlProblems, yamlProblem(error)]);
  }

  const parsed = readySchema(rules).safeParse(raw);
  if (!parsed.success || yamlProblems.length > 0) {
    const issues = parsed.success ? [] : parsed.error.issues;
    return refused([...yamlProblems, ...issues.map(describeIssue)], issues.some(asksForSplit));
  }
  // The record is stored in the task state, which lives in one issue comment of limited size.
  const stored = JSON.stringify(parsed.data).length;
  if (stored > MAX_RECORD_CHARS) {
    return refused([`the Ready block is too large to store (${stored} characters, at most ${MAX_RECORD_CHARS})`], true);
  }
  return { ok: true, record: parsed.data };
}
