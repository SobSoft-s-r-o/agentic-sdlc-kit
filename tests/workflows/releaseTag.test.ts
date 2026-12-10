import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

/**
 * The tag workflow `.github/workflows/release-tag.yml` (#44) and the one line `release.yml` gains for it.
 *
 * The YAML tests read the files. The behaviour tests run the workflow's own `run:` scripts, step by step as a runner
 * would (default shell `bash -e`, a `GITHUB_OUTPUT` file per step, `if: failure()` honoured), against a `gh` that is a
 * shell function written here, so no real `gh` is ever called and no network is touched. The job's `if:` guard is
 * evaluated by a small evaluator that knows only the terms the workflow uses and throws on any other.
 */

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
/** The text of a file in the repository; empty when it does not exist (a test then says so). */
const read = (name: string): string => (existsSync(join(root, name)) ? readFileSync(join(root, name), 'utf8') : '');

interface Step {
  id?: string;
  name?: string;
  uses?: string;
  run?: string;
  if?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
}
interface Job {
  if?: string;
  environment?: string;
  'runs-on'?: string;
  'timeout-minutes'?: number;
  permissions?: Record<string, string>;
  env?: Record<string, string>;
  steps: Step[];
}
interface Workflow {
  name?: string;
  on: Record<string, unknown>;
  permissions?: Record<string, string>;
  concurrency?: { group?: string; 'cancel-in-progress'?: boolean };
  jobs: Record<string, Job>;
}
/** A parsed workflow; an empty one when the file is missing, so each test fails on its own. */
const workflow = (name: string): Workflow => {
  const text = read(`.github/workflows/${name}`);
  return text === '' ? { on: {}, jobs: {} } : (parse(text) as Workflow);
};

const tagText = read('.github/workflows/release-tag.yml');
/** The workflow without its comment lines, for the checks that a name is not used (the header says what it is not). */
const tagCode = tagText
  .split('\n')
  .filter(line => !line.trimStart().startsWith('#'))
  .join('\n');
const tag = workflow('release-tag.yml');
const tagJob: Job = tag.jobs['tag'] ?? { steps: [] };
const releaseText = read('.github/workflows/release.yml');
const release = workflow('release.yml');

const REPOSITORY = 'acme/kit';
const MERGE_SHA = '1234567890abcdef1234567890abcdef12345678';
const BASE_SHA = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const MOVED_SHA = 'cccccccccccccccccccccccccccccccccccccccc';
const PR_NUMBER = 7;

// ---------------------------------------------------------------------------------------------------------------------
// The evaluator for the job's guard and for `${{ }}` in env values
// ---------------------------------------------------------------------------------------------------------------------

interface PullRequest {
  merged: boolean;
  headRef: string;
  headRepo: string;
  body: string;
  number: number;
  mergeSha: string;
}
const pullRequest = (over: Partial<PullRequest> = {}): PullRequest => ({
  merged: true,
  headRef: 'release/v1.2.3',
  headRepo: REPOSITORY,
  body: ['Release: v1.2.3', `Base: ${BASE_SHA}`, 'Includes #1, #2'].join('\n'),
  number: PR_NUMBER,
  mergeSha: MERGE_SHA,
  ...over,
});

/** Whether the job's `if:` holds for a pull request. Throws on a term it does not know, so a new term needs a test here. */
const guardHolds = (expression: string, pr: PullRequest): boolean =>
  expression
    .split('&&')
    .map(term => term.trim())
    .every(term => {
      if (term === 'github.event.pull_request.merged == true') return pr.merged;
      const starts = /^startsWith\(github\.event\.pull_request\.head\.ref, '([^']+)'\)$/.exec(term);
      // startsWith compares without regard to case, as the expression function does.
      if (starts !== null) return pr.headRef.toLowerCase().startsWith((starts[1] ?? '').toLowerCase());
      if (term === 'github.event.pull_request.head.repo.full_name == github.repository') return pr.headRepo === REPOSITORY;
      throw new Error(`the test cannot evaluate this guard term: ${term}`);
    });

/** The value of each `${{ }}` expression the workflow's env may use; any other expression throws. */
const resolve = (value: string, pr: PullRequest, outputs: Record<string, string>): string =>
  value.replace(/\$\{\{\s*([^}]+?)\s*\}\}/g, (_match, expression: string) => {
    const table: Record<string, string> = {
      // The fake gh ignores the credential, so the test gives it an empty one rather than a value that looks like a secret.
      'github.token': '',
      'github.repository': REPOSITORY,
      'github.event.pull_request.number': String(pr.number),
      'github.event.pull_request.merge_commit_sha': pr.mergeSha,
      'github.event.pull_request.head.ref': pr.headRef,
      'github.event.pull_request.body': pr.body,
      ...outputs,
    };
    const found = table[expression];
    if (found === undefined) throw new Error(`the test cannot resolve ${expression}`);
    return found;
  });

// ---------------------------------------------------------------------------------------------------------------------
// A job run: the steps' scripts in a shell, a fake `gh`, a scratch directory
// ---------------------------------------------------------------------------------------------------------------------

/** What the world answers the workflow's `gh` calls. */
interface World {
  /** The text of `package.json` at the merge commit; undefined makes the read fail (404). */
  packageJson?: string;
  /** The merge commit's first parent; undefined makes the read fail. */
  parent?: string;
  tag?: 'free' | 'exists' | 'fails';
  /** Whether a branch named like the tag exists; any answer but a 404 is a failure to check. */
  branch?: 'absent' | 'exists' | 'fails';
  /** The commit an existing tag points at; undefined makes reading it fail. */
  tagSha?: string;
  dispatch?: 'works' | 'fails';
}
const goodWorld = (over: World = {}): World => ({
  packageJson: '{"name":"kit","version":"1.2.3"}\n',
  parent: BASE_SHA,
  tag: 'free',
  branch: 'absent',
  tagSha: MOVED_SHA,
  dispatch: 'works',
  ...over,
});

/** `gh` as a shell function: it logs the call and answers from `FAKE_*`. A call it does not know fails loudly. */
const FAKE_GH = `gh() {
  printf 'gh %s\\n' "$*" >> "$GH_LOG"
  # A step that calls gh must have been given the job token in its own env.
  if [ -z "\${GH_TOKEN+x}" ]; then echo "gh: no credential in the environment of this step" >&2; return 4; fi
  case "$1 $2" in
    "api repos/${REPOSITORY}/contents/package.json?ref="*)
      if [ -z "\${FAKE_CONTENTS+x}" ]; then echo "gh: Not Found (HTTP 404)" >&2; return 1; fi
      printf '%s\\n' "$FAKE_CONTENTS" ;;
    "api repos/${REPOSITORY}/commits/"*)
      if [ -z "\${FAKE_PARENT+x}" ]; then echo "gh: Not Found (HTTP 404)" >&2; return 1; fi
      printf '%s\\n' "$FAKE_PARENT" ;;
    "api repos/${REPOSITORY}/git/ref/heads/"*)
      if [ "$FAKE_BRANCH" = exists ]; then echo '{}'; return 0; fi
      if [ "$FAKE_BRANCH" = fails ]; then echo "gh: Server Error (HTTP 500)" >&2; return 1; fi
      echo "gh: Not Found (HTTP 404)" >&2; return 1 ;;
    "api repos/${REPOSITORY}/git/ref/tags/"*)
      if [ -z "\${FAKE_TAG_SHA+x}" ]; then echo "gh: Server Error (HTTP 500)" >&2; return 1; fi
      printf '%s\\n' "$FAKE_TAG_SHA" ;;
    "api repos/${REPOSITORY}/git/refs")
      if [ "$FAKE_TAG" = exists ]; then echo "gh: Reference already exists (HTTP 422)" >&2; return 1; fi
      if [ "$FAKE_TAG" = fails ]; then echo "gh: Server Error (HTTP 500)" >&2; return 1; fi
      printf '%s\\n' "$*" >> "$CREATED_LOG"
      echo '{}' ;;
    "workflow run")
      if [ "$FAKE_DISPATCH" = fails ]; then echo "gh: Resource not accessible by integration (HTTP 403)" >&2; return 1; fi ;;
    "api repos/${REPOSITORY}/issues/"*) echo '{}' ;;
    *) echo "unexpected gh call: $*" >&2; return 99 ;;
  esac
}
`;

interface StepResult {
  step: string;
  status: number | null;
  output: string;
}
interface JobRun {
  /** False when the job's guard did not hold: the job was skipped and nothing ran. */
  ran: boolean;
  results: StepResult[];
  /** Every `gh` call, one per line (a comment body spans lines). */
  calls: string;
  /** What the refusal helper left for the comment step. */
  refusal: string;
  /** The tag refs the fake GitHub really created (a refused create leaves nothing here). */
  created: string;
  /** The `GITHUB_OUTPUT` values of the steps, as `steps.<id>.outputs.<name>`. */
  outputs: Record<string, string>;
}
/** Whether the job asked GitHub to create a tag ref, whether one was created, and whether it started a workflow. */
const tagTried = (run: JobRun): boolean => run.calls.includes('git/refs');
const tagged = (run: JobRun): boolean => run.created !== '';
const dispatched = (run: JobRun): boolean => run.calls.includes('gh workflow run');
const commented = (run: JobRun): boolean => run.calls.includes(`/issues/${PR_NUMBER}/comments`);
const stepStatus = (run: JobRun, step: string): number | null | undefined => run.results.find(result => result.step === step)?.status;

const hasBash = spawnSync('bash', ['-c', 'true']).status === 0;
const hasJq = spawnSync('jq', ['--version']).status === 0;

/** Runs the job as the runner would for one closed pull request, in a scratch directory that holds only flat files. */
const runJob = (pr: PullRequest, world: World = goodWorld()): JobRun => {
  if (tagJob.if !== undefined && !guardHolds(tagJob.if, pr)) return { ran: false, results: [], calls: '', refusal: '', created: '', outputs: {} };
  const dir = mkdtempSync(join(tmpdir(), 'release-tag-'));
  try {
    const outputs: Record<string, string> = {};
    const results: StepResult[] = [];
    let failed = false;
    tagJob.steps.forEach((step, index) => {
      const condition = step.if ?? 'success()';
      if (condition !== 'success()' && condition !== 'failure()') throw new Error(`the test cannot evaluate the step condition: ${condition}`);
      if (condition === 'success()' ? failed : !failed) return;
      const outputFile = join(dir, `output-${index}`);
      const resolved: Record<string, string> = {};
      for (const [key, value] of Object.entries({ ...tagJob.env, ...step.env })) resolved[key] = resolve(String(value), pr, outputs);
      const env: Record<string, string> = {
        PATH: process.env['PATH'] ?? '',
        HOME: dir,
        RUNNER_TEMP: dir,
        GITHUB_OUTPUT: outputFile,
        GITHUB_SERVER_URL: 'https://github.example',
        GITHUB_REPOSITORY: REPOSITORY,
        GITHUB_RUN_ID: '4242',
        GH_LOG: join(dir, 'gh.log'),
        CREATED_LOG: join(dir, 'created.log'),
        FAKE_BRANCH: world.branch ?? 'absent',
        FAKE_TAG: world.tag ?? 'free',
        FAKE_DISPATCH: world.dispatch ?? 'works',
        ...resolved,
      };
      if (world.packageJson !== undefined) env['FAKE_CONTENTS'] = Buffer.from(world.packageJson).toString('base64').replace(/(.{60})/g, '$1\n');
      if (world.parent !== undefined) env['FAKE_PARENT'] = world.parent;
      if (world.tagSha !== undefined) env['FAKE_TAG_SHA'] = world.tagSha;
      // The runner's default shell for `run:` is `bash -e {0}`; `set -euo pipefail` in the script is the script's own.
      const result = spawnSync('bash', ['--noprofile', '--norc', '-e', '-c', `${FAKE_GH}${step.run ?? ''}`], { env, cwd: dir, encoding: 'utf8' });
      results.push({ step: step.id ?? step.name ?? `step-${index}`, status: result.status, output: `${result.stdout}${result.stderr}` });
      if (result.status !== 0) failed = true;
      if (existsSync(outputFile)) {
        for (const line of readFileSync(outputFile, 'utf8').split('\n')) {
          const at = line.indexOf('=');
          if (at > 0 && step.id !== undefined) outputs[`steps.${step.id}.outputs.${line.slice(0, at)}`] = line.slice(at + 1);
        }
      }
    });
    const read = (name: string): string => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8') : '');
    return { ran: true, results, calls: read('gh.log'), refusal: read('refusal.txt'), created: read('created.log'), outputs };
  } finally {
    // The scratch directory is flat: its files go one by one, then the empty directory.
    for (const name of readdirSync(dir)) unlinkSync(join(dir, name));
    rmdirSync(dir);
  }
};

// ---------------------------------------------------------------------------------------------------------------------
// The YAML
// ---------------------------------------------------------------------------------------------------------------------

describe('release-tag.yml', () => {
  it('runs when a pull request to main is closed, and on nothing else', () => {
    expect(Object.keys(tag.on)).toEqual(['pull_request']);
    expect(tag.on['pull_request']).toEqual({ types: ['closed'], branches: ['main'] });
  });

  it('has one job, with no permission at the workflow level and exactly the three write permissions it needs', () => {
    expect(Object.keys(tag.jobs)).toEqual(['tag']);
    expect(tag.permissions).toEqual({});
    // contents: the tag ref. actions: the dispatch. pull-requests: the comment that names why nothing was tagged.
    expect(tagJob.permissions).toEqual({ contents: 'write', actions: 'write', 'pull-requests': 'write' });
    expect(tagJob.permissions).not.toHaveProperty('id-token');
    expect(tagJob['runs-on']).toBe('ubuntu-latest');
    expect(typeof tagJob['timeout-minutes']).toBe('number');
  });

  it('serialises runs per pull request and never cancels one in progress', () => {
    expect(tag.concurrency?.group).toContain('github.event.pull_request.number');
    expect(tag.concurrency?.['cancel-in-progress']).toBe(false);
  });

  it('gives the job token only to the steps that call gh, and uses no secret', () => {
    expect(tagJob.env).not.toHaveProperty('GH_TOKEN');
    for (const step of tagJob.steps) {
      const callsGh = /\bgh (?:api|workflow) /.test(step.run ?? '');
      expect(step.env?.['GH_TOKEN'], step.id).toBe(callsGh ? '${{ github.token }}' : undefined);
    }
    expect(tagJob.steps.filter(step => step.env?.['GH_TOKEN'] !== undefined).map(step => step.id)).toEqual(['version', 'parent', 'tag', 'start', 'comment']);
    expect(tagCode).not.toMatch(/secrets\./);
    expect(tagCode).not.toContain('SDLC_RELEASE_TOKEN');
    expect(tagCode).not.toMatch(/NPM_TOKEN|NODE_AUTH_TOKEN/);
    expect(tagText).toContain('release.yml');
  });

  describe('the guard', () => {
    it('requires a merged pull request, a release/v head branch and a head in this repository', () => {
      const guard = tagJob.if ?? '';
      expect(guard).toContain('github.event.pull_request.merged == true');
      expect(guard).toContain("startsWith(github.event.pull_request.head.ref, 'release/v')");
      expect(guard).toContain('github.event.pull_request.head.repo.full_name == github.repository');
    });

    it('is a plain conjunction, so none of the three can be skipped by an `||`', () => {
      const guard = tagJob.if ?? '';
      expect(guard).not.toContain('||');
      expect(guard.split('&&')).toHaveLength(3);
    });

    it.each([
      ['a merged release PR from this repository', pullRequest(), true],
      ['a PR from a fork whose head branch is release/v9.9.9', pullRequest({ headRef: 'release/v9.9.9', headRepo: 'mallory/kit' }), false],
      ['a fork whose repository name only starts like this one', pullRequest({ headRepo: 'acme/kit-fork' }), false],
      ['a closed PR that was not merged', pullRequest({ merged: false }), false],
      ['a merged PR from another branch', pullRequest({ headRef: 'task/9-something' }), false],
      ['a merged PR from a branch that only contains release/v', pullRequest({ headRef: 'x/release/v1.2.3' }), false],
    ])('%s', (_what, pr, expected) => {
      expect(guardHolds(tagJob.if ?? 'false', pr)).toBe(expected);
      const run = runJob(pr);
      expect(run.ran).toBe(expected);
      if (!expected) {
        // Skipped: not one step ran, so nothing was tagged and nothing was started.
        expect(run).toEqual({ ran: false, results: [], calls: '', refusal: '', created: '', outputs: {} });
      }
    });
  });

  describe('what the job may run', () => {
    const steps = tagJob.steps;
    const scripts = steps.map(step => step.run ?? '');

    it('pins every action to a full commit SHA, and checks nothing out: no pull request code is read or run', () => {
      for (const step of steps.filter(entry => entry.uses !== undefined)) expect(step.uses, step.name).toMatch(/@[0-9a-f]{40}$/);
      expect(steps.some(step => /actions\/(?:checkout|setup-node|cache|download-artifact)@/.test(step.uses ?? ''))).toBe(false);
      expect(tagCode).not.toMatch(/\bgit\s+(?:clone|checkout|fetch|pull)\b/);
    });

    it('runs no npm, node or other repository code, and no script of the checkout', () => {
      expect(scripts.some(script => script !== '')).toBe(true);
      for (const script of scripts) {
        expect(script).not.toMatch(/\b(?:npm|npx|node|yarn|pnpm|pip|python3?|deno|bun)\b/);
        expect(script).not.toMatch(/(?:^|[\s;&|])(?:\.\/|source\s|\.\s)/);
        expect(script).not.toMatch(/\b(?:eval|curl|wget)\b/);
        // `sdlc release candidate` is named in a comment to the owner, never run.
        expect(script).not.toMatch(/^\s*sdlc\b/m);
      }
    });

    it('reads package.json and the merge commit through the API, and writes only the tag ref, the dispatch and a comment', () => {
      const text = scripts.join('\n');
      expect(text).toContain('repos/$GH_REPO/contents/package.json?ref=$MERGE_SHA');
      expect(text).toContain('repos/$GH_REPO/commits/$MERGE_SHA');
      expect(text).toContain('.parents[0].sha');
      expect(text).toContain('repos/$GH_REPO/git/refs');
      expect(text).toContain('ref=refs/tags/$tag');
      expect(text).toContain('sha=$MERGE_SHA');
      // The dispatch names the full ref, so a branch of the same name cannot be taken for the tag.
      expect(text).toContain('gh workflow run release.yml --ref "refs/tags/$tag"');
      expect(text).not.toContain('--ref "$tag"');
      // Reads before the write: a branch of that name, and the commit an existing tag points at.
      expect(text).toContain('repos/$GH_REPO/git/ref/heads/$tag');
      expect(text).toContain('repos/$GH_REPO/git/ref/tags/$tag');
      expect(text).toContain('repos/$GH_REPO/issues/$PR_NUMBER/comments');
      // The tag is created, never moved or deleted.
      expect(text).not.toMatch(/-X\s*(?:PATCH|PUT|DELETE)|--method|--force|force=/);
      expect(text).not.toMatch(/git\/refs\/tags/);
      expect(text.match(/gh api [^\n]*git\/refs"/g)).toHaveLength(1);
    });

    it('never puts an event field into a script: untrusted text reaches the shell only through env', () => {
      for (const script of scripts) expect(script).not.toContain('${{');
      // The body and the head branch are untrusted; the body only reaches the one step that parses it.
      expect(tagJob.env?.['HEAD_REF']).toBe('${{ github.event.pull_request.head.ref }}');
      expect(tagJob.env).not.toHaveProperty('PR_BODY');
      const holders = steps.filter(step => step.env?.['PR_BODY'] === '${{ github.event.pull_request.body }}');
      expect(holders.map(step => step.id)).toEqual(['base']);
      // No title anywhere.
      expect(tagCode).not.toContain('pull_request.title');
    });

    it('runs the steps in order: head branch, Base line, version file, first parent, tag, dispatch, and the comment last', () => {
      expect(steps.map(step => step.id)).toEqual(['head', 'base', 'version', 'parent', 'tag', 'start', 'comment']);
      expect(steps[steps.length - 1]?.if).toBe('failure()');
      expect(steps.slice(0, -1).every(step => step.if === undefined)).toBe(true);
    });

    it('has a step for each check that fails with an error annotation and a non-zero exit', () => {
      for (const id of ['head', 'base', 'version', 'parent', 'tag', 'start']) {
        const script = steps.find(step => step.id === id)?.run ?? '';
        expect(script, id).toContain('set -euo pipefail');
        expect(script, id).toContain('refuse ');
        expect(script, id).toContain('exit 1');
        expect(script, id).toContain('::error::');
      }
    });

    it('checks the head branch with the strict version regex, and the Base line with a strict 40-hex regex', () => {
      const head = steps.find(step => step.id === 'head')?.run ?? '';
      // No leading zero in any part: each is 0 or starts with 1-9.
      expect(head).toContain('^release/v((0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*))$');
      const base = steps.find(step => step.id === 'base')?.run ?? '';
      expect(base).toContain("^Base: ([0-9a-f]{40})$");
      expect(base).toContain("'^Base: '");
    });

    it('compares the Base commit with the first parent of the merge commit and fails when they differ', () => {
      const parent = steps.find(step => step.id === 'parent')?.run ?? '';
      expect(parent).toMatch(/if \[ "\$parent" != "\$BASE_SHA" \]; then\s+refuse /);
      expect(parent).toContain('sdlc release candidate');
      expect(steps.find(step => step.id === 'parent')?.env?.['BASE_SHA']).toBe('${{ steps.base.outputs.base }}');
    });

    it('refuses a tag that exists at another commit, without moving it, and a branch of the same name', () => {
      const script = steps.find(step => step.id === 'tag')?.run ?? '';
      expect(script).toContain('Reference already exists');
      expect(script).toContain('never moved');
      expect(script).toContain('a tag of the same name would be ambiguous');
      // The branch is looked up before the tag is created.
      expect(script.indexOf('git/ref/heads/')).toBeGreaterThan(-1);
      expect(script.indexOf('git/ref/heads/')).toBeLessThan(script.indexOf('git/refs"'));
      expect(script).toContain('HTTP 404');
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The scripts, run
// ---------------------------------------------------------------------------------------------------------------------

describe.skipIf(!hasBash || !hasJq)('release-tag.yml, run against a fake gh', () => {
  it('tags the merge commit and starts release.yml on the tag when everything agrees, with no comment', () => {
    const run = runJob(pullRequest());
    expect(run.results.map(result => result.status)).toEqual([0, 0, 0, 0, 0, 0]);
    expect(run.outputs['steps.head.outputs.version']).toBe('1.2.3');
    expect(run.outputs['steps.base.outputs.base']).toBe(BASE_SHA);
    const calls = run.calls.split('\n').filter(line => line !== '');
    expect(calls).toEqual([
      `gh api repos/${REPOSITORY}/contents/package.json?ref=${MERGE_SHA} --jq .content`,
      `gh api repos/${REPOSITORY}/commits/${MERGE_SHA} --jq .parents[0].sha`,
      `gh api repos/${REPOSITORY}/git/ref/heads/v1.2.3`,
      `gh api repos/${REPOSITORY}/git/refs -f ref=refs/tags/v1.2.3 -f sha=${MERGE_SHA}`,
      'gh workflow run release.yml --ref refs/tags/v1.2.3',
    ]);
    expect(tagged(run)).toBe(true);
    expect(commented(run)).toBe(false);
    expect(run.refusal).toBe('');
  });

  it.each([
    ['all zeros', '0.0.1'],
    ['two-digit parts', '10.20.30'],
    ['a zero minor and patch', '2.0.0'],
  ])('tags a version with %s', (_what, version) => {
    const run = runJob(pullRequest({ headRef: `release/v${version}` }), goodWorld({ packageJson: JSON.stringify({ version }) }));
    expect(run.results.map(result => result.status)).toEqual([0, 0, 0, 0, 0, 0]);
    expect(run.created).toContain(`ref=refs/tags/v${version} `);
    expect(run.calls).toContain(`gh workflow run release.yml --ref refs/tags/v${version}`);
  });

  describe('the head branch', () => {
    it.each([
      ['a prerelease version', 'release/v1.2.3-rc.1'],
      ['two parts', 'release/v1.2'],
      ['four parts', 'release/v1.2.3.4'],
      ['a path behind the version', 'release/v1.2.3/extra'],
      ['a suffix', 'release/v1.2.3x'],
      ['a prefix before release', 'Release/v1.2.3'],
      ['a capital V', 'release/V1.2.3'],
      ['a leading zero in the major part', 'release/v00.0.1'],
      ['a leading zero in the major part of 01.2.3', 'release/v01.2.3'],
      ['a leading zero in the minor part', 'release/v1.02.3'],
      ['a leading zero in the patch part', 'release/v1.2.03'],
      ['no digits', 'release/vNEXT'],
      ['a command substitution', 'release/v1.2.3$(touch pwned)'],
      ['a semicolon', 'release/v1.2.3;echo pwned'],
      ['a line break', 'release/v1.2.3\nrelease/v9.9.9'],
    ])('refuses %s: nothing is tagged, and the pull request is told', (_what, headRef) => {
      const run = runJob(pullRequest({ headRef }));
      expect(run.ran).toBe(true);
      expect(stepStatus(run, 'head')).toBe(1);
      expect(run.results.map(result => result.step)).toEqual(['head', 'comment']);
      expect(tagTried(run)).toBe(false);
      expect(dispatched(run)).toBe(false);
      expect(commented(run)).toBe(true);
      expect(run.refusal).toContain('release/v<major>.<minor>.<patch>');
      // The untrusted name is never echoed into the log or the comment.
      expect(run.results[0]?.output).toContain('::error::');
      expect(run.results.map(result => result.output).join('\n')).not.toContain('pwned');
    });

    it.each([
      ['no merge commit', ''],
      ['an upper-case sha', MERGE_SHA.toUpperCase()],
      ['a short sha', MERGE_SHA.slice(0, 7)],
      ['a 41-character sha', `${MERGE_SHA}0`],
      ['a sha with a path in it', `${MERGE_SHA.slice(0, 30)}/../x`],
    ])('refuses a pull request with %s as its merge commit: nothing is read, tagged or started', (_what, mergeSha) => {
      const run = runJob(pullRequest({ mergeSha }));
      expect(stepStatus(run, 'head')).toBe(1);
      expect(run.results.map(result => result.step)).toEqual(['head', 'comment']);
      expect(run.calls).not.toContain('contents/package.json');
      expect(tagTried(run)).toBe(false);
      expect(dispatched(run)).toBe(false);
      expect(commented(run)).toBe(true);
    });
  });

  describe('the Base line', () => {
    const body = (...lines: string[]): string => lines.join('\n');
    it.each([
      ['a missing Base line', body('Release: v1.2.3', 'Includes #1')],
      ['an empty body', ''],
      ['a short sha', body('Release: v1.2.3', 'Base: abc1234')],
      ['an upper-case sha', body('Base: ' + BASE_SHA.toUpperCase())],
      ['a 41-character sha', body('Base: ' + BASE_SHA + 'b')],
      ['text after the sha', body(`Base: ${BASE_SHA} (main)`)],
      ['an indented Base line', body(`  Base: ${BASE_SHA}`)],
      ['a Base line without the space', body(`Base:${BASE_SHA}`)],
      ['a Base line inside a quote', body(`> Base: ${BASE_SHA}`)],
      ['two Base lines that agree', body(`Base: ${BASE_SHA}`, `Base: ${BASE_SHA}`)],
      ['two Base lines that differ', body(`Base: ${BASE_SHA}`, `Base: ${MOVED_SHA}`)],
      ['one good and one malformed Base line', body(`Base: ${BASE_SHA}`, 'Base: later')],
      ['a Base line that is not a sha', body('Base: main')],
    ])('refuses %s: nothing is tagged, and the pull request is told', (_what, text) => {
      const run = runJob(pullRequest({ body: text }));
      expect(stepStatus(run, 'base')).toBe(1);
      expect(run.results.map(result => result.step)).toEqual(['head', 'base', 'comment']);
      expect(tagTried(run)).toBe(false);
      expect(dispatched(run)).toBe(false);
      expect(commented(run)).toBe(true);
      expect(run.refusal).toContain('Base');
    });

    it.each([
      ['Unix line ends', body('Release: v1.2.3', `Base: ${BASE_SHA}`, 'Includes #1')],
      ['Windows line ends, as a body edited on the web has', body('Release: v1.2.3', `Base: ${BASE_SHA}`, 'Includes #1').replaceAll('\n', '\r\n')],
      ['the Base line last, without a final line end', body('Release: v1.2.3', `Base: ${BASE_SHA}`)],
      ['other text with Base in the middle of a line', body('Release: v1.2.3', `Base: ${BASE_SHA}`, 'The Base: of the notes is not a line start')],
    ])('takes the sha from %s', (_what, text) => {
      const run = runJob(pullRequest({ body: text }));
      expect(stepStatus(run, 'base')).toBe(0);
      expect(run.outputs['steps.base.outputs.base']).toBe(BASE_SHA);
      expect(tagged(run)).toBe(true);
    });
  });

  describe('the version file at the merge commit', () => {
    it.each([
      ['another version', '{"version":"1.2.4"}'],
      ['a prerelease of the same version', '{"version":"1.2.3-rc.1"}'],
      ['no version', '{"name":"kit"}'],
      ['a version that is not a string', '{"version":123}'],
      ['text that is not JSON', 'version = 1.2.3'],
    ])('refuses %s: nothing is tagged, and the pull request is told', (_what, packageJson) => {
      const run = runJob(pullRequest(), goodWorld({ packageJson }));
      expect(stepStatus(run, 'version')).toBe(1);
      expect(run.results.map(result => result.step)).toEqual(['head', 'base', 'version', 'comment']);
      expect(tagTried(run)).toBe(false);
      expect(dispatched(run)).toBe(false);
      expect(commented(run)).toBe(true);
      expect(run.refusal).toContain('package.json');
    });

    it('refuses when package.json cannot be read at the merge commit', () => {
      const run = runJob(pullRequest(), goodWorld({ packageJson: undefined }));
      expect(stepStatus(run, 'version')).toBe(1);
      expect(tagTried(run)).toBe(false);
      expect(commented(run)).toBe(true);
    });

    it('reads the version at the merge commit, not at the head of the pull request', () => {
      const run = runJob(pullRequest());
      expect(run.calls).toContain(`contents/package.json?ref=${MERGE_SHA}`);
    });
  });

  describe('a stale candidate: the merge commit does not sit on the recorded Base', () => {
    it('creates no tag and starts nothing, comments that the owner should have sdlc release candidate re-run, and fails', () => {
      const run = runJob(pullRequest(), goodWorld({ parent: MOVED_SHA }));
      expect(run.ran).toBe(true);
      expect(stepStatus(run, 'parent')).toBe(1);
      expect(run.results.map(result => result.step)).toEqual(['head', 'base', 'version', 'parent', 'comment']);
      expect(tagTried(run)).toBe(false);
      expect(dispatched(run)).toBe(false);
      expect(commented(run)).toBe(true);
      expect(run.refusal).toContain('sdlc release candidate');
      expect(run.refusal).toContain(BASE_SHA);
      expect(run.calls).toContain('body=');
      expect(run.calls).toContain('The release tag job');
      expect(run.calls).toContain('https://github.example/acme/kit/actions/runs/4242');
    });

    it('fails the job, so the run is red: the failing step is the last before the comment', () => {
      const run = runJob(pullRequest(), goodWorld({ parent: MOVED_SHA }));
      expect(run.results.filter(result => result.status !== 0).map(result => result.step)).toEqual(['parent']);
    });

    it('refuses when the merge commit cannot be read', () => {
      const run = runJob(pullRequest(), goodWorld({ parent: undefined }));
      expect(stepStatus(run, 'parent')).toBe(1);
      expect(tagTried(run)).toBe(false);
      expect(commented(run)).toBe(true);
    });

    it('still tags when the merge commit sits on the Base, whatever else the pull request says', () => {
      const run = runJob(pullRequest(), goodWorld({ parent: BASE_SHA }));
      expect(tagged(run)).toBe(true);
    });
  });

  describe('the tag and the dispatch', () => {
    it('refuses a tag that exists at another commit: it is not moved, the release is not started, and the pull request is told', () => {
      const run = runJob(pullRequest(), goodWorld({ tag: 'exists', tagSha: MOVED_SHA }));
      expect(stepStatus(run, 'tag')).toBe(1);
      expect(run.results.map(result => result.step)).toEqual(['head', 'base', 'version', 'parent', 'tag', 'comment']);
      expect(tagged(run)).toBe(false);
      expect(dispatched(run)).toBe(false);
      expect(commented(run)).toBe(true);
      expect(run.refusal).toContain('v1.2.3 already exists');
      expect(run.refusal).toContain('never moved');
      // It read the tag, and wrote nothing else.
      expect(run.calls).toContain(`gh api repos/${REPOSITORY}/git/ref/tags/v1.2.3 --jq .object.sha`);
    });

    it('refuses a tag that exists when the commit it points at cannot be read: it is not moved and nothing is started', () => {
      const run = runJob(pullRequest(), goodWorld({ tag: 'exists', tagSha: undefined }));
      expect(stepStatus(run, 'tag')).toBe(1);
      expect(tagged(run)).toBe(false);
      expect(dispatched(run)).toBe(false);
      expect(commented(run)).toBe(true);
      expect(run.refusal).toContain('never moved');
    });

    describe('a retry after an earlier run of the same merge made the tag', () => {
      it('goes on to the dispatch when the tag already points at the merge commit, without touching the tag, and without a comment', () => {
        const run = runJob(pullRequest(), goodWorld({ tag: 'exists', tagSha: MERGE_SHA }));
        expect(run.results.map(result => result.status)).toEqual([0, 0, 0, 0, 0, 0]);
        expect(run.results.map(result => result.step)).toEqual(['head', 'base', 'version', 'parent', 'tag', 'start']);
        // The create was tried and refused; the tag was not written again, and nothing was moved.
        expect(tagged(run)).toBe(false);
        expect(dispatched(run)).toBe(true);
        expect(run.calls).toContain('gh workflow run release.yml --ref refs/tags/v1.2.3');
        expect(commented(run)).toBe(false);
        expect(run.refusal).toBe('');
      });

      it('still refuses an existing tag at the merge commit of another pull request', () => {
        const run = runJob(pullRequest({ mergeSha: MOVED_SHA }), goodWorld({ tag: 'exists', tagSha: MERGE_SHA, parent: BASE_SHA }));
        expect(stepStatus(run, 'tag')).toBe(1);
        expect(dispatched(run)).toBe(false);
        expect(commented(run)).toBe(true);
      });
    });

    describe('a branch named like the tag', () => {
      it('refuses: nothing is created or started, and the pull request is told why', () => {
        const run = runJob(pullRequest(), goodWorld({ branch: 'exists' }));
        expect(stepStatus(run, 'tag')).toBe(1);
        expect(run.results.map(result => result.step)).toEqual(['head', 'base', 'version', 'parent', 'tag', 'comment']);
        expect(tagTried(run)).toBe(false);
        expect(dispatched(run)).toBe(false);
        expect(commented(run)).toBe(true);
        expect(run.refusal).toContain('A branch named v1.2.3 exists; a tag of the same name would be ambiguous');
      });

      it('refuses when the lookup fails for any reason but a 404: it cannot tell that there is none', () => {
        const run = runJob(pullRequest(), goodWorld({ branch: 'fails' }));
        expect(stepStatus(run, 'tag')).toBe(1);
        expect(tagTried(run)).toBe(false);
        expect(dispatched(run)).toBe(false);
        expect(commented(run)).toBe(true);
        expect(run.refusal).toContain('could not be checked');
      });

      it('is looked up before the tag is created, and a 404 lets the job go on', () => {
        const run = runJob(pullRequest(), goodWorld({ branch: 'absent' }));
        const calls = run.calls.split('\n');
        const branchAt = calls.findIndex(call => call.includes('git/ref/heads/v1.2.3'));
        const createAt = calls.findIndex(call => call.includes('git/refs -f'));
        expect(branchAt).toBeGreaterThan(-1);
        expect(createAt).toBeGreaterThan(branchAt);
        expect(tagged(run)).toBe(true);
      });
    });

    it('fails, and says so, when GitHub refuses the tag for another reason', () => {
      const run = runJob(pullRequest(), goodWorld({ tag: 'fails' }));
      expect(stepStatus(run, 'tag')).toBe(1);
      expect(dispatched(run)).toBe(false);
      expect(commented(run)).toBe(true);
      expect(run.refusal).toContain('could not be created');
      expect(run.refusal).not.toContain('already exists');
      // The existing-tag path (which reads the tag) was not taken.
      expect(run.calls).not.toContain('git/ref/tags/');
    });

    it('fails, and names the command that starts the release, when the dispatch fails after the tag was made', () => {
      const run = runJob(pullRequest(), goodWorld({ dispatch: 'fails' }));
      expect(tagged(run)).toBe(true);
      expect(stepStatus(run, 'start')).toBe(1);
      expect(commented(run)).toBe(true);
      expect(run.refusal).toContain('gh workflow run release.yml --ref refs/tags/v1.2.3');
    });

    it('starts release.yml on the full tag ref, never on a bare name that a branch could take', () => {
      const run = runJob(pullRequest());
      expect(run.calls).toContain('gh workflow run release.yml --ref refs/tags/v1.2.3');
      expect(run.calls).not.toMatch(/--ref (?!refs\/tags\/)/);
    });
  });

  describe('the comment', () => {
    it('says why, with the reason the failing step left and a link to the run, and runs only after a failure', () => {
      const run = runJob(pullRequest({ headRef: 'release/v1.2.3-rc.1' }));
      expect(run.results[run.results.length - 1]?.step).toBe('comment');
      expect(run.calls).toContain(`gh api repos/${REPOSITORY}/issues/${PR_NUMBER}/comments -f body=`);
      expect(run.calls).toContain(run.refusal.trim());
    });

    it('is not posted when nothing failed', () => {
      expect(commented(runJob(pullRequest()))).toBe(false);
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// release.yml and the docs
// ---------------------------------------------------------------------------------------------------------------------

describe('release.yml', () => {
  it('still starts on a pushed v* tag, and now also on a workflow_dispatch, which release-tag.yml sends on the tag', () => {
    const on = release.on as { push?: { tags?: string[] } } & Record<string, unknown>;
    expect(on.push?.tags).toEqual(['v*']);
    expect(Object.keys(on).sort()).toEqual(['push', 'workflow_dispatch']);
    expect(releaseText).toMatch(/^on:\n {2}push:\n {4}tags: \['v\*'\]\n {2}workflow_dispatch:\n/m);
  });

  // The header comment as running text: the leading `# ` of each line gone and the line breaks closed up.
  const header = (releaseText.split('\nname: release')[0] ?? '').replace(/^# ?/gm, '').replace(/\s+/g, ' ');

  it('explains the dispatch in its header comment, and that the tag check is a safety net, not access control', () => {
    expect(header).toContain('release-tag.yml');
    expect(header).toContain('workflow_dispatch');
    expect(header).toContain('refs/tags/v<version>');
    expect(header).toContain('safety net against a run on the wrong ref, not access control');
    // What decides who may publish instead.
    expect(header).toContain("`npm` environment's deployment rule (tags `v*`)");
    expect(header).toContain('npm trusted-publisher entry naming that environment');
    expect(header).toContain("repository's tag rules");
    // The tag check is not presented as the thing that stops a run on a branch.
    expect(header).not.toMatch(/fails the tag check/);
  });

  it('keeps its three jobs, and no job reads the event: a dispatch run sees the same ref a pushed tag gives', () => {
    expect(Object.keys(release.jobs).sort()).toEqual(['github-release', 'publish', 'test']);
    // The jobs read the tag from GITHUB_REF_NAME and GITHUB_REF_TYPE, which a dispatch on a tag ref sets as a push does.
    const body = releaseText.slice(releaseText.indexOf('\njobs:'));
    expect(body).toContain('GITHUB_REF_NAME');
    expect(body).not.toMatch(/github\.event|event_name|github\.ref\b|github\.head_ref|github\.ref_type/);
    expect(release.permissions).toEqual({ contents: 'read' });
  });

  it('runs publish and github-release in the environment npm, and the test job (which runs repository code) in none', () => {
    expect(release.jobs['publish']?.environment).toBe('npm');
    expect(release.jobs['github-release']?.environment).toBe('npm');
    expect(release.jobs['test']?.environment).toBeUndefined();
    // id-token: write is still on publish only, and contents: write on github-release only.
    expect(release.jobs['publish']?.permissions).toEqual({ contents: 'read', 'id-token': 'write' });
    expect(release.jobs['github-release']?.permissions).toEqual({ contents: 'write' });
  });

  describe('the tag check of the test job', () => {
    const check = (release.jobs['test']?.steps ?? []).find(step => step.name === 'Check the tag matches package.json');
    const script = check?.run ?? '';

    it('refuses unless the ref type is tag, read from the env var GitHub sets, before it runs anything else', () => {
      expect(script).toContain('"${GITHUB_REF_TYPE}" != "tag"');
      expect(script).not.toContain('${{');
      expect(script.indexOf('GITHUB_REF_TYPE')).toBeGreaterThan(-1);
      expect(script.indexOf('GITHUB_REF_TYPE')).toBeLessThan(script.indexOf('node '));
      expect(script).toContain('does not match package.json');
    });

    it.skipIf(!hasBash)('fails with an error annotation on a branch, even one named like the version, before it reads package.json', () => {
      const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script], {
        // No node on this PATH: a run that got past the ref type check would end with status 127, not 1.
        env: { PATH: '/usr/bin:/bin', GITHUB_REF_TYPE: 'branch', GITHUB_REF_NAME: 'v1.2.3' },
        cwd: tmpdir(),
        encoding: 'utf8',
      });
      expect(result.status).toBe(1);
      expect(`${result.stdout}${result.stderr}`).toContain('::error::');
      expect(`${result.stdout}${result.stderr}`).not.toContain('does not match package.json');
    });
  });
});

describe('CONTRIBUTING.md "Later releases"', () => {
  const contributing = read('CONTRIBUTING.md');
  const start = contributing.indexOf('### Later releases');
  const rest = contributing.slice(start + 1);
  const section = start === -1 ? '' : contributing.slice(start, start + 1 + (rest.search(/^### /m) === -1 ? rest.length : rest.search(/^### /m)));

  it('describes the batched path: plan, candidate, the owner merges the release PR, then the tag and the release', () => {
    expect(section).toContain('sdlc release plan');
    expect(section).toContain('sdlc release candidate');
    expect(section).toContain('release-tag.yml');
    expect(section).toMatch(/owner merges/);
    expect(section).toContain('workflow_dispatch');
  });

  it('keeps the manual tag as the fallback', () => {
    expect(section).toMatch(/push a `v\*` tag|pushed tag|push the tag/);
    expect(section).toContain('package.json');
  });

  it('names the open check and the fallback token the owner would store, which this change does not configure', () => {
    expect(section).toContain('trusted publishing');
    expect(section).toContain('SDLC_RELEASE_TOKEN');
    expect(section).toMatch(/not configured/);
  });

  it('says what the tag job refuses, and that nothing is tagged then', () => {
    expect(section).toContain('Base:');
    expect(section).toContain('first parent');
    expect(section).toMatch(/nothing is tagged/i);
    expect(section).toMatch(/branch named `v<version>`/);
  });

  it('says how to recover when the dispatch fails after the tag was made', () => {
    expect(section).toContain('re-run the failed job');
    expect(section).toContain('gh workflow run release.yml --ref refs/tags/v<version>');
  });

  describe('the owner setup before the first batched release', () => {
    const at = section.indexOf('Owner setup before the first batched release');
    const setup = at === -1 ? '' : section.slice(at);

    it('is there, and says the tag check is a safety net and not access control', () => {
      expect(at).toBeGreaterThan(-1);
      expect(setup).toMatch(/safety net/);
      expect(setup).toMatch(/not access control/);
    });

    it.each([
      ['the environment npm with the deployment rule on tags v*', ['environment `npm`', 'selected tags', '`v*`', 'required reviewer']],
      ['the npm trusted publisher re-registered with the environment', ['trusted publisher', 'environment `npm`', 'npm trust github']],
      ['a ruleset that blocks updating and deleting v* tags', ['ruleset', 'updating and deleting', '`v*`']],
      ['a protected main that requires a review', ['protected `main`', 'requires a review']],
    ])('lists %s', (_what, terms) => {
      for (const term of terms) expect(setup, term).toContain(term);
    });

    it('is a numbered list of four, followed by the open check and the SDLC_RELEASE_TOKEN fallback, which stay', () => {
      expect(setup.match(/^\d\. /gm)).toHaveLength(4);
      expect(setup).toContain('SDLC_RELEASE_TOKEN');
      expect(setup).toContain('`workflow_dispatch` run of `release.yml`');
    });
  });
});

describe('CHANGELOG.md', () => {
  it('has an [Unreleased] line for the tag workflow', () => {
    const changelog = read('CHANGELOG.md');
    const unreleased = changelog.slice(changelog.indexOf('## [Unreleased]'), changelog.indexOf('\n## [', changelog.indexOf('## [Unreleased]') + 1));
    expect(unreleased).toContain('release-tag.yml');
    expect(unreleased).toContain('(#44)');
  });

  it('says that release.yml now runs publish and github-release in the environment npm and only on a tag', () => {
    const changelog = read('CHANGELOG.md');
    const unreleased = changelog.slice(changelog.indexOf('## [Unreleased]'), changelog.indexOf('\n## [', changelog.indexOf('## [Unreleased]') + 1));
    expect(unreleased).toContain('environment `npm`');
    expect(unreleased).toContain('refs/tags/v<version>');
    expect(unreleased).not.toContain('gains a `workflow_dispatch` trigger and nothing else');
  });
});
