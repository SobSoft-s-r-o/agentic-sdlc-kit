import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runShellCommand } from '../../src/commands/shell.js';
import { shellQuote } from '../../src/core/gate.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('runShellCommand', () => {
  it('resolves with the exit code of the command', async () => {
    expect(await runShellCommand('exit 0')).toBe(0);
    expect(await runShellCommand('exit 3')).toBe(3);
  });

  it('reports a command killed by a signal as 128 plus the signal number', async () => {
    expect(await runShellCommand('kill -TERM $$')).toBe(128 + 15);
  });

  it('runs in the current directory by default and in `cwd` when given', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sdlc-shell-')));
    dirs.push(dir);
    const isIn = (path: string): string => `test "$(pwd -P)" = ${shellQuote(path)}`;

    expect(await runShellCommand(isIn(realpathSync(process.cwd())))).toBe(0);
    expect(await runShellCommand(isIn(dir), dir)).toBe(0);
    expect(await runShellCommand(isIn(dir))).toBe(1);
  });

  it('rejects with the spawn error as it is when the shell cannot start', async () => {
    await expect(runShellCommand('true', join(tmpdir(), 'sdlc-shell-no-such-directory'))).rejects.toThrow(/ENOENT/);
  });
});
