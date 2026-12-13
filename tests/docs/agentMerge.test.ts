import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Command } from 'commander';
import { describe, expect, it } from 'vitest';
import { buildProgram } from '../../src/cli.js';
import { loadConfigFromString } from '../../src/config/schema.js';
import { UNSAFE_GAP_RULES } from '../../src/core/mergeGates.js';
import { shellViolations } from '../../src/hooks/shell.js';
import { MERGE_GITHUB_IDS } from '../../src/install/doctor/merge.js';
import { isQueueableArgv } from '../../src/outbox/outbox.js';

/**
 * The documents of agent merges (#48): `merge_policy: agent_when_green`, `sdlc merge`, review and security evidence,
 * `sdlc task block`, the hook rule `agent-merge`, the doctor checks and the limits. The words they quote come from the
 * code, so a rename in the code fails here instead of leaving the guide behind.
 */

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
/** The text of a file in the repository; empty when it does not exist (a test then says so). */
const read = (name: string): string => (existsSync(join(root, name)) ? readFileSync(join(root, name), 'utf8') : '');

const configuration = read('docs/guide/configuration.md');
const control = read('docs/guide/control-and-safety.md');
const lifecycle = read('docs/guide/task-lifecycle.md');
const cliReference = read('docs/guide/cli-reference.md');
const howItWorks = read('docs/guide/how-it-works.md');
const board = read('docs/guide/board.md');
const threatModel = read('docs/threat-model.md');
const readme = read('README.md');
const install = read('INSTALL.md');
const changelog = read('CHANGELOG.md');

/** The text of the `## <heading>` section up to the next `## ` heading; empty when there is none. */
function section(text: string, heading: string, level = '##'): string {
  const marker = `\n${level} ${heading}\n`;
  const start = text.indexOf(marker);
  if (start < 0) return '';
  const rest = text.slice(start + 1);
  const next = new RegExp(`\\n#{1,${level.length}} `).exec(rest.slice(marker.length - 1));
  return next === null ? rest : rest.slice(0, marker.length - 1 + next.index);
}

/** The `## [0.6.0]` section of the changelog, the release that shipped the agent merges. */
function unreleased(): string {
  const start = changelog.indexOf('## [0.6.0] ');
  if (start < 0) return '';
  const end = changelog.indexOf('\n## [', start + 1);
  return end < 0 ? changelog.slice(start) : changelog.slice(start, end);
}

/** The anchor GitHub gives a heading. */
const slug = (heading: string): string =>
  heading
    .replace(/^#+ /, '')
    .toLowerCase()
    .replace(/[^a-z0-9 _-]/g, '')
    .replace(/ /g, '-');

const anchorsOf = (text: string): Set<string> =>
  new Set(
    text
      .split('\n')
      .filter(line => /^#{1,6} /.test(line))
      .map(slug),
  );

const program = buildProgram();
const commandPath = (...names: string[]): Command | undefined => {
  let found: Command | undefined = program;
  for (const name of names) found = found?.commands.find(command => command.name() === name);
  return found;
};
const optionsOf = (command: Command | undefined): string[] =>
  (command?.options ?? []).flatMap(option => (option.long === undefined ? [] : [option.long]));

/** A config that loads with nothing but what the schema requires, plus `extra` lines. */
const configWith = (extra: string): string =>
  [
    'version: 1',
    'harnesses: [claude]',
    'mode: observe',
    'github: { repo: owner/name, default_branch: main, project: { owner: owner, owner_type: org } }',
    'owners: [owner-login]',
    'task_types: { enabled: [tooling] }',
    extra,
  ].join('\n');

describe('the configuration page', () => {
  it('names the policy, the merge block, its two lists and the gate it needs', () => {
    for (const term of ['agent_when_green', 'merge.risk_paths', 'merge.security_paths', 'quality_gate']) {
      expect(configuration, term).toContain(term);
    }
    expect(configuration).toContain('merge_policy: owner_only       # owner_only | agent_on_request | agent_when_green');
    expect(configuration).toContain('### `merge`');
  });

  it('gives a merge block that loads, and quotes the two config errors as the code words them', () => {
    const block = section(configuration, '`merge`', '###');
    const example = [...block.matchAll(/^```yaml\n([\s\S]*?)^```[ \t]*$/gm)].map(match => match[1] ?? '')[0] ?? '';
    expect(example).toContain('merge_policy: agent_when_green');
    const cfg = loadConfigFromString(configWith(example));
    expect(cfg.mergePolicy).toBe('agent_when_green');
    expect(cfg.merge?.riskPaths.length).toBeGreaterThan(0);
    expect(cfg.merge?.securityPaths.length).toBeGreaterThan(0);

    const onlyWith = 'the merge block is only allowed with merge_policy: agent_when_green';
    expect(() => loadConfigFromString(configWith('quality_gate: [npm test]\nmerge: { risk_paths: [a] }'))).toThrow(onlyWith);
    expect(configuration).toContain(onlyWith);
    const needsGate = 'merge_policy agent_when_green needs a non-empty quality_gate';
    expect(() => loadConfigFromString(configWith('merge_policy: agent_when_green'))).toThrow(needsGate);
    expect(configuration).toContain(needsGate);
    // A bare `merge:` is null, which the schema refuses; `merge: {}` is the smallest block.
    expect(() => loadConfigFromString(configWith('merge_policy: agent_when_green\nquality_gate: [npm test]\nmerge:'))).toThrow();
    expect(() => loadConfigFromString(configWith('merge_policy: agent_when_green\nquality_gate: [npm test]\nmerge: {}'))).not.toThrow();
    expect(block).toContain('merge: {}');
  });

  it('says that kit_ref must point at the release that adds the policy before a config uses it', () => {
    const policy = section(configuration, '`merge_policy`', '###');
    expect(policy).toContain('kit_ref');
    expect(policy).toContain('refuses the config');
    expect(configuration).toContain('| `merge_policy` or `merge` changed |');
  });

  it('says what stays with the repository settings and which paths belong on risk_paths', () => {
    const block = section(configuration, '`merge`', '###');
    for (const term of ['Allow auto-merge', 'required status check', '.github/workflows/**', 'sdlc doctor']) expect(block, term).toContain(term);
  });
});

describe('Agent merges, in control and safety', () => {
  const agentMerges = section(control, 'Agent merges');

  it('is a section of its own, with the words of the guarantees', () => {
    expect(agentMerges.length).toBeGreaterThan(3000);
    for (const term of ['expectedHeadOid', 'merge-head-changed', 'agent-merge', 'gh pr merge --disable-auto', 'observe']) {
      expect(agentMerges, term).toContain(term);
    }
  });

  it('lists the six gates, the settings check and what only the owner clears', () => {
    for (const term of [
      '`sdlc gate run --task <issue>`',
      '`sdlc evidence add <issue> --kind review --pr <n> --ref <link>`',
      '`--kind security`',
      'merge.security_paths',
      'merge.risk_paths',
      "plan's `touch` list",
      'unsafe gap',
      'required status check',
      'Allow auto-merge',
      'writes nothing',
      'exits 0',
      'exits 1',
      'Verdict: ready',
      'Verdict: changes',
      'sdlc-execution',
      'sdlc task block',
      'a reviewer that wrote none of the code',
    ]) {
      expect(agentMerges, term).toContain(term);
    }
  });

  it('names every rule whose gap sends a merge to the owner, as the code has them, and the rules that do not', () => {
    for (const rule of UNSAFE_GAP_RULES) expect(agentMerges, rule).toContain(`\`${rule}\``);
    expect(UNSAFE_GAP_RULES.size).toBe(12);
    for (const rule of ['gate-not-passed', 'subagent-tier', 'protected-path']) expect(agentMerges, rule).toContain(`\`${rule}\``);
    expect(agentMerges).toContain('timestamp cannot be parsed');
  });

  it('names the doctor checks of the policy, the ones that read GitHub and the one that reads the config', () => {
    for (const id of [...MERGE_GITHUB_IDS, 'merge.quality']) {
      expect(agentMerges, id).toContain(`\`${id}\``);
      expect(install, id).toContain(`\`${id}\``);
    }
  });

  it('says observe does not soften sdlc merge, and a push after it is recorded and not stopped', () => {
    expect(agentMerges).toContain('Observe mode does not soften `sdlc merge`');
    expect(agentMerges).toContain('Push nothing after `sdlc merge`');
    expect(agentMerges).toContain('code was pushed after the gates');
  });

  it('says a release PR and a PR with a risk path are the owner merge, and that the settings are only reported', () => {
    expect(agentMerges).toContain('A release PR is always the owner');
    expect(agentMerges).toContain('The kit changes none of these settings');
  });

  it('states the hook rule per policy as the shell rules decide it', () => {
    const rulesOf = (command: string, policy: 'owner_only' | 'agent_on_request' | 'agent_when_green'): string[] =>
      shellViolations(command, policy).map(violation => violation.rule);
    for (const policy of ['owner_only', 'agent_when_green'] as const) {
      expect(rulesOf('gh pr merge 12 --auto', policy)).toEqual(['agent-merge']);
      expect(rulesOf('gh pr -R o/r merge 12', policy)).toEqual(['agent-merge']);
      expect(rulesOf('gh pr merge 12 --subject --disable-auto', policy)).toEqual(['agent-merge']);
      expect(rulesOf('gh pr merge --disable-auto 12', policy)).toEqual([]);
      expect(rulesOf('gh pr merge 12 --admin', policy)).toEqual(['admin-merge', 'agent-merge']);
      expect(rulesOf('gh pr merge 12 --admin --disable-auto', policy)).toEqual(['admin-merge']);
    }
    expect(rulesOf('gh pr merge 12', 'agent_on_request')).toEqual([]);
    expect(rulesOf('gh pr merge 12 --admin', 'agent_on_request')).toEqual(['admin-merge']);
    expect(rulesOf('gh api -X PUT repos/o/r/pulls/12/merge', 'agent_when_green')).toEqual(['api-merge']);
    for (const term of ['`gh pr -R <owner>/<repo> merge 12`', 'owner_only', 'agent_on_request', 'agent_when_green', '`admin-merge`', '`api-merge`']) {
      expect(agentMerges, term).toContain(term);
    }
    expect(agentMerges).toContain('does not count as `--disable-auto`');
  });

  it('is in the hook list and the table of what stays with the owner, and says where the policy is read from', () => {
    const hooks = section(control, 'What the harness hooks check');
    expect(hooks).toContain('`agent-merge`');
    expect(hooks).toContain('gh pr merge --disable-auto');
    expect(section(control, 'What stays with you')).toContain('agent_when_green');
    expect(control).toContain('The harness hooks read the mode and the merge policy from the main checkout');
  });

  it('gives the limits plainly: a record is not proof, and a gap must be in the state comment', () => {
    for (const term of ['not proof', '`sdlc sync`', '20 newest']) expect(agentMerges, term).toContain(term);
  });
});

describe('the task lifecycle page', () => {
  it('describes the agent merge route and sdlc task block, and links the section that exists', () => {
    expect(lifecycle).toContain('sdlc task block');
    expect(lifecycle).toContain('agent_when_green');
    expect(lifecycle).toContain('sdlc merge');
    expect(lifecycle).toContain('--status in_progress --waiting-on agent');
    expect(lifecycle).toContain('(control-and-safety.md#agent-merges)');
    expect(anchorsOf(control).has('agent-merges')).toBe(true);
  });
});

describe('the CLI reference', () => {
  it('lists sdlc merge, sdlc task block and the two new evidence kinds, and names their options as the program has them', () => {
    for (const term of ['sdlc merge <issue> --pr <n>', 'sdlc task block <issue> --question', '--kind review', '--kind security']) {
      expect(cliReference, term).toContain(term);
    }
    expect(optionsOf(commandPath('merge'))).toEqual(expect.arrayContaining(['--pr', '--json']));
    expect(optionsOf(commandPath('task', 'block'))).toEqual(expect.arrayContaining(['--question']));
    expect(optionsOf(commandPath('evidence', 'add'))).toEqual(expect.arrayContaining(['--kind', '--ref', '--pr']));
    expect(cliReference).toContain('`merge <issue> --pr <n> [--json]`');
    expect(cliReference).toContain('`task block <issue> --question "<q>"`');
  });

  it('says what reconcile records for agent merges, and what is never queued', () => {
    expect(cliReference).toContain('`gap_recorded`');
    expect(cliReference).toContain('merge-head-changed');
    expect(cliReference).toContain('`merge`, `task block` and `evidence add --pr`');
    expect(isQueueableArgv(['merge', '1', '--pr', '2'])).toBe(false);
    expect(isQueueableArgv(['task', 'block', '1', '--question', 'why'])).toBe(false);
    expect(isQueueableArgv(['evidence', 'add', '1', '--kind', 'review', '--pr', '2', '--ref', 'x'])).toBe(false);
    expect(isQueueableArgv(['evidence', 'add', '1', '--kind', 'backup', '--ref', 'x'])).toBe(true);
  });

  it('lists the doctor checks of the policy', () => {
    for (const id of [...MERGE_GITHUB_IDS, 'merge.quality']) expect(cliReference, id).toContain(id);
  });
});

describe('every sdlc merge, task block and evidence add in the guide uses options the program has', () => {
  const pages: Array<[string, string]> = [
    ['docs/guide/configuration.md', configuration],
    ['docs/guide/control-and-safety.md', control],
    ['docs/guide/task-lifecycle.md', lifecycle],
    ['docs/guide/cli-reference.md', cliReference],
    ['docs/threat-model.md', threatModel],
    ['CHANGELOG.md', unreleased()],
  ];
  const known: Array<[RegExp, Command | undefined]> = [
    [/\bsdlc merge\b/, commandPath('merge')],
    [/\bsdlc task block\b/, commandPath('task', 'block')],
    [/\bsdlc evidence add\b/, commandPath('evidence', 'add')],
  ];

  it.each(pages)('%s', (_name, text) => {
    const spans = [...text.matchAll(/`([^`\n]+)`/g)].map(match => match[1] ?? '');
    let seen = 0;
    for (const span of spans) {
      for (const [pattern, command] of known) {
        if (!pattern.test(span)) continue;
        seen += 1;
        for (const flag of span.matchAll(/(?<![\w-])(--[a-z][a-z-]*)/g)) {
          expect([...optionsOf(command), '--help'], `${flag[1]} in ${span}`).toContain(flag[1]);
        }
      }
    }
    expect(seen, 'mentions').toBeGreaterThan(0);
  });
});

describe('links between the guide pages that this change adds', () => {
  it.each([
    ['docs/guide/task-lifecycle.md', lifecycle],
    ['docs/guide/configuration.md', configuration],
    ['docs/guide/cli-reference.md', cliReference],
  ])('%s points at headings that exist', (_name, text) => {
    const pages: Record<string, string> = {
      'control-and-safety.md': control,
      'configuration.md': configuration,
      'task-lifecycle.md': lifecycle,
      'cli-reference.md': cliReference,
      'board.md': board,
    };
    for (const [, page, anchor] of text.matchAll(/\]\(([a-z-]+\.md)#([^)]+)\)/g)) {
      const target = pages[page ?? ''];
      if (target === undefined) continue;
      expect(anchorsOf(target).has(anchor ?? ''), `${page}#${anchor}`).toBe(true);
    }
  });
});

describe('the lists of what is never queued, and the policy the hooks read', () => {
  it('how-it-works, the README, INSTALL.md and the threat model say merge, task block and evidence add --pr are never queued', () => {
    for (const [name, text] of [
      ['docs/guide/how-it-works.md', howItWorks],
      ['README.md', readme],
      ['INSTALL.md', install],
      ['docs/threat-model.md', threatModel],
    ] as const) {
      expect(text, `${name}: merge`).toContain('`merge`');
      expect(text, `${name}: task block`).toContain('`task block`');
      expect(text, `${name}: evidence add --pr`).toContain('`evidence add --pr`');
    }
  });

  it('the README, control and safety, INSTALL.md and the threat model say the hooks read the policy like the mode', () => {
    expect(readme).toContain('read the mode and the merge policy from the main checkout');
    expect(control).toContain('read the mode and the merge policy from the main checkout');
    expect(install).toContain('`mode` and `merge_policy`, and nothing else');
    expect(threatModel).toContain('**The mode and the merge policy come from the main checkout, for the harness hooks only.**');
  });
});

describe('README and INSTALL.md', () => {
  it('the README ends a block with a checkpoint that also says who the task waits on', () => {
    expect(readme).toContain('`sdlc task checkpoint <issue> --status in_progress --waiting-on agent`');
    expect(readme).not.toContain('or `sdlc task checkpoint --status in_progress`, ends the block');
  });

  it('the README says what sdlc merge does, what evidence add takes and what reconcile records', () => {
    const merge = readme.split('\n').find(line => line.startsWith('- `sdlc merge ')) ?? '';
    for (const term of ['agent_when_green', 'expectedHeadOid', 'owner', 'exits 1']) expect(merge, term).toContain(term);
    const evidence = readme.split('\n').find(line => line.startsWith('- `sdlc evidence add`')) ?? '';
    for (const term of ['review', 'security', '--pr']) expect(evidence, term).toContain(term);
    expect(readme).toContain('`gap_recorded`');
    expect(readme).toContain('`agent-merge`');
  });

  it('INSTALL.md asks the merge policy question with the third value, and the doctor checks of it', () => {
    const question = section(install, '7. Merge policy', '####');
    for (const term of ['Key `merge_policy`', '`owner_only`', '`agent_on_request`', '`agent_when_green`', '`merge.risk_paths`', 'Allow auto-merge', 'kit_ref']) {
      expect(question, term).toContain(term);
    }
    expect(install).toContain('merge_policy: owner_only      # owner_only | agent_on_request | agent_when_green');
  });
});

describe('the threat model', () => {
  it('states what agent merges guarantee and what they do not, in numbered limits after item 32', () => {
    const limits = section(threatModel, 'Limits added with agent merges', '###');
    expect(limits.length).toBeGreaterThan(1500);
    const numbers = [...limits.matchAll(/^(\d+)\. \*\*/gm)].map(match => Number(match[1]));
    expect(numbers[0]).toBe(33);
    expect(numbers).toEqual(numbers.map((_, index) => 33 + index));
    for (const term of ['not proof', 'merge-head-changed', '20 newest', 'required status check', 'risk_paths']) expect(limits, term).toContain(term);
  });

  it('no longer says that gh pr merge --auto is outside the rules', () => {
    expect(threatModel).not.toContain('`gh pr merge --auto` (without `--admin`), which waits');
    expect(threatModel).toContain('`agent-merge`');
  });
});

describe('the changelog', () => {
  const entries = unreleased();

  it('has the agent merges entries under 0.6.0', () => {
    expect(entries.length).toBeGreaterThan(3000);
    for (const term of ['#48', 'sdlc merge', 'agent_when_green']) expect(entries, term).toContain(term);
  });

  it('names each user-visible change once, in the words of the code', () => {
    for (const term of [
      '`merge_policy: agent_when_green`',
      '`merge.risk_paths`',
      '`merge.security_paths`',
      '`sdlc merge <issue> --pr <n>`',
      '`expectedHeadOid`',
      '`sdlc evidence add <issue> --kind review|security --pr <n> --ref <ref>`',
      '`sdlc task block <issue> --question',
      '`agent-merge`',
      '`gh pr merge --disable-auto`',
      '`merge.protection`',
      '`merge.requiredChecks`',
      '`merge.autoMerge`',
      '`merge.quality`',
      '`merge-head-changed`',
      '`gap_recorded`',
      '`sdlc-execution`',
      '`Verdict: ready`',
    ]) {
      expect(entries, term).toContain(term);
    }
    for (const rule of UNSAFE_GAP_RULES) expect(entries, rule).toContain(`\`${rule}\``);
  });

  it('puts the change of the default policy under Changed, and keeps the older entries', () => {
    const changed = section(entries, 'Changed', '###');
    expect(changed).toContain('`owner_only`');
    expect(changed).toContain('`agent-merge`');
    expect(entries).toContain('#44');
  });
});

describe('release PRs, deploys on merge and the wording of the gates', () => {
  const agentMerges = section(control, 'Agent merges');
  const entries = unreleased();

  it('says `sdlc merge` always leaves a release PR to the owner, even one edited to look like a task PR', () => {
    expect(lifecycle).not.toContain('and always for a release PR');
    expect(lifecycle).toContain('A release PR is a different case: `sdlc merge` always leaves it to you');
    expect(agentMerges).toContain('A PR whose body starts with `Release: v`');
    expect(agentMerges).toContain('head branch starts with `release/v`');
    expect(entries).toContain('is the owner\'s merge even when an agent has added `Related to` and `Scope:` to it');
    expect(entries).toContain('a release PR is never theirs to merge');
    for (const [name, text] of [
      ['configuration', configuration],
      ['control-and-safety', control],
      ['threat-model', threatModel],
    ] as const) {
      expect(text, name).not.toMatch(/release PR, a PR (that touches|on) a risk path/);
      expect(text, name).not.toContain('which `sdlc merge` never handles');
      expect(text, name).toMatch(/which `sdlc merge` always leaves to (you|the owner)/);
    }
  });

  it('says sdlc merge reads the policy and the paths from the default branch, and refuses --config', () => {
    for (const [name, text] of [
      ['control-and-safety', agentMerges],
      ['configuration', section(configuration, '`merge_policy`', '###')],
      ['cli-reference', cliReference],
      ['threat-model', threatModel],
      ['README', readme],
      ['CHANGELOG', entries],
    ] as const) {
      expect(text, name).toContain('on the default branch');
      expect(text, name).toContain('--config');
    }
    expect(agentMerges).toContain('not from the checkout');
  });

  it('names the files that are always the owner\'s merge', () => {
    for (const [name, text] of [
      ['control-and-safety', agentMerges],
      ['configuration', configuration],
      ['cli-reference', cliReference],
      ['threat-model', threatModel],
      ['CHANGELOG', entries],
    ] as const) {
      for (const path of ['sdlc.config.yaml', '.sdlc/', '.github/workflows/']) expect(text, `${name}: ${path}`).toContain(path);
    }
    expect(agentMerges).toContain('`.sdlc/agents/custom/`');
  });

  it('does not say a merge deploys nothing or reaches nobody, and says where it does deploy', () => {
    expect(agentMerges).not.toContain('nothing reaches users without your confirmation');
    expect(lifecycle).not.toContain('Nothing is deployed and no release is made until you confirm it');
    for (const [name, text] of [
      ['control-and-safety', agentMerges],
      ['task-lifecycle', lifecycle],
      ['configuration', configuration],
      ['threat-model', threatModel],
    ] as const) {
      expect(text, name).toContain('where a merge is not itself a deploy');
      expect(text, name).toContain('`deploy.via: actions` with a workflow that runs on `push`');
    }
    expect(agentMerges).toContain('but that is an instruction, and the merge is GitHub');
    expect(section(control, 'What stays with you')).toContain('deploys when GitHub merges the PR');
    expect(lifecycle).toContain('That is an instruction, not a lock.');
    expect(entries).toContain('deploys when GitHub merges the PR');
    expect(readme).toContain('where a merge is not itself a deploy');
    expect(read('docs/guide/index.md')).toContain('where a merge is not itself a deploy');
  });

  it('lists the deploy on merge among the limits and the recommendations of the threat model', () => {
    const limits = section(threatModel, 'Limits added with agent merges', '###');
    const numbers = [...limits.matchAll(/^(\d+)\. \*\*/gm)].map(match => Number(match[1]));
    expect(numbers.at(-1)).toBe(37);
    expect(limits).toContain('37. **A merge can itself be a deploy.**');
    expect(limits).toContain('Only the instructions forbid an agent to deploy');
    expect(threatModel).toContain('items 33 to 37');
    expect(entries).toContain('the limits 33 to 37');
    expect(section(threatModel, 'Recommendations')).toContain('(37)');
  });

  it('names agent merges among the owner decisions and against the agent token advice', () => {
    expect(threatModel).toContain('merges (under `agent_when_green` an agent merges task PRs through `sdlc merge`');
    const recommendations = section(threatModel, 'Recommendations');
    expect(recommendations).toContain('this pulls against that policy');
    expect(recommendations).toContain('turn on auto-merge');
  });

  it('says which checks the merge adds to the handoff ones', () => {
    expect(agentMerges).toContain('plus that it is not merged yet and that it goes into the default branch');
    expect(entries).toContain('plus that it is not merged yet and aimed at the default branch');
  });

  it('says which gaps a hook refused and so do not count, and when the handoff warns about the gate', () => {
    expect(agentMerges).toContain(
      'A gap that a hook refused did not happen and does not count: that is every rule in `enforce`, and `hook-spoof` and `kit-removal` in both modes.',
    );
    expect(agentMerges).toContain('with a `quality` block, `sdlc review handoff` goes on with a warning');
  });

  it('says gate 6 refuses while gaps are in the local log and keeps the newest unsafe gap past the cap', () => {
    const old = 'as far as `sdlc sync` has written the gaps to the task';
    const now = 'it refuses while gaps of the task are only in the local log';
    for (const [name, text] of [
      ['control-and-safety', control],
      ['cli-reference', cliReference],
      ['README', readme],
      ['CHANGELOG', entries],
    ] as const) {
      expect(text, name).not.toContain(old);
    }
    for (const [name, text] of [
      ['cli-reference', cliReference],
      ['README', readme],
      ['CHANGELOG', entries],
    ] as const) {
      expect(text, name).toContain(now);
    }
    expect(agentMerges).toContain('are only in the local log: run "sdlc sync", then "sdlc merge" again');
    expect(agentMerges).toContain('`lastUnsafeGapAt`');
    expect(entries).toContain('`lastUnsafeGapAt`');
    const limits = section(threatModel, 'Limits added with agent merges', '###');
    expect(limits).toContain('`lastUnsafeGapAt`');
    expect(limits).not.toContain('`sdlc merge` does not run the sync, so a gap that is still only in the local log is not seen');
  });

  it('says what the gap `merge-head-changed` is written after, and how security evidence is recorded', () => {
    expect(threatModel).toContain('it is written after GitHub has merged, before the state records the merge');
    expect(agentMerges).toContain('leaves no critical or important finding open');
    expect(lifecycle).toContain('leaves no critical or important finding open');
    expect(cliReference).toContain('leaves no critical or important finding open');
    expect(entries).toContain('leaves no critical or important finding open');
  });
});
