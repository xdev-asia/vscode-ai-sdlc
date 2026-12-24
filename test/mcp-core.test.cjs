// xDev AI MCP of a project over a Host (createXdevMcp in src/mcp.ts), with no VS Code: the daemon runs one for each open project.
const assert = require('node:assert/strict');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { stubHost } = require('./stub-host.cjs');
const { createXdevMcp } = require('../dist/mcp.js');
const { mcpControl } = require('../dist/mcp-control.js');
const { SquadChat } = require('../dist/squad-chat.js');
const { SquadStore } = require('../dist/squad.js');
const settingSchemas = require('../package.json').contributes.configuration.properties;

const signal = () => new AbortController().signal;
const settle = async done => { for (let tries = 0; tries < 200 && !done(); tries++) await new Promise(resolve => setTimeout(resolve, 10)); assert.ok(done(), 'it did not happen'); };

function open(t, { tokenKey = 'mcp.token.v1:one', options = {}, ...host } = {}) {
  const ports = stubHost({ folders: [{ name: 'app', path: '/work/app' }], ...host });
  const storage = { get: () => undefined, update: async () => undefined };
  const accounts = { read: async () => ({ accounts: [] }) };
  const shown = [];
  const core = createXdevMcp(ports, new SquadChat(storage, accounts, new SquadStore(storage), () => {}), accounts, { list: async () => [] }, {
    version: '0.0.0', settingSchemas, tokenKey, showWaiting: (request, settled) => shown.push({ request, settled }), ...options
  });
  t.after(() => core.dispose());
  return { core, host: ports, shown };
}

test('two projects have two servers and two tokens, each under its own key, and neither is the MCP of a window', async t => {
  const one = open(t), two = open(t, { tokenKey: 'mcp.token.v1:two' });
  await Promise.all([one.core.control.start(), two.core.control.start()]);
  const [first, second] = [one.core.connection(), two.core.connection()];
  assert.notEqual(first.url, second.url);
  const [a, b] = [await one.host.secrets.get('mcp.token.v1:one'), await two.host.secrets.get('mcp.token.v1:two')];
  assert.ok(a && b && a !== b);
  assert.equal(first.headers.Authorization, `Bearer ${a}`);
  assert.equal((await fetch(second.url, { method: 'POST', headers: first.headers })).status, 401, 'the token of one does not open the other');
  one.core.control.stop();
  assert.equal(one.core.connection(), undefined);
  assert.ok(two.core.connection(), 'the other runs on');
  assert.equal(mcpControl(), undefined, 'nothing global is set');
});

test('a project that is not trusted, or has no folder, starts no server and gives no address', async t => {
  for (const extra of [{ trusted: false }, { folders: [] }]) {
    const { core } = open(t, { settings: { 'xdevAi.mcp.autoStart': true }, ...extra });
    await assert.rejects(core.control.start(), /Open a trusted workspace folder/);
    assert.deepEqual(await core.control.environment(), {});
    assert.equal(core.control.state().ready, false);
  }
});

test('automatic start waits for the trust', async t => {
  const { core, host } = open(t, { settings: { 'xdevAi.mcp.autoStart': true }, trusted: false });
  assert.equal(core.connection(), undefined);
  host.trust(true);
  await settle(() => core.connection());
});

test('a change of an xdevAi.mcp setting restarts a running server once, and another setting does not', async t => {
  const { core, host } = open(t);
  let changes = 0;
  await core.control.start();
  core.onDidChangeConnection(() => { changes++; });
  const { url } = core.connection();
  await host.settings.update('xdevAi.squad.maxParallelRuns', 2, 'user');
  assert.equal(changes, 0);
  await host.settings.update('xdevAi.mcp.squadControl', 'run', 'user');
  await settle(() => core.connection() && core.connection().url !== url);
  assert.equal(changes, 2, 'one stop and one start');
  assert.ok(core.control.state().tools.some(tool => tool.name === 'xdev_squad_run_step'));
});

test('a question of a client is a modal dialog of the host, one at a time', async t => {
  const answers = [];
  const { core, host } = open(t, { answers: { notify: () => new Promise(resolve => { answers.push(resolve); }) } });
  const first = core.accountHost.confirm('Delete A?', 'Detail', 'Delete', signal()), second = core.accountHost.confirm('Delete B?', 'Detail', 'Delete', signal());
  await settle(() => answers.length === 1);
  assert.deepEqual(host.asked('notify'), [['warning', 'Delete A?', { modal: true, detail: 'Detail', buttons: ['Delete'] }]]);
  answers[0]('Delete');
  assert.equal(await first, true);
  await settle(() => answers.length === 2);
  answers[1](undefined);
  assert.equal(await second, false);
});

test('a confirmation that waits in the client is listed, and is answered here, declined on its notice, or closed when the client answered', async t => {
  const { core, shown } = open(t);
  let changes = 0;
  core.onDidChangeWaiting(() => { changes++; });
  const ask = () => { let settle; const settled = new Promise(resolve => { settle = resolve; }); return { answer: core.accountHost.notify({ title: 'Sign in?', detail: 'x', label: 'Open' }, settled), settle }; };
  const here = ask();
  assert.equal(core.waiting.size, 1);
  [...core.waiting.values()][0].answer(true);
  assert.equal(await here.answer, true);
  const declined = ask();
  shown[1].request.answer(false);
  assert.equal(await declined.answer, false);
  const elsewhere = ask();
  elsewhere.settle();
  assert.equal(await elsewhere.answer, undefined);
  assert.equal(core.waiting.size, 0);
  assert.equal(changes, 6, 'each comes and goes');
});

test('a setting of a client goes to the project when a folder is open, else to the user, and a locked one is refused', async t => {
  const { core, host } = open(t);
  await core.accountHost.setting('xdevAi.squad.maxParallelRuns', 2).apply();
  await core.accountHost.setPool('quota', ['claude:a']);
  assert.throws(() => core.accountHost.setting('xdevAi.mcp.squadControl', 'run'), /Only the user changes it/);
  assert.deepEqual(host.asked('update'), [
    ['xdevAi.squad.maxParallelRuns', 2, 'workspace'], ['xdevAi.squad.accountPool', 'quota', 'workspace'], ['xdevAi.squad.poolAccounts', ['claude:a'], 'workspace']
  ]);
  const bare = open(t, { folders: [] });
  await bare.core.accountHost.setting('xdevAi.squad.maxParallelRuns', 2).apply();
  assert.deepEqual(bare.host.asked('update'), [['xdevAi.squad.maxParallelRuns', 2, 'user']]);
  assert.throws(() => bare.core.accountHost.setting('xdevAi.memory.folder', 'docs/memory'), /Open a folder first/);
});

test('Rotate asks first, then gives another token and restarts', async t => {
  let answer;
  const { core, host } = open(t, { answers: { notify: level => (level === 'warning' ? answer : undefined) } });
  await core.control.start();
  const before = await host.secrets.get('mcp.token.v1:one');
  await core.control.rotateToken();
  assert.equal(await host.secrets.get('mcp.token.v1:one'), before, 'not without a yes');
  answer = 'Rotate Token';
  await core.control.rotateToken();
  const after = await host.secrets.get('mcp.token.v1:one');
  assert.notEqual(after, before);
  assert.equal(core.connection().headers.Authorization, `Bearer ${after}`);
});

test('Set up writes the folder\'s .mcp.json without the token, keeps the settings in the user level, and offers a terminal', async t => {
  const path = mkdtempSync(join(tmpdir(), 'xdev-mcp-core-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  const { core, host } = open(t, { folders: [{ name: 'app', path }], answers: { pick: items => items.find(item => item.label === 'Lead Squad'), notify: 'Open AI Terminal' } });
  await core.control.setUpFolder();
  const file = readFileSync(join(path, '.mcp.json'), 'utf8');
  assert.match(file, /"xdev_ai"/);
  assert.ok(!file.includes(await host.secrets.get('mcp.token.v1:one')));
  assert.ok(host.asked('update').every(([, , level]) => level === 'user'));
  assert.equal(host.settings.get('xdevAi.mcp.squadControl'), 'run');
  await settle(() => host.asked('openTerminal').length === 1);
  assert.equal(core.control.state().folderSetUp, true);
});

test('a client reads where the person said no: VS Code, or the name the host gives itself', async () => {
  const { xdevMcpTools } = require('../dist/mcp.js');
  const add = async hostName => {
    const tool = xdevMcpTools({}, {}, {}, { level: () => 'manage', confirm: async () => false, addApiProfile: async () => true, ...(hostName ? { hostName } : {}) }).find(({ name }) => name === 'xdev_api_profile_add');
    return tool.run({ provider: 'openai', name: 'Work', model: 'gpt-x' }, signal());
  };
  assert.deepEqual(await add(), { done: false, reason: 'The user declined in VS Code. Do not retry unless the user asks again.' });
  assert.equal((await add('the xDev AI page')).reason, 'The user declined in the xDev AI page. Do not retry unless the user asks again.');
});
