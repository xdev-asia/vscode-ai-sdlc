// The watcher of the memory folder for a host without one of its own (src/folder-watch.ts), over real folders.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { watchFolder } = require('../dist/folder-watch.js');
const { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } = fs;

function open(t, { made = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'xdev-folder-watch-')), folder = join(root, 'docs', 'memory', 'squad');
  if (made) mkdirSync(folder, { recursive: true });
  const seen = [];
  const watcher = watchFolder(folder, name => { seen.push(name); });
  t.after(() => { watcher.dispose(); rmSync(root, { recursive: true, force: true, maxRetries: 5 }); });
  /** Runs `change`, and waits until the watcher told of something `expected` accepts. */
  const after = async (change, expected) => {
    seen.length = 0;
    await change();
    for (let tries = 0; tries < 300 && !seen.some(expected); tries++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(seen.some(expected), `told of: ${JSON.stringify(seen)}`);
  };
  return { root, folder, seen, watcher, after };
}
const file = name => seen => seen === name;
const whole = seen => seen === undefined;
const quiet = () => new Promise(resolve => setTimeout(resolve, 150));

test('a file written, changed or removed is told by its name', async t => {
  const { folder, after } = open(t);
  await after(() => writeFileSync(join(folder, 'a.md'), 'one'), file('a.md'));
  await after(() => writeFileSync(join(folder, 'a.md'), 'two'), file('a.md'));
  await after(() => rmSync(join(folder, 'a.md')), file('a.md'));
});

test('a folder that comes later is waited for, and what is beside it on the way tells nothing', async t => {
  const { root, folder, seen, after } = open(t, { made: false });
  writeFileSync(join(root, 'README.md'), 'x');
  await quiet();
  assert.deepEqual(seen, []);
  await after(() => mkdirSync(folder, { recursive: true }), whole);
  await after(() => writeFileSync(join(folder, 'a.md'), 'one'), file('a.md'));
});

test('a folder that another one replaces, as a change of branch does, is watched on', async t => {
  const { folder, after } = open(t);
  await after(() => renameSync(folder, `${folder}-old`), whole);
  await after(() => mkdirSync(folder), whole);
  await after(() => writeFileSync(join(folder, 'b.md'), 'one'), file('b.md'));
});

test('a folder that is renamed is missed also where its own watcher is told nothing, as on Windows', async t => {
  const { watch } = fs;
  t.mock.method(fs, 'watch', (path, options, listener) => watch(path, options, (event, name) => { if (existsSync(path)) listener(event, name); }));
  const { folder, after } = open(t);
  await after(() => renameSync(folder, `${folder}-old`), whole);
  await after(() => mkdirSync(folder), whole);
  await after(() => writeFileSync(join(folder, 'b.md'), 'one'), file('b.md'));
});

test('nothing is told once it is disposed', async t => {
  const { folder, seen, watcher } = open(t);
  watcher.dispose();
  writeFileSync(join(folder, 'a.md'), 'one');
  await quiet();
  assert.deepEqual(seen, []);
});
