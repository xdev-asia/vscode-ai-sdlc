const assert = require('node:assert/strict');
const Module = require('node:module');
const { test } = require('node:test');

function stub(t) {
  const calls = [];
  const listeners = {};
  const on = name => listener => { listeners[name] = listener; return { dispose() { delete listeners[name]; } }; };
  const configs = [];
  const vscode = {
    ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
    TerminalExitReason: { Unknown: 0, Shutdown: 1, Process: 2, User: 3, Extension: 4 },
    Uri: { parse: (value, strict) => (strict === undefined ? { parsed: value } : { parsed: value, strict }), file: path => ({ file: path }) },
    ProgressLocation: { Notification: 15 },
    ViewColumn: { Beside: -2 },
    Range: class { constructor(...at) { this.at = at; } },
    commands: { executeCommand: (...args) => { calls.push(['command', ...args]); return Promise.resolve(vscode.commandResult); } },
    env: {
      uriScheme: 'vscode',
      openExternal: uri => { calls.push(['external', uri]); return Promise.resolve(vscode.externalOpens ?? true); },
      clipboard: { writeText: text => { calls.push(['copy', text]); return Promise.resolve(); } }
    },
    window: {
      terminals: [],
      createTerminal(options) {
        calls.push(['createTerminal', options]);
        const terminal = { name: options.name, creationOptions: options, exitStatus: undefined, disposed: false,
          dispose() { this.disposed = true; calls.push(['dispose', this.name]); },
          show() { calls.push(['show', this.name]); }, sendText(text) { calls.push(['sendText', this.name, text]); } };
        vscode.window.terminals.push(terminal);
        return terminal;
      },
      onDidOpenTerminal: on('open'),
      onDidCloseTerminal: on('close'),
      showInformationMessage: (...args) => { calls.push(['info', ...args]); return Promise.resolve('Yes'); },
      showWarningMessage: (...args) => { calls.push(['warning', ...args]); return Promise.resolve('Yes'); },
      showErrorMessage: (...args) => { calls.push(['error', ...args]); return Promise.resolve(undefined); },
      showQuickPick: (...args) => { calls.push(['pick', ...args]); return Promise.resolve(args[0][1]); },
      showInputBox: options => { calls.push(['input', options]); return Promise.resolve('typed'); },
      showOpenDialog: options => { calls.push(['open', options]); return Promise.resolve(vscode.opened); },
      showTextDocument: (...args) => { calls.push(['show', ...args]); return Promise.resolve({}); },
      withProgress: (options, task) => {
        calls.push(['progress', options]);
        return task({ report: value => { calls.push(['report', value]); } }, { onCancellationRequested: listener => { listeners.cancel = listener; return { dispose() {} }; } });
      }
    },
    workspace: {
      workspaceFolders: [{ name: 'app', uri: { scheme: 'file', fsPath: '/work/app', toString: () => 'file:///work/app' } }],
      workspaceFile: undefined,
      isTrusted: true,
      getConfiguration(section, scope) {
        const config = {
          section, scope,
          get: (name, fallback) => (name === 'known' ? 'set' : fallback),
          inspect: name => ({ key: name, defaultValue: 'd', globalValue: 'u', workspaceValue: 'w', workspaceFolderValue: 'f' }),
          update: (name, value, target) => { calls.push(['update', section, scope, name, value, target]); return Promise.resolve(); }
        };
        configs.push(config);
        return config;
      },
      openTextDocument: options => { calls.push(['document', options]); return Promise.resolve({ uri: { untitled: options.content } }); },
      onDidChangeConfiguration: on('config'),
      onDidChangeWorkspaceFolders: on('folders'),
      onDidGrantWorkspaceTrust: on('trust')
    }
  };
  const originalLoad = Module._load;
  t.mock.method(Module, '_load', function (name, ...args) {
    return name === 'vscode' ? vscode : originalLoad.call(this, name, ...args);
  });
  const path = require.resolve('../dist/host-vscode.js');
  delete require.cache[path];
  t.after(() => { delete require.cache[path]; });
  return { vscode, calls, listeners, configs, load: () => require(path) };
}

const context = {
  workspaceState: { keys: () => [], get: () => undefined, update: async () => {} },
  globalState: { keys: () => [], get: () => undefined, update: async () => {} },
  globalStorageUri: { fsPath: '/data/global' },
  storageUri: { fsPath: '/data/project' },
  asAbsolutePath: relative => `/ext/${relative}`
};

test('inspect maps the VS Code levels and update maps the levels to targets', async t => {
  const { vscode, calls, configs, load } = stub(t);
  const { settings } = load().createVscodeHost(context);
  assert.equal(settings.get('xdevAi.known'), 'set');
  assert.equal(settings.get('xdevAi.other', 7), 7);
  assert.equal(configs[0].section, 'xdevAi');
  assert.deepEqual(settings.inspect('xdevAi.restoreTerminals', 'file:///work/app'),
    { defaultValue: 'd', userValue: 'u', workspaceValue: 'w', workspaceFolderValue: 'f' });
  assert.equal(configs.at(-1).scope, vscode.workspace.workspaceFolders[0].uri, 'the uri of the workspace folder itself');
  settings.inspect('xdevAi.restoreTerminals', 'file:///elsewhere');
  assert.deepEqual(configs.at(-1).scope, { parsed: 'file:///elsewhere' });
  await settings.update('xdevAi.a', 1, 'user');
  await settings.update('xdevAi.a', 2, 'workspace');
  await settings.update('xdevAi.a', 3, 'folder', 'file:///work/app');
  assert.deepEqual(calls.filter(call => call[0] === 'update').map(call => [call[3], call[4], call[5]]), [['a', 1, 1], ['a', 2, 2], ['a', 3, 3]]);
  assert.equal(calls.at(-1)[2], vscode.workspace.workspaceFolders[0].uri);
  await assert.rejects(() => settings.update('xdevAi.a', 4, 'folder'), /folder/);
});

test('settings and workspace events pass through', async t => {
  const { vscode, listeners, load } = stub(t);
  const host = load().createVscodeHost(context);
  let changed;
  host.settings.onDidChange(event => { changed = event; });
  listeners.config({ affectsConfiguration: key => key === 'xdevAi.x' });
  assert.equal(changed.affects('xdevAi.x'), true);
  assert.equal(changed.affects('xdevAi.y'), false);
  let count = 0;
  const subscription = host.workspace.onDidChange(() => { count++; });
  listeners.folders(); listeners.trust();
  assert.equal(count, 2);
  subscription.dispose();
  assert.equal(listeners.folders, undefined);
  assert.deepEqual(host.workspace.folders(), [{ name: 'app', path: '/work/app', uri: 'file:///work/app', local: true }]);
  vscode.workspace.workspaceFolders.push({ name: 'far', uri: { scheme: 'vscode-vfs', fsPath: '/a/b', toString: () => 'vscode-vfs://github/a/b' } });
  assert.equal(host.workspace.folders()[1].local, false);
  vscode.workspace.workspaceFolders.pop();
  assert.equal(host.workspace.trusted(), true);
  assert.equal(host.workspace.identity(), 'file:///work/app');
  vscode.workspace.workspaceFile = { scheme: 'file', toString: () => 'file:///work/a.code-workspace' };
  assert.equal(host.workspace.identity(), 'file:///work/a.code-workspace');
  vscode.workspace.workspaceFile = { scheme: 'untitled', toString: () => 'untitled:x' };
  assert.equal(host.workspace.identity(), 'file:///work/app');
});

test('stores and paths come from the extension context', t => {
  const { load } = stub(t);
  const host = load().createVscodeHost(context);
  assert.equal(host.store.workspaceState, context.workspaceState);
  assert.equal(host.store.globalState, context.globalState);
  assert.equal(host.paths.dataFolder(), '/data/global');
  assert.equal(host.paths.projectStorageFolder(), '/data/project');
  assert.equal(host.paths.mediaFile('icon.svg'), '/ext/media/icon.svg');
});

test('terminals: null env values reach createTerminal, and envOf, find, and closeWhere use creationOptions.env', t => {
  const { vscode, calls, load } = stub(t);
  const { terminals } = load().createVscodeHost(context);
  const first = terminals.open({ name: 'a', cwd: '/x', env: { XDEV_AI_TERMINAL_ID: 'one', CLAUDE_CONFIG_DIR: '/cfg', REMOVED: null } });
  const second = terminals.open({ name: 'b', env: { XDEV_AI_TERMINAL_ID: 'two', CLAUDE_CONFIG_DIR: '/other' } });
  vscode.window.terminals.push({ name: 'plain', creationOptions: {}, exitStatus: undefined, dispose() { throw new Error('must stay'); } });
  assert.equal(calls[0][1].env.REMOVED, null);
  assert.equal(calls[0][1].cwd, '/x');
  assert.equal('isTransient' in calls[0][1], false);
  terminals.open({ name: 'c', transient: true }); // the core reopens its own terminals, so the host must not
  assert.equal(calls.pop()[1].isTransient, true);
  vscode.window.terminals.pop();
  assert.notEqual(first.id, second.id);
  assert.deepEqual(terminals.envOf(first.id), { XDEV_AI_TERMINAL_ID: 'one', CLAUDE_CONFIG_DIR: '/cfg', REMOVED: null });
  assert.equal(terminals.envOf('nope'), undefined);
  assert.equal(terminals.find(second.id).name, 'b');
  assert.equal(terminals.find('nope'), undefined);
  assert.equal(terminals.list().length, 3);
  assert.equal(terminals.closeWhere(env => env.CLAUDE_CONFIG_DIR === '/cfg' && env.XDEV_AI_TERMINAL_ID === 'one'), 1);
  assert.deepEqual(calls.filter(call => call[0] === 'dispose'), [['dispose', 'a']]);
  terminals.show(second.id);
  terminals.sendText(second.id, 'hello');
  assert.deepEqual(calls.slice(-2), [['show', 'b'], ['sendText', 'b', 'hello']]);
});

test('terminal events carry the handle and map exit reasons', t => {
  const { vscode, listeners, load } = stub(t);
  const { terminals } = load().createVscodeHost(context);
  const opened = []; const closed = [];
  terminals.onDidOpen(handle => opened.push(handle));
  terminals.onDidClose(event => closed.push(event));
  const handle = terminals.open({ name: 'a', env: { X: '1' } });
  listeners.open(vscode.window.terminals[0]);
  assert.deepEqual(opened, [handle]);
  const { TerminalExitReason: reasons } = vscode;
  for (const [reason, expected] of [[reasons.User, 'user'], [reasons.Process, 'process'], [reasons.Extension, 'host'],
    [reasons.Shutdown, 'shutdown'], [reasons.Unknown, 'shutdown'], [undefined, 'shutdown']]) {
    vscode.window.terminals[0].exitStatus = { code: 3, reason };
    listeners.close(vscode.window.terminals[0]);
    assert.deepEqual(closed.pop(), { handle, exit: { code: 3, reason: expected } });
  }
  vscode.window.terminals[0].exitStatus = undefined;
  listeners.close(vscode.window.terminals[0]);
  assert.equal(closed.pop().exit.code, undefined);
});

test('notify chooses the message by level, a modal one passes { modal: true } and its detail, and pick passes items through', async t => {
  const { calls, load } = stub(t);
  const { ui } = load().createVscodeHost(context);
  assert.equal(await ui.notify('info', 'hi'), 'Yes');
  await ui.notify('warning', 'careful', { buttons: ['Ok'] });
  await ui.notify('error', 'bad');
  await ui.notify('warning', 'Delete?', { buttons: ['Delete', 'Keep'], modal: true });
  await ui.notify('error', 'Fatal?', { buttons: ['Ok'], modal: true });
  await ui.notify('warning', 'Delete the account?', { buttons: ['Delete'], modal: true, detail: 'This closes its terminals.' });
  await ui.notify('info', 'Quiet', { detail: 'only shown with modal' });
  assert.deepEqual(calls, [
    ['info', 'hi'],
    ['warning', 'careful', 'Ok'],
    ['error', 'bad'],
    ['warning', 'Delete?', { modal: true }, 'Delete', 'Keep'],
    ['error', 'Fatal?', { modal: true }, 'Ok'],
    ['warning', 'Delete the account?', { modal: true, detail: 'This closes its terminals.' }, 'Delete'],
    ['info', 'Quiet']
  ]);
  calls.length = 0;
  const items = [{ label: 'a' }, { label: 'b' }];
  assert.equal(await ui.pick(items, { title: 'T', placeHolder: 'P' }), items[1]);
  assert.deepEqual(calls, [['pick', items, { title: 'T', placeHolder: 'P' }]]);
});

test('terminals: an exited terminal that VS Code still lists stays listed, handles carry the creation env, show passes preserveFocus', t => {
  const { vscode, load } = stub(t);
  const { terminals } = load().createVscodeHost(context);
  const shown = [];
  vscode.window.terminals.push({ name: 'gone', creationOptions: { env: { A: '1' } }, exitStatus: { code: 0, reason: 2 }, show: focus => shown.push(focus), dispose() { this.disposed = true; } });
  const [handle] = terminals.list();
  assert.deepEqual(handle.env, { A: '1' });
  assert.deepEqual(terminals.envOf(handle.id), { A: '1' });
  terminals.show(handle.id, true);
  assert.deepEqual(shown, [true]);
  assert.equal(terminals.closeWhere(env => env.A === '1'), 1);
  assert.equal(vscode.window.terminals[0].disposed, true);
});

test('terminals: cwdUri reaches createTerminal as a Uri parsed strictly, and wins over cwd', t => {
  const { calls, load } = stub(t);
  const { terminals } = load().createVscodeHost(context);
  terminals.open({ name: 'a', cwd: '/x', cwdUri: 'file:///x' });
  assert.deepEqual(calls[0][1].cwd, { parsed: 'file:///x', strict: true });
  terminals.open({ name: 'b', cwd: '/y' });
  assert.equal(calls[1][1].cwd, '/y');
});

test('terminals: show, sendText, and find work for a terminal that window.terminals does not list yet', t => {
  const { vscode, calls, load } = stub(t);
  const { terminals } = load().createVscodeHost(context);
  const handle = terminals.open({ name: 'late' });
  vscode.window.terminals.length = 0; // VS Code has not listed it
  terminals.show(handle.id);
  terminals.sendText(handle.id, 'hi');
  assert.deepEqual(calls.slice(-2), [['show', 'late'], ['sendText', 'late', 'hi']]);
  assert.equal(terminals.find(handle.id).name, 'late');
});

test('input passes the validator and stays open only when asked', async t => {
  const { calls, load } = stub(t);
  const { ui } = load().createVscodeHost(context);
  const validate = value => value ? undefined : 'Enter a title.';
  assert.equal(await ui.input({ title: 'T', prompt: 'P', value: 'v', placeHolder: 'h', password: true, keepOpen: true, validate }), 'typed');
  await ui.input({ title: 'Plain' });
  assert.deepEqual(calls, [
    ['input', { title: 'T', prompt: 'P', value: 'v', placeHolder: 'h', password: true, ignoreFocusOut: true, validateInput: validate }],
    ['input', { title: 'Plain' }]
  ]);
  calls.length = 0;
  const items = [{ label: 'a' }, { label: 'b' }];
  await ui.pick(items, { title: 'T', keepOpen: true });
  assert.deepEqual(calls, [['pick', items, { title: 'T', ignoreFocusOut: true }]]);
});

test('an icon is a part of the label only in VS Code, and the items given back are the ones asked with', async t => {
  const { calls, load, vscode } = stub(t);
  const { ui } = load().createVscodeHost(context);
  const items = [{ icon: 'edit', label: 'One' }, { icon: 'folder', label: 'Two', picked: true }, { label: 'Three' }];
  const shown = [{ icon: 'edit', label: '$(edit) One' }, { icon: 'folder', label: '$(folder) Two', picked: true }, { label: 'Three' }];
  assert.equal(await ui.pick(items), items[1]);
  vscode.window.showQuickPick = async (...args) => { calls.push(['pick', ...args]); return [args[0][0], args[0][2]]; };
  const several = await ui.pickMany(items, { title: 'T', keepOpen: true });
  assert.deepEqual([several.length, several[0] === items[0], several[1] === items[2]], [2, true, true]);
  vscode.window.showQuickPick = async () => undefined;
  assert.equal(await ui.pickMany(items), undefined);
  assert.deepEqual(calls, [['pick', shown, undefined], ['pick', shown, { title: 'T', ignoreFocusOut: true, canPickMany: true }]]);
});

test('progress shows a notice, gives back what the task gives, and aborts its signal on cancel', async t => {
  const { calls, listeners, load } = stub(t);
  const { ui } = load().createVscodeHost(context);
  let signal;
  assert.equal(await ui.progress({ title: 'Checking…', cancellable: true }, async (given, report) => { signal = given; report('api'); return 7; }), 7);
  assert.deepEqual(calls, [['progress', { location: 15, title: 'Checking…', cancellable: true }], ['report', { message: 'api' }]]);
  assert.equal(signal.aborted, false);
  listeners.cancel();
  assert.equal(signal.aborted, true);
  await assert.rejects(Promise.resolve(ui.progress({ title: 'x' }, async () => { throw new Error('failed'); })), /failed/);
});

test('files, texts, links and the clipboard', async t => {
  const { vscode, calls, load } = stub(t);
  const { ui } = load().createVscodeHost(context);
  await ui.openFile('/a.md');
  await ui.openFile('/a.md', { preview: true, beside: true, line: 3 });
  await ui.showText('# R', { language: 'markdown', preview: false });
  await ui.showText('d', { language: 'diff', preview: true, beside: true, title: 'not shown by VS Code' });
  await ui.copy('c');
  assert.equal(await ui.openExternal('https://x.example/a?b=1'), true);
  vscode.externalOpens = false;
  assert.equal(await ui.openExternal('https://x.example/'), false);
  assert.deepEqual(calls, [
    ['show', { file: '/a.md' }],
    ['show', { file: '/a.md' }, { preview: true, viewColumn: -2, selection: new vscode.Range(2, 0, 2, 0) }],
    ['document', { language: 'markdown', content: '# R' }], ['show', { uri: { untitled: '# R' } }, { preview: false }],
    ['document', { language: 'diff', content: 'd' }], ['show', { uri: { untitled: 'd' } }, { preview: true, viewColumn: -2 }],
    ['copy', 'c'],
    ['external', { parsed: 'https://x.example/a?b=1' }], ['external', { parsed: 'https://x.example/' }]
  ]);
});

test('showDiff takes a text or a file on each side', async t => {
  const { calls, load } = stub(t);
  const { ui } = load().createVscodeHost(context);
  await ui.showDiff({ content: 'before' }, { path: '/w/a.ts' }, 'a.ts (branch)');
  await ui.showDiff({ content: 'before' }, { content: '' }, 'gone');
  assert.deepEqual(calls, [
    ['document', { content: 'before' }],
    ['command', 'vscode.diff', { untitled: 'before' }, { file: '/w/a.ts' }, 'a.ts (branch)', { preview: true }],
    ['document', { content: 'before' }], ['document', { content: '' }],
    ['command', 'vscode.diff', { untitled: 'before' }, { untitled: '' }, 'gone', { preview: true }]
  ]);
});

test('pickFile gives the path of one file or folder', async t => {
  const { vscode, calls, load } = stub(t);
  const { ui } = load().createVscodeHost(context);
  assert.equal(await ui.pickFile({ title: 'T' }), undefined);
  vscode.opened = [{ scheme: 'file', fsPath: '/picked' }];
  assert.equal(await ui.pickFile({ title: 'T', openLabel: 'Use', folders: true }), '/picked');
  await ui.pickFile({ filters: { Text: ['md'] } });
  assert.deepEqual(calls, [
    ['open', { title: 'T', canSelectFiles: true, canSelectFolders: false, canSelectMany: false }],
    ['open', { title: 'T', openLabel: 'Use', canSelectFiles: false, canSelectFolders: true, canSelectMany: false }],
    ['open', { filters: { Text: ['md'] }, canSelectFiles: true, canSelectFolders: false, canSelectMany: false }]
  ]);
  vscode.opened = [{ scheme: 'vscode-vfs', fsPath: '/picked' }];
  await assert.rejects(ui.pickFile({ title: 'T' }), /Choose a file on the computer xDev AI runs on\./);
});

test('secrets go to the extension context, which is asked only when one is used', async t => {
  const { load } = stub(t);
  const kept = new Map(); let changed;
  const secrets = {
    get: async key => kept.get(key), store: async (key, value) => { kept.set(key, value); }, delete: async key => { kept.delete(key); },
    onDidChange: listener => { changed = listener; return { dispose() { changed = undefined; } }; }
  };
  const host = load().createVscodeHost({ ...context, secrets });
  await host.secrets.store('k', 'v');
  assert.equal(await host.secrets.get('k'), 'v');
  const keys = [];
  const subscription = host.secrets.onDidChange(event => keys.push(event));
  changed({ key: 'k', extra: 1 });
  assert.deepEqual(keys, [{ key: 'k' }]);
  subscription.dispose();
  assert.equal(changed, undefined);
  await host.secrets.delete('k');
  assert.equal(await host.secrets.get('k'), undefined);
  assert.doesNotThrow(() => load().createVscodeHost(context), 'a context without secrets, as the tests of other files have');
});

test('commands run the command ids of VS Code', async t => {
  const { vscode, calls, load } = stub(t);
  const { commands } = load().createVscodeHost(context);
  await commands.openSettings({ query: 'xdevAi.squad' });
  await commands.openSettings({ file: 'workspace' });
  await commands.showAuditLog();
  await commands.openFolder('/w');
  await commands.addAccount();
  await commands.openTerminal();
  await commands.openTerminal('p1');
  await commands.checkUsage('p1');
  await commands.knowledge('update');
  await commands.knowledge('choose');
  assert.deepEqual(calls.map(call => call.slice(1)), [
    ['workbench.action.openSettings', 'xdevAi.squad'], ['workbench.action.openWorkspaceSettingsFile'], ['xdevAi.showAuditLog'],
    ['vscode.openFolder', { file: '/w' }, { forceNewWindow: true }], ['xdevAi.addAiAccount'], ['xdevAi.openTerminal'], ['xdevAi.openTerminal', 'p1'],
    ['xdevAi.checkUsage', 'p1'], ['xdevAi.knowledge.update'], ['xdevAi.knowledge.choose']
  ]);
  calls.length = 0;
  vscode.externalOpens = false;
  assert.equal(await commands.nativeCustomizations('tools'), false);
  assert.equal(calls.length, 1);
});
