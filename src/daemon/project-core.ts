/**
 * Squad and MCP of the projects the page has open (docs/specs/2026-12-18-standalone-phase-2-plan.md, part 6.4): one core per project,
 * made when it is first opened and kept until the project is removed or the daemon stops, so that its workers go on without a page.
 * Each has its own state, settings, MCP server and token. A project that is not trusted has no MCP server, and its views can only be looked at:
 * a worker or a worktree there would run the hooks and the settings of the project, where VS Code does not even start the extension.
 */
import { join } from 'node:path';
import { readClaudeQuota, type AccountUsage } from '../account-usage';
import { accountStorageKey, Accounts } from '../accounts';
import type { AuditLog, ProjectAudit } from '../audit';
import { createCommandAgreement, type CommandAgreement } from '../command-agreement-ask';
import type { Host, HostDisposable } from '../host';
import { emitter } from '../host-event';
import { createKnowledge, type KnowledgeManage } from '../knowledge-manage';
import { workspaceKnowledge } from '../knowledge-read';
import { createXdevMcp, type XdevMcpCore } from '../mcp';
import { agreedToSend, createObserve, type ObserveLink } from '../observe-link';
import { ObserveTurn } from '../observe-turn';
import { overviewData, type Overview } from '../overview';
import { SquadController, type SquadSurface, type SquadTab } from '../squad-controller';
import { receiveBoardMessage } from '../squad-messages';
import { FileMemento } from '../squad-state';
import { terminalProfileId, type TerminalProfiles } from '../terminal-profiles';
import { daemonWorkspaceKey } from '../workspace-key';
import type { DaemonAccounts } from './accounts';
import { createDaemonHost, daemonCommands } from './host-daemon';
import { ProjectsError, type DaemonProjects, type ProjectKind } from './projects';
import type { FileSecrets } from './secrets';
import type { DaemonSettings } from './settings';
import { ShellUi, type UiProject } from './shell-ui';
import type { DaemonTerminals } from './terminals';
import { answerType, passes, type FrameView } from './web/view-messages';
import type { ShellClient, SocketServer } from './ws';

export interface ProjectCoresOptions {
  dataFolder: string;
  mediaFolder: string;
  version: string;
  settings: DaemonSettings;
  projects: DaemonProjects;
  accounts: DaemonAccounts;
  secrets: FileSecrets;
  terminals?: DaemonTerminals;
  audit: AuditLog;
  sockets: SocketServer;
  ui: ShellUi;
  log(line: string): void;
}

/** The Squad view and the Board of a project in the frames of the pages that show it now. */
export class WebSquadSurface implements SquadSurface {
  private readonly pages: Record<FrameView, Map<ShellClient, { ready: boolean }>> = { squad: new Map(), board: new Map() };
  private requested: SquadTab | undefined;

  constructor(private readonly project: UiProject, private readonly ui: ShellUi) {}

  /** A page shows the view, or no longer does. */
  shown(view: FrameView, client: ShellClient, visible: boolean): void {
    if (visible) this.pages[view].set(client, { ready: false });
    else this.pages[view].delete(client);
  }

  shows(view: FrameView, client: ShellClient): boolean {
    return this.pages[view].has(client);
  }

  /** The scripts of the frame run: it takes messages from now on. */
  ready(view: FrameView, client: ShellClient): void {
    const page = this.pages[view].get(client);
    if (page) page.ready = true;
    if (view === 'squad') this.showRequested();
  }

  send(view: FrameView, client: ShellClient, message: object): void {
    if (this.shows(view, client)) client.send(`view:${view}`, { type: 'message', project: this.project.path, message });
  }

  private post(view: FrameView, message: object): void {
    for (const client of this.pages[view].keys()) this.send(view, client, message);
  }

  private showRequested(): void {
    if (!this.requested || ![...this.pages.squad.values()].some(({ ready }) => ready)) return;
    this.postSquad({ type: 'selectTab', tab: this.requested });
    this.requested = undefined;
  }

  squadVisible(): boolean { return this.pages.squad.size > 0; }
  postSquad(message: object): void { this.post('squad', message); }
  boardOpen(): boolean { return this.pages.board.size > 0; }
  boardVisible(): boolean { return this.boardOpen(); }
  postBoard(message: object): void { this.post('board', message); }
  openBoard(): void { this.ui.navigate('board', { project: this.project.path }); }

  async reveal(tab: SquadTab): Promise<void> {
    this.requested = tab;
    this.ui.navigate('squad', { project: this.project.path });
    this.showRequested();
  }

  manageMcp(): Promise<void> { return this.reveal('mcp'); }
  /** Agent mode of VS Code has the Squad tools; no other host does. */
  extraState(): Record<string, unknown> { return { nativeChatTools: [], hostName: 'this page' }; }
}

/** The quota of the Claude accounts for a pool, from the snapshot files their terminals write; read again when older than half a minute. */
class AccountQuotas {
  private readonly known = new Map<string, AccountUsage>();
  private read = 0;

  constructor(private readonly profiles: TerminalProfiles) {}

  usage(id: string): AccountUsage | undefined {
    if (Date.now() - this.read > 30_000) void this.refresh();
    return this.known.get(id);
  }

  async refresh(): Promise<void> {
    this.read = Date.now();
    const profiles = await this.profiles.list('claude').catch(() => []);
    await Promise.all(profiles.map(async profile => { this.known.set(terminalProfileId(profile), await readClaudeQuota(profile.configDir)); }));
  }
}

export class ProjectCore {
  readonly host: Host & HostDisposable;
  readonly controller: SquadController;
  readonly surface: WebSquadSurface;
  /** The agreement to the commands that come from the settings of the project. */
  readonly commands: CommandAgreement;
  /** The operations web and the knowledge repository of the project, as the section Team of the Project tab has them. */
  readonly observe: ObserveLink;
  readonly knowledge: KnowledgeManage;
  /** The log of the daemon; what is written here names the project. */
  readonly audit: ProjectAudit;
  /** Only while the project is trusted. */
  mcp: XdevMcpCore | undefined;
  readonly project: UiProject;
  private readonly changes = emitter<void>();
  private readonly subscriptions: HostDisposable[] = [];
  private folders: string[];
  private trusted = false;
  private ended = false;

  constructor(
    readonly path: string, kind: ProjectKind,
    private readonly options: ProjectCoresOptions, private readonly shared: { accounts: Accounts; globalState: FileMemento; quotas: Pick<AccountQuotas, 'usage'> }
  ) {
    const { dataFolder, projects, settings, secrets, ui, terminals, accounts } = options;
    const audit = this.audit = options.audit.forProject(path);
    const key = daemonWorkspaceKey(path);
    this.folders = projects.roots(path);
    this.project = { path, name: path.split(/[\\/]/).filter(Boolean).at(-1) ?? path };
    this.surface = new WebSquadSurface(this.project, ui);
    this.trusted = projects.trusted(this.folders);
    this.host = createDaemonHost({
      // The folders are the ones that were looked at last, so a folder a workspace file gained meanwhile is not used before its trust is asked.
      project: { ...this.project, kind, folders: () => this.folders, trusted: () => projects.trusted(this.folders), onDidChange: this.changes.event },
      settings, secrets, terminals: terminals?.host, ui: ui.forProject(this.project, () => this.live),
      commands: daemonCommands({
        project: this.project, settings, ui,
        openTerminal: async profileId => (await accounts.open({ account: profileId, cwd: this.folders[0], project: path })).terminal.id,
        observe: action => action === 'push' ? this.observe.sync() : this.observe[action](),
        knowledge: action => this.knowledge[action]()
      }),
      workspaceState: new FileMemento(join(dataFolder, 'state', `${key}.json`)), globalState: shared.globalState,
      dataFolder, projectStorageFolder: join(dataFolder, 'state', key), mediaFolder: options.mediaFolder
    });
    this.controller = new SquadController(this.host, shared.accounts, accounts.profiles, this.surface, { usage: shared.quotas, audit, here: 'page', mcp: () => this.mcp?.control });
    this.commands = createCommandAgreement(this.host, this.controller.teamChat, audit, () => void this.controller.refresh());
    const changed = () => void this.controller.refresh();
    this.knowledge = createKnowledge(this.host, this.controller.teamChat, audit, 'page', changed);
    this.observe = createObserve(this.host, this.controller.teamChat, { record: (...entry) => audit.record(...entry), read: last => audit.own(last) }, {
      version: options.version, here: 'page', overview: () => this.overview(), knowledge: () => workspaceKnowledge(this.host), changed,
      // VS Code may have the same data folder open; its windows look for the same file.
      turn: new ObserveTurn(join(dataFolder, 'squad-state', `${key}.observe.json`), 'The xDev AI page')
    });
    this.subscriptions.push(
      this.observe, this.knowledge, this.commands, this.host,
      this.host.settings.onDidChange(event => this.controller.settingsChanged(event)),
      secrets.onDidChange(({ key: changed }) => { if (changed === accountStorageKey) void this.controller.refresh(); }),
      accounts.onDidChange(() => this.controller.profilesChanged())
    );
    this.controller.start();
    this.followTrust();
  }

  /** The accounts with their quota and the runs with their state, as the operations web shows them. */
  private async overview(): Promise<Pick<Overview, 'accounts' | 'runs'>> {
    const { teamChat } = this.controller;
    const [profiles, snapshot] = [await this.options.accounts.profiles.list(), teamChat.snapshot()];
    return overviewData({
      quotaAlertPercent: this.host.settings.get('xdevAi.quotaAlertPercent', 90),
      accounts: profiles.map(profile => ({ profile, usage: this.shared.quotas.usage(terminalProfileId(profile)) })),
      runs: snapshot.runs, busyRuns: snapshot.busyRuns, currentStep: run => teamChat.currentStep(run),
      // The rest of an overview is for its own page.
      apiProfiles: [], terminals: [], roles: [], library: { memory: 0, skills: 0, artifacts: 0 }, audit: []
    });
  }

  /** Whether Squad may start something in the project, or ask for it: it is trusted, and still one of the page. */
  get live(): boolean {
    return !this.ended && this.options.projects.trusted(this.folders);
  }

  /** The projects changed: takes over the folders of the workspace file and the trust. */
  projectsChanged(): void {
    const { projects } = this.options;
    const folders = projects.roots(this.path);
    const moved = folders.join('\n') !== this.folders.join('\n');
    this.folders = folders;
    const trusted = projects.trusted(folders);
    if (!moved && trusted === this.trusted) return;
    this.trusted = trusted;
    if (!trusted) this.stop();
    this.followTrust();
    this.changes.fire();
    this.controller.trustChanged();
    void this.controller.refresh();
  }

  /** Ends what runs in the project and what it asks. */
  private stop(): void {
    this.controller.stopWork();
    this.options.ui.withdraw(this.path);
  }

  /** The MCP server is there only while the project is trusted. */
  private followTrust(): void {
    if (this.trusted === Boolean(this.mcp)) return;
    if (!this.trusted) {
      this.mcp?.dispose();
      this.mcp = undefined;
      return;
    }
    const { settings, version, ui, accounts } = this.options;
    const { audit } = this;
    const ask = async (request: { title: string; detail: string; label: string }, signal: AbortSignal) => {
      const answer = this.live && await ui.confirm(this.project, request, signal);
      signal.throwIfAborted();
      return answer === true;
    };
    this.mcp = createXdevMcp(this.host, this.controller.teamChat, this.shared.accounts, accounts.profiles, {
      version, audit, settingSchemas: settings.schemas(), tokenKey: `mcp.token.v1:${daemonWorkspaceKey(this.path)}`, hostName: 'the xDev AI page', ask,
      showWaiting: (waiting, settled) => {
        if (!this.live) { waiting.answer(false); return; }
        const over = new AbortController();
        void settled.then(() => over.abort());
        void ui.confirm(this.project, { title: waiting.title, detail: waiting.detail, label: waiting.label }, over.signal).then(answer => {
          if (!over.signal.aborted) waiting.answer(answer === true);
        });
      }
    });
    this.mcp.onDidChange(() => void this.controller.refresh());
  }

  dispose(): void {
    this.ended = true;
    this.stop();
    for (const subscription of this.subscriptions.splice(0)) subscription.dispose();
    this.mcp?.dispose();
    this.mcp = undefined;
    this.controller.dispose();
  }
}

export class ProjectCores {
  private readonly cores = new Map<string, Promise<ProjectCore>>();
  private readonly shared: { accounts: Accounts; globalState: FileMemento; quotas: AccountQuotas };
  private disposed = false;
  /** The pages that are closed: nothing is sent to them, and what they had waiting is dropped. */
  private readonly gone = new WeakSet<ShellClient>();

  constructor(private readonly options: ProjectCoresOptions) {
    const { sockets, projects, accounts, secrets, dataFolder } = options;
    this.shared = { accounts: new Accounts(secrets), globalState: new FileMemento(join(dataFolder, 'state', 'global.json')), quotas: new AccountQuotas(accounts.profiles) };
    for (const view of ['squad', 'board'] as const) sockets.on(`view:${view}`, (message, client) => { void this.receive(view, message, client); });
    sockets.onDisconnect(client => {
      this.gone.add(client);
      for (const core of this.cores.values()) void core.then(({ surface, controller }) => this.hide(surface, controller, client), () => undefined);
    });
    projects.onDidChange(() => this.projectsChanged());
    accounts.environment = async project => (await this.open(project)).mcp?.control.environment() ?? {};
  }

  /** The core of a project the person added, made when there is none yet; another path is refused with 404. */
  async open(value: unknown): Promise<ProjectCore> {
    const { projects } = this.options;
    if (this.disposed) throw new ProjectsError(503, 'The daemon is stopping.');
    const path = projects.known(value);
    const key = daemonWorkspaceKey(path);
    const known = this.cores.get(key);
    if (known) return known;
    const opening = projects.check(path).then(({ kind }) => {
      if (this.disposed) throw new ProjectsError(503, 'The daemon is stopping.');
      return new ProjectCore(path, kind, this.options, this.shared);
    });
    this.cores.set(key, opening);
    // A project that could not be opened is tried again the next time.
    opening.catch(() => { if (this.cores.get(key) === opening) this.cores.delete(key); });
    return opening;
  }

  /**
   * Opens the projects a person connected to the operations web on this computer, so that they are sent without a page after a restart.
   * A setting alone opens nothing: it can come with a clone. Gives back their paths.
   */
  async openConnected(): Promise<string[]> {
    const { projects, settings, dataFolder } = this.options;
    const paths = projects.paths().filter(path => projects.trusted(projects.roots(path)) && settings.get<boolean>('xdevAi.observe.enabled', path) === true
      && agreedToSend(new FileMemento(join(dataFolder, 'state', `${daemonWorkspaceKey(path)}.json`))));
    const opened = await Promise.all(paths.map(path => this.open(path).then(() => [path], () => [])));
    return opened.flat();
  }

  private hide(surface: WebSquadSurface, controller: SquadController, client: ShellClient, views: readonly FrameView[] = ['squad', 'board']): void {
    for (const view of views) {
      if (!surface.shows(view, client)) continue;
      surface.shown(view, client, false);
      if (view === 'board') controller.boardClosed(client);
    }
  }

  /** `visible` comes from the page: it shows the view of a project, or no longer does. `message` is what the frame of that view sent. */
  private async receive(view: FrameView, message: Record<string, unknown>, client: ShellClient): Promise<void> {
    this.options.ui.used(client);
    try {
      const core = await this.open(message.project);
      const { controller, surface } = core;
      if (message.type === 'visible') {
        if (message.visible === true) {
          surface.shown(view, client, true);
          controller.pageShown();
          // Nothing says that a pull changed the settings of the project.
          void core.commands.look();
        } else this.hide(surface, controller, client, [view]);
        return;
      }
      const sent = message.message;
      // The page filters what a frame may send; it is checked again here.
      if (message.type !== 'message' || !surface.shows(view, client) || !passes(view, sent)) return;
      // The view waits for the answer also while its tab is hidden, so it goes to the page that asked, for the frame that asked.
      const frame = typeof message.frame === 'string' ? { frame: message.frame.slice(0, 40) } : {};
      const page = {
        alive: () => !this.gone.has(client),
        reply: (answer: object) => client.send(`view:${view}`, { type: 'message', project: message.project, ...frame, message: answer }),
        refused: () => (core.live ? undefined : `Trust ${core.project.name} first, in Projects. Squad starts nothing in a project that is not trusted.`)
      };
      if (sent.type === 'ready') surface.ready(view, client);
      if (view === 'squad') { controller.receive(sent, page); return; }
      const refused = sent.type === 'ready' ? undefined : page.refused();
      if (refused === undefined) await receiveBoardMessage(controller, page.reply, sent, client);
      else if (answerType(view, sent)) page.reply({ type: answerType(view, sent), error: refused });
    } catch (error) {
      client.send(`view:${view}`, { type: 'failed', project: message.project, error: error instanceof Error ? error.message : 'This project could not be opened.' });
    }
  }

  private projectsChanged(): void {
    for (const [key, opening] of this.cores) {
      void opening.then(core => {
        if (this.options.projects.has(core.path)) core.projectsChanged();
        else if (this.cores.delete(key)) core.dispose();
      }, () => undefined);
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    const cores = [...this.cores.values()];
    this.cores.clear();
    for (const opening of cores) await opening.then(core => core.dispose(), () => undefined);
  }
}
