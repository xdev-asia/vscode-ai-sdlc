import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import { redact, type Sessions } from './auth';

/**
 * The shell's one WebSocket, `/ws` (spec part 3.3). The browser cannot add headers to a WebSocket, so the secret
 * comes as the subprotocol `xdev.auth.<secret>` beside `xdev.v1`; the daemon answers with `xdev.v1` only, so the
 * secret is never echoed. Channels: `events`, `ui` (shell-ui.ts: the dialogs), `view:<name>` (project-core.ts: the frames of a project).
 */

export const subprotocol = 'xdev.v1';
const authPrefix = 'xdev.auth.';

export interface SocketContext {
  port: number;
  version: string;
  sessions: Sessions;
  log(line: string): void;
}

/** One connected page. */
export interface ShellClient {
  send(channel: string, message: Record<string, unknown>): void;
}

export type ChannelHandler = (message: Record<string, unknown>, client: ShellClient) => void;

export interface SocketServer {
  /** What answers the messages of a channel. One handler for a channel; `events` is answered here. */
  on(channel: string, handler: ChannelHandler): void;
  onConnect(listener: (client: ShellClient) => void): void;
  onDisconnect(listener: (client: ShellClient) => void): void;
  upgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void;
  /** Sends a message on a channel to every connected shell. */
  broadcast(channel: string, message: Record<string, unknown>): void;
  closeSession(id: string): void;
  closeAll(code?: number, reason?: string): void;
  /** Closes every shell socket for a daemon stop, cutting off any that do not answer within a second. */
  shutdown(): Promise<void>;
  readonly count: number;
}

const reasons: Record<number, string> = { 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 421: 'Misdirected Request' };

/** Refuses an upgrade with a bare status; nothing of the request, and so no secret, goes back. */
function refuse(socket: Duplex, status: number): void {
  socket.end(`HTTP/1.1 ${status} ${reasons[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

function offered(request: IncomingMessage): string[] {
  const header = request.headers['sec-websocket-protocol'];
  return typeof header === 'string' ? header.split(',').map(p => p.trim()).filter(Boolean) : [];
}

export function attachSocketServer(context: SocketContext): SocketServer {
  const bySession = new Map<WebSocket, string>();
  const handlers = new Map<string, ChannelHandler>();
  const connected: ((client: ShellClient) => void)[] = [];
  const disconnected: ((client: ShellClient) => void)[] = [];
  /** A page's message must not end the daemon: what a handler throws is logged. */
  const guarded = (run: () => void) => {
    try { run(); } catch (error) { context.log(`ws: ${redact(error instanceof Error ? error.message : String(error))}`); }
  };
  const server = new WebSocketServer({
    noServer: true,
    maxPayload: 2 * 1024 * 1024,
    handleProtocols: protocols => (protocols.has(subprotocol) ? subprotocol : false),
  });

  function upgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    socket.on('error', () => socket.destroy());
    if (request.headers.host !== `127.0.0.1:${context.port}`) { context.log('ws: refused an upgrade for another host'); return refuse(socket, 421); }
    let pathname = '';
    try { pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname; } catch { /* refused below */ }
    if (pathname !== '/ws') return refuse(socket, 404);
    if (request.headers.origin !== `http://127.0.0.1:${context.port}`) { context.log('ws: refused an upgrade from another origin'); return refuse(socket, 403); }
    const protocols = offered(request);
    const secrets = protocols.filter(p => p.startsWith(authPrefix));
    const session = secrets.length === 1 && protocols.includes(subprotocol) ? context.sessions.check(secrets[0].slice(authPrefix.length)) : undefined;
    if (!session) { context.log('ws: refused an upgrade without a valid session'); return refuse(socket, 401); }
    server.handleUpgrade(request, socket, head, client => {
      bySession.set(client, session.id);
      const shell: ShellClient = { send(channel, message) { if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify({ ...message, channel })); } };
      client.on('error', (error: Error) => context.log(`ws: ${redact(error.message)}`));
      client.on('close', () => {
        bySession.delete(client);
        for (const listener of disconnected) guarded(() => listener(shell));
      });
      client.on('message', (data: unknown) => {
        let message: Record<string, unknown>;
        try { message = JSON.parse(String(data)); } catch { return; }
        if (!message || typeof message !== 'object' || Array.isArray(message)) return;
        if (message.channel === 'events' && message.type === 'ping') client.send(JSON.stringify({ channel: 'events', type: 'pong' }));
        const handler = typeof message.channel === 'string' ? handlers.get(message.channel) : undefined;
        if (handler) guarded(() => handler(message, shell));
      });
      client.send(JSON.stringify({ channel: 'events', type: 'hello', version: context.version }));
      for (const listener of connected) guarded(() => listener(shell));
    });
  }

  return {
    upgrade,
    on(channel, handler) { handlers.set(channel, handler); },
    onConnect(listener) { connected.push(listener); },
    onDisconnect(listener) { disconnected.push(listener); },
    broadcast(channel, message) {
      const text = JSON.stringify({ channel, ...message });
      for (const client of bySession.keys()) if (client.readyState === WebSocket.OPEN) client.send(text);
    },
    closeSession(id) {
      for (const [client, session] of bySession) if (session === id) client.close(4401, 'Signed out.');
    },
    closeAll(code = 4401, reason = 'Signed out.') {
      for (const client of bySession.keys()) client.close(code, reason);
    },
    shutdown() {
      return new Promise<void>(resolve => {
        const done = () => { for (const client of bySession.keys()) client.terminate(); server.close(() => resolve()); };
        if (!bySession.size) return done();
        for (const client of bySession.keys()) client.close(1001, 'The daemon is stopping.');
        // A client that does not answer the close frame within a second is cut off, so stopping never waits on a tab.
        // The timers stay referenced: the process must live until the daemon has removed its files.
        const started = Date.now();
        const check = setInterval(() => {
          if (bySession.size && Date.now() - started < 1000) return;
          clearInterval(check);
          done();
        }, 20);
      });
    },
    get count() { return bySession.size; },
  };
}
