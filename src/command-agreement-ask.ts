/**
 * How a person agrees to the commands that come with a workspace, over a `Host` (src/host.ts): the questions, the warning and the store.
 * What they agreed to is read in command-agreement-read.ts. VS Code brings its two commands in command-agreement-command.ts; the daemon
 * makes one for each project (src/daemon/project-core.ts).
 */
import { basename, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  agreementText, commandKinds, commandsNoun, kindSetting, partsText, readServiceProblem, repositoryLabel, reviewTitle, samePath, servicesSetting,
  serviceTerms, settingKind, storedSetting,
  type AgreedCommands, type AgreedService, type AgreementOf, type AgreementState, type CommandKind, type InspectedSetting, type PendingAgreement,
  type SquadCommandAgreement, type WrittenFolder
} from './command-agreement';
import {
  decidingSettings, listAgreementText, listSettingKeys, listSource, storedLists, writtenList, type ListKind
} from './command-agreement-lists';
import * as read from './command-agreement-read';
import { agreedKey, agreementRoots, listNames, type Reading } from './command-agreement-read';
import type { Host, HostDisposable } from './host';
import { resolveRepository, workspaceRepositories, type LabeledRoot } from './squad-codegraph';
import { serviceEntry } from './squad-services';
import { inOtherFolder } from './squad-verify';
import { git } from './squad-worktree';
import type { RunRecord } from './squad-chat';

export interface AgreementAudit { record(source: 'user' | 'mcp', action: string, ok: boolean, details?: Record<string, unknown>): Promise<void> | void }

/**
 * The file a value comes from, for the question: the settings of the first folder whose own value takes part, else the
 * workspace file or the workspace settings. `parts` are the workspace levels of the settings that decide the value,
 * each with what it reads of a value.
 */
function sourceFile(host: Host, parts: readonly { levels: readonly InspectedSetting[]; takes: (value: unknown) => boolean }[]): string {
  const folders = host.workspace.folders();
  const at = folders.findIndex((_folder, index) => parts.some(part => part.takes(part.levels[index + 1]?.workspaceFolderValue)));
  if (at >= 0) return `the settings of the folder “${folders[at].name}” (.vscode/settings.json)`;
  const file = host.workspace.workspaceFile();
  return file?.startsWith('file:') ? `the workspace file ${basename(fileURLToPath(file))}` : 'the workspace settings (.vscode/settings.json)';
}

/** Every repository of the workspace, found as the Squad view finds them. */
async function workspaceRepos(places: readonly LabeledRoot[]): Promise<string[]> {
  if (!places.length) return [];
  const tops = new Set(places.map(root => root.path));
  return workspaceRepositories(places, path => git(['rev-parse', '--show-toplevel'], path)
    .then(top => tops.has(path) || relative(top.trim(), path) === '', () => false));
}

/** The repositories of the workspace that have an entry in `setting`, found as the Squad view finds them. */
async function repositories(host: Host, setting: unknown): Promise<string[]> {
  if (!setting || typeof setting !== 'object' || !Object.keys(setting).length) return [];
  return (await workspaceRepos(agreementRoots(host))).filter(repo => serviceEntry(setting, repo));
}

/** A setting with a value that can give commands: a list or an object that is not empty. */
const holds = (value: unknown) => Boolean(value && typeof value === 'object' && Object.keys(value).length);

/**
 * The repositories a list of this kind can be for: every repository of the workspace, and for the checks the workspace
 * folder itself, which the Verify stage checks without a run whether or not it is a repository.
 */
async function listRepositories(now: Reading, kind: ListKind): Promise<string[]> {
  const found = await workspaceRepos(now.places);
  return kind === 'checks' && now.places.length && !found.includes('.') ? ['.', ...found] : found;
}

/** One repository's commands of one kind as every answer gives them, whatever the kind. */
interface Found {
  kind: CommandKind;
  repo: string;
  key: string;
  from: string;
  state: AgreementState;
  terms: AgreedService | AgreedCommands;
  question(): { title: string; detail: string };
}

function found(host: Host, now: Reading, kind: CommandKind, repo: string): Found | undefined {
  if (kind === 'services') {
    const entry = now.of(repo);
    return entry && {
      kind, repo, key: entry.key, from: `${servicesSetting}["${entry.key}"]`, state: entry.state, terms: entry.terms,
      question: () => agreementText(repo, entry.terms, entry.state.state === 'changed' ? entry.agreed : undefined,
        sourceFile(host, [{ levels: now.list, takes: value => Boolean(serviceEntry(value, repo)) }]))
    };
  }
  const list = now.listOf(kind, repo);
  return list && {
    kind, repo, key: list.from, from: list.from, state: list.state, terms: list.terms,
    question: () => {
      const parts = decidingSettings(kind, repo, list.source, inOtherFolder(repo, now.otherLabels)).map(([name, takes]) => ({ levels: now.levels[name], takes }));
      return listAgreementText(kind, repo, list.terms, list.state.state === 'changed' ? list.agreed : undefined, listSource(list, sourceFile(host, parts)));
    }
  };
}

/**
 * Whether a workspace level (the workspace settings, the workspace file, a folder's settings) holds a value of a
 * setting of the lists. Without one, every list is the person's own and none waits.
 */
function listsFromWorkspace(now: Reading): boolean {
  return listNames.some(name => now.levels[name].some(item => item.workspaceValue !== undefined || item.workspaceFolderValue !== undefined));
}

/**
 * Every repository with commands of the kinds asked for, in the order they are asked: services, then set-up, then
 * checks. The repositories are looked for only when one can have such commands: a service entry, or a list setting
 * with a value. `waiting` is for a caller that wants only what waits for an agreement: then the lists are looked at
 * only when a workspace level holds a value of their settings, since the allowed commands by default always hold one.
 */
async function everything(host: Host, now: Reading, { kinds = commandKinds, waiting = false }: { kinds?: readonly CommandKind[]; waiting?: boolean } = {}): Promise<Found[]> {
  const services = kinds.includes('services') && holds(now.setting);
  // No list runs in an untrusted workspace, so none has a state there.
  const lists = now.trusted && (waiting ? listsFromWorkspace(now) : listNames.some(name => holds(now.lists[name])));
  const setup = lists && kinds.includes('setup');
  const checks = lists && kinds.includes('checks');
  if (!services && !setup && !checks) return [];
  const repos = await workspaceRepos(now.places);
  const checked = now.places.length && !repos.includes('.') ? ['.', ...repos] : repos;
  const items: (Found | undefined)[] = [
    ...(services ? repos.filter(repo => serviceEntry(now.setting, repo)).map(repo => found(host, now, 'services', repo)) : []),
    ...(setup ? repos.map(repo => found(host, now, 'setup', repo)) : []),
    ...(checks ? checked.map(repo => found(host, now, 'checks', repo)) : [])
  ];
  return items.filter((item): item is Found => item !== undefined);
}

/** An entry that waits for an agreement. */
type Waiting = Found & { state: Exclude<AgreementState, { state: 'own' } | { state: 'agreed' }> };

function waits(item: Found | undefined): item is Waiting {
  return item?.state.state === 'needed' || item?.state.state === 'changed';
}

/** The kept agreements of one kind. */
function keptOf(raw: unknown, kind: CommandKind): Record<string, AgreedService | AgreedCommands> {
  return kind === 'services' ? storedSetting(raw) : storedLists(raw, kind);
}

/**
 * The repositories whose service the runs of this workspace have running now: `kept` with the stop command it was
 * started with, `bare` without one, as a version before the agreement to service commands started it.
 */
function running(runs: readonly Pick<RunRecord, 'services'>[]): { kept: string[]; bare: string[] } {
  const open = runs.flatMap(run => (run.services ?? []).filter(item => item.started && !item.stopped));
  const of = (items: typeof open) => [...new Set(items.map(item => item.repo))];
  return { kept: of(open.filter(item => item.stop !== undefined)), bare: of(open.filter(item => item.stop === undefined)) };
}

/** What the agreement needs of Squad (SquadChat), and where it puts itself for Squad and the MCP tools. */
export interface AgreementSquad {
  commandAgreement?: SquadCommandAgreement;
  snapshot(): { runs: readonly Pick<RunRecord, 'services'>[] };
  forgetSetup?(): void;
}

export interface CommandAgreement extends HostDisposable {
  /** What Squad and MCP clients use of it. */
  readonly agreement: SquadCommandAgreement;
  /** Asks for each repository and kind that waits, one question after the other. */
  review(): Promise<void>;
  /** Asks whether every agreement of this workspace is taken back. */
  withdraw(): Promise<void>;
  /** Says it when an entry waits that was not said before. For a host that hears nothing of a settings file changed by a pull. */
  look(): Promise<void>;
  /** Resolves when what was looked at so far is said. */
  settled(): Promise<void>;
}

/**
 * The agreement of a person at this computer to the commands that come from a workspace settings file and that xDev
 * AI runs by itself (docs/specs/2026-12-10-command-agreement-design.md): the services, the worktree set-up commands
 * and the checks. The store, the key of its hashes, the questions of **Review Workspace Commands** and **Withdraw
 * Agreement to Workspace Commands**, and the warning when an entry waits, for the workspace of `host`.
 */
export function createCommandAgreement(
  host: Host,
  squad: AgreementSquad,
  audit?: AgreementAudit, changed: () => void = () => {}
): CommandAgreement {
  const { ui } = host;
  const reading = () => read.reading(host);
  const state = host.store.workspaceState;
  read.forgetHashKey(host);

  /** The kept findings of a pending plan were worked out with the old state: they are dropped, and the views drawn again. */
  const after = () => {
    squad.forgetSetup?.();
    changed();
  };

  async function keep(kind: CommandKind, repo: string, terms: AgreedService | AgreedCommands, via: 'user' | 'mcp'): Promise<void> {
    const raw = state.get<unknown>(agreedKey);
    const base = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
    const setting = kindSetting[kind];
    await state.update(agreedKey, { ...base, [setting]: { ...keptOf(raw, kind), [repo]: terms } });
    // Names only: the hash of a value is not written to the log either.
    const details = 'start' in terms
      ? { setting, repo, folder: terms.root, start: terms.start, ready: terms.ready, stop: terms.stop, variables: Object.keys(terms.env) }
      : { setting, repo, folder: terms.root, commands: terms.commands };
    void Promise.resolve(audit?.record(via, 'commands_agree', true, details)).catch(() => undefined);
  }

  const agreement: SquadCommandAgreement = {
    async list(kinds) {
      const now = await reading();
      return (await everything(host, now, { kinds })).map(read.agreementItem);
    },
    async pending() {
      if (!host.workspace.trusted()) throw new Error('Trust this workspace first: no command of its settings runs until then.');
      const now = await reading();
      const pending: PendingAgreement[] = [];
      for (const item of await everything(host, now, { waiting: true })) {
        if (!waits(item)) continue;
        const { title, detail } = item.question();
        pending.push({
          commands: item.kind, repo: item.repo, key: item.key, state: item.state.state, ...(item.state.state === 'changed' ? { changed: item.state.changed } : {}),
          title, detail, terms: item.terms
        });
      }
      return pending;
    },
    async agree(kind, repo, shown, via) {
      // Read once more: what is kept is what the person read, or nothing.
      const item = found(host, await reading(), kind, repo);
      if (!item || JSON.stringify(item.terms) !== JSON.stringify(shown)) return false;
      if (item.state.state !== 'own') await keep(kind, repo, item.terms, via);
      after();
      void warn();
      return true;
    },
    async folders(setting, value) {
      const kind = settingKind(setting);
      if (kind === 'services') {
        const places = agreementRoots(host);
        return (await repositories(host, value)).flatMap((repo): WrittenFolder[] => {
          const entry = serviceEntry(value, repo);
          const folder = resolveRepository(places, repo);
          return entry && folder ? [{ repo, key: entry.key, folder }] : [];
        });
      }
      if (!kind) return [];
      const now = await reading();
      // Nothing of the lists runs in an untrusted workspace, so its yes agrees to nothing.
      if (!now.trusted) return [];
      return (await listRepositories(now, kind)).flatMap((repo): WrittenFolder[] => {
        const folder = resolveRepository(now.places, repo);
        return folder && writtenList(setting, value, repo, now.lists, now.otherLabels).length ? [{ repo, key: repo, folder }] : [];
      });
    },
    async agreeWritten(setting, value, folders, via) {
      const kind = settingKind(setting);
      if (!kind) return [];
      const now = await reading();
      const agreed: string[] = [];
      if (kind === 'services') {
        for (const repo of await repositories(host, value)) {
          const shown = serviceEntry(value, repo);
          const entry = now.of(repo);
          // An own entry needs nothing, and one agreed to as it is has nothing to add.
          if (!shown || readServiceProblem(value, repo) || !entry || entry.state.state === 'own' || entry.state.state === 'agreed') continue;
          // The folder is part of what is agreed to: only the one the confirmation showed for this repository.
          const folder = folders.find(item => item.repo === repo)?.folder;
          if (!folder || !samePath(folder, entry.terms.root)) continue;
          // The entry in effect must be the one the confirmation showed, whatever else the settings hold.
          const terms = serviceTerms(shown.entry, entry.terms.root, now.key);
          if (!terms || JSON.stringify(terms) !== JSON.stringify(entry.terms)) continue;
          await keep(kind, repo, terms, via);
          agreed.push(repo);
        }
      } else {
        for (const shown of folders) {
          const list = now.listOf(kind, shown.repo);
          if (!list || list.state.state === 'own' || list.state.state === 'agreed' || !samePath(shown.folder, list.terms.root)) continue;
          // The list in effect must be what the written value gives this repository, whatever setting it now comes from.
          if (JSON.stringify(writtenList(setting, value, shown.repo, now.lists, now.otherLabels)) !== JSON.stringify(list.terms.commands)) continue;
          await keep(kind, shown.repo, list.terms, via);
          agreed.push(shown.repo);
        }
      }
      if (agreed.length) {
        after();
        void warn();
      }
      return agreed;
    },
    async withdrawal() {
      const raw = state.get<unknown>(agreedKey);
      const agreed: AgreementOf[] = commandKinds.flatMap(kind => Object.keys(keptOf(raw, kind)).map(repo => ({ commands: kind, repo })));
      const services = agreed.filter(item => item.commands === 'services').map(item => item.repo);
      const up = running(squad.snapshot().runs);
      // A service without a kept stop is stopped with the agreed entry's stop: after withdrawing, with none.
      const stranded = up.bare.filter(repo => services.includes(repo));
      return {
        agreed,
        title: 'Withdraw the agreement to the commands of this workspace?',
        detail: `${agreed.length ? `Agreed to now on this computer: ${agreed.map(item => `the ${commandsNoun(item.commands)} of ${repositoryLabel(item.repo)}`).join(', ')}.` : 'Nothing is agreed to now.'} `
          + 'Afterwards no command that comes from the workspace settings runs until a person here reads it and agrees again. Commands of your own user settings run as before.'
          + (up.kept.length ? `\n\nRunning now: the service of ${up.kept.map(repositoryLabel).join(', ')}. Each keeps the stop command it was started with, which still runs when its run is finished or removed.` : '')
          + (stranded.length ? `\n\nRunning now, started by an earlier version of xDev AI that kept no stop command: the service of ${stranded.map(repositoryLabel).join(', ')}. After withdrawing, xDev AI cannot stop it until a person here agrees to its commands again; removing its run then asks to leave it running.` : '')
      };
    },
    async withdraw(via) {
      const raw = state.get<unknown>(agreedKey);
      const base = raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw as Record<string, unknown> } : {};
      const withdrawn: AgreementOf[] = [];
      for (const kind of commandKinds) {
        const repos = Object.keys(keptOf(raw, kind));
        delete base[kindSetting[kind]];
        if (!repos.length) continue;
        withdrawn.push(...repos.map(repo => ({ commands: kind, repo })));
        void Promise.resolve(audit?.record(via, 'commands_withdraw', true, { setting: kindSetting[kind], repos })).catch(() => undefined);
      }
      await state.update(agreedKey, Object.keys(base).length ? base : undefined);
      after();
      void warn();
      return withdrawn;
    },
    ask: question => (question === 'review' ? review() : withdraw())
  };
  squad.commandAgreement = agreement;

  /**
   * Says it when an entry waits for an agreement: once for each state of each entry, and again only after the entry
   * was agreed to, or left the setting, in between. An untrusted workspace says nothing: nothing of it runs.
   * An agreement whose entry left the setting, or whose list has no command now, is forgotten.
   */
  const warned = new Map<string, 'needed' | 'changed'>();
  /** The warnings that are shown, each with what it says of the entries it names: over once one of them says something else, or none waits. */
  const notices = new Set<{ says: Map<string, 'needed' | 'changed'>; over: AbortController }>();
  /** The warning that is being worked out; every warning waits for the one before it. */
  let warning: Promise<void> = Promise.resolve();
  function warn(): Promise<void> {
    warning = warning.then(async () => {
      if (!host.workspace.trusted()) {
        warned.clear();
        return;
      }
      const now = await reading();
      const raw = state.get<unknown>(agreedKey);
      const base = raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw as Record<string, unknown> } : {};
      let forgot = false;
      for (const kind of commandKinds) {
        const kept = keptOf(raw, kind);
        const gone = Object.keys(kept).filter(repo => kind === 'services' ? !serviceEntry(now.setting, repo) : !now.listOf(kind, repo));
        if (!gone.length) continue;
        for (const repo of gone) delete kept[repo];
        base[kindSetting[kind]] = kept;
        forgot = true;
      }
      if (forgot) await state.update(agreedKey, base);
      const waiting = new Map<string, Waiting>();
      for (const item of await everything(host, now, { waiting: true })) if (waits(item)) waiting.set(`${item.kind}\n${item.repo}`, item);
      const before = [...warned].sort().join();
      for (const key of [...warned.keys()]) if (!waiting.has(key)) warned.delete(key);
      for (const notice of [...notices]) {
        const still = [...notice.says].filter(([key]) => waiting.has(key));
        const untrue = still.some(([key, state]) => waiting.get(key)?.state.state !== state);
        if (still.length && !untrue) continue;
        notices.delete(notice);
        notice.over.abort();
        // What it said of the others is still so: the next warning says it with what changed.
        for (const [key] of still) warned.delete(key);
      }
      const fresh = [...waiting].filter(([key, item]) => warned.get(key) !== item.state.state);
      for (const [key, item] of fresh) warned.set(key, item.state.state);
      // The Project tab shows the state of each entry, and nothing else says that a pull changed one.
      if (forgot || before !== [...warned].sort().join()) after();
      if (!fresh.length) return;
      const items = fresh.map(([, item]) => item);
      const text = items.map(item => item.state.state === 'changed'
        ? `The ${commandsNoun(item.kind)} of ${repositoryLabel(item.repo)} changed since they were agreed to on this computer (${partsText(item.state.changed)}).`
        : `The ${commandsNoun(item.kind)} of ${repositoryLabel(item.repo)} come from the workspace settings and are not agreed to on this computer.`).join(' ');
      const end = items.every(item => item.kind !== 'checks') ? 'No step can start there until you read and agree to them.'
        : items.every(item => item.kind === 'checks') ? 'The checks of a run there fail until you read and agree to them.'
          : 'Nothing of them runs until you read and agree to them.';
      const notice = { says: new Map(fresh.map(([key, item]) => [key, item.state.state as 'needed' | 'changed'])), over: new AbortController() };
      notices.add(notice);
      void Promise.resolve(ui.notify('warning', `${text} ${end}`, { buttons: [reviewTitle], over: notice.over.signal }))
        .finally(() => notices.delete(notice))
        .then(picked => picked === reviewTitle ? guarded(review) : undefined)
        .then(undefined, () => undefined);
    }).catch(() => undefined);
    return warning;
  }

  /** One question per repository and kind that waits, one after the other. Closing one keeps nothing for it and goes on to the next. */
  async function review(): Promise<void> {
    if (!host.workspace.trusted()) throw new Error('Trust this workspace to review its commands. No command of its settings runs until then.');
    const pending = await agreement.pending();
    if (!pending.length) {
      void ui.notify('info', 'No command of this workspace waits for your agreement: each is agreed to on this computer or comes from your own settings.');
      return;
    }
    for (const item of pending) {
      const answer = await ui.notify('warning', item.title, { modal: true, detail: item.detail, buttons: ['Agree'] });
      if (answer !== 'Agree') continue;
      if (!await agreement.agree(item.commands, item.repo, item.terms, 'user')) {
        void ui.notify('warning', `The ${commandsNoun(item.commands)} of ${repositoryLabel(item.repo)} changed while the question was open, so nothing was agreed. Run “xDev AI: ${reviewTitle}” again.`);
      }
    }
  }

  async function withdraw(): Promise<void> {
    const asked = await agreement.withdrawal();
    if (!asked.agreed.length) {
      void ui.notify('info', 'No command is agreed to in this workspace on this computer.');
      return;
    }
    if (await ui.notify('warning', asked.title, { modal: true, detail: asked.detail, buttons: ['Withdraw'] }) !== 'Withdraw') return;
    await agreement.withdraw('user');
    void ui.notify('info', 'The agreement to the commands of this workspace is withdrawn.');
  }

  /** What the button of the warning asked for: nobody waits for it, so a refusal is said. */
  const guarded = (task: () => Promise<void>) => task().catch(error => { void ui.notify('error', error instanceof Error ? error.message : String(error)); });
  const watched = [servicesSetting, ...Object.values(listSettingKeys)];
  const listening = [
    host.settings.onDidChange(event => {
      if (!watched.some(key => event.affects(key))) return;
      after();
      void warn();
    }),
    // A folder added to the workspace can bring repositories whose commands the workspace file already names.
    host.workspace.onDidChange(() => {
      after();
      void warn();
    })
  ];
  // At the start too: an entry that came with a pull while the window was closed is said, not found at the first step.
  void warn();
  return { agreement, review, withdraw, look: warn, settled: () => warning, dispose: () => { for (const item of listening) item.dispose(); } };
}
