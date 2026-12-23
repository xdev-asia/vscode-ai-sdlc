'use strict';
/**
 * What the operations web keeps: the runs, workflows, account quotas, audit entries and stage documents that
 * machines send, and the cost of each day. Everything a machine sends is read as untrusted input: each field is
 * checked and cut to a size before it is kept. One JSON file holds the records; documents are files beside it.
 */
const { createHash } = require('node:crypto');
const { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');

const ROLES = ['Implement', 'Review', 'Tests'];
const RUN_STATUS = ['active', 'done', 'stopped'];
const RUN_STATES = ['working', 'blocked', 'failed', 'waiting', 'terminal', 'done', 'stopped'];
const STEP_STATES = ['pending', 'running', 'terminal', 'done', 'blocked', 'failed', 'skipped'];
const ACCOUNT_STATES = ['ok', 'signIn', 'nearLimit', 'disabled', 'unknown'];
const AUDIT_SOURCES = ['mcp', 'user', 'team', 'web'];
/** What a worker did in one line of its log; 'step' is the line this server adds where a step starts. */
const ACTIVITY_KINDS = ['read', 'search', 'edit', 'run', 'tool', 'denied', 'failed'];
const idPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;
const projectPattern = /^[0-9a-f]{16}$/;
const documentPattern = /^[A-Za-z][A-Za-z ]{0,29}$/;
/** An id is a string. A pattern alone also takes a list of one id, a number, or nothing at all (read as "undefined"), because it reads the value as text. */
const isId = value => typeof value === 'string' && idPattern.test(value);
const dayMs = 86_400_000;
/** A machine that sent nothing for this long is not known to be working. */
const CHECK_STATES = ['unchecked', 'passed', 'failed', 'overridden'];
const CHECK_ACTIONS = ['merge', 'push'];
/** What an overridden run went ahead with: a list of merge, push, or both, each once, merge first. Anything else is no list. */
const checkActions = raw => Array.isArray(raw) && raw.length >= 1 && raw.length <= CHECK_ACTIONS.length && raw.every(item => CHECK_ACTIONS.includes(item)) && new Set(raw).size === raw.length
  ? CHECK_ACTIONS.filter(action => raw.includes(action)) : undefined;
const staleMs = 15 * 60_000;
/** A run or a workflow that no machine reported for this long is over: a workspace that is gone never says so. The next picture with it brings it back. */
const silentMs = 30 * dayMs;
/** What a machine can offer a person to say yes to on the web: 'all' is one yes for a list, read by `readAllOffer`. */
const OFFER_KINDS = ['plan', 'step', 'stage', 'merge', 'push', 'deploy', 'all'];
/** What a Lead or an Admin may say yes to on another person's machine: a merge, a push, and a deploy use the owner's git sign-in. */
const LEAD_KINDS = ['plan', 'step', 'stage'];
/** The offer of approve-all: one yes for a list. It is read as an offer, but a person's yes to it is checked kind by kind, and it is not a kind of its own. */
const ALL_KIND = 'all';
/** What a list of approve-all may hold: a push and a deploy are never in it. */
const ALL_MEMBERS = ['plan', 'step', 'stage', 'merge'];
/** A thing in a list of approve-all: its kind, and the first 8 or 16 hex digits of what it is (as the machine names it). */
const refPattern = /^(plan|step|stage|merge):[0-9a-f]{8}([0-9a-f]{8})?$/;
const allLimits = { items: 20, left: 20 };
/** A decision that no machine fetched within this long is dropped, so a yes does not fire the next morning. */
const decisionMs = 10 * 60_000;
/** The rule for a user name; here, so that `oidc.cjs` can use it without requiring the server. */
const usernamePattern = /^[a-z0-9][a-z0-9._-]{1,31}$/;
/** A string of exactly `size` lower-case hex digits: the id of an offer or a decision (16), a seal (64). */
const isHex = (value, size) => typeof value === 'string' && value.length === size && /^[0-9a-f]+$/.test(value);
const limits = {
  runs: 50, elsewhere: 100, steps: 40, deploys: 20, accounts: 40, audit: 300, documents: 12, documentChars: 200_000, live: 8, liveItems: 300,
  /** Lines of one run's log: kept in its file, sent to a browser at once, and shown on the monitoring wall. */
  logFile: 4000, logServed: 1000, logTail: 14,
  served: { runs: 500, audit: 1000, days: 90, decisions: 1000 },
  /** Offers in one picture, decisions kept in all, and answers to decisions in one picture. */
  offers: 30, decisions: 100_000, decided: 20
};

class PayloadError extends Error {}

const text = (value, max) => typeof value === 'string' ? value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').slice(0, max) : '';
const line = (value, max) => text(value, max * 4).replace(/\s+/g, ' ').trim().slice(0, max);
const amount = (value, max = 1e12) => typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(0, value)) : 0;
const count = (value, max) => Math.round(amount(value, max));
const oneOf = (value, list, fallback) => list.includes(value) ? value : fallback;
const list = (value, max) => Array.isArray(value) ? value.slice(0, max).filter(item => item && typeof item === 'object' && !Array.isArray(item)) : [];
function moment(value) {
  const time = typeof value === 'string' && value.length <= 40 ? Date.parse(value) : NaN;
  return Number.isFinite(time) && time > 0 ? time : undefined;
}
const link = value => typeof value === 'string' && value.length <= 300 && /^https?:\/\/[^\s<>"']+$/.test(value) ? value : undefined;
/** An address a person opens from the page and a phone reads from a QR code: a link that names a host and carries no user name or password. */
function address(value) {
  const plain = link(value);
  // An "@" before the path is sign-in data, or a host dressed up as another: "\@" too, which some readers take for one.
  if (!plain || /^https?:\/\/[^/?#]*@/.test(plain)) return undefined;
  try {
    const url = new URL(plain);
    return url.hostname && !url.username && !url.password ? plain : undefined;
  } catch {
    return undefined;
  }
}
/** Where a deploy stands, as the extension learns it from GitLab and the health address. */
const DEPLOY_STATES = ['waiting', 'closed', 'deploying', 'pipelineFailed', 'deployed', 'up', 'down', 'unknown'];
/** The statuses GitLab gives a pipeline. */
const PIPELINE_STATES = ['created', 'waiting_for_resource', 'preparing', 'pending', 'running', 'success', 'failed', 'canceled', 'skipped', 'manual', 'scheduled'];
/**
 * What a run deployed, one entry per repository. The entry is kept without a field that is not what it should be, and
 * dropped when it names no repository or no branch. The address of the health check is never read.
 */
function readDeploys(raw) {
  const deploys = list(raw, limits.deploys).map(item => {
    const health = item.health && typeof item.health === 'object' && moment(item.health.time) ? { status: count(item.health.status, 999), time: moment(item.health.time) } : undefined;
    const sent = item.pipeline && typeof item.pipeline === 'object' && !Array.isArray(item.pipeline) ? item.pipeline : {};
    const pipeline = { status: oneOf(sent.status, PIPELINE_STATES, undefined), url: link(sent.url) };
    return {
      repo: line(item.repo, 120), from: line(item.from, 120), to: line(item.to, 120) || undefined, mr: link(item.mergeRequest), open: address(item.open),
      time: moment(item.time), health, state: oneOf(item.state, DEPLOY_STATES, undefined), mergedAt: moment(item.mergedAt), liveAt: moment(item.liveAt),
      pipeline: pipeline.status || pipeline.url ? pipeline : undefined
    };
  }).filter(item => item.repo && item.from);
  return deploys.length ? deploys : undefined;
}

/**
 * One thing a machine offers a person to say yes to, read as strictly as the rest of a picture. It names what it is
 * about (a plan, a run, or a workflow) by a string id; without one, or with an id or a seal of another shape, it is left out.
 */
function readOffer(raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  if (!isHex(raw.id, 16) || !isHex(raw.seal, 64)) return undefined;
  if (raw.kind === ALL_KIND) return readAllOffer(raw);
  if (!OFFER_KINDS.includes(raw.kind)) return undefined;
  const subject = raw.kind === 'plan' ? 'plan' : raw.kind === 'stage' ? 'workflow' : 'run';
  if (!isId(raw[subject])) return undefined;
  const object = value => value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
  const shown = object(raw.shown) ?? {}, step = object(shown.step), stage = object(shown.stage), given = object(raw.check);
  const check = given && CHECK_STATES.includes(given.state) && Array.isArray(given.reasons)
    ? { state: given.state, reasons: given.reasons.filter(item => typeof item === 'string').map(item => line(item, 200)).filter(Boolean).slice(0, 5) } : undefined;
  return {
    id: raw.id, kind: raw.kind, seal: raw.seal, title: line(raw.title, 160) || 'Run',
    ...(isId(raw.run) ? { run: raw.run } : {}), ...(isId(raw.plan) ? { plan: raw.plan } : {}), ...(isId(raw.workflow) ? { workflow: raw.workflow } : {}),
    ...(check ? { check } : {}),
    // A merge or a push of a run that is not checked, or whose checks failed, needs the person to say they go ahead.
    unchecked: (raw.kind === 'merge' || raw.kind === 'push') && (check?.state === 'unchecked' || check?.state === 'failed'),
    shown: {
      tasks: list(shown.tasks, 20).map(task => ({ role: line(task.role, 20) || 'Implement', title: line(task.title, 200), repo: line(task.repo, 120) || undefined, model: line(task.model, 40) || undefined })),
      findings: list(shown.findings, 20).map(item => ({ level: oneOf(item.level, ['stop', 'warn', 'note'], 'note'), text: line(item.text, 300) })).filter(item => item.text),
      checking: shown.checking === true, approver: oneOf(shown.approver, ['human', 'ai+human', 'ai'], undefined), parallel: shown.parallel === true,
      step: step ? { role: line(step.role, 20), title: line(step.title, 200), index: count(step.index, 99), count: count(step.count, 99), model: line(step.model, 40) || undefined } : undefined,
      stage: stage ? { name: line(stage.name, 30), index: count(stage.index, 12), draft: text(stage.draft, 8000) } : undefined,
      trees: list(shown.trees, 10).map(tree => ({ repo: line(tree.repo, 120) || '.', branch: line(tree.branch, 120), files: count(tree.files, 1e6) })),
      target: line(shown.target, 120) || undefined, title: line(shown.title, 200) || undefined,
      deploys: list(shown.deploys, 10).map(item => ({ repo: line(item.repo, 120) || '.', from: line(item.from, 120), to: line(item.to, 120) || undefined })).filter(item => item.from)
    }
  };
}

/**
 * The offer of approve-all: a list of up to 20 things the machine would approve with one yes. It names no plan, run, or
 * workflow. It is left out when the kinds are not plan, step, stage, or merge (a push and a deploy are never in a list), when
 * an item has a ref or a kind that is not of those, when an item is of a kind the offer does not name, or when a ref is twice.
 */
function readAllOffer(raw) {
  const given = raw.shown && typeof raw.shown === 'object' && !Array.isArray(raw.shown) ? raw.shown : undefined;
  if (!given || !Array.isArray(given.kinds) || !Array.isArray(given.items)) return undefined;
  const kinds = given.kinds;
  if (!kinds.length || kinds.length > ALL_MEMBERS.length || !kinds.every(kind => ALL_MEMBERS.includes(kind)) || new Set(kinds).size !== kinds.length) return undefined;
  if (!given.items.length || given.items.length > allLimits.items) return undefined;
  const items = [];
  for (const item of given.items) {
    if (!item || typeof item !== 'object' || Array.isArray(item) || typeof item.ref !== 'string' || !refPattern.test(item.ref)) return undefined;
    if (!ALL_MEMBERS.includes(item.kind) || !kinds.includes(item.kind) || item.ref.split(':')[0] !== item.kind || items.some(other => other.ref === item.ref)) return undefined;
    items.push({ ref: item.ref, kind: item.kind, title: line(item.title, 200), does: text(item.does, 8000) });
  }
  return {
    id: raw.id, kind: ALL_KIND, seal: raw.seal, title: line(raw.title, 160) || 'Duyệt tất cả', unchecked: false,
    shown: {
      kinds: ALL_MEMBERS.filter(kind => kinds.includes(kind)), items,
      left: list(given.left, allLimits.left).map(item => ({ kind: line(item.kind, 30), title: line(item.title, 200), why: line(item.why, 300) })).filter(item => item.title || item.why)
    }
  };
}

/** Whether a person may say yes to an offer of `kind` on a machine of `owner`: the owner to every kind, a Lead or an Admin to a plan, a step, or a stage. */
function mayDecide(user, owner, kind) {
  return user.role !== 'Viewer' && (owner === user.username || ((user.role === 'Admin' || user.role === 'Lead') && LEAD_KINDS.includes(kind)));
}

/** The kinds a yes to this offer is a yes to: the kinds of a list for approve-all, the one kind of any other offer. */
const offerKinds = offer => offer.kind === ALL_KIND ? offer.shown.kinds : [offer.kind];

/** Whether a person may say yes to this offer: for every kind it is a yes to. */
const mayDecideOffer = (user, owner, offer) => offerKinds(offer).every(kind => mayDecide(user, owner, kind));

function dayOf(time) {
  const date = new Date(time);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

/** Checks what a machine sent and returns only the fields the web keeps. Throws PayloadError for a body it cannot use. */
function readPayload(body, now = Date.now()) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new PayloadError('Send a JSON object.');
  if (body.v !== 1) throw new PayloadError('This server reads payload version 1. Update xDev AI or the server.');
  const project = body.project;
  if (!project || typeof project !== 'object' || typeof project.id !== 'string' || !projectPattern.test(project.id)) throw new PayloadError('The payload names no project.');
  const workflow = body.workflow && typeof body.workflow === 'object' && isId(body.workflow.id) ? body.workflow : undefined;
  const stages = workflow ? (Array.isArray(workflow.stages) ? workflow.stages : []).slice(0, 12).map(name => line(name, 30)).filter(Boolean) : [];
  return {
    extension: line(body.extension, 20),
    project: { id: project.id, name: line(project.name, 80) || project.id },
    // Which workspace of the computer this is from; it says nothing else. Older versions of xDev AI send none.
    source: isHex(body.source, 16) ? body.source : undefined,
    planTasks: count(body.planTasks, 99),
    // Runs and workflows of this project that are still there, and that this window may not tell more of. Older versions of xDev AI send none.
    elsewhere: (Array.isArray(body.elsewhere) ? body.elsewhere : []).filter(isId).slice(0, limits.elsewhere),
    runs: list(body.runs, limits.runs).filter(run => isId(run.id)).map(run => {
      const steps = list(run.steps, limits.steps).map(step => ({
        // Lead plans and does not run steps; a role this server does not know is counted with Implement.
        role: oneOf(step.role, ROLES, 'Implement'), model: line(step.model, 40) || 'default', effort: line(step.effort, 20) || 'default',
        status: oneOf(step.status, STEP_STATES, 'pending'), tries: count(step.attempts, 999),
        cost: amount(step.costUsd, 1e6), tokens: amount(step.tokens), ms: amount(step.ms, 1e10),
        // The AI account the step ran on, as the machine names it; older versions of xDev AI send none.
        account: line(step.account, 80) || undefined
      }));
      const status = oneOf(run.status, RUN_STATUS, 'active');
      const verify = run.verify && typeof run.verify === 'object' && moment(run.verify.at)
        ? { time: moment(run.verify.at), passed: count(run.verify.passed, 999), failed: count(run.verify.failed, 999) } : undefined;
      // The check state of a finished run; anything that is not this shape leaves it out and does not fail the payload.
      const raw = run.check, check = raw && typeof raw === 'object' && !Array.isArray(raw) && CHECK_STATES.includes(raw.state) && Array.isArray(raw.reasons)
        ? {
          state: raw.state, reasons: raw.reasons.filter(item => typeof item === 'string').map(item => line(item, 200)).filter(Boolean).slice(0, 5),
          // What an overridden run went ahead with; anything that is not such a list is dropped, and the check is kept.
          ...(raw.state === 'overridden' && checkActions(raw.actions) ? { actions: checkActions(raw.actions) } : {})
        } : undefined;
      // For the value page: when the run was delivered, its parallel plan, the run it was merged into, and its whole cost.
      // An older extension sends none; a value that is not of its kind is left out, and the run is kept.
      const delivered = moment(run.deliveredAt), runCost = typeof run.costUsd === 'number' && Number.isFinite(run.costUsd) && run.costUsd >= 0 ? amount(run.costUsd, 1e6) : undefined;
      return {
        ...(delivered && delivered <= now + dayMs ? { delivered } : {}), ...(isId(run.batch) ? { batch: run.batch } : {}),
        ...(isId(run.combinedInto) ? { combinedInto: run.combinedInto } : {}), ...(runCost !== undefined ? { runCost } : {}), ...(run.spans === true ? { spans: true } : {}),
        id: run.id, title: line(run.title, 160) || 'Run', status,
        state: status === 'active' ? oneOf(run.state, RUN_STATES.slice(0, 5), 'waiting') : status,
        at: Math.min(Math.max(0, steps.length - 1), count(run.step, 99)), time: moment(run.startedAt) ?? now, finished: moment(run.finishedAt),
        branch: line(run.branch, 120) || undefined, note: line(run.note, 300) || undefined, mr: link(run.mergeRequest), verify, check, steps,
        // Older versions of xDev AI send none.
        deploys: readDeploys(run.deploys)
      };
    }),
    workflow: workflow && stages.length ? {
      id: workflow.id, title: line(workflow.title, 160) || 'Workflow', stages, stage: Math.min(stages.length, count(workflow.stage, 12)),
      draft: workflow.draft === true, planWaiting: workflow.planWaiting === true, time: moment(workflow.startedAt), issue: line(workflow.issue, 60) || undefined,
      runs: (Array.isArray(workflow.runs) ? workflow.runs : []).slice(0, 20).filter(isId)
    } : undefined,
    accounts: list(body.accounts, limits.accounts).map(account => ({
      name: line(account.name, 80) || 'Account', provider: line(account.provider, 30), plan: line(account.plan, 30) || undefined,
      state: oneOf(account.state, ACCOUNT_STATES, 'unknown'),
      windows: list(account.windows, 4).map(window => ({ label: line(window.label, 12), used: Math.round(amount(window.usedPercent, 100) * 10) / 10 })).filter(window => window.label)
    })),
    audit: list(body.audit, limits.audit).map(entry => ({
      t: moment(entry.at), source: oneOf(entry.source, AUDIT_SOURCES, 'user'), action: line(entry.action, 80), ok: entry.ok === true, error: line(entry.error, 200) || undefined
    })).filter(entry => entry.t && entry.t <= now + dayMs && entry.action),
    live: list(body.live, limits.live).filter(item => isId(item.run) && amount(item.since) > 0).map(item => ({
      run: item.run, step: count(item.step, 99), role: oneOf(item.role, ROLES, 'Implement'), since: Math.round(amount(item.since, 1e14)),
      counts: Object.fromEntries(['reads', 'edits', 'commands', 'problems'].map(field => [field, count(item.counts?.[field], 1e6)])),
      items: list(item.items, limits.liveItems).map(entry => ({
        n: count(entry.n, 1e9), k: oneOf(entry.kind, ACTIVITY_KINDS, 'tool'), x: line(entry.text, 240), t: Math.round(amount(entry.time, 1e14)) || now
      })).filter(entry => entry.n > 0 && entry.x).sort((a, b) => a.n - b.n)
    })),
    documents: list(body.documents, limits.documents).filter(item => isId(item.workflow) && typeof item.name === 'string' && documentPattern.test(item.name))
      .map(item => ({ workflow: item.workflow, name: item.name, text: text(item.text, limits.documentChars) })).filter(item => item.text.trim()),
    // What a person may say yes to on the web, and what the machine did with decisions; a machine from before approvals sends neither.
    offers: list(body.offers, limits.offers).map(readOffer).filter((offer, index, all) => offer && all.findIndex(other => other?.id === offer.id) === index),
    decided: list(body.decided, limits.decided).filter(item => isHex(item.id, 16)).map(item => ({ id: item.id, ok: item.ok === true, message: line(item.message, 200) }))
  };
}

/** What the steps of a run used, by role, model and effort. A step that never started used nothing. */
function groupTotals(steps) {
  const groups = new Map();
  for (const step of steps) {
    if (!step.tries && !step.cost && !step.tokens && !step.ms) continue;
    const key = `${step.role}\n${step.model}\n${step.effort}`;
    const group = groups.get(key) ?? { cost: 0, tokens: 0, steps: 0, ms: 0 };
    group.cost += step.cost; group.tokens += step.tokens; group.steps += 1; group.ms += step.ms;
    groups.set(key, group);
  }
  return groups;
}

/** What the steps of a run used on each AI account. A step that names no account is left out. */
function accountTotals(steps) {
  const accounts = new Map();
  for (const step of steps) {
    if (!step.account || (!step.tries && !step.cost && !step.tokens && !step.ms)) continue;
    const sum = accounts.get(step.account) ?? { cost: 0, tokens: 0, steps: 0 };
    sum.cost += step.cost; sum.tokens += step.tokens; sum.steps += 1;
    accounts.set(step.account, sum);
  }
  return accounts;
}

/** Whether a workflow still goes on. */
const openFlow = workflow => !workflow.closed && workflow.stage < workflow.stages.length;

/** Under what the newest offers of a window are kept: its own id when it sends one, else its machine. */
const offersKey = entry => entry.src ? `${entry.m}/${entry.src}/${entry.p}` : `${entry.machine}/${entry.p}`;

/** An entry of the log once, also when VS Code and the daemon of one computer, two machines here, both send it. */
const auditKey = (m, entry) => `${m}|${entry.t}|${entry.source}|${entry.action}`;

class Store {
  constructor(dir, { now = Date.now, keepEventsDays = 730, keepAuditDays = 1095, keepLogDays = 90 } = {}) {
    this.dir = dir;
    this.file = join(dir, 'store.json');
    this.now = now;
    this.keep = { eventsDays: keepEventsDays, auditDays: keepAuditDays, logDays: keepLogDays };
    /** The newest lines of the logs that were read or written last, so the wall does not read files on every request. */
    this.tails = new Map();
    this.projects = new Map();
    this.runs = new Map();
    this.workflows = new Map();
    this.accounts = new Map();
    this.machines = new Map();
    this.daily = new Map();
    this.audit = [];
    this.auditKeys = new Set();
    /** The newest offers of each window for each project, by `offersKey`, and the decisions people made on them. */
    this.offers = new Map();
    this.decisions = [];
    this.dirty = false;
    mkdirSync(join(dir, 'docs'), { recursive: true, mode: 0o700 });
    mkdirSync(join(dir, 'logs'), { recursive: true, mode: 0o700 });
    this.load();
    this.prune();
  }

  load() {
    if (!existsSync(this.file)) return;
    let saved;
    try {
      saved = JSON.parse(readFileSync(this.file, 'utf8'));
    } catch (error) {
      throw new Error(`Cannot read ${this.file}: ${error.message}. Move the file away to start empty.`);
    }
    for (const project of saved.projects ?? []) this.projects.set(project.id, project);
    for (const run of saved.runs ?? []) this.runs.set(`${run.p}/${run.m}/${run.id}`, run);
    for (const workflow of saved.workflows ?? []) this.workflows.set(`${workflow.p}/${workflow.m}/${workflow.id}`, workflow);
    for (const [id, value] of saved.accounts ?? []) this.accounts.set(id, value);
    for (const [id, value] of saved.machines ?? []) this.machines.set(id, value);
    for (const row of saved.daily ?? []) this.daily.set(`${row.day}|${row.p}|${row.m}`, { ...row, groups: new Map(row.groups), acct: new Map(row.acct ?? []) });
    this.audit = saved.audit ?? [];
    for (const entry of this.audit) this.auditKeys.add(auditKey(entry.m, entry));
    for (const entry of saved.offers ?? []) this.offers.set(offersKey(entry), entry);
    this.decisions = saved.decisions ?? [];
  }

  save() {
    this.dirty = true;
    if (this.timer) return;
    this.timer = setTimeout(() => this.flush(), 1000);
    this.timer.unref?.();
  }

  /** Writes the records now. The file is replaced in one step, so a crash leaves the old file or the new one. */
  flush() {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.dirty) return;
    this.dirty = false;
    const data = JSON.stringify({
      v: 1, projects: [...this.projects.values()], runs: [...this.runs.values()], workflows: [...this.workflows.values()],
      accounts: [...this.accounts], machines: [...this.machines],
      daily: [...this.daily.values()].map(row => ({ ...row, groups: [...row.groups], acct: [...row.acct] })), audit: this.audit,
      offers: [...this.offers.values()], decisions: this.decisions
    });
    writeFileSync(`${this.file}.tmp`, data, { mode: 0o600 });
    renameSync(`${this.file}.tmp`, this.file);
  }

  day(day, p, m) {
    const key = `${day}|${p}|${m}`;
    let row = this.daily.get(key);
    if (!row) this.daily.set(key, row = { day, p, m, runs: 0, leadMs: 0, done: 0, first: 0, groups: new Map(), acct: new Map() });
    return row;
  }

  documentFile(key, name) {
    return join(this.dir, 'docs', createHash('sha256').update(key).digest('hex').slice(0, 24), `${name.replace(/ /g, '-')}.md`);
  }

  logFile(key) {
    return join(this.dir, 'logs', `${createHash('sha256').update(key).digest('hex').slice(0, 24)}.jsonl`);
  }

  /** The kept lines of a run's log, oldest first. */
  logLines(key) {
    let lines = this.tails.get(key);
    if (lines) return lines;
    const file = this.logFile(key);
    lines = !existsSync(file) ? [] : readFileSync(file, 'utf8').split('\n').flatMap(text => {
      try { return text ? [JSON.parse(text)] : []; } catch { return []; }
    });
    this.tails.set(key, lines);
    if (this.tails.size > 60) this.tails.delete(this.tails.keys().next().value);
    return lines;
  }

  /**
   * Adds what a working step did since the machine last sent it. `since` is when the step started working and
   * `n` counts its lines, so a line that arrives twice is kept once.
   */
  appendLog(key, run, live, now) {
    const cursor = run.log ?? { since: 0, n: 0, seq: 0 };
    if (live.since < cursor.since) return 0;
    const fresh = live.items.filter(item => live.since > cursor.since || item.n > cursor.n);
    const added = [];
    if (live.since > cursor.since) added.push({ i: ++cursor.seq, s: live.step, k: 'step', x: `${live.role} · bước ${live.step + 1}`, t: live.since });
    for (const item of fresh) added.push({ i: ++cursor.seq, s: live.step, k: item.k, x: item.x, t: item.t });
    run.log = { since: live.since, n: Math.max(live.since > cursor.since ? 0 : cursor.n, ...fresh.map(item => item.n)), seq: cursor.seq };
    run.live = { step: live.step, role: live.role, since: live.since, counts: live.counts, at: now };
    if (!added.length) return 0;
    const lines = this.logLines(key), file = this.logFile(key);
    lines.push(...added);
    if (lines.length > limits.logFile) {
      lines.splice(0, lines.length - limits.logFile / 2);
      // Beside it first: a crash, or a backup that reads meanwhile, finds the lines of before or these.
      writeFileSync(`${file}.tmp`, `${lines.map(item => JSON.stringify(item)).join('\n')}\n`, { mode: 0o600 });
      renameSync(`${file}.tmp`, file);
    } else appendFileSync(file, `${added.map(item => JSON.stringify(item)).join('\n')}\n`, { mode: 0o600 });
    return fresh.length;
  }

  /** Records that a user's machine works on a project. A new project belongs to the workspace `w` of that machine. */
  touchProject(p, name, owner, w) {
    const now = this.now(), project = this.projects.get(p) ?? { id: p, name, first: now, members: [], w };
    if (name) project.name = name;
    project.last = now;
    if (!project.members.includes(owner)) project.members.push(owner);
    this.projects.set(p, project);
    this.save();
    return project;
  }

  /** Keeps what one machine sent for one project. `machine` is the token's record: its id and the user it belongs to. */
  ingest(machine, payload) {
    const now = this.now(), m = machine.owner, p = payload.project.id, src = payload.source;
    const own = item => item.p === p && this.sameSource(item, machine, src);
    this.touchProject(p, payload.project.name, m, machine.w);
    this.machines.set(machine.id, { ...this.machines.get(machine.id), last: now, version: payload.extension, project: p });

    const seen = new Set(), elsewhere = new Set(payload.elsewhere);
    for (const run of payload.runs) {
      const key = `${p}/${m}/${run.id}`, old = this.runs.get(key) ?? (src ? this.takeRun(key, run.id, p, m) : undefined);
      seen.add(key);
      const totals = groupTotals(run.steps), before = new Map(old?.groups ?? []);
      // What a run used since it was last seen belongs to today; a run seen for the first time belongs to the day it ended or began.
      const row = this.day(old ? dayOf(now) : dayOf(run.finished ?? run.time), p, m);
      for (const [group, total] of totals) {
        const prev = before.get(group) ?? { cost: 0, tokens: 0, steps: 0, ms: 0 }, sum = row.groups.get(group) ?? { cost: 0, tokens: 0, steps: 0, ms: 0 };
        for (const field of ['cost', 'tokens', 'steps', 'ms']) sum[field] += Math.max(0, total[field] - prev[field]);
        row.groups.set(group, sum);
      }
      // The same per AI account. A run kept before accounts were counted starts from what it has now, so its past is not counted as today's.
      const used = accountTotals(run.steps), usedBefore = new Map(old ? old.acct ?? [...used] : []);
      for (const [account, total] of used) {
        const prev = usedBefore.get(account) ?? { cost: 0, tokens: 0, steps: 0 }, sum = row.acct.get(account) ?? { cost: 0, tokens: 0, steps: 0 };
        for (const field of ['cost', 'tokens', 'steps']) sum[field] += Math.max(0, total[field] - prev[field]);
        row.acct.set(account, sum);
      }
      const record = {
        ...run, p, m, machine: machine.id, src, groups: [...totals], acct: [...used], counted: old?.counted === true, updated: now, finished: run.finished ?? old?.finished,
        log: old?.log, live: old?.live,
        // When the run came to the state it is in, so the page can say how long something has waited.
        changed: old && old.state === run.state && old.at === run.at ? old.changed : now,
        cost: run.steps.reduce((sum, step) => sum + step.cost, 0), tokens: run.steps.reduce((sum, step) => sum + step.tokens, 0)
      };
      if (run.status === 'done' && !record.counted) {
        const ended = run.finished ?? now, ran = run.steps.filter(step => step.tries > 0), finish = this.day(dayOf(ended), p, m);
        finish.runs += 1;
        finish.leadMs += Math.max(0, ended - run.time);
        finish.done += ran.length;
        finish.first += ran.filter(step => step.tries === 1).length;
        record.counted = true;
        record.finished = ended;
      }
      this.runs.set(key, record);
    }
    // A run that its window no longer reports was removed there. One that the window may not tell of stays as it was.
    for (const [key, run] of this.runs) {
      if (!own(run) || run.status !== 'active' || seen.has(key)) continue;
      if (elsewhere.has(run.id)) run.seen = now;
      else Object.assign(run, { status: 'stopped', state: 'stopped', gone: true, updated: now });
    }

    let logged = 0;
    for (const live of payload.live) {
      const key = `${p}/${m}/${live.run}`, run = this.runs.get(key);
      if (run && seen.has(key)) logged += this.appendLog(key, run, live, now);
    }

    const current = payload.workflow && `${p}/${m}/${payload.workflow.id}`;
    if (payload.workflow) {
      const old = this.workflows.get(current), next = payload.workflow;
      const moved = !old || old.stage !== next.stage || old.draft !== next.draft || old.planWaiting !== next.planWaiting || old.title !== next.title;
      this.workflows.set(current, {
        // The start the machine sent, apart from `time`, which falls back to when the server first saw the workflow.
        ...(next.time ?? old?.started ? { started: next.time ?? old.started } : {}),
        ...next, p, m, machine: machine.id, src, time: next.time ?? old?.time ?? now, updated: moved ? now : old.updated, seen: now, docs: old?.docs ?? [],
        planTasks: next.planWaiting ? payload.planTasks : 0
      });
    }
    // The window works on one workflow: an unfinished one it no longer reports was replaced.
    for (const [key, workflow] of this.workflows) {
      if (!own(workflow) || key === current || !openFlow(workflow)) continue;
      if (elsewhere.has(workflow.id)) workflow.seen = now;
      else workflow.closed = true;
    }

    let documents = 0;
    for (const document of payload.documents) {
      const key = `${p}/${m}/${document.workflow}`, workflow = this.workflows.get(key);
      if (!workflow) continue;
      const hash = createHash('sha256').update(document.text).digest('hex').slice(0, 16), known = workflow.docs.find(item => item.name === document.name);
      if (known?.hash === hash) continue;
      const file = this.documentFile(key, document.name);
      mkdirSync(join(file, '..'), { recursive: true, mode: 0o700 });
      // Beside it and renamed: a crash, or a backup that reads meanwhile, never finds half a document.
      writeFileSync(`${file}.tmp`, document.text, { mode: 0o600 });
      renameSync(`${file}.tmp`, file);
      const entry = { name: document.name, size: Buffer.byteLength(document.text), time: now, hash };
      workflow.docs = [...workflow.docs.filter(item => item.name !== document.name), entry];
      documents++;
    }

    this.accounts.set(machine.id, { m, w: machine.w, at: now, list: payload.accounts });

    let entries = 0;
    for (const entry of payload.audit) {
      const key = auditKey(m, entry);
      if (this.auditKeys.has(key)) continue;
      this.auditKeys.add(key);
      this.audit.push({ ...entry, m, machine: machine.id, w: machine.w });
      entries++;
    }
    if (entries) this.audit.sort((a, b) => a.t - b.t);
    this.takeOffers(machine, p, payload.offers ?? [], now, src);
    this.answer(machine, payload.decided ?? [], now, src);
    this.save();
    return { runs: payload.runs.length, workflow: Boolean(payload.workflow), documents, audit: entries, log: logged };
  }

  /**
   * A run is in one project. One that a project has for the first time may be in another one of the same workspace: from before its folder was a
   * project, or before that folder had its git remote. It comes along with its log, so it shows once and what it used is counted once.
   * Only for a machine that says which workspace it is: with an older xDev AI everything stays as it was.
   */
  takeRun(key, id, p, m) {
    const { w } = this.projects.get(p);
    for (const project of this.projects.values()) {
      const from = `${project.id}/${m}/${id}`, run = project.id !== p && project.w === w ? this.runs.get(from) : undefined;
      if (!run) continue;
      this.runs.delete(from);
      this.tails.delete(from);
      if (existsSync(this.logFile(from))) renameSync(this.logFile(from), this.logFile(key));
      return run;
    }
    return undefined;
  }

  /**
   * Whether something kept is of the window that sends now. Windows of one computer share a token, so each says which workspace it is; VS Code
   * and the daemon say the same for the same one. Where one side has no source, from an older xDev AI or an older server, the machine decides.
   */
  sameSource(item, machine, src) {
    return src && item.src ? item.src === src && item.m === machine.owner : item.machine === machine.id;
  }

  /**
   * Keeps the newest offers of one window for one project. Only these can be said yes to; an offer it no longer
   * sends is remembered as gone for a while, so a late yes is told the offer changed rather than that it never was.
   */
  takeOffers(machine, p, offers, now, src) {
    const next = { machine: machine.id, src, m: machine.owner, w: machine.w, p, at: now, list: offers }, ids = new Set(offers.map(offer => offer.id));
    const old = [...this.offers].filter(([, entry]) => entry.p === p && this.sameSource(entry, machine, src));
    const gone = [...old.flatMap(([, entry]) => entry.list.map(({ id, kind }) => ({ id, kind }))), ...old.flatMap(([, entry]) => entry.gone)].filter((item, index, all) => !ids.has(item.id) && all.findIndex(other => other.id === item.id) === index).slice(0, 100);
    // VS Code and the daemon of one computer hold the same runs and take turns: an offer is of the one that sent it last, and so is
    // a yes that the other one has not fetched.
    for (const [key] of old) this.offers.delete(key);
    for (const [other, entry] of this.offers) {
      if (entry.p !== p || entry.m !== machine.owner || entry.w !== machine.w || !entry.list.some(offer => ids.has(offer.id))) continue;
      entry.list = entry.list.filter(offer => !ids.has(offer.id));
      if (!entry.list.length && !entry.gone.length) this.offers.delete(other);
    }
    for (const decision of this.decisions) {
      if (decision.state === 'waiting' && decision.p === p && decision.m === machine.owner && decision.w === machine.w && ids.has(decision.offer)) Object.assign(decision, { machine: machine.id, src });
    }
    if (offers.length || gone.length) this.offers.set(offersKey(next), { ...next, gone });
  }

  /** What a machine says it did with decisions: done, or refused with its reason. A decision is answered once. */
  answer(machine, decided, now, src) {
    for (const item of decided) {
      const decision = this.decisions.find(entry => entry.id === item.id && entry.machine === machine.id && (!entry.src || entry.src === src));
      if (!decision || decision.state === 'done' || decision.state === 'refused') continue;
      decision.state = item.ok ? 'done' : 'refused';
      decision.result = { ok: item.ok, message: item.message, t: now };
    }
  }

  /** A decision that no machine carried out within ten minutes is dropped. */
  expire(now) {
    for (const decision of this.decisions) {
      if ((decision.state === 'waiting' || decision.state === 'taken') && now - decision.t > decisionMs) {
        decision.state = 'expired';
        this.save();
      }
    }
  }

  /** When the window of these offers last sent this project; an older xDev AI does not say which window it is, and its machine counts. */
  offersSent(entry) {
    return entry.src ? entry.at : this.machines.get(entry.machine)?.last ?? 0;
  }

  /**
   * The offer with this id among the newest ones of the machines `user` may see in the workspace open, with what
   * the machine sent it with; `{ gone }` when the machine sent it before but no longer does.
   */
  findOffer(user, id) {
    const scope = this.scope(user);
    let past;
    for (const entry of this.offers.values()) {
      if (entry.w !== user.w || !scope.project(entry.p)) continue;
      const offer = entry.list.find(item => item.id === id), gone = entry.gone.find(item => item.id === id);
      const found = { entry, offer, gone, last: this.offersSent(entry) };
      if (offer) return found;
      if (gone) past ??= found;
    }
    return past;
  }

  /**
   * One offer whole, its stage draft included, when `user` may see it and press it: what `/api/decide` checks before
   * it decides (`findOffer`, the right to decide). Undefined otherwise, and for a Viewer.
   */
  offerShown(user, id) {
    if (user.role === 'Viewer' || !isHex(id, 16)) return undefined;
    const found = this.findOffer(user, id);
    if (!found?.offer || !mayDecideOffer(user, found.entry.m, found.offer)) return undefined;
    return { ...found.offer, p: found.entry.p, m: found.entry.m, at: found.entry.at };
  }

  /**
   * The user names the stored data holds: the members of projects, the people of runs and workflows, of audit entries
   * and of decisions. A new account never gets one of them by accident (`Store.scope()` gives a project's members its runs).
   */
  names() {
    const names = new Set();
    const add = value => { if (typeof value === 'string' && value) names.add(value); };
    for (const project of this.projects.values()) for (const member of project.members ?? []) add(member);
    for (const run of this.runs.values()) add(run.m);
    for (const workflow of this.workflows.values()) add(workflow.m);
    for (const entry of this.audit) add(entry.m);
    for (const decision of this.decisions) { add(decision.by); add(decision.m); }
    for (const value of this.accounts.values()) add(value.m);
    for (const entry of this.offers.values()) add(entry.m);
    return names;
  }

  /** Whether a decision on this offer waits, is being carried out, or was carried out: then the offer takes no other. */
  decided(offer) {
    this.expire(this.now());
    return this.decisions.some(decision => decision.offer === offer && (decision.state === 'waiting' || decision.state === 'taken' || decision.state === 'done'));
  }

  /** Records a yes. The machine that made the offer fetches it; `id` is made by the caller. */
  decide(id, user, { entry, offer }, { from, unchecked, refs }) {
    const decision = {
      id, offer: offer.id, seal: offer.seal, kind: offer.kind, p: entry.p, m: entry.m, machine: entry.machine, src: entry.src, w: entry.w,
      ...(offer.run ? { run: offer.run } : {}), ...(offer.plan ? { plan: offer.plan } : {}), ...(offer.workflow ? { workflow: offer.workflow } : {}),
      // Only a yes to a list keeps the refs the person said yes to; any other offer's yes ignores them.
      ...(offer.kind === ALL_KIND && Array.isArray(refs) ? { refs: [...refs] } : {}),
      title: offer.title, by: user.username, byName: user.name, from, t: this.now(), unchecked: offer.unchecked === true && unchecked === true, state: 'waiting'
    };
    this.decisions.push(decision);
    if (this.decisions.length > limits.decisions) this.decisions.splice(0, this.decisions.length - limits.decisions);
    this.save();
    return decision;
  }

  /** The decisions that wait for one window of a machine, or that it fetched and did not answer yet. The yes to the offer of another window is not for it. */
  openDecisions(machine, p, src) {
    return this.decisions.filter(decision => decision.machine === machine && decision.p === p && (!decision.src || decision.src === src)
      && (decision.state === 'waiting' || decision.state === 'taken'));
  }

  /** The decisions one window has to carry out for one project, with their age by this server's clock; each is then taken. */
  decisionsFor(machine, p, src) {
    const now = this.now();
    this.expire(now);
    const open = this.openDecisions(machine, p, src);
    for (const decision of open) {
      if (decision.state !== 'waiting') continue;
      decision.state = 'taken';
      decision.taken = now;
      this.save();
    }
    return open.map(decision => ({
      id: decision.id, offer: decision.offer, kind: decision.kind, seal: decision.seal, unchecked: decision.unchecked, by: decision.byName, user: decision.by, age: now - decision.t,
      ...(decision.kind === ALL_KIND && decision.refs ? { refs: decision.refs } : {})
    }));
  }

  /** How many machines sent something in the last quarter of an hour. */
  sending() {
    const since = this.now() - staleMs;
    let total = 0;
    for (const machine of this.machines.values()) if (machine.last >= since) total++;
    return total;
  }

  /** Ends what is silent for long, and drops what is older than the time each kind is kept. Documents and the workflows that hold them stay. */
  prune() {
    const now = this.now(), events = now - this.keep.eventsDays * dayMs, audit = now - this.keep.auditDays * dayMs, firstDay = dayOf(events);
    const logs = now - this.keep.logDays * dayMs, silent = item => Math.max(item.updated, item.seen ?? 0) < now - silentMs;
    let changed = false;
    for (const run of this.runs.values()) {
      if (run.status !== 'active' || !silent(run)) continue;
      Object.assign(run, { status: 'stopped', state: 'stopped', gone: true, updated: now });
      changed = true;
    }
    for (const workflow of this.workflows.values()) if (openFlow(workflow) && silent(workflow)) changed = workflow.closed = true;
    for (const [key, run] of this.runs) {
      const old = run.status !== 'active' && run.updated < events;
      if (run.log && (old || (run.status !== 'active' && run.updated < logs))) {
        rmSync(this.logFile(key), { force: true });
        this.tails.delete(key);
        run.log = run.live = undefined;
        changed = true;
      }
      if (old) changed = this.runs.delete(key) || changed;
    }
    for (const [key, workflow] of this.workflows) {
      if (workflow.updated < events && !workflow.docs.length && (workflow.closed || workflow.stage >= workflow.stages.length)) changed = this.workflows.delete(key) || changed;
    }
    for (const [key, row] of this.daily) if (row.day < firstDay) changed = this.daily.delete(key) || changed;
    const kept = this.audit.filter(entry => entry.t >= audit);
    if (kept.length !== this.audit.length) {
      this.audit = kept;
      this.auditKeys = new Set(kept.map(entry => auditKey(entry.m, entry)));
      changed = true;
    }
    // The record of decisions is kept as long as audit entries.
    const decisions = this.decisions.filter(decision => decision.t >= audit);
    if (decisions.length !== this.decisions.length) {
      this.decisions = decisions;
      changed = true;
    }
    if (changed) this.save();
  }

  /** Removes a project with its runs, logs, workflows, documents and daily figures. A machine that still sends it brings it back. */
  forgetProject(p) {
    if (!this.projects.delete(p)) return false;
    for (const [key, run] of this.runs) {
      if (run.p !== p) continue;
      rmSync(this.logFile(key), { force: true });
      this.tails.delete(key);
      this.runs.delete(key);
    }
    for (const [key, workflow] of this.workflows) {
      if (workflow.p !== p) continue;
      rmSync(join(this.documentFile(key, 'x'), '..'), { recursive: true, force: true });
      this.workflows.delete(key);
    }
    for (const [key, row] of this.daily) if (row.p === p) this.daily.delete(key);
    for (const [key, entry] of this.offers) if (entry.p === p) this.offers.delete(key);
    this.save();
    return true;
  }

  /**
   * Sets the baseline of a project, checked by `readBaseline()`, with who set it and when; without one it clears it.
   * It lives on the project record, so removing the project removes it. Earlier baselines are not kept.
   */
  setBaseline(p, baseline, user) {
    const project = this.projects.get(p);
    if (!project) return false;
    if (baseline) project.baseline = { ...baseline, by: user.name, at: this.now() };
    else delete project.baseline;
    this.save();
    return true;
  }

  /** Forgets a machine whose token was withdrawn. Its runs and documents stay. */
  forgetMachine(id) {
    this.machines.delete(id);
    this.accounts.delete(id);
    for (const [key, entry] of this.offers) if (entry.machine === id) this.offers.delete(key);
    this.save();
  }

  /** Which projects and whose machines a user may see, in the workspace `user.w` the user has open. */
  scope(user) {
    const everything = user.role === 'Admin' || user.projects === 'all';
    const project = p => {
      const item = this.projects.get(p);
      return Boolean(item) && item.w === user.w && (everything || (Array.isArray(user.projects) && user.projects.includes(p)) || item.members.includes(user.username));
    };
    const owners = new Set();
    for (const item of this.projects.values()) if (project(item.id)) for (const member of item.members) owners.add(member);
    // A member sees teammates' runs in shared projects, but only their own accounts and audit entries.
    const machineOf = owner => user.role === 'Member' ? owner === user.username : everything || owners.has(owner);
    return { project, owners, machineOf };
  }

  /** Everything the dashboard shows to one user. `directory` names the users and the machines that hold a token. */
  state(user, directory) {
    const now = this.now(), scope = this.scope(user);
    const machines = new Map(directory.machines.map(machine => [machine.id, machine]));
    const names = new Map(directory.users.map(item => [item.username, item.name]));
    const label = id => machines.get(id)?.label ?? 'Máy đã thu hồi';
    const seen = id => this.machines.get(id)?.last ?? 0;
    const firstDay = dayOf(now - limits.served.days * dayMs);
    const projects = [...this.projects.values()].filter(project => scope.project(project.id));
    const lastOf = owner => Math.max(0, ...directory.machines.filter(machine => machine.owner === owner).map(machine => seen(machine.id)));
    const details = user.role !== 'Viewer';
    // The storage figures are those of the workspace the user has open.
    const here = p => this.projects.get(p)?.w === user.w, count = list => { let total = 0; for (const item of list) if (here(item.p)) total++; return total; };
    let documents = 0, documentBytes = 0, logs = 0, logLines = 0;
    for (const workflow of this.workflows.values()) if (here(workflow.p)) for (const doc of workflow.docs) { documents++; documentBytes += doc.size; }
    for (const run of this.runs.values()) if (here(run.p) && run.log?.seq) { logs++; logLines += Math.min(run.log.seq, limits.logFile); }
    return {
      now, today: dayOf(now),
      me: { username: user.username, name: user.name, role: user.role, details },
      projects: projects.map(({ id, name }) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name)),
      members: [...scope.owners].map(owner => ({
        id: owner, name: names.get(owner) ?? owner, projects: projects.filter(project => project.members.includes(owner)).map(project => project.id), last: lastOf(owner)
      })).sort((a, b) => a.name.localeCompare(b.name)),
      runs: [...this.runs.values()].filter(run => scope.project(run.p)).sort((a, b) => b.time - a.time).slice(0, limits.served.runs)
        .map(({ groups, acct, counted, machine, src, gone, seen: _seen, log, live, ...run }) => {
          const key = `${run.p}/${run.m}/${run.id}`, working = run.state === 'working' && live && details;
          return {
            ...run, key, machine: label(machine), stale: run.status === 'active' && now - (src ? run.updated : seen(machine)) > staleMs, lines: details ? log?.seq ?? 0 : 0,
            // Which account a step ran on is shown to those who may see that person's accounts.
            steps: scope.machineOf(run.m) ? run.steps : run.steps.map(({ account, ...step }) => step),
            // The wall shows the end of a working step's log; the whole log is asked for by itself.
            live: working ? { ...live, tail: this.logLines(key).slice(-limits.logTail) } : undefined
          };
        }),
      workflows: [...this.workflows.values()].filter(workflow => scope.project(workflow.p)).sort((a, b) => b.updated - a.updated)
        .map(({ machine, src, seen: _seen, docs, ...workflow }) => ({ ...workflow, key: `${workflow.p}/${workflow.m}/${workflow.id}`, docs: docs.map(({ name, size, time }) => ({ name, size, time })) })),
      accounts: [...this.accounts].filter(([, value]) => value.w === user.w && scope.machineOf(value.m)).flatMap(([id, value]) => value.list.map(account => ({ ...account, m: value.m, machine: label(id), at: value.at }))),
      audit: this.audit.filter(entry => entry.w === user.w && scope.machineOf(entry.m)).slice(-limits.served.audit).reverse().map(({ machine, ...entry }) => ({ ...entry, machine: label(machine) })),
      daily: [...this.daily.values()].filter(row => row.day >= firstDay && scope.project(row.p)).map(({ groups, acct, ...row }) => ({
        ...row, g: [...groups].map(([key, total]) => [...key.split('\n'), Number(total.cost.toFixed(4)), Math.round(total.tokens), total.steps]),
        // What each AI account was used for that day: account, cost, tokens, steps.
        a: scope.machineOf(row.m) ? [...acct].filter(([, total]) => total.cost || total.tokens || total.steps)
          .map(([account, total]) => [account, Number(total.cost.toFixed(4)), Math.round(total.tokens), total.steps]) : []
      })),
      machines: directory.machines.filter(machine => scope.machineOf(machine.owner)).map(machine => ({
        label: machine.label, m: machine.owner, version: this.machines.get(machine.id)?.version, last: seen(machine.id), project: this.machines.get(machine.id)?.project
      })),
      ...this.approvals(user, scope, machines, label, now),
      storage: {
        runs: count(this.runs.values()), workflows: count(this.workflows.values()), documents, documentBytes, logs, logLines,
        audit: this.audit.filter(entry => entry.w === user.w).length, days: count(this.daily.values()),
        // The size of the whole store on disk is a figure of the server, for its owners.
        bytes: user.owner && existsSync(this.file) ? statSync(this.file).size : 0, keep: this.keep
      }
    };
  }

  /**
   * What `user` may say yes to now: the newest offers of machines of the workspace that sent in the last quarter of an
   * hour and still hold a token, of the kinds the person may press. And the record of decisions: an Admin and a Lead
   * see every one of the workspace with the address it came from, a Member those on their own machines, a Viewer none.
   */
  approvals(user, scope, machines, label, now) {
    this.expire(now);
    const lead = user.role === 'Admin' || user.role === 'Lead';
    const live = entry => entry.w === user.w && scope.project(entry.p) && machines.has(entry.machine) && now - this.offersSent(entry) <= staleMs;
    // A list of approve-all is about no one run, workflow or plan: its key is its own id, which no other offer's key is.
    const keyOf = (item, subject) => subject.kind === ALL_KIND ? subject.offer ?? subject.id : `${item.p}/${item.m}/${subject.run ?? subject.workflow ?? subject.plan}`;
    // A stage's draft is a document: it is read by itself from /api/offer, and here only its size is sent.
    const withoutDraft = offer => offer.shown?.stage
      ? { ...offer, shown: { ...offer.shown, stage: { name: offer.shown.stage.name, index: offer.shown.stage.index, size: offer.shown.stage.draft?.length ?? 0 } } } : offer;
    return {
      offers: user.role === 'Viewer' ? [] : [...this.offers.values()].filter(live).flatMap(entry => entry.list.filter(offer => mayDecideOffer(user, entry.m, offer))
        .map(offer => ({ ...withoutDraft(offer), key: keyOf(entry, offer), p: entry.p, m: entry.m, machine: label(entry.machine), at: entry.at }))),
      decisions: user.role === 'Viewer' ? [] : this.decisions.filter(decision => decision.w === user.w && scope.project(decision.p) && (lead || decision.m === user.username))
        .slice(-limits.served.decisions).reverse()
        .map(({ machine, src, from, w, seal, ...decision }) => ({ ...decision, key: keyOf(decision, decision), machine: label(machine), ...(lead ? { from } : {}) }))
    };
  }

  /** The text of one kept document, or undefined when the user may not read it. */
  document(user, key, name) {
    const workflow = this.workflows.get(key);
    if (!workflow || user.role === 'Viewer' || !this.scope(user).project(workflow.p) || !workflow.docs.some(doc => doc.name === name)) return undefined;
    const file = this.documentFile(key, name);
    return existsSync(file) ? readFileSync(file, 'utf8') : undefined;
  }

  /** The lines of a run's log after line `after`, or undefined when the user may not read it. */
  log(user, key, after = 0) {
    const run = this.runs.get(key);
    if (!run || user.role === 'Viewer' || !this.scope(user).project(run.p)) return undefined;
    const lines = this.logLines(key).filter(item => item.i > after).slice(-limits.logServed);
    return { lines, next: run.log?.seq ?? 0, working: run.state === 'working', live: run.live };
  }

  close() {
    this.flush();
  }
}

module.exports = { Store, PayloadError, readPayload, dayOf, limits, mayDecide, mayDecideOffer, offerKinds, refPattern, allLimits, isHex, staleMs, usernamePattern };
