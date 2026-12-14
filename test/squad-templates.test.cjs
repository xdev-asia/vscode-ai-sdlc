// D3 phase 1 of docs/specs/2026-12-13-squad-ai-efficiency-design.md: plan templates (save from a delivered run, inject into Lead's turn).
const assert = require('node:assert/strict');
const Module = require('node:module');
const { test } = require('node:test');
const { Accounts } = require('../dist/accounts.js');
const { SquadChat } = require('../dist/squad-chat.js');
const { SquadStore } = require('../dist/squad.js');
const { SquadTemplates, templateFromRun, scoreTemplates, keepPlanned } = require('../dist/squad-templates.js');

const roleNames = ['Lead', 'Implement', 'Review', 'Tests'];
const id = index => `0000000${index}-0000-0000-0000-000000000000`;
const storageKey = 'squadTemplates.v1';

function memento(initial = {}) {
  const values = new Map(Object.entries(initial));
  return { values, get: key => values.get(key), update: async (key, value) => values.set(key, value) };
}

function report(output, extra = {}) {
  return JSON.stringify({ type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.1, num_turns: 2, structured_output: output, ...extra });
}
const answer = (reply, tasks = []) => report({ reply, tasks });
const worker = () => report({ status: 'done', summary: 'Done', files_changed: ['src/a.ts'], tests: '12 passed', memory: [] }, { session_id: 'impl-1' });

/** A delivered run: done, one tree merged, checks passed. `extra` replaces fields. */
function delivered(extra = {}) {
  return {
    id: 'run-1', request: 'Add a tax rounding rule to the billing code', prompt: 'Add a tax rounding rule', time: 1_000, status: 'done', costUsd: 0.5, sessions: [],
    steps: [
      { role: 'Implement', brief: 'Round the tax in src/billing/tax.ts', profile: 'Implement account', kind: 'claude', accountId: 'a', status: 'done', model: 'sonnet', effort: 'medium', ended: 10, tests: '12 passed', repo: 'api' },
      { role: 'Implement', brief: 'Rename the helper as asked', profile: 'Implement account', kind: 'claude', accountId: 'a', status: 'done', feedback: true, ended: 15, tests: '12 passed' },
      { role: 'Tests', brief: 'Add tests for the rounding', profile: 'Tests account', kind: 'claude', accountId: 't', status: 'done', effort: 'low', ended: 20, tests: '14 passed', repo: 'api' }
    ],
    trees: [{ repo: '/repo', path: '/repo/.wt/run-1', branch: 'xdev/squad/run-1', base: 'base0', target: '.', commit: 'c0ffee', merged: 100 }],
    verify: { started: 50, time: 60, checks: [{ repo: '.', command: 'npm test', ok: true, code: 0, ms: 5, output: '' }] },
    ...extra
  };
}

const draft = (name, extra = {}) => ({
  name, when: `Changes about ${name}`, request: 'A request', tasks: [{ role: 'Implement', brief: `Do ${name}` }], source: { run: 'run-1', time: 1_000 }, ...extra
});

async function setup(respond, options = {}, initial = {}) {
  const storage = memento(initial);
  const secrets = new Map();
  const accounts = new Accounts({ get: async key => secrets.get(key), store: async (key, value) => secrets.set(key, value) });
  const squad = new SquadStore(storage);
  const profiles = roleNames.map((role, index) => ({ provider: 'claude', name: `${role} account`, configDir: `/profiles/claude/${id(index)}` }));
  for (const [index, role] of roleNames.entries()) await squad.save(role, { account: `claude:${id(index)}`, brief: '', status: 'Ready', blocker: '' });
  const runs = [];
  const worktrees = {
    async create(folder, runId) { return { repo: folder, path: `${folder}/.wt/${runId.slice(0, 8)}`, branch: `xdev/squad/${runId.slice(0, 8)}`, base: 'base0' }; },
    async commit() { return { commit: 'c0ffee', stat: ' a.ts | 2 +-', files: 1 }; },
    async remove() {},
    async changedFiles() { return ['src/a.ts']; },
    async changes() { return []; },
    async discard() {}
  };
  const host = {
    profiles: async () => profiles, executable: async () => '/bin/claude', folder: () => '/repo',
    settings: () => ({ budgetUsd: 1, allowedCommands: ['npm test'], timeoutMs: 60_000 }),
    run: async request => { runs.push(request); return respond(request, runs); },
    worktrees, options: () => options
  };
  const chat = new SquadChat(storage, accounts, squad, () => {}, host);
  return { chat, runs, storage, accounts, profiles };
}

const ask = async (chat, text) => (await chat.send(text)).finished;
const lead = request => request.mode === 'plan';
const billing = () => draft('Billing rounding', {
  when: 'A change to the tax rounding or the billing totals in the api',
  tasks: [{ role: 'Implement', brief: 'Round the tax in src/billing/tax.ts' }, { role: 'Tests', brief: 'Add tests for the rounding' }]
});
const sentence = /A template is a plan that worked before; adapt it to this request/;

test('check 1: templateFromRun of a delivered run gives the tasks that are not feedback, with their briefs, models and efforts', () => {
  const made = templateFromRun(delivered(), { name: 'Tax rounding', when: 'A change to the tax rounding in billing' });
  assert.deepEqual(made.tasks, [
    { role: 'Implement', brief: 'Round the tax in src/billing/tax.ts', model: 'sonnet', effort: 'medium' },
    { role: 'Tests', brief: 'Add tests for the rounding', effort: 'low' }
  ]);
  assert.equal(made.name, 'Tax rounding');
  assert.equal(made.request, 'Add a tax rounding rule to the billing code');
  assert.equal(made.source.run, 'run-1');
  // A pushed tree is delivered as well as a merged one.
  const pushed = delivered({ trees: [{ repo: '/repo', path: '/p', branch: 'b', base: 'x', target: '.', commit: 'c', pushed: { remote: 'origin', time: 5 } }] });
  assert.equal(templateFromRun(pushed, { name: 'Pushed', when: 'x' }).tasks.length, 2);
});

test('check 2: a run that is not delivered, not checked, or has only a resolves step is refused with a reason', () => {
  const make = run => () => templateFromRun(run, { name: 'N', when: 'w' });
  assert.throws(make(delivered({ status: 'active' })), /not finished/);
  assert.throws(make(delivered({ trees: [{ repo: '/repo', path: '/p', branch: 'b', base: 'x', target: '.', commit: 'c' }] })), /merged or pushed/);
  assert.throws(make(delivered({ trees: undefined })), /merged or pushed/);
  assert.throws(make(delivered({ trees: [
    { repo: '/a', path: '/a/w', branch: 'b', base: 'x', target: 'a', commit: 'c', merged: 1 }, { repo: '/b', path: '/b/w', branch: 'b', base: 'x', target: 'b', commit: 'c' }
  ] })), /merged or pushed/, 'every tree must be delivered');
  assert.throws(make(delivered({ verify: undefined })), /checks/);
  assert.throws(make(delivered({ verify: { started: 50, time: 60, checks: [{ repo: '.', command: 'npm test', ok: false, code: 1, ms: 5, output: '' }] } })), /checks/);
  assert.throws(make(delivered({ steps: [
    { role: 'Implement', brief: 'Merge the other run', profile: 'p', kind: 'claude', accountId: 'a', status: 'done', resolves: 'other', ended: 10 },
    { role: 'Implement', brief: 'Rename', profile: 'p', kind: 'claude', accountId: 'a', status: 'done', feedback: true, ended: 11 }
  ] })), /no task of its own/);
  assert.throws(() => templateFromRun(delivered(), { name: '', when: 'w' }), /name/);
  assert.throws(() => templateFromRun(delivered(), { name: 'N', when: 'x'.repeat(301) }), /300/);
});

test('check 3: the store keeps at most 50, refuses a long brief and a ninth task, and an existing name replaces its template', async () => {
  const storage = memento();
  const store = new SquadTemplates(storage);
  const task = { role: 'Implement', brief: 'x' };
  await assert.rejects(store.save(draft('Long', { tasks: [{ role: 'Implement', brief: 'x'.repeat(4_001) }] })), /4,000/);
  await store.save(draft('Long', { tasks: [{ role: 'Implement', brief: 'x'.repeat(4_000) }] }));
  await assert.rejects(store.save(draft('Nine', { tasks: Array.from({ length: 9 }, () => task) })), /eight/);
  await assert.rejects(store.save(draft('None', { tasks: [] })), /task/);
  await assert.rejects(store.save(draft('Role', { tasks: [{ role: 'Lead', brief: 'x' }] })), /role/);
  await store.save(draft('Eight', { tasks: Array.from({ length: 8 }, () => task) }));
  for (let index = 0; index < 48; index++) await store.save(draft(`Template ${index}`));
  assert.equal(store.read().length, 50);
  await assert.rejects(store.save(draft('One too many')), /50/);

  // The same name, in any case, replaces: the id and the stats stay, the version goes up.
  const [first] = store.read().filter(item => item.name === 'Template 0');
  await store.use(first.id);
  const replaced = await store.save(draft('template 0', { when: 'A different kind of request' }));
  assert.equal(store.read().length, 50);
  assert.equal(replaced.id, first.id);
  assert.equal(replaced.version, first.version + 1);
  assert.equal(replaced.stats.uses, 1);
  assert.equal(replaced.when, 'A different kind of request');
  assert.equal(storage.values.get(storageKey).length, 50);

  await store.remove(first.id);
  assert.equal(store.read().length, 49);
  await store.save(draft('One more'));
  assert.equal(store.read().length, 50);
});

test('check 4: scoreTemplates picks the template whose words the request shares; none below the threshold; ties go to delivered, then updated', () => {
  const make = (name, when, extra = {}) => ({
    id: name, name, when, request: 'r', tasks: [{ role: 'Implement', brief: 'Work' }], stats: { uses: 0, delivered: 0 }, source: { run: 'r', time: 1 }, updated: 1, version: 1, ...extra
  });
  const tax = make('Tax', 'Change the tax rounding or the billing totals');
  const login = make('Login', 'Add a login screen to the web application');
  const picked = scoreTemplates([login, tax], 'Fix the tax rounding of the billing totals');
  assert.deepEqual(picked.map(item => item.template.id), ['Tax']);
  assert.ok(picked[0].score >= 4);
  assert.deepEqual(scoreTemplates([login, tax], 'Write a poem about the sea'), []);
  assert.deepEqual(scoreTemplates([login, tax], 'Fix the rounding'), [], 'one shared word is below the threshold');
  assert.deepEqual(scoreTemplates([], 'Fix the tax rounding of the billing totals'), []);
  // The words of the tasks count too.
  const tasked = make('Tasked', 'Something else', { tasks: [{ role: 'Implement', brief: 'Update the pricing calculator module' }] });
  assert.equal(scoreTemplates([tasked], 'Change the pricing calculator')[0].template.id, 'Tasked');

  const a = make('A', 'Change the tax rounding of billing', { stats: { uses: 5, delivered: 1 }, updated: 9 });
  const b = make('B', 'Change the tax rounding of billing', { stats: { uses: 1, delivered: 3 }, updated: 1 });
  const c = make('C', 'Change the tax rounding of billing', { stats: { uses: 0, delivered: 3 }, updated: 7 });
  assert.deepEqual(scoreTemplates([a, b, c], 'Fix the tax rounding of billing').map(item => item.template.id), ['C', 'B', 'A']);
});

test('check 5: with templates "suggest" Lead gets the best template in its input and the sentence in its system text; with off, neither', async () => {
  const big = draft('Billing rounding', {
    when: 'A change to the tax rounding or the billing totals in the api',
    tasks: ['Implement', 'Review', 'Tests'].map(role => ({ role, brief: `Round the tax in the billing code. ${'detail '.repeat(560)}` }))
  });
  const request = 'Fix the tax rounding of the billing totals';
  for (const options of [{}, { templates: 'off' }]) {
    const { chat, runs } = await setup(() => answer('ok'), options);
    await chat.templates.save(billing());
    await ask(chat, request);
    assert.equal(JSON.parse(runs[0].prompt).template, undefined);
    assert.doesNotMatch(runs[0].system, sentence);
  }

  const { chat, runs } = await setup(() => answer('ok'), { templates: 'suggest' });
  await chat.templates.save(big);
  await chat.templates.save(draft('Login screen', { when: 'Add a login screen to the web application' }));
  await ask(chat, request);
  const input = JSON.parse(runs[0].prompt);
  assert.deepEqual(Object.keys(input.template).sort(), ['name', 'tasks', 'when']);
  assert.equal(input.template.name, 'Billing rounding');
  assert.equal(input.template.tasks[0].role, 'Implement');
  assert.ok(JSON.stringify(input.template).length <= 3_000, `${JSON.stringify(input.template).length} characters`);
  assert.match(runs[0].system, sentence);
  assert.match(runs[0].system, /name it in the reply/);

  // No template fits this request: nothing is injected and the system text is as before.
  await ask(chat, 'Write a poem about the sea');
  assert.equal(JSON.parse(runs[1].prompt).template, undefined);
  assert.doesNotMatch(runs[1].system, sentence);
});

test('check 5: a template goes to a resumed Lead turn too, for the request of that turn', async () => {
  let session = 0;
  const { chat, runs } = await setup(request => report({ reply: 'ok', tasks: [] }, { session_id: request.resume ?? `lead-${++session}` }), { templates: 'suggest', leadSessionTurns: 3 });
  await chat.templates.save(billing());
  await ask(chat, 'Write a poem about the sea');
  await ask(chat, 'Fix the tax rounding of the billing totals');
  assert.equal(runs[1].resume, 'lead-1');
  assert.equal(JSON.parse(runs[0].prompt).template, undefined);
  assert.equal(JSON.parse(runs[1].prompt).template.name, 'Billing rounding');
});

test('check 6: a plan made after a template turn carries template: id, and uses goes up once per approval, not per turn', async () => {
  const tasks = [{ role: 'Implement', brief: 'Round the tax' }];
  let planned = true;
  const { chat } = await setup(request => lead(request) ? answer('Plan', planned ? tasks : []) : worker(), { templates: 'suggest' });
  const saved = await chat.templates.save(billing());
  const request = 'Fix the tax rounding of the billing totals';
  const uses = () => chat.templates.read()[0].stats.uses;

  // A turn that gives no plan records nothing.
  planned = false;
  await ask(chat, request);
  assert.equal(chat.snapshot().plan, undefined);
  planned = true;
  // A plan that is discarded is not a use.
  await ask(chat, request);
  assert.equal(chat.read().plan.template, saved.id);
  assert.equal(chat.pendingPlan().template, saved.id);
  await chat.discard(chat.read().plan.id);
  assert.equal(uses(), 0);
  // A plan from a request that matches no template has none.
  await ask(chat, 'Write a poem about the sea');
  assert.equal(chat.read().plan.template, undefined);
  await chat.discard(chat.read().plan.id);

  await ask(chat, request);
  await (await chat.approve(chat.read().plan.id)).finished;
  assert.equal(uses(), 1);
  assert.equal(chat.read().runs[0].template, saved.id);
  assert.ok(chat.templates.read()[0].stats.lastUsed > 0);
  await ask(chat, request);
  assert.equal(uses(), 1, 'a new turn is not a use until its plan is approved');
});

test('check 6: a plan from an MCP lead records the template it names, and one that is not known is refused', async () => {
  const { chat } = await setup(() => worker(), {});
  const saved = await chat.templates.save(billing());
  const submit = extra => chat.submitPlan({ request: 'Fix the tax rounding', summary: 'One step', tasks: [{ role: 'Implement', brief: 'Round it' }], ...extra });
  await assert.rejects(submit({ template: 'nope' }), /template/);
  await submit({ template: saved.id });
  assert.equal(chat.read().plan.template, saved.id);
  await chat.discard(chat.read().plan.id);
  await submit({});
  assert.equal(chat.read().plan.template, undefined);
});

test('delivered: a merged run that came from a template counts once for it, with its cost', async () => {
  const { chat, storage } = await setup(() => worker(), {});
  const saved = await chat.templates.save(billing());
  const run = delivered({ template: saved.id, trees: [{ repo: '/repo', path: '/repo/.wt/run-1', branch: 'xdev/squad/run-1', base: 'base0', target: '.', commit: 'c0ffee' }] });
  await storage.update('squadChat.v1', { entries: [], runs: [run] });
  await chat.recordMerge('run-1', '.', 'main');
  assert.equal(chat.templates.read()[0].stats.delivered, 1);
  assert.equal(chat.templates.read()[0].stats.medianCostUsd, 0.5);
  await chat.recordPush('run-1', '.', { remote: 'origin', target: 'main', mergeRequest: false });
  assert.equal(chat.templates.read()[0].stats.delivered, 1, 'a push after the merge is the same delivery');
});

test('(d): the brief a step had when planned is kept when its brief is edited at start, and a template takes it', async () => {
  const { chat } = await setup(request => lead(request) ? answer('Plan', [{ role: 'Implement', brief: 'Original brief' }, { role: 'Review', brief: 'Review it' }]) : worker(), {});
  await ask(chat, 'Change it');
  await (await chat.approve(chat.read().plan.id)).finished;
  const runId = chat.read().runs[0].id;
  await (await chat.runStep(runId, 'Edited brief')).finished;
  const [implement, review] = chat.run(runId).steps;
  assert.equal(implement.brief, 'Edited brief');
  assert.equal(implement.plannedBrief, 'Original brief');
  assert.equal(review.plannedBrief, undefined, 'a step not edited keeps no copy');
  // The step that ran with its own brief keeps none either.
  await (await chat.runStep(runId)).finished;
  assert.equal(chat.run(runId).steps[1].plannedBrief, undefined);
  assert.equal(keepPlanned({ brief: 'Second', plannedBrief: 'First' }, 'Third').plannedBrief, 'First', 'the first brief stays, whatever the later edits');

  const made = templateFromRun(delivered({ steps: [{ ...delivered().steps[0], brief: 'Edited brief', plannedBrief: 'Original brief' }] }), { name: 'N', when: 'w' });
  assert.equal(made.tasks[0].brief, 'Original brief');
});

test('check 8: a state from before templates loads, and a damaged template list is read as far as it is sound', async () => {
  const old = { entries: [{ author: 'You', text: 'Hi' }], plan: { id: 'p1', prompt: 'Do', jobs: [{ role: 'Implement', brief: 'Do it', profile: 'p', kind: 'claude', accountId: 'a' }] }, runs: [delivered()] };
  const { chat, runs } = await setup(() => answer('ok'), { templates: 'suggest' }, { 'squadChat.v1': old });
  assert.equal(chat.snapshot().runs[0].id, 'run-1');
  assert.equal(chat.snapshot().plan.id, 'p1');
  assert.equal(chat.pendingPlan().template, undefined);
  assert.deepEqual(chat.templates.read(), []);
  await chat.discard('p1');
  await ask(chat, 'Fix the tax rounding of the billing totals');
  assert.equal(JSON.parse(runs[0].prompt).template, undefined);

  for (const bad of ['text', { a: 1 }, [null, 5, { id: 'x' }]]) assert.deepEqual(new SquadTemplates(memento({ [storageKey]: bad })).read(), []);
  const sound = { ...billing(), id: 't1', stats: { uses: 0, delivered: 0 }, updated: 1, version: 1 };
  const mixed = new SquadTemplates(memento({ [storageKey]: [null, sound, { id: 'bad', name: 'x' }] }));
  assert.deepEqual(mixed.read().map(item => item.id), ['t1']);
});

// The MCP tools.
function loadTools(t) {
  const original = Module._load;
  t.mock.method(Module, '_load', function (name, ...args) {
    return name === 'vscode' ? { window: { showWarningMessage: async () => undefined } } : original.call(this, name, ...args);
  });
  return require('../dist/mcp.js').xdevMcpTools;
}
const caller = tools => async (name, args = {}) => {
  const tool = tools.find(candidate => candidate.name === `xdev_${name}`);
  assert.ok(tool, `xdev_${name} is not offered`);
  return JSON.parse(JSON.stringify(await tool.run(args, new AbortController().signal)));
};

test('check 7: xdev_squad_template_save asks first and refuses an undelivered run; xdev_squad_templates returns no brief over the limit', { timeout: 20_000 }, async t => {
  const xdevMcpTools = loadTools(t);
  const long = 'x'.repeat(5_000);
  const stored = { ...billing(), id: 'old', stats: { uses: 2, delivered: 1 }, updated: 1, version: 1, tasks: [{ role: 'Implement', brief: long }] };
  const { chat, accounts, profiles, storage } = await setup(() => worker(), {}, {
    'squadChat.v1': { entries: [], runs: [delivered(), delivered({ id: 'run-2', status: 'active' })] }, [storageKey]: [stored]
  });
  let yes = false;
  const dialogs = [];
  const host = { level: () => 'read', squadLevel: () => 'run', confirm: async (title, _detail, label) => { dialogs.push({ title, label }); return yes; } };
  const call = caller(xdevMcpTools(chat, accounts, { list: async () => profiles }, host));

  await assert.rejects(call('squad_template_save', { runId: 'run-2', name: 'Not done', when: 'w' }), /not finished/);
  assert.equal(dialogs.length, 0, 'an undelivered run is refused before anything is asked');
  await assert.rejects(call('squad_template_save', { runId: 'missing', name: 'N', when: 'w' }), /run/);

  assert.equal((await call('squad_template_save', { runId: 'run-1', name: 'Tax rounding', when: 'A change to the tax rounding' })).done, false);
  assert.equal(dialogs.length, 1);
  assert.equal(chat.templates.read().length, 1, 'declined: nothing saved');
  yes = true;
  const saved = await call('squad_template_save', { runId: 'run-1', name: 'Tax rounding', when: 'A change to the tax rounding' });
  assert.equal(saved.done, true);
  assert.equal(dialogs.length, 2);
  assert.equal(chat.templates.read().length, 2);
  assert.equal(chat.templates.read().find(item => item.name === 'Tax rounding').source.run, 'run-1');

  const listed = await call('squad_templates');
  assert.deepEqual(listed.templates.map(item => item.name).sort(), ['Billing rounding', 'Tax rounding']);
  assert.ok(listed.templates.every(item => item.id && item.when && item.stats && item.tasks === undefined), 'a list carries no briefs');
  const one = await call('squad_templates', { id: 'old' });
  assert.ok(one.template.tasks[0].brief.length <= 4_000);
  assert.equal(one.template.stats.uses, 2);
  await assert.rejects(call('squad_templates', { id: 'nope' }), /Unknown template/);
  assert.equal(storage.values.get(storageKey).length, 2);

  yes = false;
  assert.equal((await call('squad_template_remove', { id: 'old' })).done, false);
  assert.equal(chat.templates.read().length, 2);
  yes = true;
  assert.equal((await call('squad_template_remove', { id: 'old' })).done, true);
  assert.equal(chat.templates.read().length, 1);
});

test('review: two merges or pushes of one run with two repositories count delivered once', async () => {
  const { chat, storage } = await setup(() => worker(), {});
  const saved = await chat.templates.save(billing());
  const tree = target => ({ repo: `/${target}`, path: `/${target}/.wt/run-1`, branch: 'xdev/squad/run-1', base: 'base0', target, commit: 'c0ffee' });
  const run = delivered({
    template: saved.id, trees: [tree('a'), tree('b')],
    verify: { started: 50, time: 60, checks: ['a', 'b'].map(repo => ({ repo, command: 'npm test', ok: true, code: 0, ms: 5, output: '' })) }
  });
  await storage.update('squadChat.v1', { entries: [], runs: [run] });
  await chat.recordMerge('run-1', 'a', 'main');
  assert.equal(chat.templates.read()[0].stats.delivered, 0, 'one repository of two is not delivered');
  await Promise.all([chat.recordMerge('run-1', 'b', 'main'), chat.recordPush('run-1', 'b', { remote: 'origin', target: 'main', mergeRequest: false })]);
  assert.equal(chat.templates.read()[0].stats.delivered, 1);
  assert.equal(chat.run('run-1').templateCounted, true);
});

test('review: a skipped step is left out of a template', () => {
  const steps = [...delivered().steps, { role: 'Review', brief: 'Look at it', profile: 'p', kind: 'claude', accountId: 'r', status: 'skipped' }];
  assert.deepEqual(templateFromRun(delivered({ steps }), { name: 'N', when: 'w' }).tasks.map(task => task.role), ['Implement', 'Tests']);
});

test('review: replacing a template by name keeps its stats and adds the new run cost to the median', async () => {
  const store = new SquadTemplates(memento());
  const first = await store.save({ ...draft('Same'), costUsd: 1 });
  await store.use(first.id);
  await store.delivered(first.id, 2);
  const replaced = await store.save({ ...draft('same'), costUsd: 6 });
  assert.equal(replaced.stats.uses, 1);
  assert.equal(replaced.stats.delivered, 1);
  assert.equal(replaced.stats.medianCostUsd, 2, 'median of 1, 2 and 6');
  assert.equal(replaced.version, 2);
});

test('review: with templates off the Lead input is the one built with no template stored', async () => {
  const request = 'Fix the tax rounding of the billing totals';
  const bare = await setup(() => answer('ok'), { templates: 'off' });
  await ask(bare.chat, request);
  const stored = await setup(() => answer('ok'), { templates: 'off' });
  await stored.chat.templates.save(billing());
  await ask(stored.chat, request);
  assert.equal(stored.runs[0].prompt, bare.runs[0].prompt);
  assert.equal(stored.runs[0].system, bare.runs[0].system);
});

test('review: a parallel plan of two runs counts one use', async () => {
  const tasks = [{ role: 'Implement', brief: 'Round the tax' }, { role: 'Tests', brief: 'Test the rounding' }];
  const { chat } = await setup(request => lead(request) ? report({ reply: 'Plan', tasks, parallel: true }) : worker(), { templates: 'suggest' });
  const saved = await chat.templates.save(billing());
  await ask(chat, 'Fix the tax rounding of the billing totals');
  assert.equal(chat.read().plan.parallel, true);
  await (await chat.approve(chat.read().plan.id)).finished;
  assert.equal(chat.read().runs.length, 2);
  assert.deepEqual(chat.read().runs.map(run => run.template), [saved.id, saved.id]);
  assert.equal(chat.templates.read()[0].stats.uses, 1);
});

test('review: a step edited at start in a terminal keeps the planned brief', async () => {
  const { chat } = await setup(request => lead(request) ? answer('Plan', [{ role: 'Implement', brief: 'Original brief' }]) : worker(), {});
  await ask(chat, 'Change it');
  await (await chat.approve(chat.read().plan.id)).finished;
  const runId = chat.read().runs[0].id;
  await chat.startTerminalStep(runId, 'Edited in terminal');
  const step = chat.run(runId).steps[0];
  assert.equal(step.brief, 'Edited in terminal');
  assert.equal(step.plannedBrief, 'Original brief');
});
