/**
 * The terminals' PATH when the desktop app starts the daemon (docs/specs/2026-12-15-desktop-app-design.md, section 4, *PATH of the
 * terminals*). An app started from Finder or a desktop menu gets a short PATH; the user's login shell has the real one. The main
 * process runs `$SHELL -l -i -c <markerCommand>` once (5 s, no input) and hands the output to `pathFromShellOutput`. Pure: no
 * process is started here, so the spawn and its timeout are the next plan's. Only PATH is ever taken from the output.
 */

export const startMarker = '__XDEV_AI_ENV_START__';
export const endMarker = '__XDEV_AI_ENV_END__';

/** The login shell's timeout, in milliseconds. */
export const shellTimeoutMs = 5000;

/**
 * The command string for `-c`: exactly three lines, the start marker, `PATH=<value>`, and the end marker. `printenv PATH` reads the
 * exported variable, so `bash`, `zsh`, and `fish` (whose PATH is a list inside the shell) give it as `a:b:c` **[Unverified]** for
 * `printenv` under fish: the spike (spec section 10, result 10) measured an earlier form that printed the whole `env`. No other
 * variable is printed. A PATH that holds a line break gives more lines, and `pathFromShellOutput` then takes nothing.
 */
export const markerCommand = `printf '%s\\n' ${startMarker}; printf 'PATH='; printenv PATH; printf '%s\\n' ${endMarker}`;

/** Login shells whose `-l` must be the only flag (csh(1), tcsh(1)), so `-l -i -c` does not work: the app keeps its own PATH. */
const unsupportedShells: ReadonlySet<string> = new Set(['csh', 'tcsh']);

/**
 * The program and arguments to run for `shell` (`$SHELL`): a login, interactive shell that runs `markerCommand`. Undefined for
 * `csh` and `tcsh`, whose `-l` is accepted only alone; the caller then does not run a shell and keeps the app's PATH.
 */
export function loginShellInvocation(shell: string): { command: string; args: string[] } | undefined {
  const name = shell.split(/[\\/]/).pop() ?? '';
  if (unsupportedShells.has(name)) return undefined;
  return { command: shell, args: ['-l', '-i', '-c', markerCommand] };
}

export interface ShellResult {
  stdout: string;
  /** The exit code, or null when the shell was killed. */
  exitCode: number | null;
  timedOut: boolean;
}

/**
 * PATH from the output of `markerCommand`, or undefined when the shell timed out, exited non-zero, or the output is not the three
 * lines `markerCommand` prints: the start marker, then `PATH=<value>` on the very next line, then the end marker on the line after.
 * A profile that prints a banner before or after is fine; text outside the markers is ignored. Any other line between the markers
 * (a PATH with a line break, or a line that only looks like `PATH=`) gives undefined, never a guess.
 */
export function pathFromShellOutput(result: ShellResult): string | undefined {
  if (result.timedOut || result.exitCode !== 0) return undefined;
  const lines = result.stdout.split(/\r?\n/);
  const start = lines.lastIndexOf(startMarker);
  if (start < 0 || start + 2 >= lines.length) return undefined;
  const line = lines[start + 1];
  if (!line.startsWith('PATH=') || lines[start + 2] !== endMarker) return undefined;
  const value = line.slice('PATH='.length);
  return value.length > 0 && !value.includes('\0') ? value : undefined;
}
