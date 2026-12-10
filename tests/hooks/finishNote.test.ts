import { mkdirSync, mkdtempSync, rmdirSync, symlinkSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { finishNote } from '../../src/hooks/finishNote.js';

const MAIN = '/work/shop';
const note = (dir: string, issue: number): string =>
  `sdlc: this session was started in .worktrees/${dir}, which "sdlc worktree finish ${issue}" removes. ` +
  'The session keeps working from the main checkout, but the app cannot reopen it later: ' +
  'start the next task in a new session in its worktree.';

describe('finishNote', () => {
  const project = `${MAIN}/.worktrees/42-x`;

  it('names the worktree the session started in when `sdlc worktree finish <n>` removes it', () => {
    expect(finishNote('sdlc worktree finish 42', project, MAIN)).toBe(note('42-x', 42));
  });

  it.each([
    'cd /work/shop && sdlc worktree finish 42 2>&1 | tail -6',
    'npx --no-install sdlc worktree finish 42',
    'npx -y agentic-sdlc-kit@0.5.1 worktree finish 42',
    'sdlc --config sdlc.config.yaml worktree finish 42',
    'git pull && sdlc worktree finish 42; echo done',
    'FOO=1 sdlc worktree finish 42',
  ])('finds the finish in %s', command => {
    expect(finishNote(command, project, MAIN)).toBe(note('42-x', 42));
  });

  it('applies to a session started below the worktree root', () => {
    expect(finishNote('sdlc worktree finish 42', `${project}/src/hooks`, MAIN)).toBe(note('42-x', 42));
  });

  it('matches the issue as a whole number: finish 4 does not remove 45-x, finish 42 does not remove 4-x', () => {
    expect(finishNote('sdlc worktree finish 4', `${MAIN}/.worktrees/45-x`, MAIN)).toBeUndefined();
    expect(finishNote('sdlc worktree finish 45', `${MAIN}/.worktrees/45-x`, MAIN)).toBe(note('45-x', 45));
    expect(finishNote('sdlc worktree finish 42', `${MAIN}/.worktrees/4-x`, MAIN)).toBeUndefined();
  });

  it('says nothing for another task than the one finished', () => {
    expect(finishNote('sdlc worktree finish 43', project, MAIN)).toBeUndefined();
  });

  it('says nothing when the session was started in the main checkout, or no project directory is known', () => {
    expect(finishNote('sdlc worktree finish 42', MAIN, MAIN)).toBeUndefined();
    expect(finishNote('sdlc worktree finish 42', `${MAIN}/src`, MAIN)).toBeUndefined();
    expect(finishNote('sdlc worktree finish 42', undefined, MAIN)).toBeUndefined();
    expect(finishNote('sdlc worktree finish 42', '', MAIN)).toBeUndefined();
  });

  it('says nothing for a directory of .worktrees that is no task worktree, or one of another repository', () => {
    expect(finishNote('sdlc worktree finish 42', `${MAIN}/.worktrees`, MAIN)).toBeUndefined();
    expect(finishNote('sdlc worktree finish 42', `${MAIN}/.worktrees/scratch`, MAIN)).toBeUndefined();
    expect(finishNote('sdlc worktree finish 42', '/work/other/.worktrees/42-x', MAIN)).toBeUndefined();
    expect(finishNote('sdlc worktree finish 42', `${MAIN}-copy/.worktrees/42-x`, MAIN)).toBeUndefined();
  });

  it('says nothing for a dry run, which removes nothing', () => {
    expect(finishNote('sdlc worktree finish 42 --dry-run', project, MAIN)).toBeUndefined();
    expect(finishNote('sdlc worktree finish --dry-run 42', project, MAIN)).toBeUndefined();
  });

  it.each([
    'sdlc worktree start 42',
    'sdlc worktree finish',
    'sdlc status 42',
    'echo sdlc worktree finish 42',
    'git worktree remove .worktrees/42-x',
    'ls .worktrees/42-x',
    '',
  ])('says nothing for %j', command => {
    expect(finishNote(command, project, MAIN)).toBeUndefined();
  });

  it('compares real paths: the project directory may be spelled through a symlink', () => {
    const base = mkdtempSync(join(tmpdir(), 'finish-note-'));
    const main = join(base, 'main');
    const link = join(base, 'link');
    const worktree = join(main, '.worktrees', '42-x');
    mkdirSync(worktree, { recursive: true });
    symlinkSync(main, link);
    try {
      expect(finishNote('sdlc worktree finish 42', join(link, '.worktrees', '42-x'), main)).toBe(note('42-x', 42));
      expect(finishNote('sdlc worktree finish 42', worktree, link)).toBe(note('42-x', 42));
    } finally {
      unlinkSync(link);
      rmdirSync(worktree);
      rmdirSync(join(main, '.worktrees'));
      rmdirSync(main);
      rmdirSync(base);
    }
  });

  it('still names a worktree that is already gone', () => {
    expect(finishNote('sdlc worktree finish 42', join(tmpdir(), 'finish-note-never-created', '.worktrees', '42-x'), join(tmpdir(), 'finish-note-never-created'))).toBe(
      note('42-x', 42),
    );
  });
});
