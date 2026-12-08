import { parseDocument, YAMLError } from 'yaml';
import { z } from 'zod';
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

/** Why a touch entry is not a repository-relative path or glob, or `undefined` when it is one. */
function touchFault(entry: string): string | undefined {
  if (entry === '') return 'must not be empty';
  if (entry === '/') return 'must not be only a slash';
  if (entry.startsWith('/') || /^[A-Za-z]:\//.test(entry)) return 'must be relative to the repository root, not absolute';
  if (entry.startsWith('./')) return 'must not start with ./';
  if (entry.includes('\\')) return 'must not contain a backslash';
  if (entry.split('/').includes('..')) return 'must not have a .. segment';
  return undefined;
}

/** Adds an issue at the place of every string that an earlier item of the list repeats. */
function refuseDuplicates(items: readonly unknown[], noun: string, ctx: z.RefinementCtx): void {
  const seen = new Set<string>();
  items.forEach((item, index) => {
    if (typeof item !== 'string') return;
    if (seen.has(item)) ctx.addIssue({ code: 'custom', path: [index], message: `duplicate ${noun} "${item}"` });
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
      .array(z.string().trim().min(1, 'must not be empty').max(500, 'must be at most 500 characters'))
      .min(1, 'must have at least 1 item')
      .max(30, 'must have at most 30 items'),
    touch: z
      .array(
        z
          .string()
          .trim()
          .max(300, 'must be at most 300 characters')
          .superRefine((entry, ctx) => {
            const fault = touchFault(entry);
            if (fault !== undefined) ctx.addIssue({ code: 'custom', message: fault });
          }),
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
    tests: z
      .array(z.enum(TEST_LEVELS satisfies Exhaustive<GateLevel, typeof TEST_LEVELS>))
      .min(1, 'must name at least 1 test level')
      .superRefine((levels, ctx) => refuseDuplicates(levels, 'level', ctx)),
    targets: z
      .array(
        z
          .string()
          .trim()
          .superRefine((name, ctx) => {
            if (!rules.targets.includes(name)) {
              ctx.addIssue({ code: 'custom', message: `"${name}" is not a configured target (configured: ${configured})` });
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
  });
}

/** `touch[2]` or `size`: where an issue is, the way an author finds it in the block. */
function describePath(path: readonly PropertyKey[]): string {
  return path.reduce<string>((text, segment) => {
    if (typeof segment === 'number') return `${text}[${segment}]`;
    return text === '' ? String(segment) : `${text}.${String(segment)}`;
  }, '');
}

/** One line for an issue; the line never has a line break. */
function describeIssue(issue: z.core.$ZodIssue): string {
  const message = issue.message.replace(/\s*[\r\n]+\s*/g, ' ');
  if (issue.code === 'custom' && issue.params?.bare === true) return message;
  return `${describePath(issue.path) || 'block'}: ${message}`;
}

/** Whether an issue asks for the task to be split. */
const asksForSplit = (issue: z.core.$ZodIssue): boolean => issue.code === 'custom' && issue.params?.split === true;

const refused = (problems: string[], split = false): ReadyCheck => ({ ok: false, problems, split });

/** Whether an error is an alias (`*name`) with no anchor: what an unquoted entry that starts with `*` becomes. */
const isUnresolvedAlias = (error: unknown): boolean =>
  (error instanceof YAMLError && error.code === 'BAD_ALIAS') ||
  (error instanceof ReferenceError && error.message.startsWith('Unresolved alias'));

/** One line for an error or warning of the yaml library: the rest of its message is a copy of the offending source lines. */
function yamlProblem(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  const first = text.split('\n')[0]!.replace(/:\s*$/, '');
  const hint = isUnresolvedAlias(error) ? ' (quote an entry that starts with *)' : '';
  return `the sdlc-ready block is not valid YAML: ${first} (lines count from the first line of the block)${hint}`;
}

/**
 * Finds the one `sdlc-ready` block of a plan and checks it against the rules.
 * Pure: returns the record, or every problem found at once.
 */
export function checkReadyBlock(markdown: string, rules: ReadyRules): ReadyCheck {
  const blocks = findBlocks(markdown);
  if (blocks.length === 0) {
    return refused(['no sdlc-ready block found: add one fenced block with the info string "sdlc-ready" to the plan']);
  }
  if (blocks.length > 1) {
    return refused([`more than one sdlc-ready block found (${blocks.length}): the plan must have exactly one`]);
  }

  // `parseDocument` (not `parse`) so that nothing is printed: warnings, like an unknown tag, are problems too.
  const doc = parseDocument(blocks[0]!, { uniqueKeys: true });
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
  return { ok: true, record: parsed.data };
}
