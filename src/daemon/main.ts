import { appendFileSync, existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AuditLog } from '../audit';
import { DaemonAccounts } from './accounts';
import { loadOrCreateKey, redact, Sessions, sessionsFile } from './auth';
import { logCrashes } from './crash-log';
import { createDaemonServer, type DaemonServer } from './http';
import { bootFile, daemonFile, defaultPort, lockFile, makeDataFolder, type DaemonInfo } from './paths';
import { ProjectCores } from './project-core';
import { DaemonProjects } from './projects';
import { FileSecrets } from './secrets';
import { DaemonSettings } from './settings';
import { ShellUi } from './shell-ui';
import { DaemonTerminals } from './terminals';

/** The daemon process (spec part 3.1): one per user per computer, a lock file and a port file in the data folder. */

export interface DaemonOptions {
  data: string;
  /** Preferred port; a busy one falls back to a free port. 0 picks a free port. */
  port?: number;
  log?(line: string): void;
  mediaFolder?: string;
  /**
   * The detached pty host (part 3.5): found or started at every start, by default with `dist/daemon/pty-host-main.js`.
   * `false` runs the daemon without terminals (tests of the HTTP server alone).
   */
  ptyHost?: false | { script?: string; args?: string[] };
  /** The clock of sessions, codes, and challenges (tests). */
  now?: () => number;
  /** How often expired sessions are ended with their sockets and streams (default a minute). */
  sessionSweepMs?: number;
}

export interface RunningDaemon {
  port: number;
  server: DaemonServer;
  /** Undefined with `ptyHost: false`. */
  terminals?: DaemonTerminals;
  /** The daemon's settings (user level in the data folder) and its accounts API. */
  settings: DaemonSettings;
  accounts: DaemonAccounts;
  /** The projects of the page and their trust (`projects.json`, `trust.json`). */
  projects: DaemonProjects;
  /** Squad and MCP of the projects the page has open. */
  cores: ProjectCores;
  /** Resolves when the daemon has stopped, by `stop()` or by `/local/stop`. */
  stopped: Promise<void>;
  stop(): Promise<void>;
}

export function packageVersion(): string {
  for (const path of [join(__dirname, '..', '..', 'package.json'), join(__dirname, '..', 'package.json')]) {
    try { return String(JSON.parse(readFileSync(path, 'utf8')).version); } catch { /* next */ }
  }
  return '0.0.0';
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

/** A live daemon holds the lock of the data folder. Its process ends with `alreadyRunsCode`, after which systemd does not start it again. */
export class DaemonRuns extends Error {}
export const alreadyRunsCode = 4;

/** The id Linux gives each start of the computer; undefined elsewhere. */
function bootId(): string | undefined {
  try {
    return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether a lock is from before the computer started, as after a power cut: its number can belong to any program now. The id is in a file of its own,
 * because an older version reads the whole lock as a number. Not by the time of the file: a clock that is set after the start would make a new lock look old.
 */
function fromEarlierBoot(data: string, holder: number): boolean {
  const now = bootId();
  if (!now) return false;
  try {
    const kept = JSON.parse(readFileSync(join(data, bootFile), 'utf8')) as { pid?: unknown; boot?: unknown } | null;
    return kept?.pid === holder && typeof kept.boot === 'string' && kept.boot !== now;
  } catch {
    return false;
  }
}

/** What another daemon needs a moment for, the number of a lock or its turn, is a leftover when it takes this long. */
const leftoverMs = 2_000;
const lockWaitMs = 6_000;

/** What the lock says, or undefined when there is none. */
function readLock(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** Makes a file with this text; false when it is there already. */
function made(path: string, text: string): boolean {
  try {
    writeFileSync(path, text, { flag: 'wx' });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
}

/**
 * Puts the number of this daemon into a lock that a dead one left; false when another daemon did so first. One daemon at a time has the turn to, and
 * the file stays where it is: were it taken away, a third daemon could make its own in between.
 */
function takeLeftover(path: string, left: string): boolean {
  const turn = `${path}.turn`;
  if (!made(turn, '')) {
    const since = statSync(turn, { throwIfNoEntry: false })?.mtimeMs;
    if (since !== undefined && Math.abs(Date.now() - since) > leftoverMs) rmSync(turn, { force: true });
    return false;
  }
  try {
    if (readLock(path) !== left) return false;
    writeFileSync(path, String(process.pid));
    return true;
  } finally {
    rmSync(turn, { force: true });
  }
}

/** Takes the data folder's lock, or throws `DaemonRuns` when a live daemon holds it. */
async function lock(data: string): Promise<void> {
  const path = join(data, lockFile), boot = bootId(), began = Date.now();
  let empty: number | undefined;
  // Two daemons can start at the same moment, so what was seen is looked at again until one of them has the lock.
  for (let now = began; now - began < lockWaitMs; now = Date.now()) {
    let mine = made(path, String(process.pid));
    if (!mine) {
      const left = readLock(path), holder = Number(left?.trim());
      if (holder && holder !== process.pid && alive(holder) && !fromEarlierBoot(data, holder)) throw new DaemonRuns(`An xDev AI daemon already runs for ${data} (process ${holder}).`);
      // The number is written just after the file is made: a lock without one belongs to a daemon that starts now.
      empty = left === undefined || holder ? undefined : empty ?? now;
      if (left !== undefined && (empty === undefined || now - empty >= leftoverMs)) mine = takeLeftover(path, left);
    }
    if (mine) {
      if (boot) writeFileSync(join(data, bootFile), JSON.stringify({ pid: process.pid, boot }));
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error(`Could not take the lock ${path}.`);
}

function unlock(data: string): void {
  rmSync(join(data, bootFile), { force: true });
  rmSync(join(data, lockFile), { force: true });
}

export async function startDaemon(options: DaemonOptions): Promise<RunningDaemon> {
  const data = options.data;
  makeDataFolder(data);
  await lock(data);
  const log = (line: string) => (options.log ?? (text => process.stderr.write(`${text}\n`)))(redact(line));
  let server: DaemonServer | undefined;
  let terminals: DaemonTerminals | undefined;
  let cores: ProjectCores | undefined;
  try {
    const key = loadOrCreateKey(data);
    const sessions = new Sessions(join(data, sessionsFile), { log, ...(options.now ? { now: options.now } : {}) });
    const version = packageVersion();
    const settings = new DaemonSettings({ dataFolder: data });
    if (options.ptyHost !== false) terminals = new DaemonTerminals({ dataFolder: data, key, log, hostPort: () => settings.terminalPort(), ...(options.ptyHost ?? {}) });
    let finish!: () => void;
    const stopped = new Promise<void>(resolve => { finish = resolve; });
    let stopping: Promise<void> | undefined;
    const stop = () => (stopping ??= (async () => {
      // The workers of the projects end with the daemon, as they do with a window.
      await cores?.dispose();
      // The control connection closes; the pty host and its terminals keep running (part 3.5).
      await terminals?.dispose();
      await server!.close();
      const info = join(data, daemonFile);
      try { if (existsSync(info) && JSON.parse(readFileSync(info, 'utf8')).pid === process.pid) rmSync(info, { force: true }); } catch { /* left for the next start */ }
      unlock(data);
      log('daemon: stopped');
      finish();
    })());
    const mediaFolder = options.mediaFolder ?? join(__dirname, '..', '..', 'media');
    const projects = new DaemonProjects({ dataFolder: data });
    const accounts = new DaemonAccounts({ dataFolder: data, mediaFolder, settings, projects, terminals });
    const context = {
      port: 0, key, version, sessions, log, terminals, accounts, projects, settings, mediaFolder,
      stop: () => { void stop(); },
      ...(options.now ? { now: options.now } : {}),
      ...(options.sessionSweepMs ? { sessionSweepMs: options.sessionSweepMs } : {}),
    };
    server = createDaemonServer(context);
    const sockets = server.sockets;
    if (terminals) terminals.onEvent = event => sockets.broadcast('events', event);
    const ui = new ShellUi(sockets);
    if (terminals) terminals.onShow = terminal => ui.navigate('terminals', { terminal });
    cores = new ProjectCores({
      dataFolder: data, mediaFolder, version, settings, projects, accounts, secrets: new FileSecrets(data), terminals, audit: new AuditLog(join(data, 'audit', 'audit.jsonl')), sockets, ui, log
    });
    const preferred = options.port ?? defaultPort;
    let port: number;
    try {
      port = await server.listen(preferred);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE' || preferred === 0) throw error;
      log(`daemon: port ${preferred} is busy, taking a free one`);
      port = await server.listen(0);
    }
    // daemon.json first: `xdev-ai start` waits for it, and the pty host can take up to 15 s to start.
    const info: DaemonInfo = { pid: process.pid, port, version, startedAt: new Date().toISOString() };
    writeFileSync(join(data, daemonFile), JSON.stringify(info, null, 2));
    log(`daemon: listening on http://127.0.0.1:${port}`);
    // The pty host needs the daemon's port: it accepts terminal streams only from the shell's origin http://127.0.0.1:<P>.
    // A daemon whose pty host cannot start still serves its page; the terminals API answers 503 and tries again.
    await terminals?.start(port).catch((error: unknown) => log(`terminals: ${error instanceof Error ? error.message : String(error)}`));
    // The projects that are sent to the operations web go on without a page. A project that cannot be opened now is opened by its page.
    void cores.openConnected().catch((error: unknown) => log(`operations web: ${error instanceof Error ? error.message : String(error)}`));
    return { port, server, terminals, settings, accounts, projects, cores, stopped, stop };
  } catch (error) {
    await cores?.dispose().catch(() => undefined);
    await terminals?.dispose().catch(() => undefined);
    await server?.close().catch(() => undefined);
    unlock(data);
    throw error;
  }
}

function argument(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

/** `node dist/daemon/main.js --data <folder> [--port <port>]`, as `xdev-ai start` runs it, detached. */
async function main(argv: string[]): Promise<void> {
  const data = argument(argv, '--data');
  if (!data) throw new Error('--data is required.');
  const port = argument(argv, '--port');
  const logFile = join(data, 'daemon.log');
  makeDataFolder(data);
  const log = (line: string) => { try { appendFileSync(logFile, `${new Date().toISOString()} ${redact(line)}\n`); } catch { /* no log */ } };
  logCrashes(process, log);
  const daemon = await startDaemon({ data, port: port === undefined ? undefined : Number(port), log });
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => { void daemon.stop(); });
  await daemon.stopped;
}

if (require.main === module) {
  // It ends at once when it has stopped: `xdev-ai stop` waits for that where systemd starts it.
  main(process.argv.slice(2)).then(() => process.exit(0), error => {
    process.stderr.write(`${redact(String(error?.message ?? error))}\n`);
    process.exit(error instanceof DaemonRuns ? alreadyRunsCode : 1);
  });
}
