import * as vscode from 'vscode';
import { createCommandAgreement, type AgreementAudit, type AgreementSquad, type CommandAgreement } from './command-agreement-ask';
import * as read from './command-agreement-read';
import type { ListKind } from './command-agreement-lists';
import type { Host } from './host';
import { createVscodeHost } from './host-vscode';

/** The window's host and agreement, once it is registered: a window is one workspace. */
let window: { host: Host; asks: CommandAgreement } | undefined;
function registered() {
  if (!window) throw new Error('The agreement to workspace commands is not registered yet.');
  return window;
}
export const serviceCommands = () => read.serviceCommands(registered().host);
export const commandList = (kind: ListKind, repo: string) => read.commandList(registered().host, kind, repo);
export const commandStates = () => read.commandStates(registered().host);
/** Resolves when the warnings asked for so far are worked out: for the tests, which wait for what a change said. */
export const warningsSettled = async (): Promise<void> => window?.asks.settled();

/**
 * The agreement to the commands of this window's workspace (command-agreement-ask.ts), with the commands **Review Workspace Commands**
 * and **Withdraw Agreement to Workspace Commands**.
 */
export function registerCommandAgreement(context: vscode.ExtensionContext, squad: AgreementSquad, audit: AgreementAudit, changed?: () => void): void {
  const host = createVscodeHost(context);
  const asks = createCommandAgreement(host, squad, audit, changed);
  window = { host, asks };
  const guarded = (task: () => Promise<void>) => () => task().catch(error => { void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error)); });
  context.subscriptions.push(
    asks,
    vscode.commands.registerCommand('xdevAi.squad.reviewCommands', guarded(asks.review)),
    vscode.commands.registerCommand('xdevAi.squad.withdrawCommands', guarded(asks.withdraw))
  );
}
