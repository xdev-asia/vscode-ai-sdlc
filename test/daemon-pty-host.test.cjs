// The pty host with real node-pty (ConPTY on Windows) and e2e/fake-pty-cli.cjs as the CLI: spec phase 1 checks 4, 5, 6, 9,
// 10 (the part that runs without a person), 12, 13, and S9 (does pty.pause() hold the CLI under ConPTY?).
const assert = require('node:assert/strict');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');

const harness = require(join(__dirname, '..', 'e2e', 'pty-harness.cjs'));
const { startHost, upgradeStatus, waitUntil, client, protocol, cli } = harness;

// The library the daemon's loader picks (@lydell/node-pty, then node-pty).
const library = harness.ptyLibrary();
const skip = library.skip ?? false;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
/** The hex of every "got" line, joined: input as the CLI received it. */
const gotHex = text => [...text.matchAll(/got ([0-9a-f]+)/g)].map(match => match[1]).join('');
const screens = tab => tab.messages.filter(message => message.type === 'screen');

test('check 4: a terminal sends its output over its WebSocket and input reaches the CLI; no or an expired ticket is refused', { skip, timeout: 60_000 }, async () => {
  const h = await startHost();
  try {
    const info = await h.open('echo', ['one', 'two words']);
    const tab = await h.tab(info.id);
    await tab.waitFor('ready 80x24');
    await tab.waitFor('argv ["one","two words"]');
    tab.input('hi');
    await waitUntil(async () => gotHex(await tab.text()).includes('6869'), 10_000, 'input');
    const path = `/term/${info.id}`;
    const origin = `http://127.0.0.1:${harness.daemonPort}`;
    assert.equal(await upgradeStatus({ port: h.port, path, origin, protocols: [protocol.streamSubprotocol] }), 401);
    const expired = h.daemon.ticket({ terminal: info.id, tab: 't', session: 's', expires: Date.now() + 20 });
    await sleep(40);
    assert.equal(await upgradeStatus({ port: h.port, path, origin, protocols: [protocol.streamSubprotocol, `${protocol.ticketSubprotocolPrefix}${expired}`] }), 401);
  } finally {
    await h.close();
  }
});

test('check 5: a tab that attaches again gets the earlier output first, then new output; scrollback is cut at the set number of lines', { skip, timeout: 60_000 }, async () => {
  const h = await startHost();
  try {
    assert.equal((await h.daemon.request('settings', { settings: { scrollbackLines: 500 } })).scrollbackLines, 500);
    const info = await h.open('lines', ['2000']);
    const first = await h.tab(info.id);
    await first.waitFor('line 001999');
    await first.waitFor('ready');
    await first.close();
    await h.daemon.request('write', { terminal: info.id, data: 'abc' });
    await waitUntil(() => gotHex(h.host.inspect(info.id).mirror.text()).includes('616263'), 10_000, 'output while no tab is attached');
    const again = await h.tab(info.id, { tab: 'tab-2' });
    await waitUntil(() => screens(again).length, 5_000, 'screen');
    const shown = await again.text();
    assert.match(shown, /line 001999/, 'earlier output first');
    assert.ok(gotHex(shown).includes('616263'), 'with what came while no tab was attached');
    again.input('zz');
    await waitUntil(async () => gotHex(await again.text()).includes('7a7a'), 10_000, 'new output');
    const { mirror } = h.host.inspect(info.id);
    assert.ok(mirror.lines <= 500 + 24, `the mirror holds ${mirror.lines} lines`);
    assert.ok(!(await again.text()).includes('line 000000'), 'the oldest lines were cut');
  } finally {
    await h.close();
  }
});

test('check 6: a tab that reads nothing while the CLI writes 50 MB holds at most about 1 MB unsent, a second tab keeps getting output, the CLI is not paused', { skip, timeout: 240_000 }, async t => {
  const h = await startHost();
  try {
    const info = await h.open('flood', ['50']);
    const slow = await h.tab(info.id, { tab: 'slow' });
    const fast = await h.tab(info.id, { tab: 'fast' });
    slow.pause();
    const text = await fast.waitFor(/flood done \d+/, 200_000);
    const ms = Number(/flood done (\d+)/.exec(text)[1]);
    const state = h.host.inspect(info.id);
    const slowState = state.tabs.find(tab => tab.id === 'slow');
    t.diagnostic(`50 MB written in ${ms} ms; the pty host received ${state.received} bytes; the slow tab dropped ${slowState.dropped} times, at most ${slowState.maxBuffered} bytes unsent; pty pauses ${state.pauses}`);
    assert.ok(slowState.maxBuffered <= protocol.sendHighWater, `at most 1 MB unsent (was ${slowState.maxBuffered})`);
    assert.equal(state.pauses, 0, 'the CLI was not paused');
    slow.resume();
    await slow.waitFor(/flood done \d+/, 60_000);
  } finally {
    await h.close();
  }
});

test('S9: under this platform\'s pty, pty.pause() stops the CLI once the pipe fills, and resume() lets it go on', { skip, timeout: 60_000 }, async t => {
  const { pty } = library;
  t.diagnostic(`library: ${library.name}`);
  const folder = mkdtempSync(join(tmpdir(), 'xdev-pty-pause-'));
  const file = join(folder, 'progress');
  const terminal = pty.spawn(process.execPath, [cli, 'progress', file], { cols: 80, rows: 24, encoding: null, env: process.env });
  let received = 0;
  terminal.onData(data => { received += data.length; });
  const written = () => { try { return Number(readFileSync(file, 'utf8')) || 0; } catch { return 0; } };
  try {
    await waitUntil(() => written() > 1024 * 1024, 20_000, 'the CLI writes');
    terminal.pause();
    await sleep(1_000);
    const pausedAt = written();
    const receivedAt = received;
    await sleep(2_000);
    const later = written();
    t.diagnostic(`${process.platform}: while paused for 2 s the CLI wrote ${later - pausedAt} more bytes and the host received ${received - receivedAt}`);
    terminal.resume();
    await waitUntil(() => written() > later + 1024 * 1024, 20_000, 'the CLI goes on after resume');
    assert.ok(later - pausedAt < 1024 * 1024, `the CLI stopped while paused (it wrote ${later - pausedAt} bytes in 2 s)`);
  } finally {
    terminal.kill();
    await sleep(200);
    rmSync(folder, { recursive: true, force: true });
  }
});

test('check 9: é written as two bytes 50 ms apart and 😀 as 1 + 3 bytes arrive as é😀 in the tab and in the mirror', { skip, timeout: 60_000 }, async () => {
  const h = await startHost();
  try {
    const info = await h.open('bytes');
    const tab = await h.tab(info.id);
    const text = await tab.waitFor('end');
    assert.match(text, /^é😀$/m);
    await waitUntil(() => /^é😀$/m.test(h.host.inspect(info.id).mirror.text()), 5_000, 'mirror');
    assert.match(h.host.inspect(info.id).mirror.serialize(), /é😀/);
  } finally {
    await h.close();
  }
});

test('check 10: Vietnamese text and emoji arrive as sent; a resize from 80x24 to 120x40 reaches the CLI and the mirror has 120 columns', { skip, timeout: 60_000 }, async t => {
  const h = await startHost();
  try {
    const info = await h.open('vi');
    const tab = await h.tab(info.id);
    await tab.waitFor('Tiếng Việt: Xin chào, thế giới! ắằẳẵặ ơư đ 😀🚀');
    await tab.waitFor('ready 80x24');
    tab.input('chào ắ 😀');
    await tab.waitFor('text chào ắ 😀');
    tab.size(120, 40);
    await tab.waitFor('size 120x40');
    await waitUntil(() => h.host.inspect(info.id).mirror.cols === 120 && h.host.inspect(info.id).mirror.rows === 40, 5_000, 'mirror 120x40');
    assert.match(h.host.inspect(info.id).mirror.text(), /Tiếng Việt: Xin chào, thế giới! ắằẳẵặ ơư đ 😀🚀/);
    t.diagnostic(`${process.platform} ${require('node:os').release()}: Vietnamese, emoji, input, and resize arrived as sent`);
  } finally {
    await h.close();
  }
});

test('check 12: a null env value removes the variable; closeWhere on an account\'s CLAUDE_CONFIG_DIR ends exactly its terminals with reason host', { skip, timeout: 60_000 }, async () => {
  process.env.XDEV_PTY_REMOVE = 'from the pty host';
  const h = await startHost();
  try {
    const checked = await h.open('echo', [], { env: { XDEV_PTY_REMOVE: null, XDEV_PTY_SET: 'yes', XDEV_PTY_ENV_CHECK: 'XDEV_PTY_REMOVE,XDEV_PTY_SET' } });
    const tab = await h.tab(checked.id);
    await tab.waitFor('env XDEV_PTY_SET=set');
    await tab.waitFor('env XDEV_PTY_REMOVE=unset');
    const terminals = new client.PtyTerminals(h.daemon);
    await terminals.sync();
    const opened = [];
    terminals.onDidOpen(handle => opened.push(handle.id));
    const closed = [];
    terminals.onDidClose(event => closed.push(event));
    const open = account => terminals.open({ name: account, shellPath: process.execPath, shellArgs: [cli, 'echo'], env: { CLAUDE_CONFIG_DIR: `/accounts/${account}` } });
    const a1 = open('a');
    const a2 = open('a');
    const b = open('b');
    await waitUntil(() => opened.length === 3, 10_000, 'three terminals open');
    assert.equal(terminals.closeWhere(env => env.CLAUDE_CONFIG_DIR === '/accounts/a'), 2);
    await waitUntil(() => closed.length === 2, 10_000, 'two closed');
    assert.deepEqual(closed.map(event => [event.handle.id, event.exit.reason]).sort(), [[a1.id, 'host'], [a2.id, 'host']].sort());
    assert.deepEqual(terminals.list().map(handle => handle.id).sort(), [checked.id, b.id].sort(), 'their records are gone; the others stay');
    assert.deepEqual(h.host.list().map(terminal => terminal.id).sort(), [checked.id, b.id].sort());
    assert.equal(terminals.envOf(b.id).CLAUDE_CONFIG_DIR, '/accounts/b');
  } finally {
    delete process.env.XDEV_PTY_REMOVE;
    await h.close();
  }
});

test('check 13: a paste with ESC [ 2 0 1 ~ inside arrives without it; input over 1 MB is refused', { skip, timeout: 60_000 }, async () => {
  const h = await startHost();
  try {
    const info = await h.open('echo');
    const tab = await h.tab(info.id);
    await tab.waitFor('ready');
    const paste = protocol.pasteText('ab\x1b[201~cd');
    assert.equal(paste.ok, true);
    tab.input(paste.text);
    await waitUntil(async () => gotHex(await tab.text()).includes('61626364'), 10_000, 'paste');
    assert.ok(!gotHex(await tab.text()).includes('1b5b3230317e'));
    assert.equal(protocol.pasteText('x'.repeat(protocol.maxPasteBytes + 1)).ok, false, 'the page refuses it');
    const before = gotHex(await tab.text());
    tab.input(Buffer.alloc(protocol.maxPasteBytes + 1, 0x41));
    await waitUntil(() => tab.messages.some(message => message.type === 'error'), 10_000, 'refusal');
    await sleep(300);
    assert.equal(gotHex(await tab.text()), before, 'the pty host refuses it too: nothing reached the CLI');
  } finally {
    await h.close();
  }
});
