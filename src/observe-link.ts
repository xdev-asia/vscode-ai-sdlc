/**
 * The operations web over a `Host` (src/host.ts): sends a project's runs, workflow, quotas and audit entries to the team's shared site, keeps
 * its skills, Squad memory and shared artifacts in step with it, and carries out what a person approved there. VS Code brings its commands
 * in observe-command.ts; the daemon has one link for each project it has open.
 */
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { basename, join, relative, sep } from 'node:path';
import type { AuditEntry, AuditLog } from './audit';
import { agreementRoots } from './command-agreement-read';
import type { Host, HostDisposable, NotifyLevel } from './host';
import type { Memento } from './host-types';
import { knowledgeHash, type KnowledgeIndex } from './knowledge';
import { chosenKnowledge } from './knowledge-read';
import {
  observeAddress, observeConsent, observeDocuments, observePayload, observeProject, ObserveSender, observeTokenPattern,
  type ObserveLive, type ObservePayload, type ObserveResult
} from './observe';
import { allOffer, approvalKinds, defaultApprovalKinds, observeOffers, offerSubject, redactSecrets, type ApprovalKind, type ObserveAllOffer, type ObserveDecided, type ObserveOffer } from './observe';
import { hideFolders, mapTexts } from './observe-folders';
import {
  artifactHash, emptyLibraryBase, libraryBase, libraryItem, libraryMark, noteHash, planCounts, planLibrarySync, type LibraryArtifact, type LibraryBase, type LibraryIndex, type LibraryLocal, type LibrarySkill
} from './observe-library';
import {
  folderOf, mergeFolders, placeOfRun, placesOf, placesOfFolder, projectOfRun, readRecord, repositoryOf, sentProjects, type AskedFolder, type FolderRecord, type PlacedRun, type ProjectName
} from './observe-projects';
import { turnRenewMs, type ObserveTurn } from './observe-turn';
import type { Overview } from './overview';
import { artifactKinds, artifactLimit, isDigest, type StillThere } from './squad-artifacts';
import { isDigestName } from './spec-digest';
import { approveAllKinds, approveBatch, executeOffer, implementCommandsOf, offerSourceOf, pendingApprovals, type BatchKind, type PendingList, type PendingSource } from './squad-approve-all';
import { skillHash } from './skill-sync';
import { runName, webBy, type RunRecord, type SquadChat } from './squad-chat';
import { resolveRepository, workspaceRepositories } from './squad-codegraph';
import { skillDescriptionLimit, skillInstructionsLimit, skillLimit, skillNameLimit } from './squad-customizations';
import { noteLimit, refusalStart, refusedSummary, type MemoryNote } from './squad-memory';
import { FileMemento, workspaceKey } from './squad-state';
import { pathKey } from './squad-worktree';
import { gitIn } from './team-git';
import { isEvidenceName, stagesOf, type Workflow } from './workflow';

/** The token with the address it was issued for: it is never sent anywhere else. */
const secretKey = 'xdevAi.observe.connection';
/**
 * What the user agreed to send for this project, and where, per workspace. The settings can come from the
 * repository (.vscode/settings.json), so a setting alone never widens what was agreed to on this computer.
 */
const consentKey = 'xdevAi.observe.agreed';
type Extra = 'activity' | 'documents' | 'library' | 'approvals';
interface Consent {
  base: string;
  activity: boolean;
  documents: boolean;
  library: boolean;
  /** Yes from the web to what this computer offers, of these kinds only. Absent in an agreement from before approvals. */
  approvals?: boolean;
  approvalKinds?: ApprovalKind[];
  /** The workspace of the operations web that the token sends into, as the server named it when connecting. */
  workspace?: string;
  /** The folders beside the home one that this host may send, by `pathKey`. Absent in an agreement from before folders were chosen. */
  folders?: string[];
  /** The record of the folders as this host knew it last. Without it a record that is lost would read as folders that nobody chose, which are all sent. */
  record?: FolderRecord;
}
/** The record of the folders (observe-projects.ts), per address of the site. */
const foldersKey = (base: string) => `xdevAi.observe.folders ${base}`;
/** The folders of which this host said once that nobody chose whether they are sent. */
const foldersToldKey = 'xdevAi.observe.foldersTold';
/** The most folders a person is asked about, with the home one. */
const foldersMost = 20;
/** What git says of a folder is read again after this long. */
const folderMs = 10 * 60_000;
const libraryKey = 'xdevAi.observe.library';
/** What was sent of the knowledge repository last, and where: an unchanged list is sent again only to say this machine is still at that commit. */
const knowledgeKey = 'xdevAi.observe.knowledge';
const knowledgeAgainMs = 30 * 60_000;
/** How often the loop looks: a change in the runs or the workflow is sent on the next look. */
const loopMs = 1_000;
/** How often the log of a working step is sent. */
const logMs = 2_000;
/** How often a machine that waits to be allowed in the browser asks whether it was. */
const allowMs = 1_500;
const requestMs = 15_000;
const libraryMs = 60_000;
/** The most characters of artifact content in one request. */
const batchChars = 2_000_000;
/** Decisions already carried out here, by id, so that one is never carried out twice, also after a restart. */
const decidedKey = 'xdevAi.observe.decided';
/** A decision older than this, by the server's count, is not carried out; an offer is remembered as long, and a little longer. */
const decisionMs = 10 * 60_000;
const madeMs = 15 * 60_000;
/** An operations web from before approvals has no decisions to ask for: it is asked again after this long. */
const oldServerMs = 10 * 60_000;
/** What a push or a deploy would target is read again after this long, or when the run's commits change. */
const proposalMs = 60_000;
/** The kinds a yes on the web merges, pushes, or deploys with, which need the Squad view of this window. */
const deliveryKinds: readonly ApprovalKind[] = ['merge', 'push', 'deploy'];

/** The most refs one decision on the batch offer names, and what a ref looks like (a kind and 8 or 16 hex digits of a hash). */
const refsLimit = 20;
const refPattern = /^(plan|step|stage|merge):[0-9a-f]{8}([0-9a-f]{8})?$/;

/** A decision as the operations web hands it over, checked field by field: the server is another machine. */
interface Decision {
  id: string;
  /** The project it was fetched for: its answer goes there. */
  project: string;
  offer: string;
  kind: ApprovalKind | 'all';
  seal: string;
  unchecked: boolean;
  /**
   * Only on a decision of kind `all`: the refs of the items the person said yes to, at most 20, each shaped like a ref. Absent when
   * the decision has none or has one that is not shaped like a ref; no other decision keeps one, whatever else it carries.
   */
  refs?: string[];
  /** The name of the person who said yes, and their user name. */
  by: string;
  user: string;
  /** How long ago the person said yes, by the server's clock. */
  age: number;
}

function readDecisions(value: unknown, project: string): Decision[] {
  const hex = (item: unknown, size: number): item is string => typeof item === 'string' && item.length === size && /^[0-9a-f]+$/.test(item);
  const name = (item: unknown, max: number) => typeof item === 'string' ? item.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max) : '';
  return (Array.isArray(value) ? value : []).slice(0, 20).flatMap((raw): Decision[] => {
    const item = raw as Record<string, unknown> | null;
    const kind = item?.kind === 'all' ? 'all' : approvalKinds.find(candidate => candidate === item?.kind);
    if (!item || typeof item !== 'object' || !hex(item.id, 16) || !hex(item.offer, 16) || !hex(item.seal, 64) || !kind) return [];
    const age = typeof item.age === 'number' && Number.isFinite(item.age) && item.age >= 0 ? item.age : Number.POSITIVE_INFINITY;
    // Only a decision on the batch offer has refs. A single decision with `refs` or `batch` is read as a single decision: they are dropped here.
    const refs = kind === 'all' && Array.isArray(item.refs) && item.refs.length <= refsLimit && item.refs.every(ref => typeof ref === 'string' && refPattern.test(ref)) ? item.refs as string[] : undefined;
    return [{
      id: item.id, project, offer: item.offer, kind, seal: item.seal, unchecked: item.unchecked === true, by: name(item.by, 60) || name(item.user, 40) || 'someone', user: name(item.user, 40), age,
      ...(refs ? { refs } : {})
    }];
  });
}

/** What a yes is about, in a sentence of the notice. */
function whatOf(offer: ObserveOffer): string {
  switch (offer.kind) {
    case 'plan': return `the plan “${offer.title}”`;
    case 'step': return `step ${(offer.shown.step?.index ?? 0) + 1} (${offer.shown.step?.role ?? 'step'}) of “${offer.title}”`;
    case 'stage': return `the ${offer.shown.stage?.name ?? ''} stage of “${offer.title}”`;
    case 'merge': return `merging “${offer.title}”`;
    case 'push': return `pushing “${offer.title}”${offer.shown.target ? ` for ${offer.shown.target}` : ''}`;
    case 'deploy': return `a deploy of “${offer.title}”`;
  }
}

/** Whether a person agreed on this computer to send the project whose state this is. */
export const agreedToSend = (state: Pick<Memento, 'get'>): boolean => typeof state.get<Partial<Consent>>(consentKey)?.base === 'string';

interface Link {
  base: string;
  token: string;
}

function savedLink(text: string | undefined): Link | undefined {
  try {
    const value = JSON.parse(text ?? '') as Partial<Link>;
    return typeof value?.base === 'string' && typeof value.token === 'string' && observeTokenPattern.test(value.token) ? { base: value.base, token: value.token } : undefined;
  } catch {
    return undefined;
  }
}

async function request(link: Link, path: string, body?: unknown): Promise<{ status: number; data: Record<string, unknown> }> {
  const response = await fetch(`${link.base}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    // A redirect could carry the token to another host.
    redirect: 'error', signal: AbortSignal.timeout(requestMs),
    headers: { Authorization: `Bearer ${link.token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const data = await response.json().catch(() => ({})) as Record<string, unknown>;
  return { status: response.status, data: data && typeof data === 'object' ? data : {} };
}

/** A request without a token, for a machine that is not let in yet. */
async function ask(base: string, path: string, body: unknown): Promise<{ status: number; data: Record<string, unknown> }> {
  const response = await fetch(`${base}${path}`, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(requestMs), headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  const data = await response.json().catch(() => ({})) as Record<string, unknown>;
  return { status: response.status, data: data && typeof data === 'object' ? data : {} };
}

/**
 * Signs this machine in through the browser: the operations web gives a code, the user signs in there and allows
 * the machine that shows this code, and the web then hands the machine its token once. Returns nothing when the user cancels.
 * `label` is how the web names the machine, and `again` says how to start over.
 */
async function browserToken(ui: Host['ui'], base: string, label: string, again: string): Promise<string | undefined> {
  const started = await ask(base, '/api/connect', { label });
  const { code, secret } = started.data;
  if (started.status !== 200 || started.data.service !== 'xdev-ops' || typeof code !== 'string' || !/^[A-Z0-9-]{4,20}$/.test(code) || typeof secret !== 'string') {
    throw new Error(started.status === 429 ? 'The operations web has too many machines waiting to be let in. Try again in a few minutes.'
      : `${base} did not answer as an xDev AI operations web that signs a machine in with the browser (status ${started.status}). Update that server, or paste a machine token.`);
  }
  const until = Date.now() + Math.min(600, Math.max(30, Number(started.data.expiresIn) || 600)) * 1000;
  await ui.openExternal(`${base}/?connect=${encodeURIComponent(code)}`);
  return ui.progress({ cancellable: true, title: `Operations web: sign in in the browser and allow the machine with code ${code}` }, async signal => {
    while (Date.now() < until) {
      await new Promise(done => setTimeout(done, allowMs));
      if (signal.aborted) return undefined;
      // A request that fails on the way is asked again; an answer of the server ends the wait.
      const answer = await ask(base, '/api/connect/poll', { secret }).catch(() => undefined);
      if (!answer || answer.data.state === 'waiting') continue;
      if (answer.data.state === 'refused') throw new Error('The request to connect this machine was refused on the operations web.');
      if (answer.data.state === 'allowed' && typeof answer.data.token === 'string' && observeTokenPattern.test(answer.data.token)) return answer.data.token;
      throw new Error(`The request to connect ended before it was allowed. ${again} again.`);
    }
    throw new Error(`Nobody allowed this machine within ten minutes. ${again} again.`);
  });
}

const serverError = (answer: { status: number; data: Record<string, unknown> }) =>
  new Error(`The operations web answered ${answer.status}${typeof answer.data.error === 'string' ? `: ${answer.data.error.slice(0, 200)}` : ''}`);

/**
 * What the server says the library holds, with only the items this machine would accept from a teammate. The
 * server is another machine: a skill or a note from it becomes an instruction for agents here, so its shape is checked.
 */
function libraryIndex(data: Record<string, unknown>): LibraryIndex {
  const list = (value: unknown) => Array.isArray(value) ? value.filter(item => item && typeof item === 'object') as Record<string, unknown>[] : [];
  const single = (value: unknown, max: number): value is string => typeof value === 'string' && value.length > 0 && value.length <= max && !/[\r\n]/.test(value);
  const stamps = (kind: 'skill' | 'note' | 'artifact', part: unknown) => list(part).map(item => [libraryItem(kind, String(kind === 'note' ? item.id : item.name)),
    { version: typeof item.version === 'number' ? item.version : 1, updated: typeof item.updated === 'number' ? item.updated : 0 }] as const);
  return {
    rev: typeof data.rev === 'number' ? data.rev : 0,
    ...(typeof data.restored === 'number' ? { restored: data.restored } : {}),
    stamps: new Map([...stamps('skill', data.skills), ...stamps('note', data.memory), ...stamps('artifact', data.artifacts)]),
    skills: list(data.skills).flatMap((item): LibrarySkill[] => single(item.name, skillNameLimit) && typeof item.instructions === 'string' && item.instructions.trim()
      && item.instructions.length <= skillInstructionsLimit && typeof (item.description ?? '') === 'string' && String(item.description ?? '').length <= skillDescriptionLimit
      ? [{ name: item.name, description: String(item.description ?? ''), instructions: item.instructions }] : []),
    memory: list(data.memory).flatMap((item): MemoryNote[] => typeof item.id === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(item.id) && single(item.text, 300)
      ? [{ id: item.id, text: item.text, source: typeof item.source === 'string' ? item.source.slice(0, 40) : 'Team', pinned: item.pinned === true, time: typeof item.time === 'number' ? item.time : Date.now() }] : []),
    artifacts: list(data.artifacts).flatMap((item): LibraryArtifact[] => {
      const kind = artifactKinds.find(candidate => candidate === item.kind);
      // A spec digest belongs to one plan on one machine: never taken from the server, so never saved here (the name is reserved).
      return single(item.name, 80) && !isDigestName(item.name) && kind && typeof item.hash === 'string'
        ? [{ name: item.name, kind, description: typeof item.description === 'string' ? item.description : '', hash: item.hash, by: typeof item.by === 'string' ? item.by.slice(0, 60) : undefined }] : [];
    })
  };
}

/** What a host brings to the link beside its ports. */
export interface ObserveParts {
  /** The version of xDev AI, sent with each picture. */
  version: string;
  /** Where the person is: the messages name the commands of a VS Code window, or the buttons of the daemon's page. */
  here: 'window' | 'page';
  overview(): Promise<Pick<Overview, 'accounts' | 'runs'>>;
  /** The knowledge repository chosen for the project; its list of documents goes up with the library. */
  knowledge?(): Promise<{ index: KnowledgeIndex } | undefined>;
  /** Who sends when VS Code and the daemon hold the same runs; absent where nobody else can. */
  turn?: ObserveTurn;
  /** What `line` says changed. */
  changed?(): void;
}

/** What the section **Team** shows of the operations web. */
export interface ObserveLine {
  /** `off`: not connected. `problem`: connected once, and nothing is sent now. `waiting`: another host of this computer sends. */
  state: 'off' | 'on' | 'waiting' | 'problem';
  text: string;
  /** The workspace has other folders to send, or not to: they can be chosen. */
  folders?: true;
  /** What is sent besides runs, cost and quotas, as a person chose it when connecting. */
  extras?: string[];
  sentAt?: string;
  /** Why the last round failed. */
  error?: string;
  library?: { at: string; summary?: string; error?: string };
}

/** Each asks and answers in dialogs of the host; an error is for the caller to show. */
export interface ObserveLink extends HostDisposable {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  /** Asks which folders of the workspace are sent, each as its own project. */
  folders(): Promise<void>;
  /** Opens the site in the browser. */
  open(): Promise<void>;
  /** Sends now, and syncs the library when it is shared. */
  sync(): Promise<void>;
  /** Syncs the library only. */
  syncLibrary(): Promise<void>;
  line(): Promise<ObserveLine>;
}

/** A machine as the web names it, at most 40 characters: the daemon is told from the VS Code of the same computer. */
export function machineLabel(here: ObserveParts['here'], name = hostname()): string {
  const mark = here === 'page' ? ' (xDev AI web)' : '';
  return name.slice(0, 40 - mark.length) + mark;
}

/**
 * The operations web of one project. Off until the person connects, and each project is agreed to by itself. It sets
 * `squad.observe`, which the MCP tools and the Project tab read.
 */
export function createObserve(host: Host, squad: SquadChat, audit: Pick<AuditLog, 'record' | 'read'>, parts: ObserveParts): ObserveLink {
  const { ui } = host;
  const { workspaceState } = host.store;
  const identity = host.workspace.identity();
  // What this computer and the site last agreed on stands beside the skills, notes and artifacts it is about: VS Code and the daemon
  // may share those, and a host with a record of its own would take what the person did in the other one for a teammate's change.
  const shared = identity ? new FileMemento(join(host.paths.dataFolder(), 'squad-state', `${workspaceKey(identity)}.library.json`), workspaceState) : workspaceState;
  // Not in the agreement: it says where a run goes, and has to say the same to both hosts and after a disconnect.
  const folderStore: Pick<Memento, 'get' | 'update'> = identity ? new FileMemento(join(host.paths.dataFolder(), 'squad-state', `${workspaceKey(identity)}.folders.json`)) : workspaceState;
  const page = parts.here === 'page';
  /** How a person connects, as a request and as the name of the place. */
  const connectNow = page ? 'Press Connect in the section Team of the Project tab' : 'Run “xDev AI: Connect Operations Web”';
  const connectPlace = page ? 'Connect, in the section Team of the Project tab' : '“xDev AI: Connect Operations Web”';
  const foldersPlace = page ? 'Folders…, in the section Team of the Project tab,' : '“xDev AI: Choose Folders for Operations Web”';
  const workspace = page ? 'project' : 'workspace';
  const setting = <T>(key: string, fallback: T): T => host.settings.get<T>(`xdevAi.observe.${key}`, fallback);
  const workspaceFolder = (): string | undefined => {
    const folder = host.workspace.folders()[0];
    return folder?.local ? folder.path : undefined;
  };
  /** The folders of the workspace that git can use, under the path they have in the record. */
  const localFolders = () => host.workspace.folders().filter(folder => folder.local).map(({ name, path }) => ({ name, path, key: pathKey(path) }));
  const say = (level: NotifyLevel, text: string, ...buttons: string[]) => ui.notify(level, text, buttons.length ? { buttons } : undefined);
  /** Set when the project is closed: what still waits for the site sends and carries out nothing more. */
  let ended = false;
  /** One for each project, so that one the site refuses does not hold up the others; for the address and token of `senderKey`. */
  const senders = new Map<string, ObserveSender>();
  let senderKey = '';
  /** The projects of the last round, home first. */
  let sentTo: ProjectName[] = [];
  const homeSender = () => sentTo[0] && senders.get(sentTo[0].id);
  let busy = false;
  let lastRound = 0;
  let glanced = '';
  let lastResult: ObserveResult | undefined;
  let warned = false;
  let lastLibrary = 0;
  let library: { time: number; summary: string; error?: string } | undefined;
  let syncing: Promise<Record<string, unknown>> | undefined;
  /** What was chosen of the folders when that sync began. */
  let syncingWith = '';
  const named = new Map<string, { time: number; project: ProjectName }>();
  const repositories = new Map<string, { time: number; found: boolean }>();
  const hashes = new Map<string, string>();
  /**
   * The offers this window sent, by id, with when they were last in a picture: a yes is taken only for these. The offer of
   * kind `all` keeps the list it was made from, whose snapshot a decision on it is carried out against.
   */
  const made = new Map<string, { offer: ObserveOffer | ObserveAllOffer; project: string; at: number; list?: PendingList }>();
  /** What this window did with decisions, sent with the next picture of their project; and the decisions being carried out now. */
  let answers: { project: string; answer: ObserveDecided }[] = [];
  const inFlight = new Set<string>();
  const proposals = new Map<string, { key: string; at: number; push?: { target?: string; title: string }; deploys?: { repo: string; from: string; to?: string }[] }>();
  /** Every how many looks decisions are asked for, as the server says; and when a server without decisions is asked again. */
  let askEvery = 3, askTicks = 0, asking = false, askAgainAt = 0;

  const agreed = () => workspaceState.get<Consent>(consentKey);
  const turnedOn = (key: 'enabled' | Extra) => setting<boolean>(key, false) === true;
  /** An extra is sent when its setting is on and the user agreed to it when connecting. */
  const flag = (key: 'enabled' | Extra) => turnedOn(key) && (key === 'enabled' || agreed()?.[key] === true);
  const interval = () => Math.max(15, Math.min(3600, Number(setting('intervalSeconds', 60)) || 60)) * 1000;
  /**
   * The kinds a person on the web may say yes to on this computer: approvals turned on and agreed to here, and each
   * kind both in xdevAi.observe.approvalKinds and agreed to here. A merge, a push, and a deploy need the Squad view.
   */
  const allowedKinds = (): ApprovalKind[] => {
    if (!flag('enabled') || !flag('approvals')) return [];
    const wanted = setting<unknown>('approvalKinds', defaultApprovalKinds), mine = agreed()?.approvalKinds ?? [];
    return approvalKinds.filter(kind => Array.isArray(wanted) && wanted.includes(kind) && mine.includes(kind) && (!deliveryKinds.includes(kind) || Boolean(squad.delivery?.web)));
  };

  /** The commands the Implement worker may run, as the plan's workers are given them; absent when this window has no worker host. */
  const implementCommands = (): string[] | undefined => implementCommandsOf(squad);

  type Snapshot = ReturnType<SquadChat['snapshot']>;

  /** Where everything of the workspace goes now. With `folders`, a person chose them; without, all of it is the project of the first folder. */
  interface Routes {
    home: ProjectName;
    projects: ProjectName[];
    /** Those that were asked about, home first, and then those of the workspace that nobody chose yet, which are not sent. */
    folders?: AskedFolder[];
    /** Whether this host sends every folder that can have a run. */
    everything: boolean;
    /** The project this host sends a run to; undefined when it does not send it. */
    run(run: PlacedRun): ProjectName | undefined;
    /** The project a run belongs to, also when only the other host of the computer may send it; undefined when it is not sent. */
    place(run: PlacedRun): ProjectName | undefined;
    /** Whether this host sends every folder a plan works in; with `other`, whether one of the two hosts of the computer does. */
    plan(plan: Snapshot['plan'], other?: boolean): boolean;
    /** Whether this host sends each of these repositories. Without them, as when nobody knows them, only when it sends everything. */
    repositories(paths: readonly string[] | undefined): boolean;
    /** How many stages of the workflow may be sent with their texts: from the plan on they name repositories and runs, also of a folder that is not sent. */
    stages(workflow: Workflow, from: Pick<Snapshot, 'plan'> & { runs: readonly RunRecord[] }): number;
  }

  /** What the file says that both hosts share, and what this host knew of it last. */
  const sharedRecord = (base: string) => readRecord(folderStore.get(foldersKey(base)));
  const ownRecord = (base: string) => agreed()?.base === base ? readRecord(agreed()?.record) : undefined;

  /** The record of the folders. One that is lost and had the home folder alone says the same again; with more folders, a person has to choose. */
  function record(base = agreed()?.base): FolderRecord | undefined {
    if (base === undefined) return undefined;
    const kept = sharedRecord(base), own = ownRecord(base);
    return kept?.folders ? kept : own?.folders?.length === 1 ? own : kept ?? (own && { source: own.source });
  }

  /** Whether folders were chosen and nothing says any more which: the file is gone or damaged, or the workspace has another name. */
  const isLost = (base: string) => !record(base)?.folders && Boolean(agreed()?.folders ?? ownRecord(base)?.folders);

  /** The id that tells this workspace from the other windows of the computer. A data folder that cannot be written keeps nobody from sending: it is then left out. */
  async function sourceOf(base: string): Promise<string | undefined> {
    const now = record(base), kept = sharedRecord(base);
    if (!now || !kept || (now.folders && !kept.folders)) {
      try {
        await folderStore.update(foldersKey(base), now ?? { source: randomBytes(8).toString('hex') } satisfies FolderRecord);
      } catch { /* sent without one, as an older xDev AI does */ }
    }
    return record(base)?.source;
  }

  /** Keeps in the agreement what the record says now, for the day it is lost. */
  function keepRecord(base: string): void {
    const now = record(base), mine = agreed();
    if (now && mine?.base === base && JSON.stringify(mine.record) !== JSON.stringify(now)) void workspaceState.update(consentKey, { ...mine, record: now } satisfies Consent);
  }

  /** The project of a folder, from its remote. `known` stands when git gives none, as for a folder that is gone. */
  async function projectAt(folder: string, known?: ProjectName): Promise<ProjectName> {
    const last = named.get(folder);
    if (last && Date.now() - last.time < folderMs) return last.project;
    const remote = await gitIn(folder, 10_000)(['remote', 'get-url', 'origin']).catch(() => undefined);
    const project = known && !remote?.trim() ? known : observeProject(remote, basename(folder));
    named.set(folder, { time: Date.now(), project });
    return project;
  }

  /** The folders a person chose, with the project that each is now; undefined when nobody chose. */
  async function chosenFolders(base = agreed()?.base): Promise<AskedFolder[] | undefined> {
    const kept = record(base)?.folders;
    if (!kept) return undefined;
    const folders = await Promise.all(kept.map(async folder => ({ ...folder, project: await projectAt(folder.path, folder.project) })));
    const now = record(base);
    if (now?.folders && JSON.stringify(now.folders) === JSON.stringify(kept) && JSON.stringify(folders) !== JSON.stringify(kept)) {
      try {
        await folderStore.update(foldersKey(base!), { ...now, folders } satisfies FolderRecord);
      } catch { /* read again from git the next time */ }
    }
    return folders;
  }

  /**
   * The folders as they stand now: those that were asked about (`kept`), and then those of the workspace that nobody chose yet, which are not
   * sent. A folder of the workspace goes with the one of the same git repository, since a run keeps only its repository; and with one that is
   * gone from the disk and has the same git remote, since that one was moved here.
   */
  async function placed(kept: readonly AskedFolder[]): Promise<AskedFolder[]> {
    const folders = kept.map(folder => ({ ...folder })), known = new Set(kept.map(folder => folder.path)), repositories = kept.map(folder => repositoryOf(folder.path));
    for (const { name, path, key } of localFolders()) {
      if (known.has(key)) continue;
      known.add(key);
      const repository = repositoryOf(path), project = await projectAt(path), same = repository === undefined ? -1 : repositories.indexOf(repository);
      const moved = project.id === observeProject(undefined, basename(path)).id ? [] : folders.filter(folder => folder.project.id === project.id && !existsSync(folder.path));
      const into = same >= 0 ? folders[same] : moved.every(folder => folder.sent === moved[0].sent) ? moved[0] : undefined;
      if (into) into.also = [...into.also ?? [], key];
      else {
        folders.push({ path: key, name, project, sent: false });
        repositories.push(repository);
      }
    }
    return folders;
  }

  /** What a folder is called here: the names of the folders of the workspace that it stands for, else the one it had. */
  function namesOf(folder: AskedFolder): string[] {
    const here = localFolders().filter(({ key }) => placesOfFolder(folder).includes(key)).sort((a, b) => Number(b.key === folder.path) - Number(a.key === folder.path));
    return here.length ? [...new Set(here.map(({ name }) => name))] : [folder.name];
  }

  /** The folders with what a person can choose of them. */
  async function standing(base = agreed()?.base) {
    const chosen = await chosenFolders(base), [first] = localFolders(), kept = chosen ?? (base === undefined ? undefined : ownRecord(base)?.folders)
      ?? (first ? [{ path: first.key, name: first.name, project: await projectAt(first.path), sent: true }] : []);
    const folders = await placed(kept), asked = new Set(kept.map(folder => folder.path)), here = new Set(localFolders().map(folder => folder.key));
    const beside = folders.slice(1).filter(folder => placesOfFolder(folder).some(place => here.has(place)));
    // A folder of documents only has no runs to ask about.
    const found = await Promise.all(beside.map(folder => asked.has(folder.path) || hasRepository(folder.path))), choices = beside.filter((_, at) => found[at]);
    // Those that were asked about come first: one that is added later does not take the place of another.
    return { folders, asked, chosen: Boolean(chosen), choices: choices.slice(0, foldersMost - 1), over: choices.slice(foldersMost - 1) };
  }

  /** Whether this host sends a folder. One whose agreement is from before the folders were chosen sends the home one. */
  const sendsFolder = (folder: AskedFolder | undefined, folders: readonly AskedFolder[], mine = agreed()?.folders) =>
    folder !== undefined && (folder === folders[0] || (folder.sent && mine?.includes(folder.path) === true));

  async function routes(): Promise<Routes> {
    const kept = await chosenFolders(), mine = agreed()?.folders;
    if (!kept) {
      const home = await projectAt(workspaceFolder() ?? ''), all = () => home;
      return { home, projects: [home], everything: true, run: all, place: all, plan: () => true, repositories: () => true, stages: () => Number.POSITIVE_INFINITY };
    }
    const folders = await placed(kept), sends = (path: string) => sendsFolder(folderOf(path, folders), folders, mine);
    const everything = (await Promise.all(folders.map(async (folder, at) => sendsFolder(folder, folders, mine) || (at >= kept.length && !await hasRepository(folder.path))))).every(Boolean);
    // Asked many times for the same runs while a picture is made, and each time the disk says where a folder really is.
    const once = (find: (run: PlacedRun) => ProjectName | undefined) => {
      const known = new Map<PlacedRun, ProjectName | undefined>();
      return (item: PlacedRun) => known.has(item) ? known.get(item) : (known.set(item, find(item)), known.get(item));
    };
    const run = once(item => projectOfRun(item, folders, mine)), place = once(item => placeOfRun(item, folders));
    const plan = (item: Snapshot['plan'], other = false) => (item?.jobs ?? []).every(job => {
      const path = job.kind === 'claude' ? resolveRepository(agreementRoots(host), job.repo ?? '.') : undefined;
      return job.kind !== 'claude' || (path !== undefined && (other ? folderOf(path, folders)?.sent === true : sends(path)));
    });
    return {
      home: folders[0].project, projects: sentProjects(folders, mine), folders, everything, run, place, plan,
      repositories: paths => paths ? paths.every(sends) : everything,
      stages(workflow, from) {
        const whole = (workflow.runs ?? []).every(id => {
          const item = from.runs.find(known => known.id === id) ?? workflow.left?.[id];
          return item ? run(item) !== undefined : everything;
        }) && (!workflow.planId || workflow.planId !== from.plan?.id || plan(from.plan));
        const first = stagesOf(workflow).findIndex(stage => stage.kind !== 'text');
        return whole || first < 0 ? Number.POSITIVE_INFINITY : first;
      }
    };
  }

  /** What waits for a person here, as offers of the kinds allowed. What a push or a deploy would target is asked of the Squad view. */
  async function offersNow(kinds: readonly ApprovalKind[], snapshot = squad.snapshot()): Promise<ObserveOffer[]> {
    if (!kinds.length) return [];
    const web = squad.delivery?.web;
    const pushes: Record<string, { target?: string; title: string } | undefined> = {};
    const deploys: Record<string, { repo: string; from: string; to?: string }[] | undefined> = {};
    for (const run of web && (kinds.includes('push') || kinds.includes('deploy')) ? snapshot.runs : []) {
      if (run.status === 'active' || !run.trees?.some(tree => tree.commit)) continue;
      const key = JSON.stringify(run.trees.map(tree => [tree.target, tree.commit, tree.merged, tree.pushed?.time, tree.deploy?.time]));
      let known = proposals.get(run.id);
      if (!known || known.key !== key || Date.now() - known.at > proposalMs) {
        known = { key, at: Date.now() };
        if (run.trees.some(tree => tree.commit && !tree.pushed)) known.push = await web!.pushTarget(run.id).catch(() => undefined);
        if (run.trees.some(tree => tree.pushed)) {
          try {
            known.deploys = web!.deployTargets(run.id);
          } catch {
            known.deploys = undefined;
          }
        }
        proposals.set(run.id, known);
      }
      pushes[run.id] = known.push;
      deploys[run.id] = known.deploys;
    }
    // The same source approve-all lists from (squad-approve-all.ts), with the push and deploy targets this window asked for.
    return observeOffers({ ...offerSourceOf(squad, snapshot), kinds, pushes, deploys });
  }

  /**
   * The kinds approve-all applies from the web: xdevAi.squad.approveAllKinds and what a person on the web may say yes to on this
   * computer, both read now. Empty turns the batch offer off.
   */
  const batchKindsNow = (): BatchKind[] => {
    const allowed = allowedKinds();
    return approveAllKinds(host.settings.get<unknown>('xdevAi.squad.approveAllKinds')).filter(kind => allowed.includes(kind));
  };

  /** What waits in one project, to make its list from: a yes to all there says nothing about another project. */
  function partOf(source: PendingSource, to: Routes, project: string): PendingSource {
    if (!to.folders) return source;
    const home = project === to.home.id, { workflow } = source, plan = source.plan as Snapshot['plan'];
    return {
      ...source, runs: source.runs.filter(run => to.run(run)?.id === project), plan: home && to.plan(plan) ? source.plan : undefined,
      workflow: !home || !workflow || workflow.approved.length < to.stages(workflow, { runs: source.runs, plan }) ? home ? workflow : undefined : { ...workflow, draft: undefined }
    };
  }

  /** What waits here with the project it is shown in. What is about a folder that is not sent is approved on this computer. */
  async function placedOffers(kinds: readonly ApprovalKind[], to: Routes): Promise<{ offer: ObserveOffer; project: string }[]> {
    const snapshot = squad.snapshot(), { workflow } = snapshot;
    return (await offersNow(kinds, snapshot)).flatMap(offer => {
      // Its findings are part of the seal: a yes given while they are worked out would be refused once they are in. Approve all waits for them too.
      if (offer.kind === 'plan' && snapshot.plan?.preflight === 'running') return [];
      const run = offer.run === undefined ? undefined : snapshot.runs.find(item => item.id === offer.run);
      const sent = offer.kind === 'plan' ? to.plan(snapshot.plan) : offer.kind === 'stage' ? workflow !== undefined && workflow.approved.length < to.stages(workflow, snapshot) : false;
      const project = run ? to.run(run) : sent ? to.home : undefined;
      return project ? [{ offer, project: project.id }] : [];
    });
  }

  /**
   * The offer of kind `all` of a project: what a batch carries out of the web's kinds, as the core lists it, with what it leaves out.
   * None when no kind is on or nothing is listed. A list that cannot be made (the core refuses two items with one ref) is no offer.
   */
  function batchOffer(to: Routes, project: string): { offer: ObserveAllOffer; list: PendingList } | undefined {
    const kinds = batchKindsNow();
    if (!kinds.length) return undefined;
    try {
      const list = pendingApprovals(partOf(squad.pendingSource(), to, project), kinds);
      if (!list.items.length) return undefined;
      const offer = allOffer({ kinds: list.snapshot.kinds, items: list.items, left: list.left });
      // Nothing fits in one web batch: there is no offer, and each single offer is still there.
      if (!offer.shown.items.length) return undefined;
      // What a yes is carried out against is what the offer showed and sealed: an item that went to `left` is not in the list that is kept.
      const shown = new Set(offer.shown.items.map(item => item.ref));
      const kept: PendingList = { ...list, snapshot: { ...list.snapshot, items: list.snapshot.items.filter(item => shown.has(item.ref)) }, items: list.items.filter(item => shown.has(item.ref)) };
      return { offer, list: kept };
    } catch {
      return undefined;
    }
  }

  /** The offers of the next pictures by their project, remembered as made by this window. */
  async function offersToSend(to: Routes): Promise<Map<string, (ObserveOffer | ObserveAllOffer)[]>> {
    const now = Date.now(), singles = await placedOffers(allowedKinds(), to), offers = new Map<string, (ObserveOffer | ObserveAllOffer)[]>();
    for (const { id: project } of to.projects) {
      const batch = batchOffer(to, project), own = singles.filter(item => item.project === project).map(item => item.offer);
      for (const offer of own) made.set(offer.id, { offer, project, at: now });
      // The list is kept with the offer: a yes on it is carried out against that list, put in the store when it is carried out, so it never expires while the offer is fresh.
      if (batch) made.set(batch.offer.id, { offer: batch.offer, project, at: now, list: batch.list });
      // First, so that the site's limit on offers in a picture never drops it.
      if (batch || own.length) offers.set(project, [...(batch ? [batch.offer] : []), ...own]);
    }
    for (const [id, item] of made) if (now - item.at > madeMs) made.delete(id);
    return offers;
  }

  /** The server to send to, or why nothing is sent. `lost`: it could be sent to, if a person chose the folders again. */
  async function connection(): Promise<Link | { reason: string; lost?: Link }> {
    if (ended) return { reason: 'This project is closed.' };
    // Before the setting: the daemon does not read the settings of a project that is not trusted.
    if (!host.workspace.trusted()) return { reason: `Trust this ${workspace} to send it to the operations web.` };
    if (!flag('enabled')) return { reason: 'Sending is turned off for this project (xdevAi.observe.enabled).' };
    if (!workspaceFolder()) return { reason: 'Open a folder: the operations web is sent a project.' };
    let base: string;
    try {
      base = observeAddress(setting('url', '')).base;
    } catch {
      return { reason: `No address is set. ${connectNow}.` };
    }
    const link = savedLink(await host.secrets.get(secretKey));
    if (!link || link.base !== base) return { reason: `No token is saved for this address. ${connectNow} and ${page ? 'sign in' : 'type the token'} there.` };
    if (agreed()?.base !== base) return { reason: `Sending this project to that address was not agreed to yet. ${connectNow}.` };
    if (isLost(base)) return { reason: `Which folders are sent is not known any more: the record of them on this computer is gone or damaged. ${page ? 'Press' : 'Run'} ${foldersPlace} to choose them again.`, lost: link };
    return link;
  }

  /** What a person chose of the folders, as it counts now. */
  const choice = () => JSON.stringify([record()?.folders?.map(({ path, sent, since }) => [path, sent, since]), agreed()?.folders]);

  /** Ends a sync under way when what it started with holds no longer: the person disconnected, took the trust back, shares no library, or chose other folders. */
  function mayGoOn(link: Link, chosen: string): void {
    const reason = ended ? 'This project is closed.' : !host.workspace.trusted() ? `This ${workspace} is not trusted any more.`
      : !flag('enabled') || agreed()?.base !== link.base ? 'This project is not sent to the operations web any more.' : !flag('library') ? 'The library is not shared any more.'
        : choice() !== chosen ? 'Other folders were chosen meanwhile.' : undefined;
    if (reason) throw new Error(`The sync stopped. ${reason}`);
  }

  /** The home project: the library, the workflow and the audit entries go there. */
  const project = async (): Promise<ProjectName> => (await routes()).home;

  /** A per-role setting of Squad, such as the model of each role; only short plain names are sent. */
  const roleSetting = (key: string): Record<string, string | undefined> => {
    const value = host.settings.get<Record<string, unknown>>(`xdevAi.squad.${key}`, {});
    return Object.fromEntries(Object.entries(value ?? {}).filter(([, item]) => typeof item === 'string' && /^[\w.:[\]-]{1,80}$/.test(item))) as Record<string, string>;
  };

  /** What the steps that work in this window are doing. A step of another window is sent by that window. */
  async function live(busyRuns: readonly string[]): Promise<ObserveLive[]> {
    const steps: ObserveLive[] = [];
    for (const id of busyRuns) {
      const activity = await squad.stepActivity(id).catch(() => undefined);
      if (activity?.source !== 'live' || !activity.since) continue;
      steps.push({
        run: id, step: activity.step, role: activity.role, since: activity.since, counts: activity.counts ?? { reads: 0, edits: 0, commands: 0, problems: 0 },
        items: activity.items.map(item => ({ n: item.n, kind: item.kind, text: item.text, time: item.time ?? Date.now() }))
      });
    }
    return steps;
  }

  /** Every folder that a text of this workspace can name, and whether its name may be sent: the other host of the computer may have sent it too. */
  function nameable(folders: readonly AskedFolder[]): { name: string; path: string; open: boolean }[] {
    const mine = agreed()?.folders, open = (folder: AskedFolder | undefined) => folder !== undefined && (folder === folders[0] || (folder.sent && (!mine || mine.includes(folder.path))));
    return [
      ...localFolders().map(({ name, path, key }) => ({ name, path, open: open(folders.find(folder => placesOfFolder(folder).includes(key))) })),
      ...folders.map(folder => ({ name: folder.name, path: folder.path, open: open(folder) }))
    ];
  }

  /**
   * The folders of this computer do not leave it: a title, a question or an error can name one. The library is sent as it is, since it comes back.
   * With `near`, a path from one folder to another that is not sent loses its name too, as people and agents write it: `../quarry/a.ts`.
   */
  let hiding: { key: string; hide(text: string): string } | undefined;
  function hide(folders: readonly AskedFolder[] | undefined = record()?.folders, near = true): (text: string) => string {
    const all = folders ? nameable(folders) : localFolders().map(({ name, path }) => ({ name, path, open: true }));
    const key = JSON.stringify([all, near, Math.floor(Date.now() / folderMs)]);
    if (hiding?.key === key) return hiding.hide;
    const open = all.filter(folder => folder.open), called = ({ name, path }: { name: string; path: string }) => [name, basename(path)];
    const known = new Set(open.flatMap(called).map(name => name.toLowerCase()));
    const names = (folder: typeof all[number]) => {
      const any = [...new Set(called(folder))].filter(name => !known.has(name.toLowerCase())), at = pathKey(folder.path);
      // A folder that is sent can have one of the same name in it, which a path from there means.
      const own = (name: string) => open.some(({ path }) => existsSync(join(path, name)) && pathKey(join(path, name)) !== at);
      return { any, start: [...any, ...open.map(({ path }) => relative(pathKey(path), at)).filter(path => path.includes(sep) && !path.startsWith('..'))].filter(name => !own(name)) };
    };
    // The name of a folder that is not sent stays here too.
    const own = all.map(folder => folder.open ? { path: folder.path, as: folder.name } : { path: folder.path, as: '<folder>', ...(near ? { names: names(folder) } : {}) });
    hiding = { key, hide: hideFolders([...own, { path: host.paths.dataFolder(), as: '<data>' }, { path: homedir(), as: '~' }]) };
    return hiding.hide;
  }

  /** An error in the audit log can name a folder that is not sent without its path, and a run in one by its title, its branch or its id. */
  function withoutNames(entries: AuditEntry[], to: Routes, runs: readonly RunRecord[]): AuditEntry[] {
    if (!to.folders || to.everything) return entries;
    const all = nameable(to.folders), known = new Set(all.filter(folder => folder.open).map(folder => folder.name.toLowerCase()));
    const names = all.filter(folder => !folder.open && !known.has(folder.name.toLowerCase())).map(folder => folder.name);
    const named = names.length ? new RegExp(`(?<![\\p{L}\\p{N}_-])(?:${names.map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?![\\p{L}\\p{N}_-])`, 'iu') : undefined;
    const sent = new Set(runs.filter(run => to.run(run)).map(run => run.id));
    // An error quotes a title, which may be cut there.
    const marks = runs.filter(run => !sent.has(run.id)).flatMap(run => [`“${runName(run).slice(0, 24)}`, run.id, ...(run.trees ?? []).map(tree => tree.branch)]);
    const about = ({ details }: AuditEntry) => [details?.runId, ...(Array.isArray(details?.runIds) ? details.runIds as unknown[] : [])].filter(id => typeof id === 'string');
    return entries.map(entry => !entry.error ? entry : named?.test(entry.error) ? { ...entry, error: 'It names a folder that is not sent.' }
      : about(entry).some(id => !sent.has(id as string)) || marks.some(mark => entry.error!.includes(mark)) ? { ...entry, error: 'It is about work that is not sent.' } : entry);
  }

  /** What the site was told last of each project: its runs and its workflow, by their ids. `toldAt` is the address of that site. */
  const toldOf = new Map<string, { project: ProjectName; ids: string[] }>();
  let toldAt: string | undefined;

  /** What each project is sent, home first. `last`: it is sent no more, but the site still waits for the answer to a yes there. */
  async function pictures(base: string): Promise<{ project: ProjectName; body: ObservePayload; last?: true }[]> {
    const snapshot = squad.snapshot(), { workflow, plan } = snapshot;
    const [view, all, to, source] = await Promise.all([parts.overview(), audit.read(100), routes(), sourceOf(base)]);
    // Where each run belongs is the same for both hosts of this computer, so that nothing comes and goes with the turn. What this one sends of it is less.
    const entries = withoutNames(all, to, snapshot.runs), places = to.folders ? placesOf(snapshot.runs, workflow, to.place) : undefined;
    const stages = workflow ? to.stages(workflow, snapshot) : 0, whole = stages === Number.POSITIVE_INFINITY;
    let report: string | undefined;
    let evidence: string | undefined;
    if (flag('documents') && workflow && whole) {
      try {
        report = squad.workflowReport();
      } catch {
        // No report yet: the stage results are sent without it.
      }
      try {
        evidence = squad.evidenceFile().markdown;
      } catch {
        // No evidence file yet: the other documents are sent without it.
      }
    }
    const steps = flag('activity') ? await live(snapshot.busyRuns) : [], offers = await offersToSend(to), hidden = hide(to.folders);
    const planned = to.plan(plan), kept = new Map<string, PlacedRun>([...Object.entries(workflow?.left ?? {}), ...snapshot.runs.map(run => [run.id, run] as const)]);
    const common = { extension: parts.version, source, overview: view, currentStep: (run: RunRecord) => squad.currentStep(run) };
    const answersOf = (project: string) => answers.filter(item => item.project === project).map(item => item.answer);
    const sending = to.projects.map(project => {
      const home = project.id === to.home.id, here = snapshot.runs.filter(run => to.place(run)?.id === project.id), runs = here.filter(run => to.run(run)), own = new Set(runs.map(run => run.id));
      // A run that is gone and that nobody knows the place of is of the home project, as the workflow is.
      const linked = workflow?.runs?.filter(id => { const run = kept.get(id), where = run ? to.place(run) : to.home; return where && (home || where.id === project.id); });
      const elsewhere = [...here.filter(run => !own.has(run.id)).map(run => run.id), ...(home && workflow && !planned && to.plan(plan, true) ? [workflow.id] : [])];
      return {
        project,
        body: mapTexts(observePayload({
          ...common, project, places, nameOf: path => to.folders && folderOf(path, to.folders)?.project.name, elsewhere, runs,
          // Another project that has a run of the workflow gets its name and stage only: its draft and its plan wait in one place.
          workflow: !workflow ? undefined : home ? { ...workflow, ...(linked ? { runs: linked } : {}), ...(planned ? {} : { planId: undefined }) }
            : linked?.length ? { ...workflow, runs: linked, draft: undefined, planId: undefined } : undefined,
          planTasks: home && planned ? plan?.jobs.length ?? 0 : 0,
          roleModels: roleSetting('workerModels'), roleEfforts: roleSetting('workerEfforts'), audit: home ? entries : [],
          live: steps.filter(step => own.has(step.run)),
          documents: home && workflow && flag('documents') ? observeDocuments({ ...workflow, approved: workflow.approved.slice(0, stages) }, report, evidence) : undefined,
          offers: offers.get(project.id), decided: answersOf(project.id)
        }), hidden)
      };
    });
    const over = [...toldOf].filter(([id]) => !to.projects.some(project => project.id === id) && answersOf(id).length).map(([id, { project, ids }]) => ({
      project, last: true as const, body: mapTexts(observePayload({ ...common, project, runs: [], elsewhere: ids, planTasks: 0, audit: [], decided: answersOf(id) }), hidden)
    }));
    return [...sending, ...over];
  }

  const linkKey = (link: Link) => `${link.base}\n${link.token}`;

  function senderFor(link: Link, project: string): ObserveSender {
    const key = linkKey(link);
    if (senderKey !== key) {
      senderKey = key;
      warned = false;
      senders.clear();
    }
    let sender = senders.get(project);
    if (!sender) {
      sender = new ObserveSender(async body => {
        const answer = await request(link, '/api/ingest', body);
        return { status: answer.status, error: typeof answer.data.error === 'string' ? answer.data.error.slice(0, 200) : undefined };
      });
      senders.set(project, sender);
    }
    return sender;
  }

  async function localLibrary(): Promise<Omit<LibraryLocal, 'artifacts'> & { artifacts: { name: string; hash: string; repos?: string[] }[] }> {
    const artifacts: { name: string; hash: string; repos?: string[] }[] = [];
    for (const artifact of await squad.artifacts?.list() ?? []) {
      // Spec digests stay on this machine: not sent, and so never removed on the server when one is removed here.
      if (isDigest(artifact)) continue;
      const key = `${artifact.id}:${artifact.version}:${artifact.updated}`;
      let hash = hashes.get(key);
      if (!hash) {
        const read = await squad.artifacts!.read(artifact.id).catch(() => undefined);
        if (!read) continue;
        hash = artifactHash(artifact.kind, artifact.description ?? '', read.content);
        hashes.set(key, hash);
      }
      artifacts.push({ name: artifact.name, hash, repos: artifact.repos });
    }
    return { skills: squad.customizations.read().skills, memory: squad.memory.read(), artifacts };
  }

  /** `head` is empty when the repository could not be read, so nothing was sent. */
  let knowledgeSent: { at: number; head: string; documents: number; kept?: boolean; error?: string } | undefined;

  /**
   * Sends the list of documents of the knowledge repository: paths and titles, no content. The server keeps the
   * list of the newest commit. A server that does not take it is not a failed sync, and neither is a repository
   * that could not be read: the status says so.
   */
  async function sendKnowledge(link: Link): Promise<void> {
    let found: { index: KnowledgeIndex } | undefined;
    try {
      found = await parts.knowledge?.();
    } catch (error) {
      knowledgeSent = { at: Date.now(), head: '', documents: 0, error: `The knowledge repository could not be read: ${error instanceof Error ? error.message : String(error)}`.slice(0, 500) };
      return;
    }
    if (!found) {
      knowledgeSent = undefined;
      return;
    }
    const hash = knowledgeHash(found.index);
    const saved = workspaceState.get<{ server: string; hash: string; at: number }>(knowledgeKey);
    if (saved?.server === link.base && saved.hash === hash && Date.now() - saved.at < knowledgeAgainMs) return;
    const report = { at: Date.now(), head: found.index.head, documents: found.index.total };
    try {
      const chosen = choice(), to = await routes(), where = to.home, index = { ...found.index, entries: found.index.entries.map(entry => ({ ...entry, title: redactSecrets(entry.title) })) };
      mayGoOn(link, chosen);
      const answer = await request(link, '/api/machine/knowledge', { v: 1, project: where, knowledge: mapTexts(index, hide(to.folders, false)) });
      if (answer.status !== 200) {
        knowledgeSent = { ...report, error: answer.status === 404 || answer.status === 403 ? 'This operations web does not take a knowledge list yet. Update the server.' : serverError(answer).message };
        return;
      }
      knowledgeSent = { ...report, kept: answer.data.kept === true };
      await workspaceState.update(knowledgeKey, { server: link.base, hash, at: report.at });
    } catch (error) {
      knowledgeSent = { ...report, error: error instanceof Error ? error.message : String(error) };
    }
  }

  /**
   * What this computer and the site last agreed on. `store`: where the notes of `base` are kept, and `stores` the notes of the places
   * before. `past`: for each memory folder, texts that the team had earlier, and `aside` the notes that had one of them here at the last sync.
   * `marked`: the state file has the mark of a shared library.
   */
  interface Agreed {
    server: string; project?: string; rev: number; restored?: number; base: LibraryBase; store?: string; stores?: Record<string, Record<string, string>>;
    past?: Record<string, Record<string, string[]>>; aside?: string[]; marked?: boolean;
  }

  /** What one pass of a sync moved. `copied` and `versioned`: texts of a teammate that this machine's replaced, by where they are kept. */
  interface Pass { sent: number; received: number; removed: number; conflicts: number; refused: string[]; skipped: string[]; copied: number; versioned: number; overtaken: number; earlier: number; left: { skills: number; notes: number; artifacts: number } }

  const hashOfNote = (note: MemoryNote | undefined) => note && noteHash(note);

  /**
   * One pass: takes teammates' changes, sends this machine's, and remembers what both now agree on. With `take`, notes that have an earlier
   * text here get the team's.
   */
  async function syncPass(link: Link, take = false): Promise<Pass> {
    const chosen = choice(), to = await routes(), where = to.home;
    mayGoOn(link, chosen);
    // Read before the site is asked: another window of this data folder may sync meanwhile, and its record would be newer than the answer.
    const saved = shared.get<Agreed>(libraryKey);
    const read = await request(link, `/api/machine/library?project=${where.id}`);
    if (read.status !== 200) throw serverError(read);
    const remote = libraryIndex(read.data);
    // With a memory folder, what `git pull` changed since the last sync.
    await squad.memory.reload();
    const documentsLost = !(await squad.artifacts?.readable() ?? true), local = await localLibrary();
    // Nothing waits from here until the skills are written: one that a person saves meanwhile would be lost.
    mayGoOn(link, chosen);
    // A server that lost its library, or came back from a backup, must not look like teammates who deleted everything: then nothing is
    // removed here. The number of changes alone does not tell: the others may have made more since the backup than this machine knew.
    // The library of another project, as when the repository moved to another address, is another library.
    const same = saved?.server === link.base && (saved.project ?? where.id) === where.id;
    const older = same && (remote.rev < saved.rev || (remote.restored ?? 0) !== (saved.restored ?? 0));
    const lost = !same || older;
    // What was agreed on about the notes is about the place they are kept in: a memory folder that was just turned on holds none of them yet.
    const store = squad.memory.store(), stores = lost ? {} : { ...saved.stores, [saved.store ?? store]: saved.base.memory };
    const before = lost ? emptyLibraryBase() : { ...saved.base, memory: { ...stores[store] } };
    // The same for this computer: a state file or a list of artifacts that was lost or damaged reads as empty, and nobody deleted anything.
    if (!lost && saved.marked && !squad.customizations.sharedBefore()) {
      before.skills = {};
      if (!store) before.memory = {};
    }
    if (documentsLost) before.artifacts = {};
    const here = new Set(local.memory.map(note => note.id)), there = new Map(remote.memory.map(note => [note.id, note]));
    const marks = squad.memory.marks();
    // The editor's storage that is used again after a folder: what it no longer holds left while it was not in use, unless a person deleted it.
    if (!lost && !store && saved.store) for (const id of Object.keys(before.memory)) if (!here.has(id) && marks.removed[id] === undefined) delete before.memory[id];
    const past: Record<string, string[]> = same ? { ...saved.past?.[store] } : {};
    const isPast = (id: string, hash: string) => hash !== before.memory[id] && !!past[id]?.includes(hash);
    const editOf = (id: string, hash: string) => marks.edited[id]?.find(({ to }) => to === hash);
    const away: Record<string, string | undefined> = {}, aside = new Set<string>();
    if (store) {
      // Files that left the memory folder by themselves, with a branch switch or a stash, are no deletion: until they are back, or the person
      // closes the line about them, these notes are left alone on both sides. A person who deleted another text than
      // the one that was agreed on, and did not come to it from there, did not see the team's.
      const gone = new Set(marks.gone);
      for (const id of new Set([...Object.keys(before.memory), ...there.keys()])) {
        if (here.has(id)) continue;
        const text = marks.removed[id];
        if (text !== undefined && [text, editOf(id, text)?.from].includes(before.memory[id])) continue;
        if (text === undefined && !marks.dismissed.includes(id) && (gone.has(id) || before.memory[id] !== undefined)) away[id] = before.memory[id];
        delete before.memory[id];
      }
      // Git also puts files back as they were: a text that both sides had earlier, and that nobody wrote here since, is no change, and the
      // file of a note that was deleted is no new note. A person who goes on from such a text did not see the team's: both are kept.
      for (const note of local.memory) {
        const hash = noteHash(note), edit = editOf(note.id, hash);
        if (hash === before.memory[note.id] || hash === hashOfNote(there.get(note.id))) continue;
        if (isPast(note.id, hash) && !edit) aside.add(note.id);
        else if (edit ? isPast(note.id, edit.from) : saved?.store === store && saved.aside?.includes(note.id)) delete before.memory[note.id];
      }
    }
    const planned = (notes: readonly MemoryNote[]) => notes.filter(note => !aside.has(note.id) && !Object.hasOwn(away, note.id));
    // An artifact that tells of a repository that is not sent stays here, and what the site has under its name is left alone. An evidence file of an
    // older version does not say which ones it tells of: only a text that the site has already goes on.
    const held = new Set(local.artifacts.filter(({ name, hash, repos }) => !to.repositories(repos ?? (isEvidenceName(name) && hash !== before.artifacts[name.toLowerCase()] ? undefined : []))).map(({ name }) => name.toLowerCase()));
    const open = <T extends { name: string }>(items: readonly T[]) => items.filter(({ name }) => !held.has(name.toLowerCase()));
    const plan = planLibrarySync({ ...local, memory: planned(local.memory), artifacts: open(local.artifacts) }, { ...remote, memory: planned(remote.memory), artifacts: open(remote.artifacts) }, before);
    // What the plan wants; an item that could not be saved here, or that the server did not take, is taken off below.
    const counts = planCounts(plan);
    counts.received = plan.skills.pulled + plan.skills.conflicts;
    // Every text this machine had during the sync. A person goes on working meanwhile, and a change made now starts from one of these.
    const had = new Set([
      ...plan.skills.merged.map(skill => libraryMark('skill', skill.name, skillHash(skill))), ...local.memory.map(note => libraryMark('note', note.id, noteHash(note))),
      ...local.artifacts.map(item => libraryMark('artifact', item.name.toLowerCase(), item.hash))
    ]);

    if (plan.skills.changed) await squad.customizations.replaceSkills(plan.skills.merged);
    const mine = new Map(local.memory.map(note => [note.id, noteHash(note)]));
    /** Whether a note is still as the plan saw it. One that was changed here meanwhile is left alone: the next sync sees both changes. */
    const sameNote = (id: string) => squad.memory.read().some(note => note.id === id && noteHash(note) === mine.get(id));
    // With a memory folder, a note the filter refuses is not written; the summary says how many and why.
    const refusedNotes: string[] = [];
    for (const note of plan.memory.pull.filter(item => mine.has(item.id))) {
      if (!sameNote(note.id)) continue;
      counts.received += await squad.memory.edit(note.id, { text: note.text, pinned: note.pinned }, false).then(() => {
        had.add(libraryMark('note', note.id, noteHash(note)));
        return 1;
      }, (error: unknown) => {
        if (error instanceof Error && error.message.startsWith(refusalStart)) refusedNotes.push(error.message);
        return 0;
      });
    }
    for (const id of plan.memory.removeLocal) if (sameNote(id)) await squad.memory.remove(id);
    // The person asked for the team's text of the notes that have an earlier one here.
    for (const id of take ? [...aside] : []) {
      if (!sameNote(id)) continue;
      const theirs = there.get(id);
      const done = await (theirs ? squad.memory.edit(id, { text: theirs.text, pinned: theirs.pinned }, false) : squad.memory.remove(id)).then(() => true, (error: unknown) => {
        if (error instanceof Error && error.message.startsWith(refusalStart)) refusedNotes.push(error.message);
        return false;
      });
      if (!done) continue;
      aside.delete(id);
      if (theirs) had.add(libraryMark('note', id, noteHash(theirs)));
      if (theirs) counts.received++;
      else counts.removed++;
    }
    // Pinned notes and new ones first, as far as there is room; the others are asked for again by the next sync.
    const news = plan.memory.pull.filter(note => !mine.has(note.id)).sort((x, y) => Number(y.pinned) - Number(x.pinned) || y.time - x.time), room = squad.memory.room();
    const notesLeft = Math.max(0, news.length - room);
    if (news.length > notesLeft) {
      counts.received += await squad.memory.merge(news.slice(0, room), reason => refusedNotes.push(reason));
      // One that a person deletes from now on was here.
      const came = new Map(news.map(note => [note.id, noteHash(note)]));
      for (const note of squad.memory.read()) if (came.get(note.id) === noteHash(note)) had.add(libraryMark('note', note.id, noteHash(note)));
    }
    const seen = new Map(local.artifacts.map(item => [item.name.toLowerCase(), item.hash]));
    /** Whether an artifact is still as the plan saw it, asked at the moment it is written over. */
    const sameArtifact = (name: string): StillThere => there => (there && artifactHash(there.kind, there.description, there.content)) === seen.get(name.toLowerCase());
    for (const name of plan.artifacts.removeLocal) await squad.artifacts?.remove(name, sameArtifact(name)).catch(() => undefined);
    /** A text of a note that the team had earlier. The last five are kept. */
    const passed = (id: string, hash: string) => {
      const texts = [...(past[id] ?? []).filter(text => text !== hash), hash].slice(-5);
      delete past[id];
      past[id] = texts;
    };
    /** Writes what was agreed on. Not when another window that ended meanwhile, with a newer answer of the same library, knows more than this one. */
    const remember = async (agreed: LibraryBase, at: LibraryIndex, back: boolean): Promise<boolean> => {
      const last = shared.get<Agreed>(libraryKey);
      if (last?.server === link.base && last.project === where.id && (last.restored ?? 0) === (at.restored ?? 0) && last.rev > at.rev && last.rev !== saved?.rev) return false;
      for (const [id, hash] of Object.entries(away)) if (hash !== undefined && !back) agreed.memory[id] = hash;
      const { '': editor = {}, ...folders } = stores;
      if (store) {
        // What the editor's storage still holds from before the folder: agreed on too, for the day the folder is turned off, also by a branch.
        for (const note of squad.memory.inEditor()) if (agreed.memory[note.id] === noteHash(note)) editor[note.id] ??= noteHash(note);
        for (const [id, hash] of Object.entries(stores[store] ?? {})) if (agreed.memory[id] !== hash) passed(id, hash);
        for (const [id, hash] of Object.entries(agreed.memory)) if (past[id]?.includes(hash)) past[id] = past[id].filter(text => text !== hash);
      }
      // Of the places the notes were kept in before, the last few: the editor's storage goes on from there when the folder is turned off.
      const others = Object.entries(folders).filter(([name]) => name !== store).slice(-3);
      const places = { ...(store && Object.keys(editor).length ? { '': editor } : {}), ...Object.fromEntries(others) };
      const texts = Object.entries(same ? saved.past ?? {} : {}).filter(([name]) => name !== store);
      if (store) texts.push([store, Object.fromEntries(Object.entries(past).filter(([, list]) => list.length).slice(-1_000))]);
      await squad.customizations.markShared();
      await shared.update(libraryKey, {
        server: link.base, project: where.id, rev: at.rev, ...(at.restored ? { restored: at.restored } : {}), base: agreed, store, marked: true,
        ...(Object.keys(places).length && !back ? { stores: places } : {}), ...(texts.length ? { past: Object.fromEntries(texts.slice(-3)) } : {}), ...(aside.size ? { aside: [...aside] } : {})
      } satisfies Agreed);
      return true;
    };
    /**
     * What came from the team is here now, whether or not the site can be reached for the rest. What is deleted here is not agreed on yet.
     * Not after a restore: the next pass then has to know again that the site went back.
     */
    const rememberTaken = async () => {
      if (older || !(plan.skills.changed || counts.received || counts.removed)) return;
      const taken = libraryBase(await localLibrary(), remote, before, had);
      for (const [part, names] of [['skills', plan.skills.remove], ['memory', plan.memory.remove], ['artifacts', plan.artifacts.remove]] as const) {
        const going = new Set(names.map(name => name.toLowerCase()));
        for (const [key, hash] of Object.entries(before[part])) if (going.has(key.toLowerCase())) taken[part][key] = hash;
      }
      await remember(taken, remote, false);
    };
    if (plan.artifacts.pull.length) await rememberTaken();
    // The newest ones first, as far as there is room: one that could not be saved here is not fetched.
    const age = (name: string) => remote.stamps?.get(libraryItem('artifact', name))?.updated ?? 0;
    let artifactsLeft = 0, artifactRoom = await squad.artifacts?.room() ?? 0;
    for (const item of [...plan.artifacts.pull].sort((x, y) => age(y.name) - age(x.name))) {
      if (!seen.has(item.name.toLowerCase()) && artifactRoom-- <= 0) {
        artifactsLeft++;
        continue;
      }
      // Half a character, in a name that a site of before cut: no address can hold it, and the other items go on.
      if (/\p{Surrogate}/u.test(item.name)) continue;
      mayGoOn(link, chosen);
      const got = await request(link, `/api/machine/artifact?project=${where.id}&name=${encodeURIComponent(item.name)}`);
      const content = (got.data.artifact as { content?: unknown } | undefined)?.content;
      mayGoOn(link, chosen);
      if (got.status !== 200 || typeof content !== 'string') continue;
      counts.received += await squad.artifacts?.save({ name: item.name, kind: item.kind, description: item.description, content }, item.by ?? 'Teammate', undefined, true, sameArtifact(item.name))
        .then(() => {
          had.add(libraryMark('artifact', item.name.toLowerCase(), artifactHash(item.kind, item.description, content)));
          return 1;
        }, () => 0) ?? 0;
    }

    // The server compares what it holds with what both sides last agreed on, so a teammate's change that this one replaces is kept as
    // a copy, also one that landed after the read above. A server that went back holds texts nobody changed, which are replaced without
    // a copy, except those that a teammate wrote since it was restored.
    const theirs = new Map([...remote.memory.map(note => [libraryItem('note', note.id), noteHash(note)] as const), ...remote.artifacts.map(item => [libraryItem('artifact', item.name), item.hash] as const)]);
    const base = (kind: 'note' | 'artifact', key: string) => {
      const item = libraryItem(kind, key), since = remote.restored !== undefined && (remote.stamps?.get(item)?.updated ?? 0) >= remote.restored;
      return { base: (!older ? before[kind === 'note' ? 'memory' : 'artifacts'][key] : since ? undefined : theirs.get(item)) ?? '' };
    };
    /** What is removed there, with the version this machine saw: one that a teammate changes meanwhile stays, and comes down with the next sync. */
    const removal = (kind: 'skill' | 'note' | 'artifact', keys: readonly string[]) => ({ remove: keys, ...(keys.length ? { removeVersions: keys.map(key => remote.stamps?.get(libraryItem(kind, key))?.version ?? 1) } : {}) });
    // Artifacts go in batches by size; skills and notes go with the first.
    const batches: { name: string; kind: string; description: string; content: string; base?: string }[][] = [[]];
    let size = 0;
    for (const name of plan.artifacts.upsert) {
      const artifact = await squad.artifacts?.read(name).catch(() => undefined);
      if (!artifact) continue;
      if (size && size + artifact.content.length > batchChars) {
        batches.push([]);
        size = 0;
      }
      const key = artifact.name.toLowerCase(), description = artifact.description ?? '';
      had.add(libraryMark('artifact', key, artifactHash(artifact.kind, description, artifact.content)));
      batches.at(-1)!.push({ name: artifact.name, kind: artifact.kind, description, content: artifact.content, ...base('artifact', key) });
      size += artifact.content.length;
    }
    let index = remote, overtaken = 0;
    const skipped: string[] = [], kept: { copy?: unknown }[] = [];
    /** The version this machine saw: a skill that a teammate changes meanwhile is not replaced there, and the next pass keeps both texts. */
    const seenSkill = (name: string) => remote.skills.some(skill => skill.name.toLowerCase() === name.toLowerCase()) ? remote.stamps?.get(libraryItem('skill', name))?.version ?? 1 : 0;
    const first = {
      skills: { upsert: plan.skills.upsert.map(skill => ({ ...skill, seen: seenSkill(skill.name) })), ...removal('skill', plan.skills.remove) },
      memory: { upsert: plan.memory.upsert.map(note => ({ ...note, ...base('note', note.id), ...(store && !editOf(note.id, noteHash(note)) ? { fromFile: true } : {}) })), ...removal('note', plan.memory.remove) }
    };
    const sending = counts.sent || plan.skills.remove.length || plan.memory.remove.length || plan.artifacts.remove.length;
    counts.sent = plan.skills.upsert.length + plan.memory.upsert.length + batches.flat().length;
    if (sending) await rememberTaken();
    for (const [at, batch] of (sending ? batches : []).entries()) {
      mayGoOn(link, chosen);
      const answer = await request(link, '/api/machine/library', {
        v: 1, project: where, ...(at === 0 ? first : {}), artifacts: { upsert: batch, ...removal('artifact', at === 0 ? plan.artifacts.remove : []) }
      });
      if (answer.status !== 200) throw serverError(answer);
      index = libraryIndex(answer.data);
      if (Array.isArray(answer.data.skipped)) skipped.push(...answer.data.skipped.filter((item): item is string => typeof item === 'string').map(item => item.slice(0, 100)));
      if (Array.isArray(answer.data.overtaken)) overtaken += answer.data.overtaken.length;
      // Texts of the memory folder that only the site knows as earlier ones: a commit of someone else, or a new clone.
      for (const item of Array.isArray(answer.data.earlier) ? answer.data.earlier as { key?: unknown }[] : []) {
        const note = plan.memory.upsert.find(({ id }) => id === item?.key);
        if (!note) continue;
        counts.sent--;
        aside.add(note.id);
        passed(note.id, noteHash(note));
      }
      if (Array.isArray(answer.data.stayed)) counts.removed = Math.max(0, counts.removed - answer.data.stayed.length);
      if (Array.isArray(answer.data.kept)) kept.push(...answer.data.kept.filter(item => item && typeof item === 'object') as { copy?: unknown }[]);
    }

    // What was agreed on when the sync began to send comes first: an item that this machine took, and that a teammate removes or changes
    // before the answer, is then the teammate's to decide. A server that went back meanwhile says nothing about what teammates removed.
    const now = await localLibrary(), back = index.rev < remote.rev || index.restored !== remote.restored;
    const agreed = back ? libraryBase(now, index) : libraryBase(now, index, libraryBase(now, remote, before, had), had);
    if (await remember(agreed, index, back)) {
      await squad.memory.settle(marks, agreed.memory, Object.keys(away));
    }
    const changedHere = plan.skills.changed || counts.received || plan.memory.removeLocal.length || plan.artifacts.removeLocal.length;
    if (plan.skills.changed) await squad.delivery?.skillsChanged?.();
    else if (changedHere) await squad.delivery?.refresh?.();
    const copied = kept.filter(item => typeof item.copy === 'string').length;
    return {
      sent: Math.max(0, counts.sent - skipped.length - overtaken), overtaken, received: counts.received, removed: counts.removed, conflicts: plan.skills.conflicts, earlier: aside.size,
      refused: refusedNotes, skipped, copied, versioned: kept.length - copied + plan.skills.uncopied, left: { skills: plan.skills.left.length, notes: notesLeft, artifacts: artifactsLeft }
    };
  }

  /** One sync of the library: a pass, and a second one when it left copies on the server or came after a teammate's skill, so that both texts are here at once. */
  async function syncLibraryWith(link: Link, take: boolean): Promise<Record<string, unknown>> {
    const done = await syncPass(link, take);
    if (done.copied || done.overtaken) {
      // The first pass is done whatever happens to this one; what it did not bring comes with the next round.
      const more = await syncPass(link).catch(() => { lastLibrary = 0; return undefined; });
      if (more) {
        for (const key of ['sent', 'received', 'removed', 'conflicts', 'copied', 'versioned'] as const) done[key] += more[key];
        done.refused = more.refused;
        done.left = more.left;
        done.skipped = [...new Set([...done.skipped, ...more.skipped])];
        done.overtaken = more.overtaken;
        done.earlier = more.earlier;
      }
      if (done.overtaken) lastLibrary = 0;
    }
    const { sent, received, removed, conflicts, refused, skipped, copied, versioned, overtaken, earlier, left } = done;
    const some = (count: number, what: string) => count ? [`${count} ${what}${count === 1 ? '' : 's'}`] : [];
    const leftOut = [...some(left.skills, 'skill'), ...some(left.notes, 'note'), ...some(left.artifacts, 'document')].join(', ').replace(/, ([^,]*)$/, ' and $1');
    const counts = { sent, received, removed, conflicts, ...(copied + versioned ? { kept: copied + versioned } : {}) };
    const summary = sent + received + removed + versioned + overtaken + earlier === 0 && !refused.length && !skipped.length && !leftOut ? 'In step with the operations web'
      : [`${sent} sent`, `${received} received`, removed ? `${removed} removed` : '',
        conflicts ? `${conflicts} skill conflict${conflicts === 1 ? '' : 's'} kept as “(sync copy)”` : '',
        copied ? `${copied} changed on both sides: the teammate’s text is kept as a copy` : '',
        versioned ? `${versioned} changed on both sides: the teammate’s text is among the earlier versions on the operations web` : '',
        overtaken ? `${overtaken} skill${overtaken === 1 ? '' : 's'} a teammate changed at the same moment: the next sync goes on` : '',
        earlier ? `${earlier} note${earlier === 1 ? ' has' : 's have'} an earlier text here, as after a branch switch or a stash, and ${earlier === 1 ? 'is left as it is' : 'are left as they are'}` : '',
        leftOut ? `${leftOut} of the team do${left.skills + left.notes + left.artifacts === 1 ? 'es' : ''} not fit here: a project keeps at most ${skillLimit} skills, ${noteLimit} notes and ${artifactLimit} documents on a computer` : '',
        refusedSummary(refused) ?? '',
        skipped.length ? `not taken by the server: ${skipped.slice(0, 5).join(', ')}` : ''].filter(Boolean).join(' · ');
    if (sent + received + removed) void audit.record('team', 'observe_library_sync', true, counts);
    library = { time: Date.now(), summary };
    await sendKnowledge(link);
    return { ...counts, ...(refused.length ? { memoryRefused: refused.length } : {}), ...(skipped.length ? { skipped } : {}), ...(earlier ? { earlierTexts: earlier } : {}), summary };
  }

  async function syncLibrary(link: Link, take = false): Promise<Record<string, unknown>> {
    // One that is under way was not asked to take the team's texts, or it began with other folders.
    while (syncing && (take || syncingWith !== choice())) await syncing.catch(() => undefined);
    lastLibrary = Date.now();
    syncingWith = choice();
    syncing ??= syncLibraryWith(link, take).catch((error: unknown) => {
      if (syncingWith !== choice()) lastLibrary = 0;
      library = { time: Date.now(), summary: library?.summary ?? '', error: error instanceof Error ? error.message : String(error) };
      throw error;
    }).finally(() => { syncing = undefined; });
    return syncing;
  }

  /** The other host of this computer that sends this project now, as it was at the last look. */
  let sentBy: string | undefined;
  const elsewhere = async (link: Link): Promise<boolean> => {
    // A host whose token is refused sends nothing until it connects again: it leaves the turn to the other one.
    if (refused(link)) {
      parts.turn?.release();
      sentBy = await parts.turn?.look();
      return false;
    }
    sentBy = await parts.turn?.other();
    return sentBy !== undefined;
  };
  const refused = (link: Link) => senderKey === linkKey(link) && [...senders.values()].some(sender => sender.rejected);
  const sentElsewhere = () => `${sentBy} on this computer sends this project now. ${page ? 'This page' : 'This window'} goes on when that one stops.`;

  /** One round: sends the picture, and syncs the library when its turn has come. With `force`, a problem is thrown. */
  async function round(force = false): Promise<{ result: ObserveResult; library?: Record<string, unknown> }> {
    const link = await connection();
    if ('reason' in link) {
      parts.turn?.release();
      if (link.lost) tellLost(link.reason);
      if (force) throw new Error(link.reason);
      return { result: 'waiting' };
    }
    keepRecord(link.base);
    if (await elsewhere(link)) {
      if (force) throw new Error(sentElsewhere());
      return { result: 'waiting' };
    }
    if (toldAt !== link.base) {
      // What was told, and an answer that did not arrive, is between this computer and that site.
      toldOf.clear();
      answers = [];
      toldAt = link.base;
    }
    const chosen = choice(), sending = await pictures(link.base);
    // The project may have been closed or disconnected, or its trust taken back, while its picture was put together.
    const now = await connection();
    if ('reason' in now || linkKey(now) !== linkKey(link)) return { result: 'waiting' };
    // Or a person chose other folders: a picture of the ones of before is not sent.
    if (choice() !== chosen) return round(force);
    sentTo = sending.filter(item => !item.last).map(item => item.project);
    for (const id of senders.keys()) if (!sending.some(({ project }) => project.id === id)) senders.delete(id);
    // An answer about a project of which the site was told nothing has nowhere to go.
    answers = answers.filter(item => sending.some(({ project }) => project.id === item.project));
    // Side by side: each has its own retry, and a site that does not answer holds each up for as long.
    const results = await Promise.all(sending.map(({ project, body }) => senderFor(link, project.id).send(body, force)));
    // Of this round: another one may end while this one waits for the library. What went wrong with another project than home is said beside it.
    const result = results.includes('rejected') ? 'rejected' : results[0] === 'unchanged' && results.includes('sent') ? 'sent' : results[0];
    lastResult = result;
    for (const [at, { project, body, last }] of sending.entries()) {
      if (!last && (results[at] === 'sent' || results[at] === 'unchanged')) toldOf.set(project.id, { project, ids: [...body.runs.map(run => run.id), ...(body.workflow ? [body.workflow.id] : []), ...(body.elsewhere ?? [])] });
    }
    if (result === 'rejected') parts.turn?.release();
    // The answers to decisions that this picture carried are with the server now.
    const told = new Set(sending.flatMap(({ body }, at) => results[at] === 'sent' ? (body.decided ?? []).map(item => item.id) : []));
    if (told.size) answers = answers.filter(item => !told.has(item.answer.id));
    if (result === 'rejected' && !warned) {
      warned = true;
      const connect = 'Connect Again';
      void Promise.resolve(say('warning', `The operations web at ${link.base} no longer accepts this machine’s token. Nothing is sent until you connect again.`, connect))
        .then(choice => choice === connect ? host.commands.observe('connect') : undefined).then(undefined, () => undefined);
    }
    if (force && result === 'failed') throw new Error(homeSender()?.lastError ?? 'The operations web could not be reached.');
    if (force && result === 'rejected') throw new Error(`The operations web did not accept the token. ${connectNow}.`);
    let synced: Record<string, unknown> | undefined;
    if (flag('library') && result !== 'rejected' && (force || Date.now() - lastLibrary >= libraryMs)) {
      synced = await syncLibrary(link).catch(error => {
        if (force) throw error;
        return undefined;
      });
    }
    return { result, ...(synced ? { library: synced } : {}) };
  }

  /** What a look compares, cheap to build: the state and use of every step, the workflow's stage, and a plan that waits. */
  function glance(): string {
    const { runs, busyRuns, workflow, plan } = squad.snapshot();
    return JSON.stringify([
      busyRuns, runs.map(run => [run.id, run.status, run.finished, run.steps.map(step => [step.status, step.attempts, step.costUsd, step.tokens, step.question])]),
      workflow ? [workflow.id, workflow.approved.length, Boolean(workflow.draft), workflow.planId] : null, plan?.id,
      // The other host may have asked the person which folders are sent.
      record()?.folders, agreed()?.folders
    ]);
  }

  /**
   * Renews the turn, or looks whether the other host still has it: a round may be up to an hour away. The host that waited sends
   * at the next look once the other one is gone.
   */
  let turnAt = 0;
  async function keepTurn(): Promise<void> {
    turnAt = Date.now();
    busy = true;
    try {
      const waited = sentBy !== undefined;
      const link = await connection();
      if ('reason' in link) {
        parts.turn?.release();
        sentBy = undefined;
      } else if (!await elsewhere(link) && waited) lastRound = 0;
    } finally {
      busy = false;
      tell();
    }
  }

  async function loop(): Promise<void> {
    if (busy && parts.turn && Date.now() - turnAt >= turnRenewMs) {
      // A round that takes long keeps its turn: the other host would sync beside it.
      turnAt = Date.now();
      void parts.turn.renew();
    }
    if (busy || !flag('enabled')) return;
    if (parts.turn && Date.now() - turnAt >= turnRenewMs) await keepTurn();
    // A change is sent at once. While a step works and its log is sent, a round every two seconds; otherwise one per interval.
    const now = glance() + offerGlance(), changed = now !== glanced, waited = Date.now() - lastRound;
    const watching = flag('activity') && squad.snapshot().busyRuns.length > 0;
    if (!changed && !(watching && waited >= logMs) && waited < interval()) return;
    glanced = now;
    busy = true;
    lastRound = Date.now();
    try {
      const { result } = await round();
      if (result === 'sent' || result === 'unchanged') await tellFolders();
    } catch {
      // Kept for the status; the next round tries again.
    } finally {
      busy = false;
      tell();
    }
  }

  /** Whether a folder is or holds a git repository; a folder of documents only has no runs to ask about. */
  async function hasRepository(path: string): Promise<boolean> {
    const last = repositories.get(path);
    if (last && Date.now() - last.time < folderMs) return last.found;
    const found = (await workspaceRepositories([{ name: '', label: '', path }], inner => gitIn(inner, 10_000)(['rev-parse', '--show-toplevel']).then(() => true, () => false), 4, 1)).length > 0;
    repositories.set(path, { time: Date.now(), found });
    return found;
  }

  /** Whether something of this workspace was sent to that address before. */
  const sentBefore = (base: string) => agreed()?.base === base || record(base) !== undefined || shared.get<{ server?: string }>(libraryKey)?.server === base;

  const mostText = (names: readonly string[]) => names.length ? `Not sent, as at most ${foldersMost} folders of a workspace are: ${names.join(', ')}.` : '';

  /** The team library takes the list of the knowledge repository along, also when its folder is not sent. Its name, when that is so. */
  function knowledgeUnsent(folders: readonly AskedFolder[], sends: (folder: AskedFolder) => boolean): string | undefined {
    const root = chosenKnowledge(host)?.root, folder = root && folders.find(item => placesOfFolder(item).includes(pathKey(root)));
    return folder && !sends(folder) ? namesOf(folder)[0] : undefined;
  }
  const knowledgeText = (name: string | undefined) => name ? `The team library sends the address of ${name}, the knowledge repository, and the paths and titles of its documents.` : '';

  /** What a person agrees to of the folders; empty with only one. */
  function foldersText(answer: readonly AskedFolder[], over: readonly AskedFolder[], before: boolean, library: boolean): string {
    const [home, ...others] = answer, called = (folder: AskedFolder) => folder.project.name === folder.name ? folder.name : `${folder.name} (project ${folder.project.name})`;
    const sent = others.filter(folder => folder.sent), not = others.filter(folder => !folder.sent).flatMap(namesOf), late = before ? sent.filter(folder => folder.since === undefined).map(folder => folder.name) : [];
    const beside = [home, ...sent].flatMap(folder => namesOf(folder).slice(1).map(name => `${name} is in the git repository of ${namesOf(folder)[0]}, so it is sent with it.`));
    return !others.length && !beside.length && !over.length ? '' : [
      sent.length ? `Folders that are sent, each as its own project: ${[home, ...sent].map(called).join(', ')}. The workflow with its documents, the library and the audit log go to ${home.name}.` : `Only the folder ${home.name} is sent.`,
      late.length ? `Runs in ${late.join(', ')} that started before now go to ${home.name}.` : '',
      not.length ? `Not sent: ${not.join(', ')}. A run or a plan that works in one of them is not sent either.` : '',
      mostText(over.flatMap(namesOf)), ...beside, library ? knowledgeText(knowledgeUnsent(answer, folder => folder.sent)) : ''
    ].filter(Boolean).join(' ');
  }

  /**
   * Asks which folders are sent beside the home one, each as its own project; undefined when cancelled. Nothing is asked with one folder,
   * but it is recorded too: a folder that is added later is then not sent without a yes. `library`: whether the team library is shared.
   */
  async function askFolders(base: string, library: boolean): Promise<{ answer: AskedFolder[]; text: string } | undefined> {
    const { folders: [home, ...others], asked, choices, over } = await standing(base), before = sentBefore(base), root = chosenKnowledge(host)?.root;
    const items = await Promise.all(choices.map(async folder => {
      const [name, ...beside] = namesOf(folder), same = folder.project.id === home.project.id, documents = root !== undefined && placesOfFolder(folder).includes(pathKey(root));
      const remote = same || Boolean((await gitIn(folder.path, 10_000)(['remote', 'get-url', 'origin']).catch(() => '')).trim());
      return {
        key: folder.path, label: name, description: folder.project.name === name ? undefined : folder.project.name,
        detail: [
          // What was sent before folders were chosen is in the home project and stays there.
          same ? `The same project as ${home.name}.` : before && folder.since === undefined ? `Runs from now on go to a project of their own, earlier ones to ${home.name}.` : 'Its runs go to a project of their own.',
          beside.length ? `So do those of what else is open in the same git repository: ${beside.join(', ')}.` : '',
          remote ? '' : `It has no git remote, so a teammate’s folder that is also named ${name} is the same project.`,
          documents && library ? 'It is the knowledge repository: the team library sends its address, and the paths and titles of its documents, also when it is not picked.' : ''
        ].filter(Boolean).join(' '),
        picked: asked.has(folder.path) ? folder.sent : !documents
      };
    }));
    const picked = !items.length ? [] : await ui.pickMany(items, { title: `${namesOf(home)[0]} is sent. Which other folders are sent too?`, keepOpen: true });
    if (!picked) return undefined;
    // A folder that left the workspace stays as it was, with its runs.
    const answer = [home, ...choices.map(folder => ({ ...folder, name: namesOf(folder)[0], sent: picked.some(item => item.key === folder.path) })), ...others.filter(folder => asked.has(folder.path) && !choices.includes(folder))];
    return { answer, text: foldersText(answer, over, before, library) };
  }

  /** Writes the answer into the record as it is by now. Returns what this host may send of it beside the home folder, and the folders that nobody had said yes to before. */
  async function saveFolders(base: string, answer: readonly AskedFolder[]): Promise<{ folders: AskedFolder[]; mine: string[]; fresh: AskedFolder[] }> {
    const now = record(base), kept = now?.folders ?? ownRecord(base)?.folders, home = kept?.[0], said = new Map(answer.map(folder => [folder.path, folder.sent]));
    // Both hosts may ask at once: what the other one made the home project goes without saying there, and was said no to here.
    if (home && said.get(home.path) === false) throw new Error(`${home.name} became the first project meanwhile, on the other side of this computer, and that one is always sent. Choose the folders again.`);
    const folders = mergeFolders(kept, answer, sentBefore(base) ? Date.now() : 0);
    await folderStore.update(foldersKey(base), { source: now?.source ?? randomBytes(8).toString('hex'), folders } satisfies FolderRecord);
    return {
      folders, mine: folders.slice(1).filter(folder => folder.sent && said.get(folder.path)).map(folder => folder.path),
      fresh: folders.slice(1).filter(folder => folder.sent && !kept?.find(item => item.path === folder.path)?.sent)
    };
  }

  const listed = (names: readonly string[]) => names.length < 2 ? `${names.join('')} is` : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]} are`;

  /** Of the folders that this host sends: those of which the last picture arrived, and why the others are not sent. */
  function outcome(folders: readonly AskedFolder[]): { arrived: string[]; problems: string } {
    const all = folders.filter(folder => sendsFolder(folder, folders)).map(folder => ({ name: folder.name, error: senders.get(folder.project.id)?.lastError }));
    return { arrived: all.filter(({ error }) => !error).map(({ name }) => name), problems: all.flatMap(({ name, error }) => error ? [` ${name} is not sent: ${error}`] : []).join('') };
  }

  /** The button **Folders…**: the same question as in Connect, for a project that is connected. Also when what was chosen is not known any more. */
  async function chooseFolders(): Promise<void> {
    const found = await connection(), link = 'reason' in found ? found.lost : found;
    if (!link) throw new Error((found as { reason: string }).reason);
    const asked = await askFolders(link.base, flag('library'));
    if (!asked || ended) return;
    if (!asked.text && link === found) {
      void say('info', `This ${workspace} has no other folder with a git repository.`);
      return;
    }
    const send = 'Send These Folders';
    const picked = await ui.notify('warning', `Send these folders to ${link.base}?`, {
      modal: true, detail: `${asked.text || `Only the folder ${asked.answer[0].name} is sent.`}

What was agreed to when connecting goes for each of them. What was sent before stays where it is.`, buttons: [send]
    });
    if (picked !== send || ended || agreed()?.base !== link.base) return;
    const { folders, mine, fresh } = await saveFolders(link.base, asked.answer), before = agreed();
    if (before?.base !== link.base) return;
    await workspaceState.update(consentKey, { ...before, folders: mine, record: record(link.base) } satisfies Consent);
    lostTold = false;
    void audit.record('user', 'observe_folders', true, { url: link.base, sent: folders.filter(folder => folder.sent).length, notSent: folders.filter(folder => !folder.sent).length });
    lastRound = Date.now();
    if (await elsewhere(link)) {
      parts.changed?.();
      void say('info', `Your choice is saved. ${sentElsewhere()}${fresh.length ? ` That one sends ${fresh.map(folder => folder.name).join(', ')} only after a yes in Folders… there too.` : ''}`);
      return;
    }
    await round(true).finally(tell);
    parts.changed?.();
    const { arrived, problems } = outcome(folders);
    void say('info', `${listed(arrived)} sent to ${link.base}.${problems}`);
  }

  /** A notice with the button **Folders…**. */
  function offerFolders(level: NotifyLevel, text: string): void {
    const button = 'Folders…';
    void Promise.resolve(say(level, text, button)).then(choice => choice === button ? host.commands.observe('folders') : undefined).then(undefined, () => undefined);
  }

  /** Says once that nothing is sent, since nothing says any more which folders are. */
  let lostTold = false;
  function tellLost(reason: string): void {
    if (lostTold) return;
    lostTold = true;
    offerFolders('warning', `Nothing is sent to the operations web. ${reason}`);
  }

  /** Says once of each folder that nobody chose whether it is sent. */
  async function tellFolders(): Promise<void> {
    const link = await connection();
    if ('reason' in link) return;
    const { asked, chosen, choices, over } = await standing(link.base), before = workspaceState.get<string[]>(foldersToldKey) ?? [];
    const fresh = (folders: readonly AskedFolder[]) => folders.filter(folder => !asked.has(folder.path) && !before.includes(folder.path));
    const open = fresh(chosen ? choices : [...choices, ...over]), late = chosen ? fresh(over) : [];
    if (!(open.length || late.length) || ended) return;
    await workspaceState.update(foldersToldKey, [...before, ...[...open, ...late].map(folder => folder.path)].slice(-200));
    const names = open.flatMap(namesOf);
    if (names.length) {
      offerFolders('info', chosen ? `${listed(names)} not sent to the operations web: nobody chose ${names.length > 1 ? 'them' : 'it'} yet.`
        : `Runs in ${names.join(', ')} go to the operations web under the project ${(await project()).name}. Each folder can be its own project there, or not be sent.`);
    }
    if (late.length) void say('info', `${listed(late.flatMap(namesOf))} not sent to the operations web: at most ${foldersMost} folders of a workspace are.`);
  }

  /** Has the view drawn again when what it shows changed; the time of the last picture alone does not count. */
  let told = '';
  function tell(): void {
    const now = JSON.stringify([lastResult, sentBy, lostTold, [...senders.values()].map(sender => sender.lastError), library?.summary, library?.error]);
    if (now === told || ended) return;
    told = now;
    parts.changed?.();
  }

  /** With approvals on, what changes an offer and is not in a glance: the commits of finished runs, the draft, and the plan's tasks and the check of its setup. */
  function offerGlance(): string {
    if (!allowedKinds().length) return '';
    const { runs, workflow, plan } = squad.snapshot();
    return JSON.stringify([runs.map(run => (run.trees ?? []).map(tree => [tree.commit, tree.merged, tree.pushed?.time, tree.deploy?.time])), workflow?.draft?.length, plan?.jobs.length, plan?.preflight, allowedKinds(), implementCommands(), squad.defaultBudget?.(),
      host.settings.get<unknown>('xdevAi.squad.approveAllKinds')]);
  }

  /** Asks for decisions while this window has offers that a person may still say yes to: every three seconds, or as the server says. */
  async function askLoop(): Promise<void> {
    askTicks++;
    if (asking || askTicks < askEvery || Date.now() < askAgainAt || !flag('enabled')) return;
    const now = Date.now();
    if (![...made.values()].some(item => now - item.at <= decisionMs)) return;
    askTicks = 0;
    asking = true;
    try {
      await askDecisions();
    } catch {
      // The next ask tries again.
    } finally {
      asking = false;
    }
  }

  async function askDecisions(): Promise<void> {
    const link = await connection();
    // Offers are made by the host that sends; a yes to one of them is for that host.
    if ('reason' in link || refused(link) || await elsewhere(link)) return;
    const now = Date.now(), source = record(link.base)?.source;
    const projects = [...new Set([...made.values()].filter(item => now - item.at <= decisionMs).map(item => item.project))];
    const asked = await Promise.all(projects.map(async project =>
      ({ project, answer: await request(link, `/api/machine/decisions?project=${project}${source ? `&source=${source}` : ''}`).catch(() => undefined) })));
    // An operations web from before approvals: nothing to ask for, and it keeps working with what is sent.
    if (asked.some(({ answer }) => answer?.status === 404)) {
      askAgainAt = Date.now() + oldServerMs;
      return;
    }
    for (const { project, answer } of asked) {
      if (answer?.status !== 200) continue;
      const next = Number(answer.data.next);
      askEvery = Number.isFinite(next) ? Math.min(60, Math.max(3, Math.round(next))) : 3;
      for (const decision of readDecisions(answer.data.decisions, project)) {
        // Closed, disconnected, or its trust taken back, while the site was asked: nothing is started in it any more.
        if ('reason' in await connection()) return;
        await carryOut(decision);
      }
    }
  }

  /** Writes what was done with a decision: its answer goes with the next picture, which is sent at the next look. */
  function answerDecision(decision: Decision, ok: boolean, message: string, offer?: ObserveOffer, error?: unknown, written = false): void {
    const text = hide()(redactSecrets(message.replace(/\s+/g, ' ').trim())).slice(0, 200);
    answers = [...answers.filter(item => item.answer.id !== decision.id), { project: decision.project, answer: { id: decision.id, ok, message: text } }].slice(-50);
    // Once the core ran, its entries (`approve_all` and one per item) are the record: no entry of this one is added to them.
    if (!written) {
      void audit.record('web', `web_${decision.kind}`, ok, {
        decision: decision.id, offer: decision.offer, by: decision.by, user: decision.user, ...(offer ? { [offer.run ? 'runId' : offer.workflow ? 'workflowId' : 'planId']: offerSubject(offer) } : {}),
        ...(decision.unchecked ? { unchecked: true } : {}), ...(ok ? {} : { refused: text })
      }, error);
    }
    glanced = '';
  }

  /**
   * Carries out a yes from the web, after checking, in this order: approvals are on here for this kind; this window
   * made the offer; its seal fits what waits now; the yes is at most ten minutes old by the server's count; it was not
   * carried out before. Then it calls what the button in VS Code calls, so every refusal of VS Code holds too.
   */
  async function carryOut(decision: Decision): Promise<void> {
    if (inFlight.has(decision.id) || answers.some(item => item.answer.id === decision.id)) return;
    inFlight.add(decision.id);
    const refuse = (message: string, offer?: ObserveOffer) => {
      answerDecision(decision, false, message, offer);
      void say('warning', `A yes on the operations web by ${decision.by} was not carried out: ${message}`);
    };
    try {
      // A yes on the batch offer is the one way to approve several items with one decision, and it goes through the core.
      if (decision.kind === 'all') return await carryOutAll(decision, refuse);
      if (!allowedKinds().includes(decision.kind)) {
        return refuse(flag('approvals') ? `This computer does not take a yes for “${decision.kind}” from the web.` : 'Approvals from the web are off on this computer.');
      }
      const mine = made.get(decision.offer)?.offer;
      if (!mine || mine.kind === 'all' || mine.kind !== decision.kind) return refuse('This computer did not offer this.');
      const now = (await placedOffers([decision.kind], await routes())).find(({ offer }) => offer.id === decision.offer)?.offer;
      if (!now || now.seal !== decision.seal || mine.seal !== decision.seal) return refuse('What was approved changed on this computer after it was shown. Nothing was done.', mine);
      if (!(decision.age <= decisionMs)) return refuse('The yes is older than ten minutes. Nothing was done.', mine);
      const done = workspaceState.get<string[]>(decidedKey) ?? [];
      if (done.includes(decision.id)) return refuse('This yes was carried out before.', mine);
      if ((now.kind === 'merge' || now.kind === 'push') && (now.check?.state === 'unchecked' || now.check?.state === 'failed') && !decision.unchecked) {
        return refuse('This run is not checked, and the yes did not say to go ahead anyway.', mine);
      }
      // Kept before it is carried out: a window that stops halfway never carries it out a second time.
      await workspaceState.update(decidedKey, [...done, decision.id].slice(-200));
      const what = whatOf(now);
      try {
        const result = await execute(now, decision);
        answerDecision(decision, true, result, now);
        void say('info', `Approved on the operations web by ${decision.by}: ${what}. ${result}`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        answerDecision(decision, false, message, now, error);
        void say('warning', `Approved on the operations web by ${decision.by}: ${what}. It was not done: ${message}`);
      }
    } finally {
      inFlight.delete(decision.id);
    }
  }

  /**
   * A yes on the batch offer. Checks, in this order: a kind of approve-all is on for the web here; this window made that offer
   * with this seal; the yes is at most ten minutes old; it was not carried out before; it names refs. Then the list the offer
   * was made from is kept as a snapshot and `approveBatch` carries out the refs, each through the method its own button calls,
   * after it applies every rule of the list again on what waits now. The core writes the `approve_all` entry and one entry per
   * item, so the answer adds none. A ref that is not in the list refuses the whole decision, in the core, with nothing done.
   */
  async function carryOutAll(decision: Decision, refuse: (message: string) => void): Promise<void> {
    if (!batchKindsNow().length) {
      return refuse(flag('approvals') ? 'Approve all is off on this computer: xdevAi.squad.approveAllKinds and the kinds a person on the web may approve here have nothing in common.'
        : 'Approvals from the web are off on this computer.');
    }
    const mine = made.get(decision.offer);
    if (!mine?.list || mine.offer.kind !== 'all') return refuse('This computer did not offer this.');
    if (mine.offer.seal !== decision.seal) return refuse('What was approved changed on this computer after it was shown. Nothing was done.');
    if (!(decision.age <= decisionMs)) return refuse('The yes is older than ten minutes. Nothing was done.');
    const done = workspaceState.get<string[]>(decidedKey) ?? [];
    if (done.includes(decision.id)) return refuse('This yes was carried out before.');
    const refs = decision.refs;
    if (!refs?.length) return refuse('The yes names no items to approve. Nothing was done.');
    // As a whole, before the core: a ref the offer did not show (one that went to `left`, or any other) is not carried out.
    const shownRefs = new Set(mine.offer.shown.items.map(item => item.ref));
    if (refs.some(ref => !shownRefs.has(ref))) return refuse('This computer did not offer this. Nothing was done.');
    // Kept before it is carried out: a window that stops halfway never carries it out a second time.
    await workspaceState.update(decidedKey, [...done, decision.id].slice(-200));
    const items = mine.list.snapshot.items;
    const by = webBy(decision.by), what = `${refs.length} item${refs.length === 1 ? '' : 's'} in one batch`;
    try {
      // The list is put in the store now, so that it is as young as the yes and not older than the offer's last picture.
      const snapshot = squad.approveSnapshots.put(mine.list);
      const result = await approveBatch({
        squad, store: squad.approveSnapshots, read: async () => partOf(squad.pendingSource(), await routes(), mine.project),
        // Read at the apply: a kind taken from either side since the offer is refused item by item.
        kinds: () => batchKindsNow(), audit: { record: (...entry) => audit.record(...entry) }, decision: decision.id
      }, snapshot, refs, { from: 'web', by, via: 'approve-all' }, undefined, {
        count: refs.length, kinds: [...new Set(refs.flatMap(ref => items.filter(item => item.ref === ref).map(item => item.kind)))]
      });
      const ok = result.refused === undefined && result.summary.approved + result.summary.started > 0;
      // A batch refused for an audit log that cannot be written has no entry of its own: the answer writes the one a refusal writes.
      answerDecision(decision, ok, result.text, undefined, undefined, !/^The audit log could not be written/.test(result.refused ?? ''));
      // What a batch approved closes a confirmation that waits for the same yes.
      // The core has written its entries and the answer is kept: a listener that fails adds nothing to them.
      if (result.refused === undefined) {
        try { squad.batchApplied(result.results); } catch { /* the entries of the core are the record */ }
      }
      const text = redactSecrets(result.text.replace(/\s+/g, ' ').trim()).slice(0, 200);
      void (ok ? say('info', `Approved on the operations web by ${decision.by}: ${what}. ${text}`)
        : say('warning', `A yes on the operations web by ${decision.by} was not carried out: ${text}`));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      answerDecision(decision, false, message, undefined, error);
      void say('warning', `Approved on the operations web by ${decision.by}: ${what}. It was not done: ${message}`);
    }
  }

  /**
   * What the button in VS Code does after its dialog, without the dialog. What the dialog would ask is decided by
   * the offer: the approver set here for a plan, the draft as it was shown for a stage, the proposed target and title
   * for a push. A step that waits for an answer, or a plan that needs a repository chosen, is refused by Squad with its message.
   */
  function execute(offer: ObserveOffer, decision: Decision): Promise<string> {
    // The gate and the stage name the person who said yes on the web, not the one git names on this computer.
    return executeOffer(squad, offer, { from: 'web', by: webBy(decision.by) }, decision.by);
  }

  const notAgreed = () => (['activity', 'documents', 'library', 'approvals'] as const).filter(key => turnedOn(key) && !flag(key)).map(key => `xdevAi.observe.${key}`);

  /** Where the folders go, for the assistant and the section Team: what is sent, by project, and which folders are not. */
  async function foldersNow() {
    const { folders, asked, chosen, choices, over } = await standing(), mine = agreed()?.folders, choose = choices.length > 0 || asked.size > 1;
    if (!chosen) return { chosen, sent: [], notSent: [], most: [], notHere: [], others: [...choices, ...over].flatMap(namesOf), choose };
    return {
      chosen, sent: sentProjects(folders, mine), notSent: choices.filter(folder => !folder.sent).flatMap(namesOf), most: over.flatMap(namesOf), others: [], choose,
      notHere: folders.slice(1).filter(folder => folder.sent && !mine?.includes(folder.path)).flatMap(namesOf), knowledge: flag('library') ? knowledgeUnsent(folders, folder => sendsFolder(folder, folders, mine)) : undefined
    };
  }

  async function foldersStatus(): Promise<Record<string, unknown>> {
    const { chosen, sent, notSent, most, notHere, others, choose } = await foldersNow();
    if (!choose) return {};
    const how = `The user ${page ? 'presses' : 'runs'} ${foldersPlace} to choose.`;
    return {
      ...(chosen ? {
        projects: sent.map(item => {
          const sender = senders.get(item.id);
          return { ...item, ...(sender?.lastSentAt ? { lastSentAt: new Date(sender.lastSentAt).toISOString() } : {}), ...(sender?.lastError ? { lastError: sender.lastError } : {}) };
        })
      } : {}),
      folders: {
        ...(chosen ? {} : { note: `Runs in ${others.join(', ')} go to the project of the first folder: nobody chose the folders yet. ${how}` }),
        ...(notSent.length ? { notSent, runs: `A run or a plan that works in one of these is not sent. ${how}` } : {}),
        ...(most.length ? { overTheLimit: most, most: `At most ${foldersMost} folders of a workspace are sent.` } : {}),
        ...(notHere.length ? { needYesHere: notHere, why: `Chosen in the other host of this computer, not agreed to here. ${how}` } : {})
      }
    };
  }

  async function status(): Promise<Record<string, unknown>> {
    const link = await connection();
    const connected = !('reason' in link);
    return {
      connected, ...(connected ? {} : { reason: link.reason }),
      enabled: flag('enabled'), ...(connected && sentBy ? { sentBy, note: sentElsewhere() } : {}), url: setting('url', '') || undefined,
      // The workspace of the operations web this project is sent into; a project belongs to one workspace there.
      workspace: connected ? agreed()?.workspace : undefined,
      project: workspaceFolder() ? await project() : undefined,
      // Each folder that was chosen is its own project; the first one is the home project, with the workflow and the library.
      ...(connected ? await foldersStatus() : {}),
      sends: { liveLog: flag('activity'), stageDocuments: flag('documents'), library: flag('library') },
      // A yes from the web to what this computer offers: on or off, and for which kinds. Only the person at this computer turns it on.
      approvals: {
        on: allowedKinds().length > 0, kinds: allowedKinds(),
        ...(allowedKinds().length ? { asksEverySeconds: askEvery, offers: [...made.values()].filter(item => Date.now() - item.at <= decisionMs).length } : {}),
        ...(flag('approvals') && !squad.delivery?.web && (agreed()?.approvalKinds ?? []).some(kind => deliveryKinds.includes(kind)) ? { note: 'Merge, push, and deploy are offered from a window with the Squad view.' } : {})
      },
      ...(notAgreed().length ? { notAgreed: notAgreed(), note: `These are turned on in the settings but were not agreed to on this computer, so they are not sent. The user ${page ? 'presses' : 'runs'} ${connectPlace} to agree.` } : {}),
      intervalSeconds: interval() / 1000,
      pace: `A change in a run or the workflow is sent within ${loopMs / 1000} second; the log of a working step every ${logMs / 1000} seconds; an unchanged picture every intervalSeconds.`,
      lastSentAt: homeSender()?.lastSentAt ? new Date(homeSender()!.lastSentAt!).toISOString() : undefined, lastResult, lastError: homeSender()?.lastError,
      library: flag('library') ? { lastSyncAt: library ? new Date(library.time).toISOString() : undefined, summary: library?.summary || undefined, error: library?.error } : undefined,
      // The knowledge repository: the commit this machine's list was read at, and whether the web keeps that list or a newer one.
      knowledge: flag('library') && knowledgeSent ? {
        ...(knowledgeSent.head ? { sentAt: new Date(knowledgeSent.at).toISOString(), head: knowledgeSent.head, documents: knowledgeSent.documents } : {}),
        ...(knowledgeSent.error ? { error: knowledgeSent.error } : { state: knowledgeSent.kept ? 'The web shows this list.' : 'The web keeps the list of a newer commit; this clone is behind.' })
      } : undefined
    };
  }

  squad.observe = {
    status,
    async push() {
      const { result, library: synced } = await round(true);
      return { result, ...(synced ? { library: synced } : {}), ...(await status()) };
    },
    async syncLibrary(take = false) {
      if (!flag('library')) throw new Error(`The library is not shared. The user picks “Team library” in ${connectPlace}, which turns on xdevAi.observe.library and records the agreement on this computer.`);
      const link = await connection();
      if ('reason' in link) throw new Error(link.reason);
      if (await elsewhere(link)) throw new Error(sentElsewhere());
      return syncLibrary(link, take).finally(tell);
    },
    line
  };

  /** One at a time: a second press of Connect does not ask everything twice. */
  let connecting: Promise<void> | undefined;
  const connect = (): Promise<void> => connecting ??= askToConnect().finally(() => { connecting = undefined; });

  async function askToConnect(): Promise<void> {
    if (!host.workspace.trusted()) throw new Error(`Trust this ${workspace} to send it to the operations web.`);
    if (!workspaceFolder()) throw new Error('Open a folder first: the operations web is sent a project.');
    const typed = await ui.input({
      title: 'Connect Operations Web (1/2): address',
      prompt: 'The address of your team’s operations web. You sign in there with your own account in the next step.',
      value: setting('url', ''), placeHolder: 'https://ops.example.com', keepOpen: true,
      validate: value => {
        try {
          observeAddress(value);
          return undefined;
        } catch (error) {
          return error instanceof Error ? error.message : 'Enter the address.';
        }
      }
    });
    if (!typed) return;
    const address = observeAddress(typed);
    const kept = savedLink(await host.secrets.get(secretKey));
    const reuse = kept?.base === address.base ? kept.token : undefined;
    if (address.insecure) {
      const anyway = 'Connect Without Encryption';
      const choice = await ui.notify('warning', `${address.base} does not use HTTPS.`, {
        modal: true, detail: 'The token and everything sent travel unencrypted, so anyone on the network path can read them. Use this only inside a network you trust.', buttons: [anyway]
      });
      if (choice !== anyway) return;
    }
    const ways = [
      { way: 'browser' as const, label: 'Sign in with the browser', detail: 'Opens the operations web. You sign in there and allow this machine; no token is typed.' },
      ...(reuse ? [{ way: 'keep' as const, label: 'Keep the saved token', detail: 'This machine was let in at this address before.' }] : []),
      { way: 'token' as const, label: 'Paste a machine token', detail: 'A token that an admin of the operations web issued for this machine.' }
    ];
    const how = await ui.pick(ways, { title: 'Connect Operations Web (2/2): how this machine signs in', keepOpen: true });
    if (!how) return;
    let token = reuse;
    if (how.way === 'browser') token = await browserToken(ui, address.base, machineLabel(parts.here), connectNow);
    else if (how.way === 'token') {
      token = (await ui.input({
        title: 'Connect Operations Web: machine token',
        prompt: `Paste the token the admin issued for this machine (it starts with xdo_). It stays in ${page ? 'the secret file of xDev AI on this computer' : 'VS Code secret storage'}.`,
        password: true, keepOpen: true,
        validate: value => observeTokenPattern.test(value.trim()) ? undefined : 'Paste the machine token. It starts with xdo_.'
      }))?.trim();
    }
    if (!token) return;
    const link: Link = { base: address.base, token };
    const ping = await ui.progress({ title: 'Checking the operations web…' }, () => request(link, '/api/ingest'));
    if (ping.status === 401) throw new Error('The operations web did not accept this token. Ask its admin for a new one.');
    if (ping.status !== 200 || ping.data.service !== 'xdev-ops') throw new Error(`${address.base} did not answer as an xDev AI operations web (status ${ping.status}).`);

    const extras = [
      { key: 'activity' as const, label: 'Live log of working steps', detail: 'The files a worker reads and edits, its searches, and the commands it runs.' },
      { key: 'documents' as const, label: 'Stage documents', detail: 'The approved result of each workflow stage, the SDLC report, and the evidence file.' },
      { key: 'library' as const, label: 'Team library', detail: 'Skills, Squad memory, and shared artifacts go up, and teammates’ come down to this machine.' },
      { key: 'approvals' as const, label: 'Approve on the web', detail: 'People who may approve on the web can say yes to what waits here: a plan, a step, a stage, and the kinds you add next.' }
    ];
    const picked = await ui.pickMany(extras.map(item => ({ ...item, picked: turnedOn(item.key) })), {
      title: 'Besides runs, cost, and quotas: what else does this project send?', keepOpen: true
    });
    if (!picked) return;
    const chosen = Object.fromEntries(extras.map(item => [item.key, picked.some(candidate => candidate.key === item.key)])) as Record<Extra, boolean>;
    // What a yes from the web may do here: each kind is chosen at this computer. Merge, push, and deploy use your git sign-in.
    let kinds: ApprovalKind[] = [];
    if (chosen.approvals) {
      const labels: Record<ApprovalKind, [string, string]> = {
        plan: ['Approve a plan', 'Prepares its runs, as Approve in the Squad view does.'], step: ['Run the next step', 'Starts a worker on the next step of a run.'],
        stage: ['Approve a workflow stage', 'Approves the draft of the current stage as it was shown.'], merge: ['Merge a run', 'Merges its branch locally, with your git.'],
        push: ['Push a run', 'Pushes its branch with your git sign-in and opens a merge request.'], deploy: ['Ask for a deploy', 'Opens the deploy merge request of a pushed run.']
      };
      const wanted = setting<unknown>('approvalKinds', defaultApprovalKinds);
      const kindsPicked = await ui.pickMany(approvalKinds.map(key => ({ key, label: labels[key][0], detail: labels[key][1], picked: Array.isArray(wanted) && wanted.includes(key) })), {
        title: 'What may people say yes to on the web, on this computer?', keepOpen: true
      });
      if (!kindsPicked) return;
      kinds = approvalKinds.filter(kind => kindsPicked.some(item => item.key === kind));
      if (!kinds.length) chosen.approvals = false;
    }
    const asked = await askFolders(address.base, chosen.library);
    if (!asked) return;
    const send = 'Send This Project';
    // A token sends into one workspace of the operations web: the one the user chose in the browser, or the one whose admin made the token.
    const space = typeof ping.data.workspace === 'string' ? ping.data.workspace.replace(/[\r\n]/g, ' ').slice(0, 40) : undefined;
    const who = [typeof ping.data.user === 'string' ? `as ${ping.data.user.slice(0, 60)}` : '', typeof ping.data.machine === 'string' ? `machine “${ping.data.machine.slice(0, 40)}”` : '',
      space ? `into workspace “${space}”` : ''].filter(Boolean).join(', ');
    const agreed = await ui.notify('warning', `Send this project to ${address.base}?`, {
      modal: true, detail: `${who ? `The token signs this machine in ${who}.\n\n` : ''}${observeConsent({ ...chosen, approvalKinds: kinds, folders: asked.text })}`, buttons: [send]
    });
    if (agreed !== send || ended) return;

    const { folders, mine, fresh } = await saveFolders(address.base, asked.answer);
    await host.secrets.store(secretKey, JSON.stringify(link));
    await workspaceState.update(consentKey, {
      base: address.base, ...chosen, ...(chosen.approvals ? { approvalKinds: kinds } : {}), ...(space ? { workspace: space } : {}), folders: mine, record: record(address.base)
    } satisfies Consent);
    lostTold = false;
    const set = (key: string, value: unknown) => host.settings.update(`xdevAi.observe.${key}`, value, 'workspace');
    await set('url', address.base);
    for (const item of extras) await set(item.key, chosen[item.key]);
    if (chosen.approvals) await set('approvalKinds', kinds);
    await set('enabled', true);
    void audit.record('user', 'observe_connect', true, { url: address.base, ...chosen, ...(chosen.approvals ? { approvalKinds: kinds } : {}) });
    lastRound = Date.now();
    // A new agreement starts anew, also with a token that was refused before.
    senders.clear();
    lastResult = undefined;
    const other = await elsewhere(link);
    const { result } = other ? { result: 'waiting' } : await round(true).finally(tell);
    tell();
    const open = 'Open Operations Web';
    // The notice may stay for long, and Connect can be asked for again meanwhile.
    const more = !other ? outcome(folders).problems : ` ${sentElsewhere()}${fresh.length ? ` That one sends ${fresh.map(folder => folder.name).join(', ')} only after a yes in Folders… there too.` : ''}`;
    void Promise.resolve(say('info', `This project is ${result === 'sent' ? 'now sent' : 'connected'} to ${address.base}.${more}`, open))
      .then(choice => choice === open ? ui.openExternal(address.base) : undefined).then(undefined, () => undefined);
  }

  async function disconnect(): Promise<void> {
    // The agreement goes first: without it nothing is sent, whatever becomes of the setting.
    await workspaceState.update(consentKey, undefined);
    parts.turn?.release();
    sentBy = undefined;
    // The settings of a project the person does not trust are not written; they do not count either.
    if (host.workspace.trusted()) await host.settings.update('xdevAi.observe.enabled', false, host.workspace.folders().length ? 'workspace' : 'user');
    void audit.record('user', 'observe_disconnect', true);
    const forget = 'Forget the Token';
    parts.changed?.();
    const choice = await say('info', 'This project is no longer sent to the operations web. What was sent stays there.', forget);
    if (choice === forget) {
      await host.secrets.delete(secretKey);
      senders.clear();
      void say('info', 'The machine token is removed from this computer. Other projects stop sending too.');
    }
  }

  /** What the section **Team** shows: read from what is known here, the site is not asked. */
  async function line(): Promise<ObserveLine> {
    if (host.workspace.trusted() && !turnedOn('enabled')) return { state: 'off', text: 'Not connected: runs, the workflow, cost and quotas of this project stay on this computer.' };
    const link = await connection();
    if ('reason' in link) return { state: 'problem', text: `Nothing is sent. ${link.reason}`, ...(link.lost ? { folders: true as const } : {}) };
    const space = agreed()?.workspace;
    const names: Record<Extra, string> = { activity: 'live log', documents: 'stage documents', library: 'team library', approvals: 'approvals from the web' };
    const extras = (Object.keys(names) as Extra[]).filter(key => flag(key)).map(key => names[key]);
    const { sent, notSent, most, notHere, knowledge, choose, chosen, others } = await foldersNow(), home = homeSender();
    const folders = [
      ...(!chosen && others.length ? [`Runs in ${others.join(', ')} are sent under the project of the first folder: Folders… makes each its own project.`] : []),
      ...(knowledge ? [knowledgeText(knowledge)] : []),
      ...(notSent.length ? [`Not sent: ${notSent.join(', ')}.`] : []), ...(most.length ? [mostText(most)] : []),
      ...(notHere.length ? [`${notHere.join(', ')}: chosen in the other host of this computer, and not sent from here until you say yes in Folders… here too.`] : []),
      ...(sentBy || lastResult === 'rejected' ? [] : sentTo.slice(1).flatMap(project => senders.get(project.id)?.lastError ? [`${project.name} is not sent: ${senders.get(project.id)!.lastError}`] : []))
    ];
    return {
      state: lastResult === 'rejected' ? 'problem' : sentBy ? 'waiting' : 'on',
      text: `Connected to ${link.base}${space ? `, workspace “${space}”` : ''}${sent.length > 1 ? `: ${sent.map(project => project.name).join(', ')}` : ''}.${folders.length ? ` ${folders.join(' ')}` : ''}${lastResult === 'rejected' ? ` The site no longer accepts this machine’s token, so ${sentBy ? `only ${sentBy} on this computer sends this project` : 'nothing is sent'}. ${connectNow} again.` : sentBy ? ` ${sentElsewhere()}` : ''}`,
      ...(choose ? { folders: true as const } : {}),
      ...(extras.length ? { extras } : {}),
      ...(home?.lastSentAt ? { sentAt: new Date(home.lastSentAt).toISOString() } : {}),
      ...(!sentBy && lastResult !== 'rejected' && home?.lastError ? { error: home.lastError } : {}),
      ...(flag('library') && library ? { library: { at: new Date(library.time).toISOString(), ...(library.summary ? { summary: library.summary } : {}), ...(library.error ? { error: library.error } : {}) } } : {})
    };
  }

  const timer = setInterval(() => void loop(), loopMs);
  const askTimer = setInterval(() => void askLoop(), loopMs);
  // An artifact saved here reaches teammates on the next look instead of the next minute.
  const saved = squad.artifacts?.onDidSave(() => { lastLibrary = 0; lastRound = 0; });
  /** Offered when notes have an earlier text here: only the person knows whether the branch is meant to keep it. */
  const take = 'Take the Team’s Notes';
  const takeOf = (synced: Record<string, unknown> | undefined) => synced?.earlierTexts ? [take] : [];
  const took = async (choice: string | undefined) => {
    if (choice !== take) return;
    await squad.observe!.syncLibrary(true).then(synced => say('info', `Library: ${String(synced.summary)}.`), (error: unknown) => say('warning', error instanceof Error ? error.message : String(error)));
  };
  // Changed in the settings file: the section Team says so at once.
  const settings = host.settings.onDidChange(event => { if (event.affects('xdevAi.observe')) parts.changed?.(); });
  return {
    connect, disconnect, line, folders: chooseFolders,
    async open() {
      const { base } = observeAddress(setting('url', ''));
      await ui.openExternal(base);
    },
    async sync() {
      const { result, library: synced } = await round(true).finally(tell);
      void say('info', `Operations web: ${result === 'sent' ? 'sent' : 'nothing new to send'}${synced ? ` · library: ${String(synced.summary)}` : ''}.`, ...takeOf(synced)).then(took);
    },
    async syncLibrary() {
      const synced = await squad.observe!.syncLibrary();
      void say('info', `Library: ${String(synced.summary)}.`, ...takeOf(synced)).then(took);
    },
    dispose() {
      ended = true;
      clearInterval(timer);
      clearInterval(askTimer);
      saved?.dispose();
      settings.dispose();
      parts.turn?.release();
    }
  };
}
