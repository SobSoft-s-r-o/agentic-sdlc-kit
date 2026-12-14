import { describe, expect, it } from 'vitest';
import { taskGateProblem } from '../../src/core/gate.js';
import {
  checkMergeGates,
  findHeadEvidence,
  gapsSincePlan,
  insideTouch,
  matchingFiles,
  mergeSettingProblems,
  pickMergeMethod,
  UNSAFE_GAP_RULES,
} from '../../src/core/mergeGates.js';
import { applyEvent, newTask } from '../../src/core/stateMachine.js';
import { BUILTIN_TYPES } from '../../src/core/taskTypes.js';
import type { EvidenceRecord, Gap, GapRule, GateRecord, MergeSettings, TaskState } from '../../src/core/types.js';
import { READY } from '../support/ready.js';

const H = 'd'.repeat(40);
const OTHER = 'e'.repeat(40);

/** ISO timestamp `n` seconds after a fixed origin. */
const ts = (n: number): string => new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString();

const feature = BUILTIN_TYPES.find(type => type.id === 'feature')!;

const gateRecord = (head: string, passed = true): GateRecord => ({
  gate: 'task',
  head,
  base: 'b'.repeat(40),
  mode: 'full',
  scopes: [],
  levels: [],
  passed,
  at: ts(50),
});

const evidence = (kind: 'review' | 'security', head: string | undefined, at = ts(60)): EvidenceRecord => ({
  kind,
  ref: 'https://example.test/evidence',
  at,
  ...(head === undefined ? {} : { head }),
});

const gap = (rule: GapRule, at: string, blocked = false): Gap => ({ at, rule, text: `${rule} happened`, harness: 'claude', blocked });

/** A feature task whose plan was approved at second 20 with `READY`, with nothing else recorded. */
const base = (): TaskState => {
  const state = newTask({ issue: 7, type: feature, summary: 'Do the thing', now: ts(0) });
  return {
    ...state,
    stages: {
      planning: {
        revision: 1,
        publishedAt: ts(10),
        approval: { source: 'comment', ref: 'https://example.test/c', by: 'owner', at: ts(20) },
        ready: READY,
      },
    },
  };
};

/** Every gate met at `H`. */
const green = (): TaskState => ({
  ...base(),
  gates: [gateRecord(H)],
  evidence: [evidence('review', H)],
});

const input = (state: TaskState, overrides: Partial<Parameters<typeof checkMergeGates>[0]> = {}) => ({
  state,
  issue: 7,
  pr: 12,
  head: H,
  files: ['src/search.ts'],
  riskPaths: ['infra/**'],
  securityPaths: ['src/auth/**'],
  ...overrides,
});

describe('taskGateProblem', () => {
  it('is undefined for a passed run at the head', () => {
    expect(taskGateProblem({ ...base(), gates: [gateRecord(H)] }, H)).toBeUndefined();
  });

  it('names a failed run, a missing run and a run on another commit', () => {
    expect(taskGateProblem({ ...base(), gates: [gateRecord(H, false)] }, H)).toBe(`the gate failed on ${H.slice(0, 12)}`);
    expect(taskGateProblem(base(), H)).toBe(`no gate run is recorded for ${H.slice(0, 12)}`);
    expect(taskGateProblem({ ...base(), gates: [gateRecord(OTHER)] }, H)).toBe(
      `no gate run is recorded for ${H.slice(0, 12)} (the last one ran on ${OTHER.slice(0, 12)})`,
    );
  });
});

describe('checkMergeGates', () => {
  it('has nothing missing when every gate is met', () => {
    expect(checkMergeGates(input(green()))).toEqual({ missing: [], owner: [] });
  });

  it('lists every failing gate in gate order, then the owner ones', () => {
    const state: TaskState = { ...base(), gaps: [gap('agent-merge', ts(30))] };
    const result = checkMergeGates(
      input(state, {
        files: ['src/auth/login.ts', 'infra/main.tf', 'docs/x.md'],
        riskPaths: ['infra/**'],
        securityPaths: ['src/auth/**'],
      }),
    );
    const sha = H.slice(0, 12);
    expect(result.missing).toEqual([
      `no gate run is recorded for ${sha}: run "sdlc gate run --task 7" at the PR head`,
      `no review evidence for ${sha}: a reviewer that wrote none of the code reviews the whole branch, then "sdlc evidence add 7 --kind review --pr 12 --ref <link>"`,
      `PR #12 touches security paths (src/auth/login.ts) and has no security evidence for ${sha}: "sdlc evidence add 7 --kind security --pr 12 --ref <link>"`,
      `files outside the plan's touch list: src/auth/login.ts, infra/main.tf, docs/x.md; escalate with "sdlc task block 7 --question ..."`,
    ]);
    expect(result.owner).toEqual([
      'PR #12 touches risk paths: infra/main.tf',
      `gaps since the plan was approved: agent-merge at ${ts(30)}`,
    ]);
  });

  it('adds the head the review evidence is for, matching an upper-case head in the record', () => {
    const other: TaskState = { ...green(), evidence: [evidence('review', OTHER)] };
    const result = checkMergeGates(input(other));
    expect(result.missing).toHaveLength(1);
    expect(result.missing[0]).toMatch(/ \(the last one is for eeeeeeeeeeee\)$/);

    const upper: TaskState = { ...green(), evidence: [evidence('review', H.toUpperCase())] };
    expect(checkMergeGates(input(upper))).toEqual({ missing: [], owner: [] });
  });

  it('takes the newest review evidence for the "last one is for" part', () => {
    const state: TaskState = {
      ...green(),
      evidence: [evidence('review', 'a'.repeat(40)), evidence('review', OTHER)],
    };
    expect(checkMergeGates(input(state)).missing[0]).toMatch(/ \(the last one is for eeeeeeeeeeee\)$/);
  });

  it('asks for no security evidence when the head has it, and counts only security evidence', () => {
    const files = ['src/auth/login.ts'];
    const withSecurity: TaskState = { ...green(), evidence: [evidence('review', H), evidence('security', H)] };
    const state = { ...withSecurity, stages: { ...withSecurity.stages, planning: { ...withSecurity.stages.planning!, ready: { ...READY, touch: ['src'] } } } };
    expect(checkMergeGates(input(state, { files }))).toEqual({ missing: [], owner: [] });
    const reviewOnly: TaskState = { ...state, evidence: [evidence('review', H)] };
    expect(checkMergeGates(input(reviewOnly, { files })).missing).toHaveLength(1);
  });

  it('lists a rename by both paths and so catches a move into a risk path', () => {
    const state: TaskState = { ...green(), stages: {} };
    const result = checkMergeGates(input(state, { files: ['src/x.tf', 'infra/x.tf'], riskPaths: ['infra/**'] }));
    expect(result.owner).toEqual(['PR #12 touches risk paths: infra/x.tf']);
  });

  it('catches the old path of a rename alone, listed first', () => {
    const state: TaskState = { ...green(), stages: {} };
    const result = checkMergeGates(input(state, { files: ['infra/x.tf', 'src/x.tf'], riskPaths: ['infra/**'] }));
    expect(result.owner).toEqual(['PR #12 touches risk paths: infra/x.tf']);
  });

  it('matches a head given in upper case against records written in lower case', () => {
    expect(checkMergeGates(input(green(), { head: H.toUpperCase() }))).toEqual({ missing: [], owner: [] });
  });

  it('lists at most 8 files and counts the rest', () => {
    const files = Array.from({ length: 11 }, (_, i) => `infra/f${i}.tf`);
    const state: TaskState = { ...green(), stages: {} };
    const result = checkMergeGates(input(state, { files }));
    expect(result.owner).toEqual([`PR #12 touches risk paths: ${files.slice(0, 8).join(', ')} and 3 more`]);
  });

  it('skips the touch list when the plan has no Ready record', () => {
    const state: TaskState = { ...green(), stages: {} };
    expect(checkMergeGates(input(state, { files: ['anything/at/all.ts'] }))).toEqual({ missing: [], owner: [] });
  });

  it('accepts a directory entry and a glob entry in the touch list', () => {
    const state: TaskState = {
      ...green(),
      stages: { planning: { ...base().stages.planning!, ready: { ...READY, touch: ['src/core', 'tests/**'] } } },
    };
    expect(checkMergeGates(input(state, { files: ['src/core/a/b.ts', 'tests/x/y.test.ts'] }))).toEqual({ missing: [], owner: [] });
    expect(checkMergeGates(input(state, { files: ['src/core2/a.ts'] })).missing).toEqual([
      `files outside the plan's touch list: src/core2/a.ts; escalate with "sdlc task block 7 --question ..."`,
    ]);
  });

  it('puts the gaps since the plan to the owner', () => {
    const state: TaskState = {
      ...green(),
      gaps: [gap('force-push', ts(5)), gap('agent-merge', ts(30)), gap('rm-rf', ts(40))],
    };
    expect(checkMergeGates(input(state)).owner).toEqual([
      `gaps since the plan was approved: agent-merge at ${ts(30)}, rm-rf at ${ts(40)}`,
    ]);
  });
});

describe('checkMergeGates: risk and security paths without regard to case', () => {
  /** Every gate met at `H`, no plan record, so the touch list does not come into it. */
  const settled = (): TaskState => ({ ...green(), stages: {} });
  const securityMessage = (file: string): string =>
    `PR #12 touches security paths (${file}) and has no security evidence for ${H.slice(0, 12)}: "sdlc evidence add 7 --kind security --pr 12 --ref <link>"`;

  it('leaves a PR that changes only Package.json to the owner when package.json is a risk path', () => {
    const result = checkMergeGates(input(settled(), { files: ['Package.json'], riskPaths: ['package.json'] }));

    expect(result).toEqual({ missing: [], owner: ['PR #12 touches risk paths: Package.json'] });
  });

  it('leaves a PR that changes a Windows or macOS spelling of a risk path to the owner', () => {
    for (const file of ['PACKAGE.JSON', 'Scripts/x.sh', 'package.j\u017fon']) {
      const result = checkMergeGates(input(settled(), { files: [file], riskPaths: ['package.json', 'scripts/**'] }));
      // The long s is also the owner's merge as a path of its own (`isOwnerMergePath`), so the risk line is one of two.
      expect(result.owner, file).toContain(`PR #12 touches risk paths: ${file}`);
    }
  });

  it('needs security evidence for src/Hooks/x.ts exactly as for src/hooks/x.ts', () => {
    const securityPaths = ['src/hooks/**'];

    const plain = checkMergeGates(input(settled(), { files: ['src/hooks/x.ts'], securityPaths }));
    const upper = checkMergeGates(input(settled(), { files: ['src/Hooks/x.ts'], securityPaths }));
    const kelvin = checkMergeGates(input(settled(), { files: ['src/hoo\u212as/x.ts'], securityPaths }));

    expect(plain.missing).toEqual([securityMessage('src/hooks/x.ts')]);
    expect(upper.missing).toEqual([securityMessage('src/Hooks/x.ts')]);
    expect(kelvin.missing).toEqual([securityMessage('src/hoo\u212as/x.ts')]);
  });

  it('is met by security evidence for the head, as for the plain spelling', () => {
    const withSecurity: TaskState = { ...settled(), evidence: [evidence('review', H), evidence('security', H)] };

    const result = checkMergeGates(input(withSecurity, { files: ['SRC/Hooks/x.ts'], securityPaths: ['src/hooks/**'] }));

    expect(result).toEqual({ missing: [], owner: [] });
  });

  it('keeps the plan touch list literal: a case variant of a touch entry is outside it', () => {
    const state: TaskState = {
      ...green(),
      stages: { ...green().stages, planning: { ...green().stages.planning!, ready: { ...READY, touch: ['package.json'] } } },
    };

    const result = checkMergeGates(input(state, { files: ['Package.json'], riskPaths: [], securityPaths: [] }));

    expect(result.missing).toEqual([
      `files outside the plan's touch list: Package.json; escalate with "sdlc task block 7 --question ..."`,
    ]);
    expect(checkMergeGates(input(state, { files: ['package.json'], riskPaths: [], securityPaths: [] }))).toEqual({
      missing: [],
      owner: [],
    });
  });
});

describe('checkMergeGates: revoked evidence', () => {
  const revoke = (state: TaskState, evidenceKind: 'review' | 'security', head: string): TaskState =>
    applyEvent(state, { kind: 'evidence_revoked', evidenceKind, head, reason: 'a second review found a lost update' }, feature, ts(70));
  const add = (state: TaskState, evidenceKind: 'review' | 'security', head: string): TaskState =>
    applyEvent(state, { kind: 'evidence_added', evidenceKind, ref: 'https://example.test/evidence', head }, feature, ts(80));
  /** The gate ran at both heads; no plan block, so no touch list gets in the way. */
  const twoHeads = (state: TaskState): TaskState => ({ ...state, stages: {}, gates: [gateRecord(H), gateRecord(OTHER)] });

  it('misses the review of a head whose pass was revoked', () => {
    const state = revoke(green(), 'review', H);

    expect(checkMergeGates(input(state)).missing).toEqual([
      expect.stringContaining('no review evidence for dddddddddddd'),
    ]);
  });

  it('is met again by a pass for a new head, and the revoked head stays unmet', () => {
    const state = add(revoke(twoHeads(green()), 'review', H), 'review', OTHER);

    expect(checkMergeGates(input(state, { head: OTHER }))).toEqual({ missing: [], owner: [] });
    expect(checkMergeGates(input(state, { head: H })).missing).toEqual([
      expect.stringContaining('no review evidence for dddddddddddd'),
    ]);
  });

  it('refuses a new pass for the revoked head, so its gate stays unmet', () => {
    const state = revoke(green(), 'review', H);

    expect(() => add(state, 'review', H.toUpperCase())).toThrow(/got a "changes" verdict/);
  });

  describe('for a PR that touches a security path', () => {
    const files = ['src/auth/login.ts'];
    const secured = (): TaskState => ({ ...green(), stages: {}, evidence: [evidence('review', H), evidence('security', H)] });

    it('misses the security evidence of a head whose pass was revoked, and keeps its review', () => {
      const state = revoke(secured(), 'security', H);

      expect(checkMergeGates(input(state, { files })).missing).toEqual([
        expect.stringContaining('has no security evidence for dddddddddddd'),
      ]);
    });

    it('is met again by a pass for a new head', () => {
      const state = add(
        add(revoke(twoHeads(secured()), 'security', H), 'security', OTHER),
        'review',
        OTHER,
      );

      expect(checkMergeGates(input(state, { files, head: OTHER }))).toEqual({ missing: [], owner: [] });
      expect(checkMergeGates(input(state, { files, head: H })).missing).toEqual([
        expect.stringContaining('has no security evidence for dddddddddddd'),
      ]);
    });

    it('refuses a new security pass for the revoked head', () => {
      const state = revoke(secured(), 'security', H);

      expect(() => add(state, 'security', H)).toThrow(/got a "changes" verdict/);
    });
  });
});

describe('insideTouch', () => {
  it('matches a directory entry by prefix and only at a segment boundary', () => {
    expect(insideTouch('src/core/a.ts', ['src/core'])).toBe(true);
    expect(insideTouch('src/core2/a.ts', ['src/core'])).toBe(false);
  });

  it('matches a glob entry as the glob matcher does', () => {
    expect(insideTouch('src/core/a/b.ts', ['src/*.ts'])).toBe(false);
    expect(insideTouch('src/core/a/b.ts', ['src/**'])).toBe(true);
    expect(insideTouch('src/a.ts', ['src/*.ts'])).toBe(true);
  });

  it('matches a file entry exactly, and nothing with an empty list', () => {
    expect(insideTouch('src/search.ts', ['src/search.ts'])).toBe(true);
    expect(insideTouch('src/search.tsx', ['src/search.ts'])).toBe(false);
    expect(insideTouch('src/search.ts', [])).toBe(false);
  });

  it('stays literal: a case or Unicode variant of an entry is outside the list', () => {
    expect(insideTouch('Package.json', ['package.json'])).toBe(false);
    expect(insideTouch('package.j\u017fon', ['package.json'])).toBe(false);
    expect(insideTouch('SRC/core/a.ts', ['src/core'])).toBe(false);
    expect(insideTouch('src/Core/a.ts', ['src/**'])).toBe(true);
    expect(insideTouch('Src/core/a.ts', ['src/**'])).toBe(false);
  });
});

describe('matchingFiles', () => {
  it('keeps the files that match any glob, in order', () => {
    expect(matchingFiles(['a/x.ts', 'b/y.ts', 'a/z.ts'], ['a/**'])).toEqual(['a/x.ts', 'a/z.ts']);
    expect(matchingFiles(['a/x.ts'], [])).toEqual([]);
  });

  const GLOBS = ['package.json', 'scripts/**', 'src/hooks/**', 'tsconfig*.json'];

  // A macOS or Windows checkout writes these onto the real files, so they are the same paths for the risk and the
  // security paths. \u212a is the Kelvin sign, \u017f the long s.
  it.each([
    'Package.json',
    'PACKAGE.JSON',
    'SRC/hooks/policy.ts',
    'src/Hooks/policy.ts',
    'src/hoo\u212as/policy.ts',
    'Scripts/x.sh',
    'TSCONFIG.build.JSON',
    'package.j\u017fon',
  ])('matches %s without regard to case and Unicode form', file => {
    expect(matchingFiles([file], GLOBS)).toEqual([file]);
  });

  it.each(['package.json', 'scripts/x.sh', 'src/hooks/policy.ts', 'tsconfig.json', 'src/hooks/a/b/c.ts'])(
    'still matches %s as it did before',
    file => {
      expect(matchingFiles([file], GLOBS)).toEqual([file]);
    },
  );

  it.each(['src/a.ts', 'docs/package.json.md', 'packages.json', 'src/hook/x.ts', 'Docs/hooks/x.ts', 'xpackage.json'])(
    'does not match %s',
    file => {
      expect(matchingFiles([file], GLOBS)).toEqual([]);
    },
  );

  it('matches a glob written with capitals the same way in either case', () => {
    expect(matchingFiles(['Docs/a.md'], ['Docs/**'])).toEqual(['Docs/a.md']);
    expect(matchingFiles(['docs/a.md'], ['Docs/**'])).toEqual(['docs/a.md']);
    expect(matchingFiles(['DOCS/a.md'], ['Docs/**'])).toEqual(['DOCS/a.md']);
  });

  it('returns the files as given, in the order given, and a file that matches both ways once', () => {
    const files = ['docs/x.md', 'Package.json', 'src/a.ts', 'package.json', 'SRC/Hooks/b.ts', 'src/hooks/c.ts'];

    expect(matchingFiles(files, ['package.json', 'PACKAGE.JSON', 'src/hooks/**', 'SRC/**'])).toEqual([
      'Package.json',
      'src/a.ts',
      'package.json',
      'SRC/Hooks/b.ts',
      'src/hooks/c.ts',
    ]);
    expect(matchingFiles(['package.json'], ['package.json', 'Package.json', 'package.*'])).toEqual(['package.json']);
  });

  it('takes the path that a rename or a link leaves in a different spelling: back slashes and ./', () => {
    expect(matchingFiles(['.\\Package.json', './SRC/Hooks/x.ts'], ['package.json', 'src/hooks/**'])).toEqual([
      '.\\Package.json',
      './SRC/Hooks/x.ts',
    ]);
  });

  it('does not throw for a glob that is fine as written but not once its look-alike letters are folded', () => {
    // The full-width left brace folds to "{", which the glob matcher does not support.
    expect(matchingFiles(['a/x'], ['a/\uff5bx'])).toEqual([]);
    expect(matchingFiles(['a/\uff5bx'], ['a/\uff5bx'])).toEqual(['a/\uff5bx']);
  });

  it('still refuses a glob that the matcher does not support, as before', () => {
    expect(() => matchingFiles(['a'], ['/a'])).toThrow('cannot start with "/"');
    expect(() => matchingFiles(['a'], ['a/{b,c}'])).toThrow('is not supported');
  });
});

describe('findHeadEvidence', () => {
  it('finds the newest record of the kind for the head, case-insensitively', () => {
    const first = evidence('review', H, ts(1));
    const second = evidence('review', H.toUpperCase(), ts(2));
    const state: TaskState = {
      ...base(),
      evidence: [first, evidence('security', H), evidence('review', OTHER), evidence('review', undefined), second],
    };
    expect(findHeadEvidence(state, 'review', H)).toBe(second);
    expect(findHeadEvidence(state, 'security', H)?.kind).toBe('security');
    expect(findHeadEvidence({ ...base(), evidence: [evidence('review', OTHER)] }, 'review', H)).toBeUndefined();
  });

  it('matches a head given in upper case against a record written in lower case', () => {
    const record = evidence('review', H);
    expect(findHeadEvidence({ ...base(), evidence: [record] }, 'review', H.toUpperCase())).toBe(record);
  });
});

describe('checkMergeGates: files always the owner\'s merge', () => {
  it('names the config, .sdlc/, the harness settings and the workflows, whatever the risk paths say', () => {
    const files = ['sdlc.config.yaml', '.sdlc/hooks/x.mjs', '.claude/settings.json', '.github/workflows/ci.yml', 'src/a.ts'];
    const state = { ...green(), stages: { planning: { ...green().stages.planning!, ready: { ...READY, touch: ['.', ...files] } } } };
    const result = checkMergeGates(input(state, { files, riskPaths: [] }));

    expect(result.owner).toEqual([
      "PR #12 changes files only the owner merges: sdlc.config.yaml, .sdlc/hooks/x.mjs, .claude/settings.json, .github/workflows/ci.yml",
    ]);
  });

  it('leaves .github/ outside the workflows to the other gates', () => {
    const files = ['.github/CODEOWNERS', 'docs/CLAUDE.md.bak'];
    const state = { ...green(), stages: { planning: { ...green().stages.planning!, ready: { ...READY, touch: files } } } };

    expect(checkMergeGates(input(state, { files, riskPaths: [] })).owner).toEqual([]);
  });

  it('names a custom role file and a rendered role, instruction or skill file, whatever the risk paths say', () => {
    for (const file of [
      '.sdlc/agents/custom/final-reviewer.md',
      '.claude/agents/sdlc-reviewer.md',
      '.claude/skills/sdlc-delivery/SKILL.md',
      '.codex/agents/sdlc-reviewer.toml',
      '.gemini/commands/x.toml',
      '.agents/skills/sdlc-delivery/SKILL.md',
      'CLAUDE.md',
      'docs/AGENTS.md',
      './Gemini.md',
    ]) {
      const files = [file, 'src/a.ts'];
      const state = { ...green(), stages: { planning: { ...green().stages.planning!, ready: { ...READY, touch: files } } } };
      const result = checkMergeGates(input(state, { files, riskPaths: [] }));

      expect(result, file).toEqual({ missing: [], owner: [`PR #12 changes files only the owner merges: ${file}`] });
    }
  });

  it('gives a PR without such a file the same result as before', () => {
    const files = ['src/a.ts', 'docs/x.md', '.claude/other/file.md', 'README.md'];
    const state = { ...green(), stages: { planning: { ...green().stages.planning!, ready: { ...READY, touch: files } } } };

    expect(checkMergeGates(input(state, { files, riskPaths: [] }))).toEqual({ missing: [], owner: [] });
  });
});

describe('gapsSincePlan', () => {
  it('counts only unblocked gaps of the unsafe rules after the plan approval', () => {
    const state: TaskState = {
      ...base(),
      gaps: [
        gap('force-push', ts(5)),
        gap('rm-rf', ts(30), true),
        gap('subagent-tier', ts(30)),
        gap('agent-merge', ts(30)),
      ],
    };
    expect(gapsSincePlan(state).map(entry => entry.rule)).toEqual(['agent-merge']);
  });

  it('counts every such gap when the task has no plan approval', () => {
    const state: TaskState = {
      ...base(),
      stages: {},
      gaps: [gap('force-push', ts(5)), gap('subagent-tier', ts(6)), gap('agent-merge', ts(30))],
    };
    expect(gapsSincePlan(state).map(entry => entry.rule)).toEqual(['force-push', 'agent-merge']);
  });

  it('counts a gap at every added unsafe rule, and none of the rules that only warn', () => {
    const unsafe: GapRule[] = ['ai-cli', 'mode-change', 'hook-spoof', 'kit-removal', 'worktree-prune'];
    const quiet: GapRule[] = ['gate-not-passed', 'subagent-role', 'subagent-tier', 'protected-path', 'no-task', 'task-done', 'task-not-started', 'merge-head-changed'];
    const state: TaskState = { ...base(), gaps: [...unsafe, ...quiet].map(rule => gap(rule, ts(30))) };
    expect(gapsSincePlan(state).map(entry => entry.rule)).toEqual(unsafe);
  });

  it('does not count a gap recorded at the very moment the plan was approved', () => {
    const state: TaskState = { ...base(), gaps: [gap('agent-merge', ts(20)), gap('agent-merge', ts(21))] };
    expect(gapsSincePlan(state).map(entry => entry.at)).toEqual([ts(21)]);
  });

  it('counts a gap whose timestamp cannot be read, so an unreadable date never clears the owner gate', () => {
    const state: TaskState = { ...base(), gaps: [gap('force-push', 'garbage'), gap('force-push', ts(5))] };
    expect(gapsSincePlan(state).map(entry => entry.at)).toEqual(['garbage']);
  });

  it('counts every unsafe gap when the plan approval timestamp cannot be read', () => {
    const planning = { ...base().stages.planning!, approval: { source: 'comment' as const, ref: 'r', by: 'owner', at: 'garbage' } };
    const state: TaskState = {
      ...base(),
      stages: { planning },
      gaps: [gap('force-push', ts(5)), gap('subagent-tier', ts(6)), gap('agent-merge', ts(30))],
    };
    expect(gapsSincePlan(state).map(entry => entry.rule)).toEqual(['force-push', 'agent-merge']);
  });

  it('leaves the merge to the owner when an unsafe gap was pushed out of the list by 21 later harmless gaps', () => {
    const recorded = applyEvent(base(), { kind: 'gap_recorded', gaps: [gap('force-push', ts(30))] }, feature, ts(30));
    const harmless = Array.from({ length: 21 }, (_, i) => ({ ...gap('subagent-tier', ts(40 + i)), text: `tier ${i}` }));
    const pushedOut: TaskState = { ...applyEvent(recorded, { kind: 'gap_recorded', gaps: harmless }, feature, ts(70)), gates: [gateRecord(H)], evidence: [evidence('review', H)] };
    expect(pushedOut.gaps?.some(entry => entry.rule === 'force-push')).toBe(false);

    expect(gapsSincePlan(pushedOut)).toEqual([]);
    expect(checkMergeGates(input(pushedOut)).owner).toEqual([
      `an unsafe gap was recorded at ${ts(30)}, after the plan was approved; it is no longer among the task's last gaps`,
    ]);
  });

  it('counts lastUnsafeGapAt once, beside the listed gaps, and not when it is before the plan approval', () => {
    const listed: TaskState = { ...green(), gaps: [gap('force-push', ts(30))], lastUnsafeGapAt: ts(30) };
    expect(checkMergeGates(input(listed)).owner).toEqual([`gaps since the plan was approved: force-push at ${ts(30)}`]);
    expect(checkMergeGates(input({ ...green(), lastUnsafeGapAt: ts(5) })).owner).toEqual([]);
    expect(checkMergeGates(input({ ...green(), lastUnsafeGapAt: ts(20) })).owner).toEqual([]);
    expect(checkMergeGates(input({ ...green(), lastUnsafeGapAt: 'garbage' })).owner).toHaveLength(1);
  });

  it('has no gaps for a state without any', () => {
    expect(gapsSincePlan(base())).toEqual([]);
  });

  it('names the unsafe rules', () => {
    expect([...UNSAFE_GAP_RULES].sort()).toEqual(
      [
        'admin-merge',
        'agent-merge',
        'ai-cli',
        'api-merge',
        'force-push',
        'hook-spoof',
        'kit-removal',
        'mode-change',
        'no-verify',
        'plan-not-approved',
        'rm-rf',
        'worktree-prune',
      ].sort(),
    );
  });
});

describe('mergeSettingProblems', () => {
  const settings: MergeSettings = {
    allowAutoMerge: true,
    mergeMethods: ['merge', 'squash', 'rebase'],
    branchProtected: true,
    requiredChecks: 1,
    unreadable: [],
  };

  it('has no problem for the settings of a repository that is set up for it', () => {
    expect(mergeSettingProblems(settings, 'main')).toEqual([]);
  });

  it('says it cannot confirm what it could not read, and what is off', () => {
    expect(
      mergeSettingProblems(
        { allowAutoMerge: undefined, mergeMethods: [], branchProtected: true, requiredChecks: 0, unreadable: ['branch protection (HTTP 403)'] },
        'main',
      ),
    ).toEqual([
      'cannot confirm a required status check on "main" (branch protection (HTTP 403)), so auto-merge could merge at once',
      'cannot read "Allow auto-merge" from the repository settings',
      'the repository allows no merge method',
    ]);
  });

  it('does not say the repository allows no merge method when the repository could not be read', () => {
    expect(
      mergeSettingProblems(
        { allowAutoMerge: undefined, mergeMethods: [], branchProtected: true, requiredChecks: 1, unreadable: ['repository (HTTP 403)'] },
        'main',
      ),
    ).toEqual(['cannot read "Allow auto-merge" from the repository settings']);
  });

  it('says it cannot read the merge methods when only they were missing from the answer', () => {
    expect(
      mergeSettingProblems(
        {
          allowAutoMerge: true,
          mergeMethods: [],
          branchProtected: true,
          requiredChecks: 1,
          unreadable: ['repository (allow_merge_commit missing)', 'repository (allow_squash_merge missing)', 'repository (allow_rebase_merge missing)'],
        },
        'main',
      ),
    ).toEqual([
      'cannot read the merge methods from the repository settings (repository (allow_merge_commit missing), ' +
        'repository (allow_squash_merge missing), repository (allow_rebase_merge missing))',
    ]);
  });

  it('names an unprotected branch, no required check and auto-merge turned off', () => {
    expect(
      mergeSettingProblems({ ...settings, allowAutoMerge: false, branchProtected: false, requiredChecks: 0 }, 'main'),
    ).toEqual([
      '"main" is not protected',
      '"main" has no required status check, so auto-merge would merge at once',
      '"Allow auto-merge" is off in the repository settings',
    ]);
  });

  it('cannot confirm protection or checks that were not read, with the reasons that belong to them', () => {
    expect(
      mergeSettingProblems(
        {
          ...settings,
          branchProtected: undefined,
          requiredChecks: undefined,
          unreadable: ['branch (HTTP 403)', 'branch protection (HTTP 403)', 'rulesets (HTTP 404)'],
        },
        'main',
      ),
    ).toEqual([
      'cannot confirm that "main" is protected (branch (HTTP 403))',
      'cannot confirm a required status check on "main" (branch protection (HTTP 403), rulesets (HTTP 404)), so auto-merge could merge at once',
    ]);
  });

  it('never shows empty parentheses when a setting was not read and no reason was recorded', () => {
    expect(
      mergeSettingProblems({ ...settings, branchProtected: undefined, requiredChecks: undefined, unreadable: [] }, 'main'),
    ).toEqual([
      'cannot confirm that "main" is protected (no reason given)',
      'cannot confirm a required status check on "main" (no reason given), so auto-merge could merge at once',
    ]);
  });

  it('falls back to every recorded reason when none of them belongs to the setting', () => {
    expect(
      mergeSettingProblems({ ...settings, branchProtected: undefined, unreadable: ['repository (HTTP 403)'] }, 'main'),
    ).toEqual(['cannot confirm that "main" is protected (repository (HTTP 403))']);
  });

  it('does not doubt a required check that was read, whatever else could not be', () => {
    expect(mergeSettingProblems({ ...settings, requiredChecks: 2, unreadable: ['rulesets (HTTP 404)'] }, 'main')).toEqual([]);
  });
});

describe('pickMergeMethod', () => {
  it('takes the first of merge, squash and rebase that the repository allows', () => {
    const settings = (mergeMethods: MergeSettings['mergeMethods']): MergeSettings => ({ mergeMethods, unreadable: [] });
    expect(pickMergeMethod(settings(['squash', 'rebase']))).toBe('squash');
    expect(pickMergeMethod(settings(['rebase', 'merge']))).toBe('merge');
    expect(pickMergeMethod(settings(['rebase']))).toBe('rebase');
    expect(pickMergeMethod(settings([]))).toBeUndefined();
  });
});
