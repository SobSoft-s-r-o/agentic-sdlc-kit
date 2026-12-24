import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { stringify } from 'yaml';
import { plannedRuns, readPlan, type Answer, type ExperimentPlan, type PlannedRun, type RunResult } from '../../src/experience/experiment.js';
import {
  appendRun,
  freeze,
  isExperimentId,
  loadFrozen,
  readAnswers,
  readRegularFile,
  readRuns,
  readAnswersWithDigest,
  readRunsWithDigest,
  saveAnswers,
  saveDecision,
  STORE_LIMITS,
} from '../../src/experience/experimentStore.js';
import { cachePath } from '../../src/hooks/localLog.js';

const execFileAsync = promisify(execFile);
const distStore = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'dist', 'experience', 'experimentStore.js');

const hex = (n: number): string => n.toString(16).padStart(40, '0');
const sha = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');
const at = '2026-12-15T10:00:00.000Z';

const known = (slug: string): Record<string, unknown>[] => [
  { id: 'k1', file: `src/${slug}.ts`, lines: [10, 12], defect: `The loop of ${slug} removes items while it reads the list.` },
  { id: 'k2', file: `src/${slug}.ts`, lines: [40, 40], defect: `The write of ${slug} replaces the whole file.` },
];
const planFile = (id = 'review-depth'): Record<string, unknown> => ({
  id,
  hypothesis: 'A line that asks what two writers at once do finds more of the problems of shared files.',
  role: 'templates/agents/reviewer.md',
  tier: 'standard',
  margin: 2,
  max_runs: 14,
  seed: 11,
  cases: ['one', 'two', 'three', 'four'].map((slug, index) => ({ id: `case-${slug}`, base: hex(2 * index + 1), head: hex(2 * index + 2), repeat: index < 2, known: known(slug) })),
});
const planText = (id = 'review-depth'): string => stringify(planFile(id));
const CURRENT = '---\nrole: reviewer\n---\nYou are the reviewer.\n- Read the spec first.\n';
const VARIANT = '---\nrole: reviewer\n---\nYou are the reviewer.\n- Read the spec first.\n- Say what two writers at once would do.\n';

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'sdlc-experiments-')));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const experiments = (): string => cachePath(root, 'experiments');
const dirOf = (id = 'review-depth'): string => join(experiments(), id);
const freezeOne = (id = 'review-depth'): ReturnType<typeof freeze> => freeze(root, { planText: planText(id), variant: VARIANT, current: CURRENT, at });
const planOf = (id = 'review-depth'): ExperimentPlan => readPlan(planText(id)).plan!;

/** Every entry under `dir` with the hash of its content, or the target of a link, sorted. */
function snapshot(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const lines: string[] = [];
  const walk = (current: string): void => {
    for (const name of readdirSync(current).sort()) {
      const path = join(current, name);
      const shown = relative(dir, path);
      const info = lstatSync(path);
      if (info.isSymbolicLink()) lines.push(`${shown} -> ${readlinkSync(path)}`);
      else if (info.isDirectory()) {
        lines.push(`${shown}/`);
        walk(path);
      } else lines.push(`${shown} ${sha(readFileSync(path))}`);
    }
  };
  walk(dir);
  return lines;
}

const finding = (file: string, from: number, to: number, text = 'Something is wrong here.'): RunResult['findings'][number] => ({ file, lines: [from, to], text });
const resultFor = (run: PlannedRun, tokens = 100, findings: RunResult['findings'] = []): RunResult => ({ run: run.id, tokens, findings });

describe('freeze and loadFrozen', () => {
  it('writes the plan, the two texts and frozen.json, and gives the plan back with the digest and the planned runs', async () => {
    const frozen = await freezeOne();
    expect(frozen.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(frozen.runs).toEqual(plannedRuns(planOf()));
    expect(readdirSync(dirOf()).sort()).toEqual(['current.md', 'experiment.yaml', 'frozen.json', 'variant.md']);
    expect(readFileSync(join(dirOf(), 'experiment.yaml'), 'utf8')).toBe(planText());
    expect(readFileSync(join(dirOf(), 'variant.md'), 'utf8')).toBe(VARIANT);
    expect(readFileSync(join(dirOf(), 'current.md'), 'utf8')).toBe(CURRENT);

    const loaded = await loadFrozen(root, 'review-depth');
    expect(loaded).toEqual({ plan: planOf(), current: CURRENT, variant: VARIANT, runs: frozen.runs, digest: frozen.digest, at });
  });

  it('records the hash of each of the three files, the planned runs and the time, in frozen.json', async () => {
    const { digest, runs } = await freezeOne();
    const stored = JSON.parse(readFileSync(join(dirOf(), 'frozen.json'), 'utf8')) as Record<string, unknown>;
    expect(stored).toEqual({
      v: 1,
      id: 'review-depth',
      at,
      digest,
      files: { 'experiment.yaml': sha(planText()), 'variant.md': sha(VARIANT), 'current.md': sha(CURRENT) },
      runs,
    });
    expect(digest).toBe(sha(`experiment.yaml ${sha(planText())}\nvariant.md ${sha(VARIANT)}\ncurrent.md ${sha(CURRENT)}\n`));
  });

  it('gives another digest for another variant, another current text or another plan', async () => {
    const base = (await freezeOne('exp-one')).digest;
    const other = await freeze(root, { planText: planText('exp-two'), variant: VARIANT, current: CURRENT, at });
    expect(other.digest).not.toBe(base);
    const changedVariant = await freeze(root, { planText: planText('exp-one-b'), variant: `${VARIANT}- More.\n`, current: CURRENT, at });
    const changedCurrent = await freeze(root, { planText: planText('exp-one-c'), variant: VARIANT, current: `${CURRENT}- More.\n`, at });
    expect(new Set([base, other.digest, changedVariant.digest, changedCurrent.digest]).size).toBe(4);
  });

  it('refuses a second freeze of the same id, and changes nothing', async () => {
    await freezeOne();
    const before = snapshot(root);
    await expect(freeze(root, { planText: planText(), variant: `${VARIANT}- Another.\n`, current: CURRENT, at: '2026-12-16T10:00:00.000Z' })).rejects.toThrow('the experiment "review-depth" exists already: a frozen plan is never rewritten');
    expect(snapshot(root)).toEqual(before);
  });

  it('lets exactly one of two freezes of one id at once succeed', async () => {
    const results = await Promise.allSettled([freezeOne(), freezeOne(), freezeOne(), freezeOne()]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    for (const result of results) if (result.status === 'rejected') expect(String(result.reason)).toMatch(/exists already/);
    await expect(loadFrozen(root, 'review-depth')).resolves.toBeDefined();
  });

  it('refuses a plan that has a problem, and writes nothing', async () => {
    await expect(freeze(root, { planText: planText().replace('margin: 2', 'margin: 1'), variant: VARIANT, current: CURRENT, at })).rejects.toThrow(/^the plan is not valid: margin must be 2/);
    expect(snapshot(root)).toEqual([]);
  });

  it('refuses a text that is too large, and a time that is not one, before it writes anything', async () => {
    await expect(freeze(root, { planText: planText(), variant: 'a'.repeat(STORE_LIMITS.text + 1), current: CURRENT, at })).rejects.toThrow(/the variant is larger than 262144 bytes/);
    await expect(freeze(root, { planText: planText(), variant: VARIANT, current: '\u00e9'.repeat(STORE_LIMITS.text / 2 + 1), at })).rejects.toThrow(/the current text is larger than 262144 bytes/);
    await expect(freeze(root, { planText: planText(), variant: VARIANT, current: CURRENT, at: 'yesterday\nat noon' })).rejects.toThrow(/the time must be/);
    expect(snapshot(root)).toEqual([]);
  });

  describe('loadFrozen refuses a file that was changed by hand', () => {
    it.each([
      ['experiment.yaml', (text: string) => text.replace('seed: 11', 'seed: 12')],
      ['variant.md', (text: string) => `${text}- Sneaked in.\n`],
      ['current.md', (text: string) => text.replace('reviewer', 'writer')],
    ])('%s', async (name, change) => {
      await freezeOne();
      const path = join(dirOf(), name);
      writeFileSync(path, change(readFileSync(path, 'utf8')));
      await expect(loadFrozen(root, 'review-depth')).rejects.toThrow(`${name} does not match the digest in frozen.json: it was changed after the plan was frozen`);
    });

    it('a trailing space, which no reader would see', async () => {
      await freezeOne();
      appendFileSync(join(dirOf(), 'experiment.yaml'), ' ');
      await expect(loadFrozen(root, 'review-depth')).rejects.toThrow(/experiment.yaml does not match the digest/);
    });

    it('frozen.json: a digest, a hash or a planned run that does not agree with the files', async () => {
      await freezeOne();
      const path = join(dirOf(), 'frozen.json');
      const original = readFileSync(path, 'utf8');
      const stored = JSON.parse(original) as { digest: string; files: Record<string, string>; runs: PlannedRun[] };
      const variants: [string, unknown][] = [
        ['digest', { ...stored, digest: '0'.repeat(64) }],
        ['variant hash', { ...stored, files: { ...stored.files, 'variant.md': '0'.repeat(64) } }],
        ['planned runs', { ...stored, runs: stored.runs.slice(1) }],
        ['one planned run with another arm', { ...stored, runs: stored.runs.map((run, index) => (index === 0 ? { ...run, arm: run.arm === 'current' ? 'variant' : 'current' } : run)) }],
        ['id', { ...stored, id: 'other-experiment' }],
      ];
      for (const [name, value] of variants) {
        writeFileSync(path, JSON.stringify(value));
        await expect(loadFrozen(root, 'review-depth'), name).rejects.toThrow(/frozen\.json/);
      }
      writeFileSync(path, original);
      await expect(loadFrozen(root, 'review-depth')).resolves.toBeDefined();
    });

    it('frozen.json that is not JSON, is not an object, or is missing', async () => {
      await freezeOne();
      const path = join(dirOf(), 'frozen.json');
      for (const text of ['{"v":', '[]', 'null', '"x"', '{}']) {
        writeFileSync(path, text);
        await expect(loadFrozen(root, 'review-depth'), text).rejects.toThrow(/frozen\.json/);
      }
      rmSync(path);
      await expect(loadFrozen(root, 'review-depth')).rejects.toThrow('frozen.json is missing from the experiment "review-depth": it was not finished, so it cannot be used');
    });

    it('a file that is missing', async () => {
      await freezeOne();
      rmSync(join(dirOf(), 'variant.md'));
      await expect(loadFrozen(root, 'review-depth')).rejects.toThrow(/variant\.md cannot be read/);
    });
  });

  it('says there is no experiment for an id that was not frozen', async () => {
    await expect(loadFrozen(root, 'never-frozen')).rejects.toThrow('there is no experiment "never-frozen" here');
  });
});

describe('the id of an experiment', () => {
  const bad = ['', '.', '..', '../x', 'a/b', '/etc', 'a\\b', 'A', 'a', 'x'.repeat(65), 'a b', 'a\nb', 'a\u0000b', '-ab', 'ab/', '.hidden', 'a..b', 'ab\u200b'];

  it('is 2 to 64 characters of lower-case letters, digits and -', () => {
    for (const id of ['ab', '1a', 'review-depth', 'a-', 'x'.repeat(64)]) expect(isExperimentId(id), id).toBe(true);
    for (const id of bad) expect(isExperimentId(id), JSON.stringify(id)).toBe(false);
  });

  it('is refused by every function before any file or directory is touched', async () => {
    const answer: Answer = { pair: 'p-00000000', same: true, reason: 'x' };
    const before = snapshot(root);
    for (const id of bad) {
      const label = JSON.stringify(id);
      await expect(loadFrozen(root, id), label).rejects.toThrow(/is not the id of an experiment/);
      await expect(appendRun(root, id, { run: 'r-00000000', tokens: 1, findings: [] }, at), label).rejects.toThrow(/is not the id of an experiment/);
      await expect(readRuns(root, id), label).rejects.toThrow(/is not the id of an experiment/);
      await expect(saveAnswers(root, id, [answer]), label).rejects.toThrow(/is not the id of an experiment/);
      await expect(readAnswers(root, id), label).rejects.toThrow(/is not the id of an experiment/);
      await expect(saveDecision(root, id, '{}'), label).rejects.toThrow(/is not the id of an experiment/);
    }
    expect(snapshot(root)).toEqual(before);
    expect(existsSync(join(root, '.sdlc'))).toBe(false);
    expect(existsSync(join(root, '.sdlc', 'cache'))).toBe(false);
  });

  it('is refused by freeze when the plan has one that is not valid, and nothing is written', async () => {
    await expect(freeze(root, { planText: planText().replace('id: review-depth', 'id: ../review'), variant: VARIANT, current: CURRENT, at })).rejects.toThrow(/the plan is not valid: id/);
    expect(snapshot(root)).toEqual([]);
  });

  it('is never made a path outside the experiments directory', async () => {
    mkdirSync(join(root, 'outside'));
    await expect(loadFrozen(root, '../../../outside')).rejects.toThrow(/is not the id of an experiment/);
    expect(readdirSync(join(root, 'outside'))).toEqual([]);
  });
});

describe('appendRun and readRuns', () => {
  let runs: PlannedRun[];
  beforeEach(async () => {
    runs = (await freezeOne()).runs;
  });
  const runsFile = (): string => join(dirOf(), 'runs.jsonl');
  const lines = (): string[] => readFileSync(runsFile(), 'utf8').split('\n').filter(line => line !== '');

  it('counts the first result of a run, and keeps a second one as an extra, in the order of the file', async () => {
    const [run] = runs;
    expect(await appendRun(root, 'review-depth', resultFor(run!, 100, [finding('src/one.ts', 10, 12, 'First.')]), at)).toEqual({ counted: true });
    expect(await appendRun(root, 'review-depth', resultFor(run!, 200, [finding('src/one.ts', 40, 40, 'Second.')]), at)).toEqual({ counted: false });
    expect(await appendRun(root, 'review-depth', resultFor(run!, 300), at)).toEqual({ counted: false });
    const read = await readRuns(root, 'review-depth');
    expect(read.counted).toEqual([resultFor(run!, 100, [finding('src/one.ts', 10, 12, 'First.')])]);
    expect(read.extra.map(result => result.tokens)).toEqual([200, 300]);
    expect(read.skipped).toBe(0);
    expect(lines()).toHaveLength(3);
  });

  it('keeps one result per run, the first of each, in the order of the file', async () => {
    const [a, b, c] = runs;
    await appendRun(root, 'review-depth', resultFor(b!, 1), at);
    await appendRun(root, 'review-depth', resultFor(a!, 2), at);
    await appendRun(root, 'review-depth', resultFor(b!, 3), at);
    await appendRun(root, 'review-depth', resultFor(c!, 4), at);
    const read = await readRuns(root, 'review-depth');
    expect(read.counted.map(result => [result.run, result.tokens])).toEqual([[b!.id, 1], [a!.id, 2], [c!.id, 4]]);
    expect(read.extra.map(result => [result.run, result.tokens])).toEqual([[b!.id, 3]]);
  });

  it('writes one line for a call, as JSON, and stores only the three fields of a finding', async () => {
    const odd = { ...finding('src/one.ts', 10, 12), category: 'concurrency', extra: { nested: true } } as RunResult['findings'][number];
    await appendRun(root, 'review-depth', { ...resultFor(runs[0]!, 5, [odd]), spurious: 'x' } as RunResult, at);
    const stored = JSON.parse(lines()[0]!) as Record<string, unknown>;
    expect(Object.keys(stored).sort()).toEqual(['at', 'findings', 'id', 'run', 'tokens', 'v']);
    expect(stored.findings).toEqual([finding('src/one.ts', 10, 12)]);
    expect(stored).toMatchObject({ v: 1, at, run: runs[0]!.id, tokens: 5 });
    expect(stored.id).toMatch(/^[0-9a-f]{16}$/);
  });

  it('is an empty list of results before any call', async () => {
    expect(await readRuns(root, 'review-depth')).toEqual({ counted: [], extra: [], skipped: 0 });
  });

  describe('refuses', () => {
    it('a run that the plan does not have, and writes nothing', async () => {
      await expect(appendRun(root, 'review-depth', { run: 'r-00000000', tokens: 1, findings: [] }, at)).rejects.toThrow('the run "r-00000000" is not a run of the experiment "review-depth"');
      await expect(appendRun(root, 'review-depth', { run: '../x', tokens: 1, findings: [] }, at)).rejects.toThrow(/is not a run of the experiment/);
      expect(existsSync(runsFile())).toBe(false);
    });

    it.each<[string, Partial<RunResult>, RegExp]>([
      ['tokens below 0', { tokens: -1 }, /tokens must be a whole number of at least 0/],
      ['tokens that are not whole', { tokens: 1.5 }, /tokens must be a whole number of at least 0/],
      ['tokens as text', { tokens: '5' as unknown as number }, /tokens must be a whole number of at least 0/],
      ['tokens beyond the safe numbers', { tokens: 2 ** 53 }, /tokens must be a whole number of at least 0/],
      ['51 findings', { findings: Array.from({ length: 51 }, () => finding('src/one.ts', 1, 1)) }, /more than 50 findings/],
      ['findings that are not a list', { findings: 'none' as unknown as RunResult['findings'] }, /findings must be a list/],
      ['a finding with a file that leaves the repository', { findings: [finding('../x', 1, 1)] }, /finding 1: file must be relative to the repository root/],
      ['a finding with lines that are not a range', { findings: [finding('src/a.ts', 1, 1), finding('src/a.ts', 5, 2)] }, /finding 2: lines must be two whole numbers/],
      ['a text of 2,001 characters', { findings: [finding('src/a.ts', 1, 1, 'a'.repeat(2001))] }, /finding 1: text must be at most 2000 characters/],
      ['a text with a control character', { findings: [finding('src/a.ts', 1, 1, 'a\u0007')] }, /finding 1: text must not contain a control character other than a line feed/],
    ])('%s', async (_name, change, expected) => {
      await expect(appendRun(root, 'review-depth', { ...resultFor(runs[0]!), ...change }, at)).rejects.toThrow(expected);
      expect(existsSync(runsFile())).toBe(false);
    });

    it('the longest result that is valid is well under the limit of a line, so that a valid result is never refused for its size', async () => {
      // 50 findings, each with a file of 300 characters and a text of 2,000, of the characters that take most bytes.
      const widest = Array.from({ length: 50 }, () => finding('\u00e9'.repeat(300), 1, 1, '\u{1F600}'.repeat(2000)));
      const line = JSON.stringify({ v: 1, id: 'a'.repeat(16), at, run: runs[0]!.id, tokens: Number.MAX_SAFE_INTEGER, findings: widest });
      expect(Buffer.byteLength(line)).toBeLessThan(STORE_LIMITS.line / 2);
      await expect(appendRun(root, 'review-depth', resultFor(runs[0]!, 1, widest), at)).resolves.toEqual({ counted: true });
      expect((await readRuns(root, 'review-depth')).counted[0]!.findings).toEqual(widest);
    });

    it('a time that is not one', async () => {
      await expect(appendRun(root, 'review-depth', resultFor(runs[0]!), 'x\ny')).rejects.toThrow(/the time must be/);
      expect(existsSync(runsFile())).toBe(false);
    });

    it('an experiment whose files were changed', async () => {
      appendFileSync(join(dirOf(), 'variant.md'), 'x');
      await expect(appendRun(root, 'review-depth', resultFor(runs[0]!), at)).rejects.toThrow(/variant\.md does not match the digest/);
      expect(existsSync(runsFile())).toBe(false);
    });

    it('a file that has grown beyond what the experiment may hold', async () => {
      writeFileSync(runsFile(), `${'x'.repeat(1000)}\n`.repeat(STORE_LIMITS.runsFile / 1001 + 2));
      await expect(appendRun(root, 'review-depth', resultFor(runs[0]!), at)).rejects.toThrow(/runs.jsonl is larger than 16777216 bytes/);
    });
  });

  describe('reads', () => {
    it('passes over empty lines, and skips what is torn, is not JSON, is not a result or is for another run, and says how many', async () => {
      const [run] = runs;
      await appendRun(root, 'review-depth', resultFor(run!, 7), at);
      const good = lines()[0]!;
      const stored = JSON.parse(good) as Record<string, unknown>;
      const other = (change: Record<string, unknown>): string => JSON.stringify({ ...stored, id: 'f'.repeat(16), ...change });
      appendFileSync(
        runsFile(),
        [
          '',
          '   ',
          '{"v":1,"id":"aaaaaaaaaaaaaaaa","run":',
          'not json at all',
          '[1,2]',
          'null',
          other({ run: 'r-00000000' }),
          other({ tokens: -3 }),
          other({ findings: [{ file: '../x', lines: [1, 1], text: 'x' }] }),
          other({ v: 2 }),
          other({ id: 'short' }),
          `${'x'.repeat(STORE_LIMITS.line + 1)}`,
          '',
        ].join('\n'),
      );
      const read = await readRuns(root, 'review-depth');
      expect(read.counted).toEqual([resultFor(run!, 7)]);
      expect(read.extra).toEqual([]);
      expect(read.skipped).toBe(10);
    });

    it('takes a line as a result only when the whole of it is valid', async () => {
      const [run] = runs;
      const line = JSON.stringify({ v: 1, id: 'a'.repeat(16), at, run: run!.id, tokens: 1, findings: [finding('src/one.ts', 1, 1), { file: 'x', lines: [0, 1], text: 'y' }] });
      writeFileSync(runsFile(), `${line}\n`);
      expect(await readRuns(root, 'review-depth')).toEqual({ counted: [], extra: [], skipped: 1 });
    });

    it('does not fail on a file that is a directory, and says so', async () => {
      mkdirSync(runsFile());
      await expect(readRuns(root, 'review-depth')).rejects.toThrow(/runs\.jsonl is not a regular file/);
    });
  });

  describe('a file that does not end in a line feed', () => {
    it('gets one first, so that the torn line stays alone, and the new line is counted', async () => {
      const [run] = runs;
      writeFileSync(runsFile(), '{"v":1,"id":"aaaaaaaaaaaaaaaa","run":"r-');
      expect(await appendRun(root, 'review-depth', resultFor(run!, 9), at)).toEqual({ counted: true });
      const text = readFileSync(runsFile(), 'utf8');
      expect(text.startsWith('{"v":1,"id":"aaaaaaaaaaaaaaaa","run":"r-\n{')).toBe(true);
      expect(text.endsWith('\n')).toBe(true);
      const read = await readRuns(root, 'review-depth');
      expect(read.counted.map(result => result.tokens)).toEqual([9]);
      expect(read.skipped).toBe(1);
    });

    it('is not given a second line feed when it ends in one', async () => {
      await appendRun(root, 'review-depth', resultFor(runs[0]!, 1), at);
      await appendRun(root, 'review-depth', resultFor(runs[1]!, 2), at);
      expect(readFileSync(runsFile(), 'utf8').split('\n')).toHaveLength(3);
    });
  });

  describe('at once', () => {
    it('counts one result of eight calls for one run that start together, and keeps every line', async () => {
      const [run] = runs;
      const calls = Array.from({ length: 12 }, (_, index) => appendRun(root, 'review-depth', resultFor(run!, 100 + index, [finding('src/one.ts', 10, 12, `Call ${index}.`)]), at));
      const results = await Promise.all(calls);
      expect(results.filter(result => result.counted)).toHaveLength(1);
      expect(lines()).toHaveLength(12);
      for (const line of lines()) expect(() => JSON.parse(line)).not.toThrow();
      const read = await readRuns(root, 'review-depth');
      expect(read.counted).toHaveLength(1);
      expect(read.extra).toHaveLength(11);
      expect(read.skipped).toBe(0);
      // Whichever call won, every call is there once.
      expect([...read.counted, ...read.extra].map(result => result.tokens).sort((a, b) => a - b)).toEqual(Array.from({ length: 12 }, (_, index) => 100 + index));
    });

    it('counts one result per run when calls for several runs start together', async () => {
      const calls = runs.slice(0, 4).flatMap(run => Array.from({ length: 4 }, (_, index) => appendRun(root, 'review-depth', resultFor(run, index), at)));
      const results = await Promise.all(calls);
      expect(results.filter(result => result.counted)).toHaveLength(4);
      const read = await readRuns(root, 'review-depth');
      expect(read.counted.map(result => result.run).sort()).toEqual(runs.slice(0, 4).map(run => run.id).sort());
      expect(read.counted.length + read.extra.length).toBe(16);
      expect(lines()).toHaveLength(16);
    });

    it.skipIf(process.platform === 'win32')('counts one result of the calls of several processes, and keeps every line', async () => {
      const [run] = runs;
      const script = `
        import { appendRun } from ${JSON.stringify(distStore)};
        const [root, id, run, tag] = process.argv.slice(1);
        const answers = await Promise.all(Array.from({ length: 6 }, (_, index) => appendRun(root, id, { run, tokens: Number(tag) * 100 + index, findings: [] }, ${JSON.stringify(at)})));
        process.stdout.write(JSON.stringify(answers.map(answer => answer.counted)));
      `;
      const outputs = await Promise.all(['1', '2', '3', '4'].map(async tag => (await execFileAsync(process.execPath, ['--input-type=module', '-e', script, root, 'review-depth', run!.id, tag], { encoding: 'utf8' })).stdout));
      const counted = outputs.flatMap(output => JSON.parse(output) as boolean[]);
      expect(counted).toHaveLength(24);
      expect(counted.filter(Boolean)).toHaveLength(1);
      expect(lines()).toHaveLength(24);
      const read = await readRuns(root, 'review-depth');
      expect(read.counted).toHaveLength(1);
      expect(read.extra).toHaveLength(23);
      expect(read.skipped).toBe(0);
      expect(new Set([...read.counted, ...read.extra].map(result => result.tokens)).size).toBe(24);
    }, 60_000);
  });
});

describe('the digests of the results and of the answers', () => {
  const of = (name: string): string => createHash('sha256').update(readFileSync(join(root, '.sdlc', 'cache', 'experiments', 'review-depth', name))).digest('hex');

  it('are the SHA-256 of the bytes that were read, and of the answers that were stored', async () => {
    const { runs } = await freeze(root, { planText: planText(), variant: VARIANT, current: CURRENT, at });
    expect((await readRunsWithDigest(root, 'review-depth')).digest).toBe(createHash('sha256').update('').digest('hex'));
    expect(await readAnswersWithDigest(root, 'review-depth')).toBeUndefined();
    await appendRun(root, 'review-depth', { run: runs[0]!.id, tokens: 1, findings: [] }, at);
    const read = await readRunsWithDigest(root, 'review-depth');
    expect(read.digest).toBe(of('runs.jsonl'));
    expect(read.counted).toHaveLength(1);
    const stored = await saveAnswers(root, 'review-depth', [{ pair: 'p-0123abcd', same: true, reason: 'The same.' }]);
    expect(stored).toBe(of('judge.json'));
    expect(await readAnswersWithDigest(root, 'review-depth')).toEqual({ answers: [{ pair: 'p-0123abcd', same: true, reason: 'The same.' }], digest: stored });
  });
});

describe('saveAnswers and readAnswers', () => {
  beforeEach(async () => {
    await freezeOne();
  });
  const answers: Answer[] = [
    { pair: 'p-0123abcd', same: true, reason: 'It names the same loop.' },
    { pair: 'p-89ef4567', same: false, reason: 'Another defect in the same file.' },
  ];

  it('stores the answers once, and gives them back', async () => {
    expect(await readAnswers(root, 'review-depth')).toBeUndefined();
    await saveAnswers(root, 'review-depth', answers);
    expect(await readAnswers(root, 'review-depth')).toEqual(answers);
    expect(JSON.parse(readFileSync(join(dirOf(), 'judge.json'), 'utf8'))).toEqual({ v: 1, answers });
  });

  it('stores an empty list, and gives back an empty list, not nothing', async () => {
    await saveAnswers(root, 'review-depth', []);
    expect(await readAnswers(root, 'review-depth')).toEqual([]);
  });

  it('refuses a second save, and the first file is unchanged', async () => {
    await saveAnswers(root, 'review-depth', answers);
    const before = readFileSync(join(dirOf(), 'judge.json'));
    await expect(saveAnswers(root, 'review-depth', [{ pair: 'p-0123abcd', same: false, reason: 'Changed my mind.' }])).rejects.toThrow('the answers of the experiment "review-depth" are stored already: they are stored once');
    await expect(saveAnswers(root, 'review-depth', [])).rejects.toThrow(/stored already/);
    expect(readFileSync(join(dirOf(), 'judge.json')).equals(before)).toBe(true);
  });

  it('lets exactly one of several saves at once succeed', async () => {
    const results = await Promise.allSettled(Array.from({ length: 6 }, (_, index) => saveAnswers(root, 'review-depth', [{ pair: 'p-0123abcd', same: index % 2 === 0, reason: `Answer ${index}.` }])));
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(await readAnswers(root, 'review-depth')).toHaveLength(1);
  });

  it.each<[string, unknown, RegExp]>([
    ['same as text', [{ pair: 'p-0123abcd', same: 'true', reason: 'x' }], /answer 1: same must be true or false/],
    ['same as a number', [{ pair: 'p-0123abcd', same: 1, reason: 'x' }], /answer 1: same must be true or false/],
    ['a pair that is not an id of a pair', [{ pair: 'q-0123abcd', same: true, reason: 'x' }], /answer 1: pair must be the id of a pair/],
    ['a pair with a path in it', [{ pair: 'p-0123abcd/../x', same: true, reason: 'x' }], /answer 1: pair must be the id of a pair/],
    ['the same pair twice', [{ pair: 'p-0123abcd', same: true, reason: 'x' }, { pair: 'p-0123abcd', same: true, reason: 'y' }], /answer 2: pair p-0123abcd is answered already/],
    ['a reason on two lines', [{ pair: 'p-0123abcd', same: true, reason: 'x\ny' }], /answer 1: reason must be one line of at most 300 characters/],
    ['a reason of 301 characters', [{ pair: 'p-0123abcd', same: true, reason: 'a'.repeat(301) }], /answer 1: reason must be one line of at most 300 characters/],
    ['no reason', [{ pair: 'p-0123abcd', same: true }], /answer 1: reason must be one line of at most 300 characters/],
    ['an empty reason', [{ pair: 'p-0123abcd', same: true, reason: '' }], /answer 1: reason must be one line of at most 300 characters/],
    ['an entry that is not an object', ['p-0123abcd'], /answer 1 must be an object/],
    ['a list that is not one', { pair: 'p-0123abcd' }, /the answers must be a list/],
  ])('refuses %s, and writes nothing', async (_name, value, expected) => {
    await expect(saveAnswers(root, 'review-depth', value as Answer[])).rejects.toThrow(expected);
    expect(existsSync(join(dirOf(), 'judge.json'))).toBe(false);
  });

  it('keeps only the three fields of an answer', async () => {
    await saveAnswers(root, 'review-depth', [{ pair: 'p-0123abcd', same: true, reason: 'x', extra: 'y', run: 'r-00000000' } as Answer]);
    expect(await readAnswers(root, 'review-depth')).toEqual([{ pair: 'p-0123abcd', same: true, reason: 'x' }]);
  });

  it('refuses to read a file that was changed to something that is not answers', async () => {
    await saveAnswers(root, 'review-depth', answers);
    for (const text of ['{', '[]', '{"v":1}', '{"v":1,"answers":[{"pair":1}]}', '{"v":2,"answers":[]}']) {
      writeFileSync(join(dirOf(), 'judge.json'), text);
      await expect(readAnswers(root, 'review-depth'), text).rejects.toThrow(/judge\.json/);
    }
  });
});

describe('saveDecision', () => {
  beforeEach(async () => {
    await freezeOne();
  });

  it('writes the decision once, and says it is the same when it is run again with equal bytes', async () => {
    expect(await saveDecision(root, 'review-depth', '{"decision":"keep"}\n')).toBe('stored');
    expect(await saveDecision(root, 'review-depth', '{"decision":"keep"}\n')).toBe('same');
    expect(readFileSync(join(dirOf(), 'decision.json'), 'utf8')).toBe('{"decision":"keep"}\n');
  });

  it('refuses different bytes, and leaves the stored decision as it was', async () => {
    await saveDecision(root, 'review-depth', '{"decision":"keep"}\n');
    await expect(saveDecision(root, 'review-depth', '{"decision":"adopt"}\n')).rejects.toThrow('the stored decision of the experiment "review-depth" differs from this one: it is not replaced');
    expect(readFileSync(join(dirOf(), 'decision.json'), 'utf8')).toBe('{"decision":"keep"}\n');
  });
});

describe('readRegularFile', () => {
  it('reads a regular file, and refuses a missing one, a directory, one that is too large, and one that is a link', async () => {
    const file = join(root, 'a.txt');
    writeFileSync(file, 'hello');
    expect((await readRegularFile(file, 10, 'the file')).toString()).toBe('hello');
    await expect(readRegularFile(file, 4, 'the file')).rejects.toThrow('the file is larger than 4 bytes');
    await expect(readRegularFile(join(root, 'none'), 10, 'the file')).rejects.toThrow('the file cannot be read');
    mkdirSync(join(root, 'dir'));
    await expect(readRegularFile(join(root, 'dir'), 10, 'the file')).rejects.toThrow('the file is not a regular file');
    if (process.platform !== 'win32') {
      symlinkSync(file, join(root, 'link.txt'));
      await expect(readRegularFile(join(root, 'link.txt'), 10, 'the file')).rejects.toThrow('the file is not a regular file');
    }
  });

  it('refuses a file that is too large before it reads it', async () => {
    const file = join(root, 'big.bin');
    writeFileSync(file, Buffer.alloc(2048, 1));
    await expect(readRegularFile(file, 1024, 'the file')).rejects.toThrow('the file is larger than 1024 bytes');
  });
});

// A link in the way: the cache of an experiment is under .sdlc/cache/experiments, and nothing is read or written through a link.
describe.skipIf(process.platform === 'win32')('links', () => {
  let outside: string;
  beforeEach(() => {
    outside = join(root, '..', `${root.split('/').at(-1)}-outside`);
    mkdirSync(outside);
  });
  afterEach(() => {
    rmSync(outside, { recursive: true, force: true });
  });

  it.each([
    ['.sdlc', () => join(root, '.sdlc'), '.sdlc'],
    ['.sdlc/cache', () => join(root, '.sdlc', 'cache'), '.sdlc/cache'],
    ['the experiments directory', () => experiments(), '.sdlc/cache/experiments'],
  ])('freeze refuses when %s is a link, and writes nothing through it', async (_name, where, shown) => {
    mkdirSync(dirname(where()), { recursive: true });
    symlinkSync(outside, where());
    await expect(freezeOne()).rejects.toThrow(`${shown} is a link: nothing of an experiment is read or written through a link`);
    expect(readdirSync(outside)).toEqual([]);
  });

  it('freeze refuses when the directory of the experiment is a link, dangling or not', async () => {
    mkdirSync(experiments(), { recursive: true });
    symlinkSync(outside, dirOf());
    await expect(freezeOne()).rejects.toThrow(/\.sdlc\/cache\/experiments\/review-depth is a link/);
    rmSync(dirOf());
    symlinkSync(join(outside, 'not-there'), dirOf());
    await expect(freezeOne()).rejects.toThrow(/review-depth is a link/);
    expect(readdirSync(outside)).toEqual([]);
  });

  it('every other function refuses when a directory on the way is a link, and writes nothing through it', async () => {
    const { runs } = await freezeOne();
    const moved = join(outside, 'experiments');
    rmSync(experiments(), { recursive: true });
    mkdirSync(moved);
    mkdirSync(join(moved, 'review-depth'));
    writeFileSync(join(moved, 'review-depth', 'frozen.json'), '{}');
    symlinkSync(moved, experiments());
    const before = snapshot(outside);
    await expect(loadFrozen(root, 'review-depth')).rejects.toThrow(/is a link/);
    await expect(appendRun(root, 'review-depth', resultFor(runs[0]!), at)).rejects.toThrow(/is a link/);
    await expect(readRuns(root, 'review-depth')).rejects.toThrow(/is a link/);
    await expect(saveAnswers(root, 'review-depth', [])).rejects.toThrow(/is a link/);
    await expect(readAnswers(root, 'review-depth')).rejects.toThrow(/is a link/);
    await expect(saveDecision(root, 'review-depth', '{}')).rejects.toThrow(/is a link/);
    expect(snapshot(outside)).toEqual(before);
  });

  it('every function refuses when the directory of the experiment is a link to another directory of the experiments', async () => {
    const { runs } = await freezeOne('exp-real');
    symlinkSync(dirOf('exp-real'), dirOf('exp-alias'));
    const before = snapshot(experiments());
    await expect(loadFrozen(root, 'exp-alias')).rejects.toThrow(/exp-alias is a link/);
    await expect(appendRun(root, 'exp-alias', resultFor(runs[0]!), at)).rejects.toThrow(/exp-alias is a link/);
    await expect(saveAnswers(root, 'exp-alias', [])).rejects.toThrow(/exp-alias is a link/);
    expect(snapshot(experiments())).toEqual(before);
  });

  it('appendRun refuses when runs.jsonl is a link, and the file it points to is not written', async () => {
    const { runs } = await freezeOne();
    const target = join(outside, 'target.jsonl');
    writeFileSync(target, 'precious\n');
    symlinkSync(target, join(dirOf(), 'runs.jsonl'));
    await expect(appendRun(root, 'review-depth', resultFor(runs[0]!), at)).rejects.toThrow(/runs\.jsonl is not a regular file/);
    await expect(readRuns(root, 'review-depth')).rejects.toThrow(/runs\.jsonl is not a regular file/);
    expect(readFileSync(target, 'utf8')).toBe('precious\n');
  });

  it('saveAnswers and saveDecision refuse when judge.json or decision.json is a link, and the file it points to is not written', async () => {
    await freezeOne();
    const target = join(outside, 'target.json');
    writeFileSync(target, 'precious');
    symlinkSync(target, join(dirOf(), 'judge.json'));
    symlinkSync(target, join(dirOf(), 'decision.json'));
    await expect(saveAnswers(root, 'review-depth', [])).rejects.toThrow();
    await expect(saveDecision(root, 'review-depth', '{}')).rejects.toThrow();
    await expect(readAnswers(root, 'review-depth')).rejects.toThrow(/judge\.json is not a regular file/);
    expect(readFileSync(target, 'utf8')).toBe('precious');
  });

  it('loadFrozen refuses when one of its files is a link', async () => {
    await freezeOne();
    const real = join(dirOf(), 'variant.md');
    const copy = join(outside, 'variant.md');
    writeFileSync(copy, readFileSync(real));
    rmSync(real);
    symlinkSync(copy, real);
    await expect(loadFrozen(root, 'review-depth')).rejects.toThrow(/variant\.md is not a regular file/);
  });

  it('a root that is itself reached through a link is fine: only what is below it is checked', async () => {
    const alias = join(outside, 'alias');
    symlinkSync(root, alias);
    const { digest } = await freeze(alias, { planText: planText('via-alias'), variant: VARIANT, current: CURRENT, at });
    expect(existsSync(join(dirOf('via-alias'), 'frozen.json'))).toBe(true);
    expect((await loadFrozen(alias, 'via-alias')).digest).toBe(digest);
  });
});

describe('what is written', () => {
  it('is only the experiment directory, with the files of the experiment, and nothing else in the root', async () => {
    const { runs } = await freezeOne();
    await appendRun(root, 'review-depth', resultFor(runs[0]!), at);
    await saveAnswers(root, 'review-depth', []);
    await saveDecision(root, 'review-depth', '{}\n');
    const entries = snapshot(root).map(line => line.split(' ')[0]!);
    expect(entries).toEqual([
      '.sdlc/',
      '.sdlc/cache/',
      '.sdlc/cache/experiments/',
      '.sdlc/cache/experiments/review-depth/',
      '.sdlc/cache/experiments/review-depth/current.md',
      '.sdlc/cache/experiments/review-depth/decision.json',
      '.sdlc/cache/experiments/review-depth/experiment.yaml',
      '.sdlc/cache/experiments/review-depth/frozen.json',
      '.sdlc/cache/experiments/review-depth/judge.json',
      '.sdlc/cache/experiments/review-depth/runs.jsonl',
      '.sdlc/cache/experiments/review-depth/variant.md',
    ]);
  });
});
