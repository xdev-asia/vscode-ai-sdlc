/**
 * The knowledge repository a person chose for a workspace, read over a `Host` (src/host.ts): the read part of knowledge-manage.ts,
 * which asks, updates and warns. What is kept in memory is kept per workspace, since the daemon serves several projects in one process.
 */
import { execFile } from 'node:child_process';
import { gitProgram } from './git-program';
import type { Host } from './host';
import {
  canUpdateKnowledge, defaultKnowledgeInclude, knowledgeContext, knowledgeFingerprint, knowledgeIndex, knowledgeNotice, knowledgeRoot, readKnowledgeSetting,
  type KnowledgeGit, type KnowledgeIndex, type KnowledgeSetting, type KnowledgeState
} from './knowledge';

export type KnowledgeHost = Pick<Host, 'settings' | 'workspace' | 'store'>;
export const knowledgeSettingKey = 'xdevAi.knowledge.repository';

/** The knowledge repository of this window, as Squad and the operations web use it. */
export interface WorkspaceKnowledge {
  root: string;
  setting: KnowledgeSetting;
  index: KnowledgeIndex;
  /** The section Lead and each worker get. */
  context: string;
}

/**
 * What a person agreed to in this workspace: the folder, and the include patterns and entry file the setting had then.
 * A setting alone opens nothing: a repository could carry it in .vscode/settings.json, and change it later.
 * The folder stays under the key 0.39.0 wrote, as the plain path it wrote: 0.39.0 reads it as a string, so a window
 * rolled back to it keeps working. The patterns and the entry file are kept beside it, with the folder they were agreed for.
 */
export const chosenKey = 'xdevAi.knowledge.chosen';
export const agreedKey = 'xdevAi.knowledge.agreed';
export interface Agreed { root: string; include: string[]; entry?: string; /** A choice of 0.39.0, which kept the folder only: any entry file stands. */ anyEntry?: boolean }

export const runGit: KnowledgeGit = (args, cwd) => new Promise((resolve, reject) => {
  execFile(gitProgram(), [...args], { cwd, maxBuffer: 64_000_000, windowsHide: true, timeout: 60_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' } },
    (error, stdout, stderr) => error ? reject(new Error(stderr.trim().split('\n').at(-1) || error.message)) : resolve(stdout));
});

/** What a workspace remembers until its setting or its clone changes: the index of a commit, and how the clone stood against its remote. */
export interface KnowledgeKept { cached?: { key: string; value: WorkspaceKnowledge }; behind?: KnowledgeState }

/** By the state of the workspace, which stays the same when a `Host` is made anew for it. */
const kept = new WeakMap<object, KnowledgeKept>();

export function knowledgeKept(host: KnowledgeHost): KnowledgeKept {
  const { workspaceState } = host.store;
  let found = kept.get(workspaceState);
  if (!found) kept.set(workspaceState, found = {});
  return found;
}

/** The folders of the workspace that are on this computer. */
export const knowledgeRoots = (host: KnowledgeHost) => host.workspace.folders().filter(folder => folder.local).map(({ name, path }) => ({ name, path }));
export const samePath = (a: string, b: string) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;

/** A folder with the patterns and entry file agreed for it, as it is kept; undefined for anything else. */
function terms(value: unknown): Agreed | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { root, include, entry } = value as Record<string, unknown>;
  if (typeof root !== 'string' || !root || !Array.isArray(include) || !include.every(item => typeof item === 'string')) return undefined;
  return { root, include: include as string[], ...(typeof entry === 'string' ? { entry } : {}) };
}

function agreed(host: KnowledgeHost): Agreed | undefined {
  const state = host.store.workspaceState;
  const value = state.get<unknown>(chosenKey);
  // A build before this one kept folder, patterns and entry file together under this key; it is still read.
  if (typeof value !== 'string') return terms(value);
  if (!value) return undefined;
  const kept = terms(state.get<unknown>(agreedKey));
  if (kept && samePath(kept.root, value)) return { ...kept, root: value };
  // The folder alone is a choice of 0.39.0, also when it chose another folder after a rollback. It stands for the
  // default patterns, so nobody who chose then is asked again for them.
  return { root: value, include: [...defaultKnowledgeInclude], anyEntry: true };
}

/** A list of patterns whatever their order: the same patterns list the same documents. */
const patterns = (include: readonly string[]) => JSON.stringify([...new Set(include)].sort());

type Choice =
  | { state: 'chosen'; root: string; setting: KnowledgeSetting }
  | { state: 'untrusted' | 'unset' | 'no-folder' | 'not-chosen' | 'unusable' | 'changed'; root?: undefined };

/** Whether the setting names a folder a person chose here, with the patterns and the entry file that person agreed to. */
export function knowledgeChoice(host: KnowledgeHost): Choice {
  if (!host.workspace.trusted()) return { state: 'untrusted' };
  const setting = readKnowledgeSetting(host.settings.get(knowledgeSettingKey));
  if (!setting) return { state: 'unset' };
  const root = knowledgeRoot(setting, knowledgeRoots(host));
  if (!root) return { state: 'no-folder' };
  const chosen = agreed(host);
  if (!chosen || !samePath(chosen.root, root)) return { state: 'not-chosen' };
  if (!setting.include.length) return { state: 'unusable' };
  // What is listed is what is sent to the operations web, and the entry file is named to every worker: both are part of the choice.
  if (patterns(setting.include) !== patterns(chosen.include) || !(chosen.anyEntry || setting.entry === chosen.entry)) return { state: 'changed' };
  return { state: 'chosen', root, setting };
}

/** The repository's folder, when the setting names one and a person chose that folder here. */
export function chosenKnowledge(host: KnowledgeHost): { root: string; setting: KnowledgeSetting } | undefined {
  const found = knowledgeChoice(host);
  return found.state === 'chosen' ? { root: found.root, setting: found.setting } : undefined;
}

/** The knowledge repository with its index, read again only when its commit or the setting changed. Undefined when none is chosen. */
export async function workspaceKnowledge(host: KnowledgeHost): Promise<WorkspaceKnowledge | undefined> {
  const found = chosenKnowledge(host);
  if (!found) return undefined;
  const head = (await runGit(['rev-parse', 'HEAD'], found.root).catch(() => '')).trim();
  if (!head) return undefined;
  const key = JSON.stringify([found.root, head, found.setting]);
  const kept = knowledgeKept(host);
  if (kept.cached?.key !== key) {
    const index = await knowledgeIndex(found.root, found.setting, runGit);
    kept.cached = { key, value: { root: found.root, setting: found.setting, index, context: knowledgeContext(found.root, index) } };
  }
  return kept.cached.value;
}

/** What git sees of a folder now, for Squad to compare before and after a worker ran; undefined when git cannot say. */
export const folderFingerprint = (folder: string): Promise<string | undefined> => knowledgeFingerprint(folder, runGit);

/** How the clone stood against its remote at the last check; undefined before the first one or without a repository. */
export const knowledgeBehind = (host: KnowledgeHost): KnowledgeState | undefined => chosenKnowledge(host) ? knowledgeKept(host).behind : undefined;

/** What a person reads when the folder they chose is not used any more, because the setting no longer says what was agreed. */
export const notUsed = {
  changed: 'The knowledge repository is not used: its include patterns or entry file differ from what was chosen.',
  unusable: 'The knowledge repository is not used: the include patterns of its setting are not usable.',
  'not-chosen': 'The knowledge repository is not used: its setting names another folder than the one chosen in this workspace.',
  'no-folder': 'The knowledge repository is not used: the folder its setting names is not in this workspace.',
  unset: 'The knowledge repository is not used: its setting was removed after a folder was chosen in this workspace.'
};

export interface KnowledgeLine { text: string; action?: 'update' | 'choose' }

/** What the section **Team** shows of the knowledge repository: also when all is well. `chosen`: there is a clone to update. No git is run for it. */
export function knowledgeSummary(host: KnowledgeHost, here: 'window' | 'page' = 'window'): { text: string; chosen?: true; problem?: true } {
  const line = knowledgeLine(host, here), found = knowledgeChoice(host);
  if (found.state === 'chosen') {
    const index = knowledgeKept(host).cached?.value.index;
    return { chosen: true, text: `“${found.setting.folder}” (${found.root})${index ? `, ${index.total} document${index.total === 1 ? '' : 's'}` : ''}.${line ? ` ${line.text}.` : ''}` };
  }
  return line ? { text: line.text, problem: true } : { text: 'None chosen: Lead and the workers read no knowledge repository.' };
}

/**
 * The line the Squad view shows about the knowledge repository, and what its button does; undefined when nothing waits
 * for the user. A clone that is behind gets the Overview's line, with **Update** only when nothing of the user's would be
 * touched. A chosen folder that is not used any more gets the warning's words, with **Choose Knowledge Repository**:
 * also when the setting names another folder, or one that is gone, or was removed, after a person chose here. Nothing
 * is shown when nobody chose a folder here.
 */
export function knowledgeLine(host: KnowledgeHost, here: 'window' | 'page' = 'window'): KnowledgeLine | undefined {
  const now = knowledgeChoice(host).state;
  if (now === 'changed' || now === 'unusable' || ((now === 'not-chosen' || now === 'no-folder' || now === 'unset') && agreed(host))) return { text: notUsed[now], action: 'choose' };
  const state = knowledgeBehind(host);
  const text = knowledgeNotice(state, here);
  return text ? { text, ...(state && canUpdateKnowledge(state) ? { action: 'update' as const } : {}) } : undefined;
}
