const { randomUUID } = require('node:crypto');
const { renameSync, unlinkSync, writeFileSync } = require('node:fs');
const { isAbsolute, join } = require('node:path');

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  input += chunk;
  if (input.length > 256 * 1024) process.exit(0);
});
process.stdin.on('end', () => {
  const directory = process.env.CLAUDE_CONFIG_DIR;
  if (!directory || !isAbsolute(directory)) return;
  // Each file is written to a temporary file and renamed. Order: the snapshot, then the text, then the stamp, so a stamp that is
  // fresh means the text is at least as new (the status line command reads both; see docs/specs/2026-12-12-ai-terminal-hang-design.md).
  const temporaries = [];
  const write = (name, content) => {
    const temporary = join(directory, `.xdev-quota-${randomUUID()}.tmp`);
    temporaries.push(temporary);
    writeFileSync(temporary, content, { mode: 0o600, flag: 'wx' });
    // On Windows a rename onto a file that another process has open (the status line command reads these files) is refused for a moment.
    for (let attempt = 1; ; attempt++) {
      try {
        renameSync(temporary, join(directory, name));
        return;
      } catch (error) {
        if (attempt === 5 || !['EPERM', 'EBUSY', 'EACCES'].includes(error?.code)) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      }
    }
  };
  try {
    const limits = JSON.parse(input).rate_limits;
    const windows = {};
    for (const id of ['five_hour', 'seven_day', 'spend_limit']) {
      const limit = limits?.[id];
      const used = limit?.used_percentage;
      if (typeof used !== 'number' || !Number.isFinite(used) || used < 0 || used > 1000) continue;
      const reset = limit.resets_at;
      windows[id] = { used_percentage: used };
      if (typeof reset === 'number' && reset > 0 && reset < 253402300800) windows[id].resets_at = reset;
    }
    if (!Object.keys(windows).length) return;
    const observedAt = Date.now();
    const text = Object.entries(windows).map(([id, window]) => {
      const label = { five_hour: '5h', seven_day: '7d', spend_limit: 'Spend' }[id];
      return `${label} ${Math.round(window.used_percentage)}%`;
    }).join(' · ');
    write('.xdev-quota.json', JSON.stringify({ observedAt, rate_limits: windows }));
    write('.xdev-quota.txt', `${text}\n`);
    // Printed before the stamp: when the stamp cannot be written the line still shows the reading, and the next run starts the hook again.
    process.stdout.write(text);
    write('.xdev-quota.stamp', `${Math.floor(observedAt / 1000)}\n`);
  } catch {
    for (const temporary of temporaries) {
      try { unlinkSync(temporary); } catch { /* The file may have been renamed or not written. */ }
    }
  }
});
