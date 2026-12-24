import { createHash, randomBytes } from 'node:crypto';
import type { AuditSource } from './audit';
import { observeOffers, redactSecrets, type ApprovalKind, type ObserveOffer, type OfferSource } from './observe';
import type { SquadChat } from './squad-chat';
import type { GateOrigin, SquadWebDelivery } from './squad-types';
import { stagesOf } from './workflow';

/**
 * Approve all: one list of what waits for a yes, and one pass that approves what the reviewer was shown, through the
 * same methods the single buttons call. The VS Code API is not used here, so the rules are tested like `observe.ts`.
 * Every surface (an MCP tool, the board, the operations web) goes through this module and applies no rule of its own.
 */

/** The kinds a batch can hold. Push and deploy are never in one. */
export const batchKinds = ['plan', 'step', 'stage', 'merge'] as const;
export type BatchKind = typeof batchKinds[number];
/** The kinds on when xdevAi.squad.approveAllKinds is not set. */
export const defaultBatchKinds: readonly BatchKind[] = ['plan', 'step', 'stage'];
/** The order a batch is carried out in: a plan and a stage first, then the steps that start work, then merges. */
const applyOrder: Readonly<Record<BatchKind, number>> = { plan: 0, stage: 1, step: 2, merge: 3 };
/** The most items one list holds, so that one click never covers a tail the reviewer was not shown. */
export const listLimit = 20;
/** A stage draft longer than this is not approved from a list. */
export const draftLimit = 4_000;
/** How long a snapshot can be used, as long as a confirmation or a decision from the web. */
export const snapshotMs = 10 * 60_000;
/** How many snapshots one window keeps. */
export const snapshotsKept = 5;
const messageLimit = 200;
const closedKept = 100;

const isBatchKind = (value: unknown): value is BatchKind => batchKinds.includes(value as BatchKind);
const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
const flat = (text: string) => text.replace(/\s+/g, ' ').trim();
const clipped = (text: string, limit: number) => text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
const dollars = (amount: number) => `$${amount.toFixed(2)}`;

/** The text of a failure for a person and an audit entry: one line, secrets hidden, cut to 200 characters. */
function messageOf(error: unknown): string {
  return redactSecrets(flat(error instanceof Error ? error.message : String(error))).slice(0, messageLimit);
}

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

/**
 * The name of an item in a list: its kind and the first hex digits of a hash of the kind and the subject (the plan id,
 * `<run>#<step index>`, `<workflow>#<stage index>`, or the run id). It does not depend on the item's content.
 */
export function refOf(kind: BatchKind, subject: string, hex = 8, hash: (text: string) => string = sha): string {
  return `${kind}:${hash(`${kind}\n${subject}`).slice(0, hex)}`;
}

/** The kinds of the setting: the valid ones, once each; anything that is not a list is the default. */
export function approveAllKinds(value: unknown): BatchKind[] {
  return Array.isArray(value) ? [...new Set(value.filter(isBatchKind))] : [...defaultBatchKinds];
}

/** What the offers and the list need of the squad: the stand-in of a test has the same three members. */
export type OfferSquad = Pick<SquadChat, 'snapshot' | 'currentStep'> & {
  host?: { settings(role: 'Implement'): { allowedCommands?: readonly string[] } };
  defaultBudget?(): number | undefined;
};

/** The commands the Implement worker may run, as the plan's workers are given them; absent when the window has no worker host. */
export function implementCommandsOf(squad: OfferSquad): string[] | undefined {
  try {
    const found = squad.host?.settings('Implement').allowedCommands;
    return found ? [...found] : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What `observeOffers` reads of a window, apart from the kinds and the push and deploy targets. The operations web and
 * approve-all both build their offers from this one function, so the same state gives the same offers and seals.
 */
export function offerSourceOf(squad: OfferSquad, snapshot: ReturnType<OfferSquad['snapshot']> = squad.snapshot()): Omit<OfferSource, 'kinds' | 'pushes' | 'deploys'> {
  return {
    runs: snapshot.runs, busyRuns: snapshot.busyRuns, currentStep: run => squad.currentStep(run), workflow: snapshot.workflow,
    plan: snapshot.plan, approver: snapshot.approver,
    // A changed list of the commands workers may run changes what a yes to a plan means, so it changes the plan's seal.
    allowedCommands: implementCommandsOf(squad), defaultBudgetUsd: squad.defaultBudget?.()
  };
}

export interface PendingSource extends Omit<OfferSource, 'kinds'> {
  kinds?: readonly ApprovalKind[];
  /** The most runs that may work at once (xdevAi.squad.maxParallelRuns), and how many work now. */
  maxParallel: number;
  working: number;
  /** Requests of teammates and other confirmations that wait: only counted, for the line that names what needs the reviewer. */
  teamRequests?: number;
  confirmations?: number;
}

/** What a snapshot keeps of an item: enough to know it again and to name it. */
export interface ApproveRef {
  ref: string;
  kind: BatchKind;
  seal: string;
  title: string;
  run?: string;
  plan?: string;
  workflow?: string;
}

export interface ApproveItem extends ApproveRef {
  does: string;
}

export interface ApproveSnapshot {
  id: string;
  taken: number;
  kinds: BatchKind[];
  items: ApproveRef[];
}

export interface LeftOut {
  kind: BatchKind;
  title: string;
  why: string;
}

export interface PendingList {
  /** No kind is on, so nothing is listed. */
  off: boolean;
  snapshot: ApproveSnapshot;
  items: ApproveItem[];
  left: LeftOut[];
  /** What one attempt of each step in the list may spend, and how many of them have no limit. */
  budget: { usd: number; unlimited: number };
  others: { teamRequests: number; confirmations: number };
  /** Every offer there is now, by ref: the offer, its seal, and why a batch does not carry it out (absent when it does). */
  known: Map<string, { offer: ObserveOffer; seal: string; why?: string }>;
}

interface Entry {
  offer: ObserveOffer;
  kind: BatchKind;
  subject: string;
  title: string;
  why?: string;
  budgetUsd?: number;
  effort?: string;
}

const oneLine = (text: string, limit: number) => clipped(redactSecrets(flat(text)), limit);

function subjectOf(offer: ObserveOffer, kind: BatchKind): string {
  switch (kind) {
    case 'plan': return offer.plan ?? '';
    case 'step': return `${offer.run}#${offer.shown.step?.index ?? 0}`;
    case 'stage': return `${offer.workflow}#${offer.shown.stage?.index ?? 0}`;
    case 'merge': return offer.run ?? '';
  }
}

function titleOf(offer: ObserveOffer, kind: BatchKind): string {
  switch (kind) {
    case 'plan': return offer.workflow ? `Plan “${offer.title}”` : `Plan of ${offer.title}`;
    case 'step': return `Step ${(offer.shown.step?.index ?? 0) + 1} of ${offer.shown.step?.count ?? 1} (${offer.shown.step?.role ?? 'step'}) of “${offer.title}”`;
    case 'stage': return `${offer.shown.stage?.name ?? 'Stage'} stage of “${offer.title}”`;
    case 'merge': return `Merge “${offer.title}”`;
  }
}

/** Why a batch does not carry this offer out, apart from the free run slots and the size of the list. */
function ruleOf(offer: ObserveOffer, kind: BatchKind, kinds: ReadonlySet<BatchKind>, source: PendingSource): string | undefined {
  if (!kinds.has(kind)) return `${kind} is not enabled for approve-all`;
  if (kind === 'plan') {
    const found = source.plan?.preflight;
    if (found === 'running') return 'its setup check is still running; wait for its findings';
    if (Array.isArray(found) && found.some(finding => finding.level === 'stop')) return 'its setup check found a problem that stops the approval';
  }
  if (kind === 'stage') {
    const stage = offer.shown.stage;
    if (stage?.kind === 'release' || /^release$/i.test(stage?.name.trim() ?? '')) return 'a Release stage writes the changelog and commits in every worktree, so it is approved alone';
    if (stage?.kind === 'verify') {
      const checks = source.workflow?.checks ?? [];
      if (!checks.length || checks.some(check => !check.ok)) return 'the checks of this stage did not all pass';
    }
    const length = source.workflow?.draft?.length ?? stage?.draft.length ?? 0;
    if (length > draftLimit) return `its draft is ${length.toLocaleString('en')} characters, over ${draftLimit.toLocaleString('en')}; read it and approve it alone`;
  }
  if (kind === 'merge' && offer.check?.state !== 'passed') return `its check is ${offer.check?.state ?? 'unknown'}; a batch merges only a run whose check passed`;
  return undefined;
}

function doesOf(offer: ObserveOffer, kind: BatchKind, source: PendingSource, budgetUsd: number | undefined, effort?: string): string {
  const shown = offer.shown;
  switch (kind) {
    case 'plan': {
      const tasks = shown.tasks ?? [];
      const names = tasks.slice(0, 10).map(task => `${task.role}: ${task.title}`).join('; ') + (tasks.length > 10 ? `; and ${tasks.length - 10} more` : '');
      const findings = shown.findings ?? [];
      return `Approve the plan${offer.workflow ? ` of “${offer.title}”` : ''}: ${plural(tasks.length, 'task')} (${names}), approver ${shown.approver ?? 'human'}. Prepares a run and a git worktree. Starts no worker.`
        + (findings.length ? ` Setup check: ${plural(findings.length, 'note')}: ${findings.map(finding => finding.text).join(' ')}` : '');
    }
    case 'step': {
      const step = shown.step;
      const spend = budgetUsd && budgetUsd > 0 ? `up to ${dollars(budgetUsd)} per attempt` : 'with no limit';
      return `Start step ${(step?.index ?? 0) + 1} of ${step?.count ?? 1} (${step?.role ?? 'step'}, ${step?.model ?? 'default model'}${effort ? `, effort ${effort}` : ''}) of “${offer.title}”: a worker starts now and runs on its own, ${spend}.`;
    }
    case 'stage': {
      const stage = shown.stage;
      const length = source.workflow?.draft?.length ?? stage?.draft.length ?? 0;
      return `Approve the ${stage?.name ?? ''} stage of “${offer.title}” (${length.toLocaleString('en')} character${length === 1 ? '' : 's'}). Draft: ${stage?.draft ?? ''}`;
    }
    case 'merge': {
      const trees = (shown.trees ?? []).map(tree => `${tree.repo}: ${tree.branch}`).join(', ');
      return `Merge “${offer.title}”: git merge --no-ff of ${trees} into the branch the checkout is on. Its check passed.`;
    }
  }
}

/**
 * What waits for a yes, in the kinds the caller passes, with what a batch carries and what it leaves out and why.
 * Nothing is called. Throws when two items cannot be told apart by their refs.
 */
export function pendingApprovals(source: PendingSource, kindsInput: readonly string[], options: { hash?: (text: string) => string; now?: () => number } = {}): PendingList {
  const kinds = [...new Set(kindsInput.filter(isBatchKind))];
  const enabled = new Set<BatchKind>(kinds);
  const snapshot: ApproveSnapshot = { id: '', taken: (options.now ?? Date.now)(), kinds, items: [] };
  const list: PendingList = {
    off: !kinds.length, snapshot, items: [], left: [], budget: { usd: 0, unlimited: 0 }, known: new Map(),
    others: { teamRequests: Math.max(0, Math.floor(source.teamRequests ?? 0)), confirmations: Math.max(0, Math.floor(source.confirmations ?? 0)) }
  };
  if (list.off) return list;

  const offers = observeOffers({ ...source, kinds: batchKinds }).filter(offer => isBatchKind(offer.kind));
  const entries: Entry[] = offers.map(offer => {
    const kind = offer.kind as BatchKind;
    const run = offer.run ? source.runs.find(item => item.id === offer.run) : undefined;
    const stepAt = offer.shown.step ? run?.steps[offer.shown.step.index] : undefined;
    return {
      offer, kind, subject: subjectOf(offer, kind), title: redactSecrets(titleOf(offer, kind)), why: ruleOf(offer, kind, enabled, source),
      ...(kind === 'step' ? { budgetUsd: stepAt?.budgetUsd ?? source.defaultBudgetUsd, ...(stepAt?.effort ? { effort: stepAt.effort } : {}) } : {})
    };
  }).sort((one, other) => applyOrder[one.kind] - applyOrder[other.kind]);

  // Steps start workers, so only as many as there are free run slots; plans and stages take none.
  let slots = Math.max(0, Math.floor(source.maxParallel) - Math.max(0, Math.floor(source.working)));
  for (const entry of entries) {
    if (entry.kind !== 'step' || entry.why) continue;
    if (slots > 0) slots--;
    else entry.why = `waits for a free run slot (xdevAi.squad.maxParallelRuns: ${source.working} of ${source.maxParallel} working)`;
  }
  let listed = 0;
  for (const entry of entries) {
    if (entry.why) continue;
    if (listed < listLimit) listed++;
    else entry.why = `a list covers at most ${listLimit} items; list again after these`;
  }

  // The refs are 8 hex digits; when two of the list are equal every ref gets 16, and when they still are, there is no list.
  let refs: string[] = [];
  for (const hex of [8, 16]) {
    refs = entries.map(entry => refOf(entry.kind, entry.subject, hex, options.hash));
    if (new Set(refs).size === refs.length) break;
    if (hex === 16) throw new Error('Two items of the list have the same ref. Nothing is listed; list again.');
  }

  // A step that waits for a typed answer is not an offer: it is named so that the reviewer knows it needs them.
  for (const run of source.runs) {
    if (run.status !== 'active' || source.busyRuns.includes(run.id)) continue;
    const index = source.currentStep(run), step = run.steps[index];
    if (step?.status === 'blocked') {
      list.left.push({ kind: 'step', title: `Step ${index + 1} of ${run.steps.length} (${step.role}) of “${oneLine(run.title ?? run.prompt, 120)}”`, why: 'needs a typed answer' });
    }
  }
  const more = new Map<BatchKind, number>();
  entries.forEach((entry, at) => {
    list.known.set(refs[at], { offer: entry.offer, seal: entry.offer.seal, ...(entry.why ? { why: entry.why } : {}) });
    if (entry.why?.startsWith('a list covers')) {
      more.set(entry.kind, (more.get(entry.kind) ?? 0) + 1);
      return;
    }
    if (entry.why) {
      list.left.push({ kind: entry.kind, title: entry.title, why: entry.why });
      return;
    }
    const { offer } = entry;
    const item: ApproveRef = {
      ref: refs[at], kind: entry.kind, seal: offer.seal, title: entry.title,
      ...(offer.run ? { run: offer.run } : {}), ...(offer.plan ? { plan: offer.plan } : {}), ...(offer.workflow ? { workflow: offer.workflow } : {})
    };
    list.snapshot.items.push(item);
    list.items.push({ ...item, does: redactSecrets(doesOf(offer, entry.kind, source, entry.budgetUsd, entry.effort)) });
    if (entry.kind === 'step') {
      if (entry.budgetUsd && entry.budgetUsd > 0) list.budget.usd += entry.budgetUsd;
      else list.budget.unlimited++;
    }
  });
  for (const [kind, count] of more) list.left.push({ kind, title: `${count} more ${count === 1 ? kind : `${kind}s`}`, why: `a list covers at most ${listLimit} items; list again after these` });
  return list;
}

/** The kinds of some items, sorted and each once. */
const kindsOf = (items: readonly { kind: string }[]) => [...new Set(items.map(item => item.kind))].sort();

/** The text a reviewer reads before saying yes. It ends with the line that a call to approve must match. */
export function batchText(list: PendingList): string {
  if (list.off) return 'Approve all is off: xdevAi.squad.approveAllKinds names no kind. Nothing is listed.';
  const lines: string[] = [];
  if (!list.items.length) lines.push('Nothing waits that approve-all can approve.');
  else {
    lines.push(`Approve all?${list.snapshot.id ? ` Snapshot ${list.snapshot.id}, valid for ${snapshotMs / 60_000} minutes.` : ''}`);
    list.items.forEach((item, index) => lines.push(`${index + 1}. ${item.ref}  ${item.does}`));
    const steps = list.items.filter(item => item.kind === 'step').length;
    if (steps) {
      const { usd, unlimited } = list.budget;
      lines.push(usd > 0
        ? `At most ${dollars(usd)} per attempt for the steps above, before fix rounds.${unlimited ? ` ${unlimited} of them ${unlimited === 1 ? 'has' : 'have'} no limit.` : ''}`
        : 'No limit is set on the steps above.');
    }
  }
  const { teamRequests, confirmations } = list.others;
  const others = [teamRequests ? `${plural(teamRequests, 'request')} from teammates` : '', confirmations ? `${plural(confirmations, 'other confirmation')}` : ''].filter(Boolean);
  if (list.left.length || others.length) {
    lines.push('Needs you (not in this list):');
    for (const item of list.left) lines.push(`- ${item.title}: ${item.why}.`);
    if (others.length) lines.push(`- ${others.join('; ')}.`);
  }
  if (list.items.length) lines.push(`To approve all: count ${list.items.length}, kinds ${kindsOf(list.items).join(', ')}.`);
  return lines.join('\n');
}

/** The snapshots this window kept, each used once, at most five, for ten minutes. */
export class ApproveSnapshots {
  /** A batch is being carried out: another is refused. */
  running = false;
  private readonly kept = new Map<string, ApproveSnapshot>();
  private readonly closed = new Map<string, 'used' | 'expired'>();

  constructor(private readonly now: () => number = Date.now) {}

  /** Keeps what the list holds under a new id of 8 hex digits, and writes the id on the list. */
  put(list: PendingList): string {
    const taken = this.now();
    for (const [id, snapshot] of this.kept) if (taken - snapshot.taken > snapshotMs) this.close(id, 'expired');
    let id: string;
    do id = randomBytes(4).toString('hex'); while (this.kept.has(id) || this.closed.has(id));
    list.snapshot.id = id;
    list.snapshot.taken = taken;
    this.kept.set(id, { id, taken, kinds: [...list.snapshot.kinds], items: list.snapshot.items.map(item => ({ ...item })) });
    while (this.kept.size > snapshotsKept) this.kept.delete(this.kept.keys().next().value as string);
    return id;
  }

  /** The snapshot, once: it is used up by the call, whatever the call does with it. */
  take(id: string): { snapshot: ApproveSnapshot; refused?: undefined } | { snapshot?: undefined; refused: string } {
    const found = this.kept.get(id);
    if (!found) {
      const why = this.closed.get(id);
      return { refused: why === 'used' ? 'This snapshot was used already. List again.' : why === 'expired' ? 'This snapshot expired. List again.' : 'There is no snapshot with this id. List again.' };
    }
    if (this.now() - found.taken > snapshotMs) {
      this.close(id, 'expired');
      return { refused: `This snapshot expired (it is valid for ${snapshotMs / 60_000} minutes). List again.` };
    }
    this.close(id, 'used');
    return { snapshot: found };
  }

  private close(id: string, why: 'used' | 'expired'): void {
    this.kept.delete(id);
    this.closed.set(id, why);
    while (this.closed.size > closedKept) this.closed.delete(this.closed.keys().next().value as string);
  }
}

/** What carrying out an offer needs of the squad: the methods the single buttons call. */
export type ApproveSquad = Pick<SquadChat, 'snapshot' | 'approve' | 'runStep' | 'approveStage'> & { delivery?: { web?: SquadWebDelivery } };

/** A rule of the batch forbids the item now: it is `refused`. */
export class BatchRefusal extends Error {}
/** The item is not the one that was listed any more: it is `changed`. */
export class BatchChanged extends Error {}

/**
 * What the button in VS Code does after its dialog, without the dialog. What the dialog would ask is decided by
 * the offer: the approver set here for a plan, the draft as it was shown for a stage, the proposed target and title
 * for a push. A step that waits for an answer, or a plan that needs a repository chosen, is refused by Squad with its message.
 * `origin` is who said yes and where; `deliveryName` names the person for a merge, a push, and a deploy.
 */
export async function executeOffer(squad: ApproveSquad, offer: ObserveOffer, origin: GateOrigin, deliveryName: string): Promise<string> {
  const snapshot = squad.snapshot();
  if (offer.kind === 'plan') {
    const known = new Set(snapshot.runs.map(run => run.id));
    const started = await squad.approve(offer.plan, undefined, snapshot.approver, undefined, origin);
    const entries = await started.finished;
    const runs = squad.snapshot().runs.filter(run => !known.has(run.id));
    if (!runs.length) throw new Error(entries.at(-1)?.text ?? 'The run could not be prepared.');
    return `${runs.length === 1 ? 'Its run is' : `Its ${runs.length} runs are`} ready on the Squad Board.`;
  }
  if (offer.kind === 'step') {
    const started = await squad.runStep(offer.run);
    void started.finished.catch(() => undefined);
    return `${offer.shown.step?.role ?? 'The step'} is working.`;
  }
  if (offer.kind === 'stage') {
    const workflow = snapshot.workflow;
    if (!workflow?.draft || workflow.id !== offer.workflow) throw new Error('The stage has no draft any more.');
    if (origin.via === 'approve-all') {
      // A batch approves the stage the reviewer was shown, and never a Release stage.
      const shown = offer.shown.stage, at = workflow.approved.length, stage = stagesOf(workflow)[at];
      if (!shown || shown.index !== at || !stage || stage.kind !== shown.kind || stage.name !== shown.name) throw new BatchChanged('The workflow moved to another stage after the list was shown. Nothing was done.');
      if (stage.kind === 'release' || /^release$/i.test(stage.name.trim())) throw new BatchRefusal('A Release stage is approved alone, not in a batch.');
    }
    await squad.approveStage(workflow.id, workflow.approved.length, workflow.draft, { draft: workflow.draft, signal: new AbortController().signal },
      { by: origin.by, from: origin.from, ...(origin.via ? { via: origin.via } : {}), ...(origin.auto ? { auto: true } : {}) });
    return 'The stage is approved.';
  }
  const web = squad.delivery?.web;
  if (!web || !offer.run) throw new Error('Open the Squad view of this window to merge, push, or deploy.');
  const plan = offer.kind === 'merge' ? await web.merge(offer.run, deliveryName, origin)
    : offer.kind === 'push' ? await web.push(offer.run, { target: offer.shown.target, title: offer.shown.title }, deliveryName)
      : await web.deploy(offer.run, deliveryName);
  if (typeof plan === 'string') throw new Error(plan);
  // The guard relabels the button of a run that is not checked; a batch never goes ahead anyway.
  if (offer.kind === 'merge' && origin.via === 'approve-all' && plan.label !== 'Merge') throw new BatchRefusal('This run is not checked any more, and a batch never merges anyway. Nothing was merged.');
  const { summary, links } = await plan.apply();
  return [summary, ...links].join(' ');
}

export type ItemState = 'done' | 'refused' | 'failed' | 'changed' | 'gone' | 'skipped' | 'notStarted';

export interface ItemResult {
  ref: string;
  kind: BatchKind;
  title: string;
  state: ItemState;
  message?: string;
  /** What the item was about: the plan of a plan, the workflow of a stage, the run of a step or a merge. */
  planId?: string;
  workflowId?: string;
  runId?: string;
  /** For a stage: the count of stages approved before it, as the `step` of xdev_workflow_request_approval. */
  step?: number;
}

export interface BatchResult {
  /** The whole call was refused, and nothing was done. */
  refused?: string;
  /** The audit log failed in the middle of the batch: the results are those so far, and the rest was not started. */
  error?: string;
  results: ItemResult[];
  /** What waits now that the snapshot did not hold: not approved. */
  newSince: { ref: string; kind: BatchKind; title: string }[];
  /** `approved` counts yes to a plan, a stage or a merge; `started` counts steps whose worker started (not finished). */
  summary: { approved: number; started: number; notApproved: number; newSince: number };
  text: string;
}

export interface BatchDeps {
  squad: ApproveSquad;
  store: ApproveSnapshots;
  /** What the window knows now, read again at the apply. */
  read(): PendingSource | Promise<PendingSource>;
  /** The kinds that are on now (xdevAi.squad.approveAllKinds, and on the web its intersection with what the computer allows). */
  kinds(): readonly string[];
  audit: { record(source: AuditSource, action: string, ok: boolean, details?: Record<string, unknown>, error?: unknown): Promise<void> | void };
  /** The decision of the operations web that carries this batch out. */
  decision?: string;
  /**
   * The reviewer's yes, asked after every whole-call check passed and before anything is written or carried out: a VS Code
   * dialog with the list. A no (or a failure to ask) refuses the whole call, which writes the one `approve_all` entry with ok false.
   */
  confirm?(items: readonly ApproveRef[], snapshot: ApproveSnapshot): boolean | Promise<boolean>;
}

export type BatchOrigin = GateOrigin & { via: 'approve-all' };

const stateLabels: readonly [ItemState, string][] = [['changed', 'changed'], ['gone', 'gone'], ['refused', 'refused'], ['failed', 'failed'], ['skipped', 'skipped'], ['notStarted', 'not started']];

function summaryText(results: readonly ItemResult[], newSince: number): string {
  const done = results.filter(item => item.state === 'done');
  const approved = (['plan', 'stage', 'merge'] as const).map(kind => ({ kind, count: done.filter(item => item.kind === kind).length })).filter(item => item.count)
    .map(item => plural(item.count, item.kind));
  const started = done.filter(item => item.kind === 'step').length;
  const sentences: string[] = [];
  if (!done.length && results.length) sentences.push('Nothing was approved.');
  if (approved.length) sentences.push(`Approved ${approved.length > 1 ? `${approved.slice(0, -1).join(', ')} and ${approved.at(-1)}` : approved[0]}.`);
  if (started) sentences.push(`Started ${plural(started, 'step')}; ${started === 1 ? 'it is' : 'they are'} still running.`);
  const not = stateLabels.flatMap(([state, label]) => {
    const found = results.filter(item => item.state === state);
    return found.length ? [`${found.length} ${label}${state === 'refused' || state === 'failed' ? `: “${found[0].message ?? ''}”` : ''}`] : [];
  });
  if (not.length) sentences.push(`${not.join(', ')}.`);
  if (newSince) sentences.push(`${plural(newSince, 'new item')} ${newSince === 1 ? 'waits' : 'wait'}; list again to see ${newSince === 1 ? 'it' : 'them'}.`);
  return sentences.join(' ');
}

const auditSource = (from: GateOrigin['from']): AuditSource => from === 'mcp' ? 'mcp' : from === 'web' ? 'web' : 'user';

/**
 * Carries out the items of a snapshot that the caller names, each through the method its own button uses.
 * The call is refused as a whole, with nothing done and one audit entry, when the snapshot is unknown, expired or used,
 * when `refs` is empty or names something that is not in the snapshot, when a batch is running, or when `expect` (the
 * count and kinds that the reviewer's yes was for) does not match the refs. Otherwise the offers are read again, and an
 * item is carried out only with the same ref and the same seal, and every rule of the list still holding. One item that
 * fails stops nothing, except that a later item of the same run or workflow is skipped. Nothing is undone.
 */
export async function approveBatch(
  deps: BatchDeps, snapshotId: string, refs: readonly string[], origin: BatchOrigin, signal?: AbortSignal, expect?: { count?: number; kinds?: readonly string[] }
): Promise<BatchResult> {
  const source = auditSource(origin.from);
  const named = Array.isArray(refs) ? refs.filter((ref): ref is string => typeof ref === 'string') : [];
  const refuse = async (why: string, kinds?: readonly string[]): Promise<BatchResult> => {
    // A ref or a snapshot id comes from the caller: what goes to the text and the audit log is cleaned first.
    const reason = redactSecrets(flat(why)).slice(0, messageLimit);
    try {
      await deps.audit.record(source, 'approve_all', false, {
        snapshot: redactSecrets(String(snapshotId)).slice(0, 40), surface: origin.from, count: named.length, ...(kinds ? { kinds } : {}), ...(deps.decision ? { decision: deps.decision } : {})
      }, reason);
    } catch {
      // The refusal stands without its entry.
    }
    return { refused: reason, results: [], newSince: [], summary: { approved: 0, started: 0, notApproved: 0, newSince: 0 }, text: reason };
  };

  const taken = deps.store.take(String(snapshotId));
  if (taken.refused !== undefined) return refuse(taken.refused);
  const snapshot = taken.snapshot;
  if (deps.store.running) return refuse('Another approve-all is running in this window. Wait for it to end.');
  if (!Array.isArray(refs) || !named.length || named.length !== refs.length) return refuse('The list of refs is empty or has something that is not a ref.');
  const chosen: ApproveRef[] = [];
  for (const ref of named) {
    const item = snapshot.items.find(candidate => candidate.ref === ref);
    if (!item) return refuse(`The ref ${ref.slice(0, 40)} is not in the snapshot.`);
    if (chosen.includes(item)) return refuse(`The ref ${ref} is named twice.`);
    chosen.push(item);
  }
  const kinds = kindsOf(chosen);
  if (expect?.count !== undefined && expect.count !== chosen.length) return refuse(`The count ${expect.count} does not match the ${plural(chosen.length, 'ref')} named.`);
  if (expect?.kinds !== undefined) {
    const wanted = [...new Set(expect.kinds)].sort();
    if (wanted.length !== kinds.length || wanted.some((kind, at) => kind !== kinds[at])) return refuse(`The kinds ${wanted.join(', ')} do not match the kinds of the refs named: ${kinds.join(', ')}.`);
  }

  deps.store.running = true;
  try {
    if (deps.confirm) {
      // Another batch is refused while this one waits for its yes.
      let yes = false, failure: string | undefined;
      try {
        yes = await deps.confirm(chosen, snapshot);
      } catch (error) {
        failure = messageOf(error);
      }
      if (failure !== undefined) return refuse(`The confirmation could not be asked (${failure}). Nothing was done.`);
      if (!yes) return refuse('Declined. Nothing was done.', kinds);
    }
    try {
      await deps.audit.record(source, 'approve_all', true, {
        snapshot: snapshot.id, surface: origin.from, count: chosen.length, kinds, ...(deps.decision ? { decision: deps.decision } : {})
      });
    } catch (error) {
      // No intent on record, so nothing is carried out.
      const reason = `The audit log could not be written (${messageOf(error)}). Nothing was done.`;
      return { refused: reason, results: [], newSince: [], summary: { approved: 0, started: 0, notApproved: 0, newSince: 0 }, text: reason };
    }
    const read = async (): Promise<PendingList> => pendingApprovals(await deps.read(), deps.kinds());
    let fresh: PendingList | undefined, readError: string | undefined;
    try {
      fresh = await read();
    } catch (error) {
      readError = messageOf(error);
    }

    /** Whether the item still exists, as the offers are now. A method that refused leaves it; one that consumed it does not. */
    const exists = async (item: ApproveRef): Promise<boolean> => {
      try {
        return (await read()).known.has(item.ref);
      } catch {
        return false;
      }
    };
    /** A stage is read once more right before its call: the workflow may have moved on since the read above. */
    const lastLook = async (item: ApproveRef): Promise<[ItemState, string] | undefined> => {
      try {
        const now = (await read()).known.get(item.ref);
        if (!now) return ['gone', 'It does not wait for a yes any more.'];
        if (now.seal !== item.seal) return ['changed', 'It changed after the list was shown. Nothing was done.'];
        return now.why ? ['refused', now.why] : undefined;
      } catch (error) {
        return ['refused', messageOf(error)];
      }
    };
    const results: ItemResult[] = [];
    const notDone = new Set<string>();
    let auditError: string | undefined;
    const group = (item: ApproveRef) => item.run ?? item.workflow;
    const order = [...chosen].sort((one, other) => applyOrder[one.kind] - applyOrder[other.kind]);
    for (const item of order) {
      let state: ItemState, message: string | undefined;
      const now = fresh?.known.get(item.ref);
      const key = group(item);
      const looked = auditError === undefined && !signal?.aborted && item.kind === 'stage' && now && now.seal === item.seal && !now.why && !(key && notDone.has(key))
        ? await lastLook(item) : undefined;
      if (auditError !== undefined) [state, message] = ['notStarted', 'The audit log could not be written, so nothing more was started.'];
      else if (signal?.aborted) [state, message] = ['notStarted', 'The call was cancelled before this item.'];
      else if (origin.auto && !deps.squad.snapshot().autoApprove) [state, message] = ['notStarted', 'Auto approve was turned off before this item.'];
      else if (looked) [state, message] = looked;
      else if (readError !== undefined) [state, message] = ['refused', readError];
      else if (fresh?.off) [state, message] = ['refused', `${item.kind} is not enabled for approve-all`];
      else if (!now) [state, message] = ['gone', 'It does not wait for a yes any more.'];
      else if (now.seal !== item.seal) [state, message] = ['changed', 'It changed after the list was shown. Nothing was done.'];
      else if (now.why) [state, message] = ['refused', now.why];
      else if (key && notDone.has(key)) [state, message] = ['skipped', `Skipped: an earlier item of the same ${item.run ? 'run' : 'workflow'} was not approved.`];
      else {
        try {
          const text = await executeOffer(deps.squad, now.offer, origin, origin.by ?? origin.from);
          [state, message] = ['done', item.kind === 'step' ? `${item.title} started; the worker is running.` : text];
        } catch (error) {
          message = messageOf(error);
          // A rule of the batch or a moved stage says so; a merge that fails has failed; another method that threw and left the
          // item there refused it (it was busy, needed a choice, was being checked); one that consumed it failed.
          if (error instanceof BatchChanged) state = 'changed';
          else if (error instanceof BatchRefusal) state = 'refused';
          else state = item.kind !== 'merge' && await exists(item) ? 'refused' : 'failed';
        }
      }
      if ((state === 'failed' || state === 'refused') && key) notDone.add(key);
      message = message === undefined ? undefined : redactSecrets(flat(message)).slice(0, messageLimit);
      const subject = item.kind === 'plan' ? { planId: item.plan } : item.kind === 'stage' ? { workflowId: item.workflow } : { runId: item.run };
      const stageStep = item.kind === 'stage' ? now?.offer.shown.stage?.index : undefined;
      results.push({ ref: item.ref, kind: item.kind, title: item.title, state, ...subject, ...(stageStep === undefined ? {} : { step: stageStep }), ...(message ? { message } : {}) });
      if (state === 'notStarted' && auditError !== undefined) continue;
      try {
        await deps.audit.record(source, `approve_all_${item.kind}`, state === 'done', {
          snapshot: snapshot.id, ref: item.ref, ...subject, surface: origin.from, via: 'approve-all', ...(origin.by ? { by: origin.by } : {}), state
        }, state === 'done' ? undefined : message);
        // Nobody said yes to this one: `approve` and `approveStage` write the entry of a plan and a stage.
        if (origin.auto && item.kind === 'step' && state === 'done') await deps.audit.record(source, 'auto_approve', true, { kind: 'step', ...subject });
      } catch (error) {
        // The results so far are kept: what was approved was approved. The rest is not started.
        auditError = messageOf(error);
      }
    }

    // What waits now and was not in the snapshot is not approved; it is named so that the reviewer lists again.
    const seen = new Set(snapshot.items.map(item => item.ref));
    const newSince = new Map<string, { ref: string; kind: BatchKind; title: string }>();
    let last: PendingList | undefined;
    try {
      last = await read();
    } catch {
      // The picture before is what there is.
    }
    for (const list of [fresh, last]) for (const item of list?.items ?? []) if (!seen.has(item.ref)) newSince.set(item.ref, { ref: item.ref, kind: item.kind, title: item.title });
    const done = results.filter(item => item.state === 'done');
    const summary = {
      approved: done.filter(item => item.kind !== 'step').length, started: done.filter(item => item.kind === 'step').length,
      notApproved: results.length - done.length, newSince: newSince.size
    };
    const note = auditError === undefined ? '' : ` The audit log could not be written (${auditError}); the items after it were not started.`;
    return { results, newSince: [...newSince.values()], summary, text: summaryText(results, newSince.size) + note, ...(auditError === undefined ? {} : { error: `The audit log could not be written: ${auditError}` }) };
  } finally {
    deps.store.running = false;
  }
}
