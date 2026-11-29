import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
/** The text of a file in the repository; empty when it does not exist (a test then says so). */
const read = (name: string): string => (existsSync(join(root, name)) ? readFileSync(join(root, name), 'utf8') : '');

const CHECKOUT = 'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1';
const SETUP_NODE = 'actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1';
const PRIVATE_REPORT = 'https://github.com/SobSoft-s-r-o/agentic-sdlc-kit/security/advisories/new';
/** The owner's bootstrap of the first publish, which `release.yml` and CONTRIBUTING.md must both spell out. */
const BOOTSTRAP_STEPS = [
  'npm ci',
  'npm publish --provenance=false',
  'npm trust github agentic-sdlc-kit --file release.yml --repo SobSoft-s-r-o/agentic-sdlc-kit --allow-publish',
  '11.15.0',
  'Require two-factor authentication and disallow tokens',
];

interface Step {
  name?: string;
  uses?: string;
  run?: string;
  if?: string;
  id?: string;
  with?: Record<string, unknown>;
  env?: Record<string, unknown>;
}
interface Job {
  'runs-on': string;
  needs?: string;
  permissions?: Record<string, string>;
  strategy?: { matrix: { os: string[]; node: number[]; include: Array<{ os: string; node: number }> } };
  steps: Step[];
}
interface Workflow {
  on: { push?: { branches?: string[]; tags?: string[] }; pull_request?: unknown };
  permissions?: Record<string, string>;
  jobs: Record<string, Job>;
}
/** A parsed workflow; an empty one when the file is missing, so each test fails on its own. */
const workflow = (name: string): Workflow => {
  const text = read(`.github/workflows/${name}`);
  return text === '' ? { on: {}, jobs: {} } : (parse(text) as Workflow);
};
const emptyJob: Job = { 'runs-on': '', steps: [] };
/** The `uses:` values of a workflow, as written (action and ref, without the trailing comment). */
const usesOf = (text: string): string[] => [...text.matchAll(/^\s*(?:-\s+)?uses:\s*(\S+)/gm)].map(match => match[1] ?? '');
/** The commands of a job's steps, in order. */
const commandsOf = (job: Job): string[] => job.steps.flatMap(step => (step.run === undefined ? [] : [step.run.trim()]));

describe('open-source files', () => {
  it.each(['CONTRIBUTING.md', 'CODE_OF_CONDUCT.md', 'SECURITY.md', 'CHANGELOG.md'])('has %s', name => {
    expect(existsSync(join(root, name)), name).toBe(true);
    expect(read(name).length, name).toBeGreaterThan(200);
  });

  it('carries the pull request template that init renders, listed in the install manifest', () => {
    const template = read('.github/pull_request_template.md');
    expect(template).toMatch(/^Related to #$/m);
    expect(template).toMatch(/^Scope: final$/m);
    expect(template).toContain('<!-- Owner commands (/approve, /accept, /ran, /cancel <reason>) go in a plain comment, not in a review. -->');
    const manifest = JSON.parse(read('.sdlc/manifest.json')) as { entries: Array<{ path: string; kind: string }> };
    expect(manifest.entries).toContainEqual(expect.objectContaining({ path: '.github/pull_request_template.md', kind: 'file' }));
  });

  it('SECURITY.md sends reports through GitHub private reporting and points at the threat model', () => {
    const security = read('SECURITY.md');
    expect(security).toContain(PRIVATE_REPORT);
    expect(security).toContain('docs/threat-model.md');
    expect(existsSync(join(root, 'docs/threat-model.md'))).toBe(true);
    expect(security).toMatch(/latest minor/i);
  });

  it('CODE_OF_CONDUCT.md is the Contributor Covenant 2.1 and enforces through private reporting', () => {
    const conduct = read('CODE_OF_CONDUCT.md');
    expect(conduct).toContain('# Contributor Covenant Code of Conduct');
    expect(conduct).toContain('https://www.contributor-covenant.org/version/2/1/code_of_conduct.html');
    for (const heading of ['## Our Pledge', '## Our Standards', '## Enforcement Responsibilities', '## Scope', '## Enforcement', '## Enforcement Guidelines', '## Attribution']) {
      expect(conduct, heading).toContain(`\n${heading}\n`);
    }
    for (const rung of ['### 1. Correction', '### 2. Warning', '### 3. Temporary Ban', '### 4. Permanent Ban']) expect(conduct, rung).toContain(rung);
    expect(conduct).toContain(PRIVATE_REPORT);
    expect(conduct).not.toContain('[INSERT CONTACT METHOD]');
  });

  const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[A-Za-z][\w-]*/;

  it('the address pattern catches addresses but not npm package specs', () => {
    expect('write to someone@example.com').toMatch(EMAIL);
    expect('a.b+c@mail.example.co.uk').toMatch(EMAIL);
    expect('npx -y agentic-sdlc-kit@0.3.0').not.toMatch(EMAIL);
    expect('agentic-sdlc-kit@1.0.0-rc.1').not.toMatch(EMAIL);
  });

  it('no Markdown file at the root has an email address', () => {
    const documents = readdirSync(root).filter(name => name.endsWith('.md'));
    expect(documents).toEqual(expect.arrayContaining(['README.md', 'INSTALL.md', 'CONTRIBUTING.md', 'CODE_OF_CONDUCT.md', 'SECURITY.md', 'CHANGELOG.md']));
    for (const name of documents) {
      expect(read(name), name).not.toMatch(/@[a-z0-9-]+\.[a-z]{2,}/i);
      // The last label must start with a letter: `agentic-sdlc-kit@0.3.0` is an npm package spec, not an address.
      expect(read(name), name).not.toMatch(EMAIL);
    }
  });

  it('CONTRIBUTING.md covers setup, goldens, the e2e gate, commit style and dependencies', () => {
    const contributing = read('CONTRIBUTING.md');
    for (const term of [
      'npm ci',
      'npm test',
      'npm run typecheck',
      'npm run build',
      'UPDATE_GOLDEN=1',
      'SDLC_E2E_REPO',
      'Commit style',
      'runtime dependencies',
      'CODE_OF_CONDUCT.md',
      'SECURITY.md',
    ]) {
      expect(contributing, term).toContain(term);
    }
  });

  it('CONTRIBUTING.md "Releases" gives the bootstrap publish and the later releases', () => {
    const contributing = read('CONTRIBUTING.md');
    const releases = contributing.slice(contributing.search(/^## Releases/m));
    expect(releases).not.toBe('');
    for (const term of BOOTSTRAP_STEPS) expect(releases, term).toContain(term);
    // `publishConfig.provenance: true` makes a local publish fail, which is why the first one turns it off.
    expect(releases).toContain('provenance');
    expect(releases).toContain('clean checkout');
    expect(releases).toMatch(/tag `v<version>`|`v\*` tag/);
    // The workflow also creates the GitHub release from the version's CHANGELOG section, which must exist before the tag.
    expect(releases).toContain('GitHub release');
    expect(releases).toMatch(/section of `CHANGELOG\.md`/);
    // A missing section fails the test job, so nothing reaches npm; Latest is left to GitHub, not forced.
    expect(releases).toContain('before anything reaches npm');
    expect(releases).not.toMatch(/becomes the Latest/);
    // The steps run in this order.
    const positions = BOOTSTRAP_STEPS.map(term => releases.indexOf(term));
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
  });

  it('CHANGELOG.md keeps the Keep a Changelog layout, newest first', () => {
    const changelog = read('CHANGELOG.md');
    expect(changelog).toContain('keepachangelog.com');
    const headings = changelog.split('\n').filter(line => line.startsWith('## '));
    // Newer releases are added between `[Unreleased]` and `[0.2.0]`.
    expect(headings[0]).toBe('## [Unreleased]');
    const at = (heading: string): number => headings.indexOf(heading);
    expect(at('## [0.2.0] - 2026-11-28'), '0.2.0 is listed').toBeGreaterThan(0);
    expect(at('## [0.1.0] - 2026-11-28'), '0.1.0 follows 0.2.0').toBeGreaterThan(at('## [0.2.0] - 2026-11-28'));
    expect(changelog).toContain('## [0.2.0]');
  });

  it('README links to the new files and lists the requirements', () => {
    const readme = read('README.md');
    for (const link of ['(CONTRIBUTING.md)', '(SECURITY.md)', '(CHANGELOG.md)', '(CODE_OF_CONDUCT.md)']) expect(readme, link).toContain(link);
    const requirements = readme.slice(readme.search(/^## Requirements/m));
    expect(requirements).toContain('Node.js 20 or newer');
    expect(requirements).toContain('git 2.31 or newer');
    expect(requirements).toMatch(/`gh`.*logged in/);
    expect(readme).toContain('npm install --save-dev agentic-sdlc-kit');
  });
});

describe('workflows', () => {
  it('pin actions by full SHA, the same two pins as the reconcile template, and nothing else', () => {
    const template = usesOf(read('templates/github/sdlc-reconcile.yml'));
    expect(template.sort()).toEqual([CHECKOUT, SETUP_NODE]);
    for (const name of ['ci.yml', 'release.yml']) {
      const uses = usesOf(read(`.github/workflows/${name}`));
      expect(uses.length, `${name} uses actions`).toBeGreaterThan(0);
      expect([...new Set(uses)].sort(), name).toEqual([CHECKOUT, SETUP_NODE]);
    }
  });

  it('install no dependency cache', () => {
    for (const name of ['ci.yml', 'release.yml']) {
      const setups = Object.values(workflow(name).jobs).flatMap(job => job.steps.filter(step => step.uses?.startsWith('actions/setup-node@')));
      expect(setups.length, `${name} sets up Node`).toBeGreaterThan(0);
      for (const setup of setups) expect(setup.with?.['package-manager-cache'], name).toBe(false);
    }
  });

  describe('ci.yml', () => {
    const ci = workflow('ci.yml');
    const job = ci.jobs.test ?? emptyJob;

    it('runs on pushes to main and on pull requests, read-only', () => {
      expect(ci.on.push?.branches).toEqual(['main']);
      expect(ci.on).toHaveProperty('pull_request');
      expect(ci.permissions).toEqual({ contents: 'read' });
    });

    it('covers Ubuntu on Node 20, 22 and 24, and macOS on Node 22', () => {
      expect(job.strategy?.matrix.os).toEqual(['ubuntu-latest']);
      expect(job.strategy?.matrix.node).toEqual([20, 22, 24]);
      expect(job.strategy?.matrix.include).toEqual([{ os: 'macos-latest', node: 22 }]);
      expect(job['runs-on']).toBe('${{ matrix.os }}');
    });

    it('installs, checks types, tests, builds and smoke-tests the tarball, in that order', () => {
      expect(commandsOf(job)).toEqual(['npm ci', 'npm run typecheck', 'npm test', 'npm run build', 'node scripts/pack-smoke.mjs']);
    });
  });

  describe('release.yml', () => {
    const text = read('.github/workflows/release.yml');
    const release = workflow('release.yml');
    const test = release.jobs.test ?? emptyJob;
    const publish = release.jobs.publish ?? emptyJob;
    const order = (job: Job): string[] => job.steps.map(step => step.run?.trim() ?? step.uses ?? '');

    it('publishes with trusted publishing: id-token, the npm registry, and no token secret', () => {
      expect(text).toContain('id-token: write');
      expect(text).toContain('registry-url: https://registry.npmjs.org');
      expect(text).not.toContain('NPM_TOKEN');
      expect(text).not.toMatch(/NODE_AUTH_TOKEN:\s*\$\{\{\s*secrets/);
      expect(text).not.toMatch(/secrets\./);
      expect(release.permissions).toEqual({ contents: 'read' });
      expect(publish.permissions).toEqual({ contents: 'read', 'id-token': 'write' });
      expect(publish['runs-on']).toBe('ubuntu-latest');
    });

    it('splits the work: the job that runs the repository code cannot ask for an OIDC token', () => {
      expect(Object.keys(release.jobs).sort()).toEqual(['github-release', 'publish', 'test']);
      expect(test.permissions).toEqual({ contents: 'read' });
      expect(test.steps.some(step => step.with?.['registry-url'] !== undefined)).toBe(false);
      expect(publish.needs).toBe('test');
      expect(test.needs).toBeUndefined();
      // id-token: write appears once, on the publish job.
      expect(text.match(/id-token: write/g)).toHaveLength(1);
    });

    const CHECK_NAME = 'Check CHANGELOG.md has a section for this version';
    const changelog = [
      '# Changelog',
      '',
      '## [Unreleased]',
      '',
      '- unreleased entry',
      '',
      '## [0.5.0-rc.1] - 2026-12-01',
      '',
      '- the rc entry',
      '',
      '## [0.4.0] - 2026-11-29',
      '',
      'Summary of 0.4.0.',
      '',
      '### Added',
      '',
      '- entry of 0.4.0',
      '',
      '## [0.3.1] - 2026-11-28',
      '',
      '- entry of 0.3.1',
      '',
      '## [1x0x0] - 2026-11-27',
      '',
      '- entry of a heading that only looks like 1.0.0',
      '',
      '## [0.3.0] - 2026-11-28',
      '',
      '## [0.2.0] - 2026-11-28',
      '',
      '- entry of 0.2.0',
      '',
    ].join('\n');
    const fakeGh = [
      '#!/bin/sh',
      'echo "$*" >> "$GH_LOG"',
      'case "$1 $2" in',
      '  "release view") exit "$GH_VIEW_STATUS" ;;',
      '  "release create")',
      '    while [ "$#" -gt 0 ]; do',
      '      if [ "$1" = "--notes-file" ]; then cp "$2" "$GH_NOTES_OUT"; fi',
      '      shift',
      '    done ;;',
      'esac',
      '',
    ].join('\n');
    /** What a run of a step's script left behind: the exit status, what it printed, the `gh` calls it made and the notes it gave `gh`. */
    interface Outcome {
      status: number | null;
      output: string;
      calls: string[];
      notes: string;
    }
    /** How CHANGELOG.md is in the checkout a script runs in: a regular file, a symlink to one, or absent. */
    type ChangelogKind = 'file' | 'symlink' | 'none';
    /**
     * Runs a step's script in a scratch directory with a `gh` that logs its calls. The shell is the one a runner gives a
     * `bash` step: no profile, no rc file, `-e` and `pipefail`.
     */
    const run = (script: string, tag: string, options: { existing?: boolean; changelog?: ChangelogKind } = {}): Outcome => {
      const dir = mkdtempSync(join(tmpdir(), 'release-job-'));
      try {
        mkdirSync(join(dir, 'bin'));
        mkdirSync(join(dir, 'tmp'));
        const kind = options.changelog ?? 'file';
        if (kind === 'file') writeFileSync(join(dir, 'CHANGELOG.md'), changelog);
        if (kind === 'symlink') {
          writeFileSync(join(dir, 'CHANGELOG.real.md'), changelog);
          symlinkSync('CHANGELOG.real.md', join(dir, 'CHANGELOG.md'));
        }
        writeFileSync(join(dir, 'bin', 'gh'), fakeGh);
        chmodSync(join(dir, 'bin', 'gh'), 0o755);
        const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script], {
          cwd: dir,
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${join(dir, 'bin')}:${process.env['PATH'] ?? ''}`,
            GITHUB_REF_NAME: tag,
            RUNNER_TEMP: join(dir, 'tmp'),
            GH_LOG: join(dir, 'gh.log'),
            GH_NOTES_OUT: join(dir, 'notes.out'),
            GH_VIEW_STATUS: options.existing === true ? '0' : '1',
          },
        });
        const log = existsSync(join(dir, 'gh.log')) ? readFileSync(join(dir, 'gh.log'), 'utf8') : '';
        const notes = existsSync(join(dir, 'notes.out')) ? readFileSync(join(dir, 'notes.out'), 'utf8') : '';
        return {
          status: result.status,
          output: `${result.stdout}${result.stderr}`,
          calls: log.split('\n').filter(line => line !== '').map(line => line.replaceAll(dir, '<dir>')),
          notes,
        };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    /** The script of the step in the `github-release` job that creates the release. */
    const releaseScript = (release.jobs['github-release'] ?? emptyJob).steps.find(entry => entry.run?.includes('gh release create'))?.run ?? '';

    describe('CHANGELOG check in the test job', () => {
      const check = test.steps.find(entry => entry.name === CHECK_NAME);
      const script = check?.run ?? '';

      it('runs after the tag check, before anything is installed or tested, so a missing section stops the release before npm', () => {
        const names = test.steps.map(entry => entry.name);
        const checkAt = names.indexOf(CHECK_NAME);
        const tagAt = order(test).findIndex(entry => entry.includes('does not match package.json'));
        expect(tagAt).toBeGreaterThan(-1);
        expect(checkAt).toBeGreaterThan(tagAt);
        expect(checkAt).toBeLessThan(order(test).indexOf('npm ci'));
        expect(checkAt).toBeLessThan(order(test).indexOf('npm test'));
      });

      it('cuts the same section the same way, and fails with an error annotation when it is missing or empty', () => {
        expect(script).toContain('${GITHUB_REF_NAME#v}');
        expect(script).toContain('index($0, "## [" v "]") == 1');
        expect(script).toContain('::error::');
        expect(script).toContain('exit 1');
        // It reads and prints nothing but the file, and asks GitHub nothing.
        expect(script).not.toContain('gh ');
      });

      it('is the first part of the release job\'s script, so the two cannot drift apart', () => {
        expect(script.length).toBeGreaterThan(0);
        expect(releaseScript.startsWith(script)).toBe(true);
      });

      it('passes for a version with a section', () => {
        expect(run(script, 'v0.4.0').status).toBe(0);
        expect(run(script, 'v0.5.0-rc.1').status).toBe(0);
      });

      it.each([
        ['has no section', 'v9.9.9', 'file'],
        ['has an empty section', 'v0.3.0', 'file'],
        ['only has a heading that looks like it', 'v1.0.0', 'file'],
        ['is a symlink', 'v0.4.0', 'symlink'],
        ['is missing', 'v0.4.0', 'none'],
      ] as const)('fails with an error annotation when CHANGELOG.md %s', (_what, tag, kind) => {
        const result = run(script, tag, { changelog: kind });
        expect(result.status).toBe(1);
        expect(result.output).toContain('::error::');
        expect(result.calls).toEqual([]);
      });
    });

    describe('github-release job', () => {
      const job = release.jobs['github-release'] ?? emptyJob;
      const step = job.steps.find(entry => entry.run?.includes('gh release create'));
      const script = releaseScript;

      it('needs publish, and is the only job with write access, without an OIDC token', () => {
        expect(job.needs).toBe('publish');
        expect(job.permissions).toEqual({ contents: 'write' });
        expect(job['runs-on']).toBe('ubuntu-latest');
        // contents: write appears once, on this job; id-token: write still appears once, on publish.
        expect(text.match(/contents: write/g)).toHaveLength(1);
        expect(text.match(/id-token: write/g)).toHaveLength(1);
        expect(Object.entries(release.jobs).filter(([, other]) => other.permissions?.contents === 'write').map(([name]) => name)).toEqual(['github-release']);
        expect(job.permissions).not.toHaveProperty('id-token');
      });

      it('runs no repository code: only a credential-free checkout and a shell step with gh', () => {
        expect(job.steps.some(entry => entry.uses?.startsWith('actions/setup-node@'))).toBe(false);
        expect(job.steps.filter(entry => entry.uses !== undefined).map(entry => entry.uses)).toEqual([CHECKOUT]);
        const checkout = job.steps.find(entry => entry.uses === CHECKOUT);
        expect(checkout?.with?.['persist-credentials']).toBe(false);
        const commands = commandsOf(job);
        expect(commands).toHaveLength(1);
        for (const command of commands) {
          expect(command).not.toMatch(/\b(?:npm|npx|node|yarn|pnpm)\b/);
          expect(command).not.toMatch(/(?:^|\s)(?:\.\/|bash\s|sh\s|source\s)/);
        }
      });

      it('gives gh the job token and the repository, and uses no secret', () => {
        expect(step?.env?.['GH_TOKEN']).toBe('${{ github.token }}');
        expect(step?.env?.['GH_REPO']).toBe('${{ github.repository }}');
        expect(text).not.toMatch(/secrets\./);
      });

      it('takes the version from the tag and cuts the exact CHANGELOG heading with awk', () => {
        expect(script).toContain('${GITHUB_REF_NAME#v}');
        // index() compares text, so the dots of 0.4.0 do not match other characters; the closing bracket keeps 0.4.0-rc.1 out.
        expect(script).toContain('index($0, "## [" v "]") == 1');
        expect(script).toContain('index($0, "## [") == 1');
      });

      it('refuses a CHANGELOG.md that is not a regular file before it reads it', () => {
        const guard = script.indexOf('-L CHANGELOG.md');
        expect(guard).toBeGreaterThan(-1);
        expect(script).toContain('-f CHANGELOG.md');
        expect(guard).toBeLessThan(script.indexOf('awk'));
      });

      it('fails on a missing or empty CHANGELOG section before it asks GitHub anything', () => {
        expect(script.indexOf('exit 1')).toBeGreaterThan(-1);
        expect(script.indexOf('exit 1')).toBeLessThan(script.indexOf('gh release view'));
      });

      it('skips a release that exists, and creates the rest against a tag that exists', () => {
        const view = script.indexOf('gh release view');
        const create = script.indexOf('gh release create');
        expect(view).toBeGreaterThan(-1);
        expect(view).toBeLessThan(create);
        expect(script).toContain('--verify-tag');
        expect(script.match(/gh release create/g)).toHaveLength(1);
        expect(script.match(/--verify-tag/g)).toHaveLength(1);
      });

      it('marks a version with a hyphen as a prerelease and leaves Latest to GitHub for any other', () => {
        expect(script).toMatch(/case "\$V" in\s+\*-\*\)[^;]*--prerelease[^;]*;;\s+esac/);
        expect(script.match(/--prerelease/g)).toHaveLength(1);
        // No explicit Latest: GitHub ranks a release by date and version, so a release of an older line does not take Latest.
        expect(text).not.toContain('--latest');
      });

      describe('run with a fake gh', () => {
        it('creates the release from that version\'s section only, and leaves Latest to GitHub', () => {
          const result = run(script, 'v0.4.0');
          expect(result.status).toBe(0);
          expect(result.calls).toEqual([
            'release view v0.4.0',
            'release create v0.4.0 --verify-tag --title v0.4.0 --notes-file <dir>/tmp/release-notes.md',
          ]);
          expect(result.notes).toContain('Summary of 0.4.0.');
          expect(result.notes).toContain('- entry of 0.4.0');
          for (const other of ['the rc entry', 'entry of 0.3.1', 'unreleased entry', '## [']) expect(result.notes, other).not.toContain(other);
        });

        it('marks a hyphenated version as a prerelease', () => {
          const result = run(script, 'v0.5.0-rc.1');
          expect(result.status).toBe(0);
          expect(result.calls).toEqual([
            'release view v0.5.0-rc.1',
            'release create v0.5.0-rc.1 --verify-tag --title v0.5.0-rc.1 --notes-file <dir>/tmp/release-notes.md --prerelease',
          ]);
          expect(result.notes).toContain('the rc entry');
          expect(result.notes).not.toContain('entry of 0.4.0');
        });

        it('leaves a release that exists alone', () => {
          const result = run(script, 'v0.4.0', { existing: true });
          expect(result.status).toBe(0);
          expect(result.calls).toEqual(['release view v0.4.0']);
        });

        it.each([
          ['has no section', 'v9.9.9', 'file'],
          ['has an empty section', 'v0.3.0', 'file'],
          // The dots of 1.0.0 are not patterns: the fixture only has a heading `1x0x0`.
          ['only has a heading that looks like it', 'v1.0.0', 'file'],
          ['is a symlink', 'v0.4.0', 'symlink'],
          ['is missing', 'v0.4.0', 'none'],
        ] as const)('fails with an error annotation, without calling gh, when CHANGELOG.md %s', (_what, tag, kind) => {
          const result = run(script, tag, { changelog: kind });
          expect(result.status).toBe(1);
          expect(result.output).toContain('::error::');
          expect(result.calls).toEqual([]);
        });
      });
    });

    it('runs on version tags only', () => {
      expect(release.on.push).toEqual({ tags: ['v*'] });
      expect(release.on).not.toHaveProperty('pull_request');
    });

    it('uses Node 24 and refuses an npm older than 11.5.1 before publishing', () => {
      const setup = publish.steps.find(step => step.uses?.startsWith('actions/setup-node@'));
      expect(setup?.with?.['node-version']).toBe(24);
      const check = publish.steps.find(step => step.run?.includes('npm --version'));
      expect(check?.run).toContain('11.5.1');
      expect(check?.run).toContain('exit 1');
    });

    it('tests, and checks the tag against package.json, in the test job', () => {
      expect(commandsOf(test)).toContain('npm ci');
      expect(commandsOf(test)).toContain('npm test');
      expect(text).toContain('${GITHUB_REF_NAME}');
      expect(text).toContain(`require('./package.json').version`);
      const tag = test.steps.find(step => step.run?.includes('GITHUB_REF_NAME'));
      expect(tag?.run).toContain('exit 1');
      expect(order(test).findIndex(entry => entry.includes('GITHUB_REF_NAME'))).toBeLessThan(order(test).indexOf('npm test'));
    });

    it('runs what CI runs before it publishes: tests, typecheck, build and the pack smoke, read-only', () => {
      const commands = commandsOf(test).filter(command => !command.includes('GITHUB_REF_NAME'));
      expect(commands).toEqual(['npm ci', 'npm test', 'npm run typecheck', 'npm run build', 'node scripts/pack-smoke.mjs']);
      expect(test.permissions).toEqual({ contents: 'read' });
    });

    it('explains the bootstrap publish in its header, before the first workflow key', () => {
      const header = text.slice(0, text.indexOf('\nname: release'));
      for (const term of BOOTSTRAP_STEPS) expect(header, term).toContain(term);
      expect(header).toContain('provenance');
      expect(header).toContain('clean checkout');
    });

    it('publishes a version with a hyphen under the next tag and any other under the default tag', () => {
      const step = publish.steps.find(entry => entry.name === 'Publish to npm');
      expect(step?.if).toBe("steps.published.outputs.skip != 'true'");
      const script = step?.run ?? '';
      // One decision, on the version in package.json: a hyphen means a prerelease.
      expect(script).toContain(`require('./package.json').version`);
      expect(script).toMatch(/case "\$V" in\s+\*-\*\)\s+npm publish --tag next\s*;;\s+\*\)\s+npm publish\s*;;\s+esac/);
      expect(script).not.toContain('--tag latest');
      expect(script.match(/npm publish/g)).toHaveLength(2);
    });

    it('installs without dependency scripts, builds, and publishes unless the version is already on npm', () => {
      const steps = order(publish);
      expect(steps).toContain('npm ci --ignore-scripts');
      expect(commandsOf(publish)).not.toContain('npm ci');
      expect(commandsOf(publish)).not.toContain('npm test');
      expect(steps.indexOf('npm ci --ignore-scripts')).toBeLessThan(steps.indexOf('npm run build'));
      const publishAt = publish.steps.findIndex(step => step.name === 'Publish to npm');
      expect(publishAt).toBeGreaterThan(-1);
      expect(steps.indexOf('npm run build')).toBeLessThan(publishAt);
      const probe = publish.steps.find(step => step.id === 'published');
      expect(probe?.run).toContain('npm view');
      expect(probe?.run).toContain('agentic-sdlc-kit@');
      expect(probe?.run).toContain('skip=true');
      expect(steps.findIndex(entry => entry.includes('npm view'))).toBeLessThan(publishAt);
      const published = publish.steps.filter(step => step.run?.includes('npm publish'));
      expect(published).toHaveLength(1);
      expect(published[0]?.name).toBe('Publish to npm');
      expect(published[0]?.if).toBe("steps.published.outputs.skip != 'true'");
    });

    it('treats only a 404 as not published; any other npm view failure fails the job', () => {
      const probe = publish.steps.find(step => step.id === 'published')?.run ?? '';
      expect(probe).toContain('E404');
      expect(probe).toContain('skip=false');
      // Three branches: success -> skip=true, E404 -> skip=false, anything else -> print the output and exit 1.
      expect(probe).toMatch(/if output="\$\(npm view [^)]*2>&1\)"; then[\s\S]*skip=true[\s\S]*elif[\s\S]*E404[\s\S]*skip=false[\s\S]*else[\s\S]*\$output[\s\S]*exit 1[\s\S]*fi/);
    });
  });
});

describe('scripts/pack-smoke.mjs', () => {
  const script = read('scripts/pack-smoke.mjs');

  it('exists and exercises the packed tarball through the installed binary', () => {
    expect(script.length).toBeGreaterThan(200);
    for (const term of ['npm', 'pack', '--json', '--no-audit', '--no-fund', '--no-install', 'config', 'validate', 'tests/fixtures/config/valid.yaml']) {
      expect(script, term).toContain(term);
    }
  });

  it('removes only its own temporary directory', () => {
    expect(script).toMatch(/rm\(\s*\w+,\s*\{\s*recursive:\s*true\s*\}\s*\)/);
    expect(script).not.toMatch(/rm\s+-rf/);
    expect(script).not.toMatch(/force:\s*true/);
  });
});
