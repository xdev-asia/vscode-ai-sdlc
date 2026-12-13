// Stray files: a worker that edits files is told to remove its temporary files, and a step that ends done with untracked
// files nobody reported says so in the chat and in the AI review's evidence (`unreported_files`).
const assert = require('node:assert/strict');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setImmediate: tick } = require('node:timers/promises');
const { test } = require('node:test');
const { Accounts } = require('../dist/accounts.js');
const { SquadChat } = require('../dist/squad-chat.js');
const { SquadStore } = require('../dist/squad.js');
const { workerInstructions } = require('../dist/squad-prompts.js');

const roleNames = ['Lead', 'Implement', 'Review', 'Tests'];

function memento() {
  const values = new Map();
  return { values, get: key => values.get(key), update: async (key, value) => values.set(key, value) };
}

const report = (output, extra = {}) => JSON.stringify({ type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.1, num_turns: 2, structured_output: output, ...extra });

/** `untracked` is the list the stand-in worktree shows; the worker may change it while it runs. */
async function strayRun(t, { untracked = [], worker, tasks = [{ role: 'Implement', brief: 'Build it' }, { role: 'Review', brief: 'Review it' }] } = {}) {
  const folder = await mkdtemp(join(tmpdir(), 'xdev-stray-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const storage = memento();
  const secrets = new Map();
  const accounts = new Accounts({ get: async key => secrets.get(key), store: async (key, value) => secrets.set(key, value) });
  const squad = new SquadStore(storage);
  const profiles = roleNames.map((role, index) => ({ provider: 'claude', name: `${role} account`, configDir: `/profiles/claude/0000000${index}-0000-0000-0000-000000000000` }));
  for (const [index, role] of roleNames.entries()) {
    await squad.save(role, { account: `claude:0000000${index}-0000-0000-0000-000000000000`, brief: '', status: 'Ready', blocker: '' });
  }
  const files = { untracked: [...untracked] };
  const runs = [];
  const host = {
    profiles: async () => profiles,
    executable: async () => '/bin/claude',
    folder: () => folder,
    settings: () => ({ budgetUsd: 1, allowedCommands: ['npm test'], timeoutMs: 60_000 }),
    run: async request => {
      runs.push(request);
      if (request.mode === 'plan') return report({ reply: 'Go', tasks });
      if (request.mode === 'gate') return report({ verdict: 'pass', reason: 'ok' }, { total_cost_usd: 0.01 });
      return worker(request, files);
    },
    worktrees: {
      async create(repo, id) { return { repo, path: folder, branch: `xdev/squad/${id.slice(0, 8)}`, base: 'base0' }; },
      async commit() { return { commit: 'c0ffee', stat: ' a.ts | 2 +-', files: 1 }; },
      async remove() {},
      async changedFiles() { return ['src/x.ts']; },
      async changes() { return [{ path: 'src/x.ts', status: 'modified', added: 1, removed: 0, binary: false, patch: '@@ -1 +1 @@\n-a\n+b' }]; },
      async untracked() { return [...files.untracked]; }
    },
    prepare: async () => undefined,
    options: () => ({})
  };
  const chat = new SquadChat(storage, accounts, squad, () => {}, host);
  await chat.send('Build a feature');
  const end = Date.now() + 1_000;
  while (chat.snapshot().busy) {
    assert.ok(Date.now() < end, 'Chat did not settle');
    await tick();
  }
  await (await chat.approve(chat.snapshot().plan.id, undefined, 'ai+human')).finished;
  const runId = chat.snapshot().runs[0].id;
  return { chat, runId, runs, files, runOnce: async () => (await chat.runStep(runId)).finished, step: (index = 0) => chat.run(runId).steps[index] };
}

const done = (reported = ['src/x.ts']) => report({ status: 'done', summary: 'Built it', files_changed: reported, tests: '', memory: [] }, { session_id: 's1' });
const lines = entries => entries.filter(entry => entry.author === 'Squad' && /not in the worker's report/.test(entry.text));

test('a role that edits files is told to remove its temporary files', () => {
  for (const role of ['Implement', 'Tests']) assert.match(workerInstructions[role], /remove any temporary file you created/i);
  assert.doesNotMatch(workerInstructions.Review, /temporary file/);
});

test('a file the worker left and did not report is named in the chat and in the review evidence', async t => {
  const { runs, runOnce, step } = await strayRun(t, { worker: (request, files) => { files.untracked.push('a.log'); return done(); } });
  const entries = await runOnce();
  const found = lines(entries);
  assert.equal(found.length, 1);
  assert.match(found[0].text, /a\.log/);
  assert.deepEqual(step().unreported, ['a.log']);
  const gate = runs.find(item => item.mode === 'gate');
  assert.deepEqual(JSON.parse(gate.prompt).unreported_files, ['a.log']);
  assert.match(gate.system, /unreported_files/);
});

test('a file that was untracked before the step, or that the worker reported, is not named', async t => {
  const { runs, runOnce, step } = await strayRun(t, {
    untracked: ['old.log'], worker: (request, files) => { files.untracked.push('src/new.ts'); return done(['src/x.ts', 'src/new.ts']); }
  });
  const entries = await runOnce();
  assert.equal(lines(entries).length, 0);
  assert.equal(step().unreported, undefined);
  assert.equal(JSON.parse(runs.find(item => item.mode === 'gate').prompt).unreported_files, undefined);
});

test('at most 10 files are named in the chat line', async t => {
  const { runOnce, step } = await strayRun(t, { worker: (request, files) => { for (let i = 0; i < 12; i++) files.untracked.push(`tmp${String(i).padStart(2, '0')}.log`); return done(); } });
  const [line] = lines(await runOnce());
  assert.equal((line.text.match(/tmp\d\d\.log/g) ?? []).length, 10);
  assert.match(line.text, /2 more/);
  assert.equal(step().unreported.length, 12);
});

test('a step that leaves no untracked file says nothing', async t => {
  const { runOnce, step } = await strayRun(t, { worker: () => done() });
  assert.equal(lines(await runOnce()).length, 0);
  assert.equal(step().unreported, undefined);
});
