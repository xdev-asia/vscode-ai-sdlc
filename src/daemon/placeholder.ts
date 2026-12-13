/**
 * A placeholder shell until the React page (another task) replaces it. It does only what part 3.10 asks of the shell:
 * trade the one-time code for the session secret, drop `#code=` from the address at once, keep the secret in
 * sessionStorage, prove the daemon before it sends the secret again, and open `/ws` with the subprotocols. No inline
 * script, so it runs under the shell's CSP.
 */

export const shellHtml = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>xDev AI</title>
<script src="/shell.js" defer></script>
</head>
<body>
<h1>xDev AI</h1>
<p id="status">Starting…</p>
</body>
</html>
`;

export const shellScript = `(function () {
  'use strict';
  var storageKey = 'xdev.session';
  var status = document.getElementById('status');
  var retry = 500;
  function say(text) { if (status) status.textContent = text; }
  function b64url(bytes) {
    var text = '';
    for (var i = 0; i < bytes.length; i++) text += String.fromCharCode(bytes[i]);
    return btoa(text).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
  }
  function session() {
    try { var s = JSON.parse(sessionStorage.getItem(storageKey) || 'null'); return s && s.id && s.secret ? s : null; } catch (e) { return null; }
  }
  async function trade(code) {
    var response = await fetch('/api/session', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: code }) });
    if (!response.ok) throw new Error('The code was not accepted. Run xdev-ai open again.');
    var answer = await response.json();
    sessionStorage.setItem(storageKey, JSON.stringify({ id: answer.id, secret: answer.secret }));
  }
  // The daemon proves it holds this session before the secret is sent again, so a program that took the port
  // after the daemon stopped never receives it.
  async function verifyDaemon(s) {
    var challenge = b64url(crypto.getRandomValues(new Uint8Array(32)));
    var response = await fetch('/api/session/verify', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: s.id, challenge: challenge }) });
    if (!response.ok) return false;
    var answer = await response.json();
    var subtle = crypto.subtle, encoder = new TextEncoder();
    var hash = await subtle.digest('SHA-256', encoder.encode(s.secret));
    var key = await subtle.importKey('raw', hash, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    var mac = await subtle.sign('HMAC', key, encoder.encode(['session', location.port, s.id, challenge].join('|')));
    return typeof answer.proof === 'string' && answer.proof === b64url(new Uint8Array(mac));
  }
  async function connect() {
    var s = session();
    if (!s) { say('Not signed in. Run xdev-ai open.'); return; }
    var proven = false;
    try { proven = await verifyDaemon(s); } catch (e) { proven = false; }
    if (!proven) {
      say('The program on this port could not prove it is your xDev AI daemon. The session was not sent. Run xdev-ai open.');
      return;
    }
    var socket = new WebSocket('ws://' + location.host + '/ws', ['xdev.v1', 'xdev.auth.' + s.secret]);
    socket.onopen = function () { retry = 500; say('Connected.'); };
    socket.onclose = function (event) {
      if (event.code === 4401) { sessionStorage.removeItem(storageKey); say('Signed out. Run xdev-ai open.'); return; }
      say('Reconnecting…');
      setTimeout(connect, retry);
      retry = Math.min(retry * 2, 10000);
    };
  }
  async function start() {
    var match = /^#code=([A-Za-z0-9_-]+)$/.exec(location.hash);
    if (match) {
      history.replaceState(null, '', location.pathname + location.search);
      try { await trade(match[1]); } catch (e) { say(e.message); return; }
    }
    await connect();
  }
  window.xdevShell = { start: start, connect: connect, verifyDaemon: verifyDaemon };
  start();
})();
`;

/** The page of a view frame: static, no data. Phase 2 fills it with the reused view. */
export function viewHtml(name: string, nonce: string): string {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>${name}</title></head>
<body><p>The ${name} view comes in phase 2.</p><script nonce="${nonce}"></script></body>
</html>
`;
}
