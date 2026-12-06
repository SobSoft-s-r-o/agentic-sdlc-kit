import { spawn } from 'node:child_process';
import { constants as osConstants } from 'node:os';

/**
 * Runs `command` with `/bin/sh -c`, in `cwd` (this process's directory by default), and resolves with its
 * exit code. The command reads this process's stdin and writes its stderr to ours; its stdout also goes
 * to our stderr (fd 2), so `--json` output on stdout stays a valid document. A command killed by a
 * signal exits with 128 plus the signal number, as a shell would report it. It rejects with the spawn
 * error as it is, when the shell cannot be started at all.
 */
export function runShellCommand(command: string, cwd?: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn('/bin/sh', ['-c', command], {
      stdio: ['inherit', 2, 'inherit'],
      ...(cwd === undefined ? {} : { cwd }),
    });
    child.on('error', reject);
    child.on('close', (code, signal) =>
      resolve(code ?? 128 + (signal ? (osConstants.signals[signal] ?? 0) : 0)),
    );
  });
}
