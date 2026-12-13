import { typeRegistry, type Config, type Harness, type MergePolicy, type TargetConfig } from '../config/schema.js';
import type { OwnerAction } from '../core/ownerCommand.js';
import type { EndsOn, HandoffEvidenceKind } from '../core/types.js';
import { builtinRoles } from './agents.js';
import type { Change } from './changes.js';
import { parseFrontMatter } from './frontMatter.js';
import { renderTemplate } from './template.js';
import { loadTemplate } from './templates.js';
import { tomlMultilineString, tomlString } from './toml.js';

/** One enabled task type, ready for a template. */
export type RenderType = {
  id: string;
  label: string;
  endsOn: EndsOn;
  /** How the type ends, as a clause after "Ends when". */
  endsOnText: string;
  phases: string[];
  /** `intake → brainstorming → …` */
  phasesText: string;
  /** Evidence kinds required before review, in words (`backup and dry-run`); empty when none. */
  evidenceText: string;
};

/** One deployment target, ready for a template. */
export type RenderTarget = {
  name: string;
  environment: string;
  via: TargetConfig['deploy']['via'];
  /** How it deploys, in words: ``script `./deploy.sh` ``, ``Actions workflow `deploy.yml` ``, `manual`, `release`. */
  deployText: string;
};

/** One role of the agent library; `tier` is `deep`, `standard` or `fast`. */
export type RenderRole = { role: string; description: string; tier: string };

/** The merge policy and the configured merge paths, ready for a template: one switch for each policy. */
export type RenderMerge = {
  policy: MergePolicy;
  /** `owner_only`: only the owner merges. */
  ownerOnly: boolean;
  /** `agent_on_request`: an agent merges when the owner asks in the current turn. */
  onRequest: boolean;
  /** `agent_when_green`: an agent merges with `sdlc merge`, behind the recorded gates. */
  agentWhenGreen: boolean;
  /** `merge.risk_paths`: a PR touching one is the owner's merge. Empty without a `merge` block. */
  riskPaths: string[];
  /** `merge.security_paths`: a PR touching one needs a security review. Empty without a `merge` block. */
  securityPaths: string[];
};

/**
 * The one data object every template gets. Templates fail on a missing key, so every key a
 * template reads is defined here, even when empty.
 */
export type RenderData = {
  /** The normalised config: templates read e.g. `cfg.secrets.productionStore`. */
  cfg: Config;
  kit: { ref: string; npx: string };
  enforce: boolean;
  merge: RenderMerge;
  defaultBranch: string;
  types: RenderType[];
  /** The `production-data` task type is enabled. */
  productionData: boolean;
  /** A type that ends on a deploy (or a release) is enabled. */
  deployTypes: boolean;
  targets: RenderTarget[];
  qualityGate: string[];
  /** A `quality` block is configured: agents run `sdlc gate run`, and a review handoff needs a passed gate. */
  gateCommand: boolean;
  /** A `flow` block is configured: tasks can be filed to a backlog, and an approved plan is pulled. */
  flow: boolean;
  /** A `release` block is configured: `sdlc release plan` and `candidate` work, and the deployment manager role exists. */
  release: boolean;
  graphify: boolean;
  superpowers: boolean;
  contentLanguage: string;
  /** Which local-testing commands to show for `secrets.local_store`. */
  secrets: { localMacos: boolean; localLinux: boolean; localWindows: boolean; localOther: boolean };
  /** The role library, for the Roles section; the section is left out while it is empty. */
  roles: RenderRole[];
};

/** The kit's name on the npm registry. */
export const KIT_PACKAGE = 'agentic-sdlc-kit';
const KIT_REPOSITORY = 'github:SobSoft-s-r-o/agentic-sdlc-kit';
/** The kit's git repository, where a branch or commit `kit_ref` must exist (`doctor` checks it with `git ls-remote`). */
export const KIT_GIT_URL = 'https://github.com/SobSoft-s-r-o/agentic-sdlc-kit.git';

/** `v1.2.3` or `v1.2.3-rc.1`: a release tag. */
const RELEASE_TAG = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z.-]+)?$/;

/** The first version on the npm registry; `v0.1.0` and `v0.2.0` are git-only tags. */
const FIRST_NPM_VERSION: readonly [number, number, number] = [0, 3, 0];

/**
 * The npm version a release-tag `kit_ref` names (`v1.2.3` is `1.2.3`); `undefined` for a branch, a commit, anything
 * else, and a release tag below `v0.3.0`, which was never published (a prerelease sorts below its release, so
 * `v0.3.0-rc.1` is below it, and `v0.4.0-rc.1` is not).
 */
export function releaseVersion(ref: string): string | undefined {
  const match = RELEASE_TAG.exec(ref);
  if (match === null) return undefined;
  const core = [Number(match[1]), Number(match[2]), Number(match[3])];
  const prerelease = match[4] !== undefined;
  for (const [index, first] of FIRST_NPM_VERSION.entries()) {
    const part = core[index] ?? 0;
    if (part !== first) return part > first ? ref.slice(1) : undefined;
  }
  return prerelease ? undefined : ref.slice(1);
}

/** A release tag from before the registry (`v0.1.0`, `v0.2.0`): a version, but one that only exists as a git tag. */
export function isGitOnlyReleaseTag(ref: string): boolean {
  return RELEASE_TAG.test(ref) && releaseVersion(ref) === undefined;
}

/**
 * How the kit is run and installed for `kit_ref`. A release tag from `v0.3.0` on uses the registry (`agentic-sdlc-kit@1.2.3`),
 * so the install needs no build from git; a branch, a commit and the git-only tags (`v0.1.0`, `v0.2.0`) use the repository
 * (`github:...#<ref>`).
 */
export function kitCommand(ref: string): { npx: string; source: 'npm' | 'github' } {
  const version = releaseVersion(ref);
  const spec = version === undefined ? `${KIT_REPOSITORY}#${ref}` : `${KIT_PACKAGE}@${version}`;
  return { npx: `npx -y ${spec}`, source: version === undefined ? 'github' : 'npm' };
}

/** How each end condition reads after "Ends when". */
function endsOnText(endsOn: EndsOn, defaultBranch: string): string {
  switch (endsOn) {
    case 'deploy':
      return 'every declared target has a successful deployment containing the merge commit';
    case 'merge':
      return `the final PR is merged to \`${defaultBranch}\``;
    case 'owner_acceptance':
      return 'the owner accepts the published result (`/accept`)';
    case 'owner_confirmation':
      return 'the final PR is merged and the owner confirms they ran it (`/ran`)';
    case 'merge_or_acceptance':
      return `the final PR is merged to \`${defaultBranch}\`, or the owner accepts the attached result (\`/accept\`)`;
  }
}

const EVIDENCE_WORDS: Record<HandoffEvidenceKind, string> = { backup: 'backup', dry_run: 'dry-run' };

function deployText(target: TargetConfig): string {
  const { via, command, workflow } = target.deploy;
  switch (via) {
    case 'script':
      return command ? `script \`${command}\`` : 'script';
    case 'actions':
      return workflow ? `Actions workflow \`${workflow}\`` : 'GitHub Actions';
    case 'manual':
      return 'manual deployment';
    case 'release':
      return 'a GitHub Release';
  }
}

/** `auto` shows every OS keystore; the named stores show only theirs; anything else names a password-manager CLI. */
function secretFlags(localStore: string): RenderData['secrets'] {
  const auto = localStore === 'auto';
  const known = ['keychain', 'secret-service', 'wincred'].includes(localStore);
  return {
    localMacos: auto || localStore === 'keychain',
    localLinux: auto || localStore === 'secret-service',
    localWindows: auto || localStore === 'wincred',
    localOther: !auto && !known,
  };
}

/**
 * The data every template (instructions, skills, agents, GitHub files) is rendered with. `roles`
 * is the role library the block lists; it defaults to the built-in roles of `cfg` (the deployment manager
 * only with a `release` block), and a repository with custom roles passes `loadRoles(fs, cfg).roles`.
 * Pass `[]` to leave the Roles section out.
 */
export function renderData(cfg: Config, roles: readonly RenderRole[] = builtinRoles(cfg)): RenderData {
  const types = [...typeRegistry(cfg).values()].map(
    (def): RenderType => ({
      id: def.id,
      label: def.label,
      endsOn: def.endsOn,
      endsOnText: endsOnText(def.endsOn, cfg.github.defaultBranch),
      phases: [...def.phases],
      phasesText: def.phases.join(' → '),
      evidenceText: def.requiresBeforeReview.map(kind => EVIDENCE_WORDS[kind]).join(' and '),
    }),
  );
  return {
    cfg,
    kit: { ref: cfg.kitRef, npx: kitCommand(cfg.kitRef).npx },
    enforce: cfg.mode === 'enforce',
    merge: {
      policy: cfg.mergePolicy,
      ownerOnly: cfg.mergePolicy === 'owner_only',
      onRequest: cfg.mergePolicy === 'agent_on_request',
      agentWhenGreen: cfg.mergePolicy === 'agent_when_green',
      riskPaths: [...(cfg.merge?.riskPaths ?? [])],
      securityPaths: [...(cfg.merge?.securityPaths ?? [])],
    },
    defaultBranch: cfg.github.defaultBranch,
    types,
    productionData: types.some(type => type.id === 'production-data'),
    deployTypes: types.some(type => type.endsOn === 'deploy'),
    targets: cfg.targets.map(
      (target): RenderTarget => ({
        name: target.name,
        environment: target.environment,
        via: target.deploy.via,
        deployText: deployText(target),
      }),
    ),
    qualityGate: [...cfg.qualityGate],
    gateCommand: cfg.quality !== undefined,
    flow: cfg.flow !== undefined,
    release: cfg.release !== undefined,
    graphify: cfg.stack.graphify,
    superpowers: cfg.stack.superpowers,
    contentLanguage: cfg.contentLanguage,
    secrets: secretFlags(cfg.secrets.localStore),
    roles: roles.map(({ role, description, tier }): RenderRole => ({ role, description, tier })),
  };
}

/** Where each harness reads its project instructions. Codex and `agents-md` share `AGENTS.md`. */
const INSTRUCTION_FILE: Record<Harness, string> = {
  claude: 'CLAUDE.md',
  codex: 'AGENTS.md',
  gemini: 'GEMINI.md',
  'agents-md': 'AGENTS.md',
};

/** Where each harness loads skills from. Only Claude has its own directory. */
const SKILL_DIR: Record<Harness, string> = {
  claude: '.claude/skills',
  codex: '.agents/skills',
  gemini: '.agents/skills',
  'agents-md': '.agents/skills',
};

/** The skills the kit ships to every config; each is `templates/skills/sdlc-<name>/SKILL.md`. */
const SKILLS = ['sdlc-task-tracking', 'sdlc-delivery', 'sdlc-orientation'] as const;

/** The skill of a task that runs on its own: only with agent merges and a `flow` block (something to pull). */
const EXECUTION_SKILL = 'sdlc-execution';

function skillsFor(data: RenderData): string[] {
  return data.merge.agentWhenGreen && data.flow ? [...SKILLS, EXECUTION_SKILL] : [...SKILLS];
}

function renderSkill(name: string, data: RenderData): string {
  const text = renderTemplate(loadTemplate(`skills/${name}/SKILL.md`), data, `skills/${name}/SKILL.md`);
  // Codex needs both; a template that loses one must fail here, not in the owner's repository.
  const { data: header } = parseFrontMatter(text);
  if (header.name !== name || typeof header.description !== 'string' || header.description.trim() === '') {
    throw new Error(`skills/${name}/SKILL.md: front matter needs name "${name}" and a description`);
  }
  return text;
}

/** An owner command the kit registers in a harness, as the typed word `/<name>`. */
type OwnerCommandDef = {
  name: Exclude<OwnerAction, 'merge'>;
  /** What the harness shows next to the command. No `"` or `\`: the template puts it in double quotes. */
  description: string;
  /** `[issue]` for an optional task number, `<reason>` for the free text `/cancel` takes. */
  argumentHint: string;
  /** What the command means, in the first paragraph of its body. */
  summary: string;
};

/**
 * The owner commands whose typed line the prompt hook turns into a recorded decision (`parseOwnerCommand`). Claude Code
 * swallows an unregistered `/word` as "Unknown command" before any hook sees it, so each is registered as a skill the
 * model cannot invoke, and Gemini gets the same as a command. `/merge` stays a comment on a PR and is not one of them.
 */
const OWNER_COMMANDS: readonly OwnerCommandDef[] = [
  {
    name: 'approve',
    argumentHint: '[issue]',
    description:
      'Owner command: approve the result a task is waiting on, such as its design or its plan. Name the task with /approve 11.',
    summary:
      'The owner approves the result the task published and is waiting on. `/approve 11` names task 11; without a number the task of this session is meant.',
  },
  {
    name: 'accept',
    argumentHint: '[issue]',
    description:
      'Owner command: accept the published result of a task that ends on your acceptance. Name the task with /accept 11.',
    summary:
      'The owner accepts the published result of a task that ends on acceptance. `/accept 11` names task 11; without a number the task of this session is meant.',
  },
  {
    name: 'ran',
    argumentHint: '[issue]',
    description:
      'Owner command: confirm that you ran the script of a production-data task yourself. Name the task with /ran 11.',
    summary:
      'The owner confirms they ran the script of a production-data task. `/ran 11` names task 11; without a number the task of this session is meant.',
  },
  {
    name: 'cancel',
    argumentHint: '<reason>',
    description: 'Owner command: cancel the task of this session. Write the reason on the same line, after /cancel.',
    summary: 'The owner cancels the task of this session. The rest of the line is the reason, as in `/cancel superseded by the new design`.',
  },
];

/**
 * The first line of an owner command's skill body: the command and Claude Code's `$ARGUMENTS`. If the harness hands the
 * prompt hook the expanded skill instead of the typed line, its first line is still the owner's command line.
 */
const CLAUDE_COMMAND_LINE = /^\/[a-z]+ \$ARGUMENTS$/m;

/** `.claude/skills/<name>/SKILL.md` for Claude Code, `.gemini/commands/<name>.toml` for Gemini, nothing for the rest. */
function renderOwnerCommands(harness: Harness, data: RenderData): Change[] {
  if (harness !== 'claude' && harness !== 'gemini') return [];
  return OWNER_COMMANDS.map((def): Change => {
    const markdown = renderTemplate(
      loadTemplate('owner-commands/command.md'),
      { ...data, command: def },
      'owner-commands/command.md',
    );
    if (harness === 'claude') return { kind: 'file', path: `.claude/skills/${def.name}/SKILL.md`, content: markdown };
    // The prompt is the body of the skill, so both harnesses tell the agent the same thing; only the first line, the
    // command itself, takes the arguments in Gemini's form. Gemini puts `{{args}}` in raw, so the prompt hook reads the
    // same command line whether it sees what the owner typed or the expanded prompt.
    const body = parseFrontMatter(markdown).body.replace(CLAUDE_COMMAND_LINE, `/${def.name} {{args}}`);
    const command = {
      descriptionToml: tomlString(def.description),
      promptToml: tomlMultilineString(body),
    };
    return {
      kind: 'file',
      path: `.gemini/commands/${def.name}.toml`,
      content: renderTemplate(loadTemplate('owner-commands/command.toml'), { ...data, command }, 'owner-commands/command.toml'),
    };
  });
}

/**
 * The managed instruction block for `harness`'s instruction file, the three sdlc skills (and `sdlc-execution` with
 * agent merges and a `flow` block), and the owner commands of Claude Code and Gemini. The block does not depend on
 * the harness, so Codex and `agents-md` render the same `AGENTS.md` block and the same skills (the same paths and
 * text; deduplicate them by path). `_cfg` is part of the signature every renderer shares; the text comes from `data`.
 */
export function renderInstructions(_cfg: Config, harness: Harness, data: RenderData): Change[] {
  const block = renderTemplate(loadTemplate('instructions/block.md'), data, 'instructions/block.md');
  return [
    // The merge writes the markers around a body without trailing newlines.
    { kind: 'md-block', path: INSTRUCTION_FILE[harness], content: block.replace(/\n+$/, '') },
    ...skillsFor(data).map(
      (name): Change => ({ kind: 'file', path: `${SKILL_DIR[harness]}/${name}/SKILL.md`, content: renderSkill(name, data) }),
    ),
    ...renderOwnerCommands(harness, data),
  ];
}
