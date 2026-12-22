const assert = require('node:assert/strict');
const { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { request } = require('node:http');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { test, describe } = require('node:test');
const { runCli } = require('../dist/daemon/cli.js');
const { chooseDataFolder, standaloneDataFolder, extensionDataFolders } = require('../dist/daemon/paths.js');
const { startDaemon } = require('../dist/daemon/main.js');
const { findPtyHost, processAlive } = require('../dist/daemon/pty-client.js');

// `xdev-ai` start, stop, open, status (spec parts 3.10 and 3.11); the data folder (part 3.7, reviewer: shared with
// the extension by default).

const desktop = { platform: process.platform, env: { DISPLAY: ':0' }, home: tmpdir(), exists: () => false };

/** What a command printed is in `stdout` and `stderr`; `out` and `err` are the functions the CLI calls, as often as it likes. */
function io(extra = {}) {
  const record = { stdout: '', stderr: '', opened: [], spawned: 0 };
  return Object.assign(record, {
    out(text) { record.stdout += text; }, err(text) { record.stderr += text; }, openUrl(url) { record.opened.push(url); },
    // A desktop: on Linux a page opens only where there is a display.
    environment: desktop,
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

/** The pty host of a daemon that just started: it comes a moment after `start` returns, since daemon.json is written first. */
async function ptyHostOf(data) {
  for (const end = Date.now() + 30_000; Date.now() < end; await new Promise(r => setTimeout(r, 50))) {
    const host = findPtyHost(data);
    if (host) return host;
  }
  return undefined;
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

      const ptyHost = await ptyHostOf(data);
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

  test('W0 check 1: open --print prints one address with a code that is good once, and opens nothing', async () => {
    const data = mkdtempSync(join(tmpdir(), 'xdev-cli-print-'));
    try {
      assert.equal(await runCli(['open', '--print', '--data', data], io()), 3, 'no daemon runs');
      const daemon = await startDaemon({ data, port: 0, log: () => {}, ptyHost: false });
      const out = io({ environment: { ...desktop, platform: 'linux', env: {} } });
      assert.equal(await runCli(['open', '--print', '--data', data], out), 0, out.stderr);
      const [, port, code] = /^http:\/\/127\.0\.0\.1:(\d+)\/#code=([A-Za-z0-9_-]{43})\n$/.exec(out.stdout);
      assert.equal(Number(port), daemon.port);
      assert.match(out.stderr, /once.*60 seconds/);
      assert.deepEqual(out.opened, []);
      assert.ok(!existsSync(join(data, 'open.html')), 'the code is in no file');
      assert.equal(await trade(daemon.port, code), 200);
      assert.equal(await trade(daemon.port, code), 401);
      await daemon.stop();
    } finally {
      await runCli(['stop', '--data', data], io()).catch(() => undefined);
      rmSync(data, { recursive: true, force: true });
    }
  });

  test('W0 check 2: on Linux without a display, start and open open nothing, print no code, and name open --print', async () => {
    const data = mkdtempSync(join(tmpdir(), 'xdev-cli-server-'));
    const daemon = await startDaemon({ data, port: 0, log: () => {}, ptyHost: false });
    try {
      for (const command of ['start', 'open']) {
        const run = async (platform, env) => {
          const out = io({ environment: { ...desktop, platform, env } });
          assert.equal(await runCli([command, '--data', data], out), 0, out.stderr);
          return out;
        };
        const server = await run('linux', {});
        assert.deepEqual(server.opened, [], command);
        assert.ok(server.stdout.includes(`xdev-ai open --print --data '${data}'`) || process.platform === 'win32', server.stdout);
        assert.match(server.stdout, /xdev-ai open --print --data .*xdev-ai status --data /);
        assert.doesNotMatch(server.stdout + server.stderr, /#code=|Opened/);
        for (const [platform, env] of [['linux', { DISPLAY: ':0' }], ['linux', { WAYLAND_DISPLAY: 'wayland-0' }], ['darwin', {}], ['win32', {}]]) {
          assert.equal((await run(platform, env)).opened.length, 1, `${command} ${platform} ${Object.keys(env)}`);
        }
      }
      const silent = io({ environment: { ...desktop, platform: 'linux', env: {} } });
      assert.equal(await runCli(['start', '--no-open', '--data', data], silent), 0);
      assert.equal(silent.stdout, '', '--no-open asks for nothing, so nothing is said');

      // daemon.json of a daemon that was killed: its port answers nothing.
      const info = readFileSync(join(data, 'daemon.json'), 'utf8');
      await daemon.stop();
      writeFileSync(join(data, 'daemon.json'), info);
      const gone = io({ environment: { ...desktop, platform: 'linux', env: {} } });
      assert.notEqual(await runCli(['open', '--data', data], gone), 0);
      assert.equal(gone.stdout, '', 'nothing runs there, so it does not say that it does');
    } finally {
      await daemon.stop();
      rmSync(data, { recursive: true, force: true });
    }
  });

  test('W0: status names the terminals\' port, the ssh command, and what to do about the port', () => {
    const { statusLines } = require('../dist/daemon/cli.js');
    const lines = status => statusLines({ port: 8790, ...status }).join('\n');
    const ssh = 'ssh -N -L 8790:127.0.0.1:8790 -L 8791:127.0.0.1:8791 <user>@<server>';
    const fixed = lines({ ptyPort: 8791, terminalPort: 8791, terminalsProblem: null });
    assert.match(fixed, /^Terminals: port 8791\.$/m);
    assert.ok(fixed.includes(ssh), fixed);
    assert.doesNotMatch(fixed, /xdevAi\.web\.terminalPort/, 'nothing to do');
    const free = lines({ ptyPort: 8791, terminalPort: 0, terminalsProblem: null });
    assert.ok(free.includes(ssh), free);
    assert.match(free, /changes[^]*xdevAi\.web\.terminalPort/);
    assert.match(lines({ ptyPort: 5000, terminalPort: 8791, terminalsProblem: null }), /xdevAi\.web\.terminalPort is 8791[^]*stop --terminals/);
    const failed = lines({ ptyPort: null, terminalPort: 8791, terminalsProblem: 'listen EADDRINUSE: address already in use 127.0.0.1:8791' });
    assert.match(failed, /^Terminals: not available: listen EADDRINUSE.*8791/m);
    assert.match(failed, /tries again when you open the Terminals page/);
    assert.ok(failed.includes(ssh), 'the page works, and the terminals come to that port');
    const starting = lines({ ptyPort: null, terminalPort: 0, terminalsProblem: null });
    assert.match(starting, /^Terminals: starting\.$/m);
    assert.ok(starting.includes('ssh -N -L 8790:127.0.0.1:8790 <user>@<server>'), starting);
    assert.match(starting, /xdev-ai status again/);
    assert.equal(lines({ ptyPort: null, terminalPort: 8790, terminalsProblem: 'x' }).match(/-L /g).length, 1, 'the daemon\'s own port is forwarded once');
    assert.match(lines({ ptyPort: 5000, terminalPort: 0, terminalsProblem: null, terminalPortProblem: 'the setting is wrong.' }), /the setting is wrong\./);
    assert.match(free, /and xdev-ai start\./, 'the default port is not named');
    const quoted = process.platform === 'win32' ? '"/a b"' : "'/a b'";
    const other = statusLines({ port: 9000, ptyPort: 5000, terminalPort: 8791, terminalsProblem: null }, '/a b').join('\n');
    assert.ok(other.includes(`xdev-ai stop --terminals --data ${quoted} `), other);
    assert.ok(other.includes(`xdev-ai start --port 9000 --data ${quoted}.`), other);
    assert.equal(lines({}), '', 'an older daemon says nothing about its terminals');
  });

  test('W0: status warns when others may read the data folder, and import-settings makes it for its owner only', { skip: process.platform === 'win32' && 'modes are POSIX only' }, async () => {
    const { chmodSync, statSync } = require('node:fs');
    const folder = mkdtempSync(join(tmpdir(), 'xdev-cli-mode-'));
    const data = join(folder, 'data');
    const before = process.umask(0o022);
    let daemon;
    try {
      const mode = path => statSync(path).mode & 0o777;
      assert.equal(await runCli(['import-settings', join(folder, 'missing.json'), '--data', data], io()), 1);
      assert.ok(!existsSync(data), 'an import that fails makes no folder');
      writeFileSync(join(folder, 'settings.json'), '{ "xdevAi.web.terminalPort": 0 }');
      assert.equal(await runCli(['import-settings', join(folder, 'settings.json'), '--data', data], io()), 0);
      assert.equal(mode(data), 0o700);

      // The way of `xdev-ai start`: the daemon's own process makes the folder.
      const started = join(folder, 'parent', 'started');
      assert.equal(await runCli(['start', '--no-open', '--port', '0', '--data', started], io()), 0);
      await ptyHostOf(started);
      assert.equal(await runCli(['stop', '--terminals', '--data', started], io()), 0);
      assert.deepEqual([mode(started), mode(join(folder, 'parent'))], [0o700, 0o755], 'only the data folder itself is closed');

      daemon = await startDaemon({ data, port: 0, log: () => {}, ptyHost: false });
      const closed = io();
      assert.equal(await runCli(['status', '--data', data], closed), 0);
      assert.doesNotMatch(closed.stdout, /chmod/);
      for (const others of [0o755, 0o750, 0o701]) {
        chmodSync(data, others);
        const open = io();
        assert.equal(await runCli(['status', '--data', data], open), 0);
        assert.ok(open.stdout.includes(`chmod 700 '${data}'`), `${others.toString(8)}: ${open.stdout}`);
      }
    } finally {
      process.umask(before);
      await daemon?.stop();
      rmSync(folder, { recursive: true, force: true });
    }
  });

  test('stop --terminals leaves no pty host, right after a start and while another stop is under way', { timeout: 120_000 }, async () => {
    for (const first of [[], ['stop']]) {
      const data = mkdtempSync(join(tmpdir(), 'xdev-cli-stop-'));
      try {
        assert.equal(await runCli(['start', '--no-open', '--port', '0', '--data', data], io()), 0);
        if (first.length) assert.equal(await runCli([...first, '--data', data], io()), 0);
        const out = io();
        assert.equal(await runCli(['stop', '--terminals', '--data', data], out), 0, out.stderr);
        await new Promise(r => setTimeout(r, 1_500));
        assert.equal(findPtyHost(data), undefined, `none came later (${out.stdout})`);
      } finally {
        await runCli(['stop', '--terminals', '--data', data], io()).catch(() => undefined);
        rmSync(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      }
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

  test('the extension\'s folder under code-server is found, after the editors', () => {
    const last = e => extensionDataFolders({ home: 'H', exists: () => true, ...e }).at(-1);
    const storage = join('code-server', 'User', 'globalStorage', 'xdev-asia.xdev-ai');
    assert.equal(last({ platform: 'linux', env: {} }), join('H', '.local', 'share', storage));
    assert.equal(last({ platform: 'linux', env: { XDG_DATA_HOME: 'X' } }), join('X', storage));
    assert.equal(last({ platform: 'darwin', env: {} }), join('H', '.local', 'share', storage));
    const windows = extensionDataFolders({ platform: 'win32', env: { APPDATA: 'A' }, home: 'H', exists: () => true });
    assert.equal(windows.length, 4);
    assert.ok(windows.every(folder => !folder.includes('code-server')), windows.join(' | '));

    const on = (...names) => ({ platform: 'linux', env: {}, home: 'H', exists: path => names.some(name => path.includes(join(name, 'User'))) });
    assert.deepEqual(chooseDataFolder(undefined, on('code-server')), { folder: join('H', '.local', 'share', storage), source: 'extension' });
    const several = chooseDataFolder(undefined, on('Code', 'code-server'));
    assert.equal(several.folder, undefined);
    assert.equal(several.candidates.length, 2);
  });

  test('a relative --data names the same folder for every process', async () => {
    const out = io();
    assert.equal(await runCli(['status', '--data', 'no-such-folder'], out), 3);
    assert.ok(out.stdout.includes(resolve('no-such-folder')), out.stdout);
  });

  test('when the extension\'s folder is taken and the daemon was used with its own before, a command that finds no daemon says so', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'xdev-cli-own-'));
    try {
      const at = (...names) => ({ platform: 'linux', env: {}, home: folder, exists: path => names.some(name => path.includes(name)) });
      const own = join(folder, '.local', 'share', 'xdev-ai');
      for (const command of ['status', 'open', 'stop']) {
        const both = io({ environment: at('code-server', join('xdev-ai', 'daemon.key')) });
        await runCli([command], both);
        assert.ok(both.stderr.includes('--data') && both.stderr.includes(own), `${command}: ${both.stderr}`);
        const one = io({ environment: at('code-server') });
        await runCli([command], one);
        assert.ok(!one.stderr.includes(own), `${command}: ${one.stderr}`);
      }
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  test('the CLI lists the candidates and stops when several editors have the extension', async () => {
    const out = io({ environment: at(join('Code', 'User'), 'VSCodium') });
    assert.equal(await runCli(['status'], out), 2);
    assert.match(out.stderr, /--data/);
    assert.match(out.stderr, /VSCodium/);
  });
});
