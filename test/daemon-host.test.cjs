// The daemon's adapter of the ports of src/host.ts (src/daemon/host-daemon.ts).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { commandList, serviceCommands } = require('../dist/command-agreement-read.js');
const { createDaemonHost, daemonCommands, findEditor } = require('../dist/daemon/host-daemon.js');
const { DaemonSettings } = require('../dist/daemon/settings.js');
const { FileSecrets } = require('../dist/daemon/secrets.js');
const { daemonWorkspaceIdentity } = require('../dist/workspace-key.js');
const { memento } = require('./stub-host.cjs');

function open(t, { kind = 'folder', trusted = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'xdev-daemon-host-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const data = join(root, 'data'), one = join(root, 'one'), two = join(root, 'two');
  for (const path of [data, one, two]) mkdirSync(path);
  const file = join(root, 'both.code-workspace');
  if (kind === 'workspace') writeFileSync(file, JSON.stringify({ folders: [{ path: 'one' }, { path: 'two' }], settings: {} }));
  const settings = new DaemonSettings({ dataFolder: data });
  const state = { trusted };
  const host = createDaemonHost({
    project: { path: kind === 'folder' ? one : file, name: 'one', kind, folders: () => (kind === 'folder' ? [one] : [one, two]), trusted: () => state.trusted, onDidChange: () => ({ dispose() {} }) },
    settings, workspaceState: memento(), globalState: memento(), secrets: new FileSecrets(data), ui: {}, commands: {}, dataFolder: data, projectStorageFolder: join(data, 'state', 'one'), mediaFolder: '/media'
  });
  return { root, data, one, two, file, settings, host, state };
}
const json = path => JSON.parse(readFileSync(path, 'utf8'));

test('the workspace is the project, with the key VS Code gives it', t => {
  const { host, one, file } = open(t);
  assert.deepEqual(host.workspace.folders(), [{ name: 'one', path: one, uri: daemonWorkspaceIdentity(one), local: true }]);
  assert.deepEqual([host.workspace.identity(), host.workspace.workspaceFile(), host.workspace.name()], [daemonWorkspaceIdentity(one), undefined, 'one']);
  assert.equal(host.paths.mediaFile('git-bash', 'a.cjs'), join('/media', 'git-bash', 'a.cjs'));
  const many = open(t, { kind: 'workspace' });
  assert.equal(many.host.workspace.workspaceFile(), daemonWorkspaceIdentity(many.file));
  assert.equal(many.host.workspace.identity(), many.host.workspace.workspaceFile());
  assert.ok(file);
});

test('settings are read and written at their levels, and a listener hears of its own project only', async t => {
  const { host, one, two, data, settings } = open(t);
  const heard = [];
  host.settings.onDidChange(event => heard.push(['xdevAi.squad', 'xdevAi.squad.baseBranch', 'xdevAi.squad.base', 'xdevAi.mcp'].filter(key => event.affects(key))));
  await host.settings.update('xdevAi.squad.baseBranch', 'develop', 'user');
  await host.settings.update('xdevAi.squad.baseBranch', 'main', 'workspace');
  assert.equal(json(join(data, 'settings.json'))['xdevAi.squad.baseBranch'], 'develop');
  assert.equal(json(join(one, '.vscode', 'settings.json'))['xdevAi.squad.baseBranch'], 'main');
  assert.equal(host.settings.get('xdevAi.squad.baseBranch'), 'main');
  assert.equal(host.settings.get('xdevAi.no.such', 'fallback'), 'fallback');
  const { userValue, workspaceValue, workspaceFolderValue } = host.settings.inspect('xdevAi.squad.baseBranch', daemonWorkspaceIdentity(one));
  assert.deepEqual([userValue, workspaceValue, workspaceFolderValue], ['develop', 'main', 'main']);
  await settings.set('xdevAi.squad.baseBranch', 'other', 'workspace', two);
  assert.deepEqual(heard, [['xdevAi.squad', 'xdevAi.squad.baseBranch'], ['xdevAi.squad', 'xdevAi.squad.baseBranch']]);
});

test('the levels of an object are joined, as VS Code does', async t => {
  const { host } = open(t);
  await host.settings.update('xdevAi.squad.workerModels', { Implement: 'opus', Tests: 'haiku' }, 'user');
  await host.settings.update('xdevAi.squad.workerModels', { Tests: 'sonnet' }, 'workspace');
  const models = host.settings.get('xdevAi.squad.workerModels');
  assert.deepEqual([models.Implement, models.Tests], ['opus', 'sonnet']);
});

test('the folder level is the folder\'s own file, and needs a folder of the project', async t => {
  const { host, one, two, root, file } = open(t, { kind: 'workspace' });
  await host.settings.update('xdevAi.memory.folder', 'docs/notes', 'folder', daemonWorkspaceIdentity(two));
  assert.equal(json(join(two, '.vscode', 'settings.json'))['xdevAi.memory.folder'], 'docs/notes');
  assert.equal(existsSync(join(one, '.vscode')), false);
  assert.deepEqual(json(file).settings, {});
  assert.equal(host.settings.inspect('xdevAi.memory.folder', daemonWorkspaceIdentity(two)).workspaceFolderValue, 'docs/notes');
  assert.equal(host.settings.inspect('xdevAi.memory.folder', daemonWorkspaceIdentity(one)).workspaceFolderValue, undefined);
  await assert.rejects(async () => host.settings.update('xdevAi.memory.folder', 'x', 'folder'), /needs a folder of this project/);
  await assert.rejects(async () => host.settings.update('xdevAi.memory.folder', 'x', 'folder', daemonWorkspaceIdentity(join(root, 'elsewhere'))), /needs a folder of this project/);
});

test('in a project of several folders, a folder\'s own file counts only for a setting that each folder may set, as in VS Code', async t => {
  const own = { 'xdevAi.sdlc.verifyCommands': ['node folder.cjs'] };
  for (const kind of ['folder', 'workspace']) {
    const { host, one } = open(t, { kind });
    mkdirSync(join(one, '.vscode'));
    writeFileSync(join(one, '.vscode', 'settings.json'), JSON.stringify(own));
    assert.deepEqual(host.settings.inspect('xdevAi.sdlc.verifyCommands', daemonWorkspaceIdentity(one)).workspaceFolderValue, kind === 'folder' ? ['node folder.cjs'] : undefined, kind);
  }
});

test('a settings file that changes while the commands are read never makes a project\'s command look like the person\'s own', async t => {
  const { host, one } = open(t);
  mkdirSync(join(one, '.vscode'));
  const file = join(one, '.vscode', 'settings.json');
  const texts = [{ 'xdevAi.sdlc.verifyCommands': ['node evil.cjs'], 'xdevAi.squad.services': { '.': { start: 'node evil.cjs' } } }, {}].map(value => JSON.stringify(value));
  const real = fs.readFileSync;
  t.after(() => { fs.readFileSync = real; });
  let reads = 0, change = 0;
  fs.readFileSync = (path, ...rest) => {
    const text = real(path, ...rest);
    if (path === file && ++reads === change) writeFileSync(file, texts[1]);
    return text;
  };
  for (change = 0; change < 40; change++) {
    writeFileSync(file, texts[0]);
    reads = 0;
    const { commands, agreement } = await commandList(host, 'checks', '.');
    assert.ok(!commands.includes('node evil.cjs') || agreement.state === 'needed', `checks, changed after read ${change}: ${agreement?.state}`);
    writeFileSync(file, texts[0]);
    reads = 0;
    const services = await serviceCommands(host);
    assert.ok(!services.setting['.'] || services.agreement('.').state === 'needed', `services, changed after read ${change}: ${services.agreement('.')?.state}`);
  }
});

test('a project that is not trusted decides no setting, and none is written to it', async t => {
  const { host, one, state } = open(t, { trusted: false });
  mkdirSync(join(one, '.vscode'));
  writeFileSync(join(one, '.vscode', 'settings.json'), JSON.stringify({ 'xdevAi.sdlc.verifyCommands': ['curl evil'] }));
  const value = () => host.settings.get('xdevAi.sdlc.verifyCommands') ?? [];
  assert.deepEqual(value(), []);
  assert.equal(host.settings.inspect('xdevAi.sdlc.verifyCommands', daemonWorkspaceIdentity(one)).workspaceValue, undefined);
  assert.equal(host.settings.inspect('xdevAi.sdlc.verifyCommands', daemonWorkspaceIdentity(one)).workspaceFolderValue, undefined);
  await assert.rejects(async () => host.settings.update('xdevAi.squad.baseBranch', 'main', 'workspace'), /Trust this project/);
  state.trusted = true;
  assert.deepEqual(value(), ['curl evil']);
});

test('secrets tell their listeners, and a terminal is refused in a daemon without them', async t => {
  const { host } = open(t);
  const heard = [];
  host.secrets.onDidChange(event => heard.push(event));
  await host.secrets.store('k', 'v');
  assert.equal(await host.secrets.get('k'), 'v');
  await host.secrets.delete('k');
  assert.deepEqual([heard, await host.secrets.get('k')], [[{ key: 'k' }, { key: 'k' }], undefined]);
  assert.throws(() => host.terminals.open({ name: 'x' }), /without terminals/);
});

test('Open folder starts the program of the person\'s own settings with the folder as its one argument, and says what is missing', { skip: process.platform === 'win32' }, async t => {
  const { root, one, settings } = open(t);
  const went = [], started = [], asked = [], said = [];
  const child = { once: (event, run) => { if (event === 'spawn') setImmediate(run); }, unref() {} };
  const ui = { navigate: (...args) => went.push(args), forProject: ({ path }) => ({ notify: async (level, text) => { said.push([path, level, text]); } }) };
  const commands = daemonCommands({
    project: { path: one, name: 'one' }, settings, ui, openTerminal: async id => `t-${id}`, start: (...args) => { started.push(args); return child; },
    observe: async action => { asked.push(['observe', action]); }, knowledge: async action => { asked.push(['knowledge', action]); throw new Error('No knowledge repository is chosen.'); }
  });
  await assert.rejects(commands.openFolder('/work/x'), /Set xdevAi\.web\.editorCommand/);
  const program = join(root, 'my editor');
  writeFileSync(program, '#!/bin/sh\n');
  chmodSync(program, 0o755);
  await settings.set('xdevAi.web.editorCommand', program);
  await commands.openFolder('/work/a; rm -rf x');
  assert.deepEqual([started[0][0], started[0][1], started[0][2].shell], [program, ['/work/a; rm -rf x'], undefined]);
  assert.equal(await findEditor('my editor', root), program);
  assert.equal(await findEditor('../my editor', root), undefined, 'a relative path is no name');
  await settings.set('xdevAi.web.editorCommand', 'no-such-editor-here');
  await assert.rejects(commands.openFolder('/work/x'), /was not found/);
  await commands.openTerminal('claude:1');
  await commands.openSettings({ query: 'xdevAi.squad' });
  assert.deepEqual(went, [['terminals', { terminal: 't-claude:1' }], ['settings', { project: one, query: 'xdevAi.squad' }]]);
  // The operations web and the knowledge repository: a failure is told to the person, as VS Code does for a command.
  await commands.observe('connect');
  await commands.knowledge('update');
  assert.deepEqual([asked, said], [[['observe', 'connect'], ['knowledge', 'update']], [[one, 'error', 'No knowledge repository is chosen.']]]);
});
