import { describe, expect, it } from 'vitest';
import { loadConfigFromString, type Config } from '../../src/config/schema.js';
import { mergeSettingProblems } from '../../src/core/mergeGates.js';
import type { MergeSettings } from '../../src/core/types.js';
import type { Check, DoctorEnv } from '../../src/install/doctor.js';
import { checkAgentMerge, mergeSettingChecks } from '../../src/install/doctor/merge.js';
import { fakeGh, type FakeGh } from '../support/fakeGh.js';
import { mergeSettingsSteps, refused, repoAnswer } from '../support/mergeSettingsGh.js';

const HEADER = `version: 1
mode: observe
github: { repo: acme/shop, default_branch: main, project: { owner: acme, owner_type: org, number: 7 } }
owners: [shop-owner]
harnesses: [claude]
task_types: { enabled: [tooling, analysis] }
`;
const GREEN = 'quality_gate: [npm test]\nmerge_policy: agent_when_green\n';
const QUALITY = 'quality:\n  skip: ["docs/**"]\n';
const cfgOf = (extra: string): Config => loadConfigFromString(`${HEADER}${extra}`);

const NO_QUALITY = 'no quality block: sdlc gate run --task runs the whole quality_gate on every change';

/** A `DoctorEnv` of which only `run` matters: the merge checks read the repository settings and nothing else. */
const envOf = (run: FakeGh): DoctorEnv => ({ run }) as unknown as DoctorEnv;

const byId = (checks: Check[], id: string): Check => {
  const found = checks.find(check => check.id === id);
  if (found === undefined) throw new Error(`no check ${id}; have ${checks.map(c => c.id).join(', ')}`);
  return found;
};
const statuses = (checks: Check[]): Array<[string, string]> => checks.map(c => [c.id, c.status]);

const REPO = ['api', 'repos/acme/shop'];
const PROTECTION = ['api', 'repos/acme/shop/branches/main/protection/required_status_checks'];
const BRANCH = ['api', 'repos/acme/shop/branches/main'];
const RULES = ['api', 'repos/acme/shop/rules/branches/main'];

describe('checkAgentMerge', () => {
  it('reports the three GitHub settings ok and warns about the missing quality block, with four reads and no write', async () => {
    const gh = fakeGh(mergeSettingsSteps());
    const checks = await checkAgentMerge(envOf(gh), cfgOf(GREEN));

    expect(statuses(checks)).toEqual([
      ['merge.protection', 'ok'],
      ['merge.requiredChecks', 'ok'],
      ['merge.autoMerge', 'ok'],
      ['merge.quality', 'warn'],
    ]);
    expect(byId(checks, 'merge.quality').message).toBe(NO_QUALITY);
    expect(byId(checks, 'merge.quality').fix).toContain('quality');
    expect(byId(checks, 'merge.protection').message).toContain('"main"');
    expect(byId(checks, 'merge.requiredChecks').message).toContain('1');
    expect(gh.calls).toEqual([REPO, BRANCH, PROTECTION, RULES]);
    expect(gh.calls.every(call => call[0] === 'api' && !call.includes('-X') && !call.includes('--input'))).toBe(true);
  });

  it('is ok on the quality check when the config has a quality block', async () => {
    const checks = await checkAgentMerge(envOf(fakeGh(mergeSettingsSteps())), cfgOf(`${GREEN}${QUALITY}`));

    expect(byId(checks, 'merge.quality').status).toBe('ok');
    expect(byId(checks, 'merge.quality').message).not.toBe(NO_QUALITY);
    expect(byId(checks, 'merge.quality').fix).toBeUndefined();
  });

  it('fails merge.requiredChecks with the gate text when the branch protection cannot be read and no ruleset requires a check', async () => {
    const gh = fakeGh(mergeSettingsSteps({ protection: refused(PROTECTION, 403) }));
    const checks = await checkAgentMerge(envOf(gh), cfgOf(`${GREEN}${QUALITY}`));

    const check = byId(checks, 'merge.requiredChecks');
    expect(check.status).toBe('fail');
    expect(check.message).toContain('cannot confirm a required status check');
    expect(check.message).toContain('branch protection (HTTP 403)');
    expect(check.fix).toContain('status check');
    expect(byId(checks, 'merge.protection').status).toBe('ok');
    expect(byId(checks, 'merge.autoMerge').status).toBe('ok');
  });

  it('fails merge.requiredChecks when the branch protection and the rulesets show no required check', async () => {
    const gh = fakeGh(mergeSettingsSteps({ protection: refused(PROTECTION, 404, 'Not Found') }));
    const checks = await checkAgentMerge(envOf(gh), cfgOf(GREEN));

    expect(byId(checks, 'merge.requiredChecks')).toMatchObject({ status: 'fail', message: '"main" has no required status check, so auto-merge would merge at once' });
  });

  it('counts the checks of a ruleset', async () => {
    const rules = { match: RULES, stdout: JSON.stringify([{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'ci' }] } }]) };
    const gh = fakeGh(mergeSettingsSteps({ protection: refused(PROTECTION, 404, 'Not Found'), rules }));

    expect(byId(await checkAgentMerge(envOf(gh), cfgOf(GREEN)), 'merge.requiredChecks').status).toBe('ok');
  });

  it('fails merge.autoMerge when "Allow auto-merge" is off', async () => {
    const gh = fakeGh(mergeSettingsSteps({ repo: { match: REPO, stdout: JSON.stringify(repoAnswer({ allow_auto_merge: false })) } }));
    const checks = await checkAgentMerge(envOf(gh), cfgOf(GREEN));

    const check = byId(checks, 'merge.autoMerge');
    expect(check.status).toBe('fail');
    expect(check.message).toBe('"Allow auto-merge" is off in the repository settings');
    expect(check.fix).toContain('Allow auto-merge');
    expect(byId(checks, 'merge.protection').status).toBe('ok');
    expect(byId(checks, 'merge.requiredChecks').status).toBe('ok');
  });

  it('files "the repository allows no merge method" under merge.autoMerge, next to the auto-merge setting', async () => {
    const none = repoAnswer({ allow_squash_merge: false });
    const gh = fakeGh(mergeSettingsSteps({ repo: { match: REPO, stdout: JSON.stringify(none) } }));
    const checks = await checkAgentMerge(envOf(gh), cfgOf(GREEN));

    expect(byId(checks, 'merge.autoMerge')).toMatchObject({ status: 'fail', message: 'the repository allows no merge method' });
    expect(statuses(checks).filter(([, status]) => status === 'fail')).toEqual([['merge.autoMerge', 'fail']]);
  });

  it('names both problems of merge.autoMerge in one line', async () => {
    const both = repoAnswer({ allow_auto_merge: false, allow_squash_merge: false });
    const gh = fakeGh(mergeSettingsSteps({ repo: { match: REPO, stdout: JSON.stringify(both) } }));
    const check = byId(await checkAgentMerge(envOf(gh), cfgOf(GREEN)), 'merge.autoMerge');

    expect(check.message).toBe('"Allow auto-merge" is off in the repository settings; the repository allows no merge method');
  });

  it('fails merge.protection when the default branch is not protected', async () => {
    const gh = fakeGh(mergeSettingsSteps({ branch: { match: BRANCH, stdout: JSON.stringify({ protected: false }) } }));
    const check = byId(await checkAgentMerge(envOf(gh), cfgOf(GREEN)), 'merge.protection');

    expect(check).toMatchObject({ status: 'fail', message: '"main" is not protected' });
    expect(check.fix).toContain('main');
  });

  it('fails every setting it could not read, naming why, and never writes', async () => {
    const gh = fakeGh(
      mergeSettingsSteps({
        repo: refused(REPO, 403),
        branch: refused(BRANCH, 502, 'Server Error'),
        protection: refused(PROTECTION, 403),
        rules: refused(RULES, 403),
      }),
    );
    const checks = await checkAgentMerge(envOf(gh), cfgOf(GREEN));

    expect(statuses(checks).slice(0, 3)).toEqual([
      ['merge.protection', 'fail'],
      ['merge.requiredChecks', 'fail'],
      ['merge.autoMerge', 'fail'],
    ]);
    expect(byId(checks, 'merge.protection').message).toContain('cannot confirm that "main" is protected (branch (HTTP 502))');
    expect(byId(checks, 'merge.requiredChecks').message).toContain('branch protection (HTTP 403), rulesets (HTTP 403)');
    expect(byId(checks, 'merge.autoMerge').message).toContain('cannot read "Allow auto-merge" from the repository settings');
    expect(gh.calls).toHaveLength(4);
  });

  it('reads the default branch of the config', async () => {
    const release = loadConfigFromString(`${HEADER}${GREEN}`.replace('default_branch: main', 'default_branch: release/1.x'));
    const gh = fakeGh(mergeSettingsSteps({}, 'acme/shop', 'release/1.x'));
    const checks = await checkAgentMerge(envOf(gh), release);

    expect(byId(checks, 'merge.protection').message).toContain('"release/1.x"');
    expect(gh.calls[1]).toEqual(['api', 'repos/acme/shop/branches/release/1.x']);
  });

  it('says "not checked" for the three GitHub settings when gh cannot be used, reads nothing, and still checks the quality block', async () => {
    const gh = fakeGh([]);
    const checks = await checkAgentMerge(envOf(gh), cfgOf(GREEN), 'gh auth status did not succeed');

    expect(statuses(checks)).toEqual([
      ['merge.protection', 'warn'],
      ['merge.requiredChecks', 'warn'],
      ['merge.autoMerge', 'warn'],
      ['merge.quality', 'warn'],
    ]);
    for (const id of ['merge.protection', 'merge.requiredChecks', 'merge.autoMerge']) {
      expect(byId(checks, id).message).toBe('not checked: gh auth status did not succeed');
    }
    expect(byId(checks, 'merge.quality').message).toBe(NO_QUALITY);
    expect(gh.calls).toEqual([]);
  });

  it('turns an error that is not a failed gh call into a failure of each GitHub setting, in one line', async () => {
    const checks = await checkAgentMerge(envOf(fakeGh([])), cfgOf(`${GREEN}${QUALITY}`));

    for (const id of ['merge.protection', 'merge.requiredChecks', 'merge.autoMerge']) {
      expect(byId(checks, id).status).toBe('fail');
      expect(byId(checks, id).message).toContain('unexpected gh call #1');
      expect(byId(checks, id).message).not.toContain('\n');
    }
    expect(byId(checks, 'merge.quality').status).toBe('ok');
  });
});

describe('mergeSettingChecks', () => {
  const READY: MergeSettings = { allowAutoMerge: true, mergeMethods: ['squash'], branchProtected: true, requiredChecks: 2, unreadable: [] };

  it('is ok on all three when the settings leave nothing to fix', () => {
    const checks = mergeSettingChecks(READY, 'main');

    expect(statuses(checks)).toEqual([
      ['merge.protection', 'ok'],
      ['merge.requiredChecks', 'ok'],
      ['merge.autoMerge', 'ok'],
    ]);
    expect(byId(checks, 'merge.requiredChecks').message).toContain('2');
    expect(byId(checks, 'merge.autoMerge').message).toContain('squash');
  });

  it('hands every problem of mergeSettingProblems to exactly one check, under the id of its setting, whatever the settings are', () => {
    const idOf: Array<[RegExp, string]> = [
      [/protected/, 'merge.protection'],
      [/required status check/, 'merge.requiredChecks'],
      [/auto-merge|merge method/, 'merge.autoMerge'],
    ];
    const unreadable = ['branch (HTTP 403)', 'branch protection (HTTP 403)', 'rulesets (HTTP 404)', 'repository (HTTP 403)'];
    let combinations = 0;
    for (const branchProtected of [true, false, undefined]) {
      for (const requiredChecks of [undefined, 0, 2]) {
        for (const allowAutoMerge of [true, false, undefined]) {
          for (const mergeMethods of [[], ['squash']] as const) {
            for (const reasons of [[], unreadable]) {
              const settings: MergeSettings = { allowAutoMerge, mergeMethods: [...mergeMethods], branchProtected, requiredChecks, unreadable: reasons };
              const problems = mergeSettingProblems(settings, 'main');
              const checks = mergeSettingChecks(settings, 'main');
              combinations += 1;

              expect(checks.map(c => c.id)).toEqual(['merge.protection', 'merge.requiredChecks', 'merge.autoMerge']);
              for (const problem of problems) {
                const owners = checks.filter(check => check.status === 'fail' && check.message.includes(problem));
                expect(owners.map(c => c.id), problem).toHaveLength(1);
                expect(owners[0]!.id, problem).toBe(idOf.find(([pattern]) => pattern.test(problem.split(' (')[0]!))![1]);
              }
              // A check fails only for a problem, and an ok check is a setting with none.
              const failing = checks.filter(check => check.status === 'fail');
              expect(failing.length === 0).toBe(problems.length === 0);
              expect(failing.map(check => check.message.split('; ').length).reduce((a, b) => a + b, 0)).toBe(problems.length);
            }
          }
        }
      }
    }
    expect(combinations).toBe(3 * 3 * 3 * 2 * 2);
  });

  it('shows no control character of an error line GitHub printed', () => {
    const settings: MergeSettings = { ...READY, requiredChecks: undefined, unreadable: ['branch protection (\u001b[31mHTTP\u0007 403)'] };
    const check = byId(mergeSettingChecks(settings, 'main'), 'merge.requiredChecks');

    expect(check.status).toBe('fail');
    expect(check.message).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    expect(check.message).toContain('HTTP');
  });

  it('is not confused by a branch whose name contains words of another problem', () => {
    const branch = 'required status check "x" is protected';
    const settings: MergeSettings = { ...READY, branchProtected: false, requiredChecks: 0, unreadable: [] };
    const checks = mergeSettingChecks(settings, branch);

    expect(byId(checks, 'merge.protection').message).toBe(`"${branch}" is not protected`);
    expect(byId(checks, 'merge.requiredChecks').message).toBe(`"${branch}" has no required status check, so auto-merge would merge at once`);
    expect(byId(checks, 'merge.autoMerge').status).toBe('ok');
  });
});
