import { describe, expect, it } from 'vitest';
import { GlobError, compileGlob, matchesAny } from '../../src/core/glob.js';

describe('compileGlob', () => {
  it.each([
    ['src/**', 'src/a.ts', true],
    ['src/**', 'src/a/b.ts', true],
    ['src/**', 'srcx/a.ts', false],
    ['**/*.md', 'README.md', true],
    ['**/*.md', 'docs/guide/a.md', true],
    ['tsconfig*.json', 'tsconfig.test.json', true],
    ['tsconfig*.json', 'sub/tsconfig.json', false],
    ['src/?.ts', 'src/a.ts', true],
    ['src/?.ts', 'src/ab.ts', false],
    ['src/**/x.ts', 'src/x.ts', true],
    ['.github/**', '.github/workflows/ci.yml', true],
    ['src/A.ts', 'src/a.ts', false],
  ])('%s against %s is %s', (pattern, path, expected) => {
    expect(compileGlob(pattern)(path)).toBe(expected);
  });

  it.each([
    ['src/**', 'src', false],
    ['src/**', 'src/', false],
    ['**', 'a/b/c.ts', true],
    ['**', 'a.ts', true],
    ['src/*/x.ts', 'src/a/b/x.ts', false],
    ['src/**/x.ts', 'src/a/b/x.ts', true],
    ['src/**/x.ts', 'src/ax.ts', false],
    ['*.ts', 'a/b.ts', false],
    ['a.b', 'axb', false],
    ['a+b(c)^$|.ts', 'a+b(c)^$|.ts', true],
    ['*', '.hidden', true],
  ])('treats literals and segments exactly: %s against %s is %s', (pattern, path, expected) => {
    expect(compileGlob(pattern)(path)).toBe(expected);
  });

  it.each([
    '',
    '!src/**',
    '/src/**',
    'src/{a,b}.ts',
    'src/[ab].ts',
    'src\\a.ts',
    'a**b',
    'src/a**',
    'src/**b/x.ts',
    'docs/',
    'src/**/',
    'a//b',
  ])('rejects %j', pattern => {
    expect(() => compileGlob(pattern)).toThrow(GlobError);
  });

  it('names the reason in the error', () => {
    expect(() => compileGlob('')).toThrow('empty');
    expect(() => compileGlob('!src/**')).toThrow('negat');
    expect(() => compileGlob('/src/**')).toThrow('relative');
    expect(() => compileGlob('src/{a,b}.ts')).toThrow('{');
    expect(() => compileGlob('src\\a.ts')).toThrow('backslash');
    expect(() => compileGlob('a**b')).toThrow('**');
  });

  it('says what to write instead of a trailing slash or an empty segment', () => {
    expect(() => compileGlob('docs/')).toThrow('"docs/**"');
    expect(() => compileGlob('a//b')).toThrow('"a/b"');
  });

  it('is a GlobError with its own name', () => {
    try {
      compileGlob('');
      throw new Error('expected compileGlob to throw');
    } catch (err) {
      expect(err).toBeInstanceOf(GlobError);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).name).toBe('GlobError');
    }
  });
});

describe('matchesAny', () => {
  it('is true when any pattern matches', () => {
    expect(matchesAny(['docs/**', '**/*.md'], 'README.md')).toBe(true);
    expect(matchesAny(['docs/**', '**/*.md'], 'docs/a.txt')).toBe(true);
  });

  it('is false when none matches, and for no patterns', () => {
    expect(matchesAny(['docs/**', '**/*.md'], 'src/a.ts')).toBe(false);
    expect(matchesAny([], 'src/a.ts')).toBe(false);
  });

  it('throws a GlobError for a bad pattern', () => {
    expect(() => matchesAny(['src/{a,b}.ts'], 'src/a.ts')).toThrow(GlobError);
  });
});
