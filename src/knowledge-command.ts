import * as vscode from 'vscode';
import { existsSync } from 'node:fs';
import type { Host } from './host';
import { createVscodeHost } from './host-vscode';
import {
  canUpdateKnowledge, defaultKnowledgeInclude, knowledgeEntryFiles, knowledgeState, readKnowledgeSetting, updateKnowledge, type KnowledgeState
} from './knowledge';
import * as read from './knowledge-read';
import { agreedKey, chosenKey, notUsed, runGit as run, type Agreed } from './knowledge-read';

export { folderFingerprint } from './knowledge-read';
export type { WorkspaceKnowledge } from './knowledge-read';

interface Audit { record(source: 'user' | 'mcp', action: string, ok: boolean, details?: Record<string, unknown>): Promise<void> | void }

const checkEveryMs = 15 * 60_000;

let queue: Promise<unknown> = Promise.resolve();
/** Runs `task` after the tasks given before it have ended, whether they succeeded or not: one git operation at a time on the knowledge clone. */
export function exclusively<T>(task: () => Promise<T>): Promise<T> {
  const result = queue.then(task);
  queue = result.catch(() => undefined);
  return result;
}

/** The window's host, once the knowledge commands are registered: a window is one workspace. */
let host: Host | undefined;
function windowHost(): Host {
  if (!host) throw new Error('The knowledge repository is not registered yet.');
  return host;
}
// Nothing is known before the commands are registered.
export const workspaceKnowledge = async () => host && read.workspaceKnowledge(host);
export const knowledgeBehind = () => host && read.knowledgeBehind(host);
export const knowledgeLine = () => host && read.knowledgeLine(host);
const choice = () => read.knowledgeChoice(windowHost());
const chosenRoot = () => read.chosenKnowledge(windowHost());
const kept = () => read.knowledgeKept(windowHost());

const settings = () => vscode.workspace.getConfiguration('xdevAi.knowledge');
const roots = () => read.knowledgeRoots(windowHost());
/** What `xdev_knowledge_status` and the status command say. */
export async function knowledgeStatus(fetch = false): Promise<Record<string, unknown>> {
  const setting = readKnowledgeSetting(settings().get('repository'));
  if (!setting) return { chosen: false, reason: 'No knowledge repository is chosen. The user runs “xDev AI: Choose Knowledge Repository”.' };
  const knowledge = await workspaceKnowledge();
  if (!knowledge) {
    const found = choice();
    return {
      chosen: false, folder: setting.folder,
      reason: found.state === 'untrusted' ? 'The workspace is not trusted.'
        : found.state === 'no-folder' ? `The setting names “${setting.folder}”, which is no folder of this workspace.`
          : found.state === 'unusable' ? 'The include patterns of the setting are not usable, so no document is listed and the repository is not used. Each must be a path inside the repository with **, * or ?, such as handbook/**/*.md; braces, brackets and ! are not read. The user corrects them, or runs “xDev AI: Choose Knowledge Repository” again.'
            : found.state === 'changed' ? 'The include patterns or the entry file of the setting changed since this folder was chosen, so the repository is not used. The user runs “xDev AI: Choose Knowledge Repository” again.'
              : found.state === 'chosen' ? (existsSync(found.root)
                ? `The folder ${found.root} was chosen, but it has no commit to read, or is not a git repository any more.`
                : `The folder ${found.root} was chosen, but it is not on this computer any more.`)
                : 'The setting names a folder nobody chose in this workspace. The user runs “xDev AI: Choose Knowledge Repository”.'
    };
  }
  const now = await exclusively(() => knowledgeState(knowledge.root, run, fetch)).catch(() => undefined);
  if (now && (fetch || !kept().behind)) kept().behind = now;
  const { index } = knowledge;
  return {
    chosen: true, folder: knowledge.root, entry: index.entry, include: knowledge.setting.include, documents: index.total, listed: index.entries.length,
    remote: index.remote, branch: index.branch, head: index.head, headDate: index.headDate,
    ...(now ? { behind: now.behind, ahead: now.ahead, localChanges: now.dirty, askedRemote: now.fetched, canUpdate: canUpdateKnowledge(now) } : {})
  };
}

export function registerKnowledge(
  context: vscode.ExtensionContext,
  squad: { knowledge?: { status(): Promise<Record<string, unknown>>; update?(apply?: boolean, root?: string): Promise<Record<string, unknown>> } },
  audit: Audit, changed: () => void = () => {}
): void {
  host = createVscodeHost(context);
  /** The setting or the choice changed: what was read for the old one is not used any more. */
  const forget = () => { const memory = kept(); memory.cached = memory.behind = undefined; };
  // For MCP clients: the status asks the remote, as the check every 15 minutes does, and the line follows it.
  squad.knowledge = {
    async status() {
      const line = JSON.stringify(knowledgeLine());
      const status = await knowledgeStatus(true);
      if (JSON.stringify(knowledgeLine()) !== line) changed();
      return status;
    },
    async update(apply = true, asked?: string) {
      const { root, before, state: now, message } = await fastForward('mcp', apply, asked);
      return {
        folder: root, ...(apply ? { from: before, moved: now.head !== before } : {}), head: now.head, ...(now.branch ? { branch: now.branch } : {}),
        behind: now.behind, ahead: now.ahead, localChanges: now.dirty, askedRemote: now.fetched, canUpdate: canUpdateKnowledge(now), message
      };
    }
  };

  /**
   * Says it when a folder a person chose is not used any more, because the setting no longer says what was agreed:
   * without a word Lead and the workers would only lose the section. Once for each reason, and again only after
   * the repository was used in between. Nothing is said when no folder was chosen.
   */
  let warned: 'changed' | 'unusable' | undefined;
  let choosing = false;
  function warn(): void {
    const now = choice().state;
    if (now !== 'changed' && now !== 'unusable') {
      warned = undefined;
      return;
    }
    if (warned === now) return;
    warned = now;
    const action = 'Choose Knowledge Repository';
    void Promise.resolve(vscode.window.showWarningMessage(notUsed[now], action))
      .then(picked => picked === action ? vscode.commands.executeCommand('xdevAi.knowledge.choose') : undefined)
      .then(undefined, () => undefined);
  }

  async function choose(): Promise<void> {
    if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace to choose its knowledge repository.');
    // A window that opened before an update does not know the setting, and VS Code refuses to save it.
    if (settings().inspect('repository')?.defaultValue === undefined) {
      const reload = 'Reload Window';
      const choice = await vscode.window.showWarningMessage('Reload this window before choosing the knowledge repository.', {
        modal: true, detail: 'xDev AI was updated after this window opened, so VS Code does not know this setting yet. It reads it when the window reloads.'
      }, reload);
      if (choice === reload) await vscode.commands.executeCommand('workbench.action.reloadWindow');
      return;
    }
    const repositories: { label: string; description: string; root: string }[] = [];
    for (const root of roots()) {
      const top = (await run(['rev-parse', '--show-toplevel'], root.path).catch(() => '')).trim();
      if (top) repositories.push({ label: root.name, description: root.path, root: root.path });
    }
    if (!repositories.length) throw new Error('No folder of this workspace is a git repository. Add the knowledge repository to the workspace first.');
    const none = { label: 'None', description: 'Lead and workers read no knowledge repository', root: '' };
    const picked = await vscode.window.showQuickPick([...repositories, none], {
      title: 'Choose Knowledge Repository', placeHolder: 'The git repository of documents every Squad worker may read', ignoreFocusOut: true
    });
    if (!picked) return;
    if (!picked.root) {
      choosing = true;
      try {
        await settings().update('repository', undefined, vscode.ConfigurationTarget.Workspace);
        await context.workspaceState.update(chosenKey, undefined);
        await context.workspaceState.update(agreedKey, undefined);
      } finally {
        choosing = false;
      }
      warn();
      forget();
      void audit.record('user', 'knowledge_choose', true, { folder: null });
      changed();
      void vscode.window.showInformationMessage('No knowledge repository is used now.');
      return;
    }
    const entry = knowledgeEntryFiles.find(name => existsSync(`${picked.root}/${name}`));
    const old = readKnowledgeSetting(settings().get('repository'));
    const keep = old && old.folder === picked.label ? old : undefined;
    // What the person agrees to is what the setting will say: patterns kept from the settings file are shown, not taken silently.
    const start = keep?.entry ?? entry;
    const value = { folder: picked.label, ...(start ? { entry: start } : {}), include: keep?.include.length ? keep.include : [...defaultKnowledgeInclude] };
    const read = readKnowledgeSetting(value);
    const include = read?.include ?? value.include;
    const answer = await vscode.window.showWarningMessage(`Use “${picked.label}” as the team's knowledge?`, {
      modal: true,
      detail: `Lead and every Squad worker may read all of ${picked.root}. They change nothing there.\n\n`
        + `Documents listed: ${include.join(', ')}\nAgents start with: ${read?.entry ?? `the first of ${knowledgeEntryFiles.join(', ')} the repository holds`}\n\n`
        + 'When this project shares its library with the operations web, the paths and titles of its documents are sent there, not their content.'
    }, 'Use It');
    if (answer !== 'Use It') return;
    // The setting changes before what was agreed is kept: in between nothing is to be said about a difference.
    choosing = true;
    try {
      await settings().update('repository', value, vscode.ConfigurationTarget.Workspace);
      await context.workspaceState.update(chosenKey, picked.root);
      await context.workspaceState.update(agreedKey, { root: picked.root, include, ...(read?.entry ? { entry: read.entry } : {}) } satisfies Agreed);
    } finally {
      choosing = false;
    }
    warn();
    forget();
    const knowledge = await workspaceKnowledge();
    void audit.record('user', 'knowledge_choose', true, { folder: picked.label, documents: knowledge?.index.total });
    changed();
    void check(false);
    void vscode.window.showInformationMessage(knowledge
      ? `“${picked.label}” is the team's knowledge: ${knowledge.index.total} documents${knowledge.index.entry ? `, starting at ${knowledge.index.entry}` : ''}.`
      : `“${picked.label}” is chosen, but its documents could not be listed.`);
  }

  /**
   * What **Update Knowledge Repository** does, for the command and for `xdev_knowledge_update`: asks the remote, and
   * fast-forwards the clone only when nothing of the person's would be touched; otherwise it refuses with the reason.
   * The line of the Squad view follows what the clone is after, also when it was refused. Returns the clone's state, and
   * the message the command shows, with `warning` when the remote could not be asked. With `apply` false it changes
   * nothing: it asks and refuses alike, and says how far behind the clone is. `asked`, the folder a person said yes to
   * updating: another folder chosen since is refused, not updated.
   */
  async function fastForward(source: 'user' | 'mcp', apply = true, asked?: string): Promise<{
    root: string; before: string; state: KnowledgeState; message: string; warning: boolean;
  }> {
    const found = chosenRoot();
    if (!found) throw new Error('No knowledge repository is chosen. Run “xDev AI: Choose Knowledge Repository”.');
    if (asked !== undefined && found.root !== asked) {
      throw new Error(`Another knowledge repository, ${found.root}, was chosen after the yes to update ${asked}. Nothing was updated.`);
    }
    // Not while the check every 15 minutes, or another update, works in the same clone: two git processes would fetch and move its refs together.
    const { before, line } = await exclusively(async () => {
      const head = (await run(['rev-parse', 'HEAD'], found.root)).trim();
      const was = JSON.stringify(knowledgeLine());
      try {
        kept().behind = apply
          ? await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Updating the knowledge repository…' }, () => updateKnowledge(found.root, run))
          : await updateKnowledge(found.root, run, false);
      } catch (error) {
        // Refused or failed: the line says what the clone is now, and offers Update only when it still may.
        kept().behind = await knowledgeState(found.root, run, false).catch(() => kept().behind);
        changed();
        throw error;
      }
      return { before: head, line: was };
    });
    const state = kept().behind!;
    const moved = state.head !== before;
    if (apply) {
      kept().cached = undefined;
      void audit.record(source, 'knowledge_update', true, { from: before.slice(0, 12), to: state.head.slice(0, 12), askedRemote: state.fetched });
      changed();
    } else if (JSON.stringify(knowledgeLine()) !== line) changed();
    const commits = `${state.behind} commit${state.behind === 1 ? '' : 's'}`;
    // A remote that did not answer says nothing about being up to date.
    const message = !apply && state.behind ? `The knowledge repository is ${commits} behind its remote${state.fetched ? '' : ', as of an earlier fetch: its remote could not be asked now'}.`
      : !state.fetched ? (moved
        ? `The knowledge repository is now at ${state.head.slice(0, 8)}, the newest commit an earlier fetch brought. Its remote could not be asked now.`
        : 'The remote of the knowledge repository could not be asked, so it is not known whether the clone is up to date. Check the network and the sign-in, then update again.')
        : moved ? `The knowledge repository is now at ${state.head.slice(0, 8)}.` : 'The knowledge repository is up to date.';
    return { root: found.root, before, state, message, warning: !state.fetched };
  }

  async function update(): Promise<void> {
    const { message, warning } = await fastForward('user');
    void (warning ? vscode.window.showWarningMessage(message) : vscode.window.showInformationMessage(message));
  }

  /** Asks the remote whether the clone is behind, and offers the update once for each commit it stands at. */
  let told = '';
  async function check(notify = true): Promise<void> {
    const found = chosenRoot();
    if (!found) return;
    const now = await exclusively(() => knowledgeState(found.root, run, true)).catch(() => undefined);
    // Another folder may have been chosen while the remote was asked.
    if (!now || chosenRoot()?.root !== found.root) return;
    const line = JSON.stringify(knowledgeLine());
    kept().behind = now;
    // The line of the Squad view follows the state: also local changes that came or went at the same count.
    if (JSON.stringify(knowledgeLine()) !== line) changed();
    if (!notify || !canUpdateKnowledge(now) || told === now.head) return;
    told = now.head;
    const action = 'Update';
    const choice = await vscode.window.showInformationMessage(`The knowledge repository is ${now.behind} commit${now.behind === 1 ? '' : 's'} behind its remote.`, action);
    if (choice === action) await vscode.commands.executeCommand('xdevAi.knowledge.update');
  }

  const guarded = (task: () => Promise<void>) => () => task().catch(error => { void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error)); });
  const first = setTimeout(() => void check(), 30_000);
  const timer = setInterval(() => void check(), checkEveryMs);
  context.subscriptions.push(
    vscode.commands.registerCommand('xdevAi.knowledge.choose', guarded(choose)),
    vscode.commands.registerCommand('xdevAi.knowledge.update', guarded(update)),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (!event.affectsConfiguration('xdevAi.knowledge')) return;
      forget();
      changed();
      // The state is asked again now, so the line does not wait for the next check; Choose asks once it has saved.
      if (!choosing) void check(false);
      if (!choosing && event.affectsConfiguration('xdevAi.knowledge.repository')) warn();
    }),
    { dispose: () => { clearTimeout(first); clearInterval(timer); } }
  );
  // At the start too: a person who chose on 0.39.0 with patterns of their own is told, not left without the section.
  warn();
}
