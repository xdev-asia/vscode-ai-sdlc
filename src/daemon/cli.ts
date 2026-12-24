import { spawn } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { keyFile, redact } from './auth';
import { DaemonStartFailed, ensureDaemon, findDaemon, provenRequest, readInfo } from './daemon-start';
import { chooseDataFolder, currentEnvironment, defaultPort, standaloneDataFolder, type PathEnvironment } from './paths';
import { writePrivateFile } from './private-file';
import { findPtyHost, processAlive, PtyHostClient } from './pty-client';
import { currentServiceHost, installService, removeService, serviceLine, startService, stopService, unitFor, type ServiceHost } from './service';
import { DaemonSettings, importSettings, terminalPortKey, userSettingsFile } from './settings';

/**
 * `xdev-ai`: start, stop, open, status (spec parts 3.10, 3.11). Every command proves the daemon with daemon.key
 * before it trusts the port in daemon.json, and `open` asks for a one-time code only after both sides are proven.
 */

export interface CliIo {
  out(text: string): void;
  err(text: string): void;
  /** Opens the page in the browser; `data` is the data folder, for the launch file of `openInBrowser`. */
  openUrl(url: string, data: string): Promise<void> | void;
  environment?: PathEnvironment;
  /** Asks a yes/no question (default no); without it, `import-settings` copies no key that needs a confirmation. */
  confirm?(question: string): Promise<boolean> | boolean;
  /** Starts the daemon process; by default `node dist/daemon/main.js` detached. */
  spawnDaemon?(data: string, port: number | undefined): void;
  timeoutMs?: number;
  /** How long `start` waits for the daemon it started (default the larger of `timeoutMs` and 10 s). */
  startWaitMs?: number;
  /** The computer for `service`; by default this one. */
  service?: ServiceHost;
}

export const usage = `Usage: xdev-ai [command] [--data <folder>]

Without a command, xdev-ai does what start does. --version prints the version, --help this text.

Commands:
  start [--port <port>] [--no-open]  Start the daemon when none runs, then open the page
  stop [--terminals]                 Stop the daemon (terminals keep running); with
                                     --terminals also the pty host and every terminal
  open [--print]                     Open the page with a one-time code; with --print, print the
                                     address with the code instead, for a server you reach by ssh
  status                             Show whether the daemon runs, and where, and the ssh command
                                     that reaches it from another computer
  service install [--port <port>] [--dry-run]
                                     Have the daemon start with the computer (Linux with systemd);
                                     with --dry-run only show what would be done
  service remove                     Take that back; a daemon that runs goes on
  import-settings <file>             Copy the xdevAi.* keys of a VS Code user settings.json into
                                     the daemon's settings; asks y/N for each key that names a
                                     program (*Executable, *Cli) or that MCP, observe, or
                                     knowledge use
`;

// The start logic (the proof of the daemon, finding it, starting it) lives in daemon-start.ts, so the desktop app can use it without
// this file; `provenRequest` stays importable from here.
export { provenRequest };

function option(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

export const launchFileName = 'open.html';

/**
 * Writes a page only this user can read that sends the browser on to `url`, and returns its path. The one-time code is in
 * `url`; a command line can be read by other processes, so the launcher gets this path instead. The next `open` overwrites
 * the file, and the code in it is good once, for 60 seconds.
 */
export function launchFile(data: string, url: string): string {
  const path = join(data, launchFileName);
  const attribute = url.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  writePrivateFile(path, `<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer"><meta http-equiv="refresh" content="0;url=${attribute}"><title>xDev AI</title>\n`);
  return path;
}

/** Opens the page with the platform's handler, without a shell parsing it, through `launchFile` so the code is not on a command line. */
export function openInBrowser(url: string, data: string): Promise<void> {
  const target = launchFile(data, url);
  const [command, args] = process.platform === 'win32'
    ? [join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'rundll32.exe'), ['url.dll,FileProtocolHandler', target]]
    : process.platform === 'darwin' ? ['open', [target]] : ['xdg-open', [target]];
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'ignore', detached: true, windowsHide: true });
    child.on('error', reject);
    child.on('spawn', () => { child.unref(); resolve(); });
  });
}

function spawnDaemon(data: string, port: number | undefined): void {
  const args = [join(__dirname, 'main.js'), '--data', data, ...(port === undefined ? [] : ['--port', String(port)])];
  spawn(process.execPath, args, { detached: true, stdio: 'ignore', windowsHide: true }).unref();
}

/**
 * `stop --terminals`: proves itself to the pty host of the data folder with daemon.key (and checks the pty host's proof first),
 * asks it to stop, and waits until its process ended. Every terminal ends with reason `shutdown`; their records stay.
 */
async function stopPtyHost(data: string, daemonPort: number | undefined, io: CliIo, timeoutMs: number): Promise<number> {
  const host = findPtyHost(data);
  if (!host) { io.out('No pty host is running.\n'); return 0; }
  const key = readFileSync(join(data, keyFile));
  const control = await PtyHostClient.connect({ port: host.port, key, daemonPort: daemonPort ?? defaultPort, timeoutMs });
  await control.request('shutdown');
  const deadline = Date.now() + Math.max(timeoutMs, 15_000);
  while (processAlive(host.pid) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 100));
  await control.close();
  if (processAlive(host.pid)) { io.err(`The pty host (process ${host.pid}) did not stop in time.\n`); return 1; }
  io.out(`Stopped the pty host and its terminals (process ${host.pid}).\n`);
  return 0;
}

/** The options each command takes; `true` when the option takes a value. */
const commandOptions: Record<string, Record<string, boolean>> = {
  start: { '--data': true, '--port': true, '--no-open': false },
  stop: { '--data': true, '--terminals': false },
  open: { '--data': true, '--print': false },
  status: { '--data': true },
  'import-settings': { '--data': true },
  'service install': { '--data': true, '--port': true, '--dry-run': false },
  'service remove': {}
};

/** The first thing in `args` that `command` does not take (an unknown option, a value missing, a word too many), as a message. */
function badArgument(command: string, args: string[]): string | undefined {
  const known = commandOptions[command];
  let positionals = command === 'import-settings' ? 1 : 0;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (Object.hasOwn(known, arg)) {
      if (!known[arg]) continue;
      const value = args[index + 1];
      if (value === undefined || value.startsWith('--')) return `The option ${arg} needs a value.`;
      index++;
    } else if (arg.startsWith('-') || positionals-- <= 0) {
      return `Unknown option ${arg}${command === 'start' ? '' : ` for ${command}`}.`;
    }
  }
  return undefined;
}

/** Linux without a display: a server, where no browser can open. */
export function hasNoDisplay(e: PathEnvironment): boolean {
  return e.platform === 'linux' && !e.env.DISPLAY && !e.env.WAYLAND_DISPLAY;
}

/** A path as one argument for the shell the user types in. */
const quoted = (path: string) => process.platform === 'win32' ? `"${path}"` : `'${path.replace(/'/g, `'\\''`)}'`;

/**
 * What `status` says about the terminals and the way in from another computer; nothing for a daemon too old to tell. `data` is the
 * folder given with `--data`: the commands it names need it too.
 */
export function statusLines(status: Record<string, unknown>, data?: string): string[] {
  const { port, ptyPort, terminalPort, terminalsProblem, terminalPortProblem } = status;
  if (ptyPort === undefined) return [];
  const folder = data === undefined ? '' : ` --data ${quoted(data)}`;
  const restart = `xdev-ai stop --terminals${folder} (it ends every terminal) and xdev-ai start${port === defaultPort ? '' : ` --port ${String(port)}`}${folder}`;
  const running = typeof ptyPort === 'number';
  // While the terminals do not run, a fixed port is forwarded all the same: they come there.
  const terminals = running ? ptyPort : terminalPort || undefined;
  const forwards = [...new Set([port, ...(terminals ? [terminals] : [])])].map(p => `-L ${String(p)}:127.0.0.1:${String(p)}`).join(' ');
  return [
    ...(running ? [`Terminals: port ${ptyPort}.`]
      : typeof terminalsProblem === 'string' ? [`Terminals: not available: ${terminalsProblem}`, 'The daemon tries again when you open the Terminals page.']
        : ['Terminals: starting.']),
    `From another computer: ssh -N ${forwards} <user>@<server>`,
    ...(terminals ? [] : [`The terminals need a port of their own in that command: run xdev-ai status${folder} again once they run.`]),
    ...(typeof terminalPortProblem === 'string' ? [terminalPortProblem]
      : !running ? []
        : !terminalPort ? [`The terminals' port changes when the terminal host starts again. To keep one, set ${terminalPortKey} on the Settings page, then run ${restart}.`]
          : terminalPort !== ptyPort ? [`${terminalPortKey} is ${String(terminalPort)}. It is used after ${restart}.`] : [])
  ];
}

/** A warning when the group or others have any right on the data folder; Windows keeps access lists, not a mode. */
function folderWarning(data: string): string[] {
  if (process.platform === 'win32' || !(statSync(data).mode & 0o077)) return [];
  return [`Other users of this computer may read the data folder. To close it: chmod 700 ${quoted(data)}`];
}

function packageVersion(): string {
  try {
    return String(JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8')).version ?? '');
  } catch {
    return '';
  }
}

export async function runCli(argv: string[], io: CliIo): Promise<number> {
  const timeoutMs = io.timeoutMs ?? 5000;
  if (argv[0] === '--help' || argv[0] === 'help') { io.out(usage); return 0; }
  if (argv[0] === '--version' && argv.length === 1) { io.out(`${packageVersion() || 'unknown'}\n`); return 0; }
  // `npx @xdev-asia/ai-web` (no command, or only start's options) is `start`: it starts the daemon when none runs and opens the page.
  // Anything else that starts with `-` (a typo, an option of another program) is refused with usage, so it starts nothing.
  const implicit = !argv[0] || argv[0].startsWith('-');
  // `service` takes its action as a second word.
  const words = argv[0] === 'service' ? 2 : 1, command = implicit ? 'start' : argv.slice(0, words).join(' ');
  if (!Object.hasOwn(commandOptions, command)) { io.err(`Unknown command ${command}.\n${usage}`); return 2; }
  const bad = badArgument(command, implicit ? argv : argv.slice(words));
  if (bad) { io.err(`${bad}\n${usage}`); return 2; }
  const environment = io.environment ?? currentEnvironment();
  const computer = io.service ?? currentServiceHost();
  if (command === 'service remove') {
    try {
      removeService(computer, io.out);
      return 0;
    } catch (error) {
      io.err(`${redact(String((error as Error)?.message ?? error))}\n`);
      return 1;
    }
  }
  const given = option(argv, '--data');
  // Absolute: the daemon and the pty host do not run in this working folder.
  const choice = chooseDataFolder(given === undefined ? undefined : resolve(given), environment);
  if ('candidates' in choice) {
    io.err(`xDev AI is installed in several editors. Choose the data folder to share with --data:\n${choice.candidates.map(c => `  ${c}`).join('\n')}\n`);
    return 2;
  }
  const data = choice.folder;
  const folderOption = given === undefined ? '' : ` --data ${quoted(data)}`;

  /** No daemon runs with the extension's folder, but one was used with its own folder before: that one may be meant. */
  function noteOwnFolder(): void {
    const own = standaloneDataFolder(environment);
    if (choice.folder === undefined || choice.source !== 'extension' || !environment.exists(join(own, keyFile))) return;
    io.err(`This is the data folder of the xDev AI extension: ${data}\nThe daemon was used with its own folder before. To go on with that one, add --data ${quoted(own)}\n`);
  }

  async function open(port: number, key: Buffer): Promise<void> {
    const print = argv.includes('--print');
    // No code is made that nobody asked for: this text can end in a log.
    if (!print && hasNoDisplay(environment)) {
      // Still prove the daemon before saying that it runs there: daemon.json can be old, or another program can hold the port.
      await provenRequest(port, key, 'status', timeoutMs);
      io.out(`xDev AI runs at http://127.0.0.1:${port}/. There is no display here, so no browser was started.\nRun xdev-ai open --print${folderOption} for an address to open, and xdev-ai status${folderOption} for the ssh command that reaches it from another computer.\n`);
      return;
    }
    const { code } = await provenRequest(port, key, 'code', timeoutMs);
    if (typeof code !== 'string') throw new Error('The daemon gave no code.');
    const url = `http://127.0.0.1:${port}/#code=${code}`;
    if (print) {
      io.out(`${url}\n`);
      io.err('The address is good once, for 60 seconds.\n');
      return;
    }
    await io.openUrl(url, data);
    io.out(`Opened xDev AI at http://127.0.0.1:${port}/\n`);
  }

  try {
    if (command === 'service install') {
      const asked = option(argv, '--port'), found = await findDaemon(data, timeoutMs);
      const port = asked === undefined ? found?.info.port ?? defaultPort : /^\d+$/.test(asked) ? Number(asked) : 0;
      if (port < 1 || port > 65_535) { io.err(`${asked} is not a port. The service needs a fixed one, from 1 to 65535.\n`); return 2; }
      await installService(computer, {
        data, port, running: found?.info.pid, folder: folderOption, dryRun: argv.includes('--dry-run'), confirm: io.confirm, out: io.out,
        start: async begin => (await ensureDaemon({ data, timeoutMs, startWaitMs: io.startWaitMs, spawnDaemon: begin })).port
      });
      return 0;
    }
    if (command === 'import-settings') {
      const file = argv[1];
      if (!file || file.startsWith('--')) { io.err(`import-settings needs the VS Code settings.json to copy from.\n${usage}`); return 2; }
      const { copied, declined, invalid, refused } = await importSettings(file, new DaemonSettings({ dataFolder: data }), async (key, value) => {
        if (!io.confirm) return false;
        return io.confirm(`${key} = ${JSON.stringify(value)}\nThis setting names a program to run or decides what MCP clients may do. Copy it? [y/N] `);
      });
      io.out(`Copied ${copied.length} setting(s) into ${join(data, userSettingsFile)}.\n`);
      if (declined.length) io.out(`Not copied (needs a yes${io.confirm ? '' : ', and nothing here can ask'}): ${declined.join(', ')}\n`);
      if (invalid.length) io.out(`Skipped (the value does not fit the setting): ${invalid.join(', ')}\n`);
      for (const { key, reason } of refused) io.out(`Not copied: ${key}. ${reason}\n`);
      return 0;
    }
    if (command === 'stop') {
      const found = await findDaemon(data, timeoutMs);
      if (!found) {
        const kept = unitFor(computer, data) !== undefined && stopService(computer);
        io.out(`The xDev AI daemon is not running.${kept ? ' Its service was about to start it, and is stopped now.' : ''}\n`);
        noteOwnFolder();
      } else {
        try {
          await provenRequest(found.info.port, found.key, 'stop', timeoutMs);
        } catch (error) {
          // A daemon that another `stop` is ending closes its connections; one that still answers did refuse.
          if (await findDaemon(data, timeoutMs)) throw error;
        }
        // The daemon removes daemon.json last, after a pty host it was still starting; looked for sooner, that one would run on.
        const deadline = Date.now() + 5_000;
        while (argv.includes('--terminals') && readInfo(data)?.info.pid === found.info.pid && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
        // systemd does nothing for a `start` while the process still ends.
        if (unitFor(computer, data)) for (const end = Date.now() + 15_000; processAlive(found.info.pid) && Date.now() < end;) await new Promise(resolve => setTimeout(resolve, 50));
        io.out(`Stopped the xDev AI daemon on port ${found.info.port}.\n`);
      }
      if (argv.includes('--terminals')) return await stopPtyHost(data, found?.info.port, io, timeoutMs);
      return 0;
    }
    if (command === 'status') {
      const found = await findDaemon(data, timeoutMs);
      const service = serviceLine(computer, data, folderOption, found !== undefined);
      if (!found) { io.out(`The xDev AI daemon is not running. Data folder: ${data}\n${service ? `${service}\n` : ''}`); noteOwnFolder(); return 3; }
      const s = found.status;
      io.out(`The xDev AI daemon runs at http://127.0.0.1:${String(s.port)}/ (process ${String(s.pid)}, version ${String(s.version)}, ${String(s.sessions)} session(s)). Data folder: ${data}\n`);
      for (const line of [...(service ? [service] : []), ...statusLines(s, given === undefined ? undefined : data), ...folderWarning(data)]) io.out(`${line}\n`);
      return 0;
    }
    if (command === 'open') {
      const found = readInfo(data);
      if (!found) { io.err(`The xDev AI daemon is not running. Start it with xdev-ai start${folderOption}.\n`); noteOwnFolder(); return 3; }
      await open(found.info.port, found.key);
      return 0;
    }
    // start
    const portOption = option(argv, '--port'), unit = unitFor(computer, data);
    /** With the service installed the daemon is systemd's, wherever this command runs: one started in a terminal of code-server would end with code-server. */
    const throughService = () => {
      if (portOption !== undefined && Number(portOption) !== unit!.port) {
        throw new Error(`The xDev AI service uses port ${unit!.port}. To change it: xdev-ai service install --port ${portOption}${folderOption}`);
      }
      startService(computer, unit!, folderOption);
    };
    let ensured: Awaited<ReturnType<typeof ensureDaemon>>;
    try {
      ensured = await ensureDaemon({
        data, port: portOption === undefined ? undefined : Number(portOption), timeoutMs, startWaitMs: io.startWaitMs,
        spawnDaemon: unit ? throughService : io.spawnDaemon ?? spawnDaemon,
      });
    } catch (error) {
      if (error instanceof DaemonStartFailed) { io.err(`${error.message}\n`); return 1; }
      throw error;
    }
    if (ensured.started) {
      io.out(`Started the xDev AI daemon on port ${ensured.port} (data folder ${data}).\n`);
      noteOwnFolder();
    }
    if (!argv.includes('--no-open')) await open(ensured.port, ensured.key);
    return 0;
  } catch (error) {
    io.err(`${redact(String((error as Error)?.message ?? error))}\n`);
    return 1;
  }
}

/** A y/N question on the terminal; no is the answer when nobody can type one (no TTY). */
async function askYesNo(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const lines = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^y(es)?$/i.test((await lines.question(question)).trim());
  } finally {
    lines.close();
  }
}

if (require.main === module) {
  runCli(process.argv.slice(2), {
    out: text => process.stdout.write(text),
    err: text => process.stderr.write(text),
    openUrl: openInBrowser,
    confirm: askYesNo,
  }).then(code => { process.exitCode = code; });
}
