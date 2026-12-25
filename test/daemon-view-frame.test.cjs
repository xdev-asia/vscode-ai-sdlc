// Check 2.8 of the phase 2 plan: what a view frame can reach, and what the page passes on for it. The page runs in jsdom, which loads no
// frame: a message of the frame is an event from its window. e2e/run-web-view.cjs does the same in a real browser.
const assert = require('node:assert/strict');
const { readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { open } = require('./daemon-page.cjs');
const { codeFor, loadPage, until } = require('../e2e/web-harness.cjs');

async function page(t) {
  const it = await open(t);
  const { daemon, data } = it;
  const web = loadPage(`http://127.0.0.1:${daemon.port}/#code=${await codeFor(daemon.port, readFileSync(join(data, 'daemon.key')))}`, daemon.port, { realSockets: true });
  t.after(() => web.close());
  await until(() => web.button('Squad') && /Connected/.test(web.text()), 'the shell');
  const frame = title => web.window.document.querySelector(`iframe[title="${title}"]`);
  /** What the page posts to a frame. */
  const watch = title => { const got = []; frame(title).contentWindow.postMessage = message => got.push(JSON.parse(JSON.stringify(message))); return got; };
  const from = (source, data) => web.window.dispatchEvent(new web.window.MessageEvent('message', { data, source }));
  return { ...it, web, frame, watch, from };
}

test('the API refuses a request from a frame, which has no origin', { timeout: 60_000 }, async t => {
  const { daemon } = await open(t);
  const url = path => `http://127.0.0.1:${daemon.port}${path}`;
  assert.equal((await fetch(url('/api/projects'), { headers: { Origin: 'null' } })).status, 403);
  assert.equal((await fetch(url('/api/session'), { method: 'POST', headers: { Origin: 'null', 'Content-Type': 'application/json' }, body: '{}' })).status, 403);
});

test('without a project the Squad page asks for one', { timeout: 60_000 }, async t => {
  const { web, frame } = await page(t);
  web.click(web.button('Squad'));
  await until(() => /No project to show/.test(web.text()), 'the empty state');
  assert.equal(frame('Squad'), null);
  web.click(web.button('Open Projects'));
  await until(() => /No projects yet/.test(web.text()), 'the projects');
});

test('the frame is sandboxed; its list of messages goes on, and another window or type does not', { timeout: 60_000 }, async t => {
  const { daemon, web, frame, watch, from, project } = await page(t);
  const path = await project('app');
  const core = await daemon.cores.open(path);
  const seen = [];
  const { receive } = core.controller;
  core.controller.receive = (message, ...rest) => { seen.push(message.type); return receive.call(core.controller, message, ...rest); };
  web.click(web.button('Squad'));
  await until(() => frame('Squad'), 'the frame');
  assert.equal(frame('Squad').getAttribute('sandbox'), 'allow-scripts allow-forms');
  assert.match(frame('Squad').getAttribute('src'), /^\/view\/squad#theme=dark$/);
  const got = watch('Squad');
  const inside = frame('Squad').contentWindow;
  from(inside, { xdev: 'view', message: { type: 'ready' } });
  await until(() => got.some(({ xdev, message }) => xdev === 'message' && message.type === 'state'), 'the state');
  from(web.window, { xdev: 'view', message: { type: 'stop' } });
  from(inside, { xdev: 'view', message: { type: 'answer', value: true } });
  from(inside, { type: 'stop' });
  from(inside, { xdev: 'view', message: { type: 'copy', role: 'Lead' } });
  await until(() => seen.includes('copy'), 'the message on the list');
  assert.deepEqual(seen, ['ready', 'copy']);
  assert.deepEqual(web.errors, []);
});

test('a view that is hidden is told nothing, keeps its frame, and catches up when it is shown again', { timeout: 60_000 }, async t => {
  const { daemon, web, frame, watch, from, project } = await page(t);
  const path = await project('app');
  web.click(web.button('Squad'));
  await until(() => frame('Squad'), 'the frame');
  const before = frame('Squad');
  const got = watch('Squad');
  from(before.contentWindow, { xdev: 'view', message: { type: 'ready' } });
  await until(() => got.length, 'the state');
  const { surface } = await daemon.cores.open(path);
  web.click(web.button('Settings'));
  await until(() => !surface.squadVisible(), 'the hidden view');
  assert.equal(frame('Squad'), before);
  got.length = 0;
  web.click(web.button('Squad'));
  await until(() => got.some(({ message }) => message?.type === 'state'), 'the state again');
  assert.equal(frame('Squad'), before);
});

test('the state a view kept comes back with the next frame, and the theme follows the page', { timeout: 60_000 }, async t => {
  const { web, frame, watch, from, project } = await page(t);
  await project('one');
  const second = await project('two');
  web.click(web.button('Squad'));
  await until(() => frame('Squad'), 'the frame');
  const got = watch('Squad');
  from(frame('Squad').contentWindow, { xdev: 'state', state: { view: 'mcp' } });
  web.click(web.window.document.querySelector('[aria-label="Light"], [title="Light"]'));
  await until(() => got.some(({ xdev, theme }) => xdev === 'theme' && theme === 'light'), 'the theme');
  const select = web.window.document.querySelector('select[aria-label="Project"]');
  const choose = value => { select.value = value; select.dispatchEvent(new web.window.Event('change', { bubbles: true })); };
  const [first] = [...select.options].map(option => option.value);
  choose(second);
  await until(() => frame('Squad').getAttribute('src') === '/view/squad#theme=light', 'the other project');
  assert.equal(web.window.localStorage.getItem('xdev.project'), second);
  choose(first);
  await until(() => /state=/.test(frame('Squad').getAttribute('src')), 'the kept state');
  assert.deepEqual(JSON.parse(new URLSearchParams(frame('Squad').getAttribute('src').split('#')[1]).get('state')), { view: 'mcp' });
});

test('the dialogs of a core show in the page, and a refused text stays with the reason', { timeout: 60_000 }, async t => {
  const { daemon, web, project } = await page(t);
  const { host: { ui } } = await daemon.cores.open(await project('app'));
  const merged = ui.notify('warning', 'Merge the branch?', { modal: true, detail: 'Into main', buttons: ['Merge', 'Open the diff'] });
  await until(() => web.dialog(), 'the question');
  assert.match(web.dialog().textContent, /Merge the branch\?.*app.*Into main/);
  assert.equal(web.dialog().getAttribute('role'), 'alertdialog');
  web.click(web.button('Merge', web.dialog()));
  assert.equal(await merged, 'Merge');
  await until(() => !web.dialog(), 'the end of the question');

  const typed = ui.input({ title: 'Branch', prompt: 'Name of the branch', value: 'x', validate: value => (value === 'main' ? undefined : 'Enter main.') });
  await until(() => web.dialog(), 'the text dialog');
  web.click(web.button('OK', web.dialog()));
  await until(() => /Enter main\./.test(web.dialog().textContent), 'the reason');
  web.type(web.dialog().querySelector('input'), 'main');
  web.click(web.button('OK', web.dialog()));
  assert.equal(await typed, 'main');

  const picked = ui.pick([{ label: 'one', description: 'first' }, { label: 'two', detail: 'second' }], { title: 'Which?' });
  await until(() => /Which\?/.test(web.dialog()?.textContent), 'the list');
  web.click([...web.dialog().querySelectorAll('.app-pick-item')][1]);
  assert.equal((await picked).label, 'two');

  const many = ui.pickMany([{ label: 'one', picked: true }, { label: 'two' }], { title: 'Which ones?' });
  await until(() => /Which ones\?/.test(web.dialog()?.textContent), 'the boxes');
  web.click([...web.dialog().querySelectorAll('input[type="checkbox"]')][1]);
  await until(() => web.button('Choose 2', web.dialog()), 'the count');
  web.click(web.button('Choose 2', web.dialog()));
  assert.deepEqual((await many).map(({ label }) => label), ['one', 'two']);

  const cancelled = ui.pickFile({ title: 'A folder', folders: true });
  await until(() => /Path of the folder/.test(web.dialog()?.textContent), 'the path');
  web.click(web.button('Cancel', web.dialog()));
  assert.equal(await cancelled, undefined);
  assert.deepEqual(web.errors, []);
});

test('notices, progress, texts, diffs and links have their place in the page', { timeout: 60_000 }, async t => {
  const { daemon, web, project } = await page(t);
  const path = await project('app');
  const { host: { ui } } = await daemon.cores.open(path);
  const notice = ui.notify('error', 'It failed <b>here</b>', { buttons: ['Show'] });
  await until(() => /It failed <b>here<\/b>/.test(web.text()), 'the notice as text');
  assert.equal(web.dialog(), null);
  web.click(web.button('Show'));
  assert.equal(await notice, 'Show');

  const work = ui.progress({ title: 'Indexing', cancellable: true }, (signal, report) => new Promise(resolve => { report('step 1'); signal.addEventListener('abort', () => resolve('stopped')); }));
  await until(() => /Indexing: step 1/.test(web.text()), 'the progress');
  web.click(web.button('Cancel'));
  assert.equal(await work, 'stopped');

  writeFileSync(join(path, 'a.txt'), 'one\ntwo\n');
  await ui.showDiff({ content: 'one\nzwei\n' }, { path: join(path, 'a.txt') }, 'a.txt (branch)');
  await until(() => web.dialog(), 'the diff');
  assert.match(web.dialog().querySelector('pre').textContent, /- zwei\n\+ two\n/);
  web.click(web.dialog().querySelector('button[aria-label="Close"]'));
  await until(() => !web.dialog(), 'the end of the diff');

  const opened = ui.openExternal('https://example.com/a');
  await until(() => web.dialog(), 'the link');
  const anchor = web.dialog().querySelector('a');
  assert.deepEqual([anchor.href, anchor.target, anchor.rel], ['https://example.com/a', '_blank', 'noopener noreferrer']);
  anchor.addEventListener('click', event => event.preventDefault());
  web.click(anchor);
  assert.equal(await opened, true);

  // jsdom has no clipboard, as a browser that refuses: the text is there to copy by hand.
  const copied = Promise.resolve(ui.copy('the text'));
  await until(() => /Copy this text/.test(web.dialog()?.textContent), 'the text to copy');
  Object.defineProperty(web.window.navigator, 'clipboard', { value: { writeText: async text => { web.copied = text; } } });
  web.click(web.button('Copy', web.dialog()));
  await copied;
  assert.equal(web.copied, 'the text');
});

test('the daemon sends the person to a page, with the project, the filter or the dialog it is about', { timeout: 60_000 }, async t => {
  const { daemon, web, frame, project } = await page(t);
  await project('one');
  const path = await project('two');
  const { host, controller } = await daemon.cores.open(path);
  await controller.openBoard();
  await until(() => frame('Board'), 'the board');
  assert.equal(web.window.document.querySelector('select[aria-label="Project"]').value, path);
  await host.commands.openSettings({ query: 'xdevAi.squad.team' });
  await until(() => [...web.window.document.querySelectorAll('input')].some(input => input.value === 'xdevAi.squad.team'), 'the filter');
  await host.commands.addAccount();
  await until(() => web.dialog(), 'the dialog for an account');
  assert.match(web.dialog().textContent, /Add/);
});

test('a view that waits for an answer is let go when the connection is lost, and follows its task again', { timeout: 60_000 }, async t => {
  const { daemon, web, frame, watch, from, project } = await page(t);
  const core = await daemon.cores.open(await project('app'));
  const followed = [];
  const { watch: follow } = core.controller;
  core.controller.watch = (id, ...rest) => { followed.push(id); return follow.call(core.controller, id, ...rest); };
  core.controller.moveCard = () => new Promise(() => {});
  web.click(web.button('Board'));
  await until(() => frame('Board'), 'the frame');
  const got = watch('Board'), inside = frame('Board').contentWindow;
  const said = type => got.filter(({ message }) => message?.type === type).map(({ message }) => message);
  from(inside, { xdev: 'view', message: { type: 'ready' } });
  await until(() => said('board').length, 'the board');
  from(inside, { xdev: 'view', message: { type: 'watch', id: 'step:a:0' } });
  await until(() => said('watch').length, 'the task');
  from(inside, { xdev: 'view', message: { type: 'move', id: 'plan:p1:0', to: 'running' } });
  await until(() => web.window.document.querySelector('iframe'), 'the frame');
  assert.deepEqual(said('moved'), []);

  // Hidden and shown again: the daemon had forgotten the task.
  web.click(web.button('Settings'));
  await until(() => !core.surface.boardOpen(), 'the hidden view');
  web.click(web.button('Board'));
  await until(() => followed.length === 2, 'the task again');
  assert.deepEqual(followed, ['step:a:0', 'step:a:0']);

  web.sockets.at(-1).ws.terminate();
  await until(() => said('moved').length, 'the end of the wait');
  assert.match(said('moved')[0].error, /connection to xDev AI was lost/);
  await until(() => followed.length === 3, 'the task on the new connection');
});

test('a text that a question is about is read before the question', { timeout: 60_000 }, async t => {
  const { daemon, web, project } = await page(t);
  const { host: { ui } } = await daemon.cores.open(await project('app'));
  await ui.showText('The whole draft', { title: 'Sam: Design' });
  const asked = ui.notify('warning', 'Approve Design?', { modal: true, buttons: ['Approve'] });
  await until(() => /The whole draft/.test(web.dialog()?.textContent), 'the draft');
  assert.doesNotMatch(web.text(), /Approve Design\?/);
  await ui.showText('A later text', { title: 'Later' });
  web.click(web.dialog().querySelector('button[aria-label="Close"]'));
  await until(() => /Approve Design\?/.test(web.dialog()?.textContent), 'the question, before the later text');
  web.click(web.button('Approve', web.dialog()));
  assert.equal(await asked, 'Approve');
  await until(() => /A later text/.test(web.dialog()?.textContent), 'the later text');
});
