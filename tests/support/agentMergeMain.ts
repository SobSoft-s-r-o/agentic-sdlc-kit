import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The fixture config `tests/fixtures/config/valid.yaml`. */
export const VALID_CONFIG_PATH = join(dirname(fileURLToPath(import.meta.url)), '../fixtures/config/valid.yaml');

/** Its text, as written (`merge_policy` left at `owner_only`). */
export const VALID_CONFIG_YAML = readFileSync(VALID_CONFIG_PATH, 'utf8');

/**
 * `sdlc.config.yaml` on the default branch as `sdlc merge` reads it (`FakeTracker.defaultBranchFiles`): the fixture
 * with `merge_policy: agent_when_green` and `infra/**` as its one risk path.
 */
export const AGENT_MAIN_YAML = `${VALID_CONFIG_YAML}merge_policy: agent_when_green\nmerge:\n  risk_paths: ["infra/**"]\n`;
