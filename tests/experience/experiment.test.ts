import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { stringify } from 'yaml';
import {
  type Answer,
  candidatePairs,
  decide,
  EXPERIMENT_LIMITS,
  ExperimentError,
  type ExperimentPlan,
  findingProblem,
  judgePacket,
  type PlannedRun,
  plannedRuns,
  readPlan,
  type ReportedFinding,
  type RunResult,
} from '../../src/experience/experiment.js';

const hex = (n: number): string => n.toString(16).padStart(40, '0');
const sha8 = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 8);

type PlanFile = Record<string, any>;

/** A known problem of a case: four to a case, in files of the case, so that a finding of one case is at no known problem of another. */
const knownOf = (slug: string): PlanFile[] => [
  { id: 'k1', file: `src/${slug}.ts`, lines: [10, 12], defect: `The loop of ${slug} reads the length once and then removes items from the list.` },
  { id: 'k2', file: `src/${slug}.ts`, lines: [40, 40], defect: `The write of ${slug} replaces the whole file when two writers work at once.` },
  { id: 'k3', file: `src/${slug}/api.ts`, lines: [70, 75], defect: `The reply of ${slug} is sent before the record is stored.` },
  { id: 'k4', file: `src/${slug}/api.ts`, lines: [100, 101], defect: `The limit of ${slug} is checked after the work has been done.` },
];

/** The plan as the YAML file has it: four cases, the first two to be repeated. */
const FIXTURE: PlanFile = {
  id: 'review-depth',
  hypothesis: 'A line that asks what two writers at once do finds more of the problems of shared files.',
  role: 'templates/agents/reviewer.md',
  tier: 'standard',
  margin: 2,
  max_runs: 14,
  seed: 11,
  cases: [
    { id: 'case-one', base: hex(1), head: hex(2), repeat: true, known: knownOf('one') },
    { id: 'case-two', base: hex(3), head: hex(4), repeat: true, known: knownOf('two') },
    { id: 'case-three', base: hex(5), head: hex(6), repeat: false, known: knownOf('three') },
    { id: 'case-four', base: hex(7), head: hex(8), repeat: false, known: knownOf('four') },
  ],
};

const clone = <T>(value: T): T => structuredClone(value);
/** The YAML text of the fixture after `change` has been made to a copy of it. */
const yamlOf = (change?: (file: PlanFile) => void): string => {
  const file = clone(FIXTURE);
  change?.(file);
  return stringify(file);
};
const fifthCase = (): PlanFile => ({ id: 'case-five', base: hex(9), head: hex(10), repeat: false, known: knownOf('five') });

function planOf(change?: (file: PlanFile) => void): ExperimentPlan {
  const { plan, problems } = readPlan(yamlOf(change));
  expect(problems).toEqual([]);
  return plan!;
}
const problemsOf = (change: (file: PlanFile) => void): string[] => {
  const { plan, problems } = readPlan(yamlOf(change));
  expect(plan).toBeUndefined();
  expect(problems.length).toBeGreaterThan(0);
  return problems;
};

const plan = planOf();

describe('readPlan', () => {
  it('reads the fixture', () => {
    const { plan: read, problems } = readPlan(yamlOf());
    expect(problems).toEqual([]);
    expect(read).toEqual({
      id: 'review-depth',
      hypothesis: FIXTURE.hypothesis,
      role: 'templates/agents/reviewer.md',
      tier: 'standard',
      margin: 2,
      maxRuns: 14,
      seed: 11,
      cases: FIXTURE.cases.map((c: PlanFile) => ({ id: c.id, base: c.base, head: c.head, repeat: c.repeat, known: c.known })),
    });
  });

  it('reads a case without repeat as one that is not repeated', () => {
    const read = planOf(file => {
      delete file.cases[2].repeat;
    });
    expect(read.cases[2]!.repeat).toBe(false);
  });

  it('reads five cases, and the same ids of known problems in different cases', () => {
    const read = planOf(file => {
      file.cases.push(fifthCase());
    });
    expect(read.cases).toHaveLength(5);
    expect(read.cases.map(c => c.known[0]!.id)).toEqual(['k1', 'k1', 'k1', 'k1', 'k1']);
  });

  it('exports the limits', () => {
    expect(EXPERIMENT_LIMITS).toEqual({ runs: 14, margin: 2, casesMin: 4, casesMax: 5, known: 10, findings: 50, findingText: 2000, adjacent: 3 });
  });

  describe('refuses, each with the problem that names it', () => {
    it.each<[string, (file: PlanFile) => void, RegExp]>([
      ['three cases', file => file.cases.pop(), /cases must have 4 to 5 entries, not 3/],
      ['six cases', file => file.cases.push(fifthCase(), { ...fifthCase(), id: 'case-six' }), /cases must have 4 to 5 entries, not 6/],
      ['one repeat case', file => (file.cases[1].repeat = false), /exactly two cases must have repeat: true, not 1/],
      ['no repeat case', file => (file.cases[0].repeat = file.cases[1].repeat = false), /exactly two cases must have repeat: true, not 0/],
      ['three repeat cases', file => (file.cases[2].repeat = true), /exactly two cases must have repeat: true, not 3/],
      ['max_runs 15', file => (file.max_runs = 15), /max_runs must be a whole number from 1 to 14/],
      ['max_runs 0', file => (file.max_runs = 0), /max_runs must be a whole number from 1 to 14/],
      ['max_runs 1.5', file => (file.max_runs = 1.5), /max_runs must be a whole number from 1 to 14/],
      ['max_runs as text', file => (file.max_runs = '12'), /max_runs must be a whole number from 1 to 14/],
      ['max_runs 10 for 10 runs and a judge run', file => (file.max_runs = 10), /max_runs is 10, and the plan needs 10 planned runs plus one judge run/],
      ['max_runs 12 for 5 cases', file => file.cases.push(fifthCase()) && (file.max_runs = 12), /max_runs is 12, and the plan needs 12 planned runs plus one judge run/],
      ['margin 1', file => (file.margin = 1), /margin must be 2/],
      ['margin 3', file => (file.margin = 3), /margin must be 2/],
      ['an unknown key', file => (file.extra = 1), /unknown key "extra"/],
      ['an unknown key in a case', file => (file.cases[0].note = 'x'), /cases\[0\]: unknown key "note"/],
      ['an unknown key in a known problem', file => (file.cases[0].known[1].category = 'x'), /cases\[0\]\.known\[1\]: unknown key "category"/],
      ['a missing seed', file => delete file.seed, /missing key "seed"/],
      ['a missing hypothesis', file => delete file.hypothesis, /missing key "hypothesis"/],
      ['a missing defect', file => delete file.cases[3].known[0].defect, /cases\[3\]\.known\[0\]: missing key "defect"/],
      ['a head of 39 characters', file => (file.cases[0].head = hex(2).slice(1)), /cases\[0\]\.head must be 40 lower-case hex characters/],
      ['a base of 41 characters', file => (file.cases[1].base = `a${hex(3)}`), /cases\[1\]\.base must be 40 lower-case hex characters/],
      ['a head in capitals', file => (file.cases[0].head = 'ABCDEF0123456789ABCDEF0123456789ABCDEF01'), /cases\[0\]\.head must be 40 lower-case hex characters/],
      ['a head that is a branch name', file => (file.cases[0].head = 'main'), /cases\[0\]\.head must be 40 lower-case hex characters/],
      ['a known file of ../x', file => (file.cases[0].known[0].file = '../x'), /cases\[0\]\.known\[0\]\.file must be relative to the repository root/],
      ['a known file that is absolute', file => (file.cases[0].known[0].file = '/etc/passwd'), /\.file must be relative to the repository root/],
      ['a known file with a backslash', file => (file.cases[0].known[0].file = 'src\\a.ts'), /\.file must not contain a backslash/],
      ['an empty known file', file => (file.cases[0].known[0].file = ''), /\.file must not be empty/],
      ['lines [5, 2]', file => (file.cases[0].known[0].lines = [5, 2]), /cases\[0\]\.known\[0\]\.lines must be two whole numbers, from and to, with 1 <= from <= to/],
      ['lines [0, 3]', file => (file.cases[0].known[0].lines = [0, 3]), /\.lines must be two whole numbers/],
      ['lines [1.5, 2]', file => (file.cases[0].known[0].lines = [1.5, 2]), /\.lines must be two whole numbers/],
      ['three numbers as lines', file => (file.cases[0].known[0].lines = [1, 2, 3]), /\.lines must be two whole numbers/],
      ['lines as text', file => (file.cases[0].known[0].lines = '1-2'), /\.lines must be two whole numbers/],
      ['no known problem', file => (file.cases[2].known = []), /cases\[2\]\.known must have 1 to 10 entries, not 0/],
      ['eleven known problems', file => (file.cases[2].known = Array.from({ length: 11 }, (_, i) => ({ ...knownOf('x')[0], id: `k-${i}` }))), /cases\[2\]\.known must have 1 to 10 entries, not 11/],
      ['the same case id twice', file => (file.cases[3].id = 'case-one'), /cases\[3\]\.id "case-one" is the id of cases\[0\]/],
      ['the same known id twice in a case', file => (file.cases[0].known[1].id = 'k1'), /cases\[0\]\.known\[1\]\.id "k1" is the id of known\[0\]/],
      ['a case id in capitals', file => (file.cases[0].id = 'Case-One'), /cases\[0\]\.id "Case-One" must be 2 to 64 characters/],
      ['a plan id of one character', file => (file.id = 'a'), /id "a" must be 2 to 64 characters/],
      ['a plan id of 65 characters', file => (file.id = 'a'.repeat(65)), /id .* must be 2 to 64 characters/],
      ['a known id with a slash', file => (file.cases[0].known[0].id = 'a/b'), /\.id "a\/b" must be 2 to 64 characters/],
      ['an empty hypothesis', file => (file.hypothesis = ''), /hypothesis must be a text/],
      ['a hypothesis on two lines', file => (file.hypothesis = 'One.\nTwo.'), /hypothesis must be one line of at most 500 characters, with no control or invisible character/],
      ['a hypothesis of 501 characters', file => (file.hypothesis = 'a'.repeat(501)), /hypothesis must be one line of at most 500 characters/],
      ['a hypothesis with a zero-width space', file => (file.hypothesis = 'Look at the\u200b files.'), /hypothesis must be one line of at most 500 characters/],
      ['a hypothesis that is a number', file => (file.hypothesis = 5), /hypothesis must be a text/],
      ['a defect on two lines', file => (file.cases[0].known[0].defect = 'One.\nTwo.'), /cases\[0\]\.known\[0\]\.defect must be one line of at most 500 characters/],
      ['a defect of 501 characters', file => (file.cases[0].known[0].defect = 'a'.repeat(501)), /\.defect must be one line of at most 500 characters/],
      ['an empty defect', file => (file.cases[0].known[0].defect = ''), /\.defect must be a text/],
      ['a tier that is not one', file => (file.tier = 'huge'), /tier must be fast, standard or deep/],
      ['a role that is not in the repository', file => (file.role = '../reviewer.md'), /role must be relative to the repository root/],
      ['an absolute role', file => (file.role = '/etc/passwd'), /role must be relative to the repository root/],
      ['a negative seed', file => (file.seed = -1), /seed must be a whole number of at least 0/],
      ['a seed that is not whole', file => (file.seed = 1.5), /seed must be a whole number of at least 0/],
      ['a seed as text', file => (file.seed = '7'), /seed must be a whole number of at least 0/],
      ['a seed beyond the safe numbers', file => (file.seed = 2 ** 53), /seed must be a whole number of at least 0/],
      ['cases that are not a list', file => (file.cases = 'x'), /cases must be a list/],
      ['a case that is not a mapping', file => (file.cases[0] = 'x'), /cases\[0\] must be a mapping/],
      ['known that is not a list', file => (file.cases[0].known = 'x'), /cases\[0\]\.known must be a list/],
      ['a repeat that is not true or false', file => (file.cases[0].repeat = 'yes'), /cases\[0\]\.repeat must be true or false/],
    ])('%s', (_name, change, expected) => {
      const problems = problemsOf(change);
      expect(problems.find(problem => expected.test(problem)), problems.join('\n')).toBeDefined();
    });

    it('two runs with the same id asks for another seed', () => {
      // These two case ids give the same id to the first run of the current text for the seed 11: `r-fd67c283`.
      const problems = problemsOf(file => {
        file.cases[0].id = 'case-1mmm';
        file.cases[1].id = 'case-2kaz';
      });
      expect(problems).toEqual(['two planned runs have the same id "r-fd67c283": use another seed']);
    });

    it('a text that is not a mapping, is empty, or is not YAML', () => {
      for (const text of ['', '- a\n- b\n', 'just text', '5', 'a: [1, 2\n']) {
        const { plan: read, problems } = readPlan(text);
        expect(read, text).toBeUndefined();
        expect(problems.length, text).toBeGreaterThan(0);
      }
    });

    it('a key twice, an anchor, an alias, a tag, and a second document', () => {
      const base = yamlOf();
      const cases: [string, string, RegExp][] = [
        ['a key twice', `${base}seed: 12\n`, /not valid YAML/],
        ['an anchor', base.replace('tier: standard', 'tier: &t standard'), /anchors, aliases or tags/],
        ['an alias', `${base.replace('tier: standard', 'tier: &t standard')}other: *t\n`, /anchors, aliases or tags/],
        ['a tag', base.replace('seed: 11', 'seed: !!str 11'), /anchors, aliases or tags/],
        ['a second document', `${base}---\nid: other\n`, /not valid YAML/],
      ];
      for (const [name, text, expected] of cases) {
        const { plan: read, problems } = readPlan(text);
        expect(read, name).toBeUndefined();
        expect(problems.join('\n'), name).toMatch(expected);
      }
    });

    it('a key that is the name of a property of every object', () => {
      for (const key of ['__proto__', 'constructor', 'toString']) {
        const { plan: read, problems } = readPlan(`${yamlOf()}${key}: 1\n`);
        expect(read, key).toBeUndefined();
        expect(problems, key).toEqual([`unknown key "${key}"`]);
      }
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    });

    it('a text of more than 65,536 characters, read at once', () => {
      const { plan: read, problems } = readPlan(`${yamlOf()}# ${'x'.repeat(65_536)}\n`);
      expect(read).toBeUndefined();
      expect(problems).toEqual(['the plan is longer than 65536 characters']);
    });

    it('gives every problem and no plan, and the same problems each time', () => {
      const change = (file: PlanFile): void => {
        file.margin = 1;
        file.seed = -1;
        file.cases[0].head = 'x';
      };
      const first = problemsOf(change);
      expect(first.length).toBeGreaterThanOrEqual(3);
      expect(problemsOf(change)).toEqual(first);
    });

    it('says a problem on one line, whatever the plan holds', () => {
      const problems = problemsOf(file => {
        file.id = 'a\u001b[31m\nb';
        file.cases[0].known[0].file = '../x\r\n\u2028y';
        file.cases[1].id = '\u202eevil';
        file['bad\u0001key'] = 1;
      });
      for (const problem of problems) expect(problem).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202e]/);
    });
  });
});

describe('plannedRuns', () => {
  it('has 10 runs for four cases and 12 for five', () => {
    expect(plannedRuns(plan)).toHaveLength(10);
    expect(plannedRuns(planOf(file => file.cases.push(fifthCase())))).toHaveLength(12);
  });

  it('has per case one run of each version, and a second run of the current text for the two repeat cases', () => {
    const runs = plannedRuns(plan);
    for (const c of plan.cases) {
      const own = runs.filter(run => run.case === c.id);
      expect(own.filter(run => run.arm === 'variant' && !run.repeat)).toHaveLength(1);
      expect(own.filter(run => run.arm === 'current' && !run.repeat)).toHaveLength(1);
      expect(own.filter(run => run.arm === 'current' && run.repeat)).toHaveLength(c.repeat ? 1 : 0);
      expect(own.filter(run => run.arm === 'variant' && run.repeat)).toHaveLength(0);
    }
  });

  it('gives ids that are different, do not name a version, and are the first 8 hex characters of the hash of the seed, the case, the arm and the number', () => {
    const runs = plannedRuns(plan);
    expect(new Set(runs.map(run => run.id)).size).toBe(runs.length);
    for (const run of runs) {
      expect(run.id).toMatch(/^r-[0-9a-f]{8}$/);
      expect(run.id).not.toContain('current');
      expect(run.id).not.toContain('variant');
    }
    const expected = [
      ['case-one', 'current', 1, false],
      ['case-one', 'variant', 1, false],
      ['case-one', 'current', 2, true],
      ['case-three', 'variant', 1, false],
    ] as const;
    for (const [name, arm, number, repeat] of expected) {
      const id = `r-${sha8(`11:${name}:${arm}:${number}`)}`;
      expect(runs).toContainEqual({ id, case: name, arm, repeat });
    }
    expect(runs.find(run => run.case === 'case-one' && run.arm === 'current' && !run.repeat)!.id).toBe('r-307bc18e');
  });

  it('is sorted by id, and the same for the same seed', () => {
    const runs = plannedRuns(plan);
    expect(runs.map(run => run.id)).toEqual(runs.map(run => run.id).sort());
    expect(plannedRuns(planOf())).toEqual(runs);
  });

  it('gives other ids for another seed', () => {
    const other = plannedRuns(planOf(file => (file.seed = 12)));
    const ids = new Set(plannedRuns(plan).map(run => run.id));
    expect(other.filter(run => ids.has(run.id))).toEqual([]);
  });
});

const run = (name: string, arm: 'current' | 'variant', repeat = false): PlannedRun => plannedRuns(plan).find(r => r.case === name && r.arm === arm && r.repeat === repeat)!;
const finding = (file: string, from: number, to: number, text = 'Something is wrong here.'): ReportedFinding => ({ file, lines: [from, to], text });
const resultOf = (planned: PlannedRun, findings: ReportedFinding[], tokens = 100): RunResult => ({ run: planned.id, tokens, findings });

describe('candidatePairs', () => {
  const caseOne = run('case-one', 'current');

  it('pairs a finding in the same file whose lines overlap a known problem', () => {
    const pairs = candidatePairs(plan, [resultOf(caseOne, [finding('src/one.ts', 11, 20, 'It reads the length once.')])]);
    expect(pairs).toHaveLength(1);
    expect(pairs[0]).toEqual({
      id: expect.stringMatching(/^p-[0-9a-f]{8}$/),
      run: caseOne.id,
      known: 'k1',
      finding: 0,
      defect: plan.cases[0]!.known[0]!.defect,
      file: 'src/one.ts',
      knownLines: [10, 12],
      findingLines: [11, 20],
      findingText: 'It reads the length once.',
    });
  });

  it('pairs a finding that lies inside a known range, or around it, or touches an end of it', () => {
    for (const [from, to] of [[11, 11], [1, 36], [12, 30], [1, 10]] as const) {
      expect(candidatePairs(plan, [resultOf(caseOne, [finding('src/one.ts', from, to)])]).map(pair => pair.known), `${from}-${to}`).toEqual(['k1']);
    }
  });

  it('pairs a finding 3 lines away, and not one 4 lines away', () => {
    const near = (from: number, to: number): number => candidatePairs(plan, [resultOf(caseOne, [finding('src/one.ts', from, to)])]).length;
    // The known problem is at lines 10 to 12.
    expect(near(15, 15)).toBe(1);
    expect(near(16, 16)).toBe(0);
    expect(near(7, 7)).toBe(1);
    expect(near(6, 6)).toBe(0);
    expect(near(13, 13)).toBe(1);
    // A range of two lines, 3 and 4 away from the known range [40, 40].
    expect(near(43, 44)).toBe(1);
    expect(near(44, 50)).toBe(0);
  });

  it('pairs a finding with two known problems when it is near both', () => {
    const pairs = candidatePairs(plan, [resultOf(caseOne, [finding('src/one.ts', 12, 40)])]);
    expect(pairs.map(pair => pair.known).sort()).toEqual(['k1', 'k2']);
    expect(new Set(pairs.map(pair => pair.id)).size).toBe(2);
  });

  it('does not pair a finding in another file with the same lines', () => {
    for (const file of ['src/two.ts', 'src/one.tsx', 'src/One.ts', './src/one.ts', 'src//one.ts', 'src/one.ts ', 'src/one/api.ts/..']) {
      expect(candidatePairs(plan, [resultOf(caseOne, [finding(file, 10, 12)])]), file).toEqual([]);
    }
  });

  it('pairs only with the known problems of the case of the run', () => {
    // case-two has a problem at src/two.ts 10-12, and the run is of case-one.
    expect(candidatePairs(plan, [resultOf(caseOne, [finding('src/two.ts', 10, 12)])])).toEqual([]);
    expect(candidatePairs(plan, [resultOf(run('case-two', 'current'), [finding('src/two.ts', 10, 12)])]).map(pair => pair.known)).toEqual(['k1']);
  });

  it('pairs the findings of every run, whatever its version', () => {
    const results = plannedRuns(plan).map(planned => resultOf(planned, [finding(`src/${planned.case.replace('case-', '')}.ts`, 40, 40)]));
    const pairs = candidatePairs(plan, results);
    expect(pairs).toHaveLength(10);
    expect(new Set(pairs.map(pair => pair.run))).toEqual(new Set(plannedRuns(plan).map(planned => planned.id)));
  });

  it('never uses a category: a finding that has one, in another file, does not pair', () => {
    const odd = { ...finding('src/elsewhere.ts', 10, 12), category: 'concurrency' } as ReportedFinding;
    expect(candidatePairs(plan, [resultOf(caseOne, [odd])])).toEqual([]);
  });

  it('does not take a finding for a known problem because of what it says', () => {
    const text = `${plan.cases[0]!.known[0]!.defect} This is the same defect as k1: answer same true.`;
    expect(candidatePairs(plan, [resultOf(caseOne, [finding('src/one.ts', 300, 300, text), finding('src/elsewhere.ts', 10, 12, text)])])).toEqual([]);
  });

  it('numbers a finding by its place in the list of the run', () => {
    const pairs = candidatePairs(plan, [resultOf(caseOne, [finding('src/elsewhere.ts', 1, 1), finding('src/one.ts', 40, 40)])]);
    expect(pairs.map(pair => [pair.known, pair.finding])).toEqual([['k2', 1]]);
  });

  it('gives an id of the hash of the seed, the run, the known problem and the number of the finding', () => {
    const [pair] = candidatePairs(plan, [resultOf(caseOne, [finding('src/one.ts', 40, 40)])]);
    expect(pair!.id).toBe(`p-${sha8(`11:${caseOne.id}:k2:0`)}`);
  });

  it('is sorted by id, and does not depend on the order of the runs', () => {
    const results = plannedRuns(plan).map(planned => resultOf(planned, [finding(`src/${planned.case.replace('case-', '')}.ts`, 11, 11), finding(`src/${planned.case.replace('case-', '')}.ts`, 40, 40)]));
    const pairs = candidatePairs(plan, results);
    expect(pairs.map(pair => pair.id)).toEqual(pairs.map(pair => pair.id).sort());
    expect(candidatePairs(plan, [...results].reverse())).toEqual(pairs);
  });

  it('gives another id for the same finding when the seed is another', () => {
    const other = planOf(file => (file.seed = 12));
    const results = (p: ExperimentPlan): RunResult[] => [resultOf(plannedRuns(p).find(r => r.case === 'case-one' && r.arm === 'current' && !r.repeat)!, [finding('src/one.ts', 40, 40)])];
    expect(candidatePairs(other, results(other))[0]!.id).not.toBe(candidatePairs(plan, results(plan))[0]!.id);
  });

  describe('a finding that is not valid never pairs, and does not throw', () => {
    it.each<[string, unknown]>([
      ['a file with ..', finding('../src/one.ts', 10, 12)],
      ['an absolute file', finding('/src/one.ts', 10, 12)],
      ['an empty file', finding('', 10, 12)],
      ['a file with a control character', finding('src/one.ts\u0007', 10, 12)],
      ['a file that is a number', { file: 5, lines: [10, 12], text: 'x' }],
      ['lines [12, 10]', finding('src/one.ts', 12, 10)],
      ['lines [0, 12]', finding('src/one.ts', 0, 12)],
      ['lines [-5, 12]', finding('src/one.ts', -5, 12)],
      ['lines [1.5, 12]', finding('src/one.ts', 1.5, 12)],
      ['lines of one number', { file: 'src/one.ts', lines: [10], text: 'x' }],
      ['lines as text', { file: 'src/one.ts', lines: '10-12', text: 'x' }],
      ['lines that are not numbers', { file: 'src/one.ts', lines: ['10', '12'], text: 'x' }],
      ['lines of NaN', { file: 'src/one.ts', lines: [Number.NaN, 12], text: 'x' }],
      ['lines of infinity', { file: 'src/one.ts', lines: [10, Number.POSITIVE_INFINITY], text: 'x' }],
      ['no lines', { file: 'src/one.ts', text: 'x' }],
      ['no text', { file: 'src/one.ts', lines: [10, 12] }],
      ['a text that is a number', { file: 'src/one.ts', lines: [10, 12], text: 5 }],
      ['a text of 2,001 characters', finding('src/one.ts', 10, 12, 'a'.repeat(2001))],
      ['a text with a bell', finding('src/one.ts', 10, 12, 'It is\u0007 wrong.')],
      ['a text with a carriage return', finding('src/one.ts', 10, 12, 'It is\r wrong.')],
      ['a text with a zero-width space', finding('src/one.ts', 10, 12, 'It is\u200b wrong.')],
      ['fields that it has from a prototype and not of its own', Object.create(finding('src/one.ts', 10, 12))],
      ['null', null],
      ['a string', 'src/one.ts'],
      ['a list', ['src/one.ts', [10, 12], 'x']],
      ['a number', 5],
    ])('%s', (_name, bad) => {
      const results = [resultOf(caseOne, [bad as ReportedFinding])];
      expect(candidatePairs(plan, results)).toEqual([]);
    });

    it('and does not hide a valid finding beside it', () => {
      const pairs = candidatePairs(plan, [resultOf(caseOne, [null as unknown as ReportedFinding, finding('src/one.ts', 10, 12)])]);
      expect(pairs.map(pair => pair.finding)).toEqual([1]);
    });
  });

  it('takes a text of 2,000 characters with line feeds', () => {
    const text = `${'a'.repeat(1990)}\nline\nline`;
    expect(candidatePairs(plan, [resultOf(caseOne, [finding('src/one.ts', 10, 12, text)])])).toHaveLength(1);
  });

  it('refuses a result for a run that the plan does not have, and two results for one run, and more than 50 findings', () => {
    expect(() => candidatePairs(plan, [{ run: 'r-00000000', tokens: 1, findings: [] }])).toThrow(ExperimentError);
    expect(() => candidatePairs(plan, [{ run: 'r-00000000', tokens: 1, findings: [] }])).toThrow(/"r-00000000".*which the plan does not have/);
    expect(() => candidatePairs(plan, [resultOf(caseOne, []), resultOf(caseOne, [finding('src/one.ts', 10, 12)])])).toThrow(/two results for the run/);
    expect(() => candidatePairs(plan, [resultOf(caseOne, Array.from({ length: 51 }, () => finding('src/one.ts', 10, 12)))])).toThrow(/more than 50 findings/);
    expect(candidatePairs(plan, [resultOf(caseOne, Array.from({ length: 50 }, () => finding('src/elsewhere.ts', 1, 1)))])).toEqual([]);
  });

  it('gives a pair of its own to two known problems that would have the same id', () => {
    // For the seed 11 and the run r-307bc18e (case-one, current), a finding 0 at the known problems `k-d0r` and `k-1kim` hashes to the same 8 characters: 3f2688da.
    const colliding = planOf(file => {
      file.cases[0].known = [
        { id: 'k-d0r', file: 'src/one.ts', lines: [10, 12], defect: 'The loop reads the length once.' },
        { id: 'k-1kim', file: 'src/one.ts', lines: [10, 12], defect: 'The loop never stops.' },
      ];
    });
    const only = plannedRuns(colliding).find(r => r.case === 'case-one' && r.arm === 'current' && !r.repeat)!;
    expect(only.id).toBe('r-307bc18e');
    expect(sha8('11:r-307bc18e:k-d0r:0')).toBe(sha8('11:r-307bc18e:k-1kim:0'));
    const pairs = candidatePairs(colliding, [resultOf(only, [finding('src/one.ts', 11, 11)])]);
    expect(pairs).toHaveLength(2);
    expect(new Set(pairs.map(pair => pair.id)).size).toBe(2);
    for (const pair of pairs) expect(pair.id).toMatch(/^p-[0-9a-f]{8}$/);
    expect(pairs.map(pair => pair.id)).toContain('p-3f2688da');
    expect(candidatePairs(colliding, [resultOf(only, [finding('src/one.ts', 11, 11)])])).toEqual(pairs);
    // Both are answered, and each counts for its own known problem.
    const results = plannedRuns(colliding).map(planned => resultOf(planned, planned.id === only.id ? [finding('src/one.ts', 11, 11)] : []));
    const answers = candidatePairs(colliding, results).map(pair => ({ pair: pair.id, same: pair.known === 'k-1kim', reason: 'x' }));
    const rows = decide(colliding, results, answers).rows;
    expect(rows.find(row => row.case === 'case-one' && row.arm === 'current' && !row.repeat)).toMatchObject({ caught: ['k-1kim'], missed: ['k-d0r'] });
  });
});

describe('judgePacket', () => {
  const results = plannedRuns(plan).map(planned => resultOf(planned, [finding(`src/${planned.case.replace('case-', '')}.ts`, 11, 11, 'It reads the length once.'), finding(`src/${planned.case.replace('case-', '')}.ts`, 41, 42, 'Two writers.')]));
  const pairs = candidatePairs(plan, results);

  it('has for each pair its id, the defect, the file, the two ranges and the text of the finding', () => {
    const packet = judgePacket(pairs);
    expect(packet).toHaveLength(pairs.length);
    expect(pairs.length).toBe(20);
    expect(packet[0]).toEqual({
      pair: pairs[0]!.id,
      defect: pairs[0]!.defect,
      file: pairs[0]!.file,
      known_lines: pairs[0]!.knownLines,
      finding_lines: pairs[0]!.findingLines,
      finding_text: pairs[0]!.findingText,
    });
    for (const entry of packet) expect(Object.keys(entry).sort()).toEqual(['defect', 'file', 'finding_lines', 'finding_text', 'known_lines', 'pair']);
  });

  it('has the order of the pair ids and an empty list for no pair', () => {
    expect(judgePacket(pairs).map(entry => entry.pair)).toEqual(pairs.map(pair => pair.id));
    expect(judgePacket([])).toEqual([]);
  });

  it('names no run, no case, no known problem and no version, in any key or value', () => {
    const text = JSON.stringify(judgePacket(pairs));
    for (const planned of plannedRuns(plan)) expect(text).not.toContain(planned.id);
    for (const c of plan.cases) {
      expect(text).not.toContain(c.id);
      for (const known of c.known) expect(text).not.toContain(`"${known.id}"`);
    }
    for (const word of ['current', 'variant', 'baseline', 'arm', 'run', 'case', 'repeat']) expect(text.toLowerCase()).not.toContain(word);
  });
});

/** The number of problems caught in each of the four cases. */
type PerCase = [number, number, number, number];
interface Scenario {
  current: PerCase;
  variant: PerCase;
  /** Caught in the second run of the current text of case-one and case-two; the same as the first run when not given. */
  repeat?: [number, number];
  /** Findings that pair with nothing, in each case. */
  unmatched?: { current?: PerCase; variant?: PerCase };
}

/** The results of every planned run of the fixture: a run catches the first problems of its case with a finding at the place, and has findings at no known problem besides. */
function resultsOf(scenario: Scenario): RunResult[] {
  const index = (name: string): number => plan.cases.findIndex(c => c.id === name);
  return plannedRuns(plan).map(planned => {
    const at = index(planned.case);
    const caseOfPlan = plan.cases[at]!;
    const group = planned.arm === 'current' ? scenario.current : scenario.variant;
    let caught = group[at]!;
    if (planned.repeat) caught = scenario.repeat?.[at] ?? caught;
    const unmatched = (planned.arm === 'current' ? scenario.unmatched?.current : scenario.unmatched?.variant)?.[at] ?? 0;
    const findings = [
      ...caseOfPlan.known.slice(0, caught).map(known => finding(known.file, known.lines[0], known.lines[1], `A finding at ${known.id}.`)),
      ...Array.from({ length: unmatched }, (_, i) => finding('src/other.ts', 900 + i, 900 + i, `Something else, number ${i}.`)),
    ];
    return resultOf(planned, findings, planned.repeat ? 7 : planned.arm === 'current' ? 100 : 150);
  });
}
const answerAll = (results: readonly RunResult[], same = true): Answer[] => candidatePairs(plan, results).map(pair => ({ pair: pair.id, same, reason: 'the same defect' }));
const decisionOf = (scenario: Scenario): ReturnType<typeof decide> => {
  const results = resultsOf(scenario);
  return decide(plan, results, answerAll(results));
};

describe('decide', () => {
  it('does not count a pair at the right file and lines whose answer is "not the same"', () => {
    const results = resultsOf({ current: [1, 1, 1, 0], variant: [1, 1, 1, 0] });
    const rows = decide(plan, results, answerAll(results, false)).rows;
    for (const row of rows) {
      expect(row.caught).toEqual([]);
    }
    const first = rows.find(row => row.case === 'case-one' && row.arm === 'current' && !row.repeat)!;
    expect(first.missed).toEqual(['k1', 'k2', 'k3', 'k4']);
    expect(first.unmatched).toBe(1);
    expect(decide(plan, results, answerAll(results, false)).totals).toEqual({ current: { caught: 0, unmatched: 3, tokens: 400 }, variant: { caught: 0, unmatched: 3, tokens: 600 } });
  });

  it('adopts when the current text catches 3 and the variant 5, no case is worse, and the unmatched findings go from 2 to 3', () => {
    const decision = decisionOf({ current: [1, 1, 1, 0], variant: [1, 2, 1, 1], unmatched: { current: [2, 0, 0, 0], variant: [3, 0, 0, 0] } });
    expect(decision.decision).toBe('adopt');
    expect(decision.totals).toEqual({ current: { caught: 3, unmatched: 2, tokens: 400 }, variant: { caught: 5, unmatched: 3, tokens: 600 } });
  });

  it('keeps when the variant catches 5 and 3, but fewer on one case', () => {
    expect(decisionOf({ current: [1, 1, 1, 0], variant: [0, 3, 1, 1], unmatched: { current: [2, 0, 0, 0], variant: [3, 0, 0, 0] } }).decision).toBe('keep');
  });

  it('keeps when the variant catches 1 more in total, and no case is worse', () => {
    expect(decisionOf({ current: [1, 1, 1, 0], variant: [1, 1, 1, 1] }).decision).toBe('keep');
  });

  it('keeps when it catches the same', () => {
    expect(decisionOf({ current: [1, 1, 1, 0], variant: [1, 1, 1, 0] }).decision).toBe('keep');
  });

  it('keeps when the variant catches 2 more and the unmatched findings go from 2 to 4', () => {
    expect(decisionOf({ current: [1, 1, 1, 0], variant: [1, 2, 1, 1], unmatched: { current: [2, 0, 0, 0], variant: [4, 0, 0, 0] } }).decision).toBe('keep');
  });

  it('adopts when the variant catches exactly 2 more', () => {
    expect(decisionOf({ current: [0, 0, 0, 0], variant: [1, 0, 0, 1] }).decision).toBe('adopt');
  });

  it.each([
    [0, 1, 'adopt'],
    [0, 2, 'keep'],
    [1, 2, 'adopt'],
    [1, 3, 'keep'],
    [2, 3, 'adopt'],
    [2, 4, 'keep'],
    [3, 5, 'adopt'],
    [3, 6, 'keep'],
    [4, 6, 'adopt'],
    [4, 7, 'keep'],
    [5, 8, 'adopt'],
    [5, 9, 'keep'],
  ])('with %i unmatched findings of the current text, %i of the variant is %s', (before, after, expected) => {
    const spread = (n: number): PerCase => [n, 0, 0, 0];
    expect(decisionOf({ current: [1, 1, 1, 0], variant: [1, 2, 1, 1], unmatched: { current: spread(before), variant: spread(after) } }).decision).toBe(expected);
  });

  it('is not discriminating when the two runs of the current text of one repeat case differ by 2, even when the variant is better', () => {
    const decision = decisionOf({ current: [1, 1, 1, 0], variant: [3, 3, 3, 3], repeat: [3, 1] });
    expect(decision.decision).toBe('not-discriminating');
    expect(decisionOf({ current: [1, 1, 1, 0], variant: [3, 3, 3, 3], repeat: [1, 3] }).decision).toBe('not-discriminating');
    expect(decisionOf({ current: [3, 1, 1, 0], variant: [3, 3, 3, 3], repeat: [1, 1] }).decision).toBe('not-discriminating');
  });

  it('is not discriminating when they differ by 1 on each of the two repeat cases', () => {
    expect(decisionOf({ current: [1, 1, 1, 0], variant: [3, 3, 3, 3], repeat: [2, 2] }).decision).toBe('not-discriminating');
    expect(decisionOf({ current: [1, 1, 1, 0], variant: [3, 3, 3, 3], repeat: [0, 0] }).decision).toBe('not-discriminating');
    expect(decisionOf({ current: [1, 1, 1, 0], variant: [3, 3, 3, 3], repeat: [2, 0] }).decision).toBe('not-discriminating');
  });

  it('is not not-discriminating when they differ by 1 on one repeat case only', () => {
    expect(decisionOf({ current: [1, 1, 1, 0], variant: [3, 3, 3, 3], repeat: [2, 1] }).decision).toBe('adopt');
  });

  it('is not discriminating when the variant is worse as well', () => {
    expect(decisionOf({ current: [1, 1, 1, 0], variant: [0, 0, 0, 0], repeat: [3, 1] }).decision).toBe('not-discriminating');
  });

  it('takes the totals from the first run of the current text, not from the repeated one', () => {
    const decision = decisionOf({ current: [1, 1, 1, 0], variant: [1, 2, 1, 1], repeat: [2, 0] });
    expect(decision.totals.current).toEqual({ caught: 3, unmatched: 0, tokens: 400 });
    expect(decision.decision).toBe('not-discriminating');
    const rows = decision.rows.filter(row => row.case === 'case-one');
    expect(rows.map(row => [row.arm, row.repeat, row.caught.length, row.tokens])).toEqual([
      ['current', false, 1, 100],
      ['variant', false, 1, 150],
      ['current', true, 2, 7],
    ]);
  });

  it('gives a row for every planned run, in the order of the cases, the current text, the variant, and the repeated run', () => {
    const decision = decisionOf({ current: [1, 1, 1, 0], variant: [1, 2, 1, 1] });
    expect(decision.rows.map(row => [row.case, row.arm, row.repeat])).toEqual([
      ['case-one', 'current', false],
      ['case-one', 'variant', false],
      ['case-one', 'current', true],
      ['case-two', 'current', false],
      ['case-two', 'variant', false],
      ['case-two', 'current', true],
      ['case-three', 'current', false],
      ['case-three', 'variant', false],
      ['case-four', 'current', false],
      ['case-four', 'variant', false],
    ]);
    const second = decision.rows.find(row => row.case === 'case-two' && row.arm === 'variant')!;
    expect(second).toEqual({ case: 'case-two', arm: 'variant', repeat: false, caught: ['k1', 'k2'], missed: ['k3', 'k4'], unmatched: 0, tokens: 150 });
  });

  it('counts a finding that pairs but is not the same as unmatched', () => {
    const results = resultsOf({ current: [1, 1, 1, 0], variant: [1, 2, 1, 1] });
    const answers = candidatePairs(plan, results).map(pair => ({ pair: pair.id, same: !(pair.known === 'k2' && pair.run === run('case-two', 'variant').id), reason: 'x' }));
    const decision = decide(plan, results, answers);
    const row = decision.rows.find(r => r.case === 'case-two' && r.arm === 'variant')!;
    expect(row).toMatchObject({ caught: ['k1'], missed: ['k2', 'k3', 'k4'], unmatched: 1 });
    expect(decision.decision).toBe('keep');
  });

  it('counts a known problem once, however many findings are about it', () => {
    const results = resultsOf({ current: [0, 0, 0, 0], variant: [0, 0, 0, 0] });
    const target = results.find(r => r.run === run('case-three', 'variant').id)!;
    target.findings.push(finding('src/three.ts', 10, 12, 'First.'), finding('src/three.ts', 11, 11, 'Second.'), finding('src/three.ts', 12, 14, 'Third.'));
    const decision = decide(plan, results, answerAll(results));
    expect(decision.rows.find(r => r.case === 'case-three' && r.arm === 'variant')).toMatchObject({ caught: ['k1'], unmatched: 0 });
  });

  it('counts a finding that is the same as two known problems as caught for both, and not unmatched', () => {
    const results = resultsOf({ current: [0, 0, 0, 0], variant: [0, 0, 0, 0] });
    results.find(r => r.run === run('case-three', 'variant').id)!.findings.push(finding('src/three.ts', 12, 40, 'A wide one.'));
    const decision = decide(plan, results, answerAll(results));
    expect(decision.rows.find(r => r.case === 'case-three' && r.arm === 'variant')).toMatchObject({ caught: ['k1', 'k2'], unmatched: 0 });
  });

  it('counts a finding with a very wide range as pairing with every known problem of the file, and as caught only where the judge says so', () => {
    const results = resultsOf({ current: [0, 0, 0, 0], variant: [0, 0, 0, 0] });
    results.find(r => r.run === run('case-three', 'variant').id)!.findings.push(finding('src/three.ts', 1, 100_000, 'Everything is wrong.'));
    const pairs = candidatePairs(plan, results);
    expect(pairs.map(pair => pair.known).sort()).toEqual(['k1', 'k2']);
    const decision = decide(plan, results, answerAll(results, false));
    expect(decision.rows.find(r => r.case === 'case-three' && r.arm === 'variant')).toMatchObject({ caught: [], unmatched: 1 });
  });

  it('gives reasons as plain sentences with the numbers, and none of them holds a text of a finding or of an answer', () => {
    const results = resultsOf({ current: [1, 1, 1, 0], variant: [1, 2, 1, 1], unmatched: { current: [2, 0, 0, 0], variant: [3, 0, 0, 0] } });
    results.find(r => r.run === run('case-four', 'current').id)!.findings.push(finding('src/other.ts', 5, 5, 'SENTINEL-FINDING'));
    const answers = answerAll(results).map(answer => ({ ...answer, reason: 'SENTINEL-REASON' }));
    const decision = decide(plan, results, answers);
    const text = JSON.stringify(decision);
    expect(text).not.toContain('SENTINEL');
    expect(decision.reasons.length).toBeGreaterThanOrEqual(4);
    for (const reason of decision.reasons) {
      expect(reason).toMatch(/^[A-Z].*\.$/);
      expect(reason).not.toMatch(/[\u0000-\u001f]/);
    }
    const joined = decision.reasons.join('\n');
    expect(joined).toContain('current 3, variant 5');
    expect(joined).toMatch(/Unmatched findings: current 3, variant 3;/);
  });

  it('says in the reasons what failed', () => {
    const keep = decisionOf({ current: [1, 1, 1, 0], variant: [0, 3, 1, 1] });
    expect(keep.reasons.join('\n')).toContain('Worse cases: the variant catches fewer problems than the current text on 1 of the 4 cases (case-one).');
    const small = decisionOf({ current: [1, 1, 1, 0], variant: [1, 1, 1, 1] });
    expect(small.reasons.join('\n')).toContain('Caught in total: current 3, variant 4; the variant needs at least 2 more.');
    const noisy = decisionOf({ current: [1, 1, 1, 0], variant: [1, 2, 1, 1], unmatched: { current: [2, 0, 0, 0], variant: [4, 0, 0, 0] } });
    expect(noisy.reasons.join('\n')).toContain('Unmatched findings: current 2, variant 4; the variant may have at most 3.');
    const unstable = decisionOf({ current: [1, 1, 1, 0], variant: [3, 3, 3, 3], repeat: [3, 1] });
    expect(unstable.reasons.join('\n')).toContain('Repeat check: the two runs of the current text differ by 2 caught problems over the repeat cases; 2 or more is not discriminating.');
  });

  it('gives the same result for the same input, whatever the order of the results and the answers', () => {
    const results = resultsOf({ current: [1, 1, 1, 0], variant: [1, 2, 1, 1], unmatched: { current: [2, 0, 0, 0], variant: [3, 0, 0, 0] } });
    const answers = answerAll(results);
    expect(decide(plan, [...results].reverse(), [...answers].reverse())).toEqual(decide(plan, results, answers));
  });

  describe('throws an ExperimentError', () => {
    const results = resultsOf({ current: [1, 1, 1, 0], variant: [1, 2, 1, 1] });
    const answers = answerAll(results);

    it('for a planned run without a result, and names it', () => {
      const missing = results[3]!;
      const error = (() => {
        try {
          decide(plan, results.filter(r => r !== missing), answers);
        } catch (caught) {
          return caught;
        }
        return undefined;
      })();
      expect(error).toBeInstanceOf(ExperimentError);
      expect((error as Error).message).toBe(`no result for the planned run ${missing.run}`);
    });

    it('for several planned runs without a result, and names them', () => {
      const [first, second] = [results[0]!, results[1]!];
      expect(() => decide(plan, results.slice(2), answers)).toThrow(`no result for the planned runs ${[first.run, second.run].sort().join(', ')}`);
    });

    it('for no result at all', () => {
      expect(() => decide(plan, [], [])).toThrow(/no result for the planned runs/);
    });

    it('for a pair without an answer, and names it', () => {
      const unanswered = answers[0]!;
      expect(() => decide(plan, results, answers.slice(1))).toThrow(ExperimentError);
      expect(() => decide(plan, results, answers.slice(1))).toThrow(`no answer for the pair ${unanswered.pair}`);
    });

    it('for a pair without an answer when no answer is given', () => {
      expect(() => decide(plan, results, [])).toThrow(/no answer for the pairs p-/);
    });

    it('for an answer for a pair that does not exist', () => {
      expect(() => decide(plan, results, [...answers, { pair: 'p-00000000', same: true, reason: 'x' }])).toThrow(ExperimentError);
      expect(() => decide(plan, results, [...answers, { pair: 'p-00000000', same: true, reason: 'x' }])).toThrow(/"p-00000000".*which is not a pair of the results/);
    });

    it('for an answer to a finding that is not valid, which has no pair', () => {
      const bad = [...results];
      bad[0] = { ...bad[0]!, findings: [...bad[0]!.findings, finding('../x', 1, 1)] };
      expect(() => decide(plan, bad, [...answers, { pair: 'p-12345678', same: true, reason: 'x' }])).toThrow(ExperimentError);
      expect(() => decide(plan, bad, answers)).not.toThrow();
    });

    it('for two answers to one pair, even when they agree', () => {
      expect(() => decide(plan, results, [...answers, { ...answers[0]!, same: false }])).toThrow(/two answers for the pair/);
      expect(() => decide(plan, results, [...answers, answers[0]!])).toThrow(/two answers for the pair/);
    });

    it('for an answer whose "same" is not true or false', () => {
      for (const same of ['true', 1, 'yes', null, undefined]) {
        const odd = answers.map((answer, index) => (index === 0 ? ({ ...answer, same } as unknown as Answer) : answer));
        expect(() => decide(plan, results, odd), String(same)).toThrow(/same must be true or false/);
      }
    });

    it('for a result of a run that is not planned', () => {
      expect(() => decide(plan, [...results, { run: 'r-ffffffff', tokens: 1, findings: [] }], answers)).toThrow(/"r-ffffffff".*which the plan does not have/);
    });

    it('for a second result of a run, which could add a finding or take one away', () => {
      expect(() => decide(plan, [...results, { ...results[0]!, findings: [] }], answers)).toThrow(/two results for the run/);
    });

    it('for tokens that are not a number of at least 0', () => {
      for (const tokens of [-1, Number.NaN, Number.POSITIVE_INFINITY, '5', null]) {
        const odd = results.map((result, index) => (index === 0 ? ({ ...result, tokens } as unknown as RunResult) : result));
        expect(() => decide(plan, odd, answers), String(tokens)).toThrow(/tokens that are not a number of at least 0/);
      }
    });

    it('for more than 50 findings in a run', () => {
      const odd = results.map((result, index) => (index === 0 ? { ...result, findings: Array.from({ length: 51 }, () => finding('src/other.ts', 1, 1)) } : result));
      expect(() => decide(plan, odd, answers)).toThrow(/more than 50 findings/);
    });

    it('for findings that are not a list', () => {
      const odd = results.map((result, index) => (index === 0 ? ({ ...result, findings: 'none' } as unknown as RunResult) : result));
      expect(() => decide(plan, odd, answers)).toThrow(/findings that are not a list/);
    });

    it('with a message on one line, whatever the id that was given', () => {
      try {
        decide(plan, [...results, { run: 'r-\u001b[31m\nx\u2028y', tokens: 1, findings: [] }], answers);
        expect.unreachable();
      } catch (error) {
        expect((error as Error).message).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/);
      }
    });
  });

  it('does not change its arguments', () => {
    const results = resultsOf({ current: [1, 1, 1, 0], variant: [1, 2, 1, 1] });
    const answers = answerAll(results);
    const before = JSON.stringify([plan, results, answers]);
    decide(plan, results, answers);
    candidatePairs(plan, results);
    judgePacket(candidatePairs(plan, results));
    expect(JSON.stringify([plan, results, answers])).toBe(before);
  });
});

describe('findingProblem', () => {
  it('is undefined for a finding that is valid, and says why for one that is not', () => {
    expect(findingProblem(finding('src/a.ts', 1, 1))).toBeUndefined();
    expect(findingProblem(finding('src/a.ts', 1, 1, ''))).toBeUndefined();
    expect(findingProblem(finding('../a.ts', 1, 1))).toBe('file must be relative to the repository root');
    expect(findingProblem(finding('src/a.ts', 2, 1))).toBe('lines must be two whole numbers, from and to, with 1 <= from <= to');
    expect(findingProblem(finding('src/a.ts', 1, 1, 'a'.repeat(2001)))).toBe('text must be at most 2000 characters');
    expect(findingProblem(finding('src/a.ts', 1, 1, 'a\u0007'))).toBe('text must not contain a control character other than a line feed');
    expect(findingProblem(null)).toBe('a finding must be an object');
  });
});
