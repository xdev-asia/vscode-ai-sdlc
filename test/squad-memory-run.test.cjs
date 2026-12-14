const assert = require('node:assert/strict');
const { setImmediate: tick } = require('node:timers/promises');
const { test } = require('node:test');
const { Accounts } = require('../dist/accounts.js');
const { SquadChat } = require('../dist/squad-chat.js');
const { SquadStore } = require('../dist/squad.js');

const roleNames = ['Lead', 'Implement', 'Review', 'Tests'];
const report = output => JSON.stringify({ type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.1, num_turns: 2, structured_output: output });

async function settle(chat) {
  const end = Date.now() + 2_000;
  while (chat.snapshot().busy) {
    assert.ok(Date.now() < end, 'Chat did not settle');
    await tick();
  }
}

test('with memorySelection relevant a step gets notes for its repository, role, brief and earlier files, and writes notes scoped to them', async () => {
  const values = new Map();
  const storage = { get: key => values.get(key), update: async (key, value) => values.set(key, value) };
  const secrets = new Map();
  const accounts = new Accounts({ get: async key => secrets.get(key), store: async (key, value) => secrets.set(key, value) });
  const squad = new SquadStore(storage);
  const profiles = roleNames.map((role, index) => ({ provider: 'claude', name: `${role} account`, configDir: `/profiles/claude/0000000${index}-0000-0000-0000-000000000000` }));
  for (const [index, role] of roleNames.entries()) await squad.save(role, { account: `claude:0000000${index}-0000-0000-0000-000000000000`, brief: '', status: 'Ready', blocker: '' });
  const runs = [];
  const worktrees = {
    async create(folder, id, label) { return { repo: folder, path: `${folder}/.wt/${id.slice(0, 8)}${label ? `/${label}` : ''}`, branch: `xdev/squad/${id.slice(0, 8)}`, base: 'base0' }; },
    async commit() { return { commit: 'c0ffee', stat: ' a.ts | 2 +-', files: 1 }; },
    async remove() {},
    async changedFiles() { return ['lib/review/seen.ts']; },
    async changes() { return []; },
    async discard() {}
  };
  const host = {
    profiles: async () => profiles, executable: async () => '/bin/claude', folder: () => '/repo',
    settings: () => ({ budgetUsd: 1, allowedCommands: ['npm test'], timeoutMs: 60_000 }),
    options: () => ({ memorySelection: 'relevant', memoryChars: 3_000 }),
    repositories: async () => ['api', 'web'],
    run: async request => {
      runs.push(request);
      if (request.mode === 'plan') {
        return report({ reply: 'Plan', tasks: [
          { role: 'Implement', brief: 'Fix the tax rounding', repo: 'api' },
          { role: 'Implement', brief: 'Show bills', repo: 'web' },
          { role: 'Review', brief: 'Review the tax rounding', repo: 'api' }
        ] });
      }
      const tax = request.role === 'Implement' && /tax/.test(request.prompt);
      return report({
        status: 'done', summary: `${request.role} done`, files_changed: tax ? ['src/billing/tax.ts', 'src/billing/round.ts'] : [], tests: '',
        memory: tax ? ['Taxes round per line'] : request.role === 'Review' ? ['Reviewed fact'] : []
      });
    },
    worktrees, prepare: async () => {}
  };
  const chat = new SquadChat(storage, accounts, squad, () => {}, host);
  await chat.memory.add(['Web only fact'], 'You', { repo: 'web' });
  await chat.memory.add(['Api only fact'], 'You', { repo: 'api' });
  await chat.memory.add(['Review only fact'], 'You');
  await chat.memory.edit(chat.memory.read()[0].id, { roles: ['Review'], pinned: true });
  const queries = [];
  const memoryFor = chat.memoryFor.bind(chat);
  chat.memoryFor = query => { queries.push(query); return memoryFor(query); };

  await chat.send('Bills end to end');
  await settle(chat);
  await (await chat.approve(chat.snapshot().plan.id)).finished;
  const [run] = chat.snapshot().runs;
  for (let step = 0; step < 3; step++) await (await chat.runStep(run.id)).finished;

  const stepQueries = queries.filter(query => query.role !== 'Lead');
  const byBrief = brief => stepQueries.find(query => query.task === brief);
  assert.deepEqual(byBrief('Fix the tax rounding'), { repo: 'api', role: 'Implement', task: 'Fix the tax rounding', files: [] });
  assert.deepEqual(byBrief('Show bills'), { repo: 'web', role: 'Implement', task: 'Show bills', files: [] }, 'files of a step in another repository do not count');
  assert.deepEqual(byBrief('Review the tax rounding'), { repo: 'api', role: 'Review', task: 'Review the tax rounding', files: ['src/billing/tax.ts', 'src/billing/round.ts'] });

  const [, tax, web, review] = runs;
  assert.deepEqual(JSON.parse(tax.prompt).memory, ['Api only fact'], 'no note of web, none of the Review role');
  assert.deepEqual(JSON.parse(web.prompt).memory, ['Web only fact']);
  assert.deepEqual(JSON.parse(review.prompt).memory, ['Review only fact', 'Taxes round per line', 'Api only fact']);

  const notes = chat.memory.read();
  const taxNote = notes.find(item => item.text === 'Taxes round per line');
  assert.deepEqual([taxNote.repo, taxNote.paths], ['api', ['src/billing/**']]);
  const reviewNote = notes.find(item => item.text === 'Reviewed fact');
  assert.deepEqual([reviewNote.repo, reviewNote.paths], ['api', ['lib/review/**']], 'a Review step uses the files it read about');
});
