import { readFileSync } from 'node:fs';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { changedInHereDocument, changedInQuotes } from '../core/gate.js';
import { compileGlob, GlobError } from '../core/glob.js';
import { DEFAULT_MAX_TOUCH } from '../core/ready.js';
import { buildTypeRegistry, ConfigError } from '../core/taskTypes.js';
import type {
  EndsOn,
  FlowConfig,
  GateLevel,
  HandoffEvidenceKind,
  Phase,
  QualityConfig,
  ReleaseConfig,
  TaskTypeDef,
} from '../core/types.js';
import { validateMcpIds } from '../render/mcp.js';
import { packageVersion } from '../version.js';

/** Type-level guard: resolves to `never` unless `V` lists every member of the union `T`. */
type Exhaustive<T extends string, V extends readonly T[]> = Exclude<T, V[number]> extends never
  ? V
  : never;

export const PHASES = [
  'intake',
  'debugging',
  'brainstorming',
  'analysis',
  'exploration',
  'creation',
  'planning',
  'implementation',
  'verification',
  'review',
  'delivery',
] as const;
const ENDS_ON = [
  'deploy',
  'merge',
  'owner_acceptance',
  'owner_confirmation',
  'merge_or_acceptance',
] as const;
const EVIDENCE_KINDS = ['backup', 'dry_run'] as const;
export const GATE_LEVELS = ['unit', 'integration', 'e2e'] as const;
const HARNESSES = ['claude', 'codex', 'gemini', 'agents-md'] as const;
const DEPLOY_VIA = ['script', 'actions', 'manual', 'release'] as const;
const MERGE_POLICIES = ['owner_only', 'agent_on_request', 'agent_when_green'] as const;
/** The merge policy of a config that names none, and of a hook that has no config to read. */
export const DEFAULT_MERGE_POLICY = 'owner_only' satisfies (typeof MERGE_POLICIES)[number];

export type Harness = (typeof HARNESSES)[number];

/** Lowercase kebab-case: safe inside `type:<id>` labels and comma-separated `Targets:` lists. */
const SLUG = /^[a-z0-9][a-z0-9-]*$/;
const SLUG_MESSAGE = 'must be lowercase kebab-case (a-z, 0-9 and hyphens, e.g. "my-target")';
const REPO_SLUG = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
/** A git tag or branch name made of plain characters: it ends up inside generated commands. */
const KIT_REF = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const KIT_REF_MESSAGE = 'must be a git tag or branch name (letters, digits, ".", "_", "-" and "/", e.g. "v0.3.0" or "main")';
/** Fingerprint of an accepted secret-guard false positive: 16 lowercase hex characters. */
const SECRET_FINGERPRINT = /^[0-9a-f]{16}$/;
const SECRET_FINGERPRINT_MESSAGE = 'must be a fingerprint of 16 lowercase hex characters ([0-9a-f]{16})';

/** Returns one error message per problem found in the MCP server ids; none means they are all known. */
export type McpIdValidator = (ids: string[]) => string[];

/** The catalog decides which ids exist, so loading a config never needs the catalog module imported first. */
let mcpIdValidator: McpIdValidator = validateMcpIds;

/**
 * Replaces the validator that `mcp.servers` is checked with (`validateMcpIds`, the MCP catalog, by
 * default); for tests. Returns a function that puts the previous validator back.
 */
export function setMcpIdValidator(validator: McpIdValidator): () => void {
  const previous = mcpIdValidator;
  mcpIdValidator = validator;
  return () => {
    mcpIdValidator = previous;
  };
}

const nonEmpty = z.string().min(1);

/** A gate command: a shell command line that is not empty after trimming. The text is kept as written. */
const command = z.string().refine(text => text.trim().length > 0, { message: 'must not be empty or blank' });

const CustomTypeSchema = z
  .strictObject({
    id: z.string().regex(SLUG, SLUG_MESSAGE),
    label: nonEmpty,
    phases: z.array(z.enum(PHASES satisfies Exhaustive<Phase, typeof PHASES>)).min(1),
    ends_on: z.enum(ENDS_ON satisfies Exhaustive<EndsOn, typeof ENDS_ON>),
    requires_before_review: z
      .array(z.enum(EVIDENCE_KINDS satisfies Exhaustive<HandoffEvidenceKind, typeof EVIDENCE_KINDS>))
      .default([]),
    targets_required: z.boolean().default(false),
  })
  .transform(
    (t): TaskTypeDef => ({
      id: t.id,
      label: t.label,
      phases: t.phases,
      endsOn: t.ends_on,
      requiresBeforeReview: t.requires_before_review,
      targetsRequired: t.targets_required,
    }),
  );

const RawTargetSchema = z.strictObject({
  name: z.string().regex(SLUG, SLUG_MESSAGE),
  environment: nonEmpty.optional(),
  deploy: z.strictObject({
    via: z.enum(DEPLOY_VIA),
    command: nonEmpty.optional(),
    workflow: nonEmpty.optional(),
  }),
  paths: z.array(nonEmpty).default([]),
});

const ModelTiersSchema = z.strictObject({ deep: nonEmpty, standard: nonEmpty, fast: nonEmpty });

const GateLevelsSchema = z
  .array(z.enum(GATE_LEVELS satisfies Exhaustive<GateLevel, typeof GATE_LEVELS>))
  .default(() => [...GATE_LEVELS]);

const RawQualityScopeSchema = z.strictObject({
  name: z.string().regex(SLUG, SLUG_MESSAGE),
  paths: z.array(nonEmpty).min(1),
  unit: z.array(command).default([]),
  integration: z.array(command).default([]),
  e2e: z.array(command).default([]),
});

const RawQualitySchema = z.strictObject({
  always: z.array(command).default([]),
  full_when: z.array(nonEmpty).default([]),
  skip: z.array(nonEmpty).default([]),
  scopes: z.array(RawQualityScopeSchema).default([]),
  gates: z.strictObject({ task: GateLevelsSchema, release: GateLevelsSchema }).prefault({}),
});

function toQualityConfig(raw: z.output<typeof RawQualitySchema>): QualityConfig {
  return {
    always: raw.always,
    fullWhen: raw.full_when,
    skip: raw.skip,
    scopes: raw.scopes.map(s => ({
      name: s.name,
      paths: s.paths,
      unit: s.unit,
      integration: s.integration,
      e2e: s.e2e,
    })),
    gates: { task: raw.gates.task, release: raw.gates.release },
  };
}

/** A work-in-progress limit: a whole number of at least 1; leaving it out means no limit. */
const wipLimit = z.number().int().min(1).optional();

/**
 * The most `max_touch` can be set to. The checked block is stored in the task's state comment, which
 * GitHub limits to 65,536 characters. A full record (30 acceptance items of 500 characters, 50 touch
 * entries of 300) is about 32,000 characters, and about 62,000 in the worst case of characters that
 * JSON must escape: still under that limit before the rest of the state.
 */
const MAX_TOUCH_LIMIT = 50;

const RawFlowSchema = z.strictObject({
  wip: z.strictObject({ in_progress: wipLimit, in_review: wipLimit, awaiting_deployment: wipLimit }).prefault({}),
  ready: z.strictObject({ max_touch: z.number().int().min(1).max(MAX_TOUCH_LIMIT).optional() }).optional(),
});

/** Only the limits that are set are kept, so a limit that is missing stays missing; `ready.maxTouch` always has a value. */
function toFlowConfig(raw: z.output<typeof RawFlowSchema>): FlowConfig {
  const { in_progress, in_review, awaiting_deployment } = raw.wip;
  return {
    wip: {
      ...(in_progress !== undefined && { inProgress: in_progress }),
      ...(in_review !== undefined && { inReview: in_review }),
      ...(awaiting_deployment !== undefined && { awaitingDeployment: awaiting_deployment }),
    },
    ready: { maxTouch: raw.ready?.max_touch ?? DEFAULT_MAX_TOUCH },
  };
}

/** A path in the repository: a string that is not empty after trimming. The text is kept as written. */
const repoFile = z.string().refine(text => text.trim().length > 0, { message: 'must not be empty or blank' });

const RawReleaseSchema = z.strictObject({
  version_file: repoFile.default('package.json'),
  changelog: repoFile.default('CHANGELOG.md'),
  /** Shell commands run in the release worktree before the release gate (installing dependencies). */
  setup: z.array(command).default([]),
});

function toReleaseConfig(raw: z.output<typeof RawReleaseSchema>): ReleaseConfig {
  return { versionFile: raw.version_file, changelog: raw.changelog, setup: raw.setup };
}

/** Opt-in block of `merge_policy: agent_when_green`: which changed files make a merge riskier or need a security review. */
const RawMergeSchema = z.strictObject({
  risk_paths: z.array(nonEmpty).default([]),
  security_paths: z.array(nonEmpty).default([]),
});

export interface MergeConfig {
  /** Globs of files whose change the merge gates treat as risky. */
  riskPaths: string[];
  /** Globs of files whose change needs a security review before the agent merges. */
  securityPaths: string[];
}

function toMergeConfig(raw: z.output<typeof RawMergeSchema>): MergeConfig {
  return { riskPaths: raw.risk_paths, securityPaths: raw.security_paths };
}

export type TargetConfig = {
  name: string;
  environment: string;
  deploy: { via: (typeof DEPLOY_VIA)[number]; command?: string; workflow?: string };
  paths: string[];
};

const RawConfigSchema = z
  .strictObject({
    version: z.literal(1),
    harnesses: z.array(z.enum(HARNESSES)),
    mode: z.enum(['observe', 'enforce']),
    github: z.strictObject({
      repo: z.string().regex(REPO_SLUG, 'must be "owner/name"'),
      default_branch: nonEmpty,
      project: z.strictObject({
        owner: nonEmpty,
        owner_type: z.enum(['org', 'user']),
        number: z.number().int().positive().optional(),
      }),
    }),
    owners: z.array(nonEmpty).min(1),
    /**
     * GitHub logins the agents write as (a bot account, or a GitHub App token's `<app>[bot]` login).
     * Their state comments are trusted like the owners'; their comments never count as an owner
     * approval. List the login of every token that runs `sdlc` and is not an owner, above all one
     * whose own login the tool cannot read (an App or Actions token).
     */
    agents: z.array(nonEmpty).default([]),
    content_language: nonEmpty.default('en'),
    merge_policy: z.enum(MERGE_POLICIES).default(DEFAULT_MERGE_POLICY),
    quality_gate: z.array(command).default([]),
    /** Only with `merge_policy: agent_when_green`: the paths the merge gates look at. Absent means none. */
    merge: RawMergeSchema.optional(),
    /** Opt-in scoped gate: which tests run for which changed files. Absent means the full `quality_gate`. */
    quality: RawQualitySchema.optional(),
    /** Opt-in Kanban flow: a Backlog before the work and a commitment point. Absent means the lifecycle as it was. */
    flow: RawFlowSchema.optional(),
    /** Opt-in batched releases: which files a release changes. Absent means no `sdlc release` command works. */
    release: RawReleaseSchema.optional(),
    task_types: z.strictObject({
      enabled: z.array(nonEmpty),
      custom: z.array(CustomTypeSchema).default([]),
    }),
    targets: z.array(RawTargetSchema).default([]),
    models: z.partialRecord(z.enum(HARNESSES), ModelTiersSchema).default({}),
    stack: z
      .strictObject({
        superpowers: z.boolean().default(true),
        graphify: z.boolean().default(true),
        branch_protection: z.boolean().default(true),
        actions: z.boolean().default(true),
      })
      .prefault({}),
    mcp: z
      .strictObject({
        /** Catalog ids; every id is checked by the injected validator in the cross-field pass. */
        servers: z.array(nonEmpty).default(['github']),
        scope: z.enum(['project', 'user']).default('project'),
        github_transport: z.enum(['remote', 'local']).default('remote'),
      })
      .prefault({}),
    /** Git ref of the kit that generated files run through `npx`; defaults to the installed version's tag. */
    kit_ref: z.string().regex(KIT_REF, KIT_REF_MESSAGE).optional(),
    reconcile: z
      .strictObject({
        closed_lookback_days: z.number().int().min(1).default(30),
      })
      .prefault({}),
    secrets: z
      .strictObject({
        /** `auto`, `keychain`, `secret-service`, `wincred`; any other value names a password-manager CLI. */
        local_store: nonEmpty.default('auto'),
        production_store: nonEmpty.default('GitHub Actions environment secrets'),
        allow: z.array(z.string().regex(SECRET_FINGERPRINT, SECRET_FINGERPRINT_MESSAGE)).default([]),
      })
      .prefault({}),
  })
  .superRefine((cfg, ctx) => {
    for (const message of mcpIdValidator(cfg.mcp.servers)) {
      ctx.addIssue({ code: 'custom', path: ['mcp', 'servers'], message });
    }

    const owners = new Set(cfg.owners.map(login => login.toLowerCase()));
    cfg.agents.forEach((login, i) => {
      if (owners.has(login.toLowerCase())) {
        ctx.addIssue({
          code: 'custom',
          path: ['agents', i],
          message: `"${login}" is also listed under owners; a login is either an owner or an agent`,
        });
      }
    });

    const environments = resolveEnvironments(cfg.targets);

    const namesSeen = new Set<string>();
    const envFirstIndex = new Map<string, number>();
    cfg.targets.forEach((target, i) => {
      if (namesSeen.has(target.name)) {
        ctx.addIssue({
          code: 'custom',
          path: ['targets', i, 'name'],
          message: `duplicate target name "${target.name}"`,
        });
      }
      namesSeen.add(target.name);

      const env = environments[i];
      const first = envFirstIndex.get(env);
      if (first === undefined) {
        envFirstIndex.set(env, i);
      } else {
        ctx.addIssue({
          code: 'custom',
          path: ['targets', i, 'environment'],
          message: `each target needs a unique environment; "${env}" is already used by targets[${first}]`,
        });
      }
    });

    const checkGlobs = (patterns: string[], path: Array<string | number>): void => {
      patterns.forEach((pattern, i) => {
        try {
          compileGlob(pattern);
        } catch (err) {
          if (!(err instanceof GlobError)) throw err;
          ctx.addIssue({
            code: 'custom',
            path: [...path, i],
            message: `unsupported glob "${pattern}": ${err.message}`,
          });
        }
      });
    };

    if (cfg.merge_policy === 'agent_when_green' && cfg.quality_gate.length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['quality_gate'],
        message: 'merge_policy agent_when_green needs a non-empty quality_gate',
      });
    }
    if (cfg.merge !== undefined) {
      if (cfg.merge_policy !== 'agent_when_green') {
        ctx.addIssue({
          code: 'custom',
          path: ['merge'],
          message: 'the merge block is only allowed with merge_policy: agent_when_green',
        });
      }
      checkGlobs(cfg.merge.risk_paths, ['merge', 'risk_paths']);
      checkGlobs(cfg.merge.security_paths, ['merge', 'security_paths']);
    }

    if (cfg.quality) {
      checkGlobs(cfg.quality.skip, ['quality', 'skip']);
      checkGlobs(cfg.quality.full_when, ['quality', 'full_when']);

      // The kit quotes each file name it puts in for {changed}: a quote around the placeholder undoes that,
      // and so does a here-document body, which the shell reads without quotes. One issue per command.
      const checkChanged = (commands: string[], path: Array<string | number>): void => {
        commands.forEach((template, i) => {
          const message = changedInQuotes(template)
            ? '{changed} must not be inside quotes: the kit quotes each file name itself'
            : changedInHereDocument(template)
              ? '{changed} must not be in a here-document: the shell does not read quotes there'
              : undefined;
          if (message !== undefined) ctx.addIssue({ code: 'custom', path: [...path, i], message });
        });
      };
      checkChanged(cfg.quality.always, ['quality', 'always']);

      const scopeNames = new Set<string>();
      cfg.quality.scopes.forEach((scope, i) => {
        if (scopeNames.has(scope.name)) {
          ctx.addIssue({
            code: 'custom',
            path: ['quality', 'scopes', i, 'name'],
            message: `duplicate scope name "${scope.name}"`,
          });
        }
        scopeNames.add(scope.name);
        checkGlobs(scope.paths, ['quality', 'scopes', i, 'paths']);
        for (const level of GATE_LEVELS) checkChanged(scope[level], ['quality', 'scopes', i, level]);
      });

      // Any change that is not skipped can need the full gate (a file in no scope, `full_when`, a scope
      // with no command), so a block without one would leave a change with nothing to run.
      if (cfg.quality_gate.length === 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['quality', 'scopes'],
          message: 'quality needs a non-empty quality_gate to fall back to',
        });
      }
    }

    let registry: Map<string, TaskTypeDef>;
    try {
      registry = buildTypeRegistry(cfg.task_types.enabled, cfg.task_types.custom);
    } catch (err) {
      if (!(err instanceof ConfigError)) throw err;
      ctx.addIssue({ code: 'custom', path: ['task_types'], message: err.message });
      return;
    }

    if (cfg.targets.length === 0) {
      for (const def of registry.values()) {
        if (def.endsOn === 'deploy' || def.targetsRequired) {
          const reason = def.endsOn === 'deploy' ? 'ends on deploy' : 'declares targets';
          ctx.addIssue({
            code: 'custom',
            path: ['targets'],
            message: `task type "${def.id}" ${reason} and requires at least one target (add a target or disable the type)`,
          });
        }
      }
    }
  });

/** One target keeps `production`; several each get `production-<name>` unless set explicitly. */
function resolveEnvironments(targets: ReadonlyArray<{ name: string; environment?: string }>): string[] {
  return targets.map(t =>
    t.environment ?? (targets.length === 1 ? 'production' : `production-${t.name}`),
  );
}

export const ConfigSchema = RawConfigSchema.transform(raw => {
  const environments = resolveEnvironments(raw.targets);
  const targets: TargetConfig[] = raw.targets.map((t, i) => ({
    name: t.name,
    environment: environments[i],
    deploy: t.deploy,
    paths: t.paths,
  }));
  return {
    version: raw.version,
    harnesses: raw.harnesses,
    mode: raw.mode,
    github: {
      repo: raw.github.repo,
      defaultBranch: raw.github.default_branch,
      project: {
        owner: raw.github.project.owner,
        ownerType: raw.github.project.owner_type,
        number: raw.github.project.number,
      },
    },
    owners: raw.owners,
    agents: raw.agents,
    contentLanguage: raw.content_language,
    mergePolicy: raw.merge_policy,
    merge: raw.merge ? toMergeConfig(raw.merge) : undefined,
    qualityGate: raw.quality_gate,
    quality: raw.quality ? toQualityConfig(raw.quality) : undefined,
    flow: raw.flow ? toFlowConfig(raw.flow) : undefined,
    release: raw.release ? toReleaseConfig(raw.release) : undefined,
    taskTypes: { enabled: raw.task_types.enabled, custom: raw.task_types.custom },
    targets,
    models: raw.models,
    stack: {
      superpowers: raw.stack.superpowers,
      graphify: raw.stack.graphify,
      branchProtection: raw.stack.branch_protection,
      actions: raw.stack.actions,
    },
    mcp: {
      servers: raw.mcp.servers,
      scope: raw.mcp.scope,
      githubTransport: raw.mcp.github_transport,
    },
    kitRef: raw.kit_ref ?? `v${packageVersion()}`,
    reconcile: { closedLookbackDays: raw.reconcile.closed_lookback_days },
    secrets: {
      localStore: raw.secrets.local_store,
      productionStore: raw.secrets.production_store,
      allow: raw.secrets.allow,
    },
  };
});

export type Config = z.output<typeof ConfigSchema>;
export type MergePolicy = Config['mergePolicy'];

function formatPath(path: ReadonlyArray<PropertyKey>): string {
  if (path.length === 0) return '(root)';
  return path.reduce<string>(
    (acc, seg) =>
      typeof seg === 'number' ? `${acc}[${seg}]` : acc ? `${acc}.${String(seg)}` : String(seg),
    '',
  );
}

export interface ConfigIssue {
  /** Dotted path of the offending field, `(root)` for the document itself. */
  path: string;
  message: string;
}

/** A `ConfigError` that also keeps each issue separately, for `sdlc config validate --json`. */
export class ConfigValidationError extends ConfigError {
  constructor(readonly issues: ConfigIssue[], message: string) {
    super(message);
    this.name = 'ConfigValidationError';
  }
}

/**
 * Parses and validates `sdlc.config.yaml` text. Throws ConfigValidationError listing the issue
 * paths: field-level issues are reported first; cross-field checks (unique targets, task type
 * rules, known MCP servers) run once those are fixed.
 */
export function loadConfigFromString(text: string): Config {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (err) {
    const message = `YAML syntax error: ${(err as Error).message}`;
    throw new ConfigValidationError([{ path: '(root)', message }], `Invalid config: ${message}`);
  }
  const result = ConfigSchema.safeParse(raw);
  if (!result.success) {
    const issues = result.error.issues.map(i => ({ path: formatPath(i.path), message: i.message }));
    const lines = issues.map(i => `  - ${i.path}: ${i.message}`);
    throw new ConfigValidationError(issues, `Invalid config:\n${lines.join('\n')}`);
  }
  return result.data;
}

/** Same as `loadConfigFromString`; the name the Plan 1 code and tests use. */
export const parseConfig = loadConfigFromString;

export function loadConfig(path: string): Config {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    throw new ConfigError(`Cannot read config file ${path}: ${(err as Error).message}`);
  }
  return parseConfig(text);
}

/**
 * Registry of enabled built-in types plus all custom types. With `flow` configured every type is a
 * copy that says whether it has a commitment point (a `planning` phase); without `flow` the types
 * are the very objects they always were, with no `commitment` key.
 */
export function typeRegistry(cfg: Pick<Config, 'taskTypes' | 'flow'>): Map<string, TaskTypeDef> {
  const registry = buildTypeRegistry(cfg.taskTypes.enabled, cfg.taskTypes.custom);
  if (cfg.flow === undefined) return registry;
  return new Map(
    [...registry].map(([id, def]): [string, TaskTypeDef] => [id, { ...def, commitment: def.phases.includes('planning') }]),
  );
}

export function targetByName(cfg: Config, name: string): TargetConfig {
  const target = cfg.targets.find(t => t.name === name);
  if (!target) {
    const known = cfg.targets.map(t => t.name).join(', ') || '(none)';
    throw new ConfigError(`Unknown target "${name}" (configured targets: ${known})`);
  }
  return target;
}
