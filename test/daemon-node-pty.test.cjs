const assert = require('node:assert/strict');
const { test, describe } = require('node:test');
const { randomBytes } = require('node:crypto');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { findNodePty, loadNodePty, ptyLibraries } = require('../dist/daemon/node-pty.js');
const { startPtyHost, startReason } = require('../dist/daemon/pty-client.js');
const { daemonKeyFile } = require('../dist/daemon/pty-protocol.js');

// The pty host loads @lydell/node-pty (prebuilt binaries for win32, darwin, linux) and falls back to node-pty
// (docs/specs/2026-12-12-standalone-web-design.md, part 3.11).

/** A `require` that knows `modules` and throws MODULE_NOT_FOUND for anything else; `asked` records the order. */
function fakeRequire(modules, asked = []) {
  return name => {
    asked.push(name);
    if (name in modules) {
      if (modules[name] instanceof Error) throw modules[name];
      return modules[name];
    }
    throw Object.assign(new Error(`Cannot find module '${name}'`), { code: 'MODULE_NOT_FOUND' });
  };
}

describe('loadNodePty', () => {
  test('tries @lydell/node-pty first, then node-pty', () => {
    assert.deepEqual(ptyLibraries, ['@lydell/node-pty', 'node-pty']);
    const first = { spawn: 'lydell' }, second = { spawn: 'upstream' };
    const asked = [];
    assert.equal(loadNodePty(fakeRequire({ '@lydell/node-pty': first, 'node-pty': second }, asked)), first);
    assert.deepEqual(asked, ['@lydell/node-pty'], 'the second library is not loaded when the first works');
  });

  test('takes node-pty when @lydell/node-pty does not load', () => {
    const second = { spawn: 'upstream' };
    const asked = [];
    assert.equal(loadNodePty(fakeRequire({ 'node-pty': second }, asked)), second);
    assert.deepEqual(asked, ['@lydell/node-pty', 'node-pty']);
  });

  test('takes node-pty when the platform package of @lydell/node-pty is missing (the error it throws on load)', () => {
    const second = { spawn: 'upstream' };
    const broken = new Error('The @lydell/node-pty package currently does not support your platform: freebsd-x64');
    assert.equal(loadNodePty(fakeRequire({ '@lydell/node-pty': broken, 'node-pty': second })), second);
  });

  test('when neither loads, one error names the platform and arch, the covered platforms, and where to report', () => {
    const lydell = new Error('The @lydell/node-pty package currently does not support your platform: freebsd-x64');
    assert.throws(() => loadNodePty(fakeRequire({ '@lydell/node-pty': lydell }), { platform: 'freebsd', arch: 'x64' }), error => {
      assert.match(error.message, /freebsd-x64/);
      assert.match(error.message, /win32, darwin and linux/);
      assert.match(error.message, /x64 and arm64/);
      assert.match(error.message, /https:\/\/github\.com\/xdev-asia\/vscode-ai-sdlc\/issues/);
      assert.match(error.message, /does not support your platform: freebsd-x64/, 'the reason of the first library is kept');
      assert.match(error.message, /Cannot find module 'node-pty'/, 'and the reason of the second');
      return true;
    });
  });

  test('uses the running platform and arch by default', () => {
    assert.throws(() => loadNodePty(fakeRequire({})), new RegExp(`${process.platform}-${process.arch}`));
  });

  test('findNodePty names the library it loaded', () => {
    const second = { spawn: 'upstream' };
    assert.deepEqual(findNodePty(fakeRequire({ 'node-pty': second })), { name: 'node-pty', pty: second });
  });

  test('in this repository the loader picks @lydell/node-pty (what the package ships), not node-pty 1.1.0', () => {
    const { name, pty } = findNodePty();
    assert.equal(name, '@lydell/node-pty');
    assert.equal(typeof pty.spawn, 'function');
  });
});

describe('the pty host without a pty library', () => {
  const script = join(__dirname, '..', 'dist', 'daemon', 'pty-host-main.js');

  test('startPtyHost fails with the loader\'s message (platform and arch), not only "see ptyhost.log"', { timeout: 30_000 }, async () => {
    const data = mkdtempSync(join(tmpdir(), 'xdev-nopty-'));
    writeFileSync(join(data, daemonKeyFile), randomBytes(32), { mode: 0o600 });
    const before = process.env.XDEV_TEST_PTY_MODULES;
    process.env.XDEV_TEST_PTY_MODULES = 'none';
    try {
      await assert.rejects(startPtyHost({ dataFolder: data, script, timeoutMs: 20_000 }), error => {
        assert.match(error.message, /ended at start \(code 1\)/);
        assert.ok(error.message.includes(`none loads on ${process.platform}-${process.arch}`), error.message);
        assert.match(error.message, /@lydell\/node-pty: not loaded: XDEV_TEST_PTY_MODULES=none/);
        assert.match(error.message, /ptyhost\.log/);
        assert.doesNotMatch(error.message, /^\s+at /m, 'no stack lines');
        assert.ok(error.message.length <= 1200, `capped: ${error.message.length}`);
        return true;
      });
    } finally {
      if (before === undefined) delete process.env.XDEV_TEST_PTY_MODULES;
      else process.env.XDEV_TEST_PTY_MODULES = before;
      rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  test('startReason takes the reason a failed start appended to ptyhost.log: message lines without stack, capped', () => {
    const log = [
      '2026-12-15T00:00:00.000Z earlier line',
      '2026-12-15T00:00:01.000Z could not start: Error: first line',
      'second line',
      '    at PtyHost (x.js:1:1)',
      '    at main (y.js:2:2)'
    ].join('\n') + '\n';
    const offset = log.indexOf('2026-12-15T00:00:01');
    assert.equal(startReason(log, offset), 'first line\nsecond line');
    assert.equal(startReason(log, log.length), undefined);
    const long = `2026-12-15T00:00:01.000Z could not start: Error: ${'x'.repeat(5000)}\n`;
    assert.ok(startReason(long, 0).length <= 800);
    const many = `2026-12-15T00:00:01.000Z could not start: Error: 1\n${Array.from({ length: 20 }, (_, i) => `l${i}`).join('\n')}\n`;
    assert.equal(startReason(many, 0).split('\n').length, 8);
  });
});
