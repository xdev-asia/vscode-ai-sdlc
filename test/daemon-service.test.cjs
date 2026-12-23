const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { dirname, join } = require('node:path');
const { test, describe } = require('node:test');
const { runCli } = require('../dist/daemon/cli.js');
const { startDaemon, DaemonRuns, alreadyRunsCode } = require('../dist/daemon/main.js');
const { findDaemon } = require('../dist/daemon/daemon-start.js');
const { processAlive } = require('../dist/daemon/pty-client.js');
const { readUnit, unitText } = require('../dist/daemon/service.js');

// `xdev-ai service` (docs/specs/2026-12-23-service-install-design.md): the numbers are those of its acceptance checks.

const main = join(__dirname, '..', 'dist', 'daemon', 'main.js');
const linuxOnly = { skip: process.platform !== 'linux' && 'systemd is on Linux only' };

/**
 * A computer with systemd, played: `calls` are the commands that were run, `linger` whether the person's services run without a sign-in.
 * `starts` stands for systemd starting the unit.
 */
function computer(extra = {}) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'xdev-service-')));
  const pc = {
    home, calls: [], envs: [], linger: true, enabled: false, manager: true, systemd: true, fail: undefined, starts: undefined,
    unit: join(home, '.config', 'systemd', 'user', 'xdev-ai.service'), ...extra
  };
  pc.host = {
    platform: 'linux', home, env: { PATH: '/opt/tools/bin:/usr/bin' }, user: 'linh', uid: 4711, node: process.execPath, main, waitMs: 300,
    systemd: () => pc.systemd, exists: path => path === '/run/user/4711' || existsSync(path),
    run(command, args, env) {
      const line = [command, ...args].join(' ');
      pc.calls.push(line);
      pc.envs.push(env);
      const done = (status, stdout = '', stderr = '') => ({ status, stdout, stderr });
      if (pc.fail && line.includes(pc.fail)) return done(1, '', `Failed: ${pc.fail}`);
      if (line.startsWith('loginctl show-user')) return pc.linger === undefined ? done(1, '', 'Failed to get user') : done(0, pc.linger ? 'yes\n' : 'no\n');
      if (line.startsWith('loginctl enable-linger')) { pc.linger = true; return done(0); }
      if (line.startsWith('systemctl --user show')) return done(pc.manager && pc.linger ? 0 : 1);
      if (line.startsWith('systemctl --user is-enabled')) return done(pc.enabled ? 0 : 1, pc.enabled ? 'enabled\n' : 'disabled\n');
      if (line.startsWith('systemctl --user enable')) pc.enabled = true;
      if (line.startsWith('systemctl --user disable')) pc.enabled = false;
      if (line.startsWith('systemctl --user start')) pc.starts?.(readUnit(readFileSync(pc.unit, 'utf8')));
      return done(0);
    },
    ...extra.host
  };
  pc.changing = () => pc.calls.filter(line => !/^loginctl show-user|^systemctl --user (show|is-enabled)/.test(line));
  pc.data = join(home, 'data');
  pc.close = () => rmSync(home, { recursive: true, force: true });
  return pc;
}

function io(pc, extra = {}) {
  const record = { stdout: '', stderr: '', asked: [], opened: [], spawned: 0 };
  return Object.assign(record, {
    out(text) { record.stdout += text; }, err(text) { record.stderr += text; }, openUrl(url) { record.opened.push(url); },
    environment: { platform: 'linux', env: {}, home: pc.home, exists: existsSync }, service: pc.host, timeoutMs: 30_000,
    spawnDaemon() { record.spawned++; }
  }, extra);
}
const yes = record => ({ confirm: question => { record.push(question); return true; } });

describe('the lock after a power cut', linuxOnly, () => {
  const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  const locked = (pid, bootFile) => {
    const data = mkdtempSync(join(tmpdir(), 'xdev-boot-'));
    writeFileSync(join(data, 'daemon.lock'), String(pid));
    if (bootFile !== undefined) writeFileSync(join(data, 'daemon.boot'), bootFile);
    return data;
  };
  test('5: a lock from before the computer started is taken, though its number belongs to a program now', async () => {
    const data = locked(process.ppid, JSON.stringify({ pid: process.ppid, boot: '00000000-0000-0000-0000-000000000000' }));
    const daemon = await startDaemon({ data, port: 0, log: () => {}, ptyHost: false });
    try {
      assert.equal(readFileSync(join(data, 'daemon.lock'), 'utf8'), String(process.pid), 'the lock keeps the form that an older version reads');
      assert.deepEqual(JSON.parse(readFileSync(join(data, 'daemon.boot'), 'utf8')), { pid: process.pid, boot });
    } finally {
      await daemon.stop();
    }
    assert.ok(!existsSync(join(data, 'daemon.lock')) && !existsSync(join(data, 'daemon.boot')), 'both go when the daemon stops');
    rmSync(data, { recursive: true, force: true });
  });
  test('5: a lock of this start of the computer, one without the id, and one with another number are refused', async () => {
    for (const file of [JSON.stringify({ pid: process.ppid, boot }), undefined, JSON.stringify({ pid: 999_999, boot: 'other' }), '{"pid":']) {
      const data = locked(process.ppid, file);
      await assert.rejects(startDaemon({ data, port: 0, log: () => {}, ptyHost: false }), DaemonRuns, String(file));
      assert.equal(readFileSync(join(data, 'daemon.lock'), 'utf8'), String(process.ppid));
      rmSync(data, { recursive: true, force: true });
    }
  });
  test('5: a second daemon ends with code 4, and the first goes on', async () => {
    const data = mkdtempSync(join(tmpdir(), 'xdev-second-'));
    const first = await startDaemon({ data, port: 0, log: () => {}, ptyHost: false });
    // The lock names another live process than the one that asks, as with two daemons.
    try {
      const second = spawnSync(process.execPath, [main, '--data', data, '--port', '0'], { encoding: 'utf8', timeout: 60_000 });
      assert.equal(second.status, 4, second.stderr);
      assert.equal(alreadyRunsCode, 4);
      assert.match(second.stderr, /already runs/);
      assert.ok(await findDaemon(data, 30_000));
    } finally {
      await first.stop();
      rmSync(data, { recursive: true, force: true });
    }
  });
});

describe('the unit', () => {
  const odd = { node: '/opt/my node/bin/node', main: '/srv/100%/$HOME/a "b"\\c/main.js', data: '/home/linh/da ta', port: 8791, env: { PATH: '/a b:/usr/bin:/x%y/$z' } };
  test('2: a path with a space, %, $, " and \\ is written so that systemd reads the same path', () => {
    const lines = unitText(odd).split('\n');
    assert.match(lines[0], /^# Written by xdev-ai service install/);
    assert.ok(lines.includes('ExecStart="/opt/my node/bin/node" "/srv/100%%/$$HOME/a \\"b\\"\\\\c/main.js" --data "/home/linh/da ta" --port 8791'), lines.join('\n'));
    // systemd expands $ in ExecStart only: https://man7.org/linux/man-pages/man5/systemd.exec.5.html, "Environment=".
    assert.ok(lines.includes('Environment="PATH=/a b:/usr/bin:/x%%y/$z"'), lines.join('\n'));
    for (const line of ['KillMode=process', 'OOMPolicy=continue', 'Restart=on-failure', 'RestartPreventExitStatus=4', 'WantedBy=default.target']) assert.ok(lines.includes(line), line);
    assert.deepEqual(readUnit(unitText(odd)), { node: odd.node, main: odd.main, data: odd.data, port: 8791 });
  });
  test('2: a value with a line break is refused', () => {
    assert.throws(() => unitText({ ...odd, data: '/home/a\nExecStart=/bin/sh' }), /line break/);
    assert.throws(() => unitText({ ...odd, env: { PATH: '/a\nb' } }), /line break/);
  });
  test('2: systemd accepts it, and starts exactly this program', { skip: spawnSync('systemd-analyze', ['--version']).status !== 0 && 'no systemd-analyze' }, () => {
    const home = mkdtempSync(join(tmpdir(), 'xdev-unit %$-'));
    const node = join(home, 'no de');
    writeFileSync(node, '#!/bin/sh\n', { mode: 0o755 });
    const file = join(home, 'xdev-ai.service');
    writeFileSync(file, unitText({ ...odd, node }));
    const checked = spawnSync('systemd-analyze', ['--user', '--recursive-errors=no', 'verify', file], { encoding: 'utf8', env: { ...process.env, XDG_RUNTIME_DIR: home } });
    assert.equal(checked.status, 0, checked.stderr);
    assert.doesNotMatch(checked.stderr, /xdev-ai\.service/);
    rmSync(home, { recursive: true, force: true });
  });
  test('8: PATH and the network variables go along; one with a password is named and is not in the unit', async () => {
    const pc = computer();
    pc.host.env = {
      PATH: '/opt/tools/bin:/usr/bin', HTTPS_PROXY: 'http://linh:geheim@proxy:3128', no_proxy: 'localhost,.corp', NODE_EXTRA_CA_CERTS: '/etc/corp.pem', ANTHROPIC_API_KEY: 'sk-ant-1',
      SSH_AUTH_SOCK: '/tmp/agent'
    };
    const out = io(pc);
    assert.equal(await runCli(['service', 'install', '--data', pc.data], out), 0, out.stderr);
    const text = readFileSync(pc.unit, 'utf8');
    for (const line of ['Environment="PATH=/opt/tools/bin:/usr/bin"', 'Environment="no_proxy=localhost,.corp"', 'Environment="NODE_EXTRA_CA_CERTS=/etc/corp.pem"']) assert.ok(text.includes(line), line);
    assert.doesNotMatch(text + out.stdout + out.stderr, /geheim|sk-ant|ANTHROPIC/);
    assert.match(out.stdout, /HTTPS_PROXY.*not copied/s);
    assert.match(out.stdout, /systemctl --user edit xdev-ai\.service/);
    assert.match(out.stdout, /SSH_AUTH_SOCK/, 'a push with a key of an agent can fail');
    pc.close();
  });
});

describe('xdev-ai service install', () => {
  test('1: --dry-run prints the unit and the commands, writes nothing and changes nothing', async () => {
    const pc = computer({ linger: false }), out = io(pc, yes([]));
    assert.equal(await runCli(['service', 'install', '--dry-run', '--port', '8799', '--data', pc.data], out), 0, out.stderr);
    assert.match(out.stdout, /ExecStart=.*--port 8799/);
    for (const command of ['loginctl enable-linger linh', 'systemctl --user daemon-reload', 'systemctl --user enable xdev-ai.service', 'systemctl --user start xdev-ai.service']) assert.ok(out.stdout.includes(command), command);
    assert.deepEqual(pc.changing(), []);
    assert.ok(!existsSync(join(pc.home, '.config')) && !existsSync(pc.data));
    pc.close();
  });
  test('3: with linger off and a no, or nobody to ask, nothing is written and the command is printed', async () => {
    for (const confirm of [undefined, () => false]) for (const linger of [false, undefined]) {
      const pc = computer({ linger }), out = io(pc, { confirm });
      assert.equal(await runCli(['service', 'install', '--data', pc.data], out), 1);
      assert.match(out.stderr, /loginctl enable-linger linh/);
      assert.deepEqual(pc.changing(), []);
      assert.ok(!existsSync(join(pc.home, '.config')));
      pc.close();
    }
  });
  test('3: a yes turns linger on for the person by name, before the service manager is asked; then the unit is written, turned on and started', async () => {
    const asked = [], pc = computer({ linger: false }), out = io(pc, yes(asked));
    assert.equal(await runCli(['service', 'install', '--data', pc.data], out), 0, out.stderr);
    assert.equal(asked.length, 1);
    assert.match(asked[0], /nobody is signed in/);
    assert.match(asked[0], /approve/);
    assert.deepEqual(pc.changing(), ['loginctl enable-linger linh', 'systemctl --user daemon-reload', 'systemctl --user enable xdev-ai.service', 'systemctl --user reset-failed xdev-ai.service', 'systemctl --user start xdev-ai.service']);
    assert.ok(pc.calls.indexOf('loginctl enable-linger linh') < pc.calls.findIndex(line => line.startsWith('systemctl')));
    if (process.platform !== 'win32') assert.equal(statSync(pc.unit).mode & 0o777, 0o600);
    assert.deepEqual(readUnit(readFileSync(pc.unit, 'utf8')), { node: process.execPath, main, data: pc.data, port: 8790 });
    assert.match(out.stdout, /port 8790/);
    pc.close();
  });
  test('3: an administrator is named when linger is refused, and nothing is written', async () => {
    const pc = computer({ linger: false, fail: 'enable-linger' }), out = io(pc, yes([]));
    assert.equal(await runCli(['service', 'install', '--data', pc.data], out), 1);
    assert.match(out.stderr, /administrator.*sudo loginctl enable-linger linh/s);
    assert.ok(!existsSync(pc.unit));
    pc.close();
  });
  test('3 and 4: with a daemon that runs, its port is written and it is not stopped or started', async () => {
    const pc = computer(), daemon = await startDaemon({ data: pc.data, port: 0, log: () => {}, ptyHost: false });
    try {
      const out = io(pc);
      assert.equal(await runCli(['service', 'install', '--data', pc.data], out), 0, out.stderr);
      assert.equal(readUnit(readFileSync(pc.unit, 'utf8')).port, daemon.port);
      assert.ok(!pc.calls.some(line => / start /.test(line)));
      assert.ok(out.stdout.includes(`xdev-ai stop --terminals --data '${pc.data}'`), out.stdout);
      assert.ok(await findDaemon(pc.data, 30_000));
      const given = io(pc);
      assert.equal(await runCli(['service', 'install', '--port', '8801', '--data', pc.data], given), 0, given.stderr);
      assert.equal(readUnit(readFileSync(pc.unit, 'utf8')).port, 8801, 'the port that is given wins');
      assert.match(given.stdout, new RegExp(`port ${daemon.port}.*8801`), 'it says what changed');
    } finally {
      await daemon.stop();
      pc.close();
    }
  });
  test('8: without XDG_RUNTIME_DIR the folder of the person is used; with it, that one', async () => {
    const pc = computer(), out = io(pc);
    assert.equal(await runCli(['service', 'install', '--data', pc.data], out), 0, out.stderr);
    for (const [index, line] of pc.calls.entries()) if (line.startsWith('systemctl')) assert.equal(pc.envs[index].XDG_RUNTIME_DIR, '/run/user/4711', line);
    pc.host.env = { PATH: '/usr/bin', XDG_RUNTIME_DIR: '/run/other' };
    pc.calls.length = pc.envs.length = 0;
    assert.equal(await runCli(['service', 'install', '--data', pc.data], io(pc)), 0);
    assert.ok(pc.envs.every(env => env.XDG_RUNTIME_DIR === '/run/other'));
    pc.close();
  });
  test('9: npx, a computer without systemd, and another system are refused, and nothing is written', async () => {
    for (const [change, says] of [
      [{ host: { main: '/home/linh/.npm/_npx/0a1b/node_modules/@xdev-asia/ai-web/dist/daemon/main.js' } }, /npm install -g @xdev-asia\/ai-web/],
      [{ systemd: false }, /systemd/], [{ manager: false }, /service manager/],
      [{ host: { platform: 'darwin' } }, /Linux/]
    ]) {
      const pc = computer(change), out = io(pc, yes([]));
      assert.equal(await runCli(['service', 'install', '--data', pc.data], out), 1, String(says));
      assert.match(out.stderr, says);
      assert.deepEqual(pc.changing(), []);
      assert.ok(!existsSync(join(pc.home, '.config')));
      pc.close();
    }
  });
  test('plan 1 and 3: a unit of somebody else is left alone, and one that cannot be turned on is taken away or put back', async () => {
    const pc = computer();
    mkdirSync(dirname(pc.unit), { recursive: true });
    writeFileSync(pc.unit, '[Service]\nExecStart=/bin/true\n');
    for (const action of ['install', 'remove']) {
      const out = io(pc);
      assert.equal(await runCli(['service', action, ...(action === 'install' ? ['--data', pc.data] : [])], out), 1);
      assert.match(out.stderr, /was not written by xdev-ai/);
      assert.equal(readFileSync(pc.unit, 'utf8'), '[Service]\nExecStart=/bin/true\n');
    }
    rmSync(pc.unit);
    pc.fail = '--user enable';
    const fresh = io(pc);
    assert.equal(await runCli(['service', 'install', '--data', pc.data], fresh), 1);
    assert.match(fresh.stderr, /Failed: --user enable/);
    assert.ok(!existsSync(pc.unit));
    pc.fail = undefined;
    assert.equal(await runCli(['service', 'install', '--data', pc.data], io(pc)), 0);
    const before = readFileSync(pc.unit, 'utf8');
    pc.fail = '--user enable';
    assert.equal(await runCli(['service', 'install', '--port', '9000', '--data', pc.data], io(pc)), 1);
    assert.equal(readFileSync(pc.unit, 'utf8'), before);
    pc.close();
  });
  test('service without install or remove, and an option it does not take, print the usage', async () => {
    const pc = computer();
    for (const argv of [['service'], ['service', 'start'], ['service', 'remove', '--data', 'x'], ['service', 'install', '--no-open'], ['service', 'install', 'now']]) {
      const out = io(pc);
      assert.equal(await runCli(argv, out), 2, argv.join(' '));
      assert.match(out.stderr, /Usage: xdev-ai[\s\S]*service install/);
    }
    assert.deepEqual(pc.calls, []);
    pc.close();
  });
  test('a port that is no port is refused', async () => {
    const pc = computer();
    for (const port of ['0', '70000', 'x', '1.5']) {
      const out = io(pc);
      assert.equal(await runCli(['service', 'install', '--port', port, '--data', pc.data], out), 2, port);
      assert.match(out.stderr, /port/);
    }
    assert.ok(!existsSync(pc.unit));
    pc.close();
  });
});

describe('with the unit installed', linuxOnly, () => {
  /** systemd as far as `start` and `stop` see it: it runs the program of the unit, and nothing while that one still ends. */
  function withSystemd() {
    const pc = computer(), children = [];
    pc.starts = unit => {
      if (children.some(child => processAlive(child.pid) && child.exitCode === null)) return;
      children.push(spawn(unit.node, [unit.main, '--data', unit.data, '--port', '0'], { stdio: 'ignore', env: { ...process.env, TMPDIR: tmpdir() } }));
    };
    return { pc, children, async end() {
      await runCli(['stop', '--terminals', '--data', pc.data], io(pc));
      for (const child of children) child.kill('SIGKILL');
      pc.close();
    } };
  }
  test('6 and 7: start has systemd start the unit; stop, then start at once, leaves a daemon that answers', { timeout: 120_000 }, async () => {
    const { pc, children, end } = withSystemd();
    try {
      assert.equal(await runCli(['service', 'install', '--data', pc.data], io(pc)), 0);
      const first = io(pc);
      assert.equal(await runCli(['start', '--no-open', '--data', pc.data], first), 0, first.stderr);
      assert.equal(first.spawned, 0, 'no process of its own');
      assert.equal(children.length, 1);
      for (let round = 0; round < 2; round++) {
        const { info } = await findDaemon(pc.data, 30_000);
        assert.equal(await runCli(['stop', '--data', pc.data], io(pc)), 0);
        assert.ok(!processAlive(info.pid) || children.at(-1).exitCode !== null, 'stop waited for the end of the process');
        const again = io(pc);
        assert.equal(await runCli(['start', '--no-open', '--data', pc.data], again), 0, again.stderr);
        assert.ok(await findDaemon(pc.data, 30_000));
      }
      assert.equal(children.length, 3);
      assert.ok(pc.calls.lastIndexOf('systemctl --user reset-failed xdev-ai.service') < pc.calls.lastIndexOf('systemctl --user start xdev-ai.service'));
    } finally {
      await end();
    }
  });
  test('6: another data folder starts as today; another port, and a program that is gone, are refused', async () => {
    const pc = computer(), other = join(pc.home, 'other');
    pc.fail = '--user start';
    assert.equal(await runCli(['service', 'install', '--data', pc.data], io(pc)), 1);
    pc.fail = undefined;
    assert.equal(await runCli(['service', 'install', '--data', pc.data], io(pc)), 0);
    pc.calls.length = 0;
    const elsewhere = io(pc, { timeoutMs: 10, startWaitMs: 50 });
    assert.equal(await runCli(['start', '--no-open', '--data', other], elsewhere), 1);
    assert.equal(elsewhere.spawned, 1);
    const port = io(pc);
    assert.equal(await runCli(['start', '--no-open', '--port', '9001', '--data', pc.data], port), 1);
    assert.match(port.stderr, /port 8790.*xdev-ai service install --port 9001/s);
    writeFileSync(pc.unit, readFileSync(pc.unit, 'utf8').replace(process.execPath, '/opt/gone/node'));
    const gone = io(pc);
    assert.equal(await runCli(['start', '--no-open', '--data', pc.data], gone), 1);
    assert.match(gone.stderr, /\/opt\/gone\/node.*xdev-ai service install --data '/s);
    assert.equal(port.spawned + gone.spawned, 0);
    assert.ok(!pc.calls.some(line => / start /.test(line)));
    pc.close();
  });
});

describe('xdev-ai service remove and status', () => {
  test('10: remove needs no data folder, leaves no file of xDev AI, and stops no daemon', async () => {
    const pc = computer();
    assert.equal(await runCli(['service', 'install', '--data', pc.data], io(pc)), 0);
    // Several editors: a command that needs the data folder would ask for --data.
    for (const editor of ['Code', 'Cursor']) mkdirSync(join(pc.home, '.config', editor, 'User', 'globalStorage', 'xdev-asia.xdev-ai'), { recursive: true });
    pc.calls.length = 0;
    const out = io(pc);
    assert.equal(await runCli(['service', 'remove'], out), 0, out.stderr);
    assert.ok(!existsSync(pc.unit));
    assert.deepEqual(pc.changing(), ['systemctl --user disable xdev-ai.service', 'systemctl --user daemon-reload']);
    assert.match(out.stdout, /loginctl disable-linger linh/, 'linger stays: something else may need it');
    const again = io(pc);
    assert.equal(await runCli(['service', 'remove'], again), 0);
    assert.match(again.stdout, /not installed/);
    pc.close();
  });
  test('11: status tells the five states apart, with a daemon that runs and without one', async () => {
    const pc = computer(), line = async (data = pc.data) => {
      const out = io(pc);
      await runCli(['status', '--data', data], out);
      return out.stdout.split('\n').filter(text => /computer|service/i.test(text) && !text.startsWith('From another')).join('\n');
    };
    assert.match(await line(), /does not start with the computer.*xdev-ai service install --data '/);
    assert.equal(await runCli(['service', 'install', '--data', pc.data], io(pc)), 0);
    assert.match(await line(), /starts with the computer/i);
    assert.doesNotMatch(await line(), /not start/);
    assert.match(await line(join(pc.home, 'other')), new RegExp(`another data folder.*${pc.data}`));
    pc.linger = false;
    assert.match(await line(), /loginctl enable-linger linh/);
    pc.linger = true;
    pc.enabled = false;
    assert.match(await line(), /turned off.*xdev-ai service install/);
    pc.enabled = true;
    writeFileSync(pc.unit, readFileSync(pc.unit, 'utf8').replace(process.execPath, '/opt/gone/node'));
    assert.match(await line(), /\/opt\/gone\/node.*xdev-ai service install/s);
    const daemon = await startDaemon({ data: pc.data, port: 0, log: () => {}, ptyHost: false });
    try {
      assert.match(await line(), /\/opt\/gone\/node/);
    } finally {
      await daemon.stop();
      pc.close();
    }
  });
  test('on another system status says nothing of the service', async () => {
    const pc = computer({ host: { platform: 'darwin' } }), out = io(pc);
    await runCli(['status', '--data', pc.data], out);
    assert.doesNotMatch(out.stdout, /xdev-ai service|with the computer/);
    assert.deepEqual(pc.calls, []);
    pc.close();
  });
});
