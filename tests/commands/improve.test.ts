import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerExperienceCommands, type ExperienceContext } from '../../src/commands/experience.js';
import { formatAudit, formatScan, registerImproveCommands } from '../../src/commands/improve.js';
import { buildReview, buildServed, type LedgerRecord, type NewFinding, type ReviewKind, type Verdict } from '../../src/core/ledger.js';
import type { AuditFinding } from '../../src/experience/gateAudit.js';
import { scanWeakSpots, type WeakSpot } from '../../src/experience/improveScan.js';
import { appendRecords, LEDGER_FILE } from '../../src/experience/ledgerStore.js';
import { cachePath } from '../../src/hooks/localLog.js';
import { createTestRepo, type TestRepo } from '../support/gitRepo.js';

const CONFIG = `version: 1
mode: observe
github: { repo: acme/shop, default_branch: main, project: { owner: acme, owner_type: org, number: 7 } }
owners: [shop-owner]
harnesses: [claude]
task_types: { enabled: [tooling, analysis] }
merge_policy: agent_when_green
quality_gate: [npm test]
quality:
  scopes:
    - { name: core, paths: ["src/**"], unit: [npm test] }
  skip: ["ghost/**"]
merge:
  risk_paths: ["src/hooks/**"]
  security_paths: []
`;

const LESSON_ID = 'two-writers-one-file';
const LESSON = `---
id: ${LESSON_ID}
title: Appending to a shared file needs one write call per record batch
status: active
roles: [developer, reviewer]
paths: ["src/experience/**"]
categories: [concurrency]
basis:
  issues: [59, 63]
  findings: ["Lost update when two writers flush"]
  severity: important
created: 2026-12-14
---
When two processes append to one file, write each batch with a single call and test it with several processes.
`;

let work: TestRepo;
let scratch: string;
/** A bare repository that is `origin` of `work`. */
let originDir: string;
/** The main checkout of the ledger: a directory of its own, as `repoRoot()` is a different place from the working tree. */
let ledgerRoot: string;

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), 'sdlc-improve-'));
  ledgerRoot = join(scratch, 'ledger');
  originDir = join(scratch, 'origin.git');
  mkdirSync(ledgerRoot);
  work = createTestRepo();
  work.write('sdlc.config.yaml', CONFIG);
  work.write('README.md', 'the work\n');
  work.write('src/core/a.ts', 'export const a = 1;\n');
  work.write('src/hooks/guard.ts', 'export const guard = 1;\n');
  work.write('tests/core/a.test.ts', "import { a } from '../../src/core/a';\nit('a', () => {});\n");
  work.write('tests/core/b.test.ts', "import { b } from '../../src/core/b';\ndescribe.skip('old', () => {});\n");
  work.write('scripts/build.sh', 'echo build\n');
  work.commit('work: first commit');
  work.git('clone', '-q', '--bare', work.root, originDir);
  work.git('remote', 'add', 'origin', originDir);
  work.git('fetch', '-q', 'origin');
  process.exitCode = undefined;
});
afterEach(() => {
  work.cleanup();
  rmSync(scratch, { recursive: true, force: true });
  vi.unstubAllEnvs();
  process.exitCode = undefined;
});

/** Runs `sdlc <args>` in this process, with the improve commands only (so that the `gate` command is the one they make), and gives what was printed. */
async function sdlc(args: string[], context: Partial<ExperienceContext> = {}): Promise<string[]> {
  const out: string[] = [];
  const program = new Command().exitOverride().configureOutput({ writeErr: () => undefined, writeOut: () => undefined });
  registerImproveCommands(program, { repoRoot: () => ledgerRoot, now: () => '2026-12-15T10:00:00.000Z', out: text => out.push(text), cwd: work.root, ...context });
  await program.parseAsync(['node', 'sdlc', ...args]);
  return out;
}

/** The whole of a directory as lines: every entry with the hash of its content, or the target of a link. */
function snapshot(dir: string): string[] {
  const lines: string[] = [];
  const walk = (current: string): void => {
    for (const name of readdirSync(current).sort()) {
      const path = join(current, name);
      const shown = relative(dir, path);
      const info = lstatSync(path);
      if (info.isSymbolicLink()) lines.push(`${shown} -> ${readlinkSync(path)}`);
      else if (info.isDirectory()) {
        lines.push(`${shown}/`);
        walk(path);
      } else lines.push(`${shown} ${createHash('sha1').update(readFileSync(path)).digest('hex')}`);
    }
  };
  walk(dir);
  return lines;
}
/** Everything a command could write to: the working tree with its `.git`, the ledger root, and the origin. */
const everything = (): string[] => [...snapshot(work.root).map(line => `work/${line}`), ...snapshot(ledgerRoot).map(line => `ledger/${line}`), ...snapshot(originDir).map(line => `origin/${line}`)];
const status = (): string => work.git('status', '--porcelain', '--ignored', '--untracked-files=all').trim();

/** A branch for task `n` with the commit that `change` makes. */
function taskBranch(name: string, change: () => void): void {
  work.git('checkout', '-q', '-b', name);
  change();
  work.commit(`work: ${name}`);
}

describe('gate audit', () => {
  it('prints the findings of the configuration by kind, a dead glob among them, then says that nothing was changed, and leaves git status clean', async () => {
    const [text] = await sdlc(['gate', 'audit']);
    expect(text!.split('\n')).toEqual([
      'unscoped (3)',
      '  .: 1 file matches no scope, skip or full_when glob and runs the full gate',
      '  scripts: 1 file matches no scope, skip or full_when glob and runs the full gate',
      '  tests/core: 2 files match no scope, skip or full_when glob and run the full gate',
      'dead-glob (1)',
      '  ghost/**: quality.skip matches no tracked file',
      'untested-control-file (1)',
      '  src/hooks/guard.ts: under a risk path and no tracked test file is named for it',
      'note: deleted-test and disabled-test read the changes of a task branch: pass --task <n>',
      'nothing was changed',
    ]);
    expect(status()).toBe('');
    expect(process.exitCode).toBeUndefined();
  });

  it('prints no findings for a configuration that has none, and still says that nothing was changed', async () => {
    work.write('sdlc.config.yaml', CONFIG.replace('["ghost/**"]', '["README.md"]').replace('paths: ["src/**"]', 'paths: ["src/**", "tests/**", "scripts/**", "sdlc.config.yaml"]'));
    work.write('tests/hooks/guard.test.ts', "it('guard', () => {});\n");
    work.commit('work: tidy');
    expect((await sdlc(['gate', 'audit']))[0]!.split('\n')).toEqual(['no findings', 'note: deleted-test and disabled-test read the changes of a task branch: pass --task <n>', 'nothing was changed']);
  });

  it('prints the same findings as JSON with --json, with the values as they are', async () => {
    const found = JSON.parse((await sdlc(['gate', 'audit', '--json']))[0]!) as { findings: AuditFinding[]; branch: boolean };
    expect(found.branch).toBe(false);
    expect(found.findings.map(each => `${each.kind} ${each.path}`)).toEqual(['unscoped .', 'unscoped scripts', 'unscoped tests/core', 'dead-glob ghost/**', 'untested-control-file src/hooks/guard.ts']);
    expect(found.findings[3]).toEqual({ kind: 'dead-glob', path: 'ghost/**', text: 'quality.skip matches no tracked file' });
  });

  it('writes no file anywhere: not in the working tree, not in .git, not in the ledger root, not in the origin', async () => {
    const before = everything();
    await sdlc(['gate', 'audit']);
    await sdlc(['gate', 'audit', '--json']);
    taskBranch('task/7-x', () => work.write('src/core/c.ts', 'export const c = 1;\n'));
    const branched = everything();
    await sdlc(['gate', 'audit', '--task', '7']);
    expect(everything()).toEqual(branched);
    expect(before.length).toBeGreaterThan(5);
    expect(existsSync(join(ledgerRoot, '.sdlc'))).toBe(false);
    expect(status()).toBe('');
  });

  describe('--task', () => {
    const onTaskBranch = (): void =>
      taskBranch('task/7-x', () => {
        work.git('rm', '-q', 'tests/core/a.test.ts');
        writeFileSync(join(work.root, 'tests/core/b.test.ts'), "import { b } from '../../src/core/b';\ndescribe.skip('old', () => {});\nit.only('b', () => {});\n");
        work.write('src/core/c.ts', 'program.skip();\n');
        work.write('tests/core/exit.test.ts', 'afterAll(() => process.exit(1));\n');
      });

    it('reports a deleted test and an added .only, and not a .skip that the file had before', async () => {
      onTaskBranch();
      const [text] = await sdlc(['gate', 'audit', '--task', '7']);
      const lines = text!.split('\n');
      expect(lines).toContain('deleted-test (1)');
      expect(lines).toContain('  tests/core/a.test.ts: a test file was deleted on this branch');
      expect(lines).toContain('disabled-test (1)');
      expect(lines).toContain('  tests/core/b.test.ts: line 3 adds ".only"');
      expect(lines.filter(line => line.includes('adds') && line.includes('.skip'))).toEqual([]);
      expect(lines.at(-1)).toBe('nothing was changed');
      expect(lines.some(line => line.startsWith('note: deleted-test'))).toBe(false);
      expect(status()).toBe('');
    });

    it('reads the same from the JSON, which also says what the audit was made of', async () => {
      onTaskBranch();
      const found = JSON.parse((await sdlc(['gate', 'audit', '--task', '7', '--json']))[0]!) as { findings: AuditFinding[]; branch: boolean; task: number; base: string; unread: number };
      expect(found).toMatchObject({ branch: true, task: 7, unread: 0, base: work.git('rev-parse', 'refs/remotes/origin/main').trim() });
      expect(found.findings.filter(each => each.kind === 'deleted-test' || each.kind === 'disabled-test')).toEqual([
        { kind: 'deleted-test', path: 'tests/core/a.test.ts', text: 'a test file was deleted on this branch' },
        { kind: 'disabled-test', path: 'tests/core/b.test.ts', text: 'line 3 adds ".only"' },
      ]);
    });

    it('does not take a moved test for a deleted one, nor the lines it already had for added ones', async () => {
      taskBranch('task/7-x', () => work.git('mv', 'tests/core/b.test.ts', 'tests/core/moved.test.ts'));
      const found = JSON.parse((await sdlc(['gate', 'audit', '--task', '7', '--json']))[0]!) as { findings: AuditFinding[] };
      expect(found.findings.filter(each => each.kind === 'deleted-test' || each.kind === 'disabled-test')).toEqual([]);
    });

    it('finds the added line in a test file whose name has a space, a quote and a leading dash', async () => {
      taskBranch('task/7-x', () => work.write('-odd "name".test.ts', "it('a', () => {});\nit.only('b', () => {});\n"));
      const found = JSON.parse((await sdlc(['gate', 'audit', '--task', '7', '--json']))[0]!) as { findings: AuditFinding[] };
      expect(found.findings.filter(each => each.kind === 'disabled-test')).toEqual([{ kind: 'disabled-test', path: '-odd "name".test.ts', text: 'line 2 adds ".only"' }]);
    });

    it('reads the added lines of at most 300 test files and says how many it did not read', async () => {
      taskBranch('task/7-x', () => {
        for (let index = 0; index < 302; index += 1) work.write(`tests/many/t${String(index).padStart(3, '0')}.test.ts`, "it.only('x', () => {});\n");
      });
      const lines = (await sdlc(['gate', 'audit', '--task', '7']))[0]!.split('\n');
      expect(lines).toContain('disabled-test (300)');
      expect(lines).toContain('note: the added lines of 2 changed test file(s) were not read (at most 300 are read, and a name that is not valid UTF-8 or a patch over 8 MiB is not)');
    });

    it('reads the changes of the commits that are there, whatever refs/replace says: a replaced base commit does not make a test look deleted', async () => {
      taskBranch('task/7-x', () => work.write('src/core/c.ts', 'export const c = 1;\n'));
      const base = work.git('rev-parse', 'main').trim();
      work.git('checkout', '-q', '-b', 'elsewhere', 'main');
      work.write('tests/core/extra.test.ts', "it('extra', () => {});\n");
      work.commit('work: a commit that is not the base');
      work.git('replace', base, work.git('rev-parse', 'HEAD').trim());
      work.git('checkout', '-q', 'task/7-x');
      // With the replacement, `main` would hold a test that the task does not have.
      expect(work.git('diff', '--name-status', 'main', 'HEAD').trim()).toContain('tests/core/extra.test.ts');
      const found = JSON.parse((await sdlc(['gate', 'audit', '--task', '7', '--json']))[0]!) as { findings: AuditFinding[]; base: string };
      expect(found.base).toBe(base);
      expect(found.findings.filter(each => each.kind === 'deleted-test')).toEqual([]);
    });

    it.each([
      ['task/8-x', 'branch task/8-x is not the branch of #7'],
      ['task/70-x', 'branch task/70-x is not the branch of #7'],
      ['task/07-x', 'branch task/07-x is not the branch of #7'],
      ['task/17-x', 'branch task/17-x is not the branch of #7'],
      ['feature/task/7-x', 'branch feature/task/7-x is not the branch of #7'],
      ['task/7x', 'branch task/7x is not the branch of #7'],
    ])('refuses on the branch %s, with a one-line message', async (branch, message) => {
      taskBranch(branch, () => work.write('src/core/c.ts', 'export const c = 1;\n'));
      const error = await sdlc(['gate', 'audit', '--task', '7']).then(() => undefined, (caught: Error) => caught);
      expect(error?.message).toBe(`${message} (task/7-...): run this in the task's worktree`);
    });

    it('refuses on the default branch, and on a detached HEAD', async () => {
      await expect(sdlc(['gate', 'audit', '--task', '7'])).rejects.toThrow("branch main is not the branch of #7 (task/7-...): run this in the task's worktree");
      work.git('checkout', '-q', '-b', 'task/7-x');
      work.git('checkout', '-q', '--detach');
      await expect(sdlc(['gate', 'audit', '--task', '7'])).rejects.toThrow("HEAD is detached, so it is not the branch of #7 (task/7-...): run this in the task's worktree");
    });

    it('prints the refusal as JSON with --json and sets the exit code to 1', async () => {
      work.git('checkout', '-q', '-b', 'task/8-x');
      const [text] = await sdlc(['gate', 'audit', '--task', '7', '--json']);
      expect(JSON.parse(text!)).toEqual({ error: "branch task/8-x is not the branch of #7 (task/7-...): run this in the task's worktree" });
      expect(process.exitCode).toBe(1);
    });

    it('refuses a task that is no number, before it reads anything', async () => {
      await expect(sdlc(['gate', 'audit', '--task', 'seven'])).rejects.toThrow(/Invalid issue number/);
      await expect(sdlc(['gate', 'audit', '--task', '0'])).rejects.toThrow(/Invalid issue number/);
    });

    it('refuses when there is no origin/<default branch> to take the merge base with, and names the way out', async () => {
      taskBranch('task/7-x', () => work.write('src/core/c.ts', 'export const c = 1;\n'));
      work.git('update-ref', '-d', 'refs/remotes/origin/main');
      await expect(sdlc(['gate', 'audit', '--task', '7'])).rejects.toThrow('there is no origin/main here, so the changes of the task cannot be found; run "git fetch origin"');
    });

    it('takes the ref by its full name: a local branch called origin/main is not it', async () => {
      taskBranch('task/7-x', () => work.write('src/core/c.ts', 'export const c = 1;\n'));
      work.git('update-ref', '-d', 'refs/remotes/origin/main');
      work.git('branch', 'origin/main', 'main');
      await expect(sdlc(['gate', 'audit', '--task', '7'])).rejects.toThrow('there is no origin/main here');
    });

    it('refuses when the branch and origin/<default branch> have no commit in common', async () => {
      work.git('checkout', '-q', '--orphan', 'task/7-orphan');
      work.commit('work: another history');
      await expect(sdlc(['gate', 'audit', '--task', '7'])).rejects.toThrow('HEAD and origin/main have no common commit');
    });

    it('takes the default branch from the configuration', async () => {
      work.write('sdlc.config.yaml', CONFIG.replace('default_branch: main', 'default_branch: trunk'));
      work.commit('work: trunk');
      taskBranch('task/7-x', () => work.write('src/core/c.ts', 'export const c = 1;\n'));
      await expect(sdlc(['gate', 'audit', '--task', '7'])).rejects.toThrow('there is no origin/trunk here');
    });
  });

  it('refuses outside a git working tree, without a configuration, and with one that cannot be read', async () => {
    await expect(sdlc(['gate', 'audit'], { cwd: scratch })).rejects.toThrow('gate audit needs a git working tree');
    work.git('rm', '-q', 'sdlc.config.yaml');
    work.commit('work: no configuration');
    await expect(sdlc(['gate', 'audit'])).rejects.toThrow('there is no sdlc.config.yaml in this working tree');
    work.write('sdlc.config.yaml', 'version: 2\nmode: [\n');
    const error = await sdlc(['gate', 'audit']).then(() => undefined, (caught: Error) => caught);
    expect(error?.message).toMatch(/^cannot read sdlc\.config\.yaml: /);
    expect(error?.message).not.toContain('\n');
  });

  it('works from a subdirectory: the files are those of the whole working tree', async () => {
    const [text] = await sdlc(['gate', 'audit'], { cwd: join(work.root, 'src', 'core') });
    expect(text).toContain('untested-control-file (1)');
  });

  it('lists a file name that is not ASCII as it is, not quoted', async () => {
    const name = 'src/hooks/caf\u00e9 \u00fc.ts';
    work.git('update-index', '--add', '--cacheinfo', `100644,${work.git('hash-object', '-w', '--stdin').trim()},${name}`);
    work.git('commit', '-q', '-m', 'work: a name that is not ASCII');
    const found = JSON.parse((await sdlc(['gate', 'audit', '--json']))[0]!) as { findings: AuditFinding[] };
    expect(found.findings.map(each => each.path)).toContain(name);
  });

  it('prints a file name on one line, so that it cannot forge a line of the report, and keeps it as it is in the JSON', async () => {
    const name = 'src/hooks/evil\n  ghost/**: quality.skip matches no tracked file\u001b[31m‮.ts';
    work.git('update-index', '--add', '--cacheinfo', `100644,${work.git('hash-object', '-w', '--stdin').trim()},${name}`);
    work.git('commit', '-q', '-m', 'work: a hostile name');
    const [text] = await sdlc(['gate', 'audit']);
    // eslint-disable-next-line no-control-regex
    expect(text).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f‮]/);
    const lines = text!.split('\n');
    expect(lines.filter(line => line.startsWith('  ghost/**'))).toEqual(['  ghost/**: quality.skip matches no tracked file']);
    expect(lines).toContain('  src/hooks/evil ghost/**: quality.skip matches no tracked file [31m.ts: under a risk path and no tracked test file is named for it');
    const json = JSON.parse((await sdlc(['gate', 'audit', '--json']))[0]!) as { findings: AuditFinding[] };
    expect(json.findings.map(each => each.path)).toContain(name);
  });
});

describe('formatAudit', () => {
  const finding = (kind: AuditFinding['kind'], path: string, text = 'a text'): AuditFinding => ({ kind, path, text });

  it('makes one line of a path or a text that has control and invisible characters in it, and cuts a long one', () => {
    const lines = formatAudit([finding('dead-glob', 'a\nb\u001b[0m‮c', 'x\r\ny'), finding('dead-glob', 'p'.repeat(500))], []).split('\n');
    expect(lines).toEqual(['dead-glob (2)', '  a b [0mc: x y', `  ${'p'.repeat(199)}…: a text`, 'nothing was changed']);
  });

  it('prints at most twenty findings of a kind and counts the rest', () => {
    const many = Array.from({ length: 23 }, (_, index) => finding('deleted-test', `tests/${String(index).padStart(2, '0')}.test.ts`));
    const lines = formatAudit(many, []).split('\n');
    expect(lines[0]).toBe('deleted-test (23)');
    expect(lines).toHaveLength(1 + 20 + 1 + 1);
    expect(lines[21]).toBe('  and 3 more; --json has all of them');
  });
});

describe('improve scan', () => {
  let clock = 0;
  const tick = (): string => new Date(Date.UTC(2026, 11, 14, 10, 0, clock++)).toISOString();
  const found = (category: string, severity: NewFinding['severity'] = 'important', path = 'src/a.ts'): NewFinding => ({ severity, title: `A ${severity} finding of ${category}`, paths: [path], category });

  /** A review of `issue` with `findings`, written into the ledger; gives its records. */
  async function ledgered(issue: number, findings: NewFinding[], over: { kind?: ReviewKind; step?: string; verdict?: Verdict } = {}): Promise<LedgerRecord[]> {
    const kind = over.kind ?? 'task';
    const built = buildReview({
      issue,
      at: tick(),
      head: String(clock).padStart(40, '0'),
      kind,
      verdict: over.verdict ?? (findings.some(each => each.severity !== 'minor') ? 'changes' : 'pass'),
      ...(kind === 'task' ? { step: over.step ?? 's1' } : {}),
      findings,
    });
    const records = [built.review, ...built.findings];
    await appendRecords(ledgerRoot, records);
    return records;
  }

  /** A ledger whose weak spots are, in order: seam (3 tasks), boundary (2, critical), data-shape (2, minor) and the rounds of the task 8. */
  async function prepared(): Promise<LedgerRecord[]> {
    return [
      ...(await ledgered(3, [found('seam')])),
      ...(await ledgered(5, [found('seam', 'minor'), found('boundary', 'critical')])),
      ...(await ledgered(6, [found('boundary', 'critical'), found('data-shape', 'minor')], { verdict: 'changes' })),
      ...(await ledgered(9, [found('seam'), found('data-shape', 'minor')])),
      ...(await ledgered(8, [found('error-mapping')])),
      ...(await ledgered(8, [found('ui-regression')])),
      ...(await ledgered(8, [found('spec-drift')])),
    ];
  }

  const headings = (text: string): string[] => text.split('\n').filter(line => /^\d+\. /.test(line));

  it('says there are no records yet for an empty ledger, with exit code 0', async () => {
    expect(await sdlc(['improve', 'scan'])).toEqual(['no records yet']);
    expect(process.exitCode).toBeUndefined();
  });

  it('prints the entries of a prepared ledger in order, with the ids of the records each rests on, and marks the first as a hypothesis', async () => {
    const records = await prepared();
    const [text] = await sdlc(['improve', 'scan']);
    expect(headings(text!)).toEqual([
      '1. repeated-category seam (hypothesis)',
      '2. repeated-category boundary',
      '3. repeated-category data-shape',
      '4. fix-rounds 8/s1',
    ]);
    const seam = records.filter((record): record is Extract<LedgerRecord, { type: 'finding' }> => record.type === 'finding' && record.category === 'seam').map(record => record.id).sort();
    const lines = text!.split('\n');
    expect(lines[0]).toBe(`weak spots in ${records.length} records, most tasks first; the first one is a hypothesis to test`);
    expect(lines.slice(1, 5)).toEqual(['1. repeated-category seam (hypothesis)', '   category seam was found in #3, #5, #9', '   severity important; role developer', `   records: ${seam.join(', ')}`]);
    expect(lines.at(-1)).toBe(`   records: ${scanWeakSpots(records).at(-1)!.records.join(', ')}`);
    expect(process.exitCode).toBeUndefined();
  });

  it('prints at most ten record ids of an entry and counts the rest', async () => {
    for (let issue = 1; issue <= 12; issue += 1) await ledgered(issue, [found('seam')]);
    const [text] = await sdlc(['improve', 'scan']);
    expect(text!.split('\n').find(line => line.startsWith('   records:'))).toMatch(/^ {3}records: (fnd-[0-9a-f]{12}, ){10}and 2 more$/);
    const json = JSON.parse((await sdlc(['improve', 'scan', '--json']))[0]!) as { weakSpots: WeakSpot[] };
    expect(json.weakSpots[0]!.records).toHaveLength(12);
  });

  it('prints the same list as JSON, the first entry marked, and an empty one for no weak spot', async () => {
    const records = await prepared();
    const json = JSON.parse((await sdlc(['improve', 'scan', '--json']))[0]!) as { records: number; weakSpots: (WeakSpot & { hypothesis: boolean })[]; notes: string[] };
    expect(json.records).toBe(records.length);
    expect(json.weakSpots).toEqual(scanWeakSpots(records).map((spot, index) => ({ ...spot, hypothesis: index === 0 })));
    expect(json.notes).toEqual([]);
    expect(JSON.parse((await sdlc(['improve', 'scan', '--json'], { repoRoot: () => scratch }))[0]!)).toEqual({ records: 0, weakSpots: [], notes: [], skipped: [] });
  });

  it('says that no weak spot repeats when the records show none', async () => {
    await ledgered(3, [found('seam')]);
    await ledgered(4, [found('boundary')]);
    expect(await sdlc(['improve', 'scan'])).toEqual(['no repeated weak spots in 4 records']);
  });

  it('says how many lines of the ledger could not be read, and still lists what it could', async () => {
    await prepared();
    appendFileSync(cachePath(ledgerRoot, LEDGER_FILE), 'not json\n{"v":9}\n');
    const [text] = await sdlc(['improve', 'scan']);
    expect(text!.split('\n').at(-1)).toBe('skipped 2 unreadable line(s) of the ledger');
    expect(headings(text!)).toHaveLength(4);
    expect(JSON.parse((await sdlc(['improve', 'scan', '--json']))[0]!).skipped).toHaveLength(2);
  });

  it('refuses outside a repository, like the other commands of the ledger', async () => {
    await expect(sdlc(['improve', 'scan'], { repoRoot: () => undefined })).rejects.toThrow('the ledger needs a git repository');
    const [text] = await sdlc(['improve', 'scan', '--json'], { repoRoot: () => undefined });
    expect(JSON.parse(text!)).toEqual({ error: 'the ledger needs a git repository' });
    expect(process.exitCode).toBe(1);
  });

  it('writes no file anywhere', async () => {
    await prepared();
    const before = everything();
    await sdlc(['improve', 'scan']);
    await sdlc(['improve', 'scan', '--json']);
    expect(everything()).toEqual(before);
    expect(status()).toBe('');
  });

  it('does not read the lessons, or the repository, when no lesson was served', async () => {
    await prepared();
    const [text] = await sdlc(['improve', 'scan'], { cwd: scratch });
    expect(headings(text!)).toHaveLength(4);
    expect(text).not.toContain('lessons');
  });

  describe('with lessons served', () => {
    const publish = (path: string, content: string): void => {
      work.write(path, content);
      work.commit(`work: ${path}`);
      work.git('update-ref', 'refs/remotes/origin/main', work.git('rev-parse', 'HEAD').trim());
    };
    const serve = (issue: number): Promise<unknown> => appendRecords(ledgerRoot, [buildServed({ issue, at: tick(), role: 'developer', lessons: [LESSON_ID], digest: 'a'.repeat(64) })]);

    it('lists a lesson that came back, with the servings to the tasks it came back in, and no role', async () => {
      publish(`.sdlc/lessons/${LESSON_ID}.md`, LESSON);
      await serve(7);
      await serve(9);
      await ledgered(9, [found('concurrency', 'important', 'src/experience/ledgerStore.ts')]);
      const [text] = await sdlc(['improve', 'scan']);
      expect(headings(text!)).toEqual([`1. lesson-not-working ${LESSON_ID} (hypothesis)`]);
      const lines = text!.split('\n');
      expect(lines).toContain(`   lesson ${LESSON_ID} was served to #7, #9 and came back in #9`);
      expect(lines.some(line => line.includes('role:'))).toBe(false);
      const json = JSON.parse((await sdlc(['improve', 'scan', '--json']))[0]!) as { weakSpots: WeakSpot[] };
      expect(json.weakSpots).toHaveLength(1);
      expect(json.weakSpots[0]).toMatchObject({ kind: 'lesson-not-working', key: LESSON_ID, issues: [9] });
      expect(json.weakSpots[0]!.records).toHaveLength(1);
    });

    it('says in one fixed line that the lessons were not scanned when they cannot be read, and still lists the rest', async () => {
      await prepared();
      await serve(7);
      work.git('update-ref', '-d', 'refs/remotes/origin/main');
      const line = 'lessons were not scanned: they cannot be read from the default branch here (run "git fetch origin")';
      const [text] = await sdlc(['improve', 'scan']);
      expect(text!.split('\n').at(-1)).toBe(line);
      expect(headings(text!)).toHaveLength(4);
      expect(JSON.parse((await sdlc(['improve', 'scan', '--json']))[0]!).notes).toEqual([line]);
      // Not a repository at all, and a configuration that cannot be read: the same line.
      expect((await sdlc(['improve', 'scan'], { cwd: scratch }))[0]!.split('\n').at(-1)).toBe(line);
      work.write('sdlc.config.yaml', 'version: 2\nmode: [\n');
      expect((await sdlc(['improve', 'scan']))[0]!.split('\n').at(-1)).toBe(line);
      expect(process.exitCode).toBeUndefined();
    });
  });
});

describe('formatScan', () => {
  const spot = (over: Partial<WeakSpot>): WeakSpot => ({ kind: 'fix-rounds', key: '7/s1', issues: [7], records: ['rev-aaaaaaaaaaaa'], text: 'step "s1" of #7: 3 reviews asked for changes', ...over });

  it('makes one line of a key or a text that has control and invisible characters in it', () => {
    const lines = formatScan([spot({ key: '7/a\nb\u001b[0m‮c', text: 'step "a\r\nb" of #7' })], 3, []).split('\n');
    expect(lines).toEqual(['weak spots in 3 records, most tasks first; the first one is a hypothesis to test', '1. fix-rounds 7/a b [0mc (hypothesis)', '   step "a b" of #7', '   records: rev-aaaaaaaaaaaa']);
  });
});

describe('registering the commands', () => {
  it('adds audit to the gate command that is there, and makes one when there is none', () => {
    const context: ExperienceContext = { repoRoot: () => undefined, now: () => '2026-12-15T10:00:00.000Z', out: () => undefined, cwd: scratch };
    const withGate = new Command();
    withGate.command('gate').command('plan');
    registerExperienceCommands(withGate, context);
    const gates = withGate.commands.filter(command => command.name() === 'gate');
    expect(gates).toHaveLength(1);
    expect(gates[0]!.commands.map(command => command.name()).sort()).toEqual(['audit', 'plan']);
    expect(withGate.commands.find(command => command.name() === 'improve')!.commands.map(command => command.name())).toEqual(['scan']);

    const without = new Command();
    registerImproveCommands(without, context);
    expect(without.commands.find(command => command.name() === 'gate')!.commands.map(command => command.name())).toEqual(['audit']);
  });
});
