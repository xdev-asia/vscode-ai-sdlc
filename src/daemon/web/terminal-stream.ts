/**
 * The page's side of a terminal stream (spec parts 3.3 and 3.5): the address and subprotocols of the WebSocket to the pty host
 * (port Q), the text messages it sends, and the size rules. The names match `pty-protocol.ts`, which the page cannot import
 * (it uses Buffer and node:crypto).
 */

export const streamSubprotocol = 'xdev.v1';
export const ticketSubprotocolPrefix = 'xdev.ticket.';

export interface TerminalSize {
  cols: number;
  rows: number;
}

/** `ws://127.0.0.1:Q/term/<id>`; the host must be the canonical `127.0.0.1` (the pty host checks `Host`). */
export function streamAddress(hostname: string, port: number, terminal: string): string {
  return `ws://${hostname}:${port}/term/${encodeURIComponent(terminal)}`;
}

/** A browser cannot add headers to a WebSocket, so the ticket travels as a subprotocol beside `xdev.v1` (part 3.10). */
export function streamProtocols(ticket: string): string[] {
  return [streamSubprotocol, `${ticketSubprotocolPrefix}${ticket}`];
}

export type StreamMessage =
  | { type: 'screen'; cols: number; rows: number; data: string }
  | { type: 'size'; cols: number; rows: number }
  | { type: 'exit'; code?: number }
  | { type: 'error'; message: string };

const whole = (value: unknown, min: number, max: number): value is number => typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;

/** A text frame of the pty host, or undefined when it is not one the page knows (it is then ignored). */
export function parseStreamMessage(text: string): StreamMessage | undefined {
  let message: Record<string, unknown>;
  try {
    const value = JSON.parse(text);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    message = value as Record<string, unknown>;
  } catch { return undefined; }
  switch (message.type) {
    case 'screen':
      return whole(message.cols, 2, 1_000) && whole(message.rows, 1, 500) && typeof message.data === 'string'
        ? { type: 'screen', cols: message.cols, rows: message.rows, data: message.data } : undefined;
    case 'size':
      return whole(message.cols, 2, 1_000) && whole(message.rows, 1, 500) ? { type: 'size', cols: message.cols, rows: message.rows } : undefined;
    case 'exit':
      return { type: 'exit', ...(typeof message.code === 'number' ? { code: message.code } : {}) };
    case 'error':
      return { type: 'error', message: typeof message.message === 'string' ? message.message : 'The terminal reported an error.' };
    default:
      return undefined;
  }
}

/** What the page sends to propose its size; the pty host applies it only if no other tab owns the terminal. */
export function sizeMessage(size: TerminalSize): string {
  return JSON.stringify({ type: 'size', cols: size.cols, rows: size.rows });
}

/**
 * The address a link in terminal output may open: only http: and https: (any case), as the browser parses it. Anything else
 * (javascript:, data:, file:, a relative text) gives undefined. Returns the parsed, normalized address.
 */
export function linkTarget(uri: string): string | undefined {
  try {
    const url = new URL(uri);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : undefined;
  } catch { return undefined; }
}

export function sameSize(a: TerminalSize | undefined, b: TerminalSize | undefined): boolean {
  return !!a && !!b && a.cols === b.cols && a.rows === b.rows;
}

/** A proposal from the fit add-on, or undefined when the view has no usable size yet (hidden, zero width). */
export function usableSize(size: { cols?: number; rows?: number } | undefined): TerminalSize | undefined {
  return size && whole(size.cols, 2, 1_000) && whole(size.rows, 1, 500) ? { cols: size.cols, rows: size.rows } : undefined;
}

/**
 * The size the view must take after it proposed one. The pty host sends nothing back to the tab that proposed, whether it took
 * the size or another tab owns the terminal, so the page reads the terminal's size from the terminals list: the view follows
 * what is listed. Undefined when it already matches.
 */
export function sizeToApply(listed: TerminalSize | undefined, current: TerminalSize): TerminalSize | undefined {
  const next = usableSize(listed);
  return next && !sameSize(next, current) ? next : undefined;
}
