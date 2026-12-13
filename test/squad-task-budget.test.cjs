const assert = require('node:assert/strict');
const Module = require('node:module');
const { test } = require('node:test');
const { Accounts } = require('../dist/accounts.js');
const { SquadChat } = require('../dist/squad-chat.js');
const { SquadStore } = require('../dist/squad.js');
const { preflight } = require('../dist/squad-preflight.js');

const roleNames = ['Lead', 'Implement', 'Review', 'Tests'];
const idOf = index => `claude:0000000${index}-0000-0000-0000-000000000000`;
const memento = () => {
  const values = new Map();
  return { get: key => values.get(key), update: async (key, value) => values.set(key, value) };
};
const report = output => JSON.stringify({ type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.1, num_turns: 2, structured_output: output, session_id: 's' });

/** A Squad with a Claude Code account per role and a Codex one; `global` is xdevAi.squad.workerBudgetUsd, `cap` the task cap. */
async function squadWith({ global = 1, cap, pool } = {}) {
  const storage = memento();
  const secrets = new Map();
  const accounts = new Accounts({ get: async key => secrets.get(key), store: async (key, value) => secrets.set(key, value) });
  const seats = new SquadStore(storage);
  const profiles = [
    ...roleNames.map((role, index) => ({ provider: 'claude', name: `${role} account`, configDir: `/profiles/claude/0000000${index}-0000-0000-0000-000000000000` })),
    { provider: 'codex', name: 'Codex one', configDir: '/profiles/codex/11111111-0000-0000-0000-000000000000' }
  ];
  for (const [index, role] of roleNames.entries()) await seats.save(role, { account: idOf(index), brief: '', status: 'Ready', blocker: '' });
  const runs = [];
  const host = {
    profiles: async () => profiles, executable: async () => '/bin/claude', folder: () => '/repo',
    settings: () => ({ model: 'sonnet', budgetUsd: global, allowedCommands: [], timeoutMs: 60_000 }),
    ...(cap === undefined && !pool ? {} : { options: () => ({ ...(cap === undefined ? {} : { taskBudgetMaxUsd: cap }), ...(pool ? { accountPool: 'roundRobin', poolAccounts: pool } : {}) }) }),
    run: async request => {
      runs.push(request);
      return report({ status: 'done', summary: `${request.role} finished`, files_changed: [], tests: '', memory: [] });
    },
    worktrees: {
      async create(folder, id) { return { repo: folder, path: `${folder}/.wt/${id.slice(0, 8)}`, branch: `xdev/squad/${id.slice(0, 8)}`, base: 'base0' }; },
      async commit() { return { commit: 'c0ffee', stat: '', files: 1 }; },
      async remove() {}, async changedFiles() { return []; }, async changes() { return []; }, async discard() {}
    }
  };
  return { chat: new SquadChat(storage, accounts, seats, () => {}, host), accounts, profiles, runs };
}

function tools(t, made) {
  const originalLoad = Module._load;
  t.mock.method(Module, '_load', function (name, ...args) {
    return name === 'vscode' ? { window: { showWarningMessage: async () => undefined } } : originalLoad.call(this, name, ...args);
  });
  const { xdevMcpTools } = require('../dist/mcp.js');
  const list = xdevMcpTools(made.chat, made.accounts, { list: async () => made.profiles }, { level: () => 'off', squadLevel: () => 'run', confirm: async () => false });
  const signal = new AbortController().signal;
  return async (name, args = {}) => JSON.parse(JSON.stringify(await list.find(tool => tool.name === `xdev_${name}`).run(args, signal)));
}
const submit = (call, tasks) => call('squad_submit_plan', { request: 'Rename a helper', summary: 'One step', tasks });

test('a lead gives a task its own budget; a value outside 0.05 to the cap, not a number, or on a Codex account is refused', async t => {
  const made = await squadWith();
  const call = tools(t, made);
  await assert.rejects(submit(call, [{ role: 'Implement', brief: 'x', budgetUsd: 0.01 }]), /Task 1: .*0\.05 to 5/);
  await assert.rejects(submit(call, [{ role: 'Implement', brief: 'x', budgetUsd: 'x' }]), /Task 1: .*number.*0\.05 to 5/);
  await assert.rejects(submit(call, [{ role: 'Implement', brief: 'x' }, { role: 'Review', brief: 'y', budgetUsd: 6 }]), /Task 2: .*6.*0\.05 to 5.*xdevAi\.squad\.taskBudgetMaxUsd/);
  await assert.rejects(submit(call, [{ role: 'Implement', brief: 'x', account: 'Codex one', budgetUsd: 2 }]), /Task 1: .*Codex account.*no cost/);
  assert.ok(!made.chat.snapshot().plan, 'nothing was saved');
  const { plan } = await submit(call, [{ role: 'Implement', brief: 'Rename it', budgetUsd: 2 }, { role: 'Review', brief: 'Look' }]);
  assert.deepEqual(plan.tasks.map(task => task.budgetUsd ?? null), [2, null]);
  assert.deepEqual(made.chat.snapshot().plan.jobs.map(job => job.budgetUsd ?? null), [2, null], 'the job keeps it');
});

test('the cap is the setting taskBudgetMaxUsd, and a task may ask for exactly the cap', async t => {
  const made = await squadWith({ cap: 10 });
  const call = tools(t, made);
  await assert.rejects(submit(call, [{ role: 'Implement', brief: 'x', budgetUsd: 11 }]), /0\.05 to 10/);
  const { plan } = await submit(call, [{ role: 'Implement', brief: 'x', budgetUsd: 10 }, { role: 'Review', brief: 'y', budgetUsd: 0.05 }]);
  assert.deepEqual(made.chat.snapshot().plan.jobs.map(job => job.budgetUsd), [10, 0.05]);
  assert.ok(plan.id);
});

test('a step gets the budget of its task, else the global one: the cap limits a task\'s value only', async t => {
  const cases = [
    { global: 8, cap: 5, task: undefined, expected: 8 },
    { global: 1, cap: 5, task: 3, expected: 3 },
    { global: 0, cap: 5, task: 2, expected: 2 },
    { global: 0, cap: 5, task: undefined, expected: 0 },
    { global: 3, cap: 5, task: 1, expected: 1 }
  ];
  for (const { global, cap, task, expected } of cases) {
    const made = await squadWith({ global, cap });
    const call = tools(t, made);
    const { plan } = await submit(call, [{ role: 'Implement', brief: 'Rename it', ...(task === undefined ? {} : { budgetUsd: task }) }]);
    const { run } = await call('squad_approve_plan', { planId: plan.id });
    assert.equal(run.steps[0].budgetUsd ?? null, task ?? null, 'the step carries the task value');
    await call('squad_run_step', { runId: run.id });
    assert.equal(made.runs.find(request => request.mode === 'work').settings.budgetUsd, expected, JSON.stringify({ global, task }));
    t.mock.restoreAll();
  }
});

test('the plan view and the preflight note show each task budget and the sum per attempt; an older plan has none', async t => {
  const made = await squadWith({ global: 1 });
  const call = tools(t, made);
  const { plan } = await submit(call, [{ role: 'Implement', brief: 'a', budgetUsd: 3 }, { role: 'Tests', brief: 'b' }, { role: 'Review', brief: 'c', budgetUsd: 2 }]);
  assert.deepEqual(plan.tasks.map(task => [task.budgetUsd ?? null, task.budget]), [[3, '$3.00 per attempt'], [null, 'default $1.00 per attempt'], [2, '$2.00 per attempt']]);
  const snapshot = made.chat.snapshot().plan;
  assert.equal(snapshot.budgetDefaultUsd, 1, 'the card shows "default $1.00" from this');
  // The note: the per-attempt sum over Claude Code tasks, with each task that asked for its own.
  const tasks = [
    { role: 'Implement', account: 'a', task: 1, budgetUsd: 3, ownBudget: true }, { role: 'Tests', account: 'a', task: 2, budgetUsd: 1 }, { role: 'Review', account: 'b', task: 3, budgetUsd: 2, ownBudget: true }
  ];
  const [note] = preflight({ tasks, repos: {} });
  assert.deepEqual([note.level, note.code], ['note', 'budget']);
  assert.equal(note.text, 'Task 1 may spend up to $3.00 per attempt, task 3 up to $2.00; the plan up to $6.00 in all.');
  assert.deepEqual(preflight({ tasks: tasks.map(task => ({ ...task, ownBudget: false })), repos: {} }), [], 'no note when no task asked for its own');
  assert.match(preflight({ tasks: [{ role: 'Implement', task: 1, budgetUsd: 2, ownBudget: true }, { role: 'Tests', task: 2, budgetUsd: 0 }], repos: {} })[0].text, /the plan up to \$2\.00 in all, not counting tasks with no limit\.$/);
  // A plan saved before this change has no budget on its jobs and still loads.
  const { jobs } = made.chat.snapshot().plan;
  assert.ok(jobs.length === 3);
  const old = await squadWith();
  const oldCall = tools(t, old);
  const saved = await submit(oldCall, [{ role: 'Implement', brief: 'a' }]);
  assert.deepEqual(saved.plan.tasks.map(task => task.budgetUsd ?? null), [null]);
});

test('with a mixed account pool a budget is checked against the account the task is given, not the first one of the pool', async t => {
  const mixed = ['Implement account', 'Codex one'];
  // Round robin: task 1 gets the Claude Code account and task 2 the Codex one.
  const first = tools(t, await squadWith({ pool: mixed }));
  const accepted = await submit(first, [{ role: 'Implement', brief: 'a', budgetUsd: 2 }, { role: 'Tests', brief: 'b' }]);
  assert.deepEqual(accepted.plan.tasks.map(task => [task.account, task.budgetUsd ?? null]), [['Implement account', 2], ['Codex one', null]]);
  t.mock.restoreAll();
  const second = tools(t, await squadWith({ pool: mixed }));
  await assert.rejects(submit(second, [{ role: 'Implement', brief: 'a' }, { role: 'Tests', brief: 'b', budgetUsd: 2 }]), /Task 2: .*Codex account.*no cost/);
  t.mock.restoreAll();
  // A pool of Codex accounts only refuses it too; a pool of Claude Code accounts only accepts it.
  const codexOnly = tools(t, await squadWith({ pool: ['Codex one'] }));
  await assert.rejects(submit(codexOnly, [{ role: 'Implement', brief: 'a', budgetUsd: 2 }]), /Task 1: .*Codex account/);
  t.mock.restoreAll();
  const claudeOnly = tools(t, await squadWith({ pool: ['Implement account', 'Review account'] }));
  const done = await submit(claudeOnly, [{ role: 'Implement', brief: 'a', budgetUsd: 2 }, { role: 'Tests', brief: 'b', budgetUsd: 1 }]);
  assert.deepEqual(done.plan.tasks.map(task => task.budgetUsd), [2, 1]);
});
