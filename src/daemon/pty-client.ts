/**
 * The daemon's side of the control channel to the pty host (docs/specs/2026-12-12-standalone-web-design.md, parts 3.5, 3.10):
 * finding or starting the detached pty host, the mutual proof with daemon.key, requests and events, terminal tickets, and a
 * `HostTerminals` adapter with a synchronous view of the open terminals.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFileSync, statSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import type { HostDisposable, HostEvent, HostTerminals, TerminalClosed, TerminalEnv, TerminalExitReason, TerminalHandle, TerminalOptions } from '../host';
import { slotOf, type LiveTerminal } from '../quota-slots';
import type { ClosedInfo, OpenRequest, TerminalInfo } from './pty-host';
import {
  challenge, controlPath, controlSubprotocol, fromBase64, mintTicket, proof, ptyHostFile, ptyProtocolVersion, sameBytes, ticketKey, type PtySettings
} from './pty-protocol';

/** Something on the pty host's port could not prove that it holds daemon.key: another program holds the port. */
export class PtyHostProofError extends Error {}
/** The pty host speaks another protocol version (an update changed one side). */
export class PtyHostProtocolError extends Error {
  constructor(readonly protocol: unknown) {
    super(`The pty host speaks protocol ${String(protocol)}; this daemon speaks ${ptyProtocolVersion}.`);
  }
}

/** The requests of the control channel, with what each returns. */
export interface PtyControlRequests {
  open: { body: { options: OpenRequest }; result: TerminalInfo };
  list: { body: Record<string, never>; result: { terminals: TerminalInfo[]; closed: ClosedInfo[] } };
  close: { body: { terminal: string; reason?: 'user' | 'host' }; result: { closed: boolean } };
  closeWhere: { body: { env: Record<string, string> }; result: { closed: number } };
  write: { body: { terminal: string; data: string }; result: Record<string, never> };
  resize: { body: { terminal: string; cols: number; rows: number }; result: Record<string, never> };
  show: { body: { terminal: string }; result: Record<string, never> };
  closeSession: { body: { session: string }; result: { closed: number } };
  settings: { body: { settings: Partial<PtySettings> }; result: PtySettings };
  reserveSlot: { body: { configDir: string; limit: number }; result: { slot?: string; variable?: string } };
  releaseSlot: { body: { slot: string }; result: Record<string, never> };
  slotCount: { body: { configDir: string }; result: { count: number } };
  status: { body: Record<string, never>; result: { pid: number; port: number; protocol: number; version: string; terminals: number; settings: PtySettings } };
  shutdown: { body: Record<string, never>; result: Record<string, never> };
}

/** Events the pty host sends without a request. */
export type PtyControlEvent =
  | { event: 'opened'; terminal: TerminalInfo }
  | { event: 'exited'; terminal: string; code: number }
  | { event: 'closed'; terminal: string; exit: { code?: number; reason: TerminalExitReason } }
  | { event: 'activity'; terminal: string };

export interface PtyHostRecord {
  pid: number;
  port: number;
  protocol: number;
}

/** True while a process with this id exists (also one of another user). */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** ptyhost.json of the data folder; a file whose process is gone is stale and removed. */
export function findPtyHost(dataFolder: string): PtyHostRecord | undefined {
  const file = join(dataFolder, ptyHostFile);
  let record: Partial<PtyHostRecord>;
  try {
    record = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
  const valid = Number.isInteger(record.pid) && Number.isInteger(record.port) && record.port! > 0 && record.port! < 65_536;
  if (!valid || !processAlive(record.pid!)) {
    try {
      unlinkSync(file);
    } catch {
      // Gone already.
    }
    return undefined;
  }
  return { pid: record.pid!, port: record.port!, protocol: Number(record.protocol) };
}

const ptyHostLog = 'ptyhost.log';
const reasonLines = 8;
const reasonChars = 800;

/**
 * The reason a failed start wrote to ptyhost.log (pty-host-main.ts: `<time> could not start: <stack>`), from `from` on: the
 * error's message lines without `Error: ` and the stack, at most 8 lines and 800 characters; undefined when there is none.
 */
export function startReason(log: string, from = 0): string | undefined {
  const lines = log.slice(from).split(/\r?\n/);
  let start = lines.length - 1;
  while (start >= 0 && !/ could not start: /.test(lines[start])) start--;
  if (start < 0) return undefined;
  const reason = [lines[start].replace(/^.*? could not start: (?:\w*Error: )?/, '')];
  for (const line of lines.slice(start + 1)) {
    if (/^\s+at /.test(line) || /^\d{4}-\d\d-\d\dT/.test(line)) break;
    reason.push(line);
  }
  while (reason.length && !reason[reason.length - 1].trim()) reason.pop();
  const text = reason.slice(0, reasonLines).join('\n');
  return text.length > reasonChars ? `${text.slice(0, reasonChars - 1)}…` : text || undefined;
}

function logSize(file: string): number {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
}

/** What the pty host appended to ptyhost.log since `offset` (bytes), as text. */
function logSince(file: string, offset: number): string {
  try {
    return readFileSync(file).subarray(offset).toString('utf8');
  } catch {
    return '';
  }
}

/**
 * Starts the pty host detached, without a window, so that it outlives the daemon; resolves when its ptyhost.json names it. When
 * it ends at start, the error holds the reason it logged (e.g. the pty library loader's message, which names the platform).
 */
export async function startPtyHost(options: { dataFolder: string; script?: string; timeoutMs?: number; args?: string[] }): Promise<PtyHostRecord> {
  const script = options.script ?? join(__dirname, 'pty-host-main.js');
  // The reason of a failed start is read from the log, not a pipe: the pty host outlives the daemon, so its stdio is ignored.
  const log = join(options.dataFolder, ptyHostLog);
  const logOffset = logSize(log);
  // The working folder is the user's home, not the data folder: Windows locks a process's working folder, and the pty host
  // outlives the daemon, so the data folder could not be moved or removed while it runs.
  const child = spawn(process.execPath, [script, '--data', options.dataFolder, ...(options.args ?? [])], {
    detached: true, windowsHide: true, stdio: 'ignore', cwd: homedir()
  });
  child.unref();
  const deadline = Date.now() + (options.timeoutMs ?? 15_000);
  let exited: number | null | undefined;
  child.once('exit', code => { exited = code; });
  while (Date.now() < deadline) {
    const record = findPtyHost(options.dataFolder);
    if (record && record.pid === child.pid) return record;
    if (exited !== undefined) {
      const reason = startReason(logSince(log, logOffset));
      throw new Error(`The pty host ended at start (code ${exited})${reason ? `: ${reason}\n` : '; '}see ${ptyHostLog} in the data folder.`);
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error('The pty host did not start in time.');
}

interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

/** Events: `event` (PtyControlEvent), `close` (code, reason). */
export class PtyHostClient extends EventEmitter {
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();

  private constructor(private readonly socket: WebSocket, private readonly tickets: Buffer, readonly pid: number, readonly port: number, readonly version: string) {
    super();
    socket.on('message', data => this.message(String(data)));
    socket.on('close', (code, reason) => {
      for (const { reject } of this.pending.values()) reject(new Error('The control connection closed.'));
      this.pending.clear();
      this.emit('close', code, String(reason));
    });
  }

  /**
   * Connects to the pty host on `port`, proves itself, and checks the pty host's proof first: a program on the port that cannot
   * answer gets nothing (PtyHostProofError), as `xdev-ai open` refuses a squatter on the daemon's port.
   */
  static connect(options: { port: number; key: Buffer; daemonPort: number; timeoutMs?: number }): Promise<PtyHostClient> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(`ws://127.0.0.1:${options.port}${controlPath}`, [controlSubprotocol], { perMessageDeflate: false, handshakeTimeout: options.timeoutMs ?? 5_000 });
      const mine = challenge();
      let theirs: Buffer | undefined;
      let pid = 0;
      let version = '';
      let settled = false;
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        socket.removeAllListeners('message');
        socket.terminate();
        reject(error);
      };
      const timer = setTimeout(() => fail(new Error('The pty host did not answer in time.')), options.timeoutMs ?? 5_000);
      socket.once('error', error => { clearTimeout(timer); fail(error); });
      socket.once('close', () => { clearTimeout(timer); fail(new PtyHostProofError('The pty host closed the connection during the handshake.')); });
      socket.once('open', () => socket.send(JSON.stringify({ type: 'hello', protocol: ptyProtocolVersion, challenge: mine.toString('base64'), daemonPort: options.daemonPort })));
      socket.on('message', data => {
        let message: Record<string, unknown>;
        try {
          message = JSON.parse(String(data));
        } catch {
          return fail(new PtyHostProofError('The pty host answered with something that is not JSON.'));
        }
        if (!theirs) {
          if (message.type === 'error' && message.code === 'protocol') return fail(new PtyHostProtocolError(message.protocol));
          if (message.type !== 'hello') return fail(new PtyHostProofError('The pty host did not answer the hello.'));
          if (message.protocol !== ptyProtocolVersion) return fail(new PtyHostProtocolError(message.protocol));
          const hostChallenge = fromBase64(message.challenge);
          const hostProof = fromBase64(message.proof);
          if (!hostChallenge || hostChallenge.length !== 32 || !hostProof
            || !sameBytes(hostProof, proof(options.key, 'ptyhost', options.port, mine, hostChallenge))) {
            return fail(new PtyHostProofError(`Something else holds port ${options.port}: it could not prove that it is the pty host.`));
          }
          theirs = hostChallenge;
          pid = Number(message.pid);
          version = String(message.version ?? '');
          socket.send(JSON.stringify({ type: 'prove', proof: proof(options.key, 'daemon', options.port, hostChallenge, mine).toString('base64') }));
          return;
        }
        if (message.type !== 'ready') return fail(new PtyHostProofError('The pty host refused this daemon\'s proof.'));
        clearTimeout(timer);
        settled = true;
        socket.removeAllListeners('message');
        socket.removeAllListeners('close');
        socket.removeAllListeners('error');
        socket.on('error', () => undefined);
        resolve(new PtyHostClient(socket, ticketKey(options.key, options.port, mine, theirs), pid, options.port, version));
      });
    });
  }

  request<K extends keyof PtyControlRequests>(type: K, body?: PtyControlRequests[K]['body']): Promise<PtyControlRequests[K]['result']> {
    if (this.socket.readyState !== WebSocket.OPEN) return Promise.reject(new Error('The control connection is closed.'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
      this.socket.send(JSON.stringify({ ...(body ?? {}), id, type }));
    });
  }

  /** A ticket for one terminal stream of one tab: good once, for 30 seconds, under this connection's key. */
  ticket(claims: { terminal: string; tab: string; session: string; expires?: number }): string {
    return mintTicket(this.tickets, claims);
  }

  get connected(): boolean {
    return this.socket.readyState === WebSocket.OPEN;
  }

  /** Closes the connection; a pty host that does not answer the close frame within `timeoutMs` is cut off. */
  close(timeoutMs = 2_000): Promise<void> {
    if (this.socket.readyState === WebSocket.CLOSED) return Promise.resolve();
    return new Promise(resolve => {
      const timer = setTimeout(() => this.socket.terminate(), timeoutMs);
      this.socket.once('close', () => { clearTimeout(timer); resolve(); });
      this.socket.close(1000, 'daemon stopped');
    });
  }

  private message(text: string): void {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    if (typeof message.id === 'number') {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.ok) pending.resolve(message.result);
      else pending.reject(new Error(String(message.error)));
      return;
    }
    if (typeof message.event === 'string') this.emit('event', message as PtyControlEvent);
  }
}

/**
 * Connects to the pty host of the data folder, or starts one when none runs (a stale ptyhost.json is removed first). Only a
 * recorded port where nothing listens (ECONNREFUSED: the process id was reused by another program) is replaced. Any other
 * failure (a squatter that cannot prove itself, another protocol, a handshake that timed out, another status, a reset) fails
 * the call and keeps the running pty host and its record, so a second pty host never starts beside a busy one; the caller
 * tries again later.
 */
export async function ensurePtyHost(options: { dataFolder: string; key: Buffer; daemonPort: number; script?: string; args?: string[]; timeoutMs?: number }): Promise<PtyHostClient> {
  const known = findPtyHost(options.dataFolder);
  if (known) {
    try {
      return await PtyHostClient.connect({ port: known.port, key: options.key, daemonPort: options.daemonPort, timeoutMs: options.timeoutMs });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ECONNREFUSED') throw error;
      try {
        unlinkSync(join(options.dataFolder, ptyHostFile));
      } catch {
        // Gone already.
      }
    }
  }
  const started = await startPtyHost({ dataFolder: options.dataFolder, script: options.script, args: options.args });
  return PtyHostClient.connect({ port: started.port, key: options.key, daemonPort: options.daemonPort, timeoutMs: options.timeoutMs });
}

function emitter<T>(): { event: HostEvent<T>; fire(value: T): void } {
  const listeners = new Set<(value: T) => void>();
  return {
    event: listener => {
      listeners.add(listener);
      return { dispose: () => listeners.delete(listener) } satisfies HostDisposable;
    },
    fire: value => { for (const listener of [...listeners]) listener(value); }
  };
}

/**
 * `HostTerminals` over the pty host (part 3.2). `open` returns at once with an id this side made; `list`, `find`, `envOf`, and
 * `live` read a copy kept in step by the control events, so they stay synchronous for the core and for `QuotaSlots`.
 */
export class PtyTerminals implements HostTerminals {
  private readonly handles = new Map<string, TerminalHandle>();
  private readonly opened = emitter<TerminalHandle>();
  private readonly closedEvent = emitter<TerminalClosed>();
  /** Shows a terminal in the page; the daemon's shell sets it. */
  onShow: ((id: string, preserveFocus: boolean) => void) | undefined;
  readonly onDidOpen = this.opened.event;
  readonly onDidClose = this.closedEvent.event;

  constructor(private client: PtyHostClient, private readonly size = { cols: 120, rows: 30 }) {
    this.listen(client);
  }

  /**
   * Reads the pty host's terminals (after a daemon start or a reconnect). Terminals this side knew that ended meanwhile are
   * reported closed: with the pty host's reason when it is the same pty host, and with `shutdown` when another one took its place.
   */
  async sync(client: PtyHostClient = this.client): Promise<void> {
    const sameHost = client.pid === this.client.pid;
    if (client !== this.client) {
      this.client = client;
      this.listen(client);
    }
    const { terminals, closed } = await client.request('list');
    const open = new Set(terminals.map(terminal => terminal.id));
    for (const terminal of terminals) {
      if (!this.handles.has(terminal.id)) this.handles.set(terminal.id, { id: terminal.id, name: terminal.name, env: terminal.env });
    }
    for (const [id, handle] of [...this.handles]) {
      if (open.has(id)) continue;
      const known = sameHost ? closed.find(item => item.id === id) : undefined;
      this.forget(handle, known?.exit ?? { reason: sameHost ? 'process' : 'shutdown' });
    }
  }

  open(options: TerminalOptions): TerminalHandle {
    const request: OpenRequest = {
      id: randomUUID(), name: options.name, shellPath: options.shellPath ?? (process.platform === 'win32' ? 'powershell.exe' : process.env.SHELL || '/bin/sh'),
      shellArgs: options.shellArgs ?? [], env: { ...(options.env ?? {}) }, cols: this.size.cols, rows: this.size.rows,
      ...(options.cwd ? { cwd: options.cwd } : {})
    };
    const { handle, opened } = this.start(request);
    opened.catch(() => undefined);
    return handle;
  }

  /** Opens a terminal and waits for the pty host's answer: the daemon's terminals API reports a refusal (too many terminals) to the page. */
  async openAndWait(request: OpenRequest): Promise<TerminalInfo> {
    return this.start(request).opened;
  }

  private start(request: OpenRequest): { handle: TerminalHandle; opened: Promise<TerminalInfo> } {
    const id = request.id ?? randomUUID();
    const env = { ...(request.env ?? {}) };
    const handle: TerminalHandle = { id, name: request.name, env };
    this.handles.set(id, handle);
    const opened = this.client.request('open', { options: { ...request, id, env } }).then(
      info => {
        // A CLI that ended at once was reported closed before this answer came.
        if (this.handles.get(id) === handle) this.opened.fire(handle);
        return info;
      },
      error => {
        this.forget(handle, { reason: 'process' });
        throw error;
      }
    );
    return { handle, opened };
  }

  list(): readonly TerminalHandle[] {
    return [...this.handles.values()];
  }

  find(id: string): TerminalHandle | undefined {
    return this.handles.get(id);
  }

  envOf(id: string): TerminalEnv | undefined {
    return this.handles.get(id)?.env;
  }

  /** The slot and account folder of each open terminal, for `QuotaSlots` next to the pty host. */
  live(): LiveTerminal[] {
    return this.list().map(handle => slotOf({ env: handle.env }));
  }

  closeWhere(match: (env: TerminalEnv) => boolean): number {
    let count = 0;
    for (const handle of this.handles.values()) {
      if (!match(handle.env ?? {})) continue;
      count++;
      void this.client.request('close', { terminal: handle.id, reason: 'host' }).catch(() => undefined);
    }
    return count;
  }

  show(id: string, preserveFocus = false): void {
    if (!this.handles.has(id)) return;
    void this.client.request('show', { terminal: id }).catch(() => undefined);
    this.onShow?.(id, preserveFocus);
  }

  sendText(id: string, text: string): void {
    void this.client.request('write', { terminal: id, data: text }).catch(() => undefined);
  }

  private listen(client: PtyHostClient): void {
    client.on('event', (event: PtyControlEvent) => {
      if (client !== this.client) return;
      if (event.event === 'closed') {
        const handle = this.handles.get(event.terminal);
        if (handle) this.forget(handle, event.exit);
      }
    });
    client.on('close', () => {
      if (client !== this.client) return;
      // The pty host is gone (stopped, crashed): every terminal ended with reason `shutdown`. A daemon that only lost the connection reconnects and syncs.
      const ended = () => {
        if (client !== this.client) return;
        for (const handle of [...this.handles.values()]) this.forget(handle, { reason: 'shutdown' });
      };
      if (!client.pid) return;
      if (!processAlive(client.pid)) return ended();
      // The process may still be ending when its socket closes.
      setTimeout(() => { if (!processAlive(client.pid)) ended(); }, 500).unref();
    });
  }

  private forget(handle: TerminalHandle, exit: { code?: number; reason: TerminalExitReason }): void {
    if (!this.handles.delete(handle.id)) return;
    this.closedEvent.fire({ handle, exit });
  }
}
