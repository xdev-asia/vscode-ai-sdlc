// The part of the `ws` package (MIT) the daemon uses. The package ships no types and @types/ws is not a dependency.
declare module 'ws' {
  import { EventEmitter } from 'node:events';
  import type { IncomingMessage, Server } from 'node:http';
  import type { Duplex } from 'node:stream';

  class WebSocket extends EventEmitter {
    static readonly CONNECTING: 0;
    static readonly OPEN: 1;
    static readonly CLOSING: 2;
    static readonly CLOSED: 3;
    constructor(url: string, protocols?: string | string[], options?: { headers?: Record<string, string>; handshakeTimeout?: number; maxPayload?: number; origin?: string });
    readonly protocol: string;
    readonly readyState: number;
    readonly bufferedAmount: number;
    send(data: string | Buffer, cb?: (error?: Error) => void): void;
    close(code?: number, reason?: string): void;
    terminate(): void;
  }

  class WebSocketServer extends EventEmitter {
    constructor(options: {
      noServer?: boolean;
      server?: Server;
      host?: string;
      port?: number;
      path?: string;
      maxPayload?: number;
      handleProtocols?: (protocols: Set<string>, request: IncomingMessage) => string | false;
    });
    readonly clients: Set<WebSocket>;
    handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer, callback: (client: WebSocket, request: IncomingMessage) => void): void;
    close(callback?: (error?: Error) => void): void;
  }

  export { WebSocket, WebSocketServer };
  export default WebSocket;
}
