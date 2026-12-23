import { join } from 'node:path';
import * as vscode from 'vscode';
import type { AuditLog } from './audit';
import type { HostCommands } from './host';
import { createVscodeHost } from './host-vscode';
import type { KnowledgeIndex } from './knowledge';
import { createObserve } from './observe-link';
import { ObserveTurn } from './observe-turn';
import type { Overview } from './overview';
import type { SquadChat } from './squad-chat';
import { workspaceKey } from './squad-state';

/**
 * The operations web of this window's project (observe-link.ts) with its commands: **Connect Operations Web**, **Disconnect**, **Send
 * Now**, **Sync Library**, and **Open Operations Web**.
 */
export function registerObserve(
  context: vscode.ExtensionContext, squad: SquadChat, audit: Pick<AuditLog, 'record' | 'read'>, overview: () => Promise<Overview>,
  /** The knowledge repository chosen in this window; its list of documents goes up with the library. */
  knowledge?: () => Promise<{ index: KnowledgeIndex } | undefined>
): void {
  const host = createVscodeHost(context);
  const identity = host.workspace.identity();
  const link = createObserve(host, squad, audit, {
    version: String((context.extension.packageJSON as { version?: unknown }).version ?? ''), here: 'window', overview, knowledge,
    // Without a workspace there is no state that another host could hold too.
    turn: identity ? new ObserveTurn(join(host.paths.dataFolder(), 'squad-state', `${workspaceKey(identity)}.observe.json`), 'VS Code') : undefined,
    changed: () => void squad.delivery?.refresh?.()
  });

  async function connect(): Promise<void> {
    // A window that opened before an update runs the new code with the old list of settings, and VS Code
    // refuses to save a setting it does not know. Say so before a token is issued, not after.
    if (host.workspace.trusted() && host.workspace.folders().length && host.settings.inspect('xdevAi.observe.url')?.defaultValue === undefined) {
      const reload = 'Reload Window';
      const choice = await vscode.window.showWarningMessage('Reload this window before connecting.', {
        modal: true, detail: 'xDev AI was updated after this window opened, so VS Code does not know the operations web settings yet. It reads them when the window reloads.'
      }, reload);
      if (choice === reload) await vscode.commands.executeCommand('workbench.action.reloadWindow');
      return;
    }
    await link.connect();
  }

  const guarded = (task: () => Promise<void>) => async () => {
    try {
      await task();
    } catch (error) {
      void vscode.window.showErrorMessage(error instanceof Error ? error.message : 'The operations web request failed.');
    }
  };
  /** The command of each action of the port. */
  const commands: Record<Parameters<HostCommands['observe']>[0], () => Promise<void>> = { connect, disconnect: link.disconnect, push: link.sync, open: link.open, folders: link.folders };
  context.subscriptions.push(
    link,
    ...Object.entries(commands).map(([name, task]) => vscode.commands.registerCommand(`xdevAi.observe.${name}`, guarded(task))),
    vscode.commands.registerCommand('xdevAi.observe.syncLibrary', guarded(link.syncLibrary))
  );
}
