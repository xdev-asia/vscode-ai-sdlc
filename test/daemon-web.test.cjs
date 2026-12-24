const assert = require('node:assert/strict');
const { existsSync, mkdtempSync, readFileSync, rmSync, statSync } = require('node:fs');
const { request } = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test, describe, before, after } = require('node:test');
const { startDaemon } = require('../dist/daemon/main.js');
const { shellCsp } = require('../dist/daemon/http.js');
const { shellHtml, webAssets } = require('../dist/daemon/web-shell.js');
const { DaemonSettings } = require('../dist/daemon/settings.js');
const { pasteText, streamSubprotocol: hostStream, ticketSubprotocolPrefix: hostPrefix, ticketFromProtocols, terminalPathPrefix } = require('../dist/daemon/pty-protocol.js');
const { terminalProviders } = require('../dist/terminal-profiles.js');
const { endOfPaste, maxPasteBytes, sanitizePaste } = require('../dist/daemon/web/paste.js');
const { quotaBars, quotaTone, duration } = require('../dist/daemon/web/quota.js');
const form = require('../dist/daemon/web/settings-form.js');
const stream = require('../dist/daemon/web/terminal-stream.js');
const { providers } = require('../dist/daemon/web/api-types.js');

// The daemon's page (spec docs/specs/2026-12-12-standalone-web-design.md parts 3.3, 3.4, 3.5, 3.10): the logic that lives outside the
// React components, and the page the daemon serves.

describe('paste (part 3.5)', () => {
  test('removes ESC [ 2 0 1 ~ from the text and keeps the rest', () => {
    assert.deepEqual(sanitizePaste(`ls${endOfPaste} -la\r\nrm -rf x`), { ok: true, text: 'ls -la\r\nrm -rf x' });
    assert.deepEqual(sanitizePaste('\x1b[200~kept\x1b[0m'), { ok: true, text: '\x1b[200~kept\x1b[0m' }, 'other escapes are not its business');
    assert.deepEqual(sanitizePaste(''), { ok: true, text: '' });
  });

  test('a mark made by the removal of another is removed too', () => {
    assert.deepEqual(sanitizePaste('a\x1b[2\x1b[201~01~b'), { ok: true, text: 'ab' });
    assert.deepEqual(sanitizePaste(`\x1b[\x1b[2\x1b[201~01~201~`), { ok: true, text: '' });
  });

  test('review 8: the 8-bit form (U+009B 2 0 1 ~) is removed too, alone or joined with the 7-bit one', () => {
    assert.deepEqual(sanitizePaste('ls\u009b201~ -la'), { ok: true, text: 'ls -la' });
    assert.deepEqual(sanitizePaste('a\u009b2\u009b201~01~b'), { ok: true, text: 'ab' });
    assert.deepEqual(sanitizePaste('a\x1b[2\u009b201~01~b\u009b201~'), { ok: true, text: 'ab' }, 'a mark made of the pieces of both forms');
    assert.deepEqual(sanitizePaste('\u009b200~kept'), { ok: true, text: '\u009b200~kept' });
  });

  test('refuses a paste over 1 MB with a message, by bytes and not by characters', () => {
    assert.equal(sanitizePaste('x'.repeat(maxPasteBytes)).ok, true);
    const over = sanitizePaste('x'.repeat(maxPasteBytes + 1));
    assert.equal(over.ok, false);
    assert.match(over.reason, /1 MB/);
    // 400,000 characters of 3 bytes each: few characters, more than 1 MB.
    assert.equal(sanitizePaste('€'.repeat(400_000)).ok, false);
    assert.equal(sanitizePaste('€'.repeat(300_000)).ok, true);
  });

  test('the size is measured after the marks are removed', () => {
    assert.equal(sanitizePaste('x'.repeat(maxPasteBytes) + endOfPaste.repeat(10)).ok, true);
  });

  test('gives the same answer as the pty host\'s rule on the same text', () => {
    for (const text of ['plain', `a${endOfPaste}b`, '€'.repeat(400_000), 'x'.repeat(maxPasteBytes + 1)]) {
      const mine = sanitizePaste(text), theirs = pasteText(text);
      assert.equal(mine.ok, theirs.ok);
      if (mine.ok) assert.equal(mine.text, theirs.text);
    }
  });
});

describe('quota bars (part 3.6)', () => {
  const now = Date.UTC(2026, 11, 15, 12, 0, 0);

  test('shows each window as a percentage, the 5-hour window first, with the tone of the extension\'s marks', () => {
    const view = quotaBars({ plan: 'Max', windows: [
      { label: '7d', used: 35.04, resetsAt: now + (3 * 24 + 4) * 3_600_000 },
      { label: '5h', used: 72.5, resetsAt: now + 130 * 60_000 },
    ] }, now);
    assert.equal(view.state, 'ok');
    assert.equal(view.plan, 'Max');
    assert.deepEqual(view.bars, [
      { label: '5h', used: 72.5, tone: 'warn', full: false, valueText: '72.5% used', reset: 'resets in 2 h 10 min' },
      { label: 'Week', used: 35, tone: 'ok', full: false, valueText: '35% used', reset: 'resets in 3 d 4 h' },
    ]);
  });

  test('a full window says so and when it is available again; a value over 100 fills the bar and no more', () => {
    const [bar] = quotaBars({ windows: [{ label: '5h', used: 130, resetsAt: now + 45 * 60_000 }] }, now).bars;
    assert.deepEqual(bar, { label: '5h', used: 100, tone: 'danger', full: true, valueText: 'Full', reset: 'available again in 45 min' });
  });

  test('tones switch at 70 and 90', () => {
    assert.deepEqual([0, 69.9, 70, 89.9, 90, 100].map(quotaTone), ['ok', 'ok', 'warn', 'warn', 'danger', 'danger']);
  });

  test('a window without a reset time, or already reset, has no countdown', () => {
    assert.equal(quotaBars({ windows: [{ label: '7d', used: 1 }] }, now).bars[0].reset, '');
    assert.equal(quotaBars({ windows: [{ label: '7d', used: 1, resetsAt: now - 1 }] }, now).bars[0].reset, 'reset');
  });

  test('a window that a reading lacks has reset: it stays in view at 0%, as in the extension\'s tree', () => {
    const idle = label => ({ label, used: 0, tone: 'ok', full: false, valueText: '0% used', reset: 'reset · starts with next use' });
    const week = { label: '7d', used: 45, resetsAt: now + 45 * 60_000 };
    assert.deepEqual(quotaBars({ observedAt: now - 6 * 3_600_000, windows: [week] }, now).bars,
      [idle('5h'), { label: 'Week', used: 45, tone: 'ok', full: false, valueText: '45% used', reset: 'resets in 45 min' }]);
    assert.deepEqual(quotaBars({ observedAt: now - 8 * 86_400_000, windows: [] }, now), { state: 'ok', bars: [idle('5h'), idle('Week')] });
    assert.equal(quotaBars({ observedAt: now - 8 * 86_400_000, windows: [], signedOut: true }, now).state, 'signedOut');
  });

  test('no reading, signed out, and unavailable are states of their own', () => {
    assert.equal(quotaBars(undefined, now).state, 'none');
    assert.equal(quotaBars({ windows: [] }, now).state, 'none');
    assert.equal(quotaBars({ windows: [], signedOut: true }, now).state, 'signedOut');
    assert.equal(quotaBars({ windows: [], unavailable: true }, now).state, 'unavailable');
    assert.equal(quotaBars({ windows: [{ label: '5h', used: 10 }], signedOut: true }, now).state, 'ok', 'a reading wins over a stale flag');
  });

  test('durations', () => {
    assert.deepEqual([0, 59_999, 60_000, 3_600_000, 3_660_000, 86_400_000, 90_000_000].map(duration),
      ['under 1 min', 'under 1 min', '1 min', '1 h', '1 h 1 min', '1 d', '1 d 1 h']);
  });
});

describe('settings form (part 3.7)', () => {
  const view = (schema) => ({ key: 'xdevAi.x', scope: 'window', locked: false, ...schema });

  test('a field per schema type', () => {
    const kinds = [
      [{ type: 'boolean' }, 'boolean'], [{ type: 'string', enum: ['a', 'b'] }, 'enum'], [{ type: 'integer' }, 'integer'], [{ type: 'number' }, 'number'],
      [{ type: 'string' }, 'string'], [{ type: ['string', 'null'] }, 'string'], [{ type: 'array' }, 'json'], [{ type: 'object' }, 'json'],
      [{ type: ['string', 'number'] }, 'json'], [{}, 'json'],
    ];
    for (const [schema, kind] of kinds) assert.equal(form.fieldKind(schema), kind, JSON.stringify(schema));
  });

  test('numbers are checked against their range and whole-ness, with a message that says what to enter', () => {
    const integer = view({ type: 'integer', minimum: 500, maximum: 50000 });
    assert.deepEqual(form.parseSettingInput(integer, ' 5000 '), { ok: true, value: 5000 });
    for (const text of ['', 'abc', '12.5', '499', '50001', 'NaN', 'Infinity']) {
      const answer = form.parseSettingInput(integer, text);
      assert.equal(answer.ok, false, text);
      assert.equal(answer.error, 'Enter a whole number from 500 to 50000.');
    }
    assert.deepEqual(form.parseSettingInput(view({ type: 'number' }), '0.25'), { ok: true, value: 0.25 });
    assert.equal(form.parseSettingInput(view({ type: 'number', minimum: 1 }), '0').error, 'Enter a number of 1 or more.');
    assert.equal(form.parseSettingInput(view({ type: 'number', maximum: 9 }), 'x').error, 'Enter a number of 9 or less.');
  });

  test('a switch gives a boolean, a select gives the listed value as it was written, text stays text', () => {
    assert.deepEqual(form.parseSettingInput(view({ type: 'boolean' }), true), { ok: true, value: true });
    assert.equal(form.parseSettingInput(view({ type: 'boolean' }), 'true').ok, false);
    const mixed = view({ enum: ['plain', 3, true] });
    assert.deepEqual(form.parseSettingInput(mixed, '3'), { ok: true, value: 3 });
    assert.deepEqual(form.parseSettingInput(mixed, 'true'), { ok: true, value: true });
    assert.deepEqual(form.parseSettingInput(mixed, 'plain'), { ok: true, value: 'plain' });
    assert.equal(form.parseSettingInput(mixed, 'other').ok, false);
    assert.deepEqual(form.parseSettingInput(view({ type: 'string' }), '  keep spaces '), { ok: true, value: '  keep spaces ' });
  });

  test('JSON fields take JSON of the schema\'s shape', () => {
    const list = view({ type: 'array' });
    assert.deepEqual(form.parseSettingInput(list, '["a", 2]'), { ok: true, value: ['a', 2] });
    assert.equal(form.parseSettingInput(list, '{"a":1}').error, 'Enter array as JSON.');
    assert.equal(form.parseSettingInput(list, '[1,').error, 'This is not valid JSON.');
    assert.equal(form.parseSettingInput(list, '  ').ok, false);
    assert.deepEqual(form.parseSettingInput(view({ type: 'object' }), '{}'), { ok: true, value: {} });
    assert.equal(form.parseSettingInput(view({ type: 'object' }), '[]').ok, false);
    assert.deepEqual(form.parseSettingInput(view({ type: ['integer', 'null'] }), '4'), { ok: true, value: 4 }, 'a whole number is an integer');
  });

  test('machine and application settings are user level only', () => {
    for (const scope of ['machine', 'application']) {
      assert.equal(form.levelAllowed({ scope }, 'workspace'), false);
      assert.equal(form.levelAllowed({ scope }, 'user'), true);
    }
    for (const scope of ['window', 'resource', 'machine-overridable']) assert.equal(form.levelAllowed({ scope }, 'workspace'), true);
  });

  test('the value in force: the workspace one, else the user one, else the default', () => {
    const setting = { default: 'd', user: 'u', workspace: 'w' };
    assert.equal(form.effectiveValue(setting, 'workspace'), 'w');
    assert.equal(form.effectiveValue(setting, 'user'), 'u');
    assert.equal(form.effectiveValue({ default: 'd' }, 'workspace'), 'd');
    assert.equal(form.effectiveValue({ user: 'u' }, 'workspace'), 'u');
  });

  test('a stored value goes into a field and parses back to itself', () => {
    const cases = [
      [{ type: 'integer' }, 7], [{ type: 'number' }, 0.5], [{ type: 'string' }, 'x y'], [{ enum: ['a', 'b'] }, 'b'], [{ enum: [1, 2] }, 2],
      [{ type: 'array' }, ['a', 'b']], [{ type: 'object' }, { a: { b: 1 } }],
    ];
    for (const [schema, value] of cases) {
      const answer = form.parseSettingInput(schema, form.inputText(schema, value));
      assert.ok(answer.ok && form.sameValue(answer.value, value), JSON.stringify([schema, value]));
    }
    assert.equal(form.inputText({ type: 'string' }, undefined), '');
  });

  test('Markdown descriptions read as plain text', () => {
    assert.equal(form.plainDescription('Use **bold** and `code` and [a link](https://example.com).\n\nNext   line'), 'Use bold and code and a link. Next line');
    assert.equal(form.plainDescription(undefined), '');
  });

  test('settings are grouped by the second part of the key and found by key or description', () => {
    const list = [
      { key: 'xdevAi.squad.agents', description: 'Who works' }, { key: 'xdevAi.chat.model', description: 'The model' },
      { key: 'xdevAi.claudeExecutable', description: 'Path of `claude`' }, { key: 'xdevAi.squad.budget', description: 'Cost' },
    ].map(item => view(item));
    assert.deepEqual(form.settingGroups(list).map(group => [group.id, group.settings.map(item => item.key)]), [
      ['general', ['xdevAi.claudeExecutable']], ['chat', ['xdevAi.chat.model']], ['squad', ['xdevAi.squad.agents', 'xdevAi.squad.budget']],
    ]);
    assert.deepEqual(form.settingGroups(list, 'CLAUDE').flatMap(group => group.settings.map(item => item.key)), ['xdevAi.claudeExecutable']);
    assert.deepEqual(form.settingGroups(list, 'who works').flatMap(group => group.settings.map(item => item.key)), ['xdevAi.squad.agents']);
    assert.deepEqual(form.settingGroups(list, 'nothing like it'), []);
  });

  test('every setting of package.json gets a field, and its default goes through the form unchanged', () => {
    const folder = mkdtempSync(join(tmpdir(), 'xdev-web-settings-'));
    try {
      const views = new DaemonSettings({ dataFolder: folder }).list();
      assert.ok(views.length > 50, 'the settings of package.json are listed');
      for (const setting of views) {
        const kind = form.fieldKind(setting);
        assert.ok(['boolean', 'enum', 'integer', 'number', 'string', 'json'].includes(kind), setting.key);
        if (setting.default === undefined) continue;
        const answer = kind === 'boolean' ? form.parseSettingInput(setting, setting.default) : form.parseSettingInput(setting, form.inputText(setting, setting.default));
        assert.ok(answer.ok, `${setting.key}: ${answer.error}`);
        assert.ok(form.sameValue(answer.value, setting.default), `${setting.key} keeps its default`);
      }
      const locked = views.filter(setting => setting.locked).map(setting => setting.key);
      assert.ok(locked.includes('xdevAi.claudeExecutable'), 'the daemon marks the settings the page asks about');
    } finally { rmSync(folder, { recursive: true, force: true }); }
  });
});

describe('links in terminal output (review 9)', () => {
  test('only http: and https: addresses open', () => {
    assert.equal(stream.linkTarget('http://example.com/a?b=1'), 'http://example.com/a?b=1');
    assert.equal(stream.linkTarget('https://example.com'), 'https://example.com/');
    assert.equal(stream.linkTarget('HTTPS://Example.com/x'), 'https://example.com/x');
    for (const bad of ['javascript:alert(1)', 'JavaScript:alert(1)', ' javascript:alert(1)', 'data:text/html,<script>1</script>', 'file:///etc/passwd', 'ftp://example.com', 'vbscript:x', 'blob:http://example.com/x', '//example.com', 'example.com', '', 'http://']) {
      assert.equal(stream.linkTarget(bad), undefined, JSON.stringify(bad));
    }
  });
});

describe('terminal stream (parts 3.3 and 3.5)', () => {
  test('the address and subprotocols match what the pty host reads', () => {
    assert.equal(stream.streamSubprotocol, hostStream);
    assert.equal(stream.ticketSubprotocolPrefix, hostPrefix);
    assert.ok(stream.streamAddress('127.0.0.1', 8791, 'a b/c').startsWith(`ws://127.0.0.1:8791${terminalPathPrefix}`));
    assert.equal(stream.streamAddress('127.0.0.1', 8791, 'a b/c'), 'ws://127.0.0.1:8791/term/a%20b%2Fc');
    assert.equal(decodeURIComponent(stream.streamAddress('127.0.0.1', 1, 'a b/c').slice('ws://127.0.0.1:1/term/'.length)), 'a b/c');
    assert.equal(ticketFromProtocols(stream.streamProtocols('abc.def')), 'abc.def');
  });

  test('reads the frames the pty host sends and ignores the rest', () => {
    assert.deepEqual(stream.parseStreamMessage('{"type":"screen","cols":80,"rows":24,"offset":5,"data":"hi"}'), { type: 'screen', cols: 80, rows: 24, data: 'hi' });
    assert.deepEqual(stream.parseStreamMessage('{"type":"size","cols":100,"rows":30}'), { type: 'size', cols: 100, rows: 30 });
    assert.deepEqual(stream.parseStreamMessage('{"type":"exit","code":3}'), { type: 'exit', code: 3 });
    assert.deepEqual(stream.parseStreamMessage('{"type":"exit"}'), { type: 'exit' });
    assert.deepEqual(stream.parseStreamMessage('{"type":"error","message":"Input over 1 MB is refused."}'), { type: 'error', message: 'Input over 1 MB is refused.' });
    for (const text of ['nope', '[]', 'null', '{"type":"other"}', '{"type":"size","cols":1,"rows":24}', '{"type":"size","cols":80.5,"rows":24}', '{"type":"screen","cols":80,"rows":24}', '{"type":"size","cols":80,"rows":501}']) {
      assert.equal(stream.parseStreamMessage(text), undefined, text);
    }
  });

  test('the size message is what the pty host reads', () => {
    assert.deepEqual(JSON.parse(stream.sizeMessage({ cols: 120, rows: 40 })), { type: 'size', cols: 120, rows: 40 });
  });

  test('the view follows the listed size when it differs from its own, and only then', () => {
    assert.deepEqual(stream.sizeToApply({ cols: 100, rows: 30 }, { cols: 80, rows: 24 }), { cols: 100, rows: 30 });
    assert.equal(stream.sizeToApply({ cols: 80, rows: 24 }, { cols: 80, rows: 24 }), undefined);
    assert.equal(stream.sizeToApply(undefined, { cols: 80, rows: 24 }), undefined);
    assert.equal(stream.sizeToApply({ cols: 0, rows: 0 }, { cols: 80, rows: 24 }), undefined);
    assert.equal(stream.usableSize({ cols: undefined, rows: 5 }), undefined);
    assert.deepEqual(stream.usableSize({ cols: 80, rows: 24 }), { cols: 80, rows: 24 });
  });
});

test('the page names the providers as the extension does', () => {
  assert.deepEqual(providers.map(provider => [provider.id, provider.name]), Object.entries(terminalProviders).map(([id, provider]) => [id, provider.name]));
  assert.equal(providers.find(provider => provider.id === 'gemini').note, terminalProviders.gemini.note);
});

describe('the page the daemon serves (part 3.10)', () => {
  let data, daemon;
  before(async () => {
    data = mkdtempSync(join(tmpdir(), 'xdev-web-'));
    daemon = await startDaemon({ data, port: 0, log: () => {}, ptyHost: false });
  });
  after(async () => { await daemon.stop(); rmSync(data, { recursive: true, force: true }); });

  function get(path) {
    return new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: daemon.port, path, headers: { Host: `127.0.0.1:${daemon.port}` } }, response => {
        const chunks = [];
        response.on('data', chunk => chunks.push(chunk));
        response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) }));
      });
      req.on('error', reject);
      req.end();
    });
  }

  test('the built bundle and stylesheet are in dist', () => {
    for (const name of webAssets) {
      const file = join(__dirname, '..', 'dist', 'daemon', 'web', name);
      assert.ok(existsSync(file), `${name} was built (npm run build)`);
      assert.ok(statSync(file).size > 50_000, `${name} holds the page`);
    }
    assert.ok(existsSync(join(__dirname, '..', 'dist', 'daemon', 'web', 'app.js.LICENSE.txt')), 'the licenses of the bundled packages are written');
  });

  test('GET / is the page: a root, the bundle and the stylesheet from the daemon, no inline script, under the shell CSP', async () => {
    const page = await get('/');
    assert.equal(page.status, 200);
    assert.match(page.headers['content-type'], /^text\/html/);
    assert.equal(page.body.toString('utf8'), shellHtml);
    const html = page.body.toString('utf8');
    assert.match(html, /<div id="root"><\/div>/);
    assert.match(html, /<script src="\/web\/app\.js" defer><\/script>/);
    assert.match(html, /<link rel="stylesheet" href="\/web\/app\.css">/);
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/, 'no inline script');
    assert.doesNotMatch(html, /\son[a-z]+=|javascript:|<style/i, 'no inline handler or style');
    assert.doesNotMatch(html, /https?:\/\//, 'the page loads nothing from another origin');
    assert.equal(page.headers['content-security-policy'], shellCsp(daemon.port));
  });

  test('the assets are served under /web/ with their types, and nothing else of the folder is', async () => {
    const script = await get('/web/app.js'), style = await get('/web/app.css');
    assert.equal(script.status, 200);
    assert.match(script.headers['content-type'], /^text\/javascript/);
    assert.equal(style.status, 200);
    assert.match(style.headers['content-type'], /^text\/css/);
    assert.equal(script.headers['x-content-type-options'], 'nosniff');
    assert.deepEqual(script.body, readFileSync(join(__dirname, '..', 'dist', 'daemon', 'web', 'app.js')));
    for (const path of ['/web/session.js', '/web/app.js.LICENSE.txt', '/web/', '/web/..%2Fmain.js', '/web/app.js/x']) assert.equal((await get(path)).status, 401, path);
    assert.equal((await get('/shell.js')).status, 401, 'the placeholder script is gone');
  });

  test('the bundle holds the part 3.10 behaviour of the shell and styles for the page, and reaches nothing outside the origin', () => {
    const script = readFileSync(join(__dirname, '..', 'dist', 'daemon', 'web', 'app.js'), 'utf8');
    for (const needle of ['xdev.session', '/api/session/verify', '/api/session', 'xdev.auth.', 'xdev.v1', 'xdev.ticket.', '/api/terminals/ticket', 'code=', 'replaceState']) {
      assert.ok(script.includes(needle), `the bundle has ${needle}`);
    }
    const style = readFileSync(join(__dirname, '..', 'dist', 'daemon', 'web', 'app.css'), 'utf8');
    assert.ok(style.includes('.xterm'), 'the terminal\'s stylesheet is in');
    assert.ok(style.includes('.x-shell'), 'the design system\'s stylesheet is in');
    assert.ok(style.includes('data-theme'), 'it has a dark and a light theme');
    assert.doesNotMatch(style, /url\(|@import/, 'no font or image is fetched, so none needs a CSP source');
  });
});
