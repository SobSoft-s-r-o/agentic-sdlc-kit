import { describe, expect, it } from 'vitest';
import { nextVersion, readVersion, rebuildChangelog, writeVersion } from '../../src/core/release.js';

const PACKAGE_JSON = `{
  "name": "shop",
  "config": { "version": "9.9.9" },
  "version": "0.5.2",
  "scripts": {
    "test": "vitest run"
  }
}
`;

describe('readVersion', () => {
  it('reads the version of a package.json', () => {
    expect(readVersion('package.json', PACKAGE_JSON)).toBe('0.5.2');
  });

  it('treats a package.json in a directory as a package.json', () => {
    expect(readVersion('packages/app/package.json', '{"version":"1.2.3"}')).toBe('1.2.3');
  });

  it('reads any other file as the trimmed text', () => {
    expect(readVersion('VERSION', '  0.4.0\n')).toBe('0.4.0');
    expect(readVersion('VERSION', '0.4.0\r\n')).toBe('0.4.0');
  });

  it('refuses a package.json version that is not x.y.z, naming the file and the value', () => {
    expect(() => readVersion('package.json', '{"version":"1.2"}')).toThrow('package.json: version "1.2" is not x.y.z');
  });

  it('refuses a version file that is not x.y.z, naming the file and the value', () => {
    expect(() => readVersion('VERSION', 'v1.2.3\n')).toThrow('VERSION: version "v1.2.3" is not x.y.z');
    expect(() => readVersion('VERSION', '')).toThrow('VERSION: version "" is not x.y.z');
  });

  it('refuses a pre-release or build version: only x.y.z is a release version', () => {
    expect(() => readVersion('VERSION', '1.0.0-beta.1')).toThrow('is not x.y.z');
    expect(() => readVersion('VERSION', '1.0.0+build')).toThrow('is not x.y.z');
  });

  it('refuses a package.json with no version, or one that is not a string, or text that is not JSON', () => {
    expect(() => readVersion('package.json', '{"name":"x"}')).toThrow('package.json has no "version" string');
    expect(() => readVersion('package.json', '{"version":1}')).toThrow('package.json has no "version" string');
    expect(() => readVersion('package.json', '[]')).toThrow('package.json has no "version" string');
    expect(() => readVersion('package.json', '{')).toThrow(/package\.json is not valid JSON/);
  });
});

describe('writeVersion', () => {
  it('changes only the top-level "version" line of a formatted package.json', () => {
    const next = writeVersion('package.json', PACKAGE_JSON, '0.6.0');
    const before = PACKAGE_JSON.split('\n');
    const after = next.split('\n');
    expect(after).toHaveLength(before.length);
    const changed = before.flatMap((line, i) => (line === after[i] ? [] : [[line, after[i]]]));
    expect(changed).toEqual([['  "version": "0.5.2",', '  "version": "0.6.0",']]);
    expect(readVersion('package.json', next)).toBe('0.6.0');
  });

  it('leaves a "version" key that is nested, and one that comes before the top-level one, alone', () => {
    const next = writeVersion('package.json', PACKAGE_JSON, '1.0.0');
    expect(JSON.parse(next)).toEqual({ ...JSON.parse(PACKAGE_JSON), version: '1.0.0' });
  });

  it('is not fooled by a string value "version" that comes before the key', () => {
    const text = '{"kind":"version","version":"0.1.0"}';
    expect(writeVersion('package.json', text, '0.2.0')).toBe('{"kind":"version","version":"0.2.0"}');
  });

  it('keeps the line endings and the indentation of a package.json', () => {
    const crlf = PACKAGE_JSON.replace(/\n/g, '\r\n');
    expect(writeVersion('package.json', crlf, '0.6.0')).toBe(crlf.replace('"0.5.2"', '"0.6.0"'));
    const tabs = '{\n\t"version": "0.5.2"\n}';
    expect(writeVersion('package.json', tabs, '0.5.3')).toBe('{\n\t"version": "0.5.3"\n}');
  });

  it('writes any other file as the version, keeping its surrounding whitespace', () => {
    expect(writeVersion('VERSION', '0.4.0\n', '0.5.0')).toBe('0.5.0\n');
    expect(writeVersion('VERSION', '0.4.0', '0.5.0')).toBe('0.5.0');
    expect(writeVersion('VERSION', '0.4.0\r\n', '0.5.0')).toBe('0.5.0\r\n');
  });

  it('refuses a new version that is not x.y.z', () => {
    expect(() => writeVersion('package.json', PACKAGE_JSON, '1.0')).toThrow('package.json: version "1.0" is not x.y.z');
    expect(() => writeVersion('VERSION', '0.4.0\n', 'next')).toThrow('VERSION: version "next" is not x.y.z');
  });

  it('refuses a file whose current version cannot be read, so nothing is half-written', () => {
    expect(() => writeVersion('package.json', '{"name":"x"}', '1.0.0')).toThrow('package.json has no "version" string');
    expect(() => writeVersion('VERSION', 'oops\n', '1.0.0')).toThrow('VERSION: version "oops" is not x.y.z');
  });
});

describe('nextVersion', () => {
  it.each([
    ['a bugfix', '0.5.2', ['bugfix'], '0.5.3'],
    ['a feature', '0.5.2', ['feature'], '0.6.0'],
    ['a feature and a bugfix: the highest wins', '0.5.2', ['feature', 'bugfix'], '0.6.0'],
    ['a bugfix and a feature, in the other order', '0.5.2', ['bugfix', 'feature'], '0.6.0'],
    ['a minor bump resets the patch number', '0.5.7', ['feature'], '0.6.0'],
    ['tooling: any other type is a patch', '0.5.2', ['tooling'], '0.5.3'],
    ['a custom type is a patch', '0.5.2', ['planned-work'], '0.5.3'],
    ['several other types are still a patch', '0.5.2', ['analysis', 'spike', 'artifact'], '0.5.3'],
    ['numbers are compared as numbers: a patch past 9', '1.2.9', ['bugfix'], '1.2.10'],
    ['numbers are compared as numbers: a minor past 9', '1.9.9', ['feature'], '1.10.0'],
    ['a major version stays', '2.0.0', ['feature'], '2.1.0'],
  ])('%s: %s with %j gives %s', (_label, current, types, expected) => {
    expect(nextVersion(current, types).version).toBe(expected);
  });

  it('explains the bump in one short line', () => {
    const minor = nextVersion('0.5.2', ['bugfix', 'feature']).reason;
    const patch = nextVersion('0.5.2', ['bugfix', 'tooling', 'bugfix']).reason;
    expect(minor).toBe('minor: a feature is included');
    expect(patch).toBe('patch: no feature (bugfix, tooling)');
    expect(`${minor}${patch}`).not.toMatch(/[\r\n]/);
  });

  it('never bumps the major version by itself', () => {
    expect(nextVersion('0.9.9', ['feature']).version).toBe('0.10.0');
    expect(nextVersion('1.0.0', ['feature', 'bugfix']).version).toBe('1.1.0');
  });

  it('takes an override that is greater than the current version', () => {
    expect(nextVersion('0.5.2', ['bugfix'], '1.0.0')).toEqual({ version: '1.0.0', reason: 'set with --release-version' });
  });

  it('takes an override that is lower than the bump the types would give, as long as it is above the current version', () => {
    expect(nextVersion('0.5.2', ['feature'], '0.5.3').version).toBe('0.5.3');
  });

  it('compares an override to the current version by number, not by text', () => {
    expect(nextVersion('0.5.9', ['bugfix'], '0.5.10').version).toBe('0.5.10');
    expect(nextVersion('0.9.0', ['bugfix'], '0.10.0').version).toBe('0.10.0');
    expect(() => nextVersion('0.5.10', ['bugfix'], '0.5.9')).toThrow('must be greater than 0.5.10');
  });

  it('writes an override without leading zeros', () => {
    expect(nextVersion('0.5.2', ['bugfix'], '0.06.0').version).toBe('0.6.0');
  });

  it('refuses an override that is lower than the current version', () => {
    expect(() => nextVersion('0.5.2', ['bugfix'], '0.5.1')).toThrow('must be greater than 0.5.2');
  });

  it('refuses an override that equals the current version', () => {
    expect(() => nextVersion('0.5.2', ['bugfix'], '0.5.2')).toThrow('version 0.5.2 must be greater than 0.5.2');
  });

  it('refuses an override that is not x.y.z', () => {
    expect(() => nextVersion('0.5.2', ['bugfix'], '1.0')).toThrow('version "1.0" is not x.y.z');
    expect(() => nextVersion('0.5.2', ['bugfix'], 'v1.0.0')).toThrow('version "v1.0.0" is not x.y.z');
    expect(() => nextVersion('0.5.2', ['bugfix'], '')).toThrow('version "" is not x.y.z');
  });

  it('refuses a current version that is not x.y.z', () => {
    expect(() => nextVersion('0.5', ['bugfix'])).toThrow('current version "0.5" is not x.y.z');
  });

  it('refuses to bump a version when there is no task type to bump it for, but takes an override', () => {
    expect(() => nextVersion('0.5.2', [])).toThrow('no task type to base a version bump on');
    expect(nextVersion('0.5.2', [], '0.6.0').version).toBe('0.6.0');
  });
});

describe('rebuildChangelog', () => {
  const INPUT = {
    version: '0.6.0',
    date: '2026-12-10',
    members: [
      { issue: 12, title: 'Search overhaul', type: 'feature' },
      { issue: 13, title: 'Fix the crash on empty input', type: 'bugfix' },
      { issue: 14, title: 'Pin the CI actions', type: 'tooling' },
    ],
  };

  const FOOTER = [
    '[Unreleased]: https://example.test/compare/v0.5.2...HEAD',
    '[0.5.2]: https://example.test/compare/v0.5.1...v0.5.2',
  ];

  const changelog = (unreleased: string[], opts: { footer?: boolean } = {}): string =>
    [
      '# Changelog',
      '',
      'All notable changes are documented here.',
      '',
      '## [Unreleased]',
      ...unreleased,
      '## [0.5.2] - 2026-12-01',
      '',
      '### Fixed',
      '',
      '- An old fix (#9)',
      '',
      ...(opts.footer ? [...FOOTER, ''] : []),
    ].join('\n');

  const WRITTEN = ['', '### Added', '', '- Search overhaul (#12)', '', '### Fixed', '', '- Fixed the crash (#13)', ''];

  it('moves the content of Unreleased under the new version and leaves an empty Unreleased above it', () => {
    expect(rebuildChangelog(changelog(WRITTEN), INPUT)).toBe(
      [
        '# Changelog',
        '',
        'All notable changes are documented here.',
        '',
        '## [Unreleased]',
        '',
        '## [0.6.0] - 2026-12-10',
        '',
        '### Added',
        '',
        '- Search overhaul (#12)',
        '',
        '### Fixed',
        '',
        '- Fixed the crash (#13)',
        '',
        '## [0.5.2] - 2026-12-01',
        '',
        '### Fixed',
        '',
        '- An old fix (#9)',
        '',
      ].join('\n'),
    );
  });

  it('does not use the titles of the members when Unreleased has text', () => {
    const out = rebuildChangelog(changelog(WRITTEN), INPUT);
    expect(out).not.toContain('Pin the CI actions');
    expect(out).not.toContain('Fix the crash on empty input');
  });

  it('keeps every other line of the changelog, in its place', () => {
    const text = changelog(WRITTEN, { footer: true });
    const out = rebuildChangelog(text, INPUT).split('\n');
    const kept = text.split('\n').filter(line => line !== '## [Unreleased]');
    // Each line of the input except the heading that was rebuilt is still there, in the same order.
    let at = 0;
    for (const line of kept) {
      const found = out.indexOf(line, at);
      expect(found, `"${line}" is missing or out of order`).toBeGreaterThanOrEqual(at);
      if (line !== '') at = found + 1;
    }
    expect(out.slice(-3)).toEqual([...FOOTER, '']);
  });

  describe('an empty Unreleased', () => {
    const GENERATED = [
      '## [Unreleased]',
      '',
      '## [0.6.0] - 2026-12-10',
      '',
      '### Added',
      '',
      '- Search overhaul (#12)',
      '',
      '### Fixed',
      '',
      '- Fix the crash on empty input (#13)',
      '- Pin the CI actions (#14)',
      '',
      '## [0.5.2] - 2026-12-01',
    ];

    it.each([
      ['no line at all', ['']],
      ['a blank line', ['', '']],
      ['only spaces and tabs', ['  ', '\t', '']],
    ])('is filled from the titles of the members: %s', (_label, body) => {
      const out = rebuildChangelog(changelog(body), INPUT).split('\n');
      expect(out.slice(4, 4 + GENERATED.length)).toEqual(GENERATED);
    });

    it('counts Unreleased with only empty ### headings as empty, so it is filled from the titles', () => {
      const body = ['', '### Added', '', '### Fixed', ''];
      const out = rebuildChangelog(changelog(body), INPUT).split('\n');
      expect(out.slice(4, 4 + GENERATED.length)).toEqual(GENERATED);
    });

    it('keeps Unreleased with ### headings and one entry as written', () => {
      const body = ['', '### Added', '', '- Hand-written entry (#12)', '', '### Fixed', ''];
      const out = rebuildChangelog(changelog(body), INPUT);
      expect(out).toContain('## [0.6.0] - 2026-12-10\n\n### Added\n\n- Hand-written entry (#12)\n\n### Fixed\n\n## [0.5.2]');
      expect(out).not.toContain('Pin the CI actions');
    });

    it('gives the same text when a changelog with only empty ### headings in Unreleased is rebuilt twice', () => {
      const once = rebuildChangelog(changelog(['', '### Added', '', '### Fixed', '']), INPUT);
      expect(rebuildChangelog(once, INPUT)).toBe(once);
    });

    it('puts features under Added and every other type under Fixed, in the order given', () => {
      const out = rebuildChangelog(changelog(['']), {
        ...INPUT,
        members: [
          { issue: 20, title: 'Second fix', type: 'bugfix' },
          { issue: 21, title: 'A feature', type: 'feature' },
          { issue: 22, title: 'First other', type: 'custom-type' },
        ],
      });
      expect(out).toContain('### Added\n\n- A feature (#21)\n\n### Fixed\n\n- Second fix (#20)\n- First other (#22)\n');
    });

    it('writes no Added section when there is no feature, and no Fixed section when there is only features', () => {
      const fixes = rebuildChangelog(changelog(['']), { ...INPUT, members: [{ issue: 1, title: 'A fix', type: 'bugfix' }] });
      expect(fixes).toContain('## [0.6.0] - 2026-12-10\n\n### Fixed\n\n- A fix (#1)\n\n## [0.5.2]');
      expect(fixes.split('## [0.5.2]')[0]).not.toContain('### Added');
      const features = rebuildChangelog(changelog(['']), { ...INPUT, members: [{ issue: 2, title: 'A feature', type: 'feature' }] });
      expect(features).toContain('## [0.6.0] - 2026-12-10\n\n### Added\n\n- A feature (#2)\n\n## [0.5.2]');
      expect(features.split('## [0.5.2]')[0]).not.toContain('### Fixed');
    });

    it('keeps a title on one line', () => {
      const out = rebuildChangelog(changelog(['']), {
        ...INPUT,
        members: [{ issue: 3, title: ' Two\nlines\t here ', type: 'feature' }],
      });
      expect(out).toContain('- Two lines here (#3)\n');
    });

    it('writes the version heading and nothing under it when there is no member either', () => {
      const out = rebuildChangelog(changelog(['']), { ...INPUT, members: [] });
      expect(out).toContain('## [Unreleased]\n\n## [0.6.0] - 2026-12-10\n\n## [0.5.2] - 2026-12-01');
    });
  });

  describe('an existing section of the version', () => {
    const WITH_VERSION = [
      '# Changelog',
      '',
      '## [Unreleased]',
      '',
      '- Fresh entry (#15)',
      '',
      '## [0.6.0] - 2026-12-01',
      '',
      '- Stale entry (#1)',
      '',
      '## [0.5.2] - 2026-11-30',
      '',
      '- Older entry (#2)',
      '',
    ].join('\n');

    it('is replaced by the content of Unreleased, so the version has one section', () => {
      const out = rebuildChangelog(WITH_VERSION, INPUT);
      expect(out).toBe(
        [
          '# Changelog',
          '',
          '## [Unreleased]',
          '',
          '## [0.6.0] - 2026-12-10',
          '',
          '- Fresh entry (#15)',
          '',
          '## [0.5.2] - 2026-11-30',
          '',
          '- Older entry (#2)',
          '',
        ].join('\n'),
      );
      expect(out.match(/## \[0\.6\.0\]/g)).toHaveLength(1);
    });

    it('is kept when Unreleased is empty, with the date of the run, so a hand-written section is not lost', () => {
      const text = WITH_VERSION.replace('- Fresh entry (#15)\n', '');
      const out = rebuildChangelog(text, { ...INPUT, date: '2026-12-11' });
      expect(out).toContain('## [Unreleased]\n\n## [0.6.0] - 2026-12-11\n\n- Stale entry (#1)\n\n## [0.5.2] - 2026-11-30');
      expect(out).not.toContain('Search overhaul');
      expect(out.match(/## \[0\.6\.0\]/g)).toHaveLength(1);
    });

    it('is replaced where the heading says the version with other text after it', () => {
      const text = WITH_VERSION.replace('## [0.6.0] - 2026-12-01', '## [0.6.0] - YANKED');
      const out = rebuildChangelog(text, INPUT);
      expect(out.match(/## \[0\.6\.0\]/g)).toHaveLength(1);
      expect(out).not.toContain('YANKED');
    });

    it('is not mistaken for a longer version that starts the same way', () => {
      const text = WITH_VERSION.replace('## [0.6.0] - 2026-12-01', '## [0.6.01] - 2026-12-01').replace('## [0.5.2]', '## [0.60.0]');
      const out = rebuildChangelog(text, INPUT);
      expect(out).toContain('## [0.6.01] - 2026-12-01');
      expect(out).toContain('## [0.60.0] - 2026-11-30');
      expect(out).toContain('- Stale entry (#1)');
    });
  });

  describe('no Unreleased heading', () => {
    it('refuses, naming the file, and writes nothing', () => {
      const text = '# Changelog\n\n## [0.5.2] - 2026-12-01\n\n- An old fix (#9)\n';
      expect(() => rebuildChangelog(text, { ...INPUT, file: 'docs/CHANGES.md' })).toThrow(
        'docs/CHANGES.md has no "## [Unreleased]" section',
      );
    });

    it('names CHANGELOG.md when it is not told the file', () => {
      expect(() => rebuildChangelog('# Changelog\n', INPUT)).toThrow('CHANGELOG.md has no "## [Unreleased]" section');
      expect(() => rebuildChangelog('', INPUT)).toThrow('CHANGELOG.md has no "## [Unreleased]" section');
    });

    it.each([
      ['a heading of another level', '# [Unreleased]'],
      ['a heading of level three', '### [Unreleased]'],
      ['the word without brackets', '## Unreleased'],
      ['an indented code block', '    ## [Unreleased]'],
      ['a heading inside a code fence', '```md\n## [Unreleased]\n```'],
    ])('does not take %s for the heading', (_label, line) => {
      expect(() => rebuildChangelog(`# Changelog\n\n${line}\n\n- text\n`, INPUT)).toThrow('has no "## [Unreleased]" section');
    });

    it('takes the heading in any case and with trailing blanks', () => {
      const out = rebuildChangelog('# Changelog\n\n## [unreleased]  \n\n- Entry (#1)\n', INPUT);
      expect(out).toBe('# Changelog\n\n## [Unreleased]\n\n## [0.6.0] - 2026-12-10\n\n- Entry (#1)\n');
    });
  });

  describe('line endings', () => {
    it('keeps CRLF as CRLF, for text that moves and for text that is generated', () => {
      const written = changelog(WRITTEN, { footer: true });
      const crlf = written.replace(/\n/g, '\r\n');
      const out = rebuildChangelog(crlf, INPUT);
      expect(out).not.toMatch(/(?<!\r)\n/);
      expect(out).toBe(rebuildChangelog(written, INPUT).replace(/\n/g, '\r\n'));

      const empty = changelog(['']);
      const generated = rebuildChangelog(empty.replace(/\n/g, '\r\n'), INPUT);
      expect(generated).not.toMatch(/(?<!\r)\n/);
      expect(generated).toBe(rebuildChangelog(empty, INPUT).replace(/\n/g, '\r\n'));
    });

    it('keeps LF as LF', () => {
      expect(rebuildChangelog(changelog(WRITTEN), INPUT)).not.toContain('\r');
    });

    it('keeps a missing newline at the end, and adds one when Unreleased is the last section', () => {
      const noFinalNewline = changelog(WRITTEN).replace(/\n$/, '');
      expect(rebuildChangelog(noFinalNewline, INPUT).endsWith('- An old fix (#9)')).toBe(true);
      expect(rebuildChangelog('## [Unreleased]\n\n- Entry (#1)', INPUT)).toBe(
        '## [Unreleased]\n\n## [0.6.0] - 2026-12-10\n\n- Entry (#1)\n',
      );
    });
  });

  describe('text that must not be lost', () => {
    it('keeps the link references at the end of the file in place when Unreleased is the last section', () => {
      const text = ['# Changelog', '', '## [Unreleased]', '', '- Entry (#1)', '', ...FOOTER, ''].join('\n');
      expect(rebuildChangelog(text, INPUT)).toBe(
        ['# Changelog', '', '## [Unreleased]', '', '## [0.6.0] - 2026-12-10', '', '- Entry (#1)', '', ...FOOTER, ''].join('\n'),
      );
    });

    it('keeps the link references when the section that is replaced is the last one', () => {
      const text = ['## [Unreleased]', '', '- New (#2)', '', '## [0.6.0] - 2026-12-01', '', '- Old (#1)', '', ...FOOTER, ''].join('\n');
      const out = rebuildChangelog(text, INPUT);
      expect(out).toBe(['## [Unreleased]', '', '## [0.6.0] - 2026-12-10', '', '- New (#2)', '', ...FOOTER, ''].join('\n'));
    });

    it('does not end a section at a heading inside a code fence', () => {
      const text = [
        '## [Unreleased]',
        '',
        '- Entry (#1)',
        '',
        '```md',
        '## Not a heading',
        '```',
        '',
        '~~~',
        '```',
        '## Still not a heading',
        '~~~',
        '',
        '## [0.5.2] - 2026-12-01',
        '',
      ].join('\n');
      const out = rebuildChangelog(text, INPUT);
      expect(out.indexOf('## Not a heading')).toBeGreaterThan(out.indexOf('## [0.6.0]'));
      expect(out.indexOf('## Still not a heading')).toBeLessThan(out.indexOf('## [0.5.2]'));
      expect(out).toContain('```md\n## Not a heading\n```');
    });

    it('keeps the text above the heading, including text between the preamble and the heading', () => {
      const text = '# Changelog\n\nIntro text.\n\nMore intro.\n\n## [Unreleased]\n\n- Entry (#1)\n';
      expect(rebuildChangelog(text, INPUT)).toBe(
        '# Changelog\n\nIntro text.\n\nMore intro.\n\n## [Unreleased]\n\n## [0.6.0] - 2026-12-10\n\n- Entry (#1)\n',
      );
    });

    it('keeps the blank lines and the markup inside the entries as they are', () => {
      const body = ['', '### Added', '', '- First entry,', '  continued on a line with  trailing spaces', '', '  - nested (#4)', '', '| a | b |', ''];
      const out = rebuildChangelog(changelog(body), INPUT);
      expect(out).toContain(body.slice(1, -1).join('\n'));
    });
  });

  describe('running it twice', () => {
    it.each([
      ['an Unreleased with text', changelog(WRITTEN, { footer: true })],
      ['an empty Unreleased, which is generated', changelog([''], { footer: true })],
      ['a CRLF changelog', changelog(WRITTEN).replace(/\n/g, '\r\n')],
      ['a changelog with Unreleased as its only section', '## [Unreleased]\n\n- Entry (#1)\n'],
    ])('gives the same text for %s', (_label, text) => {
      const once = rebuildChangelog(text, INPUT);
      expect(rebuildChangelog(once, INPUT)).toBe(once);
      expect(rebuildChangelog(rebuildChangelog(once, INPUT), INPUT)).toBe(once);
    });
  });

  describe('input that is not a version or a date', () => {
    it('refuses a version that is not x.y.z', () => {
      expect(() => rebuildChangelog(changelog(WRITTEN), { ...INPUT, version: 'v0.6.0' })).toThrow('version "v0.6.0" is not x.y.z');
    });

    it('refuses a date that is not YYYY-MM-DD', () => {
      expect(() => rebuildChangelog(changelog(WRITTEN), { ...INPUT, date: '10.12.2026' })).toThrow('date "10.12.2026" is not YYYY-MM-DD');
    });
  });
});
