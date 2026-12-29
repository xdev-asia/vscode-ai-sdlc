import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { AccountsError, type DaemonAccounts } from './accounts';
import { Challenges, FailureLimit, isToken, OneTimeCodes, proof, redact, sameProof, type Sessions } from './auth';
import { ProjectsError, type DaemonProjects } from './projects';
import { SettingsError, type DaemonSettings } from './settings';
import { TerminalsError, type DaemonTerminals } from './terminals';
import { viewThemePath } from './view-bridge';
import { viewNames, viewPage } from './views';
import { shellHtml, webAssets } from './web-shell';
import { attachSocketServer, type SocketServer } from './ws';

/** Spec parts 3.3 and 3.10: the daemon's HTTP server for the shell, and the local endpoints of `xdev-ai`. */

export const bodyLimit = 2 * 1024 * 1024;

/**
 * Who may call a route:
 * - `static`: anyone on the canonical origin; static files, no data.
 * - `bootstrap`: the shell before it holds a secret; the request must carry the shell's Origin.
 * - `local`: the `xdev-ai` command; refused when the request has any Origin header, guarded by the mutual HMAC.
 * - `session`: needs the session secret. Every path not listed with another access is this.
 */
export type Access = 'static' | 'bootstrap' | 'local' | 'session';

export interface DaemonContext {
  port: number;
  key: Buffer;
  version: string;
  sessions: Sessions;
  mediaFolder: string;
  /** The built page (`app.js`, `app.css`); `dist/daemon/web` beside this file by default. */
  webFolder?: string;
  log(line: string): void;
  /** Port of the pty host when one runs, for the shell's connect-src; `terminals.port` when the daemon holds terminals. */
  ptyPort?: number;
  /** The terminals of the pty host (terminals.ts); without it the terminals API answers 503. */
  terminals?: DaemonTerminals;
  /** The accounts API (accounts.ts); without it the accounts routes answer 503. */
  accounts?: DaemonAccounts;
  /** The projects and their trust (projects.ts); without it the projects and settings routes answer 503. */
  projects?: DaemonProjects;
  /** The daemon's settings (settings.ts); without it the settings routes answer 503. */
  settings?: DaemonSettings;
  /** Called by `/local/stop`. */
  stop(): void;
  now?: () => number;
  /** How often sessions past their idle time or age are ended, with their sockets and streams (default a minute). */
  sessionSweepMs?: number;
}

interface Route {
  method: 'GET' | 'POST';
  /** A fixed path, or a pattern for a family of paths. */
  path: string | RegExp;
  access: Access;
  handle(request: IncomingMessage, response: ServerResponse, match: RegExpExecArray | null): Promise<void> | void;
}

export class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function send(response: ServerResponse, status: number, body: string | Buffer, type: string, headers: Record<string, string> = {}): void {
  response.writeHead(status, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(body), ...headers });
  response.end(body);
}

function json(response: ServerResponse, status: number, value: unknown): void {
  send(response, status, JSON.stringify(value), 'application/json; charset=utf-8');
}

function readJson(request: IncomingMessage, limit = bodyLimit): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0, over = Number(request.headers['content-length'] ?? 0) > limit;
    // An oversized body is read and dropped, so the 413 reaches the client before the connection closes.
    if (over) { request.resume(); return reject(new HttpError(413, 'The request body is too large.')); }
    request.on('data', (chunk: Buffer) => {
      if (over) return;
      size += chunk.length;
      if (size > limit) { over = true; chunks.length = 0; reject(new HttpError(413, 'The request body is too large.')); return; }
      chunks.push(chunk);
    });
    request.on('end', () => {
      if (over) return;
      if (!size) return resolve({});
      try {
        const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(value && typeof value === 'object' && !Array.isArray(value) ? value : {});
      } catch { reject(new HttpError(400, 'The request body is not JSON.')); }
    });
    request.on('error', reject);
  });
}

/**
 * The CSP of the shell page: like the operations web's, no inline script, frames from the daemon only. `connect-src` names the
 * daemon's `/ws` and, once a pty host runs, its port for the terminal streams (`ws://127.0.0.1:Q/term/<id>`). `style-src` also
 * allows inline styles: xterm.js writes `<style>` elements of its own (the scrollbar, the cell size, the theme colours), which
 * `style-src 'self'` blocks. Only styles are widened; `script-src` stays `'self'`, so injected markup still runs no script.
 */
export function shellCsp(port: number, ptyPort?: number): string {
  const connect = [`'self'`, `ws://127.0.0.1:${port}`, ...(ptyPort ? [`ws://127.0.0.1:${ptyPort}`] : [])].join(' ');
  return `default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src ${connect}; frame-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
}

/**
 * The CSP of a view frame, as part 3.4 gives it: sandboxed, opaque origin, scripts by nonce and from /media/. Without `allow-forms`
 * a browser fires no submit event, and the buttons of the views' forms do nothing; `form-action 'none'` keeps a form from sending anything.
 */
export function viewCsp(port: number, nonce: string): string {
  return `sandbox allow-scripts allow-forms; default-src 'none'; form-action 'none'; script-src 'nonce-${nonce}' http://127.0.0.1:${port}/media/; style-src http://127.0.0.1:${port}/media/`;
}

const mediaTypes: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml',
};

/** The bearer secret of a request, if any. */
function bearer(request: IncomingMessage): string | undefined {
  const header = request.headers.authorization;
  const match = typeof header === 'string' ? /^Bearer ([A-Za-z0-9_-]{1,100})$/.exec(header) : null;
  return match?.[1];
}

export interface DaemonServer {
  server: Server;
  sockets: SocketServer;
  routes: ReadonlyArray<{ method: string; path: string | RegExp; access: Access }>;
  listen(port: number): Promise<number>;
  close(): Promise<void>;
}

export function createDaemonServer(context: DaemonContext): DaemonServer {
  const now = context.now ?? Date.now;
  const challenges = new Challenges({ now });
  const codes = new OneTimeCodes({ now });
  const trades = new FailureLimit({ now });
  const origin = () => `http://127.0.0.1:${context.port}`;
  const sockets = attachSocketServer(context);
  const ptyPort = () => context.terminals?.port ?? context.ptyPort;

  // A session that passes 12 idle hours or 7 days ends as a sign-out does: its /ws sockets close and its streams on port Q end.
  const sweep = setInterval(() => {
    for (const id of context.sessions.expire()) {
      context.log('session: a session expired');
      sockets.closeSession(id);
      void context.terminals?.closeSession(id);
    }
  }, context.sessionSweepMs ?? 60_000);
  sweep.unref();

  /** Runs a terminals action, turning its refusals into HTTP errors. */
  async function terminals<T>(action: (terminals: DaemonTerminals) => Promise<T>): Promise<T> {
    if (!context.terminals) throw new HttpError(503, 'This daemon runs without terminals.');
    try {
      return await action(context.terminals);
    } catch (error) {
      throw error instanceof TerminalsError ? new HttpError(error.status, error.message) : error;
    }
  }

  /** Runs an accounts action, turning its refusals (and those of the terminals it uses) into HTTP errors. */
  async function accounts<T>(action: (accounts: DaemonAccounts) => Promise<T>): Promise<T> {
    if (!context.accounts) throw new HttpError(503, 'This daemon runs without accounts.');
    try {
      return await action(context.accounts);
    } catch (error) {
      if (error instanceof AccountsError || error instanceof TerminalsError || error instanceof ProjectsError) throw new HttpError(error.status, error.message);
      throw error;
    }
  }

  /** Runs a projects action, turning its refusals into HTTP errors. */
  async function projects<T>(action: (projects: DaemonProjects) => Promise<T>): Promise<T> {
    if (!context.projects) throw new HttpError(503, 'This daemon runs without projects.');
    try {
      return await action(context.projects);
    } catch (error) {
      if (error instanceof ProjectsError) throw new HttpError(error.status, error.message);
      throw error;
    }
  }

  /** Runs a settings action; `project` is the request's project, which must be one the user added (404 for any other path). */
  async function settings<T>(project: unknown, action: (settings: DaemonSettings, project: string | undefined) => Promise<T> | T): Promise<T> {
    if (!context.settings || !context.projects) throw new HttpError(503, 'This daemon runs without settings.');
    try {
      const path = project === undefined || project === null ? undefined : context.projects.known(project);
      return await action(context.settings, path);
    } catch (error) {
      if (error instanceof ProjectsError || error instanceof SettingsError) throw new HttpError(error.status, error.message);
      throw error;
    }
  }

  async function localProof(request: IncomingMessage): Promise<void> {
    const body = await readJson(request, 4096);
    const client = challenges.take(body.challenge);
    if (!client || !sameProof(body.proof, proof(context.key, 'client', context.port, body.challenge as string, client))) {
      throw new HttpError(403, 'The proof does not match.');
    }
  }

  const routes: Route[] = [
    { method: 'GET', path: '/', access: 'static', handle: (_q, r) => send(r, 200, shellHtml, 'text/html; charset=utf-8', { 'Content-Security-Policy': shellCsp(context.port, ptyPort()) }) },
    {
      // The built page: the bundle and its stylesheet, from a fixed list; nothing else of the folder is served.
      method: 'GET', path: /^\/web\/(app\.js|app\.css)$/, access: 'static',
      async handle(_q, r, match) {
        const name = match![1];
        if (!(webAssets as readonly string[]).includes(name)) throw new HttpError(404, 'Not found.');
        let body: Buffer;
        try { body = await readFile(join(context.webFolder ?? join(__dirname, 'web'), name)); } catch { throw new HttpError(404, 'Not found.'); }
        send(r, 200, body, name.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8');
      },
    },
    {
      // Built with the page, and served under /media/: the CSP of a view frame takes styles from there only.
      method: 'GET', path: viewThemePath, access: 'static',
      async handle(_q, r) {
        let body: Buffer;
        try { body = await readFile(join(context.webFolder ?? join(__dirname, 'web'), 'view-theme.css')); } catch { throw new HttpError(404, 'Not found.'); }
        send(r, 200, body, mediaTypes['.css']);
      },
    },
    {
      method: 'GET', path: /^\/media\/([A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*(\.js|\.css|\.png|\.svg))$/, access: 'static',
      async handle(_q, r, match) {
        const name = match![1], ext = match![3];
        let body: Buffer;
        try { body = await readFile(join(context.mediaFolder, name)); } catch { throw new HttpError(404, 'Not found.'); }
        send(r, 200, body, mediaTypes[ext]);
      },
    },
    {
      method: 'GET', path: /^\/view\/([a-z]+)$/, access: 'static',
      handle(_q, r, match) {
        if (!viewNames.includes(match![1])) throw new HttpError(404, 'Not found.');
        const nonce = randomBytes(16).toString('base64');
        send(r, 200, viewPage(match![1], context.port, nonce), 'text/html; charset=utf-8', { 'Content-Security-Policy': viewCsp(context.port, nonce) });
      },
    },
    {
      method: 'POST', path: '/api/session', access: 'bootstrap',
      async handle(q, r) {
        if (trades.blocked()) throw new HttpError(429, 'Too many failed codes. Wait a minute and run xdev-ai open again.');
        const body = await readJson(q, 4096);
        if (!codes.take(body.code)) {
          trades.fail();
          throw new HttpError(401, 'The code is not valid. Run xdev-ai open again.');
        }
        const { id, secret } = context.sessions.create();
        context.log('session: a code was traded for a session');
        json(r, 200, { id, secret });
      },
    },
    {
      method: 'POST', path: '/api/session/verify', access: 'bootstrap',
      async handle(q, r) {
        const body = await readJson(q, 4096);
        const answer = context.sessions.prove(body.id, body.challenge, context.port);
        if (!answer) throw new HttpError(401, 'Unknown session.');
        json(r, 200, { proof: answer });
      },
    },
    {
      method: 'POST', path: '/local/hello', access: 'local',
      async handle(q, r) {
        const body = await readJson(q, 4096);
        if (!isToken(body.challenge)) throw new HttpError(400, 'The challenge must be 32 bytes in base64url.');
        const challenge = challenges.issue(body.challenge);
        json(r, 200, { challenge, proof: proof(context.key, 'daemon', context.port, body.challenge, challenge) });
      },
    },
    {
      method: 'POST', path: '/local/code', access: 'local',
      async handle(q, r) { await localProof(q); json(r, 200, { code: codes.issue() }); },
    },
    {
      method: 'POST', path: '/local/status', access: 'local',
      async handle(q, r) {
        await localProof(q);
        json(r, 200, { version: context.version, pid: process.pid, port: context.port, sessions: context.sessions.count, uptimeSeconds: Math.round(process.uptime()),
          // For `xdev-ai status`: where the terminals listen, where they should from the next start on, and why they do not run.
          ptyPort: ptyPort() ?? null, terminalPort: context.settings?.terminalPort() ?? 0, terminalsProblem: context.terminals?.problem ?? null,
          terminalPortProblem: context.settings?.terminalPortProblem() ?? null });
      },
    },
    {
      method: 'POST', path: '/local/stop', access: 'local',
      async handle(q, r) { await localProof(q); json(r, 200, { stopping: true }); setImmediate(() => context.stop()); },
    },
    { method: 'GET', path: '/api/health', access: 'session', handle: (_q, r) => json(r, 200, { ok: true }) },
    { method: 'GET', path: '/api/status', access: 'session', handle: (_q, r) => json(r, 200, { version: context.version, port: context.port, ptyPort: ptyPort() ?? null }) },
    {
      method: 'POST', path: '/api/session/end', access: 'session',
      handle(q, r) {
        const s = context.sessions.check(bearer(q));
        if (s) { context.sessions.end(s.id); sockets.closeSession(s.id); void context.terminals?.closeSession(s.id); }
        json(r, 200, { ended: true });
      },
    },
    {
      method: 'POST', path: '/api/session/end-all', access: 'session',
      handle(_q, r) {
        const ids = context.sessions.ids;
        context.sessions.endAll();
        sockets.closeAll();
        for (const id of ids) void context.terminals?.closeSession(id);
        json(r, 200, { ended: true });
      },
    },
    // Terminals (part 3.5): the daemon opens and closes them in the pty host and gives tickets; their output goes from port Q to the tab.
    { method: 'GET', path: '/api/terminals', access: 'session', handle: async (_q, r) => json(r, 200, await terminals(t => t.list())) },
    {
      method: 'POST', path: '/api/terminals/open', access: 'session',
      async handle(q, r) { const body = await readJson(q); json(r, 200, await terminals(t => t.open(body))); },
    },
    {
      method: 'POST', path: '/api/terminals/ticket', access: 'session',
      async handle(q, r) {
        const body = await readJson(q, 4096);
        const session = context.sessions.check(bearer(q));
        if (!session) throw new HttpError(401, 'Sign in with xdev-ai open.');
        json(r, 200, await terminals(t => t.ticket(body.terminal, body.tab, session.id)));
      },
    },
    {
      method: 'POST', path: '/api/terminals/close', access: 'session',
      async handle(q, r) { const body = await readJson(q, 4096); json(r, 200, await terminals(t => t.close(body.terminal))); },
    },
    {
      method: 'POST', path: '/api/terminals/resize', access: 'session',
      async handle(q, r) { const body = await readJson(q, 4096); await terminals(t => t.resize(body.terminal, body.cols, body.rows)); json(r, 200, {}); },
    },
    // Accounts and quota (parts 3.5 to 3.8): the terminal accounts of the data folder, a Claude account's quota, and the CLI of an account in a terminal.
    { method: 'GET', path: '/api/accounts', access: 'session', handle: async (_q, r) => json(r, 200, await accounts(a => a.list())) },
    {
      method: 'POST', path: '/api/accounts/add', access: 'session',
      async handle(q, r) { const body = await readJson(q, 4096); json(r, 200, await accounts(a => a.add(body))); },
    },
    {
      method: 'POST', path: '/api/accounts/rename', access: 'session',
      async handle(q, r) { const body = await readJson(q, 4096); json(r, 200, await accounts(a => a.rename(body))); },
    },
    {
      method: 'POST', path: '/api/accounts/remove', access: 'session',
      async handle(q, r) { const body = await readJson(q, 4096); json(r, 200, await accounts(a => a.remove(body))); },
    },
    {
      method: 'POST', path: '/api/accounts/open', access: 'session',
      async handle(q, r) { const body = await readJson(q, 4096); json(r, 200, await accounts(a => a.open(body))); },
    },
    // Projects and trust (part 3.8): the folders and .code-workspace files of the page, and trust.json.
    { method: 'GET', path: '/api/projects', access: 'session', handle: async (_q, r) => json(r, 200, await projects(p => p.list())) },
    {
      method: 'POST', path: '/api/projects/add', access: 'session',
      async handle(q, r) { const body = await readJson(q, 4096); json(r, 200, await projects(p => p.add(body))); },
    },
    {
      method: 'POST', path: '/api/projects/remove', access: 'session',
      async handle(q, r) { const body = await readJson(q, 4096); json(r, 200, await projects(p => p.remove(body))); },
    },
    {
      method: 'POST', path: '/api/projects/trust', access: 'session',
      async handle(q, r) { const body = await readJson(q, 4096); json(r, 200, await projects(p => p.trust(body))); },
    },
    // Settings (part 3.7): the xdevAi.* settings of package.json with their values at the user and workspace levels.
    {
      method: 'GET', path: '/api/settings', access: 'session',
      async handle(q, r) {
        const project = new URL(q.url ?? '/', 'http://127.0.0.1').searchParams.get('project') ?? undefined;
        json(r, 200, { settings: await settings(project, (s, path) => s.list(path)) });
      },
    },
    {
      method: 'POST', path: '/api/settings/set', access: 'session',
      // A value may be up to 20,000 characters (checkSettingValue).
      async handle(q, r) { const body = await readJson(q, 64 * 1024); json(r, 200, await settings(body.project, (s, path) => s.apply(body, path))); },
    },
  ];

  function find(method: string, pathname: string): { route: Route; match: RegExpExecArray | null } | { methodMismatch: Route } | undefined {
    let mismatch: Route | undefined;
    for (const route of routes) {
      const match = typeof route.path === 'string' ? (route.path === pathname ? ([pathname] as unknown as RegExpExecArray) : null) : route.path.exec(pathname);
      if (!match) continue;
      if (route.method === method || (method === 'HEAD' && route.method === 'GET')) return { route, match: typeof route.path === 'string' ? null : match };
      mismatch ??= route;
    }
    return mismatch ? { methodMismatch: mismatch } : undefined;
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Frame-Options', 'SAMEORIGIN');
    const method = request.method ?? 'GET';
    let pathname: string;
    try { pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname; } catch { throw new HttpError(400, 'Bad request.'); }

    // Host: only the canonical origin; localhost is sent there with the fragment kept by the browser; any other is 421.
    const host = request.headers.host;
    if (host !== `127.0.0.1:${context.port}`) {
      if (host === `localhost:${context.port}` && (method === 'GET' || method === 'HEAD') && pathname === '/') {
        response.writeHead(307, { Location: `${origin()}/`, 'Content-Length': 0 });
        response.end();
        return;
      }
      throw new HttpError(421, 'This daemon answers only at its own address.');
    }

    const found = find(method, pathname);
    const access: Access = found && 'route' in found ? found.route.access : found && 'methodMismatch' in found ? found.methodMismatch.access : 'session';
    const requestOrigin = request.headers.origin;
    if (access === 'local') {
      if (requestOrigin !== undefined) throw new HttpError(403, 'Local endpoints refuse requests from a page.');
    } else {
      // Origin: null (a sandboxed view frame) and every other origin are refused; a request with a body must carry it.
      if (requestOrigin !== undefined && requestOrigin !== origin()) throw new HttpError(403, 'Requests are accepted only from the xDev AI page.');
      if (method !== 'GET' && method !== 'HEAD' && requestOrigin === undefined) throw new HttpError(403, 'Requests with a body must come from the xDev AI page.');
    }
    if (access === 'session' && !context.sessions.check(bearer(request))) {
      response.setHeader('WWW-Authenticate', 'Bearer');
      throw new HttpError(401, 'Sign in with xdev-ai open.');
    }
    if (!found) throw new HttpError(404, 'Not found.');
    if ('methodMismatch' in found) throw new HttpError(405, 'Method not allowed.');
    await found.route.handle(request, response, found.match);
  }

  const server = createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      const status = error instanceof HttpError ? error.status : 500;
      const message = error instanceof HttpError ? error.message : 'Internal error.';
      if (status >= 500) context.log(`error: ${request.method} ${redact(String(request.url).split('?')[0])}: ${redact(String((error as Error)?.message ?? error))}`);
      if (!response.headersSent) json(response, status, { error: message });
      else response.destroy();
    });
  });
  server.on('upgrade', (request, socket, head) => {
    // An 'upgrade' listener that throws would end the daemon: answer 500 and log instead.
    try {
      sockets.upgrade(request, socket, head);
    } catch (error) {
      context.log(`ws: upgrade failed: ${redact(String((error as Error)?.message ?? error))}`);
      socket.end('HTTP/1.1 500 Internal Server Error\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    }
  });
  server.on('clientError', (_error, socket) => socket.destroy());

  return {
    server,
    sockets,
    routes: routes.map(({ method, path, access }) => ({ method, path, access })),
    listen(port: number) {
      return new Promise((resolve, reject) => {
        const onError = (error: Error) => { server.off('listening', onListening); reject(error); };
        const onListening = () => {
          server.off('error', onError);
          const address = server.address();
          context.port = typeof address === 'object' && address ? address.port : port;
          resolve(context.port);
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen({ host: '127.0.0.1', port, exclusive: true });
      });
    },
    async close() {
      clearInterval(sweep);
      const closed = new Promise<void>(resolve => server.close(() => resolve()));
      server.closeAllConnections();
      await sockets.shutdown();
      await closed;
    },
  };
}
