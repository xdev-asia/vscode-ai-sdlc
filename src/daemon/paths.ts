import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

/** Spec part 3.7: where the daemon keeps its data. */

export interface PathEnvironment {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  home: string;
  exists(path: string): boolean;
}

export function currentEnvironment(): PathEnvironment {
  return { platform: process.platform, env: process.env, home: homedir(), exists: existsSync };
}

/** The daemon's own folder when it does not share the extension's: `%LOCALAPPDATA%\xdev-ai` and its equivalents. */
export function standaloneDataFolder(e: PathEnvironment): string {
  if (e.platform === 'win32') return join(e.env.LOCALAPPDATA || join(e.home, 'AppData', 'Local'), 'xdev-ai');
  if (e.platform === 'darwin') return join(e.home, 'Library', 'Application Support', 'xdev-ai');
  return join(e.env.XDG_DATA_HOME || join(e.home, '.local', 'share'), 'xdev-ai');
}

const editors = ['Code', 'Code - Insiders', 'VSCodium', 'Cursor'];

/** The global storage folders of the extension that exist on this computer, one per editor that has it. */
export function extensionDataFolders(e: PathEnvironment): string[] {
  const base = e.platform === 'win32' ? (e.env.APPDATA || join(e.home, 'AppData', 'Roaming'))
    : e.platform === 'darwin' ? join(e.home, 'Library', 'Application Support')
      : (e.env.XDG_CONFIG_HOME || join(e.home, '.config'));
  const folders = editors.map(name => join(base, name));
  // code-server keeps its data under the XDG data folder, on macOS too.
  if (e.platform !== 'win32') folders.push(join(e.env.XDG_DATA_HOME || join(e.home, '.local', 'share'), 'code-server'));
  return folders.map(folder => join(folder, 'User', 'globalStorage', 'xdev-asia.xdev-ai')).filter(path => e.exists(path));
}

export type DataFolderChoice =
  | { folder: string; source: 'option' | 'extension' | 'standalone' }
  | { folder?: undefined; candidates: string[] };

/**
 * The data folder: `--data` when given; else the extension's folder, shared by default (reviewer, 2026-12-12), when
 * exactly one editor has it; else the daemon's own folder. With several, nothing is picked: the caller lists them
 * and asks for `--data`.
 */
export function chooseDataFolder(option: string | undefined, e: PathEnvironment = currentEnvironment()): DataFolderChoice {
  if (option) return { folder: option, source: 'option' };
  const found = extensionDataFolders(e);
  if (found.length === 1) return { folder: found[0], source: 'extension' };
  if (found.length > 1) return { candidates: found };
  return { folder: standaloneDataFolder(e), source: 'standalone' };
}

/** Makes the data folder for its owner only. One that exists keeps its mode: it can be the extension's. */
export function makeDataFolder(folder: string): void {
  // The folders above it are made as usual: they are not the daemon's.
  mkdirSync(dirname(folder), { recursive: true });
  mkdirSync(folder, { recursive: true, mode: 0o700 });
}

export const daemonFile = 'daemon.json';
export const lockFile = 'daemon.lock';
/** Beside the lock: its process number, and the start of the computer it is from. */
export const bootFile = 'daemon.boot';
export const defaultPort = 8790;

/** What `daemon.json` holds: where the running daemon listens. */
export interface DaemonInfo {
  pid: number;
  port: number;
  version: string;
  startedAt: string;
}
