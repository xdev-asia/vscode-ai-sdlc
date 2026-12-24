// The agreement to a project's own commands on the daemon's page: docs/specs/2026-12-23-page-command-agreement-plan.md.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { open } = require('./daemon-page.cjs');
const { openFlow, until } = require('./daemon-flow.cjs');
const { startDaemon } = require('../dist/daemon/main.js');

const button = 'Review Workspace Commands';
const checksQuestion = /^Let xDev AI run the check commands of the workspace folder\?$/;

/** Writes the project's own settings as an editor or a pull does, without the daemon. */
function own(path, settings) {
  mkdirSync(join(path, '.vscode'), { recursive: true });
  writeFileSync(join(path, '.vscode', 'settings.json'), JSON.stringify(settings, null, 2));
}
const requests = (tab, fits) => tab.got.filter(({ channel, type, payload }) => channel === 'ui' && type === 'request' && fits(payload));
const notices = tab => [...tab.got.filter(({ type }) => type === 'pending').flatMap(({ requests: list }) => list), ...requests(tab, () => true)].filter(({ payload }) => payload.buttons?.includes(button) && !payload.modal);
const dialogs = tab => requests(tab, ({ modal, text }) => modal && /^Let xDev AI run/.test(text));
const answer = (tab, { id }, value) => tab.send({ channel: 'ui', type: 'answer', id, value });
/** What the Project tab shows of the commands. */
const shown = page => page.state()?.project?.commands;

test('a project with set-up and check commands of its own is worked on from the page, once they are agreed to', { timeout: 120_000 }, async t => {
  // The set-up marks the worktree it ran in; the check needs that mark and what the worker wrote.
  const files = { 'setup.cjs': "require('node:fs').writeFileSync('SETUP.txt', 'ran');\n", 'check.cjs': "for (const file of ['SETUP.txt', 'NEW.md']) require('node:fs').accessSync(file);\n" };
  const { daemon, path, visit, requested, approved, git } = await openFlow(t, { tasks: [{ role: 'Implement', brief: 'Write NEW.md' }], files });
  const setup = 'node setup.cjs', check = 'node check.cjs';
  own(path, { 'xdevAi.squad.worktreeSetupCommands': [setup], 'xdevAi.sdlc.verifyCommands': [check] });
  git('add', '.'); git('commit', '--quiet', '-m', 'settings');
  const page = await visit();
  const { tab, say, run } = page;
  assert.deepEqual(await until(() => shown(page), 'the commands'), [
    { commands: 'setup', repo: '.', from: 'xdevAi.squad.worktreeSetupCommands', state: 'needed' }, { commands: 'checks', repo: '.', from: 'xdevAi.sdlc.verifyCommands', state: 'needed' }
  ]);
  const plan = await requested(page);
  say({ type: 'squadChat', action: 'approve', id: plan.id, approver: 'human' });
  await page.yes(/^Approve this plan of 1 task\?$/);
  await page.refusal(/The worktree set-up commands of the workspace folder are not agreed to on this computer.*The plan stays pending\.$/);
  assert.equal(run(), undefined);

  // The button of the Project tab asks for one after the other, each command whole.
  say({ type: 'project', action: 'reviewCommands' });
  for (const [title, command] of [[/^Let xDev AI run the worktree set-up commands of the workspace folder\?$/, setup], [checksQuestion, check]]) {
    const asked = await page.yes(title);
    assert.ok(asked.payload.detail.includes(command), asked.payload.detail);
    assert.deepEqual(asked.payload.buttons, ['Agree']);
  }
  await until(() => shown(page).every(({ state }) => state === 'agreed'), 'the agreement on the tab');

  tab.got.splice(0, tab.got.length, ...tab.got.filter(({ channel }) => channel !== 'ui'));
  await approved(page, plan);
  await page.start(0);
  await until(() => run().steps[0].status === 'done', 'the step', 60_000);
  await until(() => !page.state().teamChat.busy && !page.state().teamChat.busyRuns.length, 'the end of the step', 30_000);
  say({ type: 'squadChat', action: 'runVerify', id: run().id });
  await until(() => run().verify?.checks?.length, 'the checks', 30_000);
  assert.deepEqual(run().verify.checks.map(({ command, ok }) => ({ command, ok })), [{ command: check, ok: true }]);
  const { controller } = await daemon.cores.open(path);
  assert.deepEqual((await controller.teamChat.commandAgreement.list(['setup', 'checks'])).map(({ state }) => state), ['agreed', 'agreed']);
});

test('the notice waits for a page, is shown once, and its button asks; closing the question keeps nothing', { timeout: 60_000 }, async t => {
  const { daemon, project, page } = await open(t);
  const path = await project('app', false);
  own(path, { 'xdevAi.sdlc.verifyCommands': ['npm test'] });
  const core = await daemon.cores.open(path);
  const first = await page();
  await core.commands.settled();
  assert.deepEqual(notices(first), [], 'a project that is not trusted says nothing');
  await first.close();
  await daemon.projects.trust({ path, trusted: true });
  await core.commands.settled();
  const tab = await page();
  const [notice] = await until(() => { const found = notices(tab); return found.length && found; }, 'the notice');
  assert.match(notice.payload.text, /check commands of the workspace folder come from the workspace settings and are not agreed to/);
  answer(tab, notice, button);
  answer(tab, (await until(() => dialogs(tab)[0], 'the question')), undefined);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal((await core.controller.teamChat.commandAgreement.list(['checks']))[0].state, 'needed');
  // Showing Squad looks again and has nothing new to say.
  tab.send({ channel: 'view:squad', type: 'visible', project: path, visible: true });
  await until(() => core.surface.squadVisible(), 'the view');
  await core.commands.settled();
  assert.equal(notices(tab).length, 1);
});

test('commands a pull changed are asked again with the old ones under them, once a page shows Squad; withdrawing asks and ends all', { timeout: 60_000 }, async t => {
  const { daemon, project, page } = await open(t);
  const path = await project('app');
  own(path, { 'xdevAi.sdlc.verifyCommands': ['npm test'] });
  const core = await daemon.cores.open(path);
  const { commandAgreement } = core.controller.teamChat;
  const state = async () => (await commandAgreement.list(['checks'])).map(item => item.state);
  const tab = await page();
  const show = visible => tab.send({ channel: 'view:squad', type: 'visible', project: path, visible });
  const say = action => tab.send({ channel: 'view:squad', type: 'message', project: path, message: { type: 'project', action } });
  show(true);
  say('reviewCommands');
  answer(tab, await until(() => dialogs(tab)[0], 'the question'), 'Agree');
  await until(async () => (await state())[0] === 'agreed', 'the agreement');
  await until(() => tab.got.some(({ type, id }) => type === 'settled' && id === notices(tab)[0].id), 'the end of the notice, which is not true any more');

  own(path, { 'xdevAi.sdlc.verifyCommands': ['npm test -- --other'] });
  assert.deepEqual(await state(), ['changed'], 'nothing of it runs');
  const before = notices(tab).length;
  show(false); show(true);
  await until(() => notices(tab).length > before, 'the notice of the change');
  assert.match(notices(tab).at(-1).payload.text, /changed since they were agreed to on this computer \(commands\)/);
  say('reviewCommands');
  const asked = await until(() => dialogs(tab)[1], 'the second question');
  assert.match(asked.payload.detail, /run: {4}npm test -- --other\n {2}was: +npm test\n/);
  answer(tab, asked, 'Agree');
  await until(async () => (await state())[0] === 'agreed', 'the second agreement');

  say('withdrawCommands');
  const withdraw = await until(() => requests(tab, ({ text }) => /^Withdraw the agreement/.test(text ?? ''))[0], 'the question of withdrawing');
  answer(tab, withdraw, 'Withdraw');
  await until(async () => (await state())[0] === 'needed', 'the end of the agreement');
});

test('a yes counts for the text that was shown, in the project that asked, while it is trusted', { timeout: 60_000 }, async t => {
  const { daemon, project, page, api } = await open(t);
  const [one, two] = [await project('one'), await project('two')];
  for (const path of [one, two]) own(path, { 'xdevAi.sdlc.verifyCommands': ['npm test'] });
  const cores = [await daemon.cores.open(one), await daemon.cores.open(two)];
  const states = () => Promise.all(cores.map(async core => (await core.controller.teamChat.commandAgreement.list(['checks'])).map(({ state }) => state).join()));
  const tab = await page();
  const review = path => {
    tab.send({ channel: 'view:squad', type: 'visible', project: path, visible: true });
    tab.send({ channel: 'view:squad', type: 'message', project: path, message: { type: 'project', action: 'reviewCommands' } });
  };
  review(one);
  const first = await until(() => dialogs(tab)[0], 'the question');
  own(one, { 'xdevAi.sdlc.verifyCommands': ['npm run other'] });
  answer(tab, first, 'Agree');
  await until(() => requests(tab, ({ text }) => /changed while the question was open, so nothing was agreed/.test(text ?? ''))[0], 'the refusal');
  assert.deepEqual(await states(), ['needed', 'needed']);
  review(one);
  answer(tab, await until(() => dialogs(tab)[1], 'the new question'), 'Agree');
  await until(async () => (await states())[0] === 'agreed', 'the agreement');
  assert.deepEqual(await states(), ['agreed', 'needed'], 'the other project is asked on its own');

  review(two);
  const open2 = await until(() => dialogs(tab)[2], 'the question of the other project');
  await api('/api/projects/trust', { path: two, trusted: false });
  answer(tab, open2, 'Agree');
  await assert.rejects(cores[1].controller.teamChat.commandAgreement.pending(), /Trust this workspace first/);
  await api('/api/projects/trust', { path: two, trusted: true });
  assert.deepEqual(await states(), ['agreed', 'needed']);
});

test('the agreement holds after a restart of the daemon, and its file names no value of a variable', { timeout: 60_000 }, async t => {
  const { data, daemon, project } = await open(t);
  const path = await project('app');
  own(path, { 'xdevAi.squad.services': { '.': { start: 'docker compose up -d', stop: 'docker compose down', env: { DATABASE_URL: 'postgres://hunter2@db' } } } });
  require('node:child_process').execFileSync('git', ['init', '--quiet'], { cwd: path });
  const { controller, host } = await daemon.cores.open(path);
  const [asked] = await controller.teamChat.commandAgreement.pending();
  assert.equal(await controller.teamChat.commandAgreement.agree(asked.commands, asked.repo, asked.terms, 'user'), true);
  const file = controller.stateFile ?? join(data, 'state');
  await daemon.stop();
  assert.ok(host && file);
  const again = await startDaemon({ data, port: 0, log() {}, ptyHost: false });
  t.after(() => again.stop());
  const core = await again.cores.open(path);
  assert.deepEqual((await core.controller.teamChat.commandAgreement.list(['services'])).map(({ state }) => state), ['agreed']);
  const { readdirSync } = require('node:fs');
  for (const name of readdirSync(join(data, 'state')).filter(item => item.endsWith('.json'))) assert.doesNotMatch(readFileSync(join(data, 'state', name), 'utf8'), /hunter2/);
});

test('a notice goes when what it says of one entry is not so any more, and the tab of another page follows a pull', { timeout: 60_000 }, async t => {
  const { daemon, project, page } = await open(t);
  const path = await project('app');
  execFileSync('git', ['init', '--quiet', path]);
  own(path, { 'xdevAi.sdlc.verifyCommands': ['npm test'], 'xdevAi.squad.worktreeSetupCommands': ['npm ci'] });
  const core = await daemon.cores.open(path);
  const { commandAgreement } = core.controller.teamChat;
  const tab = await page();
  const states = () => tab.got.filter(({ channel, message }) => channel === 'view:squad' && message?.type === 'state').at(-1)?.message.project?.commands?.map(({ commands, state }) => `${commands} ${state}`).join();
  /** The notices that are still on the page. */
  const there = () => { const gone = new Set(tab.got.filter(({ type }) => type === 'settled').map(({ id }) => id)); return [...new Map(notices(tab).filter(({ id }) => !gone.has(id)).map(item => [item.id, item.payload.text])).values()]; };
  tab.send({ channel: 'view:squad', type: 'visible', project: path, visible: true });
  tab.send({ channel: 'view:squad', type: 'message', project: path, message: { type: 'ready' } });
  await until(() => states() === 'setup needed,checks needed', 'the state of the tab');
  for (const { commands, repo, terms } of await commandAgreement.pending()) await commandAgreement.agree(commands, repo, terms, 'user');
  await until(() => states() === 'setup agreed,checks agreed' && !there().length, 'the agreement');

  // A pull, and only the Board of another page is opened after it.
  own(path, { 'xdevAi.sdlc.verifyCommands': ['npm test -- --other'], 'xdevAi.squad.worktreeSetupCommands': ['npm ci'] });
  const other = await page();
  other.send({ channel: 'view:board', type: 'visible', project: path, visible: true });
  await until(() => states() === 'setup agreed,checks changed', 'the change on the tab of the first page');
  await until(() => there().length === 1, 'the notice of the change');
  assert.match(there()[0], /check commands .* changed since they were agreed to/);

  await commandAgreement.withdraw('user');
  await until(() => there().length === 1 && /are not agreed to/.test(there()[0]), 'the one notice that is true');
  assert.doesNotMatch(there()[0], /changed since/);
  await until(() => states() === 'setup needed,checks needed', 'the end of the agreement on the tab');
});

test('xdev_squad_agree_commands asks on the page and says where a person agrees', { timeout: 60_000 }, async t => {
  const { daemon, project, page, api } = await open(t);
  await api('/api/settings/set', { key: 'xdevAi.mcp.squadControl', value: 'run', level: 'user' });
  await api('/api/settings/set', { key: 'xdevAi.mcp.accountControl', value: 'manage', level: 'user' });
  const path = await project('app');
  own(path, { 'xdevAi.sdlc.verifyCommands': ['npm test'] });
  const core = await daemon.cores.open(path);
  await core.mcp.control.start();
  const { url, headers: given } = core.mcp.connection();
  const headers = { ...given, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
  const call = async (name, args) => {
    const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    const text = await response.text();
    return JSON.stringify(JSON.parse(text.includes('data: ') ? text.split('data: ').at(-1) : text));
  };
  assert.match(await call('xdev_squad_workspace_commands', {}), /needed/);
  const tab = await page();
  const answered = call('xdev_squad_agree_commands', {});
  const asked = await until(() => requests(tab, ({ title }) => checksQuestion.test(title ?? ''))[0], 'the question of the client');
  assert.ok(asked.payload.detail.includes('npm test'));
  answer(tab, asked, true);
  assert.match(await answered, /agreed/);
  assert.match(await call('xdev_squad_workspace_commands', {}), /\bagreed\b/);

  // The question of a setting writes out what cannot be seen, in the value too.
  const refused = call('xdev_settings_set', { key: 'xdevAi.sdlc.verifyCommands', value: ['npm test \u202e# x'] });
  const setting = await until(() => requests(tab, ({ title }) => /^Change the setting/.test(title ?? ''))[0], 'the question of the setting');
  assert.doesNotMatch(setting.payload.detail, /\u202e/);
  assert.match(setting.payload.detail.split('To:').at(-1), /\[\n {2}"npm test \\u\{202e\}# x"\n\]/);
  answer(tab, setting, false);
  await refused;
});
