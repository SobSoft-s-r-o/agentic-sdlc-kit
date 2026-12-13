import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/schema.js';
import { readMergeSettings } from '../../src/github/mergeSettings.js';
import { GitHubTracker } from '../../src/github/githubTracker.js';
import { fakeGh, type FakeGh, type FakeGhStep } from '../support/fakeGh.js';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '../fixtures');
/** valid.yaml: repo acme/shop, org project acme #7, default branch main. */
const cfg = loadConfig(join(FIXTURES, 'config/valid.yaml'));

const ok = (match: string[], stdout: string): FakeGhStep => ({ match, stdout });
const failing = (match: string[], stderr: string): FakeGhStep => ({ match, code: 1, stderr });

function trackerFor(script: FakeGhStep[]): { run: FakeGh; tracker: GitHubTracker } {
  const run = fakeGh(script);
  return { run, tracker: new GitHubTracker(run, cfg) };
}

const HEAD = 'c'.repeat(40);

describe('GitHubTracker.listPrFiles', () => {
  const filesList = ['api', '--paginate', 'repos/acme/shop/pulls/12/files?per_page=100'];
  const prRead = (changedFiles: number | undefined): FakeGhStep =>
    ok(['api', 'repos/acme/shop/pulls/12'], JSON.stringify({ number: 12, ...(changedFiles !== undefined && { changed_files: changedFiles }) }));

  it('lists every changed path and the old path of a rename, once each, in GitHub order', async () => {
    const files = [{ filename: 'src/x.tf', previous_filename: 'infra/x.tf', status: 'renamed' }, { filename: 'a.ts' }];
    const { run, tracker } = trackerFor([ok(filesList, JSON.stringify(files)), prRead(2)]);

    expect(await tracker.listPrFiles(12)).toEqual(['src/x.tf', 'infra/x.tf', 'a.ts']);
    expect(run.calls).toEqual([filesList, ['api', 'repos/acme/shop/pulls/12']]);
  });

  it('does not list a path twice when a rename moves out of a path that another entry also names', async () => {
    const files = [{ filename: 'b.ts', previous_filename: 'a.ts', status: 'renamed' }, { filename: 'a.ts' }];
    const { tracker } = trackerFor([ok(filesList, JSON.stringify(files)), prRead(2)]);

    expect(await tracker.listPrFiles(12)).toEqual(['b.ts', 'a.ts']);
  });

  it('pages, whether gh prints one array per page or one stitched array', async () => {
    const first = Array.from({ length: 100 }, (_, i) => ({ filename: `f${i}.ts` }));
    const second = Array.from({ length: 5 }, (_, i) => ({ filename: `g${i}.ts` }));
    const expected = [...first, ...second].map(f => f.filename);

    const perPage = trackerFor([ok(filesList, `${JSON.stringify(first)}${JSON.stringify(second)}`), prRead(105)]);
    expect(await perPage.tracker.listPrFiles(12)).toEqual(expected);

    const stitched = trackerFor([ok(filesList, JSON.stringify([...first, ...second])), prRead(105)]);
    expect(await stitched.tracker.listPrFiles(12)).toEqual(expected);
  });

  it('rejects when GitHub lists fewer files than the PR has: the 3,000 files its list stops at', async () => {
    const files = Array.from({ length: 3000 }, (_, i) => ({ filename: `f${i}.ts` }));
    const { tracker } = trackerFor([ok(filesList, JSON.stringify(files)), prRead(3001)]);

    await expect(tracker.listPrFiles(12)).rejects.toThrow(
      'GitHub listed 3000 of 3001 files of PR #12; refusing to judge the PR on a part',
    );
  });

  it('counts a rename as one entry when it compares the list with the PR', async () => {
    const files = [{ filename: 'src/x.tf', previous_filename: 'infra/x.tf', status: 'renamed' }];
    const { tracker } = trackerFor([ok(filesList, JSON.stringify(files)), prRead(1)]);

    expect(await tracker.listPrFiles(12)).toEqual(['src/x.tf', 'infra/x.tf']);
  });

  it('rejects when GitHub does not say how many files the PR has', async () => {
    const { tracker } = trackerFor([ok(filesList, JSON.stringify([{ filename: 'a.ts' }])), prRead(undefined)]);

    await expect(tracker.listPrFiles(12)).rejects.toThrow(/did not return changed_files of PR #12/);
  });

  it('rejects an entry that has no filename rather than judging the PR on the rest', async () => {
    const { tracker } = trackerFor([ok(filesList, JSON.stringify([{ filename: 'a.ts' }, { status: 'added' }])), prRead(2)]);

    await expect(tracker.listPrFiles(12)).rejects.toThrow(/no filename/);
  });

  it('rejects when the list cannot be read', async () => {
    const { tracker } = trackerFor([failing(filesList, 'gh: Not Found (HTTP 404)')]);

    await expect(tracker.listPrFiles(12)).rejects.toThrow(/HTTP 404/);
  });
});

describe('GitHubTracker.getMergeSettings', () => {
  const REPO = ['api', 'repos/acme/shop'];
  const BRANCH = ['api', 'repos/acme/shop/branches/main'];
  const PROTECTION = ['api', 'repos/acme/shop/branches/main/protection/required_status_checks'];
  const RULES = ['api', 'repos/acme/shop/rules/branches/main'];
  const repoAnswer = (extra: Record<string, unknown> = {}) =>
    JSON.stringify({ allow_auto_merge: true, allow_merge_commit: false, allow_squash_merge: true, allow_rebase_merge: true, ...extra });

  it('reads the repository, the branch, its protection and its rulesets', async () => {
    const { run, tracker } = trackerFor([
      ok(REPO, repoAnswer()),
      ok(BRANCH, JSON.stringify({ protected: true })),
      failing(PROTECTION, 'gh: Forbidden (HTTP 403)'),
      ok(RULES, '[]'),
    ]);

    expect(await tracker.getMergeSettings()).toEqual({
      allowAutoMerge: true,
      mergeMethods: ['squash', 'rebase'],
      branchProtected: true,
      requiredChecks: 0,
      unreadable: ['branch protection (HTTP 403)'],
    });
    expect(run.calls).toEqual([REPO, BRANCH, PROTECTION, RULES]);
  });

  it("keeps the repository's default branch as GitHub names it, and leaves it out when the answer has none", async () => {
    const named = trackerFor([
      ok(REPO, repoAnswer({ default_branch: 'trunk' })),
      ok(BRANCH, JSON.stringify({ protected: true })),
      ok(PROTECTION, JSON.stringify({ contexts: ['ci'] })),
      ok(RULES, '[]'),
    ]);
    expect((await named.tracker.getMergeSettings()).defaultBranch).toBe('trunk');

    const unnamed = trackerFor([
      ok(REPO, repoAnswer({ default_branch: '' })),
      ok(BRANCH, JSON.stringify({ protected: true })),
      ok(PROTECTION, JSON.stringify({ contexts: ['ci'] })),
      ok(RULES, '[]'),
    ]);
    expect(await unnamed.tracker.getMergeSettings()).not.toHaveProperty('defaultBranch');
    expect(named.run.calls).toHaveLength(4);
  });

  it('counts the distinct names among the required contexts and checks of the branch protection', async () => {
    const { tracker } = trackerFor([
      ok(REPO, repoAnswer()),
      ok(BRANCH, JSON.stringify({ protected: true })),
      ok(PROTECTION, JSON.stringify({ strict: true, contexts: ['ci'], checks: [{ context: 'ci' }, { context: 'lint' }] })),
      ok(RULES, '[]'),
    ]);

    const settings = await tracker.getMergeSettings();

    expect(settings.requiredChecks).toBe(2);
    expect(settings.unreadable).toEqual([]);
  });

  it('counts no required checks for a branch protection that answers 404, and the checks of a rulesets rule', async () => {
    const { tracker } = trackerFor([
      ok(REPO, repoAnswer()),
      ok(BRANCH, JSON.stringify({ protected: true })),
      failing(PROTECTION, 'gh: Required status checks not enabled (HTTP 404)'),
      ok(
        RULES,
        JSON.stringify([
          { type: 'pull_request', parameters: { required_approving_review_count: 1 } },
          { type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'ci' }] } },
        ]),
      ),
    ]);

    const settings = await tracker.getMergeSettings();

    expect(settings.requiredChecks).toBe(1);
    expect(settings.unreadable).toEqual([]);
  });

  it('takes the larger count when the protection and the rulesets both require checks, and sums the rulesets', async () => {
    const rules = [
      { type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'ci' }, { context: 'lint' }] } },
      { type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'e2e' }] } },
    ];
    const { tracker } = trackerFor([
      ok(REPO, repoAnswer()),
      ok(BRANCH, JSON.stringify({ protected: true })),
      ok(PROTECTION, JSON.stringify({ contexts: ['ci'] })),
      ok(RULES, JSON.stringify(rules)),
    ]);

    expect((await tracker.getMergeSettings()).requiredChecks).toBe(3);
  });

  it('leaves the required checks undefined when neither source could be read, and says so', async () => {
    const { tracker } = trackerFor([
      ok(REPO, repoAnswer()),
      ok(BRANCH, JSON.stringify({ protected: true })),
      failing(PROTECTION, 'gh: Forbidden (HTTP 403)'),
      failing(RULES, 'gh: Not Found (HTTP 404)'),
    ]);

    const settings = await tracker.getMergeSettings();

    expect(settings.requiredChecks).toBeUndefined();
    expect(settings.unreadable).toEqual(['branch protection (HTTP 403)', 'rulesets (HTTP 404)']);
  });

  it('leaves a setting undefined that GitHub does not say, and never throws for a failed call', async () => {
    const { tracker } = trackerFor([
      failing(REPO, 'gh: Forbidden (HTTP 403)'),
      failing(BRANCH, 'gh: Server Error (HTTP 502)'),
      failing(PROTECTION, 'gh: Forbidden (HTTP 403)'),
      failing(RULES, 'gh: Forbidden (HTTP 403)'),
    ]);

    expect(await tracker.getMergeSettings()).toEqual({
      allowAutoMerge: undefined,
      mergeMethods: [],
      branchProtected: undefined,
      requiredChecks: undefined,
      unreadable: ['repository (HTTP 403)', 'branch (HTTP 502)', 'branch protection (HTTP 403)', 'rulesets (HTTP 403)'],
    });
  });

  it('treats a missing boolean of the repository as unreadable: a method it does not say is not allowed', async () => {
    const { tracker } = trackerFor([
      ok(REPO, JSON.stringify({ allow_merge_commit: true })),
      ok(BRANCH, JSON.stringify({})),
      ok(PROTECTION, JSON.stringify({ contexts: [] })),
      ok(RULES, '[]'),
    ]);

    const settings = await tracker.getMergeSettings();

    expect(settings.allowAutoMerge).toBeUndefined();
    expect(settings.mergeMethods).toEqual(['merge']);
    expect(settings.branchProtected).toBeUndefined();
    expect(settings.unreadable).toEqual([
      'repository (allow_auto_merge missing)',
      'repository (allow_squash_merge missing)',
      'repository (allow_rebase_merge missing)',
      'branch (protected missing)',
    ]);
  });

  it('encodes a branch name with a slash segment by segment', async () => {
    const run = fakeGh([
      ok(REPO, repoAnswer()),
      ok(['api', 'repos/acme/shop/branches/release/1.x'], JSON.stringify({ protected: false })),
      ok(['api', 'repos/acme/shop/branches/release/1.x/protection/required_status_checks'], '{}'),
      ok(['api', 'repos/acme/shop/rules/branches/release/1.x'], '[]'),
    ]);

    const settings = await readMergeSettings(run, 'acme/shop', 'release/1.x');

    expect(settings.branchProtected).toBe(false);
    expect(settings.requiredChecks).toBe(0);
  });

  it('does not swallow an error that is not a failed gh call', async () => {
    const run = fakeGh([]);

    await expect(readMergeSettings(run, 'acme/shop', 'main')).rejects.toThrow(/unexpected gh call/);
  });
});

describe('GitHubTracker.enableAutoMerge', () => {
  const PR_ID = ['pr', 'view', '12', '--repo', 'acme/shop', '--json', 'id'];
  const GRAPHQL = ['api', 'graphql', '--input', '-'];
  const idStep = ok(PR_ID, JSON.stringify({ id: 'PR_node12' }));
  const graphqlOk = (data: unknown): FakeGhStep => ok(GRAPHQL, JSON.stringify({ data }));
  const graphqlError = (message: string): FakeGhStep => ok(GRAPHQL, JSON.stringify({ errors: [{ message }] }));
  const sent = (run: FakeGh, index: number): { query: string; variables: { input: Record<string, unknown> } } =>
    JSON.parse(run.inputs[index] as string);

  it('enables auto-merge for the checked head and the merge method, and says so', async () => {
    const { run, tracker } = trackerFor([
      idStep,
      graphqlOk({ enablePullRequestAutoMerge: { pullRequest: { id: 'PR_node12' } } }),
    ]);

    const outcome = await tracker.enableAutoMerge(12, { expectedHeadOid: HEAD, mergeMethod: 'squash' });

    expect(outcome).toBe('enabled');
    expect(run.calls).toEqual([PR_ID, GRAPHQL]);
    const request = sent(run, 1);
    expect(request.query).toContain('enablePullRequestAutoMerge');
    expect(request.variables.input).toEqual({ pullRequestId: 'PR_node12', expectedHeadOid: HEAD, mergeMethod: 'SQUASH' });
  });

  it.each([
    ['merge', 'MERGE'],
    ['squash', 'SQUASH'],
    ['rebase', 'REBASE'],
  ] as const)('names the %s method %s to GitHub', async (method, name) => {
    const { run, tracker } = trackerFor([idStep, graphqlOk({ enablePullRequestAutoMerge: {} })]);

    await tracker.enableAutoMerge(12, { expectedHeadOid: HEAD, mergeMethod: method });

    expect(sent(run, 1).variables.input.mergeMethod).toBe(name);
  });

  it('merges now, for the same head, when GitHub says the PR is in clean status', async () => {
    const { run, tracker } = trackerFor([
      idStep,
      graphqlError('Pull request Pull request is in clean status'),
      graphqlOk({ mergePullRequest: { pullRequest: { id: 'PR_node12', merged: true } } }),
    ]);

    const outcome = await tracker.enableAutoMerge(12, { expectedHeadOid: HEAD, mergeMethod: 'squash' });

    expect(outcome).toBe('merged');
    expect(run.calls).toEqual([PR_ID, GRAPHQL, GRAPHQL]);
    const merge = sent(run, 2);
    expect(merge.query).toContain('mergePullRequest');
    expect(merge.query).not.toContain('enablePullRequestAutoMerge');
    expect(merge.variables.input).toEqual({ pullRequestId: 'PR_node12', expectedHeadOid: HEAD, mergeMethod: 'SQUASH' });
  });

  it('rejects any other GraphQL error and does not merge', async () => {
    const { run, tracker } = trackerFor([idStep, graphqlError('Head branch was modified. Review and try the merge again.')]);

    await expect(tracker.enableAutoMerge(12, { expectedHeadOid: HEAD, mergeMethod: 'merge' })).rejects.toThrow(/Head branch was modified/);
    expect(run.calls).toHaveLength(2);
  });

  it('rejects when the immediate merge is refused too', async () => {
    const { tracker } = trackerFor([
      idStep,
      graphqlError('Pull request is in clean status'),
      graphqlError('Required status check "ci" is expected.'),
    ]);

    await expect(tracker.enableAutoMerge(12, { expectedHeadOid: HEAD, mergeMethod: 'merge' })).rejects.toThrow(/Required status check/);
  });

  it('merges now when gh itself fails with the clean status text, as it does for a GraphQL error: a non-zero exit and the message on stderr', async () => {
    const { run, tracker } = trackerFor([
      idStep,
      failing(GRAPHQL, 'gh: Pull request Pull request is in clean status'),
      graphqlOk({ mergePullRequest: { pullRequest: { id: 'PR_node12', merged: true } } }),
    ]);

    const outcome = await tracker.enableAutoMerge(12, { expectedHeadOid: HEAD, mergeMethod: 'squash' });

    expect(outcome).toBe('merged');
    expect(run.calls).toEqual([PR_ID, GRAPHQL, GRAPHQL]);
    expect(sent(run, 1).query).toContain('enablePullRequestAutoMerge');
    expect(sent(run, 2).query).toContain('mergePullRequest');
    expect(sent(run, 2).variables.input).toEqual({ pullRequestId: 'PR_node12', expectedHeadOid: HEAD, mergeMethod: 'SQUASH' });
  });

  it.each([
    ['an empty head', ''],
    ['an undefined head', undefined],
    ['a null head', null],
    ['a head of another length', 'c'.repeat(39)],
    ['a head that is not hexadecimal', 'g'.repeat(40)],
    ['a head with text around it', ` ${HEAD}`],
  ])('refuses %s before it makes any gh call, as a mutation without the head guard would merge whatever the PR is at', async (_name, head) => {
    const { run, tracker } = trackerFor([]);

    await expect(
      tracker.enableAutoMerge(12, { expectedHeadOid: head as unknown as string, mergeMethod: 'squash' }),
    ).rejects.toThrow(/expectedHeadOid/);
    expect(run.calls).toEqual([]);
  });

  it('accepts a head in upper case, as GitHub does', async () => {
    const { tracker } = trackerFor([idStep, graphqlOk({ enablePullRequestAutoMerge: {} })]);

    expect(await tracker.enableAutoMerge(12, { expectedHeadOid: 'C'.repeat(40), mergeMethod: 'squash' })).toBe('enabled');
  });

  it.each([
    ['an unknown method', 'fast-forward'],
    ['an undefined method', undefined],
    ['an empty method', ''],
    ['GitHub\'s own spelling', 'SQUASH'],
    ['a property of Object', 'toString'],
  ])('refuses %s before it makes any gh call, as GitHub would fall back to its default method', async (_name, method) => {
    const { run, tracker } = trackerFor([]);

    await expect(
      tracker.enableAutoMerge(12, { expectedHeadOid: HEAD, mergeMethod: method as unknown as 'squash' }),
    ).rejects.toThrow(/mergeMethod/);
    expect(run.calls).toEqual([]);
  });

  it('rejects when GitHub does not return the node id of the PR, and sends no mutation', async () => {
    const { run, tracker } = trackerFor([ok(PR_ID, JSON.stringify({}))]);

    await expect(tracker.enableAutoMerge(12, { expectedHeadOid: HEAD, mergeMethod: 'merge' })).rejects.toThrow(/node id of PR #12/);
    expect(run.calls).toEqual([PR_ID]);
  });
});

describe('GitHubTracker.readDefaultBranchFile', () => {
  const route = 'repos/acme/shop/contents/sdlc.config.yaml?ref=main';
  const encoded = (text: string) => JSON.stringify({ type: 'file', encoding: 'base64', content: Buffer.from(text).toString('base64') });

  it('reads the file on the default branch through the contents API and decodes it', async () => {
    const { run, tracker } = trackerFor([ok(['api', route], encoded('merge_policy: owner_only\n'))]);

    expect(await tracker.readDefaultBranchFile('sdlc.config.yaml')).toBe('merge_policy: owner_only\n');
    expect(run.calls).toEqual([['api', route]]);
  });

  it('encodes each segment of the path and the branch', async () => {
    const { run, tracker } = trackerFor([ok(['api'], encoded('x'))]);

    await tracker.readDefaultBranchFile('a dir/b#c.yaml');
    expect(run.calls[0]).toEqual(['api', 'repos/acme/shop/contents/a%20dir/b%23c.yaml?ref=main']);
  });

  it('answers undefined when there is no such file (404)', async () => {
    const { tracker } = trackerFor([failing(['api', route], 'gh: Not Found (HTTP 404)')]);

    expect(await tracker.readDefaultBranchFile('sdlc.config.yaml')).toBeUndefined();
  });

  it('rejects on any other failure', async () => {
    const { tracker } = trackerFor([failing(['api', route], 'gh: Forbidden (HTTP 403)')]);

    await expect(tracker.readDefaultBranchFile('sdlc.config.yaml')).rejects.toThrow(/HTTP 403/);
  });

  it.each([
    ['a directory', JSON.stringify([{ name: 'x' }])],
    ['a file GitHub does not inline', JSON.stringify({ type: 'file', encoding: 'none', content: '' })],
    ['a symlink', JSON.stringify({ type: 'symlink', target: 'x' })],
  ])('rejects %s', async (_name, stdout) => {
    const { tracker } = trackerFor([ok(['api', route], stdout)]);

    await expect(tracker.readDefaultBranchFile('sdlc.config.yaml')).rejects.toThrow(
      'GitHub did not return sdlc.config.yaml on main as a file',
    );
  });
});
