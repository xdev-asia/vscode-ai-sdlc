const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { createServer } = require('node:http');
const { test, describe } = require('node:test');
const { WebSocketServer } = require('ws');
const { connectControl, controlProtocol, controlSubprotocol, makeTicket, checkTicket, ticketKeyOf } = require('../dist/daemon/pty-control.js');
const { proof, sameProof, token } = require('../dist/daemon/auth.js');

// The daemon's side of the control channel to the pty host (spec parts 3.3, 3.5, 3.10): the protocol version in the
// handshake and the mutual HMAC with daemon.key. The pty host here is a stand-in; workstream B builds the real one.

/** A stand-in pty host that follows the handshake of pty-control.ts, with knobs to break it. */
function fakePtyHost(key, { protocol = controlProtocol, wrongProof = false, onRequest } = {}) {
  const server = createServer();
  const wss = new WebSocketServer({ noServer: true, handleProtocols: p => (p.has(controlSubprotocol) ? controlSubprotocol : false) });
  const state = { daemonProven: false, origins: [], ticketKey: undefined, closedWith: undefined };
  server.on('upgrade', (req, socket, head) => {
    state.origins.push(req.headers.origin);
    if (req.headers.origin !== undefined || req.url !== '/control') return socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
    wss.handleUpgrade(req, socket, head, ws => {
      const port = server.address().port;
      let daemonChallenge, hostChallenge;
      ws.on('close', code => { state.closedWith = code; });
      ws.on('message', data => {
        const message = JSON.parse(String(data));
        if (message.type === 'hello') {
          daemonChallenge = message.challenge;
          hostChallenge = token();
          const answer = wrongProof ? token() : proof(key, 'ptyhost', port, daemonChallenge, hostChallenge);
          ws.send(JSON.stringify({ type: 'hello', protocol, challenge: hostChallenge, proof: answer }));
        } else if (message.type === 'proof') {
          if (!sameProof(message.proof, proof(key, 'ptyhost-client', port, hostChallenge, daemonChallenge))) return ws.close(4403);
          state.daemonProven = true;
          state.ticketKey = ticketKeyOf(key, port, daemonChallenge, hostChallenge);
          ws.send(JSON.stringify({ type: 'ready' }));
        } else if (typeof message.id === 'number') {
          const result = onRequest ? onRequest(message) : { echo: message.type };
          ws.send(JSON.stringify({ id: message.id, ...result }));
          ws.send(JSON.stringify({ type: 'closed', id: 't1', exit: { reason: 'process' } }));
        }
      });
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, state, close: () => { wss.close(); server.close(); } })));
}

describe('control channel handshake', () => {
  test('both sides prove themselves, send no Origin, and agree on the ticket key without sending it', async () => {
    const key = randomBytes(32);
    const host = await fakePtyHost(key, { onRequest: m => ({ ok: true, result: { listed: m.type } }) });
    try {
      const control = await connectControl(host.port, key);
      assert.equal(host.state.daemonProven, true);
      assert.deepEqual(host.state.origins, [undefined]);
      assert.deepEqual(control.ticketKey, host.state.ticketKey);
      const events = [];
      control.onEvent(event => events.push(event));
      assert.deepEqual(await control.request({ type: 'list' }), { listed: 'list' });
      await new Promise(resolve => setTimeout(resolve, 50));
      assert.deepEqual(events, [{ type: 'closed', id: 't1', exit: { reason: 'process' } }]);
      control.close();
    } finally { host.close(); }
  });

  test('a pty host with another key is refused, and the daemon sends no proof of its own', async () => {
    const host = await fakePtyHost(randomBytes(32));
    try {
      await assert.rejects(connectControl(host.port, randomBytes(32)), /not this user's pty host/);
      assert.equal(host.state.daemonProven, false);
    } finally { host.close(); }
  });

  test('a wrong proof from the pty host is refused', async () => {
    const key = randomBytes(32);
    const host = await fakePtyHost(key, { wrongProof: true });
    try {
      await assert.rejects(connectControl(host.port, key), /not this user's pty host/);
    } finally { host.close(); }
  });

  test('another protocol version is refused with 4400', async () => {
    const key = randomBytes(32);
    const host = await fakePtyHost(key, { protocol: controlProtocol + 1 });
    try {
      await assert.rejects(connectControl(host.port, key), /control protocol 2, not 1/);
      for (let i = 0; i < 50 && host.state.closedWith === undefined; i++) await new Promise(r => setTimeout(r, 20));
      assert.equal(host.state.closedWith, 4400);
    } finally { host.close(); }
  });

  test('a refused request rejects with the host\'s error', async () => {
    const key = randomBytes(32);
    const host = await fakePtyHost(key, { onRequest: () => ({ ok: false, error: 'too many terminals' }) });
    try {
      const control = await connectControl(host.port, key);
      await assert.rejects(control.request({ type: 'open', options: {} }), /too many terminals/);
      control.close();
    } finally { host.close(); }
  });
});

describe('terminal stream tickets', () => {
  const key = randomBytes(32);
  test('a ticket is good for its terminal and tab for 30 seconds', () => {
    const ticket = makeTicket(key, 'term-1', 'tab-a', 1_000);
    assert.ok(checkTicket(key, ticket, 'term-1', 'tab-a', 1_000));
    assert.ok(checkTicket(key, ticket, 'term-1', 'tab-a', 30_999));
    assert.ok(!checkTicket(key, ticket, 'term-1', 'tab-a', 31_000), 'expired');
    assert.ok(!checkTicket(key, ticket, 'term-2', 'tab-a', 1_000), 'another terminal');
    assert.ok(!checkTicket(key, ticket, 'term-1', 'tab-b', 1_000), 'another tab');
    assert.ok(!checkTicket(randomBytes(32), ticket, 'term-1', 'tab-a', 1_000), 'another key');
    const [, mac] = ticket.split('.');
    assert.ok(!checkTicket(key, `99999999999.${mac}`, 'term-1', 'tab-a', 1_000), 'a later expiry with the old MAC');
    assert.ok(!checkTicket(key, undefined, 'term-1', 'tab-a', 1_000));
  });
});
