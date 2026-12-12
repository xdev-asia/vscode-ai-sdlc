/** The VS Code adapter of the ports in host.ts. It stays: the daemon has its own adapter. */
import * as vscode from 'vscode';
import type {
  Host, HostPaths, HostSettings, HostStore, HostTerminals, HostUi, HostWorkspace,
  SettingLevel, TerminalEnv, TerminalExitReason, TerminalHandle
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
  const configuration = (key: string, folder?: string) => {
    const [section, name] = split(key);
    return { name, config: vscode.workspace.getConfiguration(section || undefined, folder ? vscode.Uri.parse(folder) : undefined) };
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
    folders: () => (vscode.workspace.workspaceFolders ?? []).map(folder => ({ name: folder.name, path: folder.uri.fsPath, uri: folder.uri.toString() })),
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

function ui(): HostUi {
  return {
    notify(level, text, { buttons = [], modal = false, detail } = {}) {
      const show = level === 'error' ? vscode.window.showErrorMessage
        : level === 'warning' ? vscode.window.showWarningMessage : vscode.window.showInformationMessage;
      return modal ? show(text, { modal: true, ...(detail === undefined ? {} : { detail }) }, ...buttons) : show(text, ...buttons);
    },
    pick: (items, options) => vscode.window.showQuickPick(items, options)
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
  return { settings: settings(), workspace: workspace(), store: store(context), paths: paths(context), terminals: terminals(), ui: ui() };
}
