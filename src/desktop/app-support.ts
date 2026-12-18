import { join } from 'node:path';
import { desktopMarker } from '../daemon/web/session';

/**
 * The pure helpers of the desktop app's main process (docs/specs/2026-12-15-desktop-app-design.md, sections 4, 6, 7 and 8): where the
 * bundled Node and daemon live, how they are started, the user-agent marker, the version comparison, the app's own settings file
 * and the "Copy status" text. Nothing here starts a process or reads a file, so a test drives it without Electron.
 */

export interface AppLayout {
  /** The bundled Node binary. It runs the daemon, and through it the pty host (spec section 4, *Which Node*). */
  node: string;
  /** The staged copy of the `@xdev-asia/ai-web` package folder. */
  daemonFolder: string;
  daemonMain: string;
  cli: string;
}

export interface AppLayoutInput {
  packaged: boolean;
  /** Electron's `process.resourcesPath`; used when `packaged`. */
  resourcesPath: string;
  /** The repository root; used when not `packaged`, where `scripts/desktop-stage.cjs` put the files in `build/desktop`. */
  repoRoot?: string;
  platform?: NodeJS.Platform;
}

export function appLayout({ packaged, resourcesPath, repoRoot, platform = process.platform }: AppLayoutInput): AppLayout {
  const base = packaged ? resourcesPath : join(repoRoot ?? '', 'build', 'desktop');
  const daemonFolder = join(base, 'daemon');
  return {
    node: join(base, 'node', platform === 'win32' ? 'node.exe' : 'node'),
    daemonFolder,
    daemonMain: join(daemonFolder, 'dist', 'daemon', 'main.js'),
    cli: join(daemonFolder, 'dist', 'daemon', 'cli.js')
  };
}

export interface DaemonSpawn {
  command: string;
  args: string[];
  options: { detached: true; stdio: 'ignore'; windowsHide: true; env: NodeJS.ProcessEnv | undefined };
}

/** What `child_process.spawn` is given to start the daemon: the same as `spawnDaemon` in `src/daemon/cli.ts`, with the bundled Node. */
export function daemonSpawn(layout: AppLayout, data: string, port: number | undefined, env: NodeJS.ProcessEnv | undefined): DaemonSpawn {
  return {
    command: layout.node,
    args: [layout.daemonMain, '--data', data, ...(port === undefined ? [] : ['--port', String(port)])],
    options: { detached: true, stdio: 'ignore', windowsHide: true, env }
  };
}

export type CliAction = 'open' | 'stop' | 'stop-terminals';

/** The bundled command line the menu runs (`xdev-ai open`, `stop`, `stop --terminals`), so `src/daemon` stays as it is. */
export function cliInvocation(layout: AppLayout, action: CliAction, data: string): { command: string; args: string[] } {
  const words = action === 'open' ? ['open'] : action === 'stop' ? ['stop'] : action === 'stop-terminals' ? ['stop', '--terminals'] : undefined;
  if (!words) throw new Error(`The app does not run "${String(action)}".`);
  return { command: layout.node, args: [layout.cli, ...words, '--data', data] };
}

/** The user agent with `XDevAIDesktop/<version>` after it, so the page can tell its host (spec section 6). Adds nothing twice. */
export function withDesktopMarker(userAgent: string, version: string): string {
  if (userAgent.includes(desktopMarker)) return userAgent;
  const marker = `${desktopMarker}/${version}`;
  return userAgent.trim() ? `${userAgent} ${marker}` : marker;
}

const plainVersion = /^(\d+)\.(\d+)\.(\d+)$/;

/** True only when both are MAJOR.MINOR.PATCH (no prerelease, no `v`) and the daemon's is lower than the app's. */
export function olderVersion(daemon: unknown, app: unknown): boolean {
  if (typeof daemon !== 'string' || typeof app !== 'string') return false;
  const a = plainVersion.exec(daemon), b = plainVersion.exec(app);
  if (!a || !b) return false;
  for (let index = 1; index <= 3; index++) {
    const difference = Number(a[index]) - Number(b[index]);
    if (difference !== 0) return difference < 0;
  }
  return false;
}

/** The app's own `desktop.json` (spec section 4, step 2). */
export interface DesktopSettings {
  /** The data folder the user chose when several editors' folders were found. */
  dataFolder?: string;
  /** Whether the app asks GitHub for a newer desktop release (spec section 8). Absent means on; only `false` is written. */
  checkUpdates?: boolean;
}

/** The settings in `text`; `{}` for text that is not JSON, not an object, or a field of the wrong type. Unknown fields are dropped. */
export function parseDesktopSettings(text: string | undefined): DesktopSettings {
  let value: unknown;
  try { value = JSON.parse(text ?? ''); } catch { return {}; }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
  const { dataFolder, checkUpdates } = value as Record<string, unknown>;
  const settings: DesktopSettings = {};
  if (typeof dataFolder === 'string' && dataFolder !== '') settings.dataFolder = dataFolder;
  if (typeof checkUpdates === 'boolean') settings.checkUpdates = checkUpdates;
  return settings;
}

export function serializeDesktopSettings(settings: DesktopSettings): string {
  const clean: DesktopSettings = {};
  if (typeof settings.dataFolder === 'string' && settings.dataFolder !== '') clean.dataFolder = settings.dataFolder;
  if (settings.checkUpdates === false) clean.checkUpdates = false;
  return `${JSON.stringify(clean, null, 2)}\n`;
}

/** Where the terminals' PATH came from (spec section 4, *PATH of the terminals*); the value itself is never kept. */
export type PathSource = 'login shell' | 'app' | 'app (login shell failed)';

const pathSources: readonly string[] = ['login shell', 'app', 'app (login shell failed)'];

export interface StatusInput {
  appVersion: string;
  daemonVersion: string | undefined;
  port: number;
  pid: number;
  data: string;
  pathSource: PathSource | undefined;
}

/** The text of *Copy status*. It names where the PATH came from, never the PATH: any other `pathSource` is shown as unknown. */
export function statusReport({ appVersion, daemonVersion, port, pid, data, pathSource }: StatusInput): string {
  const source = pathSource !== undefined && pathSources.includes(pathSource) ? pathSource : 'unknown';
  return [
    `xDev AI desktop ${appVersion}`,
    `Daemon: version ${daemonVersion || 'unknown'}, http://127.0.0.1:${port}/, process ${pid}`,
    ...(olderVersion(daemonVersion, appVersion) ? [`The running daemon is older than this app (${appVersion}).`] : []),
    `Data folder: ${data}`,
    `Terminals' PATH: ${source}`
  ].join('\n') + '\n';
}
