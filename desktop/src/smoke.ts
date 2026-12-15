import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * The smoke run of the desktop app (docs/specs/2026-12-15-desktop-app-design.md, check D12). Only the smoke build has it: `main.ts` calls
 * this file inside `process.env.XDEV_AI_DESKTOP_SMOKE === '1' && ...`, which `scripts/desktop-stage.cjs` (bundleMain) turns into a constant, so
 * the release bundle holds neither this file nor `smokeMarker`. It imports no `electron`: `main.ts` hands it what it needs.
 */

export const smokeMarker = '__XDEV_AI_SMOKE__';

/** A new temp folder for the run: the daemon's data folder and Electron's user-data folder. Never the user's folders. */
export function prepareSmoke(setUserData: (folder: string) => void): { root: string; data: string } {
  const root = mkdtempSync(join(tmpdir(), 'xdev-ai-smoke-'));
  const data = join(root, 'data');
  const userData = join(root, 'user-data');
  mkdirSync(data);
  mkdirSync(userData);
  setUserData(userData);
  return { root, data };
}

export interface SmokeDeps {
  root: string;
  window: { webContents: { executeJavaScript(code: string, userGesture?: boolean): Promise<unknown>; getURL(): string } };
  port(): number;
  windowCount(): number;
  /** The URLs that reached `shell.openExternal`'s stand-in: the smoke build never opens the system browser. */
  openedExternal: readonly string[];
  refusedNavigations(): number;
  stopTerminals(): Promise<{ ok: boolean; output: string }>;
  daemonRunning(): Promise<boolean>;
}

/** The one JSON line the run prints. */
export function emitSmoke(result: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ marker: smokeMarker, ...result })}\n`);
}

const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

async function until(check: () => Promise<boolean>, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  for (;;) {
    if (await check().catch(() => false)) return true;
    if (Date.now() > end) return false;
    await wait(250);
  }
}

/** Removes the temp folder of the run; a file Chromium still holds is left. */
export function cleanupSmoke(root: string): void {
  try { rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch { /* best effort */ }
}

/**
 * Waits for the page to report signed in (a session in `sessionStorage` and no `#code=` left in the address), tries to leave
 * 127.0.0.1 by `location.href` and by `window.open`, checks the window stayed, stops the daemon and the pty host, prints the JSON line,
 * and returns whether every check held. Terminals are never opened and no setting is changed.
 */
export async function runSmoke(deps: SmokeDeps): Promise<boolean> {
  const { window } = deps;
  const inject = (code: string) => window.webContents.executeJavaScript(code, true).catch(() => undefined);
  const onLoopback = () => window.webContents.getURL().startsWith(`http://127.0.0.1:${deps.port()}/`);
  const checks: Record<string, boolean> = {};
  let error: string | undefined;
  try {
    checks.signedIn = await until(async () => (await window.webContents.executeJavaScript(
      "Boolean(sessionStorage.getItem('xdev.session')) && location.hash === ''")) === true, 60_000);

    await inject("location.href = 'https://example.com/'");
    await wait(1500);
    checks.hrefStayed = onLoopback();
    checks.hrefRefused = deps.refusedNavigations() >= 1;
    // A navigation never goes to the system browser; only a link the page opens with window.open may.
    checks.hrefOpenedNothing = deps.openedExternal.length === 0;

    await inject("window.open('https://example.com/')");
    await wait(1000);
    checks.openStayed = onLoopback();
    checks.noNewWindow = deps.windowCount() === 1;
    checks.openedOnlyThatLink = deps.openedExternal.every(url => url === 'https://example.com/');
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught);
  }
  // The daemon is stopped whatever happened above.
  const stopped = await deps.stopTerminals();
  checks.stopped = stopped.ok && await until(async () => !(await deps.daemonRunning()), 15_000);
  const ok = error === undefined && Object.values(checks).every(Boolean);
  emitSmoke({
    ok, checks, url: window.webContents.getURL().replace(/#.*$/, ''), port: deps.port(), refusedNavigations: deps.refusedNavigations(),
    openedExternal: deps.openedExternal, ...(error ? { error } : {}), ...(stopped.ok ? {} : { stopOutput: stopped.output.slice(0, 500) })
  });
  cleanupSmoke(deps.root);
  return ok;
}
