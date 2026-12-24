// The daemon's Accounts and quota API (docs/specs/2026-12-12-standalone-web-design.md, parts 3.5 to 3.8, phase 1 check 14 and the
// account half of check 12): accounts in the same folders as TerminalProfiles, a Claude quota read from the snapshot file, an account's
// terminals closed before it is removed, a CLI opened through terminalLaunch in the pty host, and at most `terminalsPerAccount`
// Claude terminals with the quota status line, only in a trusted folder.
const assert = require('node:assert/strict');
const { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } = require('node:fs');
const { request } = require('node:http');
const { tmpdir } = require('node:os');
const { join, sep } = require('node:path');
const { test, describe } = require('node:test');

const harness = require(join(__dirname, '..', 'e2e', 'pty-harness.cjs'));
const { waitUntil, client } = harness;
const { startDaemon } = require('../dist/daemon/main.js');
const { proof, token } = require('../dist/daemon/auth.js');
const { isTrusted } = require('../dist/daemon/accounts.js');
const { DaemonSettings } = require('../dist/daemon/settings.js');
const { TerminalProfiles } = require('../dist/terminal-profiles.js');
const { WebSocket } = require('ws');

// The library the daemon's loader picks (@lydell/node-pty, then node-pty).
const skip = harness.ptyLibrary().skip ?? false;

function call(port, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = request({
      host: '127.0.0.1', port, path, method,
      headers: { Host: `127.0.0.1:${port}`, ...(data === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }), ...headers },
    }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json; try { json = JSON.parse(text); } catch { json = undefined; }
        resolve({ status: response.statusCode, headers: response.headers, text, json });
      });
    });
    req.on('error', reject);
    req.end(data);
  });
}

/** `xdev-ai open` and the shell's trade: a session secret for this daemon. */
async function signIn(port, key) {
  const client = token();
  const hello = await call(port, '/local/hello', { method: 'POST', body: { challenge: client } });
  const code = await call(port, '/local/code', { method: 'POST', body: { challenge: hello.json.challenge, proof: proof(key, 'client', port, hello.json.challenge, client) } });
  const trade = await call(port, '/api/session', { method: 'POST', headers: { Origin: `http://127.0.0.1:${port}` }, body: { code: code.json.code } });
  assert.equal(trade.status, 200);
  return trade.json;
}

/** The shell's side of the accounts and terminals APIs. */
function shell(port, secret) {
  const origin = `http://127.0.0.1:${port}`;
  const headers = { Origin: origin, Authorization: `Bearer ${secret}` };
  const post = (path, body) => call(port, path, { method: 'POST', headers, body });
  return {
    accounts: () => call(port, '/api/accounts', { headers }),
    add: (provider, name) => post('/api/accounts/add', { provider, name }),
    rename: (account, name) => post('/api/accounts/rename', { account, name }),
    remove: account => post('/api/accounts/remove', { account }),
    open: body => post('/api/accounts/open', body),
    terminals: () => call(port, '/api/terminals', { headers }),
    close: terminal => post('/api/terminals/close', { terminal }),
    events() {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, ['xdev.v1', `xdev.auth.${secret}`], { origin });
      const messages = [];
      socket.on('message', data => messages.push(JSON.parse(String(data))));
      return new Promise((resolve, reject) => {
        socket.once('error', reject);
        socket.once('open', () => resolve({ socket, messages, of: type => messages.filter(m => m.channel === 'events' && m.type === type) }));
      });
    },
  };
}

const folder = () => mkdtempSync(join(tmpdir(), 'xdev-daemon-accounts-'));

/** Best effort: on Windows a CLI that is still ending keeps its folder. */
function remove(path) {
  try { rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* left in the temporary folder */ }
}

function endPtyHost(data) {
  const record = client.findPtyHost(data);
  if (record) try { process.kill(record.pid); } catch { /* gone */ }
}

/** A program the daemon can start as the CLI of an account: runs e2e/fake-pty-cli.cjs in echo mode with the arguments it was given. */
function fakeCli(directory, name) {
  const script = join(__dirname, '..', 'e2e', 'fake-pty-cli.cjs');
  if (process.platform === 'win32') {
    const file = join(directory, `${name}.cmd`);
    writeFileSync(file, `@"${process.execPath}" "${script}" echo %*\r\n`);
    return file;
  }
  const file = join(directory, name);
  writeFileSync(file, `#!/bin/sh\nexec "${process.execPath}" "${script}" echo "$@"\n`);
  chmodSync(file, 0o755);
  return file;
}

/** A daemon with the data folder, a fake claude, codex, and no gemini; `terminalsPerAccount` set when given. */
async function start({ perAccount } = {}) {
  const data = folder(), bin = folder(), work = folder();
  const settings = new DaemonSettings({ dataFolder: data });
  await settings.set('xdevAi.claudeExecutable', fakeCli(bin, 'claude'));
  await settings.set('xdevAi.codexExecutable', fakeCli(bin, 'codex'));
  if (perAccount !== undefined) await settings.set('xdevAi.quotaCapture.terminalsPerAccount', perAccount);
  const daemon = await startDaemon({ data, port: 0, log: () => {} });
  const page = shell(daemon.port, (await signIn(daemon.port, readFileSync(join(data, 'daemon.key')))).secret);
  const trust = folders => writeFileSync(join(data, 'trust.json'), JSON.stringify({ folders }));
  const profiles = new TerminalProfiles(data);
  return {
    data, work, page, daemon, settings, trust, profiles,
    async stop() {
      await daemon.stop();
      endPtyHost(data);
      for (const path of [data, bin, work]) remove(path);
    },
  };
}

const unknownAccount = 'claude:00000000-0000-4000-8000-000000000000';

describe('isTrusted (trust.json, written by the Projects page)', () => {
  test('a folder is trusted when it is, or is inside, a folder of trust.json; anything else, a missing file, and a bad file are not', () => {
    const data = folder();
    try {
      const project = join(data, 'project');
      assert.equal(isTrusted(data, project), false, 'no trust.json');
      writeFileSync(join(data, 'trust.json'), '{ not json');
      assert.equal(isTrusted(data, project), false, 'a bad file');
      writeFileSync(join(data, 'trust.json'), JSON.stringify({ folders: [project, 7, null] }));
      assert.equal(isTrusted(data, project), true);
      assert.equal(isTrusted(data, join(project, 'src', 'deep')), true, 'a folder inside a trusted one');
      assert.equal(isTrusted(data, `${project}-other`), false, 'a sibling that starts with the same letters');
      assert.equal(isTrusted(data, join(data, 'elsewhere')), false);
      assert.equal(isTrusted(data, ''), false);
      assert.equal(isTrusted(data, 'relative'), false, 'only an absolute path');
      writeFileSync(join(data, 'trust.json'), JSON.stringify({ folders: 'x' }));
      assert.equal(isTrusted(data, project), false);
      if (process.platform === 'win32') {
        writeFileSync(join(data, 'trust.json'), JSON.stringify({ folders: [project.toUpperCase()] }));
        assert.equal(isTrusted(data, project.toLowerCase()), true, 'Windows paths do not differ by case');
      }
    } finally { remove(data); }
  });
});

describe('check 14: the Accounts API', () => {
  test('every account route needs the session secret', { timeout: 60_000 }, async () => {
    const data = folder();
    const daemon = await startDaemon({ data, port: 0, log: () => {}, ptyHost: false });
    try {
      const origin = `http://127.0.0.1:${daemon.port}`;
      for (const [method, path] of [['GET', '/api/accounts'], ['POST', '/api/accounts/add'], ['POST', '/api/accounts/rename'], ['POST', '/api/accounts/remove'], ['POST', '/api/accounts/open']]) {
        const body = method === 'POST' ? { provider: 'claude', name: 'x' } : undefined;
        assert.equal((await call(daemon.port, path, { method, headers: { Origin: origin }, body })).status, 401, `${method} ${path}`);
        assert.equal((await call(daemon.port, path, { method, headers: { Origin: origin, Authorization: `Bearer ${token()}` }, body })).status, 401, `${method} ${path} with a wrong secret`);
      }
      assert.deepEqual(readdirSync(data).filter(name => ['claude', 'codex', 'gemini'].includes(name)), [], 'nothing was created');
    } finally {
      await daemon.stop();
      remove(data);
    }
  });

  test('lists the accounts of claude, codex, and gemini in the folders of TerminalProfiles; a Claude account shows the quota of its sample file; add, rename, and remove change those folders', { timeout: 60_000 }, async () => {
    const data = folder();
    const daemon = await startDaemon({ data, port: 0, log: () => {}, ptyHost: false });
    try {
      const page = shell(daemon.port, (await signIn(daemon.port, readFileSync(join(data, 'daemon.key')))).secret);
      assert.deepEqual((await page.accounts()).json, { accounts: [] });

      const profiles = new TerminalProfiles(data);
      const seeded = await profiles.add('codex', 'Codex seeded'); // made as the extension does
      const claude = await page.add('claude', '  Claude work ');
      assert.equal(claude.status, 200, claude.text);
      assert.equal(claude.json.name, 'Claude work', 'the name is trimmed');
      assert.match(claude.json.id, /^claude:[a-f0-9-]{36}$/);
      assert.equal('configDir' in claude.json, false, 'a local path is not sent to the page');
      const gemini = await page.add('gemini', 'Gemini key');
      assert.equal(gemini.status, 200, gemini.text);

      const [claudeProfile] = await profiles.list('claude');
      assert.equal(claude.json.id, `claude:${claudeProfile.configDir.split(/[\\/]/).pop()}`, 'the id is the one of terminalProfileId');
      assert.deepEqual(readdirSync(join(data, 'claude')), [claudeProfile.configDir.split(/[\\/]/).pop()], 'the account is a folder under <data>/claude');
      assert.ok(existsSync(join(data, 'gemini')));

      // A quota sample file as media/claude-quota.cjs writes it.
      const now = Date.now();
      writeFileSync(join(claudeProfile.configDir, '.xdev-quota.json'), JSON.stringify({
        observedAt: now - 1000,
        rate_limits: { five_hour: { used_percentage: 42, resets_at: Math.floor(now / 1000) + 3600 }, seven_day: { used_percentage: 7, resets_at: Math.floor(now / 1000) + 86_400 } },
      }));

      const listed = await page.accounts();
      assert.equal(listed.status, 200, listed.text);
      assert.deepEqual(listed.json.accounts.map(a => [a.provider, a.name]).sort(), [['claude', 'Claude work'], ['codex', 'Codex seeded'], ['gemini', 'Gemini key']]);
      const shown = listed.json.accounts.find(a => a.provider === 'claude');
      assert.deepEqual(shown.quota.windows.map(w => [w.label, w.used]), [['5h', 42], ['7d', 7]]);
      assert.equal(shown.quota.observedAt, now - 1000);
      assert.equal(listed.json.accounts.find(a => a.provider === 'codex').quota, undefined, 'only Claude reads its quota from a file');
      assert.ok(listed.json.accounts.some(a => a.id === `codex:${seeded.configDir.split(/[\\/]/).pop()}`), 'an account the extension made shows');

      const renamed = await page.rename(claude.json.id, 'Claude home');
      assert.equal(renamed.status, 200, renamed.text);
      assert.equal(renamed.json.name, 'Claude home');
      assert.equal((await profiles.list('claude'))[0].name, 'Claude home', 'the manifest of the folder changed');

      const removed = await page.remove(claude.json.id);
      assert.equal(removed.status, 200, removed.text);
      assert.equal(existsSync(claudeProfile.configDir), false, 'the folder is gone');
      assert.deepEqual((await page.accounts()).json.accounts.map(a => a.provider).sort(), ['codex', 'gemini']);
    } finally {
      await daemon.stop();
      remove(data);
    }
  });

  test('bad input is 400, an unknown account is 404, and nothing changes', { timeout: 60_000 }, async () => {
    const data = folder();
    const daemon = await startDaemon({ data, port: 0, log: () => {}, ptyHost: false });
    try {
      const page = shell(daemon.port, (await signIn(daemon.port, readFileSync(join(data, 'daemon.key')))).secret);
      const account = (await page.add('claude', 'One')).json.id;
      for (const [provider, name] of [['', 'x'], ['unknown', 'x'], [7, 'x'], ['claude', ''], ['claude', '   '], ['claude', 'a'.repeat(81)], ['claude', 'two\nlines'], ['claude', 5], [undefined, undefined]]) {
        assert.equal((await page.add(provider, name)).status, 400, JSON.stringify([provider, name]));
      }
      for (const bad of [undefined, 5, '', 'claude', 'claude:', '../../etc', 'claude:not-a-uuid', 'unknown:00000000-0000-4000-8000-000000000000', 'claude:../../x']) {
        assert.equal((await page.rename(bad, 'Name')).status, 400, `rename ${bad}`);
        assert.equal((await page.remove(bad)).status, 400, `remove ${bad}`);
      }
      assert.equal((await page.rename(account, '')).status, 400);
      assert.equal((await page.rename(account, 'x'.repeat(81))).status, 400);
      assert.equal((await page.open({ account, action: 'open', cwd: 'x'.repeat(5000) })).status, 413, 'review 4: open reads at most 4096 bytes, like the other account routes');
      assert.equal((await page.rename(unknownAccount, 'Name')).status, 404);
      assert.equal((await page.remove(unknownAccount)).status, 404);
      assert.equal((await page.open({ account: unknownAccount, action: 'open', cwd: data })).status, 404);
      assert.deepEqual((await page.accounts()).json.accounts.map(a => [a.id, a.name]), [[account, 'One']], 'only the first account exists, unchanged');
    } finally {
      await daemon.stop();
      remove(data);
    }
  });

  test('a daemon without a pty host lists and manages accounts but cannot open a terminal (503)', { timeout: 60_000 }, async () => {
    const data = folder();
    const daemon = await startDaemon({ data, port: 0, log: () => {}, ptyHost: false });
    try {
      const page = shell(daemon.port, (await signIn(daemon.port, readFileSync(join(data, 'daemon.key')))).secret);
      const account = (await page.add('claude', 'One')).json.id;
      assert.equal((await page.open({ account, action: 'open', cwd: data })).status, 503);
      assert.equal((await page.remove(account)).status, 200, 'with no terminals there is nothing to close');
    } finally {
      await daemon.stop();
      remove(data);
    }
  });

  test('open: bad action, a missing or relative or absent folder are 400; a CLI that is not installed is 409; bypass needs a trusted folder', { skip, timeout: 90_000 }, async () => {
    const t = await start();
    try {
      const account = (await t.page.add('claude', 'One')).json.id;
      const gemini = (await t.page.add('gemini', 'G')).json.id;
      for (const body of [
        { account, action: 'delete', cwd: t.work }, { account, action: 'open' }, { account, action: 'open', cwd: 'relative' },
        { account, action: 'open', cwd: join(t.work, 'missing') }, { account, action: 'open', cwd: 5 }, { action: 'open', cwd: t.work },
      ]) assert.equal((await t.page.open(body)).status, 400, JSON.stringify(body));
      // A program that is not there (a gemini on this computer's PATH would be found when none is set).
      await t.settings.set('xdevAi.geminiExecutable', join(t.work, process.platform === 'win32' ? 'no-gemini.cmd' : 'no-gemini'));
      const missing = await t.page.open({ account: gemini, action: 'open', cwd: t.work });
      assert.equal(missing.status, 409, missing.text);
      assert.match(missing.json.error, /xdevAi\.geminiExecutable/);
      const bypass = await t.page.open({ account, action: 'bypass', cwd: t.work });
      assert.equal(bypass.status, 403, 'an untrusted folder');
      assert.deepEqual((await t.page.terminals()).json.terminals, [], 'nothing was opened');
    } finally { await t.stop(); }
  });

  test('open starts the CLI of the account through terminalLaunch: its config directory, the variables that are null removed, the action\'s arguments, the folder', { skip, timeout: 120_000 }, async () => {
    process.env.ANTHROPIC_API_KEY = 'from-the-daemon-process';
    const t = await start();
    try {
      t.trust([t.work]);
      const account = (await t.page.add('claude', 'Work')).json.id;
      const [profile] = await t.profiles.list('claude');
      const codex = (await t.page.add('codex', 'Cx')).json.id;
      const [codexProfile] = await t.profiles.list('codex');

      const opened = await t.page.open({ account, action: 'open', cwd: t.work });
      assert.equal(opened.status, 200, opened.text);
      assert.equal(opened.json.terminal.name, 'Claude Code · Work');
      assert.equal('env' in opened.json.terminal, false, 'no environment in the answer');
      const env = t.daemon.terminals.host.envOf(opened.json.terminal.id);
      assert.equal(env.CLAUDE_CONFIG_DIR, profile.configDir);
      assert.equal(env.ANTHROPIC_API_KEY, null, 'a null value removes the variable');
      const record = (await t.page.terminals()).json.records.find(r => r.id === opened.json.terminal.id);
      assert.equal(record.cwd, t.work);

      const bypass = await t.page.open({ account, action: 'bypass', cwd: t.work });
      assert.equal(bypass.status, 200, bypass.text);
      assert.equal(bypass.json.terminal.name, 'Claude Code · Bypass · Work');
      const bypassRecord = (await t.page.terminals()).json.records.find(r => r.id === bypass.json.terminal.id);
      assert.match(bypassRecord.shellArgs.join(' '), /--dangerously-skip-permissions/);

      const signInTerminal = await t.page.open({ account: codex, action: 'signIn', cwd: t.work });
      assert.equal(signInTerminal.status, 200, signInTerminal.text);
      assert.equal(t.daemon.terminals.host.envOf(signInTerminal.json.terminal.id).CODEX_HOME, codexProfile.configDir);
      const signInRecord = (await t.page.terminals()).json.records.find(r => r.id === signInTerminal.json.terminal.id);
      assert.match(signInRecord.shellArgs.join(' '), /login/);
      assert.equal(signInTerminal.json.capture, false, 'Codex has no quota status line');
      assert.ok((await t.profiles.list('claude'))[0].lastUsedAt, 'the account records when it was opened');
    } finally {
      delete process.env.ANTHROPIC_API_KEY;
      await t.stop();
    }
  });

  test('with xdevAi.quotaCapture.terminalsPerAccount at 2, the third Claude terminal of one account gets no quota --settings; a closed one frees its slot', { skip, timeout: 120_000 }, async () => {
    const t = await start({ perAccount: 2 });
    try {
      t.trust([t.work]);
      const account = (await t.page.add('claude', 'Work')).json.id;
      const other = (await t.page.add('claude', 'Other')).json.id;
      const opens = [];
      for (let i = 0; i < 3; i++) {
        const opened = await t.page.open({ account, action: 'open', cwd: t.work });
        assert.equal(opened.status, 200, opened.text);
        opens.push(opened.json);
      }
      const records = (await t.page.terminals()).json.records;
      const args = open => records.find(r => r.id === open.terminal.id).shellArgs.join(' ');
      const slot = open => t.daemon.terminals.host.envOf(open.terminal.id).XDEV_AI_QUOTA_SLOT;
      assert.deepEqual(opens.map(o => o.capture), [true, true, false]);
      assert.match(args(opens[0]), /--settings/);
      assert.match(args(opens[1]), /--settings/);
      assert.match(args(opens[0]), /claude-quota-settings(-powershell)?\.json/, 'the quota settings file of media/');
      assert.doesNotMatch(args(opens[2]), /--settings/, 'the third gets no quota --settings');
      assert.ok(slot(opens[0]) && slot(opens[1]) && slot(opens[0]) !== slot(opens[1]));
      assert.equal(slot(opens[2]), undefined);
      assert.equal(t.daemon.terminals.host.envOf(opens[2].terminal.id).XDEV_AI_QUOTA_HOOK, undefined);
      assert.match(t.daemon.terminals.host.envOf(opens[0].terminal.id).XDEV_AI_QUOTA_HOOK, /claude-quota\.cjs$/);
      assert.equal(t.daemon.terminals.host.envOf(opens[0].terminal.id).XDEV_AI_QUOTA_NODE, process.execPath, 'the Node of the daemon runs the hook where the PATH has none');

      // The cap is per account: another account has its own slots.
      assert.equal((await t.page.open({ account: other, action: 'open', cwd: t.work })).json.capture, true);

      // Closing a capturing terminal frees its slot for the next one.
      assert.equal((await t.page.close(opens[0].terminal.id)).status, 200);
      const again = await t.page.open({ account, action: 'open', cwd: t.work });
      assert.equal(again.json.capture, true, 'the slot of the closed terminal is free');
    } finally { await t.stop(); }
  });

  test('no quota status line in an untrusted folder, in a folder whose project sets its own statusLine, or with the cap at 0; every terminal with the cap at -1', { skip, timeout: 120_000 }, async () => {
    const t = await start({ perAccount: 2 });
    try {
      const account = (await t.page.add('claude', 'Work')).json.id;
      const capture = async cwd => (await t.page.open({ account, action: 'open', cwd })).json.capture;
      assert.equal(await capture(t.work), false, 'the folder is not in trust.json');
      t.trust([t.work]);
      assert.equal(await capture(t.work), true, 'trusted');

      const own = join(t.work, 'own-status-line');
      mkdirSync(join(own, '.claude'), { recursive: true });
      writeFileSync(join(own, '.claude', 'settings.json'), JSON.stringify({ statusLine: { type: 'command', command: 'echo mine' } }));
      assert.equal(await capture(own), false, 'the project has its own status line');

      await t.settings.set('xdevAi.quotaCapture.terminalsPerAccount', 0);
      assert.equal(await capture(t.work), false, 'cap 0');
      await t.settings.set('xdevAi.quotaCapture.terminalsPerAccount', -1);
      assert.equal(await capture(t.work), true);
      assert.equal(await capture(t.work), true);
      assert.equal(await capture(t.work), true, 'cap -1: every terminal');
    } finally { await t.stop(); }
  });

  test('review 1: the cwd is resolved once; trust, settings, and the terminal get that one path, so `..` cannot lead out of a trusted folder', { skip, timeout: 120_000 }, async () => {
    const t = await start();
    try {
      const inner = join(t.work, 'inner');
      mkdirSync(inner);
      t.trust([inner]);
      const account = (await t.page.add('claude', 'Work')).json.id;
      const cwdOf = async id => (await t.page.terminals()).json.records.find(r => r.id === id).cwd;

      // Out of the trusted folder through `..`: not trusted, so no bypass.
      const out = await t.page.open({ account, action: 'bypass', cwd: `${inner}${sep}..` });
      assert.equal(out.status, 403, out.text);
      const outside = await t.page.open({ account, action: 'open', cwd: `${inner}${sep}..` });
      assert.equal(outside.json.capture, false, 'no quota status line outside the trusted folder');
      assert.equal(await cwdOf(outside.json.terminal.id), t.work, 'the terminal starts where the trust check looked');

      // Into it through `..`: trusted, and the terminal gets the resolved path, not the raw one.
      const raw = `${t.work}${sep}elsewhere${sep}..${sep}inner`;
      mkdirSync(join(t.work, 'elsewhere'));
      const inside = await t.page.open({ account, action: 'bypass', cwd: raw });
      assert.equal(inside.status, 200, inside.text);
      assert.equal(await cwdOf(inside.json.terminal.id), inner);

      // A link: `<trusted>/link/..` is the trusted folder itself (paths are not resolved through links, part 3.8).
      let linked = true;
      try { symlinkSync(join(t.work, 'elsewhere'), join(inner, 'link'), 'junction'); } catch { linked = false; }
      if (linked) {
        const viaLink = await t.page.open({ account, action: 'bypass', cwd: `${inner}${sep}link${sep}..` });
        assert.equal(viaLink.status, 200, viaLink.text);
        assert.equal(await cwdOf(viaLink.json.terminal.id), inner, 'the terminal opens in the trusted folder, not where the link points');
      }
    } finally { await t.stop(); }
  });

  test('review 2: a quota slot is released at once when the open fails, and the next open captures', { skip, timeout: 120_000 }, async () => {
    const t = await start({ perAccount: 1 });
    try {
      t.trust([t.work]);
      const account = (await t.page.add('claude', 'Work')).json.id;
      const [profile] = await t.profiles.list('claude');
      const count = async () => (await t.daemon.terminals.client.request('slotCount', { configDir: profile.configDir })).count;

      t.daemon.terminals.open = async () => { throw new Error('the pty host could not start the program'); };
      const failed = await t.page.open({ account, action: 'open', cwd: t.work });
      assert.ok(failed.status >= 400, failed.text);
      assert.equal(await count(), 0, 'the slot is back right after, not after the 30 s lease');
      delete t.daemon.terminals.open; // the real open again

      const next = await t.page.open({ account, action: 'open', cwd: t.work });
      assert.equal(next.status, 200, next.text);
      assert.equal(next.json.capture, true, 'with the cap at 1 the next open gets the slot');
      assert.equal(await count(), 1);
    } finally { await t.stop(); }
  });

  test('step E: open takes an optional project; the settings are read from its root, and a cwd outside it is 400', { skip, timeout: 120_000 }, async () => {
    const t = await start();
    try {
      const account = (await t.page.add('claude', 'Work')).json.id;
      const project = join(t.work, 'project'), inner = join(project, 'packages', 'app'), other = join(t.work, 'other');
      for (const path of [inner, other, `${project}-sibling`]) mkdirSync(path, { recursive: true });
      // A project is one the user added: a real folder that was never added is 404, and nothing is opened for it.
      const before404 = (await t.page.terminals()).json.terminals.length;
      assert.equal((await t.page.open({ account, action: 'open', cwd: inner, project })).status, 404, 'never added');
      assert.equal((await t.page.terminals()).json.terminals.length, before404);
      await t.daemon.projects.add({ path: project });
      await t.daemon.projects.add({ path: other });
      const reads = [];
      const get = t.daemon.settings.get.bind(t.daemon.settings);
      t.daemon.settings.get = (key, where) => { reads.push(where); return get(key, where); };

      const open = await t.page.open({ account, action: 'open', cwd: inner, project });
      assert.equal(open.status, 200, open.text);
      assert.ok(reads.length > 0);
      assert.ok(reads.every(where => where === project), `the workspace settings come from the project root, not the cwd: ${reads.join(', ')}`);
      reads.length = 0;
      await t.page.open({ account, action: 'open', cwd: inner });
      assert.ok(reads.every(where => where === inner), 'without a project the cwd is still the place to look');

      // Outside the project: 400, also through `..`, and nothing was opened for it.
      const before = (await t.page.terminals()).json.terminals.length;
      for (const cwd of [other, `${project}${sep}..${sep}other`, `${project}-sibling`, t.work]) {
        const refused = await t.page.open({ account, action: 'open', cwd, project });
        assert.equal(refused.status, 400, `${cwd}: ${refused.text}`);
        assert.match(refused.json.error, /outside the project/);
      }
      assert.equal((await t.page.terminals()).json.terminals.length, before);
      // A project that is not a path is 400; a path the user did not add (missing, or an existing folder) is 404.
      for (const bad of ['relative', 5, '']) assert.equal((await t.page.open({ account, action: 'open', cwd: inner, project: bad })).status, 400, String(bad));
      for (const unknown of [join(t.work, 'missing'), `${project}-sibling`]) assert.equal((await t.page.open({ account, action: 'open', cwd: inner, project: unknown })).status, 404, unknown);

      // A .code-workspace project: its folders are the project's.
      const workspace = join(t.work, 'two.code-workspace');
      writeFileSync(workspace, JSON.stringify({ folders: [{ path: 'project' }, { path: 'other' }] }));
      await t.daemon.projects.add({ path: workspace });
      assert.equal((await t.page.open({ account, action: 'open', cwd: other, project: workspace })).status, 200);
      const outside = await t.page.open({ account, action: 'open', cwd: t.work, project: workspace });
      assert.equal(outside.status, 400, 'the folder holding the workspace file is not one of its folders');
      // A sign-in without a cwd starts in the home folder and is not held to the project.
      const signIn = await t.page.open({ account, action: 'signIn', project });
      assert.equal(signIn.status, 200, signIn.text);
    } finally { await t.stop(); }
  });

  test('review 6: a cwd that does not answer in time is 400, not a hung request', { skip, timeout: 60_000 }, async () => {
    const data = folder();
    const { DaemonAccounts } = require('../dist/daemon/accounts.js');
    const accounts = new DaemonAccounts({ dataFolder: data, mediaFolder: data, settings: new DaemonSettings({ dataFolder: data }), terminals: {}, statMs: 50, stat: () => new Promise(() => {}) });
    try {
      const { id } = await accounts.add({ provider: 'claude', name: 'x' });
      const started = Date.now();
      await assert.rejects(accounts.open({ account: id, action: 'open', cwd: data }), error => error.status === 400 && /did not answer/.test(error.message));
      assert.ok(Date.now() - started < 5_000);
    } finally { remove(data); }
  });

  test('check 12 for an account: remove closes exactly its terminals with reason host, removes their records, and leaves the other account\'s', { skip, timeout: 120_000 }, async () => {
    const t = await start();
    try {
      t.trust([t.work]);
      const a = (await t.page.add('claude', 'A')).json.id;
      const b = (await t.page.add('claude', 'B')).json.id;
      const events = await t.page.events();
      const open = async account => (await t.page.open({ account, action: 'open', cwd: t.work })).json.terminal.id;
      const a1 = await open(a), a2 = await open(a), b1 = await open(b);
      const [profileA] = (await t.profiles.list('claude')).filter(p => a.endsWith(p.configDir.split(/[\\/]/).pop()));

      const removed = await t.page.remove(a);
      assert.equal(removed.status, 200, removed.text);
      await waitUntil(() => events.of('terminal.closed').length === 2, 15_000, 'two closed events');
      assert.deepEqual(events.of('terminal.closed').map(m => m.terminal).sort(), [a1, a2].sort());
      assert.deepEqual(events.of('terminal.closed').map(m => m.exit.reason), ['host', 'host']);
      const listed = (await t.page.terminals()).json;
      assert.deepEqual(listed.terminals.map(x => x.id), [b1], 'the other account\'s terminal goes on');
      assert.deepEqual(listed.records.map(r => r.id), [b1], 'the records of the closed terminals are removed');
      assert.equal(existsSync(profileA.configDir), false);
      assert.deepEqual((await t.page.accounts()).json.accounts.map(x => x.id), [b]);
      events.socket.close();
    } finally { await t.stop(); }
  });
});
