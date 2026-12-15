/**
 * The project memory folder setting `xdevAi.memory.folder` (spec 2026-12-15, part 1, D1 and D2): which value counts, and
 * what a value may be. Free of the VS Code API; the file system is passed in, so tests can stand in for it.
 * Not used by any store yet: nothing is read or written in the folder this resolves to.
 */

import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';

export const memoryFolderKey = 'xdevAi.memory.folder';
/** The longest value, in characters. */
export const memoryFolderMaxLength = 200;
/** The folder Squad → Project suggests. */
export const memoryFolderPlaceholder = 'docs/memory';
/** Why a write of the setting to the user level is refused (D1): it would be ignored there. */
export const memoryFolderUserLevelRefusal = `${memoryFolderKey} is a project setting: a value in the user settings is ignored, so it is not written there. Set it at the workspace level of the project.`;
/** The refusal of a value that is not text (a number or a list in a settings file). */
const notText = 'the value must be text, a path such as docs/memory';

// Windows also reserves COM and LPT with a superscript 1, 2 or 3, and the console names CONIN$ and CONOUT$.
const reservedNames = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$)(?:\..*)?$/i;

/**
 * Why a value cannot be the memory folder, judged from its text alone; undefined when it can. The same rules check the
 * value typed in Squad → Project and the value found in a settings file. `windows` adds what Windows refuses in a name
 * (device names, a trailing dot or space, `<>:"|?*`); it is the platform of this process unless given.
 */
export function memoryFolderProblem(value: string, windows = process.platform === 'win32'): string | undefined {
  if (value.length > memoryFolderMaxLength) return `at most ${memoryFolderMaxLength} characters`;
  if (/[\u0000-\u001f\u007f]/.test(value)) return 'no control character (a NUL for example)';
  if (value.includes('\\')) return 'write the path with "/", not "\\"';
  if (value.startsWith('/')) return 'a path inside the project folder, not one that starts with "/"';
  if (/^[A-Za-z]:/.test(value)) return 'a path inside the project folder, not one that starts with a drive letter';
  const segments = value.split('/');
  for (const segment of segments) {
    if (!segment) return 'no empty folder name (a "/" at the end or "//")';
    if (segment.startsWith('.')) return `no folder name that starts with "." (${segment.length > 20 ? `${segment.slice(0, 20)}…` : segment}): this covers ".", "..", ".git", ".vscode", ".claude" and every other dot-folder`;
    if (!windows) continue;
    if (reservedNames.test(segment)) return `"${segment}" is a reserved device name on Windows`;
    if (/[. ]$/.test(segment)) return `"${segment}" ends with a dot or a space, which Windows does not allow`;
    if (/[<>:"|?*]/.test(segment)) return `"${segment}" has a character Windows does not allow in a name`;
  }
  return undefined;
}

/** What the resolver needs of a file system. */
export interface MemoryFolderFs {
  /** `lstat` of a path (a link is not followed); undefined when it does not exist. */
  lstat(path: string): { isSymbolicLink(): boolean; isDirectory(): boolean } | undefined;
  /** The real path of an existing path. */
  realpath(path: string): string;
}

export const nodeMemoryFolderFs: MemoryFolderFs = {
  lstat(path) {
    try {
      return lstatSync(path);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
      throw error;
    }
  },
  realpath: path => realpathSync.native(path)
};

export type MemoryFolderResolution =
  /** No folder: the setting is empty, or ignored (`reason` says why when it is set but ignored). */
  | { status: 'off'; reason?: string }
  /** The value is set and cannot be used; `reason` says why. */
  | { status: 'refused'; reason: string }
  /** `folder` is the absolute path, `relative` the value with `/`. */
  | { status: 'ok'; folder: string; relative: string };

export interface ResolveOptions {
  /** False in an untrusted workspace: the setting is ignored. True unless given. */
  trusted?: boolean;
  /** Apply the Windows name rules. The platform of this process unless given. */
  windows?: boolean;
}

/**
 * The memory folder for a setting value and the workspace folder it was read for (D2): off when empty or when the workspace
 * is not trusted; refused with a reason when the value breaks a rule of `memoryFolderProblem`, when an existing part of the
 * path is a symbolic link, a junction or a file, or when its real location is outside the workspace folder.
 * Nothing is created. A check followed by an open can be raced by another process; this guards against a committed
 * mistake, not against a local attacker.
 */
export function resolveMemoryFolder(setting: unknown, workspaceFolder: string, fs: MemoryFolderFs = nodeMemoryFolderFs, options: ResolveOptions = {}): MemoryFolderResolution {
  if (options.trusted === false) return { status: 'off', reason: 'the workspace is not trusted' };
  if (setting === undefined || setting === null) return { status: 'off' };
  if (typeof setting !== 'string') return { status: 'refused', reason: notText };
  const value = setting.trim();
  if (!value) return { status: 'off' };
  const problem = memoryFolderProblem(value, options.windows);
  if (problem) return { status: 'refused', reason: problem };
  const segments = value.split('/');
  try {
    let current = workspaceFolder, existing = workspaceFolder;
    for (const segment of segments) {
      current = join(current, segment);
      const found = fs.lstat(current);
      if (!found) break;
      if (found.isSymbolicLink()) return { status: 'refused', reason: `"${segment}" is a symbolic link or a junction` };
      if (!found.isDirectory()) return { status: 'refused', reason: `"${segment}" is a file, not a folder` };
      existing = current;
    }
    const inside = relative(fs.realpath(workspaceFolder), fs.realpath(existing));
    if (inside.startsWith('..') || isAbsolute(inside)) return { status: 'refused', reason: 'its real location is outside the workspace folder' };
    // The dot rule holds for the real path too: on Windows a short name such as GIT~1 can be .git.
    const dotted = inside.split(/[\\/]/).find(segment => segment.startsWith('.'));
    if (dotted) return { status: 'refused', reason: `its real location is in a folder whose name starts with "." (${dotted.length > 20 ? `${dotted.slice(0, 20)}…` : dotted})` };
  } catch (error) {
    return { status: 'refused', reason: `the folder cannot be checked: ${error instanceof Error ? error.message : String(error)}` };
  }
  return { status: 'ok', folder: join(workspaceFolder, ...segments), relative: segments.join('/') };
}

/** What VS Code's `inspect()` of the setting gives, at the levels that matter here. */
export interface InspectedMemoryFolder {
  globalValue?: unknown;
  workspaceValue?: unknown;
  workspaceFolderValue?: unknown;
}

export interface MemoryFolderSetting {
  /**
   * The value to resolve with `resolveMemoryFolder`: the folder level, else the workspace level, as the settings file holds it
   * (a number or a list too, which the resolver refuses as not text); '' when none counts.
   */
  value: unknown;
  /** What the project's settings hold, used or not: for the field of Squad → Project, which never shows a user-level value. */
  shown: string;
  /** Where a value that counts comes from, or where one that does not count was found. */
  scope: 'project' | 'user' | 'default';
  /** Why a value that is set is not used. */
  ignored?: 'user setting' | 'workspace not trusted';
}

/**
 * Which value of the setting counts (D1): the workspace folder's, else the workspace's. A user-level value is never used,
 * because VS Code cannot forbid one; a project's value in an untrusted workspace is not used either.
 */
export function readMemoryFolderSetting(inspected: InspectedMemoryFolder | undefined, trusted: boolean): MemoryFolderSetting {
  const project = inspected?.workspaceFolderValue ?? inspected?.workspaceValue;
  if (project !== undefined) {
    const shown = typeof project === 'string' ? project : '';
    if (!trusted) return { value: '', shown, scope: 'project', ignored: 'workspace not trusted' };
    return { value: project, shown, scope: 'project' };
  }
  if (inspected?.globalValue !== undefined && inspected.globalValue !== '') return { value: '', shown: '', scope: 'user', ignored: 'user setting' };
  return { value: '', shown: '', scope: 'default' };
}

/**
 * Where Squad → Project saves the setting, so a save lands where the field reads it from: the workspace folder's own settings
 * when its value is there in a multi-root workspace (where it wins over the `.code-workspace` value), else the workspace.
 */
export function memoryFolderSaveLevel(inspected: InspectedMemoryFolder | undefined, multiRoot: boolean): 'workspaceFolder' | 'workspace' {
  return multiRoot && inspected?.workspaceFolderValue !== undefined ? 'workspaceFolder' : 'workspace';
}

/** The field of Squad → Project for the setting: the project's value, and the label beside it. */
export interface MemoryFolderField {
  value: string;
  /** `project`, `default`, `ignored` (a user-level value, an untrusted workspace) or `refused` (a project value that breaks a rule). */
  scope: 'project' | 'default' | 'ignored' | 'refused';
  /** The label instead of the scope's name: "ignored (user setting)", "refused: <reason>". */
  scopeLabel?: string;
}

/**
 * The field for what `readMemoryFolderSetting` decided. A saved value that cannot be used (a bad path, a link on the path, not
 * text) shows as "refused: <reason>", with the same rules as the form and `resolveMemoryFolder`; without a workspace folder on
 * disk only the text is checked.
 */
export function memoryFolderField(setting: MemoryFolderSetting, workspaceFolder: string | undefined, fs: MemoryFolderFs = nodeMemoryFolderFs, windows?: boolean): MemoryFolderField {
  if (setting.ignored) return { value: setting.shown, scope: 'ignored', scopeLabel: setting.ignored === 'user setting' ? 'ignored (user setting)' : 'ignored: workspace not trusted' };
  if (setting.scope !== 'project') return { value: setting.shown, scope: 'default' };
  const reason = memoryFolderValueProblem(setting.value, windows)
    ?? (workspaceFolder ? refusalOf(resolveMemoryFolder(setting.value, workspaceFolder, fs, { windows })) : undefined);
  return reason ? { value: setting.shown, scope: 'refused', scopeLabel: `refused: ${reason}` } : { value: setting.shown, scope: 'project' };
}

const refusalOf = (resolution: MemoryFolderResolution) => (resolution.status === 'refused' ? resolution.reason : undefined);

/**
 * `memoryFolderProblem` for a value as a settings file or a client gives it: text is trimmed and checked (empty is off, not a
 * problem); anything else but `undefined` or `null` is refused as not text.
 */
export function memoryFolderValueProblem(value: unknown, windows?: boolean): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') return notText;
  const text = value.trim();
  return text ? memoryFolderProblem(text, windows) : undefined;
}
