// The daemon on a server reached through an SSH tunnel (docs/specs/2026-12-22-standalone-server-design.md, W0): the mode of the
// data folder (check 6), the fixed port of the terminal streams, `xdevAi.web.terminalPort` (check 3), and what /local/status says.
const assert = require('node:assert/strict');
const { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } = require('node:fs');
const { request } = require('node:http');
const { createServer } = require('node:net');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { describe, test } = require('node:test');

const harness = require(join(__dirname, '..', 'e2e', 'pty-harness.cjs'));
const { runCli } = require('../dist/daemon/cli.js');
const { provenRequest } = require('../dist/daemon/daemon-start.js');
const { startDaemon } = require('../dist/daemon/main.js');
const { findPtyHost } = require('../dist/daemon/pty-client.js');
const { DaemonSettings } = require('../dist/daemon/settings.js');

const skip = harness.ptyLibrary().skip ?? false;
const key = 'xdevAi.web.terminalPort';
const quiet = { out() {}, err() {}, openUrl() {}, timeoutMs: 30_000 };

async function withFolder(run) {
  const folder = mkdtempSync(join(tmpdir(), 'xdev-server-'));
  try {
    return await run(folder);
  } finally {
    rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

/** A program that holds a port of 127.0.0.1 until `close`. */
async function hold(port = 0) {
  const server = createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  return { port: server.address().port, close: () => new Promise(resolve => server.close(resolve)) };
}

async function freePort() {
  const holder = await hold();
  await holder.close();
  return holder.port;
}

const setPort = (data, value) => writeFileSync(join(data, 'settings.json'), JSON.stringify({ [key]: value }));
const status = (daemon, data) => provenRequest(daemon.port, readFileSync(join(data, 'daemon.key')), 'status', 30_000);
/** Stops the daemon, its pty host and every terminal. */
const stopAll = data => runCli(['stop', '--terminals', '--data', data], quiet);

function get(port, path) {
  return new Promise((resolve, reject) => {
    request({ host: '127.0.0.1', port, path }, response => { response.resume(); response.on('end', () => resolve(response.statusCode)); }).on('error', reject).end();
  });
}

describe('the data folder', { skip: process.platform === 'win32' && 'modes are POSIX only' }, () => {
  const mode = path => statSync(path).mode & 0o777;

  test('check 6: a new data folder is its owner\'s only, whatever the umask; one that exists keeps its mode', () => withFolder(async folder => {
    const before = process.umask(0o022);
    try {
      for (const [name, made, expected] of [['new', false, 0o700], ['old', true, 0o755]]) {
        const data = join(folder, name);
        if (made) mkdirSync(data, { mode: 0o755 });
        const daemon = await startDaemon({ data, port: 0, log: () => {}, ptyHost: false });
        await daemon.stop();
        assert.equal(mode(data), expected, name);
      }
    } finally {
      process.umask(before);
    }
  }));
});

describe(key, () => {
  test('is a machine setting from 0 to 65535, 0 by default; a project cannot set it', () => withFolder(folder => {
    const settings = new DaemonSettings({ dataFolder: join(folder, 'data') });
    assert.equal(settings.get(key), 0);
    for (const value of [0, 1, 65_535]) assert.equal(settings.check(key, value), value);
    for (const value of [65_536, -1, 1.5, '8791']) assert.throws(() => settings.check(key, value), undefined, String(value));
    const project = join(folder, 'project');
    mkdirSync(join(project, '.vscode'), { recursive: true });
    writeFileSync(join(project, '.vscode', 'settings.json'), JSON.stringify({ [key]: 4444 }));
    assert.equal(settings.get(key, project), 0);
  }));

  test('check 3: the terminals listen there after each start of the pty host', { skip, timeout: 120_000 }, () => withFolder(async data => {
    const port = await freePort();
    setPort(data, port);
    try {
      for (let start = 1; start <= 3; start++) {
        const daemon = await startDaemon({ data, port: 0, log: () => {} });
        assert.equal(daemon.terminals.port, port, `start ${start}`);
        const answer = await status(daemon, data);
        assert.deepEqual([answer.ptyPort, answer.terminalPort, answer.terminalsProblem], [port, port, null]);
        assert.equal(await stopAll(data), 0);
      }
    } finally {
      await stopAll(data);
    }
  }));

  test('check 3: with that port held, the daemon serves its page and names the port; the terminals start once it is free', { skip, timeout: 120_000 }, () => withFolder(async data => {
    const holder = await hold();
    setPort(data, holder.port);
    let held = true;
    try {
      const daemon = await startDaemon({ data, port: 0, log: () => {} });
      assert.equal(await get(daemon.port, '/'), 200);
      const answer = await status(daemon, data);
      assert.equal(answer.ptyPort, null);
      assert.equal(answer.terminalPort, holder.port);
      assert.match(answer.terminalsProblem, new RegExp(`\\b${holder.port}\\b`));

      await holder.close();
      held = false;
      await daemon.terminals.list();
      const after = await status(daemon, data);
      assert.deepEqual([after.ptyPort, after.terminalsProblem], [holder.port, null]);
    } finally {
      if (held) await holder.close();
      await stopAll(data);
    }
  }));

  test('a value edited by hand that is no port gives a free one', () => withFolder(folder => {
    for (const value of ['8791', 70_000, -1, 1.5, null, true, [8791]]) {
      setPort(folder, value);
      assert.equal(new DaemonSettings({ dataFolder: folder }).terminalPort(), 0, JSON.stringify(value));
    }
    const settings = new DaemonSettings({ dataFolder: folder });
    const problem = text => { writeFileSync(join(folder, 'settings.json'), text); return settings.terminalPortProblem(); };
    assert.match(problem(`{ "${key}": "8791" }`), /xdevAi\.web\.terminalPort is "8791".*free port/);
    assert.match(problem(`{ "a": 1 "${key}": 8791 }`), /settings\.json is not valid JSON/);
    for (const text of ['', '{}', `{ "${key}": 0 }`, `{ "${key}": 8791, } // kept`]) assert.equal(problem(text), undefined, text);
    assert.equal(settings.terminalPort(), 8791);
  }));

  test('the daemon\'s own port: the page is served, and the terminals name the port', { skip, timeout: 120_000 }, () => withFolder(async data => {
    const port = await freePort();
    setPort(data, port);
    try {
      const daemon = await startDaemon({ data, port, log: () => {} });
      assert.equal(daemon.port, port);
      assert.equal(await get(port, '/'), 200);
      assert.match((await status(daemon, data)).terminalsProblem, new RegExp(`\\b${port}\\b`));
    } finally {
      await stopAll(data);
    }
  }));

  test('a pty host that runs keeps its port and its terminals when the setting changes', { skip, timeout: 120_000 }, () => withFolder(async data => {
    try {
      let daemon = await startDaemon({ data, port: 0, log: () => {} });
      const first = daemon.terminals.port;
      await daemon.stop();
      const port = await freePort();
      setPort(data, port);
      daemon = await startDaemon({ data, port: 0, log: () => {} });
      const answer = await status(daemon, data);
      assert.deepEqual([answer.ptyPort, answer.terminalPort], [first, port]);
      let said = '';
      assert.equal(await runCli(['status', '--data', data], { ...quiet, out: text => { said += text; } }), 0);
      assert.match(said, new RegExp(`xdevAi\\.web\\.terminalPort is ${port}`));
    } finally {
      await stopAll(data);
    }
  }));

  test('a pty host that ended is not "starting": status says so until the next one runs', { skip, timeout: 120_000 }, () => withFolder(async data => {
    try {
      const daemon = await startDaemon({ data, port: 0, log: () => {} });
      process.kill(findPtyHost(data).pid, 'SIGKILL');
      await harness.waitUntil(() => !daemon.terminals.port, 10_000, 'the control connection closes');
      const answer = await status(daemon, data);
      assert.equal(answer.ptyPort, null);
      assert.match(answer.terminalsProblem, /closed/);
      await daemon.terminals.list();
      assert.equal((await status(daemon, data)).terminalsProblem, null);
    } finally {
      await stopAll(data);
    }
  }));

  test('the code of open --print is in no file of the data folder', { skip, timeout: 120_000 }, () => withFolder(async data => {
    const lines = [];
    try {
      await startDaemon({ data, port: 0, log: line => lines.push(line) });
      let printed = '';
      assert.equal(await runCli(['open', '--print', '--data', data], { ...quiet, out: text => { printed += text; } }), 0);
      const code = /#code=([A-Za-z0-9_-]{43})/.exec(printed)[1];
      const files = readdirSync(data, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => join(entry.parentPath ?? entry.path, entry.name));
      assert.ok(files.some(file => file.endsWith('daemon.key')), files.join(' | '));
      for (const file of files) assert.ok(!readFileSync(file, 'latin1').includes(code), file);
      assert.ok(!lines.join('\n').includes(code), 'nor in the log');
    } finally {
      await stopAll(data);
    }
  }));
});
