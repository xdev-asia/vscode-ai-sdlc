import { execFile, spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { app, BrowserWindow, clipboard, dialog, Menu, session, shell, type MenuItemConstructorOptions } from 'electron';
import {
  appLayout, cliInvocation, daemonSpawn, olderVersion, parseDesktopSettings, serializeDesktopSettings, statusReport, withDesktopMarker,
  type AppLayout, type CliAction, type DesktopSettings, type PathSource
} from '../../src/desktop/app-support';
import { newerDesktopRelease, releasesUrl } from '../../src/desktop/update-check';
import { connectDaemon, dataFolderFor, daemonCode, DaemonRefused } from '../../src/desktop/daemon-link';
import { allowedNavigation, allowedRequest, createRefusalCounter, downloadFileName, externalUrl, permissionAllowed, type UrlPolicyContext } from '../../src/desktop/policy';
import { loginShellInvocation, pathFromShellOutput, shellTimeoutMs, type ShellResult } from '../../src/desktop/shell-env';
import { DaemonStartFailed, findDaemon } from '../../src/daemon/daemon-start';
import { findPtyHost } from '../../src/daemon/pty-client';
import { cleanupSmoke, emitSmoke, prepareSmoke, runSmoke } from './smoke';

/**
 * The desktop app's main process (docs/specs/2026-12-15-desktop-app-design.md, section 4): a window over the daemon that runs under the
 * bundled Node. This is the only file that imports `electron`. It never imports `src/daemon/cli.ts`, so the `require.main === module` block of
 * that file is not in the bundle (check D20); `scripts/desktop-stage.cjs` (bundleMain) bundles it.
 */

function parseFlags(argv: string[]): { data: string | undefined; devtools: boolean; smoke: boolean } {
  const at = argv.indexOf('--data');
  const value = at >= 0 ? argv[at + 1] : undefined;
  return { data: value && !value.startsWith('--') ? value : undefined, devtools: argv.includes('--devtools'), smoke: argv.includes('--smoke') };
}

const flags = parseFlags(process.argv.slice(1));

interface DaemonState {
  data: string;
  port: number;
  pid: number;
  version: string | undefined;
}

let state: DaemonState | undefined;
let win: BrowserWindow | undefined;
let layout: AppLayout;
let appVersion = app.getVersion();
let pathSource: PathSource | undefined;
const refusals = createRefusalCounter();
/** The temp folders of a smoke run; set only in the smoke build, by the flag. */
let smoke: { root: string; data: string } | undefined;
/** The links the window handed to the system browser, when a smoke run stands in for it. */
let smokeOpened: string[] | undefined;

/** What the window may load: the daemon's port and the live pty host's port, both read at each check, not kept. */
const policy: UrlPolicyContext = {
  get port() { return state?.port ?? 0; },
  ptyPort: () => (state ? findPtyHost(state.data)?.port : undefined)
};

function openExternal(url: string): void {
  if (smokeOpened) smokeOpened.push(url);
  else void shell.openExternal(url);
}

// ---------------------------------------------------------------- settings (desktop.json in Electron's user-data folder)

const settingsFile = () => join(app.getPath('userData'), 'desktop.json');

function readSettings(): DesktopSettings {
  try { return parseDesktopSettings(readFileSync(settingsFile(), 'utf8')); } catch { return {}; }
}

function savedDataFolder(): string | undefined {
  return readSettings().dataFolder;
}

function saveDataFolder(folder: string): void {
  mkdirSync(dirname(settingsFile()), { recursive: true });
  // Keep the other settings (checkUpdates) the user wrote.
  writeFileSync(settingsFile(), serializeDesktopSettings({ ...readSettings(), dataFolder: folder }));
}

// ---------------------------------------------------------------- update check (spec section 8): notify only

let newerRelease: { version: string; url: string } | undefined;

/** Node's global `fetch`, not `net.fetch`: the session filter of `installSession` cancels every URL but the daemon's. No data about the user is sent. */
async function checkForUpdate(): Promise<void> {
  try {
    const response = await fetch(releasesUrl, {
      headers: { 'User-Agent': 'xDev-AI-desktop', Accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(10_000)
    });
    if (!response.ok) return;
    const found = newerDesktopRelease(await response.json(), appVersion);
    if (found && found.version !== newerRelease?.version) {
      newerRelease = found;
      Menu.setApplicationMenu(buildMenu());
    }
  } catch { /* offline, rate limited, bad JSON: the next check tries again */ }
}

function startUpdateChecks(): void {
  if (smoke || readSettings().checkUpdates === false) return;
  void checkForUpdate();
  setInterval(() => { void checkForUpdate(); }, 24 * 60 * 60 * 1000);
}

/** The data folder: `--data`, else the one extension folder, else the saved choice, else a dialog that lists the candidates. */
async function chooseFolder(): Promise<string | undefined> {
  const found = dataFolderFor({ dataOption: smoke?.data ?? flags.data, savedChoice: savedDataFolder() });
  if ('folder' in found) return found.folder;
  const { candidates } = found;
  const quit = candidates.length;
  const { response } = await dialog.showMessageBox({
    type: 'question',
    title: 'xDev AI',
    message: 'More than one editor has an xDev AI data folder. Which one should the app use?',
    detail: `The choice is kept. To use the same folder from the command line, pass --data <folder> to xdev-ai:\n\n${candidates.map((folder, index) => `${index + 1}. ${folder}\n   --data "${folder}"`).join('\n\n')}`,
    buttons: [...candidates.map((_, index) => `Use folder ${index + 1}`), 'Quit'],
    defaultId: 0,
    cancelId: quit
  });
  if (response === quit) return undefined;
  saveDataFolder(candidates[response]);
  return candidates[response];
}

// ---------------------------------------------------------------- PATH of the terminals (spec section 4, *PATH of the terminals*)

function readLoginShell(): Promise<string | undefined> {
  const invocation = process.env.SHELL ? loginShellInvocation(process.env.SHELL) : undefined;
  if (!invocation) return Promise.resolve(undefined);
  return new Promise(done => {
    let stdout = '';
    let settled = false;
    const finish = (result: ShellResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      done(pathFromShellOutput(result));
    };
    const child = spawn(invocation.command, invocation.args, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish({ stdout, exitCode: null, timedOut: true });
    }, shellTimeoutMs);
    child.stdout.on('data', (chunk: Buffer) => { if (stdout.length < 1_000_000) stdout += chunk.toString('utf8'); });
    child.on('error', () => finish({ stdout: '', exitCode: null, timedOut: false }));
    child.on('close', code => finish({ stdout, exitCode: code, timedOut: false }));
  });
}

let terminalEnvironment: { env: NodeJS.ProcessEnv | undefined; source: PathSource } | undefined;

/** Read once, only when the app has to start a daemon; Windows gives a GUI app the user's PATH, so nothing is read there. */
async function terminalEnv(): Promise<{ env: NodeJS.ProcessEnv | undefined; source: PathSource }> {
  if (terminalEnvironment) return terminalEnvironment;
  if (process.platform === 'win32' || smoke) {
    terminalEnvironment = { env: undefined, source: 'app' };
  } else {
    const path = await readLoginShell();
    terminalEnvironment = path ? { env: { ...process.env, PATH: path }, source: 'login shell' } : { env: undefined, source: 'app (login shell failed)' };
  }
  return terminalEnvironment;
}

// ---------------------------------------------------------------- daemon

function spawnDaemon(data: string, port: number | undefined, env?: NodeJS.ProcessEnv): void {
  const { command, args, options } = daemonSpawn(layout, data, port, env);
  const child = spawn(command, args, options);
  // A Node that cannot start ends as DaemonStartFailed (nothing answers), not as an unhandled error event.
  child.on('error', () => undefined);
  child.unref();
}

function versionOf(status: Record<string, unknown>): string | undefined {
  return typeof status.version === 'string' ? status.version : undefined;
}

/** Reuses the daemon of `data` or starts the bundled one, then keeps its port, process and version in `state`. */
async function startDaemon(data: string): Promise<void> {
  const existing = await findDaemon(data);
  let env: NodeJS.ProcessEnv | undefined;
  if (!existing) {
    const read = await terminalEnv();
    env = read.env;
    pathSource = read.source;
  }
  const result = await connectDaemon({ dataOption: data, spawnDaemon, env });
  if ('candidates' in result) throw new Error('The data folder is not chosen.');
  const found = await findDaemon(data);
  state = { data, port: result.port, pid: result.pid, version: found ? versionOf(found.status) : undefined };
  Menu.setApplicationMenu(buildMenu());
}

function runCliAction(action: CliAction, timeout = 60_000, data = state?.data): Promise<{ ok: boolean; output: string }> {
  if (!data || !layout) return Promise.resolve({ ok: false, output: 'The daemon is not known.' });
  const { command, args } = cliInvocation(layout, action, data);
  return new Promise(done => {
    execFile(command, args, { timeout, windowsHide: true }, (error, stdout, stderr) => done({ ok: !error, output: `${stdout}${stderr}`.trim() }));
  });
}

// ---------------------------------------------------------------- window

function createWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 640,
    minHeight: 480,
    title: 'xDev AI',
    show: !smoke,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      webviewTag: false,
      nodeIntegrationInSubFrames: false,
      devTools: flags.devtools
    }
  });
  const contents = window.webContents;
  contents.setUserAgent(withDesktopMarker(contents.getUserAgent(), appVersion));
  // `will-navigate` did not fire for a main-frame `location.href` in the spike (spec section 10, result 3); `will-frame-navigate` did.
  const guard = (details: { url: string; preventDefault(): void }) => {
    if (allowedNavigation(details.url, policy)) return;
    details.preventDefault();
    refusals.note(details.url);
  };
  contents.on('will-frame-navigate', guard);
  contents.on('will-navigate', guard);
  contents.on('will-redirect', guard);
  // Always deny; a link the page opens goes to the system browser only when it is http or https (terminal output is untrusted).
  contents.setWindowOpenHandler(({ url }) => {
    if (externalUrl(url)) openExternal(url);
    return { action: 'deny' };
  });
  window.on('closed', () => { if (win === window) win = undefined; });
  return window;
}

/** A new window with a fresh one-time code. The old window is replaced rather than navigated: the same address with a new `#code=` would be a fragment change that the page does not read again. */
async function showWindow(): Promise<void> {
  if (!state) throw new Error('The daemon is not known.');
  const url = await daemonCode(state.data);
  const next = createWindow();
  const old = win;
  win = next;
  await next.loadURL(url).catch(() => undefined);
  if (old && !old.isDestroyed()) old.destroy();
}

function focusWindow(): void {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function installSession(): void {
  const ses = session.defaultSession;
  // Every request, frames included: the sandboxed /view frames are covered here, not by navigation events.
  ses.webRequest.onBeforeRequest((details, callback) => {
    callback({ cancel: !(allowedRequest(details.url, policy) || (flags.devtools && details.url.startsWith('devtools://'))) });
  });
  ses.setPermissionRequestHandler((_contents, permission, callback) => callback(permissionAllowed(permission)));
  ses.setPermissionCheckHandler((_contents, permission) => permissionAllowed(permission));
  // Downloads (spec section 4): the page's export of accounts is one. A save dialog asks where it goes; closing it cancels the download.
  // A smoke run never downloads, so it cancels without a dialog.
  ses.on('will-download', (_event, item) => {
    if (smoke) { item.cancel(); return; }
    const options = { defaultPath: join(app.getPath('downloads'), downloadFileName(item.getFilename())) };
    const parent = win ?? BrowserWindow.getFocusedWindow();
    const chosen = parent ? dialog.showSaveDialogSync(parent, options) : dialog.showSaveDialogSync(options);
    if (chosen) item.setSavePath(chosen);
    else item.cancel();
  });
}

// ---------------------------------------------------------------- dialogs and menu

/** An error in a dialog (DaemonRefused and DaemonStartFailed, whose text names the daemon.log, among them); true when the user chose the first button. */
async function problem(error: unknown, buttons: [string, string] = ['Try again', 'Quit'], message = 'xDev AI could not start the daemon.'): Promise<boolean> {
  const detail = error instanceof Error ? error.message : String(error);
  const { response } = await dialog.showMessageBox({ type: 'error', title: 'xDev AI', message, detail, buttons, defaultId: 0, cancelId: 1 });
  return response === 0;
}

/** Starts the daemon and opens the window; a failure is shown and the user may try again or quit. */
async function bringUp(data: string): Promise<boolean> {
  for (;;) {
    try {
      await startDaemon(data);
      await showWindow();
      return true;
    } catch (error) {
      if (smoke) throw error;
      if (!(await problem(error))) { app.quit(); return false; }
    }
  }
}

let supervising = false;

async function daemonLost(): Promise<void> {
  if (!state) return;
  const { response } = await dialog.showMessageBox({
    type: 'warning', title: 'xDev AI', message: 'The xDev AI daemon stopped.',
    detail: 'The app does not start it again by itself, since you may have stopped it on purpose.',
    buttons: ['Start again', 'Quit'], defaultId: 0, cancelId: 1
  });
  if (response === 1) app.quit();
  else await bringUp(state.data);
}

/** The supervisor's check (spec section 4, *If the daemon is lost*); a stop from the menu calls it at once. */
async function superviseOnce(): Promise<void> {
  if (!state || supervising) return;
  supervising = true;
  try {
    const found = await findDaemon(state.data);
    if (!found) { await daemonLost(); return; }
    const next: DaemonState = { data: state.data, port: found.info.port, pid: found.info.pid, version: versionOf(found.status) };
    const changed = next.pid !== state.pid || next.port !== state.port;
    const versionChanged = next.version !== state.version;
    state = next;
    if (versionChanged) Menu.setApplicationMenu(buildMenu());
    // A new process or port needs a new session (spec section 6): sign in again at once, but only while a window is open.
    if (changed && win && !win.isDestroyed()) await showWindow();
  } catch (error) {
    if (error instanceof DaemonRefused) {
      if (!(await problem(error, ['Check again', 'Quit']))) app.quit();
    }
  } finally {
    supervising = false;
  }
}

function guarded(action: () => Promise<void>): void {
  action().catch(async error => {
    await dialog.showMessageBox({ type: 'error', title: 'xDev AI', message: 'That did not work.', detail: error instanceof Error ? error.message : String(error) });
  });
}

async function openInBrowser(): Promise<void> {
  const result = await runCliAction('open');
  if (!result.ok) throw new Error(result.output || 'xdev-ai open failed.');
}

async function stopDaemon(): Promise<void> {
  const result = await runCliAction('stop');
  if (!result.ok) throw new Error(result.output || 'xdev-ai stop failed.');
  await superviseOnce();
}

async function stopDaemonAndTerminals(): Promise<void> {
  const { response } = await dialog.showMessageBox({
    type: 'warning', title: 'xDev AI', message: 'Stop the daemon and every terminal?',
    detail: 'Every terminal ends with the reason "shutdown". What a restore brings back afterwards depends on the provider.',
    buttons: ['Stop daemon and terminals', 'Cancel'], defaultId: 1, cancelId: 1
  });
  if (response !== 0) return;
  const result = await runCliAction('stop-terminals');
  if (!result.ok) throw new Error(result.output || 'xdev-ai stop --terminals failed.');
  await superviseOnce();
}

/** Stops the older daemon (terminals stay) and starts the bundled one (spec section 7, *Versions*). */
async function restartWithThisApp(): Promise<void> {
  if (!state) return;
  const { data } = state;
  const stopped = await runCliAction('stop');
  if (!stopped.ok) throw new Error(stopped.output || 'xdev-ai stop failed.');
  const end = Date.now() + 10_000;
  while (Date.now() < end && await findDaemon(data, 2000).catch(() => undefined)) await new Promise(resolve => setTimeout(resolve, 250));
  await startDaemon(data);
  await showWindow();
}

function copyStatus(): void {
  if (!state) return;
  clipboard.writeText(statusReport({ appVersion, daemonVersion: state.version, port: state.port, pid: state.pid, data: state.data, pathSource }));
}

function buildMenu(): Menu {
  const mac = process.platform === 'darwin';
  const older = state !== undefined && olderVersion(state.version, appVersion);
  // Off macOS the edit items carry no accelerator: Ctrl+C and Ctrl+A belong to the terminal (interrupt, start of line).
  const edit = (label: string, role: 'copy' | 'paste' | 'selectAll', act: (contents: Electron.WebContents) => void): MenuItemConstructorOptions =>
    mac ? { role } : { label, click: () => { if (win && !win.isDestroyed()) act(win.webContents); } };
  const items: MenuItemConstructorOptions[] = [
    { label: 'Sign in again', click: () => guarded(showWindow) },
    { label: 'Open in browser', click: () => guarded(openInBrowser) },
    { label: 'Show data folder', click: () => { if (state) void shell.openPath(state.data); } },
    { label: 'Copy status', click: copyStatus },
    { type: 'separator' },
    { label: 'Stop xDev AI daemon', click: () => guarded(stopDaemon) },
    { label: 'Stop daemon and terminals…', click: () => guarded(stopDaemonAndTerminals) },
    ...(older && state ? [
      { type: 'separator' } as MenuItemConstructorOptions,
      { label: `The running daemon is version ${state.version}, this app carries ${appVersion}: Restart with this app's daemon`, click: () => guarded(restartWithThisApp) }
    ] : []),
    ...(newerRelease ? [
      { type: 'separator' } as MenuItemConstructorOptions,
      { label: `Version ${newerRelease.version} is available: Download`, click: () => { if (newerRelease && externalUrl(newerRelease.url)) openExternal(newerRelease.url); } }
    ] : []),
    { type: 'separator' },
    { role: 'quit' }
  ];
  return Menu.buildFromTemplate([
    { label: 'xDev AI', submenu: items },
    { label: 'Edit', submenu: [edit('Copy', 'copy', c => c.copy()), edit('Paste', 'paste', c => c.paste()), edit('Select All', 'selectAll', c => c.selectAll())] },
    ...(flags.devtools ? [{ label: 'View', submenu: [{ role: 'toggleDevTools' } as MenuItemConstructorOptions] }] : [])
  ]);
}

// ---------------------------------------------------------------- start

function readAppVersion(): string {
  try {
    const { version } = JSON.parse(readFileSync(join(layout.daemonFolder, 'package.json'), 'utf8')) as { version?: unknown };
    if (typeof version === 'string') return version;
  } catch { /* the packaged daemon folder has no readable package.json */ }
  return app.getVersion();
}

async function start(): Promise<void> {
  layout = appLayout({ packaged: app.isPackaged, resourcesPath: process.resourcesPath, repoRoot: resolve(__dirname, '..', '..') });
  appVersion = readAppVersion();
  installSession();
  Menu.setApplicationMenu(buildMenu());
  const data = await chooseFolder();
  if (!data) { app.quit(); return; }
  if (!(await bringUp(data))) return;
  setInterval(() => { void superviseOnce(); }, 5000);
  startUpdateChecks();
  if (process.env.XDEV_AI_DESKTOP_SMOKE === '1' && smoke && win) {
    const ok = await runSmoke({
      root: smoke.root, window: win, port: () => state?.port ?? 0, windowCount: () => BrowserWindow.getAllWindows().length,
      openedExternal: smokeOpened ?? [], refusedNavigations: () => refusals.count(), stopTerminals: () => runCliAction('stop-terminals', 30_000),
      daemonRunning: async () => Boolean(state && await findDaemon(state.data, 2000).catch(() => undefined))
    });
    app.exit(ok ? 0 : 1);
  }
}

if (process.env.XDEV_AI_DESKTOP_SMOKE === '1' && flags.smoke) {
  // Before the single-instance lock: the smoke run has a user-data folder of its own, so it never meets a running app.
  smoke = prepareSmoke(folder => app.setPath('userData', folder));
  smokeOpened = [];
  setTimeout(() => {
    emitSmoke({ ok: false, error: 'timeout after 90 s' });
    const finish = () => { if (smoke) cleanupSmoke(smoke.root); app.exit(1); };
    runCliAction('stop-terminals', 15_000, smoke?.data).then(finish, finish);
  }, 90_000);
}

/** A smoke run that loses its window or its instance lock did not pass: it prints the failure and exits non-zero (the release build never takes this branch). */
function failSmoke(error: string): void {
  emitSmoke({ ok: false, error });
  const finish = () => { if (smoke) cleanupSmoke(smoke.root); app.exit(1); };
  runCliAction('stop-terminals', 15_000, smoke?.data).then(finish, finish);
}

if (!app.requestSingleInstanceLock()) {
  if (process.env.XDEV_AI_DESKTOP_SMOKE === '1' && smoke) failSmoke('another instance holds the lock');
  else app.quit();
} else {
  app.on('second-instance', focusWindow);
  app.on('window-all-closed', () => {
    if (process.env.XDEV_AI_DESKTOP_SMOKE === '1' && smoke) { failSmoke('the window closed before the smoke run ended'); return; }
    if (process.platform !== 'darwin') app.quit();
  });
  app.on('activate', () => { if (state && !win) guarded(showWindow); });
  app.whenReady().then(start).catch(async error => {
    if (process.env.XDEV_AI_DESKTOP_SMOKE === '1' && smoke) {
      emitSmoke({ ok: false, error: error instanceof Error ? error.message : String(error) });
      const finish = () => { if (smoke) cleanupSmoke(smoke.root); app.exit(1); };
      runCliAction('stop-terminals', 15_000, smoke.data).then(finish, finish);
      return;
    }
    await problem(error, ['Quit', 'Quit'], 'xDev AI could not start.');
    app.quit();
  });
}
