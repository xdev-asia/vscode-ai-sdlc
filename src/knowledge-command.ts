import * as vscode from 'vscode';
import type { Host } from './host';
import { createVscodeHost } from './host-vscode';
import { createKnowledge, knowledgeStatus as statusOf, type KnowledgeAudit, type KnowledgeSquad } from './knowledge-manage';
import * as read from './knowledge-read';
import { knowledgeSettingKey } from './knowledge-read';

export { exclusively } from './knowledge-manage';
export { folderFingerprint } from './knowledge-read';
export type { WorkspaceKnowledge } from './knowledge-read';

/** The window's host, once the knowledge commands are registered: a window is one workspace. */
let host: Host | undefined;
// Nothing is known before the commands are registered.
export const workspaceKnowledge = async () => host && read.workspaceKnowledge(host);
export const knowledgeBehind = () => host && read.knowledgeBehind(host);
export const knowledgeLine = () => host && read.knowledgeLine(host);
export function knowledgeStatus(fetch = false): Promise<Record<string, unknown>> {
  if (!host) throw new Error('The knowledge repository is not registered yet.');
  return statusOf(host, fetch);
}

/** The knowledge repository of this window's workspace (knowledge-manage.ts), with the commands **Choose** and **Update Knowledge Repository**. */
export function registerKnowledge(context: vscode.ExtensionContext, squad: KnowledgeSquad, audit: KnowledgeAudit, changed?: () => void): void {
  const window = host = createVscodeHost(context);
  const knowledge = createKnowledge(window, squad, audit, 'window', changed);

  async function choose(): Promise<void> {
    // A window that opened before an update does not know the setting, and VS Code refuses to save it.
    if (window.workspace.trusted() && window.settings.inspect(knowledgeSettingKey)?.defaultValue === undefined) {
      const reload = 'Reload Window';
      const choice = await vscode.window.showWarningMessage('Reload this window before choosing the knowledge repository.', {
        modal: true, detail: 'xDev AI was updated after this window opened, so VS Code does not know this setting yet. It reads it when the window reloads.'
      }, reload);
      if (choice === reload) await vscode.commands.executeCommand('workbench.action.reloadWindow');
      return;
    }
    await knowledge.choose();
  }

  const guarded = (task: () => Promise<void>) => () => task().catch(error => { void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error)); });
  context.subscriptions.push(
    knowledge,
    vscode.commands.registerCommand('xdevAi.knowledge.choose', guarded(choose)),
    vscode.commands.registerCommand('xdevAi.knowledge.update', guarded(knowledge.update))
  );
}
