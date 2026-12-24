/**
 * The daemon's terminals (docs/specs/2026-12-12-standalone-web-design.md, parts 3.1, 3.2, 3.5, 3.10): at daemon start it finds or
 * starts the detached pty host of the data folder (pty-client.ts `ensurePtyHost`), proves itself with daemon.key, and serves the
 * terminals API of http.ts: open, list, ticket, close, resize. Terminal output never passes here; the shell attaches to port Q
 * with a single-use ticket. The pty host's events go to the shell's `events` channel on /ws.
 *
 * Terminal records (part 3.2, "When a terminal is forgotten"): a record is kept in `state/terminals.json` while its terminal is
 * open, removed when the terminal ends with `user`, `process`, or `host`, and kept when it ends with `shutdown` (the pty host
 * stopped), so that a later start can reopen it.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { HostTerminals, TerminalClosed, TerminalHandle } from '../host';
import { emitter } from '../host-event';
import { terminalIdVariable } from '../terminal-restore';
import { writePrivateFile } from './private-file';
import { ensurePtyHost, PtyTerminals, type PtyControlEvent, type PtyControlRequests, type PtyHostClient } from './pty-client';
import type { OpenRequest, TerminalInfo } from './pty-host';

export const terminalRecordsFile = join('state', 'terminals.json');

/** A terminal as the page sees it: without its environment, which can hold tokens (MCP, API keys). */
export type PublicTerminalInfo = Omit<TerminalInfo, 'env'>;

export function publicInfo(info: TerminalInfo): PublicTerminalInfo {
  const { env: _env, ...rest } = info;
  return rest;
}

/** What the daemon keeps of a terminal it opened. No environment values: they can hold tokens. */
export interface TerminalRecord {
  /** The pty host's id of the terminal. */
  id: string;
  /** The process id of the pty host that ran it; a record of a pty host that is gone is pruned at the next connection. */
  ptyHost?: number;
  name: string;
  shellPath: string;
  shellArgs: string[];
  cwd?: string;
  /** `XDEV_AI_TERMINAL_ID` when the terminal has one: the stable key of an AI terminal (part 3.2). */
  terminalId?: string;
  opened: string;
}

/** A refusal with the HTTP status the API answers with. */
export class TerminalsError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export interface DaemonTerminalsOptions {
  dataFolder: string;
  /** daemon.key. */
  key: Buffer;
  log(line: string): void;
  /** The pty host's program; `dist/daemon/pty-host-main.js` by default. */
  script?: string;
  args?: string[];
  /** The port a pty host that is started now listens on; 0, or without it, a free one. One that runs keeps its port. */
  hostPort?(): number;
}

export type TerminalsEvent =
  | { type: 'terminal.opened'; terminal: PublicTerminalInfo }
  | { type: 'terminal.exited'; terminal: string; code: number }
  | { type: 'terminal.activity'; terminal: string }
  | { type: 'terminal.closed'; terminal: string; exit: TerminalClosed['exit'] };

function readRecords(file: string): TerminalRecord[] {
  try {
    const value = JSON.parse(readFileSync(file, 'utf8')) as { terminals?: unknown };
    if (!Array.isArray(value.terminals)) return [];
    return value.terminals.filter((item): item is TerminalRecord => !!item && typeof item === 'object'
      && typeof (item as TerminalRecord).id === 'string' && typeof (item as TerminalRecord).shellPath === 'string');
  } catch {
    return [];
  }
}

const isWhole = (value: unknown, min: number, max: number) => typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;

/** The open request of an API body; throws 400 on a field of the wrong shape. */
export function openRequest(body: Record<string, unknown>): OpenRequest {
  const bad = (message: string) => new TerminalsError(400, message);
  const { name, shellPath, shellArgs, cwd, env, cols, rows } = body;
  if (typeof shellPath !== 'string' || !shellPath || shellPath.length > 4096) throw bad('shellPath is required.');
  if (name !== undefined && (typeof name !== 'string' || name.length > 200)) throw bad('name must be text of at most 200 characters.');
  if (shellArgs !== undefined && (!Array.isArray(shellArgs) || shellArgs.some(arg => typeof arg !== 'string'))) throw bad('shellArgs must be a list of text.');
  if (cwd !== undefined && (typeof cwd !== 'string' || !cwd || cwd.length > 4096)) throw bad('cwd must be a folder path.');
  if (env !== undefined && (!env || typeof env !== 'object' || Array.isArray(env)
    || Object.values(env).some(value => typeof value !== 'string' && value !== null))) throw bad('env must map names to text or null.');
  if (cols !== undefined && !isWhole(cols, 2, 1_000)) throw bad('cols must be a whole number from 2 to 1000.');
  if (rows !== undefined && !isWhole(rows, 1, 500)) throw bad('rows must be a whole number from 1 to 500.');
  return {
    id: randomUUID(), name: (name as string | undefined) || basename(shellPath), shellPath, shellArgs: (shellArgs as string[] | undefined) ?? [],
    ...(cwd ? { cwd: cwd as string } : {}), env: (env as Record<string, string | null> | undefined) ?? {},
    cols: (cols as number | undefined) ?? 120, rows: (rows as number | undefined) ?? 30
  };
}

function refusal(error: unknown): TerminalsError {
  if (error instanceof TerminalsError) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new TerminalsError(/^No terminal /.test(message) ? 404 : 400, message);
}

export class DaemonTerminals {
  private client: PtyHostClient | undefined;
  private connecting: Promise<PtyHostClient> | undefined;
  private terminals: PtyTerminals | undefined;
  private daemonPort = 0;
  private disposed = false;
  private records: TerminalRecord[];
  private readonly file: string;
  /** Why there is no pty host: the last try to reach or start it failed, or it ended. Undefined while one is tried and once it runs. */
  problem: string | undefined;
  /** Sends a message on the shell's `events` channel; the daemon sets it. */
  onEvent: ((event: TerminalsEvent) => void) | undefined;

  constructor(private readonly options: DaemonTerminalsOptions) {
    this.file = join(options.dataFolder, terminalRecordsFile);
    this.records = readRecords(this.file);
  }

  /** Finds or starts the pty host and lists its terminals; called once the daemon listens on `daemonPort`. */
  async start(daemonPort: number): Promise<void> {
    this.daemonPort = daemonPort;
    await this.connection();
  }

  /** Port Q while the daemon holds a control connection to the pty host. */
  get port(): number | undefined {
    return this.client?.connected ? this.client.port : undefined;
  }

  private readonly openedEvent = emitter<TerminalHandle>();
  private readonly closedEvent = emitter<TerminalClosed>();

  /** The terminals of the pty host for the core of a project. It can be taken before the pty host runs; `open` then says why it cannot. */
  readonly host: HostTerminals = {
    open: options => {
      if (!this.terminals || !this.client?.connected) throw new TerminalsError(503, `The terminals are not available${this.problem ? `: ${this.problem}` : '.'}`);
      return this.terminals.open(options);
    },
    list: () => this.terminals?.list() ?? [],
    find: id => this.terminals?.find(id),
    envOf: id => this.terminals?.envOf(id),
    closeWhere: match => this.terminals?.closeWhere(match) ?? 0,
    show: (id, preserveFocus) => {
      this.terminals?.show(id, preserveFocus);
      if (!preserveFocus) this.onShow?.(id);
    },
    sendText: (id, text) => this.terminals?.sendText(id, text),
    onDidOpen: this.openedEvent.event,
    onDidClose: this.closedEvent.event
  };
  /** Brings a terminal to the front of the page; the daemon sets it. */
  onShow: ((terminal: string) => void) | undefined;

  async list(): Promise<{ terminals: PublicTerminalInfo[]; records: TerminalRecord[] }> {
    const { terminals } = await this.request('list', {});
    return { terminals: terminals.map(publicInfo), records: [...this.records] };
  }

  async open(body: Record<string, unknown>): Promise<PublicTerminalInfo> {
    const request = openRequest(body);
    const client = await this.connection();
    let info: TerminalInfo;
    try {
      info = await this.terminals!.openAndWait(request);
    } catch (error) {
      throw refusal(error);
    }
    // A CLI that ended at once is closed already and leaves no record.
    if (this.terminals!.find(info.id)) {
      const terminalId = request.env?.[terminalIdVariable];
      this.records.push({
        id: info.id, ptyHost: client.pid, name: info.name, shellPath: request.shellPath, shellArgs: request.shellArgs ?? [], ...(request.cwd ? { cwd: request.cwd } : {}),
        ...(typeof terminalId === 'string' ? { terminalId } : {}), opened: new Date().toISOString()
      });
      this.save();
    }
    return publicInfo(info);
  }

  /** A ticket for one tab of one shell session to attach to `terminal` on port Q: good once, for 30 seconds. */
  async ticket(terminal: unknown, tab: unknown, session: string): Promise<{ terminal: string; ticket: string; port: number }> {
    if (typeof terminal !== 'string' || !terminal) throw new TerminalsError(400, 'terminal is required.');
    if (typeof tab !== 'string' || !/^[A-Za-z0-9_.-]{1,80}$/.test(tab)) throw new TerminalsError(400, 'tab must be 1 to 80 letters, digits, dots, dashes, or underscores.');
    const client = await this.connection();
    if (!this.terminals!.find(terminal)) throw new TerminalsError(404, `No terminal ${terminal}.`);
    return { terminal, ticket: client.ticket({ terminal, tab, session }), port: client.port };
  }

  async close(terminal: unknown): Promise<{ closed: boolean }> {
    if (typeof terminal !== 'string' || !terminal) throw new TerminalsError(400, 'terminal is required.');
    const result = await this.request('close', { terminal, reason: 'user' });
    if (!result.closed) throw new TerminalsError(404, `No terminal ${terminal}.`);
    return result;
  }

  /** Closes every terminal whose creation environment holds all these values (an account's config directory) with reason `host`. */
  async closeWhere(env: Record<string, string>): Promise<number> {
    return (await this.request('closeWhere', { env })).closed;
  }

  /** A quota slot of the pty host's registry for a Claude account, or none when the account's terminals hold `limit` already. */
  async reserveSlot(configDir: string, limit: number): Promise<string | undefined> {
    return (await this.request('reserveSlot', { configDir, limit })).slot;
  }

  /** Gives back a slot whose terminal did not open. */
  async releaseSlot(slot: string): Promise<void> {
    await this.request('releaseSlot', { slot });
  }

  async resize(terminal: unknown, cols: unknown, rows: unknown): Promise<void> {
    if (typeof terminal !== 'string' || !terminal) throw new TerminalsError(400, 'terminal is required.');
    if (!isWhole(cols, 2, 1_000) || !isWhole(rows, 1, 500)) throw new TerminalsError(400, 'cols (2 to 1000) and rows (1 to 500) are required.');
    await this.request('resize', { terminal, cols: cols as number, rows: rows as number });
  }

  /** Ends the terminal streams of a shell session that ended (sign-out); the terminals keep running. */
  async closeSession(session: string): Promise<void> {
    if (!this.client?.connected) return;
    await this.client.request('closeSession', { session }).catch(() => undefined);
  }

  /** Stops the pty host: every terminal ends with reason `shutdown` and keeps its record. */
  async stopHost(): Promise<void> {
    if (!this.client?.connected) return;
    await this.client.request('shutdown').catch(() => undefined);
  }

  /**
   * The daemon stops: the control connection closes, the pty host and its terminals keep running. A connection still being made
   * gets at most `timeoutMs`; it is closed when it comes later (see `connect`).
   */
  async dispose(timeoutMs = 2_000): Promise<void> {
    this.disposed = true;
    if (this.connecting) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([this.connecting.catch(() => undefined), new Promise(resolve => { timer = setTimeout(resolve, timeoutMs); })]);
      clearTimeout(timer);
    }
    await this.client?.close(timeoutMs);
    this.client = undefined;
  }

  private async request<K extends keyof PtyControlRequests>(type: K, body: PtyControlRequests[K]['body']): Promise<PtyControlRequests[K]['result']> {
    const client = await this.connection();
    try {
      return await client.request(type, body);
    } catch (error) {
      throw refusal(error);
    }
  }

  /** The control connection, made again when the pty host ended or the connection dropped (a new pty host is started then). */
  private connection(): Promise<PtyHostClient> {
    if (this.client?.connected) return Promise.resolve(this.client);
    if (this.disposed) return Promise.reject(new TerminalsError(503, 'The daemon is stopping.'));
    if (!this.daemonPort) return Promise.reject(new TerminalsError(503, 'The daemon does not listen yet.'));
    this.connecting ??= this.connect().finally(() => { this.connecting = undefined; });
    return this.connecting;
  }

  private async connect(): Promise<PtyHostClient> {
    this.problem = undefined;
    let client: PtyHostClient;
    const hostPort = this.options.hostPort?.() ?? 0;
    const args = [...(this.options.args ?? []), ...(hostPort ? ['--port', String(hostPort)] : [])];
    try {
      client = await ensurePtyHost({ dataFolder: this.options.dataFolder, key: this.options.key, daemonPort: this.daemonPort, script: this.options.script, args });
    } catch (error) {
      this.problem = error instanceof Error ? error.message : String(error);
      throw new TerminalsError(503, `The pty host is not available: ${this.problem}`);
    }
    client.on('event', (event: PtyControlEvent) => this.forward(event));
    client.on('close', () => {
      if (this.client !== client) return;
      this.client = undefined;
      this.problem = 'the connection to the terminal host closed.';
      if (!this.disposed) this.options.log('terminals: the control connection to the pty host closed');
    });
    try {
      if (this.terminals) await this.terminals.sync(client);
      else {
        this.terminals = new PtyTerminals(client);
        this.terminals.onDidOpen(handle => this.openedEvent.fire(handle));
        this.terminals.onDidClose(closed => this.closed(closed));
        await this.terminals.sync();
      }
      await this.reconcile(client);
    } catch (error) {
      await client.close().catch(() => undefined);
      this.problem = `The pty host did not list its terminals: ${error instanceof Error ? error.message : String(error)}`;
      throw new TerminalsError(503, this.problem);
    }
    if (this.disposed) {
      await client.close();
      throw new TerminalsError(503, 'The daemon is stopping.');
    }
    this.client = client;
    this.options.log(`terminals: connected to the pty host on port ${client.port} (process ${client.pid})`);
    return client;
  }

  /**
   * After a daemon start or a reconnect. A record of this pty host whose terminal it closed meanwhile with `user`, `process`, or
   * `host` is removed; one it closed with `shutdown` stays. A record of a pty host that is gone (another process serves now) is
   * pruned: its terminal ended with `shutdown` when that pty host stopped, and this is the next start that part 3.5 speaks of.
   */
  private async reconcile(client: PtyHostClient): Promise<void> {
    const { terminals, closed } = await client.request('list');
    const open = new Set(terminals.map(terminal => terminal.id));
    const before = this.records.length;
    // TODO(step D, spec phase 1 check 8): reopen these records before pruning them (Claude with `--resume <id>`, Codex with
    // `resume --last`, Gemini without session arguments, through terminal-restore.ts); that needs profileId and sessionId in the
    // record, which come with the accounts (check 14).
    this.records = this.records.filter(record => {
      if (record.ptyHost !== client.pid) return false;
      if (open.has(record.id)) return true;
      const ended = closed.find(item => item.id === record.id);
      return !ended || ended.exit.reason === 'shutdown';
    });
    if (this.records.length !== before) this.save();
  }

  private forward(event: PtyControlEvent): void {
    if (event.event === 'opened') this.onEvent?.({ type: 'terminal.opened', terminal: publicInfo(event.terminal) });
    else if (event.event === 'exited') this.onEvent?.({ type: 'terminal.exited', terminal: event.terminal, code: event.code });
    else if (event.event === 'activity') this.onEvent?.({ type: 'terminal.activity', terminal: event.terminal });
    // `closed` comes from PtyTerminals.onDidClose, which also reports the terminals of a pty host that ended without a word.
  }

  private closed({ handle, exit }: TerminalClosed): void {
    this.onEvent?.({ type: 'terminal.closed', terminal: handle.id, exit });
    this.closedEvent.fire({ handle, exit });
    if (exit.reason === 'shutdown') return;
    const before = this.records.length;
    this.records = this.records.filter(record => record.id !== handle.id);
    if (this.records.length !== before) this.save();
  }

  private save(): void {
    try {
      mkdirSync(join(this.options.dataFolder, 'state'), { recursive: true });
      // Only this user may read it (names and command lines), and a failed write leaves no temporary file.
      writePrivateFile(this.file, JSON.stringify({ version: 1, terminals: this.records }, null, 2));
    } catch (error) {
      this.options.log(`terminals: could not save ${terminalRecordsFile}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
