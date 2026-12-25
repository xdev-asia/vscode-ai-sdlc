/**
 * Auto approve (`xdevAi.squad.autoApprove`, docs/specs/2026-12-22-auto-approve-design.md): the stages of a workflow go on without a
 * person as long as every review and check passes, up to a Release draft that waits. Every approval goes through the method its button
 * uses, so each refusal of that method holds here. That stages go on is never saved: a window that opens again starts nothing by itself.
 */
import { repoName, runCheckState } from './run-check';
import type { SquadChat } from './squad-chat';
import { runName, type RunRecord, type SquadChatEntry, type StartedRun } from './squad-types';
import { workflowStage, type Workflow, type WorkflowStage } from './workflow';

/** Asked before each approval and each start: the switch is on, and `stop`, which the next press of Stop aborts, is not. */
interface Goes {
  (): boolean;
  stop: AbortSignal;
}

interface Going {
  /** The stages that go on now in this window. */
  work?: Promise<void>;
  /** Build ended, or the person approved the requirements, while the stages were going on, after they last read the workflow. */
  again?: { id: string; goes: Goes };
  /** How many pieces of work are about to begin or have just ended here, see `inOneGo`. */
  soon: number;
  /** The drafts that ended in this window and wait, by workflow and stage. The stages go on from no other draft. */
  readonly drafts: Set<string>;
}
const goings = new WeakMap<SquadChat, Going>();
function of(chat: SquadChat): Going {
  const found = goings.get(chat) ?? { soon: 0, drafts: new Set<string>() };
  goings.set(chat, found);
  return found;
}

/** The stage that ships. A text workflow of version 1 has it by name. It is never approved here. */
export const isRelease = (stage: Pick<WorkflowStage, 'kind' | 'name'>): boolean => stage.kind === 'release' || /^release$/i.test(stage.name.trim());

const keyOf = (id: unknown, step: unknown) => `${id}#${step}`;

/** The work of a stage starts: what an earlier try left is not its draft. */
export function draftBegins(chat: SquadChat, id: unknown, step: unknown): void {
  of(chat).drafts.delete(keyOf(id, step));
}

/** A draft of the stage was saved. */
export function draftSaved(chat: SquadChat, id: unknown, step: unknown): void {
  of(chat).drafts.add(keyOf(id, step));
}

/**
 * Why a person has to read the run before the work goes on, undefined when nothing is missing. A step before the last one was read by
 * who started the next: a passing review, or the person. The last one has only its review, or the person who marked it done.
 */
export function runWaits(record: RunRecord): string | undefined {
  const name = `the run “${runName(record)}”`, last = record.steps.at(-1);
  if (record.status === 'active') return `The run “${runName(record)}” is still active and waits for you.`;
  if (record.status !== 'done') return `The run “${runName(record)}” was finished before its steps were done.`;
  if (!record.steps.some(step => step.status === 'done')) return `No step of ${name} was done.`;
  const lost = record.trees?.find(tree => tree.files === undefined);
  if (lost) return `The work of ${name} in ${repoName(lost.target)} is not committed.`;
  if (last?.status !== 'done' || last.marked || last.gate?.verdict === 'pass') return;
  if (last.gate?.failed) return `The review of ${last.role} in ${name} could not be made.`;
  return last.gate ? `The review of ${last.role} in ${name} asks for changes.` : `${last.role} in ${name} has not been reviewed.`;
}

/** Why the checks of the Verify stage do not say that the work is right as it is now. That a check failed is said by `approveStage`. */
function checksWait(chat: SquadChat, workflow: Workflow): string | undefined {
  for (const record of chat.linkedRuns(workflow)) {
    // A client started the checks, and no person has read what the reviews left open.
    const waits = record.status === 'active' || workflow.client ? runWaits(record) : undefined;
    if (waits) return waits;
    if (!record.trees?.some(tree => tree.commit)) continue;
    const { state, reasons } = runCheckState({ ...record, override: undefined });
    if (state !== 'passed') return `The checks do not cover the run “${runName(record)}”. ${reasons.join(' ')}`;
  }
}

/** The first stage says what is built. In product owner mode (xdevAi.squad.autoApprove `afterRequirements`) a person settles it. */
export const ownerSettles = (chat: SquadChat, workflow: Workflow, owner = chat.options().requirementsWait): boolean => owner === true && !workflow.approved.length;

/**
 * With the switch on, the stages it leaves to a person are left to the one here: a teammate's yes to them is asked for, also when
 * `xdevAi.squad.team.teammateApprovals` says `apply`, which a repository may set for everyone who opens it.
 */
export function personHere(chat: SquadChat): boolean {
  const { workflow } = chat.read(), stage = workflowStage(workflow);
  return chat.options().autoApprove === true && Boolean(workflow && stage) && (isRelease(stage!) || ownerSettles(chat, workflow!));
}

/** Why the setting is not the yes to the draft that waits, and a person is asked; undefined when it is. `owner`: product owner mode is on. */
export function whyPerson(chat: SquadChat, workflow: Workflow, owner = chat.options().requirementsWait): string | undefined {
  const stage = workflowStage(workflow);
  if (stage && isRelease(stage)) return 'A person approves the Release stage.';
  if (ownerSettles(chat, workflow, owner)) return `${workflow.doubt ? `${workflow.doubt} ` : ''}You approve the requirements.`;
  return workflow.doubt ?? (stage?.kind === 'verify' && passed(workflow) ? checksWait(chat, workflow) : undefined);
}

/**
 * Keeps who asks for the stages of the workflow now, a client or a person in xDev, for every window; returns what puts the earlier
 * answer back. Nothing is started beside a client.
 */
export async function drivenBy(chat: SquadChat, id: unknown, client: boolean): Promise<() => Promise<void>> {
  const { workflow } = chat.read(), before = workflow?.client === true;
  const set = (value: boolean) => chat.write(state => {
    if (state.workflow?.id !== id) return;
    delete state.workflow!.client;
    if (value) state.workflow!.client = true;
  });
  if (workflow?.id !== id || before === client) return async () => undefined;
  await set(client);
  return () => set(before).catch(() => undefined);
}

/** `stop` is `chat.stopSignal()` of the moment the work began, so that a Stop pressed since then counts. */
export function whileOn(chat: SquadChat, stop = chat.stopSignal()): Goes {
  return Object.assign(() => chat.options().autoApprove === true && !stop.aborted, { stop });
}

/**
 * The draft or the checks of a stage have ended. For a client the stage is approved, when it can be, before the answer goes back; for a
 * person the stages go on by themselves from here.
 */
export async function stageReady(chat: SquadChat, id: string, step: number, client: boolean, goes = whileOn(chat)): Promise<void> {
  if (!client) return goOn(chat, id, goes, step);
  try {
    await approveReady(chat, id, step, goes);
  } catch (error) {
    await pause(chat, error);
  }
}

/** Every run of the Build stage is finished, by a write of this window. `stop` is of the moment the last one began to end. */
export async function buildDone(chat: SquadChat, id: string, stop: AbortSignal): Promise<void> {
  const going = of(chat), { workflow } = chat.read(), goes = whileOn(chat, stop);
  if (!goes() || workflow?.id !== id || workflow.client) return;
  const why = chat.linkedRuns(workflow).map(runWaits).find(Boolean);
  if (why) return pause(chat, new Error(`${why} Read it under Worker runs before you run the checks.`));
  if (going.work) going.again = { id, goes };
  else goOn(chat, id, goes);
}

/** A person said yes in product owner mode, and the team works from here. `goes` is of the moment before the yes was kept. */
export function goOnAfterYes(chat: SquadChat, id: string, goes: Goes): void {
  const going = of(chat);
  if (!goes() || chat.read().workflow?.client) return;
  if (going.work) going.again = { id, goes };
  else goOn(chat, id, goes);
}

/**
 * Does `work`, which saves something and then begins what follows. Between the two nothing works yet, and what a page reads in that
 * moment is not the person's turn.
 */
export async function inOneGo<T>(chat: SquadChat, work: () => Promise<T>): Promise<T> {
  const going = of(chat);
  going.soon++;
  try {
    return await work();
  } finally {
    going.soon--;
    chat.changed();
  }
}

/** The stages go on now in this window, also in the moment between two of them. */
export const goesOn = (chat: SquadChat): boolean => Boolean(of(chat).work) || of(chat).soon > 0;

/** Resolves when the stages that go on now have stopped. For the tests. */
export async function settled(chat: SquadChat): Promise<void> {
  while (of(chat).work) await of(chat).work;
}

function goOn(chat: SquadChat, id: string, goes: Goes, ready?: number): void {
  const going = of(chat);
  if (going.work || !goes()) return;
  // Who pressed Stop needs no reason why it stopped.
  going.work = stages(chat, id, ready, goes).catch(error => goes.stop.aborted ? undefined : pause(chat, error)).finally(() => {
    going.work = undefined;
    chat.changed();
    const { again } = going;
    going.again = undefined;
    if (again) goOn(chat, again.id, again.goes);
  });
}

/** Approves what is ready and starts what comes next, until something needs a person. `ready` is the stage whose draft has just ended. */
async function stages(chat: SquadChat, id: string, ready: number | undefined, goes: Goes): Promise<void> {
  for (;;) {
    await chat.idle();
    // A round for a draft can end without a look at what follows, so what waits for that look is kept.
    if (ready === undefined) of(chat).again = undefined;
    const { workflow, plan } = chat.read(), stage = workflowStage(workflow);
    if (!goes() || !workflow || !stage || workflow.id !== id) return;
    const step = workflow.approved.length;
    if (ready !== undefined) {
      if (ready !== step || !await approveReady(chat, id, step, goes)) return;
      ready = undefined;
      continue;
    }
    // A draft or a plan that waited before is the person's to read, and Build ends by its runs.
    if (workflow.draft || plan || stage.kind === 'build') return;
    await (await chat.startStage(id, step, goes.stop)).finished;
    // Approving Lead's plan completes its stage, so the next round goes on from there; a plan that waits for a choice does not.
    if (stage.kind !== 'plan') ready = step;
    else if (chat.read().workflow?.approved.length === step) return;
    // Build ended with something for the person to read: `buildDone` said what.
    else if (workflowStage(chat.read().workflow)?.kind === 'verify' && chat.linkedRuns(chat.read().workflow!).some(runWaits)) return;
  }
}

/** Approves the draft of the stage that has just ended, and says whether it did. */
async function approveReady(chat: SquadChat, id: string, step: number, goes: Goes): Promise<boolean> {
  const { workflow } = chat.read(), stage = workflowStage(workflow);
  if (!goes() || !of(chat).drafts.has(keyOf(id, step)) || !workflow?.draft || !stage || workflow.id !== id || workflow.approved.length !== step || isRelease(stage)) return false;
  if (stage.kind === 'verify' && !passed(workflow)) return false;
  const why = whyPerson(chat, workflow);
  // In product owner mode this is where the person comes in, and no pause.
  if (why && ownerSettles(chat, workflow) && !workflow.doubt) {
    await chat.write(state => { state.entries.push({ author: 'Squad', text: 'The requirements are ready. Read them in Workflow, answer the questions, and approve them to start the work.' }); });
    return false;
  }
  if (why) {
    await pause(chat, new Error(why));
    return false;
  }
  await chat.approveStage(id, step, workflow.draft, { draft: workflow.draft, signal: goes.stop }, { auto: true });
  return true;
}

const passed = ({ checks }: Workflow) => Boolean(checks?.length) && checks!.every(check => check.ok);

async function pause(chat: SquadChat, error: unknown): Promise<void> {
  const why = error instanceof Error ? error.message : 'unknown error', text = `Auto approve paused: ${why} Continue in Workflow.`;
  await chat.write(state => { state.entries.push({ author: 'Squad', text }); }).catch(() => undefined);
  // The stage that waits says why too. One with a draft or a plan has that to show.
  const { workflow } = chat.read();
  if (workflow && !workflow.draft && !workflow.planId) chat.workflowIssue = { id: workflow.id, step: workflow.approved.length, text: why };
}

/** The run a stage started, with what auto approve does when it ends. */
export function thenReady(chat: SquadChat, started: StartedRun, id: string, step: number, client: boolean, goes: Goes): StartedRun {
  return { finished: inOneGo(chat, async () => {
    const entries = await started.finished;
    await stageReady(chat, id, step, client, goes);
    return entries;
  }) };
}

/**
 * Starts the runs of a plan that was just approved, as many as may work now. With auto approve on nobody starts the ones that found no
 * free place, so they start when the others have ended, as long as each of those ended well. One that a person took meanwhile is theirs.
 */
export async function startAll(chat: SquadChat, ids: readonly string[], goes = whileOn(chat), signal?: AbortSignal): Promise<SquadChatEntry[]> {
  const replies: SquadChatEntry[] = [];
  for (let left = [...ids]; ;) {
    const batch = left.splice(0, Math.max(1, chat.options().maxParallel - chat.runsWorking()));
    replies.push(...await chat.startRuns(batch, signal));
    left = left.filter(id => { const saved = chat.run(id); return saved?.status === 'active' && !chat.busyRun(id) && saved.steps.every(step => !step.attempts); });
    if (!left.length || signal?.aborted || !goes()) return replies;
    const why = batch.map(id => chat.run(id)).map(record => record && runWaits(record)).find(Boolean);
    if (!why) continue;
    await pause(chat, new Error(`${why} ${left.length} more task${left.length === 1 ? ' has' : 's have'} not started.`));
    return replies;
  }
}
