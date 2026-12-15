const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test, describe } = require('node:test');
const { connectDaemon, dataFolderFor, daemonCode } = require('../dist/desktop/daemon-link.js');
const { DaemonRefused } = require('../dist/daemon/daemon-start.js');
const { chooseDataFolder } = require('../dist/daemon/paths.js');
const { runCli } = require('../dist/daemon/cli.js');
const { startDaemon } = require('../dist/daemon/main.js');
const { proof, token } = require('../dist/daemon/auth.js');

// The desktop app's link to the daemon (desktop spec sections 4 and 5; checks D6, D7, D8).

describe('daemonCode (D7)', () => {
  test('gives http://127.0.0.1:P/#code= plus 43 base64url characters, writes no launch file, starts no process', async () => {
    const data = mkdtempSync(join(tmpdir(), 'xdev-link-'));
    const daemon = await startDaemon({ data, port: 0, log: () => {}, ptyHost: false });
    try {
      const childProcess = require('node:child_process');
      const original = {};
      let started = 0;
      for (const name of ['spawn', 'spawnSync', 'exec', 'execFile', 'execFileSync', 'fork']) {
        original[name] = childProcess[name];
        childProcess[name] = () => { started++; throw new Error(`no process: ${name}`); };
      }
      let url;
      try { url = await daemonCode(data, 5000); } finally { Object.assign(childProcess, original); }
      assert.equal(started, 0);
      assert.match(url, new RegExp(`^http://127\\.0\\.0\\.1:${daemon.port}/#code=[A-Za-z0-9_-]{43}$`));
      assert.ok(!existsSync(join(data, 'open.html')), 'open.html is not written');
      assert.ok(!readdirSync(data).some(name => /\.html$/.test(name)));
      // The code is good once.
      const code = url.split('#code=')[1];
      const trade = () => fetch(`http://127.0.0.1:${daemon.port}/api/session`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${daemon.port}` }, body: JSON.stringify({ code })
      }).then(r => r.status);
      assert.equal(await trade(), 200);
      assert.equal(await trade(), 401);
    } finally {
      await daemon.stop();
      rmSync(data, { recursive: true, force: true });
    }
  });

  test('a folder with no daemon.json is not a daemon', async () => {
    const data = mkdtempSync(join(tmpdir(), 'xdev-link-none-'));
    try {
      await assert.rejects(daemonCode(data, 1000), /not running/);
    } finally {
      rmSync(data, { recursive: true, force: true });
    }
  });

  test('D6: a squatter on the recorded port makes daemonCode and connectDaemon throw DaemonRefused; no URL, no spawn', async () => {
    const data = mkdtempSync(join(tmpdir(), 'xdev-link-squat-'));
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
      let url, spawned = 0;
      await assert.rejects(async () => { url = await daemonCode(data, 2000); }, error => error instanceof DaemonRefused);
      await assert.rejects(connectDaemon({ dataOption: data, spawnDaemon: () => { spawned++; }, timeoutMs: 2000 }), error => error instanceof DaemonRefused);
      assert.equal(url, undefined);
      assert.equal(spawned, 0);
      assert.ok(seen.every(path => path === '/local/hello'), `only hello was sent: ${seen}`);
    } finally {
      server.close();
      rmSync(data, { recursive: true, force: true });
    }
  });
});

describe('the data folder (D8)', () => {
  const home = process.platform === 'win32' ? 'C:\\Users\\u' : '/home/u';
  const env = process.platform === 'win32' ? { APPDATA: 'C:\\Users\\u\\AppData\\Roaming', LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' } : {};
  const at = (...existing) => ({ platform: process.platform, env, home, exists: path => existing.some(e => path.includes(e)) });

  test('for the same environment the app and runCli choose the same folder', async () => {
    for (const environment of [at(), at(join('Code', 'User')), at('Cursor')]) {
      const choice = chooseDataFolder(undefined, environment);
      assert.deepEqual(dataFolderFor({ environment }), { folder: choice.folder });
      const out = { text: '', err: '' };
      const code = await runCli(['status'], {
        out: t => { out.text += t; }, err: t => { out.err += t; }, openUrl() {}, environment, timeoutMs: 500,
      });
      assert.equal(code, 3);
      assert.ok(out.text.includes(choice.folder), out.text);
    }
    assert.deepEqual(dataFolderFor({ dataOption: '/x', environment: at(join('Code', 'User'), 'Cursor') }), { folder: '/x' });
  });

  test('with several editors the choice is the candidates, and nothing is called or spawned', async () => {
    const environment = at(join('Code', 'User'), 'VSCodium');
    const candidates = chooseDataFolder(undefined, environment).candidates;
    assert.equal(candidates.length, 2);
    assert.deepEqual(dataFolderFor({ environment }), { candidates });
    let spawned = 0;
    const result = await connectDaemon({ environment, spawnDaemon: () => { spawned++; }, timeoutMs: 100 });
    assert.deepEqual(result, { candidates });
    assert.equal(spawned, 0);
  });

  test('a saved choice settles several candidates only when it is one of them; --data still wins', () => {
    const environment = at(join('Code', 'User'), 'VSCodium');
    const [first, second] = chooseDataFolder(undefined, environment).candidates;
    assert.deepEqual(dataFolderFor({ environment, savedChoice: second }), { folder: second });
    assert.deepEqual(dataFolderFor({ environment, savedChoice: '/gone' }), { candidates: [first, second] });
    assert.deepEqual(dataFolderFor({ environment, savedChoice: second, dataOption: '/x' }), { folder: '/x' });
    // With one editor the saved choice is not used: the shared folder is the default.
    const one = at(join('Code', 'User'));
    assert.deepEqual(dataFolderFor({ environment: one, savedChoice: '/other' }), { folder: chooseDataFolder(undefined, one).folder });
  });

  test('connectDaemon reuses a running daemon and spawns nothing', async () => {
    const data = mkdtempSync(join(tmpdir(), 'xdev-link-reuse-'));
    const daemon = await startDaemon({ data, port: 0, log: () => {}, ptyHost: false });
    try {
      let spawned = 0;
      const result = await connectDaemon({ dataOption: data, spawnDaemon: () => { spawned++; }, timeoutMs: 5000 });
      assert.equal(result.data, data);
      assert.equal(result.port, daemon.port);
      assert.equal(result.started, false);
      assert.equal(spawned, 0);
    } finally {
      await daemon.stop();
      rmSync(data, { recursive: true, force: true });
    }
  });
});

/** Every module `source` loads: `from '…'`, a bare `import '…'`, `import('…')`, and `require('…')`, in single or double quotes. */
function importsOf(source) {
  const patterns = [
    /\bfrom\s*(['"])([^'"]+)\1/g,
    /\bimport\s*(['"])([^'"]+)\1/g,
    /\bimport\s*\(\s*(['"])([^'"]+)\1\s*\)/g,
    /\brequire\s*\(\s*(['"])([^'"]+)\1\s*\)/g,
  ];
  return patterns.flatMap(pattern => [...source.matchAll(pattern)].map(match => match[2])).sort();
}

test('the import list sees double quotes, require(, import( and a bare import', () => {
  const sample = [
    "import { a } from '../one';",
    'import { b } from "../two";',
    "import '../three';",
    'import "../four";',
    "const e = require('electron');",
    'const c = require ( "../cli" );',
    "const d = await import('../five');",
    "import type { T } from '../six';",
  ].join('\n');
  assert.deepEqual(importsOf(sample), ['../cli', '../five', '../four', '../one', '../six', '../three', '../two', 'electron']);
});

test('daemon-link.ts imports daemon-start.ts and paths.ts only: no electron, no cli', () => {
  const source = readFileSync(join(__dirname, '..', 'src', 'desktop', 'daemon-link.ts'), 'utf8').replace(/\r\n/g, '\n');
  assert.deepEqual(importsOf(source), ['../daemon/daemon-start', '../daemon/paths']);
});
