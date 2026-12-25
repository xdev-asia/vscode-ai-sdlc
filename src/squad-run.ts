/**
 * SquadChat's methods for runs: their steps, workers, AI reviews, services, and checks, and finishing a run.
 * Each function is the body of the SquadChat method of the same name and takes the chat first; the method calls it.
 * Code here reaches other methods through `chat`, so that a method replaced on an instance is the one that runs.
 */
import { createHash } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { chat as chatApi } from './core';
import type { Role } from './squad';
import { repoName } from './run-check';
import { limited, maskValues, outputTail, readService, serviceEntry, waitReady, type ServiceRead } from './squad-services';
import { checksSetting, leftRunningText, mayRun, notAgreedText, type AgreementState } from './command-agreement';
import { handoffFor, lastText, type HandoffObject } from './squad-handoff';
import { sessionFolder } from './squad-storage';
import { readCodexTranscript, readTranscript, type TranscriptItem } from './squad-transcript';
import {
  cannotClose, cmdRefuses, editsFiles, limitReached, newestSession, parseGateOutput, parseWorkerOutput, retryLine, retryRaise, retryRung, sameFolder, shellProblem, shellStuck, summaryLimitFor, validCommand, withTrailers,
  WorkerError, type DroppedCommand, type WorkerCause, type WorkerRequest, type WorkerResult
} from './squad-worker';
import { commandTable, testRunnerPrompt } from './xdev-run';
import { addCounts, addRunUsage, type TokenCounts } from './squad-tokens';
import { terminalProfileId, terminalProviders, type TerminalProfile } from './terminal-profiles';
import type { VerifyCheck } from './workflow';
import type { SquadChat } from './squad-chat';
import {
  checksStopped, claudeAgent, continuableCauses, formatCost, formatTokens, gateChanges, historyLimit, limitMemoryMs, runName, ServiceFailure, shorten, stepLogLimit, stoppedText, stoppedWork, tokensUsed,
  workerCli, type ActiveRun, type Agent, type AgentKind, type Approver, type CliAgent, type GateVerdict, type Job, type ResumedSession, type RunRecord, type RunService,
  type RunSession, type RunStep, type RunTree, type StartedRun, type StepActivity, type StepChecks, type StepFix, type StepGate, type StepRaise, type StablePromptMode, type StepStatus, type TerminalKnowledge, type Thread,
  type WorkerHost, type ServicesConfig
} from './squad-types';
import {
  artifactNote, dataNote, gateEvidenceFor, headlessFor, knowledgeChanged, knowledgeUnchecked, knowledgeWithheld, inStableOrder, readOnlyGitNote, roleInstructions, stableSystem, stepContext as stepContextText, stepNotes, textOnly, withNotices,
  workerInstructions, workerText
} from './squad-prompts';
import { releaseDigests, stepDigests } from './squad-digest';
import { keepPlanned } from './squad-templates';
import { prunedLine, refusedLine } from './squad-memory';
import { buildDone } from './squad-auto';
import { completeBuild } from './squad-workflow';

/**
 * The account that takes over a worker step from `failed`, which has no usage left: an enabled account named in
 * `poolAccounts`, or with no names another account of the same CLI. Lead's account comes after every other one,
 * so an AI review of the step stays independent; before it, an account of the same CLI comes first, then the
 * one with the most quota left. Undefined when the user did not ask for a switch, or when no account is left.
 */
export async function successor(chat: SquadChat, failed: CliAgent, tried: ReadonlySet<string>): Promise<CliAgent | undefined> {
  const options = chat.options();
  if (options.onLimit !== 'switch' || !chat.host) return undefined;
  const since = Date.now() - limitMemoryMs;
  const candidates = chat.poolCandidates(await chat.directory(), options, failed.profile.provider).filter(profile => {
    const id = terminalProfileId(profile);
    return !tried.has(id) && (chat.limited.get(id) ?? 0) < since;
  });
  const used = await Promise.all(candidates.map(profile => chat.host?.quota?.(profile).catch(() => undefined)));
  const leadSeat = chat.squad.seat('Lead').account;
  const other = (profile: TerminalProfile) => Number(profile.provider !== failed.profile.provider);
  const lead = (profile: TerminalProfile) => Number(terminalProfileId(profile) === leadSeat);
  const ranked = candidates.map((profile, index) => ({ profile, index, used: used[index] ?? 50 }))
    // A reading of 100% means the account would stop at once too.
    .filter(item => item.used < 100)
    .sort((a, b) => lead(a.profile) - lead(b.profile) || other(a.profile) - other(b.profile) || a.used - b.used || a.index - b.index);
  return ranked.length ? claudeAgent(ranked[0].profile) : undefined;
}

/**
 * What a worker did in one headless session of a run: the newest session when none is named. Read from the
 * session file Claude Code or Codex keeps in the account's folder; nothing else of that folder is read.
 */
export async function transcript(chat: SquadChat, id: unknown, sessionInput?: unknown): Promise<{ session: RunSession; items: TranscriptItem[] }> {
  const record = chat.run(id);
  if (!record) throw new Error('This run is no longer available.');
  const session = sessionInput === undefined || sessionInput === null || sessionInput === ''
    ? record.sessions.at(-1) : record.sessions.find(candidate => candidate.sessionId === sessionInput);
  if (!session) throw new Error(record.sessions.length ? 'This run has no session with that id.' : 'This run has no headless session yet.');
  if (!/^[\w-]{1,80}$/.test(session.sessionId)) throw new Error('This session id cannot be read.');
  const tree = record.trees?.find(candidate => candidate.target === session.repo) ?? record.trees?.[0];
  const profile = (await chat.host?.profiles() ?? []).find(candidate => terminalProfileId(candidate) === session.profileId);
  if (!tree || !profile) throw new Error('The worktree or the account of this session was removed.');
  if (profile.provider === 'codex') return { session, items: await readCodexTranscript(profile.configDir, session.sessionId, tree.path) };
  if (profile.provider !== 'claude') throw new Error(`A transcript can be shown for Claude Code and Codex sessions only. Resume this ${terminalProviders[profile.provider].name} session in a terminal to read it.`);
  return { session, items: await readTranscript(join(sessionFolder(profile.configDir, tree.path), `${session.sessionId}.jsonl`), tree.path) };
}

/**
 * What a step of a run is doing or did, for watching it: the tool calls of the step while it works in this
 * window, else the transcript of the last session of its role. Without a step: the current one, or the last.
 */
export async function stepActivity(chat: SquadChat, id: unknown, stepInput?: unknown): Promise<StepActivity> {
  const record = chat.run(id);
  if (!record) throw new Error('This run is no longer available.');
  const current = record.status === 'active' ? chat.currentStep(record) : -1;
  const index = typeof stepInput === 'number' && Number.isInteger(stepInput) ? stepInput : current >= 0 ? current : record.steps.length - 1;
  const step = record.steps[index];
  if (!step) throw new Error('This run has no such step.');
  const job = chat.working.get(record.id);
  const working = Boolean(job) && index === current;
  const base = {
    runId: record.id, step: index, title: runName(record), role: step.role, account: step.profile, status: step.status, working, brief: step.brief,
    ...(step.summary ? { summary: step.summary } : {}), ...(step.status === 'blocked' && step.question ? { question: step.question } : {})
  };
  if (working && job?.live) {
    const { since, reads, edits, commands, problems } = job.live;
    return { ...base, source: 'live', since, counts: { reads, edits, commands, problems: problems ?? 0 }, total: job.logged ?? 0, items: job.log ?? [] };
  }
  const session = [...record.sessions].reverse().find(candidate => candidate.role === step.role && (!step.repo || !candidate.repo || candidate.repo === step.repo));
  if (!session) return { ...base, source: 'none', total: 0, items: [] };
  try {
    const { items } = await chat.transcript(record.id, session.sessionId);
    return {
      ...base, source: 'session', sessionId: session.sessionId, total: items.length,
      items: items.map((item, at) => ({ n: at + 1, kind: item.kind, text: item.text, ...(item.time ? { time: item.time } : {}) })).slice(-stepLogLimit)
    };
  } catch (error) {
    return { ...base, source: 'none', total: 0, items: [], note: error instanceof Error ? error.message : 'The session could not be read.' };
  }
}

export function treeFor(chat: SquadChat, record: RunRecord, step: Pick<Job, 'repo'>): RunTree | undefined {
  const trees = record.trees ?? [];
  return trees.find(tree => tree.target === step.repo) ?? (trees.length === 1 ? trees[0] : undefined);
}

/**
 * The shell commands a headless Claude Code worker of this job is given in "allowed_commands", and the configured
 * entries that were left out with the reason. Undefined for workers that get no command list: reviewers, Codex, and API agents.
 */
export function workerCommands(chat: SquadChat, job: { role: Role; kind?: AgentKind; accountId: string; repo?: string }): { allowed: string[]; dropped: DroppedCommand[] } | undefined {
  if (!chat.host || job.role === 'Review' || workerCli(job) !== 'claude') return undefined;
  const settings = chat.host.settings(job.role, job.repo ?? '.');
  return { allowed: [...settings.allowedCommands], dropped: [...settings.droppedCommands ?? []] };
}

/**
 * Runs the quality-gate commands (xdevAi.sdlc.verifyCommands) in every worktree of a run, keeps the results on the
 * run, and resolves with them. A second call while the checks run returns the same promise. Stop of the run ends
 * them: the promise is then rejected and nothing of them is kept.
 */
export function verifyRun(chat: SquadChat, id: unknown): Promise<VerifyCheck[]> {
  const record = chat.run(id);
  if (!record) return Promise.reject(new Error('Unknown run id.'));
  const running = chat.verifying.get(record.id);
  if (running) {
    return running.work ?? Promise.reject(new Error(running.step ? 'A step of this run is working. Run the checks when it ends.'
      : 'The Verify stage of the workflow is running the checks of this run. Wait for it to end.'));
  }
  const host = chat.host;
  if (!host?.check) return Promise.reject(new Error('Checks run only in a VS Code window with a workspace folder.'));
  // A run is busy also while no step is marked as working: Lead reviews a step in the worktree, or the next step is being started.
  if (chat.busyRun(record.id) || record.steps.some(step => step.status === 'running')) return Promise.reject(new Error('A step of this run is working. Run the checks when it ends.'));
  const trees = (record.trees ?? []).filter(tree => existsSync(tree.path));
  if (!trees.length) return Promise.reject(new Error(record.trees?.length ? 'The worktrees of this run were removed.' : 'This run has no worktree to check.'));
  const plan = trees.map(tree => ({ repo: tree.target, cwd: tree.path, commands: [...(host.verifyCommands?.(tree.target === '.' ? undefined : tree.target) ?? [])] }));
  if (!plan.some(target => target.commands.length)) {
    return Promise.reject(new Error('Set the checks to run in xdevAi.sdlc.verifyCommands, such as "npm test" and "npm run lint".'));
  }
  const controller = new AbortController();
  // The commands read the files as they are from now on, so what changes after this is not checked.
  const started = Date.now();
  const save = (checks: VerifyCheck[], running: boolean) => chat.write(state => {
    const saved = state.runs?.find(candidate => candidate.id === record.id);
    if (!saved) return;
    // Checks that another window started later read newer files; theirs stay.
    if (saved.verify && !saved.verify.running && (saved.verify.started ?? saved.verify.time) > started) return;
    // Checks that were stopped decided nothing, so nothing of them is kept.
    if (!running && controller.signal.aborted) saved.verify = undefined;
    else saved.verify = { started, time: Date.now(), ...(running ? { running } : {}), checks };
  });
  const work = (async () => {
    const checks: VerifyCheck[] = [];
    try {
      await save(checks, true);
      await runChecks(chat, record.id, plan, controller.signal, checks);
    } finally {
      // Steps of the run wait for this, so it ends also when the result cannot be saved.
      await save(checks, false).finally(() => {
        chat.verifying.delete(record.id);
        chat.changed();
      });
    }
    if (controller.signal.aborted) throw new Error(checksStopped);
    return checks;
  })();
  // A caller that stopped waiting must not leave a rejection nobody reads; those who wait still get it.
  work.catch(() => undefined);
  chat.verifying.set(record.id, { controller, work });
  return work;
}

/**
 * Runs the verify commands of `plan` (one entry per worktree) and pushes each result to `checks` as it ends, so a caller
 * keeps what ran when a later command throws. One code path for Run Checks and a step's checks: the agreement to the
 * list (`checksFor`), the service for the checks, the masked output, and the stop on `signal`. `quiet` says nothing in
 * the chat about a list that is not agreed to: the caller says it.
 */
export async function runChecks(
  chat: SquadChat, id: string, plan: readonly { repo: string; cwd: string; commands: readonly string[] }[], signal: AbortSignal, checks: VerifyCheck[] = [], quiet = false
): Promise<VerifyCheck[]> {
  const host = chat.host!;
  for (const target of plan) {
    if (signal.aborted) break;
    // One read for the checks of this repository: what runs is the list whose agreement was looked at.
    const list = target.commands.length ? await chat.checksFor(target.repo, target.commands, quiet ? undefined : id) : { commands: [] };
    if (list.failed) {
      checks.push(list.failed);
      continue;
    }
    const service = list.commands.length ? await chat.serviceForChecks(id, target.repo, target.cwd, signal) : undefined;
    try {
      if (service?.failed) checks.push(service.failed);
      // The command ran with the project's .env values and the service's variables: neither may reach the output shown.
      const masked = { ...host.checkEnv?.(target.cwd), ...service?.env };
      for (const command of service?.failed ? [] : list.commands) {
        if (signal.aborted) break;
        const result = await host.check!(target.cwd, command, signal, service?.env);
        checks.push({ repo: target.repo, command, ok: result.code === 0, code: result.code, ms: result.ms, output: maskValues(result.output, masked) });
      }
    } finally {
      await service?.release();
    }
  }
  return checks;
}

const isFolder = (path: string): boolean => {
  try { return statSync(path).isDirectory(); } catch { return false; }
};

/** What the step keeps of each check's output. */
export const checkTailLimit = 4_000;
/** What a fix round gets of each failed check: the end of its output, where a test runner prints the failures. */
export const fixTailLimit = 2_000;
/** The most failed checks one fix round gets. */
export const fixChecksLimit = 4;
const fixNote = 'These checks failed after your change. Fix the cause in this worktree. Do not weaken or delete a test to make it pass unless the task says so. Report as before.';
const reviewNote = 'The review asks for changes. Make them in this worktree, and keep what the review does not name. Report as before.';
/** What a fix round tells the worker: the checks that failed, or what a review asks for. */
const fixTask = (fix: StepFix) => fix.review === undefined ? { checks_failed: fix.failed, note: fixNote } : { review: fix.review, note: reviewNote };
const noVerifyLine = 'No verify command is set, so the step is not checked before review.';

/**
 * Runs the verify commands in the worktree of a step that ended done (xdevAi.squad.stepChecks), keeps the result on the
 * step and not on the run (`record.verify` keeps its meaning), and returns it. Undefined when nothing ran: the setting
 * is off, the step is not an Implement or Tests step of Claude Code, the host has no `check`, or no command is set (said
 * once per run). The run is held as checking meanwhile, so no step of it starts. A check that could not run (not agreed,
 * a service that did not start, stopped) is said once and is not a failure the worker could fix. A stop ends with the
 * stop's error and keeps nothing.
 */
export async function checkStep(chat: SquadChat, id: string, index: number, run: ActiveRun, rounds = 0): Promise<StepChecks | undefined> {
  if (chat.options().stepChecks === 'off') return undefined;
  const record = chat.run(id);
  const step = record?.steps[index];
  const host = chat.host;
  if (!record || !step || step.status !== 'done' || !editsFiles(step.role, 'work') || workerCli(step) !== 'claude' || !host?.check) return undefined;
  const tree = chat.treeFor(record, step);
  if (!tree || !existsSync(tree.path)) return undefined;
  const commands = [...(host.verifyCommands?.(tree.target === '.' ? undefined : tree.target) ?? [])];
  if (!commands.length) {
    await chat.updateRun(id, (_saved, state) => {
      if (!state.entries.some(entry => entry.run === id && entry.text === noVerifyLine)) state.entries.push({ author: 'Squad', run: id, text: noVerifyLine });
    }, run);
    return undefined;
  }
  if (chat.verifying.has(id)) throw new Error('The checks of this run are running. Run the step\'s checks when they end.');
  const status = run.status;
  run.status = `Checking ${step.role}…`;
  chat.verifying.set(id, { controller: run.controller, step: true });
  chat.changed();
  let results: VerifyCheck[];
  try {
    results = await runChecks(chat, id, [{ repo: tree.target, cwd: tree.path, commands }], run.signal, [], true);
  } finally {
    chat.verifying.delete(id);
    run.status = status;
    chat.changed();
  }
  // Stopped checks decided nothing, so nothing of them is kept.
  run.signal.throwIfAborted();
  const checks: StepChecks = {
    time: Date.now(), ok: results.length > 0 && results.every(check => check.ok),
    commands: results.map(({ command, code, ms }) => ({ command, code, ms })),
    failed: results.filter(check => !check.ok).map(({ command, code }) => ({ command, code })),
    rounds,
    // The run state is posted to the webview: only the end of each output stays on the step.
    results: results.map(check => ({ ...check, output: outputTail(check.output, checkTailLimit) }))
  };
  const notRun = results.filter(check => !check.ok && check.code === null);
  await chat.updateRun(id, (saved, state) => {
    saved.steps[index].checks = checks;
    if (notRun.length) {
      state.entries.push({
        author: 'Squad', run: id,
        text: `The checks did not run: ${notRun.map(check => `${check.command}: ${shorten(check.output, 300)}`).join(' ')} They are not sent to ${step.role}, which could not fix them.`
      });
    }
  }, run);
  return checks;
}

/** The failed checks a worker could fix: they ran and did not pass. */
function fixable(checks: StepChecks): VerifyCheck[] {
  return checks.results.filter(check => !check.ok && check.code !== null);
}

/** An output without what changes from run to run: durations such as `123ms`, `1.2s`, `duration_ms 41.5`. */
export function withoutTimings(output: string): string {
  return output
    .replace(/\b(duration_ms|time|elapsed)(\s*[:=]?\s*)\d+(?:\.\d+)?/gi, '$1$2#')
    .replace(/\d+(?:\.\d+)?\s?(?:ms|milliseconds?|secs?|seconds?|s|min|minutes?)\b/gi, '#');
}

/** What one round of failures is, to tell a round that changed nothing: the commands, their exit codes, and their output without timings. */
function failureHash(failed: readonly VerifyCheck[]): string {
  return createHash('sha256').update(JSON.stringify(failed.map(check => [check.repo, check.command, check.code, withoutTimings(check.output)]))).digest('hex');
}

/** The budget of one run of a step: its task's own, else the role's setting; 0 is no cap. */
function stepBudget(chat: SquadChat, record: RunRecord, step: RunStep): number {
  if (step.budgetUsd !== undefined) return step.budgetUsd;
  return chat.host?.settings(step.role, chat.treeFor(record, step)?.target ?? '.').budgetUsd ?? 0;
}

/** Why another run of a step would pass xdevAi.squad.stepMaxUsd, or undefined when it would not or there is no cap. */
function overStepCap(chat: SquadChat, record: RunRecord, step: RunStep): string | undefined {
  const cap = chat.options().stepMaxUsd;
  if (!(cap > 0)) return undefined;
  const spent = step.costUsd ?? 0;
  const budget = stepBudget(chat, record, step);
  // A run with no budget has no known most, so it could pass any cap.
  if (budget > 0 && spent + budget <= cap) return undefined;
  const usd = (value: number) => `$${value.toFixed(2)}`;
  const run = budget > 0 ? `one more run with its budget of ${usd(budget)} could pass` : 'a run with no budget (xdevAi.squad.workerBudgetUsd is 0) could pass';
  return `${step.role} has cost ${usd(spent)} so far, and ${run} xdevAi.squad.stepMaxUsd (${usd(cap)}).`;
}

/**
 * After checks that failed: the fix round to run, or undefined when the step waits for the person with a 'changes' gate
 * by "Checks" and one chat line that says why. A fix round needs 'fix' mode, an approver other than "human", a step that
 * merges nothing, a round left of xdevAi.squad.maxFixRounds, failures other than the last round's, the session the run
 * just recorded (`since`: how many sessions the run had before it), and room under xdevAi.squad.stepMaxUsd.
 */
async function nextFix(chat: SquadChat, id: string, index: number, run: ActiveRun, checks: StepChecks, state: { rounds: number; hash?: string; since: number }): Promise<{ fix: StepFix; hash: string; raise?: StepRaise } | undefined> {
  const record = chat.run(id)!;
  const step = record.steps[index];
  const options = chat.options();
  const failed = fixable(checks);
  const hash = failureHash(failed);
  const named = failed.map(check => `${check.command}, exit ${check.code}`).join('; ');
  const session = record.sessions.slice(state.since).reverse().find(item => item.step === index && item.profileId === step.accountId)?.sessionId;
  const budget = stepBudget(chat, record, step);
  // With the approver "human" the person waits after every step, so 'fix' reports as 'report' does.
  const why = options.stepChecks !== 'fix' || approverOf(chat, id) === 'human' || step.resolves ? ''
    : state.rounds >= options.maxFixRounds ? ` ${step.role} had ${state.rounds} fix round${state.rounds === 1 ? '' : 's'}, the most xdevAi.squad.maxFixRounds (${options.maxFixRounds}) allows.`
      : state.hash === hash ? ` The last fix round left the same failures, so no other round runs.`
        : !session ? ` ${step.role}'s run left no session to resume, so its failures are reported instead of sent back to it.`
          : overStepCap(chat, record, step) ? ` ${overStepCap(chat, record, step)} No fix round runs.` : undefined;
  if (why === undefined) {
    const round = state.rounds + 1;
    const spend = budget > 0 ? ` With fix rounds the step may spend up to ${1 + options.maxFixRounds} × $${budget.toFixed(2)} (1 + xdevAi.squad.maxFixRounds runs).` : '';
    // Fix round 1 keeps the step's level; each later round is one rung up (xdevAi.squad.escalateOnRetry).
    const own = round > 1 && options.escalateOnRetry !== 'off' ? chat.host?.settings(step.role, chat.treeFor(record, step)?.target ?? '.') : undefined;
    const rung = own ? retryRung({
      mode: options.escalateOnRetry, max: options.escalationMaxEffort, models: options.escalationModels, codex: workerCli(step) === 'codex',
      effort: step.effort ?? own.effort, model: step.model ?? own.model
    }) : undefined;
    const raise = rung ? retryRaise(rung, `fix round ${round}`) : undefined;
    // A rung that raises nothing is said once per step.
    const say = rung && (!rung.skipped || !step.ladderEnded);
    await chat.updateRun(id, (saved, entries) => {
      if (rung?.skipped) saved.steps[index].ladderEnded = true;
      entries.entries.push({
        author: 'Squad', run: id,
        text: `${step.role}: checks failed (${named}). It fixes them in ${raise?.model ? 'a new session' : 'its session'}, fix round ${round} of ${options.maxFixRounds}; the AI review waits.${spend}`
      });
      if (rung && say) entries.entries.push({ author: 'Squad', run: id, text: retryLine(rung, step.role, `Fix round ${round}`, options.escalationMaxEffort, 'the brief and the failed checks') });
    }, run);
    return {
      hash, ...(raise ? { raise } : {}),
      fix: { session: session!, round, failed: failed.slice(0, fixChecksLimit).map(check => ({ command: check.command, exit_code: check.code, output_tail: outputTail(check.output, fixTailLimit) })) }
    };
  }
  const after = state.rounds ? ` after ${state.rounds} fix round${state.rounds === 1 ? '' : 's'}` : '';
  const gate: StepGate = { verdict: 'changes', reason: `Checks failed: ${named}${after}.`, by: 'Checks' };
  await chat.updateRun(id, (saved, entries) => {
    saved.steps[index].gate = gate;
    entries.entries.push({ author: 'Squad', run: id, text: `${step.role}: checks failed (${named})${after}. The AI review was skipped.${why}` });
  }, run);
  return undefined;
}

/**
 * The checks of one repository when they run, with the agreement to them, from one read: the commands that run are the
 * list whose state was worked out. A list from a workspace file that a person here has not agreed to runs no command,
 * not even the service's, and gives `failed`: one check named after the setting it is written in, with no exit code,
 * which keeps a run from passing. `planned` runs where the host keeps no agreement. `id`: the run the chat says it in.
 */
export async function checksFor(chat: SquadChat, repo: string, planned: readonly string[], id?: string): Promise<{ commands: readonly string[]; failed?: VerifyCheck }> {
  const read = await chat.host?.verifyList?.(repo === '.' ? undefined : repo);
  if (!read) return { commands: planned };
  if (!read.commands.length || mayRun(read.agreement)) return { commands: read.commands };
  const message = notAgreedText(repoName(repo), 'checks');
  if (id) await chat.write(state => { state.entries.push({ author: 'Squad', run: id, text: message }); });
  return { commands: [], failed: { repo, command: read.from ?? checksSetting, ok: false, code: null, ms: 0, output: message } };
}

/** The next step the user can act on: the first one not done or skipped. */
export function currentStep(chat: SquadChat, record: RunRecord): number {
  return record.steps.findIndex(step => step.status !== 'done' && step.status !== 'skipped');
}

export function activeRun(chat: SquadChat, id: unknown): { record: RunRecord; index: number; step: RunStep } {
  const record = chat.run(id);
  if (!record || record.status !== 'active') throw new Error('This run is no longer active.');
  const index = chat.currentStep(record);
  if (index < 0) throw new Error('This run has no remaining steps. Finish it to commit the changes.');
  return { record, index, step: record.steps[index] };
}

export function requireNotInTerminal(chat: SquadChat, step: RunStep): void {
  if (step.status === 'terminal') throw new Error(`${step.role} is open in a terminal. Mark the step done or skip it.`);
}

/** A step changes the files the verify commands are reading, so it waits for them; the commands refuse the other way round. */
export function requireNotChecking(chat: SquadChat, id: string, then = 'Start the step'): void {
  if (chat.verifying.has(id)) throw new Error(`The checks of this run are running. ${then} when they end.`);
}

/** The repository a memory note is scoped to for a tree: none for the workspace itself. */
const memoryRepo = (tree: RunTree | undefined) => tree && tree.target !== '.' ? tree.target : undefined;

/**
 * `brief`: the brief this run of the step has, which can be newer than the step's own. The memory notes are chosen for the
 * step's repository and role, the brief, and the files the earlier steps of the run changed (which is what a Review step reads about).
 */
export function stepContext(chat: SquadChat, record: RunRecord, index: number, brief?: string) {
  const done = record.steps.slice(0, index).filter(step => step.status === 'done');
  const step = record.steps[index];
  const memory = chat.memoryFor({
    repo: memoryRepo(step && chat.treeFor(record, step)), role: step?.role, task: brief ?? step?.brief,
    files: done.filter(earlier => !step || !earlier.repo || !step.repo || earlier.repo === step.repo).flatMap(earlier => earlier.files ?? [])
  });
  return {
    previous: done.map(step => ({
      role: step.role, status: 'done', summary: shorten(step.summary ?? '', 2_000), files: step.files?.length ? step.files : undefined,
      ...((record.trees?.length ?? 0) > 1 && step.repo ? { repository: step.repo } : {})
    })),
    implementation: done.find(step => step.role === 'Implement' && step.kind !== 'claude')?.summary,
    memory: memory.length ? memory : undefined
  };
}

export function briefFrom(chat: SquadChat, input: unknown, fallback: string): string {
  if (input === undefined || input === null || input === '') return fallback;
  if (typeof input !== 'string' || !input.trim() || input.length > 4_000) throw new Error('Enter a step brief up to 4,000 characters.');
  return input.trim();
}

/**
 * Runs xdevAi.squad.worktreeSetupCommands in a worktree before its first worker, such as installing the Python
 * environment of api/ so that tests import the worktree's code and not the checkout's. Commands that passed are not
 * run again. A failed command fails the step with its exit code and output. A list from a workspace file that a
 * person here has not agreed to runs no command and fails the step before any worker; the list is read once for this.
 */
export async function setupTree(chat: SquadChat, id: string, tree: RunTree, run: ActiveRun): Promise<void> {
  const host = chat.host!;
  if (tree.setup?.done || !host.check || !host.setupList) return;
  const list = await host.setupList(tree.target);
  run.signal.throwIfAborted();
  const commands = [...list.commands];
  if (!commands.length) return;
  if (!mayRun(list.agreement)) throw new Error(notAgreedText(repoName(tree.target), 'setup'));
  const status = run.status;
  const passed = new Set(tree.setup?.checks.filter(check => check.ok).map(check => check.command));
  const checks = (tree.setup?.checks ?? []).filter(check => check.ok && commands.includes(check.command));
  const save = (done: boolean) => chat.updateRun(id, saved => {
    const target = saved.trees?.find(candidate => candidate.target === tree.target);
    if (target) target.setup = { done, checks: [...checks] };
  }, run);
  for (const command of commands.filter(candidate => !passed.has(candidate))) {
    run.status = `Setting up the worktree: ${command.slice(0, 80)}…`;
    chat.changed();
    const result = await host.check(tree.path, command, run.signal);
    run.signal.throwIfAborted();
    const check: VerifyCheck = { repo: tree.target, command, ok: result.code === 0, code: result.code, ms: result.ms, output: result.output };
    checks.push(check);
    if (!check.ok) {
      await save(false);
      const tail = result.output.trim().slice(-400);
      throw new Error(`Worktree setup failed: "${command}"${tree.target !== '.' ? ` in ${repoName(tree.target)}` : ''} ${result.code === null ? 'was stopped' : `exited with ${result.code}`}.${tail ? ` Output: ${tail}` : ''} Fix the command in xdevAi.squad.worktreeSetupCommands, or the project, and run the step again.`);
    }
  }
  await save(true);
  run.status = status;
  chat.changed();
}

/** Replaces the record of a repository's service in a run; nothing else of the run changes. */
export function saveService(chat: SquadChat, id: string, item: RunService, run?: ActiveRun, text?: string): Promise<void> {
  return chat.updateRun(id, (saved, state) => {
    const list = saved.services ??= [];
    const at = list.findIndex(candidate => candidate.repo === item.repo);
    if (at < 0) list.push(item);
    else list[at] = item;
    if (text) state.entries.push({ author: 'Squad', run: id, text });
  }, run);
}

/**
 * Notes why a service is not in use or failed. The record of a start that still needs its stop, and of a stop that
 * ran, is kept: a problem never erases `started` or `stopped`.
 */
export function noteProblem(chat: SquadChat, id: string, repo: string, problem: string, run?: ActiveRun, text?: string): Promise<void> {
  return chat.updateRun(id, (saved, state) => {
    const list = saved.services ??= [];
    const item = list.find(candidate => candidate.repo === repo);
    if (item) item.problem = problem;
    else list.push({ repo, problem });
    if (text) state.entries.push({ author: 'Squad', run: id, text });
  }, run);
}

function commandEnd(command: string, result: { code: number | null; output: string }): string {
  const tail = outputTail(result.output);
  return `"${command}" ${result.code === null ? 'was stopped' : `exited with ${result.code}`}.${tail ? ` Output: ${tail}` : ''}`;
}

/**
 * The service a run's repository has now, from xdevAi.squad.services with the run's id in it, and the state of the
 * agreement to its commands. `config` is the one read of the action; without it the host is asked once.
 */
export async function serviceFor(chat: SquadChat, id: string, repo: string, config?: ServicesConfig): Promise<ServiceRead & { trusted: boolean; key?: string; agreement?: AgreementState }> {
  config ??= await chat.host?.services?.();
  if (!config) return { trusted: true };
  const read = readService(config.setting, repo, id);
  // A refused entry has no agreement state: nothing of it runs anyway. A host without the agreement (tests, an older
  // host) has only the person's own entries; one with it that has no state for an entry that runs gives no yes.
  const agreement: AgreementState = !config.agreement ? { state: 'own' } : config.agreement(repo) ?? { state: 'needed' };
  return { trusted: config.trusted, key: serviceEntry(config.setting, repo)?.key, ...read, ...(read.service ? { agreement } : {}) };
}

/**
 * Starts the service xdevAi.squad.services declares for a tree's repository, once, before the first worker of the
 * run in it: the start command in the worktree, then the ready command every 2 seconds until it passes or
 * readySeconds are over. A service that fails to start, or never gets ready, fails the step, and is stopped when
 * it had started. One that a window reload left running, and one that is refused or untrusted, is not started.
 * An entry from a workspace file that is not agreed to runs no command, and fails the step before any worker.
 * Resolves with the variables the workers get: the setting is read once for all of it.
 */
export async function startService(chat: SquadChat, id: string, tree: Pick<RunTree, 'target' | 'path'>, run?: ActiveRun, signal: AbortSignal = run!.signal): Promise<Record<string, string>> {
  const host = chat.host!;
  if (!host.services || !host.check) return {};
  const repo = tree.target;
  const where = repoName(repo);
  const own = chat.run(id)?.services?.find(candidate => candidate.repo === repo);
  const config = await host.services();
  const read = await chat.serviceFor(id, repo, config);
  if (read.trusted && read.service && !mayRun(read.agreement)) {
    // No start, no ready (also of a service that runs), no variables: nothing of a text nobody here agreed to.
    const message = notAgreedText(where);
    if (own?.problem !== message) await chat.noteProblem(id, repo, message, run);
    throw new ServiceFailure(message, `xdevAi.squad.services["${read.key ?? repo}"]`, { code: null, output: message, ms: 0 });
  }
  if (own?.problem === notAgreedText(where)) {
    // Agreed since: the reason no longer stands on the run.
    await chat.updateRun(id, saved => {
      const item = saved.services?.find(candidate => candidate.repo === repo);
      if (item?.problem === notAgreedText(where)) delete item.problem;
    }, run);
  }
  if (own?.started && !own.stopped) {
    // Recorded as running: it may have died since, so its ready command is asked once. Without one, it is taken as running.
    if (!read.trusted || !read.service?.ready) return read.trusted && read.service ? read.service.env : {};
    const before = run?.status;
    if (run) run.status = `Checking the service of ${where}…`;
    chat.changed();
    const limit = limited(signal, read.service.readySeconds * 1000);
    const answer = await host.check(tree.path, read.service.ready, limit.signal, read.service.env).finally(limit.done);
    signal.throwIfAborted();
    if (run) run.status = before!;
    if (answer.code === 0) return read.service.env;
    await chat.write(state => { state.entries.push({ author: 'Squad', run: id, text: `The service of ${where} did not answer its ready check; starting it again.` }); }, run);
    // The first start gets its stop before the next one, so that no two services exist and every start has its stop.
    await chat.stopServices(id, run, repo, config);
  }
  if (!read.service && !read.problem) return {};
  const problem = !read.trusted ? `Trust this workspace to start the service of ${where}; no service command ran.` : read.problem;
  if (!read.trusted || !read.service) {
    // Said once: the same reason is not repeated at every step.
    if (own?.problem !== problem) await chat.noteProblem(id, repo, problem!, run, problem);
    return {};
  }
  const { service } = read;
  /** The stop this start gets: kept on the record, so that a later setting cannot change it. */
  const stop = service.stop ?? '';
  // With the fingerprint of the variables it gets, from the same read: its kept stop gets only those (stopServices).
  const variables = config.variables?.(repo);
  const kept = { stop, ...(variables ? { variables } : {}) };
  /** What a command printed, without the values of the service's variables. */
  const shown = (result: { code: number | null; output: string; ms: number }) => ({ ...result, output: maskValues(result.output, service.env) });
  const status = run?.status;
  if (run) run.status = `Starting the service of ${where}…`;
  chat.changed();
  let recorded = false;
  try {
    const result = shown(await host.check(tree.path, service.start, signal, service.env));
    signal.throwIfAborted();
    if (result.code !== 0) {
      const message = `The service of ${where} did not start: ${commandEnd(service.start, result)} Fix "start" in xdevAi.squad.services, or the project, and run the step again.`;
      if (result.code === null) {
        // Ended by its time limit: it may have left something running, so it gets its stop, as when Stop ends it.
        await chat.saveService(id, { repo, started: Date.now(), ...kept }, run);
        recorded = true;
        await chat.stopServices(id, run, repo, config);
      }
      await chat.noteProblem(id, repo, message, run);
      throw new ServiceFailure(message, service.start, result);
    }
    const started = Date.now();
    await chat.saveService(id, { repo, started, ...kept }, run);
    recorded = true;
    if (service.ready) {
      if (run) run.status = `Waiting for the service of ${where}…`;
      chat.changed();
      const ready = service.ready;
      // One try is limited by what is left of readySeconds, not by the time limit of a check.
      const waited = await waitReady(async remaining => {
        const limit = limited(signal, remaining);
        return host.check!(tree.path, ready, limit.signal, service.env).finally(limit.done);
      }, { timeoutMs: service.readySeconds * 1000, signal });
      if (!waited.ok) {
        const message = `The service of ${where} was not ready after ${service.readySeconds} seconds: ${commandEnd(ready, shown(waited.last))} Fix "ready" or "readySeconds" in xdevAi.squad.services, or the project, and run the step again.`;
        await chat.stopServices(id, run, repo, config);
        await chat.updateRun(id, saved => {
          const item = saved.services?.find(candidate => candidate.repo === repo);
          if (item) item.problem = message;
        }, run);
        throw new ServiceFailure(message, ready, shown(waited.last));
      }
    }
    await chat.saveService(id, { repo, started, ready: true, ...kept }, run, `Started the service of ${where}.`);
  } catch (error) {
    if (error instanceof ServiceFailure) throw error;
    // Stop or an error after the start command was launched: the service may be running, so its stop runs once before the error goes on.
    if (!recorded) await chat.saveService(id, { repo, started: Date.now(), ...kept }, run).catch(() => undefined);
    await chat.stopServices(id, run, repo, config).catch(() => undefined);
    throw error;
  }
  if (run) run.status = status!;
  chat.changed();
  return service.env;
}

/**
 * The service for the checks of one repository of a run. A service the run already has running is used and left
 * running; otherwise it is started, and `release` stops it again, also when a command fails or the checks are
 * stopped. A service that cannot start gives `failed`, a check to record in place of the commands. A refused or
 * untrusted entry gives no service, with the reason said once, as for a step. An entry that is not agreed to gives
 * `failed` without running any command, named after the entry.
 */
export async function serviceForChecks(chat: SquadChat, id: string, repo: string, cwd: string, signal: AbortSignal): Promise<{ env: Record<string, string>; failed?: VerifyCheck; release(): Promise<void> }> {
  const none = { env: {}, release: async () => undefined };
  if (!chat.host?.services || !chat.host.check) return none;
  const running = () => chat.run(id)?.services?.find(item => item.repo === repo && item.started && !item.stopped);
  // A service the run has running is used and left running, also when it had died and was started again for the checks.
  const was = Boolean(running());
  let env: Record<string, string>;
  try {
    env = await chat.startService(id, { target: repo, path: cwd }, undefined, signal);
  } catch (error) {
    if (!was && running()) await chat.stopServices(id, undefined, repo).catch(() => undefined);
    if (!(error instanceof ServiceFailure)) throw error;
    const check: VerifyCheck = { repo, command: error.command, ok: false, code: error.result.code, ms: error.result.ms, output: outputTail(error.result.output, 2_000) };
    await chat.write(state => { state.entries.push({ author: 'Squad', run: id, text: `${error.message} The checks of ${repoName(repo)} did not run.` }); });
    return { ...none, failed: check };
  }
  return {
    env,
    // A failure to stop must not replace what the commands came to.
    release: was ? async () => undefined : () => chat.stopServices(id, undefined, repo).catch((error: unknown) => {
      console.error('xDev AI could not stop the service of the checks:', error instanceof Error ? error.message : error);
    })
  };
}

/**
 * Runs the stop command of every service of a run that started and was not stopped, or of one repository, and marks
 * it stopped whatever the result: a stop runs at most once per start. A failure is reported in the chat and stops nothing else.
 * The stop that runs is the one kept when the service started; for a service started before stops were kept, the
 * entry's stop, only while the entry is agreed to or the person's own. A service with neither stays running and
 * recorded, and the chat says why. `given` is the one read of the setting for this stop.
 */
export async function stopServices(chat: SquadChat, id: string, run?: ActiveRun, only?: string, given?: ServicesConfig): Promise<void> {
  const host = chat.host;
  const record = chat.run(id);
  const open = (record?.services ?? []).filter(item => item.started && !item.stopped && (only === undefined || item.repo === only));
  if (!record || !host?.check || !open.length) return;
  const config = given ?? await host.services?.();
  const trusted = config?.trusted ?? true;
  const done: { repo: string; text: string; problem?: boolean; running?: boolean }[] = [];
  for (const item of open) {
    const where = repoName(item.repo);
    const tree = record.trees?.find(candidate => candidate.target === item.repo);
    if (!trusted) {
      done.push({ repo: '', text: `The service of ${where} was left running: trust this workspace to run its stop command.` });
      continue;
    }
    const read = await chat.serviceFor(id, item.repo, config);
    const agreed = mayRun(read.agreement);
    if (item.stop === undefined && read.service && !agreed) {
      done.push({ repo: item.repo, problem: true, running: true, text: leftRunningText(where) });
      continue;
    }
    const stop = item.stop !== undefined ? item.stop || undefined : read.service?.stop;
    if (!stop || !tree) {
      done.push({ repo: item.repo, problem: true, text: `The service of ${where} was left running: ${!stop ? 'xdevAi.squad.services has no stop command for it' : 'its worktree is gone'}.` });
      continue;
    }
    // The variables only while the entry is as agreed: their values are not kept on the run. A kept stop gets them
    // only while they are the ones the service was started with: an earlier entry's stop with a later entry's values is
    // a pair nobody agreed to. Any value is masked.
    const sameVariables = item.stop === undefined || !config?.variables || (item.variables !== undefined && item.variables === config.variables(item.repo));
    const env = agreed && sameVariables ? read.service?.env : undefined;
    const masked = read.service?.env;
    const without = !read.service ? ' It ran without the service\'s variables: xdevAi.squad.services has no entry for it that can be used now.'
      : !agreed ? ' It ran without the service\'s variables: its commands changed since they were agreed to on this computer.'
        : !sameVariables ? ' It ran without the service\'s variables: they changed since the service was started.' : '';
    try {
      const result = await host.check(tree.path, stop, new AbortController().signal, env);
      done.push({ repo: item.repo, problem: result.code !== 0, text: `${result.code === 0 ? `Stopped the service of ${where}.` : `Could not stop the service of ${where}: ${commandEnd(stop, { ...result, output: maskValues(result.output, masked) })}`}${without}` });
    } catch (error) {
      done.push({ repo: item.repo, problem: true, text: `Could not stop the service of ${where}: ${error instanceof Error ? maskValues(error.message, masked).slice(0, 300) : 'the command failed'}${without}` });
    }
  }
  const now = Date.now();
  await chat.updateRun(id, (saved, state) => {
    for (const { repo, text, problem, running } of done) {
      const item = saved.services?.find(candidate => candidate.repo === repo);
      // A service that nothing may stop stays recorded as running, so that its stop runs after the agreement.
      if (item && !running) item.stopped = now;
      // Kept on the run, so that it is read after the chat scrolled away.
      if (item && problem) item.problem = text;
      state.entries.push({ author: 'Squad', run: id, text });
    }
  }, run);
}

/**
 * After a review that asks for changes, in product owner mode: one more try before the person is asked. A step that edits files runs
 * again in its session with the reason (the fix is returned); what a step that only reads found goes to Implement as a feedback step,
 * and the run goes on with it ('next'). Undefined when the step waits, and the chat says why when it could have had a try.
 */
async function nextTry(chat: SquadChat, id: string, index: number, run: ActiveRun, since: number): Promise<StepFix | 'next' | undefined> {
  const record = chat.run(id)!, step = record.steps[index], { gate } = step;
  if (!ownerRun(chat, record) || gate?.verdict !== 'changes' || gate.failed || step.feedback || step.reviews?.length || step.resolves) return undefined;
  const wait = async (why: string) => {
    await chat.updateRun(id, (_saved, state) => { state.entries.push({ author: 'Squad', run: id, text: `${step.role}: the review asks for changes. ${why} It waits for you.` }); }, run);
    return undefined;
  };
  if (!editsFiles(step.role, 'work')) {
    const tree = chat.treeFor(record, step), over = overStepCap(chat, record, { ...step, role: 'Implement', costUsd: 0, budgetUsd: undefined });
    if (!tree || over) return wait(over ?? 'It has no worktree to change.');
    try {
      const findings = step.summary?.trim();
      await chat.requestChanges(id, `${gate.reason.slice(0, 1_600)}${findings ? `\n\nWhat ${step.role} wrote:\n${findings.slice(0, 2_200)}` : ''}`, tree.target, undefined, { role: step.role, active: run });
      return 'next';
    } catch (error) {
      run.signal.throwIfAborted();
      return wait(error instanceof Error ? error.message : 'Its findings could not be handed over.');
    }
  }
  const session = record.sessions.slice(since).reverse().find(item => item.step === index && item.profileId === step.accountId)?.sessionId;
  const over = overStepCap(chat, record, step);
  if (!session || over) return wait(over ?? 'Its run left no session to resume.');
  await chat.updateRun(id, (_saved, state) => {
    state.entries.push({ author: 'Squad', run: id, text: `${step.role}: the review asks for changes, so the step runs once more in its session. If the next review asks again, it waits for you.` });
  }, run);
  return { session, round: 1, failed: [], review: gate.reason };
}

export function updateRun(chat: SquadChat, id: string, change: (record: RunRecord, state: Thread) => void, run?: ActiveRun): Promise<void> {
  return chat.write(state => {
    const record = state.runs?.find(candidate => candidate.id === id);
    if (!record) throw new Error('This run is no longer available.');
    change(record, state);
  }, run);
}

/**
 * Runs the current step once, headless or through its text API. With an AI approver the step is then
 * reviewed by a different account; in "ai" mode a passing review starts the next step, and anything
 * else pauses the run for the user. Merging always stays with the user.
 *
 * `fresh` starts over a step that stopped with its session kept: the session and why it stopped are cleared, and the
 * worker gets the full task. Without it such a step continues its session.
 */
export async function runStep(chat: SquadChat, id: unknown, briefInput?: unknown, signal?: AbortSignal, answerInput?: unknown, fresh?: boolean): Promise<StartedRun> {
  const { record, index, step } = chat.activeRun(id);
  chat.requireFree(record.id);
  chat.requireNotInTerminal(step);
  chat.requireNotChecking(record.id);
  // An answer continues the session in which the worker asked, so it keeps what it had found.
  let answer: string | undefined;
  let asked: RunSession | undefined;
  if (answerInput !== undefined) {
    if (typeof answerInput !== 'string' || !answerInput.trim() || answerInput.length > 4_000) throw new Error('Write the answer, up to 4,000 characters.');
    if (step.status !== 'blocked') throw new Error('Only a blocked step takes an answer. Edit the brief and run the step instead.');
    const tree = chat.treeFor(record, step);
    asked = [...record.sessions].reverse().find(session => session.role === step.role && session.profileId === step.accountId && (!tree || session.repo === tree.target));
    if (!asked) throw new Error('This step kept no session to continue. Edit the brief and run it again.');
    answer = answerInput.trim();
  }
  const brief = answer ? step.brief : chat.briefFrom(briefInput, step.brief);
  const agent = chat.verify(step, await chat.directory());
  if (agent.kind === 'claude' && !chat.treeFor(record, step)) throw new Error('This run has no worktree for Claude Code steps.');

  return chat.launch(`${step.role} is ${agent.kind === 'claude' ? 'working' : 'responding'}…`, signal, state => {
    const saved = state.runs?.find(candidate => candidate.id === record.id);
    if (!saved || saved.status !== 'active' || chat.currentStep(saved) !== index) throw new Error('This step has changed. Check Worker runs.');
    if (answer && asked) Object.assign(saved.steps[index], { resume: asked.sessionId, answer });
    else if (fresh === true) {
      // Start over: no session, no stop, and the continues count from 0 again.
      delete saved.steps[index].stoppedBy;
      delete saved.steps[index].continued;
      delete saved.steps[index].fixPending;
      if (saved.steps[index].resume) saved.steps[index].resume = undefined;
    }
    state.entries.push({ author: 'You', to: step.role, run: record.id, text: answer ?? brief });
  }, async run => {
    let current: { index: number; brief: string; agent: Agent; fix?: StepFix; raise?: StepRaise } = { index, brief, agent };
    /** The fix rounds of the current step in this loop, and what the last round's failures were. */
    // A step that stopped in a fix round and is continued goes on with the rounds it had.
    let fixing: { rounds: number; hash?: string } = { rounds: !fresh && step.stoppedBy && step.resume && step.fixPending ? step.fixPending.round : 0 };
    for (;;) {
      const since = chat.run(record.id)?.sessions.length ?? 0;
      const status = await chat.executeStep(record.id, current.index, current.brief, current.agent, run, current.fix, current.raise);
      if (status !== 'done') break;
      // The verify commands before any review (xdevAi.squad.stepChecks); failures skip the paid review.
      const checks = await chat.checkStep(record.id, current.index, run, fixing.rounds);
      if (checks && checks.failed.some(item => item.code !== null)) {
        const next = await nextFix(chat, record.id, current.index, run, checks, { ...fixing, since });
        if (!next) break;
        fixing = { rounds: fixing.rounds + 1, hash: next.hash };
        // The account may have changed in the round (a usage limit): the next round runs under the one that has the session.
        const moved = chat.run(record.id)?.steps[current.index];
        current = { ...current, fix: next.fix, raise: next.raise, agent: moved ? chat.verify(moved, await chat.directory()) : current.agent };
        continue;
      }
      const approver = approverOf(chat, record.id);
      if (approver === 'human') break;
      const verdict = await chat.gateStep(record.id, current.index, run);
      // The switch may have been turned off while Lead read.
      if (approver !== 'ai' || !verdict || approverOf(chat, record.id) !== 'ai') break;
      if (verdict !== 'pass') {
        const again = await nextTry(chat, record.id, current.index, run, since);
        if (!again) break;
        if (again !== 'next') {
          const moved = chat.run(record.id)?.steps[current.index];
          current = { ...current, fix: again, raise: undefined, agent: moved ? chat.verify(moved, await chat.directory()) : current.agent };
          continue;
        }
      }
      const saved = chat.run(record.id);
      const next = saved ? chat.currentStep(saved) : -1;
      if (!saved || next < 0) break;
      const nextStep = saved.steps[next];
      const nextAgent = chat.verify(nextStep, await chat.directory());
      if (nextAgent.kind === 'claude' && !chat.treeFor(saved, nextStep)) break;
      run.status = `${nextStep.role} is ${nextAgent.kind === 'claude' ? 'working' : 'responding'} (approved by AI)…`;
      chat.changed();
      current = { index: next, brief: nextStep.brief, agent: nextAgent };
      fixing = { rounds: 0 };
    }
    await chat.afterStep(record.id, run);
  }, record.id);
}

/** Who approves the steps of the run now: a run whose approver xdevAi.squad.autoApprove brought follows the settings of this moment. */
function approverOf(chat: SquadChat, id: string): Approver {
  const record = chat.run(id);
  return (record?.autoApprove ? chat.options().approver : record?.approver) ?? 'human';
}

/** The run follows xdevAi.squad.autoApprove, and that is product owner mode now. */
const ownerRun = (chat: SquadChat, record: RunRecord | undefined): boolean => record?.autoApprove === true && chat.options().requirementsWait === true;

/** The runs a line about the stablePrompt flag was said for, per chat: once per run is enough. */
const flagSaid = new WeakMap<SquadChat, Set<string>>();

/** Says `text` in the chat, once per run; a chat that cannot be written to is not a reason to fail the step. */
function saySafe(chat: SquadChat, id: string, run: ActiveRun, text: string): void {
  const said = flagSaid.get(chat) ?? new Set<string>();
  flagSaid.set(chat, said);
  if (said.has(id)) return;
  said.add(id);
  void chat.write(state => { state.entries.push({ author: 'Squad', run: id, text }); }, run).catch(() => undefined);
}

/**
 * `fix`: a fix round after failed checks (xdevAi.squad.stepChecks 'fix'). The run resumes `fix.session` with only the
 * failures; the brief stays, and the round counts in `attempts` and `fixes`. With `fix.review` it gets what a review asks for, and the
 * round counts in `attempts` alone.
 * `raise`: the retry's new effort and/or model (xdevAi.squad.escalateOnRetry), kept on the step so a continue keeps the
 * level. A changed model does not resume `fix.session` ([Unverified] that --resume works with another --model): that round
 * starts a new session with the brief and the failures.
 */
export async function executeStep(chat: SquadChat, id: string, index: number, brief: string, agent: Agent, run: ActiveRun, fix?: StepFix, raise?: StepRaise): Promise<StepStatus> {
  run.claims.add(id);
  const record = chat.run(id)!;
  const step = record.steps[index];
  const started = Date.now();
  const { maxContinues, stepChecks, stablePrompt, takeoverHandoff } = chat.options();
  const stable = stablePrompt !== 'off';
  /** Why the step's last run stopped, when this run continues its session; undefined for a run with the full task. */
  const stop = !fix && agent.kind === 'claude' && step.stoppedBy && step.resume && !step.resolves ? step.stoppedBy : undefined;
  const continuing = stop && (step.continued ?? 0) < maxContinues ? stop.cause : undefined;
  /** The session this run resumes, when it resumes one. */
  const newModel = fix && raise?.model ? raise.model : undefined;
  const resumeId = fix ? (newModel ? undefined : fix.session) : stop && !continuing ? undefined : step.resume;
  const capped = continuing ? overStepCap(chat, record, step) : undefined;
  if (capped) {
    // xdevAi.squad.stepMaxUsd: no continue starts that could pass it; the step stays as it stopped.
    await chat.updateRun(id, (_saved, state) => {
      state.entries.push({ author: 'Squad', run: id, text: `${capped} So it does not continue. Raise the setting to continue it, or use Start over.` });
    }, run);
    return step.status;
  }
  await chat.updateRun(id, (saved, state) => {
    const current = saved.steps[index];
    // A fix round keeps the brief: the failures are what it gets.
    Object.assign(current, { ...(fix ? {} : { ...keepPlanned(current, brief), brief }), status: 'running', gate: undefined, marked: undefined, checks: undefined, attempts: (current.attempts ?? 0) + 1 });
    if (fix) {
      if (fix.review === undefined) current.fixes = (current.fixes ?? 0) + 1;
      else if (step.gate) current.reviews = [...(current.reviews ?? []), step.gate];
      // Kept until the step ends done: a stop in this round is continued with these failures.
      current.fixPending = { failed: fix.failed, round: fix.review === undefined ? fix.round : 0, ...(fix.review === undefined ? {} : { review: fix.review }) };
    } else if (!continuing && current.fixPending?.review === undefined) delete current.fixPending;
    if (raise) {
      // The level stays on the step: a continue after a stop, or a later round, starts from it.
      if (raise.effort) current.effort = raise.effort;
      if (raise.model) current.model = raise.model;
      current.escalated = [...(current.escalated ?? []), raise.entry].slice(-20);
    }
    if (continuing) current.continued = (current.continued ?? 0) + 1;
    else if (stop) {
      // The bound is reached: the run starts over, and the person reads why.
      delete current.stoppedBy;
      current.resume = undefined;
      state.entries.push({
        author: 'Squad', run: id,
        text: maxContinues > 0
          ? `${step.role} continued its stopped session ${current.continued ?? 0} time${current.continued === 1 ? '' : 's'}, the most xdevAi.squad.maxContinues (${maxContinues}) allows, so this run starts over with the full task.`
          : `xdevAi.squad.maxContinues is 0, so ${step.role} starts over with the full task instead of continuing its stopped session.`
      });
    }
  }, run);
  // With a memory folder: what `git pull` or a hand edit changed since the last step.
  await chat.memory.reload();
  const context = chat.stepContext(record, index, brief);
  const elapsed = (saved: RunStep) => (saved.ms ?? 0) + Date.now() - started;
  /**
   * The step's account as planned. A step that fails after another account took it over goes back to it, with the
   * session this run started with: none when the run starts over, so a later run cannot resume a session it dropped.
   */
  const planned = { profile: step.profile, accountId: step.accountId, revision: step.revision, pooled: step.pooled, model: step.model, resume: resumeId };
  let moved = false;
  /** The stablePrompt mode the session that ends this run started under. */
  let sessionStarted: StablePromptMode = 'off';
  /** The last worker run that failed, the account it ran under, whether it resumed `resumeId`, and its budget; for the record of a failed step. */
  let attempt: { error: unknown; worker: CliAgent; resumed: boolean; budgetUsd: number } | undefined;
  /** What Squad saw while the step's workers ran, such as a change in the knowledge repository. It goes on the step, after the summary. */
  const notices: string[] = [];
  /** The merge this step has open in its worktree, until it is committed or undone. */
  let merging: { tree: RunTree; change: string; branch: string; conflicts: string[] } | undefined;
  /** Undoes the open merge. Returns what to tell the user when that fails; the next run of the step, or finishing the run, tries again. */
  const undoMerge = async (): Promise<string> => {
    const open = merging;
    merging = undefined;
    if (!open) return '';
    return chat.host!.worktrees.abortMerge!(open.tree).then(() => '', (error: unknown) =>
      ` The merge could not be undone (${error instanceof Error ? error.message.slice(0, 200) : 'unknown error'}); run the step again or finish the run to retry.`);
  };
  try {
    if (agent.kind === 'claude') {
      await chat.host!.checkDisk?.();
      await chat.host!.prepare?.();
      const tree = chat.treeFor(record, step)!;
      await chat.setupTree(id, tree, run);
      // The variables come from the same read of the setting as the commands that ran for them.
      const serviceVariables = await chat.startService(id, tree, run);
      if (step.resolves) {
        const part = record.combined?.find(candidate => candidate.run === step.resolves);
        const theirs = chat.run(step.resolves)?.trees?.find(candidate => candidate.target === tree.target && candidate.commit);
        const worktrees = chat.host!.worktrees;
        if (!part || !theirs || !worktrees.startMerge || !worktrees.finishMerge || !worktrees.abortMerge) throw new Error('The run this step merges is no longer available. Skip the step.');
        run.status = `Merging ${part.title.slice(0, 60)}…`;
        chat.changed();
        const { conflicts } = await worktrees.startMerge(tree, theirs.branch, `Merge ${part.title}`, `Changes before merging ${part.title}`);
        if (!conflicts.length) {
          const whole = await chat.wholeMerged(record, step.resolves);
          await chat.updateRun(id, (saved, state) => {
            Object.assign(saved.steps[index], { status: 'done', summary: 'Merged without conflicts; no worker was needed.', question: undefined, answer: undefined, ms: elapsed(saved.steps[index]), ended: Date.now() });
            chat.recordResolved(saved, state, index, [], whole);
            state.entries.push({ author: 'Squad', run: id, text: `Merged “${part.title}” without conflicts.` });
          }, run);
          return 'done';
        }
        merging = { tree, change: part.title, branch: theirs.branch, conflicts };
        run.status = `${step.role} is working…`;
      }
      const mergeNote = merging && {
        change: merging.change, branch: merging.branch, conflicting_files: merging.conflicts.slice(0, 50),
        more_conflicting_files: merging.conflicts.length > 50 ? `${merging.conflicts.length - 50} more; "git diff --name-only --diff-filter=U" lists them all` : undefined,
        note: 'A merge of this branch is open in your working directory and stopped on these files. Edit them so that no conflict marker (<<<<<<<, =======, >>>>>>>) is left and what both sides intend is kept; "git diff" shows both sides. Do not run git merge, commit, add, checkout, reset, restore, or stash: the merge is committed for you when you report "done". If you cannot tell what is right, report "blocked" with your question; the merge is then undone and opened again when you continue, with the conflict markers back.'
      };
      const target = tree.target !== '.' ? tree.target : undefined;
      const others = (record.trees ?? []).filter(other => other !== tree).map(other => repoName(other.target));
      const changed = step.role !== 'Implement'
        ? await chat.host!.worktrees.changedFiles?.(tree).catch(() => []) ?? [] : [];
      const graph = await chat.host!.codegraphRoot?.(tree.target).catch(() => undefined);
      const shared = await chat.artifacts?.context().catch(() => []) ?? [];
      // A digest of each long spec that two tasks of the plan name, from this worktree as it is now; none for a step that continues its session.
      const digests = await stepDigests(chat, record, tree, brief, !newModel && (!!step.resume || !!fix)).catch(() => []);
      /** The account doing the step; another one takes over when this one has no usage left. */
      let worker = agent;
      // The untracked files before the worker runs: only what it adds is its own. Files already named by an earlier run of this step stay named.
      const untrackedBefore = editsFiles(step.role, 'work') && chat.host!.worktrees.untracked
        ? await chat.host!.worktrees.untracked(tree).catch(() => undefined) : undefined;
      let model = raise?.model ?? step.model;
      /** The account the step was taken over from. */
      let stopped: string | undefined;
      /** What the account that stopped left for the one that takes over: its live log and its session, read before that account's log is replaced. */
      let taken: TakenFrom | undefined;
      const tried = new Set([agent.id]);
      let problems = 0;
      /** Commands the worker tried, and those of them that did not run because Git Bash could not start. */
      let ranCommands = 0;
      let crashed = 0;
      let result: WorkerResult;
      // The knowledge repository the worker that ends the step was given, for its session to keep.
      const given: { folder?: string } = {};
      for (;;) {
        const own = chat.host!.settings(step.role, tree.target);
        // The variables of the service this run started: they win over the project's .env values.
        const serviceEnv = serviceVariables;
        const serviceNames = Object.keys(serviceEnv);
        const configured = serviceNames.length ? { ...own, env: { ...own.env, ...serviceEnv } } : own;
        const codex = worker.profile.provider === 'codex';
        const chosen = !model ? configured : codex ? { ...configured, codexModel: model } : { ...configured, model };
        const stepEffort = raise?.effort ?? step.effort;
        const efforted = stepEffort ? { ...chosen, effort: stepEffort } : chosen;
        // The task's own budget replaces the global one for each attempt of the step, also when the global one is 0 (no cap).
        const settings = step.budgetUsd !== undefined ? { ...efforted, budgetUsd: step.budgetUsd } : efforted;
        const commands = step.role === 'Review' || codex ? undefined : settings.allowedCommands;
        // The ids of xdev-run, for the roles that edit; the same table the worker's rules file gets (runClaude).
        const testRunner = commands && settings.filterOutput && editsFiles(step.role, 'work') ? testRunnerPrompt(commandTable(commands.filter(validCommand))) : undefined;
        // A Codex reviewer that cannot run "git diff" gets the changes as the extension measured them.
        const blind = step.role === 'Review' ? readOnlyGitNote(worker.profile) : '';
        const measured = blind ? gateChanges(await chat.host!.worktrees.changes(tree).catch(() => [])) : undefined;
        const environment = own.env && Object.keys(own.env).length
          ? { note: 'Already set for your commands from the project\'s .env files. Do not look for, read, or print .env files.', names: Object.keys(own.env).slice(0, 100) }
          : undefined;
        // A takeover: the summary of what the account that stopped did (xdevAi.squad.takeoverHandoff), or the sentence of old.
        let takenOver: string | HandoffObject | undefined;
        if (stopped) {
          const summary = takeoverHandoff === 'summary' && step.role !== 'Review';
          const handoff = handoffFor({
            mode: takeoverHandoff, from: stopped, review: step.role === 'Review', fix: !!fix, log: taken?.log ?? [],
            changes: summary ? await chat.host!.worktrees.changes(tree).catch(() => []) : [],
            progress: summary && taken ? await progressOf(taken, tree.path).catch(() => undefined) : undefined
          });
          takenOver = handoff.taken_over;
          const record = { from: stopped, mode: handoff.mode, chars: handoff.chars };
          await chat.updateRun(id, saved => { saved.steps[index].handoff = record; }, run);
        }
        // A session keeps the system text it began with: one that started under `off` is resumed with the old text.
        const resuming = !!resumeId && !stopped;
        const sessionMode = resuming ? record.sessions.find(session => session.sessionId === resumeId)?.stable ?? 'off' : undefined;
        const asStable = stable && sessionMode !== 'off';
        sessionStarted = resuming ? sessionMode! : asStable ? stablePrompt : 'off';
        const notes = {
          testRunner: !!testRunner, digest: digests.length > 0, target, others: others.length > 0, services: serviceNames, graph, blind,
          measured: measured && { files: measured.files.length, truncated: measured.truncated }
        };
        const noted = stepNotes(notes);
        const fields = {
          request: record.request, task: brief, repository: target, other_repositories: others.length ? others : undefined,
          taken_over: takenOver,
          // A takeover has no session to resume, so it gets the failures, with the brief as its context.
          ...(fix && (stopped || newModel) ? fixTask(fix) : {}),
          // A try after a review that ended with its window: no session is left, and the review still counts. Start over has cleared it.
          ...(!fix && step.fixPending?.review !== undefined ? { review: step.fixPending.review, review_note: reviewNote } : {}),
          // The step was blocked on a question; this is the answer.
          your_question: step.answer ? step.question : undefined, answer: step.answer, merge: mergeNote || undefined,
          allowed_commands: commands, test_runner: testRunner,
          commit_convention: step.role === 'Implement' ? chat.host!.commitOptions?.().convention || undefined : undefined,
          // Names only: the values reach the worker's commands as environment variables, never the prompt.
          environment_variables: environment,
          previous: context.previous.length ? context.previous : undefined, changed_files: changed.length ? changed : undefined,
          changes: measured?.files.length ? measured : undefined, memory: context.memory,
          artifacts: shared.length ? shared : undefined, spec_digest: digests.length ? digests : undefined
        };
        const request: WorkerRequest = {
          executable: await chat.host!.executable(worker.profile.provider), profile: worker.profile, cwd: tree.path, role: step.role, mode: 'work',
          ...(stable ? { onNotice: (text: string) => saySafe(chat, id, run, text) } : {}),
          ...(asStable ? {
            // xdevAi.squad.stablePrompt: the system text is the same for every worker of the role; what varies by step is the first object of the prompt.
            prompt: JSON.stringify(inStableOrder({ ...fields, context: stepContextText(notes) || undefined })),
            system: stableSystem(worker.profile, step.role, { artifacts: !!chat.artifacts }),
            stablePrompt
          } : {
            prompt: JSON.stringify(fields),
            system: `${headlessFor(worker.profile)}${noted.testRunner}${dataNote}${chat.artifacts ? artifactNote : ''}${noted.digest} You are ${step.role}. ${workerInstructions[step.role]}${noted.where} Reply in the user's language.`
          }),
          settings: graph ? { ...settings, codegraph: true } : settings, signal: run.signal, onActivity: chat.track(run, step.role, worker.name)
        };
        let resumed = false;
        /** The failure of the resumed run, kept when a stop replaces it with the stop's reason. */
        let resumeFailure: unknown;
        try {
          let stdout: string | undefined;
          // A session belongs to one account: the account that takes over starts a new one.
          if (resumeId && !stopped) {
            // The earlier session already holds the request and the context; send only the new task.
            resumed = true;
            try {
              stdout = await chat.work({
                ...request, resume: resumeId,
                // A fix round gets only the failed checks or the review, the note, and the commands it may run.
                prompt: JSON.stringify(fix ? { ...fixTask(fix), allowed_commands: commands } : {
                  ...(continuing
                    ? { task: brief, note: `Your previous run stopped (${continuing}). Continue your earlier session in this worktree and finish the task.` }
                    : step.answer
                      ? { answer: step.answer, note: 'This answers the question you reported as "blocked". Continue your earlier session in this worktree and finish the task.' }
                      : { task: brief, note: 'Continue your earlier session in this worktree.' }),
                  // A fix round that stopped: its failures are still what the step has to fix.
                  checks_failed: continuing && step.fixPending?.failed.length ? step.fixPending.failed : undefined,
                  review: step.fixPending?.review,
                  merge: mergeNote || undefined,
                  allowed_commands: commands, test_runner: testRunner, environment_variables: environment,
                  changed_files: changed.length ? changed : undefined
                })
              }, [tree.repo], notices, given);
            } catch (error) {
              resumeFailure = error;
              run.signal.throwIfAborted();
              // The shell was probed until the step was refused; a start without the session would only probe again.
              if (shellStuck(error)) throw error;
              // A run that stopped (time, budget, turns, a usage limit) is reported as such. Only a session that is gone,
              // an exit or an error with no session of its own, starts again without it. A fix round never does: without
              // the session the failures mean nothing to a new worker.
              if (fix || !sessionGone(error)) throw error;
              resumed = false;
              resumeFailure = undefined;
              sessionStarted = asStable ? stablePrompt : 'off';
              request.onActivity = chat.track(run, step.role, worker.name);
            }
          }
          stdout ??= await chat.work(request, [tree.repo], notices, given);
          run.signal.throwIfAborted();
          problems += run.live?.denied ?? 0;
          ranCommands += run.live?.commands ?? 0;
          crashed += run.live?.shellCrashed ?? 0;
          result = parseWorkerOutput(stdout, step.role);
          // A worker finished: a failure from here on is not a worker's, and an earlier one is not this step's end.
          attempt = undefined;
          break;
        } catch (error) {
          attempt = { error: error instanceof WorkerError ? error : resumeFailure ?? error, worker, resumed, budgetUsd: settings.budgetUsd };
          run.signal.throwIfAborted();
          if (!limitReached(error)) throw error;
          const from = worker;
          chat.limited.set(from.id, Date.now());
          const next = await chat.successor(from, tried).catch(() => undefined);
          // A stop while the next account was chosen: the step stays where it is.
          run.signal.throwIfAborted();
          if (!next) {
            const advice = chat.options().onLimit === 'switch'
              ? 'No other account is free to take the step over (xdevAi.squad.poolAccounts).'
              : 'Set xdevAi.squad.onUsageLimit to "switch" to continue such a step under another account.';
            throw new Error(`${error instanceof Error ? error.message : 'The account has no usage left.'} ${advice}`, { cause: error });
          }
          tried.add(next.id);
          moved = true;
          // The failed run's session: the one it named, else the one it resumed, else the newest transcript of this worktree under its account.
          const typed = error instanceof WorkerError ? error : attempt.error instanceof WorkerError ? attempt.error : undefined;
          const sessionId = typed?.sessionId ?? (resumed ? resumeId : undefined)
            ?? (from.profile.provider === 'claude' ? await newestSession(from.profile.configDir, tree.path, started).catch(() => undefined) : undefined);
          taken = { profile: from.profile, sessionId, log: (run.log ?? []).map(item => ({ kind: item.kind, text: item.text })) };
          // A model is chosen for one CLI; the other CLI keeps its own.
          if (next.profile.provider !== from.profile.provider) model = undefined;
          const kept = model;
          await chat.updateRun(id, (saved, state) => {
            const current = saved.steps[index];
            Object.assign(current, { profile: next.name, accountId: next.id, revision: next.revision, pooled: true, resume: undefined, model: kept });
            current.tookOver = [...(current.tookOver ?? []), from.name].slice(-5);
            state.entries.push({
              author: 'Squad', run: id,
              text: `${from.name} reached its usage limit. ${step.role} continues under ${next.name} (${terminalProviders[next.profile.provider].name}).`
            });
          }, run);
          worker = next;
          stopped = from.name;
          // The run that hit the limit is not counted, as before; the next account's run is the one a failure records.
          attempt = undefined;
          run.status = `${step.role} is working under ${next.name}…`;
          chat.changed();
        }
      }
      run.live = undefined;
      // Read before anything stages the worktree: untracked files that nobody reported and that were not there before the step.
      let unreported: string[] | undefined;
      if (untrackedBefore && result.status === 'done') {
        const now = await chat.host!.worktrees.untracked!(tree).catch(() => undefined);
        if (now) {
          const plain = (file: string) => file.replace(/\\/g, '/').replace(/^\.\//, '');
          const reportedNames = result.filesChanged.map(plain);
          // A reported folder (a trailing slash, or one that exists as a folder) holds the files inside it.
          const folders = reportedNames.map(name => name.replace(/\/+$/, '')).filter(name => name && (reportedNames.includes(`${name}/`) || isFolder(join(tree.path, name))));
          const inReported = (file: string) => reportedNames.includes(file) || folders.some(folder => file.startsWith(`${folder}/`));
          const before = new Set(untrackedBefore.map(plain));
          // Named by an earlier run of this step, and still there: named again.
          const earlier = new Set((step.unreported ?? []).map(plain));
          const stray = now.map(plain).filter(file => !inReported(file) && (!before.has(file) || earlier.has(file)));
          if (stray.length) unreported = stray.slice(0, 50);
        }
      }
      let resolved: string[] | undefined;
      let whole = false;
      if (merging) {
        const open = merging;
        const remaining = result.status === 'done' ? await chat.host!.worktrees.finishMerge!(open.tree, open) : undefined;
        if (remaining && !remaining.length) {
          merging = undefined;
          resolved = open.conflicts;
          whole = await chat.wholeMerged(record, step.resolves!);
        } else {
          // Not resolved: the worktree goes back to before the merge, and the run stays left out.
          const trouble = await undoMerge();
          result = remaining ? {
            ...result, status: 'blocked', question: undefined,
            summary: shorten(`Conflict markers remain in ${remaining.slice(0, 10).join(', ')}${trouble ? '.' : ', so the merge was undone.'}${trouble} ${result.summary}`, summaryLimitFor(step.role))
          } : { ...result, summary: shorten(`${result.summary}${trouble || ' The merge was undone until the step continues.'}`, summaryLimitFor(step.role)) };
        }
      }
      if (notices.length) result = { ...result, summary: withNotices(result.summary, notices, summaryLimitFor(step.role)) };
      // A note is scoped to where the step worked: its repository and the files it changed, or, for a reviewer, the files it read about.
      // With a memory folder, a note the filter refuses is dropped and the person reads one line; the step is not failed.
      const memorySaved = await chat.memory.addChecked(result.memory, step.role, { repo: memoryRepo(tree), files: step.role === 'Review' ? changed : result.filesChanged });
      const memoryLines = [refusedLine(memorySaved.refused), prunedLine(memorySaved.pruned)].filter((line): line is string => !!line);
      if (memoryLines.length) await chat.write(state => { for (const text of memoryLines) state.entries.push({ author: 'Squad', run: id, text }); }, run);
      // Saved under the account that wrote them, so every other account can read them later.
      const documents = result.artifacts.length ? await chat.artifacts?.saveAll(result.artifacts, worker.name, id).catch(() => []) ?? [] : [];
      // The worker's own status stays; the line says what its report could not rest on.
      const told = [workerText(result), shellProblem(crashed, ranCommands)].filter(Boolean).join('\n');
      const reported = documents.length ? `${told}\nArtifacts: ${documents.map(item => item.name).join(', ')}` : told;
      // The session a fix round resumes: the one the run named, else, as for a stopped run, the newest transcript of this
      // worktree under the account since the step started. Looked for only when a fix round could follow.
      const sessionId = result.sessionId ?? ((stepChecks === 'fix' || ownerRun(chat, record)) && result.status === 'done' && editsFiles(step.role, 'work') && worker.profile.provider === 'claude'
        ? await newestSession(worker.profile.configDir, tree.path, started).catch(() => undefined) : undefined);
      await chat.updateRun(id, (saved, state) => {
        saved.costUsd += result.costUsd;
        // A resumed session reports its total again; only what this run added counts.
        const before = result.sessionId ? Math.max(0, ...saved.sessions.filter(session => session.sessionId === result.sessionId).map(session => session.tokens ?? 0)) : 0;
        const tokens = result.usedTokens ?? tokensUsed(result.tokens, before);
        if (tokens) saved.tokens = (saved.tokens ?? 0) + tokens;
        // Only the attempt that finished the step reaches here, so the counts are its own and the account is the one that finished it.
        addRunUsage(saved, worker.id, result.usage);
        if (sessionId) {
          saved.sessions.push({
            role: step.role, profileId: worker.id, profile: worker.name, sessionId, repo: tree.target, step: index, stable: sessionStarted,
            ...(result.tokens ? { tokens: result.tokens } : {}), ...(given.folder ? { knowledge: given.folder } : {})
          });
        }
        const current = saved.steps[index];
        if (current.resume && result.sessionId) current.resume = result.sessionId;
        // The stopped run is finished now; the session stays for an answer or a later continue.
        delete current.stoppedBy;
        if (result.status === 'done') delete current.fixPending;
        Object.assign(current, {
          question: result.question, answer: undefined,
          status: result.status, summary: result.summary, files: result.filesChanged, ms: elapsed(current),
          tests: result.tests, ended: Date.now(),
          ...(step.role === 'Implement' && result.commitMessage ? { commitMessage: result.commitMessage } : {}),
          costUsd: (current.costUsd ?? 0) + result.costUsd, problems: (current.problems ?? 0) + problems,
          ...(crashed ? { shellCrashed: (current.shellCrashed ?? 0) + crashed } : {}),
          ...(tokens ? { tokens: (current.tokens ?? 0) + tokens } : {}),
          ...(result.usage ? { usage: addCounts(current.usage, result.usage) } : {})
        });
        state.entries.push({ ...chat.reply(step.role, worker, reported, result.costUsd, tokens), run: id });
        current.unreported = unreported;
        if (unreported) {
          const more = unreported.length > 10 ? ` and ${unreported.length - 10} more` : '';
          state.entries.push({
            author: 'Squad', run: id,
            text: `${step.role} left ${unreported.length} untracked ${unreported.length === 1 ? 'file' : 'files'} in the worktree that are not in the worker's report: ${unreported.slice(0, 10).join(', ')}${more}. They are committed with the step unless removed.`
          });
        }
        if (resolved) {
          chat.recordResolved(saved, state, index, resolved, whole);
          state.entries.push({ author: 'Squad', run: id, text: `Merged “${saved.combined?.find(part => part.run === step.resolves)?.title ?? 'the run'}”: ${step.role} resolved the conflicts in ${resolved.slice(0, 5).join(', ')}. Review the result with Changes.` });
        }
        if (result.status === 'blocked') {
          state.entries.push({ author: 'Squad', run: id, text: `${step.role} is blocked${result.question ? ` and asks: ${result.question}` : ''}. Answer it to continue its session, edit the brief and run the step again, continue it in a terminal, skip it, or finish the run.` });
        }
      }, run);
      return result.status;
    }
    const answer = await chatApi(agent.account, [
      { role: 'system', content: `You are ${step.role}. ${roleInstructions[step.role]} ${textOnly} Reply in the user's language.` },
      {
        role: 'user',
        content: JSON.stringify({
          request: record.request, task: brief,
          implementation: context.implementation && shorten(context.implementation, 8_000),
          previous: context.previous.some(item => item.files) ? context.previous : undefined,
          memory: context.memory
        })
      }
    ], { signal: run.signal });
    run.signal.throwIfAborted();
    await chat.updateRun(id, (saved, state) => {
      Object.assign(saved.steps[index], { status: 'done', summary: shorten(answer, 8_000), ms: elapsed(saved.steps[index]), ended: Date.now() });
      state.entries.push({ ...chat.reply(step.role, agent, answer), run: id });
    }, run);
    return 'done';
  } catch (error) {
    run.live = undefined;
    const trouble = await undoMerge();
    // The account that took the step over did not finish it, so the next run starts with the planned account again.
    const back = moved ? ` The step is back with ${planned.profile}.` : '';
    const detail = `${run.signal.aborted ? stoppedText : error instanceof Error ? error.message : 'The step failed.'}${trouble}${back}${[...new Set(notices)].map(notice => ` ${notice}`).join('')}`;
    const failed = failedRun(error, attempt, run.signal.aborted, resumeId);
    // The session of the failed run is kept to continue it, unless the step merges (it reopens its merge from scratch), the
    // step went back to its planned account (the session is another account's), or xdevAi.squad.maxContinues is 0.
    const keep = failed?.sessionId && maxContinues > 0 ? failed : undefined;
    const resumable = keep && !moved && !step.resolves && continuableCauses.includes(keep.cause) ? keep : undefined;
    // The reason replaces the summary of an earlier attempt, which no longer describes the step.
    await chat.updateRun(id, (saved, state) => {
      const current = saved.steps[index];
      Object.assign(current, { status: 'failed', summary: shorten(detail, 600), ms: elapsed(current), ended: Date.now() }, moved ? { ...planned, tookOver: undefined, handoff: undefined } : {});
      if (failed) recordFailedRun(saved, current, failed);
      if (keep) {
        // With the session's tokens so far, so the run that continues it counts only what it adds.
        const known = saved.sessions.find(session => session.sessionId === keep.sessionId && session.profileId === keep.worker.id);
        if (!known) {
          saved.sessions.push({
            role: step.role, profileId: keep.worker.id, profile: keep.worker.name, sessionId: keep.sessionId!, repo: chat.treeFor(saved, current)?.target, step: index, stable: sessionStarted,
            ...(keep.tokens ? { tokens: keep.tokens } : {})
          });
        } else if (keep.tokens && keep.tokens > (known.tokens ?? 0)) known.tokens = keep.tokens;
      }
      if (resumable) {
        Object.assign(current, { resume: resumable.sessionId, stoppedBy: { cause: resumable.cause, time: Date.now() } });
        state.entries.push({ author: 'Squad', run: id, text: continueLine(step.role, resumable.cause, resumable.budgetUsd, current.continued ?? 0, maxContinues) });
      } else if (failed && !moved && current.stoppedBy) {
        // The latest run failed in a way that is not continued: Continue would resume an older session, so it is not offered.
        delete current.stoppedBy;
        current.resume = undefined;
      }
    }, run).catch(() => undefined);
    throw new Error(`${step.role}: ${detail}`, { cause: error });
  }
}

/** What an account that stopped at its usage limit left: its profile, the session its run named or left, and its live log. */
interface TakenFrom {
  profile: TerminalProfile;
  sessionId?: string;
  log: { kind: string; text: string }[];
}

/**
 * What the account that stopped last said, read from its transcript under its own config folder (the extension reads
 * the file; the worker never does). Undefined with no session id or when the transcript says nothing. Throws when it
 * cannot be read, which the caller takes as no progress.
 */
async function progressOf(taken: TakenFrom, cwd: string): Promise<string | undefined> {
  const { profile, sessionId } = taken;
  if (!sessionId || !/^[\w-]{1,80}$/.test(sessionId)) return undefined;
  const items = profile.provider === 'codex' ? await readCodexTranscript(profile.configDir, sessionId, cwd)
    : profile.provider === 'claude' ? await readTranscript(join(sessionFolder(profile.configDir, cwd), `${sessionId}.jsonl`), cwd) : [];
  return lastText(items);
}

/** What is known of the worker run a step failed in: why, its session, its cost, and the account it ran under. */
interface FailedRun {
  cause: WorkerCause;
  sessionId?: string;
  costUsd?: number;
  /** The session's tokens so far, when the CLI reports such a total (Codex). */
  tokens?: number;
  usedTokens?: number;
  usage?: TokenCounts;
  worker: CliAgent;
  budgetUsd: number;
  /** The run resumed a session, so the cost it reported may hold that session's earlier runs. */
  resumed: boolean;
}

/**
 * The failed worker run of a step, or undefined when the step failed before or after its worker. A stop by the person is
 * `stopped`. A resumed run that told no session of its own was still in the session it resumed.
 */
function failedRun(error: unknown, attempt: { error: unknown; worker: CliAgent; resumed: boolean; budgetUsd: number } | undefined, aborted: boolean, resumeId: string | undefined): FailedRun | undefined {
  if (!attempt) return undefined;
  const typed = error instanceof WorkerError ? error : attempt.error instanceof WorkerError ? attempt.error : undefined;
  if (!typed && !aborted) return undefined;
  const sessionId = typed?.sessionId ?? (attempt.resumed ? resumeId : undefined);
  return {
    cause: aborted ? 'stopped' : typed!.cause, ...(sessionId ? { sessionId } : {}),
    ...(typed?.costUsd ? { costUsd: typed.costUsd } : {}), ...(typed?.tokens ? { tokens: typed.tokens } : {}),
    ...(typed?.usedTokens ? { usedTokens: typed.usedTokens } : {}), ...(typed?.usage ? { usage: typed.usage } : {}),
    worker: attempt.worker, budgetUsd: attempt.budgetUsd, resumed: attempt.resumed
  };
}

/**
 * Adds what a failed run cost, when its CLI reported it, to the step and the run. A resumed run's cost may be its
 * session's so far ([Unverified], Step 0 item 3), so it is kept apart in `resumedCostUsd` and not added. Tokens count as
 * for a finished run: this run's own when reported, else the session's total less what its earlier runs had.
 */
function recordFailedRun(saved: RunRecord, current: RunStep, failed: FailedRun): void {
  if (failed.costUsd && failed.resumed) current.resumedCostUsd = failed.costUsd;
  else if (failed.costUsd) {
    saved.costUsd += failed.costUsd;
    current.costUsd = (current.costUsd ?? 0) + failed.costUsd;
  }
  const before = failed.sessionId ? Math.max(0, ...saved.sessions.filter(session => session.sessionId === failed.sessionId).map(session => session.tokens ?? 0)) : 0;
  const tokens = failed.usedTokens ?? tokensUsed(failed.tokens ?? 0, before);
  if (tokens) {
    saved.tokens = (saved.tokens ?? 0) + tokens;
    current.tokens = (current.tokens ?? 0) + tokens;
  }
  if (failed.usage) {
    addRunUsage(saved, failed.worker.id, failed.usage);
    current.usage = addCounts(current.usage, failed.usage);
  }
}

/**
 * Whether a resumed run failed because its session is gone, so the step may start it again without the session: an
 * exit or an error that named no session. Any other failure (time, budget, turns, a usage limit, a stop) is reported.
 */
function sessionGone(error: unknown): boolean {
  if (error instanceof WorkerError) return (error.cause === 'exit' || error.cause === 'error') && !error.sessionId;
  return !limitReached(error);
}

const causeText: Record<WorkerCause, string> = {
  timeout: 'at its time limit', budget: 'at its budget limit', turns: 'at its turn limit', exit: 'when Claude Code exited',
  error: 'with an error', stopped: 'because it was stopped', output: 'with too much output', limit: 'at a usage limit'
};

/** The line after a step stopped with its session kept: what Continue and Start over do, and for a budget stop what a continue may spend. */
export function continueLine(role: string, cause: WorkerCause, budgetUsd: number, continued: number, maxContinues: number): string {
  const left = Math.max(0, maxContinues - continued);
  const offer = left > 0
    ? `Continue resumes its session in this worktree (${left} continue${left === 1 ? '' : 's'} left, xdevAi.squad.maxContinues); Start over runs the task from the beginning. Nothing continues by itself.`
    : 'It has continued as often as xdevAi.squad.maxContinues allows, so running it again starts over.';
  const spend = cause === 'budget' && budgetUsd > 0
    ? ` Continue with the same budget, or raise xdevAi.squad.workerBudgetUsd first. A continue never raises the budget of $${budgetUsd.toFixed(2)} per run, so the step may spend up to ${1 + maxContinues} × $${budgetUsd.toFixed(2)} (1 + xdevAi.squad.maxContinues runs).`
    : '';
  return `${role} stopped ${causeText[cause]}. ${offer}${spend}`;
}

/**
 * AI review of a finished step by the Lead's account, which must differ from the step's account. In product owner mode it may be the
 * same one: the review is a session of its own, which gets the brief and the changes and nothing of the worker's, and is marked.
 * Returns undefined when no reviewer is available, so the user decides.
 */
export async function gateStep(chat: SquadChat, id: string, index: number, run: ActiveRun): Promise<GateVerdict | undefined> {
  const record = chat.run(id)!;
  const step = record.steps[index];
  const reviewer = chat.agentFor('Lead', await chat.directory());
  const sameAccount = reviewer?.id === step.accountId;
  if (!reviewer || sameAccount && !ownerRun(chat, record)) {
    await chat.write(state => state.entries.push({
      author: 'Squad', run: id,
      text: `No independent AI reviewer for ${step.role}: assign Lead an account different from ${step.profile}. Review the step yourself.`
    }), run);
    return undefined;
  }
  run.status = `Lead is reviewing ${step.role}…`;
  chat.changed();
  // A Review step cannot repair what it found, so a verdict on the reviewer's work alone would let the fault through.
  const found = step.role === 'Review' && ownerRun(chat, record)
    ? 'This step is itself a review. Answer changes when it found something that has to be repaired before the release, and say what to repair. ' : '';
  // A review reads and runs nothing. Not told so, a real model took that for missing proof and asked for changes, twice, which ends the work.
  const reads = ownerRun(chat, record) ? 'You only read here: no test or other command of the project can be run in this review, and that is no reason for changes. xDev AI runs the check commands of the project itself after the last step, and the work does not reach the release while one fails. About tests, ask for changes only when a report says that one fails, or when one that the brief asks for is not written or does not test what it says. ' : '';
  const criteria = found + reads + 'Pass only if the step did what its brief asked, consistently with the request, without obvious regressions or missing pieces. Otherwise answer changes and say what is missing. Reply in the user\'s language.';
  const tree = chat.treeFor(record, step);
  let gate: StepGate;
  /** The Claude Code review that failed, with what it reported of its cost. */
  let failedReview: WorkerError | undefined;
  try {
    // The reviewer judges what the extension measured in the worktree, not only what the worker says it did.
    const changes = tree ? gateChanges(await chat.host!.worktrees.changes(tree)) : undefined;
    // The verify commands the extension ran after the step (xdevAi.squad.stepChecks), when they ran: their exit codes only.
    const checks = step.checks && { ok: step.checks.ok, commands: step.checks.commands.map(({ command, code }) => ({ command, code })) };
    const evidence = { request: record.request, step: { role: step.role, brief: step.brief, summary: step.summary, files: step.files }, changes, ...(checks ? { checks } : {}), ...(step.unreported?.length ? { unreported_files: step.unreported } : {}) };
    const evidenceText = gateEvidenceFor({ checks: !!checks, unreported: !!step.unreported?.length });
    if (reviewer.kind === 'claude') {
      // Lead's settings, with the model and effort set for the review (xdevAi.squad.gateModel, gateEffort).
      const lead = chat.host!.settings('Lead');
      const leadSettings = chat.host!.gateSettings?.(lead, reviewer.profile.provider === 'codex') ?? lead;
      const stdout = await chat.work({
        executable: await chat.host!.executable(reviewer.profile.provider), profile: reviewer.profile, cwd: tree?.path ?? chat.host!.folder()!, role: 'Lead', mode: 'gate',
        prompt: JSON.stringify(evidence),
        system: `You review one step of an xDev Squad run. ${evidenceText} ${!tree ? '' : readOnlyGitNote(reviewer.profile)
          ? `When "changes" is marked truncated, read the changed files themselves as well.${readOnlyGitNote(reviewer.profile)} `
          : 'Inspect the uncommitted changes yourself with git diff as well, always when "changes" is marked truncated. '}Do not edit files. ${criteria}`,
        settings: leadSettings,
        signal: run.signal, onActivity: chat.track(run, 'Lead', reviewer.name)
      });
      const verdict = parseGateOutput(stdout);
      gate = {
        verdict: verdict.verdict, reason: verdict.reason, by: reviewer.name,
        ...(verdict.costUsd > 0 ? { costUsd: verdict.costUsd } : {}), ...(verdict.usage ? { usage: verdict.usage } : {})
      };
      await chat.updateRun(id, saved => {
        saved.costUsd += verdict.costUsd;
        const used = verdict.usedTokens ?? verdict.tokens;
        if (used) saved.tokens = (saved.tokens ?? 0) + used;
        addRunUsage(saved, reviewer.id, verdict.usage);
      }, run);
    } else if (changes?.truncated) {
      // A text reviewer sees only what it is sent, so it cannot answer for the part that was cut.
      gate = { verdict: 'changes', reason: 'The changes are too large for a text-only reviewer to see in full. Review the step yourself.', by: reviewer.name, failed: true };
    } else {
      const answer = await chatApi(reviewer.account, [
        { role: 'system', content: `You review one step of an xDev Squad run. ${textOnly} ${evidenceText} ${criteria} Return only a JSON object {"verdict": "pass" | "changes", "reason": string}.` },
        { role: 'user', content: JSON.stringify(evidence) }
      ], { signal: run.signal });
      gate = { ...readGate(answer), by: reviewer.name };
    }
  } catch (error) {
    run.live = undefined;
    run.signal.throwIfAborted();
    // A review that failed after it ran (a budget or turn limit) still cost what it reports; that is added once, below.
    failedReview = error instanceof WorkerError ? error : undefined;
    gate = {
      verdict: 'changes', reason: `The AI review failed: ${error instanceof Error ? error.message : 'unknown error'}`, by: reviewer.name, failed: true,
      ...(failedReview?.costUsd ? { costUsd: failedReview.costUsd } : {}), ...(failedReview?.usage ? { usage: failedReview.usage } : {})
    };
  }
  run.live = undefined;
  run.signal.throwIfAborted();
  await chat.updateRun(id, (saved, state) => {
    if (failedReview) {
      saved.costUsd += failedReview.costUsd ?? 0;
      if (failedReview.usedTokens) saved.tokens = (saved.tokens ?? 0) + failedReview.usedTokens;
      if (reviewer.kind === 'claude') addRunUsage(saved, reviewer.id, failedReview.usage);
    }
    saved.steps[index].gate = { ...gate, ...(sameAccount ? { sameAccount } : {}) };
    state.entries.push({
      author: 'Lead', run: id, profile: `${reviewer.name} · AI review${sameAccount ? ' (same account)' : ''}`,
      text: `${step.role}: ${gate.verdict === 'pass' ? 'pass' : 'changes requested'}. ${gate.reason}`
    });
  }, run);
  return gate.verdict;
}

/**
 * Marks the current Claude Code step as handed to an interactive terminal and returns what to open.
 *
 * The terminal gets the knowledge repository as a headless worker does (`work`): to read, closed to edits by the same
 * rules, and named in its instructions; or not at all when no rule can close it, and the person reads why, once. The
 * person can have any role edit in the terminal, so the rules must leave the worktree open whatever the role. What git
 * sees of the folder now is kept on the step, for Mark step done to compare, or what it saw when a session of the step
 * still open was resumed in a terminal (`resumeKnowledge`); a folder git cannot describe now is not given, since a
 * change to it could not be seen. `cmdScript`: Claude Code starts through cmd.exe (a `.cmd` install on Windows), which
 * cannot be given a path with one of `cmdRefuses`, so such a folder is not given either.
 */
export async function startTerminalStep(chat: SquadChat, id: unknown, briefInput?: unknown, cmdScript = false) {
  chat.requireRunIdle(id);
  const { record, index, step } = chat.activeRun(id);
  chat.requireNotInTerminal(step);
  chat.requireNotChecking(record.id);
  const brief = chat.briefFrom(briefInput, step.brief);
  const agent = chat.verify(step, await chat.directory());
  const tree = chat.treeFor(record, step);
  if (agent.kind !== 'claude' || agent.profile.provider !== 'claude' || !tree) throw new Error('Only Claude Code steps can continue in a terminal.');
  if (step.resolves) throw new Error('A step that merges a left-out run works headless, because Squad opens and commits its merge. Run it headless, or skip it and merge the branch by hand.');
  await chat.host?.prepare?.();
  await chat.memory.reload();
  const context = chat.stepContext(record, index);
  const prompt = [
    `Task for ${step.role}: ${brief}`,
    `Original request: ${record.request}`,
    context.previous.length ? `Earlier steps:\n${context.previous.map(item => `- ${item.role}: ${item.summary}`).join('\n')}` : '',
    context.memory ? `Team memory:\n${context.memory.map(note => `- ${note}`).join('\n')}` : '',
    'Work in this git worktree. Do not commit or push; xDev commits when the run finishes.'
  ].filter(Boolean).join('\n\n');
  const found = await chat.host?.knowledge?.().catch(() => undefined);
  const knowledge = found && existsSync(found.root) ? found : undefined;
  const closed = knowledge && (cannotClose(knowledge.root, tree.path) ?? (cmdScript && cmdRefuses.test(knowledge.root) ? 'path' : undefined));
  const look = knowledge && !closed ? await chat.host?.fingerprint?.(knowledge.root).catch(() => undefined) : undefined;
  const open = closed ?? (knowledge && look === undefined ? 'unchecked' : undefined);
  const told = open ? undefined : knowledge;
  const key = knowledge && open ? `${open}:${knowledge.root}` : '';
  await chat.updateRun(record.id, (saved, state) => {
    // While the above was awaited, another click, an MCP client, or a headless start may have taken the step.
    chat.requireRunIdle(record.id);
    const now = saved.steps[index];
    if (saved.status !== 'active' || chat.currentStep(saved) !== index || now.status !== step.status) {
      chat.requireNotInTerminal(now);
      throw new Error(`${step.role} changed while its terminal was being prepared. Look at the run, then try again.`);
    }
    // A session of this step resumed in a terminal of this window and still open with the folder leaves its look to the
    // step, which compares for both: what the session changed before the step's terminal opened is said, and said once.
    const resumed = told && chat.resumed.find(kept => kept.closed === undefined && kept.run === record.id
      && sameFolder(kept.root, told.root) && stepsOf(saved, kept.sessionId).includes(index));
    Object.assign(now, { ...keepPlanned(now, brief), brief, status: 'terminal', knowledge: told && look !== undefined ? { root: told.root, look: resumed ? resumed.look : look } : undefined });
    if (open && !chat.withheld.has(key)) {
      chat.withheld.add(key);
      state.entries.push({ author: 'Squad', text: knowledgeWithheld[open] });
    }
    state.entries.push({ author: 'Squad', run: record.id, text: `${step.role} continues in a terminal with ${agent.name}. Click Mark step done when you finish.` });
  });
  const given: TerminalKnowledge = told ? { given: true, folder: told.root } : { given: false, reason: open ? knowledgeWithheld[open] : 'No knowledge repository is in use in this window.' };
  return {
    profile: agent.profile, cwd: tree.path, prompt, system: told ? `${workerInstructions[step.role]}\n\n${told.context}` : workerInstructions[step.role],
    role: step.role, name: agent.name, readDirs: told ? [told.root] : [], knowledge: given
  };
}

/** The indexes of the steps whose workers ran a worker session; none for a session kept by an earlier version. */
function stepsOf(record: RunRecord, sessionId: string): number[] {
  return record.sessions.flatMap(part => part.sessionId === sessionId && part.step !== undefined ? [part.step] : []);
}

/**
 * The sessions resumed in a terminal of this window with `root` that belong to step `index` of `saved`, the run `id` as
 * the write that is under way has it: those still open, and those that closed while the step waited in a terminal.
 */
function sessionsOfStep(chat: SquadChat, id: string, saved: RunRecord, index: number, root: string): ResumedSession[] {
  return chat.resumed.filter(kept => kept.run === id && sameFolder(kept.root, root) && stepsOf(saved, kept.sessionId).includes(index));
}

/** Counts looks and closed sessions in the order they happen, so that a look can tell which sessions it covers. */
let lookOrder = 0;

/**
 * What a Claude Code worker session resumed in a terminal gets of the knowledge repository: what a step continued in a
 * terminal gets (`startTerminalStep`), the folder to read under the same rules, or not at all, said once, when no rule
 * can close it or git cannot describe it now. Not the section of the instructions: Claude Code sends again the
 * instructions the session started with, which name the folder when its worker had it. So `closedDirs` holds what the
 * session gets the rules for without the folder to read: the folder in use, when git cannot describe it, a rule can
 * express it and the session's worker had it (a session kept by an earlier version is taken to have had it), and every
 * other folder a worker of the session was given that still exists and that a rule can close.
 *
 * `ended`, for the caller to call when the terminal closes, compares the folder with how it was when the terminal
 * opened, or when a step of the session was compared since (`stepCompared`), so that a change is said once. While a
 * step of the session is still in a terminal with the same folder, that step compares it later for both, and `ended`
 * says nothing. `cwd` is the worktree the terminal opens in.
 */
export async function resumeKnowledge(chat: SquadChat, id: unknown, sessionId: unknown, cwd: string, cmdScript = false): Promise<{
  readDirs: string[]; closedDirs: string[]; knowledge: TerminalKnowledge; ended?: () => Promise<void>;
}> {
  const record = chat.run(id);
  const parts = record?.sessions.filter(candidate => candidate.sessionId === sessionId) ?? [];
  if (!record || !parts.length) throw new Error('This worker session is no longer available.');
  // The folders the session's instructions may name besides the one in use now: one chosen before, or none now.
  const named = (now?: string) => [...new Set(parts.flatMap(part => part.knowledge ? [part.knowledge] : []))]
    .filter(dir => !(now && sameFolder(dir, now)) && existsSync(dir) && !cannotClose(dir, cwd) && !(cmdScript && cmdRefuses.test(dir)));
  const found = await chat.host?.knowledge?.().catch(() => undefined);
  const knowledge = found && existsSync(found.root) ? found : undefined;
  if (!knowledge) return { readDirs: [], closedDirs: named(), knowledge: { given: false, reason: 'No knowledge repository is in use in this window.' } };
  const closed = cannotClose(knowledge.root, cwd) ?? (cmdScript && cmdRefuses.test(knowledge.root) ? 'path' : undefined);
  const look = closed ? undefined : await chat.host?.fingerprint?.(knowledge.root).catch(() => undefined);
  // No rule can close the folder, or git cannot describe it now, so a change to it could not be seen.
  if (look === undefined) {
    const why = closed ?? 'unchecked';
    const reason = knowledgeWithheld[why];
    const key = `${why}:${knowledge.root}`;
    if (!chat.withheld.has(key)) {
      chat.withheld.add(key);
      await chat.write(state => { state.entries.push({ author: 'Squad', text: reason }); }).catch(() => undefined);
    }
    const had = parts.some(part => part.step === undefined || (part.knowledge !== undefined && sameFolder(part.knowledge, knowledge.root)));
    return { readDirs: [], closedDirs: [...(!closed && had ? [knowledge.root] : []), ...named(knowledge.root)], knowledge: { given: false, reason } };
  }
  const kept: ResumedSession = { run: record.id, sessionId: parts[0].sessionId, root: knowledge.root, look };
  chat.resumed.push(kept);
  return {
    readDirs: [knowledge.root], closedDirs: named(knowledge.root), knowledge: { given: true, folder: knowledge.root },
    ended: () => resumedSessionEnded(chat, kept, parts[0].role)
  };
}

/**
 * Compares the knowledge repository when a worker session resumed in a terminal ended, with how it was when the
 * terminal opened or a step of the session was compared since, and says in the chat when it changed or could not be
 * checked. Nothing while a step of the session is still in a terminal with the same folder: that step compares it later,
 * from before the session resumed (`startTerminalStep` takes the session's look), and the session is kept as closed
 * until then, so that a look taken before it closed is taken again (`checkedWrite`).
 */
export async function resumedSessionEnded(chat: SquadChat, kept: ResumedSession, role: Role): Promise<void> {
  if (!chat.resumed.includes(kept) || kept.closed !== undefined) return;
  // A write that ends a step of the session may be under way: what it saved decides.
  await chat.settled();
  const record = chat.run(kept.run);
  const waiting = record && stepsOf(record, kept.sessionId).some(index => {
    const step = record.steps[index];
    return step?.status === 'terminal' && !!step.knowledge && sameFolder(step.knowledge.root, kept.root);
  });
  if (waiting) {
    kept.closed = ++lookOrder;
    return;
  }
  const at = chat.resumed.indexOf(kept);
  if (at >= 0) chat.resumed.splice(at, 1);
  const look = await chat.host?.fingerprint?.(kept.root).catch(() => undefined);
  const notice = look === undefined ? knowledgeUnchecked(kept.root, `when the ${role} session resumed in a terminal ended`)
    : look !== kept.look ? knowledgeChanged(kept.root, `while the ${role} session resumed in a terminal was open`) : undefined;
  if (!notice) return;
  // The run may have been removed meanwhile: the chat still hears it.
  await chat.updateRun(kept.run, (_saved, state) => { state.entries.push({ author: 'Squad', run: kept.run, text: notice }); })
    .catch(() => chat.write(state => { state.entries.push({ author: 'Squad', text: notice }); }))
    .catch(() => undefined);
}

/**
 * What a step continued in a terminal was compared with: its folder, what git saw of it then (undefined when git could
 * not describe it), the line said, and `since`, where the look comes in the order of looks and closed sessions.
 */
interface TerminalCheck { root: string; look?: string; notice?: string; since: number }

/**
 * Compares the knowledge repository a step continued in a terminal keeps, when it was given one: the line the step ends
 * with says when git now sees the folder otherwise than when the terminal started, as a headless worker's step does, and
 * when git cannot describe it now, removed or no repository any more, that it could not be checked. Undefined for any
 * other step. Mark step done, Skip step, Finish run and Remove run each ask it (`checkedWrite`), so that no way of
 * ending such a step goes without the comparison.
 */
async function terminalCheck(chat: SquadChat, step: RunStep): Promise<TerminalCheck | undefined> {
  const kept = step.status === 'terminal' ? step.knowledge : undefined;
  if (!kept) return undefined;
  const since = ++lookOrder;
  const look = await chat.host?.fingerprint?.(kept.root).catch(() => undefined);
  return { root: kept.root, look, since, notice: look === undefined ? knowledgeUnchecked(kept.root) : look !== kept.look ? knowledgeChanged(kept.root) : undefined };
}

/** A check of a step in a terminal is older than what it must cover: the write is given up, and the step looked at again. */
class StaleCheck extends Error {}

/** What a step keeps of the knowledge repository, as a key: steps that keep the same are compared by one look. */
const keptKey = (kept: { root: string; look: string }) => `${kept.root}\n${kept.look}`;

/**
 * Ends steps continued in a terminal in one write of the run `id`, and compares the knowledge repository each keeps
 * (`terminalCheck`) just before that write. `change` gets the run as the write has it and the check of each of its steps
 * in a terminal by index, found by what the step keeps, so that a step put before another meanwhile changes nothing.
 * The check is looked at again, up to three times, when a step of the run in a terminal has none, or a session of it
 * closed after its look was taken: the session's last changes would not be covered. Within the write, every session of
 * a compared step moves on to the step's look (`stepCompared`), so that it says only what changes after.
 */
async function checkedWrite(
  chat: SquadChat, id: string, change: (saved: RunRecord | undefined, state: Thread, checks: ReadonlyMap<number, TerminalCheck>) => number[],
  write: (update: (state: Thread) => void) => Promise<void> = update => chat.write(update)
): Promise<void> {
  for (let tries = 1; ; tries++) {
    const looked = new Map<string, TerminalCheck>();
    for (const step of chat.run(id)?.steps ?? []) {
      if (step.status !== 'terminal' || !step.knowledge || looked.has(keptKey(step.knowledge))) continue;
      const check = await terminalCheck(chat, step);
      if (check) looked.set(keptKey(step.knowledge), check);
    }
    const strict = tries < 3;
    try {
      await write(state => {
        const saved = state.runs?.find(candidate => candidate.id === id);
        const checks = new Map<number, TerminalCheck>();
        for (const [index, step] of saved?.steps.entries() ?? []) {
          if (step.status !== 'terminal' || !step.knowledge) continue;
          const check = looked.get(keptKey(step.knowledge));
          const late = check && sessionsOfStep(chat, id, saved!, index, check.root).some(kept => kept.closed !== undefined && kept.closed > check.since);
          if (strict && (!check || late)) throw new StaleCheck();
          if (check) checks.set(index, check);
        }
        const compared = change(saved, state, checks);
        for (const index of compared) stepCompared(chat, id, saved!, index, checks.get(index)!);
      });
      return;
    } catch (error) {
      if (!(error instanceof StaleCheck)) throw error;
    }
  }
}

/**
 * Within the write that ends step `index` of `saved` continued in a terminal: a session of that step resumed in a
 * terminal of this window and still open compares from the step's look when it closes, since the step said what changed
 * before; one that closed while the step waited is covered by the step and is let go.
 */
function stepCompared(chat: SquadChat, id: string, saved: RunRecord, index: number, check: TerminalCheck): void {
  for (const kept of sessionsOfStep(chat, id, saved, index, check.root)) {
    if (kept.closed !== undefined) chat.resumed.splice(chat.resumed.indexOf(kept), 1);
    else if (check.look !== undefined) kept.look = check.look;
  }
}

/** Completes a step the user worked on in a terminal, with what `terminalCheck` says after its summary. */
export async function completeStep(chat: SquadChat, id: unknown, summaryInput?: unknown): Promise<void> {
  chat.requireRunIdle(id);
  chat.requireNotChecking(String(id), 'Mark the step done');
  const { record, index, step } = chat.activeRun(id);
  const notTerminal = 'Mark a step done only after continuing it in a terminal.';
  if (step.status !== 'terminal') throw new Error(notTerminal);
  const written = typeof summaryInput === 'string' && summaryInput.trim() ? summaryInput.trim().slice(0, 2_000) : 'Done in the terminal.';
  await checkedWrite(chat, record.id, (saved, state, checks) => {
    if (!saved) throw new Error('This run is no longer available.');
    // Git was asked in between: a second Mark step done must not close the step again.
    if (saved.steps[index]?.status !== 'terminal') throw new Error(notTerminal);
    const notice = checks.get(index)?.notice;
    const summary = notice ? withNotices(written, [notice]) : written;
    Object.assign(saved.steps[index], { status: 'done', marked: true, summary, ended: Date.now(), knowledge: undefined });
    state.entries.push({ author: step.role, run: record.id, profile: `${step.profile} · terminal`, text: summary });
    return checks.has(index) ? [index] : [];
  });
  await chat.afterStep(record.id);
}

/**
 * Skips the current step. A step continued in a terminal that was given the knowledge repository is compared as at
 * Mark step done (`terminalCheck`): the line goes after the step's summary and after the chat's word that it was skipped.
 */
export async function skipStep(chat: SquadChat, id: unknown): Promise<void> {
  chat.requireRunIdle(id);
  chat.requireNotChecking(String(id), 'Skip the step');
  const { record, index, step } = chat.activeRun(id);
  await checkedWrite(chat, record.id, (saved, state, checks) => {
    if (!saved) throw new Error('This run is no longer available.');
    const now = saved.steps[index];
    // Git was asked in between: the step may have been marked done or skipped meanwhile.
    if (now?.status !== step.status) throw new Error(`${step.role} changed while it was being skipped. Look at the run, then try again.`);
    const notice = checks.get(index)?.notice;
    Object.assign(now, skipped(now, notice));
    state.entries.push({ author: 'Squad', run: record.id, text: notice ? `Skipped ${step.role}.\n${notice}` : `Skipped ${step.role}.` });
    return checks.has(index) ? [index] : [];
  });
  await chat.afterStep(record.id);
}

/** What a skipped step becomes: nothing is kept to compare, and the knowledge line, if any, follows its summary. */
function skipped(step: RunStep, notice: string | undefined): Partial<RunStep> {
  return { status: 'skipped', ...stoppedWork(step), knowledge: undefined, ...(notice ? { summary: withNotices(step.summary ?? '', [notice]) } : {}) };
}

/**
 * The write that removes the run `id`: its steps still in a terminal with the knowledge repository are compared as at
 * Finish run (`checkedWrite`), also for a session of theirs that closed while they waited, and `change` gets the lines
 * to say in the chat, since the run is gone.
 */
export async function removeChecked(chat: SquadChat, id: string, change: (state: Thread, lines: string[]) => void): Promise<void> {
  await checkedWrite(chat, id, (saved, state, checks) => {
    const name = saved ? runName(saved) : '';
    const lines = [...checks].flatMap(([index, check]) => {
      const role = saved!.steps[index].role;
      return check.look === undefined ? [knowledgeUnchecked(check.root, `when the run “${name}” was removed while ${role} was in a terminal`)]
        : check.notice ? [knowledgeChanged(check.root, `while ${role} was in a terminal of the run “${name}”, which was removed`)] : [];
    });
    change(state, lines);
    return [...checks.keys()];
  });
}

/** Ends the run now: remaining steps are skipped and the worktree is committed locally. */
export async function finish(chat: SquadChat, id: unknown): Promise<void> {
  chat.requireRunIdle(id);
  chat.requireNotChecking(String(id), 'Finish the run');
  const record = chat.run(id);
  if (!record || record.status !== 'active') throw new Error('This run is no longer active.');
  await chat.closeRun(record.id, 'stopped');
}

export async function afterStep(chat: SquadChat, id: string, run?: ActiveRun): Promise<void> {
  const record = chat.run(id);
  if (record && chat.currentStep(record) < 0) await chat.closeRun(id, 'done', run);
}

/**
 * The message of a run's commit in one repository: the one the last Implement step there wrote, else the run's name,
 * followed by the configured trailers.
 */
export function commitMessage(chat: SquadChat, record: RunRecord, tree: Pick<RunTree, 'target'>): string {
  const written = record.steps.filter(step => step.role === 'Implement' && step.status === 'done' && step.commitMessage
    && chat.treeFor(record, step)?.target === tree.target).pop()?.commitMessage;
  return withTrailers(written ?? runName(record), chat.host?.commitOptions?.().trailers ?? []);
}

export async function closeRun(chat: SquadChat, id: string, status: 'done' | 'stopped', run?: ActiveRun): Promise<void> {
  const record = chat.run(id), stop = run?.stop ?? chat.stopSignal();
  if (!record) return;
  const results = new Map<string, Awaited<ReturnType<WorkerHost['worktrees']['commit']>>>();
  const issues: string[] = [];
  const interrupted = record.steps.some(step => step.resolves);
  for (const tree of record.trees ?? []) {
    try {
      // A step that merges a left-out run closes or undoes its merge; one left open was interrupted.
      if (interrupted) await chat.host!.worktrees.abortMerge?.(tree);
      results.set(tree.target, await chat.host!.worktrees.commit(tree, chat.commitMessage(record, tree)));
    } catch (error) {
      issues.push(`${(record.trees?.length ?? 0) > 1 ? `${repoName(tree.target)}: ` : ''}${error instanceof Error ? error.message : 'Could not commit the worktree.'}`);
    }
  }
  await chat.stopServices(id, run);
  let built: string | undefined;
  // A step still in a terminal is skipped below; with the knowledge repository it is compared as at Mark step done, after
  // the commits and the services, just before the write.
  await checkedWrite(chat, id, (saved, state, checks) => {
    if (!saved) throw new Error('This run is no longer available.');
    const remaining = saved.steps.some(step => step.status !== 'done' && step.status !== 'skipped');
    for (const [index, step] of saved.steps.entries()) {
      if (step.status === 'done' || step.status === 'skipped') continue;
      const notice = checks.get(index)?.notice;
      Object.assign(step, skipped(step, notice));
      if (notice) state.entries.push({ author: 'Squad', run: id, text: `Skipped ${step.role}.\n${notice}` });
    }
    for (const tree of saved.trees ?? []) {
      const changes = results.get(tree.target);
      if (changes) Object.assign(tree, { commit: changes.commit, stat: changes.stat, files: changes.files });
    }
    const wasFinished = saved.finished;
    Object.assign(saved, { status: remaining ? 'stopped' : status, finished: Date.now() });
    const files = (saved.trees ?? []).reduce((sum, tree) => sum + (tree.files ?? 0), 0);
    if (!wasFinished) {
      const ran = saved.steps.filter(step => step.attempts);
      state.history = [{
        time: saved.time, ms: Date.now() - saved.time, costUsd: saved.costUsd, steps: ran.length,
        attempts: ran.reduce((sum, step) => sum + (step.attempts ?? 0), 0),
        blocked: ran.filter(step => (step.problems ?? 0) > 0).length, files, repos: saved.trees?.length ?? 0
      }, ...(state.history ?? [])].slice(0, historyLimit);
    }
    const cost = [formatCost(saved.costUsd), formatTokens(saved.tokens ?? 0)].filter(Boolean).join(' · ');
    const trees = saved.trees ?? [];
    const committed = trees.filter(tree => tree.commit);
    const branch = trees[0]?.branch;
    const text = !branch ? `Run finished${cost ? ` · ${cost}` : ''}.`
      : issues.length && !committed.length ? `Could not commit the worktree: ${issues.join('; ')}`
        : committed.length
          ? `Committed ${files} changed file${files === 1 ? '' : 's'} to ${branch}${trees.length > 1 ? ` in ${committed.map(tree => repoName(tree.target)).join(', ')}` : ''}${cost ? ` · ${cost}` : ''}.${issues.length ? ` Not committed: ${issues.join('; ')}.` : ''} Review the run below, then merge, push, or remove it.`
          : `No file changes on ${branch}${cost ? ` · ${cost}` : ''}.`;
    state.entries.push({ author: 'Squad', run: id, text });
    built = completeBuild(state);
    return [...checks.keys()];
  }, update => chat.write(update, run));
  if (built) await buildDone(chat, built, stop);
  // The run is over: when it was the last one of its plan that was open, the plan's spec digests have no use.
  await releaseDigests(chat, record);
}

function readGate(answer: string): Pick<StepGate, 'verdict' | 'reason' | 'failed'> {
  const text = answer.trim();
  try {
    const value = JSON.parse(/^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text)?.[1] ?? text) as { verdict?: unknown; reason?: unknown };
    if ((value.verdict === 'pass' || value.verdict === 'changes') && typeof value.reason === 'string') {
      return { verdict: value.verdict, reason: value.reason.trim().slice(0, 4_000) };
    }
  } catch {
    // No verdict: the step waits, as after a request for changes.
  }
  return { verdict: 'changes', reason: 'The reviewer did not return a clear verdict.', failed: true };
}
