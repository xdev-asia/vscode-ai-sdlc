import { DaemonRefused, ensureDaemon, provenRequest, readInfo, type EnsuredDaemon } from '../daemon/daemon-start';
import { chooseDataFolder, type PathEnvironment } from '../daemon/paths';

/**
 * The desktop app's link to the daemon (docs/specs/2026-12-15-desktop-app-design.md, sections 4 and 5), over `daemon-start.ts`.
 * No `electron` import, and no import of `cli.ts`: its `require.main === module` block must not be in the app's bundle (check D20).
 * Nothing here writes a file or starts a process by itself; the only process that can start is the one the caller's
 * `spawnDaemon` starts.
 */

/** Several editors have the extension and the caller has no choice for the folder yet: the app asks the user to pick one. */
export interface DataFolderCandidates {
  candidates: string[];
}

export interface ConnectOptions {
  /** `--data` on the app's command line; it wins. */
  dataOption?: string;
  /** The folder the user picked in the app's dialog earlier (`desktop.json`); used only when several editors offer a folder and it is one of them. */
  savedChoice?: string;
  environment?: PathEnvironment;
  spawnDaemon(data: string, port: number | undefined, env?: NodeJS.ProcessEnv): void;
  /** What the spawned daemon should inherit (the PATH from the login shell). */
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

/**
 * The data folder for the app: the same `chooseDataFolder` as `xdev-ai`, so both pick the same folder in the same environment.
 * With several candidates, a `savedChoice` that is one of them settles it; else the result is `{ candidates }`.
 */
export function dataFolderFor(options: Pick<ConnectOptions, 'dataOption' | 'savedChoice' | 'environment'>): { folder: string } | DataFolderCandidates {
  const choice = chooseDataFolder(options.dataOption, options.environment);
  if (choice.folder !== undefined) return { folder: choice.folder };
  if (options.savedChoice && choice.candidates.includes(options.savedChoice)) return { folder: options.savedChoice };
  return { candidates: choice.candidates };
}

/**
 * Chooses the data folder, then reuses the daemon that runs there or starts one through `spawnDaemon`. With several candidates it
 * returns them and calls nothing, so nothing is spawned. Throws DaemonRefused or DaemonStartFailed as `ensureDaemon` does.
 */
export async function connectDaemon(options: ConnectOptions): Promise<({ data: string } & EnsuredDaemon) | DataFolderCandidates> {
  const folder = dataFolderFor(options);
  if (!('folder' in folder)) return folder;
  const ensured = await ensureDaemon({ data: folder.folder, spawnDaemon: options.spawnDaemon, env: options.env, timeoutMs: options.timeoutMs });
  return { data: folder.folder, ...ensured };
}

/**
 * The address for the window: `http://127.0.0.1:P/#code=<43 base64url characters>`. The daemon proves itself first
 * (`provenRequest`); a program on the port that cannot prove itself gets nothing and DaemonRefused is thrown. The code is not
 * written to a file and not put on a command line; the fragment is not sent to the server.
 */
export async function daemonCode(data: string, timeoutMs = 5000): Promise<string> {
  const found = readInfo(data);
  if (!found) throw new Error('The xDev AI daemon is not running.');
  const { code } = await provenRequest(found.info.port, found.key, 'code', timeoutMs);
  if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(code)) throw new Error('The daemon gave no valid code.');
  return `http://127.0.0.1:${found.info.port}/#code=${code}`;
}

export { DaemonRefused };
