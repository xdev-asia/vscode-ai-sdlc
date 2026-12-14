import { randomUUID } from 'node:crypto';
import type { Memento } from './host-types';
import { runCheckState } from './run-check';
import { wordScore, wordsOf } from './squad-memory';
import { chatPromptLimit, workerRoles, type RunRecord, type WorkerRole } from './squad-types';
import { workerEffort, workerModel, type WorkerEffort } from './squad-worker';

/** One task of a template: what a plan task is, without the account and the repository. */
export interface TemplateTask {
  role: WorkerRole;
  brief: string;
  model?: string;
  effort?: WorkerEffort;
}

/**
 * A reusable plan shape from a delivered run (docs/specs/2026-12-13-squad-ai-efficiency-design.md, D3). Lead adapts it; it is
 * never run as it is.
 */
export interface PlanTemplate {
  id: string;
  name: string;
  /** One to three sentences on what kind of request it fits. */
  when: string;
  /** The request of the run it came from. */
  request: string;
  tasks: TemplateTask[];
  parallel?: boolean;
  repos?: string[];
  stats: {
    /** Plans made from it that were approved. */
    uses: number;
    /** Runs made from it that were merged or pushed. */
    delivered: number;
    medianCostUsd?: number;
    lastUsed?: number;
  };
  source: { run: string; time: number };
  updated: number;
  /** Saving under an existing name replaces the template and counts this up. */
  version: number;
  /** The cost of the last delivered runs made from it (at most 15), for `stats.medianCostUsd`. */
  costs?: number[];
}

/** What a run gives, and what the store takes: the fields a person does not count. */
export interface TemplateDraft {
  name: string;
  when: string;
  request: string;
  tasks: TemplateTask[];
  parallel?: boolean;
  repos?: string[];
  source: { run: string; time: number };
  /** What the source run cost, to start the median with. */
  costUsd?: number;
}

const storageKey = 'squadTemplates.v1';
export const templateLimit = 50;
export const templateTaskLimit = 8;
export const templateBriefLimit = 4_000;
export const templateWhenLimit = 300;
export const templateNameLimit = 80;
/** The most characters of a template that go into Lead's input. */
export const templateContextLimit = 3_000;
/** Points a request needs to share words with a template (2 a word, so two words). */
export const templateThreshold = 4;
const costsKept = 15;

/** The one sentence of Lead's system text when a template is in its input (xdevAi.squad.templates 'suggest'). */
export const templateRule = ' A template is a plan that worked before; adapt it to this request, change what differs, and name it in the reply. Do not copy briefs that do not fit.';

const flat = (text: unknown): string => typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : '';
const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

function templateName(input: unknown): string {
  const name = flat(input);
  if (!name || name.length > templateNameLimit) throw new Error(`Give the template a name of 1 to ${templateNameLimit} characters.`);
  return name;
}

function templateWhen(input: unknown): string {
  const when = flat(input);
  if (!when || when.length > templateWhenLimit) throw new Error(`Say in 1 to ${templateWhenLimit} characters what kind of request the template fits.`);
  return when;
}

function templateTasks(input: unknown): TemplateTask[] {
  if (!Array.isArray(input) || !input.length || input.length > templateTaskLimit) throw new Error('A template has one to eight tasks.');
  return input.map((raw: Partial<TemplateTask> | null, index) => {
    const label = `Task ${index + 1}`;
    const role = workerRoles.find(candidate => candidate === raw?.role);
    if (!role) throw new Error(`${label}: choose a role from ${workerRoles.join(', ')}.`);
    const brief = typeof raw?.brief === 'string' ? raw.brief.trim() : '';
    if (!brief || brief.length > templateBriefLimit) throw new Error(`${label}: a brief has 1 to ${templateBriefLimit.toLocaleString('en-US')} characters.`);
    const model = workerModel(raw?.model);
    const effort = workerEffort(raw?.effort);
    return { role, brief, ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
  });
}

/** The tasks of a stored template, as far as they are sound: a brief over the limit is cut, a task that is not one is dropped. */
function lenientTasks(input: unknown): TemplateTask[] {
  if (!Array.isArray(input)) return [];
  const tasks: TemplateTask[] = [];
  for (const raw of input.slice(0, templateTaskLimit)) {
    const role = workerRoles.find(candidate => candidate === raw?.role);
    const brief = typeof raw?.brief === 'string' ? raw.brief.trim().slice(0, templateBriefLimit) : '';
    if (!role || !brief) continue;
    const model = workerModel(raw.model);
    const effort = workerEffort(raw.effort);
    tasks.push({ role, brief, ...(model ? { model } : {}), ...(effort ? { effort } : {}) });
  }
  return tasks;
}

const count = (input: unknown): number => typeof input === 'number' && Number.isFinite(input) && input >= 0 ? Math.floor(input) : 0;

/** A template from storage, or undefined when it is not one. Nothing in it is trusted to be within its limits. */
function sound(raw: unknown): PlanTemplate | undefined {
  const item = raw as Partial<PlanTemplate> | null;
  if (!item || typeof item !== 'object' || typeof item.id !== 'string' || !item.id) return undefined;
  const name = flat(item.name).slice(0, templateNameLimit);
  const when = flat(item.when).slice(0, templateWhenLimit);
  const tasks = lenientTasks(item.tasks);
  if (!name || !when || !tasks.length) return undefined;
  const stats: Partial<PlanTemplate['stats']> = item.stats && typeof item.stats === 'object' ? item.stats : {};
  const costs = Array.isArray(item.costs) ? item.costs.filter((cost): cost is number => typeof cost === 'number' && Number.isFinite(cost) && cost >= 0).slice(-costsKept) : [];
  const repos = Array.isArray(item.repos) ? item.repos.filter((repo): repo is string => typeof repo === 'string').slice(0, 40) : [];
  return {
    id: item.id, name, when, request: typeof item.request === 'string' ? item.request.slice(0, chatPromptLimit) : '', tasks,
    ...(item.parallel === true ? { parallel: true } : {}), ...(repos.length ? { repos } : {}),
    stats: {
      uses: count(stats.uses), delivered: count(stats.delivered),
      ...(typeof stats.medianCostUsd === 'number' && Number.isFinite(stats.medianCostUsd) ? { medianCostUsd: stats.medianCostUsd } : {}),
      ...(typeof stats.lastUsed === 'number' ? { lastUsed: stats.lastUsed } : {})
    },
    source: { run: typeof item.source?.run === 'string' ? item.source.run : '', time: count(item.source?.time) },
    updated: count(item.updated), version: Math.max(1, count(item.version)), ...(costs.length ? { costs } : {})
  };
}

const median = (values: readonly number[]): number | undefined => {
  if (!values.length) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

/** Whether the work of a run is delivered: it is done, and every repository it worked in is merged or pushed. */
export function isDelivered(run: RunRecord): boolean {
  return run.status === 'done' && !!run.trees?.length && run.trees.every(tree => !!tree.merged || !!tree.pushed);
}

/** The steps a template takes from a run: not review feedback, not a conflict resolution. */
const templateSteps = (run: RunRecord) => run.steps.filter(step => !step.feedback && !step.resolves && step.status !== 'skipped');

/** Why a run cannot become a template, or undefined when it can: it is not finished, not merged or pushed, not checked, or has no task of its own. */
export function templateRefusal(run: RunRecord): string | undefined {
  if (run.status !== 'done') return 'The run is not finished. Only a delivered run becomes a template.';
  if (!isDelivered(run)) return 'The run\'s work is not merged or pushed yet. Only a delivered run becomes a template.';
  const check = runCheckState(run);
  if (check.state !== 'passed') return `The run's checks have not passed (${check.state}${check.reasons[0] ? `: ${check.reasons[0]}` : ''}). Only a checked run becomes a template.`;
  if (!templateSteps(run).length) return 'The run has no task of its own: its steps are only review feedback or conflict fixes.';
  return undefined;
}

/**
 * The plan shape of a delivered run: the tasks of the steps that are not review feedback and not a conflict resolution, with
 * the brief each step was planned with (`plannedBrief`) when it was edited at start, else the brief it has. Refused, with the
 * reason, for a run that is not finished, not merged or pushed, or whose checks have not passed. The person saves it; nothing
 * calls this by itself.
 */
export function templateFromRun(run: RunRecord, input: { name: unknown; when: unknown }): TemplateDraft {
  const refusal = templateRefusal(run);
  if (refusal) throw new Error(refusal);
  const name = templateName(input.name);
  const when = templateWhen(input.when);
  const steps = templateSteps(run);
  const tasks = templateTasks(steps.map(({ role, plannedBrief, brief, model, effort }) => ({ role, brief: plannedBrief ?? brief, model, effort })));
  const repos = [...new Set(steps.flatMap(step => step.repo ? [step.repo] : []))];
  return {
    name, when, request: run.request.slice(0, chatPromptLimit), tasks, ...(repos.length ? { repos } : {}),
    source: { run: run.id, time: run.time }, ...(run.costUsd > 0 ? { costUsd: run.costUsd } : {})
  };
}

/**
 * The templates whose words the request shares, best first. A template is scored on its name, `when` and the text of its tasks
 * with the word scoring of `selectNotes` (2 points a shared word, up to 6); below `templateThreshold` it is left out. Ties go to
 * the template with more delivered runs, then to the newer.
 */
export function scoreTemplates(templates: readonly PlanTemplate[], request: string): { template: PlanTemplate; score: number }[] {
  const words = wordsOf(request);
  return templates
    .map(template => ({ template, score: wordScore(words, `${template.name} ${template.when} ${template.tasks.map(task => task.brief).join(' ')}`) }))
    .filter(item => item.score >= templateThreshold)
    .sort((a, b) => b.score - a.score || b.template.stats.delivered - a.template.stats.delivered || b.template.updated - a.template.updated);
}

/** What Lead is given of a template: `{ name, when, tasks }`, its briefs cut so that the whole is at most `limit` characters of JSON. */
export function templateContext(template: PlanTemplate, limit = templateContextLimit): { name: string; when: string; tasks: TemplateTask[] } {
  const build = (room: number) => ({
    name: template.name, when: template.when,
    tasks: template.tasks.map(task => ({ ...task, brief: task.brief.length > room ? `${task.brief.slice(0, Math.max(0, room - 1))}…` : task.brief }))
  });
  let room = templateBriefLimit;
  let context = build(room);
  const bare = JSON.stringify(build(0)).length;
  if (JSON.stringify(context).length > limit) {
    room = Math.max(0, Math.floor((limit - bare) / template.tasks.length));
    context = build(room);
    // Quotes and line breaks take two characters of JSON each.
    while (room > 0 && JSON.stringify(context).length > limit) context = build(room = Math.floor(room * 0.9));
  }
  return context;
}

/** The brief a step had when planned, to keep when its brief is edited at start: the first one stays, whatever the later edits. */
export function keepPlanned(step: { brief: string; plannedBrief?: string }, brief: string): { plannedBrief?: string } {
  if (step.plannedBrief !== undefined) return { plannedBrief: step.plannedBrief };
  return brief !== step.brief ? { plannedBrief: step.brief } : {};
}

/**
 * The plan templates of this project, in the workspace state beside Squad memory. At most 50; saving under an existing name
 * replaces that template, keeping its id and counts. Nothing is saved by itself: the person saves one from a delivered run.
 */
export class SquadTemplates {
  private writes = Promise.resolve();

  constructor(private readonly storage: Memento) {}

  read(): PlanTemplate[] {
    const saved = this.storage.get<unknown>(storageKey);
    return Array.isArray(saved) ? saved.flatMap(item => sound(item) ?? []) : [];
  }

  find(id: unknown): PlanTemplate | undefined {
    return this.read().find(template => template.id === id);
  }

  async save(input: TemplateDraft, now = Date.now()): Promise<PlanTemplate> {
    const name = templateName(input.name);
    const when = templateWhen(input.when);
    const tasks = templateTasks(input.tasks);
    const repos = Array.isArray(input.repos) ? input.repos.filter((repo): repo is string => typeof repo === 'string').slice(0, 40) : [];
    let saved!: PlanTemplate;
    return this.update(templates => {
      const existing = templates.find(template => sameName(template.name, name));
      if (!existing && templates.length >= templateLimit) throw new Error(`A project keeps ${templateLimit} plan templates. Remove one first.`);
      // The new run's cost joins the costs; a replaced template keeps its counts.
      const costs = typeof input.costUsd === 'number' && input.costUsd > 0 ? [...(existing?.costs ?? []), input.costUsd].slice(-costsKept) : existing?.costs;
      const next: PlanTemplate = {
        id: existing?.id ?? randomUUID(), name, when, request: flat(input.request).slice(0, chatPromptLimit), tasks,
        ...(input.parallel === true ? { parallel: true } : {}), ...(repos.length ? { repos } : {}),
        stats: { uses: 0, delivered: 0, ...existing?.stats, ...(costs?.length ? { medianCostUsd: median(costs) } : {}) },
        source: { run: String(input.source?.run ?? ''), time: count(input.source?.time) }, updated: now, version: (existing?.version ?? 0) + 1,
        ...(costs?.length ? { costs } : {})
      };
      saved = next;
      if (existing) templates.splice(templates.indexOf(existing), 1, next);
      else templates.unshift(next);
    }).then(() => saved);
  }

  remove(id: unknown): Promise<void> {
    return this.update(templates => templates.splice(0, templates.length, ...templates.filter(template => template.id !== id)));
  }

  /** A plan made from the template was approved. */
  use(id: unknown, now = Date.now()): Promise<void> {
    return this.update(templates => {
      const template = templates.find(candidate => candidate.id === id);
      if (template) Object.assign(template.stats, { uses: template.stats.uses + 1, lastUsed: now });
    });
  }

  /** A run made from the template was delivered, at this cost. */
  delivered(id: unknown, costUsd: number): Promise<void> {
    return this.update(templates => {
      const template = templates.find(candidate => candidate.id === id);
      if (!template) return;
      template.stats.delivered++;
      if (costUsd > 0) {
        template.costs = [...(template.costs ?? []), costUsd].slice(-costsKept);
        template.stats.medianCostUsd = median(template.costs);
      }
    });
  }

  private update(change: (templates: PlanTemplate[]) => void): Promise<void> {
    const pending = this.writes.then(async () => {
      const templates = structuredClone(this.read());
      change(templates);
      await this.storage.update(storageKey, templates);
    });
    this.writes = pending.catch(() => undefined);
    return pending;
  }
}
