const assert = require('node:assert/strict');
const { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test, describe, before, after } = require('node:test');
const { startDaemon } = require('../dist/daemon/main.js');
const { DaemonSettings } = require('../dist/daemon/settings.js');
const { cliOptions, client, ptyLibrary } = require('../e2e/pty-harness.cjs');
const { codeFor, loadPage, until } = require('../e2e/web-harness.cjs');

/** A program the daemon can start as the CLI of an account: e2e/fake-pty-cli.cjs in echo mode with the arguments it was given. */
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

// The Terminals page against a real pty host (docs/specs/2026-12-12-standalone-web-design.md parts 3.3 and 3.5): a ticket from the
// daemon, a real WebSocket to port Q, the screen and live output in xterm.js, and the paste rules. jsdom has no layout, so sizes and
// anything drawn are not covered.

// The library the daemon's loader picks (@lydell/node-pty, then node-pty).
const skip = ptyLibrary().skip ?? false;

describe('the Terminals page', { skip }, () => {
  let data, bin, work, daemon, key;
  before(async () => {
    data = mkdtempSync(join(tmpdir(), 'xdev-page-terminals-'));
    bin = mkdtempSync(join(tmpdir(), 'xdev-page-bin-'));
    work = realpathSync(mkdtempSync(join(tmpdir(), 'xdev-page-work-')));
    mkdirSync(join(work, 'one'));
    mkdirSync(join(work, 'two'));
    await new DaemonSettings({ dataFolder: data }).set('xdevAi.claudeExecutable', fakeCli(bin, 'claude'));
    daemon = await startDaemon({ data, port: 0, log: () => {} });
    key = readFileSync(join(data, 'daemon.key'));
  });
  after(async () => {
    await daemon.stop();
    // The pty host is detached and outlives the daemon: end it with its terminals.
    const record = client.findPtyHost(data);
    if (record) try { process.kill(record.pid); } catch { /* gone */ }
    for (const path of [data, bin, work]) try { rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* left in the temporary folder */ }
  });

  const open = async () => loadPage(`http://127.0.0.1:${daemon.port}/#code=${await codeFor(daemon.port, key)}`, daemon.port, { realSockets: true });
  const screen = page => [...page.window.document.querySelectorAll('.xterm-rows > div')].map(row => row.textContent).join('\n');

  test('with no terminal it says so and points at the accounts', async () => {
    const page = await open();
    await until(() => /No terminals open/.test(page.text()), 'the empty state');
    assert.ok(page.button('Open a terminal'));
    page.click(page.button('Open a terminal'));
    await until(() => /Add account/.test(page.text()), 'the Accounts page');
    page.close();
  });

  test('a terminal opens as a tab, attaches with a ticket on port Q, shows its screen, and takes a paste with the end mark removed', async () => {
    const opened = await daemon.terminals.open(cliOptions('echo', ['page']));
    const page = await open();
    await until(() => page.window.document.querySelector('[role="tab"], .ws-tab'), 'the tab');
    assert.match(page.text(), /fake echo/);

    // The stream: /term/<id> on the pty host's port, the stream subprotocol and a ticket.
    await until(() => page.sockets.some(socket => socket.address.includes('/term/')), 'the terminal stream');
    const stream = page.sockets.find(socket => socket.address.includes('/term/'));
    assert.equal(stream.address, `ws://127.0.0.1:${daemon.terminals.port}/term/${encodeURIComponent(opened.id)}`);
    assert.equal(stream.protocols[0], 'xdev.v1');
    assert.match(stream.protocols[1], /^xdev\.ticket\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/);
    assert.equal(stream.refused, undefined, 'the pty host took the ticket and the origin');

    // The mirror's screen comes first, then the live output: the fake CLI prints "ready" and its arguments.
    await until(() => /argv \["page"\]/.test(screen(page)), 'the program\'s output in the terminal');
    assert.ok(!page.window.document.querySelector('[role="region"][aria-label^="Terminal"][aria-busy="true"]'), 'connected');

    // Paste: the end-of-paste mark is removed before the text goes on, so the program receives "ab".
    const target = page.window.document.querySelector('.xterm');
    const paste = text => {
      const event = new page.window.Event('paste', { bubbles: true, cancelable: true });
      event.clipboardData = { getData: () => text };
      target.dispatchEvent(event);
      return event;
    };
    const event = paste('a\x1b[201~b');
    assert.equal(event.defaultPrevented, true, 'the page takes the paste itself');
    await until(() => /text ab/.test(screen(page)), 'the pasted text, without the mark, in the program\'s echo');
    assert.ok(!/got [0-9a-f]*1b5b3230317e/.test(screen(page)), 'the program never saw the end mark');

    // A paste over 1 MB is refused with a message and nothing is sent.
    const before = screen(page);
    paste('x'.repeat(1024 * 1024 + 1));
    await until(() => /The paste was not sent/.test(page.text()), 'the refusal message');
    assert.match(page.text(), /A paste over 1 MB is refused/);
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(screen(page), before, 'nothing reached the program');
    assert.deepEqual(page.errors, []);
    page.close();
  });

  test('closing a terminal asks first and says what is lost; then the tab goes', async () => {
    const opened = await daemon.terminals.open(cliOptions('echo', ['to-close'], { name: 'to close' }));
    const page = await open();
    const tab = await until(() => [...page.window.document.querySelectorAll('[role="tab"]')].find(element => /to close/.test(element.textContent)), 'the tab');
    page.click(tab);
    await until(() => page.window.document.querySelector('[role="region"][aria-label="Terminal to close"]'), 'the terminal of that tab');
    page.click(page.button('Close terminal'));
    await until(() => page.dialog(), 'the confirm');
    assert.match(page.dialog().textContent, /Close .*\?/);
    assert.match(page.dialog().textContent, /cannot be undone/);
    assert.ok((await daemon.terminals.list()).terminals.some(terminal => terminal.id === opened.id), 'nothing is closed before the confirm');
    page.click(page.button('Close terminal', page.dialog()));
    await until(() => !(/to close/.test(page.text())), 'the tab gone');
    assert.ok(!(await daemon.terminals.list()).terminals.some(terminal => terminal.id === opened.id));
    page.close();
  });

  test('Accounts: open a terminal in a folder of a project; a bypass session needs trust and asks once more', async () => {
    await daemon.accounts.add({ provider: 'claude', name: 'Work' });
    const workspace = join(work, 'team.code-workspace');
    writeFileSync(workspace, JSON.stringify({ folders: [{ path: 'one' }, { path: 'two' }] }));
    await daemon.projects.add({ path: workspace });
    const [{ folders }] = (await daemon.projects.list()).projects.filter(project => project.path === workspace);
    assert.equal(folders.length, 2);

    const page = await open();
    const accounts = async () => {
      await until(() => page.button('Accounts'), 'the shell');
      page.click(page.button('Accounts'));
      await until(() => page.button('Open terminal'), 'the account with its Open terminal');
    };
    // The Accounts page loads /api/projects beside the accounts, and the open dialog picks its first project when it opens. Opened
    // before that load answered, it starts with "No project"; the projects show in its Project list once loaded. Choose it there.
    const openDialog = async () => {
      page.click(page.button('Open terminal'));
      await until(() => page.dialog(), 'the open dialog');
      const select = await until(() => [...page.dialog().querySelectorAll('select')].find(item => [...item.options].some(option => option.value === workspace)), 'the project in the open dialog');
      if (select.value !== workspace) {
        select.value = workspace;
        select.dispatchEvent(new page.window.Event('change', { bubbles: true }));
      }
    };
    await accounts();

    // Open: the project's two folders are offered; the second is chosen.
    await openDialog();
    const folder = await until(() => [...page.dialog().querySelectorAll('select')].find(select => [...select.options].some(option => option.value === folders[1])), 'the folder choice');
    folder.value = folders[1];
    folder.dispatchEvent(new page.window.Event('change', { bubbles: true }));
    page.click(page.button('Open terminal', page.dialog()));
    await until(() => !page.dialog() && /argv \[/.test(page.window.document.body.textContent), 'the terminal, shown on the Terminals page');
    const records = (await daemon.terminals.list()).records;
    assert.ok(records.some(record => record.cwd === folders[1]), 'it started in the chosen folder');

    // Bypass in an untrusted project: said so, and not offered.
    page.click(page.button('Accounts'));
    await until(() => page.button('Open terminal'), 'the Accounts page again');
    await openDialog();
    page.click(page.button('Bypass permissions', page.dialog()));
    await until(() => /This project is not trusted/.test(page.dialog().textContent), 'the untrusted warning');
    assert.equal(page.button('Continue', page.dialog()).disabled, true);
    page.click(page.button('Cancel', page.dialog()));
    await until(() => !page.dialog(), 'the dialog closed');

    // Trusted: it asks once more, names the folder, and only then opens it with the bypass flag.
    await daemon.projects.trust({ path: workspace, trusted: true, folders });
    page.click(page.button('Terminals'));
    await until(() => page.window.document.querySelector('[role="tab"]'), 'the Terminals page');
    await accounts();
    await openDialog();
    page.click(page.button('Bypass permissions', page.dialog()));
    await until(() => page.button('Continue', page.dialog()) && !page.button('Continue', page.dialog()).disabled, 'bypass offered');
    page.click(page.button('Continue', page.dialog()));
    await until(() => /Open a bypass session in/.test(page.dialog()?.textContent ?? ''), 'the second question');
    assert.match(page.dialog().textContent, /without asking you first/);
    const before = (await daemon.terminals.list()).terminals.length;
    page.click(page.button('Open bypass session', page.dialog()));
    await until(() => !page.dialog() && /dangerously-skip-permissions/.test(page.window.document.body.textContent), 'the bypass terminal');
    assert.equal((await daemon.terminals.list()).terminals.length, before + 1);
    assert.deepEqual(page.errors, []);
    page.close();
  });
});
