const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } = require('node:fs');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test, describe } = require('node:test');
const { runCli } = require('../dist/daemon/cli.js');
const { DaemonRefused, DaemonStartFailed, ensureDaemon, findDaemon, readInfo } = require('../dist/daemon/daemon-start.js');
const { DaemonRuns, startDaemon } = require('../dist/daemon/main.js');
const { proof, token } = require('../dist/daemon/auth.js');
const { findPtyHost } = require('../dist/daemon/pty-client.js');
const { ptyLibrary } = require('../e2e/pty-harness.cjs');

// The start logic of `xdev-ai`, moved out of cli.ts so the desktop app can call it without the CLI
// (docs/specs/2026-12-15-desktop-app-design.md, section 4; checks D4, D5, D6, D20).

const mainScript = join(__dirname, '..', 'dist', 'daemon', 'main.js');

/** Starts the real daemon the way `xdev-ai start` does: node main.js, detached, no stdio. */
function spawnReal(data, port) {
  const args = [mainScript, '--data', data, ...(port === undefined ? [] : ['--port', String(port)])];
  spawn(process.execPath, args, { detached: true, stdio: 'ignore', windowsHide: true }).unref();
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

async function waitFor(check, ms) {
  const end = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value || Date.now() > end) return value;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

const gone = (pid, ms) => waitFor(() => !alive(pid), ms);

async function stopAll(data) {
  const environment = { platform: process.platform, env: {}, home: tmpdir(), exists: () => false };
  const io = { out() {}, err() {}, openUrl() {}, environment, timeoutMs: 30_000 };
  await runCli(['stop', '--terminals', '--data', data], io).catch(() => undefined);
}

describe('ensureDaemon', () => {
  test('D4: a daemon that runs is reused; nothing is spawned', async () => {
    const data = mkdtempSync(join(tmpdir(), 'xdev-start-reuse-'));
    const daemon = await startDaemon({ data, port: 0, log: () => {}, ptyHost: false });
    try {
      let spawned = 0;
      const result = await ensureDaemon({ data, spawnDaemon: () => { spawned++; }, timeoutMs: 5000 });
      assert.equal(result.started, false);
      assert.equal(result.port, daemon.port);
      assert.equal(result.pid, process.pid);
      assert.ok(Buffer.isBuffer(result.key) && result.key.length > 0);
      assert.equal(spawned, 0);
      const found = await findDaemon(data, 5000);
      assert.equal(found.info.port, daemon.port);
      assert.equal(found.status.port, daemon.port);
    } finally {
      await daemon.stop();
      rmSync(data, { recursive: true, force: true });
    }
  });

  test('with no daemon, findDaemon answers nothing and readInfo reads nothing', async () => {
    const data = mkdtempSync(join(tmpdir(), 'xdev-start-none-'));
    try {
      assert.equal(await findDaemon(data, 1000), undefined);
      assert.equal(readInfo(data), undefined);
    } finally {
      rmSync(data, { recursive: true, force: true });
    }
  });

  test('D5: two calls at once on an empty folder end with one daemon, and neither throws', { timeout: 120_000 }, async () => {
    const data = mkdtempSync(join(tmpdir(), 'xdev-start-race-'));
    const started = [];
    try {
      let spawned = 0;
      const hook = (folder, port) => { spawned++; spawnReal(folder, port); };
      const options = { data, port: 0, spawnDaemon: hook, timeoutMs: 30_000 };
      const [a, b] = await Promise.all([ensureDaemon(options), ensureDaemon(options)]);
      assert.equal(a.port, b.port);
      assert.equal(a.pid, b.pid);
      assert.equal(spawned, 2, 'each call started one; the loser ends at the lock');
      const info = JSON.parse(readFileSync(join(data, 'daemon.json'), 'utf8'));
      assert.equal(info.pid, a.pid);
      assert.equal(info.port, a.port);
      assert.ok([a, b].some(r => r.started), 'at least the first call started it');
      // The daemon starts its detached pty host once it listens; wait for its record, so the stop below finds and ends it.
      started.push(a.pid);
      if (!ptyLibrary().skip) {
        const host = await waitFor(() => findPtyHost(data), 30_000);
        assert.ok(host, 'the daemon started its pty host');
        started.push(host.pid);
      }
      await stopAll(data);
      for (const pid of started) assert.equal(await gone(pid, 15_000), true, `process ${pid} ended with the stop`);
    } finally {
      await stopAll(data);
      // Whatever the stop missed (a failed assertion above, a pty host that started late) is ended here, so nothing outlives the test.
      const late = findPtyHost(data);
      for (const pid of [...started, ...(late ? [late.pid] : [])]) if (alive(pid)) try { process.kill(pid); } catch { /* gone */ }
      rmSync(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  });

  test('a daemon that never appears ends in DaemonStartFailed with the log path', async () => {
    const data = mkdtempSync(join(tmpdir(), 'xdev-start-fail-'));
    try {
      await assert.rejects(
        ensureDaemon({ data, spawnDaemon: () => {}, timeoutMs: 100, startWaitMs: 400 }),
        error => error instanceof DaemonStartFailed && error.logPath === join(data, 'daemon.log') && error.message.includes(join(data, 'daemon.log'))
      );
    } finally {
      rmSync(data, { recursive: true, force: true });
    }
  });

  test('the environment is handed to the spawn hook', async () => {
    const data = mkdtempSync(join(tmpdir(), 'xdev-start-env-'));
    try {
      const seen = [];
      await assert.rejects(ensureDaemon({ data, port: 1234, env: { PATH: 'x' }, spawnDaemon: (...args) => { seen.push(args); }, timeoutMs: 100, startWaitMs: 300 }), DaemonStartFailed);
      assert.deepEqual(seen, [[data, 1234, { PATH: 'x' }]]);
    } finally {
      rmSync(data, { recursive: true, force: true });
    }
  });

  test('D6: a program on the recorded port that cannot prove itself is refused, and nothing is spawned', async () => {
    const data = mkdtempSync(join(tmpdir(), 'xdev-start-squat-'));
    const seen = [];
    const server = createServer((req, res) => {
      seen.push(req.url);
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        const c = token();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ challenge: c, proof: proof(randomBytes(32), 'daemon', server.address().port, body.challenge, c) }));
      });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      writeFileSync(join(data, 'daemon.key'), randomBytes(32));
      writeFileSync(join(data, 'daemon.json'), JSON.stringify({ pid: process.pid, port: server.address().port, version: 'x', startedAt: '' }));
      let spawned = 0;
      await assert.rejects(ensureDaemon({ data, spawnDaemon: () => { spawned++; }, timeoutMs: 2000 }), error => error instanceof DaemonRefused);
      await assert.rejects(findDaemon(data, 2000), error => error instanceof DaemonRefused);
      assert.equal(spawned, 0);
      assert.deepEqual(seen, ['/local/hello', '/local/hello'], 'no request for a code or anything else was sent');
    } finally {
      server.close();
      rmSync(data, { recursive: true, force: true });
    }
  });
});

describe('one daemon for a data folder', () => {
  // The parent of this process stands for the other daemon: it lives, and has another number.
  const other = String(process.ppid);
  /** The number of a daemon that is gone. */
  const dead = () => String(spawnSync(process.execPath, ['-e', '']).pid);
  /** A data folder with this lock. `start` gives the error of a daemon that starts there, or undefined for one that ran; it is stopped again. */
  function folder(t, lock) {
    const data = mkdtempSync(join(tmpdir(), 'xdev-lock-')), path = join(data, 'daemon.lock');
    t.after(() => rmSync(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
    writeFileSync(path, lock);
    return {
      path, text: () => readFileSync(path, 'utf8'), files: () => readdirSync(data).filter(name => name.startsWith('daemon.lock')),
      start: () => startDaemon({ data, port: 0, log: () => {}, ptyHost: false }).then(daemon => daemon.stop(), error => error)
    };
  }

  test('a lock without its number yet belongs to a daemon that starts at the same moment', async t => {
    const { path, start, text } = folder(t, '');
    setTimeout(() => writeFileSync(path, other), 300);
    assert.ok(await start() instanceof DaemonRuns);
    assert.equal(text(), other);
  });

  test('one that stays without a number is a leftover', async t => {
    const { start, files } = folder(t, '');
    assert.equal(await start(), undefined);
    assert.deepEqual(files(), []);
  });

  test('a leftover that another daemon takes over at the same moment is left to it', async t => {
    const { path, start, text, files } = folder(t, dead());
    writeFileSync(`${path}.turn`, '');
    setTimeout(() => { writeFileSync(path, other); rmSync(`${path}.turn`); }, 300);
    assert.ok(await start() instanceof DaemonRuns);
    assert.deepEqual([text(), files()], [other, ['daemon.lock']]);
  });

  test('a daemon that ended while it took a leftover over keeps nobody out', async t => {
    const { path, start, files } = folder(t, dead()), before = Date.now() / 1000 - 60;
    writeFileSync(`${path}.turn`, '');
    utimesSync(`${path}.turn`, before, before);
    assert.equal(await start(), undefined);
    assert.deepEqual(files(), []);
  });
});

describe('importing starts nothing', () => {
  test('D20: with argv ["start"], requiring daemon-start.js and desktop/daemon-link.js spawns no process, prints nothing, writes no file', () => {
    const work = mkdtempSync(join(tmpdir(), 'xdev-import-'));
    const scripts = mkdtempSync(join(tmpdir(), 'xdev-import-script-'));
    const cwd = join(work, 'cwd'), home = join(work, 'home');
    try {
      require('node:fs').mkdirSync(cwd);
      require('node:fs').mkdirSync(home);
      const dist = join(__dirname, '..', 'dist').replace(/\\/g, '/');
      const script = join(scripts, 'import.cjs');
      writeFileSync(script, `
        const cp = require('node:child_process');
        let spawned = 0;
        for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) cp[name] = () => { spawned++; throw new Error('spawn is not allowed on import: ' + name); };
        process.argv = [process.argv[0], 'start'];
        require(${JSON.stringify(dist + '/daemon/daemon-start.js')});
        require(${JSON.stringify(dist + '/desktop/daemon-link.js')});
        process.stdout.write('SPAWNED=' + spawned);
      `);
      const env = { ...process.env, LOCALAPPDATA: home, APPDATA: home, HOME: home, USERPROFILE: home, XDG_DATA_HOME: home, XDG_CONFIG_HOME: home };
      const list = folder => readdirSync(folder, { recursive: true });
      const before = [list(cwd), list(home)];
      const result = spawnSync(process.execPath, [script, 'start'], { cwd, env, encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, 'SPAWNED=0', 'nothing is printed but the probe');
      assert.equal(result.stderr, '');
      assert.deepEqual([list(cwd), list(home)], before, 'no file was written');
    } finally {
      rmSync(work, { recursive: true, force: true });
      rmSync(scripts, { recursive: true, force: true });
    }
  });
});
