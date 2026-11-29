import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    // Many tests spawn git or the built CLI; a busy CI runner can take over vitest's 5 s default for those
    // (seen on ubuntu/node 22: 5.8 s and 6.7 s). A real hang still fails, only later.
    testTimeout: 30_000,
    // Builds `dist/` once for `tests/cli.test.ts` and `tests/packaging.test.ts`, which would race if each built it.
    globalSetup: ['tests/support/globalBuild.ts'],
  },
});
