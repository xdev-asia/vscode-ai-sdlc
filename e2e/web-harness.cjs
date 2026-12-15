// Runs the built page (dist/daemon/web/app.js) in jsdom against a real daemon, for test/daemon-web-page.test.cjs and
// test/daemon-web-terminals.test.cjs. jsdom has no layout, no canvas and no WebSocket: `fetch` goes to the daemon over node:http, and a
// socket is either a stand-in that only records what the page asks for, or (`realSockets`) a `ws` client that sends the page's origin as
// a browser does.
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { request } = require('node:http');
const { join } = require('node:path');
const { webcrypto } = require('node:crypto');
const { JSDOM } = require('jsdom');
const { WebSocket: WsClient } = require('ws');
const { shellHtml } = require('../dist/daemon/web-shell.js');

const bundle = () => readFileSync(join(__dirname, '..', 'dist', 'daemon', 'web', 'app.js'), 'utf8');

function call(port, method, path, headers, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : String(body);
    const req = request({
      // No keep-alive connection: the daemon closes an idle one after 5 s, and a request that picks it then is reset.
      host: '127.0.0.1', port, path, method, agent: false,
      headers: { Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port}`, ...headers, ...(data === undefined ? {} : { 'Content-Length': Buffer.byteLength(data) }) }
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => { const text = Buffer.concat(chunks).toString('utf8'); resolve({ ok: res.statusCode < 300, status: res.statusCode, json: async () => JSON.parse(text) }); });
    });
    req.on('error', reject);
    req.end(data);
  });
}

function loadPage(url, port, { realSockets = false, userAgent } = {}) {
  const dom = new JSDOM(shellHtml, { url, runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  const sockets = [], errors = [];
  Object.defineProperty(window, 'crypto', { value: webcrypto });
  // The desktop app's marker (`XDevAIDesktop/<version>`) is read from navigator.userAgent; jsdom's own is kept when none is given.
  if (userAgent !== undefined) Object.defineProperty(window.navigator, 'userAgent', { value: userAgent });
  window.TextEncoder = TextEncoder;
  window.matchMedia = query => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  window.ResizeObserver = class { observe() {} disconnect() {} unobserve() {} };
  window.Element.prototype.scrollIntoView = () => {};
  // jsdom has no canvas and prints "Not implemented" for each call; libraries probe it.
  window.HTMLCanvasElement.prototype.getContext = () => null;
  window.fetch = (path, init = {}) => call(port, init.method ?? 'GET', path, init.headers ?? {}, init.body);
  window.WebSocket = realSockets
    ? class {
      static OPEN = 1;
      constructor(address, protocols) {
        this.address = address; this.protocols = protocols; sockets.push(this);
        this.ws = new WsClient(address, protocols, { origin: `http://127.0.0.1:${port}`, perMessageDeflate: false });
        this.ws.on('open', () => this.onopen?.({}));
        this.ws.on('message', (data, binary) => {
          const bytes = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
          this.onmessage?.({ data: binary ? bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) : bytes.toString('utf8') });
        });
        this.ws.on('close', code => this.onclose?.({ code }));
        this.ws.on('unexpected-response', (_request, response) => { this.refused = response.statusCode; });
        this.ws.on('error', () => undefined);
      }
      get readyState() { return this.ws.readyState; }
      send(data) { this.ws.send(data); }
      close() { try { this.ws.close(); } catch { /* already closed */ } }
    }
    : class {
      static OPEN = 1;
      constructor(address, protocols) { this.address = address; this.protocols = protocols; sockets.push(this); }
      close() {}
    };
  window.addEventListener('error', event => errors.push(event.error ?? event.message));
  window.eval(bundle());
  const text = () => window.document.body.textContent.replace(/\s+/g, ' ');
  const find = (selector, label, root = window.document) => [...root.querySelectorAll(selector)].find(el => el.textContent.replace(/\s+/g, ' ').trim() === label);
  return {
    window, sockets, errors, text,
    button: (label, root) => find('button', label, root),
    click(element) { assert.ok(element, 'the element to click exists'); element.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true })); },
    type(input, value) {
      assert.ok(input, 'the input exists');
      Object.getOwnPropertyDescriptor(input instanceof window.HTMLTextAreaElement ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype, 'value').set.call(input, value);
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
    },
    dialog: () => window.document.querySelector('[role="dialog"], [role="alertdialog"]'),
    close() { for (const socket of sockets) socket.close?.(); window.close(); }
  };
}

async function until(check, what, ms = 20_000) {
  const end = Date.now() + ms;
  let last;
  for (;;) {
    try { const value = check(); if (value) return value; } catch (error) { last = error; }
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}${last ? `: ${last.message}` : ''}`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

/**
 * A one-time code, as `xdev-ai open` gets it. `provenRequest` shares node's keep-alive agent, and the daemon closes a connection that
 * was idle for 5 s: a request that picks that connection just then is reset (ECONNRESET). A new connection answers, so it asks once more.
 */
async function codeFor(port, key) {
  const { provenRequest } = require('../dist/daemon/cli.js');
  for (let attempt = 0; ; attempt++) {
    try { return (await provenRequest(port, key, 'code', 30_000)).code; } catch (error) { if (attempt > 0 || error?.code !== 'ECONNRESET') throw error; }
  }
}

module.exports = { loadPage, until, codeFor };
