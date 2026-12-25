import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { basename, isAbsolute, join, relative } from 'node:path';
import type { Accounts } from './accounts';
import {
  findTerminalExecutable, terminalProfileEnv, terminalProfileId, terminalProviders, type TerminalProfile, type TerminalProfiles
} from './terminal-profiles';
import { chat, providers } from './core';
import { roles, SquadStore, type Role } from './squad';
import { guardDelivery, repoName, type DeliveryGuard } from './run-check';
import { cannotStopText } from './command-agreement';
import { workspaceCommands } from './command-agreement-read';
import { personHere } from './squad-auto';
import { disposableRun, runName, settledAt, SquadChat, webBy, type DeliveryPlan, type GateOrigin, type RunRecord, type RunTree, type SquadDelivery, type SquadStorage, type SkillSyncResult, type SquadMcpServers, type TerminalKnowledge } from './squad-chat';
import type { UsageStatus } from './usage-status';
import { allEnvFiles } from './squad-env';
import { mcpServerName, type McpControl } from './mcp-control';
import { SquadArtifacts } from './squad-artifacts';
import { transcriptMarkdown } from './squad-transcript';
import { readProjectMcp, type McpGrant } from './squad-mcp';
import { folderSize, formatBytes, freeBytes, removeFolders, sessionFolder, sessionFolders } from './squad-storage';
import { skillLimit } from './squad-customizations';
import { FileMemento, workspaceKey } from './squad-state';
import type { AuditLog } from './audit';
import type { GitBashHolder } from './git-bash-holder';
import { memberId, type TeamAction } from './team-board';
import { poolTermsMessage, poolTermsWarning } from './terms';
import { memoryFolderField, memoryFolderKey, resolveMemoryFolder, type MemoryFolderResolution } from './memory-folder';
import { debounced, noteLimit, refusedSummary, type MemoryNote } from './squad-memory';
import { detectCommands, gitHost, parseSetupValue, presetChanges, setupField, setupFields, setupPreset, showSetupValue, type DetectedCommands, type GitHost, type PresetChange } from './project-setup';
import { gitIn, TeamBranch } from './team-git';
import { TeamSync, type TeammateApprovals } from './team-sync';
import { findCard, kanbanBoard, kanbanMove, remainingSteps, type KanbanColumn } from './kanban';
import { approveAllKinds, approveBatch, batchText, pendingApprovals, type BatchKind } from './squad-approve-all';
import { buildIndex, CodegraphIndexes, CodegraphPauses, hasCodegraph, indexFolders, indexState, refreshIndex, workspaceRepositories } from './squad-codegraph';
import { knowledgeLine, knowledgeSummary } from './knowledge-read';
import { sessionIdPattern } from './squad-codex';
import { commandText, launch, readCommands, resumeArguments, terminalArguments, workerSummary } from './squad-worker';
import { findingName, type PreflightFinding } from './squad-preflight';
import { git, validBranch, Worktrees, type LeftoverWorktree, type MergeRequestMode } from './squad-worktree';
import { isSyncCopy, mergeSkills, readSyncFolder, syncProfileSkills, writeSyncFolder } from './skill-sync';
import { defaultSkills } from './default-skills';
import { DeployWatches } from './deploy-link';
import { watchFolder } from './folder-watch';
import { squadHost, type HostView } from './squad-host';
import { agreed, moveMemoryNotes, planAgreed, receiveViewMessage, type BoardView, type MessageView } from './squad-messages';
import { squadSettings, type SquadSettings } from './squad-settings';
import type { Host, HostSettings, PickItem, PickManyItem, SettingsChange, TerminalHandle } from './host';

/** Workspace-state keys: the ids of the folder notes this window saw (for the "gone" line), and the Memento notes left there by "Start empty". */
const seenKey = 'squadMemory.seen.v1';
const startEmptyKey = 'squadMemory.startEmpty.v1';

export type SquadTab = 'chat' | 'workflow' | 'customizations' | 'memory' | 'project' | 'mcp';

/** What the controller asks of the view that shows it: the VS Code webviews, or the daemon's frames. */
export interface SquadSurface {
  squadVisible(): boolean;
  /** Sends a message to the Squad view; nothing happens when it is closed. */
  postSquad(message: object): void;
  boardOpen(): boolean;
  boardVisible(): boolean;
  postBoard(message: object): void;
  openBoard(): void;
  reveal(tab: SquadTab): Promise<void>;
  /** What a person can do with the MCP server: a menu, or the MCP tab. */
  manageMcp(): Promise<void>;
  /** Extra state only this host has (VS Code: `nativeChatTools`, the Squad tools of agent mode). */
  extraState(): Record<string, unknown>;
}

/**
 * Where the yes to a merge, push, or deploy is recorded as given: an MCP client asked for it, the person at this view,
 * or a person on the operations web, whose name is `by`. A yes from the web names that person, not the one git names
 * on this computer, because a Lead may say yes for another person's machine.
 */
function gateOrigin(source: DeliveryGuard['source'], by?: string): GateOrigin {
  if (source === 'web') return { from: 'web', ...(by ? { by: webBy(by) } : {}) };
  return { from: source === 'mcp' ? 'mcp' : 'vscode' };
}

/** Calls a health address from the extension host: the HTTP status, or 0 when it does not answer within 15 seconds. */
async function callHealth(url: string): Promise<number> {
  try {
    return (await fetch(url, { signal: AbortSignal.timeout(15_000), redirect: 'manual' })).status;
  } catch {
    return 0;
  }
}

/** The list of Check Setup: the short name as label, the repository or task as description, the sentence as detail. */
export function setupFindingItems(findings: readonly PreflightFinding[]): PickItem[] {
  const icon = { stop: 'error', warn: 'warning', note: 'info' };
  return findings.map(finding => ({
    icon: icon[finding.level], label: findingName(finding.code),
    description: finding.task ? `Task ${finding.task}` : finding.repo === '.' ? 'workspace folder' : finding.repo,
    detail: finding.text
  }));
}

interface StorageReport {
  time: number;
  /** `reason`: why a run whose work is merged or pushed is not offered, such as a service that nothing may stop. */
  runs: { id: string; title: string; bytes: number; disposable: boolean; reason?: string; settled: number }[];
  /** Folders under the project's worktree root that no run uses, such as runs dropped by older versions. */
  leftovers: { path: string; bytes: number }[];
  /** Worker transcripts for worktrees that no run uses any more. */
  transcripts: { paths: string[]; bytes: number; keptBytes: number };
  stateBytes: number;
  partial: boolean;
}

/** Where a setting's value comes from: this project's settings, the user's, or the default. */
function settingScope(settings: HostSettings, key: string): 'project' | 'user' | 'default' {
  const value = settings.inspect(`xdevAi.squad.${key}`);
  if (value?.workspaceFolderValue !== undefined || value?.workspaceValue !== undefined) return 'project';
  return value?.userValue !== undefined ? 'user' : 'default';
}

/** What a sync with the skills folder left there for want of room. */
const notTaken = (count: number, what: string, limit: number) =>
  count ? `${count} ${what}${count === 1 ? '' : 's'} not taken: this project keeps at most ${limit}, and the folder keeps ${count === 1 ? 'it' : 'them'}` : '';

function describeServer(grant: McpGrant): string {
  const server = grant.server;
  if (server?.command) return `stdio · ${basename(server.command)}${server.args?.length ? ` ${server.args.join(' ')}`.slice(0, 60) : ''}`;
  if (server?.url) {
    try {
      return `${server.type ?? 'http'} · ${new URL(server.url).host}`;
    } catch {
      return server.type ?? 'http';
    }
  }
  return '';
}

export interface SquadControllerOptions {
  usage?: Pick<UsageStatus, 'usage'>;
  audit?: AuditLog;
  /** The Git Bash holder of this host, whose state the check of the setup reads. */
  gitBash?: Pick<GitBashHolder, 'state'>;
  /** Where the person at this host says yes, for the record of a gate; VS Code when absent. */
  here?: 'page';
  /** The MCP server of this project; undefined while there is none. */
  mcp?(): McpControl | undefined;
}

/**
 * Squad of one project: its state, what the pages ask for, and what runs by itself. It takes a Host (src/host.ts) and a surface, and never
 * loads `vscode`: src/squad-view.ts shows it in VS Code, and the daemon shows it in the frames of its page.
 */
export class SquadController implements MessageView, BoardView, HostView {
  /** @internal */
  readonly store: SquadStore;
  readonly teamChat: SquadChat;
  /** @internal */
  readonly running = new Map<Role, AbortController>();
  /** @internal */
  readonly errors = new Map<Role, string>();
  /** @internal */
  readonly settings: SquadSettings;
  readonly audit?: AuditLog;
  /** Where the person is: some lines name a command of VS Code or a button of the page. */
  private readonly here: 'window' | 'page';
  readonly gitBash?: Pick<GitBashHolder, 'state'>;
  /** @internal */
  team?: TeamSync;
  private teamConfig = '';
  private teamTimer?: ReturnType<typeof setInterval>;
  private teamConsentAsked = false;
  private refreshId = 0;
  private actions = Promise.resolve();
  /** The deploys this window follows in GitLab: the ones it recorded, and the ones Check health started again. */
  private readonly deployWatches = new DeployWatches();

  constructor(
    /** @internal */ readonly host: Host,
    private readonly accounts: Accounts,
    /** @internal */ readonly profiles: TerminalProfiles,
    private readonly surface: SquadSurface,
    private readonly options: SquadControllerOptions = {}
  ) {
    this.audit = options.audit;
    this.here = options.here === 'page' ? 'page' : 'window';
    this.gitBash = options.gitBash;
    this.settings = squadSettings(host);
    const dataFolder = host.paths.dataFolder();
    const projectFolder = host.paths.projectStorageFolder() ?? dataFolder;
    const local = host.store.workspaceState;
    const identity = host.workspace.identity();
    const key = identity ? workspaceKey(identity) : undefined;
    // A file on the extension host shared by every window that opens this workspace; per-window state from older
    // versions is read until replaced. Extension global state is not used because each window caches its own copy.
    const shared = key ? new FileMemento(join(dataFolder, 'squad-state', `${key}.json`), local) : undefined;
    const state = shared ?? local;
    this.stateWatch = shared?.watch(() => void this.refresh());
    this.forgetSeen = () => {
      // An empty list, not none: with none, the one that an older version kept for each window would be read again.
      if (state.get<{ ids?: string[] }>(seenKey)?.ids?.length) void state.update(seenKey, { folder: '', ids: [] });
    };
    this.store = new SquadStore(state);
    const worktreeRoot = this.worktreeRoot = key ? join(dataFolder, 'squad-worktrees', key)
      : join(projectFolder, 'squad-worktrees');
    this.stateFile = key ? join(dataFolder, 'squad-state', `${key}.json`) : undefined;
    this.worktrees = new Worktrees(worktreeRoot);
    const squad = squadHost(this, { host, settings: this.settings, profiles, worktrees: this.worktrees, worktreeRoot, usage: options.usage });
    if (options.here) squad.here = options.here;
    const artifacts = new SquadArtifacts(key ? join(dataFolder, 'squad-artifacts', key)
      : join(projectFolder, 'squad-artifacts'));
    // What this window saw and chose about the memory folder is kept in the workspace state, which is per window and machine: an
    // id seen and no longer there is a note that was lost here, and ids of "Start empty" are not asked about again.
    this.startEmpty = {
      get: () => local.get<string[]>(startEmptyKey) ?? [],
      set: ids => void local.update?.(startEmptyKey, ids)
    };
    this.teamChat = new SquadChat(state, accounts, this.store, () => void this.refresh(), squad, artifacts, {
      folder: () => this.memoryFolder(), accountNames: () => this.accountNames(),
      // The seen ids belong to the folder they were seen in: another folder has other notes, so none of them is gone there. VS Code and
      // the daemon share them: a file that one of them saw and that left is gone for the other too.
      seen: {
        get: () => {
          const kept = state.get<{ folder: string; ids: string[] }>(seenKey);
          const resolution = this.memoryFolder();
          return resolution.status === 'ok' && kept && !Array.isArray(kept) && (kept.folder === resolution.relative || kept.folder === resolution.folder) ? kept.ids : [];
        },
        set: ids => {
          const resolution = this.memoryFolder();
          if (resolution.status === 'ok') void state.update(seenKey, { folder: resolution.relative, ids });
        }
      }
    });
    // Runs whose work is merged or pushed are cleaned up after xdevAi.squad.cleanupAfterDays.
    const prune = () => {
      try {
        // A clean-up runs git in the project, which runs what its own configuration names.
        if (host.workspace.trusted()) void this.teamChat.pruneRuns(this.settings.cleanupDays()).catch(() => undefined);
      } catch {
        // Cleanup is best effort; the Project tab offers it again.
      }
    };
    this.teamChat.delivery = this.delivery;
    this.pruneTimer = setTimeout(() => {
      prune();
      this.pruneTimer = setInterval(prune, 6 * 3_600_000);
      this.pruneTimer.unref?.();
    }, 60_000);
    this.pruneTimer.unref?.();
  }

  /** What Squad does by itself once it is shown: the default skills, the team board, the memory folder, the terms of the pool. */
  start(): void {
    // Every project starts with the ways of writing tasks, kept up to date unless the user edited them; one the user
    // deleted stays deleted.
    void this.teamChat.customizations.addDefaults(defaultSkills).then(({ added, updated }) => added || updated ? this.delivery.skillsChanged?.() : undefined, () => undefined);
    this.askTeam();
    this.watchMemory();
    this.askPoolTerms();
  }

  /** What Squad asks by itself found no page to ask on (the daemon): it is asked again when one is shown. */
  private unasked = false;
  private byItself(task: Promise<void>): void {
    task.catch(error => {
      if ((error as Error)?.name === 'UiUnavailable') this.unasked = true;
      else void this.host.ui.notify('error', error instanceof Error ? error.message : 'Squad could not ask or save something.');
    });
  }
  private askTeam(): void { this.byItself(this.configureTeam()); }
  private askPoolTerms(): void { this.byItself(this.checkPoolTerms()); }

  /** A page shows Squad: what waited for one is asked now. */
  pageShown(): void {
    if (!this.unasked) return;
    this.unasked = false;
    this.askTeam();
    this.askPoolTerms();
  }

  /** Settings changed: each part that reads them follows. */
  settingsChanged(event: SettingsChange): void {
    if (event.affects('xdevAi.squad.team')) this.askTeam();
    if (['accountPool', 'poolAccounts', 'onUsageLimit'].some(key => event.affects(`xdevAi.squad.${key}`))) this.askPoolTerms();
    if (event.affects(memoryFolderKey)) this.watchMemory();
    if (event.affects('xdevAi.squad')) void this.refresh();
  }

  /** The person trusted the workspace, or took the trust back. */
  trustChanged(): void {
    this.askTeam();
    this.watchMemory();
    this.askPoolTerms();
  }

  /** Ends the turns, the steps, the checks and the answers that run in the project. */
  stopWork(): void {
    this.teamChat.cancel();
    for (const controller of this.running.values()) controller.abort();
  }

  /** The terminal accounts changed. */
  profilesChanged(): void {
    void this.refresh();
    this.askPoolTerms();
  }

  /**
   * A message of the Squad view. Actions run one after the other, and each answers the page that sent it with how it ended. `alive` is
   * false once that page is gone: what it still had waiting is dropped. `refused` says why an action may not start now.
   */
  receive(message: any, page: { alive(): boolean; reply(answer: object): void; refused?(): string | undefined } = { alive: () => true, reply: answer => this.surface.postSquad(answer) }): void {
    if (message?.type === 'ready') {
      void this.refresh();
      return;
    }
    this.actions = this.actions.then(async () => {
      if (!page.alive()) return;
      const type = message?.type === 'squadChat' ? 'chatSettled' :
        message?.type === 'workspace' || message?.type === 'project' || message?.type === 'mcp' ? 'workspaceSettled' : 'settled';
      const reply = (answer: object) => { if (page.alive()) page.reply({ type, ...answer }); };
      try {
        const refused = page.refused?.();
        if (refused !== undefined) throw new Error(refused);
        const data = await receiveViewMessage(this, message);
        await this.refresh();
        reply({ action: message?.action, data });
      } catch (error) {
        reply({ error: error instanceof Error ? error.message : 'Unable to update the squad.' });
      }
    });
  }

  /** xDev AI: Check Setup. The same list as on a plan, for every repository of the workspace. */
  async checkSetup(): Promise<void> {
    const { ui } = this.host;
    try {
      const { repositories, findings } = await ui.progress({ title: 'Checking the setup for Squad…', cancellable: true }, signal => this.teamChat.checkSetup(signal));
      if (!repositories.length) {
        void ui.notify('warning', 'Squad workers need a git repository in this workspace. Open one, then check again.');
      } else if (!findings.length) {
        void ui.notify('info', 'The setup of this workspace is ready for Squad.');
      } else {
        // One line each: the plain name of the finding, then where; the whole sentence, which says what to set, is the detail line.
        await ui.pick(setupFindingItems(findings), {
          title: `Setup check: ${findings.length} finding${findings.length === 1 ? '' : 's'}`, placeHolder: 'Fix these in settings; nothing here runs a worker.', matchOnDetail: true
        });
      }
    } catch (error) {
      void ui.notify('error', error instanceof Error ? error.message : 'Could not check the setup.');
    }
  }

  /** Puts back the default skills, also the ones the person deleted. */
  async addDefaultSkills(): Promise<void> {
    try {
      const { added, updated } = await this.teamChat.customizations.addDefaults(defaultSkills, true);
      if (added || updated) await this.delivery.skillsChanged?.();
      const changed = [added && `added ${added}`, updated && `updated ${updated}`].filter(Boolean).join(' and ');
      void this.host.ui.notify('info', changed
        ? `Default skills: ${changed}. See them in xDev Squad → Skills & Tools.` : 'This workspace already has the default skills.');
    } catch (error) {
      void this.host.ui.notify('error', error instanceof Error ? error.message : 'Could not add the default skills.');
    }
  }

  /**
   * Where the project memory folder is now (spec 2026-12-15, part 1): the setting of the first workspace folder, resolved. Off when
   * that folder is not on disk, as every other Squad project setting uses the first folder.
   */
  private memoryFolder(): MemoryFolderResolution {
    const first = this.host.workspace.folders()[0];
    if (!first) return { status: 'off' };
    if (!first.local) return { status: 'off', reason: 'the first workspace folder is not on disk' };
    return resolveMemoryFolder(this.settings.memoryFolder(first.uri), first.path);
  }

  /** What names an account on this machine, for the memory filter: the terminal accounts and API profiles, and the OS user. */
  private async accountNames(): Promise<string[]> {
    const names: string[] = [];
    try {
      for (const profile of await this.profiles.list()) names.push(profile.name, terminalProfileId(profile), basename(profile.configDir));
    } catch {
      // An account list that cannot be read adds no name; the other names still count.
    }
    try {
      for (const account of (await this.accounts.read()).accounts) names.push(account.name);
    } catch {
      // As above.
    }
    try {
      names.push(userInfo().username);
    } catch {
      // No user name on this system.
    }
    return names;
  }

  private memoryWatch?: { dispose(): void };
  private readonly memoryWarned = new Set<string>();

  /**
   * Watches `<memory folder>/squad` for what `git pull` or a hand edit changes, and reads it again. Called again when
   * xdevAi.memory.folder changes and when the workspace is trusted. A set folder that cannot be used gets one warning for each reason.
   */
  watchMemory(): void {
    this.memoryWatch?.dispose();
    this.memoryWatch = undefined;
    try {
      const first = this.host.workspace.folders()[0];
      const resolution = this.memoryFolder();
      const problem = resolution.status === 'refused' ? resolution.reason
        : resolution.status === 'off' && first && !first.local && this.settings.memoryFolder(first.uri) !== '' ? resolution.reason
          : this.teamChat.memory.folderProblem();
      if (problem && !this.memoryWarned.has(problem)) {
        this.memoryWarned.add(problem);
        void this.host.ui.notify('warning', `${memoryFolderKey} is not used: ${problem}. Squad memory stays in the editor's storage.`);
      }
      // With the folder off or unusable nothing is seen: turning it on again starts a new list, so files removed meanwhile are not "gone".
      if (resolution.status !== 'ok' || problem) {
        this.forgetSeen();
        return;
      }
      const reload = () => void this.teamChat.memory.reload().then(() => this.refresh(), () => undefined);
      // A pull of ten files is ten events and one reload.
      const burst = debounced(reload, 200);
      const watcher = watchFolder(join(resolution.folder, 'squad'), name => { if (name === undefined || name.endsWith('.md')) burst.call(); });
      this.memoryWatch = { dispose: () => { burst.dispose(); watcher.dispose(); } };
      this.memoryStarted = this.startMemory();
    } catch {
      // Watching is a convenience: every turn, step and memory tool reads the folder again anyway.
    }
  }

  /** What the offer remembers: the ids the person chose to leave in the Memento ("Start empty"). */
  private readonly startEmpty: { get(): string[]; set(ids: string[]): void };
  private moveOffered = false;
  /** Settles when the folder was read for the first time after `watchMemory` and the offer to move notes was answered. @internal */
  memoryStarted: Promise<void> = Promise.resolve();

  private async startMemory(): Promise<void> {
    try {
      await this.teamChat.memory.reload();
      await this.offerMove();
    } catch {
      // The offer is made again at the next start; the Memory view and the command still move the notes.
    }
    await this.refresh().catch(() => undefined);
  }

  /** The notes of the Memento that have no file, and that the person did not choose to leave there. */
  private unmoved(): number {
    const left = new Set(this.startEmpty.get());
    return this.teamChat.memory.localOnly().filter(note => !left.has(note.id)).length;
  }

  /**
   * The offer of part 2 of the spec of 2026-12-15: when the folder is usable and the Memento holds notes that have no file, one
   * modal question, once per start of the window. Move runs the notes through the filter; Start empty leaves them in the Memento and
   * the offer stops for those ids; Not now (or closing the question) remembers nothing, and the reminder stays until they are moved.
   */
  private async offerMove(): Promise<void> {
    const resolution = this.memoryFolder();
    if (this.moveOffered || resolution.status !== 'ok') return;
    const left = new Set(this.startEmpty.get());
    const ids = this.teamChat.memory.localOnly().map(note => note.id).filter(id => !left.has(id));
    if (!ids.length) return;
    this.moveOffered = true;
    const move = 'Move';
    const empty = 'Start empty';
    const answer = await this.host.ui.notify('info', `Move ${ids.length} note${ids.length === 1 ? '' : 's'} into ${resolution.relative}?`, {
        modal: true,
        detail: `Squad memory is now kept as files in ${resolution.relative}/squad, which are meant to be committed. Move copies your notes there after the check for email addresses, absolute paths and account names; a note that fails stays here, with the reason. Start empty leaves them in the editor's storage and stops asking. Start empty is remembered for this workspace on this machine. Not now keeps nothing and asks again at the next start. Until they are moved, these notes are not given to workers.`,
      buttons: [move, empty, 'Not now']
    });
    if (answer === move) {
      // Only the notes the question counted: the ones left by Start empty before are not moved by this yes.
      await moveMemoryNotes(this.teamChat, this.host.ui, ids).catch(error => void this.host.ui.notify('error', error instanceof Error ? error.message : 'Could not move the Squad memory.'));
    } else if (answer === empty) {
      this.startEmpty.set([...new Set([...this.startEmpty.get(), ...ids])]);
    }
  }

  private readonly worktreeRoot: string;
  private readonly stateFile?: string;
  private pruneTimer?: ReturnType<typeof setTimeout>;
  private storage?: StorageReport;
  private storageBusy = false;

  private repositoryCache?: { folder: string; time: number; list: Promise<string[]> };
  private remotePoll?: ReturnType<typeof setTimeout>;
  private readonly stateWatch?: { dispose(): void };
  private readonly forgetSeen: () => void;
  /** @internal */
  readonly codegraphPauses = new CodegraphPauses();
  /** @internal */
  readonly codegraphIndexes = new CodegraphIndexes();
  /** @internal */
  readonly codegraphStop = new AbortController();
  private readonly worktrees: Worktrees;

  /**
   * Lists Squad worktrees in the workspace's repositories that no run in this window tracks, lets the user
   * pick which to remove, and deletes a branch only when it is merged.
   */
  /** The project's Squad configuration and storage, for the Project tab. */
  private setupCache?: { folder: string; time: number; value: Promise<{ host: GitHost; remote?: string; defaultBranch?: string; detected?: DetectedCommands }> };

  /** What the Project setup form needs: the remote's host and default branch, and the commands the repository declares. */
  private async projectSetup() {
    const folder = this.settings.workspaceFolder();
    if (folder && (this.setupCache?.folder !== folder || Date.now() - this.setupCache.time > 60_000)) {
      this.setupCache = {
        folder, time: Date.now(),
        value: (async () => {
          const remote = (await git(['remote', 'get-url', 'origin'], folder).catch(() => '')).trim();
          const head = (await git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], folder).catch(() => '')).trim();
          return {
            host: gitHost(remote), ...(remote ? { remote: remote.replace(/\/\/[^/@]+@/, '//') } : {}),
            ...(head.startsWith('origin/') ? { defaultBranch: head.slice('origin/'.length) } : {}),
            ...(this.host.workspace.trusted() ? { detected: detectCommands(folder) } : {})
          };
        })()
      };
    }
    const found = folder ? await this.setupCache!.value : { host: 'other' as GitHost };
    const { settings } = this.host;
    return {
      ...found,
      writable: Boolean(folder),
      fields: setupFields.map(field => {
        if (field.key === memoryFolderKey) {
          // A value in the user's settings is never shown as the field's value: it is ignored, and the field says so. A saved
          // project value that breaks a rule (D2) shows "refused: <reason>".
          return { ...field, ...memoryFolderField(this.settings.memoryFolderSetting(), folder) };
        }
        const inspected = settings.inspect(field.key);
        const scope = inspected?.workspaceFolderValue !== undefined || inspected?.workspaceValue !== undefined ? 'project'
          : inspected?.userValue !== undefined ? 'user' : 'default';
        const value = settings.get(field.key);
        // A list is edited as lines of text: a { cwd, command } entry shows as "cd cwd && command", which means the same.
        const shown = field.type === 'list' && Array.isArray(value)
          ? value.map(item => typeof item === 'string' ? item : commandText(item) ?? JSON.stringify(item))
          // Pairs are edited as lines too: "Role: value".
          : field.type === 'pairs' ? Object.entries(value && typeof value === 'object' ? value : {}).map(([name, item]) => `${name}: ${String(item)}`) : value;
        return { ...field, value: shown, scope };
      })
    };
  }

  /**
   * Saves one field of the Project setup form to the workspace settings.
   * @internal
   */
  async saveSetupValue(key: unknown, raw: unknown): Promise<void> {
    const field = setupField(key);
    if (!field) throw new Error('This setting cannot be changed here.');
    if (!this.settings.workspaceFolder()) throw new Error('Open a folder to save project settings.');
    const value = parseSetupValue(field, raw);
    if (!await agreed(this.host.ui, `Save “${field.label}” in this project's settings?`, 'Save setting', `${field.key}: ${showSetupValue(value).slice(0, 500)}`)) throw new Error('Not saved.');
    // Saved where the field reads it from: in a multi-root workspace that can be the first folder's own settings.
    if (field.key === memoryFolderKey) return this.settings.saveMemoryFolder(value);
    await this.host.settings.update(field.key, value, 'workspace');
  }

  /** The recommended settings for this project against the current ones. Nothing is saved. */
  private async setupPresetChanges(): Promise<{ intro: string; changes: PresetChange[] }> {
    if (!this.settings.workspaceFolder()) throw new Error('Open a folder to save project settings.');
    this.setupCache = undefined;
    const setup = await this.projectSetup();
    const { settings } = this.host;
    return {
      intro: `${setup.host === 'gitlab' ? 'For a GitLab project' : 'For this project'}${setup.detected ? `, with commands from ${setup.detected.source}` : ', no build or test commands were found'}`,
      changes: presetChanges(setupPreset(setup.host, setup.detected, setup.defaultBranch, key => settings.get(key)), key => settings.get(key))
    };
  }

  /** Saves preset changes to the workspace settings. Only fields of the Project setup form are written. */
  private async saveSetupPreset(changes: readonly { key: string; to: unknown }[]): Promise<number> {
    if (!this.settings.workspaceFolder()) throw new Error('Open a folder to save project settings.');
    if (changes.some(change => !setupField(change.key))) throw new Error('This setting cannot be changed here.');
    // The memory folder gets the form's checks (D2) before anything is saved; the changes can come from the operations web.
    const checked = changes.map(change => (change.key === memoryFolderKey ? { ...change, to: parseSetupValue(setupField(change.key)!, change.to ?? '') } : change));
    for (const change of checked) {
      if (change.key === memoryFolderKey) await this.settings.saveMemoryFolder(change.to);
      else await this.host.settings.update(change.key, change.to, 'workspace');
    }
    return changes.length;
  }

  /**
   * Shows what the recommended settings change, and saves them after a confirmation.
   * @internal
   */
  async applySetupPreset(): Promise<string> {
    const { intro, changes } = await this.setupPresetChanges();
    if (!changes.length) return 'This project already uses the recommended settings.';
    const apply = 'Save settings';
    const detail = `${intro}:\n\n`
      + changes.map(change => `${change.label}: ${showSetupValue(change.from)} → ${showSetupValue(change.to)}`).join('\n')
      + '\n\nSaved to .vscode/settings.json.';
    if (await this.host.ui.notify('info', `Save ${changes.length} recommended setting${changes.length === 1 ? '' : 's'}?`, { modal: true, detail, buttons: [apply] }) !== apply) return '';
    await this.saveSetupPreset(changes);
    return `Saved ${changes.length} setting${changes.length === 1 ? '' : 's'}.`;
  }

  private async projectInfo() {
    const folder = this.settings.workspaceFolder();
    const grants = this.settings.mcpGrants();
    const projectServers = folder && this.host.workspace.trusted() ? Object.keys(readProjectMcp(folder)).filter(name => name !== mcpServerName) : [];
    const keys = ['baseBranch', 'mergeRequests', 'mergeRequestTarget', 'workerBudgetUsd', 'workerTimeoutMinutes', 'workerAllowedCommands',
      'repositoryAllowedCommands', 'worktreeLinks', 'worktreeSetupCommands', 'commitTrailers', 'commitConvention', 'codegraph', 'codegraphIndex', 'codegraphRefreshMinutes', 'mcpServers', 'cleanupAfterDays', 'minFreeDiskGb', 'workerEnvFiles', 'deployTargets', 'repositoryBaseBranches'];
    const free = await freeBytes(this.worktreeRoot).catch(() => undefined);
    const deploy = this.settings.readDeployTargets();
    const repositories = await this.repositories().catch(() => [] as string[]);
    return {
      name: this.host.workspace.name() ?? (folder ? basename(folder) : ''),
      folder: folder ?? '',
      trusted: this.host.workspace.trusted(),
      repositories,
      commands: await workspaceCommands(this.host, repositories),
      // The operations web and the knowledge repository; the first is absent where nothing sends.
      team: { observe: await this.teamChat.observe?.line?.(), knowledge: knowledgeSummary(this.host, this.here) },
      folders: this.settings.folderCommands(),
      settings: {
        baseBranch: this.settings.squadSetting<string>('baseBranch', '').trim(),
        repositoryBases: this.settings.repositoryBases(),
        mergeRequests: this.settings.squadSetting<string>('mergeRequests', 'auto'),
        mergeRequestTarget: this.settings.squadSetting<string>('mergeRequestTarget', '').trim(),
        budgetUsd: this.settings.workerSettings('Implement').budgetUsd,
        timeoutMinutes: Math.round(this.settings.workerSettings('Implement').timeoutMs / 60_000),
        allowedCommands: this.settings.commandsFor(undefined),
        repositoryCommands: this.settings.repositoryCommands(),
        // Entries left out of the lists above, with the setting each is in and why.
        droppedCommands: [...this.settings.droppedCommands(), ...this.settings.droppedSetupCommands()],
        setupCommands: Object.fromEntries(Object.entries(this.settings.setupEntries()).map(([repo, entries]) => [repo, readCommands(entries).commands.filter(command => command !== '*')])),
        commit: this.settings.commitOptions(),
        worktreeLinks: this.settings.squadSetting<unknown[]>('worktreeLinks', ['node_modules']).filter(item => typeof item === 'string'),
        codegraph: this.settings.squadSetting('codegraph', true),
        codegraphIndex: this.settings.codegraphIndexMode(),
        codegraphRefreshMinutes: this.settings.codegraphRefreshMinutes(),
        cleanupAfterDays: this.settings.cleanupDays(),
        minFreeDiskGb: this.settings.minFreeBytes() / 1024 ** 3
      },
      scopes: Object.fromEntries(keys.map(key => [key, settingScope(this.host.settings, key)])),
      codegraphIndexes: await this.codegraphIndexInfo(),
      mcp: grants.map(grant => ({
        name: grant.name, source: grant.source, tools: grant.tools, roles: grant.roles, problem: grant.problem, server: describeServer(grant)
      })),
      // Variable names only; values never leave the extension host.
      envFiles: folder && this.host.workspace.trusted() ? allEnvFiles(this.settings.squadSetting<unknown>('workerEnvFiles', {}), folder, this.settings.repositoryPath)
        .map(({ repo, file, names, skipped, problem }) => ({ repo, file, names, skipped, problem })) : [],
      deploy: deploy.targets,
      // Why the address to open of a target is ignored; the value itself may hold a password and is not repeated.
      deployOpenIgnored: deploy.openIgnored,
      mcpFile: Boolean(folder && existsSync(join(folder, '.mcp.json'))),
      mcpAvailable: projectServers.filter(name => !grants.some(grant => grant.name === name)),
      disk: { free, minimum: this.settings.minFreeBytes() },
      runs: { count: this.teamChat.snapshot().runs.length, limit: 10 },
      memory: { notes: this.teamChat.memory.read().length, limit: 200, unmoved: this.unmoved() },
      storage: this.storage,
      storageBusy: this.storageBusy,
      setup: await this.projectSetup()
    };
  }

  /** For the Project tab: each folder that has or may get a CodeGraph index, and what its last build cost (this window's record). */
  private async codegraphIndexInfo() {
    const roots = this.settings.workspaceRoots();
    if (!roots.length) return [];
    const repos = await this.repositories().catch(() => [] as string[]);
    const folders = await indexFolders(roots, repos.length ? repos : ['.']).catch(() => [] as string[]);
    return Promise.all(folders.map(async folder => {
      const record = this.codegraphIndexes.last(folder);
      return {
        name: basename(folder), present: await hasCodegraph(folder), running: this.codegraphIndexes.running(folder),
        ...(record?.buildMs !== undefined ? { buildMs: record.buildMs } : {}), ...(record?.bytes !== undefined ? { bytes: record.bytes } : {})
      };
    }));
  }

  /**
   * xDev AI: Build CodeGraph Index. Builds the index of each folder of the workspace's repositories that has none; when all
   * have one, refreshes them or builds them again. The person is asked first, and Cancel stops it; the last index stays.
   */
  async buildCodegraphIndex(): Promise<void> {
    if (!this.host.workspace.trusted()) {
      void this.host.ui.notify('warning', 'Trust this workspace to build a CodeGraph index.');
      return;
    }
    const roots = this.settings.workspaceRoots();
    if (!roots.length) {
      void this.host.ui.notify('warning', 'Open a folder to build a CodeGraph index.');
      return;
    }
    const repos = await this.repositories().catch(() => [] as string[]);
    const states = await Promise.all((await indexFolders(roots, repos.length ? repos : ['.'])).map(async folder => ({ folder, state: await indexState(folder) })));
    if (!states.length || states.every(item => item.state === 'no-cli')) {
      void this.host.ui.notify('error', 'The codegraph program did not run, so no index was built. Install CodeGraph and put it on the PATH, then try again.');
      return;
    }
    const usable = states.filter(item => item.state !== 'no-cli');
    const missing = usable.some(item => item.state === 'missing');
    const names = usable.map(item => `${basename(item.folder)} (${item.state === 'missing' ? 'no index' : 'has an index'})`).join('\n');
    const cost = 'It runs in this window and uses processor time and disk; CodeGraph 1.6.2 took 33 seconds and 34 MB for 249 files. Cancel in the progress notice stops it and keeps the last index.';
    // Some folders have an index and others do not: the button builds the missing ones and refreshes the rest.
    const mixed = missing && usable.some(item => item.state === 'present');
    const choices = mixed ? ['Build and refresh'] : missing ? ['Build'] : ['Refresh', 'Rebuild'];
    const choice = await this.host.ui.notify('info', missing ? 'Build the CodeGraph index?' : 'Every folder has a CodeGraph index. Refresh it, or build it again?', { modal: true, detail: `${mixed ? 'Folders with no index are built; the others are refreshed.\n\n' : ''}${names}\n\n${cost}`, buttons: [...choices] });
    if (!choice) return;
    const lines = await this.host.ui.progress({ title: 'CodeGraph index…', cancellable: true },
      async (signal, report) => {
        const done: string[] = [];
        for (const { folder, state } of usable) {
          if (signal.aborted) break;
          report(basename(folder));
          const options = { signal, pauses: this.codegraphPauses };
          const result = state === 'missing' ? await buildIndex(folder, this.codegraphIndexes, options)
            : choice === 'Rebuild' ? await buildIndex(folder, this.codegraphIndexes, { ...options, kind: 'rebuild' })
              : await refreshIndex(folder, this.codegraphIndexes, { ...options, force: true });
          done.push(`${basename(folder)}: ${result.problem ?? (result.status === 'busy' ? 'already running' : `${result.status}${result.durationMs !== undefined ? ` in ${Math.round(result.durationMs / 1000)} s` : ''}${result.bytes !== undefined ? `, ${formatBytes(result.bytes)}` : ''}`)}`);
        }
        return done;
      });
    void this.refresh();
    void this.host.ui.notify('info', `CodeGraph index: ${lines.join('; ') || 'nothing was done'}`);
  }

  /** Measures what Squad keeps on disk for this project. */
  async checkStorage(): Promise<void> {
    if (this.storageBusy) return;
    this.storageBusy = true;
    void this.refresh();
    try {
      const deadline = Date.now() + 60_000;
      const runs = this.teamChat.snapshot().runs;
      const used = new Set(runs.flatMap(run => (run.trees ?? []).map(tree => tree.path)));
      const sizes: StorageReport['runs'] = [];
      let partial = false;
      for (const run of runs) {
        let bytes = 0;
        for (const tree of run.trees ?? []) {
          const size = await folderSize(tree.path, deadline);
          bytes += size.bytes;
          partial ||= size.partial;
        }
        let disposable = Boolean(run.trees?.length) && disposableRun(run);
        let reason: string | undefined;
        if (disposable) {
          // Clean up refuses a run whose service nothing may stop (command-agreement.ts), so it is not offered.
          const left = await this.teamChat.servicesThatCannotStop(run.id).catch(() => []);
          if (left.length) {
            disposable = false;
            reason = cannotStopText(left.map(repoName));
          }
        }
        sizes.push({ id: run.id, title: runName(run), bytes, disposable, ...(reason ? { reason } : {}), settled: settledAt(run) });
      }
      const leftovers: StorageReport['leftovers'] = [];
      for (const runFolder of this.subfolders(this.worktreeRoot)) {
        const inner = this.subfolders(runFolder);
        for (const path of inner.length ? inner : [runFolder]) {
          if (used.has(path)) continue;
          const size = await folderSize(path, deadline);
          partial ||= size.partial;
          leftovers.push({ path, bytes: size.bytes });
        }
      }
      const keep = new Set([...used].map(path => basename(sessionFolder('', path))));
      const transcripts: StorageReport['transcripts'] = { paths: [], bytes: 0, keptBytes: 0 };
      for (const account of await this.profiles.list('claude')) {
        for (const path of await sessionFolders(account.configDir, this.worktreeRoot)) {
          const size = await folderSize(path, deadline);
          partial ||= size.partial;
          if (keep.has(basename(path))) transcripts.keptBytes += size.bytes;
          else {
            transcripts.paths.push(path);
            transcripts.bytes += size.bytes;
          }
        }
      }
      let stateBytes = 0;
      try {
        stateBytes = this.stateFile ? statSync(this.stateFile).size : 0;
      } catch {
        // No state file yet.
      }
      this.storage = { time: Date.now(), runs: sizes, leftovers, transcripts, stateBytes, partial };
    } finally {
      this.storageBusy = false;
      void this.refresh();
    }
  }

  private subfolders(path: string): string[] {
    try {
      return readdirSync(path, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => join(path, entry.name));
    } catch {
      return [];
    }
  }

  /** Lets the user pick what to delete: runs whose work is merged or pushed, unused worktree folders, and old transcripts. */
  async cleanStorage(): Promise<void> {
    const busy = () => this.requireIdleForCleanup();
    busy();
    await this.checkStorage();
    busy();
    const report = this.storage;
    if (!report) return;
    const day = 86_400_000;
    const days = this.settings.cleanupDays();
    type Item = PickManyItem & { run?: string; leftover?: string; transcripts?: boolean };
    const items: Item[] = [
      ...report.runs.filter(run => run.disposable).map(run => ({
        icon: 'git-merge', label: `${run.title}`,
        description: formatBytes(run.bytes),
        detail: `Run worktrees · merged or pushed ${Math.max(0, Math.round((Date.now() - run.settled) / day))} days ago; the branches stay on the remote`,
        picked: days > 0 && Date.now() - run.settled > days * day,
        run: run.id
      })),
      ...report.leftovers.map(item => ({
        icon: 'folder', label: `${relative(this.worktreeRoot, item.path)}`,
        description: formatBytes(item.bytes),
        detail: 'Worktree folder that no run uses; uncommitted files in it are deleted, unmerged branches are kept',
        picked: true,
        leftover: item.path
      })),
      ...(report.transcripts.paths.length ? [{
        icon: 'history', label: 'Worker transcripts of removed runs',
        description: formatBytes(report.transcripts.bytes),
        detail: `${report.transcripts.paths.length} folder${report.transcripts.paths.length === 1 ? '' : 's'} in Claude Code accounts`,
        picked: true,
        transcripts: true
      }] : [])
    ];
    if (!items.length) {
      void this.host.ui.notify('info', 'Nothing to clean up. Runs that are not merged or pushed are removed from their run card.');
      return;
    }
    const picked = await this.host.ui.pickMany(items, { title: 'Clean up Squad storage', placeHolder: 'Pick what to delete' });
    if (!picked?.length) return;
    busy();
    const { freed, kept, skipped } = await this.applyStorageClean(report, picked);
    const text = `Freed about ${formatBytes(freed)}.${kept.length ? ` Kept unmerged branch${kept.length === 1 ? '' : 'es'}: ${kept.join(', ')}.` : ''}`;
    if (skipped.length) void this.host.ui.notify('warning', `${text} Not cleaned up: ${skipped.map(item => `“${item.title}”. ${item.reason}`).join(' ')}`);
    else void this.host.ui.notify('info', text);
    void this.checkStorage();
  }

  /** While a run is being prepared its new worktrees are not recorded yet and would look unused. */
  private requireIdleForCleanup(): void {
    const chat = this.teamChat.snapshot();
    if (chat.busy || chat.remote) throw new Error('Wait until Squad finishes preparing the run or running the step, then clean up.');
  }

  /**
   * Deletes the picked parts of a storage report. Returns the bytes freed, the unmerged branches that were kept, and
   * the runs that were refused, such as one whose service nothing may stop by now: those are skipped, and the rest is
   * cleaned.
   */
  private async applyStorageClean(report: StorageReport, picked: readonly { run?: string; leftover?: string; transcripts?: boolean }[]): Promise<{
    freed: number; kept: string[]; skipped: { run: string; title: string; reason: string }[];
  }> {
    let freed = 0;
    const kept: string[] = [];
    const skipped: { run: string; title: string; reason: string }[] = [];
    try {
      for (const item of picked) {
        if (item.run) {
          const measured = report.runs.find(run => run.id === item.run);
          try {
            await this.teamChat.cleanRun(item.run);
          } catch (error) {
            skipped.push({ run: item.run, title: measured?.title ?? item.run, reason: error instanceof Error ? error.message : String(error) });
            continue;
          }
          freed += measured?.bytes ?? 0;
        } else if (item.leftover) {
          const branch = await this.removeLeftover(item.leftover);
          if (branch) kept.push(branch);
          freed += report.leftovers.find(entry => entry.path === item.leftover)?.bytes ?? 0;
        } else if (item.transcripts) {
          await removeFolders(report.transcripts.paths);
          freed += report.transcripts.bytes;
        }
      }
      await removeFolders(this.subfolders(this.worktreeRoot).filter(path => !this.subfolders(path).length && !readdirSync(path).length));
    } finally {
      this.storage = undefined;
    }
    return { freed, kept, skipped };
  }

  /** A measurement made now, for MCP clients. Waits for one that is already running. */
  private async measureStorage(): Promise<StorageReport> {
    while (this.storageBusy) await new Promise(resolve => setTimeout(resolve, 200));
    await this.checkStorage();
    if (!this.storage) throw new Error('The storage could not be measured. Try again.');
    return this.storage;
  }

  /** The Project tab's storage numbers for MCP clients. Transcripts sit in account folders, so only their count and size leave. */
  private async storageView(): Promise<SquadStorage> {
    const report = await this.measureStorage();
    return {
      time: report.time, partial: report.partial,
      freeBytes: await freeBytes(this.worktreeRoot).catch(() => undefined), minimumFreeBytes: this.settings.minFreeBytes(), cleanupAfterDays: this.settings.cleanupDays(),
      stateBytes: report.stateBytes, runs: report.runs,
      folders: report.leftovers.map(item => ({ name: relative(this.worktreeRoot, item.path), bytes: item.bytes })),
      transcripts: { folders: report.transcripts.paths.length, bytes: report.transcripts.bytes, keptBytes: report.transcripts.keptBytes }
    };
  }

  /** Cleaning for MCP clients, which asked the user first: the same deleting as the Clean up button, without its picker. */
  private async cleanStoragePicked(pick: { runs: string[]; folders: string[]; transcripts: boolean }) {
    this.requireIdleForCleanup();
    const report = await this.measureStorage();
    this.requireIdleForCleanup();
    // Only what this measurement still offers: things may have changed while the request waited for the user.
    const runs = report.runs.filter(run => run.disposable && pick.runs.includes(run.id));
    // A picked run that is no longer offered for a reason, such as a service that nothing may stop by now, is said.
    const refused = report.runs.filter(run => !run.disposable && run.reason && pick.runs.includes(run.id)).map(run => ({ runId: run.id, reason: run.reason! }));
    const leftovers = report.leftovers.filter(item => pick.folders.includes(relative(this.worktreeRoot, item.path)));
    const transcripts = pick.transcripts && report.transcripts.paths.length > 0;
    const { freed, kept, skipped } = await this.applyStorageClean(report, [
      ...runs.map(run => ({ run: run.id })), ...leftovers.map(item => ({ leftover: item.path })), ...(transcripts ? [{ transcripts: true }] : [])
    ]);
    void this.checkStorage();
    return {
      freedBytes: freed, runs: runs.filter(run => !skipped.some(item => item.run === run.id)).map(run => run.id),
      folders: leftovers.map(item => relative(this.worktreeRoot, item.path)), transcriptFolders: transcripts ? report.transcripts.paths.length : 0, keptBranches: kept,
      ...(skipped.length || refused.length ? { skipped: [...refused, ...skipped.map(item => ({ runId: item.run, reason: item.reason }))] } : {})
    };
  }

  /** Removes a worktree folder no run uses. Returns its branch when the branch is kept because it is not merged. */
  private async removeLeftover(path: string): Promise<string | undefined> {
    let gitFile = '';
    try {
      gitFile = readFileSync(join(path, '.git'), 'utf8');
    } catch {
      // Not a worktree (or already detached from its repository): just delete the folder.
    }
    const repo = /^gitdir: (.+?)[\\/]\.git[\\/]worktrees[\\/]/m.exec(gitFile)?.[1];
    if (repo && existsSync(repo)) {
      const branch = (await git(['rev-parse', '--abbrev-ref', 'HEAD'], path).catch(() => '')).trim();
      if (validBranch(branch) && branch.startsWith('xdev/squad/')) {
        const merged = await git(['merge-base', '--is-ancestor', branch, 'HEAD'], repo).then(() => true, () => false);
        const { branchKept } = await this.worktrees.clean({ repo, path, branch, merged, changed: 0 });
        await removeFolders([path]);
        return branchKept ? branch : undefined;
      }
      await git(['worktree', 'remove', '--force', path], repo).catch(() => undefined);
      await git(['worktree', 'prune'], repo).catch(() => undefined);
    }
    await removeFolders([path]);
    return undefined;
  }

  /** Grants workers one more server from .mcp.json, asking which tools and roles. Saved in this project's settings. */
  async addMcp(): Promise<void> {
    const folder = this.settings.workspaceFolder();
    if (!folder) throw new Error('Open a workspace folder first.');
    if (!this.host.workspace.trusted()) throw new Error('Trust this workspace before giving workers MCP servers.');
    const available = Object.keys(readProjectMcp(folder)).filter(name => name !== mcpServerName && !this.settings.mcpGrants().some(grant => grant.name === name));
    const custom: PickItem = { icon: 'edit', label: 'Define a server in settings…' };
    const chosen = await this.host.ui.pick([...available.map((label): PickItem => ({ label })), custom], {
      title: 'Give Squad workers an MCP server', placeHolder: available.length ? 'Servers in this project\'s .mcp.json' : 'No unused servers in .mcp.json'
    });
    if (!chosen) return;
    if (chosen === custom) {
      await this.editMcpSettings();
      return;
    }
    const name = chosen.label;
    const tools = await this.host.ui.input({
      title: `Tools workers may call on ${name}`,
      prompt: 'Comma-separated tool names as the server lists them, for example query, list_tables. Use * only for read-only servers.',
      validate: value => value.split(',').map(item => item.trim()).filter(Boolean).every(item => item === '*' || /^[A-Za-z0-9_.-]{1,80}$/.test(item))
        && value.trim() ? undefined : 'Enter tool names separated by commas, or *.'
    });
    if (!tools) return;
    const picked = await this.host.ui.pickMany(roles.map(role => ({ label: role as string, picked: role !== 'Review' })), {
      title: `Roles that may use ${name}`, placeHolder: 'AI reviews (gates) never get MCP servers'
    });
    if (!picked?.length) return;
    const current = this.host.settings.inspect<Record<string, unknown>>('xdevAi.squad.mcpServers')?.workspaceValue ?? {};
    await this.host.settings.update('xdevAi.squad.mcpServers', {
      ...current, [name]: { tools: [...new Set(tools.split(',').map(item => item.trim()).filter(Boolean))], roles: picked.map(item => item.label) }
    }, 'workspace');
  }

  /** The Squad grants set in this project's settings; throws when `name` is not one of them. */
  private projectMcpGrants(name: unknown): Record<string, unknown> {
    const current = { ...(this.host.settings.inspect<Record<string, unknown>>('xdevAi.squad.mcpServers')?.workspaceValue ?? {}) };
    if (typeof name !== 'string' || !Object.hasOwn(current, name)) {
      throw new Error('This server is not set in the project settings. Remove it where it is defined (user settings).');
    }
    return current;
  }

  /** Removes one Squad grant from this project's settings, without asking. */
  private async removeMcpGrant(name: string): Promise<void> {
    const current = this.projectMcpGrants(name);
    delete current[name];
    await this.host.settings.update('xdevAi.squad.mcpServers', Object.keys(current).length ? current : undefined, 'workspace');
  }

  async removeMcp(name: unknown): Promise<void> {
    this.projectMcpGrants(name);
    const remove = 'Remove';
    if (await this.host.ui.notify('warning', `Stop giving Squad workers the MCP server “${name}”?`, {
      modal: true, detail: 'The server stays in .mcp.json; only the Squad grant is removed from this project\'s settings.',
      buttons: [remove]
    }) !== remove) return;
    await this.removeMcpGrant(name as string);
  }

  /** The MCP tab for MCP clients: grants and unused servers. Arguments, addresses, env, and headers may hold secrets, so only their shape is given. */
  private mcpServerList(): SquadMcpServers {
    const folder = this.settings.workspaceFolder();
    const grants = this.settings.mcpGrants();
    const project = this.host.settings.inspect<Record<string, unknown>>('xdevAi.squad.mcpServers')?.workspaceValue ?? {};
    const host = (url: string) => {
      try {
        return new URL(url).host;
      } catch {
        return undefined;
      }
    };
    return {
      servers: grants.map(({ name, source, tools, roles: granted, problem, server }) => ({
        name, source, tools, roles: granted, ...(problem ? { problem } : {}), removable: Object.hasOwn(project, name),
        ...(server ? {
          server: {
            type: server.type,
            ...(server.command ? { command: basename(server.command), arguments: server.args?.length ?? 0 } : {}),
            ...(server.url ? { host: host(server.url) } : {}),
            ...(server.env ? { env: Object.keys(server.env) } : {}),
            ...(server.headers ? { headers: Object.keys(server.headers) } : {})
          }
        } : {})
      })),
      available: folder && this.host.workspace.trusted()
        ? Object.keys(readProjectMcp(folder)).filter(name => name !== mcpServerName && !grants.some(grant => grant.name === name)) : [],
      mcpFile: Boolean(folder && existsSync(join(folder, '.mcp.json')))
    };
  }

  /** @internal */
  mcp(): McpControl | undefined {
    return this.options.mcp?.();
  }

  /** @internal */
  async manageMcp(): Promise<void> {
    await this.surface.manageMcp();
  }

  private async editMcpSettings(): Promise<void> {
    await this.host.commands.openSettings({ file: 'workspace' });
    void this.host.ui.notify('info', 'Add an entry under "xdevAi.squad.mcpServers": {"name": {"command": "…", "args": [], "tools": ["…"], "roles": ["Implement"]}}.');
  }

  /** Squad worktrees of the workspace's repositories that no run in this window uses. */
  private async leftoverWorktrees(): Promise<{ folder: string; leftovers: LeftoverWorktree[] }> {
    const folder = this.settings.workspaceFolder();
    if (!folder) throw new Error('Open a workspace folder first.');
    const known = new Set(this.teamChat.snapshot().runs.flatMap(run => (run.trees ?? []).map(tree => tree.path)));
    const repos = [...new Set(await Promise.all((await this.repositories()).map(repo => git(['rev-parse', '--show-toplevel'], this.settings.repositoryPath(repo) ?? folder).then(top => top.trim(), () => ''))))].filter(Boolean);
    return { folder, leftovers: (await Promise.all(repos.map(repo => this.worktrees.leftovers(repo, known)))).flat() };
  }

  /** Removes leftover worktrees. Returns the branches that were kept because they are not merged. */
  private async removeWorktrees(items: readonly LeftoverWorktree[]): Promise<string[]> {
    const kept: string[] = [];
    for (const item of items) if ((await this.worktrees.clean(item)).branchKept) kept.push(item.branch);
    return kept;
  }

  async cleanWorktrees(): Promise<void> {
    const { folder, leftovers } = await this.leftoverWorktrees();
    if (!leftovers.length) {
      void this.host.ui.notify('info', 'No leftover Squad worktrees in this workspace.');
      return;
    }
    const day = 86_400_000;
    const picked = await this.host.ui.pickMany(leftovers.map(item => ({
      label: item.branch,
      description: relative(folder, item.repo) || '.',
      detail: `${item.merged ? 'Merged' : 'Not merged: the branch is kept'} · last commit ${item.changed ? `${Math.max(0, Math.round((Date.now() - item.changed) / day))} days ago` : 'unknown'} · ${item.path}`,
      picked: item.merged || Date.now() - item.changed > day,
      item
    })), {
      title: 'Remove leftover Squad worktrees',
      placeHolder: 'Uncommitted files in a removed worktree are deleted. Another window may still use a recent one.'
    });
    if (!picked?.length) return;
    const kept = await this.removeWorktrees(picked.map(({ item }) => item));
    void this.host.ui.notify('info', `Removed ${picked.length} worktree${picked.length === 1 ? '' : 's'}.${kept.length ? ` Kept unmerged branch${kept.length === 1 ? '' : 'es'}: ${kept.join(', ')}.` : ''}`);
  }

  /**
   * Git repositories in every folder of the workspace, cached for a minute because a large workspace is slow to scan.
   * Those of the first folder keep the names of a one-folder workspace; the others start with their folder's label.
   */
  repositories(): Promise<string[]> {
    const roots = this.settings.workspaceRoots();
    if (!roots.length) return Promise.resolve([]);
    const folder = roots.map(root => `${root.label}\n${root.path}`).join('\n');
    const cached = this.repositoryCache;
    if (cached?.folder === folder && Date.now() - cached.time < 60_000) return cached.list;
    const tops = new Set(roots.map(root => root.path));
    // A workspace folder counts when it sits anywhere inside a repository; nested folders only when they are a repository root.
    const list = workspaceRepositories(roots, path => git(['rev-parse', '--show-toplevel'], path)
      .then(top => tops.has(path) || relative(top.trim(), path) === '', () => false));
    this.repositoryCache = { folder, time: Date.now(), list };
    return list;
  }

  /** Copies enabled skills into every Claude Code account so headless workers load them on demand. */
  async syncProfiles(): Promise<number> {
    if (!this.settings.squadSetting('syncSkillsToProfiles', true)) return 0;
    return syncProfileSkills(await this.profiles.list('claude'), this.teamChat.customizations.enabledSkills());
  }

  private syncFolderPath(): string | undefined {
    const configured = this.settings.squadSetting<string>('syncFolder', '').trim();
    if (!configured) return undefined;
    if (isAbsolute(configured)) return configured;
    const folder = this.settings.workspaceFolder();
    return folder ? join(folder, configured) : undefined;
  }

  /**
   * Two-way sync of skills and Squad memory with a folder, normally a clone of the team's docs repository.
   * Git pull and a local commit happen automatically; pushing always asks first.
   */
  async syncFolder(): Promise<void> {
    let folder = this.syncFolderPath();
    if (!folder) {
      folder = await this.host.ui.pickFile({
        folders: true,
        openLabel: 'Use for skill sync', title: 'Choose a folder (for example a clone of your docs repository) to sync skills and memory'
      });
      if (!folder) return;
      await this.host.settings.update('xdevAi.squad.syncFolder', folder, this.host.workspace.folders().length || this.host.workspace.workspaceFile() ? 'workspace' : 'user');
    }
    const { summary, committed, record } = await this.syncWithFolder(folder);
    if (committed) {
      const push = 'Push';
      const choice = await this.host.ui.notify('info', 'Skills and memory were committed in the sync folder. Push them to the remote?', {
        modal: true, detail: `${folder}\nTeammates receive the change on their next sync.`,
        buttons: [push]
      });
      if (choice === push) {
        await git(['push', '-q'], folder);
        await record(`${summary} · pushed`);
      }
    }
  }

  /**
   * The sync itself, without a dialog: pulls, merges skills and memory both ways, commits locally, and shares
   * the skills with the Claude Code accounts. `record` saves a new summary, for example after a push.
   */
  private async syncWithFolder(folder: string): Promise<{ summary: string; committed: boolean; accounts: number; record(summary: string): Promise<void> }> {
    const repository = await git(['rev-parse', '--show-toplevel'], folder).then(() => true, () => false);
    const notes: string[] = [];
    if (repository) {
      const upstream = await git(['rev-parse', '--abbrev-ref', '@{u}'], folder).then(() => true, () => false);
      if (upstream) {
        await git(['pull', '--ff-only', '-q'], folder).catch((error: Error) => notes.push(`Pull skipped: ${error.message}`));
      }
    }
    const customizations = this.teamChat.customizations;
    const remote = await readSyncFolder(folder);
    // With a memory folder, a note the filter refuses is not written; the summary says how many and why.
    await this.teamChat.memory.reload();
    const refusedNotes: string[] = [];
    const notesLeft: MemoryNote[] = [];
    const memoryAdded = await this.teamChat.memory.merge(remote.memory, reason => refusedNotes.push(reason), note => notesLeft.push(note));
    const merge = await customizations.mergeSync(state => mergeSkills(state.skills, remote.skills, state.syncBase ?? {}, skillLimit));
    // What was not taken here stays in the folder, for the others: a skill, the other text of a conflict, or a note.
    const open = new Set(merge.uncopied.map(skill => skill.name.toLowerCase()));
    await writeSyncFolder(folder, [...merge.skills.filter(skill => !isSyncCopy(skill.name) && !open.has(skill.name.toLowerCase())), ...merge.uncopied, ...merge.left], [...this.teamChat.memory.read(), ...notesLeft]);
    let committed = false;
    if (repository) {
      await git(['add', '--', 'skills', 'memory'], folder);
      const staged = (await git(['diff', '--cached', '--name-only'], folder)).trim();
      if (staged) {
        await git(['commit', '-q', '-m', 'xDev: sync skills and memory'], folder)
          .then(() => { committed = true; }, (error: Error) => notes.push(`Commit failed: ${error.message}`));
      }
    }
    const summary = [
      `${merge.skills.length} skills`, merge.pulled ? `${merge.pulled} updated from folder` : '',
      merge.conflicts ? `${merge.conflicts} conflict${merge.conflicts === 1 ? '' : 's'} kept as “(sync copy)”` : '',
      notTaken(merge.left.length + merge.uncopied.length, 'skill', skillLimit),
      memoryAdded ? `${memoryAdded} memory notes added` : '', notTaken(notesLeft.length - refusedNotes.length, 'memory note', noteLimit), refusedSummary(refusedNotes) ?? '', committed ? 'committed locally' : '', ...notes
    ].filter(Boolean).join(' · ');
    const line = (text: string) => ({ time: Date.now(), folder, summary: text });
    await customizations.recordSync(line(summary), merge.base);
    // After a push only the line changes: skills may have come in while the question was open.
    const record = (text: string) => customizations.recordSync(line(text));
    const accounts = await this.syncProfiles();
    return { summary, committed, accounts, record };
  }

  /** Skill sync for MCP clients: no folder picker and no push, which stay with the user at VS Code. */
  private async syncSkillsQuietly(): Promise<SkillSyncResult> {
    const folder = this.syncFolderPath();
    if (!folder) return { accounts: await this.syncProfiles() };
    const { summary, committed, accounts } = await this.syncWithFolder(folder);
    await this.refresh();
    return { folder: { path: folder, summary, committed }, accounts };
  }

  /** Opens the SDLC report of the current workflow as an unsaved Markdown document. */
  async openWorkflowReport(): Promise<void> {
    try {
      await this.host.ui.showText(this.teamChat.workflowReport(), { language: 'markdown', title: 'SDLC report', preview: false });
    } catch (error) {
      void this.host.ui.notify('warning', error instanceof Error ? error.message : 'Could not build the SDLC report.');
    }
  }

  /**
   * Saves the evidence file of the current workflow to a folder the person picks, as Markdown and as JSON, at any
   * stage. It is built after the folder is picked, from the records as they are then; before Release it says it is a draft.
   */
  async exportEvidence(): Promise<void> {
    if (!this.teamChat.snapshot().workflow) {
      void this.host.ui.notify('warning', 'Start a workflow in xDev Squad → Workflow.');
      return;
    }
    const folder = await this.host.ui.pickFile({ title: 'Export Evidence File', openLabel: 'Save Here', folders: true });
    if (!folder) return;
    try {
      const file = this.teamChat.evidenceFile();
      const { workflow } = JSON.parse(file.json) as { workflow: { id: string; releasedAt?: string } };
      const name = `evidence-${workflow.id.replace(/[^\w-]/g, '').slice(0, 8) || 'workflow'}-${workflow.releasedAt?.slice(0, 10) ?? 'draft'}`;
      const [markdown, json] = ['md', 'json'].map(extension => join(folder, `${name}.${extension}`));
      const names = `${basename(markdown)} and ${basename(json)}`;
      if ((existsSync(markdown) || existsSync(json)) && await this.host.ui.notify('warning', `Replace ${names}?`, {
        modal: true, detail: 'An evidence file of this workflow is already in that folder.',
        buttons: ['Replace']
      }) !== 'Replace') return;
      // The JSON is written as it was hashed, so the SHA-256 at the end of the Markdown matches the file.
      writeFileSync(markdown, file.markdown, 'utf8');
      writeFileSync(json, file.json, 'utf8');
      const open = 'Open';
      if (await this.host.ui.notify('info', `Evidence file saved: ${names}. SHA-256 of the JSON: ${file.sha256}`, { buttons: [open] }) === open) {
        await this.host.ui.openFile(markdown, { preview: false });
      }
    } catch (error) {
      void this.host.ui.notify('error', error instanceof Error ? error.message : 'Could not save the evidence file.');
    }
  }

  /** Shows a tab of the Squad view. @internal */
  open(tab: SquadTab): Promise<void> {
    return this.surface.reveal(tab);
  }

  openBoard(): void {
    this.surface.openBoard();
  }

  /** A board was closed: it follows no task any more. `page` is the one `watch` was given. */
  boardClosed(page: unknown = this): void {
    this.watches.delete(page);
    if (!this.watches.size) clearInterval(this.watchTimer);
  }

  dispose(): void {
    clearTimeout(this.remotePoll);
    clearTimeout(this.pruneTimer);
    clearInterval(this.pruneTimer);
    // Ends a background build or sync of the CodeGraph index.
    this.codegraphStop.abort();
    this.deployWatches.dispose();
    this.stateWatch?.dispose();
    this.memoryWatch?.dispose();
    this.watches.clear();
    clearInterval(this.watchTimer);
    this.stopTeam();
    this.stopWork();
  }

  /** The task each board follows, by its page: the daemon can have several. */
  private readonly watches = new Map<unknown, { id: string; post(message: object): void }>();
  /** @internal */
  watchTimer?: ReturnType<typeof setInterval>;
  private watchBusy = false;

  /** A board follows the task `id`, sent again every second while it does, or none. */
  watch(id: string | undefined, post: (message: object) => void, page: unknown = this): Promise<void> {
    clearInterval(this.watchTimer);
    if (id === undefined) this.watches.delete(page);
    else this.watches.set(page, { id, post });
    if (this.watches.size) this.watchTimer = setInterval(() => void this.postWatches(), 1_000);
    return this.postWatches();
  }

  private async postWatches(): Promise<void> {
    if (!this.watches.size || !this.surface.boardVisible() || this.watchBusy) return;
    this.watchBusy = true;
    try {
      for (const id of new Set([...this.watches.values()].map(watch => watch.id))) await this.postWatch(id);
    } finally {
      this.watchBusy = false;
    }
  }

  /** Sends what a watched task is doing to the boards that follow it. A task that is gone closes the view. */
  private async postWatch(id: string): Promise<void> {
    const send = (message: object) => { for (const watch of this.watches.values()) if (watch.id === id) watch.post(message); };
    try {
      const snapshot = this.teamChat.snapshot();
      const card = findCard(kanbanBoard({ runs: snapshot.runs, plan: snapshot.plan, busyRuns: snapshot.busyRuns, workflow: snapshot.workflow }), id);
      let activity: unknown;
      if (card?.kind === 'step' && card.runId) {
        const found = await this.teamChat.stepActivity(card.runId, card.index);
        activity = { ...found, items: found.items.map(item => ({ ...item, text: item.text.length > 2_000 ? `${item.text.slice(0, 1_999)}…` : item.text })) };
      } else if (card) {
        activity = {
          title: card.title, role: card.role, account: card.profile, status: 'planned', working: false, brief: card.brief, source: 'none', total: 0, items: [],
          note: 'This task starts after the plan is approved.'
        };
      }
      send({ type: 'watch', id, activity });
    } catch (error) {
      send({ type: 'watch', id, error: error instanceof Error ? error.message : 'Could not read this task.' });
    }
  }

  /** Approves the pending plan after the user confirms, as the Approve plan button in the @xdev chat asks. */
  async approvePlan(planId: unknown): Promise<void> {
    const plan = this.teamChat.pendingPlan();
    if (!plan || (planId !== undefined && planId !== plan.id)) {
      void this.host.ui.notify('warning', 'This plan is no longer waiting for approval.');
      return;
    }
    const approve = 'Approve plan';
    const tasks = plan.jobs.map(job => `${job.role} · ${job.profile}: ${job.brief.length > 160 ? `${job.brief.slice(0, 159)}…` : job.brief}`).join('\n');
    if (await this.host.ui.notify('warning', 'Approve this Squad plan?', {
      modal: true, detail: `Its tasks become runs; no step starts until you run it from the Squad Board or Chat.\n\n${tasks}`,
      buttons: [approve]
    }) !== approve) return;
    try {
      await (await this.teamChat.approve(plan.id, undefined, this.settings.approval().approver)).finished;
      const open = 'Open Squad Board';
      if (await this.host.ui.notify('info', 'Plan approved. Start its tasks on the Squad Board.', { buttons: [open] }) === open) this.openBoard();
    } catch (error) {
      void this.host.ui.notify('error', error instanceof Error ? error.message : 'Could not approve the plan.');
    }
  }

  /** @internal */
  postBoard(): void {
    if (!this.surface.boardOpen()) return;
    const snapshot = this.teamChat.snapshot();
    this.surface.postBoard({
      type: 'board',
      board: { ...kanbanBoard({ runs: snapshot.runs, plan: snapshot.plan, busyRuns: snapshot.busyRuns, workflow: snapshot.workflow }), approveAll: { count: this.approveAllCount() } },
      team: this.team?.view()
    });
  }

  /** The kinds xdevAi.squad.approveAllKinds allows now. */
  private kindsOn(): BatchKind[] {
    return approveAllKinds(this.host.settings.get<unknown>('xdevAi.squad.approveAllKinds'));
  }

  /** How many items the Approve all button would list: 0 when the setting is off, or when the list cannot be made. */
  private approveAllCount(): number {
    try {
      return pendingApprovals(this.teamChat.pendingSource(), this.kindsOn()).items.length;
    } catch {
      return 0;
    }
  }

  /**
   * The Approve all button of the board: lists what waits (the rules of the MCP tool), asks once in a VS Code dialog with
   * the whole list, and after the yes approves that snapshot, each item through the code its own button uses. The page sends
   * no refs and no seals; what is approved is what the dialog showed. Returns the summary for the board's status line.
   */
  async approveAll(): Promise<string> {
    if (!this.kindsOn().length) return 'Approve all is off: xdevAi.squad.approveAllKinds names no kind. Turn a kind on in that setting.';
    const list = pendingApprovals(this.teamChat.pendingSource(), this.kindsOn());
    if (!list.items.length) return 'Nothing waits for approval.';
    const store = this.teamChat.approveSnapshots;
    // The snapshot is put first so that the text carries its id: the dialog shows what the call will be held to.
    const snapshot = store.put(list);
    const label = `Approve all (${list.items.length})`;
    const detail = batchText(list);
    let declined = false;
    const result = await approveBatch({
      squad: this.teamChat, store, read: () => this.teamChat.pendingSource(),
      // Read at the apply, so a kind taken out of the setting meanwhile is not approved.
      kinds: () => this.kindsOn(),
      // The dialog is the yes. A no (Cancel or closing it) is refused by the core: one approve_all entry with ok false, nothing carried out.
      confirm: async () => {
        const answer = await this.host.ui.notify('warning', `${label}?`, { modal: true, detail, buttons: [label] });
        declined = answer !== label;
        return !declined;
      },
      audit: { record: (...entry) => this.audit?.record(...entry) }
    }, snapshot, list.snapshot.items.map(item => item.ref), { from: 'vscode', via: 'approve-all' }, undefined, {
      count: list.items.length, kinds: [...new Set(list.items.map(item => item.kind))]
    });
    if (declined) return 'Not approved. Nothing was done.';
    if (result.refused !== undefined) throw new Error(result.refused);
    // A confirmation that waits for the yes of something the batch approved is closed, so that answering it later does nothing twice.
    this.teamChat.batchApplied(result.results);
    return result.text;
  }

  private poolTermsAsking = false;

  /**
   * Asks once per combination of settings and accounts before Squad moves worker steps between two or more Claude
   * Code or Codex accounts, as Anthropic's and OpenAI's terms limit pooling and sharing. "Turn off" puts both settings back to their defaults.
   */
  async checkPoolTerms(): Promise<void> {
    if (this.poolTermsAsking) return;
    const warning = poolTermsWarning({
      accountPool: this.settings.squadSetting<string>('accountPool', 'role'),
      onUsageLimit: this.settings.squadSetting<string>('onUsageLimit', 'stop'),
      poolAccounts: this.settings.squadSetting<unknown[]>('poolAccounts', []).filter((item): item is string => typeof item === 'string')
    }, await Promise.resolve().then(() => this.profiles.list()).catch(() => []));
    const acknowledged = 'xdevAi.squad.poolTermsAcknowledged';
    if (!warning || this.host.store.globalState.get<string[]>(acknowledged, []).includes(warning.key)) return;
    this.poolTermsAsking = true;
    try {
      const { message, detail } = poolTermsMessage(warning);
      const allowed = 'They are allowed';
      const off = 'Turn off';
      const choice = await this.host.ui.notify('warning', message, { modal: true, detail, buttons: [allowed, off] });
      if (choice === allowed) {
        await this.host.store.globalState.update(acknowledged, [...this.host.store.globalState.get<string[]>(acknowledged, []), warning.key].slice(-20));
        void this.audit?.record('user', 'squad_pool_terms_acknowledged', true, { accounts: warning.accounts.length, modes: warning.modes.length });
        return;
      }
      if (choice !== off) return;
      const { settings } = this.host;
      for (const key of ['xdevAi.squad.accountPool', 'xdevAi.squad.onUsageLimit']) {
        // Settings of the window: a folder has none of its own, and VS Code refuses to write one there.
        const value = settings.inspect(key);
        if (value?.workspaceValue !== undefined) await settings.update(key, undefined, 'workspace');
        if (value?.userValue !== undefined) await settings.update(key, undefined, 'user');
      }
      void this.host.ui.notify('info', 'Squad keeps each worker step on its role\'s account and stops at a usage limit.');
    } finally {
      this.poolTermsAsking = false;
    }
  }

  /** Starts, restarts, or stops the shared team board from the xdevAi.squad.team settings. */
  async configureTeam(): Promise<void> {
    const read = <T>(key: string, fallback: T) => this.host.settings.get<T>(`xdevAi.squad.team.${key}`, fallback);
    const folder = this.settings.workspaceFolder();
    const enabled = read<boolean>('enabled', false) && Boolean(folder) && this.host.workspace.trusted();
    const remote = read<string>('remote', 'origin') || 'origin';
    const branch = read<string>('branch', 'xdev-squad') || 'xdev-squad';
    const seconds = Math.max(15, Number(read<number>('syncSeconds', 60)) || 60);
    const signature = enabled ? JSON.stringify([folder, remote, branch, seconds]) : '';
    if (signature === this.teamConfig) return;
    this.stopTeam();
    this.teamConfig = signature;
    if (!enabled || !folder) {
      this.teamConsentAsked = false;
      this.postBoard();
      return;
    }
    const runGit = gitIn(folder);
    let store: TeamBranch;
    let url: string;
    try {
      store = new TeamBranch(runGit, join(this.host.paths.dataFolder(), 'team', `${workspaceKey(folder)}.index`), remote, branch);
      url = (await runGit(['remote', 'get-url', remote])).trim().replace(/\/\/[^/@]+@/, '//');
    } catch (error) {
      this.teamConfig = '';
      void this.host.ui.notify('warning', `The Squad team board needs a git remote "${remote}" in this folder: ${error instanceof Error ? error.message : error}`);
      return;
    }
    const consentKey = 'xdevAi.squad.team.consent';
    if (this.host.store.workspaceState.get<string>(consentKey) !== `${url}#${branch}`) {
      if (this.teamConsentAsked) {
        this.teamConfig = '';
        return;
      }
      this.teamConsentAsked = true;
      const share = 'Share the board';
      const choice = await this.host.ui.notify('warning', `Share your Squad board on branch "${branch}" of ${url}?`, {
        modal: true,
        detail: 'Everyone who can read this repository sees your run titles, the first line of each task, questions from workers, '
          + 'and the draft of the workflow stage waiting for approval. Prompts, transcripts, diffs, and accounts stay on this machine. '
          + 'Everyone who can push can ask you to approve or answer; you are asked first unless xdevAi.squad.team.teammateApprovals is "apply".',
        buttons: [share]
      }).then(answer => answer, error => {
        // Nobody could be asked: the question was not put, so the next try asks it.
        this.teamConfig = '';
        this.teamConsentAsked = false;
        throw error;
      });
      if (choice !== share) {
        this.teamConfig = '';
        return;
      }
      await this.host.store.workspaceState.update(consentKey, `${url}#${branch}`);
      if (JSON.stringify([folder, remote, branch, seconds]) !== this.teamConfig) return;
    }
    mkdirSync(join(this.host.paths.dataFolder(), 'team'), { recursive: true, mode: 0o700 });
    const team = this.team = new TeamSync(store, {
      member: async () => {
        const email = (await runGit(['config', 'user.email']).catch(() => '')).trim();
        if (!email) throw new Error('Set git user.email in this repository to share the Squad board.');
        return { id: memberId(email), name: (await runGit(['config', 'user.name']).catch(() => '')).trim() || 'Teammate' };
      },
      source: () => {
        const snapshot = this.teamChat.snapshot();
        return { runs: snapshot.runs, plan: snapshot.plan, busyRuns: snapshot.busyRuns, workflow: snapshot.workflow };
      },
      approvals: action => {
        const mode = this.host.settings.get<string>('xdevAi.squad.team.teammateApprovals');
        const set: TeammateApprovals = (['ask', 'apply', 'ignore'] as const).find(value => value === mode) ?? 'ask';
        return set === 'apply' && action?.kind === 'approveStage' && personHere(this.teamChat) ? 'ask' : set;
      },
      ask: async (_action, summary) => {
        const apply = 'Apply';
        const decline = 'Decline';
        const choice = await this.host.ui.notify('info', `Squad team: ${summary}`, { buttons: [apply, decline] });
        return choice === apply ? 'apply' : choice === decline ? 'decline' : undefined;
      },
      apply: action => this.applyTeamAction(action),
      changed: () => this.postBoard(),
      record: (action, ok, details, error) => void this.audit?.record('team', action, ok, details, error)
    });
    this.teamChat.teamRequests = {
      waiting: () => team.waiting(), answer: (id, choice) => team.answer(id, choice), summary: () => team.summary(), sync: () => team.sync(),
      board: () => team.view(), request: target => team.request(target)
    };
    const tick = () => void team.sync().catch(() => undefined);
    tick();
    this.teamTimer = setInterval(tick, seconds * 1000);
    this.teamTimer.unref?.();
  }

  private stopTeam(): void {
    this.teamChat.teamRequests = undefined;
    clearInterval(this.teamTimer);
    this.team?.dispose();
    this.team = undefined;
  }

  /** Runs a teammate's request that the owner accepted. Checked against the current state by TeamSync first. */
  private async applyTeamAction(action: TeamAction): Promise<void> {
    if (action.kind === 'approvePlan') {
      // The yes is the teammate's, given on the team board; the gate of the plan names them, as a stage approval does.
      await (await this.teamChat.approve(action.planId, undefined, this.settings.approval().approver, undefined, { from: 'vscode', by: `team: ${action.by.name}` })).finished;
      return;
    }
    if (action.kind === 'approveStage') {
      const draft = this.teamChat.snapshot().workflow?.draft;
      if (!draft) throw new Error('The stage has no draft.');
      await this.teamChat.approveStage(action.workflowId, action.step, draft, undefined, { by: `team: ${action.by.name}` });
      return;
    }
    const started = await this.teamChat.runStep(action.runId, undefined, undefined, action.answer);
    void started.finished.catch(error => void this.host.ui.notify('error', error instanceof Error ? error.message : 'The step failed.'));
  }

  /**
   * A teammate's card moved to Running, or its button pressed: asks for the answer or a confirmation, then sends the request.
   * @internal
   */
  async requestFromTeamCard(id: unknown): Promise<string> {
    const card = this.team?.view().columns.flatMap(column => column.cards).find(item => item.id === id);
    if (!this.team || !card) throw new Error('This task has changed. The board is up to date now.');
    if (card.request === 'answer') {
      const answer = await this.host.ui.input({
        title: `${card.owner}'s ${card.role} asks`, prompt: card.question, keepOpen: true,
        validate: value => value.length > 2_000 ? 'At most 2,000 characters.' : undefined
      });
      if (!answer?.trim()) return 'No answer sent.';
      return this.team.request({ card: card.id, answer });
    }
    if (card.request === 'approvePlan') {
      const tasks = this.team.docOf(card.member)?.plan?.tasks.map(task => `${task.role}: ${task.brief}`).join('\n') ?? '';
      const approve = 'Approve plan';
      if (await this.host.ui.notify('warning', `Approve ${card.owner}'s plan?`, {
        modal: true, detail: `${tasks}\n\nThe tasks start on ${card.owner}'s machine once they accept your approval.`,
        buttons: [approve]
      }) !== approve) return '';
      return this.team.request({ card: card.id });
    }
    throw new Error(`Only ${card.owner} can move this task.`);
  }

  /**
   * Shows a teammate's stage draft beside the board and sends the approval after a confirmation.
   * @internal
   */
  async approveTeamStage(member: unknown): Promise<string> {
    const doc = typeof member === 'string' ? this.team?.docOf(member) : undefined;
    const workflow = doc?.workflow;
    if (!this.team || !doc || !workflow?.stage || !workflow.draft) throw new Error('This workflow has no draft waiting for approval.');
    await this.host.ui.showText(`# ${doc.member.name}: ${workflow.stage}\n\n${workflow.draft}\n`, {
      language: 'markdown', title: `${doc.member.name}: ${workflow.stage}`, preview: true, beside: true
    });
    const approve = `Approve ${workflow.stage}`;
    if (await this.host.ui.notify('warning', `Approve ${workflow.stage} of ${doc.member.name}'s workflow?`, {
      modal: true, detail: `You approve the draft you were just shown. If ${doc.member.name} changes it before accepting, the approval is not used.`,
      buttons: [approve]
    }) !== approve) return '';
    return this.team.request({ member: doc.member.id });
  }

  /**
   * Runs the Squad action a move on the board stands for, after checking it against the current state.
   * @internal
   */
  async moveCard(id: unknown, to: unknown): Promise<string> {
    const snapshot = this.teamChat.snapshot();
    const board = kanbanBoard({ runs: snapshot.runs, plan: snapshot.plan, busyRuns: snapshot.busyRuns, workflow: snapshot.workflow });
    const card = findCard(board, id);
    if (!card) throw new Error('This task has changed. The board is up to date now.');
    const move = kanbanMove(card, to as KanbanColumn, remainingSteps(board, card.runId));
    if ('error' in move) throw new Error(move.error);
    const watch = (started: { finished: Promise<unknown> }) => void started.finished.catch(error =>
      void this.host.ui.notify('error', error instanceof Error ? error.message : 'The step failed.'));
    switch (move.action) {
      case 'approvePlan':
        if (!await planAgreed(this, move.planId, this.settings.approval().approver)) return 'Not approved.';
        watch(await this.teamChat.approve(move.planId, undefined, this.settings.approval().approver));
        return 'Plan approved: its tasks are runs now. Move a task to Running to start it.';
      case 'runStep':
        watch(await this.teamChat.runStep(move.runId));
        return `${card.role} is working.`;
      case 'answer': {
        const answer = await this.host.ui.input({ title: `${card.role} asks`, prompt: move.question, keepOpen: true });
        if (!answer?.trim()) return 'No answer: the step stays blocked.';
        watch(await this.teamChat.runStep(move.runId, undefined, undefined, answer));
        return `${card.role} continues with your answer.`;
      }
      case 'skip':
      case 'finish':
      case 'stop': {
        const label = { skip: 'Skip step', finish: 'Finish run', stop: 'Stop step' }[move.action];
        if (await this.host.ui.notify('warning', move.confirm, { modal: true, buttons: [label] }) !== label) return '';
        if (move.action === 'skip') await this.teamChat.skipStep(move.runId);
        else if (move.action === 'finish') await this.teamChat.finish(move.runId);
        else this.teamChat.cancel(move.runId);
        return { skip: 'Step skipped.', finish: 'Run finished and committed.', stop: 'Step stopped.' }[move.action];
      }
    }
  }

  async refresh(): Promise<void> {
    this.team?.publishSoon();
    this.postBoard();
    if (!this.surface.squadVisible()) return;
    const id = ++this.refreshId;
    try {
      const accounts = await this.profilesForBoard();
      if (id !== this.refreshId) return;
      this.teamChat.watchSetup();
      const teamChat = this.teamChat.snapshot();
      // Another window's run does not notify this one; poll while it lasts.
      clearTimeout(this.remotePoll);
      if (teamChat.remote) this.remotePoll = setTimeout(() => void this.refresh(), 3_000);
      this.surface.postSquad({
        type: 'state',
        ...this.store.read(),
        teamChat,
        customizations: this.teamChat.customizations.read(),
        mcp: this.mcp()?.state(),
        artifacts: await this.teamChat.artifacts?.list() ?? [],
        memory: this.teamChat.memory.read(),
        // Notes only in the editor's storage while the folder is the store, those lost from the folder, and how many the reminder counts.
        memoryState: { local: this.teamChat.memory.localState(), gone: this.teamChat.memory.goneCount(), unmoved: this.unmoved() },
        sync: {
          folder: this.syncFolderPath() ?? '',
          profiles: this.settings.squadSetting('syncSkillsToProfiles', true),
          approver: this.settings.approval().approver,
          workers: {
            ...workerSummary(this.settings.workerSettings('Implement')), models: this.settings.squadSetting('workerModels', {}), repositoryCommands: this.settings.repositoryCommands(),
            baseBranch: this.settings.squadSetting<string>('baseBranch', '').trim()
          },
          deploy: this.settings.deployTargets()
        },
        ...this.surface.extraState(),
        project: await this.projectInfo(),
        // A knowledge repository that is behind its remote, or not used any more: the line of the Chat tab. Absent when all is well.
        knowledge: knowledgeLine(this.host, this.here),
        accounts,
        running: [...this.running.keys()],
        errors: Object.fromEntries(this.errors)
      });
    } catch {
      if (id === this.refreshId) this.surface.postSquad({ type: 'loadError', error: 'Unable to load squad profiles.' });
    }
  }

  /** @internal */
  async profilesForBoard() {
    const [api, terminals] = await Promise.all([this.accounts.read(), this.profiles.list()]);
    return [
      ...api.accounts.map(account => ({
        id: `api:${account.id}`, kind: 'api', name: account.name, detail: providers[account.provider].name
      })),
      ...terminals.map(profile => ({
        id: terminalProfileId(profile), kind: 'terminal', name: profile.name, detail: terminalProviders[profile.provider].name
      }))
    ];
  }

  /** @internal */
  requireRun(id: unknown) {
    const run = this.teamChat.run(id);
    if (!run) throw new Error('This run is no longer available.');
    return run;
  }

  /**
   * The run's worktree to act on: the only one, or the one the user picks.
   * @internal
   */
  async pickTree(id: unknown, title: string): Promise<RunTree | undefined> {
    const run = this.requireRun(id);
    const trees = run.trees ?? [];
    if (!trees.length) throw new Error('This run has no git worktree.');
    if (trees.length === 1) return trees[0];
    return (await this.host.ui.pick(trees.map(tree => ({ label: tree.target, description: tree.path, tree })), { title }))?.tree;
  }

  private claudeExecutable(): Promise<string> {
    return this.cliExecutable('claude');
  }

  /**
   * The CLI of a provider on the workspace host, from its setting or the usual install folders.
   * @internal
   */
  async cliExecutable(provider: 'claude' | 'codex'): Promise<string> {
    const setting = `${provider}Executable`;
    const executable = await findTerminalExecutable(provider, this.host.settings.get<string>(`xdevAi.${setting}`) ?? '');
    if (!executable) throw new Error(`${terminalProviders[provider].name} was not found on the workspace host. Set xdevAi.${setting}.`);
    return executable;
  }

  /** Opens an interactive Claude Code terminal under a profile; the user drives it. */
  private openClaudeTerminal(name: string, profile: TerminalProfile, cwd: string, executable: string, args: string[]): TerminalHandle {
    const start = launch(executable, args);
    const terminal = this.host.terminals.open({ name, shellPath: start.command, shellArgs: start.args, cwd, env: terminalProfileEnv(profile) });
    this.host.terminals.show(terminal.id);
    return terminal;
  }

  /** @internal */
  async terminalStep(id: unknown, brief: unknown): Promise<{ knowledge: TerminalKnowledge }> {
    const executable = await this.claudeExecutable();
    const script = process.platform === 'win32' && /\.cmd$/i.test(executable);
    // The system text is read from a private file, removed when the terminal closes.
    const folder = mkdtempSync(join(tmpdir(), 'xdev-squad-terminal-'));
    try {
      const file = join(folder, 'system.md');
      // What a .cmd install cannot be given is refused before the step is marked as in a terminal: the task travels in
      // the file, startTerminalStep leaves out a knowledge repository whose path cmd.exe would read, and the other
      // arguments (the permission mode, the rules over that folder) are fixed text or written from its path.
      launch(executable, ['--append-system-prompt-file', file]);
      const step = await this.teamChat.startTerminalStep(id, brief, script);
      const { args, system } = terminalArguments(step, file, script);
      writeFileSync(file, system, { mode: 0o600 });
      const terminal = this.openClaudeTerminal(`${step.role} · ${step.name}`, step.profile, step.cwd, executable, args);
      const closed = this.host.terminals.onDidClose(({ handle }) => {
        if (handle.id !== terminal.id) return;
        closed.dispose();
        rmSync(folder, { recursive: true, force: true });
      });
      return { knowledge: step.knowledge };
    } catch (error) {
      rmSync(folder, { recursive: true, force: true });
      throw error;
    }
  }

  /**
   * Opens VS Code's diff editor for one file: the base commit on the left, the worktree on the right.
   * @internal
   */
  async openRunFile(id: unknown, file: unknown, repo: unknown): Promise<void> {
    const { record, tree } = this.teamChat.runTree(id, repo);
    if (typeof file !== 'string' || !(await this.teamChat.changes(record.id)).some(change => change.path === file && change.repo === tree.target)) {
      throw new Error('That file has no changes in this run.');
    }
    const before = await git(['show', `${tree.base}:${file}`], tree.path).catch(() => '');
    const path = join(tree.path, file);
    const where = (record.trees.length > 1 ? `${tree.target} · ` : '') + tree.branch;
    await this.host.ui.showDiff({ content: before }, existsSync(path) ? { path } : { content: '' }, `${file} (${where})`);
  }

  /** @internal */
  async showRunDiff(id: unknown): Promise<void> {
    const run = this.requireRun(id);
    const parts: string[] = [];
    for (const tree of run.trees ?? []) {
      const diff = await git(['diff', `${tree.base}..${tree.branch}`], tree.repo);
      parts.push((run.trees!.length > 1 ? `# ${tree.target}\n` : '') + (diff || `No changes on ${tree.branch}.`));
    }
    await this.host.ui.showText(parts.join('\n\n') || 'This run has no git worktree.', { language: 'diff', title: `Diff of ${runName(run)}`, preview: true });
  }

  /** Shows a delivery plan in a VS Code dialog and makes the change after the user's yes. */
  private async confirmDelivery(plan: DeliveryPlan | string, open: string): Promise<void> {
    if (typeof plan === 'string') {
      void this.host.ui.notify('info', plan);
      return;
    }
    if (await this.host.ui.notify('warning', plan.title, { modal: true, detail: plan.detail, buttons: [plan.label] }) !== plan.label) return;
    const { summary, links } = await plan.apply();
    if (!links.length) {
      void this.host.ui.notify('info', summary);
      return;
    }
    const label = links.length > 1 ? `${open}s` : open;
    if (await this.host.ui.notify('info', summary, { buttons: [label] }) === label) {
      for (const link of links) await this.host.ui.openExternal(link);
    }
  }

  /** Merging, pushing, and deploying for MCP clients: the same plans the buttons show. */
  readonly delivery: SquadDelivery = {
    merge: runId => this.mergePlan(runId, 'mcp'),
    push: (runId, options) => this.pushPlan(runId, options, 'mcp'),
    deploy: runId => this.deployPlan(runId, 'mcp'),
    health: runId => this.checkHealth(runId, false, true),
    openStep: (runId, brief) => this.terminalStep(runId, brief),
    resumeSession: (runId, sessionId) => this.resumeSession(runId, sessionId),
    assignRole: async (role, account) => {
      if (this.running.size) throw new Error('Wait for the API responses or cancel them.');
      const profile = account ? (await this.profilesForBoard()).find(candidate => candidate.id === account || candidate.id === `api:${account}`) : undefined;
      if (account && !profile) throw new Error('Unknown account id. Call xdev_accounts_list.');
      if (role === 'all') {
        if (!profile) throw new Error('Name the account every role gets.');
        await this.store.assignAll(profile.id, roles);
      } else {
        const seat = this.store.seat(role);
        await this.store.save(role, { account: profile?.id ?? '', brief: seat.brief, status: seat.status, blocker: seat.blocker });
      }
      await this.refresh();
    },
    leftoverWorktrees: async () => {
      const { folder, leftovers } = await this.leftoverWorktrees();
      return leftovers.map(item => ({ ...item, repo: relative(folder, item.repo) || '.' }));
    },
    cleanWorktrees: async paths => {
      // A worktree of a run that is being prepared is not recorded yet and would look leftover.
      this.requireIdleForCleanup();
      const { folder, leftovers } = await this.leftoverWorktrees();
      const picked = leftovers.filter(item => paths.includes(item.path));
      const keptBranches = await this.removeWorktrees(picked);
      return { removed: picked.map(item => ({ ...item, repo: relative(folder, item.repo) || '.' })), keptBranches };
    },
    storage: () => this.storageView(),
    cleanStorage: pick => this.cleanStoragePicked(pick),
    skillsChanged: async () => {
      await this.syncProfiles();
      await this.refresh();
    },
    refresh: () => this.refresh(),
    projectPreset: () => this.setupPresetChanges(),
    applyProjectPreset: async changes => {
      const saved = await this.saveSetupPreset(changes);
      await this.refresh();
      return saved;
    },
    mcpServers: () => this.mcpServerList(),
    removeMcpServer: async name => {
      await this.removeMcpGrant(name);
      await this.refresh();
    },
    syncSkills: () => this.syncSkillsQuietly(),
    // A yes on the operations web: the same plans as the buttons, without their dialogs; what the dialogs would ask is shown on the web.
    web: {
      // With an origin the guard and the audit name where the yes came from; without one this is the web path.
      merge: (runId, by, origin) => this.mergePlan(runId, origin?.from === 'mcp' ? 'mcp' : origin?.from === 'vscode' ? 'user' : 'web', by, origin),
      push: (runId, options, by) => this.pushPlan(runId, options, 'web', by),
      deploy: (runId, by) => this.deployPlan(runId, 'web', by),
      pushTarget: runId => this.pushProposal(runId),
      deployTargets: runId => this.deployTargetsOf(runId)
    }
  };

  /** What the push button proposes before its dialogs: the target branch when the repositories share one, and the title. */
  private async pushProposal(id: string): Promise<{ target?: string; title: string }> {
    const run = this.requireRun(id);
    const preview = await this.pushTargets(run);
    return { ...(preview.differ ? {} : { target: preview.plans[0].target }), title: runName(run) };
  }

  /** The deploy targets of the repositories this run pushed, as the deploy button reads them. */
  private deployTargetsOf(id: string): { repo: string; from: string; to?: string }[] {
    const run = this.requireRun(id);
    return (run.trees ?? []).flatMap(tree => {
      const target = this.settings.deployFor(tree.target);
      return target && tree.pushed ? [{ repo: tree.target, from: target.from, ...(target.to ? { to: target.to } : {}) }] : [];
    });
  }

  /** @internal */
  async mergeRun(id: unknown): Promise<void> {
    await this.confirmDelivery(await this.mergePlan(id, 'user'), 'Open');
  }

  /** Merges every committed repository of the run into the branch its checkout is on, locally. */
  private async mergePlan(id: unknown, source: DeliveryGuard['source'], by?: string, origin?: GateOrigin): Promise<DeliveryPlan> {
    const run = this.requireRun(id);
    const trees = (run.trees ?? []).filter(tree => tree.commit && !tree.merged);
    if (!trees.length) throw new Error('This run has no committed changes to merge.');
    const targets = await Promise.all(trees.map(async tree => ({ tree, into: (await git(['rev-parse', '--abbrev-ref', 'HEAD'], tree.repo)).trim() })));
    const multiple = trees.length > 1;
    return this.guarded(run, 'merge', source, {
      title: multiple ? `Merge ${trees[0].branch} in ${trees.length} repositories?` : `Merge ${trees[0].branch} into ${targets[0].into}?`,
      detail: `${targets.map(({ tree, into }) => `${multiple ? `${tree.target}: into ${into} · ` : ''}${tree.files ?? 0} changed files`).join('\n')}\nNothing is pushed. Commit or stash local changes first.${multiple ? '' : `\n\n${trees[0].stat ?? ''}`}`,
      label: 'Merge',
      apply: async () => {
        const merged: string[] = [];
        for (const { tree, into } of targets) {
          // The checkout may have moved while the user read the dialog.
          const now = (await git(['rev-parse', '--abbrev-ref', 'HEAD'], tree.repo)).trim();
          if (now !== into) throw new Error(`${multiple ? `${tree.target}: ` : ''}the checkout moved from ${into} to ${now}. Nothing more was merged.${merged.length ? ` Already merged: ${merged.join(', ')}.` : ''}`);
          try {
            await git(['merge', '--no-ff', '--no-edit', tree.branch], tree.repo);
          } catch (error) {
            throw new Error(`${multiple ? `${tree.target}: ` : ''}${error instanceof Error ? error.message : 'Merge failed.'}${merged.length ? ` Already merged: ${merged.join(', ')}.` : ''}`);
          }
          await this.teamChat.recordMerge(run.id, tree.target, into, origin ?? gateOrigin(source, by));
          merged.push(multiple ? tree.target : into);
        }
        return { summary: `Merged ${trees[0].branch}${multiple ? ` in ${merged.join(', ')}` : ` into ${merged[0]}`}. Remove the run when you no longer need its worktree.`, links: [] };
      }
    });
  }

  /**
   * Pushes each committed repository's branch and, on GitLab, opens a merge request with push options.
   * The user confirms the target branch and the push first; nothing is pushed otherwise.
   * @internal
   */
  async pushRun(id: unknown): Promise<void> {
    const run = this.requireRun(id);
    const preview = await this.pushTargets(run);
    // One target branch for all repositories keeps the dialogs short; when they differ, each keeps its own (shown before pushing).
    const target = preview.differ ? undefined : await this.host.ui.input({
      title: preview.mergeRequests ? 'Target branch for the merge request' : 'Branch the pull request should target',
      value: preview.plans[0].target, prompt: preview.plans.length > 1 ? `Used for ${preview.plans.map(plan => plan.tree.target).join(', ')}.` : undefined,
      validate: value => validBranch(value.trim()) ? undefined : 'Enter a branch name.'
    });
    if (!preview.differ && !target) return;
    const title = await this.host.ui.input({
      title: preview.mergeRequests ? 'Merge request title' : 'Title', value: runName(run),
      prompt: 'Teammates see this title. Follow your team\'s convention, for example "test(api): add date parser tests".',
      validate: value => value.trim() ? undefined : 'Enter a title.'
    });
    if (!title) return;
    await this.confirmDelivery(await this.pushPlan(run.id, { target, title }, 'user'), 'Open merge request');
  }

  private async pushTargets(run: RunRecord) {
    if (run.status === 'active') throw new Error('Finish the run before pushing it.');
    const trees = (run.trees ?? []).filter(tree => tree.commit);
    if (!trees.length) throw new Error('This run has no committed changes to push.');
    const mode = this.settings.squadSetting<MergeRequestMode>('mergeRequests', 'auto');
    const configured = this.settings.squadSetting<string>('mergeRequestTarget', '').trim();
    const plans = await Promise.all(trees.map(async tree => {
      const remote = await this.worktrees.remote(tree);
      // A repository with its own base branch targets it; otherwise the configured target, when the remote has it.
      const own = this.settings.ownBase(tree.target) && tree.source;
      const shared = configured && (await this.worktrees.hasRemoteBranch(tree.repo, remote.name, configured)) ? configured : undefined;
      return { tree, remote, target: own || shared || tree.source || await this.worktrees.defaultTarget(tree, remote.name) };
    }));
    const mergeRequests = plans.some(plan => mode === 'gitlab' || (mode === 'auto' && plan.remote.host === 'gitlab'));
    return { mode, plans, mergeRequests, differ: new Set(plans.map(plan => plan.target)).size > 1 };
  }

  private async pushPlan(id: unknown, options: { target?: string; title?: string }, source: DeliveryGuard['source'], by?: string): Promise<DeliveryPlan> {
    const run = this.requireRun(id);
    const { mode, plans, mergeRequests, differ } = await this.pushTargets(run);
    const target = options.target?.trim();
    if (target !== undefined && !validBranch(target)) throw new Error('The target is not a valid branch name.');
    if (target && differ) throw new Error('The repositories of this run target different branches; leave the target out.');
    if (target) for (const plan of plans) plan.target = target;
    const title = (options.title ?? runName(run)).replace(/\s+/g, ' ').trim().slice(0, 200);
    if (!title) throw new Error('Give the merge request a title.');
    const multiple = plans.length > 1;
    const ahead = await Promise.all(plans.map(plan => this.worktrees.ahead(plan.tree, plan.remote.name, plan.target)));
    const lines = plans.map((plan, index) => `${multiple ? `${plan.tree.target}: ` : ''}${plan.tree.branch} → ${plan.remote.name} (${plan.remote.url}) · into ${plan.target}${ahead[index] !== undefined ? ` · ${ahead[index]} commit${ahead[index] === 1 ? '' : 's'} not on ${plan.target}` : ''}`);
    return this.guarded(run, 'push', source, {
      title: `Push ${plans[0].tree.branch}${multiple ? ` in ${plans.length} repositories` : ''}?`,
      detail: `${lines.join('\n')}\nTitle: ${title}\n${mergeRequests ? `GitLab opens a merge request into ${differ ? 'each repository\'s target' : plans[0].target} (or updates the open one).` : 'The remote may print a link to open a pull request.'} Teammates can see the branch once it is pushed.`,
      label: mergeRequests ? 'Push and open merge request' : 'Push',
      apply: async () => {
        for (const plan of plans) {
          const result = await this.worktrees.push(plan.tree, { target: plan.target, title, mode });
          await this.teamChat.recordPush(run.id, plan.tree.target, result, gateOrigin(source, by));
        }
        const links = this.teamChat.run(run.id)?.trees?.flatMap(tree => tree.pushed?.url ? [tree.pushed.url] : []) ?? [];
        return { summary: `Pushed ${plans[0].tree.branch}.`, links };
      }
    });
  }

  /**
   * Warns on a run that is not checked, and records the warning and the person's yes when they merge or push it anyway.
   * `source` is who asked: the person at the buttons of this view, or an MCP client.
   */
  private guarded(run: RunRecord, action: 'merge' | 'push', source: DeliveryGuard['source'], plan: DeliveryPlan): DeliveryPlan {
    return guardDelivery(plan, () => this.teamChat.run(run.id), action, {
      source,
      record: (...entry) => void this.audit?.record(...entry),
      override: done => this.teamChat.recordOverride(run.id, done)
    });
  }

  /**
   * Asks for a deploy of the repositories this run pushed: for each with a deploy target, fetches the branches,
   * shows what would be deployed, and after you confirm opens a GitLab merge request from → to. Merging stays with you.
   * @internal
   */
  async deployRun(id: unknown): Promise<void> {
    await this.confirmDelivery(await this.deployPlan(id, 'user'), 'Open merge request');
  }

  private async deployPlan(id: unknown, source: DeliveryGuard['source'], by?: string): Promise<DeliveryPlan | string> {
    const run = this.requireRun(id);
    const items = (run.trees ?? []).flatMap(tree => {
      const target = this.settings.deployFor(tree.target);
      return target && tree.pushed ? [{ tree, target }] : [];
    });
    if (!items.length) throw new Error('Push the run first, and set a deploy target for its repository in xdevAi.squad.deployTargets.');
    const check = async ({ tree, target }: (typeof items)[number]) => {
      const remote = await this.worktrees.remote(tree);
      const fetched = await this.worktrees.fetchBranch(tree.repo, remote.name, target.from);
      if (!fetched) throw new Error(`${remote.name}/${target.from} was not found for ${tree.target}.`);
      if (target.to && !(await this.worktrees.fetchBranch(tree.repo, remote.name, target.to))) {
        throw new Error(`${remote.name}/${target.to} was not found for ${tree.target}.`);
      }
      const merged = tree.commit ? await this.worktrees.contains(tree.repo, remote.name, target.from, tree.commit) : false;
      const behind = target.to ? await this.worktrees.behind(tree.repo, remote.name, target.from, target.to) : undefined;
      return { tree, target, remote, merged, behind };
    };
    const plans: Awaited<ReturnType<typeof check>>[] = [];
    // One repository at a time, so the fetches do not compete.
    for (const item of items) plans.push(await check(item));
    const multiple = plans.length > 1;
    const lines = plans.map(plan => `${multiple || plan.tree.target !== '.' ? `${plan.tree.target}: ` : ''}${plan.target.to
      ? `${plan.remote.name}/${plan.target.from} → ${plan.target.to} · ${plan.behind === undefined ? 'unknown number of' : plan.behind} commit${plan.behind === 1 ? '' : 's'} to deploy`
      : `deploys when ${plan.target.from} changes; only the health check runs`}${plan.merged ? '' : `\n  This run's commit is not on ${plan.target.from} yet: its merge request is not merged (or was squashed).`}`);
    const requests = plans.filter(plan => plan.target.to && plan.behind !== 0);
    if (!requests.length && !plans.some(plan => plan.target.health || (!plan.target.to && plan.merged))) {
      return `Nothing to deploy yet. ${lines.join(' ').replace(/\s+/g, ' ')}`;
    }
    return {
      title: requests.length ? 'Ask for a deploy?' : 'Nothing to merge for a deploy.',
      detail: `${lines.join('\n')}\n${requests.length ? 'GitLab opens a merge request for each; merging it starts the deploy pipeline. Teammates can see it.' : ''}`,
      label: requests.length ? (requests.length > 1 ? 'Open deploy merge requests' : 'Open deploy merge request') : 'Check health',
      apply: async () => {
        const mode = this.settings.squadSetting<MergeRequestMode>('mergeRequests', 'auto');
        const recorded: string[] = [];
        for (const plan of plans) {
          const open = plan.target.open;
          if (plan.target.to && plan.behind !== 0) {
            const result = await this.worktrees.deploy(plan.tree.repo, {
              from: plan.target.from, to: plan.target.to, branch: `xdev/deploy/${run.id.slice(0, 8)}`,
              title: `Deploy ${plan.target.from} → ${plan.target.to}: ${runName(run)}`, mode
            });
            await this.teamChat.recordDeploy(run.id, plan.tree.target, { from: plan.target.from, to: plan.target.to, url: result.url, ...(open ? { open } : {}) }, gateOrigin(source, by));
            recorded.push(plan.tree.target);
          } else if (!plan.target.to && plan.merged) {
            // Merging into `from` is the deploy; until the run's merge request is merged there is nothing to record.
            await this.teamChat.recordDeploy(run.id, plan.tree.target, { from: plan.target.from, ...(open ? { open } : {}) }, gateOrigin(source, by));
            recorded.push(plan.tree.target);
          }
        }
        for (const repo of recorded) this.watchDeploy(run.id, repo);
        await this.checkHealth(run.id, false);
        const record = this.teamChat.run(run.id);
        const links = record?.trees?.flatMap(tree => tree.deploy?.url ? [tree.deploy.url] : []) ?? [];
        const health = record?.trees?.flatMap(tree => tree.deploy?.health ? [`${tree.target === '.' ? '' : `${tree.target}: `}health ${tree.deploy.health.status}`] : []) ?? [];
        return { summary: [links.length ? 'Deploy merge request ready. Merge it in GitLab to deploy.' : 'Deploy recorded.', ...health].join(' '), links };
      }
    };
  }

  /**
   * Calls each deployed repository's health address and records the HTTP status (0 when it does not answer). A deploy
   * whose watch had stopped is followed again.
   * @internal
   */
  async checkHealth(id: unknown, report: boolean, required = report): Promise<string[]> {
    const run = this.requireRun(id);
    const checks = (run.trees ?? []).flatMap(tree => {
      const health = this.settings.deployFor(tree.target)?.health;
      return health ? [{ tree, health }] : [];
    });
    for (const tree of run.trees ?? []) this.watchDeploy(run.id, tree.target, true);
    if (!checks.length) {
      if (required) throw new Error('Set a "health" address for this repository in xdevAi.squad.deployTargets.');
      return [];
    }
    const results: string[] = [];
    for (const { tree, health } of checks) {
      const status = await callHealth(health);
      await this.teamChat.recordHealth(run.id, tree.target, { url: health, status });
      results.push(`${tree.target}: ${status || 'no answer'}`);
    }
    if (report) void this.host.ui.notify('info', `Health: ${results.join(' · ')}`);
    return results;
  }

  /**
   * Follows a deploy of a repository in GitLab with glab, once a minute for 2 hours, so the operations web knows when this
   * run's version is live and answers (DeployWatches). The merge request that carries the run to the environment is the
   * deploy merge request with `to`, else the run's own merge request into `from`. Only this window watches: the one that
   * recorded the deploy, or where Check health started the watch again (`again`: only when none runs; a minute later
   * when the version is already live, since the check just called the health address). A newer deploy replaces it.
   */
  private watchDeploy(id: string, repo: string, again = false): void {
    const key = `${id}\n${repo}`;
    const tree = this.teamChat.run(id)?.trees?.find(candidate => candidate.target === repo);
    const deploy = tree?.deploy;
    if (!tree || !deploy?.from || (again && this.deployWatches.watching(key))) return;
    const since = deploy.time;
    this.deployWatches.watch(key, {
      request: deploy.to ? deploy.url : tree.pushed?.url,
      // A deploy merge request is always opened on GitLab; a run's own one only when its push opened it there.
      gitlab: deploy.to ? true : tree.pushed?.mergeRequest === true,
      branch: deploy.to ?? deploy.from,
      known: { mergedAt: deploy.mergedAt, liveAt: deploy.liveAt, pipeline: deploy.pipeline },
      wait: again && deploy.liveAt !== undefined && Boolean(this.settings.deployFor(repo)?.health),
      api: (host, endpoint) => this.settings.glabApi(tree.repo, host, endpoint),
      health: async () => {
        const health = this.settings.deployFor(repo)?.health;
        return health ? { url: health, status: await callHealth(health) } : undefined;
      },
      save: progress => this.teamChat.recordDeployProgress(id, repo, since, progress)
    });
  }

  /** @internal */
  requireArtifacts(): SquadArtifacts {
    const artifacts = this.teamChat.artifacts;
    if (!artifacts) throw new Error('Shared artifacts are not available in this window.');
    return artifacts;
  }

  /**
   * Opens what a worker did in one session as a read-only Markdown document.
   * @internal
   */
  async showTranscript(id: unknown, sessionId: unknown): Promise<void> {
    const { session, items } = await this.teamChat.transcript(id, sessionId);
    const title = `${session.role} · ${session.profile}${session.repo && session.repo !== '.' ? ` · ${session.repo}` : ''}`;
    await this.host.ui.showText(transcriptMarkdown(title, items), { language: 'markdown', title, preview: true });
  }

  /**
   * Opens a worker's session in an interactive terminal. A Claude Code session gets the knowledge repository as a step
   * continued in a terminal does (`SquadChat.resumeKnowledge`), and the folder is compared when this window sees the
   * terminal close. A Codex session opens as before, without the folder.
   * @internal
   */
  async resumeSession(id: unknown, sessionId: unknown): Promise<{ knowledge: TerminalKnowledge }> {
    const run = this.requireRun(id);
    const session = run.sessions.find(candidate => candidate.sessionId === sessionId);
    if (!session) throw new Error('This worker session is no longer available.');
    const tree = run.trees?.find(candidate => candidate.target === session.repo) ?? run.trees?.[0];
    if (!tree) throw new Error('This run has no git worktree.');
    const profile: TerminalProfile | undefined = (await this.profiles.list()).find(candidate => terminalProfileId(candidate) === session.profileId);
    if (!profile || (profile.provider !== 'claude' && profile.provider !== 'codex')) throw new Error('The account for this session was removed.');
    if (!sessionIdPattern.test(session.sessionId)) throw new Error('This session id cannot be resumed.');
    const name = `${session.role} · ${session.profile}`;
    const executable = await this.cliExecutable(profile.provider);
    if (profile.provider === 'codex') {
      // Codex keeps the sign-in of an account from xDev AI in a file in the account's folder.
      this.openClaudeTerminal(name, profile, tree.path, executable, ['-c', 'cli_auth_credentials_store=file', 'resume', session.sessionId]);
      return { knowledge: { given: false, reason: 'Only a Claude Code session resumed in a terminal is given the knowledge repository; a Codex session opens without it.' } };
    }
    // What a .cmd install cannot be given is refused before anything is said or kept: the knowledge repository's path
    // is left out by resumeKnowledge, and the other arguments are fixed text or written from that path.
    launch(executable, ['--resume', session.sessionId]);
    const script = process.platform === 'win32' && /\.cmd$/i.test(executable);
    const resumed = await this.teamChat.resumeKnowledge(run.id, session.sessionId, tree.path, script);
    const ended = resumed.ended;
    let terminal: TerminalHandle;
    try {
      terminal = this.openClaudeTerminal(name, profile, tree.path, executable, resumeArguments(session.sessionId, resumed.readDirs, tree.path, resumed.closedDirs));
    } catch (error) {
      // Nothing opened: what was kept for the terminal is let go.
      if (ended) await ended();
      throw error;
    }
    if (ended) {
      // VS Code says so when the session exits or the person closes the terminal, not when the window closes first.
      // Move Terminal into New Window keeps the terminal open. Detach Session, or dragging the terminal into another
      // VS Code window, closes it here while the session goes on, with the exit status a close by the person has: the
      // folder is compared then.
      const closed = this.host.terminals.onDidClose(({ handle }) => {
        if (handle.id !== terminal.id) return;
        closed.dispose();
        void ended();
      });
    }
    return { knowledge: resumed.knowledge };
  }

  /** @internal */
  async startRequest(role: Role, profileId: string, brief: string): Promise<void> {
    const { accounts } = await this.accounts.read();
    const account = accounts.find(candidate => `api:${candidate.id}` === profileId);
    if (!account) throw new Error('Assign an API profile first.');
    const controller = new AbortController();
    this.errors.delete(role);
    this.running.set(role, controller);
    void (async () => {
      try {
        const response = await chat(account, [{ role: 'user', content: brief }], { signal: controller.signal });
        controller.signal.throwIfAborted();
        const limit = 32_000;
        await this.store.recordResponse(role, response.length <= limit ? response : response.slice(0, limit) + '\n[Response truncated]');
      } catch (error) {
        if (!controller.signal.aborted) {
          this.errors.set(role, error instanceof Error ? error.message : 'The API request failed.');
        }
      } finally {
        this.running.delete(role);
        await this.refresh();
      }
    })();
  }
}
