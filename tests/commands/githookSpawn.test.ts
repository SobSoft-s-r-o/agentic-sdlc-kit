import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// A file of its own: it replaces `node:child_process` for every test in it.
const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));
vi.mock('node:child_process', () => ({ spawn: spawnMock }));

import { spawnDetachedLogged } from '../../src/commands/githook.js';

describe('spawnDetachedLogged options for the child process', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sdlc-spawn-opts-'));
    spawnMock.mockReset();
    spawnMock.mockReturnValue({ pid: 321, on: vi.fn(), unref: vi.fn() });
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('detaches the child, sends its output to the log and hides its window on Windows', () => {
    const pid = spawnDetachedLogged({ command: 'graphify', args: ['update', '.'], cwd: dir, logPath: join(dir, 'log.txt') });

    expect(pid).toBe(321);
    expect(spawnMock).toHaveBeenCalledTimes(1);
    const [command, args, options] = spawnMock.mock.calls[0] as [string, string[], Record<string, unknown>];
    expect(command).toBe('graphify');
    expect(args).toEqual(['update', '.']);
    expect(options).toMatchObject({ cwd: dir, detached: true, windowsHide: true });
    expect((options.stdio as unknown[])[0]).toBe('ignore');
  });
});
