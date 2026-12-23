// The hover of the status bar (src/usage-status.ts), with a stub `vscode`: what it says about a Claude account from its quota file.
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const Module = require('node:module');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');

/** The text of the hover for one Claude account whose quota file holds `reading` (no file when it is undefined). */
async function hover(t, reading) {
  const dir = mkdtempSync(join(tmpdir(), 'xdev-hover-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const { TerminalProfiles } = require('../dist/terminal-profiles.js');
  const profiles = new TerminalProfiles(dir);
  const { configDir } = await profiles.add('claude', 'Work');
  if (reading) writeFileSync(join(configDir, '.xdev-quota.json'), JSON.stringify(reading));

  const event = () => ({ dispose() {} });
  const vscode = {
    EventEmitter: class { constructor() { this.event = event; } fire() {} dispose() {} },
    MarkdownString: class { constructor(text) { this.text = text; } appendText(text) { this.text += text; } appendMarkdown(text) { this.text += text; } },
    commands: { registerCommand: event, executeCommand: async () => undefined },
    window: { state: { focused: false }, onDidChangeWindowState: event }
  };
  // An untrusted workspace: the hover is drawn from the file, and no CLI is started.
  const host = {
    settings: { get: (_name, fallback) => fallback }, store: { globalState: { get: (_key, fallback) => fallback, update: async () => undefined } },
    ui: { notify: async () => undefined }, workspace: { trusted: () => false, onDidChange: event }, terminals: { list: () => [] }
  };
  const context = { subscriptions: [], extension: { packageJSON: { version: '0.0.0' } } };
  const status = {};
  const load = Module._load;
  Module._load = function (request, ...rest) { return request === 'vscode' ? vscode : load.call(this, request, ...rest); };
  try {
    delete require.cache[require.resolve('../dist/usage-status.js')];
    await require('../dist/usage-status.js').registerUsageStatus(context, host, status, profiles, event).refresh();
  } finally {
    Module._load = load;
    delete require.cache[require.resolve('../dist/usage-status.js')];
    for (const subscription of context.subscriptions) subscription.dispose();
  }
  return status.tooltip.text;
}

const seconds = Math.floor(Date.now() / 1000);

test('a window that has reset stays in the hover at 0%, the 5h window first', async t => {
  const text = await hover(t, { observedAt: Date.now() - 6 * 3_600_000, rate_limits: { five_hour: { used_percentage: 62, resets_at: seconds - 60 }, seven_day: { used_percentage: 45, resets_at: seconds + 90_000 } } });
  assert.match(text, /5h · 0% used · Reset, starts with next use[\s\S]*7d · 45% used · Resets /);
  assert.match(text, /Updated /);
});

test('a reading whose windows have all reset is still a reading, not a wait for one', async t => {
  const text = await hover(t, { observedAt: Date.now() - 8 * 86_400_000, rate_limits: { five_hour: { used_percentage: 62, resets_at: 1 }, seven_day: { used_percentage: 45, resets_at: 1 } } });
  assert.match(text, /5h · 0% used[\s\S]*7d · 0% used/);
  assert.doesNotMatch(text, /Waiting for a quota sample|Check quota in the terminal/);
});

test('an account with no reading has no rows', async t => {
  const text = await hover(t, undefined);
  assert.doesNotMatch(text, /% used/);
  assert.match(text, /Check quota in the terminal/);
});
