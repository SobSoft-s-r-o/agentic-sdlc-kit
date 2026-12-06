import { describe, expect, it } from 'vitest';
import { GlobError, compileGlob } from '../../src/core/glob.js';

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

  it('lets ** and * match a newline in a name, as git allows one', () => {
    expect(compileGlob('docs/**')('docs/a\nb')).toBe(true);
    expect(compileGlob('**')('a\nb/c')).toBe(true);
    expect(compileGlob('src/**/x.ts')('src/a\nb/x.ts')).toBe(true);
    expect(compileGlob('docs/*')('docs/a\nb')).toBe(true);
    expect(compileGlob('docs/?')('docs/\n')).toBe(true);
  });

  it('counts one code point for ?, so an emoji is one character', () => {
    expect(compileGlob('src/?.ts')('src/\u{1F600}.ts')).toBe(true);
    expect(compileGlob('src/?.ts')('src/ab.ts')).toBe(false);
    expect(compileGlob('src/??.ts')('src/\u{1F600}.ts')).toBe(false);
    expect(compileGlob('src/*.ts')('src/\u{1F600}.ts')).toBe(true);
  });

  it('compiles every special character of a literal segment', () => {
    // The `u` flag refuses an escape of a character that is not a syntax character: all of these must be legal.
    expect(compileGlob('a.b+c^d$e(f)g|h-i_j~k@l#m%n&o=p,q;r:s<t>u')('a.b+c^d$e(f)g|h-i_j~k@l#m%n&o=p,q;r:s<t>u')).toBe(true);
    expect(compileGlob('\u{1F600}/*.ts')('\u{1F600}/a.ts')).toBe(true);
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

  it('suggests a pattern that is itself valid', () => {
    const suggestionFor = (pattern: string): string => {
      try {
        compileGlob(pattern);
      } catch (err) {
        return /write "([^"]*)"/.exec((err as Error).message)?.[1] ?? '';
      }
      throw new Error(`expected ${pattern} to be refused`);
    };

    expect(suggestionFor('src/**/')).toBe('src/**');
    expect(suggestionFor('**/')).toBe('**');
    expect(suggestionFor('docs//')).toBe('docs/**');
    expect(suggestionFor('a//b/')).toBe('a/b/**');
    expect(suggestionFor('a///b')).toBe('a/b');
    expect(suggestionFor('src//**/')).toBe('src/**');
    for (const pattern of ['src/**/', '**/', 'docs//', 'a//b/', 'a///b', 'src//**/', 'docs/', 'a//b']) {
      expect(() => compileGlob(suggestionFor(pattern)), pattern).not.toThrow();
    }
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
