/**
 * What a reused webview page gets from VS Code, for the same page in a sandboxed frame of the daemon's page
 * (docs/specs/2026-12-18-standalone-phase-2-plan.md, part 7.1): `acquireVsCodeApi`, the messages of the host, the state it kept, and the theme.
 * It is an inline script with the nonce of the page and runs before the scripts of the view. The frame has an opaque origin, so '*' is
 * the only target that reaches its parent; the parent checks which window a message came from.
 */
export const viewThemePath = '/media/xdev-view-theme.css';

/** A kept state longer than this many characters of JSON is dropped: it travels in the fragment of the frame's address. The view reads it as `stateLimit`. */
export const viewStateLimit = 4096;

/** The page hands over the theme and the kept state in the fragment: the views read `getState()` while they load, before any message. */
export const viewBridge = `(() => {
  const start = new URLSearchParams(location.hash.slice(1));
  let state;
  try { state = JSON.parse(start.get('state') || 'null') || undefined; } catch { /* starts without a state */ }
  const paint = theme => { document.documentElement.dataset.theme = theme === 'light' ? 'light' : 'dark'; };
  paint(start.get('theme'));
  const send = message => window.parent.postMessage(message, '*');
  const api = Object.freeze({
    postMessage: message => send({ xdev: 'view', message }),
    getState: () => state,
    stateLimit: ${viewStateLimit},
    setState(value) { state = value; send({ xdev: 'state', state: value }); return value; }
  });
  let taken = false;
  window.acquireVsCodeApi = () => {
    if (taken) throw new Error('An instance of the VS Code API has already been acquired');
    taken = true;
    return api;
  };
  window.addEventListener('message', event => {
    // The event this script makes itself, below, goes on to the view.
    if (!event.isTrusted) return;
    event.stopImmediatePropagation();
    if (event.source !== window.parent || !event.data) return;
    if (event.data.xdev === 'theme') paint(event.data.theme);
    if (event.data.xdev === 'message') window.dispatchEvent(new MessageEvent('message', { data: event.data.message }));
  });
})();`;

export function viewPrelude(nonce: string): string {
  return `<link rel="stylesheet" href="${viewThemePath}">
  <script nonce="${nonce}">${viewBridge}</script>`;
}
