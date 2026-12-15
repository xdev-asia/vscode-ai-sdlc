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
const { connectEvents, createApi, DaemonLink, splitCode, startSession, storageKey, unprovenMessage } =require('../dist/daemon/web/session.js');
const { token } = require('../dist/daemon/auth.js');

// The shell's part of spec part 3.10 (src/daemon/web/session.ts, which the React page runs): `#code=` leaves the address before the
// trade, the secret is kept in sessionStorage, and the shell proves the daemon before it sends the secret again on reconnect.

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

/** Starts the shell's session code in jsdom at `url`, with fetch going to the daemon as a browser on the page's origin would. */
function loadShell(url, port, { impostor } = {}) {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url, runScripts: 'outside-only' });
  const { window } = dom;
  const calls = [], sockets = [];
  let status = '', handle;
  const env = {
    location: window.location, history: window.history, storage: window.sessionStorage, crypto: webcrypto,
    fetch: async (path, init) => {
      calls.push({ path, hashAtCall: window.location.hash, body: init.body });
      if (impostor?.active && path === '/api/session/verify') return { ok: true, status: 200, json: async () => ({ proof: token() }) };
      return post(port, path, init.body);
    },
    WebSocket: class {
      constructor(address, protocols) { this.address = address; this.protocols = protocols; sockets.push(this); }
      close() {}
    }
  };
  startSession(env).then(start => {
    if (start.status !== 'ready') { status = start.message; return; }
    handle = connectEvents(env, start.session, {
      onState(state) { if (state === 'unproven') status = unprovenMessage; if (state === 'open') status = 'Connected.'; },
      onMessage() {}
    });
  });
  return { window, calls, sockets, status: () => status, close() { handle?.close(); window.close(); } };
}

// 30 s: under the load of the whole suite, jsdom and the reconnect timers can take far longer than on an idle machine.
async function until(check, ms = 30_000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

describe('shell session (part 3.10)', () => {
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
    const stored = JSON.parse(shell.window.sessionStorage.getItem(storageKey));
    assert.ok(stored.secret && stored.id);
    assert.equal(shell.sockets[0].address, `ws://127.0.0.1:${daemon.port}/ws`);
    assert.deepEqual([...shell.sockets[0].protocols], ['xdev.v1', `xdev.auth.${stored.secret}`]);
    assert.ok(shell.calls.some(c => c.path === '/api/session/verify'), 'the daemon was proven before the first connect');
    shell.close();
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
    const secret = JSON.parse(shell.window.sessionStorage.getItem(storageKey)).secret;
    assert.ok(!shell.calls.slice(-1)[0].body.includes(secret), 'the verify request does not carry the secret');
    shell.close();
  });

  test('a close with 4401 forgets the secret and does not reconnect', async () => {
    const shell = loadShell(`http://127.0.0.1:${daemon.port}/#code=${await code()}`, daemon.port);
    await until(() => shell.sockets.length === 1);
    shell.sockets[0].onclose({ code: 4401 });
    assert.equal(shell.window.sessionStorage.getItem(storageKey), null);
    await new Promise(resolve => setTimeout(resolve, 800));
    assert.equal(shell.sockets.length, 1);
    shell.close();
  });

  test('review 7: every code= leaves the hash, even with other parts, and the other parts stay', async () => {
    const shell = loadShell(`http://127.0.0.1:${daemon.port}/?q=1#a=1&code=${await code()}&b=2`, daemon.port);
    await until(() => shell.sockets.length === 1);
    assert.equal(shell.calls[0].path, '/api/session');
    assert.equal(shell.calls[0].hashAtCall, '#a=1&b=2');
    assert.equal(shell.window.location.href, `http://127.0.0.1:${daemon.port}/?q=1#a=1&b=2`);
    shell.close();

    assert.deepEqual(splitCode('#code=abc'), { code: 'abc', rest: '' });
    assert.deepEqual(splitCode('#x&code=abc&code=def'), { code: 'abc', rest: 'x' });
    assert.deepEqual(splitCode('#a=1'), { code: undefined, rest: 'a=1' });
    assert.deepEqual(splitCode(''), { code: undefined, rest: '' });
    assert.deepEqual(splitCode('#code=bad code&k=v'), { code: '', rest: 'k=v' }, 'a malformed code is dropped and not traded');
    // A hash with a code that is not well formed: it leaves the address, and nothing is sent.
    const bad = loadShell(`http://127.0.0.1:${daemon.port}/#code=bad%20code&k=v`, daemon.port);
    await until(() => /xdev-ai open/.test(bad.status()));
    assert.equal(bad.window.location.hash, '#k=v');
    assert.equal(bad.calls.length, 0);
    bad.close();
  });

  test('review 4: after a failed call or a reconnect, the next call proves the daemon first and sends no secret when the proof fails', async () => {
    const start = await startSession({
      location: new JSDOM('', { url: `http://127.0.0.1:${daemon.port}/#code=${await code()}` }).window.location,
      history: { replaceState() {} }, storage: new JSDOM('', { url: `http://127.0.0.1:${daemon.port}/` }).window.sessionStorage, crypto: webcrypto,
      fetch: (path, init) => post(daemon.port, path, init.body), WebSocket: class {}
    });
    assert.equal(start.status, 'ready');
    const { session } = start;
    const sent = [];
    const mode = { down: false, squatter: false };
    const env = {
      location: { port: String(daemon.port), host: `127.0.0.1:${daemon.port}`, hostname: '127.0.0.1', hash: '', pathname: '/', search: '' },
      history: { replaceState() {} }, storage: { getItem: () => null, setItem() {}, removeItem() {} }, crypto: webcrypto, WebSocket: class {},
      fetch: async (path, init) => {
        sent.push({ path, secret: JSON.stringify(init) .includes(session.secret) });
        if (mode.down) throw new Error('ECONNREFUSED');
        if (mode.squatter && path === '/api/session/verify') return { ok: true, status: 200, json: async () => ({ proof: token() }) };
        if (mode.squatter) return { ok: true, status: 200, json: async () => ({}) };
        if (path === '/api/session/verify') return post(daemon.port, path, init.body);
        return { ok: true, status: 200, json: async () => ({ fine: true }) };
      }
    };
    const link = new DaemonLink();
    const api = createApi(env, session, () => {}, link);
    assert.deepEqual(await api.get('/api/status'), { fine: true });
    assert.deepEqual(sent.map(s => s.path), ['/api/status'], 'a proven daemon is not asked again on every call');

    // The daemon goes away: the call fails; the daemon comes back as something else, which cannot prove itself.
    mode.down = true;
    await assert.rejects(api.get('/api/status'));
    mode.down = false;
    mode.squatter = true;
    sent.length = 0;
    await assert.rejects(api.get('/api/status'), /could not prove/);
    await assert.rejects(api.post('/api/terminals/close', { id: 'x' }), /could not prove/);
    assert.deepEqual(sent.map(s => s.path), ['/api/session/verify', '/api/session/verify'], 'only proofs were asked, no call');
    assert.ok(sent.every(s => !s.secret), 'no request carried the secret');

    // The real daemon answers again: it proves itself, then the call goes with the secret.
    mode.squatter = false;
    sent.length = 0;
    assert.deepEqual(await api.get('/api/status'), { fine: true });
    assert.deepEqual(sent.map(s => [s.path, s.secret]), [['/api/session/verify', false], ['/api/status', true]]);

    // While /ws reconnects the doubt is the same: the events socket and the API share one link.
    link.unproven = true;
    mode.squatter = true;
    sent.length = 0;
    await assert.rejects(api.get('/api/status'), /could not prove/);
    assert.ok(sent.every(s => !s.secret));
  });

  test('a page without a code and without a session asks for xdev-ai open and connects nothing', async () => {
    const shell = loadShell(`http://127.0.0.1:${daemon.port}/`, daemon.port);
    await until(() => /xdev-ai open/.test(shell.status()));
    assert.equal(shell.sockets.length, 0);
    assert.equal(shell.calls.length, 0);
    shell.close();
  });
});

describe('the way back in names the app menu in the desktop app (desktop spec, section 6)', () => {
  const { ResourceLoader } = require('jsdom');
  const { desktopSignedOutMessage, desktopUnprovenMessage, desktopRefusedCodeMessage, signedOutMessage, sessionTexts } = require('../dist/daemon/web/session.js');

  /** A jsdom window whose navigator.userAgent is `userAgent`, and an env over it whose fetch is `fetch`. */
  function envFor(userAgent, hash, fetch) {
    const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: `http://127.0.0.1:1/${hash}`, resources: new ResourceLoader({ userAgent }) });
    const { window } = dom;
    return {
      window,
      env: { location: window.location, history: window.history, storage: window.sessionStorage, crypto: webcrypto, fetch, WebSocket: class {}, userAgent: window.navigator.userAgent }
    };
  }
  const agents = {
    browser: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/150.0 Safari/537.36',
    desktop: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/150.0 Electron/45.7.0 Safari/537.36 XDevAIDesktop/0.42.0'
  };
  const refuse = async () => ({ ok: false, status: 401, json: async () => ({}) });

  for (const [name, userAgent] of Object.entries(agents)) {
    const desktop = name === 'desktop';
    test(`${name}: the signed-out, refused-code, and unproven texts`, async () => {
      const signedOut = envFor(userAgent, '', () => { throw new Error('no request without a code or a session'); });
      assert.equal(signedOut.window.navigator.userAgent, userAgent);
      const first = await startSession(signedOut.env);
      assert.equal(first.status, 'signed-out');
      assert.equal(first.message, desktop ? desktopSignedOutMessage : signedOutMessage);
      assert.equal(/Run xdev-ai open/.test(first.message), !desktop);
      assert.equal(/Choose Sign in again in the app menu/.test(first.message), desktop);
      signedOut.window.close();

      const refused = envFor(userAgent, `#code=${'A'.repeat(43)}`, refuse);
      const second = await startSession(refused.env);
      assert.equal(second.status, 'signed-out');
      assert.equal(second.message, desktop ? desktopRefusedCodeMessage : 'The code was not accepted. Run xdev-ai open again.');
      assert.equal(/Choose Sign in again in the app menu/.test(second.message), desktop);
      refused.window.close();

      const unproven = envFor(userAgent, '', refuse);
      unproven.window.sessionStorage.setItem(storageKey, JSON.stringify({ id: 'i', secret: 's' }));
      const third = await startSession(unproven.env);
      assert.equal(third.status, 'unproven');
      assert.equal(third.message, desktop ? desktopUnprovenMessage : unprovenMessage);
      assert.equal(/Run xdev-ai open/.test(third.message), !desktop);
      unproven.window.close();
    });
  }

  test('no user agent means the browser texts', () => {
    assert.equal(sessionTexts(undefined).signedOut, signedOutMessage);
  });

  test('every text names xdev-ai open in a browser and the app menu in the desktop app', () => {
    const browser = sessionTexts(agents.browser), desktop = sessionTexts(agents.desktop);
    assert.deepEqual(Object.keys(desktop).sort(), Object.keys(browser).sort());
    assert.ok(Object.keys(browser).length >= 8);
    for (const [name, text] of Object.entries(browser)) assert.match(text, /xdev-ai open/, `browser ${name}`);
    for (const [name, text] of Object.entries(desktop)) {
      assert.doesNotMatch(text, /xdev-ai open/, `desktop ${name}`);
      assert.match(text, /app menu/, `desktop ${name}`);
    }
  });

  test('the page has no "xdev-ai open" text outside session.ts: every one comes from sessionTexts', () => {
    const { readdirSync, readFileSync } = require('node:fs');
    const ui = join(__dirname, '..', 'src', 'daemon', 'web', 'ui');
    for (const file of readdirSync(ui).filter(name => /\.tsx?$/.test(name))) {
      assert.doesNotMatch(readFileSync(join(ui, file), 'utf8'), /xdev-ai open/, file);
    }
  });
});
