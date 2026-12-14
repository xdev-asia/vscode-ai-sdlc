const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { request } = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { webcrypto } = require('node:crypto');
const { test, describe, before, after } = require('node:test');
const { JSDOM } = require('jsdom');
const { startDaemon } = require('../dist/daemon/main.js');
const { provenRequest } = require('../dist/daemon/cli.js');
const { shellHtml, shellScript } = require('../dist/daemon/placeholder.js');
const { token } = require('../dist/daemon/auth.js');

// The placeholder shell (spec part 3.10, minors): `#code=` leaves the address before the trade, the secret is kept in
// sessionStorage, and the shell proves the daemon before it sends the secret again on reconnect.

function post(port, path, body) {
  return new Promise((resolve, reject) => {
    const data = String(body ?? '');
    const req = request({ host: '127.0.0.1', port, path, method: 'POST', headers: { Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => { const text = Buffer.concat(chunks).toString('utf8'); resolve({ ok: res.statusCode < 300, status: res.statusCode, json: async () => JSON.parse(text) }); });
    });
    req.on('error', reject);
    req.end(data);
  });
}

/** Loads the shell in jsdom at `url`, with fetch going to the daemon as a browser on the page's origin would. */
function loadShell(url, port, { impostor } = {}) {
  const dom = new JSDOM(shellHtml, { url, runScripts: 'outside-only' });
  const { window } = dom;
  const calls = [], sockets = [];
  Object.defineProperty(window, 'crypto', { value: webcrypto });
  window.TextEncoder = TextEncoder;
  window.fetch = async (path, init) => {
    calls.push({ path, hashAtCall: window.location.hash, body: init.body });
    if (impostor?.active && path === '/api/session/verify') return { ok: true, status: 200, json: async () => ({ proof: token() }) };
    return post(port, path, init.body);
  };
  window.WebSocket = class {
    constructor(address, protocols) { this.address = address; this.protocols = protocols; sockets.push(this); }
  };
  window.eval(shellScript);
  return { window, calls, sockets, status: () => window.document.getElementById('status').textContent };
}

// 30 s: under the load of the whole suite, jsdom and the reconnect timers can take far longer than on an idle machine.
async function until(check, ms = 30_000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

describe('placeholder shell', () => {
  let data, daemon, key;
  before(async () => {
    data = mkdtempSync(join(tmpdir(), 'xdev-shell-'));
    daemon = await startDaemon({ data, port: 0, log: () => {}, ptyHost: false });
    key = require('node:fs').readFileSync(join(data, 'daemon.key'));
  });
  after(async () => { await daemon.stop(); rmSync(data, { recursive: true, force: true }); });

  async function code() {
    return (await provenRequest(daemon.port, key, 'code', 30_000)).code;
  }

  test('drops #code= from the address before the trade, keeps the secret in sessionStorage, and opens /ws with it', async () => {
    const shell = loadShell(`http://127.0.0.1:${daemon.port}/#code=${await code()}`, daemon.port);
    await until(() => shell.sockets.length === 1);
    assert.equal(shell.window.location.href, `http://127.0.0.1:${daemon.port}/`);
    assert.equal(shell.calls[0].path, '/api/session');
    assert.equal(shell.calls[0].hashAtCall, '', 'the code left the address before it was sent');
    const stored = JSON.parse(shell.window.sessionStorage.getItem('xdev.session'));
    assert.ok(stored.secret && stored.id);
    assert.equal(shell.sockets[0].address, `ws://127.0.0.1:${daemon.port}/ws`);
    assert.deepEqual([...shell.sockets[0].protocols], ['xdev.v1', `xdev.auth.${stored.secret}`]);
    assert.ok(shell.calls.some(c => c.path === '/api/session/verify'), 'the daemon was proven before the first connect');
    shell.window.close();
  });

  test('on reconnect, proves the daemon again and sends the secret only when the proof holds', async () => {
    const impostor = { active: false };
    const shell = loadShell(`http://127.0.0.1:${daemon.port}/#code=${await code()}`, daemon.port, { impostor });
    await until(() => shell.sockets.length === 1);

    // The daemon is still there: the reconnect proves it and opens a new socket.
    const verifies = () => shell.calls.filter(c => c.path === '/api/session/verify').length;
    const before = verifies();
    shell.sockets[0].onclose({ code: 1006 });
    await until(() => shell.sockets.length === 2);
    assert.equal(verifies(), before + 1);

    // Something else answers on the port: the shell asks, gets a wrong proof, and sends no secret.
    impostor.active = true;
    shell.sockets[1].onclose({ code: 1006 });
    await until(() => verifies() === before + 2);
    await until(() => /could not prove/.test(shell.status()));
    assert.equal(shell.sockets.length, 2, 'no WebSocket with the secret was opened');
    const secret = JSON.parse(shell.window.sessionStorage.getItem('xdev.session')).secret;
    assert.ok(!shell.calls.slice(-1)[0].body.includes(secret), 'the verify request does not carry the secret');
    shell.window.close();
  });

  test('a page without a code and without a session asks for xdev-ai open and connects nothing', async () => {
    const shell = loadShell(`http://127.0.0.1:${daemon.port}/`, daemon.port);
    await until(() => /xdev-ai open/.test(shell.status()));
    assert.equal(shell.sockets.length, 0);
    assert.equal(shell.calls.length, 0);
    shell.window.close();
  });
});
