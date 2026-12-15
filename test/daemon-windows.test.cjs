// Spec phase 1 check 10 (docs/specs/2026-12-12-standalone-web-design.md), the part that needs no person: through ConPTY, Vietnamese text and
// an emoji arrive as sent, and a resize from 80x24 to 120x40 reaches the CLI and the mirror. It runs where node-pty loads on win32 and is
// skipped elsewhere (ConPTY is Windows only). Claude Code drawing its screen after a resize is checked by hand.
const assert = require('node:assert/strict');
const { release } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');

const harness = require(join(__dirname, '..', 'e2e', 'pty-harness.cjs'));
const { startHost, waitUntil } = harness;

// The library the daemon's loader picks (@lydell/node-pty, then node-pty), named in each diagnostic.
const library = harness.ptyLibrary();
const skip = process.platform !== 'win32' ? `ConPTY exists on Windows only; this is ${process.platform}` : library.skip ?? false;

const text = 'Tiếng Việt có dấu: ắ ằ ẳ ẵ ặ';
const emoji = '😀';

test('check 10 (Windows) a: Vietnamese text and an emoji printed through ConPTY arrive at the stream and in the mirror exactly as printed', { skip, timeout: 60_000 }, async t => {
  const h = await startHost();
  try {
    const info = await h.open('conpty');
    const tab = await h.tab(info.id);
    await tab.waitFor('ready 80x24');
    // From here on, what the stream carries is what the CLI prints next.
    tab.frames.length = 0;
    tab.input('v');
    await waitUntil(() => Buffer.concat(tab.frames).toString('utf8').includes('>>'), 10_000, 'the text on the stream');
    const streamed = Buffer.concat(tab.frames);
    assert.ok(streamed.includes(Buffer.from(`<<${text} ${emoji}>>`, 'utf8')), `the stream holds the text as UTF-8 bytes; it carried ${JSON.stringify(streamed.toString('utf8'))}`);
    assert.ok(!streamed.toString('utf8').includes('�'), 'no replacement character');
    // The tab shows it, and so does the mirror, as text and in the serialized screen a new tab would get.
    assert.match(await tab.waitFor(`<<${text} ${emoji}>>`), new RegExp(`^<<${text} ${emoji}>>$`, 'mu'));
    const { mirror } = h.host.inspect(info.id);
    await waitUntil(() => mirror.text().includes(`<<${text} ${emoji}>>`), 5_000, 'the mirror');
    assert.ok(mirror.serialize().includes(`<<${text} ${emoji}>>`), 'the serialized screen holds the text');
    t.diagnostic(`Windows ${release()}, ${library.name}: Vietnamese text and an emoji arrived through ConPTY as printed`);
  } finally {
    await h.close();
  }
});

test('check 10 (Windows) b: a resize from 80x24 to 120x40 reaches the CLI, which prints its size, and the mirror has 120 columns', { skip, timeout: 60_000 }, async t => {
  const h = await startHost();
  try {
    const info = await h.open('conpty');
    const tab = await h.tab(info.id);
    await tab.waitFor('ready 80x24');
    assert.equal(h.host.inspect(info.id).mirror.cols, 80);
    assert.equal(h.host.inspect(info.id).mirror.rows, 24);
    tab.size(120, 40);
    await tab.waitFor('resized 120x40');
    // The mirror parses in steps: its size, and the line the CLI printed at that size, may arrive a moment after the tab has both.
    await waitUntil(() => h.host.inspect(info.id).mirror.cols === 120 && h.host.inspect(info.id).mirror.rows === 40 && h.host.inspect(info.id).mirror.text().includes('resized 120x40'), 10_000, 'the mirror at 120x40 with the CLI\'s line');
    assert.equal(h.host.inspect(info.id).mirror.cols, 120);
    assert.match(h.host.inspect(info.id).mirror.serialize(), /resized 120x40/);
    t.diagnostic(`Windows ${release()}, ${library.name}: the resize reached the CLI and the mirror`);
  } finally {
    await h.close();
  }
});
