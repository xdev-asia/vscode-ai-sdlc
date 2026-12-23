import * as vscode from 'vscode';
import type { Host } from './host';
import { highestUse, planLabel, readAccountUsage, readClaudeQuota, type AccountUsage } from './account-usage';
import { quotaRows, type QuotaRow } from './quota-rows';
import { quotaCaptureLimit, quotaHint, quotaHintText, slotOf } from './quota-slots';
import { terminalProfileId, terminalProviders, type TerminalProfile, type TerminalProfiles } from './terminal-profiles';

const refreshCommand = 'xdevAi.refreshUsage';
const usageCommand = 'xdevAi.checkUsage';
const refreshInterval = 5 * 60_000;
const signInRefreshInterval = 30_000;

function commandLink(title: string, command: string, args: readonly string[] = []): string {
  const query = args.length ? `?${encodeURIComponent(JSON.stringify(args))}` : '';
  return `[${title}](command:${command}${query})`;
}

function appendWindow(tip: vscode.MarkdownString, window: QuotaRow): void {
  const filled = Math.round(Math.min(100, window.used) / 10);
  const percent = Number(window.used.toFixed(1));
  tip.appendText(`${window.label} · ${percent}% used`);
  if (window.resetsAt) tip.appendText(` · Resets ${new Date(window.resetsAt).toLocaleString()}`);
  else if (window.idle) tip.appendText(' · Reset, starts with next use');
  tip.appendMarkdown(`  \n\`${'█'.repeat(filled)}${'░'.repeat(10 - filled)}\`  \n`);
}

export interface UsageStatus {
  /** Latest known plan and sign-in state for each terminal account, keyed by profile id. */
  usage(id: string): AccountUsage | undefined;
  /** Reads quota again and resolves once the readings, including any queued refresh, are done. */
  refresh(force?: boolean): Promise<void>;
  onDidChange: vscode.Event<void>;
}

const alertedKey = 'quotaAlerts.v1';

export function registerUsageStatus(
  context: vscode.ExtensionContext,
  host: Host,
  status: vscode.StatusBarItem,
  profiles: TerminalProfiles,
  onProfilesChanged: vscode.Event<void>
): UsageStatus {
  const controller = new AbortController();
  const changed = new vscode.EventEmitter<void>();
  let latest = new Map<string, AccountUsage>();
  let latestKey = '';
  const cache = new Map<string, { checkedAt: number; usage: AccountUsage }>();
  let running = false;
  let pending = false;
  let forceNext = false;
  let waiters: (() => void)[] = [];
  let names = new Map<string, string>();

  /** Warns once per account window and reset time when its use reaches `xdevAi.quotaAlertPercent`. */
  function alert(snapshots: Map<string, AccountUsage>): void {
    const threshold = host.settings.get<number>('xdevAi.quotaAlertPercent', 90);
    if (!(threshold > 0)) return;
    const seen = new Set(host.store.globalState.get<string[]>(alertedKey, []));
    const fresh: string[] = [];
    for (const [id, usage] of snapshots) {
      if (usage.signedOut) continue;
      for (const window of usage.windows) {
        if (window.used < threshold || (window.resetsAt && window.resetsAt <= Date.now())) continue;
        const key = `${id}|${window.label}|${window.resetsAt ?? ''}`;
        if (seen.has(key)) continue;
        seen.add(key);
        fresh.push(`${names.get(id) ?? id} · ${window.label} ${Number(window.used.toFixed(1))}%`);
      }
    }
    if (!fresh.length) return;
    void host.store.globalState.update(alertedKey, [...seen].slice(-200));
    void host.ui.notify('warning', `xDev AI quota is almost used: ${fresh.join(', ')}.`, { buttons: ['Check Accounts'] }).then(choice => {
      if (choice) void vscode.commands.executeCommand('xdevAi.checkAccountHealth');
    });
  }

  async function currentUsage(profile: TerminalProfile): Promise<AccountUsage | undefined> {
    const cached = cache.get(terminalProfileId(profile));
    if (profile.provider !== 'claude') return cached?.usage;
    const sample = await readClaudeQuota(profile.configDir);
    if (cached?.usage.signedOut && (sample.observedAt ?? 0) > cached.checkedAt) return sample;
    return { ...cached?.usage, ...sample };
  }

  function publish(snapshots: Map<string, AccountUsage>): void {
    const key = JSON.stringify([...snapshots].map(([id, usage]) => [id, usage.plan, usage.seat, usage.signedOut,
      usage.windows.map(window => [window.label, Number(window.used.toFixed(1)), window.resetsAt, (window.resetsAt ?? Infinity) <= Date.now()])]));
    latest = new Map(snapshots);
    if (key === latestKey) return;
    latestKey = key;
    changed.fire();
    alert(snapshots);
  }

  function render(accounts: readonly TerminalProfile[], snapshots: Map<string, AccountUsage>, refreshing = false): void {
    publish(snapshots);
    const tip = new vscode.MarkdownString('**xDev AI · Account quota**\n\n');
    tip.isTrusted = { enabledCommands: [refreshCommand, usageCommand] };
    if (refreshing) tip.appendMarkdown('_Refreshing…_\n\n');
    if (!accounts.length) tip.appendText('Add a terminal account to see its usage here.');
    for (const profile of accounts) {
      const id = terminalProfileId(profile);
      const provider = terminalProviders[profile.provider];
      const usage = snapshots.get(id);
      tip.appendMarkdown('**');
      tip.appendText(profile.name);
      tip.appendMarkdown('**  \n');
      tip.appendText([provider.name, planLabel(usage?.plan, usage?.seat)].filter(Boolean).join(' · '));
      tip.appendMarkdown('  \n');
      const windows = usage && !usage.signedOut ? usage.windows.filter(window => !window.resetsAt || window.resetsAt > Date.now()) : [];
      // A Claude reading outlives its windows: one that has reset stays in view at 0%, as in the sidebar.
      const rows = profile.provider === 'claude' && usage?.observedAt !== undefined && !usage.signedOut ? quotaRows(windows) : windows;
      if (rows.length) {
        for (const row of rows) appendWindow(tip, row);
        if (usage?.observedAt) {
          tip.appendText(`Updated ${new Date(usage.observedAt).toLocaleString()}`);
          tip.appendMarkdown('  \n');
        }
        // Only some terminals of an account report the quota (xdevAi.quotaCapture.terminalsPerAccount), so the reading can be old while the account works elsewhere.
        const limit = quotaCaptureLimit(host.settings.get('xdevAi.quotaCapture.terminalsPerAccount'));
        const open = profile.provider === 'claude' ? host.terminals.list().filter(terminal => slotOf({ env: terminal.env }).configDir === profile.configDir).length : 0;
        if (quotaHint({ openClaudeTerminals: open, limit, observedAt: usage?.observedAt, now: Date.now() })) {
          tip.appendText(quotaHintText(limit));
          tip.appendMarkdown('  \n');
        }
      } else {
        tip.appendText(usage?.signedOut ? 'Sign-in required' : refreshing && !usage && profile.provider !== 'gemini' ? 'Checking quota…' :
          profile.provider === 'claude' && !usage?.unavailable && host.workspace.trusted() ? 'Waiting for a quota sample from Claude Code' : 'Check quota in the terminal');
        tip.appendMarkdown('  \n');
      }
      tip.appendMarkdown(`${commandLink(`Open terminal for ${provider.usage}`, usageCommand, [id])}\n\n`);
    }
    tip.appendMarkdown(`\n\n${commandLink('Refresh quota', refreshCommand)}`);
    status.tooltip = tip;
  }

  function refresh(force = false): Promise<void> {
    if (controller.signal.aborted) return Promise.resolve();
    const done = new Promise<void>(resolve => waiters.push(resolve));
    if (running) {
      pending = true;
      forceNext ||= force;
      return done;
    }
    void read(force);
    return done;
  }

  async function read(force: boolean): Promise<void> {
    running = true;
    try {
      const accounts = await profiles.list();
      names = new Map(accounts.map(profile => [terminalProfileId(profile), profile.name]));
      const ids = new Set(accounts.map(terminalProfileId));
      for (const id of cache.keys()) if (!ids.has(id)) cache.delete(id);
      const snapshots = new Map<string, AccountUsage>();
      await Promise.all(accounts.map(async profile => {
        const usage = await currentUsage(profile);
        if (usage) snapshots.set(terminalProfileId(profile), usage);
      }));
      if (controller.signal.aborted) return;
      const trusted = host.workspace.trusted();
      const due = trusted ? accounts.filter(profile => {
        if (profile.provider === 'gemini') return false;
        const cached = cache.get(terminalProfileId(profile));
        const interval = cached?.usage.signedOut ? signInRefreshInterval : refreshInterval;
        return force || !cached || Date.now() - cached.checkedAt >= interval;
      }) : [];
      render(accounts, snapshots, Boolean(due.length));
      for (const [index, profile] of due.entries()) {
        const id = terminalProfileId(profile);
        const preferred = host.settings.get<string>(`xdevAi.${profile.provider}Executable`, '').trim();
        const version = context.extension.packageJSON.version as string;
        const next = await readAccountUsage(profile, preferred, version, controller.signal);
        if (controller.signal.aborted) return;
        const previous = snapshots.get(id);
        const usage = next.unavailable && !next.signedOut && previous ? { ...previous, plan: next.plan ?? previous.plan, unavailable: true } : next;
        cache.set(id, { checkedAt: Date.now(), usage });
        const updated = await currentUsage(profile);
        if (updated) snapshots.set(id, updated);
        if (!controller.signal.aborted && !pending) render(accounts, snapshots, index < due.length - 1);
      }
    } catch {
      if (!controller.signal.aborted) status.tooltip = 'xDev AI · Could not read account quota';
    } finally {
      running = false;
      if (pending && !controller.signal.aborted) {
        const force = forceNext;
        pending = false;
        forceNext = false;
        void read(force);
      } else {
        const resolved = waiters;
        waiters = [];
        for (const resolve of resolved) resolve();
      }
    }
  }

  const timer = setInterval(() => {
    if (vscode.window.state.focused && !running) void refresh();
  }, 15_000);
  context.subscriptions.push(
    changed,
    { dispose() { clearInterval(timer); controller.abort(); for (const resolve of waiters) resolve(); waiters = []; } },
    vscode.commands.registerCommand(refreshCommand, () => refresh(true)),
    onProfilesChanged(() => void refresh()),
    vscode.window.onDidChangeWindowState(state => { if (state.focused) void refresh(); }),
    // Folders added or removed, or trust granted.
    host.workspace.onDidChange(() => void refresh())
  );
  void refresh();
  return { usage: id => latest.get(id), refresh, onDidChange: changed.event };
}
