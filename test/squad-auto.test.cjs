// Auto approve (docs/specs/2026-12-22-auto-approve-design.md): how the stages of a workflow go on without a person, and what stops them.
const assert = require('node:assert/strict');
const { tmpdir } = require('node:os');
const { setTimeout: sleep } = require('node:timers/promises');
const { test } = require('node:test');
const { Accounts } = require('../dist/accounts.js');
const { SquadChat } = require('../dist/squad-chat.js');
const { SquadStore } = require('../dist/squad.js');
const { settled } = require('../dist/squad-auto.js');
const { approvalSettings } = require('../dist/squad-types.js');
const { evidenceFile } = require('../dist/workflow.js');

const roles = ['Lead', 'Implement', 'Review', 'Tests'];
const account = index => `0000000${index}-0000-0000-0000-000000000000`;
const report = (output, extra = {}) => JSON.stringify({ type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.1, num_turns: 2, structured_output: output, ...extra });
const documentOf = name => ({ status: 'done', summary: `${name} ready`, files_changed: [], tests: '', memory: [], artifacts: [{ name, kind: 'markdown', content: `# ${name}\n- REQ-1: GET /health returns 200` }] });
const twoTasks = [{ role: 'Implement', brief: 'REQ-1: add GET /health' }, { role: 'Tests', brief: 'REQ-1: test it' }];

/**
 * A chat whose workers answer at once. `settings` are the three approval settings, read at every call as the host does. `answer` may take
 * over the reply of one request; the stage of a draft is in `request.stage`.
 */
async function open({ settings = { autoApprove: true }, answer = () => undefined, tasks = twoTasks, plan = {}, host: more = {}, oneAccount = false } = {}) {
  const values = new Map(), secrets = new Map();
  const storage = { get: key => values.get(key), update: async (key, value) => { values.set(key, structuredClone(value)); } };
  const accounts = new Accounts({ get: async key => secrets.get(key), store: async (key, value) => secrets.set(key, value) });
  const squad = new SquadStore(storage);
  for (const [index, role] of roles.entries()) await squad.save(role, { account: `claude:${account(oneAccount ? 0 : index)}`, brief: '', status: 'Ready', blocker: '' });
  const requests = [], checks = [], changelogs = [], commits = [], audited = [];
  const host = {
    profiles: async () => roles.map((role, index) => ({ provider: 'claude', name: `${role} account`, configDir: `/profiles/claude/${account(index)}` })),
    executable: async () => '/bin/claude', folder: () => '/repo', gitUser: async () => 'Sam Tran',
    settings: () => ({ budgetUsd: 1, allowedCommands: ['npm test'], timeoutMs: 60_000 }),
    options: () => ({ ...approvalSettings(key => settings[key]), maxParallel: 2 }),
    async run(request) {
      const stage = /drafting the (\w+) stage/.exec(request.system)?.[1];
      requests.push({ mode: request.mode, role: request.role, stage });
      const own = await answer({ ...request, stage }, api);
      if (own) return own;
      if (request.mode === 'plan') return report({ reply: 'Two steps', tasks, ...plan });
      if (request.mode === 'gate') return report({ verdict: 'pass', reason: 'It does what the brief asked.' });
      if (request.mode === 'ask') return report(documentOf(stage));
      return report({ status: 'done', summary: `${request.role} done`, files_changed: ['src/health.ts'], tests: 'npm test passed', memory: [] });
    },
    worktrees: {
      // Verify runs its commands only in a worktree whose folder is there.
      create: async (folder, id) => ({ repo: folder, path: tmpdir(), branch: `xdev/squad/${id.slice(0, 8)}`, base: 'base0' }),
      commit: async (tree, message) => { commits.push(message); return { commit: `c0ffee${commits.length}`, stat: ' a.ts | 2 +-', files: 1 }; },
      remove: async () => {}, changedFiles: async () => ['src/a.ts'], changes: async () => [], discard: async () => {}
    },
    verifyCommands: () => ['npm test'],
    check: async (cwd, command) => { checks.push(command); return { code: 0, output: 'ok', ms: 5 }; },
    writeChangelog: async (folder, entry) => { changelogs.push(entry); },
    audit: (action, ok, details) => { audited.push({ action, ok, details }); },
    ...more
  };
  const chat = new SquadChat(storage, accounts, squad, () => {}, host);
  const workflow = () => chat.snapshot().workflow;
  const stage = () => chat.snapshot().workflowStages[workflow().approved.length]?.name;
  const texts = () => chat.snapshot().entries.map(entry => entry.text);
  /** Everything has ended: no work, and no stage goes on. */
  const quiet = async () => {
    const end = Date.now() + 10_000;
    for (let calm = 0; calm < 3;) {
      assert.ok(Date.now() < end, `Still working: ${texts().slice(-4).join(' | ')}`);
      await settled(chat);
      calm = chat.snapshot().busy ? 0 : calm + 1;
      await sleep(5);
    }
  };
  const draft = async (options) => { const run = await chat.draftStage(workflow().id, workflow().approved.length, undefined, options); await run.finished; await quiet(); };
  const auto = () => audited.filter(entry => entry.action === 'auto_approve').map(entry => entry.details);
  const api = { chat, storage, settings, requests, checks, changelogs, commits, audited, auto, workflow, stage, texts, quiet, draft };
  await chat.startWorkflow('Add a health endpoint');
  return api;
}
const limit = { timeout: 30_000 };

test('approvalSettings: the switch brings automatic plans and the AI approver, and only true turns it on', () => {
  const read = values => approvalSettings(key => values[key]);
  assert.deepEqual(read({}), { planApproval: 'manual', approver: 'human' });
  assert.deepEqual(read({ autoApprove: true, planApproval: 'manual', approver: 'human' }), { autoApprove: true, planApproval: 'auto', approver: 'ai' });
  assert.deepEqual(read({ planApproval: 'auto', approver: 'ai+human' }), { planApproval: 'auto', approver: 'ai+human' });
  for (const value of ['true', 1, {}, null]) assert.equal(read({ autoApprove: value }).autoApprove, undefined, JSON.stringify(value));
});

test('1: with the switch off a draft waits, and so does every stage after it', limit, async () => {
  const { draft, workflow, stage, auto, requests } = await open({ settings: {} });
  await draft();
  assert.equal(stage(), 'Requirements');
  assert.match(workflow().draft, /# Requirements/);
  assert.equal(requests.length, 1);
  assert.deepEqual(auto(), []);
});

test('2 and 9: with it on a workflow goes from the Requirements draft to a Release draft that waits; no person is named, nothing is released', limit, async () => {
  const { chat, draft, workflow, stage, auto, checks, changelogs, commits, texts, requests } = await open();
  await draft();
  assert.equal(stage(), 'Release', texts().join('\n'));
  assert.match(workflow().draft, /# Release/);
  assert.deepEqual(checks, ['npm test']);
  assert.deepEqual(changelogs, []);
  assert.equal(commits.length, 1, 'only the commit of the run on its own branch');
  const [run] = chat.snapshot().runs;
  assert.equal(run.status, 'done');
  assert.ok(run.trees.every(tree => !tree.merged && !tree.pushed));
  assert.deepEqual(run.gates.map(gate => gate.kind), ['plan']);
  assert.equal(requests.filter(request => request.mode === 'gate').length, 2, 'the AI review of each step');
  // The records: the stages of the switch have `auto` and no person; Plan and Build were completed by Squad, as before.
  const { log, id } = workflow();
  assert.deepEqual(log.map(({ stage: name, by, auto: automatic, person }) => [name, by, automatic, person]), [
    ['Requirements', 'auto', true, undefined], ['Design', 'auto', true, undefined], ['Plan', 'auto', undefined, undefined], ['Build', 'auto', undefined, undefined], ['Verify', 'auto', true, undefined]
  ]);
  assert.deepEqual(auto(), [
    { kind: 'stage', workflowId: id, stage: 'Requirements' }, { kind: 'stage', workflowId: id, stage: 'Design' },
    { kind: 'plan', planId: auto()[2].planId, runs: [run.id] }, { kind: 'stage', workflowId: id, stage: 'Verify' }
  ]);
  const { markdown, json } = chat.evidenceFile();
  assert.match(markdown, /\| Stage Requirements approved \| automatic \(setting\) \| — \|/);
  assert.match(markdown, /\| Stage Build completed \| Squad \(automatic\) \| — \|/);
  assert.match(markdown, /Stage Design approved \([^)]*\): The stage was approved by the setting xdevAi\.squad\.autoApprove, not by a person\./);
  assert.doesNotMatch(markdown + json, /Sam Tran/);
  assert.match(chat.workflowReport(), /automatic \(setting\)/);
  assert.ok(texts().includes('SDLC stage approved · Design (auto approve)'));
  // Release is the person's.
  await assert.rejects(chat.approveStage(id, 5, workflow().draft, undefined, { auto: true }), /A person approves the Release stage/);
  await chat.approveStage(id, 5, workflow().draft);
  assert.equal(workflow().log[5].person, 'Sam Tran');
  assert.equal(changelogs.length, 1);
});

test('3: a check that fails, and a project with no check, stop it at Verify; nothing is overridden', limit, async () => {
  const failing = await open({ host: { check: async () => ({ code: 1, output: 'broken', ms: 5 }) } });
  await failing.draft();
  assert.equal(failing.stage(), 'Verify');
  assert.equal(failing.workflow().checks[0].ok, false);
  assert.ok(!failing.workflow().log.some(record => record.override));
  assert.equal(failing.auto().some(entry => entry.stage === 'Verify'), false);
  const none = await open({ host: { verifyCommands: () => [] } });
  await none.draft();
  assert.equal(none.stage(), 'Verify');
  assert.equal(none.texts().filter(text => /^Auto approve paused: Set the checks to run/.test(text)).length, 1);
});

test('3: a blocked step and a review that asks for changes stop it at Build; when the person helps it on, the stages go on', limit, async () => {
  let blocked = true;
  const one = await open({ answer: request => request.mode === 'work' && blocked ? report({ status: 'blocked', summary: 'Which port?', question: 'Which port?', files_changed: [], tests: '', memory: [] }) : undefined });
  await one.draft();
  assert.equal(one.stage(), 'Build', one.texts().join('\n'));
  assert.equal(one.chat.snapshot().runs[0].steps[0].status, 'blocked');
  blocked = false;
  await (await one.chat.runStep(one.chat.snapshot().runs[0].id)).finished;
  await one.quiet();
  assert.equal(one.stage(), 'Release', one.texts().join('\n'));

  const two = await open({ answer: request => request.mode === 'gate' ? report({ verdict: 'changes', reason: 'No test.' }) : undefined });
  await two.draft();
  assert.equal(two.stage(), 'Build');
  assert.equal(two.requests.filter(request => request.mode === 'gate').length, 1);
});

test('3: with one account for every role the step waits, as its review needs another one', limit, async () => {
  const { draft, stage, texts } = await open({ oneAccount: true });
  await draft();
  assert.equal(stage(), 'Build');
  assert.ok(texts().some(text => /No independent AI reviewer/.test(text)));
});

test('3: a draft whose role is blocked, or wrote only a summary, waits for the person and the chat says why', limit, async () => {
  for (const [output, why] of [
    [{ ...documentOf('Design'), status: 'blocked', question: 'Which database?' }, /^Auto approve paused: .* did not finish the Design draft and asks: Which database\?/],
    [{ ...documentOf('Design'), artifacts: [] }, /^Auto approve paused: .* wrote no Design document, only a summary\./]
  ]) {
    const { draft, stage, workflow, texts } = await open({ answer: request => request.stage === 'Design' ? report(output) : undefined });
    await draft();
    assert.equal(stage(), 'Design');
    assert.ok(workflow().draft);
    assert.ok(texts().some(text => why.test(text)), texts().join('\n'));
  }
});

test('3: a plan that waits for a choice and a Lead that only asks stop it at Plan', limit, async () => {
  const { draft, stage, chat } = await open({ tasks: [], plan: { reply: 'Which service do you mean?' } });
  await draft();
  assert.equal(stage(), 'Plan');
  assert.equal(chat.snapshot().runs.length, 0);
});

test('4: Stop during a draft, and Stop between two stages, end it before the next approval', limit, async () => {
  const during = await open({ answer: (request, { chat }) => { if (request.stage === 'Design') { chat.cancel(); return report(documentOf('Design')); } } });
  await during.draft();
  assert.equal(during.stage(), 'Design');
  assert.equal(during.workflow().draft, undefined);
  // Between two stages nothing works: the press counts all the same.
  const between = await open({ host: { audit: (action, ok, details) => { if (details.stage === 'Requirements') between.chat.cancel(); } } });
  await between.draft();
  assert.equal(between.stage(), 'Design');
  assert.equal(between.requests.length, 1, 'no draft of Design was started');
});

test('4: the switch turned off in the middle ends it: before an approval, before the plan starts, and between two steps', limit, async () => {
  const off = (when, more) => open({ ...more, answer: (request, { settings }) => { if (when(request)) settings.autoApprove = false; } });
  const design = await off(request => request.stage === 'Design');
  await design.draft();
  assert.equal(design.stage(), 'Design');
  assert.match(design.workflow().draft, /# Design/, 'the draft is there for the person');
  const plan = await off(request => request.mode === 'plan');
  await plan.draft();
  assert.equal(plan.stage(), 'Plan');
  assert.ok(plan.chat.snapshot().plan);
  for (const mode of ['work', 'gate']) {
    const step = await off(request => request.mode === mode);
    await step.draft();
    assert.equal(step.stage(), 'Build', mode);
    assert.deepEqual(step.chat.snapshot().runs[0].steps.map(item => item.status), ['done', 'pending'], mode);
  }
});

test('4: a run whose approver the person chose goes on when the switch is turned off', limit, async () => {
  const { chat, settings, draft, workflow, stage, quiet } = await open({ settings: {}, answer: (request, api) => { if (request.mode === 'work') api.settings.autoApprove = false; } });
  await chat.approveStage(workflow().id, 0, 'REQ-1: GET /health');
  await chat.approveStage(workflow().id, 1, 'One file');
  await draft();
  settings.autoApprove = true;
  await (await chat.approve(chat.snapshot().plan.id, undefined, 'ai')).finished;
  await (await chat.runStep(chat.snapshot().runs[0].id)).finished;
  await quiet();
  assert.equal(chat.snapshot().runs[0].status, 'done');
  assert.equal(stage(), 'Verify', 'Build is complete, and with the switch off nothing starts the checks');
});

test('5: turning it on leaves a draft and a plan that wait untouched, also when Build of another stage ends', limit, async () => {
  const { chat, settings, draft, workflow, stage, quiet, auto } = await open({ settings: {} });
  await draft();
  settings.autoApprove = true;
  await quiet();
  assert.equal(stage(), 'Requirements');
  settings.autoApprove = false;
  await chat.approveStage(workflow().id, 0, workflow().draft);
  await chat.approveStage(workflow().id, 1, 'One file');
  await draft();
  settings.autoApprove = true;
  await quiet();
  assert.equal(stage(), 'Plan');
  assert.ok(chat.snapshot().plan);
  assert.deepEqual(auto(), []);
});

test('an approval that the person gives starts nothing by itself', limit, async () => {
  const { chat, settings, draft, workflow, stage, quiet, requests } = await open({ settings: {} });
  await draft();
  settings.autoApprove = true;
  await chat.approveStage(workflow().id, 0, workflow().draft);
  await quiet();
  assert.equal(stage(), 'Design');
  assert.equal(requests.length, 1);
});

test('a draft that failed again does not approve the one before it', limit, async () => {
  let fail = false;
  const { settings, draft, stage, workflow } = await open({ settings: {}, answer: () => { if (fail) throw new Error('No network'); } });
  await draft();
  settings.autoApprove = true;
  fail = true;
  await draft();
  assert.equal(stage(), 'Requirements');
  assert.match(workflow().draft, /# Requirements/, 'the first draft is kept for the person');
});

test('a client that drives the workflow gets its stage approved, and nothing is started beside it', limit, async () => {
  const { chat, draft, workflow, stage, quiet, requests } = await open();
  await chat.submitStageDraft(workflow().id, 0, 'REQ-1: GET /health');
  await quiet();
  assert.equal(stage(), 'Design');
  assert.equal(workflow().log[0].auto, true);
  assert.equal(requests.length, 0);
  await draft({ client: true });
  assert.equal(stage(), 'Plan');
  assert.deepEqual(requests.map(request => request.stage), ['Design']);
  await draft({ client: true });
  assert.equal(stage(), 'Verify', 'the plan ran and Build is complete; the client asks for the checks');
  await draft({ client: true });
  assert.equal(stage(), 'Release');
  assert.equal(workflow().draft, undefined);
  await chat.submitStageDraft(workflow().id, 5, 'Added GET /health');
  assert.equal(stage(), 'Release');
  assert.equal(workflow().draft, 'Added GET /health');
});

test('a parallel plan with more tasks than places runs them all', limit, async () => {
  const { draft, stage, chat, texts } = await open({ tasks: [1, 2, 3, 4, 5].map(number => ({ role: 'Implement', brief: `REQ-1: part ${number}` })), plan: { parallel: true } });
  await draft();
  assert.deepEqual(chat.snapshot().runs.map(run => run.status), Array(5).fill('done'), texts().join('\n'));
  assert.equal(stage(), 'Release');
});

test('a stopped run of a parallel plan is not started again', limit, async () => {
  const { draft, stage, chat } = await open({
    tasks: [1, 2, 3].map(number => ({ role: 'Implement', brief: `REQ-1: part ${number}` })), plan: { parallel: true },
    answer: (request, api) => { if (request.mode === 'work') { api.chat.cancel(); return new Promise((_, reject) => setTimeout(reject, 5, new Error('stopped'))); } }
  });
  await draft();
  assert.equal(stage(), 'Build');
  assert.equal(chat.snapshot().runs.filter(run => run.steps[0].attempts).length <= 2, true);
});

test('the evidence file says "approved" and "automatic (setting)" for a stage of the switch, and where when a client asked', () => {
  const log = [{ stage: 'Requirements', time: 1_000, by: 'auto', auto: true, from: 'mcp' }];
  const { markdown, json } = evidenceFile({ id: 'w', version: 2, brief: 'b', approved: ['x'], log, requirements: [] }, []);
  assert.match(markdown, /\| Stage Requirements approved \| automatic \(setting\) \| MCP \|/);
  assert.equal(JSON.parse(json).gates[0].auto, true);
  assert.match(JSON.parse(json).notCovered.gates[0].why, /xdevAi\.squad\.autoApprove/);
});
