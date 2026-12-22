import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { isAbsolute, relative } from 'node:path';
import { createServer as createProbe, type AddressInfo } from 'node:net';
import { type Accounts } from './accounts';
import type { AuditLog } from './audit';
import type { TerminalAccounts } from './ai-terminal';
import {
  hasXdevServer, mcpFileFor, mcpSettingKeys, mcpTokenVariable, mcpUrlVariable, withXdevServer,
  type McpControl, type McpPanelState, type McpSettingKey
} from './mcp-control';
import { accountManageTools, accountReadTools } from './mcp-accounts';
import { checkSettingValue, lockedSetting, settingTarget, type SettingSchema } from './mcp-settings';
import { memoryFolderKey } from './memory-folder';
import type { Host, HostEvent, HostFolder, HostSettings } from './host';
import { emitter } from './host-event';
import { squadSettings } from './squad-settings';
import {
  accountControlLevels, closeApproved, confirmModes, confirmTool, mcpContext, squadControlLevels, type AccountHost, type ApiProfileRequest, type ConfirmationRequest,
  type McpPorts
} from './mcp-shared';
import { squadContext, squadReadTools } from './mcp-squad';
import { squadApproveAllTools, squadPendingTools } from './mcp-squad-approve';
import { squadProjectTools } from './mcp-squad-project';
import { squadRunTools } from './mcp-squad-run';
import type { McpConnection, McpTool } from './mcp-transport';
import { workflowTools } from './mcp-workflow';
import type { SquadChat } from './squad-chat';
import type { TerminalProfiles } from './terminal-profiles';
import type { Overview } from './overview';

// What other modules and the tests import from here.
export {
  accountControlLevels, confirmModes, squadControlLevels, type AccountControlLevel, type AccountHost, type ApiProfileRequest, type ConfirmationRequest,
  type ConfirmMode, type PendingConfirmation, type SquadControlLevel
} from './mcp-shared';
export { checkSettingValue, lockedSetting, settingTarget, type SettingSchema } from './mcp-settings';

/** Every tool the settings allow now. `ports` is the host the tools read a setting from and ask a question through; without it a stage is not approved here. */
export function xdevMcpTools(squad: SquadChat, accounts: Accounts, profiles: TerminalProfiles, host?: AccountHost, ports?: McpPorts): McpTool[] {
  // Each group of tools is a module of its own. The groups share one context.
  const ctx = mcpContext(squad, accounts, profiles, host, ports);
  const { level, squadLevel, viaClient } = ctx;
  const squadTools = squadContext(ctx);
  return [
    ...workflowTools(ctx),
    ...(level() === 'off' ? [] : accountReadTools(ctx)),
    ...(level() === 'manage' ? accountManageTools(ctx) : []),
    ...(squadLevel() === 'off' ? [] : [...squadReadTools(squadTools), ...squadPendingTools(squadTools)]),
    ...(squadLevel() === 'run' ? [...squadRunTools(squadTools), ...squadProjectTools(squadTools), ...squadApproveAllTools(squadTools)] : []),
    ...(viaClient() ? [confirmTool(ctx)] : [])
  ];
}

/**
 * Once for a project: an approve-all batch that approved a merge or a stage closes the confirmation that waited for the
 * same one, from whichever surface the batch came. Returns the function that stops it.
 */
export function closeWhenApproved(squad: Pick<SquadChat, 'onBatchApplied'>, host: Pick<AccountHost, 'confirmations' | 'audit'>): () => void {
  return squad.onBatchApplied(results => {
    if (host.confirmations) closeApproved(host.confirmations, results, host.audit?.bind(host));
  });
}

function clientConfig(client: string, { url, headers }: McpConnection): string {
  if (client === 'Claude Code (command)') return `claude mcp add --transport http xdev_ai ${url} --header "Authorization: ${headers.Authorization}"`;
  if (client === 'Codex') return `[mcp_servers.xdev_ai]\nurl = ${JSON.stringify(url)}\nhttp_headers = { Authorization = ${JSON.stringify(headers.Authorization)} }\n`;
  const server = client === 'Gemini CLI' ? { httpUrl: url, headers } : { type: 'http', url, headers };
  return JSON.stringify({ [client === 'VS Code' ? 'servers' : 'mcpServers']: { xdev_ai: server } }, null, 2);
}

export interface XdevMcpOptions {
  audit?: AuditLog;
  terminals?: TerminalAccounts;
  overview?(): Promise<Overview>;
  addApiProfile?(request: ApiProfileRequest): Promise<boolean>;
  /** `confirmed` skips the VS Code dialog because the user already confirmed in the client. */
  removeApiProfile?(id: string, confirmed?: boolean): Promise<boolean>;
}

/** What a quick setup lets AI clients do. The user picks one at the host; a client can never raise these. Another host puts its name for VS Code. */
const setupPresets = [
  {
    label: 'Full control', description: 'For an AI lead you talk to away from VS Code',
    detail: 'Manage accounts, plan and run Squad work, and confirm changes in the AI client.',
    values: { accountControl: 'manage', squadControl: 'run', confirmIn: 'client' }
  },
  {
    label: 'Lead Squad', description: 'Plan and run work',
    detail: 'Read accounts and quota, plan and run Squad work. Confirmations stay in VS Code.',
    values: { accountControl: 'read', squadControl: 'run', confirmIn: 'vscode' }
  },
  {
    label: 'Read only', description: 'Watch',
    detail: 'See accounts, quota, and Squad runs. No changes.',
    values: { accountControl: 'read', squadControl: 'read', confirmIn: 'vscode' }
  }
] as const;

/** The preferred port when it is free, else the next one, else any free port. */
function freePort(preferred: number): Promise<number> {
  const attempt = (port: number) => new Promise<number>((resolve, reject) => {
    const probe = createProbe();
    probe.once('error', reject);
    probe.listen(port, '127.0.0.1', () => {
      const chosen = (probe.address() as AddressInfo).port;
      probe.close(() => resolve(chosen));
    });
  });
  return attempt(preferred).catch(() => attempt(preferred + 1)).catch(() => attempt(0));
}

function firstSentence(text: string): string {
  const end = text.search(/[.:](\s|$)/);
  return end < 0 ? text : text.slice(0, end + 1).replace(/:$/, '.');
}

export function mcpSettings(settings: HostSettings) {
  const read = <T>(key: McpSettingKey, fallback: T): T => settings.get<T>(`xdevAi.mcp.${key}`, fallback) ?? fallback;
  const level = read<string>('accountControl', 'read');
  const squadLevel = read<string>('squadControl', 'off');
  const confirmIn = read<string>('confirmIn', 'vscode');
  return {
    autoStart: read<boolean>('autoStart', false),
    port: Math.trunc(read<number>('port', 0)),
    level: accountControlLevels.find(candidate => candidate === level) ?? 'read',
    squadLevel: squadControlLevels.find(candidate => candidate === squadLevel) ?? 'off',
    confirmIn: confirmModes.find(candidate => candidate === confirmIn) ?? 'vscode'
  };
}

/** A confirmation that an AI client waits for, and how a person at the host answers it: undefined when it was settled elsewhere. */
export type WaitingConfirmation = ConfirmationRequest & { answer(approved: boolean | undefined): void };

export interface XdevMcpCoreOptions extends XdevMcpOptions {
  version: string;
  /** Where the dialogs of this host are, for the texts a client reads; VS Code when absent. */
  hostName?: string;
  /** Every xdevAi setting (`contributes.configuration` of package.json), which the settings tools read and check values with. */
  settingSchemas: Record<string, SettingSchema>;
  /** The secret that holds the token of this project's server. */
  tokenKey: string;
  /**
   * Shows that a confirmation waits, until `settled` resolves; `waiting.answer` answers it. The host shows it in its own way, and
   * lists what waits from `XdevMcpCore.waiting`.
   */
  showWaiting(waiting: WaitingConfirmation, settled: Promise<void>): void;
  /** Asks for a yes at the host, true only for the button `label`. Without it the question is a modal notice of `host.ui`. */
  ask?(request: ConfirmationRequest, signal: AbortSignal): Promise<boolean>;
}

/** xDev AI MCP of one project: the server, its settings and its token. It sets nothing global, so a host can keep several. */
export interface XdevMcpCore {
  readonly control: McpControl;
  readonly accountHost: AccountHost;
  readonly waiting: ReadonlyMap<string, WaitingConfirmation>;
  readonly onDidChangeWaiting: HostEvent<void>;
  /** What the MCP tab shows may have changed. */
  readonly onDidChange: HostEvent<void>;
  /** The server started or stopped. */
  readonly onDidChangeConnection: HostEvent<void>;
  connection(): McpConnection | undefined;
  dispose(): void;
}

export function createXdevMcp(host: Host, squad: SquadChat, accounts: Accounts, profiles: TerminalProfiles, options: XdevMcpCoreOptions): XdevMcpCore {
  const { audit, terminals, version, settingSchemas, tokenKey, hostName = 'VS Code' } = options;
  const projectSettings = squadSettings(host);
  const settingsNow = () => mcpSettings(host.settings);
  let connection: McpConnection | undefined;
  let starting: Promise<void> | undefined;
  let disposed = false;
  /** Set while a setup changes several settings, so the server restarts once at the end. */
  let configuring = false;
  /** The fixed port was taken when this server started, so it runs on a free port. */
  let portBusy = false;
  let dialogs: Promise<unknown> = Promise.resolve();
  /** The token of each open Remote SDLC Review session, by session id. In memory only: never in secrets or settings. */
  const reviewTokens = new Map<string, string>();
  const changed = emitter<void>();
  const connectionChanged = emitter<void>();
  const waitingChanged = emitter<void>();
  const connected = () => { connectionChanged.fire(); changed.fire(); };
  const stop = () => {
    connection?.dispose();
    connection = undefined;
    portBusy = false;
    // A review token lives as long as the server run it was made for: a stop, a restart or a rotated token drops them all.
    reviewTokens.clear();
    connected();
  };
  const failed = (text: string, error: unknown) => `${text} ${error instanceof Error ? error.message : ''}`;

  /** Confirmations a client waits for, which a person at the host can also answer. */
  const waiting = new Map<string, WaitingConfirmation>();
  /** The level a setting of a client is saved to. */
  const folderOpen = () => host.workspace.folders().length > 0;

  const accountHost: AccountHost = {
    ...(options.hostName ? { hostName: options.hostName } : {}),
    confirmations: new Map(),
    level: () => settingsNow().level,
    squadLevel: () => settingsNow().squadLevel,
    confirmIn: () => settingsNow().confirmIn,
    notify(request, settled) {
      const id = randomUUID();
      return new Promise<boolean | undefined>(resolve => {
        const done = (answer: boolean | undefined) => {
          if (!waiting.delete(id)) return;
          waitingChanged.fire();
          resolve(answer);
        };
        const entry = { ...request, answer: done };
        waiting.set(id, entry);
        waitingChanged.fire();
        void settled.then(() => done(undefined));
        options.showWaiting(entry, settled);
      });
    },
    usage: terminals ? id => terminals.usage.usage(id) : undefined,
    refreshUsage: terminals ? () => terminals.usage.refresh(true) : undefined,
    perform: terminals?.perform,
    overview: options.overview,
    terminalSession: terminals?.terminalSession,
    auditLog: audit ? last => audit.read(last) : undefined,
    settings: () => ({
      values: Object.fromEntries(Object.keys(settingSchemas).map(key => [key, host.settings.get(key)])), locked: Object.keys(settingSchemas).filter(lockedSetting)
    }),
    setting(key, value) {
      const checked = checkSettingValue(settingSchemas, key, value);
      const from = host.settings.get(key);
      // Saved to the project only: in the user's settings the value would be ignored. checkSettingValue refused a bad path (D2).
      if (key === memoryFolderKey) {
        if (!folderOpen()) throw new Error('Open a folder first: this setting is saved to the project, never to the user\'s settings.');
        return { from, apply: () => projectSettings.saveMemoryFolder(checked) };
      }
      const level = settingTarget(settingSchemas[key], folderOpen(), key);
      return { from, apply: async () => { await host.settings.update(key, checked, level); } };
    },
    openTerminals: terminals?.openTerminals,
    reopenTerminals: terminals?.reopenTerminals,
    closeTerminal: terminals?.closeTerminal,
    changed: terminals?.changed,
    confirm(title, detail, label, signal) {
      // One dialog at a time, so a client cannot stack prompts behind each other.
      const shown = dialogs.then(async () => {
        signal.throwIfAborted();
        const yes = options.ask ? await options.ask({ title, detail, label }, signal) : await host.ui.notify('warning', title, { modal: true, detail, buttons: [label] }) === label;
        signal.throwIfAborted();
        return yes;
      });
      dialogs = shown.catch(() => undefined);
      return shown;
    },
    audit: audit ? (action, ok, details, error) => void audit.record('mcp', action, ok, details, error) : undefined,
    addApiProfile: options.addApiProfile,
    removeApiProfile: options.removeApiProfile,
    async setPool(mode, ids) {
      const level = folderOpen() ? 'workspace' : 'user';
      await host.settings.update('xdevAi.squad.accountPool', mode, level);
      await host.settings.update('xdevAi.squad.poolAccounts', ids, level);
    }
  };
  // A batch (the MCP tool or the board button) that approved a merge or a stage closes the confirmation that waited for it.
  const subscriptions = [{ dispose: closeWhenApproved(squad, accountHost) }];

  async function token(rotate = false): Promise<string> {
    const { newMcpToken, validMcpToken } = await import('./mcp-transport.js');
    const saved = rotate ? undefined : await host.secrets.get(tokenKey);
    if (validMcpToken(saved)) return saved;
    const next = newMcpToken();
    await host.secrets.store(tokenKey, next);
    return next;
  }

  function start(port = settingsNow().port): Promise<void> {
    starting ??= (async () => {
      const { startMcp } = await import('./mcp-transport.js');
      const tools = xdevMcpTools(squad, accounts, profiles, accountHost, host);
      const saved = await token();
      let busy = false;
      const review = () => [...reviewTokens.values()];
      const next = await startMcp(version, tools, { port, token: saved, reviewTokens: review }).catch(error => {
        if (!port || (error as NodeJS.ErrnoException)?.code !== 'EADDRINUSE') throw error;
        // Each project has its own server. When another one holds the fixed port, this one takes a free port: the AI
        // terminals opened here get its address, and clients configured for the fixed port reach the other project.
        busy = true;
        return startMcp(version, tools, { port: 0, token: saved, reviewTokens: review });
      });
      if (disposed) { next.dispose(); return; }
      portBusy = busy;
      connection?.dispose();
      connection = next;
      connected();
    })().finally(() => { starting = undefined; });
    return starting;
  }

  async function restart(port?: number): Promise<void> {
    stop();
    await start(port);
  }

  const ready = () => host.workspace.trusted() && folderOpen();

  /** The .mcp.json of a workspace folder: the given one, else the first. */
  const localFolders = () => host.workspace.folders().filter(folder => folder.local);
  const folderFile = (chosen?: string) => mcpFileFor(localFolders().map(folder => folder.path), chosen);
  const readFolderFile = (chosen?: string) => {
    try {
      const file = folderFile(chosen);
      return file ? readFileSync(file, 'utf8') : undefined;
    } catch {
      return undefined;
    }
  };
  const copyConfiguration = async () => {
    if (!connection) throw new Error('Start xDev AI MCP first.');
    const client = (await host.ui.pick(['Claude Code', 'Claude Code (command)', 'Codex', 'Gemini CLI', 'VS Code'].map(label => ({ label })), {
      title: 'Copy xDev AI MCP Configuration', placeHolder: 'The copied configuration includes a private token'
    }))?.label;
    if (!client || !connection) return;
    await host.ui.copy(clientConfig(client, connection));
    void host.ui.notify('info', settingsNow().port
      ? 'xDev AI MCP configuration copied. Keep it private; it keeps working until you rotate the token or change the port.'
      : 'xDev AI MCP configuration copied. Keep it private. The port changes when MCP restarts; set xdevAi.mcp.port to keep it.');
  };
  let toolCache: { key: string; tools: McpPanelState['tools'] } | undefined;
  let fileCache: { time: number; setUp: boolean; folders: { name: string; setUp: boolean }[] } | undefined;
  async function configureFolder(values: Record<string, unknown>, label: string, chosen?: string): Promise<number> {
    const file = folderFile(chosen);
    const folder = file && localFolders().find(candidate => folderFile(candidate.path) === file);
    if (!ready() || !folder || !file) throw new Error('Open a trusted workspace folder to set up xDev AI MCP.');
    const settings = settingsNow();
    withXdevServer(readFolderFile(chosen), settings.port || 7788);
    const save = (key: string, value: unknown) => host.settings.update(`xdevAi.mcp.${key}`, value, 'user');
    const port = settings.port || await freePort(7788);
    configuring = true;
    try {
      for (const [key, value] of Object.entries(values)) {
        if (key !== 'port' && key !== 'autoStart') await save(key, value);
      }
      // This server takes the port first: once it is saved, the servers of the other projects of a daemon restart and would take it.
      await starting?.catch(() => undefined);
      await restart(port);
      // A fixed port and automatic start keep the folder's configuration working after a restart.
      if (port !== settings.port) await save('port', port);
      if (!settings.autoStart) await save('autoStart', true);
    } finally {
      configuring = false;
    }
    await writeFile(file, withXdevServer(readFolderFile(chosen), port));
    fileCache = undefined;
    void audit?.record('user', 'mcp_setup_folder', true, { folder: folder.name, preset: label, port });
    changed.fire();
    return port;
  }
  const control: McpControl = {
    state() {
      const settings = settingsNow();
      const key = `${settings.level}|${settings.squadLevel}|${settings.confirmIn}`;
      if (toolCache?.key !== key) {
        toolCache = {
          key, tools: xdevMcpTools(squad, accounts, profiles, accountHost, host).map(({ name, description, annotations }) => ({
            name, summary: firstSentence(description ?? ''), kind: annotations?.readOnlyHint ? 'read' as const : 'change' as const
          }))
        };
      }
      // The panel refreshes often while a worker runs; the file is read at most every two seconds.
      if (!fileCache || Date.now() - fileCache.time > 2_000) {
        fileCache = {
          time: Date.now(), setUp: hasXdevServer(readFolderFile()),
          folders: localFolders().map(folder => ({ name: folder.name, setUp: hasXdevServer(readFolderFile(folder.path)) }))
        };
      }
      return {
        ready: ready(), running: Boolean(connection), url: connection?.url, port: settings.port, portBusy, autoStart: settings.autoStart,
        accountControl: settings.level, squadControl: settings.squadLevel, confirmIn: settings.confirmIn,
        folder: host.workspace.folders()[0]?.name, folderSetUp: fileCache.setUp, folders: fileCache.folders, tools: toolCache.tools
      };
    },
    async start() {
      if (!ready()) throw new Error('Open a trusted workspace folder to start xDev AI MCP.');
      await start();
    },
    stop,
    async restart() {
      if (!ready()) throw new Error('Open a trusted workspace folder to start xDev AI MCP.');
      await restart();
    },
    async set(key, value) {
      const allowed: Record<Exclude<McpSettingKey, 'port'>, readonly unknown[]> = {
        accountControl: accountControlLevels, squadControl: squadControlLevels, confirmIn: confirmModes, autoStart: [true, false]
      };
      const name = mcpSettingKeys.find(candidate => candidate === key);
      if (!name) throw new Error('Unknown MCP setting.');
      if (name === 'port') {
        if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 65535) throw new Error('Enter a port from 0 to 65535. 0 takes a free port on every start.');
      } else if (!allowed[name].includes(value)) throw new Error('Unknown MCP setting.');
      await host.settings.update(`xdevAi.mcp.${name}`, value, 'user');
      void audit?.record('user', 'mcp_setting', true, { key: name, value });
    },
    async rotateToken() {
      const rotate = 'Rotate Token';
      if (await host.ui.notify('warning', 'Rotate the xDev AI MCP token?', {
        modal: true, detail: 'Clients using the current token lose access until you copy the new configuration to them.', buttons: [rotate]
      }) !== rotate) return;
      await token(true);
      void audit?.record('user', 'mcp_rotate_token', true);
      if (connection) await restart();
      void host.ui.notify('info', 'The xDev AI MCP token was rotated. Copy the client configuration again.');
    },
    copyConfiguration,
    configureFolder,
    async setUpFolder(chosenFolder?: string) {
      const all = localFolders();
      if (!ready() || !all.length) throw new Error('Open a trusted workspace folder to set up xDev AI MCP.');
      let folder: HostFolder | undefined = all[0];
      if (chosenFolder !== undefined) {
        const shown = chosenFolder.slice(0, 200);
        const byPath = all.find(candidate => isAbsolute(chosenFolder) && relative(candidate.path, chosenFolder) === '');
        const byName = all.filter(candidate => candidate.name === chosenFolder);
        if (byPath) folder = byPath;
        else if (byName.length > 1) throw new Error(`More than one folder is named “${shown}”. Give the path of the one to set up.`);
        else folder = byName[0];
        if (!folder) {
          const remote = host.workspace.folders().find(candidate => !candidate.local && (candidate.name === chosenFolder || candidate.path === chosenFolder));
          throw new Error(remote ? `“${shown}” is not on this computer, so xDev AI cannot write a .mcp.json there.`
            : `“${shown}” is not a folder of this workspace. Folders: ${all.map(candidate => candidate.name).join(', ')}.`);
        }
      } else if (all.length > 1) {
        const picked = await host.ui.pick(all.map(candidate => ({
          label: candidate.name, description: candidate.path,
          detail: hasXdevServer(readFolderFile(candidate.path)) ? 'Set up' : 'Not set up', folder: candidate
        })), { title: 'Set up xDev AI MCP for which folder?', placeHolder: 'Workspace folder', keepOpen: true });
        if (!picked || disposed) return;
        folder = picked.folder;
      }
      const chosen = folder.path;
      const file = folderFile(chosen);
      if (!file) throw new Error('Open a trusted workspace folder to set up xDev AI MCP.');
      const settings = settingsNow();
      // A .mcp.json that cannot take the server stops the setup here, before any setting changes or the server restarts.
      withXdevServer(readFolderFile(chosen), settings.port || 7788);
      const keep = 'Keep current settings';
      const pick = await host.ui.pick([
        ...setupPresets.map(({ label, description, detail }) => ({ label, description: description.replace('VS Code', hostName), detail: detail.replace('VS Code', hostName) })),
        { label: keep, detail: `Accounts: ${settings.level} · Squad: ${settings.squadLevel} · Confirm in: ${settings.confirmIn === 'client' ? 'the AI client' : hostName}` }
      ], { title: `Set up xDev AI MCP in ${folder.name}`, placeHolder: 'The .mcp.json is written in this folder; what clients may do applies to every folder.' });
      if (!pick || disposed) return;
      const preset = setupPresets.find(candidate => candidate.label === pick.label);
      await configureFolder(preset?.values ?? {}, pick.label, chosen);
      const open = 'Open AI Terminal';
      const show = 'Show .mcp.json';
      void host.ui.notify('info',
        `xDev AI MCP is set up for ${folder.name} (${pick.label}). Claude Code sessions that xDev AI opens in this folder find the server in .mcp.json and ask once to use it. Reopen AI terminals that were already open.`, { buttons: [open, show] }
      ).then(choice => {
        if (choice === open) return host.commands.openTerminal();
        if (choice === show) return host.ui.openFile(file);
      });
    },
    async environment(): Promise<Record<string, string>> {
      if (!ready()) return {};
      // A terminal opened while the server starts waits for its address, which may differ from the fixed port.
      await starting?.catch(() => undefined);
      return connection ? { [mcpUrlVariable]: connection.url, [mcpTokenVariable]: await token() } : {};
    },
    async reviewEnvironment(sessionId: string): Promise<Record<string, string>> {
      if (!ready()) return {};
      await starting?.catch(() => undefined);
      if (!connection) return {};
      // A new token for every call, so a continued review does not reuse the one of the review before it.
      const { newMcpToken } = await import('./mcp-transport.js');
      const fresh = newMcpToken();
      reviewTokens.set(sessionId, fresh);
      return { [mcpUrlVariable]: connection.url, [mcpTokenVariable]: fresh };
    },
    dropReview(sessionId: string): void {
      reviewTokens.delete(sessionId);
    }
  };
  const autoStart = () => {
    if (disposed || connection || !ready() || !settingsNow().autoStart) return;
    start().catch(error => void host.ui.notify('warning', failed('xDev AI MCP did not start automatically.', error)));
  };

  subscriptions.push(
    host.workspace.onDidChange(autoStart),
    host.settings.onDidChange(event => {
      if (!event.affects('xdevAi.mcp')) return;
      changed.fire();
      if (configuring) return;
      if (connection) {
        // Tools and their access level are fixed for a running server, so restart it with the new settings.
        restart().catch(error => void host.ui.notify('error', failed('xDev AI MCP could not restart.', error)));
      } else autoStart();
    })
  );
  autoStart();

  return {
    control, accountHost, waiting,
    onDidChangeWaiting: waitingChanged.event, onDidChange: changed.event, onDidChangeConnection: connectionChanged.event,
    connection: () => connection,
    dispose() {
      disposed = true;
      stop();
      for (const subscription of subscriptions.splice(0)) subscription.dispose();
    }
  };
}
