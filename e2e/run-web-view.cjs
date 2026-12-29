// The Squad view and the Board of the daemon's page in a real browser: `node e2e/run-web-view.cjs [--shots <folder>]` after `npm run build`.
// jsdom loads no frame, so what only a browser decides is checked here: the sandbox and its CSP let the scripts, the styles and the bridge
// of a view run, and keep the rest out. It drives Chrome or Chromium (CHROME, or one on the PATH) over its debugging port, with a profile,
// a data folder and a project of its own, and lets it reach nothing but 127.0.0.1.
const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { WebSocket } = require('ws');
const { codeFor } = require('./web-harness.cjs');
const { withAdmin } = require('../test/ops-site.cjs');
const { startDaemon } = require('../dist/daemon/main.js');
const { driveOwnerCard, ownerTasks } = require('./owner-card.cjs');
const { writeCli } = require('../test/daemon-flow.cjs');

const shots = process.argv.includes('--shots') ? resolve(process.argv[process.argv.indexOf('--shots') + 1]) : undefined;

function findBrowser() {
  if (process.env.CHROME) return process.env.CHROME;
  for (const name of ['google-chrome', 'chromium', 'chromium-browser', 'google-chrome-stable']) {
    try { return execFileSync('which', [name], { encoding: 'utf8' }).trim(); } catch { /* the next one */ }
  }
  throw new Error('No Chrome or Chromium was found. Set CHROME to its path.');
}

async function until(find, what, ms = 15_000) {
  for (const end = Date.now() + ms; ;) {
    const found = await find();
    if (found) return found;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise(done => setTimeout(done, 50));
  }
}

/** The debugging protocol of the browser: one socket, a session for the page and one for each frame of its own process. */
async function connect(address) {
  const socket = new WebSocket(address, { perMessageDeflate: false });
  await new Promise((done, failed) => { socket.once('open', done); socket.once('error', failed); });
  let last = 0;
  const waiting = new Map(), listeners = [];
  socket.on('message', data => {
    const message = JSON.parse(String(data));
    if (message.id) {
      const { done, failed } = waiting.get(message.id);
      waiting.delete(message.id);
      if (message.error) failed(new Error(message.error.message)); else done(message.result);
    } else for (const listener of listeners) listener(message);
  });
  return {
    on: listener => listeners.push(listener),
    send: (method, params = {}, sessionId) => new Promise((done, failed) => { const id = ++last; waiting.set(id, { done, failed }); socket.send(JSON.stringify({ id, method, params, sessionId })); }),
    close: () => socket.close()
  };
}

async function main() {
  const root = mkdtempSync(join(tmpdir(), 'xdev-web-view-'));
  const data = join(root, 'data'), project = join(root, 'shop');
  for (const folder of [data, project, join(root, 'home')]) mkdirSync(folder);
  if (shots) mkdirSync(shots, { recursive: true });
  const git = (...args) => execFileSync('git', ['-c', 'user.name=e2e', '-c', 'user.email=e2e@example.com', ...args], { cwd: project, stdio: 'ignore' });
  writeFileSync(join(project, 'README.md'), '# Shop\n');
  mkdirSync(join(project, '.vscode'));
  writeFileSync(join(project, '.vscode', 'settings.json'), JSON.stringify({ 'xdevAi.sdlc.verifyCommands': ['npm test'] }));
  git('init', '-b', 'main'); git('add', '.'); git('commit', '-m', 'start');
  const daemon = await startDaemon({ data, port: 0, log: () => {}, ptyHost: false });
  let browser, cdp, shot = async () => {};
  const ends = [];
  try {
    await daemon.projects.add({ path: project });
    await daemon.projects.trust({ path: project, trusted: true });
    browser = spawn(findBrowser(), [
      '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${join(root, 'profile')}`, '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
      '--disable-component-update', '--disable-sync', '--disable-extensions', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--window-size=1280,900', 'about:blank'
    ], { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, HOME: join(root, 'home') } });
    let errors = '';
    browser.stderr.on('data', chunk => { errors += chunk; });
    const [, address] = await until(() => /DevTools listening on (ws:\S+)/.exec(errors), 'the browser').catch(error => { throw new Error(`${error.message}\n${errors}`); });
    cdp = await connect(address);
    const problems = [], frames = [];
    const watch = session => Promise.all([cdp.send('Runtime.enable', {}, session), cdp.send('Log.enable', {}, session), cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, session)]);
    cdp.on(({ method, params }) => {
      if (method === 'Runtime.exceptionThrown') problems.push(params.exceptionDetails.exception?.description ?? params.exceptionDetails.text);
      // This daemon runs without a pty host, so its Terminals page gets a 503; and the page has no favicon.
      const known = /\/(favicon\.ico|api\/terminals)$/.test(params?.entry?.url ?? '');
      // The form that is submitted on purpose below, to see that it is refused.
      const refused = /form-action 'none'/.test(params?.entry?.text ?? '');
      if (method === 'Log.entryAdded' && params.entry.level === 'error' && !known && !refused) problems.push(`${params.entry.text} ${params.entry.url ?? ''}`);
      if (method === 'Target.attachedToTarget' && params.targetInfo.type === 'iframe') { frames.push(params.sessionId); void watch(params.sessionId); }
    });
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId: page } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    await watch(page);
    await cdp.send('Page.enable', {}, page);
    const run = async (expression, session = page) => {
      const { result, exceptionDetails } = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true }, session);
      if (exceptionDetails) throw new Error(`${expression}: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`);
      return result.value;
    };
    /** The session of the frame of a view: a sandboxed frame is a target of its own, attached before it has its address. */
    const frameOf = view => until(async () => {
      for (const session of frames) if (await run('location.pathname', session).catch(() => '') === `/view/${view}`) return session;
    }, `the frame of ${view}`);
    const press = label => until(() => run(`(() => { const button = [...document.querySelectorAll('button')].find(item => item.textContent.trim() === ${JSON.stringify(label)}); button?.click(); return Boolean(button); })()`), `the button ${label}`);
    shot = async name => {
      if (!shots) return;
      await new Promise(done => setTimeout(done, 300));
      writeFileSync(join(shots, `${name}.png`), Buffer.from((await cdp.send('Page.captureScreenshot', { format: 'png' }, page)).data, 'base64'));
    };

    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${daemon.port}/#code=${await codeFor(daemon.port, readFileSync(join(data, 'daemon.key')))}` }, page);
    await press('Squad');
    let squad = await frameOf('squad');
    await until(() => run(`document.getElementById('chat-status')?.textContent && !/Loading/.test(document.getElementById('chat-status').textContent)`, squad), 'the state in the Squad view');

    assert.equal(await run('origin', squad), 'null', 'the frame has no origin');
    assert.equal(await run('document.documentElement.dataset.theme', squad), 'dark');
    assert.equal(await run('getComputedStyle(document.body).backgroundColor', squad), 'rgb(21, 22, 26)', 'the theme sheet is used');
    await shot('squad-dark');

    // A browser fires no submit event in a sandbox without allow-forms: then Send and every other form of the view do nothing.
    // Each form is submitted as its button does it, and none may send anything to an address by itself.
    const forms = await run(`(() => {
      const fired = [], all = [...document.forms];
      const take = event => { event.preventDefault(); event.stopImmediatePropagation(); fired.push(event.target.id); };
      window.addEventListener('submit', take, true);
      for (const form of all) { form.noValidate = true; form.requestSubmit(); }
      window.removeEventListener('submit', take, true);
      for (const form of all) form.noValidate = false;
      return { all: all.map(form => form.id), fired };
    })()`, squad);
    assert.ok(forms.all.includes('chat-composer'), JSON.stringify(forms));
    assert.deepEqual(forms.fired, forms.all, 'every form of the view is submitted');
    assert.equal(await run(`new Promise(done => {
      document.addEventListener('securitypolicyviolation', event => done(event.effectiveDirective), { once: true });
      const form = document.body.appendChild(document.createElement('form')); form.action = '/view/board'; form.submit(); form.remove(); setTimeout(() => done('sent'), 2000);
    })`, squad), 'form-action', 'a form sends nothing by itself');

    // A tab of the view, and a button whose action opens a dialog of the page.
    await run(`document.getElementById('show-mcp').click()`, squad);
    await until(() => run(`document.getElementById('show-mcp').getAttribute('aria-pressed') === 'true'`, squad), 'the MCP tab');
    assert.match(await run(`document.getElementById('mcp-confirmIn-hint').textContent`, squad), /A dialog in this page asks you/);
    await shot('squad-mcp-dark');
    const core = await daemon.cores.open(project);
    const answer = core.host.ui.notify('warning', 'Merge the branch into main?', { modal: true, detail: 'xdev/shop-1 has 3 commits.', buttons: ['Merge'] });
    await until(() => run(`Boolean(document.querySelector('[role="alertdialog"]'))`), 'the dialog');
    await shot('dialog-dark');
    await press('Merge');
    assert.equal(await answer, 'Merge');

    // The project brings a check command: the tab says so, and its button asks in the page, outside the frame.
    await run(`document.getElementById('show-project').click()`, squad);
    const commands = () => run(`document.getElementById('project-commands').textContent`, squad);
    await until(async () => /Check commands · the project folder.*not agreed to yet/.test(await commands()), 'the commands on the Project tab');
    await run(`document.getElementById('project-review').click()`, squad);
    await until(() => run(`/Let xDev AI run the check commands/.test(document.querySelector('[role="alertdialog"]')?.textContent) && /npm test/.test(document.querySelector('[role="alertdialog"] .app-detail').textContent)`), 'the question');
    await shot('agree-dark');
    await press('Agree');
    await until(async () => /agreed to on this computer/.test(await commands()), 'the agreement on the tab');
    await run(`document.getElementById('project-commands').scrollIntoView({ block: 'center' })`, squad);
    await shot('project-dark');

    // The section Team: a person connects the project to an operations web in the dialogs of the page, and the tab says what is on.
    const web = await withAdmin({ after: end => ends.push(end) }, undefined, Date.now());
    const { token } = await web.addMachine('admin', 'shop-pc');
    const team = id => run(`document.getElementById('team-${id}').textContent`, squad);
    const teamButtons = () => run(`[...document.querySelectorAll('#project-team button')].filter(item => item.offsetParent && !item.disabled).map(item => item.textContent).join(', ')`, squad);
    const dialog = pattern => until(() => run(`${pattern}.test([...document.querySelectorAll('[role="dialog"], [role="alertdialog"]')].at(-1)?.textContent)`), `the dialog ${pattern}`);
    const pick = pattern => run(`[...document.querySelectorAll('.app-pick-item')].find(item => ${pattern}.test(item.textContent)).click()`);
    const type = value => run(`(() => { const input = [...document.querySelectorAll('[role="dialog"] input')].at(-1); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(value)}); input.dispatchEvent(new Event('input', { bubbles: true })); return input.type; })()`);
    assert.match(await team('web'), /^Not connected: /);
    assert.equal(await teamButtons(), 'Connect, Choose');
    await run(`document.getElementById('team-connect').click()`, squad);
    await dialog(/address of your team/);
    await type(web.base);
    await press('OK');
    await dialog(/how this machine signs in/);
    await run(`[...document.querySelectorAll('.app-pick-item')].find(item => /Paste a machine token/.test(item.textContent)).click()`);
    await dialog(/Paste the token the admin issued/);
    assert.equal(await type(token), 'password', 'the token is not shown');
    await press('OK');
    await dialog(/what else does this project send/);
    await shot('team-share-dark');
    await run(`[...document.querySelectorAll('[role="dialog"] label')].find(item => /Team library/.test(item.textContent)).click()`);
    await press('Choose 1');
    await dialog(/Never sent: API keys/);
    await shot('team-consent-dark');
    await press('Send This Project');
    await until(async () => /^Connected to http:.* Sent too: team library\./.test(await team('web')), 'the connection on the tab');
    await until(async () => /^Library, /.test(await team('library')), 'the library on the tab');
    assert.equal(await teamButtons(), 'Connect again, Sync now, Open, Disconnect, Choose');
    assert.deepEqual((await web.admin('/api/state')).data.projects.map(({ name }) => name), ['shop']);
    await run(`document.getElementById('project-team').scrollIntoView({ block: 'start' })`, squad);
    await shot('team-dark');
    await run(`document.getElementById('team-disconnect').click()`, squad);
    await dialog(/Stop sending this project/);
    await press('Disconnect');
    await until(async () => /^Not connected: /.test(await team('web')), 'the end of sending');
    assert.ok(!(await run('document.documentElement.outerHTML')).includes(token) && !(await run('document.documentElement.outerHTML', squad)).includes(token), 'the token is not in the page');

    // Auto approve: the Workflow tab asks once in the page, then both tabs say that it is on, and turning it off asks nothing.
    await run(`document.getElementById('show-workflow').click()`, squad);
    await run(`document.getElementById('workflow-auto').click()`, squad);
    await dialog(/Who approves the work/);
    await shot('auto-list-dark');
    await pick(/Everything up to Release/);
    await until(() => run(`/Turn on auto approve/.test(document.querySelector('[role="alertdialog"]')?.textContent) && /still ask: merge, push, deploy/.test(document.querySelector('[role="alertdialog"] .app-detail').textContent)`), 'the question of auto approve');
    await shot('auto-dark');
    await press('Turn On');
    await until(() => run(`/Auto approve is on/.test(document.getElementById('workflow-auto-text').textContent)`, squad), 'auto approve on the Workflow tab');
    await shot('workflow-auto-dark');
    await run(`document.getElementById('show-chat').click()`, squad);
    assert.equal(await run(`document.getElementById('chat-auto').hidden`, squad), false);
    await run(`document.getElementById('chat-auto-off').click()`, squad);
    await until(() => run(`document.getElementById('chat-auto').hidden`, squad), 'the end of auto approve');
    assert.equal(await run(`document.querySelector('[role="alertdialog"]')`), null);

    // Product owner mode: the card from an idea to a Release draft, with a stand-in for Claude Code and one account.
    await core.host.settings.update('xdevAi.claudeExecutable', writeCli(root, ownerTasks), 'user');
    await core.host.settings.update('xdevAi.sdlc.verifyCommands', ['git --version'], 'user');
    await core.host.settings.update('xdevAi.squad.codegraph', false, 'user');
    writeFileSync(join(project, '.vscode', 'settings.json'), '{}');
    git('add', '.'); git('commit', '-m', 'no command of the project');
    await daemon.accounts.add({ provider: 'claude', name: 'One' });
    await run(`document.getElementById('show-chat').click()`, squad);
    await until(() => run(`(() => { const button = document.getElementById('chat-assign-all'); if (button.hidden || button.disabled) return false; button.click(); return true; })()`, squad), 'the button that assigns the account');
    await run(`document.getElementById('show-workflow').click()`, squad);
    await run(`document.getElementById('workflow-auto').click()`, squad);
    await dialog(/Who approves the work/);
    await pick(/I approve the requirements/);
    await dialog(/Turn on product owner mode/);
    await shot('owner-question-dark');
    await press('Turn On');
    const other = join(root, 'other');
    mkdirSync(other);
    await daemon.projects.add({ path: other });
    // Another project and back loads the frame again.
    const reopen = async () => {
      await press('Accounts');
      await press('Squad');
      for (const path of [other, project]) {
        await run('window.seen = true', squad);
        await until(() => run(`(() => {
          const select = document.querySelector('[aria-label="Project"]');
          if (![...select?.options ?? []].some(({ value }) => value === ${JSON.stringify(path)})) return false;
          Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(select, ${JSON.stringify(path)});
          select.dispatchEvent(new Event('change', { bubbles: true }));
          return true;
        })()`), 'the list of the projects');
        squad = await until(async () => {
          for (const session of frames) if (await run(`location.pathname === '/view/squad' && !window.seen && /^(?!.*Loading)./.test(document.getElementById('chat-status')?.textContent ?? '')`, session).catch(() => false)) return session;
        }, `the frame of ${path}`);
      }
      return expression => run(expression, squad);
    };
    await driveOwnerCard({ run: expression => run(expression, squad), shot, folder: root, reopen });

    await run(`document.querySelector('[aria-label="Light"], [title="Light"]').click()`);
    await until(() => run(`getComputedStyle(document.body).backgroundColor === 'rgb(246, 247, 249)'`, squad), 'the light theme in the frame');
    await run(`document.getElementById('show-chat').click()`, squad);
    await shot('squad-light');

    await press('Board');
    const board = await frameOf('board');
    await until(() => run(`document.querySelectorAll('.column').length > 3 && !document.body.classList.contains('pending')`, board), 'the columns');
    await shot('board-light');
    await core.host.ui.showDiff({ content: '# Shop\n\nOld text\n' }, { content: '# Shop\n\nNew text\nand more\n' }, 'README.md (branch)');
    await until(() => run(`/\\+ New text/.test(document.querySelector('[role="dialog"] pre')?.textContent)`), 'the diff');
    await shot('diff-light');

    assert.deepEqual(problems, [], 'no error in the console of the page or a frame');
    // What a script in the frame must not reach; last, because the browser writes each refusal to the log as an error.
    assert.equal(await run('(() => { try { return String(parent.document); } catch (error) { return error.name; } })()', squad), 'SecurityError');
    assert.equal(await run('(() => { try { return String(sessionStorage); } catch (error) { return error.name; } })()', squad), 'SecurityError');
    assert.equal(await run(`fetch('/api/projects').then(() => 'reached', () => 'blocked')`, squad), 'blocked');
    assert.equal(await run(`new Promise(done => { try { const socket = new WebSocket('ws://127.0.0.1:${daemon.port}/ws'); socket.onopen = () => done('reached'); socket.onerror = () => done('blocked'); } catch { done('blocked'); } })`, squad), 'blocked');
    console.log('The Squad view and the Board work in a browser frame.');
  } catch (error) {
    await shot('failed').catch(() => undefined);
    throw error;
  } finally {
    cdp?.close();
    if (browser && browser.exitCode === null) { const gone = new Promise(done => browser.once('exit', done)); browser.kill(); await gone; }
    await daemon.stop();
    for (const end of ends) await end();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
