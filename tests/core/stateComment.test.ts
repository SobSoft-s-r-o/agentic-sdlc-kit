import { describe, expect, it } from 'vitest';
import {
  parseStateComment,
  renderStateComment,
  STATE_MARKER,
  StateCommentError,
} from '../../src/core/stateComment.js';
import { newTask } from '../../src/core/stateMachine.js';
import { BUILTIN_TYPES } from '../../src/core/taskTypes.js';
import type { TaskState } from '../../src/core/types.js';

const base = (): TaskState =>
  newTask({
    issue: 42,
    type: BUILTIN_TYPES.find(t => t.id === 'feature')!,
    summary: 'Do the thing',
    now: '2026-01-01T00:00:00.000Z',
  });

const rich = (): TaskState => ({
  ...base(),
  status: 'awaiting_deployment',
  phase: 'delivery',
  waitingOn: 'external',
  currentStep: 'Waiting for the deployment',
  nextStep: 'Record the deployment',
  agent: 'worker-1',
  targets: ['api', 'web'],
  pendingTargets: ['web'],
  prs: [
    { number: 11, scope: 'partial', mergeSha: 'abc123' },
    { number: 12, scope: 'final', mergeSha: 'def456' },
  ],
  stages: {
    planning: {
      revision: 2,
      publishedAt: '2026-01-01T01:00:00.000Z',
      approval: {
        source: 'comment',
        ref: 'https://example.test/issues/42#issuecomment-1',
        by: 'owner-login',
        at: '2026-01-01T02:00:00.000Z',
      },
    },
  },
  evidence: [{ kind: 'backup', ref: 'https://example.test/backup', at: '2026-01-01T03:00:00.000Z' }],
  finalMergedAt: '2026-01-01T04:00:00.000Z',
  deliveredBy: ['https://example.test/deployments/1'],
  updatedAt: '2026-01-01T05:00:00.000Z',
});

describe('renderStateComment', () => {
  it('starts with the marker on its own first line', () => {
    expect(STATE_MARKER).toBe('<!-- sdlc:state -->');
    expect(renderStateComment(base()).split('\n')[0]).toBe('<!-- sdlc:state -->');
  });

  it('puts the state in a fenced json block followed by a human line', () => {
    const state = base();
    const body = renderStateComment(state);
    expect(body).toContain('```json\n' + JSON.stringify(state, null, 2) + '\n```');
    const afterFence = body.slice(body.lastIndexOf('```') + 3).trim();
    expect(afterFence).toBe('_Managed by agentic-sdlc-kit. Do not edit._');
  });
});

describe('parseStateComment', () => {
  it('round-trips a fresh state', () => {
    const state = base();
    expect(parseStateComment(renderStateComment(state))).toStrictEqual(state);
  });

  it('round-trips a state with every kind of field populated', () => {
    const state = rich();
    expect(parseStateComment(renderStateComment(state))).toStrictEqual(state);
  });

  it('round-trips head-bound evidence and the auto-merge head, and reads state written before they existed', () => {
    const head = 'a'.repeat(40);
    const bound: TaskState = {
      ...base(),
      prs: [{ number: 12, scope: 'final', autoMergeHead: head, autoMergeAt: '2026-01-02T00:00:00.000Z' }],
      evidence: [
        { kind: 'review', ref: 'https://example.test/review', at: '2026-01-02T00:00:00.000Z', head },
        { kind: 'security', ref: 'https://example.test/security', at: '2026-01-02T00:01:00.000Z', head: 'b'.repeat(40) },
        { kind: 'backup', ref: 'https://example.test/backup', at: '2026-01-02T00:02:00.000Z' },
      ],
    };
    expect(parseStateComment(renderStateComment(bound))).toStrictEqual(bound);
    const before: TaskState = {
      ...base(),
      prs: [{ number: 12, scope: 'final', mergeSha: 'def456' }],
      evidence: [{ kind: 'backup', ref: 'https://example.test/backup', at: '2026-01-01T03:00:00.000Z' }],
    };
    const parsed = parseStateComment(renderStateComment(before)) as TaskState;
    expect(parsed).toStrictEqual(before);
    expect(parsed.evidence[0]).not.toHaveProperty('head');
    expect(parsed.prs[0]).not.toHaveProperty('autoMergeHead');
    expect(parsed.prs[0]).not.toHaveProperty('autoMergeAt');
  });

  it('round-trips type changes, reads state written before they existed, and refuses a malformed list', () => {
    const changed: TaskState = {
      ...base(),
      typeChanges: [
        { from: 'feature', to: 'tooling', at: '2026-01-02T00:00:00.000Z', ref: 'https://github.test/issues/42#issuecomment-7', source: 'comment' },
      ],
    };
    expect(parseStateComment(renderStateComment(changed))).toStrictEqual(changed);
    expect(parseStateComment(renderStateComment(base()))).not.toHaveProperty('typeChanges');
    const malformed = renderStateComment(base()).replace('"schema": 1', '"schema": 1, "typeChanges": {}');
    expect(() => parseStateComment(malformed)).toThrow('invalid "typeChanges"');
  });

  it('round-trips recorded gaps, reads state written before they existed, and refuses a malformed list', () => {
    const gapped: TaskState = {
      ...base(),
      gaps: [
        { at: '2026-01-02T00:00:00.000Z', rule: 'plan-not-approved', text: 'edit before approval', harness: 'claude', blocked: true },
        { at: '2026-01-02T00:01:00.000Z', rule: 'admin-merge', text: 'gh pr merge --admin', harness: 'codex', blocked: false },
      ],
    };
    expect(parseStateComment(renderStateComment(gapped))).toStrictEqual(gapped);
    expect(parseStateComment(renderStateComment(base()))).not.toHaveProperty('gaps');
    const render = (gaps: unknown): string => renderStateComment({ ...base(), gaps } as unknown as TaskState);
    expect(() => parseStateComment(render('x'))).toThrow(StateCommentError);
    expect(() => parseStateComment(render('x'))).toThrow('"gaps"');
    expect(() => parseStateComment(render({}))).toThrow('"gaps"');
  });

  it('round-trips lastUnsafeGapAt, reads state written before it existed, and refuses one that is not a string', () => {
    const marked: TaskState = { ...base(), lastUnsafeGapAt: '2026-01-02T00:00:00.000Z' };
    expect(parseStateComment(renderStateComment(marked))).toStrictEqual(marked);
    expect(parseStateComment(renderStateComment(base()))).not.toHaveProperty('lastUnsafeGapAt');
    const malformed = renderStateComment({ ...base(), lastUnsafeGapAt: 5 } as unknown as TaskState);
    expect(() => parseStateComment(malformed)).toThrow('invalid "lastUnsafeGapAt"');
  });

  it('reads state written before the flow fields existed, leaving doneAt, blocked and blockedMs undefined', () => {
    const { blocked: _blocked, ...legacy } = base();
    const parsed = parseStateComment(renderStateComment(legacy as TaskState));
    expect(parsed).not.toHaveProperty('doneAt');
    expect(parsed).not.toHaveProperty('blocked');
    expect(parsed).not.toHaveProperty('blockedMs');
    expect(parsed?.doneAt).toBeUndefined();
    expect(parsed?.blocked).toBeUndefined();
    expect(parsed?.blockedMs).toBeUndefined();
  });

  it('round-trips doneAt and refuses one that is not a string', () => {
    const done: TaskState = { ...base(), doneAt: '2026-01-02T00:00:00.000Z' };
    expect(parseStateComment(renderStateComment(done))).toStrictEqual(done);
    const malformed = renderStateComment({ ...base(), doneAt: 5 } as unknown as TaskState);
    expect(() => parseStateComment(malformed)).toThrow(StateCommentError);
    expect(() => parseStateComment(malformed)).toThrow('invalid "doneAt"');
  });

  it('round-trips blocked periods, open and closed, and refuses a malformed list', () => {
    const waited: TaskState = {
      ...base(),
      blocked: [
        { from: '2026-01-02T00:00:00.000Z', to: '2026-01-02T01:00:00.000Z', waitingOn: 'owner' },
        { from: '2026-01-03T00:00:00.000Z', waitingOn: 'external' },
      ],
    };
    expect(parseStateComment(renderStateComment(waited))).toStrictEqual(waited);
    expect(parseStateComment(renderStateComment({ ...base(), blocked: [] }))).toStrictEqual({ ...base(), blocked: [] });
    const render = (blocked: unknown): string => renderStateComment({ ...base(), blocked } as unknown as TaskState);
    expect(() => parseStateComment(render('x'))).toThrow(StateCommentError);
    expect(() => parseStateComment(render('x'))).toThrow('invalid "blocked"');
    expect(() => parseStateComment(render({}))).toThrow('invalid "blocked"');
    expect(() => parseStateComment(render([{ from: 1, waitingOn: 'owner' }]))).toThrow('invalid "blocked"');
    expect(() => parseStateComment(render([{ waitingOn: 'owner' }]))).toThrow('invalid "blocked"');
    expect(() => parseStateComment(render([{ from: 'a', to: 5, waitingOn: 'owner' }]))).toThrow('invalid "blocked"');
    expect(() => parseStateComment(render([{ from: 'a', waitingOn: 'nobody' }]))).toThrow('invalid "blocked"');
    expect(() => parseStateComment(render([{ from: 'a' }]))).toThrow('invalid "blocked"');
    expect(() => parseStateComment(render([null]))).toThrow('invalid "blocked"');
  });

  it('round-trips blockedMs and refuses a negative, non-finite or non-numeric value', () => {
    const counted: TaskState = { ...base(), blockedMs: 90_000 };
    expect(parseStateComment(renderStateComment(counted))).toStrictEqual(counted);
    const zero: TaskState = { ...base(), blockedMs: 0 };
    expect(parseStateComment(renderStateComment(zero))).toStrictEqual(zero);
    const render = (blockedMs: unknown): string => renderStateComment({ ...base(), blockedMs } as unknown as TaskState);
    expect(() => parseStateComment(render(-1))).toThrow(StateCommentError);
    expect(() => parseStateComment(render(-1))).toThrow('invalid "blockedMs"');
    expect(() => parseStateComment(render('x'))).toThrow('invalid "blockedMs"');
    // JSON has no Infinity: it is written as null, which is not a number either.
    expect(() => parseStateComment(render(Infinity))).toThrow('invalid "blockedMs"');
  });

  it('round-trips recorded gates, reads state written before they existed, and refuses a malformed list', () => {
    const gated: TaskState = {
      ...base(),
      gates: [
        {
          gate: 'task',
          head: 'a'.repeat(40),
          base: 'b'.repeat(40),
          mode: 'scoped',
          scopes: ['core'],
          levels: ['unit', 'integration'],
          passed: true,
          at: '2026-01-02T00:00:00.000Z',
        },
        {
          gate: 'release',
          head: 'c'.repeat(40),
          base: 'b'.repeat(40),
          mode: 'full',
          scopes: [],
          levels: [],
          passed: false,
          at: '2026-01-02T00:01:00.000Z',
        },
      ],
    };
    expect(parseStateComment(renderStateComment(gated))).toStrictEqual(gated);
    expect(parseStateComment(renderStateComment(base()))).not.toHaveProperty('gates');
    const render = (gates: unknown): string => renderStateComment({ ...base(), gates } as unknown as TaskState);
    expect(() => parseStateComment(render('x'))).toThrow(StateCommentError);
    expect(() => parseStateComment(render('x'))).toThrow('"gates"');
    expect(() => parseStateComment(render({}))).toThrow('"gates"');
    expect(() => parseStateComment(render([{ gate: 'task' }]))).toThrow('"gates"');
  });

  it('refuses a gate entry that is not an object with the right field types', () => {
    const entry = {
      gate: 'task',
      head: 'a'.repeat(40),
      base: 'b'.repeat(40),
      mode: 'scoped',
      scopes: ['core'],
      levels: ['unit'],
      passed: true,
      at: '2026-01-02T00:00:00.000Z',
    };
    const bad: unknown[] = [
      'x',
      null,
      [],
      { ...entry, gate: 1 },
      { ...entry, head: undefined },
      { ...entry, base: null },
      { ...entry, mode: 2 },
      { ...entry, at: undefined },
      { ...entry, scopes: 'core' },
      { ...entry, scopes: undefined },
      { ...entry, levels: {} },
      { ...entry, levels: undefined },
      { ...entry, passed: 'yes' },
      { ...entry, passed: undefined },
    ];
    for (const item of bad) {
      const body = renderStateComment({ ...base(), gates: [entry, item] } as unknown as TaskState);
      expect(() => parseStateComment(body), JSON.stringify(item)).toThrow(StateCommentError);
      expect(() => parseStateComment(body), JSON.stringify(item)).toThrow('"gates"');
    }
  });

  it('refuses a gap entry that is not an object with string at, rule, text, harness and boolean blocked', () => {
    const entry = { at: '2026-01-02T00:00:00.000Z', rule: 'rm-rf', text: 't', harness: 'gemini', blocked: false };
    const bad: unknown[] = [
      'x',
      null,
      [],
      { ...entry, at: 5 },
      { ...entry, rule: undefined },
      { ...entry, text: null },
      { ...entry, harness: 1 },
      { ...entry, blocked: 'yes' },
      { ...entry, blocked: undefined },
    ];
    for (const item of bad) {
      const body = renderStateComment({ ...base(), gaps: [entry, item] } as unknown as TaskState);
      expect(() => parseStateComment(body), JSON.stringify(item)).toThrow(StateCommentError);
      expect(() => parseStateComment(body), JSON.stringify(item)).toThrow('"gaps"');
    }
  });

  it('round-trips revoked evidence, reads state written before it existed, and refuses a malformed list', () => {
    const revoked: TaskState = {
      ...base(),
      revoked: [
        { kind: 'review', head: 'a'.repeat(40), at: '2026-01-02T00:00:00.000Z', reason: 'second review found a lost update' },
        { kind: 'security', head: 'B'.repeat(40), at: '2026-01-02T00:01:00.000Z', reason: 'an open injection' },
      ],
    };
    expect(parseStateComment(renderStateComment(revoked))).toStrictEqual(revoked);
    expect(parseStateComment(renderStateComment(base()))).not.toHaveProperty('revoked');
    const empty: TaskState = { ...base(), revoked: [] };
    expect(parseStateComment(renderStateComment(empty))).toStrictEqual(empty);
    const render = (value: unknown): string => renderStateComment({ ...base(), revoked: value } as unknown as TaskState);
    for (const bad of ['x', {}, 5, null]) {
      expect(() => parseStateComment(render(bad)), JSON.stringify(bad)).toThrow(StateCommentError);
      expect(() => parseStateComment(render(bad)), JSON.stringify(bad)).toThrow('invalid "revoked"');
    }
  });

  it('refuses a revoked entry that is not an object with a kind of review or security and string head, at and reason', () => {
    const entry = { kind: 'review', head: 'a'.repeat(40), at: '2026-01-02T00:00:00.000Z', reason: 'r' };
    const bad: unknown[] = [
      'x',
      null,
      [],
      { ...entry, kind: 'backup' },
      { ...entry, kind: 'dry_run' },
      { ...entry, kind: undefined },
      { ...entry, kind: 5 },
      { ...entry, head: 5 },
      { ...entry, head: undefined },
      { ...entry, at: null },
      { ...entry, at: undefined },
      { ...entry, reason: 1 },
      { ...entry, reason: undefined },
    ];
    for (const item of bad) {
      const body = renderStateComment({ ...base(), revoked: [entry, item] } as unknown as TaskState);
      expect(() => parseStateComment(body), JSON.stringify(item)).toThrow(StateCommentError);
      expect(() => parseStateComment(body), JSON.stringify(item)).toThrow('"revoked"');
    }
  });

  it('round-trips text that contains code fences, markers and markdown', () => {
    const state = { ...base(), summary: 'Use ```json\n{}\n``` and <!-- sdlc:state --> in docs' };
    expect(parseStateComment(renderStateComment(state))).toStrictEqual(state);
  });

  it('returns null when the marker is absent', () => {
    expect(parseStateComment('Just a normal comment')).toBeNull();
    expect(parseStateComment('```json\n{"schema":1,"issue":1}\n```')).toBeNull();
    expect(parseStateComment('')).toBeNull();
  });

  it('returns null when the marker is not at the start of the body', () => {
    const quoted = `Replying to this:\n${renderStateComment(base())}`;
    expect(parseStateComment(quoted)).toBeNull();
  });

  it('tolerates leading whitespace before the marker', () => {
    const state = base();
    expect(parseStateComment(`\n  \n${renderStateComment(state)}`)).toStrictEqual(state);
  });

  it('accepts CRLF line endings, as GitHub may store edited comments', () => {
    const state = rich();
    const crlf = renderStateComment(state).replace(/\n/g, '\r\n');
    expect(parseStateComment(crlf)).toStrictEqual(state);
  });

  it('parses the first json fence when there are several', () => {
    const state = base();
    const body = `${renderStateComment(state)}\n\n\`\`\`json\n{"schema":1,"issue":999}\n\`\`\`\n`;
    expect(parseStateComment(body)).toStrictEqual(state);
  });

  it('throws StateCommentError when the marker is followed by broken JSON', () => {
    const body = `${STATE_MARKER}\n\`\`\`json\n{ "schema": 1, \n\`\`\``;
    expect(() => parseStateComment(body)).toThrow(StateCommentError);
  });

  it('throws StateCommentError when the marker has no json fence', () => {
    expect(() => parseStateComment(STATE_MARKER)).toThrow(StateCommentError);
    expect(() => parseStateComment(`${STATE_MARKER}\n{"schema":1,"issue":1}`)).toThrow(StateCommentError);
  });

  it('throws StateCommentError when the JSON is not an object', () => {
    for (const json of ['null', '[]', '42', '"text"']) {
      expect(() => parseStateComment(`${STATE_MARKER}\n\`\`\`json\n${json}\n\`\`\``), json).toThrow(
        StateCommentError,
      );
    }
  });

  it('throws StateCommentError for an unsupported schema version', () => {
    const body = renderStateComment({ ...base(), schema: 2 as unknown as 1 });
    expect(() => parseStateComment(body)).toThrow(StateCommentError);
  });

  it('throws StateCommentError when the issue is not a number', () => {
    const body = renderStateComment({ ...base(), issue: '42' as unknown as number });
    expect(() => parseStateComment(body)).toThrow(StateCommentError);
  });

  it('throws StateCommentError naming each mistyped or missing field', () => {
    const cases: Array<[string, unknown]> = [
      ['status', 5],
      ['status', undefined],
      ['phase', null],
      ['phase', undefined],
      ['type', 7],
      ['type', undefined],
      ['updatedAt', 1_700_000_000],
      ['updatedAt', undefined],
      ['targets', 'api'],
      ['targets', undefined],
      ['pendingTargets', { api: true }],
      ['pendingTargets', undefined],
      ['prs', 'none'],
      ['prs', undefined],
      ['evidence', null],
      ['evidence', undefined],
      ['stages', []],
      ['stages', 'planning'],
      ['stages', null],
      ['stages', undefined],
    ];
    for (const [field, value] of cases) {
      const label = `${field}=${String(value)}`;
      const body = renderStateComment({ ...base(), [field]: value } as unknown as TaskState);
      expect(() => parseStateComment(body), label).toThrow(StateCommentError);
      expect(() => parseStateComment(body), label).toThrow(`"${field}"`);
    }
  });

  it('accepts a state whose optional fields are absent', () => {
    const state = base();
    expect(state.outcome).toBeUndefined();
    expect(parseStateComment(renderStateComment(state))).toStrictEqual(state);
  });

  it('names the error class', () => {
    expect.assertions(2);
    try {
      parseStateComment(STATE_MARKER);
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).name).toBe('StateCommentError');
    }
  });
});
