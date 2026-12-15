const assert = require('node:assert/strict');
const Module = require('node:module');
const { test } = require('node:test');
const { ApproveSnapshots } = require('../dist/squad-approve-all.js');

const now = Date.UTC(2026, 11, 15, 8);
const step = (role, status, extra = {}) => ({ role, status, brief: `${role} the change. More about ${role}`, ...extra });
const currentStep = run => run.steps.findIndex(item => item.status !== 'done' && item.status !== 'skipped');

/**
 * dist/mcp.js is loaded once and keeps the `vscode` it was first given, so this one reads the state of the test that runs now:
 * `xdevAi.squad.approveAllKinds` is the kinds of that state.
 */
let current;
const vscode = {
  window: { showWarningMessage: async () => undefined },
  workspace: { getConfiguration: () => ({ get: () => current.kinds }) }
};

/**
 * The tools with a stand-in squad that counts what the batch calls. `state.kinds` is xdevAi.squad.approveAllKinds;
 * `options.answer` is what the VS Code dialog answers; `options.confirmIn` is xdevAi.mcp.confirmIn.
 */
function setup(t, { level = 'run', account = 'off', confirmIn = 'vscode', answer = true, kinds = ['plan', 'step', 'stage'] } = {}) {
  const state = {
    level, kinds,
    plan: { id: 'p1', jobs: [
      { role: 'Implement', brief: 'Add the health endpoint. Then more', repo: '.', model: 'opus', budgetUsd: 2 },
      { role: 'Tests', brief: 'Test the health endpoint', budgetUsd: 1 }
    ], preflight: [] },
    workflow: { id: 'w1', brief: 'Readiness', version: 2, approved: ['REQ-1: health'], draft: `Design: ${'a probe. '.repeat(137)}`.slice(0, 1240) },
    runs: [{ id: 'r1', prompt: 'Task r1', time: now - 9_000, status: 'active', steps: [step('Implement', 'done'), step('Review', 'pending', { model: 'sonnet', budgetUsd: 2 })] }]
  };
  const calls = [], audited = [], confirms = [];
  const squad = {
    approveSnapshots: new ApproveSnapshots(),
    snapshot: () => ({ approver: 'human', runs: state.runs, plan: state.plan, workflow: state.workflow }),
    currentStep,
    pendingSource: () => ({
      kinds: [], runs: state.runs, busyRuns: [], currentStep, workflow: state.workflow, plan: state.plan, approver: 'human',
      maxParallel: 3, working: 0, defaultBudgetUsd: 1.5
    }),
    approve: async (...args) => {
      calls.push(['approve', ...args]);
      if (state.fail || state.failOnly === 'approve') throw new Error('The plan could not be approved.');
      state.plan = undefined;
      // Approving a plan makes its run, whose first step waits: not part of the list that was shown.
      state.runs.push({ id: 'n1', prompt: 'Task n1', time: now - 5_000, status: 'active', steps: [step('Implement', 'pending')] });
      return { finished: Promise.resolve([]) };
    },
    runStep: async id => {
      calls.push(['runStep', id]);
      if (state.fail) throw new Error('No slot.');
      state.runs[0].steps[1].status = 'running';
      return { finished: Promise.resolve() };
    },
    approveStage: async (...args) => {
      calls.push(['approveStage', ...args]);
      if (state.fail) throw new Error('The draft changed.');
      state.workflow.draft = undefined;
    }
  };
  const host = {
    level: () => account, squadLevel: () => state.level, confirmIn: () => confirmIn,
    confirm: async (...args) => { confirms.push(args); return answer; },
    audit: (action, ok, details, error) => { audited.push({ action, ok, details, error }); }
  };
  current = state;
  const originalLoad = Module._load;
  t.mock.method(Module, '_load', function (name, ...args) {
    return name === 'vscode' ? vscode : originalLoad.call(this, name, ...args);
  });
  const tools = require('../dist/mcp.js').xdevMcpTools(squad, {}, {}, host);
  const signal = new AbortController().signal;
  const call = async (name, args = {}, caller) => {
    const found = tools.find(candidate => candidate.name === `xdev_${name}`);
    assert.ok(found, `xdev_${name} is not offered`);
    // Results travel as JSON, so compare what a client would see.
    return JSON.parse(JSON.stringify(await found.run(args, signal, caller)));
  };
  /** The list, and the arguments of a call that approves all of it. */
  const listed = async () => {
    const list = await call('squad_pending_approvals');
    return { list, args: { snapshot: list.snapshot, refs: list.items.map(item => item.ref), count: list.count, kinds: list.kinds } };
  };
  return { tools, call, listed, state, calls, audited, confirms, squad };
}

const names = tools => tools.map(tool => tool.name);

test('a SquadChat keeps one snapshot store and lists from the same source as the operations web, with the run slots requireFree counts', () => {
  const { SquadChat } = require('../dist/squad-chat.js');
  const { Accounts } = require('../dist/accounts.js');
  const { SquadStore } = require('../dist/squad.js');
  const { offerSourceOf } = require('../dist/squad-approve-all.js');
  const values = new Map();
  const storage = { get: key => values.get(key), update: async (key, value) => values.set(key, value) };
  const accounts = new Accounts({ get: async () => undefined, store: async () => undefined });
  const host = {
    settings: () => ({ budgetUsd: 3, allowedCommands: ['npm test'], timeoutMs: 60_000 }),
    options: () => ({ maxParallel: 3 })
  };
  const chat = new SquadChat(storage, accounts, new SquadStore(storage), () => {}, host);
  assert.ok(chat.approveSnapshots instanceof ApproveSnapshots);
  assert.equal(chat.approveSnapshots, chat.approveSnapshots, 'one store per window');
  assert.notEqual(chat.approveSnapshots, new SquadChat(storage, accounts, new SquadStore(storage), () => {}, host).approveSnapshots);

  const source = chat.pendingSource();
  assert.equal(source.maxParallel, 3);
  assert.equal(source.working, 0);
  assert.deepEqual(source.allowedCommands, ['npm test']);
  assert.equal(source.defaultBudgetUsd, 3);
  assert.equal(source.pushes, undefined, 'no push or deploy target');
  assert.equal(source.deploys, undefined);
  // The web builds its offers from the same function, so the same state gives the same source.
  const web = offerSourceOf(chat);
  for (const key of ['runs', 'busyRuns', 'workflow', 'plan', 'approver', 'allowedCommands', 'defaultBudgetUsd']) assert.deepEqual(source[key], web[key], key);

  // The chat's own request (key '') takes no run slot; each run with a step working takes one, as requireFree counts.
  const job = key => ({ key, claims: new Set(key ? [key] : []), entries: [], status: 'working…' });
  chat.working.set('', job(''));
  assert.equal(chat.pendingSource().working, 0);
  chat.working.set('r1', job('r1'));
  chat.working.set('r2', job('r2'));
  assert.equal(chat.pendingSource().working, 2);
  assert.equal(chat.runsWorking(), 2);
  chat.working.set('r3', job('r3'));
  assert.throws(() => chat.requireFree('r4'), /3 runs are working/);
});

test('22: the pending tool is there at read and run, the approve tool only at run, and neither when Squad control is off', t => {
  const read = names(setup(t, { level: 'read' }).tools);
  assert.ok(read.includes('xdev_squad_pending_approvals'));
  assert.ok(!read.includes('xdev_squad_approve_all'));
  const run = names(setup(t, { level: 'run' }).tools);
  assert.ok(run.includes('xdev_squad_pending_approvals') && run.includes('xdev_squad_approve_all'));
  const off = names(setup(t, { level: 'off' }).tools);
  assert.ok(!off.includes('xdev_squad_pending_approvals') && !off.includes('xdev_squad_approve_all'));
  const approve = setup(t, { level: 'run' }).tools.find(tool => tool.name === 'xdev_squad_approve_all');
  assert.deepEqual([...approve.inputSchema.required].sort(), ['count', 'kinds', 'refs', 'snapshot']);
  assert.equal(approve.annotations.readOnlyHint, false);
  assert.equal(setup(t, { level: 'run' }).tools.find(tool => tool.name === 'xdev_squad_pending_approvals').annotations.readOnlyHint, true);
});

test('21: every approval tool of Remote SDLC Review, the new one included, is a tool the server offers', t => {
  const { approvalTools } = require('../dist/remote-review.js');
  const offered = names(setup(t, { level: 'run', account: 'manage', confirmIn: 'client' }).tools);
  for (const name of approvalTools) assert.ok(offered.includes(name), name);
});

test('the pending tool returns the list, its snapshot, and a text that ends with the count and kinds; it changes nothing', async t => {
  const w = setup(t);
  const list = await w.call('squad_pending_approvals');
  assert.match(list.snapshot, /^[0-9a-f]{8}$/);
  assert.equal(list.expiresInSeconds, 600);
  assert.equal(list.count, 3);
  assert.deepEqual(list.kinds, ['plan', 'stage', 'step']);
  assert.deepEqual(list.items.map(item => item.kind), ['plan', 'stage', 'step']);
  for (const item of list.items) assert.deepEqual(Object.keys(item).sort(), ['does', 'kind', 'ref', 'title']);
  assert.ok(list.text.includes(`Snapshot ${list.snapshot}`));
  assert.equal(list.text.split('\n').at(-1), 'To approve all: count 3, kinds plan, stage, step.');
  assert.ok(Array.isArray(list.left));
  assert.deepEqual(w.calls, []);
  assert.deepEqual(w.audited, []);
  assert.deepEqual(w.confirms, []);
});

test('2: with approveAllKinds [] both tools answer "off" and nothing is approved', async t => {
  const w = setup(t, { kinds: [] });
  const list = await w.call('squad_pending_approvals');
  assert.match(list.text, /off/i);
  assert.equal(list.snapshot, null);
  assert.equal(list.count, 0);
  assert.deepEqual(list.items, []);
  const result = await w.call('squad_approve_all', { snapshot: 'deadbeef', refs: ['plan:00000000'], count: 1, kinds: ['plan'] }, { review: true });
  assert.equal(result.done, false);
  assert.match(result.refused, /off.*xdevAi\.squad\.approveAllKinds/);
  assert.doesNotMatch(result.refused, /snapshot/i, 'it says off, not that the snapshot is unknown');
  assert.match(list.text, /xdevAi\.squad\.approveAllKinds/);
  assert.deepEqual(w.calls, []);
  assert.deepEqual(w.confirms, []);
});

test('done is true only when something was approved or started: a batch where every item is refused or fails is not done', async t => {
  const w = setup(t);
  const { args } = await w.listed();
  w.state.fail = true;
  const result = await w.call('squad_approve_all', args, { review: true });
  assert.equal(result.done, false);
  assert.equal(result.refused, undefined, 'the call was accepted');
  assert.equal(result.summary.approved + result.summary.started, 0);
  assert.equal(result.results.length, 3);
  assert.ok(result.results.every(item => item.state !== 'done'));
  assert.equal(w.calls.length, 3, 'each item was tried');
  // One approved item is enough for done.
  const some = setup(t);
  const listed = await some.listed();
  some.state.failOnly = 'approve';
  const partial = await some.call('squad_approve_all', listed.args, { review: true });
  assert.equal(partial.done, true);
  assert.ok(partial.results.some(item => item.state === 'done') && partial.results.some(item => item.state !== 'done'));
});

test('the kinds are read at the call: a kind taken out after the list is refused at the apply', async t => {
  const w = setup(t);
  const { args } = await w.listed();
  w.state.kinds = ['plan', 'stage'];
  const result = await w.call('squad_approve_all', args, { review: true });
  assert.equal(result.done, true);
  assert.deepEqual(result.results.map(item => [item.kind, item.state]), [['plan', 'done'], ['stage', 'done'], ['step', 'refused']]);
  assert.deepEqual(w.calls.map(call => call[0]), ['approve', 'approveStage']);
});

test('23: a count or kinds that do not match the refs refuse the whole call: no method, no dialog, one approve_all entry with ok false', async t => {
  const mismatches = [
    { count: 2 }, { count: 4 }, { count: 'three' },
    { kinds: ['plan'] }, { kinds: ['plan', 'stage'] }, { kinds: ['plan', 'stage', 'step', 'merge'] }, { kinds: 'plan' }
  ];
  for (const change of mismatches) {
    for (const caller of [{ review: false }, { review: true }]) {
      const w = setup(t);
      const { args } = await w.listed();
      const result = await w.call('squad_approve_all', { ...args, ...change }, caller);
      assert.equal(result.done, false, JSON.stringify(change));
      assert.ok(result.refused, JSON.stringify(change));
      assert.deepEqual(w.calls, [], JSON.stringify(change));
      assert.deepEqual(w.confirms, [], 'a refused call asks nobody');
      assert.deepEqual(w.audited.map(entry => [entry.action, entry.ok]), [['approve_all', false]], JSON.stringify(change));
    }
  }
  // The kinds of a call are a set: order and repeats do not matter.
  const w = setup(t);
  const { args } = await w.listed();
  const result = await w.call('squad_approve_all', { ...args, kinds: ['step', 'plan', 'stage', 'plan'] }, { review: true });
  assert.equal(result.done, true);
});

test('24: without the review token the dialog shows the whole list once, for confirmIn vscode and client, and no confirmation is deferred', async t => {
  for (const confirmIn of ['vscode', 'client']) {
    for (const caller of [undefined, { review: false }]) {
      const w = setup(t, { confirmIn });
      const { list, args } = await w.listed();
      const result = await w.call('squad_approve_all', args, caller);
      assert.equal(w.confirms.length, 1, confirmIn);
      const [title, detail, label] = w.confirms[0];
      assert.equal(title, 'Approve all (3)?');
      assert.ok(detail.includes(list.text), 'the dialog holds the list text as the reviewer was shown it');
      assert.equal(label, 'Approve all (3)');
      assert.equal(result.needsConfirmation, undefined);
      assert.equal(result.done, true);
      assert.deepEqual(w.calls.map(call => call[0]), ['approve', 'approveStage', 'runStep']);
    }
  }
});

test('24: a no in the dialog changes nothing, writes one approve_all entry with ok false, and uses the snapshot up', async t => {
  const w = setup(t, { answer: false });
  const { args } = await w.listed();
  const result = await w.call('squad_approve_all', args);
  assert.equal(w.confirms.length, 1);
  assert.equal(result.done, false);
  assert.ok(result.refused);
  assert.equal(result.needsConfirmation, undefined);
  assert.deepEqual(w.calls, []);
  assert.deepEqual(w.audited.map(entry => [entry.action, entry.ok]), [['approve_all', false]]);
  w.state.kinds = ['plan', 'step', 'stage'];
  const again = await w.call('squad_approve_all', args, { review: true });
  assert.equal(again.done, false);
  assert.match(again.refused, /used already/);
  assert.deepEqual(w.calls, []);
});

test('24: with the review token there is no dialog and the call acts', async t => {
  for (const confirmIn of ['vscode', 'client']) {
    const w = setup(t, { confirmIn, answer: false });
    const { args } = await w.listed();
    const result = await w.call('squad_approve_all', args, { review: true });
    assert.deepEqual(w.confirms, [], confirmIn);
    assert.equal(result.needsConfirmation, undefined);
    assert.equal(result.done, true);
    assert.equal(result.summary.approved, 2);
    assert.equal(result.summary.started, 1);
    assert.deepEqual(w.calls.map(call => call[0]), ['approve', 'approveStage', 'runStep']);
    // The plan is approved with the origin of a batch from MCP.
    assert.deepEqual(w.calls[0].at(-1), { from: 'mcp', via: 'approve-all' });
  }
});

test('19: a batch of 3 writes exactly 4 entries and no squad_approve_all entry, with or without the dialog', async t => {
  for (const caller of [{ review: true }, { review: false }]) {
    const w = setup(t);
    const { list, args } = await w.listed();
    await w.call('squad_approve_all', args, caller);
    assert.deepEqual(w.audited.map(entry => entry.action), ['approve_all', 'approve_all_plan', 'approve_all_stage', 'approve_all_step']);
    assert.ok(!w.audited.some(entry => entry.action === 'squad_approve_all'));
    assert.ok(w.audited.every(entry => entry.ok));
    assert.deepEqual(w.audited[0].details, { snapshot: list.snapshot, surface: 'mcp', count: 3, kinds: ['plan', 'stage', 'step'] });
    for (const entry of w.audited.slice(1)) assert.equal(entry.details.via, 'approve-all');
    assert.ok(w.audited.every(entry => Object.keys(entry.details).length <= 20));
  }
});

test('a snapshot is used once, and a ref that is not in it refuses the whole call', async t => {
  const w = setup(t);
  const { args } = await w.listed();
  const foreign = await w.call('squad_approve_all', { ...args, refs: [...args.refs.slice(0, 2), 'merge:00000000'], count: 3 }, { review: true });
  assert.equal(foreign.done, false);
  assert.deepEqual(w.calls, []);
  assert.deepEqual(w.audited.map(entry => [entry.action, entry.ok]), [['approve_all', false]]);
  // The refused call used the snapshot up: the lead lists again.
  const retry = await w.call('squad_approve_all', args, { review: true });
  assert.equal(retry.done, false);
  assert.match(retry.refused, /used already/);
  assert.deepEqual(w.calls, []);
});

test('the approve tool is refused when Squad control is lowered after the tools were listed', async t => {
  const w = setup(t);
  const { args } = await w.listed();
  w.state.level = 'read';
  const tool = w.tools.find(candidate => candidate.name === 'xdev_squad_approve_all');
  await assert.rejects(async () => tool.run(args, new AbortController().signal, { review: true }), /turned off/);
  assert.deepEqual(w.calls, []);
  assert.deepEqual(w.audited, [], 'a call refused by the level check writes no entry');
});

test('other tools behave the same with the review token as with the main token', async t => {
  const main = setup(t), review = setup(t);
  const strip = value => JSON.parse(JSON.stringify(value).replaceAll(/[0-9a-f]{8}\b(?=[",. ])/g, 'id'));
  const one = await main.call('squad_pending_approvals', {}, { review: false });
  const two = await review.call('squad_pending_approvals', {}, { review: true });
  assert.deepEqual(strip(two), strip(one));
  assert.deepEqual(main.audited, review.audited);
});
