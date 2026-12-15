// Spec phase 1 check 7 (docs/specs/2026-12-12-standalone-web-design.md): the daemon under twenty busy terminals of one account. Not part of
// `npm test` (it takes minutes); run it with `npm run build && npm run test:load`.
//
//   node e2e/run-daemon-load.cjs [--seconds 60] [--terminals 20] [--settings 2,-1]
//
// For each value of xdevAi.quotaCapture.terminalsPerAccount (default 2, then -1) it starts a daemon of its own in a temporary data folder, adds
// a Claude account whose CLI is e2e/fake-claude.cjs with XDEV_E2E_LOAD (mode `both`: the settings file and the pre-check the daemon gives
// terminals of its account; the stand-in redraws a screen every 100 ms and runs the statusLine command of its --settings file after simulated
// messages), opens the terminals through POST /api/accounts/open, and for --seconds samples GET /api/health every 100 ms.
// It prints one JSON report on standard output (progress goes to standard error):
// - healthMs: p50, p99, max of the time GET /api/health took, each on a new connection (connect included), one request at a time.
// - eventLoopDelayMs: the daemon's `monitorEventLoopDelay` (10 ms resolution, so even an idle loop reads about 10 ms), measured INSIDE the
//   daemon: the daemon runs in a child process of this script (`--daemon`, below) that loads dist/daemon/main.js unchanged and answers
//   over the IPC channel, so nothing is added to the daemon's API and the sampler does not share its event loop.
// - window: when the measuring started and ended, and its length in ms (the health samples, the event loop delay and the counts below
//   are of this window only), and runsOutsideIt: status line runs started before or after it (while the terminals opened or closed).
// - statusLine: the status line commands the stand-in started inside the window (fake-claude.cjs log), and nodeStarts: starts of `node`
//   inside them (the node shim logs whole seconds, so its count may hold up to one second before the window). `sessions` counts all.
// On Windows it needs Git Bash (as Claude Code does for the status line); without it, it says so and ends.
const { fork } = require('node:child_process');
const { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } = require('node:fs');
const { request } = require('node:http');
const os = require('node:os');
const { join } = require('node:path');
const { monitorEventLoopDelay } = require('node:perf_hooks');

const dist = join(__dirname, '..', 'dist', 'daemon');

/** The daemon, unchanged, in its own process, with its event loop delay on the IPC channel. */
async function daemonProcess(data) {
  const { startDaemon } = require(join(dist, 'main.js'));
  const daemon = await startDaemon({ data, port: 0, log: line => { try { appendFileSync(join(data, 'daemon.log'), `${line}\n`); } catch { /* no log */ } } });
  const histogram = monitorEventLoopDelay({ resolution: 10 });
  histogram.enable();
  const ms = nanoseconds => Math.round(nanoseconds / 1e4) / 100;
  process.on('message', message => {
    if (message === 'reset') histogram.reset();
    else if (message === 'delay') process.send({ delay: { p50: ms(histogram.percentile(50)), p99: ms(histogram.percentile(99)), max: ms(histogram.max), mean: ms(histogram.mean), samples: histogram.count } });
    else if (message === 'stop') daemon.stop().then(() => process.exit(0), () => process.exit(1));
  });
  process.send({ port: daemon.port });
}

function option(argv, name, fallback) {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : fallback;
}

const percentile = (sorted, p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] : null);
const round = value => (value === null ? null : Math.round(value * 100) / 100);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const log = text => process.stderr.write(`${text}\n`);

/** A request on a connection of its own (the daemon closes idle keep-alive connections after 5 s). */
function call(port, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = request({
      host: '127.0.0.1', port, path, method, agent: false,
      headers: { Host: `127.0.0.1:${port}`, ...(data === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }), ...headers },
    }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json; try { json = JSON.parse(text); } catch { json = undefined; }
        resolve({ status: response.statusCode, text, json });
      });
    });
    req.on('error', reject);
    req.end(data);
  });
}

function gitBash() {
  if (process.platform !== 'win32') return '/bin/sh';
  return [process.env.CLAUDE_CODE_GIT_BASH_PATH, 'C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files (x86)\\Git\\bin\\bash.exe'].find(path => path && existsSync(path));
}

/** The CLI of the account: a program the daemon starts that runs fake-claude.cjs with the load variables, as e2e/run.cjs gives them. */
function writeClaude(bin, files) {
  const fake = join(__dirname, 'fake-claude.cjs');
  const variables = {
    XDEV_E2E_TERMINAL_LOG: files.terminalLog, XDEV_E2E_STAY: '1', XDEV_E2E_LOAD: '1', XDEV_E2E_LOAD_LOG: files.loadLog,
    XDEV_E2E_NODE_SHIM: files.shim, XDEV_E2E_LOAD_MODE: 'both', XDEV_E2E_LOAD_EVENT_MS: process.env.XDEV_E2E_LOAD_EVENT_MS ?? '1000',
  };
  // The daemon gives a terminal no session id; the stand-in treats a start without one as a call that is not a session and ends.
  if (process.platform === 'win32') {
    const file = join(bin, 'claude.cmd');
    writeFileSync(file, `@echo off\r\n${Object.entries(variables).map(([name, value]) => `set "${name}=${value}"\r\n`).join('')}"${process.execPath}" "${fake}" --session-id load %*\r\n`);
    return file;
  }
  const file = join(bin, 'claude');
  writeFileSync(file, `#!/bin/sh\n${Object.entries(variables).map(([name, value]) => `export ${name}='${value}'\n`).join('')}exec "${process.execPath}" "${fake}" --session-id load "$@"\n`);
  chmodSync(file, 0o755);
  return file;
}

/** A `node` that logs each start to the load log and runs the real one, first on the PATH of the status line runs. */
function writeShim(shim) {
  mkdirSync(shim);
  writeFileSync(join(shim, 'node'), `#!/bin/sh\nprintf '{"event":"node","at":%(%s)T000}\\n' -1 >> "$XDEV_E2E_LOAD_LOG"\nexec "${process.execPath.replace(/\\/g, '/')}" "$@"\n`, { mode: 0o755 });
}

async function trial({ perAccount, seconds, terminals }) {
  const { DaemonSettings } = require(join(dist, 'settings.js'));
  const { provenRequest } = require(join(dist, 'cli.js'));
  const { findPtyHost } = require(join(dist, 'pty-client.js'));
  const root = realpathSync.native(mkdtempSync(join(os.tmpdir(), 'xdev-load-')));
  const [data, bin, work, shim] = ['data', 'bin', 'work', 'shim'].map(name => join(root, name));
  for (const folder of [data, bin, work]) mkdirSync(folder);
  writeShim(shim);
  const files = { loadLog: join(root, 'load-log.jsonl'), terminalLog: join(root, 'terminal-log.jsonl'), shim };
  writeFileSync(files.loadLog, '');
  const settings = new DaemonSettings({ dataFolder: data });
  await settings.set('xdevAi.claudeExecutable', writeClaude(bin, files));
  await settings.set('xdevAi.quotaCapture.terminalsPerAccount', perAccount);
  // The folder must be trusted for the daemon to give the terminals the quota status line.
  writeFileSync(join(data, 'trust.json'), JSON.stringify({ folders: [work] }));

  const child = fork(__filename, ['--daemon', data], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const message = predicate => new Promise((resolve, reject) => {
    const onMessage = value => { if (predicate(value)) { child.off('message', onMessage); child.off('exit', onExit); resolve(value); } };
    const onExit = code => { child.off('message', onMessage); reject(new Error(`the daemon process ended with ${code}`)); };
    child.on('message', onMessage);
    child.once('exit', onExit);
  });
  try {
    const { port } = await Promise.race([message(value => value?.port), sleep(60_000).then(() => { throw new Error('the daemon did not start within 60 s'); })]);
    const origin = `http://127.0.0.1:${port}`;
    const code = (await provenRequest(port, readFileSync(join(data, 'daemon.key')), 'code', 30_000)).code;
    const { secret } = (await call(port, '/api/session', { method: 'POST', headers: { Origin: origin }, body: { code } })).json;
    const headers = { Origin: origin, Authorization: `Bearer ${secret}` };
    const post = (path, body) => call(port, path, { method: 'POST', headers, body });

    const account = await post('/api/accounts/add', { provider: 'claude', name: 'load' });
    if (account.status !== 200) throw new Error(`adding the account answered ${account.status}: ${account.text}`);
    const opened = [];
    let next = 0;
    log(`terminalsPerAccount ${perAccount}: opening ${terminals} terminals (daemon on port ${port})`);
    // Five at a time: starting a terminal is a process start (PowerShell, then the stand-in) and the machine is shared with the load.
    await Promise.all(Array.from({ length: 5 }, async () => {
      while (next < terminals) {
        next++;
        const answer = await post('/api/accounts/open', { account: account.json.id, action: 'open', cwd: work });
        if (answer.status !== 200) throw new Error(`opening a terminal answered ${answer.status}: ${answer.text}`);
        opened.push(answer.json);
      }
    }));
    const capturing = opened.filter(entry => entry.capture).length;
    log(`  ${opened.length} terminals open, ${capturing} with the quota status line; measuring for ${seconds} s`);

    child.send('reset');
    const latencies = [];
    let errors = 0;
    const windowStart = Date.now();
    const end = windowStart + seconds * 1000;
    let due = Date.now();
    while (Date.now() < end) {
      const started = process.hrtime.bigint();
      try {
        const answer = await call(port, '/api/health', { headers });
        if (answer.status !== 200) errors++;
        else latencies.push(Number(process.hrtime.bigint() - started) / 1e6);
      } catch {
        errors++;
      }
      due += 100;
      await sleep(Math.max(0, due - Date.now()));
    }
    const windowEnd = Date.now();
    child.send('delay');
    const { delay } = await message(value => value?.delay);
    const alive = (await call(port, '/api/terminals', { headers })).json;
    latencies.sort((a, b) => a - b);

    // Only what happened inside the measured window counts: runs started while the terminals were opening, or after it, are left out.
    // `start` and `end` carry the run's start in ms; the node shim writes whole seconds, so its window starts at the second of windowStart.
    const all = readFileSync(files.loadLog, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
    const inWindow = entry => entry.event === 'session' || (typeof entry.at === 'number' && entry.at < windowEnd &&
      entry.at >= (entry.event === 'node' ? Math.floor(windowStart / 1000) * 1000 : windowStart));
    const entries = all.filter(inWindow);
    const count = event => entries.filter(entry => entry.event === event).length;
    const ends = entries.filter(entry => entry.event === 'end');
    return {
      terminalsPerAccount: perAccount,
      seconds,
      window: { startedAt: new Date(windowStart).toISOString(), endedAt: new Date(windowEnd).toISOString(), ms: windowEnd - windowStart, runsOutsideIt: all.filter(entry => entry.event === 'start').length - count('start') },
      terminalsOpened: opened.length,
      terminalsWithStatusLine: capturing,
      terminalsStillOpen: Array.isArray(alive) ? alive.length : (alive?.terminals?.length ?? null),
      health: { samples: latencies.length, errors, p50Ms: round(percentile(latencies, 50)), p99Ms: round(percentile(latencies, 99)), maxMs: round(latencies.at(-1) ?? null) },
      eventLoopDelayMs: { ...delay, resolutionMs: 10 },
      statusLine: { sessions: count('session'), runs: count('start'), finished: ends.length, cancelled: ends.filter(entry => entry.outcome === 'cancelled').length, addItemFaults: ends.filter(entry => entry.addItem).length, nodeStarts: count('node') },
      within: { healthP99Under200Ms: (percentile(latencies, 99) ?? Infinity) < 200, eventLoopP99Under50Ms: delay.p99 < 50 },
    };
  } finally {
    if (child.connected) child.send('stop');
    await Promise.race([new Promise(resolve => child.once('exit', resolve)), sleep(10_000)]);
    child.kill();
    // The pty host is detached and outlives the daemon: end it with its terminals.
    const record = findPtyHost(data);
    if (record) try { process.kill(record.pid); } catch { /* gone */ }
    await sleep(500);
    try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* left in the temporary folder */ }
  }
}

async function main(argv) {
  const report = await run(argv);
  process.stdout.write(typeof report === 'string' ? `${report}\n` : `${JSON.stringify(report, null, 2)}\n`);
}

/** The report (an object), or the text that says nothing was run. */
async function run(argv) {
  if (!existsSync(join(dist, 'main.js'))) throw new Error('dist/ is missing: run `npm run build` first.');
  if (!gitBash()) return 'SKIP  the load run needs Git Bash on Windows (the status line runs through it); nothing was run.';
  const seconds = Number(option(argv, '--seconds', 60));
  const terminals = Number(option(argv, '--terminals', 20));
  const settings = String(option(argv, '--settings', '2,-1')).split(',').map(Number);
  if (!(seconds > 0) || !Number.isInteger(terminals) || terminals < 1 || settings.some(value => !Number.isInteger(value))) throw new Error('Usage: node e2e/run-daemon-load.cjs [--seconds 60] [--terminals 20] [--settings 2,-1]');
  // A pty host left by an earlier run of a different build is not this run's concern: each trial has a data folder of its own.
  const results = [];
  for (const perAccount of settings) results.push(await trial({ perAccount, seconds, terminals }));
  const cpus = os.cpus();
  return {
    machine: { platform: process.platform, release: os.release(), cpu: cpus[0]?.model.trim(), logicalCpus: cpus.length, memoryGiB: Math.round(os.totalmem() / 2 ** 30), node: process.version },
    measuredAt: new Date().toISOString(),
    eventLoopDelayMeasuredIn: 'the daemon process (a child of this script that runs dist/daemon/main.js unchanged); the health sampler runs in this script\'s process',
    results,
  };
}

module.exports = { run };

if (process.argv[2] === '--daemon') {
  daemonProcess(process.argv[3]).catch(error => {
    process.stderr.write(`${error.stack}\n`);
    process.exit(1);
  });
} else if (require.main === module) {
  main(process.argv.slice(2)).then(() => process.exit(0), error => {
    process.stderr.write(`${error.stack}\n`);
    process.exit(1);
  });
}
