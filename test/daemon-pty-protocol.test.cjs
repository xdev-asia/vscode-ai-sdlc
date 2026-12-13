// The pure rules of the pty host (docs/specs/2026-12-12-standalone-web-design.md, parts 3.5 and 3.10): proofs, tickets (S4),
// request checks, paste (check 13), environment (check 12), the byte log and safe boundaries (S8), and memory (S10).
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { join } = require('node:path');
const { test } = require('node:test');

const p = require(join(__dirname, '..', 'dist', 'daemon', 'pty-protocol.js'));
const client = require(join(__dirname, '..', 'dist', 'daemon', 'pty-client.js'));

test('the two proofs of the handshake differ by role, and both sides derive the same ticket key', () => {
  const key = randomBytes(32);
  const daemonChallenge = randomBytes(32);
  const hostChallenge = randomBytes(32);
  const host = p.proof(key, 'ptyhost', 4000, daemonChallenge, hostChallenge);
  const daemon = p.proof(key, 'daemon', 4000, hostChallenge, daemonChallenge);
  assert.equal(host.length, 32);
  assert.ok(!p.sameBytes(host, daemon), 'a proof cannot be reflected as the other role\'s');
  assert.ok(!p.sameBytes(host, p.proof(key, 'ptyhost', 4001, daemonChallenge, hostChallenge)), 'the port is part of the proof');
  assert.ok(!p.sameBytes(host, p.proof(randomBytes(32), 'ptyhost', 4000, daemonChallenge, hostChallenge)), 'another key gives another proof');
  assert.ok(p.sameBytes(p.ticketKey(key, 4000, daemonChallenge, hostChallenge), p.ticketKey(key, 4000, daemonChallenge, hostChallenge)));
  assert.ok(!p.sameBytes(p.ticketKey(key, 4000, daemonChallenge, hostChallenge), p.ticketKey(key, 4000, randomBytes(32), hostChallenge)));
});

test('S4: a ticket is good once, for its terminal, until it expires, under the key it was made with', () => {
  const key = randomBytes(32);
  const now = 1_000_000;
  const nonces = new p.NonceBook();
  const ticket = p.mintTicket(key, { terminal: 't1', tab: 'tab', session: 's' }, now);
  assert.match(ticket, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/, 'a ticket is a valid subprotocol token');
  assert.deepEqual(p.checkTicket([key], ticket, 't2', new p.NonceBook(), now), { ok: false, reason: 'terminal' });
  assert.deepEqual(p.checkTicket([randomBytes(32)], ticket, 't1', nonces, now), { ok: false, reason: 'signature' });
  const first = p.checkTicket([key], ticket, 't1', nonces, now + 1);
  assert.equal(first.ok, true);
  assert.deepEqual({ terminal: first.claims.terminal, tab: first.claims.tab, session: first.claims.session }, { terminal: 't1', tab: 'tab', session: 's' });
  assert.deepEqual(p.checkTicket([key], ticket, 't1', nonces, now + 2), { ok: false, reason: 'used' }, 'a second use fails');
  assert.deepEqual(p.checkTicket([key], p.mintTicket(key, { terminal: 't1', tab: 'tab', session: 's' }, now), 't1', nonces, now + p.ticketLifetimeMs + 1),
    { ok: false, reason: 'expired' });
  assert.deepEqual(p.checkTicket([key], p.mintTicket(key, { terminal: 't1', tab: 'tab', session: 's', expires: now + 10 * 60_000 }, now), 't1', nonces, now),
    { ok: false, reason: 'expired' }, 'a ticket that claims to live longer than 30 seconds is refused');
  const [body, signature] = ticket.split('.');
  const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url')), terminal: 't9' })).toString('base64url');
  assert.deepEqual(p.checkTicket([key], `${forged}.${signature}`, 't9', nonces, now), { ok: false, reason: 'signature' });
  assert.deepEqual(p.checkTicket([key], 'not-a-ticket', 't1', nonces, now), { ok: false, reason: 'malformed' });
});

test('S4: used nonces are remembered until their ticket expires, then forgotten', () => {
  const book = new p.NonceBook();
  assert.equal(book.use('a', 100, 0), true);
  assert.equal(book.use('a', 100, 50), false);
  assert.equal(book.use('b', 200, 101), true, 'a later use prunes the expired');
  assert.equal(book.size, 1);
});

test('S4: the ticket travels in the WebSocket subprotocol beside xdev.v1, never alone', () => {
  assert.equal(p.ticketFromProtocols(['xdev.v1', 'xdev.ticket.abc.def']), 'abc.def');
  assert.equal(p.ticketFromProtocols([' xdev.ticket.abc.def', ' xdev.v1 ']), 'abc.def');
  assert.equal(p.ticketFromProtocols(['xdev.ticket.abc.def']), undefined, 'without the stream subprotocol');
  assert.equal(p.ticketFromProtocols(['xdev.v1']), undefined);
  assert.equal(p.ticketFromProtocols(['xdev.v1', 'xdev.ticket.a.b', 'xdev.ticket.c.d']), undefined, 'two tickets');
});

test('S4: a stream request must name the pty host by 127.0.0.1:Q (421) and come from the shell origin http://127.0.0.1:P (403)', () => {
  const ok = { host: '127.0.0.1:5000', origin: 'http://127.0.0.1:8790' };
  assert.deepEqual(p.streamRequestCheck(ok, 5000, 8790), { ok: true });
  for (const host of ['localhost:5000', 'evil.example', '127.0.0.1:8790', '127.0.0.1', undefined]) {
    assert.deepEqual(p.streamRequestCheck({ ...ok, host }, 5000, 8790), { ok: false, status: 421 }, String(host));
  }
  for (const origin of ['http://127.0.0.1:9999', 'http://localhost:8790', 'null', 'https://127.0.0.1:8790', undefined]) {
    assert.deepEqual(p.streamRequestCheck({ ...ok, origin }, 5000, 8790), { ok: false, status: 403 }, String(origin));
  }
  assert.deepEqual(p.streamRequestCheck(ok, 5000, undefined), { ok: false, status: 403 }, 'no daemon proved itself yet');
});

test('check 13: a paste loses ESC [ 2 0 1 ~ and a paste over 1 MB is refused', () => {
  assert.deepEqual(p.pasteText('abc\x1b[201~def\x1b[201~'), { ok: true, text: 'abcdef' });
  assert.equal(p.pasteText('é'.repeat(p.maxPasteBytes / 2)).ok, true, 'exactly 1 MB of UTF-8');
  const refused = p.pasteText(`${'é'.repeat(p.maxPasteBytes / 2)}x`);
  assert.equal(refused.ok, false);
  assert.match(refused.reason, /1 MB/);
});

test('check 12: a null value removes the variable (any case on Windows), a string sets it, TERM is xterm-256color', () => {
  const base = { Path: 'C:\\bin', FOO: '1', KEEP: 'k', TERM: 'dumb' };
  assert.deepEqual(p.terminalEnvironment(base, { PATH: null, foo: 'two' }, 'win32'), { KEEP: 'k', foo: 'two', TERM: 'xterm-256color' });
  assert.deepEqual(p.terminalEnvironment(base, { PATH: null, foo: 'two' }, 'linux'), { Path: 'C:\\bin', FOO: '1', KEEP: 'k', foo: 'two', TERM: 'xterm-256color' });
  assert.deepEqual(p.terminalEnvironment({ A: 'a' }, { A: undefined }, 'linux'), { A: 'a', TERM: 'xterm-256color' });
});

test('S8: the mirror is given bytes up to a boundary between characters and short escape sequences', () => {
  const at = text => p.mirrorSafeLength(Buffer.from(text, 'latin1'));
  assert.equal(at('abc'), 3);
  assert.equal(at('ab\xc3'), 2, 'the first byte of é');
  assert.equal(at('ab\xc3\xa9'), 4);
  assert.equal(at('a\xf0\x9f\x98'), 1, 'three bytes of 😀');
  assert.equal(at('a\xf0\x9f\x98\x80'), 5);
  assert.equal(at('a\x1b'), 1);
  assert.equal(at('a\x1b[3'), 1, 'CSI without its final byte');
  assert.equal(at('a\x1b[31;1'), 1);
  assert.equal(at('a\x1b[31m'), 6);
  assert.equal(at('a\x1b(B'), 4, 'ESC ( B is complete');
  assert.equal(at('a\x1b('), 1);
  assert.equal(at('a\x1b]0;title'), 10, 'string sequences are not held back');
  assert.equal(at(''), 0);
});

test('S8: the byte log slices by absolute offset and forgets what was parsed', () => {
  const log = new p.ByteLog();
  log.append(Buffer.from('hello '));
  log.append(Buffer.from('world'));
  log.append(Buffer.alloc(0));
  assert.equal(log.end, 11);
  assert.equal(log.slice(3, 8).toString(), 'lo wo');
  log.dropBefore(4);
  assert.equal(log.start, 4);
  assert.equal(log.slice(4).toString(), 'o world');
  log.dropBefore(6);
  assert.equal(log.slice(6, 11).toString(), 'world');
  assert.throws(() => log.slice(5, 7), RangeError);
  log.dropBefore(11);
  assert.equal(log.slice(11).length, 0);
});

test('frames are at most 64 KB, cut without regard to characters', () => {
  const frames = p.cutFrames(Buffer.alloc(p.frameBytes * 2 + 5, 0x61));
  assert.deepEqual(frames.map(frame => frame.length), [65536, 65536, 5]);
  assert.deepEqual(p.cutFrames(Buffer.alloc(0)), []);
});

test('S10: the budget counts lines × columns × 12 plus queued bytes, and cuts the least recently shown first, never the screen', () => {
  const mb = 1024 * 1024;
  const terminal = (id, lines, shownAt, queued = 0) => ({ id, lines, rows: 24, cols: 100, queued, shownAt });
  assert.equal(p.memoryEstimate({ lines: 1000, cols: 100, queued: 5 }), 1000 * 100 * 12 + 5);
  assert.deepEqual([...p.budgetCuts([terminal('a', 5024, 1), terminal('b', 5024, 2)], 16 * mb)], [], 'within the budget: nothing cut');
  // 6 MB queued in b puts the two over 16 MB: a, shown least recently, loses the excess, oldest lines first.
  const queued = 6 * mb;
  const cuts = p.budgetCuts([terminal('b', 5024, 2, queued), terminal('a', 5024, 1)], 16 * mb);
  assert.deepEqual([...cuts.keys()], ['a']);
  const total = 2 * 5024 * 1200 + queued;
  assert.equal(cuts.get('a'), 5000 - Math.ceil((total - 16 * mb) / 1200));
  // Queued bytes alone over the budget: every scrollback goes, the screens stay.
  const all = p.budgetCuts([terminal('a', 5024, 1), terminal('b', 5024, 2, 40 * mb)], 16 * mb);
  assert.deepEqual(Object.fromEntries(all), { a: 0, b: 0 });
});

test('S10: repeated halving above 1 GB stops at 100 lines (from 50,000 after 9 checks, 90 s) and never raises a limit', () => {
  let limit = 50_000;
  const steps = [];
  for (let i = 0; i < 20; i++) steps.push(limit = p.halvedScrollback(limit));
  assert.deepEqual(steps.slice(0, 11), [25_000, 12_500, 6_250, 3_125, 1_562, 781, 390, 195, 100, 100, 100]);
  assert.equal(Math.min(...steps), p.halvingFloorLines);
  assert.equal(p.halvingFloorLines, 100);
  assert.equal(p.halvedScrollback(40), 40, 'a limit already under the floor (cut by the budget) stays');
});

test('settings out of range read as the defaults', () => {
  assert.deepEqual(p.ptySettings(undefined), { scrollbackLines: 5000, terminalMemoryMb: 256, maxTerminals: 32 });
  assert.deepEqual(p.ptySettings({ scrollbackLines: 499, terminalMemoryMb: 'x', maxTerminals: 2.5 }), { scrollbackLines: 5000, terminalMemoryMb: 256, maxTerminals: 32 });
  assert.deepEqual(p.ptySettings({ scrollbackLines: 50_000, terminalMemoryMb: 16, maxTerminals: 1 }), { scrollbackLines: 50_000, terminalMemoryMb: 16, maxTerminals: 1 });
});

// The daemon's side of the handshake against a stand-in pty host (moved from the daemon's first control stub, pty-control.ts):
// the daemon checks the pty host's proof before it sends its own, refuses another protocol version, sends no Origin, and both
// sides derive the same ticket key without sending it.

/** A stand-in pty host on /control that follows the handshake of pty-protocol.ts, with knobs to break it. */
function standIn(key, { protocol = p.ptyProtocolVersion, wrongProof = false, protocolError = false, deafAfterReady = false, onRequest } = {}) {
  const { createServer } = require('node:http');
  const { WebSocketServer } = require('ws');
  const server = createServer();
  const wss = new WebSocketServer({ noServer: true, handleProtocols: offered => (offered.has(p.controlSubprotocol) ? p.controlSubprotocol : false) });
  const state = { origins: [], received: [], daemonProven: false, ticketKey: undefined };
  server.on('upgrade', (request, socket, head) => {
    state.origins.push(request.headers.origin);
    wss.handleUpgrade(request, socket, head, ws => {
      const port = server.address().port;
      let daemonChallenge, hostChallenge;
      ws.on('message', data => {
        const message = JSON.parse(String(data));
        state.received.push(message.type);
        if (message.type === 'hello') {
          if (protocolError) return ws.send(JSON.stringify({ type: 'error', code: 'protocol', protocol }));
          daemonChallenge = Buffer.from(message.challenge, 'base64');
          hostChallenge = p.challenge();
          const proof = wrongProof ? randomBytes(32) : p.proof(key, 'ptyhost', port, daemonChallenge, hostChallenge);
          ws.send(JSON.stringify({ type: 'hello', protocol, pid: 1, version: 'x', challenge: hostChallenge.toString('base64'), proof: proof.toString('base64') }));
        } else if (message.type === 'prove') {
          if (!p.sameBytes(Buffer.from(message.proof, 'base64'), p.proof(key, 'daemon', port, hostChallenge, daemonChallenge))) return ws.close(4401);
          state.daemonProven = true;
          state.ticketKey = p.ticketKey(key, port, daemonChallenge, hostChallenge);
          ws.send(JSON.stringify({ type: 'ready' }));
          // A pty host that hangs: it reads nothing more, so a close frame is never answered.
          if (deafAfterReady) ws._socket.pause();
        } else if (typeof message.id === 'number') {
          ws.send(JSON.stringify({ id: message.id, ...(onRequest ? onRequest(message) : { ok: true, result: {} }) }));
        }
      });
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({
    port: server.address().port, state, close: () => { for (const ws of wss.clients) ws.terminate(); wss.close(); server.close(); }
  })));
}

test('control: the daemon proves itself only after the pty host did, sends no Origin, and both sides derive the same ticket key', async () => {
  const key = randomBytes(32);
  const host = await standIn(key, { onRequest: () => ({ ok: false, error: 'too many terminals' }) });
  try {
    const daemon = await client.PtyHostClient.connect({ port: host.port, key, daemonPort: 8790 });
    assert.equal(host.state.daemonProven, true);
    assert.deepEqual(host.state.origins, [undefined], 'no Origin header on /control');
    const ticket = daemon.ticket({ terminal: 't1', tab: 'tab', session: 's' });
    assert.equal(p.checkTicket([host.state.ticketKey], ticket, 't1', new p.NonceBook()).ok, true, 'the pty host accepts the daemon\'s ticket');
    await assert.rejects(daemon.request('open', { options: { name: 'x', shellPath: 'x' } }), /too many terminals/, 'a refused request rejects with the pty host\'s error');
    await daemon.close();
  } finally { host.close(); }
});

test('control: a pty host with another key or a wrong proof is refused, and the daemon sends no proof of its own', async () => {
  for (const options of [{ key: randomBytes(32) }, { wrongProof: true }]) {
    const key = randomBytes(32);
    const host = await standIn(options.key ?? key, options);
    try {
      await assert.rejects(client.PtyHostClient.connect({ port: host.port, key, daemonPort: 8790 }), client.PtyHostProofError);
      assert.deepEqual(host.state.received, ['hello'], 'no prove message');
      assert.equal(host.state.daemonProven, false);
    } finally { host.close(); }
  }
});

test('control: another protocol version is refused by the daemon, whether the pty host says so or answers in it', async () => {
  const key = randomBytes(32);
  for (const options of [{ protocol: p.ptyProtocolVersion + 1 }, { protocol: p.ptyProtocolVersion + 1, protocolError: true }]) {
    const host = await standIn(key, options);
    try {
      const error = await client.PtyHostClient.connect({ port: host.port, key, daemonPort: 8790 }).then(() => undefined, e => e);
      assert.ok(error instanceof client.PtyHostProtocolError, String(error));
      assert.equal(error.protocol, p.ptyProtocolVersion + 1);
      assert.match(error.message, new RegExp(`protocol ${p.ptyProtocolVersion + 1}; this daemon speaks ${p.ptyProtocolVersion}`));
      assert.deepEqual(host.state.received, ['hello'], 'no prove message');
    } finally { host.close(); }
  }
});

test('review LOW: closing the control connection to a pty host that does not answer the close frame ends within about 2 seconds', { timeout: 60_000 }, async () => {
  const key = randomBytes(32);
  const host = await standIn(key, { deafAfterReady: true });
  try {
    const daemon = await client.PtyHostClient.connect({ port: host.port, key, daemonPort: 8790 });
    const started = Date.now();
    await daemon.close();
    const took = Date.now() - started;
    assert.ok(took < 4_000, `close took ${took} ms`);
    assert.equal(daemon.connected, false);
  } finally { host.close(); }
});
