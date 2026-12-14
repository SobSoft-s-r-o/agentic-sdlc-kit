import { describe, expect, it } from 'vitest';
import { parsePrBody } from '../../src/core/prBody.js';

describe('parsePrBody', () => {
  it('parses issue, scope and targets from the conventions', () => {
    expect(parsePrBody('Related to #12\nScope: partial\nTargets: web, api')).toEqual({
      issues: [12],
      scope: 'partial',
      scopeRecognized: true,
      targets: ['web', 'api'],
    });
  });

  it('defaults scope to final and targets to none when the lines are absent', () => {
    expect(parsePrBody('Related to #12')).toEqual({
      issues: [12],
      scope: 'final',
      scopeRecognized: true,
      targets: [],
    });
  });

  it('accepts an explicit final scope', () => {
    expect(parsePrBody('Related to #12\nScope: final').scope).toBe('final');
  });

  it('never treats closing keywords as task links', () => {
    for (const keyword of ['Fixes', 'Closes', 'Resolves', 'fixed', 'closed', 'resolved']) {
      expect(parsePrBody(`${keyword} #5`).issues, keyword).toEqual([]);
    }
  });

  it('keeps Related to links when closing keywords are also present', () => {
    expect(parsePrBody('Fixes #5\nRelated to #6').issues).toEqual([6]);
  });

  it('lists several issues from one line', () => {
    expect(parsePrBody('Related to #1, #2').issues).toEqual([1, 2]);
    expect(parsePrBody('Related to #1,#2 , #3').issues).toEqual([1, 2, 3]);
  });

  it('collects issues across several lines and de-duplicates them', () => {
    expect(parsePrBody('Related to #3\nSome text\nRelated to #1, #3').issues).toEqual([3, 1]);
  });

  it('matches keys and keywords case-insensitively', () => {
    expect(parsePrBody('related TO #4\nSCOPE: Partial\ntargets: Web').scope).toBe('partial');
    expect(parsePrBody('related TO #4\nSCOPE: Partial\ntargets: Web')).toEqual({
      issues: [4],
      scope: 'partial',
      scopeRecognized: true,
      targets: ['web'],
    });
  });

  it('trims, lowercases and de-duplicates targets', () => {
    expect(parsePrBody('Targets:  Web ,API,, web , api ').targets).toEqual(['web', 'api']);
  });

  it('ignores an empty Targets line', () => {
    expect(parsePrBody('Targets:').targets).toEqual([]);
  });

  it('handles CRLF line endings', () => {
    expect(parsePrBody('Related to #12\r\nScope: partial\r\nTargets: web, api\r\n')).toEqual({
      issues: [12],
      scope: 'partial',
      scopeRecognized: true,
      targets: ['web', 'api'],
    });
  });

  it('only recognises the conventions at the start of a line', () => {
    const body = 'This is related to #8 somehow.\nPlease set Scope: partial in the template.\nTargets: web';
    expect(parsePrBody(body)).toEqual({ issues: [], scope: 'final', scopeRecognized: true, targets: ['web'] });
  });

  it('does not link issues in other repositories', () => {
    expect(parsePrBody('Related to other/repo#9').issues).toEqual([]);
  });

  it('falls back to final for an unrecognised scope value and says so', () => {
    expect(parsePrBody('Scope: banana')).toMatchObject({ scope: 'final', scopeRecognized: false });
    expect(parsePrBody('Scope: partail')).toMatchObject({ scope: 'final', scopeRecognized: false });
    expect(parsePrBody('Scope:')).toMatchObject({ scope: 'final', scopeRecognized: false });
  });

  it('does not treat a longer word as a scope value', () => {
    expect(parsePrBody('Scope: partially')).toMatchObject({ scope: 'final', scopeRecognized: false });
    expect(parsePrBody('Scope: finalize')).toMatchObject({ scope: 'final', scopeRecognized: false });
  });

  it('reports scope as recognised when the line is absent or valid', () => {
    expect(parsePrBody('Related to #1').scopeRecognized).toBe(true);
    expect(parsePrBody('Scope: final').scopeRecognized).toBe(true);
    expect(parsePrBody('Scope: partial').scopeRecognized).toBe(true);
  });

  it('accepts a scope value followed by punctuation or a remark', () => {
    expect(parsePrBody('Scope: partial.')).toMatchObject({ scope: 'partial', scopeRecognized: true });
    expect(parsePrBody('Scope: partial (docs only)')).toMatchObject({ scope: 'partial', scopeRecognized: true });
    expect(parsePrBody('SCOPE: Final, ready to ship')).toMatchObject({ scope: 'final', scopeRecognized: true });
  });

  it('accepts a bullet before the Scope key', () => {
    expect(parsePrBody('- Scope: partial')).toMatchObject({ scope: 'partial', scopeRecognized: true });
    expect(parsePrBody('* scope: partial')).toMatchObject({ scope: 'partial', scopeRecognized: true });
  });

  it('accepts a bullet before the Targets key', () => {
    expect(parsePrBody('- Targets: web, api').targets).toEqual(['web', 'api']);
    expect(parsePrBody('Related to #3\n* targets: web').targets).toEqual(['web']);
    expect(parsePrBody('- the targets: web').targets).toEqual([]);
  });

  it('does not read a value from the next line', () => {
    expect(parsePrBody('Scope:\npartial')).toMatchObject({ scope: 'final', scopeRecognized: false });
  });

  it('uses the first recognised Scope line when there are several', () => {
    expect(parsePrBody('Scope: partial\nScope: final').scope).toBe('partial');
    expect(parsePrBody('Scope: final\nScope: partial').scope).toBe('final');
  });

  it('skips an unrecognised Scope line in favour of a later recognised one', () => {
    expect(parsePrBody('Scope: banana\nScope: partial')).toMatchObject({ scope: 'partial', scopeRecognized: true });
  });

  it('links issues listed as bullets', () => {
    expect(parsePrBody('- Related to #3\n* related to #4, #5').issues).toEqual([3, 4, 5]);
  });

  it('still ignores a Related to mention inside a sentence or a bullet sentence', () => {
    expect(parsePrBody('- This is related to #8').issues).toEqual([]);
    expect(parsePrBody('See notes, related to #8').issues).toEqual([]);
  });

  it('returns empty results for an empty body', () => {
    expect(parsePrBody('')).toEqual({ issues: [], scope: 'final', scopeRecognized: true, targets: [] });
  });
});

describe('parsePrBody: control lines in fenced code blocks and HTML comments', () => {
  const FORGED = 'Related to #1\nScope: partial\nTargets: npm';
  const REAL = 'Related to #7\nScope: final\nTargets: web';
  const reads = (issues: number[], scope: 'partial' | 'final', targets: string[]) => ({
    issues,
    scope,
    scopeRecognized: true,
    targets,
  });

  const HOSTILE: Array<[string, string, ReturnType<typeof reads>]> = [
    ['a backtick fence', `Summary\n\n\`\`\`\n${FORGED}\n\`\`\`\n\n${REAL}`, reads([7], 'final', ['web'])],
    ['a backtick fence with an info string', `\`\`\`text\n${FORGED}\n\`\`\`\n${REAL}`, reads([7], 'final', ['web'])],
    ['a tilde fence', `~~~\n${FORGED}\n~~~\n${REAL}`, reads([7], 'final', ['web'])],
    ['a fence that is never closed', `${REAL}\n\n\`\`\`\n${FORGED}\n`, reads([7], 'final', ['web'])],
    ['a tilde fence that is never closed', `${REAL}\n~~~~\n${FORGED}`, reads([7], 'final', ['web'])],
    ['a fence nested in a longer one', `\`\`\`\`md\n\`\`\`\n${FORGED}\n\`\`\`\n\`\`\`\`\n${REAL}`, reads([7], 'final', ['web'])],
    ['a longer fence that a shorter one does not close', `\`\`\`\`\n${FORGED}\n\`\`\`\n${FORGED}\n\`\`\`\`\n${REAL}`, reads([7], 'final', ['web'])],
    ['a backtick fence that a tilde fence does not close', `\`\`\`\n${FORGED}\n~~~\n${FORGED}\n\`\`\`\n${REAL}`, reads([7], 'final', ['web'])],
    ['a fence whose info string holds a line separator', `\`\`\`a\u2028b\n${FORGED}\n\`\`\`\n${REAL}`, reads([7], 'final', ['web'])],
    ['a fence that opens on a list marker', `${REAL}\n- \`\`\`\n  ${FORGED.split('\n').join('\n  ')}\n  \`\`\`\n${FORGED}`, reads([7], 'final', ['web'])],
    ['an indented fence', `  \`\`\`\n  ${FORGED.split('\n').join('\n  ')}\n  \`\`\`\n${REAL}`, reads([7], 'final', ['web'])],
    ['a fence closed by a longer fence', `\`\`\`\n${FORGED}\n\`\`\`\`\`\n${REAL}`, reads([7], 'final', ['web'])],
    ['an HTML comment over several lines', `<!--\n${FORGED}\n-->\n${REAL}`, reads([7], 'final', ['web'])],
    ['an HTML comment on one line', `<!-- ${FORGED.split('\n').join(' ')} -->\n${REAL}`, reads([7], 'final', ['web'])],
    ['an HTML comment that is never closed', `${REAL}\n<!--\n${FORGED}\n`, reads([7], 'final', ['web'])],
    ['an HTML comment that starts after text', `${REAL}\nnote <!-- hidden\n${FORGED}\n--> done`, reads([7], 'final', ['web'])],
    [
      'text after an HTML comment on the same line',
      `<!-- x --> Related to #1\n<!-- x --> Scope: partial\n<!-- x -->Targets: npm\n<!-- a --><!-- b --> Scope: partial\n- <!-- x --> Targets: npm\n${REAL}`,
      reads([7], 'final', ['web']),
    ],
    [
      'text after the end of a multi-line HTML comment on the same line',
      `${REAL}\n<!--\nhidden\n--> Related to #1\n<!--\nhidden\n-->Scope: partial\n<!-- a\n--> <!-- b\n<!-- c\n--> Targets: npm\nnote <!--\nhidden\n--> Targets: npm`,
      reads([7], 'final', ['web']),
    ],
    ['an indented closer that does not close the fence', `\`\`\`\n    \`\`\`\n${FORGED}\n\`\`\`\n${REAL}`, reads([7], 'final', ['web'])],
    ['a tab-indented closer that does not close the fence', `\`\`\`\n\t\`\`\`\n${FORGED}\n\`\`\`\n${REAL}`, reads([7], 'final', ['web'])],
    ['an indented opener that the renderer takes for code (the parity flips)', `${REAL}\nIntro\n\n    \`\`\`\n\`\`\`\n${FORGED}\n\`\`\``, reads([7], 'final', ['web'])],
    ['an inline comment over a fence opener', `${REAL}\nnote <!--\n\`\`\`\n-->\n${FORGED}\n\`\`\``, reads([7], 'final', ['web'])],
    ['a list-item fence ended by a dedent', `${REAL}\n- \`\`\`\n  x\n \`\`\`\n${FORGED}`, reads([7], 'final', ['web'])],
    ['a fence on its own line under a list item, ended by a dedent', `${REAL}\n- item\n  \`\`\`\n  x\n \`\`\`\n${FORGED}\n\`\`\``, reads([7], 'final', ['web'])],
    ['a backtick fence whose info string holds a backtick', `${REAL}\n\`\`\` a\`b\n\`\`\`\n${FORGED}\n\`\`\``, reads([7], 'final', ['web'])],
    ['an indented fence whose lines are indented less than its opener', `${REAL}\n   \`\`\`\n${FORGED}\n   \`\`\``, reads([7], 'final', ['web'])],
    ['a fence under a link reference definition', `${REAL}\n[foo]:\n\`\`\`\nx\n\`\`\`\n${FORGED}\n\`\`\``, reads([7], 'final', ['web'])],
    ['a fence under a raw HTML line', `${REAL}\n<div>\n\`\`\`\nx\n\n\`\`\`\n${FORGED}\n\`\`\``, reads([7], 'final', ['web'])],
    ['a fence under an empty comment', `${REAL}\n<!-->\n\`\`\`\n-->\n${FORGED}\n\`\`\``, reads([7], 'final', ['web'])],
    ['a fence in a block quote', `${REAL}\n> \`\`\`\n> x\n${FORGED}`, reads([7], 'final', ['web'])],
    ['a second comment that is not closed on its line', `${REAL}\ntext <!-- a --> <!-- b\n${FORGED}\n-->`, reads([7], 'final', ['web'])],
    ['a fence marker inside an HTML comment', `<!--\n\`\`\`\n-->\n${REAL}`, reads([7], 'final', ['web'])],
    ['an HTML comment marker inside a fence', `\`\`\`\n<!--\n\`\`\`\n${REAL}\n\`\`\`\n-->\n${FORGED}\n\`\`\``, reads([7], 'final', ['web'])],
    ['CRLF line endings', `\`\`\`\r\n${FORGED.split('\n').join('\r\n')}\r\n\`\`\`\r\n${REAL.split('\n').join('\r\n')}`, reads([7], 'final', ['web'])],
  ];

  it.each(HOSTILE)('ignores the forged lines in %s and reads the real ones outside', (_name, body, expected) => {
    expect(parsePrBody(body)).toEqual(expected);
  });

  const PLAIN: Array<[string, string]> = [
    ['a fence indented two spaces under a list item, closed at the same indentation', `- item\n  \`\`\`\n  ${FORGED.split('\n').join('\n  ')}\n  \`\`\`\n${REAL}`],
    ['a fence after a blank line under raw HTML, as in a details block', `<details>\n<summary>Logs</summary>\n\n\`\`\`\n${FORGED}\n\`\`\`\n\n</details>\n\n${REAL}`],
    ['a comment opened and closed on one line', `<!-- ${FORGED.split('\n').join(' ')} -->\n${REAL}`],
    ['a comment on a line of text, closed on that line', `Intro <!-- ${FORGED.split('\n').join(' ')} -->\n${REAL}`],
    ['a comment at column 0 that closes some lines later', `<!--\n${FORGED}\nmore\n\n-->\n${REAL}`],
    ['a tilde fence closed by a longer tilde fence', `~~~\n${FORGED}\n~~~~\n${REAL}`],
    ['a fence indented three spaces, its lines indented as far', `   \`\`\`\n   ${FORGED.split('\n').join('\n   ')}\n   \`\`\`\n${REAL}`],
  ];

  it.each(PLAIN)('reads the real lines that follow %s, and not the forged ones in it', (_name, body) => {
    expect(parsePrBody(body)).toEqual(reads([7], 'final', ['web']));
  });

  it('does not let a forged line stand in for a missing real one', () => {
    for (const body of [`\`\`\`\n${FORGED}\n\`\`\``, `~~~\n${FORGED}`, `<!--\n${FORGED}\n-->`, `<!-- ${FORGED}`]) {
      expect(parsePrBody(body), body).toEqual({ issues: [], scope: 'final', scopeRecognized: true, targets: [] });
    }
  });

  it('keeps the first recognised Scope line outside, not the forged partial in the fence before it', () => {
    expect(parsePrBody('```\nScope: partial\n```\nScope: final').scope).toBe('final');
    expect(parsePrBody('<!-- Scope: partial -->\nScope: final').scope).toBe('final');
  });

  it('reads a control line that has a comment after its text, and only the text before the comment', () => {
    expect(parsePrBody('Related to #3 <!-- note -->\nScope: partial <!-- why -->')).toEqual(reads([3], 'partial', []));
    expect(parsePrBody('Related to #3 <!--\nnote\n-->\nScope: partial')).toEqual(reads([3], 'final', []));
    expect(parsePrBody('Targets: web,<!-- hidden --> api')).toMatchObject({ targets: ['web'] });
    expect(parsePrBody('Targets: web <!-- , npm -->')).toMatchObject({ targets: ['web'] });
  });

  it('does not join the text on both sides of a comment: it reads as it did before', () => {
    expect(parsePrBody('Scope: par<!-- x -->tial')).toMatchObject({ scope: 'final', scopeRecognized: false });
    expect(parsePrBody('Scope: <!--\n-->partial')).toMatchObject({ scope: 'final', scopeRecognized: false });
  });

  it('does not read text after a comment, or after the end of a multi-line one, as a control line', () => {
    expect(parsePrBody('<!-- a --> Scope: partial')).toEqual(reads([], 'final', []));
    expect(parsePrBody('<!--\nhidden\n--> Scope: partial')).toEqual(reads([], 'final', []));
    expect(parsePrBody('Look <!--\n--> Scope: partial')).toEqual(reads([], 'final', []));
    expect(parsePrBody('<!-- a --> Related to #1\n<!-- a --> Targets: npm')).toEqual(reads([], 'final', []));
  });

  it('reads a control line on the line after a comment ends', () => {
    expect(parsePrBody('<!--\nhidden\n-->\nScope: partial')).toEqual(reads([], 'partial', []));
    expect(parsePrBody('<!-- a -->\nRelated to #4')).toEqual(reads([4], 'final', []));
  });

  it('treats an empty comment as closed', () => {
    expect(parsePrBody('<!-->\nScope: partial').scope).toBe('partial');
    expect(parsePrBody('<!--->\nScope: partial').scope).toBe('partial');
  });

  it('does not take fewer than three fence characters, or a marker after text, for a fence', () => {
    for (const opener of ['``', '~~', '`` `x`', 'text ```', 'text ~~~']) {
      expect(parsePrBody(`${opener}\n${REAL}`), opener).toEqual(reads([7], 'final', ['web']));
    }
  });

  it('hides the rest of the body at a fence-looking line that GitHub may not read as a fence', () => {
    for (const opener of ['```inline``` text', '```a`b', '> ```', '- ```', '1. ```', '* ~~~', '    ```', '\t```', '    ~~~', '> - ```']) {
      expect(parsePrBody(`${REAL}\n${opener}\n${FORGED}`), opener).toEqual(reads([7], 'final', ['web']));
      expect(parsePrBody(`${opener}\n${REAL}`), opener).toEqual(reads([], 'final', []));
    }
  });

  it('hides the rest of the body at a comment that starts after text and is not closed on its line', () => {
    expect(parsePrBody('Related to #1 <!--\nScope: partial')).toEqual(reads([1], 'final', []));
    expect(parsePrBody('  <!-- note\nScope: partial\n-->\nTargets: npm')).toEqual(reads([], 'final', []));
  });

  it('opens a fence only after a blank line when a raw HTML line or a link reference sits above it', () => {
    expect(parsePrBody(`<div>\n\n\`\`\`\n${FORGED}\n\`\`\`\n${REAL}`)).toEqual(reads([7], 'final', ['web']));
    expect(parsePrBody(`   <p>x</p>\n\`\`\`\n${FORGED}\n\`\`\`\n${REAL}`)).toEqual(reads([], 'final', []));
    expect(parsePrBody(`[a]: /b\n\`\`\`\n${FORGED}\n\`\`\`\n${REAL}`)).toEqual(reads([], 'final', []));
    expect(parsePrBody(`    <p>x</p>\n\`\`\`\n${FORGED}\n\`\`\`\n${REAL}`)).toEqual(reads([7], 'final', ['web']));
  });

  it('reads the real lines at the top of a body above any code block', () => {
    expect(parsePrBody(`${REAL}\n\n\`\`\`\ncode\n\`\`\`\n\n- <details>\n\n    \`\`\`\nmore`)).toEqual(reads([7], 'final', ['web']));
  });

  it('does not take a closing fence with text after it for a close', () => {
    expect(parsePrBody(`\`\`\`\n\`\`\` more\n${FORGED}\n\`\`\`\n${REAL}`)).toEqual(reads([7], 'final', ['web']));
  });

  it('reads the plain forms as before', () => {
    expect(parsePrBody('Related to #12\nScope: partial\nTargets: web, api')).toEqual(reads([12], 'partial', ['web', 'api']));
    expect(parsePrBody('Intro text\n\n- Related to #3\n* Scope: partial\n- Targets: web\n\nMore text')).toEqual(
      reads([3], 'partial', ['web']),
    );
  });
});
