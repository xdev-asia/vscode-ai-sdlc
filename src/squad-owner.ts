/**
 * The card of product owner mode (docs/specs/2026-12-24-product-owner-mode-design.md, part 6): what the top of the Workflow tab says and
 * the one button that goes on. It is worked out from what is saved and from what works now, so it cannot outlive its reason.
 */
import { goesOn, runWaits, whyPerson } from './squad-auto';
import type { SquadChat } from './squad-chat';
import { runName, stoppedText, type RunRecord, type RunStep } from './squad-types';
import { reviewsOf } from './squad-workflow';
import { runCheckState } from './run-check';
import { answerBefore, parseQuestions, requirementState, workflowStage, type Question, type RequirementState } from './workflow';

export interface OwnerAction {
  /**
   * `draft`, `plan`, `verify`: does the work of the stage; `approve`: a yes to the draft that waits, after which the stages go on;
   * `answer`: sends an answer to Lead's question; `step`: runs the next step of `run`; `run`, `chat`: opens the run or Chat.
   */
  kind: 'draft' | 'plan' | 'verify' | 'approve' | 'answer' | 'step' | 'run' | 'chat';
  label: string;
  run?: string;
}

export interface OwnerCard {
  state: 'idea' | 'requirements' | 'working' | 'needs' | 'release';
  stage?: string;
  /** What works now, or what the person is needed for, in one sentence. */
  text?: string;
  who?: string;
  /** What the drafts, the plans and the runs of the workflow have cost, in USD. */
  costUsd?: number;
  /** The comment of a Send back that gave no new draft: it is still to be sent. */
  comment?: string;
  /** The questions of the requirements, with the answer the person gave before. */
  questions?: (Question & { answer?: string })[];
  action?: OwnerAction;
  /** Release: what each requirement came to, the checks, the AI reviews, and the runs with their changes. */
  requirements?: { id: string; text: string; state: RequirementState }[];
  checks?: { passed: number; total: number };
  reviews?: { count: number; sameAccount: number };
  runs?: { id: string; title: string; changed: boolean }[];
  /** The Release stage is approved too. */
  released?: boolean;
  /** It is, and the changelog could not be committed everywhere. */
  unfinished?: boolean;
}

type Needs = { text: string; action: OwnerAction };

const line = (text: string | undefined, most = 400) => {
  const one = (text ?? '').replace(/\s+/g, ' ').trim();
  return one.length > most ? `${one.slice(0, most - 1)}…` : one;
};
const ended = (step: RunStep) => step.status === 'done' || step.status === 'skipped';

/** The card, or undefined outside product owner mode. `busy` and `status` are those of the snapshot: work here or in another window. */
export function ownerCard(chat: SquadChat, now: { chatBusy: boolean; busyRuns: readonly string[]; status: string; issue?: string }): OwnerCard | undefined {
  if (!chat.options().requirementsWait) return undefined;
  const { workflow } = chat.read();
  if (!workflow) return { state: 'idea' };
  const stage = workflowStage(workflow), runs = chat.linkedRuns(workflow);
  const costUsd = Number(((workflow.draftUsd ?? 0) + runs.reduce((sum, run) => sum + run.costUsd, 0)).toFixed(4));
  const base = { ...(stage ? { stage: stage.name } : {}), costUsd };
  const at = runs.find(run => now.busyRuns.includes(run.id));
  // Requirements that are written wait for the person, also while the chat is told that they are ready.
  const written = !workflow.approved.length && Boolean(workflow.draft);
  if (stage && (at || now.chatBusy || goesOn(chat) && (!written || workflow.sentBack))) {
    const step = at?.steps.find(item => item.status === 'running') ?? [...at?.steps ?? []].reverse().find(ended);
    return { state: 'working', ...base, text: now.status || 'The next stage starts…', who: step && stage.kind === 'build' ? `${step.role} (${step.profile})` : stage.role };
  }
  if (!stage || stage.kind === 'release' && workflow.draft) {
    const trace = chat.traceRuns(workflow), checks = workflow.checks ?? [], reviews = runs.map(reviewsOf), failed = stage ? [] : (workflow.released ?? []).filter(item => item.error);
    return {
      state: 'release', ...base, ...(stage ? {} : { released: true }),
      // An entry that Lead did not finish is no release that is ready.
      ...(stage && workflow.doubt ? { state: 'needs' as const, text: `${workflow.doubt} Write the changelog entry in the field below, then approve it.`, action: { kind: 'approve' as const, label: 'Approve and commit changelog' } } : {}),
      ...(failed.length ? {
        unfinished: true,
        text: `The release is approved, but the changelog was not committed: ${failed.map(({ repo, error }) => `${repo === '.' ? '' : `${repo}: `}${line(error)}`).join('; ')}. Commit it by hand on the branch of the run.`
      } : {}),
      requirements: (workflow.requirements ?? []).map(item => ({ ...item, state: requirementState(item, trace) })),
      checks: { passed: checks.filter(check => check.ok).length, total: checks.length },
      reviews: { count: reviews.reduce((sum, item) => sum + item.count, 0), sameAccount: reviews.reduce((sum, item) => sum + item.sameAccount, 0) },
      runs: runs.map(run => ({ id: run.id, title: runName(run), changed: Boolean(run.trees?.some(tree => tree.commit)) }))
    };
  }
  if (written) {
    const questions = parseQuestions(workflow.draft!).map(question => {
      const answer = answerBefore(question, workflow.decisions);
      return { ...question, ...(answer ? { answer } : {}) };
    });
    const { sentBack } = workflow, why = line(sentBack?.why) || 'The work ended before it was there.';
    const text = [sentBack && `The new draft was not written: ${why}${/[.!?…]$/.test(why) ? '' : '.'} This is the draft you sent back. Send it back again, or approve it.`, workflow.doubt].filter(Boolean).join(' ');
    return { state: 'requirements', ...base, ...(text ? { text } : {}), ...(sentBack?.comment ? { comment: sentBack.comment } : {}), questions };
  }
  return { state: 'needs', ...base, ...needs(chat, runs, now.issue) };
}

/** Why the work stands still at a stage after the requirements, and what goes on from there. */
function needs(chat: SquadChat, runs: readonly RunRecord[], issue: string | undefined): Needs {
  const { workflow, plan } = chat.read(), stage = workflowStage(workflow)!;
  if (plan) {
    return { text: plan.id === workflow!.planId ? 'Lead\'s plan waits for you in Chat.' : 'A plan in Chat waits for you, and nothing goes on before it.', action: { kind: 'chat', label: 'Open the plan' } };
  }
  const driven = workflow!.client ? 'An AI client drives this workflow and asks for each stage itself. ' : '';
  switch (stage.kind) {
    case 'plan': {
      const reply = workflow!.planReply;
      if (reply && 'asks' in reply) return { text: `Lead asks: ${line(reply.asks, 2_000)}`, action: { kind: 'answer', label: 'Answer and go on' } };
      if (reply) return { text: `Lead's plan could not be used: ${reply.fault}`, action: { kind: 'plan', label: 'Ask Lead again' } };
      return { text: driven + (line(issue) || 'Lead has not made the plan yet.'), action: { kind: 'plan', label: 'Go on' } };
    }
    case 'build': return runs.map(runNeeds).find(Boolean) ?? { text: 'No run of this workflow is open. Look in Chat for what became of it.', action: { kind: 'chat', label: 'Open Chat' } };
    case 'verify': {
      const checks = workflow!.checks ?? [], failed = checks.filter(check => !check.ok), again = { kind: 'verify', label: 'Run the checks again' } as const;
      if (failed.length) return { text: `${failed.length} of ${checks.length} checks failed: ${line([...new Set(failed.map(check => check.command))].join(', '))}.`, action: again };
      if (checks.length) {
        const stale = runs.some(run => run.trees?.some(tree => tree.commit) && runCheckState({ ...run, override: undefined }).state !== 'passed');
        const why = whyPerson(chat, workflow!);
        if (stale) return { text: line(why ?? 'The checks do not cover the runs as they are now.'), action: again };
        return { text: why ?? 'Every check passes.', action: { kind: 'approve', label: 'Approve and go on' } };
      }
      const waits = runs.map(runWaits).find(Boolean), run = { kind: 'verify', label: 'Run the checks' } as const;
      if (waits) return { text: `${waits} Read it in Chat, under Worker runs, then run the checks.`, action: run };
      const set = (runs.flatMap(record => record.trees ?? []).map(tree => tree.target)).concat('.').some(target => chat.host?.verifyCommands?.(target === '.' ? undefined : target).length);
      return { text: driven + (set ? line(issue) || 'The checks have not run yet.' : 'No check command is set. Name one in the setting xdevAi.sdlc.verifyCommands, such as “npm test”.'), action: run };
    }
    default: {
      if (workflow!.draft) return { text: workflow!.doubt ?? `The ${stage.name} is written and waits for you.`, action: { kind: 'approve', label: 'Approve and go on' } };
      const first = !workflow!.approved.length;
      return {
        text: driven + (line(issue) || (first ? 'The requirements are not written yet.' : `The ${stage.name} is not written yet.`)),
        action: { kind: 'draft', label: first ? 'Write the requirements' : 'Go on' }
      };
    }
  }
}

/** What an active run that does not work waits for. */
function runNeeds(run: RunRecord): Needs | undefined {
  if (run.status !== 'active') return undefined;
  const index = run.steps.findIndex(step => !ended(step)), step = run.steps[index], before = run.steps.slice(0, index < 0 ? undefined : index).reverse().find(item => item.status === 'done');
  const open = { kind: 'run', label: 'Open the run', run: run.id } as const;
  if (step?.status === 'blocked') return { text: `${step.role} asks: ${line(step.question || step.summary)}`, action: open };
  if (step?.status === 'failed' && step.summary?.startsWith(stoppedText)) return { text: `${step.role} was stopped.`, action: { kind: 'step', label: 'Go on', run: run.id } };
  if (step?.status === 'failed') return { text: `${step.role} failed: ${line(step.summary)}`, action: open };
  if (step?.status === 'terminal') return { text: `${step.role} is open in a terminal.`, action: open };
  if (before && !before.marked && before.gate?.verdict !== 'pass' && !handedOver(run, before)) {
    return { text: before.gate ? before.gate.failed ? line(`${before.role}: ${before.gate.reason}`) : `The review of ${before.role} asks for changes: ${line(before.gate.reason, 2_000)}` : `${before.role} has not been reviewed.`, action: open };
  }
  return { text: step ? `The work stopped before ${step.role}.` : 'The run is not finished.', action: step ? { kind: 'step', label: 'Go on', run: run.id } : open };
}

/** What this review step found has become a step of its own, which comes next. */
const handedOver = (run: RunRecord, step: RunStep) => run.steps[run.steps.indexOf(step) + 1]?.feedback === true;
