import type { GapRule } from './types.js';

/**
 * The rules whose gaps stop an agent from merging on its own: a gap of one of them, recorded after the plan was
 * approved, is something the owner must have seen first (the merge goes to the owner instead). They are the rules
 * that break a hard rule of the kit: a bypassed check, a force push or `rm -rf`, a merge the agent was not to make,
 * another AI CLI, a changed mode, a spoofed hook, a removed kit, a pruned worktree, or work before the plan was
 * approved. The rules that only warn (a gate not passed, a subagent role or tier, a protected path, no task, a task
 * that is done or not started, a PR head that changed) do not stop it: the gates look at those themselves.
 */
export const UNSAFE_GAP_RULES: ReadonlySet<GapRule> = new Set<GapRule>([
  'no-verify',
  'force-push',
  'rm-rf',
  'admin-merge',
  'api-merge',
  'agent-merge',
  'plan-not-approved',
  'ai-cli',
  'mode-change',
  'hook-spoof',
  'kit-removal',
  'worktree-prune',
]);
