import type { Config } from '../../config/schema.js';
import { mergeSettingProblems } from '../../core/mergeGates.js';
import type { MergeSettings } from '../../core/types.js';
import { readMergeSettings } from '../../github/mergeSettings.js';
import { describeError, printable, ok, warn, fail, notChecked, isolated, type Check, type DoctorEnv } from './types.js';

/**
 * What `merge_policy: agent_when_green` needs from GitHub and from the config: the default branch is protected, it has a
 * required status check, "Allow auto-merge" is on, and the config has a `quality` block. Reads only (four `gh api` GETs).
 */

/** The ids of the three checks that read GitHub; the fourth, `merge.quality`, reads the config only. */
export const MERGE_GITHUB_IDS = ['merge.protection', 'merge.requiredChecks', 'merge.autoMerge'] as const;
type MergeId = (typeof MERGE_GITHUB_IDS)[number];

const NO_QUALITY = 'no quality block: sdlc gate run --task runs the whole quality_gate on every change';

/**
 * The check a problem of `mergeSettingProblems` belongs to. The texts are matched whole at their start, with the branch
 * quoted as `mergeSettingProblems` writes it, so neither a reason GitHub gave nor a branch name can send a problem to
 * another check. Whatever is not about the branch protection or a required check is about auto-merge: that includes
 * "the repository allows no merge method", which auto-merge needs as much as the "Allow auto-merge" switch.
 */
function settingOf(problem: string, branch: string): MergeId {
  const name = `"${branch}"`;
  if (problem === `${name} is not protected` || problem.startsWith(`cannot confirm that ${name} is protected`)) return 'merge.protection';
  if (problem.startsWith(`cannot confirm a required status check on ${name}`) || problem.startsWith(`${name} has no required status check`)) {
    return 'merge.requiredChecks';
  }
  return 'merge.autoMerge';
}

const FIXES: Record<MergeId, (branch: string) => string> = {
  'merge.protection': branch => `protect "${branch}" in the repository settings (Settings > Branches), and give the token read access to it`,
  'merge.requiredChecks': branch =>
    `require at least one status check on "${branch}", in a branch protection rule or a ruleset the token can read`,
  'merge.autoMerge': () => 'turn on "Allow auto-merge" and allow at least one merge method in the repository settings (Settings > General > Pull Requests)',
};

/** What a setting that has no problem says. Only called for a setting `mergeSettingProblems` found fine, so its fields are known. */
const OKAY: Record<MergeId, (settings: MergeSettings, branch: string) => string> = {
  'merge.protection': (_, branch) => `"${branch}" is protected`,
  'merge.requiredChecks': (settings, branch) => {
    const count = settings.requiredChecks ?? 0;
    return `"${branch}" has ${count} required status check${count === 1 ? '' : 's'}`;
  },
  'merge.autoMerge': settings => `"Allow auto-merge" is on; merge methods allowed: ${settings.mergeMethods.join(', ')}`,
};

/**
 * The three GitHub checks for `settings`: each fails with the `mergeSettingProblems` texts of its setting (joined by
 * `; ` when there are two, one line, no control character) and a fix, or is ok. A problem is never left out: every one of
 * them lands in exactly one check.
 */
export function mergeSettingChecks(settings: MergeSettings, branch: string): Check[] {
  const problems = mergeSettingProblems(settings, branch);
  return MERGE_GITHUB_IDS.map(id => {
    const own = problems.filter(problem => settingOf(problem, branch) === id);
    return own.length === 0 ? ok(id, OKAY[id](settings, branch)) : fail(id, printable(own.join('; ')), FIXES[id](branch));
  });
}

/** Without a `quality` block `sdlc gate run --task` cannot scope the gate to the files a change touches. */
export function checkMergeQuality(cfg: Config): Check {
  const id = 'merge.quality';
  if (cfg.quality === undefined) return warn(id, NO_QUALITY, 'add a quality block to sdlc.config.yaml: scopes, skip and full_when pick the tests a change needs');
  return ok(id, 'a quality block scopes "sdlc gate run --task" to the files a change touches');
}

/** The settings are read once for the three checks; anything that is not a failed `gh` call fails all three, in one line. */
async function checkMergeSettings(env: DoctorEnv, cfg: Config): Promise<Check[]> {
  const branch = cfg.github.defaultBranch;
  try {
    return mergeSettingChecks(await readMergeSettings(env.run, cfg.github.repo, branch), branch);
  } catch (error) {
    const message = `cannot read the merge settings of "${branch}": ${describeError(error)}`;
    return MERGE_GITHUB_IDS.map(id => fail(id, message));
  }
}

/**
 * The checks of `merge_policy: agent_when_green`, in this order: `merge.protection`, `merge.requiredChecks`,
 * `merge.autoMerge` and `merge.quality`. The first three read GitHub (the repository, the branch, its protection and its
 * rulesets) and are `not checked` while `blocker` says `gh` cannot be used, without a call; `merge.quality` reads the
 * config. Each is isolated: a failure of one read is a failed check, never an exception. Changes nothing.
 */
export async function checkAgentMerge(env: DoctorEnv, cfg: Config, blocker?: string): Promise<Check[]> {
  const github = blocker !== undefined ? MERGE_GITHUB_IDS.map(id => notChecked(id, blocker)) : await checkMergeSettings(env, cfg);
  return [...github, await isolated('merge.quality', () => checkMergeQuality(cfg))];
}
