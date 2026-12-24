/** xDev AI MCP in VS Code: the status bar, the notices, the commands and the native discovery over the core in mcp.ts. */

import * as vscode from 'vscode';
import type { Accounts } from './accounts';
import { createVscodeHost } from './host-vscode';
import { createXdevMcp, mcpSettings, type XdevMcpOptions } from './mcp';
import { notifyMcpChanged, setMcpControl } from './mcp-control';
import type { SettingSchema } from './mcp-settings';
import { accountControlLevels, squadControlLevels } from './mcp-shared';
import type { SquadChat } from './squad-chat';
import type { TerminalProfiles } from './terminal-profiles';

const providerId = 'xdevAi.mcp';

interface HttpDefinition {
  readonly label: string;
  uri: vscode.Uri;
}

// Native MCP discovery is optional on the older workspace hosts supported by xDev AI.
interface NativeMcpApi {
  McpHttpServerDefinition?: new (label: string, uri: vscode.Uri, headers?: Record<string, string>, version?: string) => HttpDefinition;
  lm?: {
    registerMcpServerDefinitionProvider?(id: string, provider: {
      onDidChangeMcpServerDefinitions: vscode.Event<void>;
      provideMcpServerDefinitions(): HttpDefinition[];
      resolveMcpServerDefinition(server: HttpDefinition): HttpDefinition | undefined;
    }): vscode.Disposable;
  };
}

export function registerXdevMcp(
  context: vscode.ExtensionContext, squad: SquadChat, accounts: Accounts, profiles: TerminalProfiles, options: XdevMcpOptions = {}
): void {
  const { audit } = options;
  const host = createVscodeHost(context);
  const version = String(context.extension.packageJSON.version);
  const contributes = (context.extension.packageJSON as { contributes?: { configuration?: { properties?: Record<string, SettingSchema> } } }).contributes;
  let manageOpen = false;
  let disposed = false;
  /** Keeps text from an account or profile name from turning into a link in a notification. */
  const plain = (text: string) => text.replace(/[\[\]]/g, '');
  const core = createXdevMcp(host, squad, accounts, profiles, {
    ...options, version, settingSchemas: contributes?.configuration?.properties ?? {}, tokenKey: 'mcp.token.v1',
    showWaiting(request, settled) {
      // A message with buttons cannot be closed by an extension and would stay after the client answered. A progress
      // notice closes when its task ends, so it lasts exactly as long as the confirmation.
      const text = `xDev AI MCP: ${plain(request.title)} [Review](command:xdevAi.reviewMcpConfirmations) or answer in the AI client that asked.`;
      void vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: text, cancellable: true }, (_progress, token) => {
        // Cancel on the notice declines; the client is told when it asks.
        token.onCancellationRequested(() => request.answer(false));
        return new Promise<void>(close => void settled.then(close));
      });
    }
  });
  const { control, waiting } = core;

  const waitingItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 90);
  waitingItem.command = 'xdevAi.reviewMcpConfirmations';
  waitingItem.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
  const drawWaiting = () => {
    if (!waiting.size) { waitingItem.hide(); return; }
    waitingItem.text = `$(shield) MCP: ${waiting.size} to confirm`;
    waitingItem.tooltip = 'An AI client connected through xDev AI MCP waits for your answer. Click to review.';
    waitingItem.show();
  };
  context.subscriptions.push(waitingItem, { dispose() { disposed = true; setMcpControl(undefined); core.dispose(); } },
    core.onDidChangeWaiting(drawWaiting), core.onDidChange(notifyMcpChanged), vscode.commands.registerCommand('xdevAi.rotateMcpToken', () => control.rotateToken()),
    vscode.commands.registerCommand('xdevAi.reviewMcpConfirmations', async () => {
    if (!waiting.size) {
      void vscode.window.showInformationMessage('No xDev AI MCP confirmation is waiting.');
      return;
    }
    let id = [...waiting.keys()][0];
    if (waiting.size > 1) {
      const pick = await vscode.window.showQuickPick([...waiting].map(([key, request]) => ({ label: request.title, detail: request.detail.split('\n', 1)[0], key })), {
        title: 'xDev AI MCP confirmations', placeHolder: 'An AI client asked for these. Choose one to answer.'
      });
      if (!pick) return;
      id = pick.key;
    }
    const request = waiting.get(id);
    if (!request) return;
    const decline = 'Decline';
    const choice = await vscode.window.showWarningMessage(request.title, {
      modal: true, detail: `An AI client connected through xDev AI MCP asked for this.\n\n${request.detail}`
    }, request.label, decline);
    // Closing the dialog leaves the request waiting; it can still be answered here or in the client.
    if (choice !== request.label && choice !== decline) return;
    const current = waiting.get(id);
    // The client may have answered while the dialog was open.
    if (!current) void vscode.window.showInformationMessage('This request was already answered in the AI client.');
    else current.answer(choice === request.label);
  }));

  const definitions = new vscode.EventEmitter<void>();
  context.subscriptions.push(definitions, core.onDidChangeConnection(() => definitions.fire()));
  const nativeMcp: NativeMcpApi = vscode as typeof vscode & NativeMcpApi;
  const Definition = nativeMcp.McpHttpServerDefinition;
  if (typeof nativeMcp.lm?.registerMcpServerDefinitionProvider === 'function' && typeof Definition === 'function') {
    try {
      context.subscriptions.push(nativeMcp.lm.registerMcpServerDefinitionProvider(providerId, {
        onDidChangeMcpServerDefinitions: definitions.event,
        provideMcpServerDefinitions() {
          const connection = core.connection();
          return connection && vscode.workspace.isTrusted ? [new Definition('xDev AI', vscode.Uri.parse(connection.url), undefined, version)] : [];
        },
        resolveMcpServerDefinition(server) {
          const connection = core.connection();
          return connection && vscode.workspace.isTrusted && server.uri.toString() === connection.url
            ? new Definition(server.label, server.uri, connection.headers, version) : undefined;
        }
      }));
    } catch (error) {
      console.warn('xDev AI could not register native MCP discovery.', error);
    }
  }

  setMcpControl(control);
  const runSetup = (folder?: unknown) => control.setUpFolder(
    typeof folder === 'string' ? folder : folder && typeof folder === 'object' && typeof (folder as vscode.Uri).fsPath === 'string' ? (folder as vscode.Uri).fsPath : undefined
  ).catch(error =>
    void vscode.window.showErrorMessage(`xDev AI MCP could not be set up. ${error instanceof Error ? error.message : ''}`));
  context.subscriptions.push(vscode.commands.registerCommand('xdevAi.initMcp', runSetup));
  context.subscriptions.push(vscode.commands.registerCommand('xdevAi.manageMcp', async () => {
    if (manageOpen || disposed) return;
    if (!vscode.workspace.isTrusted || !vscode.workspace.workspaceFolders?.length) {
      void vscode.window.showWarningMessage('Open a trusted workspace folder to start xDev AI MCP.');
      return;
    }
    manageOpen = true;
    try {
      const settings = mcpSettings(host.settings);
      const connection = core.connection();
      const setupLabel = 'Set Up for This Folder';
      const startLabel = 'Start MCP';
      const stopLabel = 'Stop MCP';
      const restartLabel = 'Restart MCP';
      const copyLabel = 'Copy Client Configuration';
      const rotateLabel = 'Rotate Token';
      const levelLabel = `Account Control: ${settings.level}`;
      const squadLabel = `Squad Control: ${settings.squadLevel}`;
      const confirmLabel = `Confirm Changes In: ${settings.confirmIn === 'client' ? 'the AI client' : 'VS Code'}`;
      const autoLabel = `Start Automatically: ${settings.autoStart ? 'on' : 'off'}`;
      const auditLabel = 'Show Audit Log';
      const items: vscode.QuickPickItem[] = [
        { label: setupLabel, detail: 'Choose what AI clients may do, keep a fixed port, start the server, and add it to the .mcp.json of this folder.' },
        ...(connection ? [{ label: copyLabel }, { label: restartLabel }, { label: stopLabel }] : [{ label: startLabel }]),
        { label: '', kind: vscode.QuickPickItemKind.Separator },
        { label: levelLabel, description: 'off · read · manage', detail: 'What AI clients may do with your accounts. Changes always ask you first when they delete, sign in, or bypass.' },
        { label: squadLabel, description: 'off · read · run', detail: 'Whether an AI client may act as the Squad lead: plan work, hand tasks to your accounts, and run worker steps.' },
        { label: confirmLabel, description: 'vscode · client', detail: 'Choose the AI client when you work away from VS Code, for example through Claude Code Remote Control.' },
        { label: autoLabel, description: settings.port ? `port ${settings.port}` : 'random port', detail: 'Set xdevAi.mcp.port so client configuration keeps working after a restart.' },
        { label: rotateLabel },
        { label: auditLabel }
      ];
      const action = (await vscode.window.showQuickPick(items, {
        title: `xDev AI MCP · ${connection ? `Running at ${connection.url}` : 'Stopped'}`,
        placeHolder: connection ? 'Connect a client or change the server' : 'Enable local MCP access for this workspace window'
      }))?.label;
      if (disposed || !action) return;
      if (action === setupLabel) await control.setUpFolder();
      if (action === stopLabel) control.stop();
      if (action === startLabel || action === restartLabel) {
        await (action === startLabel ? control.start() : control.restart());
        void vscode.window.showInformationMessage('xDev AI MCP is running. Open MCP: List Servers in VS Code or copy the configuration for another client.');
      }
      if (action === levelLabel) {
        const level = await vscode.window.showQuickPick(accountControlLevels.map(id => ({
          label: id, picked: id === settings.level,
          description: { off: 'No account tools', read: 'List accounts, quota, and picks', manage: 'Also rename, tag, open, sign in, delete (with confirmation), and set the Squad pool' }[id]
        })), { title: 'xDev AI MCP account control' });
        if (level) {
          await vscode.workspace.getConfiguration('xdevAi.mcp').update('accountControl', level.label, vscode.ConfigurationTarget.Global);
          void audit?.record('user', 'mcp_account_control', true, { level: level.label });
        }
      }
      if (action === squadLabel) {
        const level = await vscode.window.showQuickPick(squadControlLevels.map(id => ({
          label: id, picked: id === settings.squadLevel,
          description: {
            off: 'No Squad tools',
            read: 'See the plan, runs, steps, results, and diffs',
            run: 'Also submit plans, approve them, run and skip steps, request changes, and commit a run locally'
          }[id]
        })), { title: 'xDev AI MCP Squad control', placeHolder: 'Merging, pushing, and deploying always stay in VS Code' });
        if (level) {
          await vscode.workspace.getConfiguration('xdevAi.mcp').update('squadControl', level.label, vscode.ConfigurationTarget.Global);
          void audit?.record('user', 'mcp_squad_control', true, { level: level.label });
        }
      }
      if (action === confirmLabel) {
        const mode = await vscode.window.showQuickPick([
          { label: 'vscode', picked: settings.confirmIn === 'vscode', description: 'A dialog in VS Code. The AI client cannot answer it.' },
          {
            label: 'client', picked: settings.confirmIn === 'client', description: 'The AI client asks you, and a VS Code notification also works.',
            detail: 'Keep permission prompts on in that client: with prompts skipped, the AI can confirm for you.'
          }
        ], { title: 'Where xDev AI MCP confirms sign-in, bypass, delete, and stage approval' });
        if (mode) {
          await vscode.workspace.getConfiguration('xdevAi.mcp').update('confirmIn', mode.label, vscode.ConfigurationTarget.Global);
          void audit?.record('user', 'mcp_confirm_in', true, { mode: mode.label });
        }
      }
      if (action === autoLabel) {
        await vscode.workspace.getConfiguration('xdevAi.mcp').update('autoStart', !settings.autoStart, vscode.ConfigurationTarget.Global);
      }
      if (action === rotateLabel) await control.rotateToken();
      if (action === auditLabel) await vscode.commands.executeCommand('xdevAi.showAuditLog');
      if (action === copyLabel) await control.copyConfiguration();
    } catch (error) {
      void vscode.window.showErrorMessage(`xDev AI MCP could not complete the operation. ${error instanceof Error ? error.message : ''}`);
    } finally {
      manageOpen = false;
    }
  }));
}
