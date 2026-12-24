// Spec check 6 of docs/specs/2026-12-12-standalone-web-design.md (Phase 0a): the shellPath, shellArgs, cwd, and env of an AI terminal.
// `test/fixtures/terminal-launch-golden.json` was recorded from src/ai-terminal.ts BEFORE its launch options moved into
// src/terminal-launch.ts (write it again only with UPDATE_GOLDEN=1, and say why). Written again on 2026-12-23, for XDEV_AI_QUOTA_NODE
// and the status line command that uses it. The cases run through registerAiTerminals with a
// stub `vscode`, as the extension does, on the platform each case names.
const assert = require('node:assert/strict');
const { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } = require('node:fs');
const Module = require('node:module');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { test } = require('node:test');

const root = resolve(__dirname, '..');
const goldenFile = join(__dirname, 'fixtures', 'terminal-launch-golden.json');
const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const sessionId = '11111111-2222-4333-8444-555555555555';
const terminalId = '66666666-7777-4888-8999-aaaaaaaaaaaa';

const cases = [
  { id: 'claude open', provider: 'claude', action: 'open' },
  { id: 'claude open, capture off', provider: 'claude', action: 'open', limit: 0 },
  { id: 'claude open, unlimited capture', provider: 'claude', action: 'open', limit: -1 },
  { id: 'claude open, remote', provider: 'claude', action: 'open', remote: true },
  { id: 'claude open, untrusted', provider: 'claude', action: 'open', trusted: false },
  { id: 'claude open, project status line', provider: 'claude', action: 'open', projectStatusLine: true },
  { id: 'claude bypass', provider: 'claude', action: 'bypass' },
  { id: 'claude signIn', provider: 'claude', action: 'signIn' },
  { id: 'claude signIn, darwin', provider: 'claude', action: 'signIn', platform: 'darwin' },
  { id: 'claude signIn, capture off', provider: 'claude', action: 'signIn', limit: 0 },
  { id: 'claude signIn, remote', provider: 'claude', action: 'signIn', remote: true },
  { id: 'claude open, restore off', provider: 'claude', action: 'open', restore: false },
  { id: 'claude open, no folder', provider: 'claude', action: 'open', folder: false },
  { id: 'claude open, mcp env', provider: 'claude', action: 'open', mcp: true },
  { id: 'claude open, win32 exe', provider: 'claude', action: 'open', platform: 'win32', ext: '.exe' },
  { id: 'claude open, win32 exe, no Git Bash', provider: 'claude', action: 'open', platform: 'win32', ext: '.exe', bash: false },
  { id: 'claude open, win32 cmd, no Git Bash', provider: 'claude', action: 'open', platform: 'win32', ext: '.cmd', bash: false },
  { id: 'claude open, win32 cmd', provider: 'claude', action: 'open', platform: 'win32', ext: '.cmd' },
  { id: 'claude open, win32 cmd, capture off', provider: 'claude', action: 'open', platform: 'win32', ext: '.cmd', limit: 0 },
  { id: 'claude bypass, win32 cmd', provider: 'claude', action: 'bypass', platform: 'win32', ext: '.cmd' },
  { id: 'claude signIn, win32 cmd', provider: 'claude', action: 'signIn', platform: 'win32', ext: '.cmd' },
  { id: 'claude open, darwin', provider: 'claude', action: 'open', platform: 'darwin' },
  { id: 'claude open, linux, cmd file', provider: 'claude', action: 'open', platform: 'linux', ext: '.cmd' },
  { id: 'claude extra', provider: 'claude', action: 'extra', extra: { args: ['--remote-control', 'x y'], name: 'Review' } },
  { id: 'claude extra, settings', provider: 'claude', action: 'extra', extra: { args: ['--print'], name: 'Review', settings: { permissions: { ask: ['Bash'] } } } },
  { id: 'claude extra, settings, capture off', provider: 'claude', action: 'extra', limit: 0, extra: { args: [], name: 'Review', settings: { a: 1 } } },
  { id: 'claude extra, settings, win32 cmd', provider: 'claude', action: 'extra', platform: 'win32', ext: '.cmd', extra: { args: ['--print'], name: 'Review', settings: { a: 1 } } },
  { id: 'claude restore', provider: 'claude', action: 'restore', record: { sessionId } },
  { id: 'claude restore, saved conversation', provider: 'claude', action: 'restore', record: { sessionId }, conversation: true },
  { id: 'claude restore, bypass', provider: 'claude', action: 'restore', record: { sessionId, bypass: true } },
  { id: 'claude restore, win32 cmd', provider: 'claude', action: 'restore', platform: 'win32', ext: '.cmd', record: { sessionId }, conversation: true },
  { id: 'codex open', provider: 'codex', action: 'open' },
  { id: 'codex bypass', provider: 'codex', action: 'bypass' },
  { id: 'codex signIn', provider: 'codex', action: 'signIn' },
  { id: 'codex signIn, remote', provider: 'codex', action: 'signIn', remote: true },
  { id: 'codex open, win32 cmd', provider: 'codex', action: 'open', platform: 'win32', ext: '.cmd' },
  { id: 'codex restore, no sessions', provider: 'codex', action: 'restore', record: {} },
  { id: 'codex restore, sessions', provider: 'codex', action: 'restore', record: {}, sessions: true },
  { id: 'codex extra', provider: 'codex', action: 'extra', extra: { args: ['exec', 'hi'], name: 'Run' } },
  { id: 'gemini open', provider: 'gemini', action: 'open' },
  { id: 'gemini bypass', provider: 'gemini', action: 'bypass' },
  { id: 'gemini signIn', provider: 'gemini', action: 'signIn' },
  { id: 'gemini restore', provider: 'gemini', action: 'restore', record: {} },
  { id: 'gemini open, win32 cmd', provider: 'gemini', action: 'open', platform: 'win32', ext: '.cmd' }
];

function fakeUri(path) {
  return { scheme: 'file', fsPath: path, path, toString: () => `file://${path.replace(/\\/g, '/').replace(/^([a-z]):/i, '/$1:')}` };
}

/** Runs one case through the extension code and returns what createTerminal received, with variable parts replaced. */
async function run(spec, dir, workdir, mcpEnv) {
  const platform = spec.platform ?? 'linux';
  const { TerminalProfiles } = require('../dist/terminal-profiles.js');
  const store = join(dir, `store-${Math.random().toString(16).slice(2)}`);
  mkdirSync(store, { recursive: true });
  const profiles = new TerminalProfiles(store);
  const profile = await profiles.add(spec.provider, 'Work');
  const profileId = `${spec.provider}:${profile.configDir.split(/[\\/]/).pop()}`;
  if (spec.conversation) {
    mkdirSync(join(profile.configDir, 'projects', 'p'), { recursive: true });
    writeFileSync(join(profile.configDir, 'projects', 'p', `${sessionId}.jsonl`), '{}\n');
  }
  if (spec.sessions) {
    mkdirSync(join(profile.configDir, 'sessions'), { recursive: true });
    writeFileSync(join(profile.configDir, 'sessions', 'a'), '');
  }
  if (spec.projectStatusLine) {
    mkdirSync(join(workdir, '.claude'), { recursive: true });
    writeFileSync(join(workdir, '.claude', 'settings.json'), '{"statusLine":{"type":"command","command":"x"}}');
  } else rmSync(join(workdir, '.claude'), { recursive: true, force: true });
  const cli = join(dir, 'bin', `${spec.provider}${spec.ext ?? (platform === 'win32' ? '.exe' : '')}`);
  mkdirSync(join(dir, 'bin'), { recursive: true });
  writeFileSync(cli, platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\nexit 0\n');
  chmodSync(cli, 0o755);

  const created = [];
  const handlers = new Map();
  const listeners = { open: [], close: [] };
  const terminals = [];
  const noop = () => ({ dispose() {} });
  const settings = {
    [`xdevAi.${spec.provider}Executable`]: cli,
    'xdevAi.quotaCapture.terminalsPerAccount': spec.limit ?? 2,
    'xdevAi.restoreTerminals': spec.restore ?? true
  };
  const folders = spec.folder === false ? undefined : [{ name: 'app', uri: fakeUri(workdir), index: 0 }];
  const state = new Map();
  if (spec.action === 'restore') {
    state.set('xdevAi.openTerminals', [{ id: terminalId, profileId, bypass: spec.record.bypass === true,
      ...(spec.folder === false ? {} : { cwd: fakeUri(workdir).toString() }), ...(spec.record.sessionId ? { sessionId: spec.record.sessionId } : {}) }]);
  }
  const vscode = {
    Uri: { parse: value => fakeUri(decodeURIComponent(String(value).replace(/^file:\/\//, '').replace(/^\/([a-z]:)/i, '$1'))), file: fakeUri, joinPath: (base, ...parts) => fakeUri(join(base.fsPath, ...parts)) },
    EventEmitter: class { constructor() { this.listeners = []; this.event = listener => { this.listeners.push(listener); return { dispose() {} }; }; } fire(value) { for (const l of this.listeners) l(value); } dispose() {} },
    ThemeIcon: class {}, ThemeColor: class {}, TreeItem: class { constructor(label) { this.label = label; } },
    TreeItemCollapsibleState: { None: 0, Expanded: 2 }, StatusBarAlignment: { Right: 2 },
    MarkdownString: class { appendText() {} appendMarkdown() {} },
    ProgressLocation: { Notification: 15 }, UIKind: { Desktop: 1, Web: 2 },
    TerminalExitReason: { Unknown: 0, Shutdown: 1, Process: 2, User: 3, Extension: 4 },
    TerminalProfile: class { constructor(options) { this.options = options; } },
    ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
    env: { remoteName: spec.remote ? 'ssh-remote' : undefined, uiKind: 1, openExternal: async () => true },
    commands: { registerCommand(id, handler) { handlers.set(id, handler); return { dispose() {} }; }, executeCommand: async () => undefined },
    window: {
      terminals, state: { focused: false }, activeTextEditor: undefined,
      createTreeView: () => ({ visible: false, onDidChangeVisibility: noop, dispose() {} }),
      createStatusBarItem: () => ({ show() {}, dispose() {} }),
      onDidChangeWindowState: noop,
      onDidOpenTerminal: listener => { listeners.open.push(listener); return { dispose() {} }; },
      onDidCloseTerminal: listener => { listeners.close.push(listener); return { dispose() {} }; },
      registerTerminalProfileProvider: noop,
      createTerminal(options) {
        const terminal = { name: options.name, creationOptions: options, exitStatus: undefined, show() {}, sendText() {}, dispose() {} };
        created.push(options);
        terminals.push(terminal);
        return terminal;
      },
      showInformationMessage: async () => undefined,
      showErrorMessage: async message => { created.push({ error: message }); return undefined; },
      showWarningMessage: async (...args) => args[args.length - 1],
      showInputBox: async () => undefined,
      showQuickPick: async items => items[0],
      withProgress: async (_options, task) => task()
    },
    workspace: {
      isTrusted: spec.trusted ?? true, workspaceFolders: folders, workspaceFile: undefined,
      getWorkspaceFolder: () => undefined,
      getConfiguration(section) {
        const prefix = section ? `${section}.` : '';
        return {
          get: (name, fallback) => (`${prefix}${name}` in settings ? settings[`${prefix}${name}`] : fallback),
          inspect: () => undefined, update: async () => undefined
        };
      },
      onDidChangeConfiguration: noop, onDidChangeWorkspaceFolders: noop, onDidGrantWorkspaceTrust: noop,
      fs: { stat: async () => ({}), readFile: async () => new Uint8Array(), writeFile: async () => undefined }
    }
  };
  const context = {
    subscriptions: [],
    workspaceState: { get: key => state.get(key), update: async (key, value) => { state.set(key, value); }, keys: () => [...state.keys()] },
    globalState: { get: (key, fallback) => (state.has(`g:${key}`) ? state.get(`g:${key}`) : fallback), update: async (key, value) => { state.set(`g:${key}`, value); }, keys: () => [] },
    globalStorageUri: fakeUri(join(dir, 'global')), storageUri: undefined,
    extension: { packageJSON: { version: '0.0.0' } },
    asAbsolutePath: relative => join(root, relative)
  };
  const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  const originalLoad = Module._load;
  Module._load = function (name, ...args) { return name === 'vscode' ? vscode : originalLoad.call(this, name, ...args); };
  Object.defineProperty(process, 'platform', { value: platform });
  const control = require('../dist/mcp-control.js');
  control.setMcpControl(spec.mcp ? { environment: async () => mcpEnv } : undefined);
  const savedRoot = process.env.SystemRoot;
  const savedBash = process.env.CLAUDE_CODE_GIT_BASH_PATH;
  // A Windows terminal picks its status line settings by whether Git Bash is found; name it, or a file that is not there.
  process.env.CLAUDE_CODE_GIT_BASH_PATH = spec.bash === false ? join(dir, 'no-bash') : cli;
  process.env.SystemRoot = 'C:\\Windows';
  for (const name of ['ai-terminal', 'usage-status', 'host-vscode']) {
    try { delete require.cache[require.resolve(`../dist/${name}.js`)]; } catch { /* not built */ }
  }
  try {
    const { registerAiTerminals } = require('../dist/ai-terminal.js');
    // The extension builds the Host once and passes it in; before the ports moved, the function took three arguments.
    const accounts = registerAiTerminals.length >= 4
      ? registerAiTerminals(context, profiles, undefined, require('../dist/host-vscode.js').createVscodeHost(context))
      : registerAiTerminals(context, profiles, undefined);
    // A restore starts on its own (`void reopenTerminals()`), so wait for the terminal itself, up to a generous bound; then a short
    // quiet moment shows that no second terminal follows.
    const settle = async () => {
      const limit = Date.now() + 60_000;
      while (created.length === 0 && Date.now() < limit) await new Promise(done => setTimeout(done, 10));
      await new Promise(done => setTimeout(done, 50));
    };
    const command = { open: 'xdevAi.openTerminal', bypass: 'xdevAi.openTerminalBypass', signIn: 'xdevAi.signInTerminal' }[spec.action];
    if (command) await handlers.get(command)(profileId);
    else if (spec.action === 'extra') {
      const terminal = await accounts.launch(profileId, { ...spec.extra, cwd: fakeUri(workdir) });
      assert.ok(terminal);
    }
    await settle();
    for (const subscription of context.subscriptions) subscription.dispose?.();
    assert.equal(created.length, 1, JSON.stringify(created));
    const options = created[0];
    assert.equal(options.error, undefined);
    const launchFolder = join(dir, 'global', 'launch-settings');
    const launchFiles = existsSync(launchFolder) ? readdirSync(launchFolder).map(name => ({
      name: name.replace(/^[0-9a-f]{16}/, '<HASH>'), content: JSON.parse(readFileSync(join(launchFolder, name), 'utf8'))
    })) : [];
    rmSync(join(dir, 'global'), { recursive: true, force: true });
    const cwd = options.cwd === undefined ? undefined : { isUri: typeof options.cwd === 'object', uri: String(options.cwd) };
    const launch = normalize({
      name: options.name, shellPath: options.shellPath, shellArgs: options.shellArgs,
      cwd: options.cwd && typeof options.cwd === 'object' ? options.cwd.fsPath : options.cwd,
      env: options.env, isTransient: options.isTransient, launchSettings: launchFiles
    }, { dir, workdir, profile: profile.configDir });
    return { launch, cwd };
  } finally {
    Module._load = originalLoad;
    Object.defineProperty(process, 'platform', platformDescriptor);
    if (savedRoot === undefined) delete process.env.SystemRoot; else process.env.SystemRoot = savedRoot;
    if (savedBash === undefined) delete process.env.CLAUDE_CODE_GIT_BASH_PATH; else process.env.CLAUDE_CODE_GIT_BASH_PATH = savedBash;
    control.setMcpControl(undefined);
  }
}

/** Replaces the machine-bound and random parts (folders, ids, slots) and the path separators. */
function normalize(value, folders) {
  const places = [[folders.profile, '<ACCOUNT>'], [folders.workdir, '<WORK>'], [folders.dir, '<TMP>'], [root, '<ROOT>'], [process.execPath, '<NODE>']];
  const text = JSON.stringify(value, (_key, item) => {
    if (typeof item !== 'string') return item;
    let result = item;
    for (const [place, label] of places) result = result.split(place).join(label).split(place.replace(/\\/g, '/')).join(label);
    return result.replace(uuid, found => found === sessionId ? '<SESSION>' : found === terminalId ? '<TERMINAL>' : '<UUID>')
      .replace(/(<(?:ACCOUNT|WORK|TMP|ROOT)>)([\\/][^"]*)/g, (_all, label, rest) => label + rest.replace(/\\/g, '/'))
      .replace(/\/launch-settings\/[0-9a-f]{16}-/g, '/launch-settings/<HASH>-')
      .replace(/(C:\\Windows)(\\[^"]*)?/g, (_all, base, rest) => `C:/Windows${(rest ?? '').replace(/\\/g, '/')}`);
  });
  return JSON.parse(text);
}

test('the shellPath, shellArgs, cwd, and env of an AI terminal are what they were before terminal-launch.ts', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'xdev-launch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const workdir = join(dir, 'work');
  mkdirSync(workdir);
  const mcpEnv = { XDEV_AI_MCP_URL: 'http://127.0.0.1:1/mcp', XDEV_AI_MCP_TOKEN: 'token' };
  const actual = {};
  const cwds = {};
  for (const spec of cases) ({ launch: actual[spec.id], cwd: cwds[spec.id] } = await run(spec, dir, workdir, mcpEnv));
  if (process.env.UPDATE_GOLDEN) {
    mkdirSync(join(__dirname, 'fixtures'), { recursive: true });
    writeFileSync(goldenFile, `${JSON.stringify(actual, null, 2)}\n`);
    return;
  }
  const golden = JSON.parse(readFileSync(goldenFile, 'utf8'));
  assert.deepEqual(Object.keys(actual), Object.keys(golden));
  for (const id of Object.keys(golden)) assert.deepEqual(actual[id], golden[id], id);
  // createTerminal got the folder's Uri before the ports (folder.uri, or the extra launch's cwd), not a path string: the same Uri string now.
  for (const spec of cases) {
    const expected = spec.folder === false ? undefined : { isUri: true, uri: fakeUri(workdir).toString() };
    assert.deepEqual(cwds[spec.id], expected, `${spec.id}: cwd`);
  }
});

test('terminalLaunch is pure: it loads without vscode and builds the options from its input alone', () => {
  const originalLoad = Module._load;
  Module._load = function (name, ...args) {
    if (name === 'vscode') throw new Error('vscode must not load');
    return originalLoad.call(this, name, ...args);
  };
  try {
    const { terminalLaunch, launchSettingsPath, launchSettingsContent } = require('../dist/terminal-launch.js');
    const claude = { provider: 'claude', name: 'Work', configDir: '/acc/claude/1' };
    const base = { profile: claude, action: 'open', platform: 'linux', cli: '/bin/claude', remote: false };
    const capture = { slot: 'slot-1', hook: '/ext/media/claude-quota.cjs', node: '/usr/share/code/code', settingsFile: '/ext/media/claude-quota-settings.json' };

    const plain = terminalLaunch(base);
    assert.deepEqual([plain.name, plain.shellPath, plain.shellArgs, plain.cwd], ['Claude Code · Work', '/bin/claude', [], undefined]);
    assert.equal(plain.env.CLAUDE_CONFIG_DIR, '/acc/claude/1');
    assert.equal(plain.env.ANTHROPIC_API_KEY, null);

    const open = terminalLaunch({ ...base, capture, mcpEnv: { XDEV_AI_MCP_TOKEN: 't' }, session: { args: ['--session-id', 's'], terminalId: 'tid' }, cwd: '/work' });
    assert.deepEqual(open.shellArgs, ['--settings', capture.settingsFile, '--session-id', 's']);
    assert.equal(open.cwd, '/work');
    assert.deepEqual([open.env.XDEV_AI_QUOTA_SLOT, open.env.XDEV_AI_QUOTA_HOOK, open.env.XDEV_AI_QUOTA_NODE, open.env.XDEV_AI_MCP_TOKEN, open.env.XDEV_AI_TERMINAL_ID],
      ['slot-1', capture.hook, capture.node, 't', 'tid']);
    assert.equal(open.env.XDEV_AI_CLAUDE_QUOTA_SETTINGS, undefined);

    const signIn = terminalLaunch({ ...base, action: 'signIn', capture });
    assert.equal(signIn.shellPath, '/bin/sh');
    assert.equal(signIn.shellArgs[0], '-c');
    assert.equal(signIn.name, 'Claude Code · Sign in · Work');
    assert.deepEqual([signIn.env.XDEV_AI_CLI_PATH, signIn.env.XDEV_AI_CLAUDE_QUOTA_SETTINGS], ['/bin/claude', capture.settingsFile]);
    assert.equal(terminalLaunch({ ...base, action: 'signIn', capture, platform: 'win32' }).env.XDEV_AI_CLAUDE_QUOTA_SETTINGS, undefined);

    const cmd = terminalLaunch({ ...base, action: 'bypass', platform: 'win32', cli: 'C:\\npm\\claude.CMD', systemRoot: 'D:\\Win' });
    assert.match(cmd.shellPath.replace(/\\/g, '/'), /^D:\/Win.*powershell\.exe$/);
    assert.deepEqual(cmd.shellArgs.slice(0, 3), ['-NoLogo', '-NoProfile', '-Command']);
    assert.equal(cmd.shellArgs[3], "& $env:XDEV_AI_CLI_PATH '--dangerously-skip-permissions'; exit $LASTEXITCODE");
    assert.equal(cmd.env.XDEV_AI_CLI_PATH, 'C:\\npm\\claude.CMD');
    assert.equal(terminalLaunch({ ...base, platform: 'win32', cli: 'C:\\npm\\claude.exe' }).shellPath, 'C:\\npm\\claude.exe');

    const codex = terminalLaunch({ ...base, profile: { provider: 'codex', name: 'C', configDir: '/acc/codex/1' }, action: 'signIn', remote: true });
    assert.deepEqual(codex.shellArgs, ['-c', 'cli_auth_credentials_store=file', 'login', '--device-auth']);
    assert.equal(codex.env.CODEX_HOME, '/acc/codex/1');

    const extra = terminalLaunch({ ...base, capture, extra: { args: ['--print'], name: 'Review', settings: { a: 1 } }, launchSettings: '/data/launch-settings/h-capture.json' });
    assert.deepEqual([extra.name, extra.shellArgs], ['Review', ['--settings', '/data/launch-settings/h-capture.json', '--print']]);
    assert.equal(launchSettingsPath('/data', '/acc', true).replace(/\\/g, '/').replace(/[0-9a-f]{16}/, '<H>'), '/data/launch-settings/<H>-capture.json');
    assert.deepEqual(JSON.parse(launchSettingsContent({ statusLine: 1, a: 0 }, { a: 1 })), { statusLine: 1, a: 1 });
  } finally {
    Module._load = originalLoad;
  }
});
