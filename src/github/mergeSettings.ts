import type { MergeMethod, MergeSettings } from '../core/types.js';
import { GhError, ghJson, type GhRunner } from './gh.js';

/** The HTTP status `gh api` prints for a failed request. */
const HTTP_STATUS = /\bHTTP (\d{3})\b/;
/** Longest piece of an error line that goes into `unreadable`. */
const MAX_REASON = 80;

/** The merge methods, in the order they are reported, with the repository field that allows each. */
const METHOD_FIELDS: readonly (readonly [MergeMethod, string])[] = [
  ['merge', 'allow_merge_commit'],
  ['squash', 'allow_squash_merge'],
  ['rebase', 'allow_rebase_merge'],
];

/** What one read answered: the parsed JSON, or why it could not be read (`status` is the HTTP status `gh` printed, when it printed one). */
type Read = { ok: true; value: unknown } | { ok: false; reason: string; status?: string };

/** Why a `gh` call failed, for `unreadable`: `HTTP 403` when `gh` printed a status, else the first line it printed. */
function failure(error: GhError): Read {
  const status = (HTTP_STATUS.exec(error.stderr) ?? HTTP_STATUS.exec(error.message))?.[1];
  if (status) return { ok: false, reason: `HTTP ${status}`, status };
  const line = error.stderr.trim().split('\n')[0]?.trim() ?? '';
  return { ok: false, reason: line === '' ? 'no error output' : line.slice(0, MAX_REASON) };
}

/**
 * One `gh api` read. A failed `gh` call (a status other than 2xx, an answer that is not JSON, a timeout) is an answer
 * that says why, not an exception: the settings are read for a gate that must refuse on what it could not read, and
 * must not die on it. Anything that is not a failed `gh` call is not swallowed.
 */
async function read(run: GhRunner, endpoint: string): Promise<Read> {
  try {
    const value = await ghJson<unknown>(run, ['api', endpoint]);
    return value === undefined ? { ok: false, reason: 'empty answer' } : { ok: true, value };
  } catch (error) {
    if (!(error instanceof GhError)) throw error;
    return failure(error);
  }
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A required status check names itself in `context`; the same name in two lists is one check. */
function distinctCheckNames(protection: Record<string, unknown>): number {
  const names = new Set<string>();
  const contexts = Array.isArray(protection.contexts) ? protection.contexts : [];
  for (const name of contexts) if (typeof name === 'string') names.add(name);
  const checks = Array.isArray(protection.checks) ? protection.checks : [];
  for (const check of checks) {
    const name = isObject(check) ? check.context : undefined;
    if (typeof name === 'string') names.add(name);
  }
  return names.size;
}

/** The checks the rulesets that apply to the branch require: the sum over their `required_status_checks` rules. */
function rulesetChecks(rules: unknown[]): number {
  let total = 0;
  for (const rule of rules) {
    if (!isObject(rule) || rule.type !== 'required_status_checks') continue;
    const checks = isObject(rule.parameters) ? rule.parameters.required_status_checks : undefined;
    if (Array.isArray(checks)) total += checks.length;
  }
  return total;
}

/**
 * What `repo` and its `branch` allow, from four reads: the repository (`allow_auto_merge`, the three merge-method
 * flags and `default_branch`, which is only kept, never checked here), the branch (`protected`), its branch protection (the required status checks) and the rulesets that apply to
 * it. A read that fails, and a flag the answer leaves out, is named in `unreadable` and leaves its field `undefined`
 * (a method whose flag is missing is not listed as allowed). A branch protection that answers 404 has no required checks:
 * that counts as 0; a rulesets answer of 404 is unreadable. `requiredChecks` is the larger count of the readable sources.
 * Rejects only for an error that is not a failed `gh` call.
 */
export async function readMergeSettings(run: GhRunner, repo: string, branch: string): Promise<MergeSettings> {
  const unreadable: string[] = [];
  const path = branch.split('/').map(encodeURIComponent).join('/');

  const repository = await read(run, `repos/${repo}`);
  let allowAutoMerge: boolean | undefined;
  let defaultBranch: string | undefined;
  const mergeMethods: MergeMethod[] = [];
  if (!repository.ok) {
    unreadable.push(`repository (${repository.reason})`);
  } else if (!isObject(repository.value)) {
    unreadable.push('repository (unexpected answer)');
  } else {
    const flags = repository.value;
    if (typeof flags.default_branch === 'string' && flags.default_branch !== '') defaultBranch = flags.default_branch;
    if (typeof flags.allow_auto_merge === 'boolean') allowAutoMerge = flags.allow_auto_merge;
    else unreadable.push('repository (allow_auto_merge missing)');
    for (const [method, field] of METHOD_FIELDS) {
      if (typeof flags[field] === 'boolean') {
        if (flags[field]) mergeMethods.push(method);
      } else {
        unreadable.push(`repository (${field} missing)`);
      }
    }
  }

  const branchRead = await read(run, `repos/${repo}/branches/${path}`);
  let branchProtected: boolean | undefined;
  if (!branchRead.ok) {
    unreadable.push(`branch (${branchRead.reason})`);
  } else if (isObject(branchRead.value) && typeof branchRead.value.protected === 'boolean') {
    branchProtected = branchRead.value.protected;
  } else {
    unreadable.push('branch (protected missing)');
  }

  const counts: number[] = [];
  const protection = await read(run, `repos/${repo}/branches/${path}/protection/required_status_checks`);
  if (protection.ok && isObject(protection.value)) counts.push(distinctCheckNames(protection.value));
  else if (!protection.ok && protection.status === '404') counts.push(0);
  else unreadable.push(`branch protection (${protection.ok ? 'unexpected answer' : protection.reason})`);

  const rules = await read(run, `repos/${repo}/rules/branches/${path}`);
  if (rules.ok && Array.isArray(rules.value)) counts.push(rulesetChecks(rules.value));
  else unreadable.push(`rulesets (${rules.ok ? 'unexpected answer' : rules.reason})`);

  return {
    allowAutoMerge,
    mergeMethods,
    branchProtected,
    requiredChecks: counts.length > 0 ? Math.max(...counts) : undefined,
    unreadable,
    ...(defaultBranch !== undefined && { defaultBranch }),
  };
}
