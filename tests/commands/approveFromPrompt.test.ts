import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { approve, registerApproveCommand } from '../../src/commands/approve.js';
import type { CommandContext } from '../../src/commands/context.js';
import { evidenceAdd } from '../../src/commands/evidence.js';
import { reviewHandoff } from '../../src/commands/review.js';
import { stagePublish, stageStart } from '../../src/commands/stage.js';
import { taskNew, taskReopen } from '../../src/commands/task.js';
import { loadConfig, typeRegistry, type Config } from '../../src/config/schema.js';
import { STATE_MARKER } from '../../src/core/stateComment.js';
import { applyEvent } from '../../src/core/stateMachine.js';
import type { TaskState } from '../../src/core/types.js';
import { appendJsonLine, cachePath, PROMPTS_FILE, type LoggedPrompt } from '../../src/hooks/localLog.js';
import { promptNormSha256, promptRef, promptSha256 } from '../../src/hooks/session.js';
import { FakeTracker } from '../support/fakeTracker.js';
import { githubToken } from '../support/secrets.js';

const cfg = loadConfig(join(dirname(fileURLToPath(import.meta.url)), '../fixtures/config/valid.yaml'));
const enforceCfg: Config = { ...cfg, mode: 'enforce' };
const OWNER = 'shop-owner';
const TEXT = 'schvaľujem';
/**
 * GitHub's clock starts at 2026-05-15 and the command clock at 2026-06-01. A prompt of this time is
 * after anything published in these tests; `LONG_BEFORE` is before everything.
 */
const PROMPT_AT = '2026-05-20T00:00:00.000Z';
const LONG_BEFORE = '2026-05-01T00:00:00.000Z';

let dir: string;
let summary: string;
let exitCode: typeof process.exitCode;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'sdlc-from-prompt-'));
  summary = join(dir, 'summary.md');
  await writeFile(summary, 'Goal: add search.');
  exitCode = process.exitCode;
});
afterEach(async () => {
  process.exitCode = exitCode;
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

function setup(config: Config = cfg, name = 'main') {
  const tracker = new FakeTracker();
  tracker.startClockAt('2026-05-15T00:00:00.000Z');
  tracker.owners = [...config.owners];
  tracker.agents = [...config.agents];
  const out: unknown[] = [];
  const err: string[] = [];
  let tick = 0;
  const root = join(dir, name);
  const ctx: CommandContext = {
    tracker,
    cfg: config,
    now: () => new Date(Date.UTC(2026, 5, 1, 0, 0, ++tick)).toISOString(),
    out: data => out.push(data),
    err: text => err.push(text),
    repoRoot: root,
  };
  return { tracker, ctx, out, err, root };
}
type Harness = ReturnType<typeof setup>;

const stateOf = async (tracker: FakeTracker, issue: number): Promise<TaskState> => (await tracker.getTask(issue)).state;
/** The comments a person sees: not the hidden state comment. */
const visible = (tracker: FakeTracker, issue: number) =>
  tracker.comments.filter(comment => comment.issue === issue && !comment.body.startsWith(STATE_MARKER));
const quoted = (tracker: FakeTracker, issue: number) =>
  visible(tracker, issue).filter(comment => comment.body.startsWith("Owner's "));

/** A prompt record as the hook writes it for `text`. */
const promptRecord = (over: Partial<LoggedPrompt> = {}, text = TEXT): LoggedPrompt => ({
  at: PROMPT_AT,
  harness: 'claude',
  sessionId: 's1',
  promptId: 'p1',
  sha256: promptSha256(text),
  normSha256: promptNormSha256(text),
  ...over,
});
const logPrompt = (h: Harness, record: LoggedPrompt = promptRecord()): Promise<void> =>
  appendJsonLine(h.root, PROMPTS_FILE, record);

const newTask = (h: Harness, type = 'feature'): Promise<number> =>
  taskNew(h.ctx, { title: 'Add search', summary: 'Search box', type }).then(result => result.issue);

/** A feature task paused on the owner's approval of its brainstorming. */
async function pausedFeature(h: Harness): Promise<number> {
  const issue = await newTask(h);
  await stageStart(h.ctx, issue, 'brainstorming');
  await stagePublish(h.ctx, issue, 'brainstorming', { file: summary, needsApproval: true });
  return issue;
}

/** An analysis task whose result is published and waits for the owner's acceptance. */
async function publishedAnalysis(h: Harness): Promise<number> {
  const issue = await newTask(h, 'analysis');
  await stageStart(h.ctx, issue, 'analysis');
  await stagePublish(h.ctx, issue, 'analysis', { file: summary, needsApproval: false });
  return issue;
}

/** A production-data task whose final PR was recorded as merged at 2026-06-02. */
async function mergedProductionData(h: Harness): Promise<number> {
  const issue = await newTask(h, 'production-data');
  await evidenceAdd(h.ctx, issue, { kind: 'backup', ref: 'b' });
  await evidenceAdd(h.ctx, issue, { kind: 'dry_run', ref: 'd' });
  h.tracker.prs.push({
    issue,
    number: 50,
    url: 'https://github.test/pull/50',
    merged: false,
    baseRef: 'main',
    body: `Related to #${issue}\nScope: final`,
  });
  await reviewHandoff(h.ctx, issue, { pr: 50 });
  const { state } = await h.tracker.getTask(issue);
  const type = typeRegistry(cfg).get('production-data')!;
  await h.tracker.writeState(
    issue,
    applyEvent(state, { kind: 'pr_merged', pr: 50, scope: 'final', mergeSha: 'abc123' }, type, '2026-06-02T00:00:00.000Z'),
  );
  return issue;
}

const fromPrompt = (text = TEXT, key = 'p1') => ({ key, text });

/** The state and the visible comments of the task, to show that a refusal changed nothing. */
const snapshot = async (h: Harness, issue: number) => ({
  state: await stateOf(h.tracker, issue),
  comments: visible(h.tracker, issue).length,
  writes: h.tracker.writes,
});

describe('approve --from-prompt', () => {
  it('records the decision as prompt-judged, by the owner, with the reference and the time of the prompt', async () => {
    const h = setup();
    const issue = await pausedFeature(h);
    await logPrompt(h);

    const state = await approve(h.ctx, issue, { action: 'approve', fromPrompt: fromPrompt() });

    expect(state.stages.brainstorming?.approval).toEqual({
      source: 'prompt-judged',
      ref: promptRef('claude', 's1', 'p1', 'approve-brainstorming', TEXT),
      by: OWNER,
      at: PROMPT_AT,
    });
    expect(state).toMatchObject({ status: 'in_progress', waitingOn: 'agent' });
    expect(await stateOf(h.tracker, issue)).toEqual(state);
  });

  it('quotes the owner on the issue in one comment, posted before the state is written', async () => {
    const h = setup();
    const issue = await pausedFeature(h);
    await logPrompt(h);
    const calls: string[] = [];
    const post = h.tracker.postComment.bind(h.tracker);
    const write = h.tracker.writeState.bind(h.tracker);
    vi.spyOn(h.tracker, 'postComment').mockImplementation(async (number, body) => {
      calls.push('postComment');
      return post(number, body);
    });
    vi.spyOn(h.tracker, 'writeState').mockImplementation(async (...args) => {
      calls.push('writeState');
      return write(...args);
    });

    await approve(h.ctx, issue, { action: 'approve', fromPrompt: fromPrompt() });

    expect(calls).toEqual(['postComment', 'writeState']);
    expect(quoted(h.tracker, issue).map(comment => comment.body)).toEqual([
      "Owner's approve of brainstorming (revision 1), from the prompt:\n\n> schvaľujem",
    ]);
  });

  it('quotes at most 280 characters, and withholds a quote that may hold a secret', async () => {
    const long = `ok, go ahead. ${'x'.repeat(400)}`;
    const h = setup();
    const issue = await pausedFeature(h);
    await logPrompt(h, promptRecord({}, long));
    await approve(h.ctx, issue, { action: 'approve', fromPrompt: fromPrompt(long) });
    expect(quoted(h.tracker, issue)[0]?.body).toBe(
      `Owner's approve of brainstorming (revision 1), from the prompt:\n\n> ${long.slice(0, 280)}…`,
    );

    const secret = `go ahead, ${githubToken()}`;
    const other = setup(cfg, 'other');
    const second = await pausedFeature(other);
    await logPrompt(other, promptRecord({}, secret));
    const state = await approve(other.ctx, second, { action: 'approve', fromPrompt: fromPrompt(secret) });
    expect(quoted(other.tracker, second)[0]?.body).toBe(
      "Owner's approve of brainstorming (revision 1), from the prompt:\n\n> quote withheld: it may contain a secret",
    );
    expect(state.stages.brainstorming?.approval?.source).toBe('prompt-judged');
    expect(JSON.stringify(other.tracker.comments)).not.toContain(githubToken());
  });

  it('builds the reference from the prompt as the hook saw it, whatever whitespace the agent hands over', async () => {
    const typed = 'ok,  looks good\r\ngo ahead  ';
    const h = setup();
    const issue = await pausedFeature(h);
    await logPrompt(h, promptRecord({}, typed));

    const state = await approve(h.ctx, issue, { action: 'approve', fromPrompt: fromPrompt('ok,  looks good\ngo ahead\n') });

    expect(state.stages.brainstorming?.approval?.ref).toBe(promptRef('claude', 's1', 'p1', 'approve-brainstorming', typed));
  });

  it('refuses a prompt run again once its decision is recorded, posting and writing nothing more', async () => {
    const h = setup();
    const issue = await pausedFeature(h);
    await logPrompt(h);
    await approve(h.ctx, issue, { action: 'approve', fromPrompt: fromPrompt() });
    const before = await snapshot(h, issue);

    // The task no longer waits for the decision, so this is refused before the prompt log is read.
    await expect(approve(h.ctx, issue, { action: 'approve', fromPrompt: fromPrompt('schvaľujem\n') })).rejects.toThrow(
      `#${issue} waits for no owner decision`,
    );

    expect(await snapshot(h, issue)).toEqual(before);
  });

  it('records a Gemini prompt, which has no id, by its time, with the reference named by the decision', async () => {
    const h = setup();
    const issue = await pausedFeature(h);
    await logPrompt(h, promptRecord({ harness: 'gemini', promptId: undefined }));

    const state = await approve(h.ctx, issue, { action: 'approve', fromPrompt: fromPrompt(TEXT, PROMPT_AT) });

    expect(state.stages.brainstorming?.approval?.ref).toBe(`prompt:gemini:s1:approve-brainstorming:${promptSha256(TEXT).slice(0, 16)}`);
  });

  it('is allowed in enforce mode', async () => {
    const h = setup(enforceCfg);
    const issue = await pausedFeature(h);
    await logPrompt(h);
    const state = await approve(h.ctx, issue, { action: 'approve', fromPrompt: fromPrompt() });
    expect(state.stages.brainstorming?.approval?.source).toBe('prompt-judged');
  });

  describe('is exclusive with the other sources', () => {
    it.each([
      [{ commentUrl: 'https://github.test/issues/1#issuecomment-1' }],
      [{ unverified: true }],
      [{ commentUrl: 'https://github.test/issues/1#issuecomment-1', unverified: true }],
    ])('refuses it together with %j, before reading anything', async extra => {
      const h = setup();
      const issue = await pausedFeature(h);
      await logPrompt(h);
      const before = await snapshot(h, issue);

      await expect(approve(h.ctx, issue, { action: 'approve', fromPrompt: fromPrompt(), ...extra })).rejects.toThrow(
        /--from-prompt.*(--comment-url|--unverified)/,
      );

      expect(await snapshot(h, issue)).toEqual(before);
    });
  });

  describe('refuses, naming the reason, and changes nothing', () => {
    const refusals: Array<[string, (h: Harness) => Promise<void>, ReturnType<typeof fromPrompt>, RegExp]> = [
      ['an unknown key', async h => logPrompt(h), fromPrompt(TEXT, 'nope'), /no prompt with the key nope/],
      ['a key that is not safe', async h => logPrompt(h), fromPrompt(TEXT, '$(id)'), /key is not valid/],
      ['an empty prompt log', async () => undefined, fromPrompt(), /no prompt with the key p1/],
      [
        'a record from before the normalised hash',
        async h => logPrompt(h, promptRecord({ normSha256: undefined })),
        fromPrompt(),
        /no normalised hash/,
      ],
      [
        'text that is not the prompt',
        async h => logPrompt(h),
        fromPrompt('schvaľujem, ale zmeň X'),
        /the text does not match the owner's prompt p1; ask the owner to write the short phrase/,
      ],
      ['empty text', async h => logPrompt(h), fromPrompt(' \n'), /text is empty/],
      [
        'a prompt that the owner followed with another',
        async h => {
          await logPrompt(h);
          await logPrompt(h, promptRecord({ promptId: 'p2', at: '2026-05-21T00:00:00.000Z' }, 'and one more thing'));
        },
        fromPrompt(),
        /written again/,
      ],
      [
        'a prompt older than the published revision',
        async h => logPrompt(h, promptRecord({ at: LONG_BEFORE })),
        fromPrompt(),
        /older than the published revision/,
      ],
    ];

    it.each(refusals)('%s', async (_name, seed, given, reason) => {
      const h = setup();
      const issue = await pausedFeature(h);
      await seed(h);
      const before = await snapshot(h, issue);

      await expect(approve(h.ctx, issue, { action: 'approve', fromPrompt: given })).rejects.toThrow(reason);

      expect(await snapshot(h, issue)).toEqual(before);
      expect(quoted(h.tracker, issue)).toEqual([]);
    });

    it('a prompt from before a new revision of the stage was published', async () => {
      const h = setup();
      const issue = await pausedFeature(h);
      await logPrompt(h, promptRecord({ at: new Date(Date.parse((await stateOf(h.tracker, issue)).stages.brainstorming!.publishedAt!) + 1).toISOString() }));
      await stagePublish(h.ctx, issue, 'brainstorming', { file: summary, needsApproval: true });
      const before = await snapshot(h, issue);

      await expect(approve(h.ctx, issue, { action: 'approve', fromPrompt: fromPrompt() })).rejects.toThrow(
        /older than the published revision/,
      );

      expect(await snapshot(h, issue)).toEqual(before);
    });

    it('a prompt at the very time of the publish', async () => {
      const h = setup();
      const issue = await pausedFeature(h);
      const publishedAt = (await stateOf(h.tracker, issue)).stages.brainstorming!.publishedAt!;
      await logPrompt(h, promptRecord({ at: publishedAt }));
      await expect(approve(h.ctx, issue, { action: 'approve', fromPrompt: fromPrompt() })).rejects.toThrow(
        /older than the published revision/,
      );
    });

    it('a task where the decision does not fit, before it reads the prompt log', async () => {
      const h = setup();
      const issue = await newTask(h);
      await logPrompt(h);
      await expect(approve(h.ctx, issue, { action: 'accept', fromPrompt: fromPrompt() })).rejects.toThrow(
        /does not end on owner acceptance/,
      );
      expect(quoted(h.tracker, issue)).toEqual([]);
    });

    it('a decision the task does not wait for, naming the one it waits for', async () => {
      const h = setup();
      const issue = await publishedAnalysis(h);
      await logPrompt(h);
      const before = await snapshot(h, issue);

      await expect(approve(h.ctx, issue, { action: 'approve', fromPrompt: fromPrompt() })).rejects.toThrow(
        `#${issue} waits for the owner's accept, not approve`,
      );

      expect(await snapshot(h, issue)).toEqual(before);
      expect(quoted(h.tracker, issue)).toEqual([]);
    });

    it('a decision when the task waits for none, saying so', async () => {
      const h = setup();
      const issue = await newTask(h);
      await stageStart(h.ctx, issue, 'brainstorming');
      await stagePublish(h.ctx, issue, 'brainstorming', { file: summary, needsApproval: false });
      await logPrompt(h);
      const before = await snapshot(h, issue);

      await expect(approve(h.ctx, issue, { action: 'approve', fromPrompt: fromPrompt() })).rejects.toThrow(
        `#${issue} waits for no owner decision`,
      );

      expect(await snapshot(h, issue)).toEqual(before);
    });

    it('a context that does not know the repository, so cannot find the prompt log', async () => {
      const h = setup();
      const issue = await pausedFeature(h);
      await logPrompt(h);
      const { repoRoot: _repoRoot, ...withoutRoot } = h.ctx;
      await expect(approve(withoutRoot, issue, { action: 'approve', fromPrompt: fromPrompt() })).rejects.toThrow(
        /prompt log/,
      );
      expect(quoted(h.tracker, issue)).toEqual([]);
    });

    it('a failed comment, leaving the state alone', async () => {
      const h = setup();
      const issue = await pausedFeature(h);
      await logPrompt(h);
      const before = await stateOf(h.tracker, issue);
      h.tracker.failNext('postComment');

      await expect(approve(h.ctx, issue, { action: 'approve', fromPrompt: fromPrompt() })).rejects.toThrow(
        /postComment failed.*the state was not changed/,
      );

      expect(await stateOf(h.tracker, issue)).toEqual(before);
    });
  });

  describe('who the decision is recorded for', () => {
    const severalOwners: Config = { ...cfg, owners: [OWNER, 'second-owner'] };

    it('refuses when several owners are configured and the tool runs as none of them', async () => {
      const h = setup(severalOwners);
      h.tracker.login = 'sdlc-bot';
      const issue = await pausedFeature(h);
      await logPrompt(h);
      const before = await snapshot(h, issue);

      await expect(approve(h.ctx, issue, { action: 'approve', fromPrompt: fromPrompt() })).rejects.toThrow(
        /several owners are configured/,
      );

      expect(await snapshot(h, issue)).toEqual(before);
    });

    it('records the login when it is one of several owners', async () => {
      const h = setup(severalOwners);
      h.tracker.login = 'second-owner';
      const issue = await pausedFeature(h);
      await logPrompt(h);
      const state = await approve(h.ctx, issue, { action: 'approve', fromPrompt: fromPrompt() });
      expect(state.stages.brainstorming?.approval?.by).toBe('second-owner');
    });

    it('records the one owner whatever login the tool runs as, without asking for it', async () => {
      const h = setup();
      h.tracker.login = 'agent-login';
      const issue = await pausedFeature(h);
      await logPrompt(h);
      const login = vi.spyOn(h.tracker, 'authenticatedLogin');
      const state = await approve(h.ctx, issue, { action: 'approve', fromPrompt: fromPrompt() });
      expect(state.stages.brainstorming?.approval?.by).toBe(OWNER);
      expect(login).not.toHaveBeenCalled();
    });
  });

  describe('the prompt must be later than what the decision acts on', () => {
    it('accept: later than the published result', async () => {
      const h = setup();
      const issue = await publishedAnalysis(h);
      const publishedAt = (await stateOf(h.tracker, issue)).resultPublishedAt!;
      await logPrompt(h, promptRecord({ at: LONG_BEFORE }));
      await expect(approve(h.ctx, issue, { action: 'accept', fromPrompt: fromPrompt() })).rejects.toThrow(
        new RegExp(`older than the published result \\(${publishedAt.replace(/\./g, '\\.')}\\)`),
      );

      await logPrompt(h, promptRecord({ promptId: 'p2', at: PROMPT_AT }));
      const state = await approve(h.ctx, issue, { action: 'accept', fromPrompt: fromPrompt(TEXT, 'p2') });

      expect(state).toMatchObject({ status: 'done', outcome: 'completed' });
      expect(state.outcomeApproval).toMatchObject({ source: 'prompt-judged', by: OWNER, at: PROMPT_AT });
      expect(state.outcomeApproval?.ref).toBe(promptRef('claude', 's1', 'p2', 'accept', TEXT));
      expect(quoted(h.tracker, issue).map(comment => comment.body)).toEqual([
        "Owner's accept of the result, from the prompt:\n\n> schvaľujem",
      ]);
    });

    it('ran: later than the merge of the final PR', async () => {
      const h = setup();
      const issue = await mergedProductionData(h);
      await logPrompt(h, promptRecord({ at: '2026-06-01T12:00:00.000Z' }));
      await expect(approve(h.ctx, issue, { action: 'ran', fromPrompt: fromPrompt() })).rejects.toThrow(
        /older than the merge of the final PR \(2026-06-02T00:00:00\.000Z\)/,
      );

      await logPrompt(h, promptRecord({ promptId: 'p2', at: '2026-06-03T00:00:00.000Z' }));
      const state = await approve(h.ctx, issue, { action: 'ran', fromPrompt: fromPrompt(TEXT, 'p2') });

      expect(state).toMatchObject({ status: 'done', outcome: 'completed' });
      expect(state.outcomeApproval).toMatchObject({ source: 'prompt-judged', by: OWNER });
      expect(quoted(h.tracker, issue).map(comment => comment.body)).toEqual([
        "Owner's confirmation that the run was done (ran), from the prompt:\n\n> schvaľujem",
      ]);
    });

    describe('cancel: later than the start of the task, and than a reopen', () => {
      const CANCEL = 'cancel it, we no longer need it';

      it('refuses a prompt older than the task, saying so, and changes nothing', async () => {
        const h = setup();
        const issue = await pausedFeature(h);
        const startedAt = (await stateOf(h.tracker, issue)).stages.brainstorming!.publishedAt!;
        await logPrompt(h, promptRecord({ at: LONG_BEFORE }, CANCEL));
        const before = await snapshot(h, issue);

        await expect(
          approve(h.ctx, issue, { action: 'cancel', reason: 'No longer needed', fromPrompt: fromPrompt(CANCEL) }),
        ).rejects.toThrow(new RegExp(`older than the start of the task \\(${startedAt.replace(/\./g, '\\.')}\\)`));

        expect(await snapshot(h, issue)).toEqual(before);
        expect(quoted(h.tracker, issue)).toEqual([]);
      });

      it('takes a prompt that is newer; the reason is needed and is checked before anything is posted', async () => {
        const h = setup();
        const issue = await pausedFeature(h);
        await logPrompt(h, promptRecord({}, CANCEL));
        const before = await snapshot(h, issue);

        await expect(approve(h.ctx, issue, { action: 'cancel', fromPrompt: fromPrompt(CANCEL) })).rejects.toThrow(
          'cancel needs a reason (--reason <text>)',
        );
        expect(await snapshot(h, issue)).toEqual(before);

        const state = await approve(h.ctx, issue, {
          action: 'cancel',
          reason: 'No longer needed',
          fromPrompt: fromPrompt(CANCEL),
        });

        expect(state).toMatchObject({ status: 'done', outcome: 'cancelled', cancelReason: 'No longer needed' });
        expect(state.outcomeApproval).toMatchObject({ source: 'prompt-judged', by: OWNER, at: PROMPT_AT });
        const [quote, report] = visible(h.tracker, issue).slice(-2).map(comment => comment.body);
        expect(quote).toBe("Owner's cancel of the task, from the prompt:\n\n> cancel it, we no longer need it");
        expect(report).toMatch(/^### Cancelled/);
      });

      it('counts from the earliest time recorded, not the latest: a prompt between two stages is newer than the task', async () => {
        const h = setup();
        const issue = await pausedFeature(h);
        const first = (await stateOf(h.tracker, issue)).stages.brainstorming!.publishedAt!;
        await stageStart(h.ctx, issue, 'planning');
        await stagePublish(h.ctx, issue, 'planning', { file: summary, needsApproval: false });
        const second = (await stateOf(h.tracker, issue)).stages.planning!.publishedAt!;
        const between = new Date(Date.parse(first) + 1).toISOString();
        expect(Date.parse(between)).toBeLessThan(Date.parse(second));
        await logPrompt(h, promptRecord({ at: between }, CANCEL));

        const state = await approve(h.ctx, issue, {
          action: 'cancel',
          reason: 'No longer needed',
          fromPrompt: fromPrompt(CANCEL),
        });

        expect(state).toMatchObject({ status: 'done', outcome: 'cancelled' });
      });

      it('dates the task by evidence when nothing is published yet', async () => {
        const h = setup();
        const issue = await newTask(h, 'production-data');
        await evidenceAdd(h.ctx, issue, { kind: 'backup', ref: 'b' });
        const startedAt = (await stateOf(h.tracker, issue)).evidence[0]!.at;
        await logPrompt(h, promptRecord({ at: PROMPT_AT }, CANCEL));

        await expect(
          approve(h.ctx, issue, { action: 'cancel', reason: 'No longer needed', fromPrompt: fromPrompt(CANCEL) }),
        ).rejects.toThrow(new RegExp(`older than the start of the task \\(${startedAt.replace(/\./g, '\\.')}\\)`));

        await logPrompt(h, promptRecord({ promptId: 'p2', at: '2026-06-02T00:00:00.000Z' }, CANCEL));
        const state = await approve(h.ctx, issue, {
          action: 'cancel',
          reason: 'No longer needed',
          fromPrompt: fromPrompt(CANCEL, 'p2'),
        });
        expect(state).toMatchObject({ status: 'done', outcome: 'cancelled' });
      });

      it('refuses a prompt written before a reopen, and takes one written after it', async () => {
        const h = setup();
        const issue = await pausedFeature(h);
        await approve(h.ctx, issue, { action: 'cancel', reason: 'Not now', unverified: true });
        await taskReopen(h.ctx, issue);
        const { reopenedAt } = await stateOf(h.tracker, issue);
        expect(reopenedAt).toBeDefined();
        // Newer than the task's first publish (2026-05-15), older than the reopen (2026-06-01).
        await logPrompt(h, promptRecord({ at: PROMPT_AT }, CANCEL));
        const before = await snapshot(h, issue);

        await expect(
          approve(h.ctx, issue, { action: 'cancel', reason: 'No longer needed', fromPrompt: fromPrompt(CANCEL) }),
        ).rejects.toThrow(new RegExp(`older than the reopen of the task \\(${reopenedAt!.replace(/\./g, '\\.')}\\)`));
        expect(await snapshot(h, issue)).toEqual(before);

        await logPrompt(h, promptRecord({ promptId: 'p2', at: '2026-06-02T00:00:00.000Z' }, CANCEL));
        const state = await approve(h.ctx, issue, {
          action: 'cancel',
          reason: 'No longer needed',
          fromPrompt: fromPrompt(CANCEL, 'p2'),
        });
        expect(state).toMatchObject({ status: 'done', outcome: 'cancelled' });
        expect(state.outcomeApproval?.at).toBe('2026-06-02T00:00:00.000Z');
      });

      it('refuses when nothing is recorded that could date the task, and points at --comment-url', async () => {
        const h = setup();
        const issue = await newTask(h);
        await logPrompt(h, promptRecord({}, CANCEL));
        const before = await snapshot(h, issue);

        await expect(
          approve(h.ctx, issue, { action: 'cancel', reason: 'No longer needed', fromPrompt: fromPrompt(CANCEL) }),
        ).rejects.toThrow(/nothing is recorded.*--comment-url/s);

        expect(await snapshot(h, issue)).toEqual(before);
        expect(quoted(h.tracker, issue)).toEqual([]);
      });
    });
  });

  it('writes nothing of the prompt to the cache of the repository', async () => {
    const h = setup();
    const issue = await pausedFeature(h);
    await logPrompt(h);
    const log = join(cachePath(h.root, PROMPTS_FILE));
    const before = await readFile(log, 'utf8');

    await approve(h.ctx, issue, { action: 'approve', fromPrompt: fromPrompt() });

    const cache = dirname(log);
    expect(await readdir(cache)).toEqual([PROMPTS_FILE]);
    expect(await readFile(log, 'utf8')).toBe(before);
    expect(before).not.toContain(TEXT);
  });
});

describe('sdlc approve --from-prompt', () => {
  function program(h: Harness, readStdin: () => Promise<string>): Command {
    const root = new Command().exitOverride();
    registerApproveCommand(root, () => h.ctx, readStdin);
    return root;
  }
  const run = (root: Command, ...args: string[]) => root.parseAsync(['node', 'sdlc', ...args]);

  it('reads the prompt from stdin and records the decision', async () => {
    const h = setup();
    const issue = await pausedFeature(h);
    await logPrompt(h);

    await run(program(h, async () => 'schvaľujem\n'), 'approve', String(issue), 'approve', '--from-prompt', 'p1');

    expect(h.err).toEqual([]);
    expect(h.out.at(-1)).toBe(`#${issue}: In progress, Brainstorming, waiting on Agent`);
    expect((await stateOf(h.tracker, issue)).stages.brainstorming?.approval?.source).toBe('prompt-judged');
  });

  it('refuses an empty stdin, saying so', async () => {
    const h = setup();
    const issue = await pausedFeature(h);
    await logPrompt(h);

    await run(program(h, async () => ''), 'approve', String(issue), 'approve', '--from-prompt', 'p1');

    expect(process.exitCode).toBe(1);
    expect(h.err.join('\n')).toMatch(/text is empty/);
    expect((await stateOf(h.tracker, issue)).stages.brainstorming?.approval).toBeUndefined();
  });

  it('refuses a prompt that does not prove, with the reason, and a failing exit code', async () => {
    const h = setup();
    const issue = await pausedFeature(h);
    await logPrompt(h);

    await run(program(h, async () => 'something else'), 'approve', String(issue), 'approve', '--from-prompt', 'p1');

    expect(process.exitCode).toBe(1);
    expect(h.err.join('\n')).toContain("the text does not match the owner's prompt p1");
  });

  it('refuses the other sources next to it, without reading stdin', async () => {
    const h = setup();
    const issue = await pausedFeature(h);
    const readStdin = vi.fn(async () => TEXT);

    await run(program(h, readStdin), 'approve', String(issue), 'approve', '--from-prompt', 'p1', '--unverified');

    expect(process.exitCode).toBe(1);
    expect(h.err.join('\n')).toMatch(/--from-prompt/);
    expect(readStdin).not.toHaveBeenCalled();
  });

  it('does not read stdin for the other routes', async () => {
    const h = setup();
    const issue = await pausedFeature(h);
    const readStdin = vi.fn(async () => TEXT);

    await run(program(h, readStdin), 'approve', String(issue), 'approve', '--unverified');

    expect(readStdin).not.toHaveBeenCalled();
    expect((await stateOf(h.tracker, issue)).stages.brainstorming?.approval?.source).toBe('unverified');
  });
});
