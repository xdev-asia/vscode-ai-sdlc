const assert = require('node:assert/strict');
const { existsSync, mkdtempSync, rmSync } = require('node:fs');
const { request } = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test, describe } = require('node:test');
const { runCli } = require('../dist/daemon/cli.js');
const { chooseDataFolder, standaloneDataFolder, extensionDataFolders } = require('../dist/daemon/paths.js');
const { startDaemon } = require('../dist/daemon/main.js');

// `xdev-ai` start, stop, open, status (spec parts 3.10 and 3.11); the data folder (part 3.7, reviewer: shared with
// the extension by default).

function io(extra = {}) {
  const record = { out: '', err: '', opened: [], spawned: 0 };
  return Object.assign(record, {
    out(text) { record.out += text; }, err(text) { record.err += text; }, openUrl(url) { record.opened.push(url); },
    environment: { platform: process.platform, env: {}, home: tmpdir(), exists: () => false }, timeoutMs: 3000,
  }, extra);
}

function trade(port, code) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify({ code });
    const req = request({ host: '127.0.0.1', port, path: '/api/session', method: 'POST', headers: { Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port}`, 'Content-Type': 'application/json', 'Content-Length': data.length } }, res => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end(data);
  });
}

describe('xdev-ai commands', () => {
  test('start runs a detached daemon; status, open, and stop talk to it after it proves itself', async () => {
    const data = mkdtempSync(join(tmpdir(), 'xdev-cli-'));
    try {
      assert.equal(await runCli(['status', '--data', data], io()), 3);
      const started = io();
      assert.equal(await runCli(['start', '--data', data, '--port', '0', '--no-open'], started), 0, started.err);
      assert.match(started.out, /Started the xDev AI daemon on port \d+/);
      assert.deepEqual(started.opened, []);

      const status = io();
      assert.equal(await runCli(['status', '--data', data], status), 0, status.err);
      const port = Number(/127\.0\.0\.1:(\d+)/.exec(status.out)[1]);

      const again = io({ spawnDaemon: () => { again.spawned++; } });
      assert.equal(await runCli(['start', '--data', data], again), 0, again.err);
      assert.equal(again.spawned, 0, 'a running daemon is not started twice');
      assert.equal(again.opened.length, 1);

      const opened = io();
      assert.equal(await runCli(['open', '--data', data], opened), 0, opened.err);
      assert.equal(opened.opened.length, 1);
      const url = new URL(opened.opened[0]);
      assert.equal(url.origin, `http://127.0.0.1:${port}`);
      const code = /^#code=([A-Za-z0-9_-]{43})$/.exec(url.hash)[1];
      assert.ok(!opened.out.includes(code), 'the code is not printed');
      assert.equal(await trade(port, code), 200);
      assert.equal(await trade(port, code), 401);

      const stopped = io();
      assert.equal(await runCli(['stop', '--data', data], stopped), 0, stopped.err);
      for (let i = 0; i < 50 && existsSync(join(data, 'daemon.json')); i++) await new Promise(r => setTimeout(r, 100));
      assert.ok(!existsSync(join(data, 'daemon.json')), 'daemon.json is removed when the daemon stops');
      assert.ok(!existsSync(join(data, 'daemon.lock')));
      assert.equal(await runCli(['status', '--data', data], io()), 3);
      assert.equal(await runCli(['stop', '--data', data], io()), 0);
      assert.equal(await runCli(['open', '--data', data], io()), 3);
    } finally {
      await runCli(['stop', '--data', data], io()).catch(() => undefined);
      rmSync(data, { recursive: true, force: true });
    }
  });

  test('a second daemon on the same data folder is refused while the first runs', async () => {
    const data = mkdtempSync(join(tmpdir(), 'xdev-cli-lock-'));
    const first = await startDaemon({ data, port: 0, log: () => {} });
    try {
      const { writeFileSync } = require('node:fs');
      // The lock of a live process other than this one.
      writeFileSync(join(data, 'daemon.lock'), String(process.ppid));
      await assert.rejects(startDaemon({ data, port: 0, log: () => {} }), /already runs/);
    } finally {
      await first.stop();
      rmSync(data, { recursive: true, force: true });
    }
  });

  test('a busy preferred port falls back to a free one, written to daemon.json', async () => {
    const data = mkdtempSync(join(tmpdir(), 'xdev-cli-port-'));
    const net = require('node:net');
    const blocker = net.createServer();
    await new Promise(resolve => blocker.listen(0, '127.0.0.1', resolve));
    const busy = blocker.address().port;
    const daemon = await startDaemon({ data, port: busy, log: () => {} });
    try {
      assert.notEqual(daemon.port, busy);
      assert.equal(JSON.parse(require('node:fs').readFileSync(join(data, 'daemon.json'), 'utf8')).port, daemon.port);
    } finally {
      await daemon.stop();
      blocker.close();
      rmSync(data, { recursive: true, force: true });
    }
  });

  test('unknown commands and stop --terminals are refused with usage', async () => {
    const out = io();
    assert.equal(await runCli(['launch'], out), 2);
    assert.match(out.err, /Usage: xdev-ai/);
    const terminals = io();
    assert.equal(await runCli(['stop', '--terminals', '--data', tmpdir()], terminals), 2);
    assert.match(terminals.err, /pty host/);
  });
});

describe('data folder', () => {
  const home = process.platform === 'win32' ? 'C:\\Users\\u' : '/home/u';
  const env = process.platform === 'win32' ? { APPDATA: 'C:\\Users\\u\\AppData\\Roaming', LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' } : {};
  const at = (...existing) => ({ platform: process.platform, env, home, exists: path => existing.some(e => path.includes(e)) });

  test('--data wins', () => {
    assert.deepEqual(chooseDataFolder('/x', at(join('Code', 'User'))), { folder: '/x', source: 'option' });
  });

  test('the extension folder is shared by default when one editor has it', () => {
    const choice = chooseDataFolder(undefined, at(join('Code', 'User')));
    assert.equal(choice.source, 'extension');
    assert.ok(choice.folder.endsWith(join('Code', 'User', 'globalStorage', 'xdev-asia.xdev-ai')));
  });

  test('with several editors nothing is picked', () => {
    const choice = chooseDataFolder(undefined, at(join('Code', 'User'), 'Cursor'));
    assert.equal(choice.folder, undefined);
    assert.equal(choice.candidates.length, 2);
  });

  test('without the extension, the daemon\'s own folder', () => {
    assert.deepEqual(chooseDataFolder(undefined, at()), { folder: standaloneDataFolder(at()), source: 'standalone' });
    assert.equal(standaloneDataFolder({ platform: 'win32', env: { LOCALAPPDATA: 'L' }, home: 'H', exists: () => false }), join('L', 'xdev-ai'));
    assert.equal(standaloneDataFolder({ platform: 'darwin', env: {}, home: 'H', exists: () => false }), join('H', 'Library', 'Application Support', 'xdev-ai'));
    assert.equal(standaloneDataFolder({ platform: 'linux', env: { XDG_DATA_HOME: 'X' }, home: 'H', exists: () => false }), join('X', 'xdev-ai'));
    assert.equal(standaloneDataFolder({ platform: 'linux', env: {}, home: 'H', exists: () => false }), join('H', '.local', 'share', 'xdev-ai'));
  });

  test('the extension folders are looked for per platform and editor', () => {
    const all = { exists: () => true };
    assert.equal(extensionDataFolders({ platform: 'linux', env: {}, home: 'H', ...all })[0], join('H', '.config', 'Code', 'User', 'globalStorage', 'xdev-asia.xdev-ai'));
    assert.equal(extensionDataFolders({ platform: 'darwin', env: {}, home: 'H', ...all })[3], join('H', 'Library', 'Application Support', 'Cursor', 'User', 'globalStorage', 'xdev-asia.xdev-ai'));
    assert.equal(extensionDataFolders({ platform: 'win32', env: { APPDATA: 'A' }, home: 'H', ...all })[1], join('A', 'Code - Insiders', 'User', 'globalStorage', 'xdev-asia.xdev-ai'));
  });

  test('the CLI lists the candidates and stops when several editors have the extension', async () => {
    const out = io({ environment: at(join('Code', 'User'), 'VSCodium') });
    assert.equal(await runCli(['status'], out), 2);
    assert.match(out.err, /--data/);
    assert.match(out.err, /VSCodium/);
  });
});
