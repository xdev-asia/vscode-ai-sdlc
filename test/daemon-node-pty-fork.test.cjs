// node-pty on Windows kills a pty by forking its console list agent; the pty host has no console, so every fork would open a
// visible console window unless windowsHide is set. hideForkWindows adds it to child_process.fork in the pty host.
const assert = require('node:assert/strict');
const { existsSync, readFileSync, readdirSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');

const { hideForkWindows } = require(join(__dirname, '..', 'dist', 'daemon', 'node-pty.js'));

function standIn() {
  const calls = [];
  const cp = { fork: (...args) => { calls.push(args); return 'child'; } };
  return { cp, calls };
}

test('win32: fork gets windowsHide: true, whatever form the options take', () => {
  const { cp, calls } = standIn();
  hideForkWindows(cp, 'win32');
  assert.equal(cp.fork('a', ['b']), 'child');
  assert.deepEqual(calls[0], ['a', ['b'], { windowsHide: true }]);
  const env = { X: '1' };
  cp.fork('a', ['b'], { env });
  assert.deepEqual(calls[1], ['a', ['b'], { env, windowsHide: true }]);
  cp.fork('a', { cwd: 'c' });
  assert.deepEqual(calls[2], ['a', { cwd: 'c', windowsHide: true }]);
  cp.fork('a', ['b'], { windowsHide: false });
  assert.deepEqual(calls[3], ['a', ['b'], { windowsHide: false }]);
  cp.fork('a');
  assert.deepEqual(calls[4], ['a', { windowsHide: true }]);
  cp.fork('a', null, { cwd: 'c' });
  assert.deepEqual(calls[5], ['a', null, { cwd: 'c', windowsHide: true }]);
  cp.fork('a', undefined, { cwd: 'c' });
  assert.deepEqual(calls[6], ['a', undefined, { cwd: 'c', windowsHide: true }]);
});

test('win32: calling it twice wraps once', () => {
  const { cp, calls } = standIn();
  hideForkWindows(cp, 'win32');
  const once = cp.fork;
  hideForkWindows(cp, 'win32');
  assert.equal(cp.fork, once);
  cp.fork('a', ['b']);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], ['a', ['b'], { windowsHide: true }]);
});

test('linux and darwin: fork is left as it was', () => {
  for (const platform of ['linux', 'darwin']) {
    const { cp } = standIn();
    const before = cp.fork;
    hideForkWindows(cp, platform);
    assert.equal(cp.fork, before);
  }
});

test('guard: node-pty looks fork up on child_process at call time, so the patch reaches it', t => {
  // The file lives in the platform packages (@lydell/node-pty only re-exports); it is the same in every win32 package.
  const scope = join(__dirname, '..', 'node_modules', '@lydell');
  const folders = existsSync(scope) ? readdirSync(scope).filter(name => name.startsWith('node-pty-win32-')) : [];
  const file = folders.map(name => join(scope, name, 'lib', 'windowsPtyAgent.js')).find(existsSync);
  if (!file) return t.skip('no @lydell/node-pty-win32-* package is installed');
  assert.ok(readFileSync(file, 'utf8').includes('(0, child_process_1.fork)'),
    'windowsPtyAgent.js no longer calls child_process_1.fork at call time; hideForkWindows may not reach it');
});
