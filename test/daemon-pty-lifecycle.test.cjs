// The pty host as its own detached process (docs/specs/2026-12-12-standalone-web-design.md, parts 3.5 and 3.10): it outlives
// the daemon, a new daemon finds it by ptyhost.json and lists its terminals (check 8), a stale ptyhost.json is replaced, a
// program on the recorded port that cannot prove itself is refused, and after the pty host ends the records reopen each
// provider's session (check 8).
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const { randomBytes, randomUUID } = require('node:crypto');
const { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { WebSocketServer } = require('ws');

const harness = require(join(__dirname, '..', 'e2e', 'pty-harness.cjs'));
const { waitUntil, client, protocol, cli, dist, daemonPort } = harness;
const { terminalLaunch } = require(join(__dirname, '..', 'dist', 'terminal-launch.js'));
const { readOpenTerminals, sessionArguments } = require(join(__dirname, '..', 'dist', 'terminal-restore.js'));

// The library the daemon's loader picks (@lydell/node-pty, then node-pty).
const skip = harness.ptyLibrary().skip ?? false;

const script = join(dist, 'pty-host-main.js');

function dataFolder() {
  const data = mkdtempSync(join(tmpdir(), 'xdev-ptyhost-'));
  const key = randomBytes(32);
  writeFileSync(join(data, protocol.daemonKeyFile), key, { mode: 0o600 });
  return { data, key };
}

/** Best effort: on Windows a CLI that is still ending keeps its folder (node-pty's kill can take up to 5 s). */
function remove(folder) {
  try {
    rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {
    // Left in the temporary folder.
  }
}

function stop(pid) {
  try {
    process.kill(pid);
  } catch {
    // Gone.
  }
}

test('the pty host outlives the daemon; a new daemon finds it, lists its three terminals, and a tab attaches; when the pty host dies they end with reason shutdown', { skip, timeout: 90_000 }, async () => {
  const { data, key } = dataFolder();
  let started;
  try {
    // A daemon that starts the pty host, opens three terminals, and ends.
    const output = execFileSync(process.execPath, [join(__dirname, '..', 'e2e', 'pty-harness.cjs'), 'daemon', data, '3'], { encoding: 'utf8', timeout: 60_000, windowsHide: true });
    started = JSON.parse(output.trim().split(/\r?\n/).at(-1));
    assert.equal(started.terminals.length, 3);
    assert.ok(client.processAlive(started.pid), 'the pty host runs after the daemon ended');
    assert.deepEqual(client.findPtyHost(data), { pid: started.pid, port: started.port, protocol: protocol.ptyProtocolVersion });
    const record = JSON.parse(readFileSync(join(data, protocol.ptyHostFile), 'utf8'));
    assert.equal(record.pid, started.pid);

    const daemon = await client.ensurePtyHost({ dataFolder: data, key, daemonPort, script });
    assert.equal(daemon.pid, started.pid, 'the new daemon connects to the running pty host, it starts none');
    const terminals = new client.PtyTerminals(daemon);
    await terminals.sync();
    assert.deepEqual(terminals.list().map(handle => handle.id).sort(), [...started.terminals].sort());
    assert.equal(terminals.envOf(started.terminals[1]).CLAUDE_CONFIG_DIR, join(data, 'account-1'));
    const tab = await harness.Tab.open({ port: daemon.port, terminal: started.terminals[0], ticket: daemon.ticket({ terminal: started.terminals[0], tab: 't', session: 's' }) });
    await tab.waitFor('argv ["terminal-0"]');
    tab.input('ok');
    await waitUntil(async () => (await tab.text()).includes('got 6f6b') || (await tab.text()).includes('got 6f'), 10_000, 'input after the daemon restart');

    const closed = [];
    terminals.onDidClose(event => closed.push(event));
    process.kill(started.pid); // the pty host crashes: no goodbye
    await waitUntil(() => closed.length === 3, 15_000, 'three closed');
    assert.deepEqual(closed.map(event => event.exit.reason), ['shutdown', 'shutdown', 'shutdown']);
    assert.equal(client.findPtyHost(data), undefined, 'its ptyhost.json is stale and removed');
    assert.equal(existsSync(join(data, protocol.ptyHostFile)), false);
  } finally {
    if (started) stop(started.pid);
    remove(data);
  }
});

test('a stale ptyhost.json is replaced by a new pty host; a second one does not start beside it; shutdown ends its terminals with reason shutdown and removes the file', { skip, timeout: 60_000 }, async () => {
  const { data, key } = dataFolder();
  let pid;
  try {
    const gone = spawnSync(process.execPath, ['-e', ''], { windowsHide: true }).pid;
    writeFileSync(join(data, protocol.ptyHostFile), JSON.stringify({ pid: gone, port: 1, protocol: 1 }));
    const daemon = await client.ensurePtyHost({ dataFolder: data, key, daemonPort, script });
    pid = daemon.pid;
    assert.notEqual(pid, gone);
    assert.equal(client.findPtyHost(data).pid, pid);
    const { runPtyHost } = require(join(dist, 'pty-host-main.js'));
    await assert.rejects(runPtyHost(['--data', data]), /already serves/);
    const info = await daemon.request('open', { options: harness.cliOptions('echo') });
    const events = [];
    daemon.on('event', event => events.push(event));
    await daemon.request('shutdown');
    await waitUntil(() => !client.processAlive(pid), 15_000, 'the pty host ends');
    assert.deepEqual(events.filter(event => event.event === 'closed'), [{ event: 'closed', terminal: info.id, exit: { reason: 'shutdown' } }]);
    assert.equal(existsSync(join(data, protocol.ptyHostFile)), false, 'ptyhost.json removed');
  } finally {
    if (pid) stop(pid);
    remove(data);
  }
});

test('a live program on the recorded port that cannot prove itself is refused and not replaced (the squatter of port Q)', async () => {
  const { data, key } = dataFolder();
  const squatter = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  try {
    await new Promise(resolve => squatter.once('listening', resolve));
    squatter.on('connection', ws => ws.on('message', () => ws.send(JSON.stringify({ type: 'hello', protocol: 1, challenge: randomBytes(32).toString('base64'), proof: randomBytes(32).toString('base64') }))));
    const record = JSON.stringify({ pid: process.pid, port: squatter.address().port, protocol: 1 });
    writeFileSync(join(data, protocol.ptyHostFile), record);
    await assert.rejects(client.ensurePtyHost({ dataFolder: data, key, daemonPort, script }), client.PtyHostProofError);
    assert.equal(readFileSync(join(data, protocol.ptyHostFile), 'utf8'), record, 'no pty host was started over it');
  } finally {
    squatter.close();
    remove(data);
  }
});

test('review HIGH 1: a pty host that does not finish the handshake in time, or answers the upgrade with another status, is kept: ensurePtyHost fails and starts none', { timeout: 60_000 }, async () => {
  const { data, key } = dataFolder();
  const { createServer } = require('node:http');
  // Accepts the WebSocket and never answers the hello: a busy pty host.
  const silent = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  // Answers the upgrade with 500.
  const failing = createServer((_request, response) => { response.statusCode = 500; response.end(); });
  failing.on('upgrade', (_request, socket) => socket.end('HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\n\r\n'));
  try {
    await new Promise(resolve => silent.once('listening', resolve));
    await new Promise(resolve => failing.listen(0, '127.0.0.1', resolve));
    for (const port of [silent.address().port, failing.address().port]) {
      const record = JSON.stringify({ pid: process.pid, port, protocol: 1 });
      writeFileSync(join(data, protocol.ptyHostFile), record);
      await assert.rejects(client.ensurePtyHost({ dataFolder: data, key, daemonPort, script, timeoutMs: 500 }));
      assert.equal(readFileSync(join(data, protocol.ptyHostFile), 'utf8'), record, `ptyhost.json naming port ${port} is kept and no pty host was started over it`);
    }
  } finally {
    silent.close();
    failing.close();
    remove(data);
  }
});

test('review HIGH 1: nothing listening on the recorded port of a live pid (ECONNREFUSED) replaces ptyhost.json with a new pty host started outside the data folder', { skip, timeout: 60_000 }, async () => {
  const { data, key } = dataFolder();
  let pid;
  try {
    const closed = require('node:net').createServer();
    await new Promise(resolve => closed.listen(0, '127.0.0.1', resolve));
    const port = closed.address().port;
    await new Promise(resolve => closed.close(resolve));
    writeFileSync(join(data, protocol.ptyHostFile), JSON.stringify({ pid: process.pid, port, protocol: 1 }));
    const daemon = await client.ensurePtyHost({ dataFolder: data, key, daemonPort, script });
    pid = daemon.pid;
    assert.notEqual(pid, process.pid);
    assert.equal(client.findPtyHost(data).pid, pid);
    // review LOW: the pty host's working folder is not the data folder, so the folder can be moved or removed (Windows locks a cwd).
    if (process.platform === 'win32') {
      const moved = `${data}-moved`;
      require('node:fs').renameSync(data, moved);
      require('node:fs').renameSync(moved, data);
    }
    await daemon.request('shutdown');
    await waitUntil(() => !client.processAlive(pid), 15_000, 'the pty host ends');
  } finally {
    if (pid) stop(pid);
    remove(data);
  }
});

function standIn(folder, provider) {
  if (process.platform === 'win32') {
    const file = join(folder, `fake-${provider}.cmd`);
    writeFileSync(file, `@"${process.execPath}" "${cli}" echo %*\r\n`);
    return file;
  }
  const file = join(folder, `fake-${provider}`);
  writeFileSync(file, `#!/bin/sh\nexec "${process.execPath}" "${cli}" echo "$@"\n`);
  chmodSync(file, 0o755);
  return file;
}

test('check 8: after the pty host ended, the records reopen Claude with --resume <id>, Codex with resume --last, and Gemini without session arguments', { skip, timeout: 90_000 }, async () => {
  const { data } = dataFolder();
  const h = await harness.startHost();
  try {
    const sessionId = randomUUID();
    const profiles = {
      claude: { provider: 'claude', name: 'A', configDir: join(data, 'claude', 'a') },
      codex: { provider: 'codex', name: 'B', configDir: join(data, 'codex', 'b') },
      gemini: { provider: 'gemini', name: 'C', configDir: join(data, 'gemini', 'c') }
    };
    // A saved Claude conversation, and a Codex session of the account.
    mkdirSync(join(profiles.claude.configDir, 'projects', 'folder'), { recursive: true });
    writeFileSync(join(profiles.claude.configDir, 'projects', 'folder', `${sessionId}.jsonl`), '{}\n');
    mkdirSync(join(profiles.codex.configDir, 'sessions', '2026'), { recursive: true });
    mkdirSync(profiles.gemini.configDir, { recursive: true });
    const records = readOpenTerminals([
      { id: randomUUID(), profileId: `claude:${randomUUID()}`, bypass: false, sessionId },
      { id: randomUUID(), profileId: `codex:${randomUUID()}`, bypass: false },
      { id: randomUUID(), profileId: `gemini:${randomUUID()}`, bypass: false }
    ]);
    const expected = { claude: ['--resume', sessionId], codex: ['-c', 'cli_auth_credentials_store=file', 'resume', '--last'], gemini: [] };
    for (const record of records) {
      const provider = record.profileId.split(':')[0];
      const profile = profiles[provider];
      const args = await sessionArguments(profile, record, true);
      const launch = terminalLaunch({
        profile, action: 'open', platform: process.platform, systemRoot: process.env.SystemRoot, cli: standIn(data, provider), remote: false,
        session: { args, terminalId: record.id }, cwd: data
      });
      const info = await h.daemon.request('open', { options: { ...launch, cols: 120, rows: 24 } });
      assert.equal(info.env.XDEV_AI_TERMINAL_ID, record.id, 'the record\'s id is the terminal\'s stable key');
      const tab = await h.tab(info.id, { cols: 120 });
      await tab.waitFor(`argv ${JSON.stringify(expected[provider])}`, 30_000);
    }
  } finally {
    await h.close();
    remove(data);
  }
});
