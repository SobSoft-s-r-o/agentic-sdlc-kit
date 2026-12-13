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
/** The note for a harness whose hook command does not walk up from a removed directory. */
const otherNote = (dir: string, issue: number): string =>
  `sdlc: this session was started in .worktrees/${dir}, which "sdlc worktree finish ${issue}" removes. ` +
  "After that, this harness's hooks stop working in this session: " +
  'start the next task in a new session in its worktree.';

describe('finishNote', () => {
  const project = `${MAIN}/.worktrees/42-x`;

  it('names the worktree the session started in when `sdlc worktree finish <n>` removes it', () => {
    expect(finishNote('sdlc worktree finish 42', project, MAIN, 'claude')).toBe(note('42-x', 42));
  });

  it.each([
    'cd /work/shop && sdlc worktree finish 42 2>&1 | tail -6',
    'npx --no-install sdlc worktree finish 42',
    'npx -y agentic-sdlc-kit@0.5.1 worktree finish 42',
    'sdlc --config sdlc.config.yaml worktree finish 42',
    'git pull && sdlc worktree finish 42; echo done',
    'FOO=1 sdlc worktree finish 42',
    'time sdlc worktree finish 42',
    'env FOO=1 sdlc worktree finish 42',
    'pnpm exec sdlc worktree finish 42',
    'node node_modules/.bin/sdlc worktree finish 42',
    'node dist/cli.js worktree finish 42',
    'if true; then sdlc worktree finish 42; fi',
  ])('finds the finish in %s', command => {
    expect(finishNote(command, project, MAIN, 'claude')).toBe(note('42-x', 42));
  });

  it.each([`'#42'`, '"#42"', '042', '" 42 "'])('reads the issue number the way the CLI does: finish %s is #42', arg => {
    expect(finishNote(`sdlc worktree finish ${arg}`, project, MAIN, 'claude')).toBe(note('42-x', 42));
  });

  it('leaves an unquoted #42 to the shell, which reads it as a comment: sdlc gets no issue', () => {
    expect(finishNote('sdlc worktree finish #42', project, MAIN, 'claude')).toBeUndefined();
  });

  it.each(['0', '-42', '4 2', '42x', '0x2a', '4.2', '99999999999999999999'])('does not read %j as #42', arg => {
    expect(finishNote(`sdlc worktree finish '${arg}'`, project, MAIN, 'claude')).toBeUndefined();
  });

  it('applies to a session started below the worktree root', () => {
    expect(finishNote('sdlc worktree finish 42', `${project}/src/hooks`, MAIN, 'claude')).toBe(note('42-x', 42));
  });

  it('matches the issue as a whole number: finish 4 does not remove 45-x, finish 42 does not remove 4-x', () => {
    expect(finishNote('sdlc worktree finish 4', `${MAIN}/.worktrees/45-x`, MAIN, 'claude')).toBeUndefined();
    expect(finishNote('sdlc worktree finish 45', `${MAIN}/.worktrees/45-x`, MAIN, 'claude')).toBe(note('45-x', 45));
    expect(finishNote('sdlc worktree finish 42', `${MAIN}/.worktrees/4-x`, MAIN, 'claude')).toBeUndefined();
  });

  it('says nothing for another task than the one finished', () => {
    expect(finishNote('sdlc worktree finish 43', project, MAIN, 'claude')).toBeUndefined();
  });

  it('says nothing when the session was started in the main checkout, or no project directory is known', () => {
    expect(finishNote('sdlc worktree finish 42', MAIN, MAIN, 'claude')).toBeUndefined();
    expect(finishNote('sdlc worktree finish 42', `${MAIN}/src`, MAIN, 'claude')).toBeUndefined();
    expect(finishNote('sdlc worktree finish 42', undefined, MAIN, 'claude')).toBeUndefined();
    expect(finishNote('sdlc worktree finish 42', '', MAIN, 'claude')).toBeUndefined();
  });

  it('says nothing for a directory of .worktrees that is no task worktree, or one of another repository', () => {
    expect(finishNote('sdlc worktree finish 42', `${MAIN}/.worktrees`, MAIN, 'claude')).toBeUndefined();
    expect(finishNote('sdlc worktree finish 42', `${MAIN}/.worktrees/scratch`, MAIN, 'claude')).toBeUndefined();
    expect(finishNote('sdlc worktree finish 42', '/work/other/.worktrees/42-x', MAIN, 'claude')).toBeUndefined();
    expect(finishNote('sdlc worktree finish 42', `${MAIN}-copy/.worktrees/42-x`, MAIN, 'claude')).toBeUndefined();
  });

  it('says nothing for a dry run, which removes nothing', () => {
    expect(finishNote('sdlc worktree finish 42 --dry-run', project, MAIN, 'claude')).toBeUndefined();
    expect(finishNote('sdlc worktree finish --dry-run 42', project, MAIN, 'claude')).toBeUndefined();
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
    expect(finishNote(command, project, MAIN, 'claude')).toBeUndefined();
  });

  it('compares real paths: the project directory may be spelled through a symlink', () => {
    const base = mkdtempSync(join(tmpdir(), 'finish-note-'));
    const main = join(base, 'main');
    const link = join(base, 'link');
    const worktree = join(main, '.worktrees', '42-x');
    mkdirSync(worktree, { recursive: true });
    symlinkSync(main, link);
    try {
      expect(finishNote('sdlc worktree finish 42', join(link, '.worktrees', '42-x'), main, 'claude')).toBe(note('42-x', 42));
      expect(finishNote('sdlc worktree finish 42', worktree, link, 'claude')).toBe(note('42-x', 42));
    } finally {
      unlinkSync(link);
      rmdirSync(worktree);
      rmdirSync(join(main, '.worktrees'));
      rmdirSync(main);
      rmdirSync(base);
    }
  });

  describe('never throws', () => {
    it.each([
      ['an unterminated quote', `sdlc worktree finish 42 'x`],
      ['an unterminated double quote and a substitution', 'sdlc worktree finish 42 "$(x'],
      ['a NUL byte in the command', 'sdlc worktree finish 4\u00002'],
      ['an unterminated heredoc', 'sdlc worktree finish 42 <<EOF\nbody'],
    ])('for %s', (_name, command) => {
      expect(() => finishNote(command, project, MAIN, 'claude')).not.toThrow();
    });

    it('answers undefined for a command it cannot read as a finish', () => {
      expect(finishNote('sdlc worktree finish 4\u00002', project, MAIN, 'claude')).toBeUndefined();
      expect(finishNote(`sdlc worktree finish 4'2`, project, MAIN, 'claude')).toBeUndefined();
    });

    it('answers undefined, and does not read the current directory, for a main root or a project directory that is no absolute path', () => {
      const here = process.cwd();
      for (const mainRoot of ['', '.', 'shop', `${here.slice(1)}/shop`]) {
        expect(finishNote('sdlc worktree finish 42', `${here}/shop/.worktrees/42-x`, mainRoot, 'claude')).toBeUndefined();
        expect(finishNote('sdlc worktree finish 42', `${here}/.worktrees/42-x`, mainRoot, 'claude')).toBeUndefined();
      }
      expect(finishNote('sdlc worktree finish 42', '.worktrees/42-x', MAIN, 'claude')).toBeUndefined();
      expect(finishNote('sdlc worktree finish 42', `.worktrees/42-x`, '', 'claude')).toBeUndefined();
    });

    it('answers undefined for a NUL byte in a path, which names no worktree of the main root', () => {
      expect(finishNote('sdlc worktree finish 42', project, `${MAIN}\u0000`, 'claude')).toBeUndefined();
      expect(finishNote('sdlc worktree finish 42', `${MAIN}\u0000/.worktrees/42-x`, MAIN, 'claude')).toBeUndefined();
      expect(() => finishNote('sdlc worktree finish 42', `${MAIN}/.worktrees/42-x\u0000y`, MAIN, 'claude')).not.toThrow();
    });
  });

  it('still names a worktree that is already gone', () => {
    const main = join(tmpdir(), 'finish-note-never-created');
    expect(finishNote('sdlc worktree finish 42', join(main, '.worktrees', '42-x'), main, 'claude')).toBe(note('42-x', 42));
  });

  describe('for a harness whose hooks do not walk up from a removed directory', () => {
    it.each(['codex', 'gemini'] as const)('tells a %s session that its hooks stop working', harness => {
      expect(finishNote('sdlc worktree finish 42', project, MAIN, harness)).toBe(otherNote('42-x', 42));
    });

    it.each(['codex', 'gemini'] as const)('says nothing for %s where the Claude note says nothing', harness => {
      expect(finishNote('sdlc worktree finish 43', project, MAIN, harness)).toBeUndefined();
      expect(finishNote('sdlc worktree finish 42 --dry-run', project, MAIN, harness)).toBeUndefined();
      expect(finishNote('sdlc worktree finish 42', MAIN, MAIN, harness)).toBeUndefined();
      expect(finishNote('sdlc worktree finish 42', undefined, MAIN, harness)).toBeUndefined();
    });

    it('does not promise a working session to a harness that loses its hooks', () => {
      expect(finishNote('sdlc worktree finish 42', project, MAIN, 'gemini')).not.toContain('keeps working');
    });
  });
});
