// Auto approve: what an independent review of it found. Each test is a way that work went on, or was recorded, without the person it needs.
const assert = require('node:assert/strict');
const Module = require('node:module');
const { setTimeout: sleep } = require('node:timers/promises');
const { test } = require('node:test');
const { blocked, documentOf, open, parallel, report, tools } = require('./auto-flow.cjs');

const limit = { timeout: 30_000 };
const paused = api => api.texts().filter(text => /^Auto approve paused/.test(text));
const one = [{ role: 'Implement', brief: 'REQ-1: all of it' }];
const changes = report({ verdict: 'changes', reason: 'The tests test nothing.' });
const steps = api => api.chat.snapshot().runs.map(run => run.steps.map(step => step.status).join());
/** The person approves Requirements and Design with the switch off. */
const toPlan = async (options = {}) => {
  const api = await open({ settings: {}, ...options });
  await api.chat.approveStage(api.workflow().id, 0, 'REQ-1: GET /health');
  await api.chat.approveStage(api.workflow().id, 1, 'One file');
  return api;
};

test('a review of the last step that is no pass stops the work before Verify, which the person can start', limit, async () => {
  let reviews = 0;
  const cases = {
    'two steps, the last review asks for changes': [{ answer: request => request.mode === 'gate' && ++reviews === 2 ? changes : undefined }, /asks for changes/],
    'one task, its review asks for changes': [{ tasks: one, answer: request => request.mode === 'gate' ? changes : undefined }, /asks for changes/],
    'three tasks side by side': [{ ...parallel(3), answer: request => request.mode === 'gate' ? changes : undefined }, /asks for changes/],
    'the review fails': [{ tasks: one, answer: request => { if (request.mode === 'gate') throw new Error('usage limit'); } }, /asks for changes|review failed/],
    'one account, so no review': [{ tasks: one, oneAccount: true }, /has not been reviewed/]
  };
  for (const [name, [options, why]] of Object.entries(cases)) {
    const api = await open(options);
    await api.draft();
    assert.ok(['Build', 'Verify'].includes(api.stage()), `${name}: ${api.stage()}`);
    assert.deepEqual(api.checks, [], name);
    assert.equal(paused(api).length, 1, `${name}: ${api.texts().join('\n')}`);
    assert.match(paused(api)[0], why, name);
    if (api.stage() !== 'Verify') continue;
    // The person read it and starts the checks: that is their yes.
    await api.draft();
    assert.equal(api.stage(), 'Release', name);
  }
});

test('a client does not get Verify approved after a review that asks for changes: the person is asked', limit, async () => {
  const api = await open({ tasks: one, answer: request => request.mode === 'gate' ? changes : undefined }), { call, asked } = tools(api), { id } = api.workflow();
  await call('workflow_submit_draft', { workflowId: id, step: 0, draft: 'REQ-1: health' });
  await call('workflow_submit_draft', { workflowId: id, step: 1, draft: 'One file' });
  await call('workflow_advance', { workflowId: id, step: 2 });
  await call('workflow_advance', { workflowId: id, step: 4 });
  assert.equal(api.stage(), 'Verify');
  assert.equal((await call('workflow_request_approval', { workflowId: id, step: 4 })).approved, false);
  assert.equal(asked.length, 1);
});

test('Stop while a run is committed ends the work, whoever started it', limit, async () => {
  for (const by of ['the Plan stage', 'a step', 'skipping the last step']) {
    const api = await toPlan(), { chat, settings, draft, workflow, stage, checks } = api, { commit } = chat.host.worktrees;
    let pressed = 0;
    chat.host.worktrees.commit = async (...args) => { pressed++; chat.cancel(); await sleep(20); return commit(...args); };
    settings.autoApprove = by === 'the Plan stage';
    await draft();
    if (by !== 'the Plan stage') {
      settings.autoApprove = true;
      await (await chat.approve(chat.snapshot().plan.id, undefined, 'human')).finished;
      const { id } = chat.snapshot().runs[0];
      await (await chat.runStep(id)).finished;
      if (by === 'a step') await (await chat.runStep(id)).finished;
      else await chat.skipStep(id);
      await api.quiet();
    }
    assert.equal(pressed, 1, by);
    assert.equal(stage(), 'Verify', by);
    assert.deepEqual(checks, [], by);
    assert.equal(workflow().draft, undefined, by);
  }
});

test('Stop while the next stage prepares starts no work of it', limit, async () => {
  for (const [after, mode] of [['Requirements', 'ask'], ['Design', 'plan']]) {
    let armed = false, pressed = 0;
    const api = await open({ host: { audit: (action, ok, details) => { armed ||= details.stage === after; } } });
    const { profiles } = api.chat.host;
    api.chat.host.profiles = async () => { const list = await profiles(); if (armed && !pressed) { pressed++; api.chat.cancel(); } return list; };
    const before = after === 'Requirements' ? 1 : 0;
    await api.draft();
    assert.equal(pressed, 1);
    assert.equal(api.requests.filter(request => request.mode === mode).length, before, after);
    assert.deepEqual(paused(api), [], 'the person pressed Stop and needs no reason');
  }
});

test('"Turn off" ends the approvals of a plan that a person or a teammate approved with the approver as it stood', limit, async () => {
  for (const [name, approver, origin, expected] of [
    ['the approver as it stood', undefined, undefined, 'done,pending'], ['a teammate', undefined, { from: 'vscode', by: 'team: Linh' }, 'done,pending'],
    ['a person who chose AI', 'ai', { from: 'vscode', chosen: true }, 'done,done']
  ]) {
    const api = await open({ settings: {}, answer: (request, { settings }) => { if (request.mode === 'work') settings.autoApprove = false; } }), { chat } = api;
    await (await chat.send('Two steps please')).finished;
    api.settings.autoApprove = true;
    await (await chat.approve(chat.snapshot().plan.id, undefined, approver ?? chat.snapshot().approver, undefined, origin)).finished;
    await (await chat.runStep(chat.snapshot().runs[0].id)).finished;
    await api.quiet();
    assert.deepEqual(steps(api), [expected], name);
  }
  // The approver a client names is its own choice; one it leaves out is the switch's.
  for (const [args, expected] of [[{}, 'done,pending'], [{ approver: 'ai' }, 'done,done']]) {
    const api = await open({ settings: {}, answer: (request, { settings }) => { if (request.mode === 'work') settings.autoApprove = false; } }), { chat } = api;
    await (await chat.send('Two steps please')).finished;
    api.settings.autoApprove = true;
    await tools(api).call('squad_approve_plan', { planId: chat.snapshot().plan.id, ...args });
    await (await chat.runStep(chat.snapshot().runs[0].id)).finished;
    await api.quiet();
    assert.deepEqual(steps(api), [expected], JSON.stringify(args));
  }
});

test('"Turn off" ends the approvals of a run that combines runs of the switch', limit, async () => {
  let combined = false;
  const api = await open({ ...parallel(2), answer: (request, { settings }) => { if (combined && request.mode === 'work') settings.autoApprove = false; } }), { chat } = api;
  chat.host.worktrees.mergeBranch = async () => ({ merged: true, conflicts: [] });
  await (await chat.send('two things')).finished;
  await api.quiet();
  await (await chat.combine(chat.snapshot().runs.map(run => run.id))).finished;
  combined = true;
  const run = () => chat.snapshot().runs.find(item => item.combined);
  await (await chat.runStep(run().id)).finished;
  await api.quiet();
  assert.deepEqual(run().steps.map(step => step.status), ['done', 'pending']);
});

test('a draft whose role said it is not done keeps its doubt: after a second try that fails or is stopped, and in a window that opens later', limit, async () => {
  for (const how of ['a failed second try', 'a stopped second try', 'another window']) {
    let tries = 0;
    const api = await open({ answer: (request, { chat }) => {
      if (tries++ === 0) return report({ ...documentOf('Requirements'), status: 'blocked', question: 'Which API?' });
      if (how === 'a stopped second try') chat.cancel();
      throw new Error('Usage limit reached');
    } });
    await api.draft({ client: true });
    if (how !== 'another window') await api.draft({ client: true });
    const { call, asked } = tools(api, how === 'another window' ? { chat: api.reopened() } : {});
    assert.equal((await call('workflow_request_approval', { workflowId: api.workflow().id, step: 0 })).approved, false, how);
    assert.equal(asked.length, 1, how);
    await assert.rejects(api.chat.approveStage(api.workflow().id, 0, api.workflow().draft, undefined, { auto: true }), /did not finish the Requirements draft/);
  }
  // A new draft that is whole has none.
  let first = true;
  const api = await open({ answer: request => { if (request.stage === 'Requirements' && first) { first = false; return report({ ...documentOf('Requirements'), status: 'blocked' }); } } });
  await api.draft({ client: true });
  await api.draft({ client: true });
  assert.equal(api.stage(), 'Design');
});

test('a client does not get Verify approved on checks from before a change of the run', limit, async () => {
  for (const ran of [false, true]) {
    const api = await toPlan(), { chat, settings, draft, workflow } = api;
    await draft();
    await (await chat.approve(chat.snapshot().plan.id, undefined, 'ai')).finished;
    const { id } = chat.snapshot().runs[0];
    await (await chat.runStep(id)).finished;
    await draft();
    assert.equal(workflow().checks.length, 1);
    await chat.requestChanges(id, 'Use port 8080 instead');
    if (ran) await (await chat.runStep(id)).finished;
    settings.autoApprove = true;
    const { call, asked } = tools(api);
    assert.equal((await call('workflow_request_approval', { workflowId: workflow().id, step: 4 })).approved, false, `the step ran: ${ran}`);
    assert.equal(asked.length, 1);
    await assert.rejects(chat.approveStage(workflow().id, 4, workflow().draft, undefined, { auto: true }), ran ? /before the last step/ : /still active/);
  }
});

test('Build that ends with work missing goes no further: not committed, finished early, or a repository with no check', limit, async () => {
  const commit = await open();
  commit.chat.host.worktrees.commit = async () => { throw new Error('pre-commit hook failed'); };
  await commit.draft();
  assert.equal(commit.stage(), 'Verify');
  assert.deepEqual(commit.checks, []);
  assert.match(paused(commit)[0], /is not committed/);

  const early = await open({ answer: request => request.mode === 'work' ? blocked : undefined });
  await early.draft();
  assert.equal(early.stage(), 'Build');
  await early.chat.finish(early.chat.snapshot().runs[0].id);
  await early.quiet();
  assert.equal(early.stage(), 'Verify');
  assert.deepEqual(early.checks, []);
  assert.match(paused(early).at(-1), /was finished before its steps were done/);

  const two = await open({
    tasks: [{ role: 'Implement', brief: 'REQ-1: a', repo: 'web' }, { role: 'Tests', brief: 'REQ-1: b', repo: 'api' }],
    host: { repositories: async () => ['web', 'api'], repositoryPath: name => `/repo/${name}`, verifyCommands: name => name === 'web' ? ['npm test'] : [] }
  });
  await two.draft();
  assert.equal(two.stage(), 'Verify', two.texts().join('\n'));
  assert.ok(two.workflow().draft);
  assert.match(paused(two)[0], /No verify command ran in api/);
});

test('a step that the person marks done in a terminal, or skips, is theirs: the work goes on after it', limit, async () => {
  for (const act of ['completeStep', 'skipStep']) {
    const api = await open({ tasks: one, answer: request => request.mode === 'work' ? blocked : undefined }), { chat } = api;
    await api.draft();
    const { id } = chat.snapshot().runs[0];
    if (act === 'completeStep') await chat.write(state => { state.runs[0].steps[0].status = 'terminal'; });
    await chat[act](id);
    await api.quiet();
    // A run in which nothing was done is not a Build to go on from.
    assert.equal(api.stage(), act === 'completeStep' ? 'Release' : 'Verify', act);
  }
});

test('a parallel plan starts no more tasks after one that is blocked, fails, or is sent back', limit, async () => {
  for (const [name, answer] of [
    ['blocked', (request, api) => request.mode === 'work' && api.requests.filter(item => item.mode === 'work').length === 1 ? blocked : undefined],
    ['failed', request => { if (request.mode === 'work') throw new Error('You have reached your usage limit'); }],
    ['sent back', request => request.mode === 'gate' ? changes : undefined]
  ]) {
    const api = await open({ ...parallel(6), answer });
    await api.draft();
    assert.equal(api.requests.filter(request => request.mode === 'work').length, 2, name);
    assert.equal(api.stage(), 'Build', name);
    assert.match(paused(api)[0], /4 more tasks have not started/, name);
  }
});

test('the switch turned off while a batch is carried out ends it; a step that the switch started is on record', limit, async () => {
  const batch = async change => {
    const api = await open({ settings: {} }), { chat, settings } = api;
    await (await chat.send('first')).finished;
    await (await chat.approve(chat.snapshot().plan.id, undefined, 'human')).finished;
    await (await chat.send('second')).finished;
    await chat.submitStageDraft(api.workflow().id, 0, 'REQ-1: health');
    settings.autoApprove = true;
    const { call, asked } = tools(api), list = await call('squad_pending_approvals'), { create } = chat.host.worktrees;
    assert.deepEqual([...list.kinds].sort(), ['plan', 'stage', 'step']);
    if (change) chat.host.worktrees.create = async (...args) => { settings.autoApprove = false; return create(...args); };
    const answer = await call('squad_approve_all', { snapshot: list.snapshot, refs: list.items.map(item => item.ref), count: list.count, kinds: list.kinds });
    await api.quiet();
    assert.deepEqual(asked, []);
    return { api, states: Object.fromEntries(answer.results.map(item => [item.kind, item.state])) };
  };
  const on = await batch(false);
  assert.deepEqual(on.states, { plan: 'done', stage: 'done', step: 'done' });
  assert.deepEqual(on.api.auto().map(entry => entry.kind).sort(), ['plan', 'stage', 'step']);
  assert.deepEqual(Object.keys(on.api.auto().find(entry => entry.kind === 'step')).sort(), ['kind', 'runId']);
  const off = await batch(true);
  assert.deepEqual(Object.values(off.states).sort(), ['done', 'notStarted', 'notStarted']);
});

test('after the window opens again a workflow that a client drives is still the client\'s', limit, async () => {
  let stuck = true;
  const api = await open({ answer: request => request.mode === 'work' && stuck ? blocked : undefined }), { call } = tools(api), { id } = api.workflow();
  await call('workflow_submit_draft', { workflowId: id, step: 0, draft: 'REQ-1: health' });
  await call('workflow_submit_draft', { workflowId: id, step: 1, draft: 'One file' });
  await call('workflow_advance', { workflowId: id, step: 2 });
  stuck = false;
  const chat = api.reopened();
  await (await chat.runStep(chat.snapshot().runs[0].id)).finished;
  await api.quiet(chat);
  assert.equal(chat.snapshot().workflow.approved.length, 4);
  assert.equal(chat.snapshot().workflow.draft, undefined);
  assert.deepEqual(api.checks, []);
  // The person takes over with the button.
  await (await chat.draftStage(id, 4)).finished;
  await api.quiet(chat);
  assert.equal(chat.snapshot().workflow.approved.length, 5);
  assert.ok(chat.snapshot().workflow.draft);
});

test('the evidence file names the setting that approved the plan', limit, async () => {
  for (const [settings, name] of [[{ autoApprove: true }, 'autoApprove'], [{ planApproval: 'auto', approver: 'ai' }, 'planApproval']]) {
    const api = await toPlan();
    Object.assign(api.settings, settings);
    await api.draft();
    const { notCovered } = JSON.parse(api.chat.evidenceFile().json);
    assert.ok(notCovered.gates.some(gate => gate.why.includes(`The plan was approved by the setting xdevAi.squad.${name}, not by a person.`)), JSON.stringify(notCovered.gates));
  }
});

test('with the switch off, a plan that starts by itself keeps the settings of the moment it was asked for', limit, async () => {
  const manual = await open({ settings: { planApproval: 'auto' }, answer: (request, { settings }) => { if (request.mode === 'plan') settings.planApproval = 'manual'; } });
  await (await manual.chat.send('do it')).finished;
  await manual.quiet();
  assert.equal(manual.chat.snapshot().runs.length, 1);
  const ai = await open({ settings: { planApproval: 'auto' }, answer: (request, { settings }) => { if (request.mode === 'plan') settings.approver = 'ai'; } });
  await (await ai.chat.send('do it')).finished;
  await ai.quiet();
  assert.equal(ai.chat.snapshot().runs[0].approver, 'human');
});

test('a Stop pressed while a request prepares keeps an automatic plan from starting, with the switch off too', limit, async () => {
  const api = await open({ settings: { planApproval: 'auto', approver: 'ai' } }), { profiles } = api.chat.host;
  let pressed = false;
  api.chat.host.profiles = async () => { if (!pressed) { pressed = true; api.chat.cancel(); } return profiles(); };
  await (await api.chat.send('do it')).finished;
  await api.quiet();
  assert.deepEqual([api.chat.snapshot().runs.length, Boolean(api.chat.snapshot().plan)], [0, true]);
});

test('the chat tools of VS Code: with the switch alone a plan runs without a question, all of it, and discarding one still asks', limit, async t => {
  const values = {}, registered = {}, load = Module._load;
  const vscode = {
    lm: { registerTool: (name, tool) => { registered[name] = tool; return { dispose() {} }; } }, window: {}, workspace: { getConfiguration: () => ({ get: key => values[key] }) },
    MarkdownString: class { appendText() { return this; } }, CancellationError: class extends Error {},
    LanguageModelToolResult: class { constructor(parts) { this.parts = parts; } }, LanguageModelTextPart: class { constructor(value) { this.value = value; } }
  };
  Module._load = function (id, ...rest) { return id === 'vscode' ? vscode : load.call(this, id, ...rest); };
  t.after(() => { Module._load = load; });
  const { registerSquadTools } = require('../dist/squad-tools.js');
  const api = await open({ settings: {}, ...parallel(5) });
  registerSquadTools({ subscriptions: [] }, api.chat);
  await (await api.chat.send('do it')).finished;
  const planId = api.chat.snapshot().plan.id;
  const asks = (action, name = 'xdev_squad_plan') => Boolean(registered[name].prepareInvocation({ input: { action, planId, message: 'hello' } }).confirmationMessages);
  assert.deepEqual([asks('run'), asks('discard')], [true, true]);
  values.autoApprove = api.settings.autoApprove = true;
  assert.deepEqual([asks('run'), asks('discard')], [false, true]);
  values.planApproval = 'auto';
  assert.equal(asks('discard'), false, 'as before the switch was made');
  delete values.planApproval;
  await registered.xdev_squad_plan.invoke({ input: { action: 'run', planId } }, { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) });
  await api.quiet();
  assert.deepEqual(steps(api), Array(5).fill('done'));
});

test('an API draft that only asks something waits for the person', limit, async t => {
  const { fetch } = globalThis;
  t.after(() => { globalThis.fetch = fetch; });
  const api = await open(), sent = [];
  const agentFor = api.chat.agentFor.bind(api.chat);
  api.chat.agentFor = (role, directory) => role === 'Lead' ? { kind: 'api', id: 'key', name: 'Key', revision: 1, account: { id: 'key', name: 'Key', provider: 'openai', baseUrl: 'https://api.example/v1', model: 'm', apiKey: 'k' } } : agentFor(role, directory);
  globalThis.fetch = async (url, init) => { sent.push(String(init.body)); return new Response(JSON.stringify({ choices: [{ message: { content: 'QUESTION: Which database?' } }] }), { headers: { 'Content-Type': 'application/json' } }); };
  await api.draft();
  assert.equal(api.stage(), 'Requirements');
  assert.match(sent[0], /QUESTION:/);
  assert.match(paused(api)[0], /asks: Which database\?/);
});
