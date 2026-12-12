// Runs inside the extension host of a real VS Code window (`node e2e/run.cjs load`): many AI terminals are open,
// each a busy stand-in for Claude Code (fake-claude.cjs under XDEV_E2E_LOAD), and the extension host is measured.
// It measures and prints; it fails only when the terminals do not open.
// The mode (XDEV_E2E_LOAD_MODE) says what the stand-ins run: quota (as shipped), off (no status line), precheck and
// cap2 and both (the proposed fixes, applied by the stand-in only; nothing of src/ or media/ changes).
const vscode = require('vscode');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { existsSync, readFileSync, writeFileSync, mkdtempSync, rmSync } = require('node:fs');
const { monitorEventLoopDelay } = require('node:perf_hooks');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { sleep, steps, until } = require('./steps.cjs');

const lines = file => existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
const cpuTimes = () => os.cpus().reduce((sum, cpu) => ({
  busy: sum.busy + cpu.times.user + cpu.times.sys + cpu.times.irq, total: sum.total + cpu.times.user + cpu.times.sys + cpu.times.irq + cpu.times.idle
}), { busy: 0, total: 0 });
const percentile = (sorted, p) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] : 0;
const mean = values => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
const ms2 = value => Math.round(value / 1e4) / 100;

/** The event loop delay of this extension host while `during` runs (or for `during` ms). */
async function watch(label, during) {
  const delay = monitorEventLoopDelay({ resolution: 10 });
  const started = Date.now();
  const cpuFrom = process.cpuUsage();
  delay.enable();
  if (typeof during === 'number') await sleep(during); else await during();
  delay.disable();
  const cpu = process.cpuUsage(cpuFrom);
  return { label, seconds: Math.round((Date.now() - started) / 100) / 10, loopDelayMs: { p50: ms2(delay.percentile(50)), p99: ms2(delay.percentile(99)), max: ms2(delay.max) }, hostCpuMs: Math.round((cpu.user + cpu.system) / 1000) };
}

/**
 * The CPU time of the whole machine per status line run, for each form of the command, from runs one after the other
 * in a window that does nothing else: the busy time of all processors minus what an idle stretch of the same length
 * costs, divided by the runs. It counts bash.exe, node, and anything else on the machine in that time.
 */
function calibrate() {
  const bash = [process.env.CLAUDE_CODE_GIT_BASH_PATH, 'C:\\Program Files\\Git\\bin\\bash.exe'].find(path => path && existsSync(path));
  if (!bash) return 'no Git Bash here; not measured';
  const directory = mkdtempSync(join(tmpdir(), 'xdev-load-'));
  try {
    const hook = `node -e "require(process.env.XDEV_AI_QUOTA_HOOK)"`;
    const precheck = `d="$CLAUDE_CONFIG_DIR"; if read -r t 2>/dev/null < "$d/.xdev-quota.stamp" && read -r x 2>/dev/null < "$d/.xdev-quota.txt" && printf -v n '%(%s)T' -1 && [[ $t =~ ^[0-9]{1,10}$ ]] && [ "$t" -gt "$((n - 30))" ] && [ "$t" -le "$n" ]; then printf %s "$x"; else ${hook}; fi`;
    const env = { ...process.env, CLAUDE_CONFIG_DIR: directory, XDEV_AI_QUOTA_HOOK: join(process.env.XDEV_E2E_ROOT, 'media', 'claude-quota.cjs') };
    const input = JSON.stringify({ rate_limits: { five_hour: { used_percentage: 10, resets_at: 4102444800 } } });
    const stamp = join(directory, '.xdev-quota.stamp');
    const runs = 60;
    const sample = command => {
      // The stamp must be fresh for the "skip" form and missing for the "stale" form; a round is far shorter than 30 s.
      if (/^skip/.test(command.name)) { writeFileSync(stamp, `${Math.floor(Date.now() / 1000)}\n`); writeFileSync(join(directory, '.xdev-quota.txt'), '5h 10%\n'); } else rmSync(stamp, { force: true });
      const from = cpuTimes();
      const t0 = Date.now();
      for (let index = 0; index < runs; index++) spawnSync(bash, ['-c', command.text], { input, env, windowsHide: true });
      const to = cpuTimes();
      return { name: command.name, wallMsPerRun: Math.round((Date.now() - t0) / runs), busyMs: to.busy - from.busy, totalMs: to.total - from.total, wallMs: Date.now() - t0 };
    };
    // Three rounds, the forms in turn in each, an idle stretch before each form; the median of the rounds is reported.
    const forms = [{ name: 'bash only (true)', text: 'true' }, { name: 'shipped (bash + node)', text: hook }, { name: 'skip (bash built-ins only)', text: precheck }, { name: 'stale (bash + node)', text: precheck }];
    const rounds = [];
    for (let round = 0; round < 3; round++) {
      for (const form of forms) {
        const idleFrom = cpuTimes();
        const idleStart = Date.now();
        spawnSync(process.execPath, ['-e', 'setTimeout(()=>{},3000)']);
        const idleRate = (cpuTimes().busy - idleFrom.busy) / (Date.now() - idleStart);
        const row = sample(form);
        rounds.push({ form: form.name, wallMsPerRun: row.wallMsPerRun, cpu: (row.busyMs - idleRate * row.wallMs) / runs });
      }
    }
    const median = values => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
    const rows = forms.map(form => {
      const mine = rounds.filter(round => round.form === form.name);
      return { form: form.name, wallMsPerRun: median(mine.map(round => round.wallMsPerRun)), machineCpuMsPerRun: Math.round(median(mine.map(round => round.cpu))), machineCpuMsPerRunRounds: mine.map(round => Math.round(round.cpu)) };
    });
    console.log(`LOAD-CALIBRATION ${JSON.stringify({ runs, rows })}`);
    return JSON.stringify(rows);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

exports.run = async () => {
  const account = process.env.XDEV_E2E_ACCOUNT;
  const terminalLog = process.env.XDEV_E2E_TERMINAL_LOG;
  const loadLog = process.env.XDEV_E2E_LOAD_LOG;
  const mode = process.env.XDEV_E2E_LOAD_MODE ?? 'quota';
  const count = Number(process.env.XDEV_E2E_TERMINALS ?? 10);
  const seconds = Number(process.env.XDEV_E2E_LOAD_SECONDS ?? 60);
  const { step, finish } = steps();

  if (process.env.XDEV_E2E_LOAD_CALIBRATE) {
    await step('the CPU of one status line run, by form of the command', async () => {
      await vscode.extensions.getExtension('xdev-asia.xdev-ai').activate();
      await sleep(5_000);
      return calibrate();
    });
    finish();
    return;
  }

  await step(`${count} AI terminals open, each a busy stand-in (mode ${mode})`, async () => {
    await vscode.extensions.getExtension('xdev-asia.xdev-ai').activate();
    for (let index = 0; index < count; index++) {
      void vscode.commands.executeCommand('xdevAi.openTerminal', account);
      await sleep(500);
    }
    await until(() => lines(terminalLog).length >= count, 120_000, `${count} sessions starting`);
    const withSettings = lines(terminalLog).filter(start => start.argv.includes('--settings')).length;
    if (mode !== 'off' && withSettings !== count) throw new Error(`${withSettings} of ${count} sessions got --settings`);
    if (mode === 'off' && withSettings) throw new Error(`${withSettings} sessions got --settings`);
    return `${vscode.window.terminals.length} terminals, ${withSettings} started with --settings`;
  });

  await step(`the extension host is measured for ${seconds} s`, async () => {
    await sleep(5_000);
    // A second view of the same thing: how late a 100 ms timer fires.
    const late = [];
    let expected = Date.now() + 100;
    const timer = setInterval(() => { late.push(Math.max(0, Date.now() - expected)); expected = Date.now() + 100; }, 100);
    const from = Date.now();
    const before = cpuTimes();
    const host = await watch('steady', seconds * 1_000);
    const after = cpuTimes();
    clearInterval(timer);
    const to = Date.now();
    const events = lines(loadLog).filter(entry => entry.at >= from && entry.at < to);
    const started = events.filter(entry => entry.event === 'start').length;
    const ended = events.filter(entry => entry.event === 'end');
    late.sort((a, b) => a - b);
    const result = {
      mode, terminals: count, seconds, eventMs: Number(process.env.XDEV_E2E_LOAD_EVENT_MS ?? 1000),
      sessionsWithStatusLine: lines(loadLog).filter(entry => entry.event === 'session' && entry.statusLine).length,
      statusLineStarted: started, nodeStarted: events.filter(entry => entry.event === 'node').length,
      finishedWallMsMean: Math.round(mean(ended.filter(entry => entry.outcome === 0).map(entry => entry.ms))), spawnMsMean: Math.round(mean(ended.filter(entry => entry.spawnMs !== undefined).map(entry => entry.spawnMs))), runsWithAddItemError: ended.filter(entry => entry.addItem).length, spawnNeverReported: ended.filter(entry => entry.spawnMs === undefined).length, cancelledAgeMsMean: Math.round(mean(ended.filter(entry => entry.outcome === 'cancelled').map(entry => entry.ms))), endedOk: ended.filter(entry => entry.outcome === 0).length, endedCancelled: ended.filter(entry => entry.outcome === 'cancelled').length,
      eventLoopDelayMs: host.loopDelayMs, timerLateMs: { p50: percentile(late, 0.5), p99: percentile(late, 0.99), max: late.at(-1) ?? 0 },
      extensionHostCpuMs: host.hostCpuMs, machineCpuBusyPercent: Math.round((after.busy - before.busy) / (after.total - before.total) * 1000) / 10
    };
    console.log(`LOAD-RESULT ${JSON.stringify(result)}`);
    return JSON.stringify(result);
  });

  if (process.env.XDEV_E2E_LOAD_PROBES) {
    await step('other suspects, with the terminals open', async () => {
      const results = [];
      results.push(await watch('idle', 20_000));
      // A focus change of the window cannot be made from an extension host. The nearest thing that runs the same code:
      // the view's visibility changes, which fire accountsChanged, as the focus listener does while the view is shown.
      results.push(await watch('view shown and hidden 20 times', async () => {
        for (let index = 0; index < 20; index++) {
          await vscode.commands.executeCommand('xdevAi.manageTerminalAccounts');
          await sleep(200);
          await vscode.commands.executeCommand('workbench.action.closeSidebar');
          await sleep(200);
        }
      }));
      // The same code as the focus listener of src/usage-status.ts runs, with the accounts due (forced).
      results.push(await watch('xdevAi.refreshUsage 10 times (claude auth status per account)', async () => {
        for (let index = 0; index < 10; index++) await vscode.commands.executeCommand('xdevAi.refreshUsage');
      }));
      await vscode.commands.executeCommand('xdevAi.overview');
      await sleep(1_000);
      results.push(await watch('Overview open, its 5 s timer, 30 s', 30_000));
      const some = vscode.window.terminals.slice(0, 5);
      results.push(await watch('Overview open, 5 terminals closed and 5 opened', async () => {
        for (const terminal of some) { terminal.dispose(); await sleep(300); }
        for (let index = 0; index < 5; index++) { void vscode.commands.executeCommand('xdevAi.openTerminal', account); await sleep(700); }
        await sleep(5_000);
      }));
      for (const result of results) console.log(`LOAD-PROBE ${JSON.stringify(result)}`);
      return results.map(result => `${result.label}: p99 ${result.loopDelayMs.p99} max ${result.loopDelayMs.max} ms, host CPU ${result.hostCpuMs} ms in ${result.seconds} s`).join('\n      ');
    });
  }
  finish();
};
