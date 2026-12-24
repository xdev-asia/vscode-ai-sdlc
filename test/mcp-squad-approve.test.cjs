const assert = require('node:assert/strict');
const { test } = require('node:test');
const { stubHost } = require('./stub-host.cjs');
const mcp = require('../dist/mcp.js');
const { ApproveSnapshots } = require('../dist/squad-approve-all.js');

const now = Date.UTC(2026, 11, 15, 8);
const step = (role, status, extra = {}) => ({ role, status, brief: `${role} the change. More about ${role}`, ...extra });
const currentStep = run => run.steps.findIndex(item => item.status !== 'done' && item.status !== 'skipped');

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
    snapshot: () => ({ ...(state.auto ? { autoApprove: true, approver: 'ai' } : { approver: 'human' }), runs: state.runs, plan: state.plan, workflow: state.workflow }),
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
    },
    run: id => state.runs.find(item => item.id === id),
    customizations: { requireTool: () => undefined },
    // The merge of a tool call (xdev_squad_merge) and the merge of a batch (the web's) are told apart by what apply records.
    delivery: {
      merge: async id => ({ title: `Merge ${id}?`, detail: 'Into the branch of the checkout.', label: 'Merge', apply: async () => { calls.push(['apply', id, 'tool']); return { summary: `Merged ${id}.`, links: [] }; } }),
      web: { merge: async (id, by, origin) => {
        calls.push(['merge', id, by, origin]);
        if (state.failMerge) throw new Error('The checkout moved to another branch. Nothing was merged.');
        return { title: `Merge ${id}?`, detail: '', label: 'Merge', apply: async () => { calls.push(['apply', id, 'batch']); return { summary: `Merged ${id}.`, links: [] }; } };
      } }
    },
    batchListeners: new Set(),
    onBatchApplied(listener) {
      squad.batchListeners.add(listener);
      return () => squad.batchListeners.delete(listener);
    },
    batchApplied(results) {
      for (const listener of squad.batchListeners) listener(results);
    }
  };
  /** The notices of the VS Code side of waiting confirmations: `closed` is true once the confirmation closed its notice. */
  const notices = [];
  const host = {
    level: () => account, squadLevel: () => state.level, confirmIn: () => confirmIn,
    confirmations: new Map(),
    notify: (request, settled) => {
      const notice = { request, closed: false };
      notices.push(notice);
      void settled.then(() => { notice.closed = true; });
      return new Promise(() => undefined);
    },
    confirm: async (...args) => { confirms.push(args); return answer; },
    audit: (action, ok, details, error) => { audited.push({ action, ok, details, error }); }
  };
  const ports = stubHost();
  ports.settings.get = (key, fallback) => (key === 'xdevAi.squad.approveAllKinds' ? state.kinds : fallback);
  // What createXdevMcp does once for a project: a batch that approved an item closes the confirmation that waited for it.
  mcp.closeWhenApproved(squad, host);
  const tools = mcp.xdevMcpTools(squad, {}, {}, host, ports);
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
  return { tools, call, listed, state, calls, audited, confirms, squad, notices };
}

const tree = id => ({ target: '.', repo: '/r', path: '/w', base: 'b0', branch: `xdev/squad/${id}`, commit: `c-${id}`, files: 2 });
const finished = (id, extra = {}) => ({
  id, prompt: `Finished ${id}`, time: now - 9_000, finished: now - 1_000, status: 'done', steps: [step('Implement', 'done', { tests: '12 tests passed' })], trees: [tree(id)], ...extra
});
const passed = { started: now - 600, time: now - 500, running: false, checks: [{ repo: '.', command: 'npm test', ok: true, code: 0, ms: 5, output: '' }] };
const ticks = () => new Promise(resolve => setImmediate(resolve));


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

test('auto approve: a batch is answered yes with no dialog and names no person; a merge in the list, and a review session, are as before', async t => {
  const on = setup(t);
  on.state.auto = true;
  const { args } = await on.listed();
  assert.equal((await on.call('squad_approve_all', args)).done, true);
  assert.deepEqual(on.confirms, []);
  const origins = on.calls.filter(([name]) => name !== 'runStep').map(([name, ...rest]) => [name, rest.at(-1)]);
  assert.deepEqual(origins, [['approve', { from: 'mcp', via: 'approve-all', auto: true }], ['approveStage', { by: undefined, from: 'mcp', via: 'approve-all', auto: true }]]);

  const merge = setup(t, { kinds: ['plan', 'step', 'stage', 'merge'] });
  merge.state.auto = true;
  merge.state.runs.push(finished('m1', { verify: passed }));
  const list = await merge.listed();
  assert.ok(list.args.kinds.includes('merge'), list.args.kinds.join());
  await merge.call('squad_approve_all', list.args);
  assert.equal(merge.confirms.length, 1);
  assert.equal(merge.calls.find(([name]) => name === 'approveStage').at(-1).auto, undefined, 'the person said yes to this one');

  const review = setup(t);
  review.state.auto = true;
  await review.call('squad_approve_all', (await review.listed()).args, { review: true });
  assert.equal(review.calls.find(([name]) => name === 'approveStage').at(-1).auto, undefined);
});

test('auto approve: xdev_workflow_request_approval approves a Design stage without a question, here and through xdev_confirm, and still asks for Release', async t => {
  for (const confirmIn of ['vscode', 'client']) {
    const w = setup(t, { confirmIn });
    w.state.auto = true;
    const { draft } = w.state.workflow;
    const answer = await w.call('workflow_request_approval', { workflowId: 'w1', step: 1 });
    assert.deepEqual([answer.approved, answer.automatic, answer.needsConfirmation], [true, true, undefined], confirmIn);
    assert.deepEqual(w.calls.map(([name, id, step, output, , options]) => [name, id, step, output, options]), [['approveStage', 'w1', 1, draft, { from: 'mcp', auto: true }]]);

    const release = setup(t, { confirmIn: 'client' });
    release.state.auto = true;
    Object.assign(release.state.workflow, { approved: ['a', 'b', 'c', 'd', 'e'], draft: 'Added health' });
    assert.ok((await release.call('workflow_request_approval', { workflowId: 'w1', step: 5 })).confirmId);
    assert.deepEqual(release.calls, []);
  }
});

test('auto approve: merge, push, deploy, reset, and every deletion still ask, and a no leaves everything as it is', async t => {
  const w = setup(t, { answer: false, account: 'manage' });
  w.state.auto = true;
  const run = finished('m1');
  const did = [], change = name => async () => { did.push(name); };
  const ask = name => async () => ({ title: `${name}?`, detail: '', label: name, apply: change(name) });
  const { snapshot } = w.squad;
  Object.assign(w.squad, {
    snapshot: () => ({ ...snapshot(), runs: [run], chats: [{ id: 'c1', title: 'Old' }, { id: 'c2', title: 'New' }] }),
    run: () => run, runTree: () => ({ record: run, tree: run.trees[0] }), changes: async () => [{ path: 'a.ts', repo: '.' }], servicesThatCannotStop: async () => [],
    deleteChat: change('chat'), discardFile: change('file'), removeRun: change('run'), resetWorkflow: change('workflow'),
    customizations: { requireTool() {}, read: () => ({ skills: [{ id: 's1', name: 'Old' }] }), removeSkill: change('skill') },
    templates: { find: () => ({ id: 't1', name: 'Shape', stats: { uses: 1, delivered: 1 } }), remove: change('template') },
    artifacts: { read: async () => ({ id: 'a1', name: 'Design', author: 'You' }), remove: change('artifact') },
    delivery: {
      merge: ask('merge'), push: ask('push'), deploy: ask('deploy'),
      leftoverWorktrees: async () => [{ branch: 'xdev/old', path: '/old', repo: '.', merged: true }], cleanWorktrees: change('worktrees'),
      storage: async () => ({ runs: [], folders: [{ name: 'old', bytes: 1 }], transcripts: { folders: 0, bytes: 0 } }), cleanStorage: change('storage'),
      mcpServers: () => ({ servers: [{ name: 'db', removable: true }] }), removeMcpServer: change('server')
    }
  });
  const calls = {
    squad_merge: { runId: 'm1' }, squad_push: { runId: 'm1' }, squad_deploy: { runId: 'm1' }, workflow_reset: { workflowId: 'w1' }, squad_delete_chat: { chatId: 'c1' },
    squad_discard_file: { runId: 'm1', file: 'a.ts' }, squad_remove_run: { runId: 'm1' }, squad_clean_worktrees: {}, squad_clean_storage: {}, skill_remove: { id: 's1' },
    squad_template_remove: { id: 't1' }, artifact_remove: { name: 'Design' }, squad_mcp_server_remove: { name: 'db' }
  };
  for (const [index, [name, args]] of Object.entries(calls).entries()) {
    await w.call(name, args);
    assert.equal(w.confirms.length, index + 1, `${name} asks`);
  }
  assert.deepEqual(did, []);
});

test('auto approve: deleting an account and an API profile still ask', async () => {
  const asked = [], removed = [], remove = kind => async (id, sure) => { removed.push([kind, id, sure]); return true; };
  const profile = { id: 'k1', name: 'Key', provider: 'openai' }, terminal = { provider: 'claude', name: 'Work', configDir: '/profiles/claude/11111111-1111-4111-8111-111111111111' };
  const host = {
    level: () => 'manage', squadLevel: () => 'run', confirmIn: () => 'client', confirmations: new Map(), notify: () => new Promise(() => {}), audit() {},
    perform: async (action, id, sure) => remove(action)(id, sure), removeApiProfile: remove('api')
  };
  const squad = { snapshot: () => ({ autoApprove: true, approver: 'ai', runs: [] }), customizations: { requireTool() {} }, batchApplied() {}, approveSnapshots: new ApproveSnapshots() };
  const tools = mcp.xdevMcpTools(squad, { read: async () => ({ accounts: [profile] }) }, { list: async () => [terminal] }, host, stubHost());
  const { terminalProfileId } = require('../dist/terminal-profiles.js');
  for (const [name, id] of [['account_remove', terminalProfileId(terminal)], ['api_profile_remove', 'k1']]) {
    const answer = await tools.find(tool => tool.name === `xdev_${name}`).run({ id }, new AbortController().signal);
    assert.ok(answer.confirmId, name);
    asked.push(name);
  }
  assert.equal(asked.length, 2);
  assert.deepEqual(removed, []);
});

test('auto approve: a draft whose role said it is not done still asks, alone and in a batch', async t => {
  const w = setup(t, { confirmIn: 'client' });
  w.state.auto = true;
  w.state.workflow.doubt = 'Lead did not finish the Design draft.';
  assert.ok((await w.call('workflow_request_approval', { workflowId: 'w1', step: 1 })).confirmId);
  await w.call('squad_approve_all', (await w.listed()).args);
  assert.equal(w.confirms.length, 1);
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

/** The run r4 passed its checks and waits for a merge; r5 was not checked, so a batch leaves it out. */
function withRuns(w) {
  w.state.runs.push(finished('r4', { verify: passed }), finished('r5'));
  return w;
}
const applies = w => w.calls.filter(call => call[0] === 'apply').map(call => call.slice(1));

test('26: a merge that waits for xdev_confirm is closed when a batch merged the same run, and xdev_confirm says so', async t => {
  const w = withRuns(setup(t, { confirmIn: 'client', kinds: ['merge'] }));
  const waiting = await w.call('squad_merge', { runId: 'r4' });
  const other = await w.call('squad_merge', { runId: 'r5' });
  assert.equal(waiting.needsConfirmation, true);
  assert.equal(other.needsConfirmation, true);
  assert.equal(w.notices.length, 2);
  const { list, args } = await w.listed();
  assert.deepEqual(list.items.map(item => item.kind), ['merge']);

  const result = await w.call('squad_approve_all', args, { review: true });
  assert.equal(result.done, true);
  assert.deepEqual(result.results.map(item => [item.kind, item.state, item.runId]), [['merge', 'done', 'r4']]);
  await ticks();
  assert.equal(w.notices[0].closed, true, 'the notice of the merged run closed');
  assert.equal(w.notices[1].closed, false, 'the confirmation for another run stays');
  const superseded = w.audited.filter(entry => entry.action === 'confirm_superseded');
  assert.equal(superseded.length, 1);
  assert.equal(superseded[0].ok, true);
  assert.deepEqual(superseded[0].details, { confirmId: waiting.confirmId, name: 'squad_merge', by: 'approve-all' });

  const answered = await w.call('confirm', { confirmId: waiting.confirmId, approve: true });
  assert.equal(answered.done, false);
  assert.match(answered.reason, /approved in an approve-all batch/);
  assert.deepEqual(applies(w), [['r4', 'batch']], 'merged once, by the batch');
  // Answering it again says the same, and still merges nothing.
  assert.match((await w.call('confirm', { confirmId: waiting.confirmId, approve: true })).reason, /approve-all batch/);
  assert.equal(w.audited.filter(entry => entry.action === 'squad_merge_confirmed').length, 0);

  // The confirmation for the other run is still answered as before.
  const merged = await w.call('confirm', { confirmId: other.confirmId, approve: true });
  assert.equal(merged.summary, 'Merged r5.');
  assert.deepEqual(applies(w), [['r4', 'batch'], ['r5', 'tool']]);
});

test('26: a stage approval that waits for xdev_confirm is closed when a batch approved the same stage', async t => {
  const w = setup(t, { confirmIn: 'client', kinds: ['stage'] });
  const waiting = await w.call('workflow_request_approval', { workflowId: 'w1', step: 1 });
  assert.equal(waiting.needsConfirmation, true);
  const { args } = await w.listed();
  const result = await w.call('squad_approve_all', args, { review: true });
  assert.deepEqual(result.results.map(item => [item.kind, item.state, item.workflowId]), [['stage', 'done', 'w1']]);
  await ticks();
  assert.equal(w.notices[0].closed, true);
  assert.deepEqual(w.audited.filter(entry => entry.action === 'confirm_superseded').map(entry => entry.details),
    [{ confirmId: waiting.confirmId, name: 'workflow_request_approval', by: 'approve-all' }]);
  const answered = await w.call('confirm', { confirmId: waiting.confirmId, approve: true });
  assert.equal(answered.done, false);
  assert.match(answered.reason, /approved in an approve-all batch/);
  assert.equal(w.calls.filter(call => call[0] === 'approveStage').length, 1, 'approved once, by the batch');
});

test('26: an item that is changed, refused or failed closes nothing', async t => {
  // Failed: the merge of the batch threw.
  const merge = withRuns(setup(t, { confirmIn: 'client', kinds: ['merge'] }));
  const mergeWaiting = await merge.call('squad_merge', { runId: 'r4' });
  const mergeList = await merge.listed();
  merge.state.failMerge = true;
  const failed = await merge.call('squad_approve_all', mergeList.args, { review: true });
  assert.deepEqual(failed.results.map(item => item.state), ['failed']);
  await ticks();
  assert.equal(merge.notices[0].closed, false);
  assert.deepEqual(merge.audited.filter(entry => entry.action === 'confirm_superseded'), []);
  merge.state.failMerge = false;
  assert.equal((await merge.call('confirm', { confirmId: mergeWaiting.confirmId, approve: true })).summary, 'Merged r4.');
  assert.deepEqual(applies(merge), [['r4', 'tool']]);

  // Changed: the draft is not the one that was listed. Refused: the kind was taken out of the setting meanwhile.
  for (const how of ['changed', 'refused']) {
    const stage = setup(t, { confirmIn: 'client', kinds: ['stage'] });
    await stage.call('workflow_request_approval', { workflowId: 'w1', step: 1 });
    const { args } = await stage.listed();
    if (how === 'changed') stage.state.workflow.draft = 'Design: another draft.';
    else stage.state.kinds = ['plan'];
    const result = await stage.call('squad_approve_all', args, { review: true });
    assert.deepEqual(result.results.map(item => item.state), [how], how);
    await ticks();
    assert.equal(stage.notices[0].closed, false, how);
    assert.deepEqual(stage.audited.filter(entry => entry.action === 'confirm_superseded'), [], how);
    assert.equal(stage.calls.length, 0, how);
  }
});

test('26: a stage confirmation closes only for the workflow and the stage step the batch approved', t => {
  setup(t);
  const { closeApproved } = require('../dist/mcp-shared.js');
  const entry = (step, workflowId = 'w1') => ({ name: 'workflow_request_approval', args: { workflowId, step }, expires: Date.now() + 60_000, run: async () => undefined, close() {} });
  const pending = new Map([['a', entry(1)], ['b', entry(2)], ['c', entry(1, 'w2')]]);
  const audit = [];
  closeApproved(pending, [{ ref: 's', kind: 'stage', title: 'Stage', state: 'done', workflowId: 'w1', step: 1 }], (...item) => audit.push(item));
  assert.deepEqual([...pending].map(([id, item]) => [id, Boolean(item.superseded)]), [['a', true], ['b', false], ['c', false]]);
  assert.deepEqual(audit.map(item => item[2].confirmId), ['a']);
  // A stage result that does not say which step it was for closes nothing.
  closeApproved(pending, [{ ref: 's', kind: 'stage', title: 'Stage', state: 'done', workflowId: 'w1' }], () => undefined);
  assert.equal(Boolean(pending.get('b').superseded), false);
});

test('26: a stage result carries the step the batch approved', async t => {
  const w = setup(t, { kinds: ['stage'] });
  const { args } = await w.listed();
  const result = await w.call('squad_approve_all', args, { review: true });
  assert.deepEqual(result.results.map(item => [item.kind, item.workflowId, item.step]), [['stage', 'w1', 1]]);
});

test('26: a closed confirmation leaves the pending list when it expires', async t => {
  const w = setup(t, { confirmIn: 'client', kinds: ['stage'] });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const waiting = await w.call('workflow_request_approval', { workflowId: 'w1', step: 1 });
  const { args } = await w.listed();
  await w.call('squad_approve_all', args, { review: true });
  await ticks();
  assert.match((await w.call('confirm', { confirmId: waiting.confirmId, approve: true })).reason, /approve-all batch/);
  t.mock.timers.tick(10 * 60_000 + 1);
  await assert.rejects(w.call('confirm', { confirmId: waiting.confirmId, approve: true }), /unknown or has expired/);
});
