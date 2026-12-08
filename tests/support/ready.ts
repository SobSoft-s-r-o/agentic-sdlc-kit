import { stringify } from 'yaml';
import type { ReadyRecord } from '../../src/core/types.js';

/**
 * A checked Ready record that `checkReadyBlock` accepts for `tests/fixtures/config/valid.yaml`
 * (target `web`, `targets_required` types) with the default `flow.ready.max_touch` of 20.
 */
export const READY: ReadyRecord = {
  acceptance: ['a search box on the shop page finds products by name'],
  touch: ['src/search.ts', 'tests/search.test.ts'],
  tests: ['unit'],
  targets: ['web'],
  risk: 'low',
  size: 'S',
};

/**
 * A fenced `sdlc-ready` block as it stands in a plan. `block` is the YAML content: a record to serialise,
 * or a string used as it is (to write something that is not valid YAML or not a plain record). A record is
 * not typed as `ReadyRecord`, so a test can write a size `L` or a touch list that is too long.
 */
export function readyBlock(block: object | string = READY): string {
  const content = typeof block === 'string' ? block : stringify(block);
  return `\`\`\`sdlc-ready\n${content.replace(/\n$/, '')}\n\`\`\``;
}

/** The text of a plan whose one `sdlc-ready` block is valid (see `READY`). */
export const READY_PLAN = `Plan: three steps.\n\n${readyBlock()}\n`;
