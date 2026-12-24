const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { createServer } = require('node:http');
const net = require('node:net');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { randomBytes } = require('node:crypto');
const { test, describe, before, after } = require('node:test');
const { startDaemon } = require('../dist/daemon/main.js');
const { runCli, provenRequest } = require('../dist/daemon/cli.js');
const { proof, token } = require('../dist/daemon/auth.js');

// Spec part 3.10 "Proving the daemon before a code is given out", phase 1 check 2, follow-up S6.

function io() {
  const record = { out: '', err: '', opened: [] };
  return Object.assign(record, {
    out(text) { record.out += text; }, err(text) { record.err += text; }, openUrl(url) { record.opened.push(url); },
    environment: { platform: process.platform, env: {}, home: tmpdir(), exists: () => false }, timeoutMs: 2000,
  });
}

/** A program that holds the port and answers /local/hello with a proof made from another key. */
function squatter(answer) {
  const seen = [];
  const server = createServer((req, res) => {
    seen.push(req.url);
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      const reply = answer(body, server.address().port);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(reply));
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, seen, port: server.address().port })));
}

describe('xdev-ai open against a program that is not the daemon (check 1.2)', () => {
  const answers = {
    'a proof made with another key': (body, port) => { const c = token(); return { challenge: c, proof: proof(randomBytes(32), 'daemon', port, body.challenge, c) }; },
    'a random proof': () => ({ challenge: token(), proof: token() }),
    'no proof': () => ({ challenge: token() }),
    'the client proof echoed back': body => ({ challenge: body.challenge, proof: body.challenge }),
  };
  for (const [name, answer] of Object.entries(answers)) {
    test(`with ${name}, open refuses and opens nothing`, async () => {
      const data = mkdtempSync(join(tmpdir(), 'xdev-squat-'));
      const fake = await squatter(answer);
      try {
        writeFileSync(join(data, 'daemon.key'), randomBytes(32));
        writeFileSync(join(data, 'daemon.json'), JSON.stringify({ pid: process.pid, port: fake.port, version: 'x', startedAt: '' }));
        // With a display, and on a server without one, where `open` only says where the daemon is: it may not say so of this program.
        for (const env of [{ DISPLAY: ':0' }, {}]) {
          fake.seen.length = 0;
          const out = Object.assign(io(), { environment: { platform: 'linux', env, home: tmpdir(), exists: () => false } });
          assert.equal(await runCli(['open', '--data', data], out), 1);
          assert.deepEqual(out.opened, []);
          assert.match(out.err, new RegExp(`Something else holds port ${fake.port}`));
          assert.deepEqual(fake.seen, ['/local/hello'], 'no request for a code was sent');
        }
      } finally {
        fake.server.close();
        rmSync(data, { recursive: true, force: true });
      }
    });
  }
});

/**
 * Tries to bind a second listening socket on the daemon's port and reports `BOUND` or `REFUSED <reason>`. On Windows
 * the socket is made by .NET in PowerShell with SO_REUSEADDR set, which Node cannot set: a second Node listener on
 * default options proves nothing there (follow-up S6). Elsewhere Node's own listener, which sets SO_REUSEADDR on
 * POSIX, with SO_REUSEPORT when asked. A bound socket is held until `release()`.
 */
function bindBeside(port, { address, reuseAddress = false, reusePort = false }) {
  if (process.platform === 'win32') {
    const script = [
      '$s = New-Object System.Net.Sockets.Socket([System.Net.Sockets.AddressFamily]::InterNetwork, [System.Net.Sockets.SocketType]::Stream, [System.Net.Sockets.ProtocolType]::Tcp)',
      'if ($env:SQUAT_REUSE -eq "1") { $s.SetSocketOption([System.Net.Sockets.SocketOptionLevel]::Socket, [System.Net.Sockets.SocketOptionName]::ReuseAddress, $true) }',
      'try { $s.Bind((New-Object System.Net.IPEndPoint([System.Net.IPAddress]::Parse($env:SQUAT_ADDRESS), [int]$env:SQUAT_PORT))); $s.Listen(8); [Console]::Out.WriteLine("BOUND"); [Console]::Out.Flush(); [Console]::In.ReadLine() | Out-Null }',
      'catch { $e = $_.Exception; while ($e.InnerException) { $e = $e.InnerException }; [Console]::Out.WriteLine("REFUSED " + $e.SocketErrorCode) }',
      'finally { $s.Close() }',
    ].join('\n');
    const shell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const child = spawn(shell, ['-NoProfile', '-NonInteractive', '-Command', script], {
      env: { ...process.env, SQUAT_ADDRESS: address, SQUAT_PORT: String(port), SQUAT_REUSE: reuseAddress ? '1' : '0' }, windowsHide: true,
    });
    return new Promise((resolve, reject) => {
      let text = '';
      child.on('error', reject);
      child.stdout.on('data', chunk => {
        text += chunk;
        const line = text.split(/\r?\n/)[0];
        if (text.includes('\n')) resolve({ result: line.trim(), release: () => new Promise(done => { child.on('exit', done); child.stdin.end('\n'); }) });
      });
      child.on('exit', () => resolve({ result: text.trim() || 'NO OUTPUT', release: async () => {} }));
    });
  }
  return new Promise(resolve => {
    const server = net.createServer();
    server.once('error', error => resolve({ result: `REFUSED ${error.code}`, release: async () => {} }));
    server.listen({ host: address, port, ...(reusePort ? { reusePort: true } : {}) }, () => resolve({ result: 'BOUND', release: () => new Promise(done => server.close(done)) }));
  });
}

describe('a second listener beside the daemon (check 1.2, follow-up S6)', () => {
  let data, daemon, key;
  before(async () => {
    data = mkdtempSync(join(tmpdir(), 'xdev-squat-daemon-'));
    daemon = await startDaemon({ data, port: 0, log: () => {}, ptyHost: false });
    key = require('node:fs').readFileSync(join(data, 'daemon.key'));
  });
  after(async () => { await daemon.stop(); rmSync(data, { recursive: true, force: true }); });

  /** True when every one of several connections to 127.0.0.1:<P> still reaches the daemon and it proves itself. */
  async function daemonStillAnswers() {
    for (let i = 0; i < 6; i++) {
      try { await provenRequest(daemon.port, key, 'status', 1500); } catch { return false; }
    }
    return true;
  }

  test('a second Node listener on 127.0.0.1:<P> with default options fails (baseline only)', async () => {
    const result = await new Promise(resolve => {
      const server = net.createServer();
      server.once('error', error => resolve(error.code));
      server.listen(daemon.port, '127.0.0.1', () => { server.close(); resolve('BOUND'); });
    });
    assert.equal(result, 'EADDRINUSE');
  });

  const cases = process.platform === 'win32'
    ? [
      { name: 'SO_REUSEADDR on 127.0.0.1', address: '127.0.0.1', reuseAddress: true, mustFail: true },
      { name: 'no option on 127.0.0.1', address: '127.0.0.1', mustFail: true },
      { name: 'SO_REUSEADDR on the wildcard address', address: '0.0.0.0', reuseAddress: true },
      { name: 'no option on the wildcard address', address: '0.0.0.0' },
    ]
    : [
      { name: 'SO_REUSEPORT on 127.0.0.1', address: '127.0.0.1', reusePort: true, mustFail: true },
      { name: 'the wildcard address', address: '0.0.0.0' },
    ];
  for (const c of cases) {
    test(`a socket with ${c.name} cannot take the daemon's connections`, async t => {
      const attempt = await bindBeside(daemon.port, c);
      try {
        t.diagnostic(`${c.name}: ${attempt.result}`);
        if (c.mustFail) assert.match(attempt.result, /^REFUSED /, `${c.name} bound beside the daemon`);
        else if (attempt.result === 'BOUND') assert.ok(await daemonStillAnswers(), `${c.name} took connections meant for the daemon`);
        else assert.match(attempt.result, /^REFUSED /);
      } finally { await attempt.release(); }
      assert.ok(await daemonStillAnswers());
    });
  }
});
