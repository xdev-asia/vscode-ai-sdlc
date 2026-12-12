/**
 * The ports the core takes instead of the `vscode` module (docs/specs/2026-12-12-standalone-web-design.md, part 3.2).
 * This file never loads `vscode`; src/host-vscode.ts is the VS Code adapter, and the daemon brings its own.
 */
import type { Memento } from './host-types';

/** A subscription, shaped like `vscode.Disposable`. */
export interface HostDisposable {
  dispose(): void;
}

/** A minimal event, shaped like `vscode.Event<T>`: call it with a listener to subscribe. */
export type HostEvent<T> = (listener: (event: T) => void) => HostDisposable;

/** The level a setting is written at. `folder` needs the folder's uri. */
export type SettingLevel = 'user' | 'workspace' | 'folder';

/** What `inspect` returns: the value at each level, `undefined` where the level does not set it. */
export interface InspectedValue<T = unknown> {
  defaultValue?: T;
  userValue?: T;
  workspaceValue?: T;
  workspaceFolderValue?: T;
}

export interface SettingsChange {
  /** True when `key` (a full key such as `xdevAi.restoreTerminals`, or a section) changed. */
  affects(key: string): boolean;
}

export interface HostSettings {
  get<T>(key: string): T | undefined;
  get<T>(key: string, defaultValue: T): T;
  /** `folder` is a folder's uri string (HostFolder.uri); without it the workspace level is read. */
  inspect<T = unknown>(key: string, folder?: string): InspectedValue<T> | undefined;
  /** `folder` is required for the `folder` level. */
  update(key: string, value: unknown, level: SettingLevel, folder?: string): PromiseLike<void>;
  readonly onDidChange: HostEvent<SettingsChange>;
}

export interface HostFolder {
  name: string;
  /** The folder's path on this computer. */
  path: string;
  /** The folder's uri as a string, the form `workspaceIdentity` hashes. */
  uri: string;
}

export interface HostWorkspace {
  folders(): readonly HostFolder[];
  /** The `.code-workspace` file's uri string, when the workspace has one. */
  workspaceFile(): string | undefined;
  /** The key the workspace is known by: the workspace file's uri when it is a file, else the first folder's. */
  identity(): string | undefined;
  trusted(): boolean;
  /** Folders added or removed, or trust granted. */
  readonly onDidChange: HostEvent<void>;
}

export interface HostStore {
  readonly workspaceState: Memento;
  readonly globalState: Memento;
}

export interface HostPaths {
  /** The extension's global storage folder (the daemon's data folder). */
  dataFolder(): string;
  /** The per-workspace storage folder; `undefined` with no workspace open. */
  projectStorageFolder(): string | undefined;
  /** The absolute path of a file under the extension's `media/` folder. */
  mediaFile(...parts: string[]): string;
}

export interface TerminalOptions {
  name: string;
  shellPath?: string;
  shellArgs?: string[];
  cwd?: string;
  /** The folder as a uri string. A host that has uris passes it on as a uri (VS Code: `Uri.parse(uri, true)`) and ignores `cwd`; the daemon uses `cwd`. */
  cwdUri?: string;
  /** A `null` value removes the variable from the terminal's environment. */
  env?: Record<string, string | null>;
  /** The host does not bring the terminal back after a restart (`isTransient` in VS Code); the core reopens it itself. */
  transient?: boolean;
}

export interface TerminalHandle {
  /** Stable for the life of the terminal; not the value of XDEV_AI_TERMINAL_ID. */
  readonly id: string;
  readonly name: string;
  /** The environment the terminal was created with; also on the handle of a closed terminal, which `envOf` can no longer find. */
  readonly env?: TerminalEnv;
}

/** `user`: closed by the user; `process`: its program ended; `host`: the core closed it; `shutdown`: the host stopped. */
export type TerminalExitReason = 'user' | 'process' | 'host' | 'shutdown';

export interface TerminalExit {
  code?: number;
  reason: TerminalExitReason;
}

export interface TerminalClosed {
  handle: TerminalHandle;
  exit: TerminalExit;
}

export type TerminalEnv = Readonly<Record<string, string | null | undefined>>;

export interface HostTerminals {
  open(options: TerminalOptions): TerminalHandle;
  list(): readonly TerminalHandle[];
  find(id: string): TerminalHandle | undefined;
  /** The environment the terminal was created with; `undefined` for a terminal created without one. */
  envOf(id: string): TerminalEnv | undefined;
  /** Closes every terminal whose creation environment the predicate accepts; returns how many. */
  closeWhere(match: (env: TerminalEnv) => boolean): number;
  /** `preserveFocus` leaves the keyboard focus where it is. */
  show(id: string, preserveFocus?: boolean): void;
  sendText(id: string, text: string): void;
  readonly onDidOpen: HostEvent<TerminalHandle>;
  readonly onDidClose: HostEvent<TerminalClosed>;
}

export type NotifyLevel = 'info' | 'warning' | 'error';

export interface NotifyOptions {
  buttons?: readonly string[];
  /** Waits for an answer in a dialog that blocks until it is answered. */
  modal?: boolean;
  /** More text under the message. Shown with `modal`; a host may drop it for another message. */
  detail?: string;
}

export interface PickItem {
  label: string;
  description?: string;
  detail?: string;
}

export interface PickOptions {
  title?: string;
  placeHolder?: string;
  matchOnDescription?: boolean;
  matchOnDetail?: boolean;
}

/** The notify and pick part of `HostUi`; input, progress, openExternal, openFile, showDiff, and copy come later. */
export interface HostUi {
  /** Resolves to the button pressed, or `undefined` when dismissed. */
  notify(level: NotifyLevel, text: string, options?: NotifyOptions): PromiseLike<string | undefined>;
  pick<T extends PickItem>(items: readonly T[], options?: PickOptions): PromiseLike<T | undefined>;
}

export interface Host {
  readonly settings: HostSettings;
  readonly workspace: HostWorkspace;
  readonly store: HostStore;
  readonly paths: HostPaths;
  readonly terminals: HostTerminals;
  readonly ui: HostUi;
}
