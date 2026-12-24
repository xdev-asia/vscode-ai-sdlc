const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } = require('node:fs');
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
/** A played computer has the paths of the real one, and those of Windows cannot go into a unit. */
const notWindows = { skip: process.platform === 'win32' && 'a unit takes no path of Windows' };

/**
 * A computer with systemd, played: `calls` are the commands that were run, `linger` whether the person's services run without a sign-in.
 * `starts` stands for systemd starting the unit: by default a daemon runs in this process then. `active` and `mainPid` are what systemd says of the unit.
 */
function computer(extra = {}) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'xdev-service-')));
  const pc = {
    home, calls: [], envs: [], linger: true, enabled: false, manager: true, systemd: true, fail: undefined, active: 'inactive', mainPid: 0, daemons: [],
    starts(unit) { pc.daemons.push(startDaemon({ data: unit.data, port: 0, log: () => {}, ptyHost: false })); pc.active = 'active'; },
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
      if (line.startsWith('systemctl --user show xdev-ai.service')) return done(0, `${pc.mainPid}\n`);
      if (line.startsWith('systemctl --user is-active')) return done(pc.active === 'active' ? 0 : 3, `${pc.active}\n`);
      if (line.startsWith('systemctl --user stop')) pc.active = 'inactive';
      if (line.startsWith('systemctl --user show')) return done(pc.manager && pc.linger ? 0 : 1);
      if (line.startsWith('systemctl --user is-enabled')) return done(pc.enabled ? 0 : 1, pc.enabled ? 'enabled\n' : 'disabled\n');
      if (line.startsWith('systemctl --user enable')) pc.enabled = true;
      if (line.startsWith('systemctl --user disable')) pc.enabled = false;
      if (line.startsWith('systemctl --user start')) pc.starts?.(readUnit(readFileSync(pc.unit, 'utf8')));
      return done(0);
    },
    ...extra.host
  };
  pc.changing = () => pc.calls.filter(line => !/^loginctl show-user|^systemctl --user (show|is-enabled|is-active)/.test(line));
  pc.data = join(home, 'data');
  pc.close = async () => {
    for (const daemon of pc.daemons) await (await daemon).stop().catch(() => undefined);
    rmSync(home, { recursive: true, force: true });
  };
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
    for (const line of ['StartLimitIntervalSec=300', 'StartLimitBurst=5', 'KillMode=process', 'OOMPolicy=continue', 'Restart=on-failure', 'RestartSec=5', 'RestartPreventExitStatus=4', 'WantedBy=default.target']) assert.ok(lines.includes(line), line);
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
  test('8: PATH and the network variables go along; one with a password is named and is not in the unit', notWindows, async () => {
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
    assert.match(out.stdout, /systemctl --user edit xdev-ai\.service.*a % is written %%.*chmod 600 '.*xdev-ai\.service\.d\/override\.conf'.*xdev-ai stop --data '.*xdev-ai start --data '/s);
    assert.match(out.stdout, /SSH_AUTH_SOCK/, 'a push with a key of an agent can fail');
    await pc.close();
  });
});

describe('xdev-ai service install', notWindows, () => {
  test('review 6: whatever stands before an @ in the address of a proxy stays out of the unit, and out of --dry-run', async () => {
    for (const value of ['http://u:geheim,@proxy', 'http://u:geheim/@proxy', 'geheim@proxy:1']) {
      const pc = computer(), out = io(pc);
      pc.host.env = { PATH: '/usr/bin', https_proxy: value, NO_PROXY: 'a@b' };
      assert.equal(await runCli(['service', 'install', '--dry-run', '--data', pc.data], out), 0, out.stderr);
      assert.doesNotMatch(out.stdout, /geheim/);
      assert.match(out.stdout, /NO_PROXY=a@b/);
      await pc.close();
    }
  });
  test('review 3: while the service runs the daemon of another data folder nothing is written, and the command that ends that one is named', async () => {
    const pc = computer(), other = join(pc.home, 'other');
    assert.equal(await runCli(['service', 'install', '--data', pc.data], io(pc)), 0);
    const before = readFileSync(pc.unit, 'utf8'), out = io(pc);
    assert.equal(await runCli(['service', 'install', '--data', other], out), 1);
    assert.ok(out.stderr.includes(`xdev-ai stop --data '${pc.data}'`), out.stderr);
    assert.equal(readFileSync(pc.unit, 'utf8'), before);
    pc.active = 'inactive';
    const now = io(pc);
    assert.equal(await runCli(['service', 'install', '--data', other], now), 0, now.stderr);
    assert.equal(readUnit(readFileSync(pc.unit, 'utf8')).data, other);
    await pc.close();
  });
  test('review 5: it says where the daemon answers, and is no success when none does', async () => {
    const pc = computer(), out = io(pc);
    assert.equal(await runCli(['service', 'install', '--data', pc.data], out), 0, out.stderr);
    const { info } = await findDaemon(pc.data, 30_000);
    assert.match(out.stdout, new RegExp(`Another program holds port 8790 now, so the daemon runs on port ${info.port}`));
    await pc.close();
    const none = computer({ starts() {} }), failed = io(none, { timeoutMs: 10, startWaitMs: 50 });
    assert.equal(await runCli(['service', 'install', '--data', none.data], failed), 1);
    assert.match(failed.stderr, /is installed.*did not start.*daemon\.log.*systemctl --user status xdev-ai\.service.*xdev-ai service remove/s);
    assert.doesNotMatch(failed.stdout, /starts with the computer/);
    await none.close();
  });
  test('review 10: a Node.js whose path systemd refuses is refused before anything is written', async () => {
    for (const node of ["/opt/o'node/node", '/opt/a"b/node', '/opt/a\\b/node', '/opt/a\tb/node']) {
      const pc = computer({ host: { node } }), out = io(pc);
      assert.equal(await runCli(['service', 'install', '--data', pc.data], out), 1);
      assert.match(out.stderr, /quote, a backslash or a tab/);
      assert.ok(!existsSync(pc.unit));
      await pc.close();
    }
  });
  test('review 11: run again while the daemon is the service\'s own, it asks for no end of the terminals', async () => {
    const pc = computer();
    assert.equal(await runCli(['service', 'install', '--data', pc.data], io(pc)), 0);
    pc.mainPid = process.pid;
    const { info } = await findDaemon(pc.data, 30_000), same = io(pc), changed = io(pc);
    assert.equal(await runCli(['service', 'install', '--port', '8790', '--data', pc.data], same), 0, same.stderr);
    assert.match(same.stdout, /nothing changed/);
    assert.equal(await runCli(['service', 'install', '--port', '8801', '--data', pc.data], changed), 0, changed.stderr);
    assert.match(changed.stdout, /counts after xdev-ai stop --data '.*terminals keep running/);
    assert.doesNotMatch(same.stdout + changed.stdout, /--terminals/);
    assert.equal(info.pid, process.pid);
    await pc.close();
  });
  test('review 11: when it fails after linger was turned on, it says that this stays on', async () => {
    const pc = computer({ linger: false, fail: '--user enable' }), out = io(pc, yes([]));
    assert.equal(await runCli(['service', 'install', '--data', pc.data], out), 1);
    assert.match(out.stderr, /Failed: --user enable\nYour services now run while nobody is signed in\. To undo that: loginctl disable-linger linh/);
    await pc.close();
  });
  test('1: --dry-run prints the unit and the commands, writes nothing and changes nothing', async () => {
    const pc = computer({ linger: false }), out = io(pc, yes([]));
    assert.equal(await runCli(['service', 'install', '--dry-run', '--port', '8799', '--data', pc.data], out), 0, out.stderr);
    assert.match(out.stdout, /ExecStart=.*--port 8799/);
    for (const command of ['loginctl enable-linger linh', 'systemctl --user daemon-reload', 'systemctl --user enable xdev-ai.service', 'systemctl --user start xdev-ai.service']) assert.ok(out.stdout.includes(command), command);
    assert.deepEqual(pc.calls, []);
    assert.ok(!existsSync(join(pc.home, '.config')) && !existsSync(pc.data));
    await pc.close();
  });
  test('3: with linger off and a no, or nobody to ask, nothing is written and the command is printed', async () => {
    for (const confirm of [undefined, () => false]) for (const linger of [false, undefined]) {
      const pc = computer({ linger }), out = io(pc, { confirm });
      assert.equal(await runCli(['service', 'install', '--data', pc.data], out), 1);
      assert.match(out.stderr, /loginctl enable-linger linh/);
      assert.deepEqual(pc.changing(), []);
      assert.ok(!existsSync(join(pc.home, '.config')));
      await pc.close();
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
    await pc.close();
  });
  test('3: an administrator is named when linger is refused, and nothing is written', async () => {
    const pc = computer({ linger: false, fail: 'enable-linger' }), out = io(pc, yes([]));
    assert.equal(await runCli(['service', 'install', '--data', pc.data], out), 1);
    assert.match(out.stderr, /administrator.*sudo loginctl enable-linger linh/s);
    assert.ok(!existsSync(pc.unit));
    await pc.close();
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
      await pc.close();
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
    await pc.close();
  });
  test('9: npx and a computer without systemd are refused, and nothing is written', async () => {
    for (const [change, says] of [
      [{ host: { main: '/home/linh/.npm/_npx/0a1b/node_modules/@xdev-asia/ai-web/dist/daemon/main.js' } }, /npm install -g @xdev-asia\/ai-web/],
      [{ systemd: false }, /systemd/], [{ manager: false }, /service manager/]
    ]) {
      const pc = computer(change), out = io(pc, yes([]));
      assert.equal(await runCli(['service', 'install', '--data', pc.data], out), 1, String(says));
      assert.match(out.stderr, says);
      assert.deepEqual(pc.changing(), []);
      assert.ok(!existsSync(join(pc.home, '.config')));
      await pc.close();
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
    await pc.close();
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
      await pc.close();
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
    assert.equal(await runCli(['stop', '--data', pc.data], io(pc)), 0);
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
    await pc.close();
  });
});

describe('a command where the service is no part of it', linuxOnly, () => {
  test('review 9: a home folder that cannot be read has no service, and start works as without one', async () => {
    const pc = computer(), out = io(pc, { timeoutMs: 10, startWaitMs: 50 });
    pc.host.home = '/dev/null';
    assert.equal(await runCli(['start', '--no-open', '--data', pc.data], out), 1);
    assert.equal(out.spawned, 1);
    const status = io(pc);
    assert.equal(await runCli(['status', '--data', pc.data], status), 3, status.stderr);
    await pc.close();
  });
  test('review 2: a user without a name on this computer can use every command', () => {
    const code = "const os=require('node:os');os.userInfo=()=>{throw new Error('no entry')};const{currentServiceHost}=require(process.argv[1]);const host=currentServiceHost();if(host.user!==String(process.getuid()))process.exit(1)";
    assert.equal(spawnSync(process.execPath, ['-e', code, join(__dirname, '..', 'dist', 'daemon', 'service.js')]).status, 0);
  });
});

describe('xdev-ai service remove and status', notWindows, () => {
  test('review 1: with a daemon that runs, the unit stays until the computer stops, so that no terminal ends with the next stop', async () => {
    const pc = computer(), passing = join(pc.home, 'run', 'systemd', 'user', 'xdev-ai.service');
    pc.host.env = { PATH: '/usr/bin', XDG_RUNTIME_DIR: join(pc.home, 'run') };
    assert.equal(await runCli(['service', 'install', '--data', pc.data], io(pc)), 0);
    const text = readFileSync(pc.unit, 'utf8');
    pc.calls.length = 0;
    assert.equal(await runCli(['service', 'remove'], io(pc)), 0);
    assert.equal(readFileSync(passing, 'utf8'), text);
    assert.ok(!existsSync(pc.unit) && !pc.calls.some(line => / stop /.test(line)));
    // With no daemon in it there is nothing to keep, and a crashed one is not started again.
    assert.equal(await runCli(['service', 'install', '--data', pc.data], io(pc)), 0);
    pc.active = 'activating';
    pc.calls.length = 0;
    assert.equal(await runCli(['service', 'remove'], io(pc)), 0);
    assert.ok(!existsSync(passing) && !existsSync(pc.unit));
    assert.deepEqual(pc.changing(), ['systemctl --user stop xdev-ai.service', 'systemctl --user disable xdev-ai.service', 'systemctl --user daemon-reload']);
    await pc.close();
  });
  test('review 7: remove also works while the service manager of the person does not run', async () => {
    const pc = computer(), link = join(dirname(pc.unit), 'default.target.wants', 'xdev-ai.service');
    assert.equal(await runCli(['service', 'install', '--data', pc.data], io(pc)), 0);
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(pc.unit, link);
    pc.manager = false;
    pc.fail = '--user disable';
    const out = io(pc);
    assert.equal(await runCli(['service', 'remove'], out), 0, out.stderr);
    assert.ok(!existsSync(pc.unit) && !existsSync(link));
    assert.throws(() => statSync(link));
    await pc.close();
  });
  test('review 6: remove names what a person added, where a password can be', async () => {
    const pc = computer(), file = `${pc.unit}.d/override.conf`;
    assert.equal(await runCli(['service', 'install', '--data', pc.data], io(pc)), 0);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, '[Service]\nEnvironment="HTTPS_PROXY=geheim"\n');
    pc.active = 'inactive';
    const out = io(pc);
    assert.equal(await runCli(['service', 'remove'], out), 0, out.stderr);
    assert.ok(out.stdout.includes(`'${file}'`) && existsSync(file));
    assert.doesNotMatch(out.stdout, /geheim/);
    await pc.close();
  });
  test('review 4: stop keeps a daemon off that crashed and is about to be started again', async () => {
    const pc = computer({ starts() {} });
    await runCli(['service', 'install', '--data', pc.data], io(pc, { timeoutMs: 10, startWaitMs: 10 }));
    pc.active = 'activating';
    pc.calls.length = 0;
    const out = io(pc), other = io(pc);
    assert.equal(await runCli(['stop', '--data', pc.data], out), 0);
    assert.match(out.stdout, /not running\. Its service was about to start it, and is stopped now\./);
    assert.deepEqual(pc.changing(), ['systemctl --user stop xdev-ai.service']);
    pc.calls.length = 0;
    assert.equal(await runCli(['stop', '--data', join(pc.home, 'other')], other), 0);
    assert.deepEqual(pc.calls, []);
    await pc.close();
  });
  test('review 5, 8 and 11: status says when no daemon comes up, keeps the port in its commands, and offers nothing that would be refused', async () => {
    const pc = computer({ starts() {} }), line = async (data = pc.data) => { const out = io(pc); await runCli(['status', '--data', data], out); return out.stdout; };
    await runCli(['service', 'install', '--port', '18791', '--data', pc.data], io(pc, { timeoutMs: 10, startWaitMs: 10 }));
    for (const [active, says] of [['activating', /is starting its daemon, or tries again/], ['failed', /gave up/]]) {
      pc.active = active;
      const text = await line();
      assert.match(text, says);
      assert.match(text, /journalctl --user -u xdev-ai\.service/);
      assert.doesNotMatch(text, /It starts with the computer/);
    }
    const other = join(pc.home, 'other');
    assert.ok((await line(other)).includes(`xdev-ai stop --data '${pc.data}', then xdev-ai service install --data '${other}'`));
    writeFileSync(pc.unit, readFileSync(pc.unit, 'utf8').replace(process.execPath, '/opt/gone/node'));
    assert.match(await line(), /xdev-ai service install --port 18791 --data '/);
    rmSync(pc.unit);
    pc.systemd = false;
    assert.doesNotMatch(await line(), /service install/);
    await pc.close();
  });
  test('10: remove needs no data folder, leaves no file of xDev AI, and stops no daemon', async () => {
    const pc = computer();
    assert.equal(await runCli(['service', 'install', '--data', pc.data], io(pc)), 0);
    // Several editors: a command that needs the data folder would ask for --data.
    for (const editor of ['Code', 'Cursor']) mkdirSync(join(pc.home, '.config', editor, 'User', 'globalStorage', 'xdev-asia.xdev-ai'), { recursive: true });
    pc.calls.length = 0;
    pc.host.env = { PATH: '/usr/bin', XDG_RUNTIME_DIR: join(pc.home, 'run') };
    const out = io(pc);
    assert.equal(await runCli(['service', 'remove'], out), 0, out.stderr);
    assert.ok(!existsSync(pc.unit));
    assert.ok(await findDaemon(pc.data, 30_000), 'the daemon goes on');
    assert.deepEqual(pc.changing(), ['systemctl --user disable xdev-ai.service', 'systemctl --user daemon-reload']);
    assert.match(out.stdout, /loginctl disable-linger linh/, 'linger stays: something else may need it');
    const again = io(pc);
    assert.equal(await runCli(['service', 'remove'], again), 0);
    assert.match(again.stdout, /not installed/);
    await pc.close();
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
      await pc.close();
    }
  });
});

describe('xdev-ai service on every system', () => {
  test('9: a system that is not Linux is refused, and nothing is written', async () => {
    for (const platform of ['win32', 'darwin']) {
      const pc = computer({ host: { platform } }), out = io(pc, yes([]));
      assert.equal(await runCli(['service', 'install', '--data', pc.data], out), 1, platform);
      assert.match(out.stderr, /on Linux only/);
      assert.deepEqual(pc.calls, []);
      assert.ok(!existsSync(join(pc.home, '.config')));
      await pc.close();
    }
  });
  test('service without install or remove, and an option it does not take, print the usage', async () => {
    const pc = computer();
    for (const argv of [['service'], ['service', 'start'], ['service', 'remove', '--data', 'x'], ['service', 'install', '--no-open'], ['service', 'install', 'now']]) {
      const out = io(pc);
      assert.equal(await runCli(argv, out), 2, argv.join(' '));
      assert.match(out.stderr, /Usage: xdev-ai[\s\S]*service install/);
    }
    assert.deepEqual(pc.calls, []);
    await pc.close();
  });
  test('a port that is no port is refused', async () => {
    const pc = computer();
    for (const port of ['0', '70000', 'x', '1.5']) {
      const out = io(pc);
      assert.equal(await runCli(['service', 'install', '--port', port, '--data', pc.data], out), 2, port);
      assert.match(out.stderr, /port/);
    }
    assert.ok(!existsSync(pc.unit));
    await pc.close();
  });
  test('on another system status says nothing of the service', async () => {
    const pc = computer({ host: { platform: 'darwin' } }), out = io(pc);
    await runCli(['status', '--data', pc.data], out);
    assert.doesNotMatch(out.stdout, /xdev-ai service|with the computer/);
    assert.deepEqual(pc.calls, []);
    await pc.close();
  });
});
