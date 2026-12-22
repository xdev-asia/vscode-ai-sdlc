/**
 * Auto approve (`xdevAi.squad.autoApprove`, docs/specs/2026-12-22-auto-approve-design.md): the stages of a workflow go on without a
 * person as long as every review and check passes, up to a Release draft that waits. Every approval goes through the method its button
 * uses, so each refusal of that method holds here. Nothing of this is saved: a window that opens again starts nothing by itself.
 */
import type { SquadChat } from './squad-chat';
import type { StartedRun } from './squad-types';
import { workflowStage, type Workflow, type WorkflowStage } from './workflow';

/** Asked before each approval and each start: the switch is on, and nobody pressed Stop since the work began. */
type Goes = () => boolean;

interface Going {
  /** The stages that go on now in this window. */
  work?: Promise<void>;
  /** Build ended while the stages were going on, after they last read the workflow. */
  again?: { id: string; goes: Goes };
  /** The workflow whose stages an MCP client or an agent of the chat asks for one by one: nothing is started beside it. */
  client?: string;
  /**
   * The drafts that ended in this window and wait, by workflow and stage, each with why it is not to be approved without a person: its
   * role said it is not done, or wrote no document. Empty for a whole one. A draft that is not here is never approved by itself.
   */
  readonly drafts: Map<string, string>;
}
const goings = new WeakMap<SquadChat, Going>();
function of(chat: SquadChat): Going {
  const found = goings.get(chat) ?? { drafts: new Map<string, string>() };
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

/** A draft of the stage was saved; `doubt` says why a person has to read it. */
export function draftSaved(chat: SquadChat, id: unknown, step: unknown, doubt = ''): void {
  of(chat).drafts.set(keyOf(id, step), doubt);
}

/** Why the draft that waits needs a person, as its role said; undefined for a whole one and for one this window did not see end. */
export function draftDoubt(chat: SquadChat, id: unknown, step: unknown): string | undefined {
  return of(chat).drafts.get(keyOf(id, step)) || undefined;
}

/** Keeps who asks for the stages of the workflow now, a client or a person in xDev; returns what puts the earlier answer back. */
export function drivenBy(chat: SquadChat, id: unknown, client: boolean): () => void {
  const going = of(chat), before = going.client;
  going.client = client ? String(id) : undefined;
  return () => { going.client = before; };
}

export function whileOn(chat: SquadChat): Goes {
  const stops = chat.stopCount();
  return () => chat.options().autoApprove === true && chat.stopCount() === stops;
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

/** Every run of the Build stage is finished, by a write of this window. */
export function buildDone(chat: SquadChat, id: string): void {
  const going = of(chat);
  if (going.client === id) return;
  const goes = whileOn(chat);
  if (going.work) going.again = { id, goes };
  else goOn(chat, id, goes);
}

/** Resolves when the stages that go on now have stopped. For the tests. */
export async function settled(chat: SquadChat): Promise<void> {
  while (of(chat).work) await of(chat).work;
}

function goOn(chat: SquadChat, id: string, goes: Goes, ready?: number): void {
  const going = of(chat);
  if (going.work || !goes()) return;
  going.work = stages(chat, id, ready, goes).catch(error => pause(chat, error)).finally(() => {
    going.work = undefined;
    const { again } = going;
    going.again = undefined;
    if (again) goOn(chat, again.id, again.goes);
  });
}

/** Approves what is ready and starts what comes next, until something needs a person. `ready` is the stage whose draft has just ended. */
async function stages(chat: SquadChat, id: string, ready: number | undefined, goes: Goes): Promise<void> {
  for (;;) {
    await chat.idle();
    of(chat).again = undefined;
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
    await (await chat.startStage(id, step)).finished;
    // Approving Lead's plan completes its stage, so the next round goes on from there; a plan that waits for a choice does not.
    if (stage.kind !== 'plan') ready = step;
    else if (chat.read().workflow?.approved.length === step) return;
  }
}

/** Approves the draft of the stage that has just ended, and says whether it did. */
async function approveReady(chat: SquadChat, id: string, step: number, goes: Goes): Promise<boolean> {
  const { workflow } = chat.read(), stage = workflowStage(workflow), { drafts } = of(chat), doubt = drafts.get(keyOf(id, step));
  if (!goes() || doubt === undefined || !workflow?.draft || !stage || workflow.id !== id || workflow.approved.length !== step || isRelease(stage)) return false;
  if (stage.kind === 'verify' && !passed(workflow)) return false;
  if (doubt) {
    await pause(chat, new Error(doubt));
    return false;
  }
  await chat.approveStage(id, step, workflow.draft, { draft: workflow.draft, signal: new AbortController().signal }, { auto: true });
  return true;
}

const passed = ({ checks }: Workflow) => Boolean(checks?.length) && checks!.every(check => check.ok);

async function pause(chat: SquadChat, error: unknown): Promise<void> {
  const text = `Auto approve paused: ${error instanceof Error ? error.message : 'unknown error'} Continue in Workflow.`;
  await chat.write(state => { state.entries.push({ author: 'Squad', text }); }).catch(() => undefined);
}

/** The run a stage started, with what auto approve does when it ends. */
export function thenReady(chat: SquadChat, started: StartedRun, id: string, step: number, client: boolean, goes: Goes): StartedRun {
  return { finished: started.finished.then(async entries => {
    await stageReady(chat, id, step, client, goes);
    return entries;
  }) };
}
