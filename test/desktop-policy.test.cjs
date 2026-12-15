const assert = require('node:assert/strict');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test, describe } = require('node:test');
const { allowedUrl, allowedRequest, allowedNavigation, externalUrl, electronPermissions, allowedPermissions, permissionAllowed } = require('../dist/desktop/policy.js');
const { findPtyHost } = require('../dist/daemon/pty-client.js');

// The navigation, link, and permission policy of the desktop window (desktop spec section 4; checks D1, D2, D3).

const P = 8790, Q = 41234;
const context = { port: P, ptyPort: () => Q };

describe('allowedUrl (D1)', () => {
  const accepted = [
    `http://127.0.0.1:${P}/`,
    `http://127.0.0.1:${P}`,
    `http://127.0.0.1:${P}/web/app.js`,
    `http://127.0.0.1:${P}/view/abc?x=1#y`,
    `http://127.0.0.1:${P}/#code=${'A'.repeat(43)}`,
    `ws://127.0.0.1:${P}/ws`,
    `ws://127.0.0.1:${Q}/term/x`,
    `ws://127.0.0.1:${Q}/term/abc-123?cols=80`,
  ];
  // Raster data images: a request may load them, a navigation may not go to them.
  const rasterData = [
    'data:image/png;base64,iVBORw0KGgo=',
    'data:image/jpeg;base64,/9j/4AAQ',
    'data:image/gif;base64,R0lGODlh',
    'data:image/webp;base64,UklGRg==',
    'DATA:IMAGE/PNG;base64,iVBORw0KGgo=',
    'data:image/png,x',
  ];
  const refused = [
    `http://localhost:${P}/`,
    `http://127.0.0.1:${P + 1}/`,
    `http://127.0.0.1/`,
    `https://127.0.0.1:${P}/`,
    `http://127.0.0.1.evil.example/`,
    `http://127.0.0.1.evil.example:${P}/`,
    `http://127.0.0.1:${P}@evil.example/`,
    `http://user@127.0.0.1:${P}/`,
    `http://user:pass@127.0.0.1:${P}/`,
    `http://evil.example/?http://127.0.0.1:${P}/`,
    `http://[::1]:${P}/`,
    `http://0.0.0.0:${P}/`,
    `ws://localhost:${P}/ws`,
    `wss://127.0.0.1:${P}/ws`,
    `ws://127.0.0.1:${P}/other`,
    `ws://127.0.0.1:${P}/term/x`,
    `ws://127.0.0.1:${Q}/ws`,
    `ws://127.0.0.1:${Q}/term/`,
    `ws://127.0.0.1:${Q}/term/../ws`,
    `ws://127.0.0.1:${Q + 1}/term/x`,
    `http://127.0.0.1:${Q}/term/x`,
    'file:///etc/passwd',
    'file:///C:/Windows/win.ini',
    'javascript:alert(1)',
    ' javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'data:application/javascript,alert(1)',
    'data:image',
    'data:image/svg+xml,%3Csvg%2F%3E',
    'data:image/svg+xml;base64,PHN2Zy8+',
    'data:image/SVG+XML,%3Csvg%2F%3E',
    'data:image/pngx;base64,AA==',
    'data:image/x-icon;base64,AA==',
    'data:image/bmp;base64,Qk0=',
    'blob:http://127.0.0.1:8790/x',
    'ftp://127.0.0.1/',
    'about:blank',
    '',
    'not a url',
  ];
  for (const url of accepted) {
    test(`accepts ${url.slice(0, 60)} as a request and as a navigation`, () => {
      assert.equal(allowedRequest(url, context), true);
      assert.equal(allowedNavigation(url, context), true);
    });
  }
  for (const url of rasterData) {
    test(`accepts ${url.slice(0, 60)} as a request only, never as a navigation`, () => {
      assert.equal(allowedRequest(url, context), true);
      assert.equal(allowedUrl(url, context, 'request'), true);
      assert.equal(allowedNavigation(url, context), false);
      assert.equal(allowedUrl(url, context, 'navigation'), false);
    });
  }
  for (const url of refused) {
    test(`refuses ${JSON.stringify(url.slice(0, 60))} as a request and as a navigation`, () => {
      assert.equal(allowedRequest(url, context), false);
      assert.equal(allowedNavigation(url, context), false);
    });
  }

  test('no data: navigation at all, image or not', () => {
    for (const url of [...rasterData, 'data:image/svg+xml,%3Csvg%2F%3E', 'data:text/html,x', 'data:,x']) assert.equal(allowedNavigation(url, context), false, url);
  });

  test('a pty host that is not running allows no /term/ socket', () => {
    assert.equal(allowedRequest(`ws://127.0.0.1:${Q}/term/x`, { port: P, ptyPort: () => undefined }), false);
    assert.equal(allowedRequest(`ws://127.0.0.1:${P}/ws`, { port: P, ptyPort: () => undefined }), true);
  });

  test('ptyPort() that throws refuses the /term/ socket and does not throw; the daemon port is still allowed', () => {
    const broken = { port: P, ptyPort: () => { throw new Error('ptyhost.json could not be read'); } };
    for (const use of ['request', 'navigation']) {
      assert.equal(allowedUrl(`ws://127.0.0.1:${Q}/term/x`, broken, use), false);
      assert.equal(allowedUrl(`ws://127.0.0.1:${P}/ws`, broken, use), true);
      assert.equal(allowedUrl(`http://127.0.0.1:${P}/`, broken, use), true);
    }
  });

  test('the daemon port is read at each call, not at start', () => {
    let port = P;
    const live = { get port() { return port; }, ptyPort: () => Q };
    assert.equal(allowedNavigation(`http://127.0.0.1:${P}/`, live), true);
    port = 9000;
    assert.equal(allowedNavigation(`http://127.0.0.1:${P}/`, live), false);
    assert.equal(allowedNavigation('http://127.0.0.1:9000/', live), true);
  });

  test('stale Q: after ptyhost.json names another port, the old one is refused and the new one allowed, with no restart of the policy', () => {
    const data = mkdtempSync(join(tmpdir(), 'xdev-policy-'));
    try {
      const write = port => writeFileSync(join(data, 'ptyhost.json'), JSON.stringify({ pid: process.pid, port }));
      const live = { port: P, ptyPort: () => findPtyHost(data)?.port };
      const Q1 = 41001, Q2 = 41002;
      write(Q1);
      assert.equal(allowedRequest(`ws://127.0.0.1:${Q1}/term/x`, live), true);
      assert.equal(allowedRequest(`ws://127.0.0.1:${Q2}/term/x`, live), false);
      write(Q2);
      assert.equal(allowedRequest(`ws://127.0.0.1:${Q1}/term/x`, live), false);
      assert.equal(allowedRequest(`ws://127.0.0.1:${Q2}/term/x`, live), true);
    } finally {
      rmSync(data, { recursive: true, force: true });
    }
  });
});

describe('externalUrl (D2)', () => {
  test('http and https only', () => {
    for (const url of ['http://example.com/', 'https://example.com/a?b#c', 'HTTPS://EXAMPLE.COM/']) assert.equal(externalUrl(url), true, url);
    for (const url of ['file:///etc/passwd', 'javascript:alert(1)', 'data:text/html,x', 'ftp://example.com/', 'vscode://x', 'ssh://host', 'mailto:a@b.c', 'ws://example.com/', 'about:blank', '', 'example.com', 'C:\\Windows\\System32\\calc.exe']) {
      assert.equal(externalUrl(url), false, url);
    }
  });
});

describe('permissions (D3)', () => {
  test('every permission of the list is refused, and so is a name that is not in it', () => {
    assert.ok(electronPermissions.length > 10);
    assert.equal(allowedPermissions.size, 0, 'the table allows none until check D11 shows copy needs one');
    for (const name of [...electronPermissions, 'something-new', '']) assert.equal(permissionAllowed(name), false, name);
    for (const name of ['media', 'geolocation', 'notifications', 'clipboard-read']) assert.ok(electronPermissions.includes(name), name);
  });

  const typesFile = join(__dirname, '..', 'desktop', 'node_modules', 'electron', 'electron.d.ts');
  test('the list is the permission type of electron.d.ts', { skip: !require('node:fs').existsSync(typesFile) && 'desktop/node_modules is not installed' }, () => {
    const source = require('node:fs').readFileSync(typesFile, 'utf8').replace(/\r\n/g, '\n');
    const line = source.split('\n').find(text => text.includes('setPermissionCheckHandler(handler: (('));
    assert.ok(line, 'the declaration of setPermissionCheckHandler was found');
    const names = [...line.matchAll(/'([A-Za-z-]+)'/g)].map(match => match[1]);
    assert.deepEqual([...electronPermissions].sort(), [...new Set(names)].sort());
  });

  test('every permission the table allows is a name of the list', () => {
    for (const name of allowedPermissions) assert.ok(electronPermissions.includes(name), name);
  });
});

describe('downloads and refusal counting', () => {
  const { downloadFileName, createRefusalCounter } = require('../dist/desktop/policy.js');

  test('downloadFileName keeps a plain name and drops folders, bad characters, and leading dots', () => {
    assert.equal(downloadFileName('accounts.json'), 'accounts.json');
    assert.equal(downloadFileName('..\\..\\evil\\a.json'), 'a.json');
    assert.equal(downloadFileName('/etc/passwd'), 'passwd');
    assert.equal(downloadFileName('a<b>:c|d?.txt'), 'a_b__c_d_.txt');
    assert.equal(downloadFileName('.bashrc'), 'bashrc');
    assert.equal(downloadFileName(''), 'download');
    assert.equal(downloadFileName('...'), 'download');
    assert.equal(downloadFileName('x'.repeat(300)).length, 120);
  });

  test('the refusal counter counts one navigation once, and a later one again', () => {
    const counter = createRefusalCounter(1000);
    counter.note('https://example.com/', 10);
    counter.note('https://example.com/', 20);
    counter.note('https://example.com/', 30);
    assert.equal(counter.count(), 1);
    counter.note('https://other.example/', 40);
    assert.equal(counter.count(), 2);
    counter.note('https://other.example/', 2000);
    assert.equal(counter.count(), 3);
  });
});

test('policy.ts imports no electron', () => {
  const source = require('node:fs').readFileSync(join(__dirname, '..', 'src', 'desktop', 'policy.ts'), 'utf8').replace(/\r\n/g, '\n');
  assert.doesNotMatch(source, /from\s+['"]electron['"]|require\(['"]electron['"]\)/);
});
