import { describe, expect, it, vi } from 'vitest';
import { runShell } from '../../src/commands/deploy.js';

vi.mock('../../src/commands/shell.js', () => ({
  runShellCommand: vi.fn(async (command: string) => {
    if (command === 'cannot start') throw new Error('spawn /bin/sh ENOENT');
    return command === 'fails' ? 3 : 0;
  }),
}));

describe('runShell, the runner of deploy record --verify', () => {
  it('passes the exit code of the shared runner on', async () => {
    expect(await runShell('passes')).toBe(0);
    expect(await runShell('fails')).toBe(3);
  });

  it('words a shell that cannot start as a verify failure with nothing recorded', async () => {
    await expect(runShell('cannot start')).rejects.toThrow(
      'verify command could not run: spawn /bin/sh ENOENT; no deployment recorded',
    );
  });
});
