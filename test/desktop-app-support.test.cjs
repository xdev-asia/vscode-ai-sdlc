const assert = require('node:assert/strict');
const { join } = require('node:path');
const { test, describe } = require('node:test');
const {
  appLayout, daemonSpawn, cliInvocation, withDesktopMarker, olderVersion, parseDesktopSettings, serializeDesktopSettings, statusReport
} = require('../dist/desktop/app-support.js');

// The pure helpers of the desktop app's main process (docs/specs/2026-12-15-desktop-app-design.md, sections 4, 6, 7 and 8).

describe('appLayout', () => {
  test('a packed app keeps node/ and daemon/ in its resources folder', () => {
    const layout = appLayout({ packaged: true, resourcesPath: join('/opt', 'xdev', 'resources'), platform: 'linux' });
    assert.deepEqual(layout, {
      node: join('/opt', 'xdev', 'resources', 'node', 'node'),
      daemonFolder: join('/opt', 'xdev', 'resources', 'daemon'),
      daemonMain: join('/opt', 'xdev', 'resources', 'daemon', 'dist', 'daemon', 'main.js'),
      cli: join('/opt', 'xdev', 'resources', 'daemon', 'dist', 'daemon', 'cli.js')
    });
  });

  test('an unpacked run uses build/desktop of the repository, which the stage script fills', () => {
    const layout = appLayout({ packaged: false, resourcesPath: join('/ignored'), repoRoot: join('/work', 'repo'), platform: 'darwin' });
    assert.equal(layout.node, join('/work', 'repo', 'build', 'desktop', 'node', 'node'));
    assert.equal(layout.daemonMain, join('/work', 'repo', 'build', 'desktop', 'daemon', 'dist', 'daemon', 'main.js'));
    assert.equal(layout.cli, join('/work', 'repo', 'build', 'desktop', 'daemon', 'dist', 'daemon', 'cli.js'));
  });

  test('on Windows the Node binary is node.exe', () => {
    const layout = appLayout({ packaged: true, resourcesPath: join('C:', 'App', 'resources'), platform: 'win32' });
    assert.equal(layout.node, join('C:', 'App', 'resources', 'node', 'node.exe'));
  });
});

describe('daemonSpawn', () => {
  const layout = appLayout({ packaged: true, resourcesPath: join('/r'), platform: 'linux' });

  test('runs the bundled Node on main.js with --data, detached and without a window, with the given environment', () => {
    const env = { PATH: '/x' };
    assert.deepEqual(daemonSpawn(layout, '/data', undefined, env), {
      command: layout.node,
      args: [layout.daemonMain, '--data', '/data'],
      options: { detached: true, stdio: 'ignore', windowsHide: true, env }
    });
  });

  test('adds --port only when a port is given', () => {
    assert.deepEqual(daemonSpawn(layout, '/data', 8791, undefined).args, [layout.daemonMain, '--data', '/data', '--port', '8791']);
    assert.deepEqual(daemonSpawn(layout, '/data', 0, undefined).args, [layout.daemonMain, '--data', '/data', '--port', '0']);
  });
});

describe('cliInvocation', () => {
  const layout = appLayout({ packaged: true, resourcesPath: join('/r'), platform: 'linux' });

  test('runs the bundled cli.js with the bundled Node and --data', () => {
    assert.deepEqual(cliInvocation(layout, 'open', '/data'), { command: layout.node, args: [layout.cli, 'open', '--data', '/data'] });
    assert.deepEqual(cliInvocation(layout, 'stop', '/data'), { command: layout.node, args: [layout.cli, 'stop', '--data', '/data'] });
    assert.deepEqual(cliInvocation(layout, 'stop-terminals', '/data'), { command: layout.node, args: [layout.cli, 'stop', '--terminals', '--data', '/data'] });
  });

  test('refuses an action it does not know', () => {
    assert.throws(() => cliInvocation(layout, 'start', '/data'), /start/);
  });
});

describe('withDesktopMarker', () => {
  test('adds XDevAIDesktop/<version> after the user agent', () => {
    assert.equal(withDesktopMarker('Mozilla/5.0 Chrome/150', '0.41.0'), 'Mozilla/5.0 Chrome/150 XDevAIDesktop/0.41.0');
  });

  test('is idempotent', () => {
    const once = withDesktopMarker('Mozilla/5.0', '0.41.0');
    assert.equal(withDesktopMarker(once, '0.41.0'), once);
    assert.equal(withDesktopMarker(once, '0.42.0'), once);
    assert.equal(once.split('XDevAIDesktop').length, 2);
  });

  test('an empty user agent gives the marker alone', () => {
    assert.equal(withDesktopMarker('', '1.2.3'), 'XDevAIDesktop/1.2.3');
  });
});

describe('olderVersion', () => {
  test('is true only when the daemon is older than the app', () => {
    assert.equal(olderVersion('0.40.0', '0.41.0'), true);
    assert.equal(olderVersion('0.9.9', '0.10.0'), true);
    assert.equal(olderVersion('1.0.0', '2.0.0'), true);
    assert.equal(olderVersion('0.41.0', '0.41.0'), false);
    assert.equal(olderVersion('0.42.0', '0.41.0'), false);
    assert.equal(olderVersion('0.10.0', '0.9.9'), false);
  });

  test('is false when either is not MAJOR.MINOR.PATCH', () => {
    for (const [daemon, app] of [['', '0.41.0'], ['0.40.0', ''], ['0.40', '0.41.0'], ['0.40.0-beta.1', '0.41.0'], ['0.40.0', '0.41.0-rc.1'], ['v0.40.0', '0.41.0'], ['a.b.c', '0.41.0'], [undefined, '0.41.0'], [null, null], [40, 41]]) {
      assert.equal(olderVersion(daemon, app), false, `${String(daemon)} / ${String(app)}`);
    }
  });
});

describe('desktop settings', () => {
  test('reads the data folder', () => {
    assert.deepEqual(parseDesktopSettings('{"dataFolder":"/home/u/.xdev"}'), { dataFolder: '/home/u/.xdev' });
  });

  test('gives {} for bad JSON, a value that is not an object, or a field of the wrong type', () => {
    for (const text of ['', 'not json', '{', 'null', '[]', '3', '"x"', '{}', '{"dataFolder":3}', '{"dataFolder":null}', '{"dataFolder":""}', '{"dataFolder":["a"]}']) {
      assert.deepEqual(parseDesktopSettings(text), {}, text);
    }
    assert.deepEqual(parseDesktopSettings(undefined), {});
  });

  test('ignores fields it does not know', () => {
    assert.deepEqual(parseDesktopSettings('{"dataFolder":"/d","other":1}'), { dataFolder: '/d' });
  });

  test('serialize and parse give the same settings back', () => {
    for (const settings of [{}, { dataFolder: '/d' }, { dataFolder: 'C:\\Users\\a b\\xdev' }]) {
      assert.deepEqual(parseDesktopSettings(serializeDesktopSettings(settings)), settings);
    }
    assert.ok(serializeDesktopSettings({ dataFolder: '/d' }).endsWith('\n'));
  });

  test('checkUpdates is kept only when it is a boolean', () => {
    assert.deepEqual(parseDesktopSettings('{"checkUpdates":false}'), { checkUpdates: false });
    assert.deepEqual(parseDesktopSettings('{"checkUpdates":true,"dataFolder":"/d"}'), { checkUpdates: true, dataFolder: '/d' });
    for (const text of ['{"checkUpdates":"no"}', '{"checkUpdates":0}', '{"checkUpdates":null}']) {
      assert.deepEqual(parseDesktopSettings(text), {}, text);
    }
  });

  test('checkUpdates is written only when false', () => {
    assert.deepEqual(JSON.parse(serializeDesktopSettings({ checkUpdates: false })), { checkUpdates: false });
    assert.deepEqual(JSON.parse(serializeDesktopSettings({ checkUpdates: true, dataFolder: '/d' })), { dataFolder: '/d' });
    assert.deepEqual(JSON.parse(serializeDesktopSettings({ dataFolder: '/d', checkUpdates: false })), { dataFolder: '/d', checkUpdates: false });
  });
});

describe('statusReport', () => {
  const base = { appVersion: '0.41.0', daemonVersion: '0.41.0', port: 8790, pid: 4242, data: '/home/u/xdev-data', pathSource: 'login shell' };

  test('names the versions, the port, the process and the data folder', () => {
    const text = statusReport(base);
    for (const part of ['0.41.0', '8790', '4242', '/home/u/xdev-data']) assert.ok(text.includes(part), part);
    assert.match(text, /login shell/);
  });

  test('never holds the PATH value, whatever the source says', () => {
    const secret = `${process.env.PATH}:/secret/bin`;
    assert.ok(secret.length > 10);
    process.env.XDEV_TEST_SECRET_PATH = secret;
    try {
      for (const pathSource of ['login shell', 'app', 'app (login shell failed)', secret, undefined]) {
        const text = statusReport({ ...base, pathSource });
        assert.ok(!text.includes('/secret/bin'), `source ${String(pathSource).slice(0, 20)}`);
        assert.ok(!text.includes(secret));
      }
    } finally {
      delete process.env.XDEV_TEST_SECRET_PATH;
    }
  });

  test('says when the login shell failed, and when the daemon is older than the app', () => {
    assert.match(statusReport({ ...base, pathSource: 'app (login shell failed)' }), /login shell failed/);
    assert.match(statusReport({ ...base, daemonVersion: '0.40.0' }), /is older than this app/);
    assert.doesNotMatch(statusReport(base), /is older than this app/);
  });

  test('a daemon without a version is shown as unknown', () => {
    assert.match(statusReport({ ...base, daemonVersion: undefined }), /unknown/);
  });
});
