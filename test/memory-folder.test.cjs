// The setting xdevAi.memory.folder (spec 2026-12-15, part 1, D1 and D2; acceptance checks 2, 2a, 18 (the trust rule), 20 (the
// resolver), 23 and 24): which value counts, what a value may be, and how Squad → Project saves it. The setting is not used by
// any store yet. Every folder here is a made-up temporary one.
const assert = require('node:assert/strict');
const Module = require('node:module');
const { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, sep } = require('node:path');
const { test } = require('node:test');
const manifest = require('../package.json');
const {
  memoryFolderField, memoryFolderPlaceholder, memoryFolderProblem, memoryFolderSaveLevel, readMemoryFolderSetting, resolveMemoryFolder
} = require('../dist/memory-folder.js');
const { parseSetupValue, setupField, setupFields } = require('../dist/project-setup.js');
const { checkSettingValue, settingTarget } = require('../dist/mcp-settings.js');
const { squadSettings } = require('../dist/squad-settings.js');
const { stubHost } = require('./stub-host.cjs');

const key = 'xdevAi.memory.folder';

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'xdev-memory-folder-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  return root;
}

/** The refusals of check 2 (D2), with a word the reason has to hold. */
const refused = [
  ['../x', /"\."/], ['a/../../x', /"\."/], ['/abs', /starts with "\/"/], ['C:\\abs', /"\\"|drive/], ['C:/abs', /drive/], ['\\\\srv\\share', /"\\"/],
  ['.', /"\."/], ['.git/x', /"\."/], ['.claude/memory', /"\."/], ['.vscode/m', /"\."/], ['docs/.hidden/m', /"\."/], ['a/.b', /"\."/], ['.xdev/memory', /"\."/],
  ['docs\\memory', /"\/"/], ['docs/mem\u0000ory', /control/], ['x'.repeat(201), /200/], ['docs//memory', /empty/], ['docs/memory/', /empty/]
];
/** What only Windows refuses. */
const refusedOnWindows = [['CON', /device/], ['docs/nul.md', /device/], ['aux/x', /device/], ['docs/com1', /device/], ['docs/LPT9.txt', /device/], ['docs/con', /device/],
  ['docs/aux.txt', /device/], ['docs/memory.', /dot or a space/], ['docs/memory./x', /dot or a space/], ['docs/a:b', /character/], ['docs/a?b', /character/]];

test('docs/memory, tools/notes and docs/memory.v2 resolve inside the workspace folder; an empty value is off', t => {
  const root = workspace(t);
  for (const windows of [true, false]) {
    for (const value of ['docs/memory', 'tools/notes', 'docs/memory.v2', 'a/b/c/d', ' docs/memory ']) {
      const result = resolveMemoryFolder(value, root, undefined, { windows });
      assert.equal(result.status, 'ok', `${value}: ${JSON.stringify(result)}`);
      assert.equal(result.folder, join(root, ...value.trim().split('/')));
      assert.equal(result.relative, value.trim());
      assert.ok(result.folder.startsWith(root + sep));
    }
    for (const value of ['', '   ', undefined, null]) assert.deepEqual(resolveMemoryFolder(value, root, undefined, { windows }), { status: 'off' });
  }
  assert.equal(resolveMemoryFolder(5, root).status, 'refused');
  assert.equal(resolveMemoryFolder('x'.repeat(200), root).status, 'ok', '200 characters is the limit');
});

test('every value of check 2 is refused with a reason, and nothing is created', t => {
  const root = workspace(t);
  for (const [value, reason] of refused) {
    for (const windows of [true, false]) {
      const result = resolveMemoryFolder(value, root, undefined, { windows });
      assert.equal(result.status, 'refused', `${JSON.stringify(value)} on windows ${windows}`);
      assert.match(result.reason, reason, JSON.stringify(value));
    }
  }
  for (const [value, reason] of refusedOnWindows) {
    const result = resolveMemoryFolder(value, root, undefined, { windows: true });
    assert.equal(result.status, 'refused', value);
    assert.match(result.reason, reason, value);
    // The same names are folders on another system, so they are allowed there.
    assert.equal(resolveMemoryFolder(value, root, undefined, { windows: false }).status, 'ok', value);
  }
  assert.deepEqual(require('node:fs').readdirSync(root), [], 'the resolver creates nothing');
});

test('a path with a dot segment is refused for the value typed in the form and for the same value in a settings file (check 24)', () => {
  const field = setupField(key);
  for (const [value, reason] of refused) {
    if (value.includes('\u0000') || value.length > 200) continue;
    assert.ok(memoryFolderProblem(value), value);
    assert.throws(() => parseSetupValue(field, value), reason, value);
    assert.equal(resolveMemoryFolder(value, tmpdir()).status, 'refused', value);
  }
  // The same function decides, so the two cannot differ.
  for (const [value] of [...refused, ...refusedOnWindows, ['docs/memory'], ['tools/notes'], ['docs/memory.v2']]) {
    assert.equal(resolveMemoryFolder(value, tmpdir(), undefined, { windows: process.platform === 'win32' }).status === 'refused', memoryFolderProblem(value) !== undefined, value);
  }
  assert.equal(parseSetupValue(field, ' docs/memory '), 'docs/memory');
  assert.equal(parseSetupValue(field, ''), '', 'empty turns it off');
  assert.equal(parseSetupValue(field, '   '), '');
  assert.throws(() => parseSetupValue(field, 'a\nb'), /one line/);
  assert.throws(() => parseSetupValue(field, 'x'.repeat(201)), /200/);
  assert.throws(() => parseSetupValue(field, '.git/x'), /^Error: Memory folder: no folder name that starts with "\."/);
  // A number or a list is refused as not text, never turned into the path "5" or "docs".
  for (const value of [5, ['docs'], { path: 'docs' }]) assert.throws(() => parseSetupValue(field, value), /^Error: Memory folder: the value must be text/, JSON.stringify(value));
  assert.equal(parseSetupValue(field, undefined), '');
});

test('a symbolic link or junction on the path, a file, or a real location outside the workspace is refused', t => {
  const root = workspace(t);
  const outside = workspace(t);
  mkdirSync(join(outside, 'memory'));
  mkdirSync(join(root, 'real'));
  writeFileSync(join(root, 'afile'), 'x');
  // A file where a folder is wanted does not need a link.
  assert.match(resolveMemoryFolder('afile/memory', root).reason, /file, not a folder/);
  assert.equal(resolveMemoryFolder('real/missing/deeper', root).status, 'ok', 'a path that does not exist yet is fine');

  // Stand-in file systems.
  const dir = { isSymbolicLink: () => false, isDirectory: () => true };
  const escaping = { lstat: () => dir, realpath: path => (path === root ? root : outside) };
  assert.match(resolveMemoryFolder('docs/memory', root, escaping).reason, /outside the workspace folder/);
  assert.equal(resolveMemoryFolder('docs/memory', root, { lstat: () => dir, realpath: path => path }).status, 'ok');
  const linked = { lstat: path => ({ isSymbolicLink: () => path.endsWith('docs'), isDirectory: () => true }), realpath: path => path };
  assert.match(resolveMemoryFolder('docs/memory', root, linked).reason, /"docs" is a symbolic link or a junction/);
  assert.match(resolveMemoryFolder('docs/memory', root, { lstat: () => { throw new Error('EACCES: denied'); }, realpath: path => path }).reason, /cannot be checked: EACCES/);

  // A real link, where this machine can make one (a junction on Windows needs no privilege).
  const link = join(root, 'docs');
  try {
    symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    t.skip(`this machine cannot create a symbolic link or junction here (${error.code}); only the stand-in file systems above ran`);
    return;
  }
  const result = resolveMemoryFolder('docs/memory', root);
  assert.equal(result.status, 'refused');
  assert.match(result.reason, /"docs" is a symbolic link or a junction/);
  assert.equal(resolveMemoryFolder('docs', root).status, 'refused', 'the link itself, too');
});

test('an untrusted workspace resolves to off, whatever the value (check 2)', t => {
  const root = workspace(t);
  assert.deepEqual(resolveMemoryFolder('docs/memory', root, undefined, { trusted: false }), { status: 'off', reason: 'the workspace is not trusted' });
  assert.deepEqual(resolveMemoryFolder('../x', root, undefined, { trusted: false }), { status: 'off', reason: 'the workspace is not trusted' });
  assert.equal(resolveMemoryFolder('docs/memory', root, undefined, { trusted: true }).status, 'ok');
});

test('a value in the user settings is ignored; the folder level wins over the workspace level (check 2a)', () => {
  const read = (inspected, trusted = true) => readMemoryFolderSetting(inspected, trusted);
  assert.deepEqual(read({ globalValue: 'docs/memory' }), { value: '', shown: '', scope: 'user', ignored: 'user setting' });
  assert.equal(read({ globalValue: 'docs/memory', defaultValue: '' }).value, '');
  assert.equal(read({ workspaceValue: 'docs/memory' }).value, 'docs/memory');
  assert.equal(read({ workspaceValue: 'docs/workspace', workspaceFolderValue: 'docs/folder' }).value, 'docs/folder');
  assert.equal(read({ globalValue: 'docs/user', workspaceValue: 'docs/workspace' }).value, 'docs/workspace', 'the user value is never used, even next to a project one');
  assert.deepEqual(read({ globalValue: 'docs/user', workspaceFolderValue: 'docs/folder' }), { value: 'docs/folder', shown: 'docs/folder', scope: 'project' });
  assert.deepEqual(read(undefined), { value: '', shown: '', scope: 'default' });
  assert.deepEqual(read({}), { value: '', shown: '', scope: 'default' });
  assert.equal(read({ globalValue: '' }).scope, 'default', 'an empty user value is nothing to ignore');
  // A value that is not text is passed on as it is, so the resolver refuses it instead of treating it as off (check 24).
  for (const bad of [12, ['docs'], { path: 'docs' }, true]) {
    const setting = read({ workspaceValue: bad });
    assert.deepEqual([setting.value, setting.shown, setting.scope], [bad, '', 'project']);
    assert.deepEqual(resolveMemoryFolder(setting.value, tmpdir()), { status: 'refused', reason: 'the value must be text, a path such as docs/memory' });
  }
  // Not trusted: the project's value is not used either, and the field can still show it.
  assert.deepEqual(read({ workspaceValue: 'docs/memory' }, false), { value: '', shown: 'docs/memory', scope: 'project', ignored: 'workspace not trusted' });
});

/** squad-settings and squad-view loaded with a stand-in `vscode` whose configuration is `inspected` and records each update. */
function withVscode(t, { inspected = {}, trusted = true, folders, workspaceFile, onUpdate = () => {}, extra = {} } = {}) {
  const api = {
    ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
    EventEmitter: class { constructor() { this.event = () => ({ dispose() {} }); } fire() {} dispose() {} },
    Uri: { file: path => ({ scheme: 'file', fsPath: path }), joinPath: (...parts) => ({ path: parts.join('/') }) },
    workspace: {
      get isTrusted() { return trusted; },
      workspaceFolders: folders,
      workspaceFile,
      onDidChangeConfiguration: () => ({ dispose() {} }),
      onDidGrantWorkspaceTrust: () => ({ dispose() {} }),
      getConfiguration(section, scope) {
        const full = name => (section ? `${section}.${name}` : name);
        return {
          get: (name, fallback) => (full(name) in (inspected.values ?? {}) ? inspected.values[full(name)] : fallback),
          inspect: name => (inspected.byKey ?? {})[full(name)],
          update: async (name, value, target) => onUpdate({ key: full(name), value, target, scope })
        };
      }
    },
    window: { registerWebviewViewProvider() { return { dispose() {} }; }, onDidChangeWindowState: () => ({ dispose() {} }), showErrorMessage: async () => undefined, showInformationMessage: async () => undefined,
      // Saving a field of the Project form asks first; the person says yes, and nothing else here asks.
      showWarningMessage: async (_text, _options, ...labels) => labels.find(label => (label.title ?? label) === 'Save setting') },
    commands: { registerCommand: () => ({ dispose() {} }), executeCommand: async () => undefined },
    lm: { registerTool: () => ({ dispose() {} }) },
    ...extra
  };
  const originalLoad = Module._load;
  t.mock.method(Module, '_load', function (name, ...args) {
    return name === 'vscode' ? api : originalLoad.call(this, name, ...args);
  });
  // The compiled modules keep the `vscode` they were loaded with, so each test loads them again.
  for (const cached of Object.keys(require.cache)) if (cached.includes(`${sep}dist${sep}`)) delete require.cache[cached];
  return api;
}

test('memoryFolder() reads inspect(): a user-level value alone is off, and so is an untrusted workspace (checks 2a and 18)', () => {
  const read = ({ globalValue, ...found } = {}, { trusted = true } = {}) => {
    const { workspaceValue, workspaceFolderValue } = found;
    const host = stubHost({ trusted, folders: [{ name: 'app', path: '/work/app' }], levels: { [key]: { userValue: globalValue, workspaceValue, folders: { 'file:///work/app': workspaceFolderValue } } } });
    return squadSettings(host).memoryFolder();
  };
  assert.equal(read({ globalValue: 'docs/memory' }), '');
  assert.equal(read({ workspaceValue: 'docs/memory' }), 'docs/memory');
  assert.equal(read({ workspaceValue: 'docs/workspace', workspaceFolderValue: 'docs/folder' }), 'docs/folder');
  assert.equal(read({ globalValue: 'docs/user', workspaceValue: 'docs/workspace' }), 'docs/workspace');
  assert.equal(read(undefined), '');
  assert.equal(read({ workspaceValue: 'docs/memory' }, { trusted: false }), '', 'an untrusted workspace is off');
  assert.equal(read({ workspaceFolderValue: 'docs/memory' }, { trusted: false }), '');
});

test('memoryFolder(folderUri) reads the configuration of that folder', () => {
  const { memoryFolder } = squadSettings(stubHost({
    folders: [{ name: 'a', path: '/work/a' }, { name: 'b', path: '/work/b' }],
    levels: { [key]: { folders: { 'file:///work/a': 'docs/a', 'file:///work/b': 'docs/b' } } }
  }));
  assert.equal(memoryFolder('file:///work/b'), 'docs/b');
  assert.equal(memoryFolder(), 'docs/a', 'the first folder when none is given');
});

test('the daemon reads the project\'s value only: a user settings.json with the key and a project without it is off (check 2a)', t => {
  const data = workspace(t);
  const project = workspace(t);
  const { DaemonSettings } = require('../dist/daemon/settings.js');
  writeFileSync(join(data, 'settings.json'), JSON.stringify({ [key]: 'docs/memory' }));
  const settings = new DaemonSettings({ dataFolder: data });
  assert.equal(settings.memoryFolder(project), '', 'a user-level value is ignored');
  assert.equal(settings.memoryFolder(), '');
  mkdirSync(join(project, '.vscode'));
  writeFileSync(join(project, '.vscode', 'settings.json'), '{\n  // the project\'s own\n  "xdevAi.memory.folder": "tools/notes"\n}\n');
  assert.equal(settings.memoryFolder(project), 'tools/notes');
  // A value that is not text is refused as such, not silently off (check 24).
  for (const bad of [7, ['docs']]) {
    writeFileSync(join(project, '.vscode', 'settings.json'), JSON.stringify({ [key]: bad }));
    assert.deepEqual(settings.memoryFolder(project), bad);
    assert.match(resolveMemoryFolder(settings.memoryFolder(project), project).reason, /must be text/);
  }
});

test('the setting is contributed with resource scope, an empty default, and a description that says what it is and is not', () => {
  const own = manifest.contributes.configuration.properties[key];
  assert.deepEqual([own.type, own.default, own.scope], ['string', '', 'resource']);
  const text = own.markdownDescription;
  assert.doesNotMatch(text, /Not used yet/);
  assert.match(text, /files in `<folder>\/squad`/);
  assert.match(text, /email address, an absolute path or an account name is refused/);
  assert.match(text, /Squad → Project/);
  assert.match(text, /user settings is ignored/);
  assert.match(text, /relative path/);
  assert.match(text, /start with a dot/);
  assert.match(text, /untrusted workspace/);
  assert.match(text, /docs\/memory/);
  assert.equal(Object.keys(manifest.contributes.configuration.properties).filter(name => name.startsWith('xdevAi.memory.')).length, 1);
});

test('the field is in the Project form with the docs/memory placeholder (checks 23 and 24)', () => {
  const field = setupField(key);
  assert.ok(setupFields.includes(field));
  assert.equal(field.placeholder, 'docs/memory');
  assert.equal(memoryFolderPlaceholder, 'docs/memory');
  assert.equal(field.type, 'text');
  assert.doesNotMatch(field.help, /Not used yet/);
  assert.match(field.help, /files in <folder>\/squad/);
  assert.match(field.help, /email address, an absolute path or an account name is refused/);
  assert.match(field.help, /user settings is ignored/);
  assert.ok(require('../dist/project-setup.js').setupGroups.includes(field.group));
});

test('an MCP client writes the setting to the workspace, never to the user settings', () => {
  const schema = manifest.contributes.configuration.properties[key];
  assert.equal(settingTarget(schema, true, key), 'workspace');
  assert.equal(settingTarget(schema, false, key), 'workspace', 'with no folder open it is refused, not written to the user');
  // Every other setting is decided as before.
  assert.equal(settingTarget(schema, false), 'user');
  assert.equal(settingTarget(manifest.contributes.configuration.properties['xdevAi.gitBashHolder'], true, 'xdevAi.gitBashHolder'), 'user');
  assert.equal(settingTarget(manifest.contributes.configuration.properties['xdevAi.squad.maxParallelRuns'], true, 'xdevAi.squad.maxParallelRuns'), 'workspace');
});

/** The Squad view with a folder open, and what each press of the Project form answers. */
function squadView(t, options = {}) {
  const root = workspace(t);
  const written = [];
  const messages = [];
  const api = withVscode(t, { folders: [{ name: 'app', index: 0, uri: { scheme: 'file', fsPath: root } }], onUpdate: update => written.push(update), ...options });
  const disposable = { dispose() {} };
  let provider;
  api.window.registerWebviewViewProvider = (_id, view) => { provider = view; return disposable; };
  const saved = {};
  const { registerSquad } = require('../dist/squad-view.js');
  const subscriptions = [];
  // The view keeps watchers and timers once it is shown; closing it lets the test process end.
  t.after(() => { for (const item of subscriptions) item.dispose?.(); });
  const chat = registerSquad({
    subscriptions, extensionUri: { path: '/extension' }, globalStorageUri: { fsPath: join(root, 'storage') },
    workspaceState: { get: name => saved[name], update: async (name, value) => { saved[name] = value; }, keys: () => Object.keys(saved) },
    secrets: { onDidChange: () => disposable }
  }, { read: async () => ({ accounts: [] }) }, { list: async () => [] }, () => disposable);
  let receive;
  const press = message => new Promise(resolve => {
    provider.resolveWebviewView({
      visible: true, onDidChangeVisibility: () => disposable, onDidDispose: () => disposable,
      webview: {
        options: {}, cspSource: 'test', asWebviewUri: uri => uri,
        postMessage: async answer => { messages.push(answer); if (/Settled$/i.test(answer.type)) resolve(answer); return true; },
        onDidReceiveMessage(handler) { receive = handler; return disposable; }
      }
    });
    receive(message);
  });
  return { root, written, messages, press, chat };
}

test('saving the field writes the workspace target and never the user target; a bad value is refused in the form (checks 23 and 24)', { timeout: 60_000 }, async t => {
  const { written, press } = squadView(t);
  const answer = await press({ type: 'project', action: 'saveSetting', key, value: ' docs/memory ' });
  assert.equal(answer.error, undefined);
  assert.deepEqual(written, [{ key, value: 'docs/memory', target: 2, scope: undefined }]);
  assert.ok(written.every(update => update.target !== 1), 'never the user target');
  for (const value of ['../x', '.claude/memory', '/abs', 'C:\\abs', 'docs\\memory']) {
    const refusal = await press({ type: 'project', action: 'saveSetting', key, value });
    assert.match(refusal.error, /^Memory folder: /, value);
  }
  assert.equal(written.length, 1, 'a refused value is not saved');
  assert.equal((await press({ type: 'project', action: 'saveSetting', key, value: '' })).error, undefined);
  assert.deepEqual(written[1], { key, value: '', target: 2, scope: undefined }, 'empty turns it off, in the project');
});

test('the Project tab shows a user-level value as ignored, and the project\'s own value as project (check 23)', { timeout: 60_000 }, async t => {
  const fieldOf = messages => messages.map(message => message.project?.setup?.fields?.find(field => field.key === key)).filter(Boolean).at(-1);
  const show = async (byFolder, options = {}) => {
    const view = squadView(t, { inspected: { byKey: { [key]: byFolder } }, ...options });
    await view.press({ type: 'project', action: 'noop' });
    return fieldOf(view.messages);
  };
  const user = await show({ globalValue: 'docs/memory' });
  assert.ok(user, 'the Project tab was sent');
  assert.deepEqual([user.value, user.scope, user.scopeLabel, user.placeholder], ['', 'ignored', 'ignored (user setting)', 'docs/memory']);
  const project = await show({ globalValue: 'docs/user', workspaceValue: 'docs/memory' });
  assert.deepEqual([project.value, project.scope, project.scopeLabel], ['docs/memory', 'project', undefined]);
  const untrusted = await show({ workspaceValue: 'docs/memory' }, { trusted: false });
  assert.deepEqual([untrusted.value, untrusted.scope, untrusted.scopeLabel], ['docs/memory', 'ignored', 'ignored: workspace not trusted']);
  const none = await show(undefined);
  assert.deepEqual([none.value, none.scope, none.scopeLabel], ['', 'default', undefined]);
});

test('Windows also refuses COM and LPT with a superscript digit, and CONIN$ and CONOUT$ (check 2)', () => {
  for (const value of ['COM¹', 'docs/com²', 'LPT³', 'docs/lpt¹.txt', 'CONIN$', 'docs/conout$', 'conin$.md/x']) {
    assert.match(memoryFolderProblem(value, true), /reserved device name/, value);
    assert.equal(memoryFolderProblem(value, false), undefined, `${value} is a folder name on another system`);
  }
  for (const value of ['docs/com10', 'docs/coninx', 'docs/console']) assert.equal(memoryFolderProblem(value, true), undefined, value);
});

test('the dot rule holds for the real path too: a short name such as GIT~1 that is .git is refused (check 2)', () => {
  const root = join(tmpdir(), 'xdev-memory-root');
  const dir = { isSymbolicLink: () => false, isDirectory: () => true };
  const shortNames = { lstat: () => dir, realpath: path => path.replace(/GIT~1/g, '.git').replace(/VSCODE~1/g, '.vscode') };
  assert.match(resolveMemoryFolder('GIT~1/memory', root, shortNames, { windows: true }).reason, /real location is in a folder whose name starts with "\." \(\.git\)/);
  assert.match(resolveMemoryFolder('docs/VSCODE~1', root, shortNames, { windows: true }).reason, /\(\.vscode\)/);
  assert.equal(resolveMemoryFolder('docs/memory', root, shortNames, { windows: true }).status, 'ok');
});

test('the Project tab shows a saved value that breaks a rule as "refused: <reason>", a value that is not text too (check 24)', { timeout: 60_000 }, async t => {
  const fieldOf = messages => messages.map(message => message.project?.setup?.fields?.find(field => field.key === key)).filter(Boolean).at(-1);
  const show = async byFolder => {
    const view = squadView(t, { inspected: { byKey: { [key]: byFolder } } });
    await view.press({ type: 'project', action: 'noop' });
    return fieldOf(view.messages);
  };
  // A few through the view; memoryFolderField below takes the whole list of check 2.
  for (const [value, reason] of refused.filter(([value]) => ['../x', '.claude/memory', '/abs', 'docs\\memory'].includes(value))) {
    const field = await show({ workspaceValue: value });
    assert.equal(field.scope, 'refused', value);
    assert.equal(field.value, value);
    assert.match(field.scopeLabel, /^refused: /, value);
    assert.match(field.scopeLabel, reason, value);
  }
  const number = await show({ workspaceFolderValue: 5 });
  assert.deepEqual([number.value, number.scope, number.scopeLabel], ['', 'refused', 'refused: the value must be text, a path such as docs/memory']);
  const list = await show({ workspaceValue: ['docs'] });
  assert.equal(list.scopeLabel, 'refused: the value must be text, a path such as docs/memory');
  const good = await show({ workspaceValue: 'docs/memory' });
  assert.deepEqual([good.scope, good.scopeLabel], ['project', undefined]);
});

test('memoryFolderField: a link on the path of a saved value is refused with the reason; an ignored value is not checked', () => {
  const root = join(tmpdir(), 'xdev-memory-root');
  const linked = { lstat: path => ({ isSymbolicLink: () => path.endsWith('docs'), isDirectory: () => true }), realpath: path => path };
  for (const [value, reason] of refused) {
    const field = memoryFolderField(readMemoryFolderSetting({ workspaceFolderValue: value }, true), root);
    assert.equal(field.scope, 'refused', JSON.stringify(value));
    assert.match(field.scopeLabel, reason, JSON.stringify(value));
  }
  const project = readMemoryFolderSetting({ workspaceValue: 'docs/memory' }, true);
  assert.deepEqual(memoryFolderField(project, root, linked, false), { value: 'docs/memory', scope: 'refused', scopeLabel: 'refused: "docs" is a symbolic link or a junction' });
  assert.deepEqual(memoryFolderField(project, undefined, linked, false), { value: 'docs/memory', scope: 'project' }, 'without a folder on disk only the text is checked');
  assert.equal(memoryFolderField(readMemoryFolderSetting({ workspaceValue: '../x' }, true), undefined).scope, 'refused');
  assert.deepEqual(memoryFolderField(readMemoryFolderSetting({ workspaceValue: '../x' }, false), root, linked),
    { value: '../x', scope: 'ignored', scopeLabel: 'ignored: workspace not trusted' });
  assert.deepEqual(memoryFolderField(readMemoryFolderSetting({ globalValue: '../x' }, true), root, linked),
    { value: '', scope: 'ignored', scopeLabel: 'ignored (user setting)' });
  assert.deepEqual(memoryFolderField(readMemoryFolderSetting({ workspaceValue: '' }, true), root, linked), { value: '', scope: 'project' }, 'empty is off, not refused');
});

test('an MCP client gets the form\'s refusals for a bad value (check 24)', () => {
  const schemas = { [key]: manifest.contributes.configuration.properties[key] };
  for (const [value, reason] of refused) {
    assert.throws(() => checkSettingValue(schemas, key, value), error => /^Memory folder: /.test(error.message) && reason.test(error.message), JSON.stringify(value));
  }
  assert.throws(() => checkSettingValue(schemas, key, 5), /takes string/);
  assert.throws(() => checkSettingValue(schemas, key, ['docs']), /takes string/);
  assert.equal(checkSettingValue(schemas, key, ' docs/memory '), 'docs/memory');
  assert.equal(checkSettingValue(schemas, key, ''), '');
  assert.equal(checkSettingValue(schemas, key, null), undefined);
  // Without a type in the schema, a value that is not text is still refused.
  assert.throws(() => checkSettingValue({ [key]: {} }, key, 5), /Memory folder: the value must be text/);
});

test('the daemon refuses a bad value at the workspace level and any value at the user level; import skips the key with the reason (checks 2a and 24)', async t => {
  const data = workspace(t);
  const project = workspace(t);
  const { DaemonSettings, SettingsError, importSettings } = require('../dist/daemon/settings.js');
  const settings = new DaemonSettings({ dataFolder: data });
  assert.throws(() => settings.check(key, '../x'), /Memory folder: no folder name that starts with "\."/);
  assert.equal(settings.check(key, ' docs/memory '), 'docs/memory');
  for (const value of ['../x', '/abs', '.git/x', 5]) {
    await assert.rejects(settings.apply({ key, value, level: 'workspace' }, project), error => error instanceof SettingsError && error.status === 400, JSON.stringify(value));
  }
  assert.equal(existsSync(join(project, '.vscode')), false, 'nothing is written for a refused value');
  const saved = await settings.apply({ key, value: 'docs/memory', level: 'workspace' }, project);
  assert.equal(saved.setting.workspace, 'docs/memory');
  assert.equal(saved.setting.projectOnly, true);
  assert.equal(settings.memoryFolder(project), 'docs/memory');

  // The user level: refused, with the reason, by apply and by set; removing a value there is allowed.
  await assert.rejects(settings.apply({ key, value: 'docs/memory', level: 'user' }), error => error.status === 400 && /a value in the user settings is ignored/.test(error.message));
  await assert.rejects(settings.set(key, 'docs/memory'), /a value in the user settings is ignored/);
  assert.equal(existsSync(join(data, 'settings.json')), false, 'the user settings are not written');
  writeFileSync(join(data, 'settings.json'), JSON.stringify({ [key]: 'docs/user', 'xdevAi.squad.maxParallelRuns': 2 }));
  const view = settings.list(project).find(setting => setting.key === key);
  assert.deepEqual([view.user, view.workspace, view.projectOnly], ['docs/user', 'docs/memory', true], 'the page gets the user value to show as ignored');
  await settings.apply({ key, value: null, level: 'user' });
  assert.equal(settings.inspect(key).user, undefined, 'null removes the ignored user value');

  const source = join(data, 'vscode-settings.json');
  writeFileSync(source, JSON.stringify({ [key]: 'docs/memory', 'xdevAi.squad.maxParallelRuns': 3 }));
  const result = await importSettings(source, settings, () => true);
  assert.deepEqual(result.copied, ['xdevAi.squad.maxParallelRuns']);
  assert.deepEqual(result.refused.map(item => item.key), [key]);
  assert.match(result.refused[0].reason, /a value in the user settings is ignored/);
  assert.equal(settings.inspect(key).user, undefined);
});

test('the daemon page shows the setting at the workspace level only, and a user value as ignored', () => {
  const form = require('../dist/daemon/web/settings-form.js');
  const view = { key, scope: 'resource', default: '', projectOnly: true, user: 'docs/user', workspace: undefined };
  assert.equal(form.levelAllowed(view, 'user'), false);
  assert.equal(form.levelAllowed(view, 'workspace'), true);
  assert.equal(form.effectiveValue(view, 'workspace'), '', 'the user value is not in force for the project');
  assert.equal(form.projectOnlyText(view), 'Set at the workspace level of a project. The user value docs/user is ignored.');
  assert.equal(form.projectOnlyText({ ...view, user: undefined }), 'Set at the workspace level of a project.');
  // Every other setting is as before.
  assert.equal(form.levelAllowed({ scope: 'resource' }, 'user'), true);
  assert.equal(form.effectiveValue({ user: 2, default: 1 }, 'workspace'), 2);
});

test('in a multi-root workspace the field saves to the level it reads from: the first folder\'s own settings when its value is there', { timeout: 60_000 }, async t => {
  assert.equal(memoryFolderSaveLevel({ workspaceFolderValue: 'docs/a' }, true), 'workspaceFolder');
  assert.equal(memoryFolderSaveLevel({ workspaceValue: 'docs/a' }, true), 'workspace');
  assert.equal(memoryFolderSaveLevel({ workspaceFolderValue: 'docs/a' }, false), 'workspace', 'one folder: the workspace settings are that folder\'s');
  assert.equal(memoryFolderSaveLevel(undefined, true), 'workspace');

  const workspaceFile = { scheme: 'file', fsPath: '/work/app.code-workspace' };
  const folderLevel = squadView(t, { workspaceFile, inspected: { byKey: { [key]: { workspaceValue: 'docs/workspace', workspaceFolderValue: 'docs/folder' } } } });
  assert.equal((await folderLevel.press({ type: 'project', action: 'saveSetting', key, value: 'tools/notes' })).error, undefined);
  assert.equal(folderLevel.written.length, 1);
  const [update] = folderLevel.written;
  assert.deepEqual([update.key, update.value, update.target, update.scope?.fsPath], [key, 'tools/notes', 3, folderLevel.root], 'the folder level, of the first folder');

  const workspaceLevel = squadView(t, { workspaceFile, inspected: { byKey: { [key]: { workspaceValue: 'docs/workspace' } } } });
  assert.equal((await workspaceLevel.press({ type: 'project', action: 'saveSetting', key, value: 'tools/notes' })).error, undefined);
  assert.deepEqual(workspaceLevel.written, [{ key, value: 'tools/notes', target: 2, scope: undefined }]);
});

test('a preset change of the memory folder gets the form\'s checks before anything is saved', { timeout: 60_000 }, async t => {
  const { written, chat } = squadView(t);
  for (const to of ['../x', '.git/x', 5]) {
    await assert.rejects(chat.delivery.applyProjectPreset([{ key: 'xdevAi.squad.baseBranch', to: 'main' }, { key, to }]), /^Error: Memory folder: /, JSON.stringify(to));
  }
  assert.deepEqual(written, [], 'nothing is saved when one change is refused');
  assert.equal(await chat.delivery.applyProjectPreset([{ key, to: ' docs/memory ' }]), 1);
  assert.deepEqual(written, [{ key, value: 'docs/memory', target: 2, scope: undefined }]);
});
