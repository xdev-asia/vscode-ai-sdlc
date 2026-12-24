/** The VS Code adapter of the ports in host.ts. It stays: the daemon has its own adapter. */
import * as vscode from 'vscode';
import type {
  DiffSide, Host, HostCommands, HostPaths, HostSecrets, HostSettings, HostStore, HostTerminals, HostUi, HostWorkspace,
  PickItem, PickOptions, SettingLevel, TerminalEnv, TerminalExitReason, TerminalHandle
} from './host';

function split(key: string): [string, string] {
  const at = key.lastIndexOf('.');
  return at < 0 ? ['', key] : [key.slice(0, at), key.slice(at + 1)];
}

function target(level: SettingLevel): vscode.ConfigurationTarget {
  return level === 'user' ? vscode.ConfigurationTarget.Global
    : level === 'workspace' ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.WorkspaceFolder;
}

function settings(): HostSettings {
  // The uri VS Code itself has for a folder of the workspace; another one is read from its text.
  const scopeOf = (folder: string) => vscode.workspace.workspaceFolders?.find(({ uri }) => uri.toString() === folder)?.uri ?? vscode.Uri.parse(folder);
  const configuration = (key: string, folder?: string) => {
    const [section, name] = split(key);
    return { name, config: vscode.workspace.getConfiguration(section || undefined, folder ? scopeOf(folder) : undefined) };
  };
  return {
    get<T>(key: string, defaultValue?: T) {
      const { name, config } = configuration(key);
      return defaultValue === undefined ? config.get<T>(name) : config.get<T>(name, defaultValue);
    },
    inspect<T>(key: string, folder?: string) {
      const { name, config } = configuration(key, folder);
      const found = config.inspect<T>(name);
      return found && {
        defaultValue: found.defaultValue,
        userValue: found.globalValue,
        workspaceValue: found.workspaceValue,
        workspaceFolderValue: found.workspaceFolderValue
      };
    },
    update(key, value, level, folder) {
      if (level === 'folder' && !folder) return Promise.reject(new Error('The folder level needs a folder.'));
      const { name, config } = configuration(key, level === 'folder' ? folder : undefined);
      return config.update(name, value, target(level));
    },
    onDidChange: listener => vscode.workspace.onDidChangeConfiguration(event => listener({ affects: key => event.affectsConfiguration(key) }))
  };
}

function workspace(): HostWorkspace {
  return {
    folders: () => (vscode.workspace.workspaceFolders ?? []).map(folder => ({
      name: folder.name, path: folder.uri.fsPath, uri: folder.uri.toString(), local: folder.uri.scheme === 'file'
    })),
    name: () => vscode.workspace.name,
    workspaceFile: () => vscode.workspace.workspaceFile?.toString(),
    identity: () => vscode.workspace.workspaceFile?.scheme === 'file' ? vscode.workspace.workspaceFile.toString()
      : vscode.workspace.workspaceFolders?.[0]?.uri.toString(),
    trusted: () => vscode.workspace.isTrusted,
    onDidChange: listener => {
      const subscriptions = [
        vscode.workspace.onDidChangeWorkspaceFolders(() => listener()),
        vscode.workspace.onDidGrantWorkspaceTrust(() => listener())
      ];
      return { dispose: () => subscriptions.forEach(subscription => subscription.dispose()) };
    }
  };
}

function exitReason(reason: vscode.TerminalExitReason | undefined): TerminalExitReason {
  switch (reason) {
    case vscode.TerminalExitReason.User: return 'user';
    case vscode.TerminalExitReason.Process: return 'process';
    case vscode.TerminalExitReason.Extension: return 'host';
    default: return 'shutdown';
  }
}

function terminals(): HostTerminals {
  const ids = new WeakMap<vscode.Terminal, string>();
  // The terminal of each handle given out, so show, sendText, and find do not depend on `window.terminals` listing it right after
  // `createTerminal`. An entry goes when its terminal is closed (the close event, or a pass over a list that no longer has it).
  const byId = new Map<string, vscode.Terminal>();
  let counter = 0;
  const handleOf = (terminal: vscode.Terminal): TerminalHandle => {
    let id = ids.get(terminal);
    if (!id) { id = `terminal-${++counter}`; ids.set(terminal, id); }
    byId.set(id, terminal);
    return { id, name: terminal.name, env: envOf(terminal) };
  };
  const envOf = (terminal: vscode.Terminal): TerminalEnv | undefined => {
    const options = terminal.creationOptions;
    return 'env' in options ? options.env : undefined;
  };
  // Every terminal VS Code lists, an exited one that is still open included: the quota slots and the restore check counted them so.
  const live = () => vscode.window.terminals;
  const lookup = (id: string) => byId.get(id);
  const forget = () => {
    const listed = new Set(live());
    for (const [id, terminal] of byId) if (terminal.exitStatus !== undefined && !listed.has(terminal)) byId.delete(id);
  };
  return {
    open: options => handleOf(vscode.window.createTerminal({
      name: options.name, shellPath: options.shellPath, shellArgs: options.shellArgs,
      cwd: options.cwdUri ? vscode.Uri.parse(options.cwdUri, true) : options.cwd, env: options.env,
      ...(options.transient ? { isTransient: true } : {})
    })),
    list: () => { forget(); return live().map(handleOf); },
    find: id => { const terminal = lookup(id); return terminal && handleOf(terminal); },
    envOf: id => { const terminal = lookup(id); return terminal && envOf(terminal); },
    closeWhere(match) {
      let closed = 0;
      for (const terminal of live()) {
        const env = envOf(terminal);
        if (env && match(env)) { terminal.dispose(); closed++; }
      }
      return closed;
    },
    show: (id, preserveFocus) => lookup(id)?.show(preserveFocus),
    sendText: (id, text) => lookup(id)?.sendText(text),
    onDidOpen: listener => vscode.window.onDidOpenTerminal(terminal => listener(handleOf(terminal))),
    onDidClose: listener => vscode.window.onDidCloseTerminal(terminal => {
      const status = terminal.exitStatus;
      const handle = handleOf(terminal);
      byId.delete(handle.id);
      listener({ handle, exit: { code: status?.code, reason: exitReason(status?.reason) } });
    })
  };
}

/** The options of `showTextDocument`; undefined when there is nothing to say, so that VS Code's own defaults stand. */
function showOptions({ line, preview, beside }: { line?: number; preview?: boolean; beside?: boolean } = {}): vscode.TextDocumentShowOptions | undefined {
  const at = line === undefined ? undefined : Math.max(0, line - 1);
  const options = {
    ...(preview === undefined ? {} : { preview }),
    ...(beside ? { viewColumn: vscode.ViewColumn.Beside } : {}),
    ...(at === undefined ? {} : { selection: new vscode.Range(at, 0, at, 0) })
  };
  return Object.keys(options).length ? options : undefined;
}

/** The items as VS Code draws them: the icon is a part of the label. The others are shown as they are. */
function shownItems<T extends PickItem>(items: readonly T[]): T[] {
  return items.map(item => (item.icon ? { ...item, label: `$(${item.icon}) ${item.label}` } : item));
}

function pickOptions(options: PickOptions | undefined): vscode.QuickPickOptions | undefined {
  if (!options?.keepOpen) return options;
  const { keepOpen: _, ...rest } = options;
  return { ...rest, ignoreFocusOut: true };
}

async function sideUri(side: DiffSide): Promise<vscode.Uri> {
  return 'path' in side ? vscode.Uri.file(side.path) : (await vscode.workspace.openTextDocument({ content: side.content })).uri;
}

function ui(): HostUi {
  return {
    notify(level, text, { buttons = [], modal = false, detail } = {}) {
      const show = level === 'error' ? vscode.window.showErrorMessage
        : level === 'warning' ? vscode.window.showWarningMessage : vscode.window.showInformationMessage;
      return modal ? show(text, { modal: true, ...(detail === undefined ? {} : { detail }) }, ...buttons) : show(text, ...buttons);
    },
    async pick(items, options) {
      const shown = shownItems(items);
      const chosen = await vscode.window.showQuickPick(shown, pickOptions(options));
      return chosen && items[shown.indexOf(chosen)];
    },
    async pickMany(items, options) {
      const shown = shownItems(items);
      return (await vscode.window.showQuickPick(shown, { ...pickOptions(options), canPickMany: true }))?.map(item => items[shown.indexOf(item)]);
    },
    input({ keepOpen, validate, ...rest }) {
      return vscode.window.showInputBox({ ...rest, ...(keepOpen ? { ignoreFocusOut: true } : {}), ...(validate ? { validateInput: validate } : {}) });
    },
    progress: (options, task) => vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, ...options }, (progress, token) => {
      const controller = new AbortController();
      token?.onCancellationRequested(() => controller.abort());
      return task(controller.signal, message => progress.report({ message }));
    }),
    openExternal: url => vscode.env.openExternal(vscode.Uri.parse(url)),
    async openFile(path, options) {
      const show = showOptions(options);
      await (show ? vscode.window.showTextDocument(vscode.Uri.file(path), show) : vscode.window.showTextDocument(vscode.Uri.file(path)));
    },
    async showText(content, { language, preview, beside } = {}) {
      const document = await vscode.workspace.openTextDocument({ ...(language ? { language } : {}), content });
      await vscode.window.showTextDocument(document, showOptions({ preview, beside }));
    },
    async showDiff(left, right, title) {
      const from = await sideUri(left);
      await vscode.commands.executeCommand('vscode.diff', from, await sideUri(right), title, { preview: true });
    },
    copy: text => vscode.env.clipboard.writeText(text),
    async pickFile({ folders = false, ...rest }) {
      const picked = await vscode.window.showOpenDialog({ ...rest, canSelectFiles: !folders, canSelectFolders: folders, canSelectMany: false });
      // The callers read the path with node:fs, which reaches no other file system of VS Code.
      if (picked?.[0] && picked[0].scheme !== 'file') throw new Error(`Choose a ${folders ? 'folder' : 'file'} on the computer xDev AI runs on.`);
      return picked?.[0]?.fsPath;
    }
  };
}

/** Reads `context.secrets` only when a secret is asked for: the tests of files that keep none run without it. */
function secrets(context: vscode.ExtensionContext): HostSecrets {
  return {
    get: key => context.secrets.get(key),
    store: (key, value) => context.secrets.store(key, value),
    delete: key => context.secrets.delete(key),
    onDidChange: listener => context.secrets.onDidChange(({ key }) => listener({ key }))
  };
}

function commands(): HostCommands {
  const run = async (id: string, ...args: unknown[]) => { await vscode.commands.executeCommand(id, ...args); };
  return {
    openSettings: target => 'file' in target ? run('workbench.action.openWorkspaceSettingsFile') : run('workbench.action.openSettings', target.query),
    showAuditLog: () => run('xdevAi.showAuditLog'),
    openFolder: path => run('vscode.openFolder', vscode.Uri.file(path), { forceNewWindow: true }),
    addAccount: () => run('xdevAi.addAiAccount'),
    openTerminal: profileId => profileId === undefined ? run('xdevAi.openTerminal') : run('xdevAi.openTerminal', profileId),
    checkUsage: profileId => run('xdevAi.checkUsage', profileId),
    knowledge: action => run(`xdevAi.knowledge.${action}`),
    observe: action => run(`xdevAi.observe.${action}`),
    nativeCustomizations: page => vscode.env.openExternal(vscode.Uri.parse(`${vscode.env.uriScheme}://chat-customizations/open?page=${page}`))
  };
}

function store(context: vscode.ExtensionContext): HostStore {
  return { workspaceState: context.workspaceState, globalState: context.globalState };
}

function paths(context: vscode.ExtensionContext): HostPaths {
  return {
    dataFolder: () => context.globalStorageUri.fsPath,
    projectStorageFolder: () => context.storageUri?.fsPath,
    mediaFile: (...parts) => context.asAbsolutePath(['media', ...parts].join('/'))
  };
}

/** The Host over the VS Code API for one extension context. */
export function createVscodeHost(context: vscode.ExtensionContext): Host {
  return {
    settings: settings(), workspace: workspace(), store: store(context), paths: paths(context), terminals: terminals(), ui: ui(),
    secrets: secrets(context), commands: commands()
  };
}
