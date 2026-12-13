import type { Command } from 'commander';
import { describe, expect, it } from 'vitest';
import { buildProgram } from '../../src/cli.js';
import { loadConfigFromString, type Config, type Harness } from '../../src/config/schema.js';
import { applyPlan, planApply, planUninstall } from '../../src/install/apply.js';
import { readManifest } from '../../src/install/manifest.js';
import type { Change, MdBlockChange } from '../../src/render/changes.js';
import { parseFrontMatter } from '../../src/render/frontMatter.js';
import {
  KIT_PACKAGE,
  kitCommand,
  renderData,
  renderInstructions,
  type RenderData,
  type RenderRole,
} from '../../src/render/instructions.js';
import { expectGolden } from '../support/golden.js';
import { memoryFs } from '../support/memoryFs.js';

const HEADER = `
version: 1
harnesses: [claude, codex, gemini, agents-md]
mode: enforce
github:
  repo: acme/shop
  default_branch: main
  project: { owner: acme, owner_type: org, number: 7 }
owners: [shop-owner, shop-lead]
kit_ref: v1.2.3
`;

const FULL = `${HEADER}
content_language: en
quality_gate: ["npm test", "npm run lint"]
task_types:
  enabled: [feature, bugfix, tooling, analysis, production-data, artifact, spike]
  custom:
    - id: infra-change
      label: Infra change
      phases: [intake, brainstorming, planning, implementation, review, delivery]
      ends_on: deploy
      requires_before_review: [backup]
      targets_required: true
targets:
  - name: web
    environment: production-web
    deploy: { via: actions, workflow: .github/workflows/deploy-web.yml }
    paths: ["apps/web/**"]
  - name: api
    deploy: { via: script, command: "./scripts/deploy-api.sh" }
    paths: ["apps/api/**"]
stack: { superpowers: true, graphify: true }
`;

const MINIMAL = `${HEADER.replace('mode: enforce', 'mode: observe')}
task_types: { enabled: [tooling] }
stack: { superpowers: false, graphify: false }
`;

/** A `quality` block: the text that turns the scoped gate on for `full()` and `minimal()`. */
const QUALITY = '\nquality:\n  scopes:\n    - name: core\n      paths: ["src/**"]\n      unit: [npm test]\n';

/** A `flow` block: the text that turns on the backlog, Ready and the pull for `full()` and `minimal()`. */
const FLOW = '\nflow:\n  wip:\n    in_progress: 3\n';

/** `merge_policy: agent_when_green` with both path lists: the text that turns on the agent merge text for `full()` and `minimal()`. */
const AGENT = '\nmerge_policy: agent_when_green\nmerge:\n  risk_paths: ["infra/**"]\n  security_paths: ["src/auth/**"]\n';

/** A `release` block: the text that turns on the release section and the `deployment-manager` role for `full()` and `minimal()`. */
const RELEASE = '\nrelease:\n  setup: ["npm ci"]\n';

const HARNESSES: Harness[] = ['claude', 'codex', 'gemini', 'agents-md'];
const SKILLS = ['sdlc-task-tracking', 'sdlc-delivery', 'sdlc-orientation'] as const;
const OWNER_COMMANDS = ['approve', 'accept', 'ran', 'cancel'] as const;
const INSTRUCTION_FILE: Record<Harness, string> = {
  claude: 'CLAUDE.md',
  codex: 'AGENTS.md',
  gemini: 'GEMINI.md',
  'agents-md': 'AGENTS.md',
};
const SKILL_DIR: Record<Harness, string> = {
  claude: '.claude/skills',
  codex: '.agents/skills',
  gemini: '.agents/skills',
  'agents-md': '.agents/skills',
};

const TOML_ESCAPES: Record<string, string> = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', '"': '"', '\\': '\\' };

/** The string between the delimiters of a basic TOML string, with its escapes decoded. */
function decodeToml(inner: string): string {
  return inner.replace(/\\(u[0-9A-Fa-f]{4}|.)/g, (_, escape: string) =>
    escape.startsWith('u') && escape.length === 5 ? String.fromCharCode(parseInt(escape.slice(1), 16)) : (TOML_ESCAPES[escape] ?? escape),
  );
}

/**
 * Reads a file of `key = "one line"` and `key = \"\"\"` multi-line strings, the two forms the owner command
 * files use; anything else on a line is an error, so a stray line cannot hide in the output.
 */
function parseToml(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  let rest = text;
  while (rest !== '') {
    const multi = /^(\w+) = \"\"\"\n([\s\S]*?)\"\"\"\n/.exec(rest);
    const single = /^(\w+) = "((?:[^"\\\n]|\\.)*)"\n/.exec(rest);
    const match = multi ?? single;
    if (match === null) throw new Error(`not TOML the test can read: ${JSON.stringify(rest.slice(0, 60))}`);
    out[match[1]!] = decodeToml(match[2]!);
    rest = rest.slice(match[0].length);
  }
  return out;
}

const full = (extra = ''): Config => loadConfigFromString(`${FULL}${extra}`);
const minimal = (extra = ''): Config => loadConfigFromString(`${MINIMAL}${extra}`);

const changesFor = (cfg: Config, harness: Harness, data: RenderData = renderData(cfg)): Change[] =>
  renderInstructions(cfg, harness, data);

function block(changes: Change[]): MdBlockChange {
  const blocks = changes.filter((c): c is MdBlockChange => c.kind === 'md-block');
  expect(blocks).toHaveLength(1);
  return blocks[0]!;
}

const blockText = (cfg: Config, harness: Harness = 'claude'): string => block(changesFor(cfg, harness)).content;

const files = (changes: Change[]): Array<Extract<Change, { kind: 'file' }>> =>
  changes.filter((c): c is Extract<Change, { kind: 'file' }> => c.kind === 'file');

const ROLES: RenderRole[] = [
  'analyst',
  'architect',
  'developer',
  'tester',
  'reviewer',
  'final-reviewer',
  'security-reviewer',
  'diagnostician',
  'release-manager',
  'docs-writer',
  'scout',
].map(role => ({ role, description: `Does the ${role} part of the work, and reports back in one line.`, tier: 'standard' }));

const GITHUB_KIT = 'github:SobSoft-s-r-o/agentic-sdlc-kit';

describe('kitCommand', () => {
  it('names the package', () => {
    expect(KIT_PACKAGE).toBe('agentic-sdlc-kit');
  });

  it.each([
    { ref: 'v0.3.0', source: 'npm', spec: 'agentic-sdlc-kit@0.3.0' },
    { ref: 'v1.0.0-rc.1', source: 'npm', spec: 'agentic-sdlc-kit@1.0.0-rc.1' },
    { ref: 'v12.34.56', source: 'npm', spec: 'agentic-sdlc-kit@12.34.56' },
    { ref: 'v0.4.0-rc.1', source: 'npm', spec: 'agentic-sdlc-kit@0.4.0-rc.1' },
    { ref: 'v0.10.0', source: 'npm', spec: 'agentic-sdlc-kit@0.10.0' },
    // v0.1.0 and v0.2.0 are git-only tags, never on npm: they keep the github form. So does a prerelease of v0.3.0, which sorts before it.
    { ref: 'v0.1.0', source: 'github', spec: `${GITHUB_KIT}#v0.1.0` },
    { ref: 'v0.2.0', source: 'github', spec: `${GITHUB_KIT}#v0.2.0` },
    { ref: 'v0.2.99', source: 'github', spec: `${GITHUB_KIT}#v0.2.99` },
    { ref: 'v0.2.0-rc.1', source: 'github', spec: `${GITHUB_KIT}#v0.2.0-rc.1` },
    { ref: 'v0.3.0-rc.1', source: 'github', spec: `${GITHUB_KIT}#v0.3.0-rc.1` },
    { ref: 'main', source: 'github', spec: `${GITHUB_KIT}#main` },
    { ref: 'release/x', source: 'github', spec: `${GITHUB_KIT}#release/x` },
    { ref: '0123456789abcdef0123456789abcdef01234567', source: 'github', spec: `${GITHUB_KIT}#0123456789abcdef0123456789abcdef01234567` },
    { ref: '0.3.0', source: 'github', spec: `${GITHUB_KIT}#0.3.0` },
    { ref: 'v00.3.0', source: 'github', spec: `${GITHUB_KIT}#v00.3.0` },
    { ref: 'v0.3', source: 'github', spec: `${GITHUB_KIT}#v0.3` },
    { ref: 'v0.3.0.1', source: 'github', spec: `${GITHUB_KIT}#v0.3.0.1` },
    { ref: 'v0.3.0/evil', source: 'github', spec: `${GITHUB_KIT}#v0.3.0/evil` },
  ] as const)('kitCommand picks the source: $ref is $source', ({ ref, source, spec }) => {
    expect(kitCommand(ref)).toEqual({ npx: `npx -y ${spec}`, source });
  });
});

describe('renderData', () => {
  it('renders a branch or a commit as the github form of the kit command', () => {
    const data = renderData(loadConfigFromString(FULL.replace('kit_ref: v1.2.3', 'kit_ref: release/2.0')));
    expect(data.kit).toEqual({ ref: 'release/2.0', npx: 'npx -y github:SobSoft-s-r-o/agentic-sdlc-kit#release/2.0' });
  });

  it('carries the config, the kit reference and the switches', () => {
    const cfg = full();
    const data = renderData(cfg);
    expect(data.cfg).toBe(cfg);
    expect(data.kit).toEqual({ ref: 'v1.2.3', npx: 'npx -y agentic-sdlc-kit@1.2.3' });
    expect(data.enforce).toBe(true);
    expect(data.merge.ownerOnly).toBe(true);
    expect(data.graphify).toBe(true);
    expect(data.superpowers).toBe(true);
    expect(data.contentLanguage).toBe('en');
    expect(data.defaultBranch).toBe('main');
    expect(data.qualityGate).toEqual(['npm test', 'npm run lint']);
    expect(data.roles).toHaveLength(11);
    expect(renderData(cfg, []).roles).toEqual([]);

    const other = renderData(minimal('merge_policy: agent_on_request\ncontent_language: sk\n'));
    expect(other.enforce).toBe(false);
    expect(other.merge.ownerOnly).toBe(false);
    expect(other.graphify).toBe(false);
    expect(other.superpowers).toBe(false);
    expect(other.contentLanguage).toBe('sk');
    expect(other.qualityGate).toEqual([]);
  });

  it('describes the merge policy and the configured merge paths', () => {
    expect(renderData(full()).merge).toEqual({
      policy: 'owner_only',
      ownerOnly: true,
      onRequest: false,
      agentWhenGreen: false,
      riskPaths: [],
      securityPaths: [],
    });
    expect(renderData(full('merge_policy: agent_on_request\n')).merge).toEqual({
      policy: 'agent_on_request',
      ownerOnly: false,
      onRequest: true,
      agentWhenGreen: false,
      riskPaths: [],
      securityPaths: [],
    });
    expect(renderData(full(AGENT)).merge).toEqual({
      policy: 'agent_when_green',
      ownerOnly: false,
      onRequest: false,
      agentWhenGreen: true,
      riskPaths: ['infra/**'],
      securityPaths: ['src/auth/**'],
    });
    // Without a merge block the lists are empty.
    expect(renderData(full('merge_policy: agent_when_green\n')).merge).toMatchObject({ riskPaths: [], securityPaths: [] });
  });

  it('describes every enabled type, built-in and custom, with its phases and how it ends', () => {
    const { types } = renderData(full());
    expect(types.map(t => t.id)).toEqual([
      'feature',
      'bugfix',
      'tooling',
      'analysis',
      'production-data',
      'artifact',
      'spike',
      'infra-change',
    ]);
    const byId = Object.fromEntries(types.map(t => [t.id, t]));
    expect(byId.feature).toMatchObject({
      label: 'Feature',
      endsOn: 'deploy',
      phasesText: 'intake → brainstorming → planning → implementation → verification → review → delivery',
    });
    expect(byId.bugfix!.phasesText).toBe('intake → debugging → planning → implementation → verification → review → delivery');
    expect(byId.feature!.endsOnText).toMatch(/successful deployment/);
    expect(byId.tooling!.endsOnText).toMatch(/merged to `main`/);
    expect(byId.analysis!.endsOnText).toMatch(/\/accept/);
    expect(byId['production-data']!.endsOnText).toMatch(/\/ran/);
    expect(byId.artifact!.endsOnText).toMatch(/merged to `main`.*\/accept/);
    expect(byId.feature!.evidenceText).toBe('');
    expect(byId['production-data']!.evidenceText).toBe('backup and dry-run');
    expect(byId['infra-change']!.evidenceText).toBe('backup');
    expect(new Set(types.map(t => t.endsOnText)).size).toBe(5);
  });

  it('knows whether the production-data type is enabled', () => {
    expect(renderData(full()).productionData).toBe(true);
    expect(renderData(minimal()).productionData).toBe(false);
  });

  it('knows whether a type that ends on a deploy is enabled', () => {
    expect(renderData(full()).deployTypes).toBe(true);
    expect(renderData(minimal()).deployTypes).toBe(false);
  });

  it('sets gateCommand from the quality block', () => {
    expect(renderData(full(QUALITY)).gateCommand).toBe(true);
    expect(renderData(full()).gateCommand).toBe(false);
    // An empty block opts in too: the handoff check needs the block, not scopes.
    expect(renderData(full('quality: {}\n')).gateCommand).toBe(true);
  });

  it('sets release from the release block, and adds the deployment manager to the roles only with it', () => {
    expect(renderData(full(RELEASE)).release).toBe(true);
    expect(renderData(full()).release).toBe(false);
    expect(renderData(minimal('release: {}\n')).release).toBe(true);
    expect(renderData(full()).roles).toHaveLength(11);
    expect(renderData(full(RELEASE)).roles).toHaveLength(12);
    expect(renderData(full(RELEASE)).roles.map(r => r.role)).toContain('deployment-manager');
    expect(renderData(full()).roles.map(r => r.role)).not.toContain('deployment-manager');
    // A list passed in is used as it is, whatever the config says.
    expect(renderData(full(RELEASE), ROLES).roles).toHaveLength(11);
  });

  it('sets flow from the flow block', () => {
    expect(renderData(full(FLOW)).flow).toBe(true);
    expect(renderData(full()).flow).toBe(false);
    // An empty block opts in too: the commitment point needs the block, not a limit.
    expect(renderData(full('flow: {}\n')).flow).toBe(true);
  });

  it('lists the targets with their environment and how each deploys', () => {
    const { targets } = renderData(full());
    expect(targets).toEqual([
      { name: 'web', environment: 'production-web', via: 'actions', deployText: 'Actions workflow `.github/workflows/deploy-web.yml`' },
      { name: 'api', environment: 'production-api', via: 'script', deployText: 'script `./scripts/deploy-api.sh`' },
    ]);
    expect(renderData(minimal()).targets).toEqual([]);
  });

  it('says which OS keystore commands to show for secrets.local_store', () => {
    const flags = (store: string) => {
      const { secrets } = renderData(minimal(`secrets: { local_store: ${store} }\n`));
      return [secrets.localMacos, secrets.localLinux, secrets.localWindows, secrets.localOther];
    };
    expect(flags('auto')).toEqual([true, true, true, false]);
    expect(flags('keychain')).toEqual([true, false, false, false]);
    expect(flags('secret-service')).toEqual([false, true, false, false]);
    expect(flags('wincred')).toEqual([false, false, true, false]);
    expect(flags('op')).toEqual([false, false, false, true]);
  });
});

/** The sdlc skills among the files: the owner commands are skills of Claude Code too, but not these. */
const kitSkills = (changes: Change[]) => files(changes).filter(c => c.path.includes('/sdlc-'));

describe('renderInstructions: files and paths', () => {
  it.each(HARNESSES)('%s: one block in its instruction file and the three skills', harness => {
    const changes = changesFor(full(), harness);
    expect(changes.filter(c => c.kind === 'md-block').map(c => c.path)).toEqual([INSTRUCTION_FILE[harness]]);
    expect(kitSkills(changes).map(c => c.path)).toEqual(SKILLS.map(skill => `${SKILL_DIR[harness]}/${skill}/SKILL.md`));
  });

  it.each(HARNESSES)('%s: every skill has a name matching its directory and a description', harness => {
    for (const change of kitSkills(changesFor(full(), harness))) {
      const { data, body } = parseFrontMatter(change.content);
      const dir = change.path.split('/').at(-2);
      expect(data.name).toBe(dir);
      expect(String(data.description).length).toBeGreaterThan(40);
      expect(body.trim().length).toBeGreaterThan(200);
      expect(Object.keys(data).sort()).toEqual(['description', 'name']);
    }
  });

  it('codex and agents-md render one identical AGENTS.md block and identical skills', () => {
    const cfg = full();
    const both = [...changesFor(cfg, 'codex'), ...changesFor(cfg, 'agents-md')];
    const byPath = new Map<string, Change[]>();
    for (const change of both) byPath.set(change.path, [...(byPath.get(change.path) ?? []), change]);
    const deduped = [...byPath.values()].map(group => {
      for (const other of group) expect(other).toEqual(group[0]);
      return group[0]!;
    });
    expect(deduped.filter(c => c.kind === 'md-block')).toHaveLength(1);
    expect(deduped.filter(c => c.kind === 'md-block' && c.path === 'AGENTS.md')).toHaveLength(1);
    expect(deduped).toHaveLength(4);
  });

  it('writes LF text with no template syntax left and nothing that could break the managed markers', () => {
    for (const cfg of [full(), minimal()]) {
      for (const harness of HARNESSES) {
        for (const change of changesFor(cfg, harness)) {
          // A Gemini owner command keeps its one `{{args}}` for Gemini (see the owner command tests); nothing else does.
          const geminiCommand = change.path.startsWith('.gemini/commands/');
          const content = (change as { content: string }).content.replace(geminiCommand ? '{{args}}' : '', '');
          expect(content).not.toMatch(/\{\{|\}\}/);
          expect(content).not.toContain('\r');
          expect(content).not.toContain('<!-- sdlc:');
          expect(content).not.toMatch(/undefined|\[object/);
        }
        expect(block(changesFor(cfg, harness)).content).not.toMatch(/\n$/);
      }
    }
  });
});

describe('renderInstructions: owner commands', () => {
  const SHELL_INJECTION = /!`|!\{|^!/m;
  const HOOK_ROLE =
    'The sdlc prompt hook has already recorded this owner decision, or said in its context line why not. ' +
    'Report that line to the owner. Do not record the decision again yourself.';
  const ARGUMENT_HINT: Record<(typeof OWNER_COMMANDS)[number], string> = {
    approve: '[issue]',
    accept: '[issue]',
    ran: '[issue]',
    cancel: '<reason>',
  };

  const claudeCommands = (cfg: Config = full()) =>
    files(changesFor(cfg, 'claude')).filter(c => OWNER_COMMANDS.some(name => c.path === `.claude/skills/${name}/SKILL.md`));
  const geminiCommands = (cfg: Config = full()) =>
    files(changesFor(cfg, 'gemini')).filter(c => c.path.startsWith('.gemini/commands/'));

  it('claude: one skill per owner command, next to the three kit skills', () => {
    const changes = changesFor(full(), 'claude');
    expect(files(changes).map(c => c.path)).toEqual([
      ...SKILLS.map(skill => `.claude/skills/${skill}/SKILL.md`),
      ...OWNER_COMMANDS.map(name => `.claude/skills/${name}/SKILL.md`),
    ]);
    expect(changes.filter(c => c.kind !== 'file')).toHaveLength(1);
  });

  it.each(OWNER_COMMANDS)('claude: /%s is a skill only the owner can invoke, with its argument hint', name => {
    const change = claudeCommands().find(c => c.path === `.claude/skills/${name}/SKILL.md`);
    expect(change).toBeDefined();
    const { data, body } = parseFrontMatter(change!.content);
    expect(data).toEqual({
      name,
      description: expect.stringMatching(/^Owner command: .{40,}/),
      'disable-model-invocation': true,
      'argument-hint': ARGUMENT_HINT[name],
    });
    expect(Object.keys(data)).toEqual(['name', 'description', 'disable-model-invocation', 'argument-hint']);
    expect(body).toContain(HOOK_ROLE);
    expect(body).toContain(`/${name}`);
  });

  it.each(OWNER_COMMANDS)('claude: /%s has no shell execution and never tells the agent to record anything', name => {
    const change = claudeCommands().find(c => c.path === `.claude/skills/${name}/SKILL.md`)!;
    const { body } = parseFrontMatter(change.content);
    expect(change.content).not.toMatch(SHELL_INJECTION);
    expect(body).not.toMatch(/\bsdlc\s+(approve|accept|ran|cancel|stage|task|review)\b/);
    expect(body).not.toMatch(/(^|[.!?]\s+)(Record|Run|Execute|Post)\b/m);
  });

  it.each(OWNER_COMMANDS)('claude: the body of /%s starts with the command line, so the hook reads the expanded skill too', name => {
    const change = claudeCommands().find(c => c.path === `.claude/skills/${name}/SKILL.md`)!;
    const { body } = parseFrontMatter(change.content);
    expect(body.split('\n')[0]).toBe(`/${name} $ARGUMENTS`);
  });

  it.each(OWNER_COMMANDS)('gemini: the prompt of /%s starts with the command line and {{args}}, then the body of the Claude skill', name => {
    const gemini = geminiCommands().find(c => c.path === `.gemini/commands/${name}.toml`)!;
    const { prompt } = parseToml(gemini.content) as { prompt: string };
    const claude = claudeCommands().find(c => c.path === `.claude/skills/${name}/SKILL.md`)!;
    const { body } = parseFrontMatter(claude.content);
    const [first, ...rest] = prompt.split('\n');
    expect(first).toBe(`/${name} {{args}}`);
    expect(rest).toEqual(body.split('\n').slice(1));
  });

  it.each(OWNER_COMMANDS)('/%s carries no expansion but the one argument placeholder of each harness', name => {
    const claude = claudeCommands().find(c => c.path === `.claude/skills/${name}/SKILL.md`)!.content;
    const gemini = geminiCommands().find(c => c.path === `.gemini/commands/${name}.toml`)!.content;
    const count = (text: string, part: string): number => text.split(part).length - 1;
    expect(count(claude, '$ARGUMENTS')).toBe(1);
    expect(count(gemini, '{{args}}')).toBe(1);
    // With the one placeholder taken out, nothing in either expands: no shell, no file, no other argument.
    for (const text of [claude.replace('$ARGUMENTS', ''), gemini.replace('{{args}}', '')]) {
      for (const expansion of ['!{', '!`', '@{', '{{', '}}', '$ARGUMENTS', '${']) {
        expect(text, expansion).not.toContain(expansion);
      }
      expect(text).not.toMatch(/\$\d|\$[A-Z_]{3,}/);
    }
  });

  it('gemini: one TOML command per owner command, in .gemini/commands', () => {
    const changes = changesFor(full(), 'gemini');
    expect(geminiCommands().map(c => c.path)).toEqual(OWNER_COMMANDS.map(name => `.gemini/commands/${name}.toml`));
    expect(files(changes).filter(c => c.path.includes('/sdlc-'))).toHaveLength(3);
    expect(files(changes).filter(c => c.path.startsWith('.claude/'))).toEqual([]);
  });

  it.each(OWNER_COMMANDS)('gemini: /%s is a TOML file with the description and the prompt of the Claude skill', name => {
    const gemini = geminiCommands().find(c => c.path === `.gemini/commands/${name}.toml`);
    expect(gemini).toBeDefined();
    const parsed = parseToml(gemini!.content) as { description: string; prompt: string };
    expect(Object.keys(parsed).sort()).toEqual(['description', 'prompt']);

    const claude = claudeCommands().find(c => c.path === `.claude/skills/${name}/SKILL.md`)!;
    const { data, body } = parseFrontMatter(claude.content);
    expect(parsed.description).toBe(data.description);
    expect(parsed.prompt.split('\n').slice(1)).toEqual(body.split('\n').slice(1));
    expect(parsed.prompt).toContain(HOOK_ROLE);
    expect(gemini!.content).not.toMatch(SHELL_INJECTION);
  });

  it.each(['codex', 'agents-md'] as const)('%s: no owner command files', harness => {
    const paths = changesFor(full(), harness).map(c => c.path);
    expect(paths.some(path => OWNER_COMMANDS.some(name => path.includes(`/${name}/`) || path.endsWith(`/${name}.toml`)))).toBe(false);
    expect(paths.some(path => path.startsWith('.gemini/') || path.startsWith('.claude/'))).toBe(false);
  });

  it('are managed like the other skills: a second install changes nothing, an update rewrites an edited one, uninstall removes them', () => {
    const fs = memoryFs();
    const changes = [...changesFor(full(), 'claude'), ...changesFor(full(), 'gemini')];
    const install = (overwriteModified: boolean) => {
      const plan = planApply(changes, fs, readManifest(fs), { overwriteModified });
      applyPlan(plan, fs, { removeObsolete: false });
      return plan;
    };
    const paths = [
      ...OWNER_COMMANDS.map(name => `.claude/skills/${name}/SKILL.md`),
      ...OWNER_COMMANDS.map(name => `.gemini/commands/${name}.toml`),
    ];

    install(false);
    for (const path of paths) expect(readManifest(fs)!.entries.map(e => e.path)).toContain(path);
    fs.log.length = 0;
    expect(install(false).writes).toEqual([]);
    expect(fs.log).toEqual([]);

    // The kit keeps a command the owner edited, and rewrites it only when asked to.
    const edited = '.claude/skills/approve/SKILL.md';
    const original = fs.files.get(edited)!;
    fs.files.set(edited, `${original}\nmy own line\n`);
    expect(install(false).writes).toEqual([]);
    expect(install(true).writes.map(w => w.path)).toEqual([edited]);
    expect(fs.files.get(edited)).toBe(original);

    applyPlan(planUninstall(fs, readManifest(fs)!), fs, { removeObsolete: false });
    for (const path of paths) expect(fs.files.has(path)).toBe(false);
  });

  it('does not depend on the config: the commands are the same for the minimal one', () => {
    expect(claudeCommands(minimal())).toEqual(claudeCommands(full()));
    expect(geminiCommands(minimal())).toEqual(geminiCommands(full()));
  });
});

describe('the managed block', () => {
  it.each(HARNESSES)('%s: carries every prohibition (golden)', harness => {
    expectGolden(`instructions/${harness}`, changesFor(full(), harness));
  });

  it('minimal config (golden)', () => {
    expectGolden('instructions/minimal', changesFor(minimal(), 'claude'));
  });

  const PROHIBITIONS = [
    /--admin/,
    /rm -rf/,
    /worktree prune/,
    /push --force/,
    /production data/i,
    /another AI/i,
    /explicit confirmation/i,
    /Related to #/,
  ];

  it.each(HARNESSES)('%s: every prohibition is present, in a full and a minimal config', harness => {
    for (const cfg of [full(), minimal(), minimal('merge_policy: agent_on_request\n')]) {
      const text = blockText(cfg, harness);
      for (const prohibition of PROHIBITIONS) expect(text).toMatch(prohibition);
    }
  });

  it('is under 150 lines for the full config, also with the eleven roles listed', () => {
    const cfg = full();
    expect(blockText(cfg).split('\n').length).toBeLessThan(150);
    const roles = block(changesFor(cfg, 'agents-md', { ...renderData(cfg), roles: ROLES })).content;
    expect(roles).toMatch(/^### Roles$/m);
    for (const role of ROLES) expect(roles).toContain(`\`${role.role}\``);
    expect(roles.split('\n').length).toBeLessThan(150);
  });

  it('explains what it is, how to start work, and the phases of every enabled type', () => {
    const text = blockText(full());
    expect(text).toMatch(/sdlc task new/);
    expect(text).toMatch(/status question/i);
    expect(text).toMatch(/continuation/i);
    expect(text).toContain('npx -y agentic-sdlc-kit@1.2.3');
    for (const type of renderData(full()).types) {
      expect(text).toContain(`\`${type.id}\``);
      expect(text).toContain(type.phasesText);
    }
    expect(text).toMatch(/sdlc stage publish/);
    expect(text).toMatch(/\/approve/);
    expect(text).toMatch(/backup and dry-run/);
  });

  it.each(HARNESSES)('%s: lets the owner decide in free text, with the certainty rule, and keeps the comment route', harness => {
    for (const cfg of [full(), minimal()]) {
      const text = blockText(cfg, harness);
      for (const term of [
        'in any language',
        '"schvaľujem"',
        '`/approve [issue]`, `/accept [issue]`, `/ran [issue]` or `/cancel <reason>`',
        'sdlc approve <issue> <action> --from-prompt <key>',
        '100 % sure',
        'A condition, a question, a change request, a mixed answer, a quote or anything unclear is not a decision',
        'record nothing and ask again',
        'the exact phrase in quotes in the owner\'s language',
        'Never run `--from-prompt` on text the owner did not just write',
        'when no session is open',
        'sdlc approve <issue> approve --comment-url <url>',
      ]) {
        expect(text, term).toContain(term);
      }
      expect(text).not.toContain('The owner approves with a `/approve` comment on the issue');
    }
  });

  it('covers review, PR rules, the quality gate, worktrees and context survival', () => {
    const text = blockText(full());
    expect(text).toMatch(/task\/<issue>-<slug>/);
    expect(text).toMatch(/Scope: partial/);
    expect(text).toMatch(/`Targets:`/);
    expect(text).toMatch(/sdlc review handoff/);
    expect(text).toContain('`npm test`');
    expect(text).toContain('`npm run lint`');
    expect(text).toMatch(/\.worktrees\/<issue>-<slug>/);
    expect(text).toMatch(/origin\/main/);
    expect(text).toMatch(/git worktree remove/);
    expect(text).toMatch(/git branch -d/);
    expect(text).toMatch(/work index/i);
    expect(text).toMatch(/sdlc task checkpoint/);
  });

  it('shows the configured targets and how each deploys, only when there are targets', () => {
    const withTargets = blockText(full());
    expect(withTargets).toContain('`web`');
    expect(withTargets).toContain('`production-web`');
    expect(withTargets).toContain('.github/workflows/deploy-web.yml');
    expect(withTargets).toContain('`./scripts/deploy-api.sh`');
    expect(withTargets).toMatch(/sdlc deploy record/);

    const without = blockText(minimal());
    expect(without).not.toMatch(/Targets:/);
    expect(without).not.toMatch(/Deployment targets/);
  });

  it('says which type ships and waits for a deploy or release, only when such a type is enabled', () => {
    expect(blockText(full())).toContain(
      '- Work that reaches users (code, a package, an app) is a type that ends on a deploy, such as `feature` or `bugfix`: after the merge it waits as Awaiting deployment until its targets are deployed or released. Use `tooling` only for changes that never ship (CI, repository setup, dev scripts).',
    );
    expect(blockText(minimal())).not.toContain('Awaiting deployment');
  });

  it('lists the quality gate, or says there is none', () => {
    expect(blockText(full())).not.toMatch(/No quality gate/);
    expect(blockText(minimal())).toMatch(/No quality gate is configured/);
    expect(blockText(minimal())).not.toMatch(/npm test/);
  });

  it('keeps every optional section out of a minimal config', () => {
    const text = blockText(minimal());
    expect(text).not.toMatch(/Superpowers/i);
    expect(text).not.toMatch(/writing-plans|systematic-debugging|subagent-driven-development/);
    expect(text).not.toMatch(/graphify/i);
    expect(text).not.toMatch(/^### Production data/m);
    expect(text).not.toMatch(/sdlc evidence add/);
    // the sections every config has
    for (const heading of ['What this is', 'Starting work', 'Phases', 'Review and pull requests', 'Merge and deploy authority', 'Worktrees', 'Secrets', 'Context survival']) {
      expect(text).toMatch(new RegExp(`^### ${heading}`, 'm'));
    }
  });

  it('adds the Superpowers route, graphify and production-data sections when they apply', () => {
    const text = blockText(full());
    expect(text).toMatch(/^### Superpowers route$/m);
    for (const skill of ['brainstorming', 'writing-plans', 'systematic-debugging', 'subagent-driven-development', 'requesting-code-review', 'verification-before-completion']) {
      expect(text).toContain(`\`${skill}\``);
    }
    expect(text).toMatch(/^### graphify$/m);
    expect(text).toMatch(/graphify query/);
    expect(text).toMatch(/graphify update \./);
    expect(text).toMatch(/graphify-out\/.*not committed|never committed/);
    expect(text).toMatch(/^### Production data$/m);
    expect(text).toMatch(/sdlc evidence add <issue> --kind backup/);
    expect(text).toMatch(/--kind dry_run/);
    expect(text).toMatch(/owner runs it/i);
  });

  it('enables each optional section on its own switch', () => {
    const onlyGraphify = blockText(loadConfigFromString(MINIMAL.replace('graphify: false', 'graphify: true')));
    expect(onlyGraphify).toMatch(/^### graphify$/m);
    expect(onlyGraphify).not.toMatch(/^### Superpowers route$/m);
    expect(onlyGraphify).not.toMatch(/^### Production data$/m);
    const onlySuperpowers = blockText(loadConfigFromString(MINIMAL.replace('superpowers: false', 'superpowers: true')));
    expect(onlySuperpowers).toMatch(/^### Superpowers route$/m);
    expect(onlySuperpowers).not.toMatch(/graphify/i);
    expect(onlySuperpowers).not.toMatch(/^### Production data$/m);
    const onlyProductionData = blockText(loadConfigFromString(MINIMAL.replace('[tooling]', '[tooling, production-data]')));
    expect(onlyProductionData).toMatch(/^### Production data$/m);
    expect(onlyProductionData).toMatch(/sdlc evidence add <issue> --kind backup/);
    expect(onlyProductionData).not.toMatch(/^### Superpowers route$/m);
    expect(onlyProductionData).not.toMatch(/graphify/i);
  });

  it('lists the roles with their tier when there are roles, and not otherwise', () => {
    const cfg = full();
    expect(block(changesFor(cfg, 'agents-md', renderData(cfg, []))).content).not.toMatch(/^### Roles/m);
    const text = block(changesFor(cfg, 'agents-md', { ...renderData(cfg), roles: ROLES.slice(0, 2) })).content;
    expect(text).toMatch(/^### Roles$/m);
    expect(text).toContain('- `analyst` (standard): Does the analyst part of the work, and reports back in one line.');
    expect(text).toContain('- `architect` (standard)');
  });

  it('words merge authority by merge policy', () => {
    const ownerOnly = blockText(full());
    const onRequest = blockText(full('merge_policy: agent_on_request\n'));
    expect(ownerOnly).not.toBe(onRequest);
    expect(ownerOnly).toMatch(/Only the owner merges/);
    expect(onRequest).not.toMatch(/Only the owner merges/);
    expect(onRequest).toMatch(/only when the owner explicitly asks/i);
    expect(onRequest).toMatch(/--admin/);
  });

  it('words the mode: enforce blocks, observe only warns', () => {
    expect(blockText(full())).toMatch(/Mode: \*\*enforce\*\*/);
    expect(blockText(full())).not.toMatch(/observe/);
    expect(blockText(minimal())).toMatch(/Mode: \*\*observe\*\*/);
    expect(blockText(minimal())).not.toMatch(/Mode: \*\*enforce\*\*/);
  });

  it('names the content language', () => {
    expect(blockText(full())).toMatch(/Language[^\n]*`en`/);
    expect(blockText(loadConfigFromString(FULL.replace('content_language: en', 'content_language: sk')))).toMatch(
      /Language[^\n]*`sk`/,
    );
  });
});

describe('the scoped quality gate', () => {
  const skill = (name: (typeof SKILLS)[number], cfg: Config, harness: Harness = 'claude'): string =>
    files(changesFor(cfg, harness)).find(c => c.path.endsWith(`${name}/SKILL.md`))!.content;

  it('tells agents to run the gate command when quality is configured', () => {
    const text = blockText(full(QUALITY));
    expect(text).toMatch(/sdlc gate run --task <issue>/);
    expect(text).toMatch(/A file in no scope runs the full gate/);
    expect(text).not.toMatch(/Before handoff run the quality gate and fix every failure/);
  });

  it('says to run the gate after the last commit and again after every new commit', () => {
    expect(blockText(full(QUALITY))).toContain(
      "- Before handoff run `sdlc gate run --task <issue>` in the task's worktree after your last commit, and again after every new commit, and fix every failure. It runs only",
    );
  });

  it('keeps the list of commands without quality', () => {
    expect(blockText(full())).toMatch(/Before handoff run the quality gate and fix every failure/);
    expect(blockText(full())).not.toMatch(/sdlc gate/);
  });

  it('still lists the full gate, after the gate command', () => {
    const text = blockText(full(QUALITY));
    const start = text.indexOf('A file in no scope runs the full gate:\n');
    expect(start).toBeGreaterThan(text.indexOf('sdlc gate run --task <issue>'));
    expect(text.slice(start)).toMatch(/^[^\n]*\n {2}- `npm test`\n {2}- `npm run lint`\n- Hand over with/);
  });

  it('tells the agent about the handoff check in enforce mode, and only with a quality block', () => {
    const check = "A review handoff needs a passed gate for the PR's head commit.";
    expect(blockText(full(QUALITY))).toContain(`refuses steps the rules do not allow. ${check} Fix the cause of a block`);
    expect(blockText(full())).not.toContain(check);
    expect(blockText(full())).toContain('refuses steps the rules do not allow. Fix the cause of a block');
    // Observe mode has no refusal to name.
    expect(blockText(minimal('quality_gate: [npm test]\nquality: {}\n'))).not.toContain(check);
  });

  it('tells the agent that observe mode warns of a handoff without a passed gate, and only with a quality block', () => {
    const clause = 'instead of blocking, and a review handoff without a passed gate is warned about and recorded as a gap. Follow every rule here anyway.';
    expect(blockText(minimal('quality_gate: [npm test]\nquality: {}\n'))).toContain(`record gaps on the task ${clause}`);
    expect(blockText(minimal())).toContain('instead of blocking. Follow every rule here anyway.');
    expect(blockText(minimal())).not.toContain('warned about');
    expect(blockText(full(QUALITY))).not.toContain('warned about');
  });

  it('sdlc-delivery runs the gate command, commits first and runs it again after every commit', () => {
    const text = skill('sdlc-delivery', full(QUALITY));
    expect(text).toContain(
      '1. Run `sdlc gate run --task <issue>` and fix every failure. Commit first: it refuses uncommitted changes and untracked files that are not ignored, and the record names the commit. Run it again after every new commit, since the handoff looks for a passed gate on the PR\'s head commit.',
    );
    expect(text).not.toContain('1. Run the quality gate and fix every failure:');
    expect(skill('sdlc-delivery', full())).toContain('1. Run the quality gate and fix every failure:');
    expect(skill('sdlc-delivery', full())).not.toContain('sdlc gate');
  });

  it('sdlc-orientation names the gate command and then the full gate', () => {
    const text = skill('sdlc-orientation', full(QUALITY));
    expect(text).toContain(
      '- Quality gate: `sdlc gate run --task <issue>` before every review handoff (scoped to the changed files). The full gate:\n  - `npm test`\n  - `npm run lint`\n',
    );
    expect(text).not.toContain('Quality gate, run before every review handoff:');
    expect(skill('sdlc-orientation', full())).toContain('- Quality gate, run before every review handoff:\n');
    expect(skill('sdlc-orientation', full())).not.toContain('sdlc gate');
  });

  it('sdlc-task-tracking points to gate plan at the end of working a phase', () => {
    const text = skill('sdlc-task-tracking', full(QUALITY));
    const sentence =
      'When you write a plan, `sdlc gate plan --files <path>...` shows which checks the files it names bring; list them in the plan.';
    expect(text).toContain(sentence);
    expect(text.indexOf(sentence)).toBeGreaterThan(text.indexOf('## 2. Work a phase'));
    expect(text.indexOf(sentence)).toBeLessThan(text.indexOf('## 3. Owner decisions'));
    expect(skill('sdlc-task-tracking', full())).not.toContain('sdlc gate');
  });

  it.each(HARNESSES)('%s: with a quality block (golden)', harness => {
    expectGolden(`instructions/quality/${harness}`, changesFor(full(QUALITY), harness));
  });
});

describe('the flow block', () => {
  const skill = (name: (typeof SKILLS)[number], cfg: Config, harness: Harness = 'claude'): string =>
    files(changesFor(cfg, harness)).find(c => c.path.endsWith(`${name}/SKILL.md`))!.content;

  const FILING =
    '- Work the owner wants filed and not started: add `--backlog` to `sdlc task new`, then do nothing else on it. It starts later with `sdlc stage start <issue> <phase>`.';
  const PULLING =
    'An approved plan makes the task Ready. Pull it with `sdlc task pull <issue>`: that is the only way into implementation, and it is refused while a work-in-progress limit is reached. When it is refused, stop and tell the owner which column is full; never start implementation another way. Asked to take the next task, run `sdlc task pull`: it takes the Ready task whose plan was approved first.';

  it.each(HARNESSES)('%s: the block tells the agent to file to the backlog and to pull, in their sections', harness => {
    const text = blockText(full(FLOW), harness);
    expect(text).toContain(FILING);
    expect(text).toContain(PULLING);
    // The filing bullet is one of "Starting work", the pull paragraph ends "Phases and approvals".
    expect(text.indexOf(FILING)).toBeGreaterThan(text.indexOf('### Starting work'));
    expect(text.indexOf(FILING)).toBeLessThan(text.indexOf('### Phases and approvals'));
    expect(text.indexOf(PULLING)).toBeGreaterThan(text.indexOf('The comment route stays for when no session is open'));
    expect(text.indexOf(PULLING)).toBeLessThan(text.indexOf('### Review and pull requests'));
  });

  it('says nothing of the backlog or the pull without a flow block', () => {
    for (const cfg of [full(), minimal(), full(QUALITY)]) {
      const text = blockText(cfg);
      expect(text).not.toContain('task pull');
      expect(text).not.toContain('--backlog');
      expect(text).not.toContain('Ready');
    }
    // `flow` in the minimal config turns it on there too, whatever the types.
    expect(blockText(minimal(FLOW))).toContain(PULLING);
  });

  it.each(HARNESSES)('%s: sdlc-task-tracking has a section for the backlog, Ready and the pull', harness => {
    const text = skill('sdlc-task-tracking', full(FLOW), harness);
    expect(text).toContain('\n## Backlog, Ready and pull\n');
    expect(text).toContain('sdlc task pull');
    expect(text).toContain('Not pulled:');
    // The three commands.
    expect(text).toContain('--backlog');
    expect(text).toContain('sdlc stage start <issue> <phase>');
    expect(text).toContain('sdlc task pull [<issue>] [--agent <name>]');
    // Each refusal is quoted as the command prints it, with what to do: stop and tell the owner.
    expect(text).toContain('Not pulled: In progress is full (3 of 3): #30, #33, #35.');
    expect(text).toContain('Not pulled: another pull took the last In progress slot (3 of 3); #41 is Ready again.');
    // What to do on each refusal is read inside the section: the rest of the skill has its own "tell the owner".
    const section = text.slice(text.indexOf('\n## Backlog, Ready and pull\n'), text.indexOf('\n## 4. Evidence before review'));
    const bullet = (start: string): string => section.split('\n').find(line => line.startsWith(`- \`${start}`)) ?? '';
    expect(bullet('Not pulled: In progress is full')).toContain('Stop and tell the owner which column is full.');
    expect(bullet('Not pulled: another pull took')).toContain('its pull stands. Stop and tell the owner.');
    expect(bullet('Not pulled: another pull took')).toContain('If the message adds that the board was not updated, run `sdlc reconcile`.');
    expect(bullet('#41 stays pulled although')).toContain('The pull stands, but In progress is, or may be, over its limit. Tell the owner.');
    // The pull was not put back because the task changed after it: the pull stands, no second pull.
    const changed = section.split('\n').find(line => line.includes('its state changed after the pull, so it was not put back to Ready.')) ?? '';
    expect(changed).toContain('#41 stays pulled although another pull took the last In progress slot (3 of 3):');
    expect(changed).toContain('Stop, tell the owner, and do not pull again.');
    // A board step that failed after the pull's own write: the pull stands, reconcile finishes the board, no second pull.
    expect(bullet('warning: #41 is pulled')).toContain('but the board was not updated (...); run "sdlc reconcile"`.');
    expect(bullet('warning: #41 is pulled')).toContain('The pull stands');
    expect(bullet('warning: #41 is pulled')).toContain('Run `sdlc reconcile`, and do not pull again.');
    // A new plan revision takes the task out of Ready: Paused when it waits for the approval, else In progress.
    const revision = section.split('\n').find(line => line.startsWith('- A new revision of the plan')) ?? '';
    expect(revision).toContain('so the task leaves Ready');
    expect(revision).toContain("it is Paused, waiting on the owner's approval, when it is published with `--needs-approval`, else In progress.");
    // An edit is refused for a task that waits in Backlog or Ready, or has an approved plan and was not pulled.
    expect(text).toContain('task-not-started');
    expect(text).toContain(
      'Edits are refused for a task that waits in Backlog or Ready, and for a task whose plan is approved and that was not pulled, whatever its status (the rule `task-not-started`).',
    );
    // A checkpoint is refused only for a status or who it waits on; the steps and the agent are accepted.
    expect(text).toContain(
      'A `task checkpoint` on a task in Backlog or Ready is refused when `--status` or `--waiting-on` is given; its steps (`--current`, `--next`) and `--agent` are accepted.',
    );
    // A pull is never replayed by sync.
    expect(text).toContain('`task pull` is never queued for `sdlc sync`');
    // The section sits between the owner decisions and the evidence.
    expect(text.indexOf('## Backlog, Ready and pull')).toBeGreaterThan(text.indexOf('## 3. Owner decisions'));
    expect(text.indexOf('## Backlog, Ready and pull')).toBeLessThan(text.indexOf('## 4. Evidence before review'));
  });

  it('keeps the numbered sections of sdlc-task-tracking as they are', () => {
    const headings = (text: string) => text.split('\n').filter(line => /^## \d+\. /.test(line));
    expect(headings(skill('sdlc-task-tracking', full(FLOW)))).toEqual(headings(skill('sdlc-task-tracking', full())));
  });

  it('leaves the skills as they are without a flow block', () => {
    const text = skill('sdlc-task-tracking', full());
    expect(text).not.toContain('sdlc task pull');
    expect(text).not.toContain('Not pulled:');
    expect(text).not.toContain('--backlog');
    expect(text).not.toContain('Backlog');
  });

  it('changes only sdlc-task-tracking and sdlc-delivery among the skills', () => {
    expect(skill('sdlc-orientation', full(FLOW))).toBe(skill('sdlc-orientation', full()));
    expect(skill('sdlc-delivery', full(FLOW))).not.toBe(skill('sdlc-delivery', full()));
  });

  describe('feature groups', () => {
    const GROUP_COMMANDS = [
      'sdlc group new --title "<title>" --summary "<one line>"',
      'sdlc group add <group> <issue>',
      'sdlc group remove <group> <issue>',
      'sdlc task new --type <id> --title "<title>" --summary "<one line>" --group <group>',
    ];

    it.each(HARNESSES)('%s: the block says what a group is, the keys and the inert rule, after the pull', harness => {
      const text = blockText(full(FLOW), harness);
      const group = text.slice(text.indexOf('A change that only makes sense to users once several tasks are in'), text.indexOf('### Review and pull requests'));
      expect(group).not.toBe('');
      expect(group).toContain('an issue labelled `sdlc:group` whose sub-issues are its member tasks');
      expect(group).toContain('`sdlc group new --title "<title>" --summary "<one line>"`');
      expect(group).toContain('`sdlc task new ... --group <n>`');
      expect(group).toContain('`sdlc group add <group> <issue>`');
      expect(group).toContain('`group: <issue number>` and `inert: true` or `inert: false`');
      expect(group).toContain('every member but the one that wires the group in must leave its code inert when it merges');
      expect(group).toContain('only one member may');
      expect(group).toContain('`sdlc reconcile` closes it when every member is done or cancelled');
      expect(text.indexOf('A change that only makes sense')).toBeGreaterThan(text.indexOf('Asked to take the next task'));
      // The Ready paragraph tells the optional keys too.
      expect(text).toContain('(a task of a feature group adds `group` and `inert`, see below)');
    });

    it.each(HARNESSES)('%s: sdlc-task-tracking has the commands, the rules, the errors and the group on the board', harness => {
      const text = skill('sdlc-task-tracking', full(FLOW), harness);
      const section = text.slice(text.indexOf('\n## Feature groups\n'), text.indexOf('\n## 4. Evidence before review'));
      expect(section).not.toBe('');
      for (const command of GROUP_COMMANDS) expect(section).toContain(command);
      expect(section).toContain('groups need a flow block in sdlc.config.yaml');
      expect(section).toContain('a task that already belongs to another group (the error names it: take it out with `group remove` first)');
      expect(section).toContain('the error says to run `sdlc group add <group> <issue>`');
      // The Ready block: the keys are optional, go together and have their own rows.
      expect(text).toContain('`group` and `inert` are optional and go together');
      expect(text).toContain('| `group` | Optional.');
      expect(text).toContain('| `inert` | `true` or `false`');
      // What the publish checks, and an error as the command prints it.
      expect(section).toContain('A second `inert: false` in a group is refused, and the error names the member that has it.');
      expect(section).toContain('group: #41 is not a sub-issue of group #40; run "sdlc group add 40 41" or name the group it belongs to');
      expect(section).toContain('inert: #38 already has "inert: false" in group #40; only one member wires the group in');
      expect(section).toContain('`group: #40` and `inert: yes` (or `no`)');
      // Status and reconcile.
      expect(section).toContain('`Groups (<n>)` section');
      for (const action of ['group_closed', 'group_reopened', 'group_status']) expect(section).toContain(action);
      // The section sits after the Ready block and before the evidence.
      expect(text.indexOf('\n## Feature groups\n')).toBeGreaterThan(text.indexOf('### The Ready block of a plan'));
    });

    it.each(HARNESSES)('%s: sdlc-delivery tells a member to stay inert and leaves closing the group to reconcile', harness => {
      const text = skill('sdlc-delivery', full(FLOW), harness);
      expect(text).toContain('Feature groups: a member of a group is merged and delivered like any other task');
      expect(text).toContain('must leave its code inert, as its plan said (`inert: true`)');
      expect(text).toContain('Never close or reopen a group yourself');
      expect(text.indexOf('Feature groups: a member')).toBeLessThan(text.indexOf('## 3. Deploy'));
    });

    it('says nothing of groups without a flow block', () => {
      for (const cfg of [full(), minimal(), full(QUALITY)]) {
        for (const name of SKILLS) expect(skill(name, cfg)).not.toMatch(/feature group|sdlc:group|sdlc group|inert/i);
        expect(blockText(cfg)).not.toMatch(/feature group|sdlc:group|sdlc group|inert/i);
      }
    });
  });

  it.each(HARNESSES)('%s: with a flow block (golden)', harness => {
    expectGolden(`instructions/flow/${harness}`, changesFor(full(FLOW), harness));
  });
});

describe('the release block', () => {
  const skill = (name: (typeof SKILLS)[number], cfg: Config, harness: Harness = 'claude'): string =>
    files(changesFor(cfg, harness)).find(c => c.path.endsWith(`${name}/SKILL.md`))!.content;

  /** The text a config with a release block has and one without never has. */
  const RELEASE_TEXT = /sdlc release|deployment-manager|release PR|### Releases|## Releases/;

  it.each(HARNESSES)('%s: the block has a short Releases section between the deploy authority and the worktrees', harness => {
    const text = blockText(full(RELEASE), harness);
    const start = text.indexOf('### Releases\n');
    expect(start).toBeGreaterThan(text.indexOf('### Merge and deploy authority'));
    expect(start).toBeLessThan(text.indexOf('### Worktrees'));
    // Production data stays where it was: after the releases, before the worktrees.
    expect(text.indexOf('### Production data')).toBeGreaterThan(start);
    const section = text.slice(start, text.indexOf('### Production data'));
    expect(section).toContain('`sdlc release plan`');
    expect(section).toContain('`sdlc release candidate`');
    expect(section).toContain('`--release-version <x.y.z>`');
    expect(section).toContain('Only the owner merges the release PR.');
    expect(section).toContain('Never merge it and never push or move a tag');
    expect(section).toContain('`sdlc reconcile` closes every member task and the milestone, so record nothing for a release by hand');
    expect(section).toContain('The role `deployment-manager` runs both commands');
    // Short: it is a paragraph, not a manual.
    expect(section.trim().split('\n')).toHaveLength(2);
    expect(section.length).toBeLessThan(1100);
  });

  it.each(HARNESSES)('%s: the block lists the deployment manager as a deep role', harness => {
    const text = blockText(full(RELEASE), harness);
    expect(text).toMatch(/^- `deployment-manager` \(deep\): /m);
    expect(text).toMatch(/^- `release-manager` \(standard\): /m);
    expect(text.split('\n').length).toBeLessThan(150);
  });

  it.each(HARNESSES)('%s: sdlc-delivery has the steps of a release, between deploying and the owner-ending types', harness => {
    const text = skill('sdlc-delivery', full(RELEASE), harness);
    const start = text.indexOf('\n## Releases\n');
    expect(start).toBeGreaterThan(text.indexOf('## 3. Deploy'));
    expect(start).toBeLessThan(text.indexOf('## 4. Types that end on the owner'));
    const section = text.slice(start, text.indexOf('## 4. Types that end on the owner'));
    expect(section).toContain('`sdlc release plan`');
    expect(section).toContain('`sdlc release candidate`');
    expect(section).toContain('`--release-version <x.y.z>`');
    expect(section).toContain('exit code 1 means it is held');
    expect(section).toContain('`release/v<version>` in the worktree `.worktrees/release`');
    expect(section).toContain('pushes without force');
    expect(section).toContain('name the member task whose change broke it and propose a bugfix task or a revert; never fix it in the release branch');
    expect(section).toContain('When `main` moved after the candidate was built, run it again before the merge.');
    expect(section).toContain('Only the owner merges the release PR. Never merge it, never push or move a tag, never start a release workflow.');
    expect(section).toContain('record nothing for the release by hand');
    expect(section).toContain('`Release:`, `Base:` and `Includes`, never `Related to`');
  });

  it('keeps the numbered sections of sdlc-delivery as they are', () => {
    const headings = (text: string) => text.split('\n').filter(line => /^## \d+\. /.test(line));
    expect(headings(skill('sdlc-delivery', full(RELEASE)))).toEqual(headings(skill('sdlc-delivery', full())));
  });

  it('names the default branch of the repository, not main', () => {
    const cfg = loadConfigFromString(`${FULL.replace('default_branch: main', 'default_branch: trunk')}${RELEASE}`);
    expect(skill('sdlc-delivery', cfg)).toContain('When `trunk` moved after the candidate was built');
  });

  it('says nothing of releases, the release PR or the deployment manager without a release block', () => {
    for (const cfg of [full(), minimal(), full(QUALITY), full(FLOW)]) {
      expect(blockText(cfg)).not.toMatch(RELEASE_TEXT);
      for (const name of SKILLS) expect(skill(name, cfg), name).not.toMatch(RELEASE_TEXT);
    }
  });

  it('changes only the block and sdlc-delivery among the instruction files', () => {
    expect(skill('sdlc-task-tracking', full(RELEASE))).toBe(skill('sdlc-task-tracking', full()));
    expect(skill('sdlc-orientation', full(RELEASE))).toBe(skill('sdlc-orientation', full()));
    expect(skill('sdlc-delivery', full(RELEASE))).not.toBe(skill('sdlc-delivery', full()));
    expect(blockText(full(RELEASE))).not.toBe(blockText(full()));
  });

  it('is independent of the flow block: each adds its own text and neither needs the other', () => {
    const both = blockText(full(`${FLOW}${RELEASE}`));
    expect(both).toContain('### Releases\n');
    expect(both).toContain('A change that only makes sense to users once several tasks are in');
    expect(blockText(full(RELEASE))).not.toContain('A change that only makes sense to users once several tasks are in');
    expect(blockText(full(FLOW))).not.toContain('### Releases');
  });

  it.each(HARNESSES)('%s: the commands of a release block are real commands with real options', harness => {
    const cfg = full(RELEASE);
    const program = buildProgram();
    const release = program.commands.find(c => c.name() === 'release')!;
    expect(release.commands.map(c => c.name()).sort()).toEqual(['candidate', 'plan']);
    for (const command of release.commands) expect(command.options.map(o => o.long)).toContain('--release-version');
    const found = changesFor(cfg, harness).flatMap(change => (change as { content: string }).content.match(/`sdlc release [a-z]+/g) ?? []);
    expect(new Set(found)).toEqual(new Set(['`sdlc release plan', '`sdlc release candidate']));
  });

  it.each(HARNESSES)('%s: with a release block (golden)', harness => {
    expectGolden(`instructions/release/${harness}`, changesFor(full(RELEASE), harness));
  });
});

describe('the Secrets section', () => {
  it.each(HARNESSES)('%s: is present, names the keystore and forbids --no-verify', harness => {
    for (const cfg of [full(), minimal()]) {
      const text = blockText(cfg, harness);
      expect(text).toMatch(/^### Secrets$/m);
      expect(text).toMatch(/keystore/i);
      expect(text).toMatch(/--no-verify/);
      expect(text).toMatch(/connection strings/);
      expect(text).toMatch(/gitignored/);
    }
  });

  it('shows the configured production store', () => {
    expect(blockText(full())).toContain('GitHub Actions environment secrets');
    const custom = blockText(full('secrets: { production_store: "Vault path secret/shop" }\n'));
    expect(custom).toContain('Vault path secret/shop');
    expect(custom).not.toContain('GitHub Actions environment secrets');
  });

  it('auto lists the macOS, Linux and Windows commands', () => {
    const text = blockText(full());
    expect(text).toContain('security find-generic-password -s <service> -w');
    expect(text).toContain('secret-tool lookup service <service>');
    expect(text).toContain('Get-Secret -Name <service> -Vault CredMan -AsPlainText');
  });

  it('keychain shows only the macOS command', () => {
    const text = blockText(full('secrets: { local_store: keychain }\n'));
    expect(text).toContain('security find-generic-password -s <service> -w');
    expect(text).not.toContain('secret-tool');
    expect(text).not.toContain('Get-Secret -Name <service> -Vault CredMan -AsPlainText');
  });

  it('secret-service shows only the Linux command and wincred only the Windows one', () => {
    const linux = blockText(full('secrets: { local_store: secret-service }\n'));
    expect(linux).toContain('secret-tool lookup service <service>');
    expect(linux).not.toContain('security find-generic-password');
    expect(linux).not.toContain('Get-Secret -Name <service> -Vault CredMan -AsPlainText');
    const windows = blockText(full('secrets: { local_store: wincred }\n'));
    expect(windows).toContain('Get-Secret -Name <service> -Vault CredMan -AsPlainText');
    expect(windows).not.toContain('security find-generic-password');
    expect(windows).not.toContain('secret-tool');
  });

  it('a password-manager CLI is named, with no OS keystore command', () => {
    const text = blockText(full('secrets: { local_store: op }\n'));
    expect(text).toContain('`op`');
    expect(text).not.toContain('security find-generic-password');
    expect(text).not.toContain('secret-tool');
    expect(text).not.toContain('Get-Secret -Name <service> -Vault CredMan -AsPlainText');
  });
});

describe('agent merges', () => {
  const execution = (cfg: Config, harness: Harness = 'claude'): string | undefined =>
    files(changesFor(cfg, harness)).find(c => c.path.endsWith('/sdlc-execution/SKILL.md'))?.content;
  const delivery = (cfg: Config, harness: Harness = 'claude'): string =>
    files(changesFor(cfg, harness)).find(c => c.path.endsWith('/sdlc-delivery/SKILL.md'))!.content;

  it.each(HARNESSES)('%s: the block says to merge with sdlc merge, never with gh pr merge, and lists the paths', harness => {
    const text = blockText(full(AGENT), harness);
    for (const part of [
      '`sdlc merge <issue> --pr <number>`',
      'never with `gh pr merge`',
      '`gh pr merge --disable-auto <number>`',
      'sdlc evidence add <issue> --kind review --pr <number> --ref <link>',
      '--kind security',
      '`Verdict: ready`',
      'sdlc task block <issue> --question "<question>"',
      'sdlc review handoff',
      'It writes nothing when a gate fails',
      '  - `infra/**`',
      '  - `src/auth/**`',
    ]) {
      expect(text, part).toContain(part);
    }
    expect(text).toMatch(/--admin/);
    expect(text).not.toContain('Only the owner merges');
    expect(text).not.toContain('Merge a PR only when the owner explicitly asks');
  });

  it('the block names when to block: files outside touch, three failed gates, a wrong plan, a gate that cannot be met', () => {
    const text = blockText(full(AGENT));
    for (const part of ['outside `touch`', 'failed three times', 'the plan is wrong', 'cannot be met']) {
      expect(text, part).toContain(part);
    }
  });

  it('the block hands risk paths and an unsafe gap to the owner, and pushes nothing after sdlc merge', () => {
    const text = blockText(full(AGENT));
    expect(text).toContain('an unsafe gap since the plan was approved');
    expect(text).toMatch(/Push nothing after `sdlc merge`/);
  });

  describe('release PRs, security evidence and syncing', () => {
    const line = (text: string, part: string): string => text.split('\n').find(l => l.includes(part)) ?? '';
    const texts = (): Array<[string, string]> => [
      ['block', blockText(full(AGENT))],
      ['sdlc-delivery', delivery(full(AGENT))],
      ['sdlc-execution', execution(full(FLOW + AGENT))!],
    ];

    it('a release PR is the owner\'s: sdlc merge leaves it to the owner and sdlc review handoff does not apply to it', () => {
      for (const [name, text] of texts()) {
        const release = line(text, 'A release PR');
        expect(release, name).not.toBe('');
        expect(release, name).toMatch(/owner/);
        if (name !== 'sdlc-execution') {
          expect(release, name).toContain('`sdlc merge` leaves it to the owner');
          expect(release, name).toContain('`sdlc review handoff` does not apply to it');
          expect(release, name).toContain('the owner merges it');
        }
      }
    });

    it('says a change to the config, .sdlc/ or the workflows is always the owner\'s merge', () => {
      for (const name of ['block', 'sdlc-delivery'] as const) {
        const text = texts().find(([n]) => n === name)![1];
        const owner = line(text, '`sdlc merge` says so and writes nothing');
        for (const path of ['`sdlc.config.yaml`', '`.sdlc/`', '`.github/workflows/`']) expect(owner, `${name}: ${path}`).toContain(path);
      }
      const execution = texts().find(([n]) => n === 'sdlc-execution')![1];
      expect(line(execution, "- The owner's merge")).toContain('`.github/workflows/`');
    });

    it('the handoff sentence is for risk paths and an unsafe gap only, not for a release PR', () => {
      for (const name of ['block', 'sdlc-delivery'] as const) {
        const text = texts().find(([n]) => n === name)![1];
        const owner = line(text, '`sdlc merge` says so and writes nothing');
        expect(owner, name).toContain('sdlc review handoff <issue> --pr <number>');
        expect(owner, name).toContain('a risk path');
        expect(owner, name).toContain('an unsafe gap since the plan was approved');
        expect(owner, name).not.toMatch(/release/i);
      }
      // The block's bullet that tells the handoff is not the one that names the release PR.
      const block = blockText(full(AGENT));
      expect(line(block, 'A release PR')).not.toContain('sdlc review handoff <issue>');
    });

    it('security evidence is recorded only when the security reviewer leaves no critical or important finding open', () => {
      for (const [name, text] of texts()) {
        expect(text, name).toContain('only when');
        expect(text, name).toContain('leaves no critical or important finding open');
        expect(text, name).toContain('with any such finding, fix it, run the gate and have the new head reviewed again');
        // Only the final reviewer has a verdict line; the security reviewer's `ready` does not exist.
        expect(text, name).not.toContain('its `ready`');
        expect(text, name).not.toMatch(/security[^\n]*Verdict/);
      }
    });

    it('sdlc-delivery names the policy in its description and its intro', () => {
      const header = (cfg: Config): { description: string; intro: string } => {
        const { data, body } = parseFrontMatter(delivery(cfg));
        return { description: String(data.description), intro: body.split('\n').find(l => l.startsWith('The path of a task to Done')) ?? '' };
      };
      const agent = header(full(AGENT));
      expect(agent.description).toContain('review, merge behind the recorded gates, deploy on explicit confirmation');
      expect(agent.description).not.toContain('by the owner');
      expect(agent.intro).toContain(
        'merge (yours behind the recorded gates, the owner\'s for a release PR, a risk path or an unsafe gap since the plan was approved)',
      );
      expect(agent.intro).not.toContain('merge (owner)');
      for (const extra of ['', 'merge_policy: agent_on_request\n']) {
        const other = header(full(extra));
        expect(other.description).toContain('review, merge by the owner, deploy on explicit confirmation');
        expect(other.intro).toContain('review, merge (owner) and, for a type that ends on a deployment');
      }
    });

    it('sdlc-delivery step 4 leaves the owner\'s reasons out of "fix the cause"', () => {
      const text = delivery(full(AGENT));
      expect(line(text, '4. Run `sdlc sync`, then `sdlc merge <issue> --pr <number>`')).toContain(
        'fix the cause and run it again, except a reason that makes it the owner\'s merge (below), which is not yours to fix',
      );
    });

    it('sdlc-execution says a refusal can list owner reasons, and to push nothing between the review and its evidence', () => {
      const text = execution(full(FLOW + AGENT))!;
      const refused = line(text, '- Refused');
      expect(refused).toContain('A refusal can also list owner reasons (a risk path, an unsafe gap since the plan was approved): those are not yours to fix.');
      expect(refused).toContain('Fix the rest and run it again; it then ends in the owner outcome above, and you run `sdlc review handoff <issue> --pr <number>`.');
      expect(text).toContain('Push nothing between the review and this record: the evidence binds to the PR\'s head when `sdlc evidence add` runs');
    });

    it('tells the agent to run sdlc sync before every sdlc merge, with no condition', () => {
      for (const [name, text] of texts()) {
        expect(text, name).toMatch(/Run `sdlc sync`(, then| before) `sdlc merge/);
        expect(text, name).not.toContain('first `sdlc sync` when a `Queued for sync` message was shown');
      }
      expect(line(blockText(full(AGENT)), 'Merge a task PR with')).toContain('Run `sdlc sync` before `sdlc merge`.');
      // Not in the text of the other policies.
      for (const extra of ['', 'merge_policy: agent_on_request\n']) expect(blockText(full(extra))).not.toContain('Run `sdlc sync` before `sdlc merge`');
    });
  });

  it('without merge paths the block lists none and shows no empty list', () => {
    const text = blockText(full('merge_policy: agent_when_green\n'));
    expect(text).toContain('`sdlc merge <issue> --pr <number>`');
    expect(text).toContain('No risk paths are configured');
    expect(text).toContain('No security paths are configured');
    expect(text).not.toContain('infra/**');
  });

  it('the block keeps the owner-only and on-request wording as it was', () => {
    expect(blockText(full())).toContain(
      '### Merge and deploy authority\n- Only the owner merges. Never merge a PR yourself, even when it is green: hand over and wait.\n- Never `gh pr merge --admin`;',
    );
    expect(blockText(full('merge_policy: agent_on_request\n'))).toContain(
      '### Merge and deploy authority\n- Merge a PR only when the owner explicitly asks for that merge in the current turn and the required checks and reviews have passed.\n- Never `gh pr merge --admin`;',
    );
    for (const text of [blockText(full()), blockText(full('merge_policy: agent_on_request\n'))]) {
      expect(text).not.toContain('sdlc merge');
      expect(text).not.toContain('Verdict');
      expect(text).not.toContain('--disable-auto');
    }
  });

  it('sdlc-delivery merges with sdlc merge behind the recorded gates and hands the owner what is the owner\'s', () => {
    const text = delivery(full(AGENT));
    for (const part of [
      '`sdlc merge <issue> --pr <number>`',
      'never `gh pr merge`',
      'gh pr merge --disable-auto <number>',
      'sdlc evidence add <issue> --kind review --pr <number> --ref <link>',
      '--kind security',
      'sdlc-security-reviewer',
      'sdlc gate run --task <issue>',
      '`Verdict: ready`',
      'sdlc task block <issue> --question "<question>"',
      'sdlc review handoff',
      'sdlc reconcile --issue <issue>',
      '- `infra/**`',
      '  - `src/auth/**`',
      'no-verify',
      'worktree-prune',
    ]) {
      expect(text, part).toContain(part);
    }
    expect(text).not.toContain('Only the owner merges');
    expect(text).not.toContain('Merge only when the owner explicitly asks');
    // Section 2 is the merge; section 3 is still the deploy.
    expect(text.indexOf('`sdlc merge <issue> --pr <number>`')).toBeGreaterThan(text.indexOf('## 2. Merge'));
    expect(text.indexOf('`sdlc merge <issue> --pr <number>`')).toBeLessThan(text.indexOf('## 3. Deploy'));
  });

  it('sdlc-delivery stays as it was for the other policies', () => {
    expect(delivery(full())).toContain(
      '## 2. Merge\n\nOnly the owner merges. Never merge a PR yourself, even when it is green. When the owner has merged, run `sdlc reconcile --issue <issue>`.\n',
    );
    expect(delivery(full('merge_policy: agent_on_request\n'))).toContain(
      '## 2. Merge\n\nMerge only when the owner explicitly asks for that merge in the current turn and the required checks and reviews have passed. When it is merged, run `sdlc reconcile --issue <issue>`.\n',
    );
    for (const text of [delivery(full()), delivery(full('merge_policy: agent_on_request\n'))]) {
      expect(text).not.toContain('sdlc merge');
      expect(text).not.toContain('Verdict');
    }
  });

  it.each(HARNESSES)('%s: sdlc-execution is rendered with agent merges and a flow block, after the three skills', harness => {
    const changes = changesFor(full(FLOW + AGENT), harness);
    expect(kitSkills(changes).map(c => c.path)).toEqual(
      [...SKILLS, 'sdlc-execution'].map(skill => `${SKILL_DIR[harness]}/${skill}/SKILL.md`),
    );
    const { data, body } = parseFrontMatter(execution(full(FLOW + AGENT), harness)!);
    expect(data.name).toBe('sdlc-execution');
    expect(String(data.description)).toMatch(/^Use when running one Ready task on your own/);
    expect(Object.keys(data).sort()).toEqual(['description', 'name']);
    expect(body.trim().length).toBeGreaterThan(200);
  });

  it('sdlc-execution is left out without agent merges and without a flow block', () => {
    expect(execution(full(AGENT))).toBeUndefined();
    expect(execution(full(FLOW))).toBeUndefined();
    expect(execution(full())).toBeUndefined();
    expect(execution(full(FLOW + 'merge_policy: agent_on_request\n'))).toBeUndefined();
    for (const harness of HARNESSES) {
      expect(kitSkills(changesFor(full(AGENT), harness)).map(c => c.path)).toEqual(
        SKILLS.map(skill => `${SKILL_DIR[harness]}/${skill}/SKILL.md`),
      );
    }
  });

  it('sdlc-execution walks one task from the pull to Awaiting deployment and never deploys', () => {
    const text = execution(full(FLOW + AGENT))!;
    for (const part of [
      'sdlc task pull',
      'sdlc worktree start <issue>',
      'sdlc gate run --task <issue>',
      '`touch`',
      '`Scope: final`',
      '`Targets: <name>, <name>`',
      'sdlc-final-reviewer',
      'sdlc-security-reviewer',
      '`Verdict: ready`',
      'sdlc evidence add <issue> --kind review --pr <number> --ref <link>',
      '--kind security',
      '`sdlc merge <issue> --pr <number>`',
      'sdlc reconcile --issue <issue>',
      'sdlc review handoff <issue> --pr <number>',
      'sdlc task block <issue> --question "<question>"',
      'gh pr merge --disable-auto <number>',
      'Awaiting deployment',
      'never deploy',
      'release PR',
      '  - `src/auth/**`',
    ]) {
      expect(text, part).toContain(part);
    }
    // It never records a deployment, and never merges around the gates.
    expect(text).not.toContain('sdlc deploy record');
    expect(text).not.toContain('--auto');
    expect(text.indexOf('sdlc task pull')).toBeLessThan(text.indexOf('`sdlc merge <issue> --pr <number>`'));
  });

  it('sdlc-execution says so when no path is configured', () => {
    const text = execution(loadConfigFromString(`${FULL}${FLOW}merge_policy: agent_when_green\n`))!;
    expect(text).toContain('No security paths are configured');
    expect(text).not.toContain('src/auth/**');
  });

  it('writes LF text with no template syntax left, and the skills are the same for every harness except where they live', () => {
    const cfg = full(FLOW + AGENT);
    for (const harness of HARNESSES) {
      for (const change of changesFor(cfg, harness)) {
        const geminiCommand = change.path.startsWith('.gemini/commands/');
        const content = (change as { content: string }).content.replace(geminiCommand ? '{{args}}' : '', '');
        expect(content, change.path).not.toMatch(/\{\{|\}\}/);
        expect(content, change.path).not.toContain('\r');
        expect(content, change.path).not.toContain('<!-- sdlc:');
        expect(content, change.path).not.toMatch(/undefined|\[object/);
      }
    }
    const strip = (harness: Harness) => kitSkills(changesFor(cfg, harness)).map(c => c.content);
    expect(strip('claude')).toEqual(strip('gemini'));
    expect(strip('codex')).toEqual(strip('agents-md'));
    expect(strip('claude')).toEqual(strip('codex'));
  });

  it('is managed like the other skills: the second install changes nothing and uninstall removes it', () => {
    const fs = memoryFs();
    const changes = changesFor(full(FLOW + AGENT), 'claude');
    applyPlan(planApply(changes, fs, readManifest(fs), { overwriteModified: false }), fs, { removeObsolete: false });
    expect(fs.files.has('.claude/skills/sdlc-execution/SKILL.md')).toBe(true);
    expect(planApply(changes, fs, readManifest(fs), { overwriteModified: false }).writes).toEqual([]);
    applyPlan(planUninstall(fs, readManifest(fs)!), fs, { removeObsolete: false });
    expect(fs.files.has('.claude/skills/sdlc-execution/SKILL.md')).toBe(false);
  });

  it.each(HARNESSES)('%s: with agent merges (golden)', harness => {
    expectGolden(`instructions/agent-merge/${harness}`, changesFor(full(FLOW + AGENT), harness));
  });
});

describe('the skills', () => {
  const skill = (name: (typeof SKILLS)[number], cfg: Config = full(), harness: Harness = 'claude'): string =>
    files(changesFor(cfg, harness)).find(c => c.path.endsWith(`${name}/SKILL.md`))!.content;

  it('sdlc-task-tracking gives the exact commands', () => {
    const text = skill('sdlc-task-tracking');
    for (const command of [
      'sdlc task new --type',
      'sdlc task new --issue',
      'sdlc stage start',
      'sdlc stage publish',
      '--needs-approval',
      'sdlc approve <issue> approve',
      '--comment-url',
      'sdlc evidence add <issue> --kind backup',
      'sdlc review handoff <issue> --pr',
      'sdlc status',
      'sdlc reconcile',
      'sdlc task checkpoint',
      'sdlc task set-type',
    ]) {
      expect(text).toContain(command);
    }
    expect(text).toMatch(/never paste logs/i);
    expect(text).toContain('npx -y agentic-sdlc-kit@1.2.3');
    expect(text).toContain('`shop-owner`');
    expect(text).toContain('`shop-lead`');
  });

  it('sdlc-task-tracking tells how the owner decides in words, what the proof is and what a refusal means', () => {
    const text = skill('sdlc-task-tracking');
    for (const term of [
      'in any language',
      '/approve [issue]',
      'sdlc approve <issue> <action> --from-prompt <key>',
      '100 % sure',
      'a question, a change request, a mixed answer, a quote or anything unclear is not a decision',
      'the exact phrase in quotes in the owner\'s language',
      'never run `--from-prompt` on text the owner did not just write',
      'prompt-judged',
      'the first 280 characters of the normalised text',
      '`@` is neutralised and `<` escaped',
      'one line for each task',
      '/approve 11',
      'schvaľujem #11',
      'never picks a task for `/cancel <reason>` from the board',
      'newer than the first time the task records',
      'a task that records no time yet is cancelled with `--comment-url`',
      'is never queued for `sdlc sync`',
      "<<'SDLC_PROMPT'",
      "a delimiter that does not occur in the owner's text",
    ]) {
      expect(text, term).toContain(term);
    }
    // A yes in chat is no longer sent back to the owner to type a command.
    expect(text).not.toContain('ask them to type it as the first line of their next prompt');
    // The delimiter of the heredoc is not one an owner's text is likely to hold.
    expect(text).not.toContain("<<'EOF'");
  });

  it('sdlc-delivery points to the other ways the owner decides, in the sections that name only the comment', () => {
    const text = skill('sdlc-delivery');
    const pointer = 'The owner can also decide in the session; see `sdlc-task-tracking` section 3.';
    // The sections on acceptance, confirmation and cancellation each carry it.
    expect(text.split(pointer)).toHaveLength(3);
    expect(text.indexOf(pointer)).toBeGreaterThan(text.indexOf('## 4. Types that end on the owner'));
  });

  it('sdlc-delivery walks review, merge, deploy, record, reconcile and Done', () => {
    const text = skill('sdlc-delivery');
    for (const part of [
      'sdlc review handoff',
      'sdlc deploy record --target',
      '--sha',
      '--verify',
      'sdlc reconcile',
      'Scope: partial',
      'Scope: final',
      'cancel',
      'explicit confirmation',
      'Done',
    ]) {
      expect(text).toContain(part);
    }
    expect(text).toContain('`web`');
    expect(text).toContain('.github/workflows/deploy-web.yml');
    expect(text).toMatch(/Only the owner merges/);
    expect(skill('sdlc-delivery', full('merge_policy: agent_on_request\n'))).not.toMatch(/Only the owner merges/);
  });

  it('sdlc-delivery has no deploy section without targets', () => {
    const text = skill('sdlc-delivery', minimal());
    expect(text).not.toMatch(/sdlc deploy record/);
    expect(text).not.toMatch(/Deployment targets/);
  });

  it('sdlc-orientation is a template with marked placeholders', () => {
    const text = skill('sdlc-orientation');
    expect(text.match(/\[FILL IN:/g)!.length).toBeGreaterThanOrEqual(5);
    for (const heading of ['Purpose', 'Architecture map', 'Commands', 'Gotchas']) {
      expect(text).toMatch(new RegExp(`^## ${heading}`, 'm'));
    }
    expect(text).toContain('`npm test`');
    expect(text).toContain('`main`');
  });

  it('the skills are the same for every harness except where they live', () => {
    const cfg = full();
    const strip = (harness: Harness) => kitSkills(changesFor(cfg, harness)).map(c => c.content);
    expect(strip('claude')).toEqual(strip('gemini'));
    expect(strip('codex')).toEqual(strip('agents-md'));
    expect(strip('claude')).toEqual(strip('codex'));
  });
});

/** Every `sdlc ...` command the generated text shows must exist, with the options it uses. */
describe('the commands the text shows exist', () => {
  const program = buildProgram();

  /** The `sdlc ...` spans in `text`: inline code and the lines of fenced blocks. */
  function spans(text: string): string[] {
    const found: string[] = [];
    let fenced = false;
    for (const line of text.split('\n')) {
      if (line.trimStart().startsWith('```')) {
        fenced = !fenced;
        continue;
      }
      if (fenced) {
        const code = line.replace(/\s+#.*$/, '').trim();
        if (code.startsWith('sdlc ')) found.push(code);
        continue;
      }
      for (const match of line.matchAll(/`([^`]+)`/g)) {
        if (match[1]!.startsWith('sdlc ')) found.push(match[1]!);
      }
    }
    return found;
  }

  /** Words outside double quotes. */
  function words(span: string): string[] {
    const out: string[] = [];
    let quoted = false;
    let current = '';
    for (const ch of span) {
      if (ch === '"') {
        quoted = !quoted;
        current += ch;
      } else if (!quoted && /\s/.test(ch)) {
        if (current) out.push(current);
        current = '';
      } else {
        current += ch;
      }
    }
    if (current) out.push(current);
    return out.filter(w => !w.startsWith('"'));
  }

  const longFlags = (command: Command): string[] => command.options.map(o => o.long ?? '');

  function check(span: string): string[] {
    const problems: string[] = [];
    const [, ...rest] = words(span);
    let command: Command = program;
    let i = 0;
    while (i < rest.length) {
      const next = command.commands.find(c => c.name() === rest[i]);
      if (!next) break;
      command = next;
      i++;
    }
    if (command === program) return [`"${span}": not a command`];
    if (command.commands.length > 0) problems.push(`"${span}": needs a subcommand`);
    for (const word of rest.slice(i)) {
      if (!word.startsWith('--')) continue;
      const flag = word.replace(/=.*$/, '');
      if (!longFlags(command).includes(flag) && !longFlags(program).includes(flag)) {
        problems.push(`"${span}": ${command.name()} has no ${flag}`);
      }
    }
    return problems;
  }

  it('finds the spans it is meant to check', () => {
    expect(spans('Run `sdlc task new --type x` now.\n```\nsdlc status   # read-only\n```\n')).toEqual([
      'sdlc task new --type x',
      'sdlc status',
    ]);
    expect(check('sdlc task new --type x --title "a --b"')).toEqual([]);
    expect(check('sdlc task nope')).not.toEqual([]);
    expect(check('sdlc task new --nope')).not.toEqual([]);
    expect(check('sdlc task')).not.toEqual([]);
  });

  it.each(HARNESSES)('%s: block and skills only use real commands and options', harness => {
    const problems: string[] = [];
    let checked = 0;
    // The text of a config without `flow`, and the longer text of one with it, one with a `release` block, and one with agent merges.
    for (const cfg of [full(), full(FLOW), full(RELEASE), full(FLOW + AGENT)]) {
      const data = { ...renderData(cfg), roles: ROLES.slice(0, 1) };
      for (const change of changesFor(cfg, harness, data)) {
        for (const span of spans((change as { content: string }).content)) {
          checked++;
          problems.push(...check(span));
        }
      }
    }
    expect(problems).toEqual([]);
    expect(checked).toBeGreaterThan(60);
  });

  it.each(HARNESSES)('%s: the commands of a flow block are real commands with real options', harness => {
    const cfg = full(FLOW);
    const found = changesFor(cfg, harness).flatMap(change => spans((change as { content: string }).content));
    expect(found).toEqual(
      expect.arrayContaining([
        'sdlc task new',
        'sdlc task pull <issue>',
        'sdlc task pull',
        'sdlc stage start <issue> <phase>',
        'sdlc task pull [<issue>] [--agent <name>]',
        // The feature group commands, in the block and in the skill.
        'sdlc group new --title "<title>" --summary "<one line>"',
        'sdlc group add <group> <issue>',
        'sdlc group remove <group> <issue>',
        'sdlc task new --type <id> --title "<title>" --summary "<one line>" --group <group>',
      ]),
    );
    expect(found.flatMap(check)).toEqual([]);
  });

  it.each(HARNESSES)('%s: the commands of agent merges are real commands with real options', harness => {
    const cfg = full(FLOW + AGENT);
    const found = changesFor(cfg, harness).flatMap(change => spans((change as { content: string }).content));
    expect(found).toEqual(
      expect.arrayContaining([
        'sdlc merge <issue> --pr <number>',
        'sdlc evidence add <issue> --kind review --pr <number> --ref <link>',
        'sdlc evidence add <issue> --kind security --pr <number> --ref <link>',
        'sdlc task block <issue> --question "<question>"',
        'sdlc gate run --task <issue>',
        'sdlc worktree start <issue>',
        'sdlc review handoff <issue> --pr <number>',
        'sdlc reconcile --issue <issue>',
      ]),
    );
    expect(found.flatMap(check)).toEqual([]);
  });

  it.each(HARNESSES)('%s: the gate commands of a quality block are real commands with real options', harness => {
    const cfg = full(QUALITY);
    const found = changesFor(cfg, harness).flatMap(change => spans((change as { content: string }).content));
    expect(found).toEqual(expect.arrayContaining(['sdlc gate run --task <issue>', 'sdlc gate plan --task <issue>', 'sdlc gate plan --files <path>...']));
    expect(found.flatMap(check)).toEqual([]);
  });
});
