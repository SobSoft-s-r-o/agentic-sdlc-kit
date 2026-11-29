import { describe, expect, it } from 'vitest';
import { loadConfigFromString } from '../../src/config/schema.js';
import { installStack, type StackRunner } from '../../src/install/stackInstall.js';

const HEADER = `version: 1
mode: observe
github: { repo: acme/shop, default_branch: main, project: { owner: acme, owner_type: org, number: 7 } }
owners: [shop-owner]
task_types: { enabled: [tooling] }
`;
const cfgOf = (harnesses: string, stack = ''): ReturnType<typeof loadConfigFromString> =>
  loadConfigFromString(`${HEADER}harnesses: ${harnesses}\n${stack}`);

const SUPERPOWERS_CLAUDE = 'claude plugin install superpowers@claude-plugins-official';
const SUPERPOWERS_CODEX = 'codex plugin add superpowers@openai-curated';
const SUPERPOWERS_GEMINI = 'gemini extensions install https://github.com/obra/superpowers --consent';
const STACK_OFF = 'stack: { superpowers: false, graphify: false }';

interface FakeRunner extends StackRunner {
  /** Every `exec`, as one display string. */
  execs: string[];
  /** Every `which`, in order. */
  looked: string[];
}

/**
 * A runner that records its calls. `onPath` is what `which` finds; `results` maps a command line to
 * its answer (an exit code, or `reject` for a program that cannot run); any other command exits 0.
 */
function fakeRunner(onPath: string[], results: Record<string, number | 'reject'> = {}): FakeRunner {
  const execs: string[] = [];
  const looked: string[] = [];
  return {
    execs,
    looked,
    which: async cmd => {
      looked.push(cmd);
      return onPath.includes(cmd);
    },
    exec: async (cmd, args) => {
      const line = [cmd, ...args].join(' ');
      execs.push(line);
      const result = results[line] ?? 0;
      if (result === 'reject') throw new Error(`could not run ${cmd}`);
      return { code: result, stdout: '', stderr: result === 0 ? '' : 'boom' };
    },
  };
}

describe('installStack', () => {
  it('installs superpowers for each harness whose CLI is on the PATH', async () => {
    const runner = fakeRunner(['claude', 'codex', 'gemini']);

    const result = await installStack(cfgOf('[claude, codex, gemini]', 'stack: { graphify: false }'), runner);

    expect(runner.execs).toEqual([SUPERPOWERS_CLAUDE, SUPERPOWERS_CODEX, SUPERPOWERS_GEMINI]);
    expect(result).toEqual({ installed: [SUPERPOWERS_CLAUDE, SUPERPOWERS_CODEX, SUPERPOWERS_GEMINI], manual: [] });
  });

  it('runs each command as a program and its arguments, never through a shell', async () => {
    const calls: Array<[string, string[]]> = [];
    const runner: StackRunner = {
      which: async () => true,
      exec: async (cmd, args) => {
        calls.push([cmd, args]);
        return { code: 0, stdout: '', stderr: '' };
      },
    };

    await installStack(cfgOf('[claude, gemini]', 'stack: { graphify: false }'), runner);

    expect(calls).toEqual([
      ['claude', ['plugin', 'install', 'superpowers@claude-plugins-official']],
      ['gemini', ['extensions', 'install', 'https://github.com/obra/superpowers', '--consent']],
    ]);
  });

  it('lists the command for a harness whose CLI is missing', async () => {
    const runner = fakeRunner(['claude']);

    const result = await installStack(cfgOf('[claude, gemini]', 'stack: { graphify: false }'), runner);

    expect(runner.execs).toEqual([SUPERPOWERS_CLAUDE]);
    expect(result).toEqual({ installed: [SUPERPOWERS_CLAUDE], manual: [SUPERPOWERS_GEMINI] });
  });

  it('lists the command of a harness whose install exits non-zero', async () => {
    const runner = fakeRunner(['claude', 'codex'], { [SUPERPOWERS_CLAUDE]: 1 });

    const result = await installStack(cfgOf('[claude, codex]', 'stack: { graphify: false }'), runner);

    expect(result).toEqual({ installed: [SUPERPOWERS_CODEX], manual: [SUPERPOWERS_CLAUDE] });
  });

  it('has no plugin for AGENTS.md', async () => {
    const runner = fakeRunner(['claude']);

    const result = await installStack(cfgOf('[agents-md, claude]', 'stack: { graphify: false }'), runner);

    expect(runner.looked).toEqual(['claude']);
    expect(result.installed).toEqual([SUPERPOWERS_CLAUDE]);
  });

  describe('graphify', () => {
    it('installs with uv, registers the skill for each harness, then builds the graph', async () => {
      const runner = fakeRunner(['uv', 'claude', 'codex']);

      const result = await installStack(cfgOf('[claude, codex]', 'stack: { superpowers: false }'), runner);

      expect(runner.execs).toEqual([
        'uv tool install graphifyy',
        'graphify install',
        'graphify install --platform codex',
        'graphify update .',
      ]);
      expect(result).toEqual({ installed: runner.execs, manual: [] });
    });

    it('builds the graph with graphify update . after installing', async () => {
      const runner = fakeRunner(['graphify']);

      const result = await installStack(cfgOf('[claude]', 'stack: { superpowers: false }'), runner);

      // already on the PATH: no uv, no pipx, only the skill and the graph
      expect(runner.execs).toEqual(['graphify install', 'graphify update .']);
      expect(runner.looked).not.toContain('uv');
      expect(result).toEqual({ installed: ['graphify install', 'graphify update .'], manual: [] });
    });

    it('registers nothing for AGENTS.md alone, but still builds the graph', async () => {
      const runner = fakeRunner(['graphify']);

      const result = await installStack(cfgOf('[agents-md]', 'stack: { superpowers: false }'), runner);

      expect(runner.execs).toEqual(['graphify update .']);
      expect(result).toEqual({ installed: ['graphify update .'], manual: [] });
    });

    it('falls back from uv to pipx', async () => {
      const runner = fakeRunner(['uv', 'pipx'], { 'uv tool install graphifyy': 1 });

      const result = await installStack(cfgOf('[claude]', 'stack: { superpowers: false }'), runner);

      expect(runner.execs).toEqual(['uv tool install graphifyy', 'pipx install graphifyy', 'graphify install', 'graphify update .']);
      expect(result).toEqual({ installed: ['pipx install graphifyy', 'graphify install', 'graphify update .'], manual: [] });
    });

    it('uses pipx when uv is not on the PATH', async () => {
      const runner = fakeRunner(['pipx']);

      const result = await installStack(cfgOf('[claude]', 'stack: { superpowers: false }'), runner);

      expect(runner.execs).toEqual(['pipx install graphifyy', 'graphify install', 'graphify update .']);
      expect(result.manual).toEqual([]);
    });

    it('puts graphify commands in manual when neither uv nor pipx works', async () => {
      const runner = fakeRunner(['uv', 'pipx'], { 'uv tool install graphifyy': 1, 'pipx install graphifyy': 'reject' });

      const result = await installStack(cfgOf('[claude, codex]', 'stack: { superpowers: false }'), runner);

      // nothing after the failed installers: the skill and the graph need the tool
      expect(runner.execs).toEqual(['uv tool install graphifyy', 'pipx install graphifyy']);
      expect(result).toEqual({
        installed: [],
        manual: ['uv tool install graphifyy', 'graphify install', 'graphify install --platform codex', 'graphify update .'],
      });
    });

    it('puts graphify commands in manual when neither uv nor pipx is on the PATH', async () => {
      const runner = fakeRunner([]);

      const result = await installStack(cfgOf('[claude]', 'stack: { superpowers: false }'), runner);

      expect(runner.execs).toEqual([]);
      expect(result).toEqual({ installed: [], manual: ['uv tool install graphifyy', 'graphify install', 'graphify update .'] });
    });

    it('lists a skill or graph command that fails, and goes on with the rest', async () => {
      const runner = fakeRunner(['graphify'], { 'graphify install': 1, 'graphify install --platform codex': 'reject' });

      const result = await installStack(cfgOf('[claude, codex]', 'stack: { superpowers: false }'), runner);

      expect(runner.execs).toEqual(['graphify install', 'graphify install --platform codex', 'graphify update .']);
      expect(result).toEqual({ installed: ['graphify update .'], manual: ['graphify install', 'graphify install --platform codex'] });

      const noGraph = fakeRunner(['graphify'], { 'graphify update .': 2 });
      expect(await installStack(cfgOf('[agents-md]', 'stack: { superpowers: false }'), noGraph)).toEqual({
        installed: [],
        manual: ['graphify update .'],
      });
    });
  });

  it('does nothing for a stack key that is off', async () => {
    const runner = fakeRunner(['claude', 'codex', 'uv', 'graphify']);

    expect(await installStack(cfgOf('[claude, codex]', STACK_OFF), runner)).toEqual({ installed: [], manual: [] });
    expect(runner.execs).toEqual([]);
    expect(runner.looked).toEqual([]);

    // each key has its own switch
    const onlyGraphify = fakeRunner(['claude', 'graphify']);
    await installStack(cfgOf('[claude]', 'stack: { superpowers: false }'), onlyGraphify);
    expect(onlyGraphify.execs).not.toContain(SUPERPOWERS_CLAUDE);
    const onlySuperpowers = fakeRunner(['claude', 'graphify']);
    await installStack(cfgOf('[claude]', 'stack: { graphify: false }'), onlySuperpowers);
    expect(onlySuperpowers.execs).toEqual([SUPERPOWERS_CLAUDE]);
  });

  it('treats a rejected exec as a failure', async () => {
    const runner = fakeRunner(['claude', 'gemini'], { [SUPERPOWERS_CLAUDE]: 'reject' });

    const result = await installStack(cfgOf('[claude, gemini]', 'stack: { graphify: false }'), runner);

    expect(result).toEqual({ installed: [SUPERPOWERS_GEMINI], manual: [SUPERPOWERS_CLAUDE] });
  });

  it('treats a rejected which as the program being missing', async () => {
    const runner: StackRunner = {
      which: async () => {
        throw new Error('PATH unreadable');
      },
      exec: async () => ({ code: 0, stdout: '', stderr: '' }),
    };

    const result = await installStack(cfgOf('[claude]'), runner);

    expect(result).toEqual({
      installed: [],
      manual: [SUPERPOWERS_CLAUDE, 'uv tool install graphifyy', 'graphify install', 'graphify update .'],
    });
  });

  it('does both, superpowers first, with everything that is missing listed in order', async () => {
    const runner = fakeRunner(['claude', 'uv']);

    const result = await installStack(cfgOf('[claude, codex]'), runner);

    expect(result.installed).toEqual([SUPERPOWERS_CLAUDE, 'uv tool install graphifyy', 'graphify install', 'graphify install --platform codex', 'graphify update .']);
    expect(result.manual).toEqual([SUPERPOWERS_CODEX]);
  });
});
