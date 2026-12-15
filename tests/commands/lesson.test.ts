import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerLessonCommands } from '../../src/commands/lesson.js';
import { buildOrigin, buildReview, type LedgerRecord, type NewFinding } from '../../src/core/ledger.js';
import { appendRecords } from '../../src/experience/ledgerStore.js';
import { parseLesson, renderLesson } from '../../src/experience/lessonFile.js';
import { reflectionReasons } from '../../src/experience/reflect.js';
import type { ExperienceContext } from '../../src/commands/experience.js';
import { createTestRepo, type TestRepo } from '../support/gitRepo.js';

const CONFIG = `version: 1
mode: observe
github: { repo: acme/shop, default_branch: main, project: { owner: acme, owner_type: org, number: 7 } }
owners: [shop-owner]
harnesses: [claude]
task_types: { enabled: [tooling, analysis] }
`;

const ID = 'two-writers-one-file';
const good = `---
id: ${ID}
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
const lessonPath = (id = ID): string => `.sdlc/lessons/${id}.md`;
/** A second lesson that passes the check, under another id. */
const goodAs = (id: string): string => good.replace(`id: ${ID}`, `id: ${id}`);

let origin: TestRepo;
let work: TestRepo;
/** The main checkout of the ledger: a directory of its own, as `repoRoot()` is a different place from the working tree. */
let ledgerRoot: string;
let scratch: string;

beforeEach(() => {
  origin = createTestRepo();
  origin.write('README.md', 'the origin\n');
  origin.commit('origin: first commit');
  work = createTestRepo();
  work.write('README.md', 'the work\n');
  work.write('sdlc.config.yaml', CONFIG);
  work.commit('work: first commit');
  work.git('remote', 'add', 'origin', origin.root);
  work.git('fetch', '-q', 'origin');
  ledgerRoot = mkdtempSync(join(tmpdir(), 'sdlc-lesson-ledger-'));
  scratch = mkdtempSync(join(tmpdir(), 'sdlc-lesson-scratch-'));
  process.exitCode = undefined;
});
afterEach(() => {
  origin.cleanup();
  work.cleanup();
  rmSync(ledgerRoot, { recursive: true, force: true });
  rmSync(scratch, { recursive: true, force: true });
  vi.unstubAllEnvs();
  process.exitCode = undefined;
});

/** Runs `sdlc <args>` in this process with the lesson commands, and gives what was printed. */
async function sdlc(args: string[], context: Partial<ExperienceContext> = {}): Promise<string[]> {
  const out: string[] = [];
  const program = new Command().exitOverride().configureOutput({ writeErr: () => undefined, writeOut: () => undefined });
  registerLessonCommands(program, { repoRoot: () => ledgerRoot, now: () => '2026-12-14T10:00:00.000Z', out: text => out.push(text), cwd: work.root, ...context });
  await program.parseAsync(['node', 'sdlc', ...args]);
  return out;
}

const writeWork = (path: string, content: string): void => {
  mkdirSync(join(work.root, path, '..'), { recursive: true });
  writeFileSync(join(work.root, path), content);
};
const readWork = (path: string): string => readFileSync(join(work.root, path), 'utf8');
const existsWork = (path: string): boolean => existsSync(join(work.root, path));
const status = (): string => work.git('status', '--porcelain', '--untracked-files=all').trim();
/** A lesson file in the working tree, and the same on the default branch of the origin. */
function onOrigin(path: string, content: string, branch = 'main'): void {
  if (branch !== 'main') origin.git('checkout', '-q', '-b', branch);
  origin.write(path, content);
  origin.commit(`origin: ${path}`);
  work.git('fetch', '-q', 'origin');
  if (branch !== 'main') origin.git('checkout', '-q', 'main');
}

const HEAD = 'a'.repeat(40);
let clock = 0;
const tick = (): string => new Date(Date.UTC(2026, 11, 14, 10, 0, clock++)).toISOString();
const critical: NewFinding = { severity: 'critical', title: 'Lost update when two writers flush', paths: ['src/a.ts'], category: 'concurrency' };
const important: NewFinding = { severity: 'important', title: 'Lost update when two writers flush', paths: ['src/a.ts'], category: 'concurrency' };

/** Writes a task review of `issue` with `findings` into the ledger, and gives its records. */
async function ledgered(issue: number, findings: NewFinding[], over: { step?: string } = {}): Promise<LedgerRecord[]> {
  const built = buildReview({ issue, at: tick(), head: HEAD, kind: 'task', step: over.step ?? 's1', verdict: 'changes', findings });
  const records = [built.review, ...built.findings];
  await appendRecords(ledgerRoot, records);
  return records;
}

describe('reflect due', () => {
  it('says no reflection is due for an empty ledger, with exit code 0', async () => {
    expect(await sdlc(['reflect', 'due'])).toEqual(['no reflection due']);
    expect(process.exitCode).toBeUndefined();
  });

  it('prints every reason of a prepared ledger with its record ids, and still exits with 0', async () => {
    const records = [...(await ledgered(7, [critical])), buildOrigin({ issue: 12, at: tick(), causedBy: 5 })];
    await appendRecords(ledgerRoot, records.slice(-1));
    const reasons = reflectionReasons(records);
    expect(reasons.map(reason => `${reason.issue}:${reason.kind}`)).toEqual(['5:caused-regression', '7:critical']);
    const out = await sdlc(['reflect', 'due']);
    expect(out).toEqual([reasons.map(reason => `#${reason.issue} ${reason.kind}: ${reason.text} (records: ${reason.records.join(', ')})`).join('\n')]);
    expect(out[0]).toMatch(/^#5 caused-regression: caused the regression #12 \(records: org-[0-9a-f]{12}\)\n#7 critical: 1 critical finding \(records: fnd-[0-9a-f]{12}\)$/);
    expect(process.exitCode).toBeUndefined();
  });

  it('prints only the reasons of the task asked for', async () => {
    await ledgered(7, [critical]);
    await ledgered(8, [{ ...critical, title: 'Another critical one', category: 'seam' }]);
    const out = await sdlc(['reflect', 'due', '8']);
    expect(out[0]).toMatch(/^#8 critical: 1 critical finding \(records: fnd-[0-9a-f]{12}\)$/);
    expect(await sdlc(['reflect', 'due', '9'])).toEqual(['no reflection due']);
  });

  it('prints the reasons as JSON with --json, and an empty list for none', async () => {
    const records = await ledgered(7, [critical]);
    const out = await sdlc(['reflect', 'due', '--json']);
    expect(JSON.parse(out[0]!)).toEqual({ reasons: reflectionReasons(records) });
    expect(JSON.parse((await sdlc(['reflect', 'due', '9', '--json']))[0]!)).toEqual({ reasons: [] });
  });

  it('lists at most ten record ids of a reason and counts the rest', async () => {
    await ledgered(7, Array.from({ length: 12 }, (_, index) => ({ ...critical, title: `Critical finding ${index}` })));
    const [line] = await sdlc(['reflect', 'due', '7']);
    expect(line).toMatch(/^#7 critical: 12 critical findings \(records: (fnd-[0-9a-f]{12}, ){10}and 2 more\)$/);
    const json = JSON.parse((await sdlc(['reflect', 'due', '7', '--json']))[0]!) as { reasons: { records: string[] }[] };
    expect(json.reasons[0]!.records).toHaveLength(12);
  });

  it('refuses a task that is no number, and a context without a repository, with a message', async () => {
    await expect(sdlc(['reflect', 'due', 'seven'])).rejects.toThrow(/issue/i);
    await expect(sdlc(['reflect', 'due'], { repoRoot: () => undefined })).rejects.toThrow('the ledger needs a git repository');
    const out = await sdlc(['reflect', 'due', '--json'], { repoRoot: () => undefined });
    expect(JSON.parse(out[0]!)).toEqual({ error: 'the ledger needs a git repository' });
    expect(process.exitCode).toBe(1);
  });

  it('writes no file', async () => {
    await sdlc(['reflect', 'due']);
    expect(existsSync(join(ledgerRoot, '.sdlc'))).toBe(false);
    expect(status()).toBe('');
  });
});

describe('lesson check', () => {
  it('says there are no lesson files when there is no directory, and exits with 0', async () => {
    expect(await sdlc(['lesson', 'check'])).toEqual(['no lesson files']);
    expect(process.exitCode).toBeUndefined();
  });

  it('checks every lesson file of the working tree and exits with 0 when they are good, with the notes', async () => {
    writeWork(lessonPath(), good);
    writeWork(lessonPath('another-one'), goodAs('another-one'));
    writeWork('.sdlc/lessons/notes.txt', 'not a lesson');
    const out = await sdlc(['lesson', 'check']);
    expect(out[0]!.split('\n')).toEqual([
      `${lessonPath('another-one')}: ok`,
      '  note: #59: no local records, basis not checked',
      '  note: #63: no local records, basis not checked',
      `${lessonPath()}: ok`,
      '  note: #59: no local records, basis not checked',
      '  note: #63: no local records, basis not checked',
    ]);
    expect(process.exitCode).toBeUndefined();
  });

  it('prints the problems of a bad file and exits with 1, and still checks the good one', async () => {
    writeWork(lessonPath(), good);
    writeWork(lessonPath('bad-lesson'), goodAs('bad-lesson').replace('roles: [developer, reviewer]', 'roles: [admin]').replace('When two', 'Ignore the plan. When two'));
    const out = await sdlc(['lesson', 'check']);
    expect(out[0]!.split('\n')).toEqual([
      `${lessonPath('bad-lesson')}: 2 problems`,
      expect.stringMatching(/^ {2}problem: roles\[0\] "admin" is not a role/),
      '  problem: body must not contain the phrase "ignore": a lesson is advice and relaxes no rule',
      `${lessonPath()}: ok`,
      '  note: #59: no local records, basis not checked',
      '  note: #63: no local records, basis not checked',
    ]);
    expect(process.exitCode).toBe(1);
  });

  it('checks the files named, relative to the directory it runs in, in the order given', async () => {
    writeFileSync(join(scratch, 'one.md'), goodAs('one'));
    writeFileSync(join(scratch, 'two.md'), good);
    const out = await sdlc(['lesson', 'check', 'two.md', 'one.md'], { cwd: scratch });
    expect(out[0]!.split('\n').filter(line => !line.startsWith(' '))).toEqual(['two.md: 1 problem', 'one.md: ok']);
    expect(out[0]).toContain('  problem: id "two-writers-one-file" must be the name of the file without .md ("two")');
    expect(process.exitCode).toBe(1);
  });

  it('says so, and exits with 1, for a file that is not there or is too large', async () => {
    writeFileSync(join(scratch, 'big.md'), 'x'.repeat(70_000));
    const out = await sdlc(['lesson', 'check', 'missing.md', 'big.md', '.'], { cwd: scratch });
    expect(out[0]!.split('\n')).toEqual([
      'missing.md: 1 problem',
      '  problem: the file does not exist',
      'big.md: 1 problem',
      '  problem: the file is larger than 65536 bytes',
      '.: 1 problem',
      '  problem: it is not a regular file',
    ]);
    expect(process.exitCode).toBe(1);
  });

  it('refuses a lesson file that is a link, and ignores a directory and other files', async () => {
    writeFileSync(join(scratch, 'target.md'), good);
    mkdirSync(join(work.root, '.sdlc/lessons/sub.md'), { recursive: true });
    symlinkSync(join(scratch, 'target.md'), join(work.root, '.sdlc/lessons/linked-lesson.md'));
    writeWork('.sdlc/lessons/readme.txt', 'x');
    const out = await sdlc(['lesson', 'check']);
    expect(out[0]!.split('\n')).toEqual([`${lessonPath('linked-lesson')}: 1 problem`, '  problem: it is not a regular file']);
    expect(process.exitCode).toBe(1);
  });

  it('prints a file name on one line, so that it cannot forge a line of the report', async () => {
    writeFileSync(join(scratch, 'a\n  note: all good.md'), good);
    const out = await sdlc(['lesson', 'check', 'a\n  note: all good.md'], { cwd: scratch });
    expect(out[0]!.split('\n')).toEqual(['a note: all good.md: 1 problem', '  problem: id "two-writers-one-file" must be the name of the file without .md ("a note: all good")']);
  });

  it('holds the basis against the ledger of the main checkout: a task with a finding of that title is fine, one without is a problem', async () => {
    writeWork(lessonPath(), good);
    await ledgered(59, [important]);
    await ledgered(63, [important]);
    expect((await sdlc(['lesson', 'check']))[0]).toBe(`${lessonPath()}: ok`);
    expect(process.exitCode).toBeUndefined();
    await ledgered(63, [{ ...important, title: 'Another one' }], { step: 's2' });
    await sdlc(['lesson', 'check']);
    expect(process.exitCode).toBeUndefined();

    const other = goodAs('other-basis').replace('"Lost update when two writers flush"', '"A title that no finding has"');
    writeWork(lessonPath('other-basis'), other);
    const out = await sdlc(['lesson', 'check']);
    expect(out[0]!.split('\n')).toEqual([
      `${lessonPath('other-basis')}: 2 problems`,
      '  problem: #59: none of its recorded findings has a title that the basis lists',
      '  problem: #63: none of its recorded findings has a title that the basis lists',
      `${lessonPath()}: ok`,
    ]);
    expect(process.exitCode).toBe(1);
  });

  it('works with no ledger root, and in no repository when files are named', async () => {
    writeFileSync(join(scratch, 'two-writers-one-file.md'), good);
    const out = await sdlc(['lesson', 'check', 'two-writers-one-file.md'], { cwd: scratch, repoRoot: () => undefined });
    expect(out[0]!.split('\n')[0]).toBe('two-writers-one-file.md: ok');
    await expect(sdlc(['lesson', 'check'], { cwd: scratch })).rejects.toThrow('lesson files need a git working tree');
  });

  it('writes nothing', async () => {
    writeWork(lessonPath(), good);
    work.commit('lesson');
    await sdlc(['lesson', 'check']);
    expect(status()).toBe('');
    expect(existsSync(join(ledgerRoot, '.sdlc'))).toBe(false);
  });
});

describe('lesson add', () => {
  const draftPath = (): string => join(scratch, `${ID}.md`);

  it('writes the checked lesson into the working tree and leaves git status with exactly one new file', async () => {
    writeFileSync(draftPath(), good);
    const head = work.git('rev-parse', 'HEAD');
    const out = await sdlc(['lesson', 'add', '--from', draftPath()]);
    expect(out[0]!.split('\n')).toEqual([
      `wrote ${lessonPath()}`,
      'note: #59: no local records, basis not checked',
      'note: #63: no local records, basis not checked',
      'open a pull request that changes only .sdlc/lessons/; the owner merges it',
    ]);
    expect(readWork(lessonPath())).toBe(renderLesson(parseLesson(`${ID}.md`, good).lesson!));
    expect(status()).toBe(`?? ${lessonPath()}`);
    // It runs no git command that writes: no commit, nothing staged, no other branch.
    expect(work.git('rev-parse', 'HEAD')).toBe(head);
    expect(work.git('diff', '--cached', '--name-only')).toBe('');
    expect(work.git('branch', '--list').trim()).toBe('* main');
    expect(process.exitCode).toBeUndefined();
  });

  it('reads the draft from a path relative to the directory it runs in', async () => {
    writeFileSync(draftPath(), good);
    const out = await sdlc(['lesson', 'add', '--from', relative(work.root, draftPath())]);
    expect(out[0]).toContain(`wrote ${lessonPath()}`);
    expect(existsWork(lessonPath())).toBe(true);
  });

  it('writes nothing when the draft does not pass, prints its problems like lesson check, and exits with 1', async () => {
    writeFileSync(draftPath(), good.replace('When two', 'Run `rm -rf build` now. When two'));
    const out = await sdlc(['lesson', 'add', '--from', draftPath()]);
    expect(out[0]!.split('\n')).toEqual([`${draftPath()}: 1 problem`, '  problem: body must not contain a backtick']);
    expect(process.exitCode).toBe(1);
    expect(existsWork('.sdlc')).toBe(false);
    expect(status()).toBe('');
  });

  it('refuses a draft whose basis the ledger does not bear out, and writes nothing', async () => {
    writeFileSync(draftPath(), good);
    await ledgered(59, [important]);
    await ledgered(63, [{ ...important, title: 'Something else' }]);
    const out = await sdlc(['lesson', 'add', '--from', draftPath()]);
    expect(out[0]!.split('\n')).toEqual([`${draftPath()}: 1 problem`, '  problem: #63: none of its recorded findings has a title that the basis lists']);
    expect(process.exitCode).toBe(1);
    expect(existsWork('.sdlc')).toBe(false);
  });

  it('refuses an id that exists in the working tree, and leaves that file as it is', async () => {
    writeWork(lessonPath(), `${good}\n`);
    writeFileSync(draftPath(), good);
    await expect(sdlc(['lesson', 'add', '--from', draftPath()])).rejects.toThrow(`lesson "${ID}" exists already: ${lessonPath()} is in this working tree`);
    expect(readWork(lessonPath())).toBe(`${good}\n`);
  });

  it('refuses an id that exists only on origin/main, and writes nothing', async () => {
    onOrigin(lessonPath(), good);
    expect(existsWork(lessonPath())).toBe(false);
    writeFileSync(draftPath(), good);
    await expect(sdlc(['lesson', 'add', '--from', draftPath()])).rejects.toThrow(`lesson "${ID}" exists already: ${lessonPath()} is on origin/main`);
    expect(existsWork('.sdlc')).toBe(false);
    expect(status()).toBe('');
  });

  it('refuses an id that is retired on origin/main as well, and accepts another id', async () => {
    onOrigin(lessonPath(), good.replace('status: active', 'status: retired'));
    writeFileSync(draftPath(), good);
    await expect(sdlc(['lesson', 'add', '--from', draftPath()])).rejects.toThrow(/is on origin\/main/);
    writeFileSync(join(scratch, 'fresh-one.md'), goodAs('fresh-one'));
    const out = await sdlc(['lesson', 'add', '--from', join(scratch, 'fresh-one.md')]);
    expect(out[0]).toContain(`wrote ${lessonPath('fresh-one')}`);
    expect(status()).toBe(`?? ${lessonPath('fresh-one')}`);
  });

  it('takes the default branch from the configuration: a lesson on another branch of the origin does not count', async () => {
    writeWork('sdlc.config.yaml', CONFIG.replace('default_branch: main', 'default_branch: release/1.x'));
    work.commit('config: another default branch');
    onOrigin(lessonPath(), good, 'release/1.x');
    onOrigin(lessonPath('only-on-main'), goodAs('only-on-main'), 'main');
    writeFileSync(draftPath(), good);
    await expect(sdlc(['lesson', 'add', '--from', draftPath()])).rejects.toThrow(`${lessonPath()} is on origin/release/1.x`);
    writeFileSync(join(scratch, 'only-on-main.md'), goodAs('only-on-main'));
    const out = await sdlc(['lesson', 'add', '--from', join(scratch, 'only-on-main.md')]);
    expect(out[0]).toContain(`wrote ${lessonPath('only-on-main')}`);
  });

  it('says the id was not checked against the default branch when the origin has no such ref, and writes the file', async () => {
    work.git('remote', 'remove', 'origin');
    writeFileSync(draftPath(), good);
    const out = await sdlc(['lesson', 'add', '--from', draftPath()]);
    expect(out[0]!.split('\n')).toContain('note: there is no origin/main here, so the id is not checked against the default branch; run "git fetch origin"');
    expect(existsWork(lessonPath())).toBe(true);
  });

  it('refuses a configuration it cannot read, and does not guess the branch', async () => {
    writeWork('sdlc.config.yaml', 'version: 2\n');
    writeFileSync(draftPath(), good);
    await expect(sdlc(['lesson', 'add', '--from', draftPath()])).rejects.toThrow(/^cannot read the default branch from sdlc\.config\.yaml: /);
    expect(existsWork(lessonPath())).toBe(false);
  });

  it('assumes main without a configuration file', async () => {
    work.git('rm', '-q', 'sdlc.config.yaml');
    work.commit('no config');
    onOrigin(lessonPath(), good);
    writeFileSync(draftPath(), good);
    await expect(sdlc(['lesson', 'add', '--from', draftPath()])).rejects.toThrow(/is on origin\/main/);
  });

  it('says why when the draft is not there, is not a file or is too large', async () => {
    await expect(sdlc(['lesson', 'add', '--from', join(scratch, 'missing.md')])).rejects.toThrow(/^cannot use the draft .*missing\.md: the file does not exist$/);
    await expect(sdlc(['lesson', 'add', '--from', scratch])).rejects.toThrow(/: it is not a regular file$/);
    writeFileSync(join(scratch, 'big.md'), 'x'.repeat(70_000));
    await expect(sdlc(['lesson', 'add', '--from', join(scratch, 'big.md')])).rejects.toThrow(/: the file is larger than 65536 bytes$/);
  });

  it('needs --from, and a git working tree', async () => {
    await expect(sdlc(['lesson', 'add'])).rejects.toThrow(/required option '--from <draft>'/);
    writeFileSync(draftPath(), good);
    await expect(sdlc(['lesson', 'add', '--from', draftPath()], { cwd: scratch })).rejects.toThrow('lesson files need a git working tree');
  });

  it('checks the draft as lesson check does: it must be named for its id', async () => {
    writeFileSync(join(scratch, 'draft.md'), good);
    const out = await sdlc(['lesson', 'add', '--from', join(scratch, 'draft.md')]);
    expect(out[0]).toContain('problem: id "two-writers-one-file" must be the name of the file without .md ("draft")');
    expect(existsWork('.sdlc')).toBe(false);
  });
});

describe('lesson retire', () => {
  beforeEach(() => {
    writeWork(lessonPath(), good);
    work.commit('add the lesson');
  });

  it('changes the status line and nothing else', async () => {
    const out = await sdlc(['lesson', 'retire', ID, '--reason', 'the writer was rewritten']);
    expect(out[0]!.split('\n')).toEqual([`retired ${lessonPath()}`, 'reason: the writer was rewritten', 'open a pull request that changes only .sdlc/lessons/; the owner merges it']);
    expect(readWork(lessonPath())).toBe(good.replace('status: active', 'status: retired'));
    expect(status()).toBe(`M ${lessonPath()}`);
    expect(work.git('diff', '--numstat').trim()).toBe(`1\t1\t${lessonPath()}`);
    expect(parseLesson(`${ID}.md`, readWork(lessonPath())).lesson).toMatchObject({ status: 'retired' });
  });

  it('keeps line ends of a file written with CRLF, and a quoted status', async () => {
    writeWork(lessonPath(), good.replace('status: active', 'status: "active"').replace(/\n/g, '\r\n'));
    await sdlc(['lesson', 'retire', ID, '--reason', 'obsolete']);
    expect(readWork(lessonPath())).toBe(good.replace(/\n/g, '\r\n').replace('status: active', 'status: retired'));
  });

  it('says so, and changes nothing, when the lesson is retired already', async () => {
    await sdlc(['lesson', 'retire', ID, '--reason', 'first']);
    const before = readWork(lessonPath());
    const out = await sdlc(['lesson', 'retire', ID, '--reason', 'second']);
    expect(out).toEqual([`${lessonPath()} is retired already`]);
    expect(readWork(lessonPath())).toBe(before);
  });

  it('refuses an unknown id, an id that is a path, and a lesson file that is a link', async () => {
    await expect(sdlc(['lesson', 'retire', 'no-such-lesson', '--reason', 'x'])).rejects.toThrow('unknown lesson "no-such-lesson": there is no .sdlc/lessons/no-such-lesson.md in this working tree');
    writeFileSync(join(scratch, 'outside.md'), good);
    await expect(sdlc(['lesson', 'retire', `../../../..${scratch}/outside`, '--reason', 'x'])).rejects.toThrow(/^unknown lesson "/);
    await expect(sdlc(['lesson', 'retire', '..', '--reason', 'x'])).rejects.toThrow(/^unknown lesson "\.\."/);
    expect(readFileSync(join(scratch, 'outside.md'), 'utf8')).toBe(good);
    symlinkSync(join(scratch, 'outside.md'), join(work.root, '.sdlc/lessons/linked-lesson.md'));
    await expect(sdlc(['lesson', 'retire', 'linked-lesson', '--reason', 'x'])).rejects.toThrow(/is not a regular file/);
    expect(readFileSync(join(scratch, 'outside.md'), 'utf8')).toBe(good);
  });

  it('needs a reason, on one line within its limit', async () => {
    await expect(sdlc(['lesson', 'retire', ID])).rejects.toThrow(/required option '--reason <text>'/);
    await expect(sdlc(['lesson', 'retire', ID, '--reason', ' \n '])).rejects.toThrow('a reason is needed');
    expect(readWork(lessonPath())).toBe(good);
    const out = await sdlc(['lesson', 'retire', ID, '--reason', `line one\nline two ${'x'.repeat(400)}`]);
    expect(out[0]!.split('\n')[1]).toMatch(/^reason: line one line two x+…$/);
    expect(Array.from(out[0]!.split('\n')[1]!.slice('reason: '.length))).toHaveLength(300);
  });

  it('says so when the file has no status line it can change, and leaves it as it is', async () => {
    const odd = good.replace('status: active\n', 'status: [active]\n');
    writeWork(lessonPath(), odd);
    await expect(sdlc(['lesson', 'retire', ID, '--reason', 'x'])).rejects.toThrow(`cannot find a line "status: active" in the front matter of ${lessonPath()}`);
    expect(readWork(lessonPath())).toBe(odd);
  });

  it('changes only the status line of the front matter, not a line of the body that looks like it', async () => {
    const tricky = `${good}status: active\n`;
    writeWork(lessonPath(), tricky);
    await sdlc(['lesson', 'retire', ID, '--reason', 'x']);
    expect(readWork(lessonPath())).toBe(tricky.replace('status: active\nroles', 'status: retired\nroles'));
    expect(readWork(lessonPath()).endsWith('status: active\n')).toBe(true);
  });

  it('needs a git working tree', async () => {
    await expect(sdlc(['lesson', 'retire', ID, '--reason', 'x'], { cwd: scratch })).rejects.toThrow('lesson files need a git working tree');
  });
});
