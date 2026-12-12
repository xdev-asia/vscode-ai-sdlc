import { createHmac, timingSafeEqual } from 'node:crypto';
import { WebSocket } from 'ws';
import { isToken, proof, sameProof, token } from './auth';

/**
 * The daemon's side of the control channel to the pty host (spec parts 3.3, 3.5, 3.10). The pty host itself, its
 * terminals, and its streams are workstream B; this file fixes the handshake both sides follow and the requests the
 * daemon sends, and gives a client the daemon uses. No terminal output travels here.
 *
 * Handshake on `ws://127.0.0.1:<Q>/control`, subprotocol `xdev.control.v1`, no Origin header (the pty host refuses a
 * control upgrade that has one, as the daemon does for /local/*):
 *
 * 1. daemon → host `{ type: 'hello', protocol, challenge: c1 }`
 * 2. host → daemon `{ type: 'hello', protocol, challenge: c2, proof: proof(key, 'ptyhost', Q, c1, c2) }`
 *    The daemon closes with 4400 on another protocol version and 4403 on a wrong proof.
 * 3. daemon → host `{ type: 'proof', proof: proof(key, 'ptyhost-client', Q, c2, c1) }`
 * 4. host → daemon `{ type: 'ready' }`; the host closes with 4403 on a wrong proof.
 *
 * `key` is daemon.key. Both sides then derive the ticket key (`ticketKey`) without sending it.
 */

export const controlProtocol = 1;
export const controlSubprotocol = 'xdev.control.v1';

/** Requests of the daemon to the pty host. Shapes of the bodies are settled with workstream B. */
export type ControlRequest =
  | { type: 'open'; options: unknown }
  | { type: 'close'; id: string; reason?: 'user' | 'host' }
  | { type: 'list' }
  | { type: 'resizePolicy'; policy: unknown }
  | { type: 'envOf'; id: string }
  | { type: 'slots'; account: string };

/** What the daemon needs from a connected pty host. */
export interface PtyHostControl {
  readonly port: number;
  /** Keys the terminal stream tickets; the same on both sides, never sent. */
  readonly ticketKey: Buffer;
  request(message: ControlRequest): Promise<unknown>;
  onEvent(listener: (event: { type: string; [key: string]: unknown }) => void): void;
  close(): void;
}

export function ticketKeyOf(key: Buffer, port: number, daemonChallenge: string, hostChallenge: string): Buffer {
  return createHmac('sha256', key).update(['ticket', String(port), daemonChallenge, hostChallenge].join('|')).digest();
}

/** A ticket for one tab to attach to one terminal: `<expiry ms>.<HMAC(terminal | tab | expiry)>`, 30 seconds. */
export function makeTicket(ticketKey: Buffer, terminalId: string, tab: string, now = Date.now(), ttlMs = 30_000): string {
  const expires = now + ttlMs;
  return `${expires}.${createHmac('sha256', ticketKey).update([terminalId, tab, String(expires)].join('|')).digest('base64url')}`;
}

/** What the pty host checks before it accepts a terminal stream. */
export function checkTicket(ticketKey: Buffer, ticket: unknown, terminalId: string, tab: string, now = Date.now()): boolean {
  if (typeof ticket !== 'string') return false;
  const match = /^(\d{1,15})\.([A-Za-z0-9_-]{43})$/.exec(ticket);
  if (!match || Number(match[1]) <= now) return false;
  const expected = createHmac('sha256', ticketKey).update([terminalId, tab, match[1]].join('|')).digest();
  const given = Buffer.from(match[2], 'base64url');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

function parse(data: unknown): { type?: unknown; [key: string]: unknown } {
  try { const value = JSON.parse(String(data)); return value && typeof value === 'object' ? value : {}; } catch { return {}; }
}

/** Connects to the pty host on `port` and runs the handshake; rejects when the host cannot prove itself. */
export function connectControl(port: number, key: Buffer, options: { timeoutMs?: number } = {}): Promise<PtyHostControl> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/control`, controlSubprotocol, { handshakeTimeout: options.timeoutMs ?? 5000 });
    const daemonChallenge = token();
    let hostChallenge = '', ready = false, next = 1;
    const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
    const listeners: Array<(event: { type: string; [key: string]: unknown }) => void> = [];
    const timer = setTimeout(() => fail('The pty host did not finish the handshake in time.'), options.timeoutMs ?? 5000);
    function fail(message: string, code = 4403): void {
      clearTimeout(timer);
      if (!ready) reject(new Error(message));
      socket.close(code, message.slice(0, 120));
    }
    socket.on('open', () => socket.send(JSON.stringify({ type: 'hello', protocol: controlProtocol, challenge: daemonChallenge })));
    socket.on('error', (error: Error) => { if (!ready) { clearTimeout(timer); reject(new Error(`The pty host could not be reached: ${error.message}`)); } });
    socket.on('close', () => { for (const p of pending.values()) p.reject(new Error('The pty host closed the control channel.')); pending.clear(); });
    socket.on('message', (data: unknown) => {
      const message = parse(data);
      if (!hostChallenge) {
        if (message.type !== 'hello') return fail('The pty host did not answer the hello.');
        if (message.protocol !== controlProtocol) return fail(`The pty host speaks control protocol ${String(message.protocol)}, not ${controlProtocol}.`, 4400);
        if (!isToken(message.challenge) || !sameProof(message.proof, proof(key, 'ptyhost', port, daemonChallenge, message.challenge))) {
          return fail(`Something on port ${port} is not this user's pty host: its proof does not match daemon.key.`);
        }
        hostChallenge = message.challenge;
        socket.send(JSON.stringify({ type: 'proof', proof: proof(key, 'ptyhost-client', port, hostChallenge, daemonChallenge) }));
        return;
      }
      if (!ready) {
        if (message.type !== 'ready') return fail('The pty host refused the daemon.');
        ready = true;
        clearTimeout(timer);
        resolve({
          port,
          ticketKey: ticketKeyOf(key, port, daemonChallenge, hostChallenge),
          request(request: ControlRequest) {
            return new Promise((done, refuse) => {
              const id = next++;
              pending.set(id, { resolve: done, reject: refuse });
              socket.send(JSON.stringify({ id, ...request }));
            });
          },
          onEvent(listener) { listeners.push(listener); },
          close() { socket.close(1000); },
        });
        return;
      }
      if (typeof message.id === 'number' && pending.has(message.id)) {
        const p = pending.get(message.id)!;
        pending.delete(message.id);
        if (message.ok === false) p.reject(new Error(String(message.error ?? 'The pty host refused the request.')));
        else p.resolve(message.result);
      } else if (typeof message.type === 'string') {
        for (const listener of listeners) listener(message as { type: string });
      }
    });
  });
}
