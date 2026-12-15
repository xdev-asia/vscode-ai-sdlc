// Stands in for the daemon in the pty host tests (test/daemon-pty-*.test.cjs): starts a pty host in this process or as a
// detached process, connects over the control channel, opens terminals running e2e/fake-pty-cli.cjs, and attaches tabs over
// WebSocket as the shell page would (ticket in the subprotocol, the shell's Origin). Run as a program, it is a short-lived
// daemon: `node e2e/pty-harness.cjs daemon <data folder> <count>` starts (or finds) the detached pty host of the folder,
// opens <count> echo terminals, prints {pid, port, terminals} as JSON, and ends while the terminals keep running.
const { randomBytes } = require('node:crypto');
const { EventEmitter } = require('node:events');
const http = require('node:http');
const { join } = require('node:path');
const { WebSocket } = require('ws');

const dist = join(__dirname, '..', 'dist', 'daemon');
const { PtyHost } = require(join(dist, 'pty-host.js'));
const client = require(join(dist, 'pty-client.js'));
const protocol = require(join(dist, 'pty-protocol.js'));

const cli = join(__dirname, 'fake-pty-cli.cjs');
/** Any port: the harness never listens on it; it is the shell's origin the pty host accepts. */
const daemonPort = 47_123;

async function startHost(options = {}) {
  const key = options.key ?? randomBytes(32);
  const host = new PtyHost({ key, memoryCheckMs: 0, residentCheckMs: 0, ...options });
  const port = await host.listen(0);
  const daemon = await client.PtyHostClient.connect({ port, key, daemonPort });
  return {
    host, port, key, daemon,
    open: (mode, args = [], extra = {}) => daemon.request('open', { options: cliOptions(mode, args, extra) }),
    tab: (terminal, extra = {}) => Tab.open({ port, terminal, ticket: daemon.ticket({ terminal, tab: extra.tab ?? 'tab-1', session: extra.session ?? 'session-1' }), ...extra }),
    async close() {
      await daemon.close().catch(() => undefined);
      await host.stop();
    }
  };
}

function cliOptions(mode, args = [], extra = {}) {
  return { name: `fake ${mode}`, shellPath: process.execPath, shellArgs: [cli, mode, ...args], cols: 80, rows: 24, ...extra };
}

/** A tab of the shell page: a headless xterm.js fed by the stream. */
class Tab extends EventEmitter {
  static open({ port, terminal, ticket, origin = `http://127.0.0.1:${daemonPort}`, cols = 80, rows = 24, size = true, protocols }) {
    const { Terminal } = require('@xterm/headless');
    const ws = new WebSocket(`ws://127.0.0.1:${port}/term/${encodeURIComponent(terminal)}`, protocols ?? [protocol.streamSubprotocol, `${protocol.ticketSubprotocolPrefix}${ticket}`], { origin, perMessageDeflate: false });
    const tab = new Tab(ws, new Terminal({ cols, rows, scrollback: 100_000, allowProposedApi: true }));
    return new Promise((resolve, reject) => {
      ws.once('unexpected-response', (_request, response) => reject(Object.assign(new Error(`refused with ${response.statusCode}`), { status: response.statusCode })));
      ws.once('error', reject);
      ws.once('open', () => {
        if (size) tab.size(cols, rows);
        resolve(tab);
      });
    });
  }

  constructor(ws, term) {
    super();
    this.ws = ws;
    this.term = term;
    this.frames = [];
    this.messages = [];
    this.closed = undefined;
    /** Bytes received after the last screen. */
    this.afterScreen = [];
    ws.on('message', (data, binary) => {
      if (binary) {
        const bytes = Buffer.from(data);
        this.frames.push(bytes);
        this.afterScreen.push(bytes);
        term.write(bytes);
      } else {
        const message = JSON.parse(String(data));
        this.messages.push(message);
        if (message.type === 'screen') {
          this.afterScreen = [];
          term.reset();
          term.resize(message.cols, message.rows);
          term.write(message.data);
        }
        this.emit('message', message);
      }
      this.emit('data');
    });
    ws.on('close', (code, reason) => {
      this.closed = { code, reason: String(reason) };
      this.emit('closed', this.closed);
    });
  }

  input(data) {
    this.ws.send(Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8'), { binary: true });
  }

  size(cols, rows) {
    this.ws.send(JSON.stringify({ type: 'size', cols, rows }));
  }

  /** Stops reading from the socket, as a slow tab. */
  pause() {
    this.ws.pause();
  }

  resume() {
    this.ws.resume();
  }

  parsed() {
    return new Promise(resolve => this.term.write('', resolve));
  }

  /** The text of the buffer; wrapped rows are joined to their line. */
  async text() {
    await this.parsed();
    return bufferText(this.term.buffer.normal);
  }

  async waitFor(pattern, timeout = 15_000) {
    const deadline = Date.now() + timeout;
    for (;;) {
      const text = await this.text();
      if (typeof pattern === 'string' ? text.includes(pattern) : pattern.test(text)) return text;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${pattern}; the tab shows:\n${text.slice(-2_000)}`);
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  }

  close() {
    if (this.closed) return Promise.resolve();
    return new Promise(resolve => {
      this.ws.once('close', () => resolve());
      this.ws.close();
    });
  }
}

function bufferText(buffer) {
  const lines = [];
  for (let y = 0; y < buffer.length; y++) {
    const line = buffer.getLine(y);
    const text = line.translateToString(true);
    if (line.isWrapped && lines.length) lines[lines.length - 1] += text;
    else lines.push(text);
  }
  return lines.join('\n');
}

/** The status of a raw WebSocket upgrade with these headers: 101, or the status the server refused with. */
function upgradeStatus({ port, path, host = `127.0.0.1:${port}`, origin, protocols }) {
  return new Promise((resolve, reject) => {
    const headers = { Host: host, Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': randomBytes(16).toString('base64') };
    if (origin !== undefined) headers.Origin = origin;
    if (protocols) headers['Sec-WebSocket-Protocol'] = protocols.join(', ');
    const request = http.request({ host: '127.0.0.1', port, path, headers });
    request.once('upgrade', (response, socket) => {
      socket.destroy();
      resolve(response.statusCode);
    });
    request.once('response', response => {
      response.resume();
      resolve(response.statusCode);
    });
    request.once('error', reject);
    request.end();
  });
}

async function waitUntil(check, timeout = 15_000, what = 'condition') {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

/**
 * The pty library the daemon's loader picks (dist/daemon/node-pty.js: @lydell/node-pty, then node-pty), for the tests' skip guards:
 * `{ name, pty }`, or `{ skip }` with the loader's message when none loads.
 */
function ptyLibrary() {
  const { findNodePty } = require(join(dist, 'node-pty.js'));
  try {
    return findNodePty();
  } catch (error) {
    return { skip: `no pty library loads here: ${error.message}` };
  }
}

module.exports = { startHost, cliOptions, Tab, bufferText, upgradeStatus, waitUntil, ptyLibrary, daemonPort, cli, dist, protocol, client };

if (require.main === module && process.argv[2] === 'daemon') {
  (async () => {
    const { readFileSync } = require('node:fs');
    const data = process.argv[3];
    const count = Number(process.argv[4] ?? 1);
    const key = readFileSync(join(data, protocol.daemonKeyFile));
    const daemon = await client.ensurePtyHost({ dataFolder: data, key, daemonPort, script: join(dist, 'pty-host-main.js') });
    const terminals = [];
    for (let i = 0; i < count; i++) {
      terminals.push((await daemon.request('open', { options: cliOptions('echo', [`terminal-${i}`], { env: { CLAUDE_CONFIG_DIR: join(data, `account-${i}`) } }) })).id);
    }
    process.stdout.write(`${JSON.stringify({ pid: daemon.pid, port: daemon.port, terminals })}\n`);
    await daemon.close();
    process.exit(0);
  })().catch(error => {
    process.stderr.write(`${error.stack}\n`);
    process.exit(1);
  });
}
