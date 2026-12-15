import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { keyFile, proof, redact, sameProof, token } from './auth';
import { chooseDataFolder, daemonFile, defaultPort, type DaemonInfo, type PathEnvironment } from './paths';
import { writePrivateFile } from './private-file';
import { findPtyHost, processAlive, PtyHostClient } from './pty-client';
import { DaemonSettings, importSettings, userSettingsFile } from './settings';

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
}

export const usage = `Usage: xdev-ai [command] [--data <folder>]

Without a command, xdev-ai does what start does. --version prints the version, --help this text.

Commands:
  start [--port <port>] [--no-open]  Start the daemon when none runs, then open the page
  stop [--terminals]                 Stop the daemon (terminals keep running); with
                                     --terminals also the pty host and every terminal
  open                               Open the page with a one-time code
  status                             Show whether the daemon runs, and where
  import-settings <file>             Copy the xdevAi.* keys of a VS Code user settings.json into
                                     the daemon's settings; asks y/N for each key that names a
                                     program (*Executable, *Cli) or that MCP, observe, or
                                     knowledge use
`;

class Refused extends Error {}

function post(port: number, path: string, body: unknown, timeoutMs: number): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = request({
      host: '127.0.0.1', port, path, method: 'POST', timeout: timeoutMs,
      headers: { Host: `127.0.0.1:${port}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
    }, response => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => {
        let parsed: Record<string, unknown> = {};
        try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* not JSON */ }
        resolve({ status: response.statusCode ?? 0, body: parsed });
      });
    });
    req.on('timeout', () => req.destroy(new Error('timed out')));
    req.on('error', reject);
    req.end(data);
  });
}

function readInfo(data: string): { info: DaemonInfo; key: Buffer } | undefined {
  const infoPath = join(data, daemonFile), keyPath = join(data, keyFile);
  if (!existsSync(infoPath) || !existsSync(keyPath)) return undefined;
  try {
    const info = JSON.parse(readFileSync(infoPath, 'utf8')) as DaemonInfo;
    if (!Number.isInteger(info.port) || info.port <= 0 || info.port > 65535) return undefined;
    return { info, key: readFileSync(keyPath) };
  } catch { return undefined; }
}

/**
 * Steps 1 to 3 of part 3.10, then `action`: the daemon proves itself first; only then does the command prove itself
 * and send the request. Throws Refused when the program on the port cannot prove it holds daemon.key.
 */
export async function provenRequest(port: number, key: Buffer, action: 'code' | 'status' | 'stop', timeoutMs = 5000): Promise<Record<string, unknown>> {
  const clientChallenge = token();
  const hello = await post(port, '/local/hello', { challenge: clientChallenge }, timeoutMs);
  const daemonChallenge = hello.body.challenge;
  if (hello.status !== 200 || typeof daemonChallenge !== 'string' || !sameProof(hello.body.proof, proof(key, 'daemon', port, clientChallenge, daemonChallenge))) {
    throw new Refused(`Something else holds port ${port}: it could not prove it is your xDev AI daemon. Nothing was opened. Stop that program, or start the daemon again.`);
  }
  const answer = await post(port, `/local/${action}`, { challenge: daemonChallenge, proof: proof(key, 'client', port, daemonChallenge, clientChallenge) }, timeoutMs);
  if (answer.status !== 200) throw new Error(`The daemon refused ${action}: ${String(answer.body.error ?? answer.status)}`);
  return answer.body;
}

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
  open: { '--data': true },
  status: { '--data': true },
  'import-settings': { '--data': true }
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
  const command = implicit ? 'start' : argv[0];
  if (!Object.hasOwn(commandOptions, command)) { io.err(`Unknown command ${command}.\n${usage}`); return 2; }
  const bad = badArgument(command, implicit ? argv : argv.slice(1));
  if (bad) { io.err(`${bad}\n${usage}`); return 2; }
  const choice = chooseDataFolder(option(argv, '--data'), io.environment);
  if ('candidates' in choice) {
    io.err(`xDev AI is installed in several editors. Choose the data folder to share with --data:\n${choice.candidates.map(c => `  ${c}`).join('\n')}\n`);
    return 2;
  }
  const data = choice.folder;

  async function running(): Promise<{ info: DaemonInfo; key: Buffer; status: Record<string, unknown> } | undefined> {
    const found = readInfo(data);
    if (!found) return undefined;
    try {
      return { ...found, status: await provenRequest(found.info.port, found.key, 'status', timeoutMs) };
    } catch (error) {
      if (error instanceof Refused) throw error;
      return undefined;
    }
  }

  async function open(port: number, key: Buffer): Promise<void> {
    const { code } = await provenRequest(port, key, 'code', timeoutMs);
    if (typeof code !== 'string') throw new Error('The daemon gave no code.');
    await io.openUrl(`http://127.0.0.1:${port}/#code=${code}`, data);
    io.out(`Opened xDev AI at http://127.0.0.1:${port}/\n`);
  }

  try {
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
      const found = await running();
      if (!found) io.out('The xDev AI daemon is not running.\n');
      else {
        await provenRequest(found.info.port, found.key, 'stop', timeoutMs);
        io.out(`Stopped the xDev AI daemon on port ${found.info.port}.\n`);
      }
      if (argv.includes('--terminals')) return await stopPtyHost(data, found?.info.port, io, timeoutMs);
      return 0;
    }
    if (command === 'status') {
      const found = await running();
      if (!found) { io.out(`The xDev AI daemon is not running. Data folder: ${data}\n`); return 3; }
      const s = found.status;
      io.out(`The xDev AI daemon runs at http://127.0.0.1:${String(s.port)}/ (process ${String(s.pid)}, version ${String(s.version)}, ${String(s.sessions)} session(s)). Data folder: ${data}\n`);
      return 0;
    }
    if (command === 'open') {
      const found = readInfo(data);
      if (!found) { io.err('The xDev AI daemon is not running. Start it with xdev-ai start.\n'); return 3; }
      await open(found.info.port, found.key);
      return 0;
    }
    // start
    let found = await running();
    if (!found) {
      const port = option(argv, '--port');
      (io.spawnDaemon ?? spawnDaemon)(data, port === undefined ? undefined : Number(port));
      const deadline = Date.now() + Math.max(timeoutMs, 10_000);
      while (!found && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 200));
        found = await running();
      }
      if (!found) { io.err(`The daemon did not start. See ${join(data, 'daemon.log')}.\n`); return 1; }
      io.out(`Started the xDev AI daemon on port ${found.info.port} (data folder ${data}).\n`);
    }
    if (!argv.includes('--no-open')) await open(found.info.port, found.key);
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
