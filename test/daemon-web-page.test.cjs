const assert = require('node:assert/strict');
const { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { basename, join } = require('node:path');
const { test, describe, before, after } = require('node:test');
const { startDaemon } = require('../dist/daemon/main.js');
const { codeFor, loadPage, until } = require('../e2e/web-harness.cjs');

// The built page (dist/daemon/web/app.js) run in jsdom against a real daemon (e2e/web-harness.cjs): sign-in, the pages, and the confirms
// before a change. jsdom has no layout and no canvas; what only a browser shows is not covered here.

describe('the page in jsdom', () => {
  let data, daemon, key, folder;
  before(async () => {
    data = mkdtempSync(join(tmpdir(), 'xdev-page-'));
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'xdev-page-project-')));
    mkdirSync(join(folder, 'app'));
    daemon = await startDaemon({ data, port: 0, log: () => {}, ptyHost: false });
    key = readFileSync(join(data, 'daemon.key'));
  });
  after(async () => { await daemon.stop(); rmSync(data, { recursive: true, force: true }); rmSync(folder, { recursive: true, force: true }); });

  const open = async () => loadPage(`http://127.0.0.1:${daemon.port}/#code=${await codeFor(daemon.port, key)}`, daemon.port);

  test('without a code or a session it asks for xdev-ai open and calls nothing', async () => {
    const page = loadPage(`http://127.0.0.1:${daemon.port}/`, daemon.port);
    await until(() => /Sign in with xdev-ai open/.test(page.text()), 'the sign-in screen');
    assert.match(page.text(), /Not signed in/);
    assert.equal(page.sockets.length, 0);
    assert.deepEqual(page.errors, []);
    page.close();
  });

  test('with a code it signs in, drops the code from the address, and opens the shell with its pages and the events socket', async () => {
    const page = await open();
    await until(() => page.button('Projects'), 'the navigation');
    assert.equal(page.window.location.href, `http://127.0.0.1:${daemon.port}/`);
    for (const label of ['Terminals', 'Accounts', 'Projects', 'Settings']) assert.ok(page.button(label), `${label} in the navigation`);
    await until(() => page.sockets.length === 1, 'the events socket');
    assert.equal(page.sockets[0].address, `ws://127.0.0.1:${daemon.port}/ws`);
    // This daemon has no pty host: the Terminals page says so with a way to retry, not an empty page.
    await until(() => /The terminals did not load/.test(page.text()), 'the terminals error state');
    assert.match(page.text(), /This daemon runs without terminals/);
    assert.ok(page.button('Try again'));
    assert.deepEqual(page.errors, []);
    page.close();
  });

  test('the theme switch sets dark and light on the page', async () => {
    const page = await open();
    await until(() => page.button('Projects'), 'the shell');
    const root = page.window.document.documentElement;
    await until(() => root.getAttribute('data-theme') === 'dark', 'the dark theme');
    page.click(page.window.document.querySelector('[aria-label="Light"], [title="Light"]'));
    await until(() => root.getAttribute('data-theme') === 'light', 'the light theme');
    assert.equal(page.window.localStorage.getItem('xdev.theme'), 'light');
    page.close();
  });

  test('Projects: empty, add by path, a bad path, trust with a confirm, and remove with a confirm', async () => {
    const page = await open();
    await until(() => page.button('Projects'), 'the shell');
    page.click(page.button('Projects'));
    await until(() => /No projects yet/.test(page.text()), 'the empty state');

    // A path that is not a folder is refused and the dialog says why.
    page.click(page.button('Add project'));
    await until(() => page.dialog(), 'the add dialog');
    page.type(page.dialog().querySelector('input'), join(folder, 'missing'));
    page.click(page.button('Add project', page.dialog()));
    await until(() => page.dialog() && page.dialog().querySelector('[role="alert"]'), 'the refusal');
    assert.equal((await daemon.projects.list()).projects.length, 0);

    page.type(page.dialog().querySelector('input'), join(folder, 'app'));
    page.click(page.button('Add project', page.dialog()));
    await until(() => !page.dialog() && /Not trusted/.test(page.text()), 'the project in the list');
    assert.match(page.text(), new RegExp(basename(join(folder, 'app'))));
    assert.equal((await daemon.projects.list()).projects.length, 1);

    // Trust asks first and says what it allows; cancelling changes nothing.
    const toggle = page.window.document.querySelector('input[role="switch"]');
    page.click(toggle);
    await until(() => page.dialog(), 'the trust dialog');
    assert.match(page.dialog().textContent, /Trust app\?/);
    assert.match(page.dialog().textContent, /checks and workspace commands/);
    assert.match(page.dialog().textContent, /bypass permissions/);
    page.click(page.button('Cancel', page.dialog()));
    await until(() => !page.dialog(), 'the dialog closed');
    assert.equal((await daemon.projects.list()).projects[0].trusted, false);

    page.click(toggle);
    await until(() => page.dialog(), 'the trust dialog again');
    page.click(page.button('Trust project', page.dialog()));
    await until(() => !page.dialog() && /Trusted/.test(page.text()) && !/Not trusted/.test(page.text()), 'the project trusted');
    assert.equal((await daemon.projects.list()).projects[0].trusted, true);

    // Remove names the project, withdraws its trust, and forgets it.
    page.click(page.window.document.querySelector('button[aria-label="Remove app"]'));
    await until(() => page.dialog(), 'the remove dialog');
    assert.match(page.dialog().textContent, /Remove app\?/);
    assert.match(page.dialog().textContent, /not touched/);
    page.click(page.button('Remove project', page.dialog()));
    await until(() => /No projects yet/.test(page.text()), 'the empty state again');
    assert.equal((await daemon.projects.list()).projects.length, 0);
    assert.equal(JSON.parse(readFileSync(join(data, 'trust.json'), 'utf8')).folders.length, 0, 'its trust went with it');
    assert.deepEqual(page.errors, []);
    page.close();
  });

  test('review 3: trusting a workspace sends the folders the confirm showed; a changed file is refused with the daemon\'s message', async () => {
    const workspace = join(folder, 'team.code-workspace');
    mkdirSync(join(folder, 'one'), { recursive: true });
    mkdirSync(join(folder, 'two'), { recursive: true });
    require('node:fs').writeFileSync(workspace, JSON.stringify({ folders: [{ path: 'one' }] }));
    await daemon.projects.add({ path: workspace });
    try {
      const page = await open();
      await until(() => page.button('Projects'), 'the shell');
      page.click(page.button('Projects'));
      await until(() => /team\.code-workspace/.test(page.text()), 'the workspace in the list');
      const switchOf = () => page.window.document.querySelector('input[role="switch"][aria-label="Trust team.code-workspace"]') ?? page.window.document.querySelector('input[role="switch"]');

      // The page showed [one]; the file lists [one, two] by the time Trust is pressed.
      page.click(switchOf());
      await until(() => page.dialog(), 'the trust dialog');
      assert.match(page.dialog().textContent, /one/);
      require('node:fs').writeFileSync(workspace, JSON.stringify({ folders: [{ path: 'one' }, { path: 'two' }] }));
      page.click(page.button('Trust project', page.dialog()));
      await until(() => /folders changed; look again/.test(page.text()), 'the daemon\'s message');
      assert.equal((await daemon.projects.list()).projects.find(project => project.path === workspace).trusted, false);

      // After a look again (a reload of the list) the page sends the new folders and the trust goes through.
      page.click(page.button('Cancel', page.dialog()));
      await until(() => !page.dialog(), 'the dialog closed');
      // The list was reloaded after the refusal; the confirm may open before that lands, so it is opened again until it lists both.
      for (let tries = 0; tries < 40; tries++) {
        page.click(switchOf());
        await until(() => page.dialog(), 'the trust dialog again');
        if (/two/.test(page.dialog().textContent)) break;
        page.click(page.button('Cancel', page.dialog()));
        await until(() => !page.dialog(), 'the dialog closed');
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      assert.match(page.dialog().textContent, /two/, 'the confirm lists both folders');
      page.click(page.button('Trust project', page.dialog()));
      await until(() => !page.dialog(), 'the dialog closed after the trust');
      for (let tries = 0; tries < 100 && !(await daemon.projects.list()).projects.find(project => project.path === workspace).trusted; tries++) await new Promise(resolve => setTimeout(resolve, 50));
      assert.equal((await daemon.projects.list()).projects.find(project => project.path === workspace).trusted, true);
      page.close();
    } finally { await daemon.projects.remove({ path: workspace }); }
  });

  test('Accounts: a section per provider, add, rename, and remove with a confirm that says what is deleted', async () => {
    const page = await open();
    await until(() => page.button('Accounts'), 'the shell');
    page.click(page.button('Accounts'));
    await until(() => /No Codex accounts yet/.test(page.text()), 'the empty sections');
    for (const name of ['Claude Code', 'Codex', 'Gemini CLI']) assert.match(page.text(), new RegExp(name));
    assert.match(page.text(), /Paid API key, Vertex AI/);

    page.click(page.button('Add account'));
    await until(() => page.dialog(), 'the add dialog');
    page.click(page.button('Add account', page.dialog()));
    await until(() => page.dialog().querySelector('[role="alert"]'), 'the name is required');
    page.type(page.dialog().querySelector('input'), 'Work');
    page.click(page.button('Add account', page.dialog()));
    await until(() => !page.dialog() && page.window.document.querySelector('button[aria-label="Remove Work"]'), 'the account in the list');
    const accounts = (await daemon.accounts.list()).accounts;
    assert.deepEqual(accounts.map(account => [account.provider, account.name]), [['claude', 'Work']]);
    assert.match(page.text(), /No quota reading yet/);

    page.click(page.window.document.querySelector('button[aria-label="Rename Work"]'));
    await until(() => page.dialog(), 'the rename dialog');
    page.type(page.dialog().querySelector('input'), 'Personal');
    page.click(page.button('Rename', page.dialog()));
    await until(() => page.window.document.querySelector('button[aria-label="Remove Personal"]'), 'the new name');
    assert.equal((await daemon.accounts.list()).accounts[0].name, 'Personal');

    page.click(page.window.document.querySelector('button[aria-label="Remove Personal"]'));
    await until(() => page.dialog(), 'the remove dialog');
    assert.match(page.dialog().textContent, /closes the terminals/);
    assert.match(page.dialog().textContent, /deletes its folder/);
    assert.match(page.dialog().textContent, /cannot be undone/);
    assert.equal((await daemon.accounts.list()).accounts.length, 1, 'nothing is removed before the confirm');
    page.click(page.button('Remove account', page.dialog()));
    await until(() => !page.window.document.querySelector('button[aria-label="Remove Personal"]'), 'the account removed');
    assert.equal((await daemon.accounts.list()).accounts.length, 0);
    assert.deepEqual(page.errors, []);
    page.close();
  });

  test('Settings: a row per setting, user and workspace levels, and a confirm before a locked setting changes', async () => {
    await daemon.projects.add({ path: join(folder, 'app') });
    const page = await open();
    await until(() => page.button('Settings'), 'the shell');
    page.click(page.button('Settings'));
    await until(() => page.window.document.getElementById('row-xdevAi.claudeExecutable'), 'the settings');
    assert.ok(page.window.document.querySelectorAll('.settings-item').length > 50, 'every setting of package.json has a row');
    assert.match(page.window.document.getElementById('row-xdevAi.claudeExecutable').textContent, /Locked/);

    // A locked setting: the page asks, names the new value, and writes only after the confirm.
    const row = page.window.document.getElementById('row-xdevAi.claudeExecutable');
    page.type(row.querySelector('input'), 'C:\\tools\\claude.exe');
    page.click(page.button('Save', row));
    await until(() => page.dialog(), 'the locked-setting confirm');
    assert.match(page.dialog().textContent, /Change xdevAi\.claudeExecutable\?/);
    assert.match(page.dialog().textContent, /C:\\tools\\claude\.exe/);
    assert.equal(daemon.settings.inspect('xdevAi.claudeExecutable').user, undefined, 'nothing is written before the confirm');
    page.click(page.button('Cancel', page.dialog()));
    await until(() => !page.dialog(), 'the confirm closed');
    assert.equal(daemon.settings.inspect('xdevAi.claudeExecutable').user, undefined, 'cancelling writes nothing');
    page.click(page.button('Save', row));
    await until(() => page.dialog(), 'the confirm again');
    page.click(page.button('Change setting', page.dialog()));
    await until(() => !page.dialog() && daemon.settings.get('xdevAi.claudeExecutable') === 'C:\\tools\\claude.exe', 'the value written');

    // A number outside its range is refused before it is sent.
    const lines = page.window.document.getElementById('row-xdevAi.web.scrollbackLines');
    if (lines) {
      page.type(lines.querySelector('input'), '5');
      page.click(page.button('Save', lines));
      await until(() => lines.querySelector('[role="alert"]'), 'the range error');
      assert.match(lines.textContent, /from 500 to 50000/);
    }
    assert.deepEqual(page.errors, []);
    page.close();
  });

  test('Settings: the workspace level of a project, and a program setting stays at the user level', async () => {
    const project = join(folder, 'app');
    const page = await open();
    await until(() => page.button('Settings'), 'the shell');
    page.click(page.button('Settings'));
    await until(() => page.window.document.getElementById('row-xdevAi.claudeExecutable'), 'the settings');
    const select = page.window.document.querySelector('select[aria-label="Project"]');
    await until(() => [...select.options].some(option => option.value === project), 'the project in the list');
    assert.equal(page.button('Workspace').disabled, true, 'no workspace level without a project');
    select.value = project;
    select.dispatchEvent(new page.window.Event('change', { bubbles: true }));
    await until(() => !page.button('Workspace').disabled, 'the workspace level offered');
    page.click(page.button('Workspace'));
    await until(() => /Set at the user level/.test(page.window.document.getElementById('row-xdevAi.claudeExecutable').textContent), 'a program setting is user level only');
    assert.equal(page.window.document.getElementById('row-xdevAi.claudeExecutable').querySelector('input'), null);
    page.close();
  });

  test('Settings: Sign out ends the session and returns to the sign-in screen', async () => {
    const page = await open();
    await until(() => page.button('Settings'), 'the shell');
    page.click(page.button('Settings'));
    await until(() => page.button('Sign out'), 'the session section');
    page.click(page.button('Sign out'));
    await until(() => /Sign in with xdev-ai open/.test(page.text()), 'the sign-in screen');
    assert.equal(page.window.sessionStorage.getItem('xdev.session'), null);
    page.close();
  });

  // Desktop spec section 6, widened by the reviewer on 2026-12-15: every text that names the way back in follows the user agent.
  const { sessionTexts } = require('../dist/daemon/web/session.js');
  const agents = {
    browser: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/150.0 Safari/537.36',
    desktop: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/150.0 Electron/45.7.0 Safari/537.36 XDevAIDesktop/0.42.0'
  };
  for (const [name, userAgent] of Object.entries(agents)) {
    const desktop = name === 'desktop';
    const texts = sessionTexts(userAgent);
    /** In the desktop app no text names the command; in a browser the command is named where the texts are. */
    const noCommand = page => assert.equal(/xdev-ai open/.test(page.text()), false, `no "xdev-ai open" in: ${page.text()}`);

    test(`${name}: the sign-in screen names ${desktop ? 'the app menu' : 'xdev-ai open'}`, async () => {
      const page = loadPage(`http://127.0.0.1:${daemon.port}/`, daemon.port, { userAgent });
      assert.equal(page.window.navigator.userAgent, userAgent);
      await until(() => page.text().includes(texts.signInTitle), 'the sign-in screen');
      assert.ok(page.text().includes(texts.signInHint));
      assert.ok(page.text().includes(texts.signedOut));
      if (desktop) noCommand(page); else assert.match(page.text(), /Run xdev-ai open in a terminal/);
      assert.deepEqual(page.errors, []);
      page.close();
    });

    test(`${name}: Settings' sign-out texts and the screen after Sign out`, async () => {
      const signedIn = loadPage(`http://127.0.0.1:${daemon.port}/#code=${await codeFor(daemon.port, key)}`, daemon.port, { userAgent });
      await until(() => signedIn.button('Settings'), 'the shell');
      signedIn.click(signedIn.button('Settings'));
      await until(() => signedIn.button('Sign out'), 'the session section');
      assert.ok(signedIn.text().includes(`Ends this page's session. ${texts.signInAgain}`));
      signedIn.click(signedIn.button('Sign out everywhere'));
      await until(() => signedIn.dialog(), 'the sign-out-everywhere dialog');
      assert.ok(signedIn.dialog().textContent.includes(texts.signInAgain));
      if (desktop) noCommand(signedIn);
      signedIn.click(signedIn.button('Cancel', signedIn.dialog()));
      await until(() => !signedIn.dialog(), 'the dialog closed');
      signedIn.click(signedIn.button('Sign out'));
      await until(() => signedIn.text().includes(texts.signedOutByUser), 'the signed-out screen');
      assert.ok(signedIn.text().includes(texts.signInTitle));
      if (desktop) noCommand(signedIn); else assert.match(signedIn.text(), /Signed out\. Run xdev-ai open to sign in again\./);
      signedIn.close();
    });

    test(`${name}: a session the daemon ended says so with ${desktop ? 'the app menu' : 'xdev-ai open'}`, async () => {
      const page = loadPage(`http://127.0.0.1:${daemon.port}/#code=${await codeFor(daemon.port, key)}`, daemon.port, { userAgent, realSockets: true });
      // Wait for the open /ws socket: the daemon then closes it with 4401 when the session ends, and the page shows that at once.
      // Ended earlier, the socket's daemon proof (/api/session/verify) fails for the ended id and the page says "did not prove".
      await until(() => page.sockets[0]?.readyState === 1, 'the events socket open');
      const { secret } = JSON.parse(page.window.sessionStorage.getItem('xdev.session'));
      const ended = await page.window.fetch('/api/session/end', { method: 'POST', headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' }, body: '{}' });
      assert.equal(ended.ok, true);
      await until(() => page.text().includes(texts.sessionEnded), 'the ended-session screen');
      if (desktop) noCommand(page); else assert.match(page.text(), /Your session ended\. Run xdev-ai open\./);
      page.close();
    });
  }
});
