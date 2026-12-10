import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { buildProgram } from '../../src/cli.js';

/**
 * The releases page of the guide (#44) and the workflow snippet it gives to projects that use the kit.
 *
 * The page must name every release subcommand and config key, be part of the guide's chain, and carry a snippet that
 * is a safe tag job: a guard, the permissions it needs, untrusted fields only through `env`, and scripts that refuse
 * what they must. The scripts are run, step by step, in bash against a `gh` that is a shell function written here, so
 * no real `gh` is called.
 */

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const read = (name: string): string => (existsSync(join(root, name)) ? readFileSync(join(root, name), 'utf8') : '');

const page = read('docs/guide/releases.md');
const configuration = read('docs/guide/configuration.md');
const cliReference = read('docs/guide/cli-reference.md');

interface Step {
  id?: string;
  name?: string;
  run?: string;
  env?: Record<string, string>;
}
interface Job {
  if?: string;
  permissions?: Record<string, string>;
  env?: Record<string, string>;
  steps: Step[];
}
interface Workflow {
  on: { pull_request?: { types?: string[]; branches?: string[] } };
  permissions?: Record<string, string>;
  jobs: Record<string, Job>;
}

/** The workflow snippet of the page: the YAML block that starts with `name: release-tag`. */
function snippet(): string {
  const blocks = [...page.matchAll(/^```yaml\n([\s\S]*?)^```$/gm)].map(match => match[1] ?? '');
  return blocks.find(block => block.startsWith('name: release-tag')) ?? '';
}

const workflow = (): Workflow => parse(snippet()) as Workflow;
const job = (): Job => workflow().jobs['tag'] ?? { steps: [] };

describe('the releases page', () => {
  it('exists and is part of the guide: the index and the README link it, between the lifecycle and the board', () => {
    expect(page.length).toBeGreaterThan(2000);
    expect(page.startsWith('# Releases\n')).toBe(true);
    expect(read('docs/guide/index.md')).toContain('(releases.md)');
    expect(read('README.md')).toContain('(docs/guide/releases.md)');
    expect(read('docs/guide/task-lifecycle.md')).toContain('Next: [Releases](releases.md)');
    expect(page).toContain('Next: [The board](board.md)');
  });

  it('names every subcommand of sdlc release, with its options, and the config keys', () => {
    const release = buildProgram().commands.find(command => command.name() === 'release');
    expect(release?.commands.map(command => command.name()).sort()).toEqual(['candidate', 'plan']);
    for (const command of release?.commands ?? []) {
      expect(page, command.name()).toContain(`sdlc release ${command.name()}`);
      expect(cliReference, command.name()).toContain(`\`release ${command.name()} `);
      for (const option of command.options) expect(cliReference, option.long).toContain(option.long ?? '');
    }
    for (const key of ['version_file', 'changelog', 'setup']) {
      expect(page, key).toContain(key);
      expect(configuration, key).toContain(`- \`${key}\``);
    }
    expect(configuration).toContain('### `release`');
  });

  it('says what the plan and the candidate do, in the words of the code', () => {
    for (const text of [
      'release needs a release block in sdlc.config.yaml',
      'nothing awaits a release target',
      'Ready for a candidate.',
      '.worktrees/release',
      'release/v<version>',
      'release: v<version>',
      '`Release:`',
      '`Base:`',
      '`Includes`',
      '`Related to`',
      'no release gate configured',
      '`complete`',
      '`inert`',
      '`holding`',
      'exit code is 1 when the release is held',
      'origin/<default branch>',
      'never force-pushed',
    ]) {
      expect(page, text).toContain(text);
    }
  });

  it('states the limits and what the kit does not install', () => {
    expect(page).toContain('Changelog compare links are not updated');
    expect(page).toContain('A rebase merge of a multi-commit release PR is refused');
    expect(page).toContain('The kit does not install or own release workflows');
    expect(page).toContain('may close one run later');
  });

  it('gives the role: deep, cannot edit, never merges, tags or deploys, and only with a release block', () => {
    expect(page).toContain('a config without one has no such role');
    expect(page).toContain('never merges the release PR, never pushes or moves a tag, and never deploys');
    expect(read('docs/guide/control-and-safety.md')).toContain('| deployment-manager | deep |');
  });

  it('links to anchors that exist', () => {
    const headings = new Set(
      page
        .split('\n')
        .filter(line => /^#{2,3} /.test(line))
        .map(line =>
          line
            .replace(/^#+ /, '')
            .toLowerCase()
            .replace(/[^a-z0-9 -]/g, '')
            .replace(/ /g, '-'),
        ),
    );
    for (const [, anchor] of page.matchAll(/\]\(#([^)]+)\)/g)) expect(headings.has(anchor ?? ''), anchor).toBe(true);
    for (const heading of ['sdlc-release-plan', 'after-the-merge-the-tag-and-the-release']) {
      expect(headings.has(heading), heading).toBe(true);
    }
  });
});

describe('the workflow snippet', () => {
  it('parses as a workflow that runs when a PR into the default branch closes', () => {
    expect(snippet()).not.toBe('');
    const flow = workflow();
    expect(flow.on.pull_request?.types).toEqual(['closed']);
    expect(flow.permissions).toEqual({});
    expect(Object.keys(flow.jobs)).toEqual(['tag']);
  });

  it('runs only for a merged release PR whose head is in this repository, with the permissions it needs', () => {
    const { if: guard = '', permissions } = job();
    const terms = guard.split('&&').map(term => term.trim());
    expect(terms).toEqual([
      'github.event.pull_request.merged == true',
      "startsWith(github.event.pull_request.head.ref, 'release/v')",
      'github.event.pull_request.head.repo.full_name == github.repository',
    ]);
    expect(permissions).toEqual({ contents: 'write', actions: 'write' });
  });

  it('never puts an event field into a script: untrusted text reaches it through env only', () => {
    for (const step of job().steps) expect(step.run ?? '', step.name).not.toContain('${{');
    const env = JSON.stringify([job().env, ...job().steps.map(step => step.env)]);
    expect(env).toContain('github.event.pull_request.head.ref');
    expect(env).toContain('github.event.pull_request.body');
    // The token goes to the step that calls gh, not to the one that reads the body.
    const [read, tag] = job().steps;
    expect(read?.env).toHaveProperty('PR_BODY');
    expect(read?.env).not.toHaveProperty('GH_TOKEN');
    expect(tag?.env).toHaveProperty('GH_TOKEN');
    expect(tag?.env).not.toHaveProperty('PR_BODY');
  });

  it('checks the version and Base, creates the tag at the merge commit and dispatches on the full tag ref', () => {
    const text = job().steps.map(step => step.run ?? '').join('\n');
    expect(text).toContain("'^release/v((0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*))$'");
    expect(text).toContain("grep -c '^Base: '");
    expect(text).toContain('contents/package.json?ref=$MERGE_SHA');
    expect(text).toContain("--jq '.parents[0].sha'");
    expect(text).toContain('-f "ref=refs/tags/$tag" -f "sha=$MERGE_SHA"');
    expect(text).toContain('gh workflow run release.yml --ref "refs/tags/$tag"');
    // A branch named like the tag is looked for before the tag is made, and only a 404 passes.
    expect(text).toContain('gh api "repos/$GH_REPO/git/ref/heads/$tag"');
    expect(text).toContain("*'HTTP 404'*) ;;");
    expect(text.indexOf('parents[0]')).toBeLessThan(text.indexOf('git/ref/heads'));
    expect(text.indexOf('git/ref/heads')).toBeLessThan(text.indexOf('git/refs'));
    expect(text.indexOf('git/refs')).toBeLessThan(text.indexOf('gh workflow run'));
    expect(snippet()).not.toMatch(/\buses:/);
    expect(snippet()).not.toMatch(/--force|-X (PATCH|DELETE)/);
  });
});

/**
 * The snippet is a trimmed copy of `.github/workflows/release-tag.yml`. The lines it shares with that workflow are the
 * checks that matter, so each must read the same in both: a change to one that is not made to the other fails here.
 */
describe('the workflow snippet and release-tag.yml', () => {
  const tagWorkflow = read('.github/workflows/release-tag.yml');
  const snippetScripts = (): string => job().steps.map(step => step.run ?? '').join('\n');
  const SHARED = [
    // The version of the head branch: no leading zero in a part.
    "re='^release/v((0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*))$'",
    // The merge commit, and the Base: line (one line, 40 lowercase hex).
    '^[0-9a-f]{40}$',
    "grep -c '^Base: ' || true",
    "grep '^Base: '",
    "'^Base: ([0-9a-f]{40})$'",
    "tr -d '\\r'",
    // The version file at the merge commit, and the first parent.
    'gh api "repos/$GH_REPO/contents/package.json?ref=$MERGE_SHA" --jq .content',
    "base64 --decode | jq -r '.version // empty'",
    "gh api \"repos/$GH_REPO/commits/$MERGE_SHA\" --jq '.parents[0].sha'",
    // A branch named like the tag: a success refuses, only a 404 passes, any other failure refuses.
    'tag="v$VERSION"',
    'if out="$(gh api "repos/$GH_REPO/git/ref/heads/$tag" 2>&1)"; then',
    "*'HTTP 404'*) ;;",
    // The tag at the merge commit, and the dispatch on the full ref.
    'gh api "repos/$GH_REPO/git/refs" -f "ref=refs/tags/$tag" -f "sha=$MERGE_SHA"',
    'gh workflow run release.yml --ref "refs/tags/$tag"',
  ];

  it.each(SHARED)('both have the line %s', fragment => {
    expect(tagWorkflow, 'release-tag.yml').toContain(fragment);
    expect(snippetScripts(), 'the snippet').toContain(fragment);
  });

  it('both have the same guard, the same trigger and the same permissions for the tag', () => {
    for (const fragment of [
      'types: [closed]',
      'github.event.pull_request.merged == true',
      "startsWith(github.event.pull_request.head.ref, 'release/v')",
      'github.event.pull_request.head.repo.full_name == github.repository',
      'contents: write',
      'actions: write',
      'permissions: {}',
    ]) {
      expect(tagWorkflow, 'release-tag.yml').toContain(fragment);
      expect(snippet(), 'the snippet').toContain(fragment);
    }
  });

  it('the snippet says what it leaves out: the comment on the PR and the retry of a tag that exists', () => {
    expect(page).toContain('The snippet fails the run with an error that names the reason and posts no comment.');
    expect(page).toContain('goes on when an earlier run of the same merge made the tag');
    expect(snippet()).not.toContain('/comments');
    expect(tagWorkflow).toContain('/comments');
  });
});

describe('what the page says to set up before relying on the snippet', () => {
  const section = (): string => page.slice(page.indexOf('**Before you rely on it.**'), page.indexOf('Once the release is published'));
  const releaseWorkflow = read('.github/workflows/release.yml');

  it('has the four items of CONTRIBUTING.md "Owner setup", in this order', () => {
    const text = section();
    expect(text).not.toBe('');
    const items = text.split('\n').filter(line => /^\d\. /.test(line));
    expect(items).toHaveLength(4);
    expect(items[0]).toContain('refuses a run whose ref is not a tag');
    expect(items[1]).toContain('deployment rule allows only the tags `v*`');
    expect(items[1]).toContain('names that environment');
    expect(items[2]).toContain('blocks updating and deleting the tags that match `v*`');
    expect(items[3]).toContain('default branch is protected');
    expect(items[3]).toContain('stays your act');
    // The same four things are in CONTRIBUTING.md.
    const contributing = read('CONTRIBUTING.md');
    for (const fragment of ['selected tags', 'v*', 'blocks updating and deleting', 'protected `main`']) {
      expect(contributing, fragment).toContain(fragment);
    }
  });

  it('gives the ref type step as release.yml has it', () => {
    const check = 'if [ "${GITHUB_REF_TYPE}" != "tag" ]; then';
    expect(releaseWorkflow).toContain(check);
    expect(section()).toContain(check);
    const block = /```yaml\n([\s\S]*?)```/.exec(section())?.[1] ?? '';
    const steps = parse(block.replace(/^ {3}/gm, '')) as Array<{ name?: string; run?: string }>;
    expect(steps).toHaveLength(1);
    expect(steps[0]?.run).toContain('exit 1');
    expect(steps[0]?.run).not.toContain('${{');
  });

  it('qualifies "never moved": the job does not move a tag, the ruleset stops anyone else', () => {
    expect(page).toContain('The job never moves a tag: the call fails when the ref exists.');
    expect(page).toContain('What stops anyone else from moving or deleting one is the ruleset in the list below.');
    expect(page).not.toContain('and never moved.');
  });

  it('tells how to start the release by hand after a failed dispatch, and that the version file is release.version_file', () => {
    expect(page).toContain('a re-run of the job stops because the tag already exists: start the release by hand with `gh workflow run release.yml --ref refs/tags/v<version>`');
    expect(page).toContain('`package.json`, which must be the same path as `release.version_file` in your config');
    expect(snippet()).toContain('use the same');
  });

  it('says in the page and the FAQ that a failed run names the reason, and that only the kit\'s own job comments', () => {
    expect(page).toContain("the log of its run names the reason (the kit's own job also comments on the PR)");
    const faq = read('docs/guide/faq.md');
    expect(faq).toContain("the failed run of the workflow, which names the reason (the kit's own job also comments on the PR;");
    expect(faq).not.toContain('and comments on the PR why');
    expect(faq).not.toContain('Other causes the comment names');
  });

  it('says the role file is removed unless it was edited', () => {
    expect(configuration).toContain('the role file is removed unless you edited it');
  });
});

/** Runs the two steps of the snippet in bash, with `gh` as a function that logs its calls. */
describe.skipIf(!(spawnSync('bash', ['--noprofile', '--norc', '-c', 'true']).status === 0 && spawnSync('jq', ['--version']).status === 0))('the workflow snippet, run', () => {
  const MERGE = 'a'.repeat(40);
  const BASE = 'b'.repeat(40);
  const base64 = (text: string): string => Buffer.from(text).toString('base64');

  interface Run {
    status: number | null;
    /** The gh calls of both steps, in order. */
    log: string[];
    /** What the steps printed, on stdout and stderr. */
    text: string;
  }

  /** Runs both steps like the runner: step 1 writes its outputs, step 2 reads them as env. */
  function run(options: {
    head?: string;
    body?: string;
    version?: string;
    parent?: string;
    merge?: string;
    /** Whether a branch named like the tag exists (`exists`), is absent (`absent`, the default) or the lookup fails (`error`). */
    branch?: 'exists' | 'absent' | 'error';
  }): Run {
    const dir = mkdtempSync(join(tmpdir(), 'sdlc-snippet-'));
    const output = join(dir, 'output');
    const log = join(dir, 'log');
    writeFileSync(output, '');
    writeFileSync(log, '');
    const steps = job().steps;
    const fakeGh = `gh() {
  echo "gh $*" >> "$LOG"
  case "$*" in
    "api repos/acme/shop/contents/package.json?ref=${MERGE} --jq .content") printf '%s\\n' "$PACKAGE_B64" ;;
    "api repos/acme/shop/commits/${MERGE} --jq .parents[0].sha") printf '%s\\n' "$PARENT" ;;
    "api repos/acme/shop/git/ref/heads/v1.2.3")
      case "$BRANCH" in
        exists) printf '%s\\n' '{"ref":"refs/heads/v1.2.3"}' ;;
        error) echo "gh: Server Error (HTTP 500)" >&2; return 1 ;;
        *) echo "gh: Not Found (HTTP 404)" >&2; return 1 ;;
      esac ;;
    "api repos/acme/shop/git/refs -f ref=refs/tags/v"*) ;;
    "workflow run release.yml --ref refs/tags/v"*) ;;
    *) echo "unexpected gh call: $*" >&2; return 9 ;;
  esac
}
`;
    const base = {
      PATH: process.env['PATH'] ?? '',
      GH_REPO: 'acme/shop',
      MERGE_SHA: options.merge ?? MERGE,
      HEAD_REF: options.head ?? 'release/v1.2.3',
      GITHUB_OUTPUT: output,
      LOG: log,
      PARENT: options.parent ?? BASE,
      BRANCH: options.branch ?? 'absent',
      PACKAGE_B64: base64(`{"name":"x","version":"${options.version ?? '1.2.3'}"}`),
    };
    try {
      const body = options.body ?? `Release: v1.2.3\nBase: ${BASE}\nIncludes #1, #2\n`;
      const first = spawnSync('bash', ['--noprofile', '--norc', '-e', '-c', fakeGh + (steps[0]?.run ?? '')], { env: { ...base, PR_BODY: body }, encoding: 'utf8' });
      if (first.status !== 0) return { status: first.status, log: [], text: first.stdout + first.stderr };
      const out = Object.fromEntries(
        readFileSync(output, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
      );
      const second = spawnSync('bash', ['--noprofile', '--norc', '-e', '-c', fakeGh + (steps[1]?.run ?? '')], {
        env: { ...base, GH_TOKEN: 'token', VERSION: out['version'] ?? '', BASE_SHA: out['base'] ?? '' },
        encoding: 'utf8',
      });
      const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean);
      return { status: second.status, log: calls, text: first.stdout + first.stderr + second.stdout + second.stderr };
    } finally {
      for (const file of [output, log]) if (existsSync(file)) unlinkSync(file);
      rmdirSync(dir);
    }
  }

  it('tags the merge commit and starts the release on the tag ref', () => {
    const result = run({});
    expect(result.status).toBe(0);
    expect(result.log).toEqual([
      `gh api repos/acme/shop/contents/package.json?ref=${MERGE} --jq .content`,
      `gh api repos/acme/shop/commits/${MERGE} --jq .parents[0].sha`,
      'gh api repos/acme/shop/git/ref/heads/v1.2.3',
      `gh api repos/acme/shop/git/refs -f ref=refs/tags/v1.2.3 -f sha=${MERGE}`,
      'gh workflow run release.yml --ref refs/tags/v1.2.3',
    ]);
  });

  it('tags nothing when main moved after the candidate was built', () => {
    const result = run({ parent: 'c'.repeat(40) });
    expect(result.status).not.toBe(0);
    expect(result.log.some(call => call.includes('git/refs') || call.includes('workflow run'))).toBe(false);
    expect(result.text).toContain('run sdlc release candidate again');
  });

  it('tags nothing when the version file does not say the version of the branch', () => {
    const result = run({ version: '1.2.4' });
    expect(result.status).not.toBe(0);
    expect(result.log.some(call => call.includes('git/refs') || call.includes('workflow run'))).toBe(false);
  });

  it('tags nothing when a branch named like the tag exists', () => {
    const result = run({ branch: 'exists' });
    expect(result.status).not.toBe(0);
    expect(result.log).toContain('gh api repos/acme/shop/git/ref/heads/v1.2.3');
    expect(result.log.some(call => call.includes('git/refs') || call.includes('workflow run'))).toBe(false);
    expect(result.text).toContain('A branch named v1.2.3 exists');
  });

  it('tags nothing when it cannot be found out whether such a branch exists (an answer that is not a 404)', () => {
    const result = run({ branch: 'error' });
    expect(result.status).not.toBe(0);
    expect(result.log.some(call => call.includes('git/refs') || call.includes('workflow run'))).toBe(false);
    expect(result.text).toContain('could not be checked');
    // GitHub's answer is printed, so the log of the run shows why.
    expect(result.text).toContain('HTTP 500');
  });

  it.each([
    ['a branch that is not a version', 'release/v1.2'],
    ['a leading zero', 'release/v01.2.3'],
    ['a suffix', 'release/v1.2.3-rc.1'],
    ['a path', 'release/v1.2.3/../../x'],
    ['a shell word', 'release/v1.2.3;id'],
  ])('refuses %s before any gh call', (_label, head) => {
    const result = run({ head });
    expect(result.status).not.toBe(0);
    expect(result.log).toEqual([]);
  });

  it.each([
    ['no Base line', 'Release: v1.2.3\nIncludes #1\n'],
    ['two Base lines', `Base: ${'b'.repeat(40)}\nBase: ${'c'.repeat(40)}\n`],
    ['a short sha', 'Base: abc123\n'],
    ['an upper-case sha', `Base: ${'B'.repeat(40)}\n`],
    ['trailing text', `Base: ${'b'.repeat(40)} and more\n`],
  ])('refuses a body with %s before any gh call', (_label, body) => {
    const result = run({ body });
    expect(result.status).not.toBe(0);
    expect(result.log).toEqual([]);
  });

  it('accepts a body edited on the web, with CRLF line ends', () => {
    expect(run({ body: `Release: v1.2.3\r\nBase: ${BASE}\r\nIncludes #1\r\n` }).status).toBe(0);
  });

  it('does not run text from the PR: a command in the body or the branch is never executed', () => {
    const body = `Base: ${BASE}\n$(echo pwned >&2)\n\`echo pwned >&2\`\n`;
    const result = run({ body });
    expect(result.status).toBe(0);
    expect(result.text).not.toContain('pwned');
    const hostile = run({ head: 'release/v1.2.3$(echo pwned >&2)' });
    expect(hostile.status).not.toBe(0);
    expect(hostile.text).not.toContain('pwned');
  });

  it('refuses a merge commit that is not 40 lowercase hex before any gh call', () => {
    const result = run({ merge: 'abc' });
    expect(result.status).not.toBe(0);
    expect(result.log).toEqual([]);
  });
});
