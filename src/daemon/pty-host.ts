/**
 * The pty host (docs/specs/2026-12-12-standalone-web-design.md, parts 3.1, 3.5, 3.6, 3.10): a process apart from the daemon that
 * owns every interactive terminal, keeps a headless xterm.js mirror of each, and serves terminal streams on its own loopback
 * port Q. The daemon talks to it over `/control` after both proved that they hold daemon.key. node-pty and @xterm/headless are
 * loaded only when a terminal opens, so this module loads anywhere.
 */
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import type { TerminalExitReason } from '../host';
import { QuotaSlots, quotaSlotVariable, slotOf, terminalClosed, terminalOpened, type LiveTerminal } from '../quota-slots';
import {
  activityIntervalMs, budgetCuts, ByteLog, challenge, checkTicket, controlPath, controlSubprotocol, cutFrames, fromBase64, frameIntervalMs,
  halvedScrollback, maxPasteBytes, mirrorPauseBytes, mirrorResumeBytes, mirrorSafeLength, NonceBook, proof, ptyProtocolVersion, ptySettings,
  residentCheckMs, residentLimitBytes, sameBytes, sendHighWater, sendLowWater, streamRequestCheck, streamSubprotocol, terminalEnvironment,
  terminalPathPrefix, ticketFromProtocols, ticketKey, type PtySettings, type TicketClaims
} from './pty-protocol';

/** The part of node-pty's `IPty` the host uses. Tests give a stand-in. */
export interface PtyProcess {
  readonly pid: number;
  onData(listener: (data: string | Buffer) => void): { dispose(): void };
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): { dispose(): void };
  write(data: string | Buffer): void;
  resize(cols: number, rows: number): void;
  kill(): void;
  pause(): void;
  resume(): void;
}

export interface PtySpawnOptions {
  cwd?: string;
  env: Record<string, string>;
  cols: number;
  rows: number;
}

export type SpawnPty = (file: string, args: string[], options: PtySpawnOptions) => PtyProcess;

/** node-pty with raw bytes (`encoding: null`; on Windows node-pty ignores it and hands over strings decoded as UTF-8). */
export function nodePtySpawn(options: { useConptyDll?: boolean } = {}): SpawnPty {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const pty = require('node-pty') as typeof import('node-pty');
  return (file, args, spawnOptions) => pty.spawn(file, args, {
    name: 'xterm-256color', cols: spawnOptions.cols, rows: spawnOptions.rows, cwd: spawnOptions.cwd, env: spawnOptions.env, encoding: null,
    ...(options.useConptyDll ? { useConptyDll: true } : {})
  }) as unknown as PtyProcess;
}

interface HeadlessTerminal {
  readonly cols: number;
  readonly rows: number;
  readonly options: { scrollback?: number };
  readonly buffer: { readonly normal: { readonly length: number; getLine(y: number): { translateToString(trim?: boolean): string } | undefined } };
  write(data: string | Uint8Array, callback?: () => void): void;
  resize(cols: number, rows: number): void;
  loadAddon(addon: unknown): void;
  dispose(): void;
}

/** The headless xterm.js copy of one terminal. `hold` keeps writes back from the parser (for tests of the queue). */
export class Mirror {
  private readonly terminal: HeadlessTerminal;
  private readonly serializer: { serialize(options?: { scrollback?: number }): string };
  private held: (() => void)[] | undefined;
  private disposed = false;

  constructor(cols: number, rows: number, scrollback: number) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { Terminal } = require('@xterm/headless') as { Terminal: new (options: object) => HeadlessTerminal };
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { SerializeAddon } = require('@xterm/addon-serialize') as { SerializeAddon: new () => { serialize(options?: object): string } };
    this.terminal = new Terminal({ cols, rows, scrollback, allowProposedApi: true });
    this.serializer = new SerializeAddon();
    this.terminal.loadAddon(this.serializer);
  }

  write(data: Uint8Array | string, callback?: () => void): void {
    const run = () => { if (!this.disposed) this.terminal.write(data, callback); };
    if (this.held) this.held.push(run);
    else run();
  }

  /** Calls back once everything written before was parsed. */
  marker(callback: () => void): void {
    this.write('', callback);
  }

  /** Resizes in order with the writes. */
  resize(cols: number, rows: number, callback?: () => void): void {
    this.marker(() => {
      this.terminal.resize(cols, rows);
      callback?.();
    });
  }

  hold(): void {
    this.held ??= [];
  }

  release(): void {
    const held = this.held ?? [];
    this.held = undefined;
    for (const run of held) run();
  }

  serialize(): string {
    return this.serializer.serialize();
  }

  get cols(): number {
    return this.terminal.cols;
  }

  get rows(): number {
    return this.terminal.rows;
  }

  /** Lines of the normal buffer: screen and scrollback. */
  get lines(): number {
    return this.terminal.buffer.normal.length;
  }

  get scrollback(): number {
    return this.terminal.options.scrollback ?? 0;
  }

  set scrollback(lines: number) {
    this.terminal.options.scrollback = Math.max(0, Math.floor(lines));
  }

  /** The text of the normal buffer, one line per row, for tests and diagnostics. */
  text(): string {
    const lines: string[] = [];
    for (let y = 0; y < this.terminal.buffer.normal.length; y++) lines.push(this.terminal.buffer.normal.getLine(y)?.translateToString(true) ?? '');
    return lines.join('\n');
  }

  dispose(): void {
    this.disposed = true;
    this.held = undefined;
    this.terminal.dispose();
  }
}

/** What the daemon sends to open a terminal: `terminal-launch.ts` output plus size and id. */
export interface OpenRequest {
  /** Opaque, made by the daemon; a fresh one is made when missing. */
  id?: string;
  name: string;
  shellPath: string;
  shellArgs?: string[];
  cwd?: string;
  /** A `null` value removes the variable. Kept as given: `envOf` returns it. */
  env?: Record<string, string | null>;
  cols?: number;
  rows?: number;
  /** Keep the terminal (and its mirror) after its program ends, until it is closed. By default it closes with reason `process`. */
  keepOnExit?: boolean;
}

export interface TerminalInfo {
  id: string;
  name: string;
  pid: number;
  cols: number;
  rows: number;
  env: Record<string, string | null>;
  exited?: { code?: number };
  tabs: number;
  scrollback: number;
}

export interface ClosedInfo {
  id: string;
  exit: { code?: number; reason: TerminalExitReason };
  at: number;
}

type TabState = 'live' | 'dropping' | 'resyncing';

interface Tab {
  id: string;
  session: string;
  socket: WebSocket;
  state: TabState;
  /** The offset of the next byte this tab gets. */
  offset: number;
  size?: { cols: number; rows: number };
  resyncs: number;
  dropped: number;
  maxBuffered: number;
}

interface Hosted {
  id: string;
  name: string;
  env: Record<string, string | null>;
  pty: PtyProcess;
  mirror: Mirror;
  log: ByteLog;
  received: number;
  emitted: number;
  mirrorWritten: number;
  parsed: number;
  lastData: number;
  paused: boolean;
  pauses: number;
  resumes: number;
  exited?: { code?: number };
  closed: boolean;
  keepOnExit: boolean;
  tabs: Set<Tab>;
  owner?: Tab;
  cols: number;
  rows: number;
  shownAt: number;
  lastActivity: number;
}

export interface PtyHostOptions {
  /** daemon.key: 32 random bytes the daemon wrote. */
  key: Buffer;
  spawn?: SpawnPty;
  /** Windows: use the conpty.dll and OpenConsole.exe node-pty ships instead of the system's ConPTY (with node-pty's spawn only). */
  useConptyDll?: boolean;
  settings?: Partial<PtySettings>;
  now?: () => number;
  /** Resident memory; `process.memoryUsage().rss` by default. */
  resident?: () => number;
  /** 0 turns the timers of the memory checks off (tests call `checkMemory` and `checkResident`). */
  memoryCheckMs?: number;
  residentCheckMs?: number;
  /** Written to the control handshake; the daemon may show it. */
  version?: string;
}

interface ControlSession {
  socket: WebSocket;
  state: 'hello' | 'prove' | 'ready';
  daemonChallenge?: Buffer;
  hostChallenge?: Buffer;
  daemonPort?: number;
  ticketKey?: Buffer;
}

const httpStatus: Record<number, string> = { 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 421: 'Misdirected Request' };

function refuse(socket: Duplex, status: number): void {
  socket.end(`HTTP/1.1 ${status} ${httpStatus[status] ?? 'Error'}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

function whole(value: unknown, min: number, max: number): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max ? value : undefined;
}

/**
 * Events: `stopped`. Control events to the daemon: `opened`, `exited`, `closed`, `activity`.
 */
export class PtyHost extends EventEmitter {
  private readonly key: Buffer;
  private readonly spawnPty: SpawnPty;
  private readonly now: () => number;
  private readonly resident: () => number;
  private readonly terminals = new Map<string, Hosted>();
  private readonly closedJournal: ClosedInfo[] = [];
  private readonly nonces = new NonceBook();
  private readonly wss: WebSocketServer;
  private server: Server | undefined;
  private control: ControlSession | undefined;
  private daemonPort: number | undefined;
  private timers: NodeJS.Timeout[] = [];
  private stopped = false;
  private hostPort = 0;
  settings: PtySettings;
  readonly slots: QuotaSlots;
  readonly version: string;

  constructor(private readonly options: PtyHostOptions) {
    super();
    if (options.key.length < 32) throw new Error('daemon.key must hold 32 bytes');
    this.key = options.key;
    this.spawnPty = options.spawn ?? nodePtySpawn({ useConptyDll: options.useConptyDll });
    this.now = options.now ?? Date.now;
    this.resident = options.resident ?? (() => process.memoryUsage().rss);
    this.settings = ptySettings(options.settings);
    this.version = options.version ?? '';
    this.slots = new QuotaSlots({ now: this.now, live: () => this.liveSlots() });
    this.wss = new WebSocketServer({
      noServer: true, perMessageDeflate: false, maxPayload: 2 * maxPasteBytes,
      handleProtocols: protocols => (protocols.has(streamSubprotocol) ? streamSubprotocol : protocols.has(controlSubprotocol) ? controlSubprotocol : false)
    });
  }

  /** Listens on 127.0.0.1 only. Port 0 takes a free one. */
  async listen(port = 0): Promise<number> {
    const server = createServer((request, response) => {
      response.statusCode = request.headers.host === `127.0.0.1:${this.hostPort}` ? 404 : 421;
      response.end();
    });
    server.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => this.upgrade(request, socket, head));
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => resolve());
    });
    this.server = server;
    const address = server.address();
    this.hostPort = typeof address === 'object' && address ? address.port : port;
    this.timers.push(setInterval(() => this.tick(), frameIntervalMs));
    const memoryMs = this.options.memoryCheckMs ?? 1_000;
    if (memoryMs > 0) this.timers.push(setInterval(() => this.checkMemory(), memoryMs));
    const residentMs = this.options.residentCheckMs ?? residentCheckMs;
    if (residentMs > 0) this.timers.push(setInterval(() => this.checkResident(), residentMs));
    for (const timer of this.timers) timer.unref();
    return this.hostPort;
  }

  get port(): number {
    return this.hostPort;
  }

  // -------------------------------------------------------------------------------------------------------------------------
  // Synchronous views (part 3.6: the quota registry's `live()`).

  /** Every terminal that is open, including one whose program ended and that was not closed yet. */
  list(): TerminalInfo[] {
    return [...this.terminals.values()].map(terminal => this.info(terminal));
  }

  /** The slot and account folder of each open terminal, from its creation environment, for `QuotaSlots`. */
  liveSlots(): LiveTerminal[] {
    return [...this.terminals.values()].map(terminal => slotOf({ env: terminal.env }));
  }

  /** The terminals closed since the host started, newest last (at most 200): a daemon that reconnects reads what ended meanwhile. */
  closed(): readonly ClosedInfo[] {
    return this.closedJournal;
  }

  /** Internals for tests: the counters of one terminal and its mirror. */
  inspect(id: string) {
    const terminal = this.terminals.get(id);
    if (!terminal) return undefined;
    return {
      mirror: terminal.mirror, received: terminal.received, emitted: terminal.emitted, parsed: terminal.parsed, mirrorWritten: terminal.mirrorWritten,
      queued: terminal.received - terminal.parsed, paused: terminal.paused, pauses: terminal.pauses, resumes: terminal.resumes,
      owner: terminal.owner?.id, cols: terminal.cols, rows: terminal.rows,
      tabs: [...terminal.tabs].map(tab => ({ id: tab.id, state: tab.state, offset: tab.offset, dropped: tab.dropped, resyncs: tab.resyncs, maxBuffered: tab.maxBuffered, buffered: tab.socket.bufferedAmount }))
    };
  }

  private info(terminal: Hosted): TerminalInfo {
    return {
      id: terminal.id, name: terminal.name, pid: terminal.pty.pid, cols: terminal.cols, rows: terminal.rows, env: { ...terminal.env },
      ...(terminal.exited ? { exited: terminal.exited } : {}), tabs: terminal.tabs.size, scrollback: terminal.mirror.scrollback
    };
  }

  // -------------------------------------------------------------------------------------------------------------------------
  // Terminals.

  open(request: OpenRequest): TerminalInfo {
    if (this.stopped) throw new Error('The pty host is stopping.');
    if (typeof request.shellPath !== 'string' || !request.shellPath) throw new Error('shellPath is required.');
    const id = request.id ?? randomUUID();
    if (!/^[A-Za-z0-9_.-]{1,80}$/.test(id)) throw new Error('A terminal id has 1 to 80 letters, digits, dots, dashes, or underscores.');
    if (this.terminals.has(id)) throw new Error(`A terminal ${id} is open already.`);
    if (this.terminals.size >= this.settings.maxTerminals) throw new Error(`At most ${this.settings.maxTerminals} terminals can be open (xdevAi.web.maxTerminals).`);
    const env: Record<string, string | null> = {};
    for (const [name, value] of Object.entries(request.env ?? {})) if (typeof value === 'string' || value === null) env[name] = value;
    const args = Array.isArray(request.shellArgs) ? request.shellArgs.filter((arg): arg is string => typeof arg === 'string') : [];
    const cols = whole(request.cols, 2, 1_000) ?? 80;
    const rows = whole(request.rows, 1, 500) ?? 24;
    const pty = this.spawnPty(request.shellPath, args, {
      ...(typeof request.cwd === 'string' && request.cwd ? { cwd: request.cwd } : {}),
      env: terminalEnvironment(process.env, env, process.platform), cols, rows
    });
    const terminal: Hosted = {
      id, name: typeof request.name === 'string' ? request.name : '', env, pty, mirror: new Mirror(cols, rows, this.settings.scrollbackLines),
      log: new ByteLog(), received: 0, emitted: 0, mirrorWritten: 0, parsed: 0, lastData: 0, paused: false, pauses: 0, resumes: 0,
      closed: false, keepOnExit: request.keepOnExit === true, tabs: new Set(), cols, rows, shownAt: 0, lastActivity: 0
    };
    this.terminals.set(id, terminal);
    terminalOpened(this.slots, { env });
    pty.onData(data => this.output(terminal, data));
    pty.onExit(({ exitCode }) => this.exited(terminal, exitCode));
    const info = this.info(terminal);
    this.event({ event: 'opened', terminal: info });
    return info;
  }

  write(id: string, data: string | Buffer): void {
    const terminal = this.need(id);
    if (!terminal.exited) terminal.pty.write(data);
  }

  resize(id: string, cols: number, rows: number): void {
    this.resizeTerminal(this.need(id), cols, rows, undefined);
  }

  /** A tab showed the terminal: it is the last to lose scrollback to the memory budget. */
  show(id: string): void {
    this.need(id).shownAt = this.now();
  }

  close(id: string, reason: 'user' | 'host' = 'user'): boolean {
    const terminal = this.terminals.get(id);
    if (!terminal) return false;
    this.closeTerminal(terminal, reason);
    return true;
  }

  /** Closes every terminal whose creation environment has all these values (for example an account's CLAUDE_CONFIG_DIR) with reason `host`. */
  closeWhere(match: Record<string, string>): number {
    const entries = Object.entries(match);
    if (!entries.length) return 0;
    let count = 0;
    for (const terminal of [...this.terminals.values()]) {
      if (entries.every(([name, value]) => terminal.env[name] === value)) {
        this.closeTerminal(terminal, 'host');
        count++;
      }
    }
    return count;
  }

  /** Ends the streams of a shell session (sign-out, expiry); the terminals keep running. */
  closeSession(session: string): number {
    let count = 0;
    for (const terminal of this.terminals.values()) {
      for (const tab of [...terminal.tabs]) {
        if (tab.session !== session) continue;
        tab.socket.close(4003, 'session ended');
        this.detach(terminal, tab);
        count++;
      }
    }
    return count;
  }

  updateSettings(value: Partial<PtySettings>): PtySettings {
    const next = ptySettings({ ...this.settings, ...value });
    if (next.scrollbackLines !== this.settings.scrollbackLines) for (const terminal of this.terminals.values()) terminal.mirror.scrollback = next.scrollbackLines;
    this.settings = next;
    return next;
  }

  /** Ends every terminal with reason `shutdown` and stops listening. */
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    for (const terminal of [...this.terminals.values()]) this.closeTerminal(terminal, 'shutdown');
    for (const timer of this.timers) clearInterval(timer);
    this.timers = [];
    const control = this.control;
    this.control = undefined;
    if (control) await new Promise<void>(resolve => {
      control.socket.once('close', () => resolve());
      control.socket.close(1001, 'pty host stopped');
      setTimeout(resolve, 500).unref();
    });
    for (const client of this.wss.clients) client.terminate();
    this.wss.close();
    const server = this.server;
    if (server) await new Promise<void>(resolve => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
    this.emit('stopped');
  }

  private need(id: string): Hosted {
    const terminal = this.terminals.get(id);
    if (!terminal) throw new Error(`No terminal ${id}.`);
    return terminal;
  }

  private output(terminal: Hosted, data: string | Buffer): void {
    if (terminal.closed) return;
    const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
    terminal.log.append(bytes);
    terminal.received += bytes.length;
    terminal.lastData = this.now();
    if (!terminal.paused && terminal.received - terminal.parsed > mirrorPauseBytes) {
      terminal.paused = true;
      terminal.pauses++;
      terminal.pty.pause();
    }
    if (!terminal.tabs.size && terminal.lastData - terminal.lastActivity >= activityIntervalMs) {
      terminal.lastActivity = terminal.lastData;
      this.event({ event: 'activity', terminal: terminal.id });
    }
  }

  private exited(terminal: Hosted, code: number): void {
    if (terminal.closed) return;
    this.flush(terminal);
    terminal.exited = { code };
    for (const tab of terminal.tabs) tab.socket.send(JSON.stringify({ type: 'exit', code }));
    this.event({ event: 'exited', terminal: terminal.id, code });
    if (!terminal.keepOnExit) this.closeTerminal(terminal, 'user');
  }

  private closeTerminal(terminal: Hosted, requested: 'user' | 'host' | 'shutdown'): void {
    if (terminal.closed) return;
    terminal.closed = true;
    const reason: TerminalExitReason = requested === 'shutdown' ? 'shutdown' : terminal.exited ? 'process' : requested;
    if (!terminal.exited) {
      try {
        terminal.pty.kill();
      } catch {
        // Already gone.
      }
    }
    for (const tab of terminal.tabs) tab.socket.close(4000, `closed: ${reason}`);
    terminal.tabs.clear();
    terminal.mirror.dispose();
    this.terminals.delete(terminal.id);
    terminalClosed(this.slots, { env: terminal.env });
    const closed: ClosedInfo = { id: terminal.id, exit: { ...(terminal.exited?.code === undefined ? {} : { code: terminal.exited.code }), reason }, at: this.now() };
    this.closedJournal.push(closed);
    if (this.closedJournal.length > 200) this.closedJournal.shift();
    this.event({ event: 'closed', terminal: terminal.id, exit: closed.exit });
  }

  // -------------------------------------------------------------------------------------------------------------------------
  // Frames, the mirror, and backpressure (part 3.5).

  private tick(): void {
    for (const terminal of this.terminals.values()) {
      this.flush(terminal);
      for (const tab of terminal.tabs) {
        if (tab.state === 'dropping' && tab.socket.bufferedAmount < sendLowWater) this.resync(terminal, tab);
      }
    }
  }

  /** Sends what arrived since the last tick to the live tabs, and gives it to the mirror up to a safe boundary. */
  private flush(terminal: Hosted): void {
    if (terminal.received > terminal.emitted) {
      const fresh = terminal.log.slice(terminal.emitted, terminal.received);
      terminal.emitted = terminal.received;
      for (const tab of terminal.tabs) if (tab.state === 'live') this.send(tab, fresh);
    }
    if (terminal.emitted > terminal.mirrorWritten) {
      const pending = terminal.log.slice(terminal.mirrorWritten, terminal.emitted);
      // A sequence cut at the end waits for the rest, unless nothing more came for 50 ms.
      const length = this.now() - terminal.lastData >= 50 ? pending.length : mirrorSafeLength(pending);
      if (length > 0) {
        const end = terminal.mirrorWritten + length;
        terminal.mirrorWritten = end;
        terminal.mirror.write(pending.subarray(0, length), () => this.parsedTo(terminal, end));
      }
    }
  }

  private parsedTo(terminal: Hosted, offset: number): void {
    terminal.parsed = offset;
    terminal.log.dropBefore(offset);
    if (terminal.paused && terminal.received - terminal.parsed < mirrorResumeBytes) {
      terminal.paused = false;
      terminal.resumes++;
      if (!terminal.closed && !terminal.exited) terminal.pty.resume();
    }
  }

  /** Sends bytes as frames while the tab holds at most 1 MB unsent; past that the tab drops frames until it gets the screen again. */
  private send(tab: Tab, bytes: Buffer): void {
    for (const frame of cutFrames(bytes)) {
      if (tab.socket.readyState !== WebSocket.OPEN) return;
      if (tab.socket.bufferedAmount + frame.length > sendHighWater) {
        tab.state = 'dropping';
        tab.dropped++;
        return;
      }
      tab.socket.send(frame, { binary: true });
      tab.offset += frame.length;
      tab.maxBuffered = Math.max(tab.maxBuffered, tab.socket.bufferedAmount);
    }
  }

  /**
   * Sends the mirror's screen, taken when the parser reached offset P (the callback of a marker written after everything given
   * to the mirror so far), then the bytes from P on: the tab's stream continues exactly where the screen ends.
   */
  private resync(terminal: Hosted, tab: Tab): void {
    tab.state = 'resyncing';
    const generation = ++tab.resyncs;
    const at = terminal.mirrorWritten;
    terminal.mirror.marker(() => {
      if (terminal.closed || !terminal.tabs.has(tab) || tab.resyncs !== generation || tab.socket.readyState !== WebSocket.OPEN) return;
      // A tab that already holds more than the low mark unsent (a resize while it reads slowly) gets no full screen on top:
      // it drops live frames, and the tick sends the screen once it drained.
      if (tab.socket.bufferedAmount >= sendLowWater) {
        tab.state = 'dropping';
        return;
      }
      tab.socket.send(JSON.stringify({ type: 'screen', cols: terminal.mirror.cols, rows: terminal.mirror.rows, offset: at, data: terminal.mirror.serialize() }));
      tab.offset = at;
      tab.state = 'live';
      if (terminal.emitted > at) this.send(tab, terminal.log.slice(at, terminal.emitted));
    });
  }

  private resizeTerminal(terminal: Hosted, cols: number, rows: number, by: Tab | undefined): void {
    if (terminal.cols === cols && terminal.rows === rows) return;
    terminal.cols = cols;
    terminal.rows = rows;
    if (!terminal.exited) terminal.pty.resize(cols, rows);
    terminal.mirror.resize(cols, rows);
    for (const tab of terminal.tabs) {
      if (tab === by) continue;
      if (tab.socket.readyState === WebSocket.OPEN) tab.socket.send(JSON.stringify({ type: 'size', cols, rows }));
      this.resync(terminal, tab);
    }
  }

  checkMemory(): void {
    const budget = this.settings.terminalMemoryMb * 1024 * 1024;
    const terminals = [...this.terminals.values()];
    const cuts = budgetCuts(terminals.map(terminal => ({
      id: terminal.id, lines: terminal.mirror.lines, rows: terminal.mirror.rows, cols: terminal.mirror.cols,
      queued: terminal.received - terminal.parsed, shownAt: terminal.shownAt
    })), budget);
    for (const [id, lines] of cuts) {
      const terminal = this.terminals.get(id);
      if (terminal) terminal.mirror.scrollback = Math.min(terminal.mirror.scrollback, lines);
    }
  }

  /** Above 1 GB of resident memory, halves the scrollback of every terminal, down to `halvingFloorLines`. */
  checkResident(): boolean {
    if (this.resident() <= residentLimitBytes) return false;
    for (const terminal of this.terminals.values()) terminal.mirror.scrollback = halvedScrollback(terminal.mirror.scrollback);
    return true;
  }

  // -------------------------------------------------------------------------------------------------------------------------
  // Sockets.

  private upgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    socket.on('error', () => undefined);
    const path = (request.url ?? '').split('?')[0];
    if (request.headers.host !== `127.0.0.1:${this.hostPort}`) return refuse(socket, 421);
    if (path === controlPath) {
      // A browser always sends Origin; the daemon sends none.
      if (request.headers.origin !== undefined) return refuse(socket, 403);
      if (!String(request.headers['sec-websocket-protocol'] ?? '').split(',').map(item => item.trim()).includes(controlSubprotocol)) return refuse(socket, 400);
      this.wss.handleUpgrade(request, socket, head, ws => this.controlConnected(ws));
      return;
    }
    if (!path.startsWith(terminalPathPrefix)) return refuse(socket, 404);
    const check = streamRequestCheck({ host: request.headers.host, origin: request.headers.origin }, this.hostPort, this.daemonPort);
    if (!check.ok) return refuse(socket, check.status);
    let id: string;
    try {
      id = decodeURIComponent(path.slice(terminalPathPrefix.length));
    } catch {
      return refuse(socket, 404);
    }
    const ticket = ticketFromProtocols(String(request.headers['sec-websocket-protocol'] ?? '').split(','));
    const key = this.control?.state === 'ready' ? this.control.ticketKey : undefined;
    if (!ticket || !key) return refuse(socket, 401);
    const result = checkTicket([key], ticket, id, this.nonces, this.now());
    if (!result.ok) return refuse(socket, 401);
    const terminal = this.terminals.get(id);
    if (!terminal) return refuse(socket, 404);
    this.wss.handleUpgrade(request, socket, head, ws => this.attach(terminal, ws, result.claims));
  }

  private attach(terminal: Hosted, socket: WebSocket, claims: TicketClaims): void {
    if (terminal.closed) {
      socket.close(4000, 'closed');
      return;
    }
    const tab: Tab = { id: claims.tab, session: claims.session, socket, state: 'resyncing', offset: 0, resyncs: 0, dropped: 0, maxBuffered: 0 };
    terminal.tabs.add(tab);
    terminal.shownAt = this.now();
    socket.on('message', (data: RawData, binary: boolean) => this.tabMessage(terminal, tab, data, binary));
    socket.on('close', () => this.detach(terminal, tab));
    socket.on('error', () => this.detach(terminal, tab));
    this.resync(terminal, tab);
  }

  private detach(terminal: Hosted, tab: Tab): void {
    terminal.tabs.delete(tab);
    if (terminal.owner === tab) terminal.owner = undefined;
  }

  private tabMessage(terminal: Hosted, tab: Tab, data: RawData, binary: boolean): void {
    const bytes = Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
    if (binary) {
      if (bytes.length > maxPasteBytes) {
        tab.socket.send(JSON.stringify({ type: 'error', message: 'Input over 1 MB is refused.' }));
        return;
      }
      // The tab that typed last owns the size.
      if (terminal.owner !== tab) {
        terminal.owner = tab;
        if (tab.size) this.resizeTerminal(terminal, tab.size.cols, tab.size.rows, tab);
      }
      terminal.shownAt = this.now();
      if (!terminal.exited) terminal.pty.write(bytes);
      return;
    }
    let message: { type?: unknown; cols?: unknown; rows?: unknown };
    try {
      message = JSON.parse(bytes.toString('utf8'));
    } catch {
      return;
    }
    if (message?.type === 'size') {
      const cols = whole(message.cols, 2, 1_000);
      const rows = whole(message.rows, 1, 500);
      if (cols === undefined || rows === undefined) return;
      tab.size = { cols, rows };
      // On attach a tab becomes the owner only if no tab owns the terminal.
      terminal.owner ??= tab;
      if (terminal.owner === tab) this.resizeTerminal(terminal, cols, rows, tab);
    }
  }

  // -------------------------------------------------------------------------------------------------------------------------
  // The control channel.

  private controlConnected(socket: WebSocket): void {
    const session: ControlSession = { socket, state: 'hello' };
    const timeout = setTimeout(() => { if (session.state !== 'ready') socket.close(4401, 'handshake timeout'); }, 5_000);
    timeout.unref();
    socket.on('message', (data: RawData, binary: boolean) => {
      if (binary) return socket.close(4400, 'text only');
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(String(data));
      } catch {
        return socket.close(4400, 'not JSON');
      }
      if (session.state !== 'ready') return this.handshake(session, message);
      void this.controlRequest(session, message);
    });
    socket.on('close', () => {
      clearTimeout(timeout);
      if (this.control === session) this.control = undefined;
    });
    socket.on('error', () => undefined);
  }

  private handshake(session: ControlSession, message: Record<string, unknown>): void {
    const { socket } = session;
    if (session.state === 'hello') {
      if (message.type !== 'hello') return socket.close(4400, 'hello first');
      if (message.protocol !== ptyProtocolVersion) {
        socket.send(JSON.stringify({ type: 'error', code: 'protocol', protocol: ptyProtocolVersion }));
        return socket.close(4400, 'protocol');
      }
      const daemonChallenge = fromBase64(message.challenge);
      const daemonPort = whole(message.daemonPort, 1, 65_535);
      if (!daemonChallenge || daemonChallenge.length !== 32 || daemonPort === undefined) return socket.close(4400, 'bad hello');
      session.daemonChallenge = daemonChallenge;
      session.hostChallenge = challenge();
      session.daemonPort = daemonPort;
      session.state = 'prove';
      socket.send(JSON.stringify({
        type: 'hello', protocol: ptyProtocolVersion, pid: process.pid, version: this.version,
        challenge: session.hostChallenge.toString('base64'),
        proof: proof(this.key, 'ptyhost', this.hostPort, daemonChallenge, session.hostChallenge).toString('base64')
      }));
      return;
    }
    // state 'prove'
    const answer = fromBase64(message.proof);
    const expected = proof(this.key, 'daemon', this.hostPort, session.hostChallenge!, session.daemonChallenge!);
    if (message.type !== 'prove' || !answer || !sameBytes(answer, expected)) {
      socket.send(JSON.stringify({ type: 'error', code: 'proof' }));
      return socket.close(4401, 'proof');
    }
    session.state = 'ready';
    session.ticketKey = ticketKey(this.key, this.hostPort, session.daemonChallenge!, session.hostChallenge!);
    const previous = this.control;
    this.control = session;
    this.daemonPort = session.daemonPort;
    if (previous && previous !== session) previous.socket.close(4001, 'replaced by a newer daemon');
    // A daemon that connects to a pty host that kept its terminals takes their quota slots again (part 3.6).
    this.slots.rebuild();
    socket.send(JSON.stringify({ type: 'ready', terminals: this.list().length }));
  }

  private event(message: Record<string, unknown>): void {
    const control = this.control;
    if (control?.state === 'ready' && control.socket.readyState === WebSocket.OPEN) control.socket.send(JSON.stringify(message));
  }

  private async controlRequest(session: ControlSession, message: Record<string, unknown>): Promise<void> {
    const id = message.id;
    const reply = (body: Record<string, unknown>) => {
      if (session.socket.readyState === WebSocket.OPEN) session.socket.send(JSON.stringify({ id, ...body }));
    };
    try {
      reply({ ok: true, result: await this.handle(message) });
    } catch (error) {
      reply({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  /** One control request. The interface for the daemon: see `PtyControlRequests` in pty-client.ts. */
  private async handle(message: Record<string, unknown>): Promise<unknown> {
    const text = (name: string) => {
      const value = message[name];
      if (typeof value !== 'string' || !value) throw new Error(`${name} is required.`);
      return value;
    };
    switch (message.type) {
      case 'open': return this.open(message.options as OpenRequest);
      case 'list': return { terminals: this.list(), closed: this.closed() };
      case 'close': return { closed: this.close(text('terminal'), message.reason === 'host' ? 'host' : 'user') };
      case 'closeWhere': {
        const env = message.env as Record<string, unknown> | undefined;
        const match: Record<string, string> = {};
        for (const [name, value] of Object.entries(env ?? {})) if (typeof value === 'string') match[name] = value;
        return { closed: this.closeWhere(match) };
      }
      case 'write': this.write(text('terminal'), text('data')); return {};
      case 'resize': {
        const cols = whole(message.cols, 2, 1_000);
        const rows = whole(message.rows, 1, 500);
        if (cols === undefined || rows === undefined) throw new Error('cols and rows are required.');
        this.resize(text('terminal'), cols, rows);
        return {};
      }
      case 'show': this.show(text('terminal')); return {};
      case 'closeSession': return { closed: this.closeSession(text('session')) };
      case 'settings': return this.updateSettings((message.settings ?? {}) as Partial<PtySettings>);
      case 'reserveSlot': {
        const limit = typeof message.limit === 'number' && Number.isInteger(message.limit) ? message.limit : 2;
        const slot = this.slots.reserve(text('configDir'), limit);
        return slot ? { slot, variable: quotaSlotVariable } : {};
      }
      case 'releaseSlot': this.slots.release(text('slot')); return {};
      case 'slotCount': return { count: this.slots.size(text('configDir')) };
      case 'status': return { pid: process.pid, port: this.hostPort, protocol: ptyProtocolVersion, version: this.version, terminals: this.terminals.size, settings: this.settings };
      case 'shutdown':
        setImmediate(() => void this.stop());
        return {};
      default: throw new Error(`Unknown request ${String(message.type)}.`);
    }
  }
}
