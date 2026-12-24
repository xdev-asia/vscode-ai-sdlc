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
  /**
   * Runs `read`, which does not wait for anything, with every setting of one moment. A host that opens the settings file at each call
   * has it: a value read before a pull and its levels read after it would make the project's value look like the person's own.
   */
  together?<T>(read: () => T): T;
  /** `folder` is required for the `folder` level. */
  update(key: string, value: unknown, level: SettingLevel, folder?: string): PromiseLike<void>;
  readonly onDidChange: HostEvent<SettingsChange>;
}

export interface HostFolder {
  name: string;
  /** The folder's path on this computer. */
  path: string;
  /** The folder's uri as a string, the form `HostWorkspace.identity` has. */
  uri: string;
  /** Whether it is a folder on this computer (a `file` uri); another one has no path that git or a program could use. */
  local: boolean;
}

export interface HostWorkspace {
  folders(): readonly HostFolder[];
  /** The `.code-workspace` file's uri string, when the workspace has one. */
  workspaceFile(): string | undefined;
  /** What the host calls the workspace; undefined with none open. */
  name(): string | undefined;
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
  /** Aborted when the message is no longer true: a host that keeps notices on the screen takes it away. VS Code hides them by itself. */
  over?: AbortSignal;
}

export interface PickItem {
  /** The name of a codicon before the label; a host without them leaves it out. */
  icon?: string;
  label: string;
  description?: string;
  detail?: string;
}

/** An item of a list to pick several from; `picked` is picked when the list opens. */
export interface PickManyItem extends PickItem {
  picked?: boolean;
}

export interface PickOptions {
  title?: string;
  placeHolder?: string;
  matchOnDescription?: boolean;
  matchOnDetail?: boolean;
  /** Stays open when the focus moves away (`ignoreFocusOut` in VS Code). */
  keepOpen?: boolean;
}

export interface InputOptions {
  title?: string;
  prompt?: string;
  value?: string;
  placeHolder?: string;
  password?: boolean;
  /** Stays open when the focus moves away (`ignoreFocusOut` in VS Code). */
  keepOpen?: boolean;
  /** The reason a value does not fit, `undefined` when it does. The dialog stays open until one fits or the person cancels. */
  validate?(value: string): string | undefined;
}

export interface ProgressOptions {
  title: string;
  cancellable?: boolean;
}

/** One side of a diff: a file on this computer, or a text. */
export type DiffSide = { path: string } | { content: string };

export interface OpenFileOptions {
  /** 1 is the first line. */
  line?: number;
  /** Shown in a tab that the next preview replaces. */
  preview?: boolean;
  /** Beside what is shown now. */
  beside?: boolean;
}

export interface TextOptions {
  language?: 'markdown' | 'diff' | 'plaintext';
  /** A name for the text. VS Code shows an unsaved document, which has none. */
  title?: string;
  preview?: boolean;
  beside?: boolean;
}

export interface FilePickOptions {
  title?: string;
  openLabel?: string;
  /** Picks a folder instead of a file. */
  folders?: boolean;
  /** File endings by the name of their group. */
  filters?: Record<string, string[]>;
}

export interface HostUi {
  /** Resolves to the button pressed, or `undefined` when dismissed. */
  notify(level: NotifyLevel, text: string, options?: NotifyOptions): PromiseLike<string | undefined>;
  pick<T extends PickItem>(items: readonly T[], options?: PickOptions): PromiseLike<T | undefined>;
  /** The items picked, `undefined` when cancelled. */
  pickMany<T extends PickManyItem>(items: readonly T[], options?: PickOptions): PromiseLike<T[] | undefined>;
  /** Resolves to the text, or `undefined` when cancelled. */
  input(options: InputOptions): PromiseLike<string | undefined>;
  /** Runs `task` while a notice shows the title and what `report` last said; cancelling aborts the signal. The task runs whether or not anyone sees the notice. */
  progress<T>(options: ProgressOptions, task: (signal: AbortSignal, report: (message: string) => void) => PromiseLike<T>): PromiseLike<T>;
  /** Resolves to false when the host could not open it. */
  openExternal(url: string): PromiseLike<boolean>;
  openFile(path: string, options?: OpenFileOptions): PromiseLike<void>;
  /** Shows a text that is in no file: a report, a run's diff, a transcript, a teammate's draft. */
  showText(content: string, options?: TextOptions): PromiseLike<void>;
  showDiff(left: DiffSide, right: DiffSide, title: string): PromiseLike<void>;
  copy(text: string): PromiseLike<void>;
  /** The path of the file or folder the person picks, `undefined` when cancelled. */
  pickFile(options: FilePickOptions): PromiseLike<string | undefined>;
}

export interface HostSecrets {
  get(key: string): PromiseLike<string | undefined>;
  store(key: string, value: string): PromiseLike<void>;
  delete(key: string): PromiseLike<void>;
  readonly onDidChange: HostEvent<{ key: string }>;
}

/**
 * Moves the person to another part of the host, or into another xDev AI feature (the phase 2 plan, part 1.2). Each host answers in
 * its own way: no method takes a VS Code command id, so the core never names one. A host that has no such part refuses with the reason.
 */
export interface HostCommands {
  /** The settings that match `query`, or the settings file of the workspace. */
  openSettings(target: { query: string } | { file: 'workspace' }): PromiseLike<void>;
  showAuditLog(): PromiseLike<void>;
  /** Opens a folder on its own: a new window of VS Code, or the editor the daemon's settings name. */
  openFolder(path: string): PromiseLike<void>;
  addAccount(): PromiseLike<void>;
  /** An AI terminal of the account, or of the one the person picks. */
  openTerminal(profileId?: string): PromiseLike<void>;
  checkUsage(profileId: string): PromiseLike<void>;
  knowledge(action: 'update' | 'choose'): PromiseLike<void>;
  /** The operations web of the project: `push` sends now and syncs the library. */
  observe(action: 'connect' | 'push' | 'open' | 'disconnect' | 'folders'): PromiseLike<void>;
  /** VS Code only: its page of chat customizations. Resolves to false when this VS Code has none. */
  nativeCustomizations?(page: 'tools' | 'skills'): PromiseLike<boolean>;
}

export interface Host {
  readonly settings: HostSettings;
  readonly workspace: HostWorkspace;
  readonly store: HostStore;
  readonly paths: HostPaths;
  readonly terminals: HostTerminals;
  readonly ui: HostUi;
  readonly secrets: HostSecrets;
  readonly commands: HostCommands;
}
