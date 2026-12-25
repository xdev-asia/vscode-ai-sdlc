/**
 * SquadChat's methods for plans: the pending plan, the check of its setup, the account pool, and approving a plan into runs.
 * Each function is the body of the SquadChat method of the same name and takes the chat first; the method calls it.
 * Code here reaches other methods through `chat`, so that a method replaced on an instance is the one that runs.
 */
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { HolderState } from './git-bash-holder';
import { isRole, type Role } from './squad';
import { repoName } from './run-check';
import { preflight, type AccountFact, type PreflightFinding, type PreflightTask } from './squad-preflight';
import { suggestRepository } from './squad-codegraph';
import type { TokenCounts } from './squad-tokens';
import { workerEffort, workerEfforts, workerModel } from './squad-worker';
import { terminalProfileId, type TerminalProfile, type TerminalProvider } from './terminal-profiles';
import { workflowStage } from './workflow';
import { noRoomText } from './command-agreement';
import type { SquadChat } from './squad-chat';
import {
  addGate, approvers, chatPromptLimit, claudeAgent, claudeAlias, disposableRun, inVsCode, keptRuns, responseLimit, runLimit, runName, runTitle, setRuns, shorten, usableAccounts, venvNotes, workerCli,
  workerRoles, type ActiveRun, type Agent, type GateOrigin, type Job, type LeadSession, type Plan, type RunRecord, type RunTree, type SquadOptions, type StartedRun,
  type AgentKind, type Thread, type WorkerRole
} from './squad-types';
import { completeStage, linkPlan } from './squad-workflow';
import { shareSpecs } from './squad-digest';

/**
 * The check of the setup for the pending plan: its findings, 'running' while the host works them out, or undefined
 * when the host cannot check. It starts once per plan, also for a plan from Lead; approving checks again.
 */
export function setupOf(chat: SquadChat, planId: string, start = true): PreflightFinding[] | 'running' | undefined {
  if (!chat.host?.preflight) return undefined;
  let entry = chat.setups.get(planId);
  // A read starts nothing: what is in memory, or nothing.
  if (!entry && !start) return undefined;
  if (!entry) {
    const plan = chat.read().plan;
    if (!plan || plan.id !== planId) return undefined;
    void chat.startSetup(plan, plan.jobs);
    entry = chat.setups.get(planId)!;
  }
  return entry.findings ?? 'running';
}

/** Starts the check of the pending plan when none has run in this window yet. The Squad view calls it before it draws the card. */
export function watchSetup(chat: SquadChat): void {
  const plan = chat.read().plan;
  if (plan) chat.setupOf(plan.id);
}

/** Drops the kept check of the pending plan, so that its card shows the setup as it is now: the agreement to service commands changed. */
export function forgetSetup(chat: SquadChat): void {
  chat.setups.clear();
  chat.changed();
}

/** Waits for `work`, and stops waiting (not the work) when `signal` is aborted. */
export function untilStopped<T>(chat: SquadChat, work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason instanceof Error ? signal.reason : new Error('The approval was stopped.'));
    if (signal.aborted) return stop();
    signal.addEventListener('abort', stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

/** The findings of the pending plan, waiting up to `waitMs` for them; 'running' when they are not in by then. */
export async function setupFor(chat: SquadChat, planId: string, waitMs: number): Promise<PreflightFinding[] | 'running' | undefined> {
  const now = chat.setupOf(planId);
  if (now !== 'running') return now;
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      chat.setups.get(planId)!.work,
      new Promise<'running'>(resolve => { timer = setTimeout(() => resolve('running'), waitMs); })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Starts the check of the pending plan on these jobs. A check of the same plan that still runs gives its probe of the
 * shell to this one, so approving while the first check waits starts no second probe.
 */
export function startSetup(chat: SquadChat, plan: Pick<Plan, 'id'>, jobs: readonly Job[]): Promise<PreflightFinding[]> {
  const previous = chat.setups.get(plan.id);
  const running = previous && previous.findings === undefined ? previous.probe : undefined;
  for (const key of [...chat.setups.keys()]) if (key !== plan.id) chat.setups.delete(key);
  const entry: { findings?: PreflightFinding[]; work: Promise<PreflightFinding[]>; probe?: Promise<boolean> } = { work: undefined as unknown as Promise<PreflightFinding[]> };
  entry.work = chat.checkJobs(jobs, entry, running).then(findings => {
    entry.findings = findings;
    if (chat.setups.get(plan.id) === entry) chat.changed();
    return findings;
  });
  chat.setups.set(plan.id, entry);
  return entry.work;
}

/** The enabled-or-not accounts of these ids from the directory, each once, in the order of the ids. */
function distinctProfiles(terminals: readonly TerminalProfile[], ids: readonly string[]): TerminalProfile[] {
  return [...new Set(ids)].flatMap(id => terminals.filter(profile => terminalProfileId(profile) === id).slice(0, 1));
}

/** What the host says about these accounts; nothing from a host that cannot say or that fails: a check never blocks a plan by failing. */
async function accountStates(host: NonNullable<SquadChat['host']>, profiles: readonly TerminalProfile[], signal: AbortSignal, call: boolean): Promise<Record<string, AccountFact>> {
  if (!profiles.length || !host.accountFacts) return {};
  try {
    return await host.accountFacts(profiles, signal, { call });
  } catch {
    return {};
  }
}

/** What one attempt of a Claude Code job may spend: its own budget, else the host's. Nothing when the host cannot say. */
function jobBudget(host: NonNullable<SquadChat['host']>, job: Job): { budgetUsd?: number; ownBudget?: boolean } {
  try {
    const budgetUsd = job.budgetUsd ?? host.settings(job.role, job.repo).budgetUsd;
    return typeof budgetUsd === 'number' ? { budgetUsd, ...(job.budgetUsd !== undefined ? { ownBudget: true } : {}) } : {};
  } catch {
    return {};
  }
}

/**
 * The findings for the jobs of a plan, on the repositories and accounts they will really use. The shell is probed only
 * when some job runs on Claude Code; briefs are read only for those jobs. A host that fails to answer gives none: the
 * check never blocks a plan by failing.
 */
export async function checkJobs(
  chat: SquadChat, jobs: readonly Job[], entry: { probe?: Promise<boolean> }, running?: Promise<boolean>
): Promise<PreflightFinding[]> {
  const host = chat.host;
  if (!host?.preflight) return [];
  try {
    // Every job that works in a repository (Claude Code or Codex) has its services and checks looked at. Only a Claude
    // Code worker has the allowed commands in its brief's reach and the shell that is probed.
    const tasks: PreflightTask[] = jobs.map((job, index) => ({
      role: job.role, task: index + 1, account: job.accountId, accountName: job.profile,
      ...(job.kind === 'claude' ? { repo: job.repo ?? '.' } : {}),
      ...(workerCli(job) === 'claude' ? { brief: job.brief, ...jobBudget(host, job) } : {})
    }));
    const repos = [...new Set(tasks.flatMap(task => task.repo ? [task.repo] : []))];
    const probed = jobs.find(job => workerCli(job) === 'claude');
    // Started before anything is waited for, so that a second check can take it over. It has its own signal and its own time
    // limit: stopping one approval only stops that approval's wait.
    if (probed && host.shellStuck) entry.probe = running ?? host.shellStuck(probed.repo ?? '.', new AbortController().signal).catch(() => false);
    const directory = await chat.directory();
    // The distinct Claude Code accounts of the tasks, asked in the same wait as the other facts; the plan's check allows the call.
    const asked = distinctProfiles(directory.terminals, jobs.filter(job => workerCli(job) === 'claude').map(job => job.accountId));
    const [facts, accounts] = await Promise.all([
      repos.length ? host.preflight(repos) : { repos: {} },
      accountStates(host, asked, new AbortController().signal, true)
    ]);
    const stuck = entry.probe ? await entry.probe : false;
    return preflight({
      tasks, repos: facts.repos, ...(stuck ? { shell: { stuck } } : {}), holder: chat.holderState(), accountsAvailable: usableAccounts(directory),
      ...(Object.keys(accounts).length ? { accounts } : {})
    });
  } catch {
    return [];
  }
}

/** What the host says about the Git Bash holder; nothing from a host that cannot say. Reads a state, starts nothing. */
export function holderState(chat: SquadChat): HolderState | undefined {
  try {
    return chat.host?.gitBashHolder?.();
  } catch {
    return undefined;
  }
}

const rankOf = (finding: PreflightFinding) => ({ stop: 0, warn: 1, note: 2 })[finding.level];

/** The same list for the workspace, without a plan: every repository, and the accounts of the roles instead of the tasks'. */
export async function checkSetup(chat: SquadChat, signal: AbortSignal = new AbortController().signal): Promise<{ repositories: string[]; findings: PreflightFinding[] }> {
  const host = chat.host;
  if (!host?.preflight) return { repositories: [], findings: [] };
  const repositories = host.repositories ? await host.repositories() : ['.'];
  if (!repositories.length) return { repositories, findings: [] };
  const directory = await chat.directory();
  const pool = chat.poolProfiles(directory, chat.options());
  const seats = (['Implement', 'Review'] as const).map(role => ({ role, agent: chat.agentFor(role, directory) }));
  // With an account pool the pool chooses each task's account, so the roles' own accounts do not say.
  const tasks: PreflightTask[] = pool.length ? [] : seats.map(({ role, agent }) => ({ role, account: agent?.id, accountName: agent?.name }));
  const claude = pool.length ? pool.some(profile => profile.provider === 'claude')
    : [...seats.map(seat => seat.agent), chat.agentFor('Tests', directory)].some(agent => agent && workerCli({ kind: agent.kind, accountId: agent.id }) === 'claude');
  // The accounts that may run a task: the pool's, else the seats'. This view is refreshed often, so it never allows the model call.
  const asked = pool.length ? pool.filter(profile => profile.provider === 'claude')
    : distinctProfiles(directory.terminals, seats.flatMap(({ agent }) => agent && workerCli({ kind: agent.kind, accountId: agent.id }) === 'claude' ? [agent.id] : []));
  const [facts, stuck, accounts] = await Promise.all([
    host.preflight(repositories), claude && host.shellStuck ? host.shellStuck(repositories[0], signal).catch(() => false) : false,
    accountStates(host, asked, signal, false)
  ]);
  // For a pool the accounts stand in for the tasks they may be given, so that one that cannot start is found.
  const standing: PreflightTask[] = pool.length ? asked.map(profile => ({ role: 'Implement', account: terminalProfileId(profile), accountName: profile.name })) : tasks;
  const found = preflight({
    workspace: true, tasks: standing, repos: facts.repos, ...(stuck ? { shell: { stuck } } : {}), holder: chat.holderState(), accountsAvailable: usableAccounts(directory),
    ...(Object.keys(accounts).length ? { accounts } : {})
  });
  // The pool takes another account for a task, so one bad candidate only warns; it is a stop when every candidate is bad.
  const bad = found.filter(finding => finding.code === 'account').length;
  const findings = pool.length && bad && bad < asked.length
    ? found.map(finding => finding.code === 'account' ? { ...finding, level: 'warn' as const } : finding).sort((a, b) => rankOf(a) - rankOf(b)) : found;
  return { repositories, findings };
}

/**
 * The enabled accounts named in `poolAccounts`, Claude Code ones first. With no names: every enabled account of
 * `provider`. A Codex account is among them only when it is named or asked for, because its commands are
 * confined by Codex's sandbox and not by the allowed list: a name that a Claude Code account also has means
 * that Claude Code account, and the Codex one is then named by its id.
 */
export function poolCandidates(chat: SquadChat, directory: { terminals: TerminalProfile[] }, options: SquadOptions, provider: TerminalProvider = 'claude'): TerminalProfile[] {
  const wanted = new Set(options.poolAccounts.map(name => name.trim()).filter(Boolean));
  const claudeNames = new Set(directory.terminals.filter(profile => profile.provider === 'claude').map(profile => profile.name));
  const named = (profile: TerminalProfile) => wanted.has(terminalProfileId(profile))
    || (wanted.has(profile.name) && (profile.provider === 'claude' || !claudeNames.has(profile.name)));
  const listed = directory.terminals.filter(profile => !profile.disabled && (wanted.size ? named(profile) : profile.provider === provider));
  return [...listed.filter(profile => profile.provider === 'claude'), ...listed.filter(profile => profile.provider !== 'claude')];
}

/** The accounts in the account pool, or none when each role uses its own account. */
export function poolProfiles(chat: SquadChat, directory: { terminals: TerminalProfile[] }, options: SquadOptions): TerminalProfile[] {
  return options.accountPool === 'role' || !chat.host ? [] : chat.poolCandidates(directory, options);
}

/**
 * Spreads worker tasks over the pool: in turn ('roundRobin') or from the account with the most quota left
 * ('quota'). Lead's account comes last when there are others, so an AI review of a step stays independent.
 */
export async function assignPool(chat: SquadChat, jobs: Job[], pool: TerminalProfile[], options: SquadOptions): Promise<{ jobs: Job[]; cursor?: number }> {
  const cursor = chat.read().poolCursor ?? 0;
  let order = pool.map((_, index) => pool[(cursor + index) % pool.length]);
  if (options.accountPool === 'quota') {
    const used = await Promise.all(pool.map(profile => chat.host?.quota?.(profile).catch(() => undefined)));
    order = pool.map((profile, index) => ({ profile, index, used: used[index] ?? 50 }))
      .sort((a, b) => a.used - b.used || a.index - b.index).map(item => item.profile);
  }
  const leadSeat = chat.squad.seat('Lead').account;
  if (order.length > 1) order = [...order.filter(profile => terminalProfileId(profile) !== leadSeat), ...order.filter(profile => terminalProfileId(profile) === leadSeat)];
  let next = 0;
  const assigned = jobs.map(job => {
    if (job.kind !== 'claude') return job;
    const agent = claudeAgent(order[next++ % order.length]);
    // A model chosen before the account was known is a Claude Code one; Codex keeps its own.
    const { model, ...task } = job;
    const keep = model && agent.profile.provider !== 'codex';
    return { ...task, ...(keep ? { model } : {}), profile: agent.name, accountId: agent.id, revision: agent.revision, pooled: true };
  });
  return { jobs: assigned, cursor: options.accountPool === 'roundRobin' ? (cursor + next) % pool.length : undefined };
}

/** Keeps what was wrong with the plan the Plan stage asked for, in product owner mode: Lead is told, and the person when it does not help. `cost`: of an answer that is counted nowhere else. */
export function planFault(chat: SquadChat, state: Thread, fault: string, cost = 0): void {
  if (cost > 0 && state.workflow?.planning) state.workflow.draftUsd = (state.workflow.draftUsd ?? 0) + cost;
  if (chat.options().requirementsWait && state.workflow?.planning) state.workflow.planReply = { fault };
}

export function recordPlan(
  chat: SquadChat, role: Role, agent: Agent, prompt: string, plan: ReturnType<typeof parsePlan>, fallback: string, run: ActiveRun, cost = 0,
  planned: { repos?: string[]; code?: string; lead?: LeadSession; keepLead?: boolean; cursor?: number; tokens?: number; usage?: TokenCounts; template?: string } = {}
): Promise<void> {
  run.live = undefined;
  return chat.write(state => {
    if (planned.keepLead) state.lead = planned.lead;
    if (planned.cursor !== undefined) state.poolCursor = planned.cursor;
    if (cost > 0 && state.workflow?.planning) state.workflow.draftUsd = (state.workflow.draftUsd ?? 0) + cost;
    state.entries.push(chat.reply(role, agent, plan?.reply ?? fallback, cost, planned.tokens, planned.usage));
    if (plan?.jobs.length) {
      const repos = planned.repos;
      // Lead names a repository per task; otherwise suggest one from the task's own brief, then from the whole plan.
      const overall = repos && suggestRepository(repos, [plan.reply, ...plan.jobs.map(job => job.brief), planned.code ?? '']);
      const jobs = plan.jobs.map(job => job.kind !== 'claude' || !repos || job.repo ? job
        : { ...job, repo: suggestRepository(repos, [job.brief]) ?? overall });
      state.plan = { id: randomUUID(), prompt, jobs, repos, ...(plan.parallel ? { parallel: true } : {}), ...(planned.template ? { template: planned.template } : {}) };
      linkPlan(state);
    }
    if (!plan || plan.invalid) {
      const why = plan?.invalid ?? 'It was no JSON object with a "reply" and a list of "tasks".';
      planFault(chat, state, why);
      state.entries.push({ author: 'Squad', text: chat.options().requirementsWait ? `Lead did not return a valid plan. ${why}` : 'Lead did not return a valid plan. Ask again to generate tasks.' });
    } else if (!plan.jobs.length && state.workflow?.planning && chat.options().requirementsWait) state.workflow.planReply = { asks: shorten(plan.reply, 2_000) };
  }, run);
}

/** The smallest budget a task may ask for (USD per attempt). */
export const taskBudgetMinUsd = 0.05;

/**
 * A task's own budget (`--max-budget-usd` of each attempt) from the lead's plan: undefined when it asks for none. A value that is
 * not a number, is below the minimum or above the cap is refused, naming the task and the cap, and so is any value on an account
 * that is not Claude Code (a Codex account reports no cost; an API profile has none).
 */
function taskBudget(label: string, asked: unknown, cap: number, agent?: Agent): number | undefined {
  if (asked === undefined || asked === null || asked === '') return undefined;
  if (typeof asked !== 'number' || !Number.isFinite(asked)) throw new Error(`${label}: budgetUsd is a number of US dollars per attempt, from ${taskBudgetMinUsd} to ${cap}.`);
  if (asked < taskBudgetMinUsd || asked > cap) {
    throw new Error(`${label}: budgetUsd ${asked} is outside ${taskBudgetMinUsd} to ${cap} dollars per attempt (the most a task may ask for is xdevAi.squad.taskBudgetMaxUsd, ${cap}).`);
  }
  // A task left to the account pool has no account yet: it is checked once the pool has given it one (budgetAccount).
  if (agent) budgetAccount(label, { kind: agent.kind, profile: agent.name, accountId: agent.id });
  return asked;
}

/** Refuses a budget on an account that is not Claude Code. */
function budgetAccount(label: string, job: { kind?: AgentKind; profile: string; accountId: string }): void {
  if (job.kind !== 'claude') throw new Error(`${label}: a budget can be set only for a Claude Code account; ${job.profile} is an API profile.`);
  if (workerCli(job) !== 'claude') throw new Error(`${label}: a budget can be set only for a Claude Code account; ${job.profile} is a Codex account, which reports no cost.`);
}

/**
 * Saves a plan written by a lead outside Squad, such as a Claude Code session connected through MCP.
 * Each task runs under its own `account` when given (an enabled Claude Code account), otherwise under the
 * account pool or the role's seat. Tasks keep the lead's order, and a role may appear more than once.
 * Like a plan from Lead, nothing runs until the plan is approved.
 */
export async function submitPlan(chat: SquadChat, input: unknown, lead = 'External lead'): Promise<NonNullable<ReturnType<SquadChat['pendingPlan']>>> {
  chat.requireChatIdle();
  const { request, summary, tasks, parallel, workflow: forWorkflow, template } = (input ?? {}) as { request?: unknown; summary?: unknown; tasks?: unknown; parallel?: unknown; workflow?: unknown; template?: unknown };
  if (parallel !== undefined && typeof parallel !== 'boolean') throw new Error('"parallel" is true or false.');
  // The template the plan was adapted from, for the record; one that is not saved here is refused.
  const fromTemplate = template === undefined || template === null || template === '' ? undefined : chat.templates.find(template)?.id;
  if (template !== undefined && template !== null && template !== '' && !fromTemplate) throw new Error('Unknown template id. Call xdev_squad_templates.');
  if (forWorkflow !== undefined && typeof forWorkflow !== 'boolean') throw new Error('"workflow" is true or false.');
  if (forWorkflow && workflowStage(chat.read().workflow)?.kind !== 'plan') throw new Error('The SDLC workflow is not at its Plan stage. Get the current workflow status.');
  if (typeof request !== 'string' || !request.trim() || request.length > chatPromptLimit) throw new Error('Give the request the plan answers, up to 8,000 characters.');
  if (typeof summary !== 'string' || !summary.trim() || summary.length > 4_000) throw new Error('Give a summary of the plan, up to 4,000 characters.');
  if (!Array.isArray(tasks) || !tasks.length || tasks.length > 8) throw new Error('Give one to eight tasks.');
  if (chat.read().plan) throw new Error('Approve or discard the current plan first.');
  const options = chat.options();
  const directory = await chat.directory();
  const pool = chat.poolProfiles(directory, options);
  const repositories = chat.host ? await (chat.host.repositories?.().catch(() => []) ?? Promise.resolve([])) : [];
  const multiple = repositories.length > 1;
  let jobs: Job[] = [];
  for (const [index, raw] of tasks.entries()) {
    const label = `Task ${index + 1}`;
    const task = (raw && typeof raw === 'object' ? raw : {}) as { role?: unknown; brief?: unknown; repo?: unknown; account?: unknown };
    const role = workerRoles.find(candidate => candidate === task.role);
    if (!role) throw new Error(`${label}: choose a role from ${workerRoles.join(', ')}.`);
    const brief = typeof task.brief === 'string' ? task.brief.trim() : '';
    if (!brief || brief.length > 4_000) throw new Error(`${label}: write a brief of up to 4,000 characters.`);
    let agent: Agent | undefined;
    let pooled = false;
    if (task.account !== undefined && task.account !== null && task.account !== '') {
      const profile = directory.terminals.find(candidate => terminalProfileId(candidate) === task.account || candidate.name === task.account);
      if (!profile) throw new Error(`${label}: ${shorten(String(task.account), 80)} is not a Claude Code or Codex account here. Call xdev_accounts_list.`);
      if (profile.disabled) throw new Error(`${label}: the account ${profile.name} is disabled.`);
      agent = claudeAgent(profile);
      pooled = true;
    } else agent = pool.length ? claudeAgent(pool[0]) : chat.agentFor(role, directory);
    if (!agent) throw new Error(`${label}: ${role} has no account. Give the task an "account", or the user assigns one under Roles or sets an account pool.`);
    if (agent.kind === 'claude' && !chat.host?.folder()) throw new Error('Open a workspace folder to use a Claude Code account in Squad.');
    let repo: string | undefined;
    if (agent.kind === 'claude' && repositories.length) {
      const named = typeof task.repo === 'string' ? task.repo.trim().replace(/\/+$/, '') : '';
      if (named && !repositories.includes(named)) throw new Error(`${label}: unknown repository ${shorten(named, 80)}. Choose from: ${repositories.slice(0, 40).join(', ')}.`);
      repo = named || suggestRepository(repositories, [brief]);
    }
    const wanted = (task as { model?: unknown }).model;
    const model = wanted === undefined || wanted === null || wanted === '' ? undefined : workerModel(wanted);
    if (wanted !== undefined && wanted !== null && wanted !== '' && !model) throw new Error(`${label}: the model is an alias such as haiku, sonnet, or opus, or a model id.`);
    if (model && agent.kind !== 'claude') throw new Error(`${label}: a model can be chosen only for a Claude Code or Codex account; ${agent.name} is an API profile with its own model.`);
    if (model && agent.kind === 'claude' && agent.profile.provider === 'codex' && claudeAlias.test(model)) {
      throw new Error(`${label}: ${model} is a Claude Code model, and ${agent.name} is a Codex account. Leave the model out, or name a Codex model.`);
    }
    const asked = (task as { effort?: unknown }).effort;
    const effort = asked === undefined || asked === null || asked === '' ? undefined : workerEffort(asked);
    if (asked !== undefined && asked !== null && asked !== '' && !effort) throw new Error(`${label}: the effort is one of ${workerEfforts.join(', ')}.`);
    if (effort && agent.kind !== 'claude') throw new Error(`${label}: an effort can be chosen only for a Claude Code or Codex account; ${agent.name} is an API profile.`);
    const budgetUsd = taskBudget(label, (task as { budgetUsd?: unknown }).budgetUsd, options.taskBudgetMaxUsd, pooled || !pool.length ? agent : undefined);
    jobs.push({
      role, brief, profile: agent.name, kind: agent.kind, accountId: agent.id, revision: agent.revision,
      ...(repo ? { repo } : {}), ...(pooled ? { pooled } : {}), ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(budgetUsd !== undefined ? { budgetUsd } : {})
    });
  }
  // Tasks without their own account share the pool, in turn or by quota, like a plan from Lead.
  let cursor: number | undefined;
  const open = jobs.filter(job => job.kind === 'claude' && !job.pooled);
  if (open.length && pool.length) {
    const assigned = await chat.assignPool(open, pool, options);
    cursor = assigned.cursor;
    let next = 0;
    jobs = jobs.map(job => job.kind === 'claude' && !job.pooled ? assigned.jobs[next++] : job);
  }
  // The pool may give a task with a budget a Codex account, which reports no cost: refused here, with the task's number.
  jobs.forEach((job, index) => { if (job.budgetUsd !== undefined) budgetAccount(`Task ${index + 1}`, job); });
  await chat.write(state => {
    if (state.plan) throw new Error('Approve or discard the current plan first.');
    if (cursor !== undefined) state.poolCursor = cursor;
    state.chatId ??= randomUUID();
    state.chatTime ??= Date.now();
    state.chatTitle ??= runTitle(request);
    state.entries.push({ author: 'You', text: request.trim(), to: 'Lead' });
    state.entries.push({ author: 'Lead', profile: shorten(lead, 80), text: shorten(summary.trim(), responseLimit) });
    state.plan = { id: randomUUID(), prompt: request.trim(), jobs, repos: multiple ? repositories : undefined, ...(parallel && jobs.length > 1 ? { parallel: true } : {}), ...(fromTemplate ? { template: fromTemplate } : {}) };
    if (forWorkflow && state.workflow && workflowStage(state.workflow)?.kind === 'plan') state.workflow.planning = true;
    linkPlan(state);
  });
  chat.changed();
  // The plan is saved first; the findings come when the host has them.
  chat.setupOf(chat.read().plan!.id);
  return chat.pendingPlan()!;
}

/**
 * Approving a plan only prepares a run: its steps and, for Claude Code steps, one git worktree per
 * repository the steps work in. No agent starts until the user runs a step.
 * `repoInput` is one repository for every Claude Code step, or one entry per step (empty keeps the plan's).
 * `origin` is where the yes was given; each run keeps it as the gate of its plan.
 */
export async function approve(chat: SquadChat, id: unknown, signal?: AbortSignal, approverInput: unknown = 'human', repoInput?: unknown, origin: GateOrigin = inVsCode): Promise<StartedRun> {
  chat.requireChatIdle();
  const plan = chat.requirePlan(id);
  const approver = approvers.find(candidate => candidate === approverInput);
  if (!approver) throw new Error('Choose who approves each step: human, ai+human, or ai.');
  const switched = chat.options().autoApprove === true, follows = switched && approver === 'ai' && !origin.chosen;
  const directory = await chat.directory();
  for (const job of plan.jobs) chat.verify(job, directory);
  const headlessJobs = plan.jobs.some(job => job.kind === 'claude');
  const folder = chat.host?.folder();
  if (headlessJobs && (!chat.host || !folder)) throw new Error('Open a workspace folder to run Claude Code workers.');
  const jobs = plan.jobs.map(job => ({ ...job }));
  if (headlessJobs && chat.host?.repositories) {
    const repositories = await chat.host.repositories();
    if (!repositories.length) throw new Error('Claude Code workers need a git repository in this workspace.');
    if (Array.isArray(repoInput) && repoInput.length > jobs.length) throw new Error('Choose a repository for each step.');
    for (const [index, job] of jobs.entries()) {
      if (job.kind !== 'claude') { delete job.repo; continue; }
      const input = Array.isArray(repoInput) ? repoInput[index] : repoInput;
      const chosen = typeof input === 'string' && input ? input : job.repo ?? (repositories.length === 1 ? repositories[0] : undefined);
      if (!chosen || !repositories.includes(chosen)) {
        throw new Error(jobs.filter(item => item.kind === 'claude').length > 1 ? `Choose the repository for ${job.role}.` : 'Choose the repository this run works in.');
      }
      job.repo = chosen;
    }
  }
  // The shell fault comes and goes, so the setup is checked again now, on the repositories the person chose: a worker that
  // cannot run a command is not paid for. Nothing is created before this refusal.
  if (chat.host?.preflight) {
    const stops = (await chat.untilStopped(chat.startSetup(plan, jobs), signal)).filter(finding => finding.level === 'stop');
    if (stops.length) throw new Error(`${stops.map(finding => finding.text).join(' ')} The plan stays pending.`);
  }
  // A parallel plan becomes one run per task, so each task has its own worktree and branch.
  const groups = plan.parallel && jobs.length > 1 ? jobs.map(job => [job]) : [jobs];
  const targetsOf = (group: Job[]) => [...new Set(group.flatMap(job => job.kind === 'claude' ? [job.repo ?? '.'] : []))];
  // Squad keeps a fixed number of runs. The oldest runs make room only when their work is merged or pushed.
  const overflow = (chat.read().runs ?? []).slice(Math.max(0, runLimit - groups.length));
  if (groups.length > runLimit || overflow.some(old => !disposableRun(old))) {
    throw new Error(`Squad keeps ${runLimit} runs per project. Push, merge, or remove an older run before approving ${groups.length > 1 ? `a plan with ${groups.length} parallel tasks` : 'another plan'}.`);
  }
  // Nor does a run with a service that xDev AI may not stop: removing it for room would leave the service running unseen.
  for (const old of overflow) {
    const left = await chat.servicesThatCannotStop(old.id);
    if (left.length) throw new Error(`${noRoomText(runLimit, runName(old), left.map(repoName))} The plan stays pending.`);
  }
  if (groups.some(group => targetsOf(group).length)) await chat.host?.checkDisk?.();

  return chat.launch('Preparing the run…', signal, state => {
    if (state.plan?.id !== plan.id) throw new Error('This plan is no longer available.');
    state.plan = undefined;
    state.entries.push({ author: 'Squad', text: 'Plan approved.' });
  }, async run => {
    const linkRuns = (state: Thread, ids: string[]) => {
      const workflow = state.workflow;
      if (!workflow || workflow.planId !== plan.id || workflowStage(workflow)?.kind !== 'plan') return;
      workflow.planId = undefined;
      workflow.runs = ids;
      completeStage(state, workflow, planResult(plan, jobs), 'auto');
    };
    for (const old of overflow) await chat.disposeRun(old);
    // A run that did not make room after all (its service could not be stopped by now, or it is in use) is never cut
    // from the list of runs: nothing is made, and the plan is pending again.
    const stayed = overflow.find(old => chat.run(old.id));
    if (stayed) {
      await chat.write(state => { state.plan ??= plan; }, run);
      throw new Error(`${await noRoomFrom(chat, stayed)} Nothing was made; the plan stays pending.`);
    }
    const records: RunRecord[] = [];
    const batch = groups.length > 1 ? randomUUID() : undefined;
    const made: RunTree[] = [];
    const setupNotes: string[] = [];
    let ready = false;
    try {
      for (const group of groups) {
        const targets = targetsOf(group);
        const runId = randomUUID();
        const trees: RunTree[] = [];
        if (targets.length) {
          run.status = groups.length > 1 ? `Preparing git worktrees for ${groups.length} runs…`
            : targets.length > 1 ? `Preparing ${targets.length} git worktrees…` : 'Preparing a git worktree…';
          chat.changed();
          if (!ready) await chat.host!.prepare?.();
          ready = true;
          for (const [index, target] of targets.entries()) {
            const source = chat.host!.repositoryPath ? chat.host!.repositoryPath(target) : target !== '.' ? join(folder!, target) : folder!;
            if (!source) throw new Error(`The repository ${shorten(target, 80)} is no longer in this workspace.`);
            const worktree = await chat.host!.worktrees.create(source, runId,
              targets.length > 1 ? `${index + 1}-${target.split('/').at(-1)}` : undefined, chat.host!.baseBranch?.(target));
            made.push({ ...worktree, target });
            if (worktree.fallbackFrom) {
              setupNotes.push(`${targets.length > 1 ? `${repoName(target)}: ` : ''}${worktree.fallbackFrom} does not exist; started from ${worktree.source ?? 'the remote default branch'}`);
            }
            const prepared = await chat.host!.worktrees.setup?.(worktree, chat.host!.worktreeLinks?.() ?? [])
              .catch((error: Error) => ({ notes: [error.message], linked: [] as string[] }));
            trees.push({ ...worktree, target, ...(prepared?.linked.length ? { linked: prepared.linked } : {}) });
            setupNotes.push(...[...prepared?.notes ?? [], ...venvNotes(prepared?.linked ?? [])].map(note => targets.length > 1 ? `${repoName(target)}: ${note}` : note));
          }
        }
        records.push({
          id: runId, request: plan.prompt, prompt: shorten(groups.length > 1 ? `${group[0].role}: ${group[0].brief}` : plan.prompt, 500),
          time: Date.now(), status: 'active', approver, ...(follows ? { autoApprove: true } : {}), costUsd: 0, ...(batch ? { title: group[0].brief, batch } : {}),
          sessions: [], steps: group.map(job => ({ ...job, status: 'pending' })), ...(trees.length ? { trees } : {}), ...(plan.template ? { template: plan.template } : {})
        });
      }
    } catch (error) {
      for (const tree of made) await chat.host!.worktrees.remove(tree).catch(() => undefined);
      throw error;
    }
    const runId = records[0].id;
    const trees = records[0].trees ?? [];
    // The person is the one git names where the run works; a run without a worktree is asked in the workspace folder.
    const names = new Map<string, Promise<string | undefined>>();
    const setting = origin.auto && switched ? { setting: 'autoApprove' as const } : {};
    for (const record of records) addGate(record, 'plan', { ...await chat.gateBy(origin, record.trees?.[0]?.repo ?? folder, names), ...setting });
    // Specs that two or more tasks name: one digest each, for the steps to read instead of the whole file (best effort).
    const specs = await shareSpecs(chat, plan.id, jobs, records, repo => chat.host!.repositoryPath ? chat.host!.repositoryPath(repo) : repo !== '.' ? join(folder!, repo) : folder);
    if (specs.length) for (const record of records) Object.assign(record, { planId: plan.id, specs });
    await chat.write(state => {
      setRuns(state, keptRuns([...records, ...(state.runs ?? [])]));
      linkRuns(state, records.map(record => record.id));
      if (records.length > 1) {
        const branches = records.flatMap(record => (record.trees ?? []).slice(0, 1).map(tree => tree.branch));
        state.entries.push({
          author: 'Squad', run: runId,
          text: `${records.length} runs are ready, one for each task${branches.length ? `, each on its own branch in a separate worktree (${branches.join(', ')}); your checkout is not changed` : ''}. Nothing has run yet. Start them under Worker runs; up to ${chat.options().maxParallel} work at the same time, and each run is reviewed and merged on its own.${setupNotes.length ? ` Setup: ${[...new Set(setupNotes)].join('; ')}.` : ''}`
        });
        return;
      }
      const branch = trees[0]?.branch;
      const from = trees[0]?.source ? ` from ${trees[0].source}` : '';
      state.entries.push({
        author: 'Squad', run: runId,
        text: `${!branch ? '' : trees.length > 1
          ? `Branch ${branch} is ready${from} in ${trees.length} repositories (${trees.map(tree => repoName(tree.target)).join(', ')}), each in a separate worktree; your checkouts are not changed. `
          : `Branch ${branch} is ready${from} in a separate worktree; your checkout is not changed. `}Nothing has run yet. Start each step under Worker runs: run it, open it in a terminal, or skip it.${setupNotes.length ? ` Setup: ${setupNotes.join('; ')}` : ''}`
      });
    }, run).catch(async (error: unknown) => {
      // No run came of the plan: its digests have no use.
      await chat.artifacts?.removeDigests(plan.id).catch(() => undefined);
      throw error;
    });
    if (origin.auto && switched) chat.host?.audit?.('auto_approve', true, { kind: 'plan', planId: plan.id, runs: records.map(record => record.id) });
    // One use per approval, however many runs the plan made.
    if (plan.template) await chat.templates.use(plan.template).catch(() => undefined);
  });
}

export async function discard(chat: SquadChat, id: unknown): Promise<void> {
  chat.requireChatIdle();
  const plan = chat.requirePlan(id);
  await chat.write(state => {
    if (state.plan?.id !== plan.id) throw new Error('This plan is no longer available.');
    state.plan = undefined;
    if (state.workflow?.planId === plan.id) state.workflow.planId = undefined;
    state.entries.push({ author: 'Squad', text: 'Plan discarded.' });
  });
}

/** Why a run that was to make room for a new one is still there after its clean-up. */
export async function noRoomFrom(chat: SquadChat, record: RunRecord): Promise<string> {
  const left = await chat.servicesThatCannotStop(record.id).catch(() => []);
  return left.length ? noRoomText(runLimit, runName(record), left.map(repoName))
    : `Squad keeps ${runLimit} runs per project, and the run “${runName(record)}” did not make room: it is in use, its work is no longer merged or pushed, or the setting of its service could not be read.`;
}

export function requirePlan(chat: SquadChat, id: unknown): Plan {
  const plan = chat.read().plan;
  if (!plan || id !== plan.id) throw new Error('This plan is no longer available.');
  return plan;
}

function planResult(plan: Plan, jobs: readonly Job[]): string {
  return [
    `Squad plan · ${jobs.length} task${jobs.length === 1 ? '' : 's'}${plan.parallel && jobs.length > 1 ? ', in parallel' : ''}`,
    ...jobs.map(job => `- ${job.role} (${job.profile}${job.repo && job.repo !== '.' ? ` · ${job.repo}` : ''}): ${shorten(job.brief.replace(/\s+/g, ' '), 600)}`)
  ].join('\n');
}

/** `invalid` says what is wrong with a plan that cannot be used, in a sentence Lead and the person can read. */
export function parsePlan(
  answer: string, workers: ReadonlyMap<WorkerRole, Agent>, repositories: readonly string[] = []
): { reply: string; jobs: Job[]; invalid?: string; parallel?: boolean } | undefined {
  let value: unknown;
  const text = answer.trim();
  try {
    value = JSON.parse(/^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text)?.[1] ?? text);
  } catch {
    return undefined;
  }
  if (!value || typeof value !== 'object') return undefined;
  const { reply, tasks } = value as { reply?: unknown; tasks?: unknown };
  if (typeof reply !== 'string' || !reply.trim() || !Array.isArray(tasks)) return undefined;
  // Independent tasks, each in its own run: a role may then take several of them.
  const parallel = (value as { parallel?: unknown }).parallel === true && tasks.length > 1;
  const jobs: Job[] = [];
  const wrong = (invalid: string) => ({ reply, jobs: [], invalid });
  for (const task of tasks) {
    if (!task || !isRole(task.role) || task.role === 'Lead') return wrong(`“${String(task?.role ?? '').slice(0, 40)}” is no worker role; the roles are ${[...workers.keys()].join(', ')}.`);
    const role = task.role;
    const agent = workers.get(role);
    const brief = typeof task.brief === 'string' ? task.brief.trim() : '';
    // A repository Lead names that is not in the list is dropped; the user picks one before approving.
    const repo = agent?.kind !== 'claude' ? undefined
      : repositories.length === 1 ? repositories[0]
        : typeof task.repo === 'string' && repositories.includes(task.repo.trim().replace(/\/+$/, '')) ? task.repo.trim().replace(/\/+$/, '') : undefined;
    const duplicate = !parallel && jobs.some(job => job.role === role && (repositories.length < 2 || (repo !== undefined && job.repo === repo)));
    if (!agent) return wrong(`${role} has no account, so no task can go to it.`);
    if (!brief) return wrong(`A task of ${role} has no brief.`);
    if (brief.length > 4_000) return wrong(`The brief of a task of ${role} is longer than 4,000 characters.`);
    if (duplicate) return wrong(`${role} is used more than once${repositories.length > 1 ? ' in one repository' : ''}, which only parallel tasks may do.`);
    if (jobs.length >= 8) return wrong('It has more than eight tasks.');
    // Lead may pick a cheaper or stronger model per task; a value that is not a model name is dropped.
    // The aliases Lead is told about are Claude Code models; a Codex worker keeps its own.
    const model = agent.kind === 'claude' && agent.profile.provider === 'claude' ? workerModel(task.model) : undefined;
    const effort = agent.kind === 'claude' ? workerEffort(task.effort) : undefined;
    // No budget here on purpose: Lead's own plans get no budget field (spec 2026-12-12-squad-token-savings-design.md, Feature 4b).
    jobs.push({ role, brief, profile: agent.name, kind: agent.kind, accountId: agent.id, revision: agent.revision, ...(repo ? { repo } : {}), ...(model ? { model } : {}), ...(effort ? { effort } : {}) });
  }
  // Implement steps come first, then Review, then Tests; Lead's order is kept within a role.
  jobs.sort((a, b) => workerRoles.indexOf(a.role) - workerRoles.indexOf(b.role));
  return { reply, jobs, ...(parallel ? { parallel: true } : {}) };
}
