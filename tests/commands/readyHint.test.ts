import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { readyHint } from '../../src/commands/context.js';
import { loadConfig, typeRegistry, type Config } from '../../src/config/schema.js';
import { newTask, noReadyBlockHint } from '../../src/core/stateMachine.js';
import type { TaskState } from '../../src/core/types.js';
import { READY } from '../support/ready.js';

const base = loadConfig(join(dirname(fileURLToPath(import.meta.url)), '../fixtures/config/valid.yaml'));
const flow: Config = { ...base, flow: { wip: {}, ready: { maxTouch: 20 } } };
const types = typeRegistry(flow);

/** A Ready task of type `id` whose planning stage stores `ready`, or no block. */
function readyTask(id: string, ready = true): TaskState {
  const type = types.get(id)!;
  const planning = { revision: 1, publishedAt: '2026-06-01T00:00:00.000Z', ...(ready && { ready: READY }) };
  return {
    ...newTask({ issue: 41, type, summary: 'x', now: '2026-06-01T00:00:00.000Z' }),
    status: 'ready',
    waitingOn: 'none',
    stages: { planning },
  };
}

describe('readyHint', () => {
  it('says to pull a Ready task whose plan has its checked block', () => {
    expect(readyHint(readyTask('feature'), types.get('feature'))).toBe('#41 is Ready: pull it with "sdlc task pull 41"');
  });

  it('says to publish the plan again when the plan has no checked block', () => {
    expect(readyHint(readyTask('feature', false), types.get('feature'))).toBe(noReadyBlockHint(41));
  });

  it('decides with lacksReadyBlock: a type without a commitment point, or one that is not known, is told to pull', () => {
    expect(readyHint(readyTask('analysis', false), types.get('analysis'))).toBe('#41 is Ready: pull it with "sdlc task pull 41"');
    expect(readyHint(readyTask('feature', false), undefined)).toBe('#41 is Ready: pull it with "sdlc task pull 41"');
  });
});
