const assert = require('node:assert/strict');
const { existsSync, mkdtempSync, rmSync } = require('node:fs');
const { request } = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test, describe } = require('node:test');
const { runCli } = require('../dist/daemon/cli.js');
const { chooseDataFolder, standaloneDataFolder, extensionDataFolders } = require('../dist/daemon/paths.js');
const { startDaemon } = require('../dist/daemon/main.js');
const { findPtyHost, processAlive } = require('../dist/daemon/pty-client.js');

// `xdev-ai` start, stop, open, status (spec parts 3.10 and 3.11); the data folder (part 3.7, reviewer: shared with
// the extension by default).

/** What a command printed is in `stdout` and `stderr`; `out` and `err` are the functions the CLI calls, as often as it likes. */
function io(extra = {}) {
  const record = { stdout: '', stderr: '', opened: [], spawned: 0 };
  return Object.assign(record, {
    out(text) { record.stdout += text; }, err(text) { record.stderr += text; }, openUrl(url) { record.opened.push(url); },
    environment: { platform: process.platform, env: {}, home: tmpdir(), exists: () => false },
    // How long a request to the daemon, or the start of a daemon and its pty host, may take: only an upper bound for a loaded machine.
    timeoutMs: 30_000,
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
      assert.equal(await runCli(['start', '--data', data, '--port', '0', '--no-open'], started), 0, started.stderr);
      assert.match(started.stdout, /Started the xDev AI daemon on port \d+/);
      assert.deepEqual(started.opened, []);

      const status = io();
      assert.equal(await runCli(['status', '--data', data], status), 0, status.stderr);
      const port = Number(/127\.0\.0\.1:(\d+)/.exec(status.stdout)[1]);

      const again = io({ spawnDaemon: () => { again.spawned++; } });
      assert.equal(await runCli(['start', '--data', data], again), 0, again.stderr);
      assert.equal(again.spawned, 0, 'a running daemon is not started twice');
      assert.equal(again.opened.length, 1);

      const opened = io();
      assert.equal(await runCli(['open', '--data', data], opened), 0, opened.stderr);
      assert.equal(opened.opened.length, 1);
      const url = new URL(opened.opened[0]);
      assert.equal(url.origin, `http://127.0.0.1:${port}`);
      const code = /^#code=([A-Za-z0-9_-]{43})$/.exec(url.hash)[1];
      assert.ok(!opened.stdout.includes(code), 'the code is not printed');
      assert.equal(await trade(port, code), 200);
      assert.equal(await trade(port, code), 401);

      // The daemon writes daemon.json first and starts the pty host after it, so the host may come a moment after `start` returns.
      let ptyHost = findPtyHost(data);
      for (const end = Date.now() + 30_000; !ptyHost && Date.now() < end;) {
        await new Promise(r => setTimeout(r, 50));
        ptyHost = findPtyHost(data);
      }
      assert.ok(ptyHost, 'the daemon started the pty host');

      const stopped = io();
      assert.equal(await runCli(['stop', '--data', data], stopped), 0, stopped.stderr);
      for (const end = Date.now() + 30_000; (existsSync(join(data, 'daemon.json')) || existsSync(join(data, 'daemon.lock'))) && Date.now() < end;) await new Promise(r => setTimeout(r, 50));
      assert.ok(!existsSync(join(data, 'daemon.json')), 'daemon.json is removed when the daemon stops');
      assert.ok(!existsSync(join(data, 'daemon.lock')));
      assert.ok(processAlive(ptyHost.pid), 'stop leaves the pty host and its terminals running');
      assert.equal(await runCli(['status', '--data', data], io()), 3);
      assert.equal(await runCli(['stop', '--data', data], io()), 0);
      assert.equal(await runCli(['open', '--data', data], io()), 3);

      const terminals = io();
      assert.equal(await runCli(['stop', '--terminals', '--data', data], terminals), 0, terminals.stderr);
      assert.match(terminals.stdout, /Stopped the pty host/);
      assert.ok(!processAlive(ptyHost.pid), 'stop --terminals ends the pty host');
      assert.equal(findPtyHost(data), undefined);
      const none = io();
      assert.equal(await runCli(['stop', '--terminals', '--data', data], none), 0);
      assert.match(none.stdout, /No pty host is running/);
    } finally {
      await runCli(['stop', '--terminals', '--data', data], io()).catch(() => undefined);
      rmSync(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  });

  test('a second daemon on the same data folder is refused while the first runs', async () => {
    const data = mkdtempSync(join(tmpdir(), 'xdev-cli-lock-'));
    const first = await startDaemon({ data, port: 0, log: () => {}, ptyHost: false });
    try {
      const { writeFileSync } = require('node:fs');
      // The lock of a live process other than this one.
      writeFileSync(join(data, 'daemon.lock'), String(process.ppid));
      await assert.rejects(startDaemon({ data, port: 0, log: () => {}, ptyHost: false }), /already runs/);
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
    const daemon = await startDaemon({ data, port: busy, log: () => {}, ptyHost: false });
    try {
      assert.notEqual(daemon.port, busy);
      assert.equal(JSON.parse(require('node:fs').readFileSync(join(data, 'daemon.json'), 'utf8')).port, daemon.port);
    } finally {
      await daemon.stop();
      blocker.close();
      rmSync(data, { recursive: true, force: true });
    }
  });

  test('review LOW: the browser gets the one-time code from a file only this user reads, not from the launcher\'s command line', () => {
    const data = mkdtempSync(join(tmpdir(), 'xdev-cli-launch-'));
    try {
      const { launchFile } = require('../dist/daemon/cli.js');
      const code = 'A'.repeat(43);
      const url = `http://127.0.0.1:8790/#code=${code}`;
      const path = launchFile(data, url);
      assert.ok(!path.includes(code), 'the path the launcher gets has no code');
      assert.ok(path.startsWith(data));
      const html = require('node:fs').readFileSync(path, 'utf8');
      assert.ok(html.includes(`url=${url}`), html);
      assert.doesNotMatch(html, /<script/i, 'a refresh, no script');
      if (process.platform !== 'win32') assert.equal(require('node:fs').statSync(path).mode & 0o777, 0o600);
      else {
        const icacls = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'icacls.exe');
        const entries = require('node:child_process').execFileSync(icacls, [path, '/q'], { encoding: 'utf8' }).replace(path, '').split(/\r?\n/).filter(l => /:\(/.test(l));
        assert.equal(entries.length, 1, entries.join(' | '));
      }
    } finally {
      rmSync(data, { recursive: true, force: true });
    }
  });

  test('unknown commands are refused with usage', async () => {
    const out = io();
    assert.equal(await runCli(['launch'], out), 2);
    assert.match(out.stderr, /Usage: xdev-ai/);
    assert.match(out.stderr, /stop \[--terminals\]/);
  });

  test('an unknown option, with or without a command, prints usage to stderr and exits 2 without starting anything', async () => {
    for (const argv of [['--verison'], ['--data', 'x', '--open'], ['--no-opne'], ['-p', '8790'], ['start', '--prot', '1'], ['stop', '--terminal'], ['status', '--port', '1'], ['open', '--no-open']]) {
      const out = io({ spawnDaemon: () => { out.spawned++; } });
      assert.equal(await runCli(argv, out), 2, argv.join(' '));
      assert.match(out.stderr, /^Unknown option /, argv.join(' '));
      assert.match(out.stderr, /Usage: xdev-ai/);
      assert.equal(out.stdout, '');
      assert.equal(out.spawned, 0);
      assert.deepEqual(out.opened, []);
    }
  });

  test('an option that takes a value refuses to go without one', async () => {
    for (const argv of [['--data'], ['--port'], ['start', '--data', '--no-open']]) {
      const out = io({ spawnDaemon: () => { out.spawned++; } });
      assert.equal(await runCli(argv, out), 2, argv.join(' '));
      assert.match(out.stderr, /needs a value/);
      assert.equal(out.spawned, 0);
    }
  });

  test('--version prints the version of the package and exits 0', async () => {
    const out = io({ spawnDaemon: () => { out.spawned++; } });
    assert.equal(await runCli(['--version'], out), 0);
    assert.equal(out.stdout, `${require('../package.json').version}\n`);
    assert.equal(out.spawned, 0);
    assert.deepEqual(out.opened, []);
  });

  test('help prints usage and exits 0', async () => {
    const out = io();
    assert.equal(await runCli(['--help'], out), 0);
    assert.match(out.stdout, /Usage: xdev-ai/);
    assert.deepEqual(out.opened, []);
  });

  test('no command (npx @xdev-asia/ai-web) starts the daemon when none runs and opens the page; an option alone does the same', async () => {
    const data = mkdtempSync(join(tmpdir(), 'xdev-cli-'));
    try {
      const first = io();
      assert.equal(await runCli(['--data', data, '--port', '0'], first), 0, first.stderr);
      assert.match(first.stdout, /Started the xDev AI daemon on port \d+/);
      assert.equal(first.opened.length, 1, 'the page is opened');
      assert.match(first.opened[0], /^http:\/\/127\.0\.0\.1:\d+\/#code=/);

      const second = io({ spawnDaemon: () => { second.spawned++; } });
      assert.equal(await runCli(['--data', data], second), 0, second.stderr);
      assert.equal(second.spawned, 0, 'a running daemon is not started twice');
      assert.equal(second.opened.length, 1);
    } finally {
      await runCli(['stop', '--data', data], io()).catch(() => undefined);
      await runCli(['stop', '--terminals', '--data', data], io()).catch(() => undefined);
      rmSync(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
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
    assert.match(out.stderr, /--data/);
    assert.match(out.stderr, /VSCodium/);
  });
});
