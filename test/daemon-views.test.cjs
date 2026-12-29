// The view frames of the daemon's page: their HTML, the bridge that stands in for the webview API of VS Code, and the theme sheet.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { JSDOM } = require('jsdom');
const { squadPage } = require('../dist/squad-html.js');
const { kanbanPage } = require('../dist/kanban.js');
const { viewPage } = require('../dist/daemon/views.js');
const { viewStateLimit } = require('../dist/daemon/view-bridge.js');
const { open } = require('./daemon-page.cjs');

const scripts = { squad: ['squad-chat.js', 'squad-workspace.js', 'squad.js'], board: ['kanban.js'] };

test('/view/squad and /view/board are sandboxed, and the bridge and the theme come before the view', { timeout: 60_000 }, async t => {
  const { daemon } = await open(t);
  for (const [name, files] of Object.entries(scripts)) {
    const response = await fetch(`http://127.0.0.1:${daemon.port}/view/${name}`);
    const html = await response.text();
    const csp = response.headers.get('content-security-policy');
    assert.match(csp, /^sandbox allow-scripts allow-forms; default-src 'none'; form-action 'none';/);
    const nonce = /'nonce-([^']+)'/.exec(csp)[1];
    assert.equal(html.match(/<script/g).length, files.length + 1);
    assert.equal(html.split(`<script nonce="${nonce}"`).length, files.length + 2, 'every script has the nonce of the header');
    const places = ['/media/xdev-view-theme.css', 'acquireVsCodeApi', name === 'squad' ? '/media/squad.css' : '/media/kanban.css', ...files.map(file => `/media/${file}"`)].map(text => html.indexOf(text));
    assert.ok(places.every((place, index) => place > (places[index - 1] ?? 0)), `${name}: ${places}`);
  }
  const sheet = await fetch(`http://127.0.0.1:${daemon.port}/media/xdev-view-theme.css`);
  assert.deepEqual([sheet.status, sheet.headers.get('content-type')], [200, 'text/css; charset=utf-8']);
});

test('without a prelude the pages are the ones of the extension', () => {
  const given = { cspSource: 'vscode:', nonce: 'n', script: 'a.js', chatScript: 'b.js', workspaceScript: 'c.js', style: 'a.css' };
  for (const page of [squadPage, kanbanPage]) {
    const html = page(given);
    assert.match(html, /script-src 'nonce-n'">\n {2}<link rel="stylesheet" href="a\.css">/);
    assert.equal(page({ ...given, prelude: '<!--p-->' }).replace('\n  <!--p-->', ''), html);
    assert.doesNotMatch(html, /undefined|xdev-view-theme/);
  }
});

/** The page of a frame with its inline scripts run; its scripts under /media/ are not loaded. */
function frame(hash) {
  const { window } = new JSDOM(viewPage('squad', 8790, 'n'), { url: `http://127.0.0.1:8790/view/squad${hash}`, runScripts: 'dangerously' });
  return window;
}

test('the bridge gives the API once, with the state and the theme of the address', () => {
  const window = frame(`#${new URLSearchParams({ theme: 'light', state: '{"view":"mcp"}' })}`);
  assert.equal(window.document.documentElement.dataset.theme, 'light');
  const api = window.acquireVsCodeApi();
  assert.equal(api.getState().view, 'mcp');
  assert.deepEqual(api.setState({ view: 'chat' }), { view: 'chat' });
  assert.equal(api.getState().view, 'chat');
  assert.equal(api.stateLimit, viewStateLimit, 'the view knows what the page keeps');
  assert.throws(() => window.acquireVsCodeApi(), /already been acquired/);
  window.close();
  for (const hash of ['', '#state=%7Bbroken&theme=other']) {
    const plain = frame(hash);
    assert.deepEqual([plain.document.documentElement.dataset.theme, plain.acquireVsCodeApi().getState()], ['dark', undefined]);
    plain.close();
  }
});
