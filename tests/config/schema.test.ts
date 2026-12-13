import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  type ConfigIssue,
  ConfigValidationError,
  loadConfig,
  loadConfigFromString,
  parseConfig,
  setMcpIdValidator,
  targetByName,
  typeRegistry,
} from '../../src/config/schema.js';
import { BUILTIN_TYPES, ConfigError } from '../../src/core/taskTypes.js';

const PACKAGE_VERSION = (
  JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../package.json'), 'utf8')) as {
    version: string;
  }
).version;

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), '../fixtures/config/valid.yaml');

const HEADER = `
version: 1
harnesses: [claude]
mode: enforce
github:
  repo: acme/shop
  default_branch: main
  project: { owner: acme, owner_type: org }
owners: [shop-owner]
`;

/** Builds a minimal valid config text, overriding the task_types/targets sections. */
function config(sections: { taskTypes?: string; targets?: string; header?: string } = {}): string {
  return [
    sections.header ?? HEADER,
    sections.taskTypes ?? 'task_types:\n  enabled: [tooling]\n',
    sections.targets ?? '',
  ].join('\n');
}

const messageOf = (text: string): string => {
  try {
    parseConfig(text);
  } catch (err) {
    expect(err).toBeInstanceOf(ConfigError);
    return (err as ConfigError).message;
  }
  throw new Error('expected parseConfig to throw');
};

describe('parseConfig / loadConfig', () => {
  it('parses the valid fixture', () => {
    const cfg = loadConfig(FIXTURE);
    expect(cfg.github.repo).toBe('acme/shop');
    expect(cfg.github.defaultBranch).toBe('main');
    expect(cfg.github.project).toEqual({ owner: 'acme', ownerType: 'org', number: 7 });
    expect(cfg.mergePolicy).toBe('owner_only');
    expect(cfg.contentLanguage).toBe('en');
    expect(cfg.qualityGate).toEqual(['npm test']);
    expect(cfg.targets[0].environment).toBe('production-web');
    expect(cfg.targets[1].environment).toBe('production-api');
    expect(cfg.targets[1].deploy).toEqual({ via: 'script', command: './scripts/deploy-api.sh' });
    expect(cfg.stack).toEqual({
      superpowers: true,
      graphify: true,
      branchProtection: true,
      actions: false,
    });
    expect(cfg.models.claude).toEqual({ deep: 'opus', standard: 'sonnet', fast: 'haiku' });
  });

  it('maps custom types from snake_case YAML to TaskTypeDef', () => {
    const cfg = loadConfig(FIXTURE);
    expect(cfg.taskTypes.custom).toEqual([
      {
        id: 'infra-change',
        label: 'Infra change',
        phases: ['intake', 'brainstorming', 'planning', 'implementation', 'review', 'delivery'],
        endsOn: 'deploy',
        requiresBeforeReview: ['backup'],
        targetsRequired: true,
      },
    ]);
  });

  it('applies defaults for optional fields', () => {
    const cfg = parseConfig(config());
    expect(cfg.contentLanguage).toBe('en');
    expect(cfg.mergePolicy).toBe('owner_only');
    expect(cfg.merge).toBeUndefined();
    expect(cfg.qualityGate).toEqual([]);
    expect(cfg.targets).toEqual([]);
    expect(cfg.models).toEqual({});
    expect(cfg.taskTypes.custom).toEqual([]);
    expect(cfg.github.project.number).toBeUndefined();
    expect(cfg.stack).toEqual({
      superpowers: true,
      graphify: true,
      branchProtection: true,
      actions: true,
    });
  });

  it('defaults custom type fields: requires_before_review to [] and targets_required to false', () => {
    const cfg = parseConfig(
      config({
        taskTypes: `task_types:
  enabled: []
  custom:
    - { id: runbook, label: Runbook, phases: [intake, delivery], ends_on: merge }
`,
      }),
    );
    expect(cfg.taskTypes.custom[0]).toEqual({
      id: 'runbook',
      label: 'Runbook',
      phases: ['intake', 'delivery'],
      endsOn: 'merge',
      requiresBeforeReview: [],
      targetsRequired: false,
    });
  });

  it('defaults environment to production for a single target and production-<name> for several', () => {
    const single = parseConfig(
      config({
        targets: `targets:
  - { name: web, deploy: { via: manual } }
`,
      }),
    );
    expect(single.targets.map(t => t.environment)).toEqual(['production']);

    const several = parseConfig(
      config({
        targets: `targets:
  - { name: web, deploy: { via: manual } }
  - { name: api, deploy: { via: release } }
`,
      }),
    );
    expect(several.targets.map(t => t.environment)).toEqual(['production-web', 'production-api']);
    expect(several.targets.map(t => t.paths)).toEqual([[], []]);
  });

  it('refuses two targets sharing an environment', () => {
    const msg = messageOf(
      config({
        targets: `targets:
  - { name: web, environment: production, deploy: { via: manual } }
  - { name: api, environment: production, deploy: { via: manual } }
`,
      }),
    );
    expect(msg).toContain('unique environment');
    expect(msg).toContain('targets[1].environment');
  });

  it('refuses a defaulted environment that collides with an explicit one', () => {
    const msg = messageOf(
      config({
        targets: `targets:
  - { name: api, environment: production-web, deploy: { via: manual } }
  - { name: web, deploy: { via: manual } }
`,
      }),
    );
    expect(msg).toContain('unique environment');
  });

  it('refuses duplicate target names', () => {
    const msg = messageOf(
      config({
        targets: `targets:
  - { name: web, environment: production-a, deploy: { via: manual } }
  - { name: web, environment: production-b, deploy: { via: manual } }
`,
      }),
    );
    expect(msg).toContain('duplicate target name "web"');
  });

  it('refuses target names that are not lowercase kebab-case', () => {
    for (const name of ['Web', 'web_app', 'web app', '-web']) {
      const msg = messageOf(
        config({ targets: `targets:\n  - { name: "${name}", deploy: { via: manual } }\n` }),
      );
      expect(msg).toContain('targets[0].name');
      expect(msg).toContain('lowercase kebab-case');
    }
  });

  it('refuses custom type ids that are not lowercase kebab-case', () => {
    for (const id of ['Infra', 'infra_change', 'infra change']) {
      const msg = messageOf(
        config({
          taskTypes: `task_types:
  enabled: []
  custom:
    - { id: "${id}", label: Infra, phases: [intake], ends_on: merge }
`,
        }),
      );
      expect(msg).toContain('task_types.custom[0].id');
      expect(msg).toContain('lowercase kebab-case');
    }
  });

  it('refuses any version other than 1', () => {
    const msg = messageOf(config({ header: HEADER.replace('version: 1', 'version: 2') }));
    expect(msg).toContain('version');
  });

  it('refuses deploy-ending types enabled with no targets', () => {
    const msg = messageOf(
      config({ taskTypes: 'task_types:\n  enabled: [feature]\n', targets: 'targets: []\n' }),
    );
    expect(msg).toContain('requires at least one target');
    expect(msg).toContain('feature');
  });

  it('refuses a custom deploy-ending type with no targets', () => {
    const msg = messageOf(
      config({
        taskTypes: `task_types:
  enabled: []
  custom:
    - { id: infra-change, label: Infra change, phases: [intake, delivery], ends_on: deploy }
`,
      }),
    );
    expect(msg).toContain('requires at least one target');
    expect(msg).toContain('infra-change');
  });

  it('refuses a custom type that requires targets when no target is configured', () => {
    const msg = messageOf(
      config({
        taskTypes: `task_types:
  enabled: []
  custom:
    - { id: rollout, label: Rollout, phases: [intake, delivery], ends_on: merge, targets_required: true }
`,
      }),
    );
    expect(msg).toContain('requires at least one target');
    expect(msg).toContain('rollout');
  });

  it('accepts a custom targets_required type once a target exists', () => {
    const cfg = parseConfig(
      config({
        taskTypes: `task_types:
  enabled: []
  custom:
    - { id: rollout, label: Rollout, phases: [intake, delivery], ends_on: merge, targets_required: true }
`,
        targets: 'targets:\n  - { name: web, deploy: { via: manual } }\n',
      }),
    );
    expect(cfg.taskTypes.custom[0].targetsRequired).toBe(true);
  });

  it('accepts deploy-ending types once a target exists', () => {
    const cfg = parseConfig(
      config({
        taskTypes: 'task_types:\n  enabled: [feature, bugfix]\n',
        targets: 'targets:\n  - { name: web, deploy: { via: manual } }\n',
      }),
    );
    expect(cfg.targets).toHaveLength(1);
  });

  it('refuses invalid repo slug and empty owners', () => {
    const badRepo = HEADER.replace('acme/shop', 'not-a-slug');
    expect(() => parseConfig(config({ header: badRepo }))).toThrow(ConfigError);
    expect(messageOf(config({ header: badRepo }))).toContain('github.repo');

    const noOwners = HEADER.replace('owners: [shop-owner]', 'owners: []');
    expect(() => parseConfig(config({ header: noOwners }))).toThrow(ConfigError);
    expect(messageOf(config({ header: noOwners }))).toContain('owners');
  });

  it('defaults agents to an empty list and reads agent logins', () => {
    expect(parseConfig(config()).agents).toEqual([]);
    const header = HEADER.replace('owners: [shop-owner]', 'owners: [shop-owner]\nagents: [agent-bot, \"deploy-app[bot]\"]');
    expect(parseConfig(config({ header })).agents).toEqual(['agent-bot', 'deploy-app[bot]']);
  });

  it('refuses a login listed both as owner and as agent, in any letter case', () => {
    const header = HEADER.replace('owners: [shop-owner]', 'owners: [shop-owner]\nagents: [Shop-Owner]');
    expect(messageOf(config({ header }))).toContain(
      'agents[0]: "Shop-Owner" is also listed under owners; a login is either an owner or an agent',
    );
  });

  it('lists every issue path in a single ConfigError', () => {
    const header = HEADER.replace('acme/shop', 'nope').replace('owners: [shop-owner]', 'owners: []');
    const msg = messageOf(header + 'task_types:\n  enabled: [tooling]\n');
    expect(msg).toContain('github.repo');
    expect(msg).toContain('owners');
  });

  it('refuses unknown enabled type ids', () => {
    const msg = messageOf(config({ taskTypes: 'task_types:\n  enabled: [feature, hotfix]\n' }));
    expect(msg).toContain('task_types');
    expect(msg).toContain('hotfix');
  });

  it('refuses duplicate enabled type ids', () => {
    const msg = messageOf(config({ taskTypes: 'task_types:\n  enabled: [tooling, spike, tooling]\n' }));
    expect(msg).toContain('duplicate enabled task type id "tooling"');
  });

  it('refuses a custom type that shadows a built-in', () => {
    const msg = messageOf(
      config({
        taskTypes: `task_types:
  enabled: []
  custom:
    - { id: feature, label: Feature, phases: [intake], ends_on: merge }
`,
      }),
    );
    expect(msg).toContain('collides with a built-in');
  });

  it('refuses duplicate custom type ids', () => {
    const msg = messageOf(
      config({
        taskTypes: `task_types:
  enabled: []
  custom:
    - { id: runbook, label: Runbook, phases: [intake], ends_on: merge }
    - { id: runbook, label: Runbook 2, phases: [intake], ends_on: merge }
`,
      }),
    );
    expect(msg).toContain('duplicate custom task type id "runbook"');
  });

  it('requires phases and label on custom types', () => {
    const noPhases = messageOf(
      config({
        taskTypes: `task_types:
  enabled: []
  custom:
    - { id: runbook, label: Runbook, ends_on: merge }
`,
      }),
    );
    expect(noPhases).toContain('task_types.custom[0].phases');

    const noLabel = messageOf(
      config({
        taskTypes: `task_types:
  enabled: []
  custom:
    - { id: runbook, phases: [intake], ends_on: merge }
`,
      }),
    );
    expect(noLabel).toContain('task_types.custom[0].label');
  });

  it('keeps requires_before_review to backup and dry_run: review and security evidence is bound to a PR head, not a handoff', () => {
    const custom = (kinds: string): string =>
      config({
        taskTypes: `task_types:
  enabled: []
  custom:
    - { id: runbook, label: Runbook, phases: [intake, delivery], ends_on: merge, requires_before_review: [${kinds}] }
`,
      });
    expect(parseConfig(custom('backup, dry_run')).taskTypes.custom[0]?.requiresBeforeReview).toEqual(['backup', 'dry_run']);
    expect(messageOf(custom('review'))).toContain('task_types.custom[0].requires_before_review');
    expect(messageOf(custom('security'))).toContain('task_types.custom[0].requires_before_review');
  });

  it('rejects unknown keys and bad enum values', () => {
    expect(messageOf(config({ header: HEADER + 'merge_polcy: owner_only\n' }))).toContain(
      'merge_polcy',
    );
    expect(messageOf(config({ header: HEADER.replace('enforce', 'strict') }))).toContain('mode');
    expect(
      messageOf(config({ header: HEADER + 'merge_policy: anyone\n' })),
    ).toContain('merge_policy');
  });

  it('wraps YAML syntax errors in ConfigError', () => {
    expect(() => parseConfig('version: [1')).toThrow(ConfigError);
    expect(() => parseConfig('')).toThrow(ConfigError);
  });
});

describe('loadConfig', () => {
  it('wraps a missing file in ConfigError naming the path', () => {
    expect(() => loadConfig('/nonexistent/sdlc.config.yaml')).toThrow(ConfigError);
    expect(() => loadConfig('/nonexistent/sdlc.config.yaml')).toThrow('/nonexistent/sdlc.config.yaml');
  });
});

describe('typeRegistry', () => {
  it('combines enabled built-ins with custom types', () => {
    const reg = typeRegistry(loadConfig(FIXTURE));
    expect([...reg.keys()]).toEqual([
      'feature',
      'bugfix',
      'tooling',
      'analysis',
      'production-data',
      'artifact',
      'spike',
      'infra-change',
    ]);
    expect(reg.get('infra-change')?.endsOn).toBe('deploy');
  });
});

describe('targetByName', () => {
  it('returns the named target', () => {
    const cfg = loadConfig(FIXTURE);
    expect(targetByName(cfg, 'api').environment).toBe('production-api');
  });

  it('throws ConfigError listing configured targets for an unknown name', () => {
    const cfg = loadConfig(FIXTURE);
    expect(() => targetByName(cfg, 'mobile')).toThrow(ConfigError);
    expect(() => targetByName(cfg, 'mobile')).toThrow('web, api');
  });
});

/** A minimal valid config whose header is extended with extra top-level sections. */
const withSections = (sections: string): string => config({ header: `${HEADER}${sections}` });

describe('mcp section', () => {
  it('defaults to the github server, project scope and the remote transport', () => {
    expect(parseConfig(config()).mcp).toEqual({
      servers: ['github'],
      scope: 'project',
      githubTransport: 'remote',
    });
  });

  it('maps snake_case YAML to camelCase', () => {
    const cfg = parseConfig(
      withSections('mcp:\n  servers: [github, context7]\n  scope: user\n  github_transport: local\n'),
    );
    expect(cfg.mcp).toEqual({ servers: ['github', 'context7'], scope: 'user', githubTransport: 'local' });
  });

  it('accepts a partial section and fills the rest', () => {
    expect(parseConfig(withSections('mcp:\n  scope: user\n')).mcp).toEqual({
      servers: ['github'],
      scope: 'user',
      githubTransport: 'remote',
    });
  });

  it('refuses an unknown server id, naming the catalog ids', () => {
    const message = messageOf(withSections('mcp:\n  servers: [nope]\n'));
    expect(message).toContain('mcp.servers');
    expect(message).toContain('nope');
    expect(message).toContain('github, context7, playwright');
  });

  it('refuses a bad scope or transport and unknown keys', () => {
    expect(messageOf(withSections('mcp:\n  scope: global\n'))).toContain('mcp.scope');
    expect(messageOf(withSections('mcp:\n  github_transport: ssh\n'))).toContain('mcp.github_transport');
    expect(messageOf(withSections('mcp:\n  extra: 1\n'))).toContain('mcp');
  });

  it('asks an injected validator, so the catalog can replace the built-in list', () => {
    const restore = setMcpIdValidator(ids => ids.map(id => `custom check rejects ${id}`));
    try {
      expect(messageOf(withSections('mcp:\n  servers: [github]\n'))).toContain('custom check rejects github');
    } finally {
      restore();
    }
    expect(parseConfig(withSections('mcp:\n  servers: [github]\n')).mcp.servers).toEqual(['github']);
  });
});

describe('kit_ref', () => {
  it('defaults to v<package version>', () => {
    expect(parseConfig(config()).kitRef).toBe(`v${PACKAGE_VERSION}`);
  });

  it('can be set to a tag or branch', () => {
    expect(parseConfig(withSections('kit_ref: main\n')).kitRef).toBe('main');
    expect(parseConfig(withSections('kit_ref: feat/plan-2\n')).kitRef).toBe('feat/plan-2');
  });

  it('refuses a value that is not a plain git ref name', () => {
    expect(messageOf(withSections('kit_ref: "main; rm -rf ."\n'))).toContain('kit_ref');
    expect(messageOf(withSections('kit_ref: ""\n'))).toContain('kit_ref');
  });

  it('gives an example that exists on npm (v0.1.0 and v0.2.0 never did)', () => {
    const message = messageOf(withSections('kit_ref: "main; rm -rf ."\n'));
    expect(message).toContain('e.g. "v0.3.0" or "main"');
    expect(message).not.toMatch(/v0\.[12]\.0/);
  });
});

describe('reconcile section', () => {
  it('defaults closed_lookback_days to 30', () => {
    expect(parseConfig(config()).reconcile).toEqual({ closedLookbackDays: 30 });
  });

  it('reads closed_lookback_days', () => {
    expect(parseConfig(withSections('reconcile: { closed_lookback_days: 7 }\n')).reconcile).toEqual({
      closedLookbackDays: 7,
    });
  });

  it('refuses zero, negative and fractional values', () => {
    for (const bad of ['0', '-3', '1.5']) {
      expect(messageOf(withSections(`reconcile: { closed_lookback_days: ${bad} }\n`))).toContain(
        'reconcile.closed_lookback_days',
      );
    }
  });
});

describe('secrets section', () => {
  it('has defaults', () => {
    expect(parseConfig(config()).secrets).toEqual({
      localStore: 'auto',
      productionStore: 'GitHub Actions environment secrets',
      allow: [],
    });
  });

  it('maps snake_case YAML to camelCase; any other local store is a password-manager CLI name', () => {
    const cfg = parseConfig(
      withSections(
        'secrets:\n  local_store: op\n  production_store: GCP Secret Manager\n  allow: ["0123456789abcdef"]\n',
      ),
    );
    expect(cfg.secrets).toEqual({
      localStore: 'op',
      productionStore: 'GCP Secret Manager',
      allow: ['0123456789abcdef'],
    });
  });

  it('refuses an allow entry that is not a 16-character hex fingerprint', () => {
    for (const bad of ['xyz', '0123456789ABCDEF', '0123456789abcde', '0123456789abcdef0']) {
      const message = messageOf(withSections(`secrets:\n  allow: ["${bad}"]\n`));
      expect(message).toContain('secrets.allow[0]');
      expect(message).toContain('16');
      expect(message).toContain('hex');
    }
  });

  it('refuses an empty store name', () => {
    expect(messageOf(withSections('secrets:\n  local_store: ""\n'))).toContain('secrets.local_store');
  });
});

const QUALITY = `
quality_gate: [npm test]
quality:
  always: [npm run typecheck]
  full_when: [package.json]
  skip: ["docs/**"]
  scopes:
    - name: core
      paths: ["src/core/**"]
      unit: [npx vitest run tests/core]
`;

/** A `quality` block needs a `quality_gate` to fall back to: the smallest config that accepts one. */
const EMPTY_QUALITY = '\nquality_gate: [npm test]\nquality: {}\n';

/** The issues (path and message) `loadConfigFromString` reports for config text that must be invalid. */
const issuesOf = (text: string): ConfigIssue[] => {
  try {
    loadConfigFromString(text);
  } catch (err) {
    expect(err).toBeInstanceOf(ConfigValidationError);
    return (err as ConfigValidationError).issues;
  }
  throw new Error('expected loadConfigFromString to throw');
};

describe('quality section', () => {
  it('reads a quality block and fills the defaults', () => {
    const cfg = loadConfigFromString(withSections(QUALITY));
    expect(cfg.quality).toEqual({
      always: ['npm run typecheck'],
      fullWhen: ['package.json'],
      skip: ['docs/**'],
      scopes: [
        { name: 'core', paths: ['src/core/**'], unit: ['npx vitest run tests/core'], integration: [], e2e: [] },
      ],
      gates: { task: ['unit', 'integration', 'e2e'], release: ['unit', 'integration', 'e2e'] },
    });
  });

  it('has no quality without the block', () => {
    expect(loadConfigFromString(withSections('')).quality).toBeUndefined();
  });

  it('accepts an empty block beside a quality_gate', () => {
    expect(loadConfigFromString(withSections(EMPTY_QUALITY)).quality?.scopes).toEqual([]);
  });

  it('defaults every list of an empty block to empty and both gates to all three levels', () => {
    expect(loadConfigFromString(withSections(EMPTY_QUALITY)).quality).toEqual({
      always: [],
      fullWhen: [],
      skip: [],
      scopes: [],
      gates: { task: ['unit', 'integration', 'e2e'], release: ['unit', 'integration', 'e2e'] },
    });
  });

  it('gives each gate and each config its own default lists', () => {
    const a = loadConfigFromString(withSections(EMPTY_QUALITY)).quality;
    const b = loadConfigFromString(withSections(EMPTY_QUALITY)).quality;
    expect(a?.gates.task).not.toBe(a?.gates.release);
    expect(a?.gates.task).not.toBe(b?.gates.task);
    expect(a?.always).not.toBe(b?.always);
  });

  it('reads the commands of every level and the gates', () => {
    const cfg = loadConfigFromString(
      withSections(`
quality_gate: [npm test]
quality:
  scopes:
    - name: api
      paths: ["src/api/**", "tests/api/**"]
      unit: [npx vitest run tests/api]
      integration: [npm run test:int]
      e2e: [npm run test:e2e]
  gates:
    task: [unit]
    release: [unit, integration, e2e]
`),
    );
    expect(cfg.quality?.scopes).toEqual([
      {
        name: 'api',
        paths: ['src/api/**', 'tests/api/**'],
        unit: ['npx vitest run tests/api'],
        integration: ['npm run test:int'],
        e2e: ['npm run test:e2e'],
      },
    ]);
    expect(cfg.quality?.gates).toEqual({ task: ['unit'], release: ['unit', 'integration', 'e2e'] });
  });

  it('keeps the default for the gate that is not set', () => {
    const cfg = loadConfigFromString(withSections('\nquality_gate: [npm test]\nquality:\n  gates: { release: [unit, e2e] }\n'));
    expect(cfg.quality?.gates).toEqual({ task: ['unit', 'integration', 'e2e'], release: ['unit', 'e2e'] });
  });

  it('refuses two scopes with the same name', () => {
    const issues = issuesOf(
      withSections(`
quality_gate: [npm test]
quality:
  scopes:
    - { name: core, paths: ["src/core/**"] }
    - { name: core, paths: ["src/other/**"] }
`),
    );
    expect(issues).toEqual([
      { path: 'quality.scopes[1].name', message: expect.stringContaining('duplicate scope name "core"') },
    ]);
  });

  it('refuses a scope name that is not kebab-case', () => {
    const issues = issuesOf(
      withSections('\nquality_gate: [npm test]\nquality:\n  scopes:\n    - { name: Core Lib, paths: ["src/**"] }\n'),
    );
    expect(issues.map(i => i.path)).toEqual(['quality.scopes[0].name']);
    expect(issues[0].message).toContain('kebab-case');
  });

  it('refuses a scope without paths', () => {
    const issues = issuesOf(
      withSections('\nquality_gate: [npm test]\nquality:\n  scopes:\n    - { name: core, paths: [] }\n'),
    );
    expect(issues.map(i => i.path)).toEqual(['quality.scopes[0].paths']);
  });

  it('refuses a glob the matcher does not support in a scope path', () => {
    const issues = issuesOf(
      withSections(
        '\nquality_gate: [npm test]\nquality:\n  scopes:\n    - { name: core, paths: ["src/{a,b}/**"] }\n',
      ),
    );
    expect(issues).toEqual([
      { path: 'quality.scopes[0].paths[0]', message: expect.stringContaining('unsupported glob') },
    ]);
    expect(issues[0].message).toContain('"src/{a,b}/**"');
  });

  it('reports a bad glob in skip and in full_when under its own key', () => {
    const issues = issuesOf(withSections('\nquality_gate: [npm test]\nquality:\n  skip: ["docs/**", "!x"]\n  full_when: ["a**b"]\n'));
    expect(issues).toEqual([
      { path: 'quality.skip[1]', message: expect.stringContaining('unsupported glob "!x"') },
      { path: 'quality.full_when[0]', message: expect.stringContaining('unsupported glob "a**b"') },
    ]);
  });

  it('refuses a glob with a trailing slash, as it would match nothing', () => {
    const issues = issuesOf(withSections('\nquality_gate: [npm test]\nquality:\n  skip: ["docs/"]\n'));
    expect(issues).toEqual([
      { path: 'quality.skip[0]', message: expect.stringContaining('unsupported glob "docs/"') },
    ]);
    expect(issues[0].message).toContain('"docs/**"');
  });

  const NEEDS_GATE = 'quality needs a non-empty quality_gate to fall back to';

  it.each([
    ['scopes without a quality_gate', '\nquality:\n  scopes:\n    - { name: core, paths: ["src/**"] }\n'],
    [
      'scopes with an empty quality_gate',
      '\nquality_gate: []\nquality:\n  scopes:\n    - { name: core, paths: ["src/**"] }\n',
    ],
    ['an empty block without a quality_gate', '\nquality: {}\n'],
    ['an empty block with an empty quality_gate', '\nquality_gate: []\nquality: {}\n'],
    ['only always, with an empty quality_gate', '\nquality_gate: []\nquality:\n  always: [npm run typecheck]\n'],
    ['only skip, without a quality_gate', '\nquality:\n  skip: ["docs/**"]\n'],
  ])('refuses %s, as there is nothing to fall back to', (_label, sections) => {
    expect(issuesOf(withSections(sections))).toEqual([{ path: 'quality.scopes', message: NEEDS_GATE }]);
  });

  it('accepts an empty block, and a block of only always, beside a quality_gate', () => {
    expect(loadConfigFromString(withSections('\nquality_gate: [npm test]\nquality: {}\n')).quality?.scopes).toEqual([]);
    expect(
      loadConfigFromString(withSections('\nquality_gate: [npm test]\nquality:\n  always: [tsc]\n')).quality?.always,
    ).toEqual(['tsc']);
  });

  it('does not ask for a quality_gate when there is no quality block', () => {
    expect(loadConfigFromString(withSections('')).qualityGate).toEqual([]);
    expect(loadConfigFromString(withSections('\nquality_gate: []\n')).quality).toBeUndefined();
  });

  it('refuses an unknown gate level', () => {
    const issues = issuesOf(withSections('\nquality_gate: [npm test]\nquality:\n  gates: { task: [smoke] }\n'));
    expect(issues.map(i => i.path)).toEqual(['quality.gates.task[0]']);
  });

  it('refuses an unknown key in the block', () => {
    const issues = issuesOf(withSections('\nquality_gate: [npm test]\nquality:\n  levels: [unit]\n'));
    expect(issues).toEqual([{ path: 'quality', message: expect.stringContaining('levels') }]);
  });

  it('refuses an unknown key in a scope and in gates', () => {
    expect(
      issuesOf(
        withSections(
          '\nquality_gate: [npm test]\nquality:\n  scopes:\n    - { name: core, paths: ["src/**"], smoke: [x] }\n',
        ),
      ).map(i => i.path),
    ).toEqual(['quality.scopes[0]']);
    expect(issuesOf(withSections('\nquality_gate: [npm test]\nquality:\n  gates: { nightly: [unit] }\n')).map(i => i.path)).toEqual([
      'quality.gates',
    ]);
  });

  it('refuses an empty command', () => {
    const issues = issuesOf(withSections('\nquality_gate: [npm test]\nquality:\n  always: [""]\n'));
    expect(issues.map(i => i.path)).toEqual(['quality.always[0]']);
  });
});

describe('loadConfigFromString', () => {
  it('parses config text like parseConfig', () => {
    const text = config();
    expect(loadConfigFromString(text)).toEqual(parseConfig(text));
  });

  it('throws a ConfigValidationError carrying one entry per issue', () => {
    try {
      loadConfigFromString(withSections('reconcile: { closed_lookback_days: 0 }\nsecrets: { allow: [xyz] }\n'));
      throw new Error('expected loadConfigFromString to throw');
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigValidationError);
      expect(err).toBeInstanceOf(ConfigError);
      expect((err as ConfigValidationError).issues.map(i => i.path)).toEqual([
        'reconcile.closed_lookback_days',
        'secrets.allow[0]',
      ]);
    }
  });

  it('reports a YAML syntax error as one root issue', () => {
    try {
      loadConfigFromString('a: [unclosed');
      throw new Error('expected loadConfigFromString to throw');
    } catch (err) {
      expect((err as ConfigValidationError).issues).toEqual([
        { path: '(root)', message: expect.stringContaining('YAML syntax error') },
      ]);
    }
  });
});

describe('quality commands', () => {
  const withQuality = (always: string, unit = 'npx vitest run tests/core'): string =>
    withSections(`
quality_gate: [npm test]
quality:
  always: [${always}]
  scopes:
    - name: core
      paths: ["src/core/**"]
      unit: [${unit}]
`);
  const quotedMessage = '{changed} must not be inside quotes: the kit quotes each file name itself';

  it.each([
    ['double quotes', `'"{changed}"'`],
    ['single quotes', `"'{changed}'"`],
    ['an option value in double quotes', `'lint --files="{changed}"'`],
    ['a backslash before it', `'lint \\{changed}'`],
    ['a backslash before it, after a quoted word', `'echo "a" \\{changed}'`],
  ])('refuses {changed} in %s in an always command', (_label, command) => {
    expect(issuesOf(withQuality(command))).toEqual([{ path: 'quality.always[0]', message: quotedMessage }]);
  });

  it.each([
    ['unit', 'unit'],
    ['integration', 'integration'],
    ['e2e', 'e2e'],
  ])('refuses {changed} in quotes in a %s command, at the command', (_label, level) => {
    const issues = issuesOf(
      withSections(`
quality_gate: [npm test]
quality:
  scopes:
    - name: core
      paths: ["src/core/**"]
      ${level}: [npx run ok, 'vitest related "{changed}"']
`),
    );
    expect(issues).toEqual([{ path: `quality.scopes[0].${level}[1]`, message: quotedMessage }]);
  });

  it('accepts {changed} outside quotes, next to quoted words', () => {
    const cfg = loadConfigFromString(
      withQuality(`'vitest related --run {changed}', 'echo "a b" {changed}', "echo 'it''s' {changed}", 'echo "\\\\" {changed}'`),
    );
    expect(cfg.quality?.always).toEqual([
      'vitest related --run {changed}',
      'echo "a b" {changed}',
      "echo 'it''s' {changed}",
      'echo "\\\\" {changed}',
    ]);
  });

  describe('a here-document', () => {
    const hereDocMessage = '{changed} must not be in a here-document: the shell does not read quotes there';

    it.each([
      ['a body', '"cat <<EOF\\n{changed}\\nEOF"'],
      ['a body with a tab-stripping operator', '"cat <<-EOF\\n\\t{changed}\\nEOF"'],
      ['a body with a quoted delimiter', `"cat <<'EOF'\\n{changed}\\nEOF"`],
      ['a line after a started here-document', '"tool <<EOF && lint\\nx\\nEOF\\nlint {changed}"'],
    ])('refuses {changed} in %s of an always command', (_label, command) => {
      expect(issuesOf(withQuality(command))).toEqual([{ path: 'quality.always[0]', message: hereDocMessage }]);
    });

    it('refuses {changed} in the body of a unit command, at the command', () => {
      const issues = issuesOf(withQuality(`'echo ok'`, `'npx run ok', "cat <<EOF\\n{changed}\\nEOF"`));
      expect(issues).toEqual([{ path: 'quality.scopes[0].unit[1]', message: hereDocMessage }]);
    });

    it('reports a command that breaks both rules once, as a quotes problem', () => {
      const issues = issuesOf(withQuality('"cat <<EOF\\n\\"{changed}\\"\\nEOF"'));
      expect(issues).toEqual([{ path: 'quality.always[0]', message: quotedMessage }]);
    });

    it('accepts {changed} on the line of the operator, before the body', () => {
      const cfg = loadConfigFromString(withQuality('"tool {changed} <<EOF\\nbody\\nEOF"'));
      expect(cfg.quality?.always).toEqual(['tool {changed} <<EOF\nbody\nEOF']);
    });
  });

  it('does not look at quality_gate, where {changed} is not substituted', () => {
    const cfg = loadConfigFromString(withSections(`\nquality_gate: ['echo "{changed}"']\n`));
    expect(cfg.qualityGate).toEqual(['echo "{changed}"']);
  });

  it.each([
    ['quality_gate', 'quality_gate: ["  "]', 'quality_gate[0]'],
    ['quality_gate, empty', 'quality_gate: [""]', 'quality_gate[0]'],
    ['quality.always', 'quality_gate: [npm test]\nquality:\n  always: ["\\t "]', 'quality.always[0]'],
    [
      'a scope level',
      'quality_gate: [npm test]\nquality:\n  scopes:\n    - { name: core, paths: ["src/**"], e2e: [" "] }',
      'quality.scopes[0].e2e[0]',
    ],
  ])('refuses a command that is empty or only whitespace in %s', (_label, sections, path) => {
    expect(issuesOf(withSections(`\n${sections}\n`)).map(issue => issue.path)).toEqual([path]);
  });

  it('keeps a command as it was written, spaces included', () => {
    const cfg = loadConfigFromString(
      withSections('\nquality_gate: ["  npm test "]\nquality:\n  always: [" tsc  "]\n  scopes:\n    - { name: core, paths: ["src/**"], unit: [" vitest "] }\n'),
    );
    expect(cfg.qualityGate).toEqual(['  npm test ']);
    expect(cfg.quality?.always).toEqual([' tsc  ']);
    expect(cfg.quality?.scopes[0]?.unit).toEqual([' vitest ']);
  });
});

describe('flow section', () => {
  it('reads the work-in-progress limits and maps them to camelCase', () => {
    const cfg = loadConfigFromString(
      withSections('\nflow:\n  wip:\n    in_progress: 3\n    in_review: 5\n    awaiting_deployment: 12\n'),
    );
    expect(cfg.flow).toEqual({ wip: { inProgress: 3, inReview: 5, awaitingDeployment: 12 }, ready: { maxTouch: 20 } });
  });

  it('reads a limit that is set and leaves the others out', () => {
    const cfg = loadConfigFromString(withSections('\nflow:\n  wip:\n    in_review: 2\n'));
    expect(cfg.flow).toEqual({ wip: { inReview: 2 }, ready: { maxTouch: 20 } });
  });

  it('accepts an empty block: flow is on, no limit is set', () => {
    expect(loadConfigFromString(withSections('\nflow: {}\n')).flow).toEqual({ wip: {}, ready: { maxTouch: 20 } });
  });

  it('has no flow without the block', () => {
    const cfg = loadConfigFromString(withSections(''));
    expect(cfg.flow).toBeUndefined();
    expect('flow' in cfg).toBe(true);
  });

  it.each([
    ['0', 0],
    ['a negative number', -1],
    ['a fraction', 1.5],
    ['a string', '"3"'],
    ['null', 'null'],
  ])('refuses in_progress that is %s, naming the path', (_label, value) => {
    const issues = issuesOf(withSections(`\nflow:\n  wip:\n    in_progress: ${value}\n`));
    expect(issues.map(i => i.path)).toEqual(['flow.wip.in_progress']);
  });

  it.each(['in_review', 'awaiting_deployment'])('refuses %s of 0, naming the path', key => {
    const issues = issuesOf(withSections(`\nflow:\n  wip:\n    ${key}: 0\n`));
    expect(issues.map(i => i.path)).toEqual([`flow.wip.${key}`]);
  });

  it('refuses an unknown key under flow, naming it', () => {
    const issues = issuesOf(withSections('\nflow:\n  limits: {}\n'));
    expect(issues.map(i => i.path)).toEqual(['flow']);
    expect(issues[0].message).toContain('limits');
  });

  it('refuses an unknown key under wip, naming it', () => {
    const issues = issuesOf(withSections('\nflow:\n  wip:\n    ready: 4\n'));
    expect(issues.map(i => i.path)).toEqual(['flow.wip']);
    expect(issues[0].message).toContain('ready');
  });

  it('defaults the touch limit of a Ready block to 20', () => {
    expect(loadConfigFromString(withSections('\nflow:\n  wip: {}\n')).flow?.ready.maxTouch).toBe(20);
  });

  it('reads max_touch under ready as maxTouch', () => {
    const cfg = loadConfigFromString(withSections('\nflow:\n  ready:\n    max_touch: 5\n'));
    expect(cfg.flow).toEqual({ wip: {}, ready: { maxTouch: 5 } });
  });

  it('keeps the wip limits next to a ready limit', () => {
    const cfg = loadConfigFromString(withSections('\nflow:\n  wip: { in_progress: 2 }\n  ready: { max_touch: 7 }\n'));
    expect(cfg.flow).toEqual({ wip: { inProgress: 2 }, ready: { maxTouch: 7 } });
  });

  it('defaults max_touch when ready is empty', () => {
    expect(loadConfigFromString(withSections('\nflow:\n  ready: {}\n')).flow?.ready.maxTouch).toBe(20);
  });

  it.each([
    ['0', 0],
    ['a negative number', -1],
    ['a fraction', 1.5],
    ['a string', '"3"'],
    ['null', 'null'],
  ])('refuses max_touch that is %s, naming the path', (_label, value) => {
    const issues = issuesOf(withSections(`\nflow:\n  ready:\n    max_touch: ${value}\n`));
    expect(issues.map(i => i.path)).toEqual(['flow.ready.max_touch']);
  });

  it('accepts max_touch of 50 and refuses 51, so the state comment stays under the limit of GitHub comments', () => {
    expect(loadConfigFromString(withSections('\nflow:\n  ready:\n    max_touch: 50\n')).flow?.ready.maxTouch).toBe(50);
    const issues = issuesOf(withSections('\nflow:\n  ready:\n    max_touch: 51\n'));
    expect(issues.map(i => i.path)).toEqual(['flow.ready.max_touch']);
  });

  it('refuses an unknown key under ready, naming it', () => {
    const issues = issuesOf(withSections('\nflow:\n  ready:\n    other: 1\n'));
    expect(issues.map(i => i.path)).toEqual(['flow.ready']);
    expect(issues[0].message).toContain('other');
  });
});

describe('release section', () => {
  it('accepts an empty block and fills the defaults: package.json and CHANGELOG.md', () => {
    expect(loadConfigFromString(withSections('\nrelease: {}\n')).release).toEqual({
      versionFile: 'package.json',
      changelog: 'CHANGELOG.md',
      setup: [],
    });
  });

  it('maps snake_case YAML to camelCase', () => {
    const cfg = loadConfigFromString(withSections('\nrelease:\n  version_file: VERSION\n  changelog: docs/CHANGES.md\n'));
    expect(cfg.release).toEqual({ versionFile: 'VERSION', changelog: 'docs/CHANGES.md', setup: [] });
  });

  it('defaults the key that is left out', () => {
    expect(loadConfigFromString(withSections('\nrelease:\n  version_file: VERSION\n')).release).toEqual({
      versionFile: 'VERSION',
      changelog: 'CHANGELOG.md',
      setup: [],
    });
    expect(loadConfigFromString(withSections('\nrelease:\n  changelog: HISTORY.md\n')).release).toEqual({
      versionFile: 'package.json',
      changelog: 'HISTORY.md',
      setup: [],
    });
  });

  it('takes setup, the commands run in the release worktree before the gate, in order', () => {
    const cfg = loadConfigFromString(withSections('\nrelease:\n  setup: [npm ci, npm run build]\n'));
    expect(cfg.release?.setup).toEqual(['npm ci', 'npm run build']);
  });

  it.each([['[3]'], ['[""]'], ['["  "]'], ['npm ci'], ['[[npm ci]]'], ['null']])(
    'refuses setup set to %s, naming the path',
    value => {
      const issues = issuesOf(withSections(`\nrelease:\n  setup: ${value}\n`));
      expect(issues.length).toBeGreaterThan(0);
      expect(issues.every(issue => issue.path.startsWith('release.setup'))).toBe(true);
    },
  );

  it('has no release without the block', () => {
    const cfg = loadConfigFromString(withSections(''));
    expect(cfg.release).toBeUndefined();
    expect('release' in cfg).toBe(true);
  });

  it('refuses an unknown key under release, naming it', () => {
    const issues = issuesOf(withSections('\nrelease:\n  tag_prefix: v\n'));
    expect(issues.map(i => i.path)).toEqual(['release']);
    expect(issues[0].message).toContain('tag_prefix');
  });

  it.each([
    ['version_file', '""'],
    ['version_file', '"   "'],
    ['version_file', '3'],
    ['version_file', 'null'],
    ['changelog', '""'],
    ['changelog', '"\t"'],
    ['changelog', '[CHANGELOG.md]'],
    ['changelog', 'null'],
  ])('refuses %s set to %s, naming the path', (key, value) => {
    const issues = issuesOf(withSections(`\nrelease:\n  ${key}: ${value}\n`));
    expect(issues.map(i => i.path)).toEqual([`release.${key}`]);
  });

  it('refuses a release block that is not a mapping', () => {
    expect(issuesOf(withSections('\nrelease: yes\n')).map(i => i.path)).toEqual(['release']);
  });
});

describe('typeRegistry and the commitment point', () => {
  const ALL_TYPES = `
task_types:
  enabled: [feature, bugfix, tooling, analysis, production-data, artifact, spike]
  custom:
    - id: planned-work
      label: Planned work
      phases: [intake, planning, implementation, delivery]
      ends_on: merge
    - id: quick-work
      label: Quick work
      phases: [intake, implementation, delivery]
      ends_on: merge
targets:
  - name: web
    deploy: { via: script, command: "./deploy.sh" }
`;
  const allTypes = (flow: string): string => `${HEADER}${flow}${ALL_TYPES}`;

  it('without flow hands out the very objects of BUILTIN_TYPES, with no commitment key', () => {
    const reg = typeRegistry(loadConfigFromString(allTypes('')));
    for (const builtin of BUILTIN_TYPES) {
      expect(reg.get(builtin.id)).toBe(builtin);
    }
    for (const def of reg.values()) expect('commitment' in def).toBe(false);
  });

  it('with flow marks the types that have a planning phase', () => {
    const reg = typeRegistry(loadConfigFromString(allTypes('flow: {}\n')));
    for (const id of ['feature', 'bugfix', 'tooling', 'production-data', 'planned-work']) {
      expect(reg.get(id)?.commitment, id).toBe(true);
    }
    for (const id of ['analysis', 'spike', 'artifact', 'quick-work']) {
      expect(reg.get(id)?.commitment, id).toBe(false);
    }
  });

  it('with flow keeps every other field of a type and returns copies', () => {
    const reg = typeRegistry(loadConfigFromString(allTypes('flow: {}\n')));
    const feature = reg.get('feature');
    const builtin = BUILTIN_TYPES.find(t => t.id === 'feature');
    expect(feature).not.toBe(builtin);
    expect(feature).toEqual({ ...builtin, commitment: true });
  });

  it('never changes BUILTIN_TYPES', () => {
    typeRegistry(loadConfigFromString(allTypes('flow: {}\n')));
    expect(BUILTIN_TYPES.every(t => !('commitment' in t))).toBe(true);
  });

  it('keeps the order of the registry', () => {
    const plain = [...typeRegistry(loadConfigFromString(allTypes(''))).keys()];
    const flowing = [...typeRegistry(loadConfigFromString(allTypes('flow: {}\n'))).keys()];
    expect(flowing).toEqual(plain);
  });
});

describe('merge policy agent_when_green', () => {
  const GREEN = '\nquality_gate: [npm test]\nmerge_policy: agent_when_green\n';

  it('parses agent_when_green with a merge block', () => {
    const cfg = loadConfigFromString(
      withSections(`${GREEN}merge:\n  risk_paths: ["infra/**"]\n  security_paths: ["src/auth/**"]\n`),
    );
    expect(cfg.mergePolicy).toBe('agent_when_green');
    expect(cfg.merge).toEqual({ riskPaths: ['infra/**'], securityPaths: ['src/auth/**'] });
  });

  it('parses agent_when_green without a merge block and leaves merge undefined', () => {
    const cfg = loadConfigFromString(withSections(GREEN));
    expect(cfg.mergePolicy).toBe('agent_when_green');
    expect(cfg.merge).toBeUndefined();
  });

  it('defaults both path lists of an empty merge block to empty', () => {
    const cfg = loadConfigFromString(withSections(`${GREEN}merge: {}\n`));
    expect(cfg.merge).toEqual({ riskPaths: [], securityPaths: [] });
  });

  it('needs a non-empty quality_gate', () => {
    expect(messageOf(withSections('\nmerge_policy: agent_when_green\n'))).toContain(
      'quality_gate: merge_policy agent_when_green needs a non-empty quality_gate',
    );
  });

  it.each(['owner_only', 'agent_on_request'])('refuses a merge block with merge_policy %s', policy => {
    const issues = issuesOf(
      withSections(`\nquality_gate: [npm test]\nmerge_policy: ${policy}\nmerge:\n  risk_paths: ["infra/**"]\n`),
    );
    expect(issues).toEqual([
      { path: 'merge', message: 'the merge block is only allowed with merge_policy: agent_when_green' },
    ]);
    expect(messageOf(withSections(`\nquality_gate: [npm test]\nmerge_policy: ${policy}\nmerge: {}\n`))).toContain(
      'merge: the merge block is only allowed with merge_policy: agent_when_green',
    );
  });

  it('refuses a merge block under the default merge_policy', () => {
    expect(messageOf(withSections('\nmerge:\n  risk_paths: ["infra/**"]\n'))).toContain(
      'merge: the merge block is only allowed with merge_policy: agent_when_green',
    );
  });

  it.each(['risk_paths', 'security_paths'])('refuses a glob the matcher does not support in %s', key => {
    const issues = issuesOf(withSections(`${GREEN}merge:\n  ${key}: ["src/**", "infra/"]\n`));
    expect(issues).toEqual([{ path: `merge.${key}[1]`, message: expect.stringContaining('unsupported glob "infra/"') }]);
    expect(messageOf(withSections(`${GREEN}merge:\n  ${key}: ["infra/"]\n`))).toContain(
      `merge.${key}[0]: unsupported glob "infra/"`,
    );
  });

  it('refuses an unknown key in the merge block', () => {
    const issues = issuesOf(withSections(`${GREEN}merge:\n  paths: []\n`));
    expect(issues.map(i => i.path)).toEqual(['merge']);
    expect(issues[0].message).toContain('paths');
  });
});
