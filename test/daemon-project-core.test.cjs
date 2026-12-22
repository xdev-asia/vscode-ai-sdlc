// Squad and MCP of the projects of the page (src/daemon/project-core.ts; checks 2.3, 2.4 and 2.6 of the phase 2 plan).
const assert = require('node:assert/strict');
const { mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { open, until } = require('./daemon-page.cjs');
const { daemonWorkspaceKey } = require('../dist/workspace-key.js');

const secrets = data => JSON.parse(readFileSync(join(data, 'secrets.json'), 'utf8'));
const isUi = (type, kind) => message => message.channel === 'ui' && message.type === type && (kind === undefined || message.kind === kind);

async function connect(t, connection, headers = connection.headers) {
  const client = new Client({ name: 'xdev-test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(connection.url), { requestInit: { headers } }));
  t.after(() => client.close().catch(() => undefined));
  return async (name, args = {}) => { const result = await client.callTool({ name: `xdev_${name}`, arguments: args }); return { error: result.isError, text: result.content[0].text }; };
}

test('two projects have two Squads and two MCP tokens, and the token of one does not open the other', { timeout: 60_000 }, async t => {
  const { daemon, project, data, api } = await open(t);
  await api('/api/settings/set', { key: 'xdevAi.mcp.squadControl', value: 'read', level: 'user' });
  const [a, b] = [await daemon.cores.open(await project('a')), await daemon.cores.open(await project('b'))];
  assert.notEqual(a.controller.teamChat, b.controller.teamChat);
  assert.equal(await daemon.cores.open(a.path), a, 'one core for a project');
  await Promise.all([a.mcp.control.start(), b.mcp.control.start()]);
  const tokens = [a, b].map(core => secrets(data)[`mcp.token.v1:${daemonWorkspaceKey(core.path)}`]);
  assert.ok(tokens[0] && tokens[1] && tokens[0] !== tokens[1]);
  const [first, second] = [a.mcp.connection(), b.mcp.connection()];
  const status = await (await connect(t, first))('squad_status');
  assert.equal(status.error, undefined, status.text);
  assert.equal((await fetch(second.url, { method: 'POST', headers: first.headers })).status, 401);
  // A terminal of a project gets the address and the token of its own server.
  assert.deepEqual(await daemon.accounts.environment(a.path), { XDEV_AI_MCP_URL: first.url, XDEV_AI_MCP_TOKEN: tokens[0] });
});

test('a path that is no project of the page has no core', { timeout: 60_000 }, async t => {
  const { daemon, folder, page } = await open(t);
  const path = folder('elsewhere');
  await assert.rejects(daemon.cores.open(path), /No such project/);
  const tab = await page();
  tab.send({ channel: 'view:squad', type: 'visible', project: path, visible: true });
  assert.match((await tab.next(message => message.type === 'failed')).error, /No such project/);
});

test('a project that is not trusted has no MCP server and runs no check; trust starts it, and taking it back stops it', { timeout: 60_000 }, async t => {
  const { daemon, project, api } = await open(t);
  await api('/api/settings/set', { key: 'xdevAi.mcp.autoStart', value: true, level: 'user' });
  const path = await project('app', false);
  const core = await daemon.cores.open(path);
  assert.equal(core.mcp, undefined);
  assert.equal(core.host.workspace.trusted(), false);
  await assert.rejects(core.controller.teamChat.host.check(path, 'npm test', new AbortController().signal), /Trust this workspace to run checks/);
  await api('/api/projects/trust', { path, trusted: true });
  const connection = await until(() => core.mcp?.connection(), 'the server');
  await api('/api/projects/trust', { path, trusted: false });
  assert.equal(core.mcp, undefined);
  await assert.rejects(fetch(connection.url, { method: 'POST', headers: connection.headers }));
});

test('a project that is removed loses its core', { timeout: 60_000 }, async t => {
  const { daemon, project, api } = await open(t);
  const path = await project('app');
  const core = await daemon.cores.open(path);
  await core.mcp.control.start();
  await api('/api/projects/remove', { path });
  await until(() => core.mcp === undefined, 'the end of the core');
  await assert.rejects(daemon.cores.open(path), /No such project/);
});

test('a confirmation of an AI client waits with no page open, shows in the next one, and its answer settles the call', { timeout: 60_000 }, async t => {
  const { daemon, project, api, page } = await open(t);
  await api('/api/settings/set', { key: 'xdevAi.mcp.accountControl', value: 'manage', level: 'user' });
  const core = await daemon.cores.open(await project('app'));
  await core.mcp.control.start();
  const call = await connect(t, core.mcp.connection());
  for (const [answer, expected] of [[true, /"done":\s*true/], [false, /declined in the xDev AI page/]]) {
    const result = call('settings_set', { key: 'xdevAi.squad.maxParallelRuns', value: answer ? 2 : 3 });
    let settled = false;
    void result.then(() => { settled = true; });
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal(settled, false, 'it waits');
    const tab = await page();
    const [request] = tab.got.find(isUi('pending')).requests;
    assert.equal(request.kind, 'confirm');
    assert.match(`${request.payload.title} ${request.payload.detail}`, /maxParallelRuns/);
    tab.send({ channel: 'ui', type: 'answer', id: request.id, value: answer });
    assert.match((await result).text, expected);
    await tab.close();
  }
  assert.equal(core.host.settings.get('xdevAi.squad.maxParallelRuns'), 2);
});

test('the frame of a project gets its state and the answers to its own page, and a message not on the list does nothing', { timeout: 60_000 }, async t => {
  const { project, page } = await open(t);
  const path = await project('app');
  const [one, two] = [await page(), await page()];
  const say = (tab, message) => tab.send({ channel: 'view:squad', type: 'message', project: path, message });
  const from = type => message => message.channel === 'view:squad' && message.message?.type === type;
  for (const tab of [one, two]) { tab.send({ channel: 'view:squad', type: 'visible', project: path, visible: true }); say(tab, { type: 'ready' }); }
  const state = await one.next(from('state'), 'the state');
  assert.equal(state.project, path);
  assert.equal(state.message.project.trusted, true);
  await two.next(from('state'), 'the state');
  say(one, { type: 'evil', action: 'x' });
  say(one, { type: 'squadChat', action: 'newChat' });
  await one.next(from('chatSettled'), 'the answer');
  assert.equal(one.got.some(from('settled')), false, 'a type not on the list has no answer');
  assert.equal(two.got.some(from('chatSettled')), false, 'the answer goes to the page that asked');
  // A page that no longer shows the view gets nothing more.
  two.send({ channel: 'view:squad', type: 'visible', project: path, visible: false });
  await new Promise(resolve => setTimeout(resolve, 100));
  const before = two.got.length;
  say(one, { type: 'squadChat', action: 'newChat' });
  await until(() => one.got.filter(from('chatSettled')).length === 2, 'the second answer');
  assert.equal(two.got.length, before);
});

test('Manage MCP brings the page to the MCP tab of the project, once its frame is ready', { timeout: 60_000 }, async t => {
  const { daemon, project, page } = await open(t);
  const path = await project('app');
  const core = await daemon.cores.open(path);
  const tab = await page();
  await core.controller.manageMcp();
  const went = await tab.next(isUi('navigate'));
  assert.deepEqual([went.page, went.project], ['squad', path]);
  tab.send({ channel: 'view:squad', type: 'visible', project: path, visible: true });
  tab.send({ channel: 'view:squad', type: 'message', project: path, message: { type: 'ready' } });
  assert.equal((await tab.next(message => message.message?.type === 'selectTab')).message.tab, 'mcp');
});

test('the folders of a workspace file are the ones whose trust was asked', { timeout: 60_000 }, async t => {
  const { daemon, api, root, folder } = await open(t);
  const [one, two] = [folder('one'), folder('two')];
  mkdirSync(join(root, 'both'));
  const file = join(root, 'both.code-workspace');
  writeFileSync(file, JSON.stringify({ folders: [{ path: 'one' }] }));
  await api('/api/projects/add', { path: file });
  await api('/api/projects/trust', { path: file, trusted: true, folders: [one] });
  const core = await daemon.cores.open(file);
  writeFileSync(file, JSON.stringify({ folders: [{ path: 'one' }, { path: 'two' }] }));
  assert.deepEqual([core.host.workspace.folders().map(({ path }) => path), core.host.workspace.trusted()], [[one], true]);
  core.projectsChanged();
  assert.deepEqual([core.host.workspace.folders().map(({ path }) => path), core.host.workspace.trusted(), core.mcp], [[one, two], false, undefined]);
});

const say = (tab, view, project, message, frame) => tab.send({ channel: `view:${view}`, type: 'message', project, message, ...(frame ? { frame } : {}) });
const show = (tab, view, project, visible = true) => tab.send({ channel: `view:${view}`, type: 'visible', project, visible });
/** The messages a page got for a view of a project. */
const answers = (tab, view, type) => tab.got.filter(({ channel, message }) => channel === `view:${view}` && message?.type === type);

test('a project that is not trusted can be looked at, and Squad starts nothing in it', { timeout: 60_000 }, async t => {
  const { daemon, project, page } = await open(t);
  const path = await project('app', false);
  const core = await daemon.cores.open(path);
  const started = t.mock.method(core.controller.teamChat, 'send');
  const moved = t.mock.method(core.controller, 'moveCard');
  const tab = await page();
  for (const view of ['squad', 'board']) { show(tab, view, path); say(tab, view, path, { type: 'ready' }); }
  assert.equal((await until(() => answers(tab, 'squad', 'state')[0], 'the state')).message.project.trusted, false);
  say(tab, 'squad', path, { type: 'squadChat', action: 'send', text: 'Do it' });
  say(tab, 'squad', path, { type: 'workspace', action: 'verify' });
  say(tab, 'board', path, { type: 'move', id: 'plan:p1:0', to: 'running' });
  for (const [view, type] of [['squad', 'chatSettled'], ['squad', 'workspaceSettled'], ['board', 'moved']]) {
    assert.match((await until(() => answers(tab, view, type)[0], type)).message.error, /^Trust app first, in Projects\./, type);
  }
  assert.deepEqual([started.mock.callCount(), moved.mock.callCount()], [0, 0]);
  // What starts a CLI or a check refuses too, whatever asked for it.
  await assert.rejects(async () => core.controller.teamChat.host.executable('claude'), /Trust this workspace/);
});

test('losing the trust, or the project, ends its work and takes back its questions', { timeout: 60_000 }, async t => {
  const { daemon, project, page, api } = await open(t);
  for (const [name, end] of [['one', path => api('/api/projects/trust', { path, trusted: false })], ['two', path => api('/api/projects/remove', { path })]]) {
    const path = await project(name);
    const core = await daemon.cores.open(path);
    const { ui } = core.host;
    const tab = await page();
    const { finished } = await core.controller.teamChat.launch('Working', undefined, () => {}, run => new Promise((_resolve, reject) => run.signal.addEventListener('abort', () => reject(new Error('stopped')))));
    const questions = [
      ui.notify('warning', 'Merge it?', { modal: true, buttons: ['Merge'] }), ui.notify('info', 'Squad team: apply it?', { buttons: ['Apply'] }), ui.pick([{ label: 'a' }], { title: 'Pick' }),
      ui.progress({ title: 'Checking', cancellable: true }, signal => new Promise(resolve => signal.addEventListener('abort', () => resolve(undefined))))
    ];
    void ui.notify('info', 'A plain notice');
    const [merge] = await until(() => { const found = tab.got.filter(isUi('request')); return found.length === 5 && found; }, 'the questions');
    await end(path);
    assert.deepEqual(await Promise.all(questions), [undefined, undefined, undefined, undefined], name);
    await finished;
    // The answer of a page that has not closed the dialog yet changes nothing.
    tab.send({ channel: 'ui', type: 'answer', id: merge.id, value: 'Merge' });
    const asked = tab.got.filter(isUi('request')).length;
    assert.equal(await ui.notify('warning', 'Push it?', { modal: true, buttons: ['Push'] }), undefined);
    assert.equal(await ui.input({ title: 'Title' }), undefined);
    assert.equal(tab.got.filter(isUi('request')).length, asked, 'nothing more is asked');
    await tab.close();
  }
});

test('an action answers the page that asked also when its view was hidden meanwhile, and names the frame', { timeout: 60_000 }, async t => {
  const { daemon, project, page } = await open(t);
  const path = await project('app');
  const core = await daemon.cores.open(path);
  let end;
  core.controller.mergeRun = () => new Promise(resolve => { end = resolve; });
  const tab = await page();
  show(tab, 'squad', path);
  say(tab, 'squad', path, { type: 'squadChat', action: 'runMerge', id: 'r1' }, 'f1');
  await until(() => end, 'the merge');
  show(tab, 'squad', path, false);
  await until(() => !core.surface.squadVisible(), 'the hidden view');
  end();
  assert.equal((await until(() => answers(tab, 'squad', 'chatSettled')[0], 'the answer')).frame, 'f1');
});

test('each page follows its own task on the Board, and nothing is followed once it is closed', { timeout: 60_000 }, async t => {
  const { daemon, project, page } = await open(t);
  const path = await project('app');
  const { controller } = await daemon.cores.open(path);
  const [one, two] = [await page(), await page()];
  for (const [tab, id] of [[one, 'step:a:0'], [two, 'step:b:0']]) { show(tab, 'board', path); say(tab, 'board', path, { type: 'watch', id }); }
  for (const [tab, id] of [[one, 'step:a:0'], [two, 'step:b:0']]) {
    await until(() => answers(tab, 'board', 'watch').length >= 2, 'two updates');
    assert.deepEqual([...new Set(answers(tab, 'board', 'watch').map(({ message }) => message.id))], [id]);
  }
  await one.close();
  await until(() => controller.watches.size === 1, 'the closed page');
  controller.dispose();
  assert.equal(controller.watches.size, 0);
  assert.equal(controller.watchTimer._destroyed, true, 'the timer would keep the daemon running');
});

test('what Squad asks by itself waits for a page', { timeout: 60_000 }, async t => {
  const { daemon, project, page, api } = await open(t);
  await api('/api/settings/set', { key: 'xdevAi.squad.accountPool', value: 'quota', level: 'user' });
  for (const name of ['One', 'Two']) await api('/api/accounts/add', { provider: 'claude', name });
  const path = await project('app');
  const lost = [];
  const note = error => lost.push(error);
  process.on('unhandledRejection', note);
  t.after(() => process.off('unhandledRejection', note));
  await daemon.cores.open(path);
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.deepEqual(lost, []);
  const tab = await page();
  assert.equal(tab.got.some(isUi('request')), false);
  show(tab, 'squad', path);
  assert.match((await tab.next(isUi('request', 'notify'), 'the question')).payload.buttons.join(), /They are allowed,Turn off/);
});

test('the project whose MCP is set up gets the fixed port, not another one that is open', { timeout: 60_000 }, async t => {
  const { daemon, project } = await open(t);
  const [a, b] = [await daemon.cores.open(await project('a')), await daemon.cores.open(await project('b'))];
  await b.mcp.control.start();
  const port = await a.mcp.control.configureFolder({}, 'Keep', a.path);
  assert.equal(new URL(a.mcp.connection().url).port, String(port));
  // The other one restarts with the new settings and finds the port taken.
  await until(() => b.mcp.connection() && new URL(b.mcp.connection().url).port !== String(port), 'the other server');
  assert.equal(new URL(a.mcp.connection().url).port, String(port));
});

test('a project that is removed hears no more of the settings', { timeout: 60_000 }, async t => {
  const { daemon, project, api } = await open(t);
  const path = await project('app');
  const core = await daemon.cores.open(path);
  let heard = 0;
  core.host.settings.onDidChange(() => { heard++; });
  await api('/api/settings/set', { key: 'xdevAi.squad.maxParallelRuns', value: 2, level: 'user' });
  await until(() => heard === 1, 'the change');
  await api('/api/projects/remove', { path });
  await api('/api/settings/set', { key: 'xdevAi.squad.maxParallelRuns', value: 3, level: 'user' });
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(heard, 1);
});
