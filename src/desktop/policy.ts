/**
 * What the desktop window may load, open, and ask for (docs/specs/2026-12-15-desktop-app-design.md, section 4, *Window security*).
 * Pure: no `electron` import, so `node --test` drives it. The window code (the next plan, `desktop/src/main.ts`) calls these.
 *
 * The window code must hook **`will-frame-navigate`**, not `will-navigate`: in the spike (spec section 10, result 3) a main-frame
 * navigation by `location.href` did not fire `will-navigate` on any OS, while `will-frame-navigate` fired for the main frame and
 * for sandboxed subframes, and `preventDefault` there kept the page on 127.0.0.1. The navigation events call `allowedNavigation`.
 * It also keeps the `webRequest` filter, which calls `allowedRequest` for every request, and a `setWindowOpenHandler` that always
 * denies.
 */

export interface UrlPolicyContext {
  /** The daemon's port P, read when the policy is asked, not cached: a restart on another port changes it. */
  port: number;
  /**
   * The live pty host's port Q (from ptyhost.json, through `findPtyHost`), or undefined when none runs. Called on each check of a
   * `/term/` socket, never cached, since Q changes when the pty host restarts (D1: a stale Q is refused).
   */
  ptyPort(): number | undefined;
}

const defaultPorts: Record<string, number> = { 'http:': 80, 'ws:': 80 };

function portOf(url: URL): number {
  return url.port === '' ? (defaultPorts[url.protocol] ?? 0) : Number(url.port);
}

/**
 * Who asks: `request` is the `webRequest` filter (every request, frames included); `navigation` is `will-frame-navigate`,
 * `will-navigate`, and `will-redirect`. A navigation never goes to `data:`: an SVG or HTML document there could run script, and
 * Chromium's block of top-level `data:` navigation does not cover a subframe **[Inference]**.
 */
export type UrlUse = 'request' | 'navigation';

/** The `data:` images a request may load: raster types only. `image/svg+xml` can carry script, so it is refused. */
const rasterDataUrl = /^data:image\/(?:png|jpeg|gif|webp)[;,]/i;

/**
 * Whether the window may make a request to, or navigate to, `url`: only `http://127.0.0.1:P/…`, `ws://127.0.0.1:P/ws`,
 * `ws://127.0.0.1:Q/term/…`, and, for a request only, `data:` raster images (png, jpeg, gif, webp). `localhost`, another port,
 * `https:`, a user name in the address, `file:`, `javascript:`, `data:image/svg+xml`, any other `data:`, and any `data:` navigation
 * are refused. When `ptyPort()` throws (ptyhost.json cannot be read), a `/term/` URL is refused.
 */
export function allowedUrl(url: string, context: UrlPolicyContext, use: UrlUse): boolean {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return false; }
  if (parsed.protocol === 'data:') return use === 'request' && rasterDataUrl.test(url.trim());
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'ws:') return false;
  // `http://127.0.0.1:P@evil.example/` parses with host evil.example; any user name or password is refused as well.
  if (parsed.hostname !== '127.0.0.1' || parsed.username !== '' || parsed.password !== '') return false;
  const port = portOf(parsed);
  if (parsed.protocol === 'http:') return port === context.port;
  if (port === context.port && parsed.pathname === '/ws') return true;
  if (parsed.pathname.startsWith('/term/') && parsed.pathname.length > '/term/'.length) {
    let live: number | undefined;
    try { live = context.ptyPort(); } catch { return false; }
    return live !== undefined && port === live;
  }
  return false;
}

/** For the `webRequest` filter: `allowedUrl(url, context, 'request')`. */
export function allowedRequest(url: string, context: UrlPolicyContext): boolean {
  return allowedUrl(url, context, 'request');
}

/** For `will-frame-navigate`, `will-navigate`, and `will-redirect`: `allowedUrl(url, context, 'navigation')`; never `data:`. */
export function allowedNavigation(url: string, context: UrlPolicyContext): boolean {
  return allowedUrl(url, context, 'navigation');
}

/** Whether a link may go to the system browser (`shell.openExternal`): `http:` and `https:` only; terminal output is untrusted. */
export function externalUrl(url: string): boolean {
  try {
    const { protocol } = new URL(url);
    return protocol === 'http:' || protocol === 'https:';
  } catch { return false; }
}

/**
 * The permission names of Electron's permission handlers that the window knows about. **[Unverified]** The names are from memory
 * of Electron's documentation for `setPermissionRequestHandler` and `setPermissionCheckHandler`, not checked against the Electron
 * in use; the next plan checks them. `permissionAllowed` refuses a name that is not in this list as well.
 */
export const electronPermissions: readonly string[] = [
  'clipboard-read', 'clipboard-sanitized-write', 'display-capture', 'fullscreen', 'geolocation', 'idle-detection', 'media',
  'mediaKeySystem', 'midi', 'midiSysex', 'notifications', 'pointerLock', 'keyboardLock', 'openExternal', 'speaker-selection',
  'storage-access', 'top-level-storage-access', 'window-management', 'unknown', 'fileSystem', 'hid', 'serial', 'usb',
  'clipboard-write', 'deprecated-sync-clipboard-read'
];

/**
 * The permissions the window grants. None: whether copy and paste from the page need one is check D11, which a person does at the
 * window and the spike did not (spec section 10, result 4). When D11 shows `clipboard-sanitized-write` is needed, add it here
 * and to the test. **[Unverified]**
 */
export const allowedPermissions: ReadonlySet<string> = new Set<string>();

/** For `setPermissionRequestHandler` and `setPermissionCheckHandler`: refuses every permission the table does not allow. */
export function permissionAllowed(permission: string): boolean {
  return allowedPermissions.has(permission);
}
