/** Squad in VS Code: the webview view, the board panel, the commands and the chat tools over src/squad-controller.ts. */

import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import { accountStorageKey, type Accounts } from './accounts';
import type { AuditLog } from './audit';
import type { GitBashHolder } from './git-bash-holder';
import { createVscodeHost } from './host-vscode';
import { kanbanPage } from './kanban';
import { mcpControl, onMcpChanged } from './mcp-control';
import { setAutoApprove } from './squad-auto-switch';
import type { SquadChat } from './squad-chat';
import { SquadController, type SquadControllerOptions, type SquadSurface, type SquadTab } from './squad-controller';
import { squadPage } from './squad-html';
import { moveMemoryNotes, receiveBoardMessage } from './squad-messages';
import { registerSquadTools } from './squad-tools';
import type { TerminalProfiles } from './terminal-profiles';
import type { UsageStatus } from './usage-status';
import { registerXdevParticipant } from './xdev-participant';

export type { DeployTarget } from './squad-settings';

const viewId = 'xdevAi.squad';

export function registerSquad(
  context: vscode.ExtensionContext, accounts: Accounts, profiles: TerminalProfiles, onProfilesChanged: vscode.Event<void>,
  usage?: Pick<UsageStatus, 'usage'>, audit?: AuditLog, gitBash?: Pick<GitBashHolder, 'state'>
): SquadChat {
  const view = new SquadView(context, accounts, profiles, { usage, audit, gitBash, mcp: mcpControl });
  const { controller } = view;
  /** Runs a command, and shows why it could not finish. */
  const command = (id: string, run: () => Promise<unknown>, failed: string) => vscode.commands.registerCommand(id, async () => {
    try {
      await run();
    } catch (error) {
      void vscode.window.showErrorMessage(error instanceof Error ? error.message : failed);
    }
  });
  context.subscriptions.push(
    view,
    vscode.window.registerWebviewViewProvider(viewId, view),
    vscode.commands.registerCommand('xdevAi.squad.open', () => vscode.commands.executeCommand(`${viewId}.focus`)),
    vscode.commands.registerCommand('xdevAi.squad.workflow', () => view.reveal('workflow')),
    vscode.commands.registerCommand('xdevAi.squad.board', () => view.openBoard()),
    vscode.commands.registerCommand('xdevAi.squad.approvePlan', (planId?: unknown) => controller.approvePlan(planId)),
    vscode.commands.registerCommand('xdevAi.checkSetup', () => controller.checkSetup()),
    command('xdevAi.squad.toggleAutoApprove', () => setAutoApprove(controller.host, controller.teamChat), 'Auto approve could not be changed.'),
    command('xdevAi.buildCodegraphIndex', () => controller.buildCodegraphIndex(), 'Could not build the CodeGraph index.'),
    vscode.commands.registerCommand('xdevAi.sdlc.report', () => controller.openWorkflowReport()),
    vscode.commands.registerCommand('xdevAi.sdlc.exportEvidence', () => controller.exportEvidence()),
    vscode.commands.registerCommand('xdevAi.squad.customizations', () => view.reveal('customizations')),
    vscode.commands.registerCommand('xdevAi.squad.memory', () => view.reveal('memory')),
    // With the folder off or refused, the message says why.
    command('xdevAi.squad.memoryMove', async () => {
      await moveMemoryNotes(controller.teamChat, controller.host.ui);
      await controller.refresh();
    }, 'Could not move the Squad memory.'),
    vscode.commands.registerCommand('xdevAi.squad.project', () => view.reveal('project')),
    vscode.commands.registerCommand('xdevAi.squad.mcp', () => view.reveal('mcp')),
    onMcpChanged(() => void controller.refresh()),
    vscode.commands.registerCommand('xdevAi.squad.syncSkills', () => controller.syncFolder()),
    command('xdevAi.squad.cleanWorktrees', () => controller.cleanWorktrees(), 'Could not clean up Squad worktrees.'),
    vscode.commands.registerCommand('xdevAi.squad.addDefaultSkills', () => controller.addDefaultSkills()),
    vscode.workspace.onDidChangeConfiguration(event => controller.settingsChanged({ affects: key => event.affectsConfiguration(key) })),
    vscode.workspace.onDidGrantWorkspaceTrust(() => controller.trustChanged()),
    context.secrets.onDidChange(({ key }) => {
      if (key === accountStorageKey) void controller.refresh();
    }),
    onProfilesChanged(() => controller.profilesChanged()),
    vscode.window.onDidChangeWindowState(({ focused }) => {
      if (focused) void controller.refresh();
    })
  );
  view.registerChatTools();
  registerXdevParticipant(context, controller.teamChat);
  controller.start();
  return controller.teamChat;
}

class SquadView implements vscode.WebviewViewProvider, vscode.Disposable, SquadSurface {
  readonly controller: SquadController;
  private view?: vscode.WebviewView;
  private board?: vscode.WebviewPanel;
  private requestedTab?: SquadTab;
  private chatTools: string[] = [];
  private ready = false;

  constructor(private readonly context: vscode.ExtensionContext, accounts: Accounts, profiles: TerminalProfiles, options: SquadControllerOptions) {
    this.controller = new SquadController(createVscodeHost(context), accounts, profiles, this, options);
  }

  registerChatTools(): void {
    this.chatTools = registerSquadTools(this.context, this.controller.teamChat);
  }

  extraState(): Record<string, unknown> {
    return { nativeChatTools: this.chatTools };
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    this.ready = false;
    const media = vscode.Uri.joinPath(this.context.extensionUri, 'media');
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    const receiver = view.webview.onDidReceiveMessage(message => {
      if (message?.type === 'ready') {
        this.ready = true;
        this.showRequestedTab();
      }
      this.controller.receive(message, { alive: () => this.view === view, reply: answer => void view.webview.postMessage(answer) });
    });
    const visibility = view.onDidChangeVisibility(() => {
      if (view.visible) void this.controller.refresh();
    });
    view.onDidDispose(() => {
      receiver.dispose();
      visibility.dispose();
      if (this.view === view) this.view = undefined;
    });
    view.webview.html = squadHtml(view.webview, media);
  }

  squadVisible(): boolean {
    return Boolean(this.view?.visible);
  }

  postSquad(message: object): void {
    void this.view?.webview.postMessage(message);
  }

  async reveal(tab: SquadTab): Promise<void> {
    this.requestedTab = tab;
    await vscode.commands.executeCommand(`${viewId}.focus`);
    this.showRequestedTab();
  }

  private showRequestedTab(): void {
    if (!this.ready || !this.view?.visible || !this.requestedTab) return;
    this.postSquad({ type: 'selectTab', tab: this.requestedTab });
    this.requestedTab = undefined;
  }

  async manageMcp(): Promise<void> {
    await vscode.commands.executeCommand('xdevAi.manageMcp');
  }

  boardOpen(): boolean {
    return Boolean(this.board);
  }

  boardVisible(): boolean {
    return Boolean(this.board?.visible);
  }

  postBoard(message: object): void {
    void this.board?.webview.postMessage(message);
  }

  /** Opens the Squad board: the tasks of the pending plan and of every run, in columns that dragging moves between. */
  openBoard(): void {
    if (this.board) {
      this.board.reveal();
      return;
    }
    const media = vscode.Uri.joinPath(this.context.extensionUri, 'media');
    const panel = this.board = vscode.window.createWebviewPanel('xdevAi.squadBoard', 'Squad Board', vscode.ViewColumn.Active, {
      enableScripts: true, localResourceRoots: [media], retainContextWhenHidden: true
    });
    const uri = (file: string) => panel.webview.asWebviewUri(vscode.Uri.joinPath(media, file)).toString();
    panel.webview.html = kanbanPage({ cspSource: panel.webview.cspSource, nonce: randomBytes(16).toString('base64'), script: uri('kanban.js'), style: uri('kanban.css') });
    panel.webview.onDidReceiveMessage(message => receiveBoardMessage(this.controller, reply => void panel.webview.postMessage(reply), message));
    panel.onDidDispose(() => {
      if (this.board !== panel) return;
      this.board = undefined;
      this.controller.boardClosed();
    });
  }

  dispose(): void {
    this.view = undefined;
    this.board?.dispose();
    this.controller.dispose();
  }
}

function squadHtml(webview: vscode.Webview, media: vscode.Uri): string {
  const uri = (file: string) => webview.asWebviewUri(vscode.Uri.joinPath(media, file)).toString();
  return squadPage({
    cspSource: webview.cspSource, nonce: randomBytes(16).toString('base64'),
    script: uri('squad.js'), chatScript: uri('squad-chat.js'), workspaceScript: uri('squad-workspace.js'), style: uri('squad.css')
  });
}
