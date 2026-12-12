// Runs inside the extension host of a real VS Code window (`node e2e/run.cjs load`): many AI terminals are open,
// each a busy stand-in for Claude Code (fake-claude.cjs under XDEV_E2E_LOAD), and the extension host is measured.
// It measures and prints; it fails only when the terminals do not open.
const vscode = require('vscode');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { existsSync, readFileSync, writeFileSync, mkdtempSync, rmSync } = require('node:fs');
const { monitorEventLoopDelay } = require('node:perf_hooks');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { sleep, steps, until } = require('./steps.cjs');

const lines = file => existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
const busy = () => os.cpus().reduce((sum, cpu) => sum + cpu.times.user + cpu.times.sys + cpu.times.irq, 0);
const total = () => os.cpus().reduce((sum, cpu) => sum + cpu.times.user + cpu.times.sys + cpu.times.irq + cpu.times.idle, 0);
const percentile = (sorted, p) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] : 0;

exports.run = async () => {
  const account = process.env.XDEV_E2E_ACCOUNT;
  const terminalLog = process.env.XDEV_E2E_TERMINAL_LOG;
  const loadLog = process.env.XDEV_E2E_LOAD_LOG;
  const mode = process.env.XDEV_E2E_LOAD_MODE ?? 'quota';
  const count = Number(process.env.XDEV_E2E_TERMINALS ?? 10);
  const seconds = Number(process.env.XDEV_E2E_LOAD_SECONDS ?? 60);
  const { step, finish } = steps();

  await step(`${count} AI terminals open, each a busy stand-in (${mode === 'quota' ? 'with' : 'without'} the quota status line)`, async () => {
    await vscode.extensions.getExtension('xdev-asia.xdev-ai').activate();
    for (let index = 0; index < count; index++) {
      void vscode.commands.executeCommand('xdevAi.openTerminal', account);
      await sleep(500);
    }
    await until(() => lines(terminalLog).length >= count, 120_000, `${count} sessions starting`);
    const withSettings = lines(terminalLog).filter(start => start.argv.includes('--settings')).length;
    if (mode === 'quota' && withSettings !== count) throw new Error(`${withSettings} of ${count} sessions got --settings`);
    if (mode === 'off' && withSettings) throw new Error(`${withSettings} sessions got --settings`);
    return `${vscode.window.terminals.length} terminals, ${withSettings} started with --settings`;
  });

  await step(`the extension host is measured for ${seconds} s`, async () => {
    await sleep(5_000);
    const delay = monitorEventLoopDelay({ resolution: 10 });
    // A second view of the same thing: how late a 100 ms timer fires.
    const late = [];
    let expected = Date.now() + 100;
    const timer = setInterval(() => { late.push(Math.max(0, Date.now() - expected)); expected = Date.now() + 100; }, 100);
    const from = Date.now();
    const cpuFrom = process.cpuUsage();
    const busyFrom = busy();
    const totalFrom = total();
    delay.enable();
    await sleep(seconds * 1_000);
    delay.disable();
    clearInterval(timer);
    const to = Date.now();
    const cpu = process.cpuUsage(cpuFrom);
    const machine = (busy() - busyFrom) / (total() - totalFrom);
    const runs = lines(loadLog).filter(run => run.at >= from && run.at < to);
    const ok = runs.filter(run => run.outcome === 0);
    late.sort((a, b) => a - b);
    const ms = value => Math.round(value / 1e4) / 100;
    const result = {
      mode, terminals: count, seconds,
      eventLoopDelayMs: { p50: ms(delay.percentile(50)), p99: ms(delay.percentile(99)), max: ms(delay.max) },
      timerLateMs: { p50: percentile(late, 0.5), p99: percentile(late, 0.99), max: late.at(-1) ?? 0 },
      statusLineStarted: runs.length, statusLineSucceeded: ok.length,
      statusLineWallMsSum: runs.reduce((sum, run) => sum + run.ms, 0),
      statusLineWallMsMean: runs.length ? Math.round(runs.reduce((sum, run) => sum + run.ms, 0) / runs.length) : 0,
      extensionHostCpuMs: Math.round((cpu.user + cpu.system) / 1000),
      machineCpuBusyPercent: Math.round(machine * 1000) / 10
    };
    // CPU time of one status line run, measured on its own, to turn the run count into CPU time (Windows only).
    if (process.platform === 'win32') {
      const directory = mkdtempSync(join(tmpdir(), 'xdev-load-'));
      try {
        const input = join(directory, 'input.json');
        const script = join(directory, 'measure.ps1');
        writeFileSync(input, JSON.stringify({ rate_limits: { five_hour: { used_percentage: 10, resets_at: 4102444800 } } }));
        writeFileSync(script, [
          `$env:CLAUDE_CONFIG_DIR = '${directory}'`, `$env:XDEV_AI_QUOTA_HOOK = '${join(process.env.XDEV_E2E_ROOT, 'media', 'claude-quota.cjs')}'`,
          '$cpu = @(1..20 | ForEach-Object {',
          '  $psi = New-Object System.Diagnostics.ProcessStartInfo',
          '  $psi.FileName = (Get-Command node).Source',
          `  $psi.Arguments = '-e "require(process.env.XDEV_AI_QUOTA_HOOK)"'`,
          '  $psi.RedirectStandardInput = $true; $psi.RedirectStandardOutput = $true; $psi.UseShellExecute = $false; $psi.CreateNoWindow = $true',
          '  $p = [System.Diagnostics.Process]::Start($psi)',
          `  $p.StandardInput.Write([IO.File]::ReadAllText('${input}')); $p.StandardInput.Close()`,
          '  $p.StandardOutput.ReadToEnd() | Out-Null; $p.WaitForExit(); $p.TotalProcessorTime.TotalMilliseconds })',
          '($cpu | Measure-Object -Average).Average'
        ].join('\n'));
        const out = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script], { encoding: 'utf8' }).stdout.trim();
        const perRun = Number(out);
        if (out && Number.isFinite(perRun)) {
          result.nodeCpuMsPerRun = Math.round(perRun);
          result.statusLineCpuMsEstimate = Math.round(perRun * ok.length);
        }
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    }
    console.log(`LOAD-RESULT ${JSON.stringify(result)}`);
    return JSON.stringify(result);
  });
  finish();
};
