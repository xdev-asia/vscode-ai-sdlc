/**
 * The knowledge repository of a workspace over a `Host` (src/host.ts): choosing it, updating its clone, and saying when it is behind or not
 * used any more. What is chosen is read in knowledge-read.ts. VS Code brings its two commands in knowledge-command.ts; the daemon has one of
 * these for each project it has open.
 */
import { existsSync } from 'node:fs';
import type { Host, HostDisposable } from './host';
import {
  canUpdateKnowledge, defaultKnowledgeInclude, knowledgeEntryFiles, knowledgeState, readKnowledgeSetting, updateKnowledge, type KnowledgeState
} from './knowledge';
import * as read from './knowledge-read';
import { agreedKey, chosenKey, knowledgeSettingKey, notUsed, runGit as run, type Agreed, type KnowledgeLine } from './knowledge-read';

export interface KnowledgeAudit { record(source: 'user' | 'mcp', action: string, ok: boolean, details?: Record<string, unknown>): Promise<void> | void }
/** Where the person is: the messages name the commands of a VS Code window, or the buttons of the daemon's page. */
export type KnowledgePlace = 'window' | 'page';

const checkEveryMs = 15 * 60_000;

let queue: Promise<unknown> = Promise.resolve();
/** Runs `task` after the tasks given before it have ended, whether they succeeded or not: one git operation at a time on the knowledge clone. */
export function exclusively<T>(task: () => Promise<T>): Promise<T> {
  const result = queue.then(task);
  queue = result.catch(() => undefined);
  return result;
}

const chooseText = (here: KnowledgePlace) => here === 'page' ? 'presses Choose in the section Team of the Project tab' : 'runs “xDev AI: Choose Knowledge Repository”';

/** What `xdev_knowledge_status` and the status command say. */
export async function knowledgeStatus(host: Host, fetch = false, here: KnowledgePlace = 'window'): Promise<Record<string, unknown>> {
  const setting = readKnowledgeSetting(host.settings.get(knowledgeSettingKey));
  if (!setting) return { chosen: false, reason: `No knowledge repository is chosen. The user ${chooseText(here)}.` };
  const knowledge = await read.workspaceKnowledge(host);
  if (!knowledge) {
    const found = read.knowledgeChoice(host);
    return {
      chosen: false, folder: setting.folder,
      reason: found.state === 'untrusted' ? `The ${here === 'page' ? 'project' : 'workspace'} is not trusted.`
        : found.state === 'no-folder' ? `The setting names “${setting.folder}”, which is no folder of this workspace.`
          : found.state === 'unusable' ? `The include patterns of the setting are not usable, so no document is listed and the repository is not used. Each must be a path inside the repository with **, * or ?, such as handbook/**/*.md; braces, brackets and ! are not read. The user corrects them, or ${chooseText(here)} again.`
            : found.state === 'changed' ? `The include patterns or the entry file of the setting changed since this folder was chosen, so the repository is not used. The user ${chooseText(here)} again.`
              : found.state === 'chosen' ? (existsSync(found.root)
                ? `The folder ${found.root} was chosen, but it has no commit to read, or is not a git repository any more.`
                : `The folder ${found.root} was chosen, but it is not on this computer any more.`)
                : `The setting names a folder nobody chose in this ${here === 'page' ? 'project' : 'workspace'}. The user ${chooseText(here)}.`
    };
  }
  const now = await exclusively(() => knowledgeState(knowledge.root, run, fetch)).catch(() => undefined);
  const kept = read.knowledgeKept(host);
  if (now && (fetch || !kept.behind)) kept.behind = now;
  const { index } = knowledge;
  return {
    chosen: true, folder: knowledge.root, entry: index.entry, include: knowledge.setting.include, documents: index.total, listed: index.entries.length,
    remote: index.remote, branch: index.branch, head: index.head, headDate: index.headDate,
    ...(now ? { behind: now.behind, ahead: now.ahead, localChanges: now.dirty, askedRemote: now.fetched, canUpdate: canUpdateKnowledge(now) } : {})
  };
}

/** What the MCP tools ask of the knowledge repository (SquadChat). */
export interface KnowledgeSquad { knowledge?: { status(): Promise<Record<string, unknown>>; update?(apply?: boolean, root?: string): Promise<Record<string, unknown>> } }

/** Each asks and answers in dialogs of the host; an error is for the caller to show. */
export interface KnowledgeManage extends HostDisposable {
  choose(): Promise<void>;
  update(): Promise<void>;
}

/** `changed` is called when the line of the Squad view says something else. */
export function createKnowledge(host: Host, squad: KnowledgeSquad, audit: KnowledgeAudit, here: KnowledgePlace, changed: () => void = () => {}): KnowledgeManage {
  const { ui } = host;
  const { workspaceState } = host.store;
  const page = here === 'page';
  const kept = () => read.knowledgeKept(host);
  const choice = () => read.knowledgeChoice(host);
  const chosenRoot = () => read.chosenKnowledge(host);
  const knowledgeLine = () => read.knowledgeLine(host, here);
  const setting = () => host.settings.get(knowledgeSettingKey);
  const save = (value: unknown) => host.settings.update(knowledgeSettingKey, value, 'workspace');
  const chooseNow = page ? 'Press Choose in the section Team of the Project tab' : 'Run “xDev AI: Choose Knowledge Repository”';
  /** The setting or the choice changed: what was read for the old one is not used any more. */
  const forget = () => { const memory = kept(); memory.cached = memory.behind = undefined; };
  // For MCP clients: the status asks the remote, as the check every 15 minutes does, and the line follows it.
  squad.knowledge = {
    async status() {
      const line = JSON.stringify(knowledgeLine());
      const status = await knowledgeStatus(host, true, here);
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
    void Promise.resolve(ui.notify('warning', notUsed[now], { buttons: [action] }))
      .then(picked => picked === action ? host.commands.knowledge('choose') : undefined)
      .then(undefined, () => undefined);
  }

  async function choose(): Promise<void> {
    if (!host.workspace.trusted()) throw new Error(`Trust this ${page ? 'project' : 'workspace'} to choose its knowledge repository.`);
    const repositories: { label: string; description: string; root: string }[] = [];
    for (const root of read.knowledgeRoots(host)) {
      const top = (await run(['rev-parse', '--show-toplevel'], root.path).catch(() => '')).trim();
      if (top) repositories.push({ label: root.name, description: root.path, root: root.path });
    }
    if (!repositories.length) throw new Error(page
      ? 'No folder of this project is a git repository. A project with the knowledge repository beside the code is a .code-workspace file that names both folders.'
      : 'No folder of this workspace is a git repository. Add the knowledge repository to the workspace first.');
    const none = { label: 'None', description: 'Lead and workers read no knowledge repository', root: '' };
    const picked = await ui.pick([...repositories, none], {
      title: 'Choose Knowledge Repository', placeHolder: 'The git repository of documents every Squad worker may read', keepOpen: true
    });
    if (!picked) return;
    if (!picked.root) {
      choosing = true;
      try {
        await save(undefined);
        await workspaceState.update(chosenKey, undefined);
        await workspaceState.update(agreedKey, undefined);
      } finally {
        choosing = false;
      }
      warn();
      forget();
      void audit.record('user', 'knowledge_choose', true, { folder: null });
      changed();
      void ui.notify('info', 'No knowledge repository is used now.');
      return;
    }
    const entry = knowledgeEntryFiles.find(name => existsSync(`${picked.root}/${name}`));
    const old = readKnowledgeSetting(setting());
    const keep = old && old.folder === picked.label ? old : undefined;
    // What the person agrees to is what the setting will say: patterns kept from the settings file are shown, not taken silently.
    const start = keep?.entry ?? entry;
    const value = { folder: picked.label, ...(start ? { entry: start } : {}), include: keep?.include.length ? keep.include : [...defaultKnowledgeInclude] };
    const terms = readKnowledgeSetting(value);
    const include = terms?.include ?? value.include;
    const answer = await ui.notify('warning', `Use “${picked.label}” as the team's knowledge?`, {
      modal: true,
      detail: `Lead and every Squad worker may read all of ${picked.root}. They change nothing there.\n\n`
        + `Documents listed: ${include.join(', ')}\nAgents start with: ${terms?.entry ?? `the first of ${knowledgeEntryFiles.join(', ')} the repository holds`}\n\n`
        + 'When this project shares its library with the operations web, the paths and titles of its documents are sent there, not their content.',
      buttons: ['Use It']
    });
    if (answer !== 'Use It') return;
    // The setting changes before what was agreed is kept: in between nothing is to be said about a difference.
    choosing = true;
    try {
      await save(value);
      await workspaceState.update(chosenKey, picked.root);
      await workspaceState.update(agreedKey, { root: picked.root, include, ...(terms?.entry ? { entry: terms.entry } : {}) } satisfies Agreed);
    } finally {
      choosing = false;
    }
    warn();
    forget();
    const knowledge = await read.workspaceKnowledge(host);
    void audit.record('user', 'knowledge_choose', true, { folder: picked.label, documents: knowledge?.index.total });
    changed();
    void check(false);
    void ui.notify('info', knowledge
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
    if (!found) throw new Error(`No knowledge repository is chosen. ${chooseNow}.`);
    if (asked !== undefined && found.root !== asked) {
      throw new Error(`Another knowledge repository, ${found.root}, was chosen after the yes to update ${asked}. Nothing was updated.`);
    }
    // Not while the check every 15 minutes, or another update, works in the same clone: two git processes would fetch and move its refs together.
    const { before, line } = await exclusively(async () => {
      const head = (await run(['rev-parse', 'HEAD'], found.root)).trim();
      const was = JSON.stringify(knowledgeLine());
      try {
        kept().behind = apply
          ? await ui.progress({ title: 'Updating the knowledge repository…' }, () => updateKnowledge(found.root, run))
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
    void ui.notify(warning ? 'warning' : 'info', message);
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
    const answer = await ui.notify('info', `The knowledge repository is ${now.behind} commit${now.behind === 1 ? '' : 's'} behind its remote.`, { buttons: [action] });
    if (answer === action) await host.commands.knowledge('update');
  }

  const first = setTimeout(() => void check(), 30_000);
  const timer = setInterval(() => void check(), checkEveryMs);
  const listening = host.settings.onDidChange(event => {
    if (!event.affects('xdevAi.knowledge')) return;
    forget();
    changed();
    // The state is asked again now, so the line does not wait for the next check; Choose asks once it has saved.
    if (!choosing) void check(false);
    if (!choosing && event.affects(knowledgeSettingKey)) warn();
  });
  // At the start too: a person who chose on 0.39.0 with patterns of their own is told, not left without the section.
  warn();
  return {
    choose, update,
    dispose() {
      clearTimeout(first);
      clearInterval(timer);
      listening.dispose();
    }
  };
}
