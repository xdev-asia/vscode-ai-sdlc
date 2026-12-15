const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { test } = require('node:test');
const { approveAllKinds, approveBatch, ApproveSnapshots, batchText, executeOffer, pendingApprovals, refOf } = require('../dist/squad-approve-all.js');
const { observeOffers } = require('../dist/observe.js');

const now = Date.UTC(2026, 11, 15, 8);
const ticks = () => new Promise(resolve => setImmediate(resolve));
const asked = { from: 'mcp', by: 'Lead', via: 'approve-all' };
const requireFree = '3 runs are working, which is the most allowed at once (xdevAi.squad.maxParallelRuns). Wait for one to finish.';

const step = (role, status, extra = {}) => ({ role, status, brief: `${role} the change. More about ${role}`, ...extra });
const tree = id => ({ target: '.', repo: '/r', path: '/w', base: 'b0', branch: `xdev/squad/${id}`, commit: `c-${id}`, files: 2 });
const active = (id, steps) => ({ id, prompt: `Task ${id}`, time: now - 9_000, status: 'active', steps });
const finished = (id, extra = {}) => ({
  id, prompt: `Finished ${id}`, time: now - 9_000, finished: now - 1_000, status: 'done', steps: [step('Implement', 'done', { tests: '12 tests passed' })], trees: [tree(id)], ...extra
});
const verify = ok => ({ started: now - 600, time: now - 500, running: false, checks: [{ repo: '.', command: 'npm test', ok, code: ok ? 0 : 1, ms: 5, output: '' }] });
const currentStep = run => run.steps.findIndex(item => item.status !== 'done' && item.status !== 'skipped');

/**
 * A Squad with a stand-in squad that counts what the core calls. `state` is what a window knows now; `read()` is what
 * the core is given of it; each method changes the state the way the real one does, and `hooks` change it further.
 */
function world(change = {}, hooks = {}) {
  const state = {
    maxParallel: 3, working: 0, teamRequests: 0, confirmations: 0,
    plan: { id: 'p1', jobs: [
      { role: 'Implement', brief: 'Add the health endpoint. Then more', repo: '.', model: 'opus', budgetUsd: 2 },
      { role: 'Tests', brief: 'Test the health endpoint', budgetUsd: 1 }
    ], preflight: [] },
    workflow: { id: 'w1', brief: 'Readiness', version: 2, approved: ['REQ-1: health'], draft: `Design: ${'a probe. '.repeat(137)}`.slice(0, 1240) },
    runs: [
      active('r1', [step('Implement', 'done'), step('Review', 'pending', { model: 'sonnet', budgetUsd: 2 })]),
      active('r2', [step('Implement', 'pending')]),
      active('r3', [step('Implement', 'blocked', { question: 'Which database?' })]),
      finished('r4', { verify: verify(true) }),
      finished('r5')
    ],
    ...change
  };
  const calls = [];
  const audited = [];
  const squad = {
    calls,
    snapshot: () => ({ approver: 'human', runs: state.runs, plan: state.plan, workflow: state.workflow }),
    approve: async (...args) => {
      calls.push(['approve', ...args]);
      await hooks.approve?.(...args);
      state.runs.push(active('n1', [step('Implement', 'pending')]));
      state.plan = undefined;
      return { finished: Promise.resolve([]) };
    },
    runStep: async id => {
      calls.push(['runStep', id]);
      await hooks.runStep?.(id);
      if (state.working >= state.maxParallel) throw new Error(requireFree);
      state.working++;
      const run = state.runs.find(item => item.id === id);
      run.steps[currentStep(run)].status = 'running';
      return { finished: Promise.resolve() };
    },
    approveStage: async (...args) => {
      calls.push(['approveStage', ...args]);
      await hooks.approveStage?.(...args);
      state.workflow.approved.push(state.workflow.draft);
      state.workflow.draft = undefined;
    },
    delivery: { web: { merge: async (id, by, origin) => {
      calls.push(['merge', id, by, origin]);
      await hooks.merge?.(id);
      return { title: 'Merge?', detail: '', label: state.mergeLabel ?? 'Merge', apply: async () => { calls.push(['apply', id]); return { summary: `Merged ${id}.`, links: [] }; } };
    } } }
  };
  const w = {
    state, squad, calls, audited, clock: 0, kinds: ['plan', 'step', 'stage'],
    read: () => ({
      kinds: [], runs: state.runs, busyRuns: [], currentStep, workflow: state.workflow, plan: state.plan, approver: 'human',
      maxParallel: state.maxParallel, working: state.working, defaultBudgetUsd: 1.5, teamRequests: state.teamRequests, confirmations: state.confirmations
    }),
    list: kinds => pendingApprovals(w.read(), kinds ?? w.kinds),
    /** The list, kept as a snapshot: its id and its items. */
    take(kinds) {
      const list = w.list(kinds);
      return { list, id: w.store.put(list) };
    },
    go: (id, refs, origin = asked, signal, expect) => approveBatch(w.deps, id, refs, origin, signal, expect),
    /** List, keep, and approve every ref of the list. */
    all(kinds, origin) {
      const { list, id } = w.take(kinds);
      return w.go(id, list.items.map(item => item.ref), origin);
    }
  };
  w.store = new ApproveSnapshots(() => w.clock);
  w.deps = { squad, store: w.store, read: w.read, kinds: () => w.kinds, audit: { record: (...args) => { audited.push(args); return Promise.resolve(); } } };
  return w;
}

test('refOf names an item by its kind and subject, not by its content', () => {
  const sha = text => createHash('sha256').update(text).digest('hex');
  assert.equal(refOf('step', 'r1#1'), `step:${sha('step\nr1#1').slice(0, 8)}`);
  assert.equal(refOf('plan', 'p1', 16), `plan:${sha('plan\np1').slice(0, 16)}`);
  assert.notEqual(refOf('step', 'r1#1'), refOf('step', 'r1#2'));
  assert.notEqual(refOf('step', 'r1'), refOf('merge', 'r1'));
});

test('the setting gives the unique valid kinds, and the default when it is not a list', () => {
  assert.deepEqual(approveAllKinds(undefined), ['plan', 'step', 'stage']);
  assert.deepEqual(approveAllKinds('plan'), ['plan', 'step', 'stage']);
  assert.deepEqual(approveAllKinds(null), ['plan', 'step', 'stage']);
  assert.deepEqual(approveAllKinds(['merge', 'plan', 'merge', 'push', 'deploy', 7, 'all']), ['merge', 'plan']);
  assert.deepEqual(approveAllKinds([]), []);
});

test('1: the list holds the plan, the stage and the steps, and names what a yes does not cover; nothing is called', () => {
  const w = world();
  const list = w.list();
  assert.equal(list.off, false);
  assert.deepEqual(list.items.map(item => item.kind), ['plan', 'stage', 'step', 'step']);
  for (const item of list.items) assert.match(item.ref, new RegExp(`^${item.kind}:[0-9a-f]{8}$`));
  assert.match(list.snapshot.items[0].seal, /^[0-9a-f]{64}$/);
  assert.deepEqual(list.snapshot.kinds, ['plan', 'step', 'stage']);
  const blocked = list.left.filter(item => item.kind === 'step' && /needs a typed answer/.test(item.why));
  assert.equal(blocked.length, 1);
  assert.match(blocked[0].title, /Step 1 of 1 \(Implement\)/);
  assert.equal(list.left.filter(item => item.kind === 'merge' && /not enabled for approve-all/.test(item.why)).length, 2);
  assert.equal(w.calls.length + w.audited.length, 0);
  const [plan, stage, review] = list.items;
  assert.match(plan.does, /Approve the plan: 2 tasks \(Implement: Add the health endpoint; Tests: Test the health endpoint\), approver human\. Prepares a run and a git worktree\. Starts no worker\./);
  assert.match(stage.does, /Approve the Design stage of “Readiness” \(1,240 characters\)\./);
  assert.match(review.does, /Start step 2 of 2 \(Review, sonnet\) of “Task r1”: a worker starts now and runs on its own, up to \$2\.00 per attempt\./);
  assert.match(list.items[3].does, /\(Implement, default model\).*up to \$1\.50 per attempt/);
});

test('2: with no kind on, nothing is listed and the list says so', () => {
  const w = world();
  const list = w.list([]);
  assert.equal(list.off, true);
  assert.deepEqual([list.items, list.left], [[], []]);
  assert.match(batchText(list), /off/i);
});

test('3: a plan with a stop finding, or with its setup check running, is left out with the reason', () => {
  const stop = world();
  stop.state.plan.preflight = [{ level: 'warn', code: 'a', text: 'No verify command.' }, { level: 'stop', code: 'b', text: 'No git repository.' }];
  const found = stop.list();
  assert.ok(!found.items.some(item => item.kind === 'plan'));
  assert.match(found.left.find(item => item.kind === 'plan').why, /stops|stop/);
  const running = world();
  running.state.plan.preflight = 'running';
  const waiting = running.list();
  assert.ok(!waiting.items.some(item => item.kind === 'plan'));
  assert.match(waiting.left.find(item => item.kind === 'plan').why, /still running/);
  const warned = world();
  warned.state.plan.preflight = [{ level: 'warn', code: 'a', text: 'No verify command.' }];
  assert.ok(warned.list().items.some(item => item.kind === 'plan'), 'a note is not a stop');
  assert.match(warned.list().items[0].does, /Setup check: 1 note: No verify command\./);
});

test('4: a Release stage, a Verify stage that did not pass and a draft over 4,000 characters are left out; a text stage of 1,240 characters is an item with its whole draft', () => {
  const stageOf = change => {
    const w = world({ plan: undefined, runs: [], ...change });
    const list = w.list();
    return { items: list.items.filter(item => item.kind === 'stage'), left: list.left.filter(item => item.kind === 'stage') };
  };
  const release = stageOf({ workflow: { id: 'w1', brief: 'B', version: 2, approved: ['1', '2', '3', '4', '5'], draft: '- Added a probe.' } });
  assert.deepEqual([release.items.length, release.left.length], [0, 1]);
  assert.match(release.left[0].why, /Release/);
  const legacy = stageOf({ workflow: { id: 'w1', brief: 'B', approved: ['1', '2', '3', '4'], draft: '- Added a probe.' } });
  assert.deepEqual([legacy.items.length, legacy.left.length], [0, 1], 'a stage named Release is out whatever its kind');
  const cased = stageOf({ workflow: { id: 'w1', brief: 'B', version: 2, approved: ['1'], draft: 'x' } });
  assert.equal(cased.items.length, 1, 'a Design stage is an item');
  const failed = stageOf({ workflow: { id: 'w1', brief: 'B', version: 2, approved: ['1', '2', '3', '4'], draft: 'Checks', checks: [{ repo: '.', command: 'npm test', ok: false, code: 1, ms: 1, output: '' }] } });
  assert.deepEqual([failed.items.length, failed.left.length], [0, 1]);
  assert.match(failed.left[0].why, /checks/);
  const unchecked = stageOf({ workflow: { id: 'w1', brief: 'B', version: 2, approved: ['1', '2', '3', '4'], draft: 'Checks' } });
  assert.deepEqual([unchecked.items.length, unchecked.left.length], [0, 1]);
  const passed = stageOf({ workflow: { id: 'w1', brief: 'B', version: 2, approved: ['1', '2', '3', '4'], draft: 'Checks', checks: [{ repo: '.', command: 'npm test', ok: true, code: 0, ms: 1, output: '' }] } });
  assert.deepEqual([passed.items.length, passed.left.length], [1, 0]);
  const long = stageOf({ workflow: { id: 'w1', brief: 'B', version: 2, approved: ['1'], draft: 'd'.repeat(4_001) } });
  assert.deepEqual([long.items.length, long.left.length], [0, 1]);
  assert.match(long.left[0].why, /4,000/);
  const edge = stageOf({ workflow: { id: 'w1', brief: 'B', version: 2, approved: ['1'], draft: 'd'.repeat(4_000) } });
  assert.equal(edge.items.length, 1, '4,000 characters fit');
  const text = world().list().items.find(item => item.kind === 'stage');
  assert.ok(text.does.includes(world().state.workflow.draft), 'the whole draft is in the item');
});

test('5: a call that cannot be applied as a whole is refused with no method called and one audit entry', async () => {
  const refused = async (name, make) => {
    const w = world();
    const { list, id } = w.take();
    const refs = list.items.map(item => item.ref);
    const outcome = await make(w, id, refs);
    assert.equal(typeof outcome.refused, 'string', name);
    assert.deepEqual(outcome.results, [], name);
    assert.equal(w.calls.length, 0, `${name}: no method is called`);
    assert.equal(w.audited.length, 1, `${name}: one entry`);
    assert.deepEqual([w.audited[0][0], w.audited[0][1], w.audited[0][2]], ['mcp', 'approve_all', false], name);
    assert.ok(w.audited[0][4] || w.audited[0][3].reason, `${name}: the reason is on the entry`);
    return outcome;
  };
  assert.match((await refused('a foreign ref', (w, id, refs) => w.go(id, [...refs, 'step:00000000']))).refused, /not in the snapshot/);
  assert.match((await refused('unknown', (w, id, refs) => w.go('00000000', refs))).refused, /unknown|no snapshot/i);
  assert.match((await refused('empty', (w, id) => w.go(id, []))).refused, /no ref|empty|nothing/i);
  assert.match((await refused('a ref twice', (w, id, refs) => w.go(id, [refs[0], refs[0]]))).refused, /twice/);
  assert.match((await refused('expired', (w, id, refs) => { w.clock = 10 * 60_000 + 1_000; return w.go(id, refs); })).refused, /expired/);
  assert.match((await refused('used', async (w, id, refs) => { w.store.take(id); return w.go(id, refs); })).refused, /used/);
  // A call that names a valid snapshot uses it up, also when it is refused as a whole.
  const w = world();
  const { list, id } = w.take();
  const refs = list.items.map(item => item.ref);
  assert.ok((await w.go(id, [...refs, 'step:00000000'])).refused);
  assert.match((await w.go(id, refs)).refused, /used/);
  assert.equal(w.calls.length, 0);
  assert.equal(w.audited.length, 2);
  // Ten minutes exactly is still valid.
  const edge = world();
  const kept = edge.take();
  edge.clock = 10 * 60_000;
  assert.equal((await edge.go(kept.id, [kept.list.items[0].ref])).refused, undefined);
});

test('the store keeps at most five snapshots, each with an 8 hex id, and gives one back once', () => {
  const w = world();
  const ids = Array.from({ length: 6 }, () => w.store.put(w.list()));
  for (const id of ids) assert.match(id, /^[0-9a-f]{8}$/);
  assert.equal(new Set(ids).size, 6);
  assert.match(w.store.take(ids[0]).refused, /unknown|no snapshot/i, 'the oldest was dropped');
  const taken = w.store.take(ids[5]);
  assert.equal(taken.snapshot.id, ids[5]);
  assert.deepEqual(taken.snapshot.items.map(item => item.kind), ['plan', 'stage', 'step', 'step']);
  assert.match(w.store.take(ids[5]).refused, /used/);
  assert.equal(w.store.running, false);
});

test('6: a ref does not depend on the content; a changed seal is changed, and a plan that was replaced is gone', async () => {
  const w = world();
  const before = w.list();
  w.state.runs[0].steps[1].model = 'opus';
  w.state.plan.jobs[0].brief = 'Add the health endpoint. Another way';
  const after = w.list();
  assert.deepEqual(after.items.map(item => item.ref), before.items.map(item => item.ref));
  assert.notEqual(after.items[0].seal, before.items[0].seal);
  assert.notEqual(after.items[2].seal, before.items[2].seal);
  assert.equal(after.items[3].seal, before.items[3].seal);

  // The model of a step changes between the list and the apply.
  const changed = world();
  const taken = changed.take();
  changed.state.runs[0].steps[1].model = 'opus';
  const result = await changed.go(taken.id, taken.list.items.map(item => item.ref));
  const byKind = result.results.map(item => [item.kind, item.state]);
  assert.deepEqual(byKind, [['plan', 'done'], ['stage', 'done'], ['step', 'changed'], ['step', 'done']]);
  assert.deepEqual(changed.calls.filter(call => call[0] === 'runStep'), [['runStep', 'r2']]);

  // A plan with a new id: the old ref is gone.
  const gone = world();
  const kept = gone.take();
  gone.state.plan = { ...gone.state.plan, id: 'p2' };
  const again = await gone.go(kept.id, kept.list.items.map(item => item.ref));
  assert.deepEqual(again.results.map(item => item.state), ['gone', 'done', 'done', 'done']);
  assert.ok(!gone.calls.some(call => call[0] === 'approve'));
  assert.equal(again.newSince.filter(item => item.kind === 'plan').length, 1, 'the new plan is new since the list');
});

test('6: two 8 hex refs that are equal make every ref of the list 16 hex; the same kind and subject twice refuses the list', () => {
  const sha = text => createHash('sha256').update(text).digest('hex');
  const clash = text => text.includes('r1#') ? `aaaaaaaa${'1'.repeat(56)}` : text.includes('r2#') ? `aaaaaaaa${'2'.repeat(56)}` : sha(text);
  const w = world();
  const list = pendingApprovals(w.read(), w.kinds, { hash: clash });
  assert.equal(list.items.length, 4);
  for (const item of list.items) assert.match(item.ref, new RegExp(`^${item.kind}:[0-9a-f]{16}$`));
  assert.equal(new Set(list.items.map(item => item.ref)).size, 4);
  assert.ok(list.items.some(item => item.ref.startsWith('step:aaaaaaaa1111')));
  assert.throws(() => pendingApprovals(w.read(), w.kinds, { hash: () => 'f'.repeat(64) }), /ref/i);
  const store = new ApproveSnapshots();
  assert.equal(store.take('ffffffff').refused !== undefined, true, 'no snapshot was kept for the refused list');
});

test('7: a step that is added after the list is not approved and is reported as new since', async () => {
  const w = world({ plan: undefined });
  w.kinds = ['plan', 'step', 'stage', 'merge'];
  const taken = w.take();
  w.state.runs.push(active('r9', [step('Implement', 'pending')]));
  const result = await w.go(taken.id, taken.list.items.map(item => item.ref));
  assert.deepEqual(result.newSince.map(item => item.kind), ['step']);
  assert.equal(result.summary.newSince, 1);
  assert.ok(!w.calls.some(call => call[0] === 'runStep' && call[1] === 'r9'));
  assert.match(result.text, /1 new item waits; list again to see it\./);
});

test('8: one failure stops nothing else; the message is cut and its secret hidden; a later item of the same run is skipped; nothing is undone', async () => {
  // The step that fails had begun (the worker's run is taken), so it is no longer waiting: failed, not refused.
  const w = world({ plan: undefined }, { runStep: id => {
    if (id !== 'r1') return;
    w.state.runs[0].steps[1].status = 'running';
    throw new Error(`Could not start token=abc123secret ${'x'.repeat(300)}`);
  } });
  const result = await w.all();
  assert.deepEqual(result.results.map(item => [item.kind, item.state]), [['stage', 'done'], ['step', 'failed'], ['step', 'done']]);
  const failed = result.results[1];
  assert.ok(!failed.message.includes('abc123secret'));
  assert.match(failed.message, /token=\*\*\*/);
  assert.ok(failed.message.length <= 200);
  assert.deepEqual(w.calls.map(call => call[0]), ['approveStage', 'runStep', 'runStep'], 'no undo call');
  assert.deepEqual([result.summary.approved, result.summary.started, result.summary.notApproved], [1, 1, 1]);

  // The plan of a workflow that fails: its stage waits for it, and is skipped.
  const linked = world({ workflow: { id: 'w1', brief: 'Readiness', version: 2, approved: ['1'], draft: 'Design', planId: 'p1' } }, { approve: () => { linked.state.plan = undefined; throw new Error('The plan could not be prepared.'); } });
  const done = await linked.all();
  assert.deepEqual(done.results.map(item => [item.kind, item.state]), [['plan', 'failed'], ['stage', 'skipped'], ['step', 'done'], ['step', 'done']]);
  assert.match(done.results[1].message, /skipped|earlier/i);
  assert.ok(!linked.calls.some(call => call[0] === 'approveStage'));
  assert.deepEqual(linked.audited.map(entry => [entry[1], entry[2]]), [['approve_all', true], ['approve_all_plan', false], ['approve_all_stage', false], ['approve_all_step', true], ['approve_all_step', true]]);
});

test('9: a plan approved in the batch starts none of its steps; its steps are new since the list', async () => {
  const w = world();
  const taken = w.take();
  const result = await w.go(taken.id, [taken.list.items[0].ref]);
  assert.deepEqual(result.results.map(item => [item.kind, item.state]), [['plan', 'done']]);
  assert.deepEqual(w.calls.map(call => call[0]), ['approve']);
  assert.ok(result.newSince.some(item => item.kind === 'step' && item.title.includes('Task n1')), 'the new run waits to be listed');
  assert.match(result.text, /Approved 1 plan\./);
});

test('10: the plan is approved with the setting\'s approver and the origin, and the stage and merge with the same origin', async () => {
  const w = world();
  w.kinds = ['plan', 'step', 'stage', 'merge'];
  const result = await w.all(undefined, { from: 'vscode', by: 'Linh', via: 'approve-all' });
  assert.ok(result.results.every(item => item.state === 'done'), JSON.stringify(result.results));
  const approve = w.calls.find(call => call[0] === 'approve');
  assert.deepEqual(approve, ['approve', 'p1', undefined, 'human', undefined, { from: 'vscode', by: 'Linh', via: 'approve-all' }]);
  const stage = w.calls.find(call => call[0] === 'approveStage');
  assert.deepEqual([stage[1], stage[2], stage[3]], ['w1', 1, w.state.workflow.approved.at(-1)]);
  assert.equal(stage[4].draft, stage[3]);
  assert.deepEqual(stage[5], { by: 'Linh', from: 'vscode', via: 'approve-all' });
  assert.deepEqual(w.calls.find(call => call[0] === 'merge'), ['merge', 'r4', 'Linh', { from: 'vscode', by: 'Linh', via: 'approve-all' }]);
});

test('11: a second batch while one runs is refused; an aborted call leaves the rest not started', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const w = world({}, { approve: () => gate });
  const first = w.take();
  const second = w.take();
  const running = w.go(first.id, first.list.items.map(item => item.ref));
  await ticks();
  assert.equal(w.store.running, true);
  const refused = await w.go(second.id, second.list.items.map(item => item.ref));
  assert.match(refused.refused, /another|running/i);
  assert.equal(w.calls.filter(call => call[0] === 'approve').length, 1);
  release();
  const done = await running;
  assert.ok(done.results.every(item => item.state === 'done'));
  assert.equal(w.store.running, false);

  const other = world({}, { approve: () => other.abort.abort() });
  other.abort = new AbortController();
  const taken = other.take();
  const outcome = await other.go(taken.id, taken.list.items.map(item => item.ref), asked, other.abort.signal);
  assert.deepEqual(outcome.results.map(item => [item.kind, item.state]), [['plan', 'done'], ['stage', 'notStarted'], ['step', 'notStarted'], ['step', 'notStarted']]);
  assert.deepEqual(other.calls.map(call => call[0]), ['approve']);
  assert.equal(other.audited.length, 5, 'one entry per ref, also for the ones not started');
  assert.equal(other.audited.at(-1)[3].state, 'notStarted');
});

test('13: with merge on, a passed run is an item; unchecked, failed and overridden runs are left out; a checkout that moved fails with its message', async () => {
  const w = world({ plan: undefined, workflow: undefined, runs: [
    finished('r4', { verify: verify(true) }), finished('r5'), finished('r6', { verify: verify(false) }),
    finished('r7', { override: { time: now - 100, action: 'merge', actions: ['merge'], state: 'unchecked', reasons: ['No verify command ran on this run.'] } })
  ] }, { merge: () => { throw new Error('The checkout moved to another branch. Nothing was merged.'); } });
  w.kinds = ['merge'];
  const list = w.list();
  assert.deepEqual(list.items.map(item => [item.kind, item.run]), [['merge', 'r4']]);
  assert.deepEqual(list.left.map(item => item.title.replace(/^.*“(.*)”.*$/, '$1')), ['Finished r5', 'Finished r6', 'Finished r7']);
  assert.ok(list.left.every(item => /not passed|check/.test(item.why)));
  assert.match(list.items[0].does, /^Merge “Finished r4”/);
  const result = await w.all();
  assert.deepEqual(result.results.map(item => [item.state, item.message]), [['failed', 'The checkout moved to another branch. Nothing was merged.']]);
  const ok = world({ plan: undefined, workflow: undefined, runs: [finished('r4', { verify: verify(true) })] });
  ok.kinds = ['merge'];
  const merged = await ok.all();
  assert.deepEqual(merged.results.map(item => [item.kind, item.state, item.message]), [['merge', 'done', 'Merged r4.']]);
  assert.match(merged.text, /Approved 1 merge\./);
});

test('14: a token in a brief or a draft is hidden in the text', () => {
  const w = world();
  w.state.plan.jobs[0].brief = 'Add the endpoint with token=abc123secret. Then more';
  w.state.workflow.draft = 'Design: use password=hunter2 for the probe.';
  const list = w.list();
  const text = batchText(list) + JSON.stringify(list);
  assert.ok(!text.includes('abc123secret') && !text.includes('hunter2'), text);
  assert.match(batchText(list), /token=\*\*\*/);
});

test('15: a list holds at most 20 items; the rest are named', () => {
  const runs = Array.from({ length: 25 }, (_, index) => active(`s${String(index).padStart(2, '0')}`, [step('Implement', 'pending')]));
  const w = world({ plan: undefined, workflow: undefined, runs, maxParallel: 50 });
  const list = w.list();
  assert.equal(list.items.length, 20);
  assert.ok(list.left.some(item => item.kind === 'step' && /^5 more steps$/.test(item.title)), JSON.stringify(list.left));
  assert.match(batchText(list), /5 more steps/);
  assert.match(batchText(list), /count 20, kinds step\.$/);
});

test('16: steps beyond the free run slots are left out; a slot taken after the read refuses the call with its message and queues nothing', async () => {
  const runs = Array.from({ length: 4 }, (_, index) => active(`s${index}`, [step('Implement', 'pending')]));
  const w = world({ plan: undefined, workflow: undefined, runs, working: 1 }, { runStep: id => { if (id === 's0') w.state.working++; } });
  const taken = w.take();
  assert.deepEqual(taken.list.items.map(item => item.run), ['s0', 's1']);
  const waits = taken.list.left.filter(item => /waits for a free run slot/.test(item.why));
  assert.equal(waits.length, 2);
  assert.match(waits[0].why, /1 of 3 working/);
  const result = await w.go(taken.id, taken.list.items.map(item => item.ref));
  assert.deepEqual(result.results.map(item => [item.state, item.message]).map(([state, message], index) => index ? [state, message] : [state, '']), [['done', ''], ['refused', requireFree]]);
  const count = w.calls.length;
  w.state.working = 0;
  await ticks();
  assert.equal(w.calls.length, count, 'nothing is queued for a free slot');
});

test('17: a step that is done says started and running, and is counted as started, not approved', async () => {
  const w = world({ plan: undefined, workflow: undefined });
  const result = await w.all();
  assert.deepEqual(result.results.map(item => item.state), ['done', 'done']);
  for (const item of result.results) {
    assert.match(item.message, /started/);
    assert.match(item.message, /running/);
  }
  assert.match(result.results[0].message, /^Step 2 of 2 \(Review\) of “Task r1” started; the worker is running\.$/);
  assert.deepEqual([result.summary.approved, result.summary.started, result.summary.notApproved, result.summary.newSince], [0, 2, 0, 0]);
  assert.equal(result.text, 'Started 2 steps; they are still running.');
});

test('18: a state that changes after the read and before the call is the method\'s last guard: the item is refused with its message, the others go on', async () => {
  const w = world({}, { approve: () => {
    w.state.plan.preflight = [{ level: 'stop', code: 'x', text: 'No git repository.' }];
    throw new Error('The setup check found a problem: No git repository.');
  } });
  const result = await w.all();
  assert.deepEqual(result.results.map(item => [item.kind, item.state]), [['plan', 'refused'], ['stage', 'done'], ['step', 'done'], ['step', 'done']]);
  assert.equal(result.results[0].message, 'The setup check found a problem: No git repository.');
  assert.match(result.text, /1 refused: “The setup check found a problem: No git repository\.”/);
});

test('an item whose rule no longer holds at the apply is refused with the rule\'s reason, and a kind removed from the setting is refused', async () => {
  const w = world();
  const taken = w.take();
  w.state.workflow.approved = ['1', '2', '3', '4', '5'];
  w.state.workflow.draft = taken.list.items[1].does;
  w.kinds = ['plan', 'stage'];
  const result = await w.go(taken.id, taken.list.items.map(item => item.ref));
  const states = result.results.map(item => [item.kind, item.state]);
  assert.deepEqual(states.filter(([kind]) => kind === 'step'), [['step', 'refused'], ['step', 'refused']]);
  assert.match(result.results.find(item => item.kind === 'step').message, /not enabled for approve-all/);
  assert.ok(!w.calls.some(call => call[0] === 'runStep'));
});

test('a count or kinds that do not match the refs refuse the whole call', async () => {
  const mismatch = async expect => {
    const w = world();
    const taken = w.take();
    const refs = taken.list.items.slice(0, 3).map(item => item.ref);
    const result = await w.go(taken.id, refs, asked, undefined, expect);
    assert.equal(typeof result.refused, 'string', JSON.stringify(expect));
    assert.equal(w.calls.length, 0);
    assert.equal(w.audited.length, 1);
    assert.equal(w.audited[0][2], false);
  };
  await mismatch({ count: 2, kinds: ['plan', 'stage', 'step'] });
  await mismatch({ count: 3, kinds: ['plan', 'stage'] });
  await mismatch({ count: 3, kinds: ['plan', 'stage', 'step', 'merge'] });
  await mismatch({ count: 3, kinds: ['plan'] });
  const w = world();
  const taken = w.take();
  const result = await w.go(taken.id, taken.list.items.slice(0, 3).map(item => item.ref), asked, undefined, { count: 3, kinds: ['step', 'plan', 'stage', 'plan'] });
  assert.equal(result.refused, undefined, 'the kinds are compared sorted and unique');
});

test('19: a batch of 3 refs writes exactly 4 entries, the first before any call; a whole refusal writes 1; no entry has more than 20 keys', async () => {
  const w = world({}, { approve: () => { w.beforeFirst ??= w.audited.length; } });
  const taken = w.take();
  const refs = taken.list.items.slice(0, 3).map(item => item.ref);
  const result = await w.go(taken.id, refs);
  assert.equal(w.beforeFirst, 1, 'approve_all was written before the first method call');
  assert.equal(w.audited.length, 4);
  assert.deepEqual(w.audited.map(entry => entry[1]), ['approve_all', 'approve_all_plan', 'approve_all_stage', 'approve_all_step']);
  assert.deepEqual(w.audited[0].slice(0, 3), ['mcp', 'approve_all', true]);
  assert.deepEqual(w.audited[0][3], { snapshot: taken.id, surface: 'mcp', count: 3, kinds: ['plan', 'stage', 'step'] });
  const [, plan, stage, stepEntry] = w.audited;
  assert.deepEqual(plan[3], { snapshot: taken.id, ref: refs[0], planId: 'p1', surface: 'mcp', via: 'approve-all', by: 'Lead', state: 'done' });
  assert.deepEqual(stage[3], { snapshot: taken.id, ref: refs[1], workflowId: 'w1', surface: 'mcp', via: 'approve-all', by: 'Lead', state: 'done' });
  assert.deepEqual(stepEntry[3], { snapshot: taken.id, ref: refs[2], runId: 'r1', surface: 'mcp', via: 'approve-all', by: 'Lead', state: 'done' });
  assert.ok(w.audited.every(entry => entry[2] === true && Object.keys(entry[3]).length <= 20));
  assert.ok(!w.audited.some(entry => entry[1] === 'squad_approve_all'));
  assert.equal(result.results.length, 3);

  // A failed item is on the record with ok false and the error.
  const failing = world({}, { runStep: () => { throw new Error('Could not start.'); } });
  await failing.all();
  const failedEntry = failing.audited.find(entry => entry[1] === 'approve_all_step');
  assert.deepEqual([failedEntry[2], failedEntry[3].state, failedEntry[4]], [false, 'refused', 'Could not start.'], 'a method that refused and left the step waiting');

  // Where the yes came from: the source of the entries follows the surface.
  for (const [from, source] of [['vscode', 'user'], ['web', 'web'], ['mcp', 'mcp']]) {
    const other = world({ plan: undefined, workflow: undefined, runs: [active('r2', [step('Implement', 'pending')])] });
    await other.all(undefined, { from, by: 'Linh', via: 'approve-all' });
    assert.deepEqual(other.audited.map(entry => entry[0]), [source, source]);
    assert.equal(other.audited[0][3].surface, from);
  }
  const decided = world({ plan: undefined, workflow: undefined, runs: [active('r2', [step('Implement', 'pending')])] });
  decided.deps.decision = 'd1d1d1d1d1d1d1d1';
  await decided.all(undefined, { from: 'web', by: 'web: Linh', via: 'approve-all' });
  assert.equal(decided.audited[0][3].decision, 'd1d1d1d1d1d1d1d1');
});

test('the text lists the items with their refs, the cost bound and what needs the reviewer, and ends with the line the call must match', () => {
  const w = world();
  w.state.teamRequests = 2;
  w.state.confirmations = 1;
  const taken = w.take();
  const text = batchText(taken.list);
  assert.match(text, new RegExp(`^Approve all\\? Snapshot ${taken.id}, valid for 10 minutes\\.\n1\\. plan:[0-9a-f]{8}  `));
  assert.match(text, /\n4\. step:[0-9a-f]{8}  Start step 1 of 1 \(Implement/);
  assert.match(text, /At most \$3\.50 per attempt for the steps above, before fix rounds\./);
  assert.match(text, /\nNeeds you \(not in this list\):\n- Step 1 of 1 \(Implement\) of “Task r3”: needs a typed answer\./);
  assert.match(text, /- 2 requests from teammates; 1 other confirmation\./);
  assert.match(text, /\nTo approve all: count 4, kinds plan, stage, step\.$/);
  const unlimited = world({ plan: undefined, workflow: undefined, runs: [active('r2', [step('Implement', 'pending')])] });
  const free = pendingApprovals({ ...unlimited.read(), defaultBudgetUsd: 0 }, ['step']);
  assert.match(free.items[0].does, /no limit/);
  assert.match(batchText(free), /no limit/);
});

test('executeOffer does what the button does: the origin goes to the plan, the stage and the merge', async () => {
  const w = world();
  w.kinds = ['plan', 'step', 'stage', 'merge'];
  const offers = observeOffers({ ...w.read(), kinds: ['plan', 'step', 'stage', 'merge'] });
  const origin = { from: 'web', by: 'web: Linh' };
  const text = await executeOffer(w.squad, offers.find(offer => offer.kind === 'plan'), origin, 'Linh');
  assert.equal(text, 'Its run is ready on the Squad Board.');
  assert.deepEqual(w.calls[0], ['approve', 'p1', undefined, 'human', undefined, origin]);
  assert.equal(await executeOffer(w.squad, offers.find(offer => offer.kind === 'step'), origin, 'Linh'), 'Review is working.');
  assert.equal(await executeOffer(w.squad, offers.find(offer => offer.kind === 'stage'), origin, 'Linh'), 'The stage is approved.');
  assert.deepEqual(w.calls.find(call => call[0] === 'approveStage').at(-1), { by: 'web: Linh', from: 'web' });
  assert.equal(await executeOffer(w.squad, offers.find(offer => offer.kind === 'merge' && offer.run === 'r4'), origin, 'Linh'), 'Merged r4.');
  assert.deepEqual(w.calls.find(call => call[0] === 'merge'), ['merge', 'r4', 'Linh', origin]);
  await assert.rejects(executeOffer({ snapshot: () => ({ runs: [] }) }, offers.find(offer => offer.kind === 'merge'), origin, 'Linh'), /Open the Squad view/);
});

const world1 = (change, hooks) => world({ plan: undefined, workflow: undefined, ...change }, hooks);

test('a merge that is not a plain Merge when the call is made is refused: no apply, no override, and the audit stays at 1 + N', async () => {
  const w = world1({ runs: [finished('r4', { verify: verify(true) })] }, { merge: () => { w.state.mergeLabel = 'Merge Anyway'; } });
  w.kinds = ['merge'];
  const result = await w.all();
  assert.deepEqual(result.results.map(item => [item.state, item.message]), [['refused', 'This run is not checked any more, and a batch never merges anyway. Nothing was merged.']]);
  assert.ok(!w.calls.some(call => call[0] === 'apply'), 'the plan was not applied');
  assert.equal(w.audited.length, 2);
  assert.deepEqual(w.audited.map(entry => entry[1]), ['approve_all', 'approve_all_merge']);
});

test('a stage that is no longer the one shown, or became Release, is not approved', async () => {
  // The workflow moves on while an earlier item runs: after the read, so the stage itself says so.
  const hooked = world({ runs: [] }, { approve: () => { hooked.state.workflow.approved.push('Design'); hooked.state.workflow.draft = 'Plan draft'; } });
  const one = hooked.take();
  const result = await hooked.go(one.id, one.list.items.map(item => item.ref));
  assert.deepEqual(result.results.map(item => [item.kind, item.state]), [['plan', 'done'], ['stage', 'gone']], 'the stage of the list is no longer the current one');
  assert.ok(!hooked.calls.some(call => call[0] === 'approveStage'));

  const release = world({ runs: [] }, { approve: () => { release.state.workflow.approved = ['1', '2', '3', '4', '5']; release.state.workflow.draft = '- Added a probe.'; } });
  const two = release.take();
  const outcome = await release.go(two.id, two.list.items.map(item => item.ref));
  assert.equal(outcome.results.find(item => item.kind === 'stage').state, 'gone', 'the stage that is current now is the Release one, which was not listed');
  assert.ok(!release.calls.some(call => call[0] === 'approveStage'));

  // Before the call, the stage is read once more: a draft that changes after the first read is `changed` too.
  const late = world({ plan: undefined, runs: [] });
  let reads = 0;
  const inner = late.deps.read;
  late.deps.read = () => { if (++reads === 2) late.state.workflow.draft = 'Another draft.'; return inner(); };
  const three = late.take();
  reads = 0;
  const done = await late.go(three.id, three.list.items.map(item => item.ref));
  assert.equal(done.results[0].state, 'changed');
  assert.equal(late.calls.length, 0);

  // Turned Release before the list is applied: that stage was not listed, so the listed one is gone and nothing is approved.
  const turned = world({ plan: undefined, runs: [] });
  const four = turned.take();
  turned.state.workflow.approved = ['1', '2', '3', '4', '5'];
  turned.state.workflow.draft = '- Added a probe.';
  const last = await turned.go(four.id, four.list.items.map(item => item.ref));
  assert.deepEqual(last.results.map(item => item.state), ['gone']);
  assert.equal(turned.calls.length, 0);
});

test('a plan that gets a stop finding after the list is changed and not approved', async () => {
  const w = world({ runs: [], workflow: undefined });
  const taken = w.take();
  w.state.plan.preflight = [{ level: 'stop', code: 'x', text: 'No git repository.' }];
  const result = await w.go(taken.id, taken.list.items.map(item => item.ref));
  assert.deepEqual(result.results.map(item => item.state), ['changed']);
  assert.equal(w.calls.length, 0);
});

test('a step that loses its free run slot by the rule between the list and the apply is refused with the rule', async () => {
  const runs = Array.from({ length: 2 }, (_, index) => active(`s${index}`, [step('Implement', 'pending')]));
  const w = world1({ runs, working: 1 });
  const taken = w.take();
  assert.equal(taken.list.items.length, 2);
  w.state.working = 2;
  const result = await w.go(taken.id, taken.list.items.map(item => item.ref));
  assert.deepEqual(result.results.map(item => item.state), ['done', 'refused']);
  assert.match(result.results[1].message, /waits for a free run slot/);
  assert.deepEqual(w.calls.map(call => call[1]), ['s0']);
});

test('8: after an item of a run is refused or fails, a later item of the same run is skipped', async () => {
  // Two records of one run id, each with its own pending step: two items of one run.
  const runs = [active('r1', [step('Implement', 'pending')]), active('r1', [step('Implement', 'done'), step('Review', 'pending')])];
  const w = world1({ runs }, { runStep: () => { throw new Error('The run is busy.'); } });
  const result = await w.all();
  assert.deepEqual(result.results.map(item => item.state), ['refused', 'skipped']);
  assert.equal(w.calls.filter(call => call[0] === 'runStep').length, 1);
});

test('7: a merge that appears after the list is not approved and is new since', async () => {
  const w = world1({ runs: [active('r2', [step('Implement', 'pending')])] });
  w.kinds = ['step', 'merge'];
  const taken = w.take();
  w.state.runs.push(finished('r4', { verify: verify(true) }));
  const result = await w.go(taken.id, taken.list.items.map(item => item.ref));
  assert.deepEqual(result.newSince.map(item => item.kind), ['merge']);
  assert.ok(!w.calls.some(call => call[0] === 'merge'));
});

test('push and deploy are never kinds of a list', () => {
  const w = world();
  for (const kinds of [['push'], ['deploy'], ['push', 'deploy']]) {
    const list = w.list(kinds);
    assert.deepEqual([list.off, list.items.length], [true, 0], kinds.join());
  }
  assert.deepEqual(w.list(['push', 'plan']).items.map(item => item.kind), ['plan']);
});

test('the results follow plan, stage, step, merge whatever order the refs come in', async () => {
  const w = world();
  w.kinds = ['plan', 'step', 'stage', 'merge'];
  const taken = w.take();
  const refs = taken.list.items.map(item => item.ref).reverse();
  const result = await w.go(taken.id, refs);
  assert.deepEqual(result.results.map(item => item.kind), ['plan', 'stage', 'step', 'step', 'merge']);
  assert.deepEqual(w.calls.map(call => call[0]), ['approve', 'approveStage', 'runStep', 'runStep', 'merge', 'apply']);
});

test('a method that refused leaves the item there: refused; a plan that was consumed before it threw: failed', async () => {
  const busy = world({ runs: [], workflow: undefined }, { approve: () => { throw new Error('Wait for the current run or stop it first.'); } });
  const one = await busy.all();
  assert.deepEqual(one.results.map(item => [item.state, item.message]), [['refused', 'Wait for the current run or stop it first.']]);
  const consumed = world({ runs: [], workflow: undefined }, { approve: () => { consumed.state.plan = undefined; throw new Error('The run could not be prepared.'); } });
  assert.deepEqual((await consumed.all()).results.map(item => item.state), ['failed']);
});

test('a whole refusal cleans its reason: a secret in a ref is hidden and the reason is cut to 200 characters, in the text and the audit entry', async () => {
  const w = world();
  const taken = w.take();
  const result = await w.go(taken.id, [`token=abc123secret${'x'.repeat(300)}`]);
  for (const text of [result.refused, result.text, w.audited[0][4]]) {
    assert.ok(!text.includes('abc123secret'), text);
    assert.ok(text.length <= 200);
  }
  const named = world();
  const again = await named.go('token=abc123secret', ['x']);
  assert.ok(!JSON.stringify(named.audited).includes('abc123secret'));
  assert.ok(again.refused);
  const twice = world();
  const kept = twice.take();
  const ref = kept.list.items[0].ref;
  assert.ok((await twice.go(kept.id, [ref, ref])).refused.length <= 200);
});

test('an audit log that fails in the middle keeps the results so far and starts nothing more', async () => {
  const w = world1({ runs: Array.from({ length: 3 }, (_, index) => active(`s${index}`, [step('Implement', 'pending')])) });
  let written = 0;
  w.deps.audit = { record: async (...args) => { if (++written === 3) throw new Error('disk full'); w.audited.push(args); } };
  const result = await w.all();
  assert.deepEqual(result.results.map(item => item.state), ['done', 'done', 'notStarted']);
  assert.match(result.error, /disk full/);
  assert.match(result.text, /audit log could not be written/);
  assert.deepEqual(w.calls.map(call => call[1]), ['s0', 's1'], 'the third step was not started');
  assert.equal(w.store.running, false);
});

test('executeOffer, for a batch, refuses a stage that is not the one offered and a Release stage', async () => {
  const { BatchChanged, BatchRefusal } = require('../dist/squad-approve-all.js');
  const w = world({ runs: [], plan: undefined });
  const offer = observeOffers({ ...w.read(), kinds: ['stage'] })[0];
  w.state.workflow.approved.push('Design');
  w.state.workflow.draft = 'Next';
  await assert.rejects(executeOffer(w.squad, offer, asked, 'Lead'), BatchChanged);
  const release = world({ runs: [], plan: undefined, workflow: { id: 'w1', brief: 'B', version: 2, approved: ['1', '2', '3', '4', '5'], draft: '- Added.' } });
  const shown = observeOffers({ ...release.read(), kinds: ['stage'] })[0];
  await assert.rejects(executeOffer(release.squad, shown, asked, 'Lead'), BatchRefusal);
  assert.equal(release.calls.length + w.calls.length, 0);
});

test('a step shows its effort, and the default budget is part of its seal', () => {
  const w = world1({ runs: [active('r2', [step('Implement', 'pending', { effort: 'high' })])] });
  const list = w.list();
  assert.match(list.items[0].does, /\(Implement, default model, effort high\)/);
  const other = pendingApprovals({ ...w.read(), defaultBudgetUsd: 9 }, ['step']);
  assert.notEqual(other.items[0].seal, list.items[0].seal);
  assert.equal(other.items[0].ref, list.items[0].ref);
});

test('the confirm hook is asked after every whole-call check and before anything is written; a no or a failure refuses with one entry', async () => {
  const asks = [];
  const w = world();
  w.deps.confirm = (items, snapshot) => { asks.push([items.map(item => item.kind), snapshot.id]); return true; };
  // A refused call asks nobody.
  const { list, id } = w.take();
  const refs = list.items.map(item => item.ref);
  await w.go(id, [...refs, 'merge:00000000']);
  await w.go('00000000', refs);
  assert.deepEqual(asks, []);
  assert.equal(w.audited.length, 2);
  // A mismatch of count is a whole-call check too.
  const mismatched = w.take();
  await w.go(mismatched.id, mismatched.list.items.map(item => item.ref), asked, undefined, { count: 1 });
  assert.deepEqual(asks, []);
  // A yes is asked once with the items the call names, before the intent is written.
  const yes = w.take();
  w.deps.audit = { record: (...args) => { w.audited.push([asks.length, ...args]); return Promise.resolve(); } };
  w.audited.length = 0;
  const done = await w.go(yes.id, yes.list.items.map(item => item.ref));
  assert.deepEqual(asks, [[['plan', 'stage', 'step', 'step'], yes.id]]);
  assert.equal(w.audited[0][0], 1, 'the entry is written after the yes');
  assert.equal(done.summary.approved + done.summary.started, 4);

  for (const answer of [() => false, () => { throw new Error('no window'); }]) {
    const n = world();
    n.deps.confirm = answer;
    const result = await n.all();
    assert.ok(result.refused);
    assert.deepEqual(n.calls, []);
    assert.deepEqual(n.audited.map(entry => [entry[1], entry[2]]), [['approve_all', false]]);
    assert.equal(n.store.running, false, 'the batch lock is released');
  }
});

test('offerSourceOf builds from the snapshot it is given and reads the squad no second time', () => {
  const { offerSourceOf } = require('../dist/squad-approve-all.js');
  let reads = 0;
  const first = { runs: [{ id: 'a' }], busyRuns: [], workflow: undefined, plan: undefined, approver: 'human' };
  const squad = { snapshot: () => { reads++; return { ...first, runs: [{ id: 'later' }] }; }, currentStep: () => 0 };
  const source = offerSourceOf(squad, first);
  assert.equal(reads, 0);
  assert.deepEqual(source.runs, [{ id: 'a' }]);
  assert.equal(offerSourceOf(squad).runs[0].id, 'later');
  assert.equal(reads, 1);
});

test('while a batch waits for its yes, another is refused', async () => {
  const w = world();
  let release;
  w.deps.confirm = () => new Promise(resolve => { release = resolve; });
  const one = w.take(), two = w.take();
  const first = w.go(one.id, one.list.items.map(item => item.ref));
  await ticks();
  const second = await w.go(two.id, two.list.items.map(item => item.ref));
  assert.match(second.refused, /Another approve-all is running/);
  release(true);
  assert.equal((await first).refused, undefined);
});
