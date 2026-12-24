// A daemon with a signed-in page for the tests of what the page and the daemon say to each other on /ws.
const { mkdtempSync, mkdirSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { WebSocket } = require('ws');
const { startDaemon } = require('../dist/daemon/main.js');
const { proof, token } = require('../dist/daemon/auth.js');

async function post(port, path, body, headers = {}) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return { status: response.status, json: await response.json().catch(() => undefined) };
}

async function signIn(port, key) {
  const client = token();
  const hello = await post(port, '/local/hello', { challenge: client });
  const code = await post(port, '/local/code', { challenge: hello.json.challenge, proof: proof(key, 'client', port, hello.json.challenge, client) });
  return (await post(port, '/api/session', { code: code.json.code }, { Origin: `http://127.0.0.1:${port}` })).json;
}

/** Waits until `find` gives something, for at most `ms`. */
async function until(find, what, ms = 5_000) {
  for (const end = Date.now() + ms; ;) {
    const found = await find();
    if (found) return found;
    if (Date.now() > end) throw new Error(`${what} did not come`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

/** Signs a page in to the daemon on `port`: `api()`, `page()` for a page that is open, and folders under `root` as projects. */
async function attach(port, key, root) {
  const session = await signIn(port, key);
  const pages = [];
  const headers = { Origin: `http://127.0.0.1:${port}`, Authorization: `Bearer ${session.secret}` };
  const api = async (path, body) => {
    const answer = await post(port, path, body, headers);
    if (answer.status !== 200) throw new Error(`${path}: ${answer.status} ${answer.json?.error}`);
    return answer.json;
  };
  const page = async () => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, ['xdev.v1', `xdev.auth.${session.secret}`], { origin: `http://127.0.0.1:${port}` });
    const got = [];
    socket.on('message', text => got.push(JSON.parse(String(text))));
    await new Promise((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
    const it = {
      got,
      send: message => socket.send(JSON.stringify(message)),
      /** The first message that fits, also one that came before. */
      next: (fits, what = 'the message') => until(() => got.find(fits), what),
      async close() { if (socket.readyState === WebSocket.CLOSED) return; socket.close(); await new Promise(resolve => socket.once('close', resolve)); }
    };
    pages.push(it);
    await it.next(message => message.channel === 'ui' && message.type === 'pending', 'what waits');
    return it;
  };
  const folder = name => { const path = join(root, name); mkdirSync(path, { recursive: true }); return path; };
  /** A folder that is added as a project, trusted unless told otherwise. */
  const project = async (name, trusted = true) => {
    const path = folder(name);
    await api('/api/projects/add', { path });
    if (trusted) await api('/api/projects/trust', { path, trusted: true });
    return path;
  };
  return { api, page, folder, project, closePages: () => { for (const page of pages) page.close(); } };
}

/** A daemon on a data folder of its own, with what `attach` gives. */
async function open(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'xdev-daemon-page-'));
  const data = join(root, 'data');
  mkdirSync(data);
  const lines = [];
  const daemon = await startDaemon({ data, port: 0, log: line => lines.push(line), ptyHost: false, ...options });
  const { closePages, ...client } = await attach(daemon.port, readFileSync(join(data, 'daemon.key')), root);
  t.after(async () => {
    closePages();
    await daemon.stop();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return { root, data, daemon, ...client, lines };
}

module.exports = { attach, open, until };
