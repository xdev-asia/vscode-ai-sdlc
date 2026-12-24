/**
 * What a person agreed to for the commands of a workspace, read over a `Host` (src/host.ts): the read part of
 * command-agreement-command.ts, which asks and keeps. Nothing here is shared between workspaces, since the daemon serves several
 * projects in one process.
 */
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { commandKinds, serviceAgreement, servicesSetting, variablesFingerprint, type AgreementItem, type AgreementState, type CommandKind, type InspectedSetting, type ServiceAgreement } from './command-agreement';
import { listAgreement, listSettingKeys, type ListAgreement, type ListKind, type ListLevels, type ListSettingName, type ListSettings } from './command-agreement-lists';
import type { Host } from './host';
import { labelRoots, resolveRepository, type LabeledRoot } from './squad-codegraph';
import type { CommandList } from './squad-types';

export type AgreementHost = Pick<Host, 'settings' | 'workspace' | 'store' | 'secrets'>;

/** What a person agreed to on this computer, per setting and per repository (AgreementStore). Values only as keyed hashes. */
export const agreedKey = 'xdevAi.commands.agreed';
/** The key of the hashes: 32 random bytes made once, kept where xDev AI keeps its tokens. */
const secretKey = 'xdevAi.commands.hashKey';
export const listNames = Object.keys(listSettingKeys) as ListSettingName[];

/** The key of the hashes by the state of the workspace, which stays the same when a `Host` is made anew for it. */
const keys = new WeakMap<object, Promise<Uint8Array>>();

/** The key is read again at the next use: another secret storage may stand behind the same workspace. */
export function forgetHashKey(host: AgreementHost): void {
  keys.delete(host.store.workspaceState);
}

/**
 * The key of the hashes. A key that cannot be read is replaced by one for this window only, which is not stored:
 * every value then looks changed and the person is asked again, which is the safe way round.
 */
function hashKey(host: AgreementHost): Promise<Uint8Array> {
  const known = keys.get(host.store.workspaceState);
  if (known) return known;
  const load = (async () => {
    const decode = (text: string | undefined) => {
      const bytes = text ? Buffer.from(text, 'base64') : undefined;
      return bytes?.length === 32 ? bytes : undefined;
    };
    let kept: string | undefined;
    try {
      kept = await host.secrets.get(secretKey);
    } catch {
      return randomBytes(32);
    }
    const found = decode(kept);
    if (found) return found;
    const made = randomBytes(32);
    try {
      await host.secrets.store(secretKey, made.toString('base64'));
      // Another window may have stored its own key at the same time: the one that is kept is the one used.
      return decode(await host.secrets.get(secretKey)) ?? made;
    } catch {
      return made;
    }
  })();
  keys.set(host.store.workspaceState, load);
  return load;
}

/** The folders of the workspace with the labels of their repositories, as the Squad view names them (workspaceRoots there). */
export function agreementRoots(host: AgreementHost): LabeledRoot[] {
  const folders = host.workspace.folders();
  const first = folders[0];
  if (!first?.local) return [];
  return labelRoots(folders.filter(folder => folder.local).map(({ name, path }) => ({ name, path })), name => existsSync(join(first.path, name)));
}

/** The workspace levels of a setting: the workspace (settings or .code-workspace file), and each folder's own settings. */
function levelsOf(host: AgreementHost, key: string): InspectedSetting[] {
  const of = (folder?: string): InspectedSetting => {
    const found = host.settings.inspect(key, folder);
    return { workspaceValue: found?.workspaceValue, workspaceFolderValue: found?.workspaceFolderValue };
  };
  return [of(), ...host.workspace.folders().map(folder => of(folder.uri))];
}

/**
 * One read of the settings, their workspace levels, the kept agreements and the folders: what every answer of one
 * action comes from. `of` answers for a service, `listOf` for the worktree set-up or check commands of a repository.
 */
export interface Reading {
  trusted: boolean;
  setting: unknown;
  list: InspectedSetting[];
  lists: ListSettings;
  levels: ListLevels;
  otherLabels: string[];
  places: LabeledRoot[];
  key: Uint8Array;
  of(repo: string): ServiceAgreement | undefined;
  listOf(kind: ListKind, repo: string): ListAgreement | undefined;
}

export async function reading(host: AgreementHost): Promise<Reading> {
  const services = () => host.settings.get<unknown>(servicesSetting) ?? {};
  const first = services();
  // No entry, no hash: the key is made only when there is something to keep. It is awaited before the read, so that
  // the settings, their workspace levels, the store and the folders are of one moment: a setting read before the wait
  // and its levels after it could make an entry from a workspace file look like the person's own. The lists keep no
  // value, so they need no key.
  const key = first && typeof first === 'object' && Object.keys(first).length ? await hashKey(host) : new Uint8Array(0);
  const { setting, list, lists, levels } = (host.settings.together ?? (read => read()))(() => ({
    setting: services(),
    list: levelsOf(host, servicesSetting),
    lists: Object.fromEntries(listNames.map(name => [name, host.settings.get<unknown>(listSettingKeys[name])])) as unknown as ListSettings,
    levels: Object.fromEntries(listNames.map(name => [name, levelsOf(host, listSettingKeys[name])])) as unknown as ListLevels
  }));
  const store = host.store.workspaceState.get<unknown>(agreedKey);
  const places = agreementRoots(host);
  const otherLabels = places.slice(1).map(root => root.label);
  const trusted = host.workspace.trusted();
  return {
    trusted, setting, list, lists, levels, otherLabels, places, key,
    of: repo => serviceAgreement({ setting, inspected: list, repo, root: resolveRepository(places, repo), store, key }),
    listOf: (kind, repo) => listAgreement({ kind, repo, root: resolveRepository(places, repo), trusted, otherLabels, settings: lists, levels, store })
  };
}

/**
 * xdevAi.squad.services for one action of Squad (the start of a step, the checks of a repository, a stop), with the
 * state of each repository's entry, from one read.
 */
export async function serviceCommands(host: AgreementHost): Promise<{
  trusted: boolean; setting: unknown; agreement(repo: string): AgreementState | undefined; variables(repo: string): string | undefined;
}> {
  const now = await reading(host);
  return {
    trusted: now.trusted, setting: now.setting, agreement: repo => now.of(repo)?.state,
    variables: repo => {
      const found = now.of(repo);
      return found && variablesFingerprint(found.terms.env);
    }
  };
}

/**
 * The worktree set-up or check commands of a repository with the agreement to them, from one read: the commands that
 * run are the list whose state was worked out. No command in an untrusted workspace.
 */
export async function commandList(host: AgreementHost, kind: ListKind, repo: string): Promise<CommandList> {
  const found = (await reading(host)).listOf(kind, repo);
  return found ? { commands: found.terms.commands, agreement: found.state, from: found.from } : { commands: [] };
}

/** An entry with its state as the MCP tools and the Project tab list it. */
export function agreementItem({ kind, repo, key, from, state }: { kind: CommandKind; repo: string; key: string; from: string; state: AgreementState }): AgreementItem {
  return { commands: kind, repo, from, ...(kind === 'services' ? { key } : {}), state: state.state, ...(state.state === 'changed' ? { changed: state.changed } : {}) };
}

/**
 * The commands that need the agreement of a person here, for the Project tab: every kind of each of `repos`, which the view has found
 * already, without the ones that are the person's own. The checks of the workspace folder are there whether or not it is a repository.
 */
export async function workspaceCommands(host: AgreementHost, repos: readonly string[]): Promise<AgreementItem[]> {
  const now = await reading(host);
  if (!now.trusted) return [];
  return commandKinds.flatMap(kind => (kind === 'checks' && now.places.length && !repos.includes('.') ? ['.', ...repos] : repos).flatMap(repo => {
    const service = kind === 'services' ? now.of(repo) : undefined;
    const item = service ? { key: service.key, from: `${servicesSetting}["${service.key}"]`, state: service.state } : kind === 'services' ? undefined : listed(now.listOf(kind, repo));
    return item && item.state.state !== 'own' ? [agreementItem({ kind, repo, ...item })] : [];
  }));
}
const listed = (list: ListAgreement | undefined) => list && { key: list.from, from: list.from, state: list.state };

/** The state of every kind of commands of a repository from one read, for the check of the setup. */
export async function commandStates(host: AgreementHost): Promise<{ trusted: boolean; services: unknown; state(kind: CommandKind, repo: string): AgreementState | undefined }> {
  const now = await reading(host);
  return { trusted: now.trusted, services: now.setting, state: (kind, repo) => kind === 'services' ? now.of(repo)?.state : now.listOf(kind, repo)?.state };
}
