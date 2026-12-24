/**
 * The daemon's adapter of the ports in host.ts for one project (docs/specs/2026-12-18-standalone-phase-2-plan.md, part 6.1), the
 * counterpart of host-vscode.ts. While the project is not trusted its own settings do not count: VS Code does not start the extension
 * in such a window, and here they could name a command that a worker runs.
 */
import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { delimiter, extname, isAbsolute, join } from 'node:path';
import type { Host, HostCommands, HostDisposable, HostEvent, HostFolder, HostSettings, HostTerminals, HostUi, SettingsChange } from '../host';
import { emitter } from '../host-event';
import type { Memento } from '../host-types';
import { launch } from '../squad-worker';
import { daemonWorkspaceIdentity } from '../workspace-key';
import type { FileSecrets } from './secrets';
import { editorCommandKey, type DaemonSettings } from './settings';
import type { ShellUi, UiProject } from './shell-ui';

/** The project a host is for. Its folders and its trust can change while the host lives; `onDidChange` says so. */
export interface HostProject extends UiProject {
  kind: 'folder' | 'workspace';
  folders(): readonly string[];
  trusted(): boolean;
  readonly onDidChange: HostEvent<void>;
}

export interface DaemonHostParts {
  project: HostProject;
  settings: DaemonSettings;
  workspaceState: Memento;
  globalState: Memento;
  secrets: FileSecrets;
  /** The terminals of the pty host; without them (a daemon without a pty host) opening one is refused. */
  terminals?: HostTerminals;
  ui: HostUi;
  commands: HostCommands;
  dataFolder: string;
  projectStorageFolder: string;
  mediaFolder: string;
}

const none = { dispose() { /* nothing to stop */ } };

const noTerminals: HostTerminals = {
  open() { throw new Error('This daemon runs without terminals.'); },
  list: () => [], find: () => undefined, envOf: () => undefined, closeWhere: () => 0, show: () => undefined, sendText: () => undefined,
  onDidOpen: () => none, onDidClose: () => none
};

function hostSettings({ project, settings }: DaemonHostParts): HostSettings & HostDisposable {
  /** What the settings are read for: the project once it is trusted, else nothing but the person's own level. */
  const scope = () => (project.trusted() ? project.path : undefined);
  /** The path of a folder of the project from its uri, the form HostFolder.uri has. */
  const folderPath = (uri: string) => project.folders().find(path => daemonWorkspaceIdentity(path) === uri);
  /** The project or folder whose file holds the folder level: of a one-folder project it is the workspace level too, as in VS Code. */
  const folderScope = (uri: string) => (project.trusted() ? folderPath(uri) : undefined);
  const changes = emitter<SettingsChange>();
  const listening = settings.onDidChange(({ key, project: changed }) => {
    if (changed !== undefined && changed !== project.path && !project.folders().includes(changed)) return;
    changes.fire({ affects: asked => key === asked || key.startsWith(`${asked}.`) });
  });
  return {
    get<T>(key: string, defaultValue?: T) {
      return (settings.get<T>(key, scope()) ?? defaultValue) as T;
    },
    together: read => settings.together(read),
    inspect<T>(key: string, folder?: string) {
      const { default: defaultValue, user, workspace } = settings.inspect(key, scope());
      // With several folders VS Code reads a folder's own file only for the settings that each folder may set.
      const own = folder === undefined || (project.kind === 'workspace' && !settings.perFolder(key)) ? undefined : folderScope(folder);
      return {
        defaultValue: defaultValue as T | undefined, userValue: user as T | undefined, workspaceValue: workspace as T | undefined,
        workspaceFolderValue: (own === undefined ? undefined : settings.inspect(key, own).workspace) as T | undefined
      };
    },
    async update(key, value, level, folder) {
      if (level === 'user') return settings.set(key, value, 'user');
      if (!project.trusted()) throw new Error('Trust this project before its settings are changed.');
      if (level === 'workspace') return settings.set(key, value, 'workspace', project.path);
      const path = folder === undefined ? undefined : folderPath(folder);
      if (path === undefined) throw new Error('The folder level needs a folder of this project.');
      return settings.set(key, value, 'workspace', path);
    },
    onDidChange: changes.event,
    dispose: () => listening.dispose()
  };
}

/** `dispose` ends what the host listens to, when its project is removed. */
export function createDaemonHost(parts: DaemonHostParts): Host & HostDisposable {
  const { project, secrets } = parts;
  const folders = (): HostFolder[] => project.folders().map(path => ({ name: path.split(/[\\/]/).filter(Boolean).at(-1) ?? path, path, uri: daemonWorkspaceIdentity(path), local: true }));
  const settings = hostSettings(parts);
  return {
    dispose: () => settings.dispose(),
    settings,
    workspace: {
      folders,
      name: () => project.name,
      workspaceFile: () => (project.kind === 'workspace' ? daemonWorkspaceIdentity(project.path) : undefined),
      identity: () => daemonWorkspaceIdentity(project.path),
      trusted: () => project.trusted(),
      onDidChange: project.onDidChange
    },
    store: { workspaceState: parts.workspaceState, globalState: parts.globalState },
    paths: { dataFolder: () => parts.dataFolder, projectStorageFolder: () => parts.projectStorageFolder, mediaFile: (...names) => join(parts.mediaFolder, ...names) },
    terminals: parts.terminals ?? noTerminals,
    ui: parts.ui,
    secrets: { get: key => secrets.get(key), store: (key, value) => secrets.store(key, value), delete: key => secrets.delete(key), onDidChange: secrets.onDidChange },
    commands: parts.commands
  };
}

/** The program of `xdevAi.web.editorCommand`: an absolute path, or a name found on the PATH. */
export async function findEditor(command: string, path = process.env.PATH ?? '', platform: NodeJS.Platform = process.platform): Promise<string | undefined> {
  const windows = platform === 'win32';
  if (!isAbsolute(command) && /[\\/]/.test(command)) return undefined;
  const names = windows && !extname(command) ? [`${command}.exe`, `${command}.cmd`, `${command}.bat`] : [command];
  const candidates = isAbsolute(command) ? names : path.split(delimiter).map(folder => folder.replace(/^"(.*)"$/, '$1')).filter(folder => isAbsolute(folder)).flatMap(folder => names.map(name => join(folder, name)));
  for (const candidate of candidates) {
    try {
      if (!(await stat(candidate)).isFile()) continue;
      await access(candidate, constants.X_OK);
      return candidate;
    } catch { /* the next one */ }
  }
  return undefined;
}

/** Moves the person to another page, or says why this host has no such part yet. */
export function daemonCommands({ project, settings, ui, openTerminal, observe, knowledge, start = spawn }: {
  project: UiProject;
  settings: DaemonSettings;
  ui: ShellUi;
  /** Opens a terminal of an account in the project; gives back its id. */
  openTerminal(profileId: string): Promise<string>;
  /** The operations web and the knowledge repository of the project. A failure is shown to the person, as VS Code does for its commands. */
  observe(action: Parameters<HostCommands['observe']>[0]): Promise<void>;
  knowledge(action: Parameters<HostCommands['knowledge']>[0]): Promise<void>;
  start?: typeof spawn;
}): HostCommands {
  const shown = (task: Promise<void>) => task.catch((error: unknown) => { void ui.forProject(project).notify('error', error instanceof Error ? error.message : 'This could not be done.'); });
  return {
    openSettings: async target => ui.navigate('settings', { project: project.path, ...('query' in target ? { query: target.query } : {}) }),
    showAuditLog: async () => { throw new Error('The page has no audit log yet. It is the file audit/audit.jsonl in the data folder of xDev AI.'); },
    async openFolder(path) {
      const command = String(settings.get<string>(editorCommandKey) ?? '').trim();
      if (!command) throw new Error(`Set ${editorCommandKey} to the program that opens a folder on this computer, such as code. The folder is ${path}.`);
      const program = await findEditor(command);
      if (!program) throw new Error(`${command} was not found. Set ${editorCommandKey} to a program on the PATH, or to its absolute path.`);
      const { command: run, args } = launch(program, [path], process.platform, process.env.ComSpec, { name: 'The editor', setting: editorCommandKey });
      const child = start(run, args, { detached: true, stdio: 'ignore', windowsHide: true });
      await new Promise<void>((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
      child.unref();
    },
    addAccount: async () => ui.navigate('accounts', { add: true }),
    async openTerminal(profileId) {
      if (!profileId) ui.navigate('accounts');
      else ui.navigate('terminals', { terminal: await openTerminal(profileId) });
    },
    checkUsage: async profileId => ui.navigate('accounts', { account: profileId }),
    knowledge: action => shown(knowledge(action)),
    observe: action => shown(observe(action))
  };
}
