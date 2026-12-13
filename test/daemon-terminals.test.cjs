// The daemon wired to the pty host (docs/specs/2026-12-12-standalone-web-design.md, parts 3.1, 3.2, 3.5, 3.10, 3.11): the
// terminals API of src/daemon/terminals.ts opens terminals in the detached pty host, hands out single-use tickets for port Q,
// forwards the pty host's events to the shell over /ws, and keeps the terminal records as part 3.2 says.
// Checks: 1 (the terminals routes need the secret), 4 (through the daemon), 8 (daemon restart, the record part).
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } = require('node:fs');
const { request } = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test, describe } = require('node:test');
const { WebSocket } = require('ws');

const harness = require(join(__dirname, '..', 'e2e', 'pty-harness.cjs'));
const { waitUntil, client } = harness;
const { startDaemon } = require('../dist/daemon/main.js');
const { proof, token } = require('../dist/daemon/auth.js');

let skip = false;
try {
  require('node-pty');
} catch (error) {
  skip = `node-pty does not load here: ${error.message}`;
}

function call(port, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = request({
      host: '127.0.0.1', port, path, method,
      headers: { Host: `127.0.0.1:${port}`, ...(data === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }), ...headers },
    }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json; try { json = JSON.parse(text); } catch { json = undefined; }
        resolve({ status: response.statusCode, headers: response.headers, text, json });
      });
    });
    req.on('error', reject);
    req.end(data);
  });
}

/** `xdev-ai open` and the shell's trade: a session secret for this daemon. */
async function signIn(port, key) {
  const client = token();
  const hello = await call(port, '/local/hello', { method: 'POST', body: { challenge: client } });
  const code = await call(port, '/local/code', { method: 'POST', body: { challenge: hello.json.challenge, proof: proof(key, 'client', port, hello.json.challenge, client) } });
  const trade = await call(port, '/api/session', { method: 'POST', headers: { Origin: `http://127.0.0.1:${port}` }, body: { code: code.json.code } });
  assert.equal(trade.status, 200);
  return trade.json;
}

/** The shell's side of the terminals API. */
function shell(port, secret) {
  const origin = `http://127.0.0.1:${port}`;
  const headers = { Origin: origin, Authorization: `Bearer ${secret}` };
  return {
    origin,
    list: () => call(port, '/api/terminals', { headers }),
    open: options => call(port, '/api/terminals/open', { method: 'POST', headers, body: options }),
    ticket: (terminal, tab = 'tab-1') => call(port, '/api/terminals/ticket', { method: 'POST', headers, body: { terminal, tab } }),
    close: terminal => call(port, '/api/terminals/close', { method: 'POST', headers, body: { terminal } }),
    resize: (terminal, cols, rows) => call(port, '/api/terminals/resize', { method: 'POST', headers, body: { terminal, cols, rows } }),
    /** The shell's /ws, with every message kept from the start (the first can come with the handshake). */
    events() {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, ['xdev.v1', `xdev.auth.${secret}`], { origin });
      const messages = [];
      socket.on('message', data => messages.push(JSON.parse(String(data))));
      return new Promise((resolve, reject) => {
        socket.once('error', reject);
        socket.once('open', () => resolve({ socket, messages, of: type => messages.filter(m => m.channel === 'events' && m.type === type) }));
      });
    },
  };
}

/** A tab on port Q with a ticket from the daemon, as the page attaches. */
function attach(port, terminal, ticket, daemonPort) {
  return harness.Tab.open({ port, terminal, ticket, origin: `http://127.0.0.1:${daemonPort}` });
}

function folder() {
  return mkdtempSync(join(tmpdir(), 'xdev-daemon-terminals-'));
}

/** Best effort: on Windows a CLI that is still ending keeps its folder (node-pty's kill can take up to 5 s). */
function remove(path) {
  try { rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* left in the temporary folder */ }
}

/** Only this user may read the file: one explicit full-control entry for the user on Windows (by SID or name), 0600 elsewhere. */
function assertPrivate(path) {
  if (process.platform !== 'win32') return assert.equal(statSync(path).mode & 0o777, 0o600);
  const system32 = program => join(process.env.SystemRoot || 'C:\\Windows', 'System32', program);
  const entries = execFileSync(system32('icacls.exe'), [path, '/q'], { encoding: 'utf8' }).replace(path, '').split(/\r?\n/).map(l => l.trim()).filter(l => /:\(/.test(l));
  assert.equal(entries.length, 1, `${path}: ${entries.join(' | ')}`);
  const { currentUserSid } = require('../dist/daemon/private-file.js');
  const who = entries[0].slice(0, entries[0].indexOf(':('));
  const user = execFileSync(system32('whoami.exe'), { encoding: 'utf8' }).trim().toLowerCase();
  assert.ok(who.toLowerCase() === user || who === currentUserSid(), `${who} is not this user`);
  assert.equal(entries[0].slice(entries[0].indexOf(':(')), ':(F)');
}

/** Ends the pty host of the folder, if one still runs. */
function endPtyHost(data) {
  const record = client.findPtyHost(data);
  if (record) try { process.kill(record.pid); } catch { /* gone */ }
}

const routes = [
  ['GET', '/api/terminals'],
  ['POST', '/api/terminals/open'],
  ['POST', '/api/terminals/ticket'],
  ['POST', '/api/terminals/close'],
  ['POST', '/api/terminals/resize'],
];

describe('the terminals API (checks 1 and 4 through the daemon)', () => {
  test('without the session secret, or with a wrong one, every terminals route is 401 and no pty host request is made', { skip, timeout: 60_000 }, async () => {
    const data = folder();
    const daemon = await startDaemon({ data, port: 0, log: () => {} });
    try {
      const origin = `http://127.0.0.1:${daemon.port}`;
      for (const [method, path] of routes) {
        const body = method === 'POST' ? { terminal: 'x', tab: 't', shellPath: process.execPath } : undefined;
        assert.equal((await call(daemon.port, path, { method, headers: { Origin: origin }, body })).status, 401, `${method} ${path}`);
        assert.equal((await call(daemon.port, path, { method, headers: { Origin: origin, Authorization: `Bearer ${token()}` }, body })).status, 401, `${method} ${path} with a wrong secret`);
      }
      assert.deepEqual((await daemon.terminals.list()).terminals, [], 'nothing was opened');
    } finally {
      await daemon.stop();
      endPtyHost(data);
      remove(data);
    }
  });

  test('a terminal opened over the API runs the fake CLI in the pty host; a single-use ticket for port Q streams it and takes input; /ws gets its events; closing removes it', { skip, timeout: 90_000 }, async () => {
    const data = folder();
    const daemon = await startDaemon({ data, port: 0, log: () => {} });
    try {
      const key = readFileSync(join(data, 'daemon.key'));
      const page = shell(daemon.port, (await signIn(daemon.port, key)).secret);
      const ptyHost = client.findPtyHost(data);
      assert.ok(ptyHost, 'the daemon started the pty host and it wrote ptyhost.json');
      const status = await call(daemon.port, '/api/status', { headers: { Authorization: `Bearer ${(await signIn(daemon.port, key)).secret}` } });
      assert.equal(status.json.ptyPort, ptyHost.port, '/api/status names port Q');
      const csp = (await call(daemon.port, '/')).headers['content-security-policy'];
      assert.match(csp,new RegExp(`ws://127\\.0\\.0\\.1:${ptyHost.port}`), 'the shell may connect to port Q');

      const events = await page.events();
      const opened = await page.open(harness.cliOptions('echo', ['api']));
      assert.equal(opened.status, 200, opened.text);
      const id = opened.json.id;
      assert.equal(opened.json.name, 'fake echo');
      assert.equal('env' in opened.json, false, 'review MEDIUM 4: the open answer carries no environment');

      const listed = await page.list();
      assert.equal(listed.status, 200);
      assert.deepEqual(listed.json.terminals.map(t => t.id), [id]);
      assert.equal('env' in listed.json.terminals[0], false, 'review MEDIUM 4: the list carries no environment');
      assert.deepEqual(listed.json.records.map(r => r.id), [id], 'the terminal has a record');
      assertPrivate(join(data, 'state', 'terminals.json'));
      assert.deepEqual(readdirSync(join(data, 'state')), ['terminals.json'], 'review MEDIUM 5: no temporary file is left');

      const ticket = await page.ticket(id);
      assert.equal(ticket.status, 200, ticket.text);
      assert.equal(ticket.json.port, ptyHost.port, 'the ticket is for the pty host port');
      const tab = await attach(ticket.json.port, id, ticket.json.ticket, daemon.port);
      await tab.waitFor('argv ["api"]');
      tab.input('hi');
      await tab.waitFor('got 6869');
      await assert.rejects(attach(ticket.json.port, id, ticket.json.ticket, daemon.port), error => error.status === 401, 'a ticket is good once');
      await assert.rejects(attach(ticket.json.port, id, ticket.json.ticket, ptyHost.port + 1), error => error.status === 403 || error.status === 401, 'another origin is refused');
      assert.equal((await page.ticket('no-such-terminal')).status, 404);

      assert.equal((await page.resize(id, 100, 30)).status, 200);
      await waitUntil(async () => (await page.list()).json.terminals[0].cols === 100, 10_000, 'the resize');

      await waitUntil(() => events.of('terminal.opened').some(m => m.terminal.id === id), 10_000, 'the opened event on /ws');
      assert.equal('env' in events.of('terminal.opened').find(m => m.terminal.id === id).terminal, false, 'review MEDIUM 4: the opened event carries no environment');

      const closed = await page.close(id);
      assert.equal(closed.status, 200);
      assert.equal(closed.json.closed, true);
      await waitUntil(() => events.of('terminal.closed').some(m => m.terminal === id), 10_000, 'the closed event on /ws');
      assert.equal(events.of('terminal.closed').find(m => m.terminal === id).exit.reason, 'user');
      await waitUntil(() => tab.closed, 10_000, 'the tab is closed');
      const after = await page.list();
      assert.deepEqual(after.json.terminals, []);
      assert.deepEqual(after.json.records, [], 'a terminal closed by the user is forgotten');
      assert.equal((await page.close(id)).status, 404);
      events.socket.close();
    } finally {
      await daemon.stop();
      endPtyHost(data);
      remove(data);
    }
  });

  test('a bad open request is refused with 400 and opens nothing', { skip, timeout: 60_000 }, async () => {
    const data = folder();
    const daemon = await startDaemon({ data, port: 0, log: () => {} });
    try {
      const page = shell(daemon.port, (await signIn(daemon.port, readFileSync(join(data, 'daemon.key')))).secret);
      for (const body of [{}, { shellPath: '' }, { shellPath: process.execPath, shellArgs: 'x' }, { shellPath: process.execPath, env: { A: 1 } }, { shellPath: process.execPath, cols: 'wide' }]) {
        assert.equal((await page.open(body)).status, 400, JSON.stringify(body));
      }
      assert.deepEqual((await page.list()).json.terminals, []);
    } finally {
      await daemon.stop();
      endPtyHost(data);
      remove(data);
    }
  });
});

describe('daemon restart (check 8, the record part)', () => {
  test('stopping and starting the daemon leaves three terminals running; the new daemon lists them and a tab attaches again; ending the pty host ends them with reason shutdown and their records stay', { skip, timeout: 120_000 }, async () => {
    const data = folder();
    let daemon = await startDaemon({ data, port: 0, log: () => {} });
    let ptyHost;
    try {
      const key = readFileSync(join(data, 'daemon.key'));
      const { secret } = await signIn(daemon.port, key);
      let page = shell(daemon.port, secret);
      ptyHost = client.findPtyHost(data);
      const ids = [];
      for (let i = 0; i < 3; i++) {
        const opened = await page.open(harness.cliOptions('echo', [`terminal-${i}`], { env: { CLAUDE_CONFIG_DIR: join(data, `account-${i}`) } }));
        assert.equal(opened.status, 200, opened.text);
        ids.push(opened.json.id);
      }
      // A fourth terminal whose CLI ends while no daemon runs: its record goes, as its reason is `process`.
      const ending = (await page.open(harness.cliOptions('echo', ['ending']))).json.id;
      const ticket = (await page.ticket(ending)).json;
      const endingTab = await attach(ticket.port, ending, ticket.ticket, daemon.port);
      await endingTab.waitFor('argv ["ending"]');

      await daemon.stop();
      assert.ok(client.processAlive(ptyHost.pid), 'the pty host runs after the daemon stopped');
      endingTab.input('\x03');
      await waitUntil(() => endingTab.closed, 15_000, 'the fourth CLI ends');

      daemon = await startDaemon({ data, port: 0, log: () => {} });
      assert.equal(client.findPtyHost(data).pid, ptyHost.pid, 'the new daemon found the running pty host and started none');
      page = shell(daemon.port, secret);
      const listed = await page.list();
      assert.equal(listed.status, 200, 'sessions.json kept the session');
      assert.deepEqual(listed.json.terminals.map(t => t.id).sort(), [...ids].sort(), 'the new daemon lists the three terminals');
      assert.deepEqual(listed.json.records.map(r => r.id).sort(), [...ids].sort(), 'the record of the terminal that ended with `process` is gone');
      assert.equal(daemon.terminals.host.envOf(ids[1]).CLAUDE_CONFIG_DIR, join(data, 'account-1'), 'the daemon itself still knows the environment');

      const again = (await page.ticket(ids[0])).json;
      const tab = await attach(again.port, ids[0], again.ticket, daemon.port);
      await tab.waitFor('argv ["terminal-0"]');
      tab.input('ok');
      await tab.waitFor('got 6f6b');

      const events = await page.events();
      process.kill(ptyHost.pid); // the pty host ends without a goodbye
      await waitUntil(() => events.of('terminal.closed').length === 3, 15_000, 'three closed events');
      assert.deepEqual(events.of('terminal.closed').map(m => m.exit.reason), ['shutdown', 'shutdown', 'shutdown']);
      const kept = JSON.parse(readFileSync(join(data, 'state', 'terminals.json'), 'utf8')).terminals;
      assert.deepEqual(kept.map(r => r.id).sort(), [...ids].sort(), 'records of terminals ended with `shutdown` stay');
      assert.equal(kept.find(r => r.id === ids[2]).name, 'fake echo');
      // review MEDIUM 7: the next pty host does not know them; until step D reopens them (check 8), they are pruned then.
      const records = await waitUntil(async () => {
        const now = await page.list();
        return now.status === 200 && now.json.terminals.length === 0 ? now.json.records : undefined;
      }, 15_000, 'no live terminals');
      assert.notEqual(client.findPtyHost(data).pid, ptyHost.pid, 'a new pty host serves the daemon');
      assert.deepEqual(records, [], 'records of the pty host that is gone are pruned');
      events.socket.close();
    } finally {
      await daemon.stop();
      endPtyHost(data);
      if (ptyHost) try { process.kill(ptyHost.pid); } catch { /* gone */ }
      remove(data);
    }
  });
});

describe('review findings on the daemon with terminals', () => {
  test('MEDIUM 3: a session that passes its idle time is closed on /ws and its streams on port Q end, with no sign-out', { skip, timeout: 60_000 }, async () => {
    const data = folder();
    let offset = 0;
    const daemon = await startDaemon({ data, port: 0, log: () => {}, now: () => Date.now() + offset, sessionSweepMs: 50 });
    try {
      const key = readFileSync(join(data, 'daemon.key'));
      const page = shell(daemon.port, (await signIn(daemon.port, key)).secret);
      const other = shell(daemon.port, (await signIn(daemon.port, key)).secret);
      const id = (await page.open(harness.cliOptions('echo', ['expiry']))).json.id;
      const ticket = (await page.ticket(id)).json;
      const tab = await attach(ticket.port, id, ticket.ticket, daemon.port);
      await tab.waitFor('argv ["expiry"]');
      const events = await page.events();
      const closed = new Promise(resolve => events.socket.on('close', code => resolve(code)));
      // The other session stays in use; the first one goes idle for 12 hours.
      for (let hour = 0; hour < 12; hour++) {
        offset += 3600_000;
        assert.equal((await other.list()).status, 200);
      }
      offset += 1;
      assert.equal(await closed, 4401, 'the shell socket of the expired session is closed');
      await waitUntil(() => tab.closed, 10_000, 'the stream of the expired session ends');
      assert.equal(tab.closed.code, 4003);
      assert.equal((await page.list()).status, 401);
      assert.deepEqual((await other.list()).json.terminals.map(t => t.id), [id], 'the terminal keeps running');
    } finally {
      await daemon.stop();
      endPtyHost(data);
      remove(data);
    }
  });

  test('MEDIUM 6: daemon.json is written and the daemon answers before the pty host has started', { timeout: 60_000 }, async () => {
    const data = folder();
    // A pty host that takes 1.5 s and then fails at start.
    const slow = join(data, 'slow-pty-host.cjs');
    writeFileSync(slow, 'setTimeout(() => process.exit(1), 1500);\n');
    const started = Date.now();
    const starting = startDaemon({ data, port: 0, log: () => {}, ptyHost: { script: slow } });
    let daemon;
    try {
      await waitUntil(() => existsSync(join(data, 'daemon.json')), 10_000, 'daemon.json');
      assert.ok(Date.now() - started < 1_400, `daemon.json came after ${Date.now() - started} ms, as late as the pty host`);
      const { provenRequest } = require('../dist/daemon/cli.js');
      const info = JSON.parse(readFileSync(join(data, 'daemon.json'), 'utf8'));
      const status = await provenRequest(info.port, readFileSync(join(data, 'daemon.key')), 'status');
      assert.equal(status.port, info.port, 'the daemon answers xdev-ai while the pty host starts');
      daemon = await starting;
      assert.equal(daemon.port, info.port);
    } finally {
      await (daemon ?? await starting.catch(() => undefined))?.stop();
      remove(data);
    }
  });

  test('check 12: an env value null removes the variable; closeWhere on an account\'s CLAUDE_CONFIG_DIR ends exactly its terminals with reason host and removes their records', { skip, timeout: 90_000 }, async () => {
    const data = folder();
    process.env.XDEV_NULL_CHECK = 'inherited';
    let daemon;
    try {
      daemon = await startDaemon({ data, port: 0, log: () => {} });
      const page = shell(daemon.port, (await signIn(daemon.port, readFileSync(join(data, 'daemon.key')))).secret);
      const events = await page.events();
      const accountA = join(data, 'claude', 'a'), accountB = join(data, 'claude', 'b');
      const open = async (name, env) => {
        const opened = await page.open(harness.cliOptions('echo', [name], { env }));
        assert.equal(opened.status, 200, opened.text);
        return opened.json.id;
      };
      const a1 = await open('a1', { CLAUDE_CONFIG_DIR: accountA, XDEV_NULL_CHECK: null, XDEV_PTY_ENV_CHECK: 'XDEV_NULL_CHECK,CLAUDE_CONFIG_DIR' });
      const a2 = await open('a2', { CLAUDE_CONFIG_DIR: accountA });
      const b1 = await open('b1', { CLAUDE_CONFIG_DIR: accountB, XDEV_PTY_ENV_CHECK: 'XDEV_NULL_CHECK' });

      const tabFor = async id => { const t = (await page.ticket(id)).json; return attach(t.port, id, t.ticket, daemon.port); };
      const tabA = await tabFor(a1);
      await tabA.waitFor('env CLAUDE_CONFIG_DIR=set');
      assert.match(await tabA.text(), /env XDEV_NULL_CHECK=unset/, 'null removed the variable the pty host had');
      const tabB = await tabFor(b1);
      await tabB.waitFor('env XDEV_NULL_CHECK=set');

      assert.equal(daemon.terminals.host.closeWhere(env => env.CLAUDE_CONFIG_DIR === accountA), 2);
      await waitUntil(() => events.of('terminal.closed').length === 2, 15_000, 'two closed events');
      assert.deepEqual(events.of('terminal.closed').map(m => m.terminal).sort(), [a1, a2].sort());
      assert.deepEqual(events.of('terminal.closed').map(m => m.exit.reason), ['host', 'host']);
      const listed = await page.list();
      assert.deepEqual(listed.json.terminals.map(t => t.id), [b1], 'the other account\'s terminal goes on');
      assert.deepEqual(listed.json.records.map(r => r.id), [b1], 'the records of the closed terminals are removed');
      events.socket.close();
    } finally {
      delete process.env.XDEV_NULL_CHECK;
      await daemon?.stop();
      endPtyHost(data);
      remove(data);
    }
  });
});
