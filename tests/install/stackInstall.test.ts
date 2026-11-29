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

const LIST_CLAUDE = 'claude plugin list --json';
const LIST_CODEX = 'codex plugin list --json';
const LIST_GEMINI = 'gemini extensions list -o json';
const LIST_LINES = new Set([LIST_CLAUDE, LIST_CODEX, LIST_GEMINI]);

interface FakeRunner extends StackRunner {
  /** Every `exec` that is not a plugin list, as one display string. */
  execs: string[];
  /** Every plugin list command that ran. */
  lists: string[];
  /** Every `which`, in order. */
  looked: string[];
}

/**
 * A runner that records its calls. `onPath` is what `which` finds; `results` maps a command line to
 * its answer (an exit code, or `reject` for a program that cannot run); any other command exits 0.
 * The plugin list commands are recorded apart, and print what `listings` has for them: nothing
 * (which is not a plugin list) by default.
 */
function fakeRunner(
  onPath: string[],
  results: Record<string, number | 'reject'> = {},
  listings: Record<string, string> = {},
  repoRoot?: string,
): FakeRunner {
  const execs: string[] = [];
  const lists: string[] = [];
  const looked: string[] = [];
  return {
    execs,
    lists,
    looked,
    ...(repoRoot === undefined ? {} : { repoRoot }),
    which: async cmd => {
      looked.push(cmd);
      return onPath.includes(cmd);
    },
    exec: async (cmd, args) => {
      const line = [cmd, ...args].join(' ');
      (LIST_LINES.has(line) ? lists : execs).push(line);
      const result = results[line] ?? 0;
      if (result === 'reject') throw new Error(`could not run ${cmd}`);
      return { code: result, stdout: listings[line] ?? '', stderr: result === 0 ? '' : 'boom' };
    },
  };
}

const CLAUDE_LISTING = JSON.stringify([{ id: 'superpowers@claude-plugins-official', version: '7.0.2', scope: 'user', enabled: true }]);
const CODEX_LISTING = JSON.stringify({ installed: [{ name: 'superpowers' }], available: [] });
const GEMINI_LISTING = JSON.stringify([{ name: 'superpowers', version: '7.0.2', isActive: true }]);

describe('installStack', () => {
  it('installs superpowers for each harness whose CLI is on the PATH', async () => {
    const runner = fakeRunner(['claude', 'codex', 'gemini']);

    const result = await installStack(cfgOf('[claude, codex, gemini]', 'stack: { graphify: false }'), runner);

    expect(runner.execs).toEqual([SUPERPOWERS_CLAUDE, SUPERPOWERS_CODEX, SUPERPOWERS_GEMINI]);
    expect(result).toEqual({ installed: [SUPERPOWERS_CLAUDE, SUPERPOWERS_CODEX, SUPERPOWERS_GEMINI], already: [], manual: [] });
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

    // each list is read first (its empty output is no plugin list, so the install follows)
    expect(calls).toEqual([
      ['claude', ['plugin', 'list', '--json']],
      ['claude', ['plugin', 'install', 'superpowers@claude-plugins-official']],
      ['gemini', ['extensions', 'list', '-o', 'json']],
      ['gemini', ['extensions', 'install', 'https://github.com/obra/superpowers', '--consent']],
    ]);
  });

  it('lists the command for a harness whose CLI is missing', async () => {
    const runner = fakeRunner(['claude']);

    const result = await installStack(cfgOf('[claude, gemini]', 'stack: { graphify: false }'), runner);

    expect(runner.execs).toEqual([SUPERPOWERS_CLAUDE]);
    expect(result).toEqual({ installed: [SUPERPOWERS_CLAUDE], already: [], manual: [SUPERPOWERS_GEMINI] });
  });

  it('lists the command of a harness whose install exits non-zero', async () => {
    const runner = fakeRunner(['claude', 'codex'], { [SUPERPOWERS_CLAUDE]: 1 });

    const result = await installStack(cfgOf('[claude, codex]', 'stack: { graphify: false }'), runner);

    expect(result).toEqual({ installed: [SUPERPOWERS_CODEX], already: [], manual: [SUPERPOWERS_CLAUDE] });
  });

  it('has no plugin for AGENTS.md', async () => {
    const runner = fakeRunner(['claude']);

    const result = await installStack(cfgOf('[agents-md, claude]', 'stack: { graphify: false }'), runner);

    expect(runner.looked).toEqual(['claude']);
    expect(result.installed).toEqual([SUPERPOWERS_CLAUDE]);
  });

  describe('superpowers that is already installed', () => {
    const only = 'stack: { graphify: false }';

    it('is not installed again and is reported, not left for the owner', async () => {
      const runner = fakeRunner(['claude'], {}, { [LIST_CLAUDE]: CLAUDE_LISTING });

      const result = await installStack(cfgOf('[claude]', only), runner);

      expect(runner.lists).toEqual([LIST_CLAUDE]);
      expect(runner.execs).toEqual([]);
      expect(result).toEqual({ installed: [], already: [SUPERPOWERS_CLAUDE], manual: [] });
    });

    it('is checked per harness: the one that has it is skipped, the one that has not is installed', async () => {
      const runner = fakeRunner(['claude', 'codex', 'gemini'], {}, { [LIST_CODEX]: CODEX_LISTING, [LIST_GEMINI]: '[]' });

      const result = await installStack(cfgOf('[claude, codex, gemini]', only), runner);

      expect(runner.lists).toEqual([LIST_CLAUDE, LIST_CODEX, LIST_GEMINI]);
      expect(runner.execs).toEqual([SUPERPOWERS_CLAUDE, SUPERPOWERS_GEMINI]);
      expect(result).toEqual({ installed: [SUPERPOWERS_CLAUDE, SUPERPOWERS_GEMINI], already: [SUPERPOWERS_CODEX], manual: [] });
    });

    it('is not looked for in a harness whose CLI is not on the PATH', async () => {
      const runner = fakeRunner([], {}, { [LIST_CLAUDE]: CLAUDE_LISTING });

      const result = await installStack(cfgOf('[claude]', only), runner);

      expect(runner.lists).toEqual([]);
      expect(result).toEqual({ installed: [], already: [], manual: [SUPERPOWERS_CLAUDE] });
    });

    it('falls through to the install when the list cannot be read', async () => {
      // not JSON
      const garbled = fakeRunner(['claude'], {}, { [LIST_CLAUDE]: 'no plugins here' });
      expect(await installStack(cfgOf('[claude]', only), garbled)).toEqual({ installed: [SUPERPOWERS_CLAUDE], already: [], manual: [] });
      expect(garbled.execs).toEqual([SUPERPOWERS_CLAUDE]);

      // a list that exits non-zero, even when it printed an installed plugin
      const failing = fakeRunner(['claude'], { [LIST_CLAUDE]: 1 }, { [LIST_CLAUDE]: CLAUDE_LISTING });
      expect(await installStack(cfgOf('[claude]', only), failing)).toEqual({ installed: [SUPERPOWERS_CLAUDE], already: [], manual: [] });

      // a list that cannot run
      const rejecting = fakeRunner(['claude'], { [LIST_CLAUDE]: 'reject' });
      expect(await installStack(cfgOf('[claude]', only), rejecting)).toEqual({ installed: [SUPERPOWERS_CLAUDE], already: [], manual: [] });

      // JSON that is not the list of the harness (Codex wants {installed: [...]})
      const wrongShape = fakeRunner(['codex'], {}, { [LIST_CODEX]: '[]' });
      expect(await installStack(cfgOf('[codex]', only), wrongShape)).toEqual({ installed: [SUPERPOWERS_CODEX], already: [], manual: [] });
    });

    it('counts a Claude plugin of project scope only for the repository it was installed in', async () => {
      const listing = JSON.stringify([{ id: 'superpowers@claude-plugins-official', scope: 'project', enabled: true, projectPath: '/work/shop' }]);

      const here = fakeRunner(['claude'], {}, { [LIST_CLAUDE]: listing }, '/work/shop');
      expect(await installStack(cfgOf('[claude]', only), here)).toEqual({ installed: [], already: [SUPERPOWERS_CLAUDE], manual: [] });

      const elsewhere = fakeRunner(['claude'], {}, { [LIST_CLAUDE]: listing }, '/work/other');
      expect(await installStack(cfgOf('[claude]', only), elsewhere)).toEqual({ installed: [SUPERPOWERS_CLAUDE], already: [], manual: [] });

      // a runner that does not know its repository cannot tell, so the plugin is installed
      const unknown = fakeRunner(['claude'], {}, { [LIST_CLAUDE]: listing });
      expect(await installStack(cfgOf('[claude]', only), unknown)).toEqual({ installed: [SUPERPOWERS_CLAUDE], already: [], manual: [] });
    });

    it('is a plugin that is switched off, which is installed', async () => {
      const off = JSON.stringify([{ id: 'superpowers@claude-plugins-official', scope: 'user', enabled: false }]);
      const runner = fakeRunner(['claude'], {}, { [LIST_CLAUDE]: off });

      const result = await installStack(cfgOf('[claude]', only), runner);

      expect(result.installed).toEqual([SUPERPOWERS_CLAUDE]);
    });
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
      expect(result).toEqual({ installed: runner.execs, already: [], manual: [] });
    });

    it('builds the graph with graphify update . after installing', async () => {
      const runner = fakeRunner(['graphify']);

      const result = await installStack(cfgOf('[claude]', 'stack: { superpowers: false }'), runner);

      // already on the PATH: no uv, no pipx, only the skill and the graph
      expect(runner.execs).toEqual(['graphify install', 'graphify update .']);
      expect(runner.looked).not.toContain('uv');
      expect(result).toEqual({ installed: ['graphify install', 'graphify update .'], already: [], manual: [] });
    });

    it('registers nothing for AGENTS.md alone, but still builds the graph', async () => {
      const runner = fakeRunner(['graphify']);

      const result = await installStack(cfgOf('[agents-md]', 'stack: { superpowers: false }'), runner);

      expect(runner.execs).toEqual(['graphify update .']);
      expect(result).toEqual({ installed: ['graphify update .'], already: [], manual: [] });
    });

    it('falls back from uv to pipx', async () => {
      const runner = fakeRunner(['uv', 'pipx'], { 'uv tool install graphifyy': 1 });

      const result = await installStack(cfgOf('[claude]', 'stack: { superpowers: false }'), runner);

      expect(runner.execs).toEqual(['uv tool install graphifyy', 'pipx install graphifyy', 'graphify install', 'graphify update .']);
      expect(result).toEqual({ installed: ['pipx install graphifyy', 'graphify install', 'graphify update .'], already: [], manual: [] });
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
        already: [],
        manual: ['uv tool install graphifyy', 'graphify install', 'graphify install --platform codex', 'graphify update .'],
      });
    });

    it('puts graphify commands in manual when neither uv nor pipx is on the PATH', async () => {
      const runner = fakeRunner([]);

      const result = await installStack(cfgOf('[claude]', 'stack: { superpowers: false }'), runner);

      expect(runner.execs).toEqual([]);
      expect(result).toEqual({ installed: [], already: [], manual: ['uv tool install graphifyy', 'graphify install', 'graphify update .'] });
    });

    it('lists a skill or graph command that fails, and goes on with the rest', async () => {
      const runner = fakeRunner(['graphify'], { 'graphify install': 1, 'graphify install --platform codex': 'reject' });

      const result = await installStack(cfgOf('[claude, codex]', 'stack: { superpowers: false }'), runner);

      expect(runner.execs).toEqual(['graphify install', 'graphify install --platform codex', 'graphify update .']);
      expect(result).toEqual({ installed: ['graphify update .'], already: [], manual: ['graphify install', 'graphify install --platform codex'] });

      const noGraph = fakeRunner(['graphify'], { 'graphify update .': 2 });
      expect(await installStack(cfgOf('[agents-md]', 'stack: { superpowers: false }'), noGraph)).toEqual({
        installed: [],
        already: [],
        manual: ['graphify update .'],
      });
    });
  });

  describe('announcing what runs', () => {
    it('calls onRun with each command line just before it runs, and not for a plugin list', async () => {
      const events: string[] = [];
      const runner = fakeRunner(['claude', 'uv']);
      const original = runner.exec;
      runner.exec = async (cmd, args) => {
        events.push(`exec ${[cmd, ...args].join(' ')}`);
        return original(cmd, args);
      };

      await installStack(cfgOf('[claude, codex]'), runner, { onRun: command => events.push(`running ${command}`) });

      expect(events).toEqual([
        `exec ${LIST_CLAUDE}`,
        `running ${SUPERPOWERS_CLAUDE}`,
        `exec ${SUPERPOWERS_CLAUDE}`,
        'running uv tool install graphifyy',
        'exec uv tool install graphifyy',
        'running graphify install',
        'exec graphify install',
        'running graphify install --platform codex',
        'exec graphify install --platform codex',
        'running graphify update .',
        'exec graphify update .',
      ]);
    });

    it('does not announce what is not run: a missing CLI, a harness that has it, an installer that is not on the PATH', async () => {
      const ran: string[] = [];
      const runner = fakeRunner(['claude', 'pipx'], {}, { [LIST_CLAUDE]: CLAUDE_LISTING });

      await installStack(cfgOf('[claude, gemini]'), runner, { onRun: command => ran.push(command) });

      expect(ran).toEqual(['pipx install graphifyy', 'graphify install', 'graphify install --platform gemini', 'graphify update .']);
    });

    it('announces a command that then fails, and works without onRun', async () => {
      const ran: string[] = [];
      const failing = fakeRunner(['uv', 'pipx'], { 'uv tool install graphifyy': 1, 'pipx install graphifyy': 1 });

      await installStack(cfgOf('[claude]', 'stack: { superpowers: false }'), failing, { onRun: command => ran.push(command) });
      expect(ran).toEqual(['uv tool install graphifyy', 'pipx install graphifyy']);

      await expect(installStack(cfgOf('[claude]'), fakeRunner(['claude', 'uv']))).resolves.toBeDefined();
    });

    it('a onRun that throws does not stop the install', async () => {
      const runner = fakeRunner(['claude']);

      const result = await installStack(cfgOf('[claude]', 'stack: { graphify: false }'), runner, {
        onRun: () => {
          throw new Error('stdout closed');
        },
      });

      expect(result.installed).toEqual([SUPERPOWERS_CLAUDE]);
    });
  });

  it('does nothing for a stack key that is off', async () => {
    const runner = fakeRunner(['claude', 'codex', 'uv', 'graphify']);

    expect(await installStack(cfgOf('[claude, codex]', STACK_OFF), runner)).toEqual({ installed: [], already: [], manual: [] });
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

    expect(result).toEqual({ installed: [SUPERPOWERS_GEMINI], already: [], manual: [SUPERPOWERS_CLAUDE] });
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
      already: [],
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
