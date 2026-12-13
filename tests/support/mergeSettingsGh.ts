import type { FakeGhStep } from './fakeGh.js';

/** What each of the four `gh api` reads of `readMergeSettings` answers; a step replaces the healthy default. */
export interface MergeSettingsAnswers {
  repo?: FakeGhStep;
  branch?: FakeGhStep;
  protection?: FakeGhStep;
  rules?: FakeGhStep;
}

const ok = (match: string[], value: unknown): FakeGhStep => ({ match, stdout: JSON.stringify(value) });

/** `gh` refusing a read, as `gh api` prints it: `gh: <text> (HTTP <status>)` on stderr and a non-zero exit. */
export const refused = (match: string[], status: number, text = 'Forbidden'): FakeGhStep => ({
  match,
  code: 1,
  stderr: `gh: ${text} (HTTP ${status})\n`,
});

/** The repository answer of a repository that allows auto-merge and squash merges only. */
export const repoAnswer = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  allow_auto_merge: true,
  allow_merge_commit: false,
  allow_squash_merge: true,
  allow_rebase_merge: false,
  ...extra,
});

/**
 * The four reads `readMergeSettings` makes, in its order (repository, branch, branch protection, rulesets), for a
 * repository that is ready for agent merges: a protected branch with one required check and auto-merge on.
 */
export function mergeSettingsSteps(answers: MergeSettingsAnswers = {}, repo = 'acme/shop', branch = 'main'): FakeGhStep[] {
  return [
    answers.repo ?? ok(['api', `repos/${repo}`], repoAnswer()),
    answers.branch ?? ok(['api', `repos/${repo}/branches/${branch}`], { protected: true }),
    answers.protection ?? ok(['api', `repos/${repo}/branches/${branch}/protection/required_status_checks`], { contexts: ['ci'] }),
    answers.rules ?? ok(['api', `repos/${repo}/rules/branches/${branch}`], []),
  ];
}
