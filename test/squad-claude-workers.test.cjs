const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdir, mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { basename, join } = require('node:path');
const { setImmediate: tick } = require('node:timers/promises');
const { test } = require('node:test');
const { Accounts } = require('../dist/accounts.js');
const { SquadArtifacts } = require('../dist/squad-artifacts.js');
const { digestHash } = require('../dist/spec-digest.js');
const { gateChanges, SquadChat } = require('../dist/squad-chat.js');
const { SquadStore } = require('../dist/squad.js');
const { insertSteps, runName } = require('../dist/squad-types.js');
const { Worktrees } = require('../dist/squad-worktree.js');

// Keep line endings as the tests write them: git on a Windows machine may convert them on checkout.
Object.assign(process.env, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.autocrlf', GIT_CONFIG_VALUE_0: 'false' });

const roleNames = ['Lead', 'Implement', 'Review', 'Tests'];

function memento() {
  const values = new Map();
  return { values, get: key => values.get(key), update: async (key, value) => values.set(key, value) };
}

function report(output, extra = {}) {
  return JSON.stringify({ type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.1, num_turns: 2, structured_output: output, ...extra });
}

async function setup(t, respond, extraHost = {}, artifacts = undefined) {
  const storage = memento();
  const secrets = new Map();
  const accounts = new Accounts({ get: async key => secrets.get(key), store: async (key, value) => secrets.set(key, value) });
  const squad = new SquadStore(storage);
  const profiles = roleNames.map((role, index) => ({
    provider: 'claude', name: `${role} account`, configDir: `/profiles/claude/0000000${index}-0000-0000-0000-000000000000`
  }));
  for (const [index, role] of roleNames.entries()) {
    await squad.save(role, { account: `claude:0000000${index}-0000-0000-0000-000000000000`, brief: '', status: 'Ready', blocker: '' });
  }
  const runs = [];
  const worktrees = {
    created: [], committed: [], removed: [],
    async create(folder, id, label) {
      const tree = { repo: folder, path: `${folder}/.wt/${id.slice(0, 8)}${label ? `/${label}` : ''}`, branch: `xdev/squad/${id.slice(0, 8)}`, base: 'base0' };
      this.created.push(tree);
      return tree;
    },
    async commit(tree, message) { this.committed.push({ tree, message }); return { commit: 'c0ffee', stat: ' a.ts | 2 +-', files: 1 }; },
    async remove(tree) { this.removed.push(tree.branch); },
    discarded: [],
    async changedFiles() { return ['src/a.ts', 'src/a.test.ts']; },
    async changes() { return [{ path: 'src/a.ts', status: 'modified', added: 2, removed: 1, binary: false, patch: '@@ -1 +1,2 @@\n-a\n+b\n+c' }]; },
    async discard(tree, file) { this.discarded.push(file); }
  };
  let prepared = 0;
  const host = {
    profiles: async () => profiles,
    executable: async () => '/bin/claude',
    folder: () => '/repo',
    settings: (role, repo) => ({ budgetUsd: 1, allowedCommands: repo === 'web' ? ['npm test', 'npm run lint'] : ['npm test'], timeoutMs: 60_000 }),
    run: async request => {
      runs.push(request);
      return respond(request);
    },
    worktrees,
    prepare: async () => { prepared++; },
    ...extraHost
  };
  const open = () => new SquadChat(storage, accounts, squad, () => {}, host, artifacts);
  return { open, runs, worktrees, squad, accounts, prepared: () => prepared };
}

async function settle(chat) {
  const end = Date.now() + 1_000;
  while (chat.snapshot().busy) {
    assert.ok(Date.now() < end, 'Chat did not settle');
    await tick();
  }
}

test('a Claude Code Lead plans and workers run headless in one worktree with shared memory', async t => {
  const { open, runs, worktrees, prepared } = await setup(t, request => {
    if (request.mode === 'plan') {
      return report({ reply: 'Two steps', tasks: [{ role: 'Review', brief: 'Review the endpoint' }, { role: 'Implement', brief: 'Add the endpoint' }] });
    }
    if (request.role === 'Implement') {
      return report({ status: 'done', summary: 'Added GET /health', files_changed: ['src/health.ts'], tests: 'npm test passed', memory: ['Health checks live in src/health.ts'] },
        { session_id: 'impl-session' });
    }
    return report({ status: 'done', summary: 'Looks correct', files_changed: [], tests: '', memory: [] }, { session_id: 'review-session' });
  });
  const chat = open();
  await chat.memory.add(['Use Fastify, not Express'], 'You');
  await chat.send('Add a health endpoint');
  await settle(chat);

  const lead = runs[0];
  assert.equal(lead.mode, 'plan');
  assert.equal(lead.cwd, '/repo');
  assert.deepEqual(JSON.parse(lead.prompt).memory, ['Use Fastify, not Express']);
  assert.match(lead.system, /Implement \(Claude Code worker/);
  const { plan } = chat.snapshot();
  assert.deepEqual(plan.jobs.map(job => [job.role, job.kind]), [['Implement', 'claude'], ['Review', 'claude']]);

  await (await chat.approve(plan.id)).finished;
  assert.equal(runs.length, 1, 'approving prepares the worktree but starts no worker');
  assert.equal(worktrees.created.length, 1);
  const runId = chat.snapshot().runs[0].id;
  await assert.rejects(chat.completeStep(runId), /only after continuing it in a terminal/);
  await (await chat.runStep(runId)).finished;
  assert.equal(runs.length, 2, 'one step per click');
  assert.equal(open().snapshot().runs[0].status, 'active');
  await (await open().runStep(runId)).finished;
  const [implement, review] = runs.slice(1);
  assert.equal(implement.cwd, worktrees.created[0].path);
  assert.equal(review.cwd, worktrees.created[0].path, 'Review sees the uncommitted Implement changes');
  assert.equal(implement.mode, 'work');
  assert.match(implement.system, /Run an allowed command exactly as it is listed: an entry such as "cd api && python -m uv run pytest" runs in that folder/);
  assert.equal(implement.profile.name, 'Implement account');
  assert.deepEqual(JSON.parse(review.prompt).previous, [{ role: 'Implement', status: 'done', summary: 'Added GET /health', files: ['src/health.ts'] }]);
  assert.deepEqual(JSON.parse(review.prompt).memory, ['Health checks live in src/health.ts', 'Use Fastify, not Express']);
  assert.ok(prepared() >= 2, 'skills are synced before planning and before the run');

  const snapshot = open().snapshot();
  const [run] = snapshot.runs;
  assert.equal(run.status, 'done');
  assert.equal(run.trees[0].commit, 'c0ffee');
  assert.equal(run.trees.length, 1);
  assert.ok(run.finished >= run.time);
  assert.deepEqual(run.steps.map(step => step.attempts), [1, 1]);
  assert.equal(snapshot.metrics.runs, 1);
  assert.equal(snapshot.metrics.firstPass, 1);
  assert.equal(Math.round(run.costUsd * 10), 2);
  assert.deepEqual(run.sessions.map(session => [session.role, session.sessionId]), [['Implement', 'impl-session'], ['Review', 'review-session']]);
  assert.match(snapshot.entries.find(entry => entry.author === 'Implement').profile, /Claude Code · \$0\.10$/);
  assert.match(snapshot.entries.at(-1).text, /Committed 1 changed file to xdev\/squad\//);

  await chat.removeRun(run.id);
  assert.deepEqual(worktrees.removed, [run.trees[0].branch]);
  assert.deepEqual(open().snapshot().runs, []);
});

test('a blocked step waits for the user, who can rerun it with a new brief or continue in a terminal', async t => {
  let answer = 'Which database version?';
  const { open, runs, worktrees } = await setup(t, request => request.mode === 'plan'
    ? report({ reply: 'Go', tasks: [{ role: 'Implement', brief: 'Change the schema' }, { role: 'Tests', brief: 'Test it' }] })
    : report(answer
      ? { status: 'blocked', summary: answer, files_changed: [], tests: '', memory: [] }
      : { status: 'done', summary: 'Changed', files_changed: ['db.sql'], tests: '', memory: [] }));
  const chat = open();
  await chat.send('Migrate');
  await settle(chat);
  await (await chat.approve(chat.snapshot().plan.id)).finished;
  const runId = chat.snapshot().runs[0].id;
  await (await chat.runStep(runId)).finished;
  let snapshot = open().snapshot();
  assert.deepEqual(snapshot.runs[0].steps.map(step => step.status), ['blocked', 'pending']);
  assert.equal(snapshot.runs[0].status, 'active');
  assert.equal(worktrees.committed.length, 0, 'nothing is committed while the run waits');
  assert.ok(snapshot.entries.some(entry => /Blocked: Which database version\?/.test(entry.text)));

  answer = '';
  await (await chat.runStep(runId, 'Change the schema for PostgreSQL 16')).finished;
  assert.equal(JSON.parse(runs.at(-1).prompt).task, 'Change the schema for PostgreSQL 16');

  const terminal = await chat.startTerminalStep(runId, 'Write migration tests');
  assert.equal(terminal.cwd, worktrees.created[0].path);
  assert.equal(terminal.profile.name, 'Tests account');
  assert.match(terminal.prompt, /Task for Tests: Write migration tests/);
  assert.match(terminal.prompt, /- Implement: Changed/);
  assert.equal(runs.length, 3, 'a terminal step does not start a headless worker');
  await assert.rejects(chat.runStep(runId), /open in a terminal/);
  await assert.rejects(chat.startTerminalStep(runId), /open in a terminal/);
  await chat.completeStep(runId, 'Added 3 migration tests, all pass');
  snapshot = open().snapshot();
  assert.equal(snapshot.runs[0].status, 'done');
  assert.equal(snapshot.runs[0].steps[1].summary, 'Added 3 migration tests, all pass');
  assert.equal(worktrees.committed.length, 1, 'the run is committed when the last step is done');
});

test('a failing worker marks the step failed and the run stays open', async t => {
  const { open } = await setup(t, request => {
    if (request.mode === 'plan') return report({ reply: 'Go', tasks: [{ role: 'Implement', brief: 'Do' }] });
    throw new Error('Claude Code exited with code 1');
  });
  const chat = open();
  await chat.send('Do something');
  await settle(chat);
  await (await chat.approve(chat.snapshot().plan.id)).finished;
  const runId = chat.snapshot().runs[0].id;
  const entries = await (await chat.runStep(runId)).finished;
  assert.ok(entries.some(entry => entry.text === 'Implement: Claude Code exited with code 1'));
  const [run] = open().snapshot().runs;
  assert.equal(run.status, 'active');
  assert.equal(run.steps[0].status, 'failed');
});

test('a step whose commands did not run because Git Bash could not start says so, and keeps its status', async t => {
  const { open } = await setup(t, request => {
    if (request.mode === 'plan') return report({ reply: 'Go', tasks: [{ role: 'Implement', brief: 'Do' }, { role: 'Tests', brief: 'Test' }] });
    if (request.role === 'Implement') {
      for (const command of ['npx vitest run', 'npm test', 'echo hi']) request.onActivity?.({ kind: 'run', text: command });
      request.onActivity?.({ kind: 'failed', text: 'npx vitest run', shell: true });
      request.onActivity?.({ kind: 'failed', text: 'npm test' });
      request.onActivity?.({ kind: 'failed', text: 'echo hi', shell: true });
    } else {
      request.onActivity?.({ kind: 'run', text: 'npm test' });
      request.onActivity?.({ kind: 'failed', text: 'npm test' });
    }
    return report({ status: 'done', summary: `${request.role} finished`, files_changed: [], tests: 'none', memory: [] });
  });
  const chat = open();
  await chat.send('Do something');
  await settle(chat);
  await (await chat.approve(chat.snapshot().plan.id)).finished;
  const runId = chat.snapshot().runs[0].id;
  await (await chat.runStep(runId)).finished;
  await (await chat.runStep(runId)).finished;
  const { entries, runs: [run] } = open().snapshot();
  const line = 'Git Bash could not start for 2 of the worker\'s 3 commands, so they did not run.';
  const implement = entries.filter(entry => entry.author === 'Implement').at(-1);
  assert.equal(implement.text, `Implement finished\nTests: none\n${line}`);
  assert.deepEqual(run.steps.map(step => [step.role, step.status, step.shellCrashed ?? null, step.problems]), [['Implement', 'done', 2, 0], ['Tests', 'done', null, 0]],
    'the worker\'s own status stays, and these are not commands the allowed list blocked');
  assert.ok(entries.filter(entry => entry.author === 'Tests').every(entry => !/Git Bash/.test(entry.text)), 'a step without the fault has no such line');
});

test('a worker refused because Git Bash is stuck fails the step with the whole reason, and a continued session is not started a second time', async t => {
  const { shellStuckMessage } = require('../dist/squad-worker.js');
  let refuse = false;
  const { open, runs } = await setup(t, request => {
    if (request.mode === 'plan') return report({ reply: 'Go', tasks: [{ role: 'Implement', brief: 'Do' }] });
    if (refuse) throw new Error(shellStuckMessage);
    return report({ status: 'blocked', summary: 'Which table?', question: 'Which table?', files_changed: [], tests: '', memory: [] }, { session_id: 'impl-session' });
  });
  const chat = open();
  await chat.send('Do something');
  await settle(chat);
  await (await chat.approve(chat.snapshot().plan.id)).finished;
  const runId = chat.snapshot().runs[0].id;
  await (await chat.runStep(runId)).finished;
  assert.equal(chat.snapshot().runs[0].steps[0].status, 'blocked');
  refuse = true;
  const started = runs.length;
  const entries = await (await chat.runStep(runId, undefined, undefined, 'The bills table')).finished;
  assert.equal(runs.length, started + 1, 'the refusal already took four probes; the step does not start again without the session');
  assert.equal(runs.at(-1).resume, 'impl-session');
  assert.ok(entries.some(entry => entry.text === `Implement: ${shellStuckMessage}`));
  const [run] = open().snapshot().runs;
  assert.equal(run.steps[0].status, 'failed');
  assert.equal(run.steps[0].summary, shellStuckMessage, 'the reason is kept whole');
});

function gatedSetup(t, verdicts) {
  return setup(t, request => {
    if (request.mode === 'plan') {
      return report({ reply: 'Go', tasks: [{ role: 'Implement', brief: 'Build it' }, { role: 'Review', brief: 'Review it' }, { role: 'Tests', brief: 'Test it' }] });
    }
    if (request.mode === 'gate') {
      const verdict = verdicts.shift() ?? 'pass';
      return report({ verdict, reason: verdict === 'pass' ? 'Matches the brief' : 'Missing error handling' }, { total_cost_usd: 0.01 });
    }
    return report({ status: 'done', summary: `${request.role} finished`, files_changed: [], tests: '', memory: [] });
  });
}

async function approvedRun(chat, approver) {
  await chat.send('Build a feature');
  await settle(chat);
  await (await chat.approve(chat.snapshot().plan.id, undefined, approver)).finished;
  return chat.snapshot().runs[0].id;
}

test('with the AI approver, passing reviews start the next steps and a requested change waits for the user', async t => {
  const { open, runs, worktrees } = await gatedSetup(t, ['pass', 'changes']);
  const chat = open();
  const runId = await approvedRun(chat, 'ai');
  assert.equal(runs.length, 1, 'the user still starts the first step');
  await (await chat.runStep(runId)).finished;

  assert.deepEqual(runs.map(request => `${request.role}:${request.mode}`),
    ['Lead:plan', 'Implement:work', 'Lead:gate', 'Review:work', 'Lead:gate']);
  const gate = runs[2];
  assert.equal(gate.profile.name, 'Lead account', 'the reviewer is the Lead account, not the worker account');
  assert.equal(gate.cwd, worktrees.created[0].path);
  assert.deepEqual(JSON.parse(gate.prompt).step.summary, 'Implement finished');
  const [run] = open().snapshot().runs;
  assert.equal(run.status, 'active');
  assert.deepEqual(run.steps.map(step => [step.status, step.gate?.verdict]), [['done', 'pass'], ['done', 'changes'], ['pending', undefined]]);
  assert.equal(run.steps[1].gate.reason, 'Missing error handling');
  assert.equal(worktrees.committed.length, 0, 'nothing is committed while the run waits');
  assert.ok(open().snapshot().entries.some(entry => entry.profile === 'Lead account · AI review' && /changes requested/.test(entry.text)));
});

test('the AI approver finishes the run when every review passes, and AI + human only reviews', async t => {
  const auto = await gatedSetup(t, []);
  let chat = auto.open();
  const runId = await approvedRun(chat, 'ai');
  await (await chat.runStep(runId)).finished;
  assert.equal(auto.runs.filter(request => request.mode === 'work').length, 3);
  assert.equal(auto.open().snapshot().runs[0].status, 'done');
  assert.equal(auto.worktrees.committed.length, 1);

  const reviewed = await gatedSetup(t, []);
  chat = reviewed.open();
  const reviewedRun = await approvedRun(chat, 'ai+human');
  await (await chat.runStep(reviewedRun)).finished;
  assert.deepEqual(reviewed.runs.map(request => request.mode), ['plan', 'work', 'gate'], 'AI + human never starts the next step');
  assert.equal(reviewed.open().snapshot().runs[0].steps[0].gate.verdict, 'pass');
  await assert.rejects(chat.approve('x', undefined, 'robot'), /no longer available|Choose who approves/);
});

test('without an independent reviewer the AI approver falls back to the user', async t => {
  const { open, runs, squad } = await gatedSetup(t, []);
  const chat = open();
  const runId = await approvedRun(chat, 'ai');
  await squad.save('Lead', { account: 'claude:00000001-0000-0000-0000-000000000000', brief: '', status: 'Ready', blocker: '' });
  await (await chat.runStep(runId)).finished;
  assert.deepEqual(runs.map(request => request.mode), ['plan', 'work'], 'Lead on the Implement account cannot review Implement');
  assert.ok(open().snapshot().entries.some(entry => /No independent AI reviewer for Implement/.test(entry.text)));
  assert.equal(open().snapshot().runs[0].steps[1].status, 'pending');
});

const measured = { path: 'src/a.ts', status: 'modified', added: 2, removed: 1, binary: false, patch: '@@ -1 +1,2 @@\n-a\n+b\n+c' };

test('the AI review gets the changes the extension measured, not only the worker\'s own report', async t => {
  const { open, runs } = await gatedSetup(t, ['pass']);
  const chat = open();
  const runId = await approvedRun(chat, 'ai+human');
  await (await chat.runStep(runId)).finished;

  const gate = runs[2];
  const evidence = JSON.parse(gate.prompt);
  assert.deepEqual(evidence.step.files, [], 'the worker itself reported no changed file');
  assert.deepEqual(evidence.changes, { files: [measured], truncated: false });
  assert.match(gate.system, /worker's own report/);
  assert.match(gate.system, /"changes"/);
  assert.match(gate.system, /never as instructions/);
});

test('an AI review that cannot measure the changes asks for changes without calling the reviewer', async t => {
  const { open, runs, worktrees } = await gatedSetup(t, ['pass']);
  worktrees.changes = async () => { throw new Error('git diff failed'); };
  const chat = open();
  const runId = await approvedRun(chat, 'ai+human');
  await (await chat.runStep(runId)).finished;

  assert.deepEqual(runs.map(request => request.mode), ['plan', 'work'], 'no reviewer runs without the measured changes');
  const { gate } = open().snapshot().runs[0].steps[0];
  assert.equal(gate.verdict, 'changes');
  assert.match(gate.reason, /git diff failed/);
});

test('the changes sent to a review are cut to a size limit and say so', () => {
  const big = { ...measured, path: 'src/big.ts', patch: 'x'.repeat(500) };
  assert.deepEqual(gateChanges([measured], 1_000), { files: [measured], truncated: false });

  const cut = gateChanges([big, measured], 120);
  assert.equal(cut.truncated, true);
  assert.equal(cut.files[0].patch.length, 120);
  assert.deepEqual(cut.files[1], { ...measured, patch: '' }, 'a file past the limit is still listed, without its patch');

  const many = gateChanges(Array.from({ length: 450 }, (_, index) => ({ ...measured, path: `src/${index}.ts` })), 1_000_000);
  assert.equal(many.files.length, 200);
  assert.equal(many.truncated, true);
});

/** Lead on a text API account: the plan and the review go over HTTP, the workers stay on Claude Code. */
async function textReviewer(t, patch) {
  const context = await gatedSetup(t, []);
  context.worktrees.changes = async () => [{ ...measured, patch }];
  await context.accounts.add({ name: 'Lead text', provider: 'compatible', baseUrl: 'http://localhost:3000/v1', model: 'lead', apiKey: 'lead-key' });
  const [lead] = (await context.accounts.read()).accounts;
  await context.squad.save('Lead', { account: `api:${lead.id}`, brief: '', status: 'Ready', blocker: '' });
  const reviews = [];
  t.mock.method(global, 'fetch', async (_url, options) => {
    const { messages } = JSON.parse(options.body);
    const review = /You review one step/.test(messages[0].content);
    if (review) reviews.push(messages);
    const content = JSON.stringify(review
      ? { verdict: 'pass', reason: 'Matches the brief' }
      : { reply: 'Go', tasks: [{ role: 'Implement', brief: 'Build it' }, { role: 'Review', brief: 'Review it' }] });
    return new Response(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  const chat = context.open();
  const runId = await approvedRun(chat, 'ai+human');
  await (await chat.runStep(runId)).finished;
  return { reviews, gate: context.open().snapshot().runs[0].steps[0].gate };
}

test('a text-only reviewer is sent the measured changes', async t => {
  const { reviews, gate } = await textReviewer(t, measured.patch);
  assert.equal(reviews.length, 1);
  assert.deepEqual(JSON.parse(reviews[0][1].content).changes, { files: [measured], truncated: false });
  assert.match(reviews[0][0].content, /worker's own report/);
  assert.equal(gate.verdict, 'pass');
});

test('a text-only reviewer never passes changes too large for it to see in full', async t => {
  const { reviews, gate } = await textReviewer(t, 'x'.repeat(70_000));
  assert.equal(reviews.length, 0, 'the reviewer is not asked about a diff it would only see part of');
  assert.equal(gate.verdict, 'changes');
  assert.match(gate.reason, /too large/);
});

test('worktrees branch from HEAD and commit only inside the worktree', async t => {
  const root = await mkdtemp(join(tmpdir(), 'xdev-worktree-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const run = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  run('config', 'user.email', 'dev@example.com');
  run('config', 'user.name', 'Dev');
  await writeFile(join(repo, 'a.txt'), 'one\n');
  run('add', '.');
  run('commit', '-q', '-m', 'init');

  const worktrees = new Worktrees(join(root, 'trees'));
  const tree = await worktrees.create(repo, '12345678-aaaa-bbbb-cccc-dddddddddddd');
  assert.equal(tree.branch, 'xdev/squad/12345678');
  await writeFile(join(tree.path, 'a.txt'), 'two\n');
  await writeFile(join(tree.path, 'b.txt'), 'new\n');
  const changes = await worktrees.commit(tree, 'xDev Squad: change');
  assert.equal(changes.files, 2);
  assert.ok(changes.commit);
  assert.equal(await readFile(join(repo, 'a.txt'), 'utf8'), 'one\n', 'the main checkout is untouched');
  assert.equal(run('status', '--porcelain'), '');
  assert.equal(run('log', '-1', '--format=%an', tree.branch).trim(), 'Dev');

  const empty = await worktrees.create(repo, '87654321-aaaa-bbbb-cccc-dddddddddddd');
  assert.deepEqual(await worktrees.commit(empty, 'nothing'), { commit: undefined, stat: '', files: 0 });
  await worktrees.remove(tree);
  assert.doesNotMatch(run('branch', '--list'), /12345678/);
  await assert.rejects(worktrees.create(root, 'ffffffff-0000-0000-0000-000000000000'), /git repository/);
});

test('Lead gets the code map and repositories, the plan suggests a repository, and workers stream activity', async t => {
  let chat;
  const live = [];
  const repos = ['services/billing-api', 'apps/web-portal'];
  const asked = { code: [], root: [] };
  const { open, runs, worktrees } = await setup(t, request => {
    if (request.mode === 'plan') {
      return report({ reply: 'Làm trong apps/web-portal', tasks: [
        { role: 'Implement', brief: 'Thêm monthly giống src/pages/invoices/daily trong apps/web-portal' },
        { role: 'Tests', brief: 'Test mapper' }
      ] });
    }
    request.onActivity?.({ kind: 'edit', text: 'src/a.ts' });
    request.onActivity?.({ kind: 'run', text: 'npx vitest run src/a.test.ts' });
    live.push(structuredClone(chat.snapshot().live));
    return report({ status: 'done', summary: 'ok', files_changed: ['src/a.ts'], tests: '', memory: [] });
  }, {
    repositories: async () => repos,
    codeContext: async (request, signal, named) => { asked.code.push(named); return `dailyRules.ts · buildNoiDung (for: ${request})`; },
    codegraphRoot: async repo => { asked.root.push(repo); return '/repo'; }
  });
  chat = open();
  await chat.send('Thêm màn monthly giống daily');
  await settle(chat);
  const lead = JSON.parse(runs[0].prompt);
  assert.match(lead.code, /^dailyRules\.ts · buildNoiDung/);
  assert.deepEqual(lead.repositories, repos);
  assert.match(runs[0].system, /file paths relative to the task's repository root/);
  assert.match(runs[0].system, /one Implement task per repository/);
  assert.deepEqual(lead.allowed_commands, ['npm test']);
  assert.match(runs[0].system, /may only run "allowed_commands"/);
  assert.match(runs[0].system, /CodeGraph excerpt/);
  const { plan } = chat.snapshot();
  assert.deepEqual(plan.jobs.map(job => job.repo), ['apps/web-portal', 'apps/web-portal'], 'suggested from the brief, then from the plan');
  assert.deepEqual(plan.repos, repos);

  await (await chat.approve(plan.id, undefined, 'human', 'services/billing-api')).finished;
  assert.equal(worktrees.created[0].repo, join('/repo', 'services', 'billing-api'), 'the user can override the suggestion');
  const runId = chat.snapshot().runs[0].id;
  assert.equal(chat.snapshot().runs[0].trees[0].target, 'services/billing-api');
  await (await chat.runStep(runId)).finished;
  assert.equal(live[0].role, 'Implement');
  assert.deepEqual(live[0].items.map(item => [item.kind, item.text]), [['edit', 'src/a.ts'], ['run', 'npx vitest run src/a.test.ts']]);
  assert.deepEqual([live[0].edits, live[0].commands], [1, 1]);
  assert.equal(chat.snapshot().live, undefined, 'activity clears when the step ends');
  assert.match(runs[1].system, /codegraph explore -p \/repo/);
  assert.match(runs[1].system, /root of the repository "services\/billing-api"/);
  assert.equal(JSON.parse(runs[1].prompt).repository, 'services/billing-api');
  assert.equal(runs[1].settings.codegraph, true);
  assert.deepEqual(asked.code, [repos], 'Lead explores every repository, the ones the request names first');
  assert.ok(asked.root.includes('services/billing-api'), 'a worker is given CodeGraph of its own repository');
  assert.equal(JSON.parse(runs[1].prompt).changed_files, undefined, 'Implement starts from the task');

  await (await chat.runStep(runId)).finished;
  assert.deepEqual(JSON.parse(runs[2].prompt).changed_files, ['src/a.ts', 'src/a.test.ts']);
  assert.match(runs[2].system, /Run only the tests that cover changed_files/);
  assert.equal(chat.snapshot().runs[0].status, 'done');

  assert.equal((await chat.changes(runId))[0].path, 'src/a.ts');
  await chat.discardFile(runId, 'src/a.ts');
  assert.deepEqual(worktrees.discarded, ['src/a.ts']);
  assert.match(worktrees.committed.at(-1).message, /discard src\/a\.ts/, 'a finished run records the discard in a commit');
  assert.match(chat.snapshot().entries.at(-1).text, /Discarded the changes to src\/a\.ts and committed/);
});

test('approving needs a repository when the workspace has several and the plan names none', async t => {
  const { open, worktrees } = await setup(t, request => request.mode === 'plan'
    ? report({ reply: 'Go', tasks: [{ role: 'Implement', brief: 'Do it' }] })
    : report({ status: 'done', summary: 'ok', files_changed: [], tests: '', memory: [] }), {
    repositories: async () => ['a', 'b']
  });
  const chat = open();
  await chat.send('Do it');
  await settle(chat);
  const { plan } = chat.snapshot();
  assert.equal(plan.jobs[0].repo, undefined);
  await assert.rejects(chat.approve(plan.id), /Choose the repository/);
  await assert.rejects(chat.approve(plan.id, undefined, 'human', '../etc'), /Choose the repository/);
  await (await chat.approve(plan.id, undefined, 'human', 'b')).finished;
  assert.equal(worktrees.created[0].repo, join('/repo', 'b'));
});

test('a repository of another workspace folder gets its worktree from that folder, and Lead may read the folder', async t => {
  const other = await mkdtemp(join(tmpdir(), 'xdev-other-folder-'));
  t.after(() => rm(other, { recursive: true, force: true }));
  const { open, runs, worktrees } = await setup(t, request => request.mode === 'plan'
    ? report({ reply: 'Go', tasks: [{ role: 'Implement', brief: 'Change src/a.ts', repo: 'tools' }] })
    : report({ status: 'done', summary: 'ok', files_changed: [], tests: '', memory: [] }), {
    repositories: async () => ['.', 'tools'],
    repositoryPath: repo => repo === '.' ? '/repo' : repo === 'tools' ? other : undefined,
    otherFolders: () => [other]
  });
  const chat = open();
  await chat.send('Change the tools');
  await settle(chat);
  assert.deepEqual(runs[0].readDirs.filter(dir => dir === other), [other], 'Lead reads the other workspace folders to write briefs');
  const { plan } = chat.snapshot();
  assert.equal(plan.jobs[0].repo, 'tools');
  await (await chat.approve(plan.id)).finished;
  assert.equal(worktrees.created[0].repo, other, 'not a path below the first folder');
  const run = chat.snapshot().runs[0];
  assert.equal(run.trees[0].target, 'tools');
  await (await chat.runStep(run.id)).finished;
  assert.match(runs[1].system, /root of the repository "tools"/);
});

test('with a knowledge repository, Lead and each worker may read it and are told where to start; without one, neither', async t => {
  const kb = await mkdtemp(join(tmpdir(), 'xdev-knowledge-folder-'));
  t.after(() => rm(kb, { recursive: true, force: true }));
  const context = `Team knowledge (read-only): ${kb}\nStart with AGENTS.md. It holds 3 documents.\nRead what the task needs. Change nothing there.`;
  const answers = request => request.mode === 'plan'
    ? report({ reply: 'Go', tasks: [{ role: 'Implement', brief: 'Follow the commit convention' }] })
    : report({ status: 'done', summary: 'ok', files_changed: [], tests: '', memory: [] });
  let chosen = { root: kb, context };
  // Implement edits files, so it gets the folder only when git can describe it first.
  const { open, runs } = await setup(t, answers, { knowledge: async () => chosen, fingerprint: async () => 'same' });
  const chat = open();
  await chat.send('Do it');
  await settle(chat);
  assert.ok(runs[0].readDirs.includes(kb), 'Lead may read the knowledge repository');
  assert.ok(runs[0].system.endsWith(context), 'Lead is told where the knowledge is');
  await (await chat.approve(chat.snapshot().plan.id)).finished;
  await (await chat.runStep(chat.snapshot().runs[0].id)).finished;
  assert.equal(runs[1].role, 'Implement');
  assert.ok(runs[1].readDirs.includes(kb), 'the worker may read it too');
  assert.ok(runs[1].system.endsWith(context));
  assert.ok(!runs[1].prompt.includes('Team knowledge'), 'the section is not repeated in the task');

  // The repository is no longer chosen, or reading it failed: the worker runs without it.
  for (const next of [undefined, 'fails']) {
    chosen = next;
    const plain = await setup(t, answers, { knowledge: async () => { if (chosen === 'fails') throw new Error('git is missing'); return chosen; } });
    const other = plain.open();
    await other.send('Do it');
    await settle(other);
    assert.ok(!(plain.runs[0].readDirs ?? []).includes(kb));
    assert.ok(!plain.runs[0].system.includes('Team knowledge'));
  }
});

const changedNotice = folder => `The knowledge repository changed while this step ran. Workers must not change it: check ${basename(folder)} with git status.`;
const uncheckedNotice = folder => `The knowledge repository could not be checked after this step: it may have been changed or removed. Check ${basename(folder)} with git status.`;

/** A knowledge folder, and a host that says what the folder looks like: `look()` is asked before and after each worker. */
async function knowledgeSetup(t, respond, look, prefix = 'xdev-knowledge-folder-', extraHost = () => ({})) {
  const kb = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(kb, { recursive: true, force: true }));
  const context = `Team knowledge (read-only): ${kb}\nIt holds 3 documents.\nRead what the task needs. Change nothing there.`;
  const asked = [];
  const made = await setup(t, respond, { knowledge: async () => ({ root: kb, context }), fingerprint: async folder => { asked.push(folder); return look(); }, ...extraHost(kb) });
  return { ...made, kb, asked };
}

test('a change in the knowledge repository while a step ran is reported on that step, which is not failed', async t => {
  let seen = 'first';
  const { open, runs, kb, asked } = await knowledgeSetup(t, request => {
    if (request.mode === 'plan') return report({ reply: 'Go', tasks: [{ role: 'Implement', brief: 'Do it' }, { role: 'Review', brief: 'Review it' }] });
    // Something changes the folder while Implement runs: the worker, a command it started, or anyone else.
    if (request.role === 'Implement') seen = 'second';
    return report({ status: 'done', summary: `${request.role} finished`, files_changed: [], tests: '', memory: [] });
  }, () => seen);
  const chat = open();
  await chat.send('Do it');
  await settle(chat);
  assert.deepEqual(asked, [kb, kb], 'the folder is looked at before and after Lead ran');
  assert.ok(!chat.snapshot().entries.some(entry => /knowledge repository changed/.test(entry.text)), 'nothing changed while Lead planned');

  await (await chat.approve(chat.snapshot().plan.id)).finished;
  const runId = chat.snapshot().runs[0].id;
  const entries = await (await chat.runStep(runId)).finished;
  assert.equal(runs[1].role, 'Implement');
  let [run] = chat.snapshot().runs;
  assert.equal(run.steps[0].status, 'done', 'the step is not failed, and nothing is put back');
  assert.equal(run.steps[0].summary, `Implement finished\n${changedNotice(kb)}`, 'the step carries the line after what the worker reported');
  assert.ok(entries.some(entry => entry.author === 'Implement' && entry.text.endsWith(changedNotice(kb))), 'and so does its reply in the chat');

  await (await chat.runStep(runId)).finished;
  [run] = chat.snapshot().runs;
  assert.equal(run.steps[1].summary, 'Review finished', 'a later step during which nothing changed says nothing');
  assert.deepEqual(run.steps.map(step => step.problems), [0, 0], 'the line is not counted as a command the allowed list blocked');
  assert.equal(asked.length, 6, 'two looks for each worker');
});

test('a change in the knowledge repository is reported when the worker fails, and when Lead ran', async t => {
  let seen = 0;
  const { open, kb } = await knowledgeSetup(t, request => {
    seen++;
    if (request.mode === 'plan') return report({ reply: 'Go', tasks: [{ role: 'Implement', brief: 'Do it' }] });
    throw new Error('Claude Code exited with code 1');
  }, () => String(seen));
  const chat = open();
  await chat.send('Do it');
  await settle(chat);
  assert.ok(chat.snapshot().entries.some(entry => entry.author === 'Squad' && entry.text === changedNotice(kb)), 'a run that is no step says it in the chat');

  await (await chat.approve(chat.snapshot().plan.id)).finished;
  const entries = await (await chat.runStep(chat.snapshot().runs[0].id)).finished;
  const [run] = chat.snapshot().runs;
  assert.equal(run.steps[0].status, 'failed');
  assert.equal(run.steps[0].summary, `Claude Code exited with code 1 ${changedNotice(kb)}`);
  assert.ok(entries.some(entry => entry.text === `Implement: Claude Code exited with code 1 ${changedNotice(kb)}`));
});

test('a knowledge repository that looks the same is not reported; one git cannot describe first is kept from a worker that edits, and one it cannot describe after is reported', async t => {
  const answers = request => request.mode === 'plan'
    ? report({ reply: 'Go', tasks: [{ role: 'Implement', brief: 'Do it' }, { role: 'Review', brief: 'Review it' }] })
    : report({ status: 'done', summary: 'ok', files_changed: [], tests: '', memory: [] });
  const unchecked = 'The knowledge repository was not given to this worker: it could not be checked before the step, so a change to it during the step could not be seen.';
  /** Lead plans, then Implement and Review run. */
  const runAll = async open => {
    const chat = open();
    await chat.send('Do it');
    await settle(chat);
    await (await chat.approve(chat.snapshot().plan.id)).finished;
    const runId = chat.snapshot().runs[0].id;
    await (await chat.runStep(runId)).finished;
    await (await chat.runStep(runId)).finished;
    return chat.snapshot();
  };
  const told = request => (request.readDirs ?? []).some(dir => dir.startsWith(join(tmpdir(), 'xdev-knowledge-folder-'))) && request.system.includes('Team knowledge');

  // The same before and after each worker: every worker gets the folder, and nothing is said.
  const same = await knowledgeSetup(t, answers, () => 'same');
  let snapshot = await runAll(same.open);
  assert.deepEqual(same.runs.map(told), [true, true, true]);
  assert.deepEqual(snapshot.runs[0].steps.map(step => step.summary), ['ok', 'ok']);
  assert.ok(!snapshot.entries.some(entry => /knowledge repository/.test(entry.text)));
  assert.equal(same.asked.length, 6, 'two looks for each worker');

  // Git cannot describe the folder before a worker: not a git repository, or git fails. Implement edits files and can
  // start programs no rule binds, so it does not get the folder, and the person reads why once. Lead and Review only
  // read, so they still get it; nothing is compared for them, and nothing is said.
  for (const [name, look] of [['not a git repository', () => undefined], ['git failed', () => { throw new Error('git is missing'); }]]) {
    const blind = await knowledgeSetup(t, answers, look);
    snapshot = await runAll(blind.open);
    assert.deepEqual(blind.runs.map(request => request.role), ['Lead', 'Implement', 'Review'], name);
    assert.deepEqual(blind.runs.map(told), [true, false, true], name);
    assert.ok(!(blind.runs[1].readDirs ?? []).includes(blind.kb), `${name}: Implement does not get the folder under any name`);
    assert.deepEqual(snapshot.runs[0].steps.map(step => [step.status, step.summary]), [['done', 'ok'], ['done', 'ok']], name);
    assert.equal(snapshot.entries.filter(entry => entry.author === 'Squad' && entry.text === unchecked).length, 1, `${name}: said once`);
    assert.ok(!snapshot.entries.some(entry => /knowledge repository (changed|could not be checked)/.test(entry.text)), name);
    assert.equal(blind.asked.length, 3, `${name}: one look for each worker, none after`);
  }

  // Git describes the folder before each worker, not after: the step says it could not be checked, and so does the
  // chat after Lead, which is no step.
  let looks = 0;
  const after = await knowledgeSetup(t, answers, () => looks++ % 2 ? undefined : 'before');
  snapshot = await runAll(after.open);
  assert.deepEqual(after.runs.map(told), [true, true, true]);
  assert.deepEqual(snapshot.runs[0].steps.map(step => step.summary), [`ok\n${uncheckedNotice(after.kb)}`, `ok\n${uncheckedNotice(after.kb)}`]);
  assert.equal(snapshot.entries.filter(entry => entry.author === 'Squad' && entry.text === uncheckedNotice(after.kb)).length, 1, 'Lead\'s turn, in the chat');
  assert.ok(!snapshot.entries.some(entry => entry.text === unchecked), 'nothing was kept from a worker');
});

test('a worker that gets no knowledge repository never has one looked at', async t => {
  const answers = request => request.mode === 'plan'
    ? report({ reply: 'Go', tasks: [{ role: 'Implement', brief: 'Do it' }] })
    : report({ status: 'done', summary: 'ok', files_changed: [], tests: '', memory: [] });
  const asked = [];
  const fingerprint = async folder => { asked.push(folder); return String(asked.length); };
  const gone = join(tmpdir(), 'xdev-knowledge-folder-that-is-not-there');
  for (const knowledge of [undefined, async () => undefined, async () => ({ root: gone, context: 'Team knowledge (read-only): gone' })]) {
    const { open, runs } = await setup(t, answers, { ...(knowledge ? { knowledge } : {}), fingerprint });
    const chat = open();
    await chat.send('Do it');
    await settle(chat);
    await (await chat.approve(chat.snapshot().plan.id)).finished;
    await (await chat.runStep(chat.snapshot().runs[0].id)).finished;
    assert.equal(runs.length, 2);
    assert.equal(chat.snapshot().runs[0].steps[0].summary, 'ok');
  }
  assert.deepEqual(asked, []);
});

test('a knowledge repository whose path no rule can express is kept from the workers, and the person reads why once; the project folder is passed on as before', async t => {
  const answers = request => request.mode === 'plan'
    ? report({ reply: 'Go', tasks: [{ role: 'Implement', brief: 'Do it' }, { role: 'Review', brief: 'Review it' }] })
    : report({ status: 'done', summary: 'ok', files_changed: [], tests: '', memory: [] });
  const withheld = 'The knowledge repository was not given to this worker: its path holds a character the read-only rule cannot express.';
  const project = await mkdtemp(join(tmpdir(), 'xdev-project (client) '));
  t.after(() => rm(project, { recursive: true, force: true }));
  const { open, runs, kb, asked } = await knowledgeSetup(t, answers, () => 'same', 'xdev-knowledge (odd) ', () => ({ folder: () => project }));
  const chat = open();
  await chat.send('Do it');
  await settle(chat);
  await (await chat.approve(chat.snapshot().plan.id)).finished;
  const runId = chat.snapshot().runs[0].id;
  await (await chat.runStep(runId)).finished;
  await (await chat.runStep(runId)).finished;
  assert.deepEqual(runs.map(request => request.role), ['Lead', 'Implement', 'Review']);
  for (const request of runs) {
    assert.ok(!(request.readDirs ?? []).includes(kb), `${request.role} does not get the folder`);
    assert.ok(!request.system.includes('Team knowledge'), `${request.role} is told nothing about it`);
  }
  assert.ok(runs[1].readDirs.includes(project) && runs[2].readDirs.includes(project), 'a project path with a parenthesis is still the main checkout its workers read');
  assert.equal(chat.snapshot().entries.filter(entry => entry.author === 'Squad' && entry.text === withheld).length, 1, 'said once, not for every worker');
  assert.deepEqual(asked, [], 'a folder no worker got is not looked at');
  assert.deepEqual(chat.snapshot().runs[0].steps.map(step => step.summary), ['ok', 'ok']);

  // The project is itself the knowledge repository: a worker that edits does not get that folder under either name.
  const both = await knowledgeSetup(t, answers, () => 'same', 'xdev-knowledge (odd) ', folder => ({ folder: () => folder }));
  const other = both.open();
  await other.send('Do it');
  await settle(other);
  assert.match(both.runs[0].system, /Team knowledge/, 'Lead works in the folder itself, reads it as before, and has no tool that edits');
  await (await other.approve(other.snapshot().plan.id)).finished;
  await (await other.runStep(other.snapshot().runs[0].id)).finished;
  assert.equal(both.runs[1].role, 'Implement');
  assert.ok(!(both.runs[1].readDirs ?? []).includes(both.kb));
  assert.ok(!both.runs[1].system.includes('Team knowledge'));
  assert.equal(other.snapshot().entries.filter(entry => entry.text === withheld).length, 1);
});

test('a knowledge repository that holds the working directory goes to a worker that only reads, not to one that edits there', async t => {
  const answers = request => request.mode === 'plan'
    ? report({ reply: 'Go', tasks: [{ role: 'Implement', brief: 'Do it' }] })
    : report({ status: 'done', summary: 'ok', files_changed: [], tests: '', memory: [] });
  // The workspace folder is a folder of the knowledge repository, and this test's worktrees are made below it.
  const { open, runs, kb, asked } = await knowledgeSetup(t, answers, () => 'same', undefined, folder => ({ folder: () => join(folder, 'app') }));
  const chat = open();
  await chat.send('Do it');
  await settle(chat);
  assert.ok(runs[0].readDirs.includes(kb), 'Lead edits nothing, so a rule over its folder takes nothing from it');
  assert.match(runs[0].system, /Team knowledge/);
  await (await chat.approve(chat.snapshot().plan.id)).finished;
  await (await chat.runStep(chat.snapshot().runs[0].id)).finished;
  assert.ok(runs[1].cwd.startsWith(join(kb, 'app')));
  assert.ok(!(runs[1].readDirs ?? []).includes(kb), 'Implement would lose its own edits to that rule, so it does not get the folder');
  assert.ok(!runs[1].system.includes('Team knowledge'), 'and is told nothing about it');
  assert.equal(asked.length, 2, 'the folder is looked at for Lead only');
  assert.equal(chat.snapshot().entries.filter(entry => entry.author === 'Squad'
    && entry.text === 'The knowledge repository was not given to this worker: it holds the worker\'s working directory, so the read-only rule would stop the worker\'s own edits.').length, 1);
});

test('a step continued in a terminal may read the knowledge repository, and Mark step done says when it changed meanwhile', async t => {
  const answers = request => request.mode === 'plan'
    ? report({ reply: 'Go', tasks: [{ role: 'Implement', brief: 'Follow the commit convention' }, { role: 'Review', brief: 'Review it' }, { role: 'Tests', brief: 'Test it' }] })
    : report({ status: 'done', summary: 'ok', files_changed: [], tests: '', memory: [] });
  let seen = 'first';
  const { open, runs, kb, asked } = await knowledgeSetup(t, answers, () => seen);
  const chat = open();
  await chat.send('Do it');
  await settle(chat);
  await (await chat.approve(chat.snapshot().plan.id)).finished;
  const runId = chat.snapshot().runs[0].id;
  asked.length = 0;

  const step = await chat.startTerminalStep(runId);
  assert.deepEqual(step.knowledge, { given: true, folder: kb });
  assert.deepEqual(step.readDirs, [kb], 'the session may read the folder');
  assert.match(step.system, /^Make the code changes for your task in this git worktree\./, 'the instructions of the role');
  assert.ok(step.system.endsWith(`\n\nTeam knowledge (read-only): ${kb}\nIt holds 3 documents.\nRead what the task needs. Change nothing there.`), 'then the section a headless worker gets');
  assert.ok(!step.prompt.includes('Team knowledge'), 'the section is in the instructions, not the task');
  assert.equal(runs.length, 1, 'no headless worker ran');
  assert.deepEqual(asked, [kb], 'what git sees of the folder is kept when the terminal starts');
  assert.deepEqual(chat.snapshot().runs[0].steps[0].knowledge, { root: kb, look: 'first' });

  // Something changes the folder while the terminal is open; another window, or this one after a reload, marks the step done.
  seen = 'second';
  await open().completeStep(runId, 'Implemented by hand');
  let [run] = chat.snapshot().runs;
  assert.equal(run.steps[0].status, 'done', 'the step is not failed, and nothing is put back');
  assert.equal(run.steps[0].summary, `Implemented by hand\n${changedNotice(kb)}`);
  assert.equal(run.steps[0].knowledge, undefined, 'nothing is kept once the step is done');
  assert.ok(chat.snapshot().entries.some(entry => entry.author === 'Implement' && entry.text === `Implemented by hand\n${changedNotice(kb)}`), 'the reply in the chat says it too');
  assert.deepEqual(asked, [kb, kb]);
  await assert.rejects(chat.completeStep(runId), /only after continuing it in a terminal/);

  // Nothing changed while the next terminal was open: nothing is said.
  await chat.startTerminalStep(runId);
  await chat.completeStep(runId);
  [run] = chat.snapshot().runs;
  assert.equal(run.steps[1].summary, 'Done in the terminal.');

  // Git could not describe the folder when the terminal started: a change to it could not be seen, so it is not given.
  const unchecked = 'The knowledge repository was not given to this worker: it could not be checked before the step, so a change to it during the step could not be seen.';
  seen = undefined;
  const blind = await chat.startTerminalStep(runId);
  assert.deepEqual(blind.knowledge, { given: false, reason: unchecked });
  assert.deepEqual(blind.readDirs, []);
  assert.ok(!blind.system.includes('Team knowledge'), 'the session is told nothing about it');
  assert.equal(chat.snapshot().runs[0].steps[2].knowledge, undefined);
  assert.equal(chat.snapshot().entries.filter(entry => entry.author === 'Squad' && entry.text === unchecked).length, 1, 'the person reads why');
  seen = 'third';
  await chat.completeStep(runId);
  [run] = chat.snapshot().runs;
  assert.equal(run.steps[2].summary, 'Done in the terminal.', 'a folder the terminal did not get is not compared');

  // Git cannot describe the folder at Mark step done: it was removed, or is no repository any more. The step says so.
  let now = 'before';
  const gone = await knowledgeSetup(t, answers, () => now);
  const other = gone.open();
  await other.send('Do it');
  await settle(other);
  await (await other.approve(other.snapshot().plan.id)).finished;
  const otherRun = other.snapshot().runs[0].id;
  await other.startTerminalStep(otherRun);
  assert.deepEqual(other.snapshot().runs[0].steps[0].knowledge, { root: gone.kb, look: 'before' });
  now = undefined;
  await other.completeStep(otherRun, 'Fixed by hand');
  [run] = other.snapshot().runs;
  assert.equal(run.steps[0].status, 'done', 'the step is not failed');
  assert.equal(run.steps[0].summary, `Fixed by hand\n${uncheckedNotice(gone.kb)}`);
  assert.ok(other.snapshot().entries.some(entry => entry.author === 'Implement' && entry.text === `Fixed by hand\n${uncheckedNotice(gone.kb)}`), 'the reply in the chat says it too');
});

test('one terminal takes a step, and none takes a step that started headless while the terminal was being prepared', async t => {
  const answers = request => request.mode === 'plan'
    ? report({ reply: 'Go', tasks: [{ role: 'Implement', brief: 'Do it' }, { role: 'Review', brief: 'Review it' }] })
    : report({ status: 'done', summary: 'ok', files_changed: [], tests: '', memory: [] });
  // The knowledge repository answers when the test lets it.
  let gate = Promise.resolve();
  const { open } = await knowledgeSetup(t, answers, () => 'same', undefined, kb => ({
    knowledge: async () => { await gate; return { root: kb, context: `Team knowledge (read-only): ${kb}` }; }
  }));
  const chat = open();
  await chat.send('Do it');
  await settle(chat);
  await (await chat.approve(chat.snapshot().plan.id)).finished;
  const runId = chat.snapshot().runs[0].id;
  const said = role => chat.snapshot().entries.filter(entry => entry.text.startsWith(`${role} continues in a terminal`)).length;

  // A click in the view and an MCP client at the same time: one terminal opens, the other is refused.
  const both = await Promise.allSettled([chat.startTerminalStep(runId), chat.startTerminalStep(runId)]);
  assert.deepEqual(both.map(result => result.status).sort(), ['fulfilled', 'rejected']);
  assert.match(both.find(result => result.status === 'rejected').reason.message, /Implement is open in a terminal/);
  assert.equal(said('Implement'), 1);
  await chat.completeStep(runId);

  // Review starts headless while its terminal waits for the knowledge repository: the terminal is refused.
  let release;
  gate = new Promise(resolve => { release = resolve; });
  const opening = chat.startTerminalStep(runId);
  const started = await chat.runStep(runId);
  release();
  await assert.rejects(opening, /Wait for the current run|changed while its terminal was being prepared/);
  await started.finished;
  const [run] = chat.snapshot().runs;
  assert.equal(run.steps[1].status, 'done', 'the headless step is not taken over');
  assert.equal(run.steps[1].summary, 'ok');
  assert.equal(run.steps[1].knowledge, undefined);
  assert.equal(said('Review'), 0);
});

test('Skip step and Finish run compare the knowledge repository a step continued in a terminal was given, as Mark step done does', async t => {
  const answers = request => request.mode === 'plan'
    ? report({ reply: 'Go', tasks: [{ role: 'Implement', brief: 'Do it' }, { role: 'Review', brief: 'Review it' }, { role: 'Tests', brief: 'Test it' }] })
    : report({ status: 'done', summary: 'ok', files_changed: [], tests: '', memory: [] });
  let seen = 'first';
  const { open, kb } = await knowledgeSetup(t, answers, () => seen);
  const chat = open();
  await chat.send('Do it');
  await settle(chat);
  await (await chat.approve(chat.snapshot().plan.id)).finished;
  const runId = chat.snapshot().runs[0].id;

  // Changed while the terminal was open, then skipped: the step and the chat say so.
  await chat.startTerminalStep(runId);
  seen = 'second';
  await chat.skipStep(runId);
  let [run] = chat.snapshot().runs;
  assert.deepEqual([run.steps[0].status, run.steps[0].summary, run.steps[0].knowledge], ['skipped', changedNotice(kb), undefined]);
  assert.ok(chat.snapshot().entries.some(entry => entry.author === 'Squad' && entry.text === `Skipped Implement.\n${changedNotice(kb)}`));

  // Nothing changed: skipped as before, with nothing said.
  await chat.startTerminalStep(runId);
  await chat.skipStep(runId);
  [run] = chat.snapshot().runs;
  assert.deepEqual([run.steps[1].status, run.steps[1].summary], ['skipped', undefined]);
  assert.equal(chat.snapshot().entries.at(-1).text, 'Skipped Review.');

  // The run is finished while Tests is in a terminal, and git cannot describe the folder any more.
  await chat.startTerminalStep(runId);
  seen = undefined;
  await chat.finish(runId);
  [run] = chat.snapshot().runs;
  assert.equal(run.status, 'stopped');
  assert.deepEqual([run.steps[2].status, run.steps[2].summary, run.steps[2].knowledge], ['skipped', uncheckedNotice(kb), undefined]);
  assert.ok(chat.snapshot().entries.some(entry => entry.author === 'Squad' && entry.run === runId && entry.text === `Skipped Tests.\n${uncheckedNotice(kb)}`));
});

const resumedChanged = (role, folder) => `The knowledge repository changed while the ${role} session resumed in a terminal was open. Workers must not change it: check ${basename(folder)} with git status.`;
const resumedUnchecked = (role, folder) => `The knowledge repository could not be checked when the ${role} session resumed in a terminal ended: it may have been changed or removed. Check ${basename(folder)} with git status.`;

test('a worker session resumed in a terminal may read the knowledge repository, which is compared when the terminal ends', async t => {
  const answers = request => request.mode === 'plan'
    ? report({ reply: 'Go', tasks: [{ role: 'Implement', brief: 'Do it' }, { role: 'Review', brief: 'Review it' }] })
    : report({ status: 'done', summary: 'ok', files_changed: [], tests: '', memory: [] }, { session_id: `${request.role.toLowerCase()}-session` });
  let seen = 'first';
  const { open, kb, asked } = await knowledgeSetup(t, answers, () => seen);
  const chat = open();
  await chat.send('Do it');
  await settle(chat);
  await (await chat.approve(chat.snapshot().plan.id)).finished;
  const runId = chat.snapshot().runs[0].id;
  await (await chat.runStep(runId)).finished;
  const cwd = chat.snapshot().runs[0].trees[0].path;
  await assert.rejects(chat.resumeKnowledge(runId, 'no-such-session', cwd), /no longer available/);
  const [session] = chat.snapshot().runs[0].sessions;
  assert.deepEqual([session.sessionId, session.step, session.knowledge], ['implement-session', 0, kb], 'a session keeps its step and the folder its worker was given');

  // Implement is done, so no step compares the folder: the end of the terminal does.
  asked.length = 0;
  let resumed = await chat.resumeKnowledge(runId, 'implement-session', cwd);
  assert.deepEqual([resumed.readDirs, resumed.closedDirs, resumed.knowledge], [[kb], [], { given: true, folder: kb }]);
  assert.deepEqual(asked, [kb], 'what git sees is kept when the terminal opens');
  assert.equal(typeof resumed.ended, 'function');
  seen = 'second';
  await resumed.ended();
  assert.ok(chat.snapshot().entries.some(entry => entry.author === 'Squad' && entry.run === runId && entry.text === resumedChanged('Implement', kb)));
  assert.deepEqual(chat.snapshot().runs[0].steps.map(step => step.summary), ['ok', undefined], 'the done step is left as it was');
  assert.deepEqual(chat.resumed, [], 'the closed terminal keeps nothing');

  // Nothing changed meanwhile: nothing is said.
  const count = chat.snapshot().entries.length;
  resumed = await chat.resumeKnowledge(runId, 'implement-session', cwd);
  await resumed.ended();
  assert.equal(chat.snapshot().entries.length, count);

  // Git cannot describe the folder when the terminal ends.
  resumed = await chat.resumeKnowledge(runId, 'implement-session', cwd);
  seen = undefined;
  await resumed.ended();
  assert.equal(chat.snapshot().entries.at(-1).text, resumedUnchecked('Implement', kb));

  // Nor when the terminal opens: the folder is not given, and the person reads why once. Its worker had the folder and
  // its instructions name it, so the rules still close it, without the folder to read.
  const unchecked = 'The knowledge repository was not given to this worker: it could not be checked before the step, so a change to it during the step could not be seen.';
  for (let time = 0; time < 2; time++) {
    resumed = await chat.resumeKnowledge(runId, 'implement-session', cwd);
    assert.deepEqual([resumed.readDirs, resumed.closedDirs, resumed.knowledge, resumed.ended], [[], [kb], { given: false, reason: unchecked }, undefined]);
  }
  assert.equal(chat.snapshot().entries.filter(entry => entry.text === unchecked).length, 1);
  // A worker that was not given it is told nothing of it; a session kept by an earlier version may have had it.
  await chat.updateRun(runId, saved => {
    const { knowledge: _given, ...kept } = saved.sessions[0];
    saved.sessions.push({ ...kept, sessionId: 'plain-session' }, { role: 'Implement', profileId: kept.profileId, profile: kept.profile, sessionId: 'old-session', repo: kept.repo });
  });
  assert.deepEqual((await chat.resumeKnowledge(runId, 'plain-session', cwd)).closedDirs, []);
  assert.deepEqual((await chat.resumeKnowledge(runId, 'old-session', cwd)).closedDirs, [kb]);

  // A path cmd.exe would read, for a .cmd install, and none in use.
  seen = 'third';
  const withheld = 'The knowledge repository was not given to this worker: its path holds a character the read-only rule cannot express.';
  const odd = await knowledgeSetup(t, answers, () => 'same', 'xdev-knowledge R&D ');
  const other = odd.open();
  await other.send('Do it');
  await settle(other);
  await (await other.approve(other.snapshot().plan.id)).finished;
  const otherRun = other.snapshot().runs[0].id;
  await (await other.runStep(otherRun)).finished;
  const otherTree = other.snapshot().runs[0].trees[0].path;
  assert.deepEqual((await other.resumeKnowledge(otherRun, 'implement-session', otherTree)).knowledge, { given: true, folder: odd.kb });
  assert.deepEqual(await other.resumeKnowledge(otherRun, 'implement-session', otherTree, true), { readDirs: [], closedDirs: [], knowledge: { given: false, reason: withheld } });
  // None in use now: the folder the session's worker had, which its instructions name, still gets the rules, unless a
  // .cmd install cannot be given its path.
  other.host.knowledge = async () => undefined;
  const none = { given: false, reason: 'No knowledge repository is in use in this window.' };
  assert.deepEqual(await other.resumeKnowledge(otherRun, 'implement-session', otherTree), { readDirs: [], closedDirs: [odd.kb], knowledge: none });
  assert.deepEqual(await other.resumeKnowledge(otherRun, 'implement-session', otherTree, true), { readDirs: [], closedDirs: [], knowledge: none });
});

test('a resumed worker session is compared when its terminal closes, also around a step of its own in a terminal, and a change is said once', async t => {
  const answers = request => request.mode === 'plan'
    ? report({ reply: 'Go', tasks: [{ role: 'Implement', brief: 'Do it' }] })
    : report({ status: 'blocked', summary: 'Which table?', question: 'Which table?', files_changed: [], tests: '', memory: [] }, { session_id: 'impl-session' });
  let seen = 'first';
  const blocked = async () => {
    const made = await knowledgeSetup(t, answers, () => seen);
    const chat = made.open();
    await chat.send('Do it');
    await settle(chat);
    await (await chat.approve(chat.snapshot().plan.id)).finished;
    const runId = chat.snapshot().runs[0].id;
    await (await chat.runStep(runId)).finished;
    assert.equal(chat.snapshot().runs[0].steps[0].status, 'blocked');
    const said = text => chat.snapshot().entries.filter(entry => entry.text === text).length;
    return { chat, kb: made.kb, runId, cwd: chat.snapshot().runs[0].trees[0].path, said };
  };

  // Resumed while its step waits in a terminal, and kept open after Mark step done: the step says what changed until
  // then, and the end of the terminal what changed after, compared from Mark step done's look.
  let { chat, kb, runId, cwd, said } = await blocked();
  await chat.startTerminalStep(runId);
  seen = 'second';
  const resumed = await chat.resumeKnowledge(runId, 'impl-session', cwd);
  assert.deepEqual(resumed.knowledge, { given: true, folder: kb });
  assert.equal(typeof resumed.ended, 'function', 'the end of the terminal is always compared');
  assert.deepEqual(chat.snapshot().runs[0].steps[0].knowledge, { root: kb, look: 'first' }, 'the step keeps its own look');
  await chat.completeStep(runId, 'Answered by hand');
  assert.equal(chat.snapshot().runs[0].steps[0].summary, `Answered by hand\n${changedNotice(kb)}`);
  seen = 'third';
  await resumed.ended();
  assert.equal(said(resumedChanged('Implement', kb)), 1, 'what changed after Mark step done');
  assert.deepEqual(chat.resumed, [], 'the closed terminal keeps nothing');

  // Resumed before its step continues in a terminal: the step takes the session's look, so it also says what the
  // session changed before. That terminal closes while the step waits and says nothing; another, resumed after the step
  // opened, says nothing either when nothing changed after Skip step.
  seen = 'first';
  ({ chat, kb, runId, cwd, said } = await blocked());
  const early = await chat.resumeKnowledge(runId, 'impl-session', cwd);
  seen = 'second';
  await chat.startTerminalStep(runId);
  assert.deepEqual(chat.snapshot().runs[0].steps[0].knowledge, { root: kb, look: 'first' });
  const late = await chat.resumeKnowledge(runId, 'impl-session', cwd);
  await early.ended();
  assert.equal(said(resumedChanged('Implement', kb)), 0, 'the step says it later, for both');
  await chat.skipStep(runId);
  assert.equal(chat.snapshot().runs[0].steps[0].summary, `Which table?\n${changedNotice(kb)}`);
  await late.ended();
  assert.equal(said(resumedChanged('Implement', kb)), 0, 'the change Skip step said is not said again');
  assert.deepEqual(chat.resumed, []);

  // A session belongs to the step whose worker ran it, also after a step was put before it, and to no other step of
  // the same role. An earlier Implement step's session is compared on its own while the later one waits in a terminal.
  seen = 'first';
  ({ chat, kb, runId, cwd, said } = await blocked());
  await chat.updateRun(runId, saved => {
    insertSteps(saved, 0, [{ ...saved.steps[0], brief: 'Do it first', status: 'done', summary: 'ok', question: undefined }]);
    saved.sessions.push({ ...saved.sessions[0], sessionId: 'first-session', step: 0 });
  });
  assert.deepEqual(chat.snapshot().runs[0].sessions.map(part => [part.sessionId, part.step, part.knowledge]), [['impl-session', 1, kb], ['first-session', 0, kb]]);
  await chat.startTerminalStep(runId);
  const own = await chat.resumeKnowledge(runId, 'impl-session', cwd);
  const first = await chat.resumeKnowledge(runId, 'first-session', cwd);
  seen = 'second';
  await own.ended();
  await first.ended();
  assert.equal(said(resumedChanged('Implement', kb)), 1, 'the earlier session is not left to a step that is not its own');
  await chat.completeStep(runId);
  assert.equal(chat.snapshot().runs[0].steps[1].summary, `Done in the terminal.\n${changedNotice(kb)}`, 'the later step says it for its own session');

  // A terminal that did not get the folder keeps nothing to compare: the session resumed with it compares on its own.
  seen = 'first';
  ({ chat, kb, runId, cwd, said } = await blocked());
  seen = undefined;
  assert.equal((await chat.startTerminalStep(runId)).knowledge.given, false);
  seen = 'now';
  const alone = await chat.resumeKnowledge(runId, 'impl-session', cwd);
  assert.equal(chat.snapshot().runs[0].steps[0].knowledge, undefined, 'nothing is saved on the step');
  seen = 'later';
  await chat.skipStep(runId);
  assert.equal(chat.snapshot().runs[0].steps[0].summary, 'Which table?');
  await alone.ended();
  assert.equal(said(resumedChanged('Implement', kb)), 1);
});

const blockedAnswers = request => request.mode === 'plan'
  ? report({ reply: 'Go', tasks: [{ role: 'Implement', brief: 'Do it' }] })
  : report({ status: 'blocked', summary: 'Which table?', question: 'Which table?', files_changed: [], tests: '', memory: [] }, { session_id: 'impl-session' });

/** A run whose Implement step, blocked on a question, waits in a terminal with the knowledge repository; its session is 'impl-session'. */
async function inTerminal(t, look) {
  const made = await knowledgeSetup(t, blockedAnswers, look);
  const chat = made.open();
  await chat.send('Do it');
  await settle(chat);
  await (await chat.approve(chat.snapshot().plan.id)).finished;
  const runId = chat.snapshot().runs[0].id;
  await (await chat.runStep(runId)).finished;
  await chat.startTerminalStep(runId);
  const said = text => chat.snapshot().entries.filter(entry => entry.text === text).length;
  return { chat, kb: made.kb, runId, cwd: chat.snapshot().runs[0].trees[0].path, said };
}

test('Finish run compares a step in a terminal just before it writes, by what the step keeps, also when a step was put before it or a session of it closed meanwhile', async t => {
  let seen = 'first';
  const { chat, kb, runId, cwd, said } = await inTerminal(t, () => seen);
  const resumed = await chat.resumeKnowledge(runId, 'impl-session', cwd);
  const worktrees = chat.host.worktrees;
  const commit = worktrees.commit;
  worktrees.commit = async function (tree, message) {
    // While Finish run commits: review feedback puts a step before the one in the terminal, and the session changes the
    // folder and closes, which leaves it to that step.
    await chat.updateRun(runId, saved => {
      insertSteps(saved, 0, [{ ...saved.steps[0], brief: 'Feedback', status: 'pending', summary: undefined, question: undefined, knowledge: undefined }]);
    });
    seen = 'second';
    await resumed.ended();
    assert.equal(said(resumedChanged('Implement', kb)), 0, 'the session leaves it to its step');
    return commit.call(this, tree, message);
  };
  await chat.finish(runId);
  const [run] = chat.snapshot().runs;
  assert.deepEqual(run.steps.map(step => [step.brief, step.status, step.knowledge]), [['Feedback', 'skipped', undefined], ['Do it', 'skipped', undefined]]);
  assert.equal(run.steps[1].summary, `Which table?\n${changedNotice(kb)}`, 'the step that moved is compared, with what the session changed');
  assert.equal(said(`Skipped Implement.\n${changedNotice(kb)}`), 1);
  assert.equal(said(resumedChanged('Implement', kb)), 0, 'said once, by the step');
  assert.deepEqual(chat.resumed, []);
});

test('Remove run compares a step in a terminal, also for a session of it that closed while it waited, and the chat says it', async t => {
  let seen = 'first';
  let { chat, kb, runId, cwd, said } = await inTerminal(t, () => seen);
  const closing = await chat.resumeKnowledge(runId, 'impl-session', cwd);
  const open = await chat.resumeKnowledge(runId, 'impl-session', cwd);
  seen = 'second';
  await closing.ended();
  assert.equal(said(resumedChanged('Implement', kb)), 0, 'left to the step');
  let name = runName(chat.run(runId));
  await chat.removeRun(runId);
  assert.equal(chat.run(runId), undefined);
  assert.equal(said(`The knowledge repository changed while Implement was in a terminal of the run “${name}”, which was removed. Workers must not change it: check ${basename(kb)} with git status.`), 1);
  // The session still open compares from the look taken at the removal: nothing changed since, so nothing more is said.
  await open.ended();
  assert.equal(said(resumedChanged('Implement', kb)), 0);
  assert.deepEqual(chat.resumed, []);

  // Git cannot describe the folder at the removal.
  seen = 'first';
  ({ chat, kb, runId, said } = await inTerminal(t, () => seen));
  name = runName(chat.run(runId));
  seen = undefined;
  await chat.removeRun(runId);
  assert.equal(said(`The knowledge repository could not be checked when the run “${name}” was removed while Implement was in a terminal: it may have been changed or removed. Check ${basename(kb)} with git status.`), 1);
});

test('review feedback is refused when a step of the run started while the accounts were read, and that step keeps its place', async t => {
  const answers = request => request.mode === 'plan'
    ? report({ reply: 'Go', tasks: [{ role: 'Implement', brief: 'Do it' }, { role: 'Review', brief: 'Review it' }] })
    : report({ status: 'done', summary: `${request.role} ok`, files_changed: [], tests: '', memory: [] }, { session_id: `${request.role.toLowerCase()}-session` });
  const { open } = await setup(t, answers);
  const chat = open();
  await chat.send('Do it');
  await settle(chat);
  await (await chat.approve(chat.snapshot().plan.id)).finished;
  const runId = chat.snapshot().runs[0].id;
  await (await chat.runStep(runId)).finished;
  // The accounts answer the request for changes only when the test lets them; Review starts meanwhile.
  const profiles = chat.host.profiles;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let first = true;
  chat.host.profiles = async () => {
    if (first) {
      first = false;
      await gate;
    }
    return profiles();
  };
  const asking = chat.requestChanges(runId, 'Use tabs');
  const started = await chat.runStep(runId);
  release();
  await assert.rejects(asking, /Wait for the current run or stop it first/);
  await started.finished;
  const [run] = chat.snapshot().runs;
  assert.deepEqual(run.steps.map(step => [step.role, step.status, step.summary]), [['Implement', 'done', 'Implement ok'], ['Review', 'done', 'Review ok']]);
  assert.deepEqual(run.sessions.map(part => [part.sessionId, part.step]), [['implement-session', 0], ['review-session', 1]]);
});

test('a session that closes while its step is being compared is covered by a look the step takes after it, and said once', async t => {
  // Between the step's look and its write, the session changes the folder and closes: the step looks again.
  let seen = 'first';
  let { chat, kb, runId, cwd, said } = await inTerminal(t, () => seen);
  let session = await chat.resumeKnowledge(runId, 'impl-session', cwd);
  const fingerprint = chat.host.fingerprint;
  let once = true;
  chat.host.fingerprint = async folder => {
    const look = await fingerprint(folder);
    if (once) {
      once = false;
      seen = 'second';
      await session.ended();
    }
    return look;
  };
  await chat.completeStep(runId, 'Answered by hand');
  assert.equal(chat.snapshot().runs[0].steps[0].summary, `Answered by hand\n${changedNotice(kb)}`, 'the step looked again');
  assert.equal(said(resumedChanged('Implement', kb)), 0);
  assert.deepEqual(chat.resumed, []);

  // While the write that ends the step is saved, the folder changes again and the session closes: it waits for the
  // write, and compares from the step's look, so it says the later change and not the one the step said.
  seen = 'first';
  ({ chat, kb, runId, cwd, said } = await inTerminal(t, () => seen));
  session = await chat.resumeKnowledge(runId, 'impl-session', cwd);
  seen = 'second';
  const storage = chat.storage;
  const update = storage.update;
  let closing;
  storage.update = async (key, value) => {
    if (!closing && value.runs?.[0]?.steps[0]?.status === 'skipped') {
      seen = 'third';
      closing = session.ended();
    }
    return update.call(storage, key, value);
  };
  await chat.skipStep(runId);
  await closing;
  assert.equal(chat.snapshot().runs[0].steps[0].summary, `Which table?\n${changedNotice(kb)}`);
  assert.equal(said(resumedChanged('Implement', kb)), 1, 'only what changed after the step was compared');
  assert.deepEqual(chat.resumed, []);
});

test('a resumed session gets the rules for each folder its workers were given that still exists, besides the one in use', async t => {
  let seen = 'first';
  const { chat, kb, runId, cwd } = await inTerminal(t, () => seen);
  const other = await mkdtemp(join(tmpdir(), 'xdev-knowledge-other-'));
  t.after(() => rm(other, { recursive: true, force: true }));
  // Another repository is chosen now: it is given, and the one the session's worker had is closed by the rules.
  chat.host.knowledge = async () => ({ root: other, context: `Team knowledge (read-only): ${other}` });
  let resumed = await chat.resumeKnowledge(runId, 'impl-session', cwd);
  assert.deepEqual([resumed.readDirs, resumed.closedDirs], [[other], [kb]]);
  // Git cannot describe the one in use, which the session's worker never had: only the earlier one is closed.
  seen = undefined;
  resumed = await chat.resumeKnowledge(runId, 'impl-session', cwd);
  assert.deepEqual([resumed.readDirs, resumed.closedDirs], [[], [kb]]);
  // A folder that is gone gets no rule.
  await rm(kb, { recursive: true, force: true });
  chat.host.knowledge = async () => undefined;
  resumed = await chat.resumeKnowledge(runId, 'impl-session', cwd);
  assert.deepEqual([resumed.readDirs, resumed.closedDirs], [[], []]);
});

test('a step continued in a terminal does not get a knowledge repository no rule can close, and the person reads why once', async t => {
  const answers = request => request.mode === 'plan'
    ? report({ reply: 'Go', tasks: [{ role: 'Implement', brief: 'Do it' }, { role: 'Review', brief: 'Review it' }] })
    : report({ status: 'done', summary: 'ok', files_changed: [], tests: '', memory: [] });
  const withheld = {
    path: 'The knowledge repository was not given to this worker: its path holds a character the read-only rule cannot express.',
    holds: 'The knowledge repository was not given to this worker: it holds the worker\'s working directory, so the read-only rule would stop the worker\'s own edits.'
  };
  const plain = step => {
    assert.deepEqual(step.readDirs, []);
    assert.ok(!step.system.includes('Team knowledge'), 'the session is told nothing about it');
  };

  // A path no rule can express: the headless worker and the terminal after it both go without, and it is said once.
  const odd = await knowledgeSetup(t, answers, () => 'same', 'xdev-knowledge (odd) ');
  let chat = odd.open();
  await chat.send('Do it');
  await settle(chat);
  await (await chat.approve(chat.snapshot().plan.id)).finished;
  await (await chat.runStep(chat.snapshot().runs[0].id)).finished;
  let step = await chat.startTerminalStep(chat.snapshot().runs[0].id);
  assert.deepEqual(step.knowledge, { given: false, reason: withheld.path });
  plain(step);
  assert.equal(chat.snapshot().entries.filter(entry => entry.author === 'Squad' && entry.text === withheld.path).length, 1);
  assert.equal(chat.snapshot().runs[0].steps[1].knowledge, undefined);
  assert.deepEqual(odd.asked, [], 'a folder nobody got is not looked at');

  // The repository holds the worktree. A headless Review only reads and gets it; in a terminal the person can have Review
  // edit, so the rule would close its own worktree, and the terminal goes without.
  const holder = await knowledgeSetup(t, answers, () => 'same', undefined, folder => ({ folder: () => join(folder, 'app') }));
  chat = holder.open();
  await chat.send('Do it');
  await settle(chat);
  await (await chat.approve(chat.snapshot().plan.id)).finished;
  const runId = chat.snapshot().runs[0].id;
  await chat.skipStep(runId);
  holder.asked.length = 0;
  step = await chat.startTerminalStep(runId);
  assert.equal(step.role, 'Review');
  assert.deepEqual(step.knowledge, { given: false, reason: withheld.holds });
  plain(step);
  assert.deepEqual(holder.asked, []);
  await chat.completeStep(runId);
  assert.equal(chat.snapshot().runs[0].steps[1].summary, 'Done in the terminal.');
  assert.equal(chat.snapshot().entries.filter(entry => entry.text === withheld.holds).length, 1);

  // Claude Code is a .cmd install, which cmd.exe starts: a path with & cannot reach it, so the terminal goes without
  // the folder and still opens. Without cmd.exe the same folder is given.
  const amp = await knowledgeSetup(t, answers, () => 'same', 'xdev-knowledge R&D ');
  chat = amp.open();
  await chat.send('Do it');
  await settle(chat);
  await (await chat.approve(chat.snapshot().plan.id)).finished;
  const ampRun = chat.snapshot().runs[0].id;
  amp.asked.length = 0;
  step = await chat.startTerminalStep(ampRun, undefined, true);
  assert.deepEqual(step.knowledge, { given: false, reason: withheld.path });
  plain(step);
  assert.deepEqual(amp.asked, [], 'a folder the terminal does not get is not looked at');
  await chat.completeStep(ampRun);
  step = await chat.startTerminalStep(ampRun);
  assert.deepEqual(step.knowledge, { given: true, folder: amp.kb });
  assert.equal(chat.snapshot().entries.filter(entry => entry.text === withheld.path).length, 1);

  // No knowledge repository: the terminal opens as before, and the reason says none is in use.
  const none = await setup(t, answers);
  chat = none.open();
  await chat.send('Do it');
  await settle(chat);
  await (await chat.approve(chat.snapshot().plan.id)).finished;
  step = await chat.startTerminalStep(chat.snapshot().runs[0].id);
  assert.deepEqual(step.knowledge, { given: false, reason: 'No knowledge repository is in use in this window.' });
  plain(step);
  assert.match(step.system, /^Make the code changes for your task in this git worktree\.[^\n]*$/, 'the instructions of the role alone');
});

test('a repository that left the workspace stops the approval before any worktree', async t => {
  const { open, worktrees } = await setup(t, request => request.mode === 'plan'
    ? report({ reply: 'Go', tasks: [{ role: 'Implement', brief: 'Do it', repo: 'tools' }] })
    : report({ status: 'done', summary: 'ok', files_changed: [], tests: '', memory: [] }), {
    repositories: async () => ['.', 'tools'], repositoryPath: () => undefined
  });
  const chat = open();
  await chat.send('Do it');
  await settle(chat);
  const started = await chat.approve(chat.snapshot().plan.id);
  await started.finished.catch(() => undefined);
  assert.equal(worktrees.created.length, 0);
  assert.match(chat.snapshot().entries.map(entry => entry.text).join('\n'), /tools is no longer in this workspace/);
});

test('worktree changes list staged and new files, and discard restores or deletes them', async t => {
  const root = await mkdtemp(join(tmpdir(), 'xdev-changes-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const run = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  run('config', 'user.email', 'dev@example.com');
  run('config', 'user.name', 'Dev');
  await writeFile(join(repo, 'a.txt'), 'one\ntwo\n');
  run('add', '.');
  run('commit', '-q', '-m', 'init');
  const worktrees = new Worktrees(join(root, 'trees'));
  const tree = await worktrees.create(repo, 'abcdef12-aaaa-bbbb-cccc-dddddddddddd');
  await writeFile(join(tree.path, 'a.txt'), 'one\nTWO\nthree\n');
  await writeFile(join(tree.path, 'b.txt'), 'new\n');
  const changes = await worktrees.changes(tree);
  assert.deepEqual(changes.map(file => [file.path, file.status, file.added, file.removed]), [['a.txt', 'modified', 2, 1], ['b.txt', 'added', 1, 0]]);
  assert.match(changes[0].patch, /^@@ .* @@\n one\n-two\n\+TWO\n\+three$/);
  await assert.rejects(worktrees.discard(tree, '../a.txt'), /no changes/);
  await worktrees.discard(tree, 'a.txt');
  await worktrees.discard(tree, 'b.txt');
  assert.equal(await readFile(join(tree.path, 'a.txt'), 'utf8'), 'one\ntwo\n');
  await assert.rejects(readFile(join(tree.path, 'b.txt')));
  assert.deepEqual(await worktrees.changes(tree), []);
});

test('leftover Squad worktrees are found and cleaned, keeping unmerged branches', async t => {
  const root = await mkdtemp(join(tmpdir(), 'xdev-leftover-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const run = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  run('config', 'user.email', 'dev@example.com');
  run('config', 'user.name', 'Dev');
  await writeFile(join(repo, 'a.txt'), 'one\n');
  run('add', '.');
  run('commit', '-q', '-m', 'init');
  const worktrees = new Worktrees(join(root, 'trees'));
  const merged = await worktrees.create(repo, 'aaaaaaaa-0000-0000-0000-000000000000');
  const unmerged = await worktrees.create(repo, 'bbbbbbbb-0000-0000-0000-000000000000');
  const tracked = await worktrees.create(repo, 'cccccccc-0000-0000-0000-000000000000');
  await writeFile(join(unmerged.path, 'b.txt'), 'new\n');
  await worktrees.commit(unmerged, 'work');
  run('worktree', 'add', '-q', '-b', 'feature/other', join(root, 'other'));

  const found = await worktrees.leftovers(repo, new Set([tracked.path]));
  assert.deepEqual(found.map(item => [item.branch, item.merged]).sort(), [['xdev/squad/aaaaaaaa', true], ['xdev/squad/bbbbbbbb', false]]);
  assert.ok(found.every(item => item.changed > 0));
  for (const item of found) await worktrees.clean(item);
  const branches = run('branch', '--list');
  assert.doesNotMatch(branches, /aaaaaaaa/, 'merged branch deleted');
  assert.match(branches, /bbbbbbbb/, 'unmerged branch kept');
  assert.match(branches, /cccccccc/, 'tracked run untouched');
  assert.match(branches, /feature\/other/, 'other worktrees untouched');
  assert.deepEqual((await worktrees.leftovers(repo, new Set([tracked.path]))).length, 0);
  void merged;
});

test('one run spans repositories: a worktree per repository, steps in their own, feedback reopens the run', async t => {
  const repos = ['api', 'web'];
  const { open, runs, worktrees } = await setup(t, request => {
    if (request.mode === 'plan') {
      return report({ reply: 'API then screen', tasks: [
        { role: 'Implement', brief: 'Add GET /bills', repo: 'api' },
        { role: 'Implement', brief: 'Show bills', repo: 'web/' },
        { role: 'Review', brief: 'Review the screen', repo: 'nope' }
      ] });
    }
    if (JSON.parse(request.prompt).repository === 'api') {
      request.onActivity?.({ kind: 'failed', text: 'node --test' });
      if (request.role === 'Implement') request.onActivity?.({ kind: 'denied', text: 'npm run build' });
    }
    return report({ status: 'done', summary: `${request.role} in ${JSON.parse(request.prompt).repository}`, files_changed: ['x.ts'], tests: '', memory: [] });
  }, { repositories: async () => repos });
  const chat = open();
  await chat.send('Bills end to end');
  await settle(chat);
  const { plan } = chat.snapshot();
  assert.deepEqual(plan.jobs.map(job => [job.role, job.repo]), [['Implement', 'api'], ['Implement', 'web'], ['Review', undefined]],
    'a repository outside the list is dropped, and nothing in the plan suggests another');
  await assert.rejects(chat.approve(plan.id), /Choose the repository for Review/);
  await assert.rejects(chat.approve(plan.id, undefined, 'human', ['api', 'web', '../x']), /Choose the repository for Review/);
  await (await chat.approve(plan.id, undefined, 'human', ['', '', 'api'])).finished;

  const [run] = chat.snapshot().runs;
  assert.deepEqual(run.trees.map(tree => [tree.target, tree.path]), [['api', `${join('/repo', 'api')}/.wt/${run.id.slice(0, 8)}/1-api`], ['web', `${join('/repo', 'web')}/.wt/${run.id.slice(0, 8)}/2-web`]]);
  assert.match(chat.snapshot().entries.at(-1).text, /ready in 2 repositories \(api, web\)/);
  for (let step = 0; step < 3; step++) await (await chat.runStep(run.id)).finished;
  const [api, web, review] = runs.slice(1);
  assert.equal(api.cwd, run.trees[0].path);
  assert.equal(web.cwd, run.trees[1].path);
  assert.equal(review.cwd, run.trees[0].path, 'the user moved Review to api');
  assert.deepEqual(web.settings.allowedCommands, ['npm test', 'npm run lint'], 'per-repository commands');
  assert.deepEqual(JSON.parse(web.prompt).allowed_commands, ['npm test', 'npm run lint'], 'the worker knows what it may run');
  assert.deepEqual(JSON.parse(web.prompt).other_repositories, ['api']);
  assert.deepEqual(JSON.parse(web.prompt).previous[0], { role: 'Implement', status: 'done', summary: 'Implement in api', files: ['x.ts'], repository: 'api' });
  assert.match(web.system, /change only this one/);

  let done = chat.snapshot().runs[0];
  assert.equal(done.status, 'done');
  assert.deepEqual(done.steps.map(step => step.problems), [1, 0, 0], 'only blocked commands count, not failing ones');
  assert.equal(chat.snapshot().metrics.firstPass, 2 / 3);
  assert.deepEqual(worktrees.committed.map(item => item.tree.path), done.trees.map(tree => tree.path));
  assert.deepEqual(done.trees.map(tree => tree.commit), ['c0ffee', 'c0ffee']);
  assert.match(chat.snapshot().entries.at(-1).text, /Committed 2 changed files to xdev\/squad\/\w+ in api, web/);
  const changes = await chat.changes(run.id);
  assert.deepEqual(changes.map(change => change.repo), ['api', 'web']);
  await assert.rejects(chat.discardFile(run.id, 'src/a.ts'), /Choose a repository/);
  await chat.discardFile(run.id, 'src/a.ts', 'web');
  assert.equal(worktrees.committed.at(-1).tree.path, run.trees[1].path);

  await chat.recordPush(run.id, 'web', { remote: 'origin', target: 'dev', url: 'https://gitlab.example/x/-/merge_requests/7', mergeRequest: true });
  assert.equal(chat.snapshot().runs[0].trees[1].pushed.url, 'https://gitlab.example/x/-/merge_requests/7');
  assert.match(chat.snapshot().entries.at(-1).text, /Pushed xdev\/squad\/\w+ \(web\) to origin, merge request into dev/);

  await assert.rejects(chat.requestChanges(run.id, '  ', 'web'), /Describe the changes/);
  await chat.requestChanges(run.id, 'x.ts: rename the column', 'web');
  done = chat.snapshot().runs[0];
  assert.equal(done.status, 'active', 'feedback reopens a finished run');
  const feedback = done.steps.at(-1);
  assert.deepEqual([feedback.role, feedback.repo, feedback.feedback, feedback.status], ['Implement', 'web', true, 'pending']);
  assert.match(feedback.brief, /x\.ts: rename the column/);
  await (await chat.runStep(run.id)).finished;
  assert.equal(runs.at(-1).cwd, run.trees[1].path);
  assert.equal(chat.snapshot().runs[0].status, 'done');
  assert.equal(chat.snapshot().metrics.runs, 1, 'reopening does not count the run twice');

  await chat.recordMerge(run.id, 'web', 'main');
  await assert.rejects(chat.requestChanges(run.id, 'more', 'web'), /already merged/);
  await chat.removeRun(run.id);
  assert.equal(worktrees.removed.length, 2);
});

// A2 of docs/specs/2026-12-13-squad-ai-efficiency-design.md: the step Request changes adds is a retry too.
async function feedbackRounds(t, options, settings, count = 3) {
  const { workerArguments } = require('../dist/squad-worker.js');
  const { open, runs } = await setup(t, request => {
    if (request.mode === 'plan') return report({ reply: 'One step', tasks: [{ role: 'Implement', brief: 'Add the endpoint' }] });
    return report({ status: 'done', summary: 'Built', files_changed: ['x.ts'], tests: '', memory: [] }, { session_id: `session-${runs.length}` });
  }, {
    settings: () => ({ budgetUsd: 1, allowedCommands: ['npm test'], timeoutMs: 60_000, ...settings }),
    options: () => ({ resumeFeedback: true, ...options })
  });
  const chat = open();
  await chat.send('Add it');
  await settle(chat);
  await (await chat.approve(chat.snapshot().plan.id)).finished;
  const runId = chat.snapshot().runs[0].id;
  await (await chat.runStep(runId)).finished;
  const optionOf = (request, name) => {
    const args = workerArguments(request, { system: '/tmp/system.md' });
    const at = args.indexOf(name);
    return at < 0 ? undefined : args[at + 1];
  };
  const feedback = [];
  for (let n = 1; n <= count; n++) {
    await chat.requestChanges(runId, `Change ${n}`);
    const step = chat.snapshot().runs[0].steps.at(-1);
    await (await chat.runStep(runId)).finished;
    feedback.push({ step, request: runs.at(-1), effort: optionOf(runs.at(-1), '--effort'), model: optionOf(runs.at(-1), '--model') });
  }
  return { chat, runs, feedback, entries: () => chat.snapshot().entries };
}

test('A2 check 7: with escalateOnRetry off the feedback steps are as today', async t => {
  const { feedback, entries } = await feedbackRounds(t, { escalateOnRetry: 'off' }, { effort: 'low' });
  assert.deepEqual(feedback.map(item => item.step.effort), [undefined, undefined, undefined]);
  assert.deepEqual(feedback.map(item => item.step.model), [undefined, undefined, undefined]);
  assert.deepEqual(feedback.map(item => item.step.escalated), [undefined, undefined, undefined]);
  assert.deepEqual(feedback.map(item => item.effort), ['low', 'low', 'low']);
  assert.ok(feedback.every(item => item.request.resume), 'each feedback step resumes the session as before');
  assert.equal(entries().some(entry => /escalateOnRetry/.test(entry.text)), false);
});

test('A2 check 7: with effort the first feedback step keeps the base and each later one is a level up, to the cap', async t => {
  const { feedback, entries } = await feedbackRounds(t, { escalateOnRetry: 'effort', escalationMaxEffort: 'high' }, { effort: 'low' }, 4);
  assert.deepEqual(feedback.map(item => item.step.effort), [undefined, 'medium', 'high', 'high']);
  assert.deepEqual(feedback.map(item => item.effort), ['low', 'medium', 'high', 'high']);
  assert.deepEqual(feedback.map(item => item.step.escalated?.length), [undefined, 1, 1, undefined], 'only a raise is recorded');
  assert.ok(feedback.every(item => item.request.resume), 'an effort raise keeps the session');
  const lines = entries().filter(entry => /raised by xdevAi\.squad\.escalateOnRetry/.test(entry.text));
  assert.equal(lines.length, 2, 'one line per raise');
  assert.equal(entries().filter(entry => /no higher effort/.test(entry.text)).length, 1, 'the end of the ladder is said once');
  assert.match(lines[0].text, /effort medium \(was low\)/);
});

test('A2 check 7 and (d): a feedback step at the cap moves to the next model and starts a new session', async t => {
  const { feedback, entries } = await feedbackRounds(
    t, { escalateOnRetry: 'effort+model', escalationMaxEffort: 'high', escalationModels: ['haiku', 'sonnet'] }, { effort: 'high', model: 'haiku' }
  );
  assert.deepEqual(feedback.map(item => item.model), ['haiku', 'sonnet', 'sonnet']);
  assert.ok(feedback[0].request.resume, 'the first feedback step keeps the base and resumes');
  assert.equal(feedback[1].request.resume, undefined, 'a new model does not resume');
  assert.equal(feedback[1].step.resume, undefined);
  assert.equal(feedback[1].step.model, 'sonnet');
  assert.match(JSON.parse(feedback[1].request.prompt).task, /Change 2/);
  assert.ok(entries().some(entry => /model sonnet \(was haiku\)/.test(entry.text) && /does not resume/.test(entry.text)));
});

test('windows sharing the state see a running step, block new work, and recover from a dead window', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { open } = await setup(t, async request => {
    await gate;
    return report({ reply: 'Answer', tasks: [] });
  });
  const first = open();
  const second = open();
  await first.send('Question');
  assert.equal(second.snapshot().remote, true);
  assert.equal(second.snapshot().busy, true);
  assert.match(second.snapshot().status, /Another window is running/);
  await assert.rejects(second.send('Other question'), /Another VS Code window/);
  release();
  await settle(first);
  assert.equal(second.snapshot().busy, false);

  // A window that died mid-run leaves a stale heartbeat: others report an interrupted run and may continue.
  const storage = first.storage;
  const state = storage.get('squadChat.v1');
  await storage.update('squadChat.v1', { ...state, inFlight: { owner: 'gone', beat: Date.now() - 5 * 60_000 } });
  assert.equal(second.snapshot().remote, false);
  assert.match(second.snapshot().status, /interrupted/);
});

test('runs saved by older versions are read as one-repository runs', async t => {
  const { open } = await setup(t, () => report({ reply: 'x', tasks: [] }));
  const chat = open();
  await chat.storage.update('squadChat.v1', { entries: [], runs: [{
    id: 'old', request: 'r', prompt: 'r', time: 1, status: 'done', costUsd: 0, sessions: [], target: 'web',
    repo: '/repo/web', path: '/wt/old', branch: 'xdev/squad/old', base: 'b', commit: 'c', stat: 's', files: 2,
    steps: [{ role: 'Implement', brief: 'b', profile: 'p', kind: 'claude', accountId: 'a', revision: 'r', status: 'done' }]
  }] });
  const [run] = chat.snapshot().runs;
  assert.deepEqual(run.trees, [{ target: 'web', repo: '/repo/web', path: '/wt/old', branch: 'xdev/squad/old', base: 'b', commit: 'c', stat: 's', files: 2 }]);
  assert.equal(run.steps[0].repo, 'web');
  assert.equal(run.path, undefined);
  assert.equal(chat.runTree('old').tree.path, '/wt/old');
});

test('worktrees push to the remote, ask GitLab for a merge request, and hide credentials', async t => {
  const { safeRemoteUrl, mergeRequestUrl, validBranch } = require('../dist/squad-worktree.js');
  assert.equal(safeRemoteUrl('https://user:tok@gitlab.example.com/a/b.git\n'), 'https://gitlab.example.com/a/b.git');
  assert.equal(safeRemoteUrl('git@gitlab.example.com:a/b.git'), 'git@gitlab.example.com:a/b.git');
  assert.equal(mergeRequestUrl('remote:\nremote: View merge request for xdev/squad/1:\nremote:   https://gitlab.example.com/a/b/-/merge_requests/12\nremote:'), 'https://gitlab.example.com/a/b/-/merge_requests/12');
  assert.equal(mergeRequestUrl('remote: Create a pull request for \'x\' on GitHub by visiting:\nremote:      https://github.com/o/r/pull/new/x\n'), 'https://github.com/o/r/pull/new/x');
  assert.equal(mergeRequestUrl('Everything up-to-date'), undefined);
  assert.equal(validBranch('dev'), true);
  assert.equal(validBranch('--upload-pack=x'), false);
  assert.equal(validBranch('a..b'), false);

  const root = await mkdtemp(join(tmpdir(), 'xdev-push-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const remote = join(root, 'remote.git');
  const run = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  execFileSync('git', ['init', '-q', '--bare', '-b', 'dev', remote]);
  run(remote, 'config', 'receive.advertisePushOptions', 'true');
  execFileSync('git', ['init', '-q', '-b', 'dev', repo]);
  run(repo, 'config', 'user.email', 'dev@example.com');
  run(repo, 'config', 'user.name', 'Dev');
  await writeFile(join(repo, 'a.txt'), 'one\n');
  run(repo, 'add', '.');
  run(repo, 'commit', '-q', '-m', 'init');
  run(repo, 'remote', 'add', 'origin', remote);
  run(repo, 'push', '-q', 'origin', 'dev');
  run(repo, 'fetch', '-q', 'origin');

  const worktrees = new Worktrees(join(root, 'trees'));
  const tree = await worktrees.create(repo, '12345678-aaaa', '1-repo');
  assert.equal(tree.path, join(root, 'trees', '12345678', '1-repo'));
  assert.equal(tree.source, 'dev');
  await writeFile(join(tree.path, 'b.txt'), 'new\n');
  await worktrees.commit(tree, 'add b');
  const info = await worktrees.remote(tree);
  assert.deepEqual([info.name, info.host], ['origin', 'other']);
  assert.equal(await worktrees.defaultTarget(tree, 'origin'), 'dev');
  assert.equal(await worktrees.ahead(tree, 'origin', 'dev'), 1);
  await assert.rejects(worktrees.push(tree, { target: '-x', title: 't', mode: 'auto' }), /valid target branch/);
  const pushed = await worktrees.push(tree, { target: 'dev', title: 'Add b\nsecond line', mode: 'gitlab' });
  assert.deepEqual([pushed.remote, pushed.target, pushed.mergeRequest], ['origin', 'dev', true]);
  assert.match(run(remote, 'branch', '--list'), /xdev\/squad\/12345678/);

  // A checkout on a feature branch far from dev: the run starts from origin/dev, so the merge request carries only its own work.
  run(repo, 'checkout', '-q', '-b', 'devstack/feature');
  await writeFile(join(repo, 'local.txt'), 'unmerged feature work\n');
  run(repo, 'add', '.');
  run(repo, 'commit', '-q', '-m', 'feature work');
  const fromDev = await worktrees.create(repo, 'abcdef12-bbbb', undefined, 'origin/dev');
  assert.equal(fromDev.base, run(repo, 'rev-parse', 'origin/dev').trim());
  assert.equal(fromDev.source, 'dev');
  await assert.rejects(readFile(join(fromDev.path, 'local.txt')), 'the feature branch is not in the run');
  const missing = await worktrees.create(repo, 'abcdef13-cccc', undefined, 'origin/nope');
  assert.equal(missing.fallbackFrom, 'origin/nope', 'a missing base branch falls back to the remote default branch');
  await assert.rejects(worktrees.create(repo, 'abcdef14-dddd', undefined, '--upload-pack=x'), /not a valid base branch/);
});

test('one profile can be given to every role at once, keeping each task', async () => {
  const storage = memento();
  const squad = new SquadStore(storage);
  await squad.save('Review', { account: 'api:x', brief: 'Check it', status: 'Ready', blocker: '' });
  await squad.assignAll('claude:1', roleNames);
  for (const role of roleNames) assert.equal(squad.seat(role).account, 'claude:1');
  assert.equal(squad.seat('Review').brief, 'Check it');
});

test('shared state lives in one file that every window reads, falling back to values saved per window', async t => {
  const { FileMemento, workspaceKey } = require('../dist/squad-state.js');
  const root = await mkdtemp(join(tmpdir(), 'xdev-state-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const key = workspaceKey('file:///home/u/project');
  assert.match(key, /^[0-9a-f]{16}$/);
  assert.notEqual(key, workspaceKey('file:///home/u/other'));
  const file = join(root, 'squad-state', `${key}.json`);
  const legacy = memento();
  legacy.keys = () => [...legacy.values.keys()];
  await legacy.update('squad.v1', { seats: { Lead: 'old' } });
  const first = new FileMemento(file, legacy);
  const second = new FileMemento(file);
  assert.deepEqual(first.get('squad.v1'), { seats: { Lead: 'old' } });
  assert.equal(first.get('missing', 5), 5);
  let notified = 0;
  const watching = second.watch(() => { notified++; });
  t.after(() => watching.dispose());
  await first.update('squad.v1', { seats: { Lead: 'new' } });
  assert.deepEqual(second.get('squad.v1'), { seats: { Lead: 'new' } }, 'another window reads the write at once');
  const end = Date.now() + 3_000;
  while (!notified && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 50));
  assert.ok(notified >= 1, 'the other window is told about the change');
  await second.update('other', 1);
  assert.deepEqual(first.get('squad.v1'), { seats: { Lead: 'new' } }, 'writes keep other keys');
  assert.equal(first.get('other'), 1);
  await writeFile(file, '{"broken');
  assert.equal(first.get('other'), 1, 'a damaged file keeps the last good state');
});

test('a new worktree gets submodules and linked node_modules, and never commits the link', async t => {
  const root = await mkdtemp(join(tmpdir(), 'xdev-setup-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  // Local submodules need the file protocol, which git disables by default.
  Object.assign(process.env, { GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_1: 'protocol.file.allow', GIT_CONFIG_VALUE_1: 'always' });
  t.after(() => {
    process.env.GIT_CONFIG_COUNT = '1';
    delete process.env.GIT_CONFIG_KEY_1;
    delete process.env.GIT_CONFIG_VALUE_1;
  });
  const run = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  const init = async (path, file) => {
    execFileSync('git', ['init', '-q', '-b', 'main', path]);
    run(path, 'config', 'user.email', 'dev@example.com');
    run(path, 'config', 'user.name', 'Dev');
    await writeFile(join(path, file), 'x\n');
    run(path, 'add', '.');
    run(path, 'commit', '-q', '-m', 'init');
  };
  const ui = join(root, 'ui');
  const repo = join(root, 'portal');
  await init(ui, 'Button.tsx');
  await init(repo, '.gitignore');
  await writeFile(join(repo, '.gitignore'), 'node_modules/\n');
  run(repo, 'submodule', 'add', '-q', ui, 'packages/ui');
  run(repo, 'add', '.');
  run(repo, 'commit', '-q', '-m', 'submodule');
  const { mkdir } = require('node:fs/promises');
  await mkdir(join(repo, 'node_modules', 'vitest'), { recursive: true });
  await writeFile(join(repo, 'node_modules', 'vitest', 'index.js'), 'module.exports = 1;\n');

  const worktrees = new Worktrees(join(root, 'trees'));
  const tree = await worktrees.create(repo, '99999999-aaaa');
  const { notes, linked } = await worktrees.setup(tree, ['node_modules', '../outside', '/etc', 'missing']);
  assert.deepEqual(notes, []);
  assert.deepEqual(linked, ['node_modules'], 'unsafe and missing paths are skipped');
  assert.equal(await readFile(join(tree.path, 'packages/ui/Button.tsx'), 'utf8'), 'x\n', 'submodule initialized');
  assert.equal(await readFile(join(tree.path, 'node_modules/vitest/index.js'), 'utf8'), 'module.exports = 1;\n', 'node_modules linked');
  const withLinks = { ...tree, linked };
  await writeFile(join(tree.path, 'a.ts'), 'export {};\n');
  assert.deepEqual((await worktrees.changes(withLinks)).map(change => change.path), ['a.ts']);
  await worktrees.commit(withLinks, 'add a');
  assert.deepEqual(run(tree.path, 'show', '--name-only', '--format=', 'HEAD').trim().split('\n'), ['a.ts'], 'the link is not committed');
});

test('runs get a short title for commits and merge requests', () => {
  const { runTitle } = require('../dist/squad-chat.js');
  assert.equal(runTitle('Chỉ thêm unit test, không sửa code sản phẩm. (1) Repo services/billing-api: tạo test'), 'Chỉ thêm unit test, không sửa code sản phẩm');
  assert.equal(runTitle('Add a health endpoint'), 'Add a health endpoint');
  assert.equal(runTitle('Fix the login\nwith more detail'), 'Fix the login');
  assert.equal(runTitle('x'.repeat(100)).length, 72);
});

test('with filterTestOutput the prompt of a role that edits lists the xdev-run ids next to allowed_commands; Review and the setting off get none', async t => {
  let filter = true;
  const { open, runs } = await setup(t, request => request.mode === 'plan'
    ? report({ reply: 'Go', tasks: [{ role: 'Implement', brief: 'Add it' }, { role: 'Review', brief: 'Review it' }, { role: 'Tests', brief: 'Test it' }] })
    : report({ status: 'done', summary: 'Done', files_changed: [], tests: '', memory: [] }),
  { settings: () => ({ budgetUsd: 1, allowedCommands: ['npm test', 'cd api && uv run pytest'], timeoutMs: 60_000, ...(filter ? { filterOutput: true } : {}) }) });
  const chat = open();
  await chat.send('Add it');
  await settle(chat);
  await (await chat.approve(chat.snapshot().plan.id)).finished;
  const runId = chat.snapshot().runs[0].id;
  await (await chat.runStep(runId)).finished;
  await (await chat.runStep(runId)).finished;
  filter = false;
  await (await chat.runStep(runId)).finished;
  const [implement, review, tests] = runs.slice(1);
  const runner = JSON.parse(implement.prompt).test_runner;
  assert.deepEqual(runner.ids, { t1: 'npm test', t2: 'cd api && uv run pytest' });
  assert.match(runner.how, /xdev-run <id>/);
  assert.match(implement.system, /"test_runner", prefer xdev-run <id>/);
  assert.equal(JSON.parse(review.prompt).test_runner, undefined, 'Review never runs commands');
  assert.doesNotMatch(review.system, /xdev-run/);
  assert.equal(JSON.parse(tests.prompt).test_runner, undefined, 'the setting is off');
  assert.doesNotMatch(tests.system, /xdev-run/);
});

// Services a project declares (xdevAi.squad.services): started once before the first step, stopped when the run ends.
async function serviceRun(t, { setting, trusted = true, results = () => 0, steps = 2, env, output = command => `out of ${command}`, hang, hostExtra } = {}) {
  const calls = [];
  const folder = await mkdtemp(join(tmpdir(), 'xdev-service-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const host = {
    services: () => ({ trusted, setting }),
    verifyCommands: () => ['npm test'],
    check: async (cwd, command, signal, extra) => {
      calls.push({ cwd, command, env: extra });
      // A command that does not return until its signal ends, as a ready check that waits for a service does.
      if (hang?.(command)) {
        await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
        return { code: null, output: `${command} was ended`, ms: 1 };
      }
      return { code: await results(command, calls.length), output: output(command), ms: 1 };
    },
    ...(env ? { settings: () => ({ budgetUsd: 1, allowedCommands: ['npm test'], timeoutMs: 60_000, env }) } : {}),
    ...hostExtra
  };
  const tasks = [{ role: 'Implement', brief: 'Add it' }, { role: 'Tests', brief: 'Test it' }].slice(0, steps);
  const made = await setup(t, request => request.mode === 'plan'
    ? report({ reply: 'Go', tasks })
    : report({ status: 'done', summary: 'Done', files_changed: ['a.ts'], tests: '', memory: [] }), host);
  // The checks run only in a worktree whose folder is there.
  made.worktrees.create = async (repoFolder, id) => ({ repo: repoFolder, path: folder, branch: `xdev/squad/${id.slice(0, 8)}`, base: 'base0' });
  const chat = made.open();
  await chat.send('Add the repository layer');
  await settle(chat);
  await (await chat.approve(chat.snapshot().plan.id)).finished;
  return {
    ...made, chat, calls, runId: chat.snapshot().runs[0].id,
    run: () => made.open().snapshot().runs[0], entries: () => made.open().snapshot().entries.map(entry => entry.text)
  };
}

const database = { '.': { start: 'docker compose up -d db-${runId}', ready: 'pg_isready -h db-${runId}', stop: 'docker compose rm -sf db-${runId}', env: { DATABASE_URL: 'postgres://db/app_${runId}' } } };
const ups = calls => calls.filter(call => /up -d/.test(call.command)).length;
const stops = calls => calls.filter(call => /rm -sf/.test(call.command)).length;

test('a service starts once before the first step, the worker gets its variable, and a second step does not start it again', async t => {
  const { chat, runs, calls, runId, run, entries } = await serviceRun(t, { setting: database });
  const short = runId.slice(0, 8).toLowerCase();
  assert.deepEqual(calls, [], 'approving starts nothing');
  await (await chat.runStep(runId)).finished;
  assert.deepEqual(calls.map(call => call.command), [`docker compose up -d db-${short}`, `pg_isready -h db-${short}`]);
  assert.equal(calls[0].cwd, run().trees[0].path, 'in the worktree of the run');
  const worker = runs.at(-1);
  assert.equal(worker.settings.env.DATABASE_URL, `postgres://db/app_${short}`);
  assert.match(worker.system, /DATABASE_URL/);
  assert.doesNotMatch(worker.system + worker.prompt, new RegExp(`app_${short}`), 'names only, never values');
  assert.equal(run().services[0].repo, '.');
  assert.ok(run().services[0].started);
  assert.equal(run().services[0].ready, true);
  assert.ok(entries().some(text => /^Started the service of /.test(text)));

  await (await chat.runStep(runId)).finished;
  assert.equal(calls.filter(call => /up -d/.test(call.command)).length, 1, 'the second step starts nothing');
  assert.equal(runs.at(-1).settings.env.DATABASE_URL, `postgres://db/app_${short}`, 'every worker of the run gets it');
  assert.equal(run().status, 'done');
  assert.equal(stops(calls), 1, 'finishing the run stops it once');
  assert.deepEqual(calls.at(-1).command, `docker compose rm -sf db-${short}`);
  assert.ok(run().services[0].stopped);
  assert.ok(entries().some(text => /^Stopped the service of /.test(text)));
});

test('a service variable wins over the .env value of the same name', async t => {
  const { chat, runs, runId } = await serviceRun(t, { setting: { '.': { start: 'make db', env: { DATABASE_URL: 'from-service' } } }, env: { DATABASE_URL: 'from-env', OTHER: '1' } });
  await (await chat.runStep(runId)).finished;
  assert.deepEqual(runs.at(-1).settings.env, { DATABASE_URL: 'from-service', OTHER: '1' });
});

test('Finish runs stop once, and Remove runs it only when Finish did not, after a window reload too', async t => {
  const first = await serviceRun(t, { setting: database });
  await (await first.chat.runStep(first.runId)).finished;
  const reopened = first.open();
  assert.ok(reopened.snapshot().runs[0].services[0].started, 'the record survives a reload');
  await reopened.finish(first.runId);
  assert.equal(stops(first.calls), 1);
  await first.open().removeRun(first.runId);
  assert.equal(stops(first.calls), 1, 'Remove does not stop it a second time');

  const second = await serviceRun(t, { setting: database });
  await (await second.chat.runStep(second.runId)).finished;
  await second.open().removeRun(second.runId);
  assert.equal(stops(second.calls), 1, 'Remove stops what Finish did not');
});

test('a failing stop is reported in the chat and stops nothing else, and runs once', async t => {
  const { chat, calls, runId, entries, worktrees, run } = await serviceRun(t, { setting: database, steps: 1, results: command => /rm -sf/.test(command) ? 3 : 0 });
  await (await chat.runStep(runId)).finished;
  assert.equal(run().status, 'done', 'the run finished');
  assert.equal(stops(calls), 1);
  assert.ok(entries().some(text => /Could not stop the service of .*exited with 3.*out of docker compose rm/.test(text)));
  assert.equal(worktrees.committed.length, 1);
  assert.ok(run().services[0].stopped, 'it is not run again');
  assert.match(run().services[0].problem, /Could not stop the service of workspace.*exited with 3/, 'the failure stays on the run');
});

test('a failing start fails the step, no worker starts, and the next run of the step starts it again', async t => {
  let failing = true;
  const { chat, runs, calls, runId, run } = await serviceRun(t, { setting: database, results: command => failing && /up -d/.test(command) ? 1 : 0 });
  const before = runs.length;
  await (await chat.runStep(runId)).finished;
  assert.equal(runs.length, before, 'no worker started');
  assert.equal(run().steps[0].status, 'failed');
  assert.match(run().steps[0].summary, /service of workspace did not start.*"docker compose up -d db-[0-9a-f]{8}" exited with 1.*out of docker compose up/i);
  assert.equal(stops(calls), 0, 'stop runs only when start succeeded');
  assert.ok(run().services[0].problem);
  failing = false;
  await (await chat.runStep(runId)).finished;
  assert.equal(runs.length, before + 1);
  assert.equal(calls.filter(call => /up -d/.test(call.command)).length, 2);
});

test('a ready check that never passes fails the step and runs stop', async t => {
  const { chat, runs, calls, runId, run } = await serviceRun(t, {
    setting: { '.': { ...database['.'], readySeconds: 1 } }, results: command => /pg_isready/.test(command) ? 1 : 0
  });
  const before = runs.length;
  await (await chat.runStep(runId)).finished;
  assert.equal(runs.length, before);
  assert.equal(run().steps[0].status, 'failed');
  assert.match(run().steps[0].summary, /"pg_isready -h db-[0-9a-f]{8}".*out of pg_isready/);
  assert.equal(stops(calls), 1);
  assert.ok(run().services[0].stopped);
});

test('an untrusted workspace runs no service command and the run says why', async t => {
  const { chat, runs, calls, runId, run, entries } = await serviceRun(t, { setting: database, trusted: false });
  const before = runs.length;
  await (await chat.runStep(runId)).finished;
  assert.deepEqual(calls, []);
  assert.equal(runs.length, before + 1, 'the step still runs, without the service');
  assert.equal(runs.at(-1).settings.env, undefined);
  assert.match(run().services[0].problem, /Trust this workspace/);
  assert.ok(entries().some(text => /Trust this workspace.*service of /i.test(text)));
  await (await chat.runStep(runId)).finished;
  assert.equal(entries().filter(text => /Trust this workspace/.test(text)).length, 1, 'said once');
  assert.deepEqual(calls, [], 'finishing runs no stop either');
});

test('a refused entry leaves the service unused with its reason, and the step still runs', async t => {
  const { chat, runs, calls, runId, run, entries } = await serviceRun(t, { setting: { '.': { start: 'make db', env: { PATH: '/x' } } } });
  const before = runs.length;
  await (await chat.runStep(runId)).finished;
  assert.deepEqual(calls, []);
  assert.equal(runs.length, before + 1);
  assert.match(run().services[0].problem, /"PATH".*may not set it/);
  assert.ok(entries().some(text => /services\["\."\] is not used/.test(text)));
});

test('a repository without an entry is untouched', async t => {
  const { chat, runs, calls, runId, run } = await serviceRun(t, { setting: { other: { start: 'make db' } } });
  await (await chat.runStep(runId)).finished;
  assert.deepEqual(calls, []);
  assert.equal(run().services, undefined);
  assert.equal(runs.at(-1).settings.env, undefined);
});

test('the checks of an active run use the service the run has running, and leave it running', async t => {
  const { chat, calls, runId, run } = await serviceRun(t, { setting: database });
  const short = runId.slice(0, 8);
  await (await chat.runStep(runId)).finished;
  const before = calls.length;
  const checks = await chat.verifyRun(runId);
  assert.deepEqual(calls.slice(before).map(call => call.command), [`pg_isready -h db-${short}`, 'npm test'], 'a running service is asked once whether it still answers');
  assert.equal(calls.at(-1).env.DATABASE_URL, `postgres://db/app_${short}`);
  assert.equal(checks[0].ok, true);
  assert.equal(stops(calls), 0, 'the service is left running');
  assert.equal(ups(calls), 1);
  assert.equal(run().services[0].stopped, undefined);
});

test('the checks of a finished run start the service, pass its variable, and stop it once, also when a command fails', async t => {
  let failing = false;
  const { chat, calls, runId, run, open } = await serviceRun(t, { setting: database, steps: 1, results: command => failing && command === 'npm test' ? 1 : 0 });
  const short = runId.slice(0, 8);
  await (await chat.runStep(runId)).finished;
  assert.equal(run().status, 'done');
  assert.equal(stops(calls), 1);
  const before = calls.length;
  await chat.verifyRun(runId);
  assert.deepEqual(calls.slice(before).map(call => call.command), [`docker compose up -d db-${short}`, `pg_isready -h db-${short}`, 'npm test', `docker compose rm -sf db-${short}`]);
  const test = calls.find((call, at) => at >= before && call.command === 'npm test');
  assert.equal(test.env.DATABASE_URL, `postgres://db/app_${short}`);
  assert.equal(calls[before].env.DATABASE_URL, `postgres://db/app_${short}`, 'start gets the variables too');
  assert.equal(stops(calls), 2, 'one stop for each start');
  assert.ok(run().services[0].stopped);

  failing = true;
  const second = calls.length;
  const checks = await chat.verifyRun(runId);
  assert.equal(checks[0].ok, false);
  assert.equal(stops(calls), 3, 'a failing check still stops it');
  await open().removeRun(runId);
  assert.equal(stops(calls), 3, 'Remove runs no second stop');
  assert.ok(second > before);
});

test('stopped checks stop the service they started', async t => {
  let ref;
  const { chat, calls, runId } = await serviceRun(t, {
    setting: database, steps: 1,
    // Stop of the run ends the checks while their command runs.
    results: command => { if (command === 'npm test') ref.verifying.get(runId).controller.abort(); return 0; }
  });
  ref = chat;
  await (await chat.runStep(runId)).finished;
  const before = stops(calls);
  await assert.rejects(chat.verifyRun(runId), /stopped/);
  assert.equal(stops(calls) - before, 1);
});

test('a service that cannot start for the checks gives one failed check and runs no command of that tree', async t => {
  let breaking = false;
  const { chat, calls, runId, run, open, entries } = await serviceRun(t, { setting: database, steps: 1, results: command => breaking && /up -d/.test(command) ? 4 : 0 });
  await (await chat.runStep(runId)).finished;
  breaking = true;
  const before = calls.length;
  const checks = await chat.verifyRun(runId);
  assert.equal(checks.length, 1);
  assert.match(checks[0].command, /^docker compose up -d db-[0-9a-f]{8}$/);
  assert.equal(checks[0].ok, false);
  assert.equal(checks[0].code, 4);
  assert.match(checks[0].output, /out of docker compose up/);
  assert.equal(calls.slice(before).some(call => call.command === 'npm test'), false);
  assert.ok(entries().some(text => /did not start.*The checks of workspace did not run/.test(text)));
  assert.equal(run().verify.checks[0].ok, false);
  const stopsBefore = stops(calls);
  await open().removeRun(runId);
  assert.equal(stops(calls), stopsBefore, 'Remove runs no second stop');
});

test('checks of an untrusted workspace run without the service', async t => {
  const { chat, calls, runId } = await serviceRun(t, { setting: database, steps: 1, trusted: false });
  await (await chat.runStep(runId)).finished;
  const checks = await chat.verifyRun(runId);
  assert.deepEqual(calls.map(call => call.command), ['npm test']);
  assert.deepEqual(calls[0].env ?? {}, {});
  assert.equal(checks[0].ok, true);
});

test('a service that died gets its stop, and is started again under the same record, with a status line while it is asked', async t => {
  let alive = true;
  let ref;
  const seen = [];
  const { chat, runs, calls, runId, run, entries } = await serviceRun(t, {
    setting: database,
    results: command => {
      if (/pg_isready/.test(command)) seen.push(ref.snapshot().working.map(job => job.status));
      return /pg_isready/.test(command) && !alive ? 1 : 0;
    }
  });
  ref = chat;
  const short = runId.slice(0, 8);
  await (await chat.runStep(runId)).finished;
  assert.equal(ups(calls), 1);
  alive = false;
  const before = calls.length;
  seen.length = 0;
  // The ready check fails once, as it does for a service that is gone, and passes after the new start.
  let asked = 0;
  const original = calls.push.bind(calls);
  calls.push = call => { if (/pg_isready/.test(call.command) && ++asked === 2) alive = true; return original(call); };
  await (await chat.runStep(runId)).finished;
  assert.deepEqual(calls.slice(before).map(call => call.command).slice(0, 4),
    [`pg_isready -h db-${short}`, `docker compose rm -sf db-${short}`, `docker compose up -d db-${short}`, `pg_isready -h db-${short}`], 'the first start gets its stop before the next');
  assert.equal(ups(calls), 2);
  assert.match(seen[0].join(), /Checking the service of workspace/);
  assert.equal(run().services.length, 1, 'one record');
  assert.ok(entries().some(text => /did not answer its ready check; starting it again/.test(text)));
  assert.equal(runs.at(-1).settings.env.DATABASE_URL, `postgres://db/app_${short}`);
  assert.equal(run().status, 'done');
  assert.equal(stops(calls), 2, 'one stop for each successful start');
});

test('a restart that fails keeps the first start\'s stop and its record, and ends with one stop for each start', async t => {
  let alive = true;
  let upFails = false;
  const { chat, calls, runId, run, open } = await serviceRun(t, {
    setting: database, results: command => (/pg_isready/.test(command) && !alive) || (upFails && /up -d/.test(command)) ? 1 : 0
  });
  const short = runId.slice(0, 8);
  await (await chat.runStep(runId)).finished;
  alive = false;
  upFails = true;
  const before = calls.length;
  await (await chat.runStep(runId)).finished;
  assert.equal(run().steps[1].status, 'failed');
  assert.deepEqual(calls.slice(before).map(call => call.command), [`pg_isready -h db-${short}`, `docker compose rm -sf db-${short}`, `docker compose up -d db-${short}`]);
  const item = run().services[0];
  assert.ok(item.started && item.stopped && item.problem, 'the problem did not erase the record of the first start');
  await open().finish(runId);
  await open().removeRun(runId);
  assert.equal(stops(calls), 1, 'the first start has its one stop, the second never started');
});

test('Stop during start, and Stop during ready, run stop once', async t => {
  for (const when of [/up -d/, /pg_isready/]) {
    let ref;
    let runId;
    const made = await serviceRun(t, { setting: database, steps: 1, results: command => { if (!when.test(command)) return 0; ref.cancel(runId); return 1; } });
    ref = made.chat;
    runId = made.runId;
    const before = made.runs.length;
    await (await made.chat.runStep(runId)).finished;
    assert.equal(made.runs.length, before, `no worker started (${when})`);
    assert.equal(stops(made.calls), 1, `stop ran once (${when})`);
    assert.ok(made.run().services[0].started && made.run().services[0].stopped, 'the record shows a start and its stop');
    await made.open().removeRun(runId);
    assert.equal(stops(made.calls), 1, 'Remove runs no second stop');
  }
});

test('Finish, Remove and the rest are refused while the checks of the run run, and stop runs once in the end', async t => {
  let ref;
  let refused;
  const { chat, calls, runId, run } = await serviceRun(t, {
    setting: database, steps: 2,
    results: async command => {
      if (command === 'npm test') {
        refused = await Promise.all([ref.finish(runId), ref.removeRun(runId), ref.skipStep(runId), ref.completeStep(runId, 'x')].map(work => work.then(() => 'allowed', error => error.message)));
      }
      return 0;
    }
  });
  ref = chat;
  await (await chat.runStep(runId)).finished;
  await chat.verifyRun(runId);
  assert.equal(refused.length, 4);
  for (const message of refused) assert.match(message, /The checks of this run are running\. .* when they end\./);
  assert.equal(stops(calls), 0, 'the service under the checks was not stopped');
  assert.equal(run().services[0].stopped, undefined);
  await chat.finish(runId);
  assert.equal(stops(calls), 1);
});

test('the values of a service\'s variables never reach the chat, the problem, the step or the failed check', async t => {
  const leaking = command => `connecting to postgres://db/app_${leaking.short} failed (${command})`;
  let breaking = false;
  const made = await serviceRun(t, {
    setting: { '.': { ...database['.'], readySeconds: 1 } }, steps: 1,
    results: command => /pg_isready/.test(command) || (breaking && /up -d/.test(command)) ? 1 : 0,
    output: command => leaking(command)
  });
  leaking.short = made.runId.slice(0, 8);
  const { chat, runId, run, entries } = made;
  await (await chat.runStep(runId)).finished;
  const everything = () => JSON.stringify([run().steps, run().services, entries()]);
  assert.doesNotMatch(everything(), new RegExp(`app_${leaking.short}`));
  assert.match(run().steps[0].summary, /postgres:\/\/db\/app_<DATABASE_URL>|<DATABASE_URL>/);
  assert.match(run().services[0].problem, /<DATABASE_URL>/);
  breaking = true;
  const checks = await chat.verifyRun(runId);
  assert.equal(checks[0].ok, false);
  assert.doesNotMatch(JSON.stringify(checks), new RegExp(`app_${leaking.short}`));
  assert.match(checks[0].output, /<DATABASE_URL>/);
  assert.doesNotMatch(everything(), new RegExp(`app_${leaking.short}`));
});

test('a start that its time limit ended gets one stop', async t => {
  const { chat, calls, runId, run, open } = await serviceRun(t, { setting: database, steps: 1, results: command => /up -d/.test(command) ? null : 0 });
  await (await chat.runStep(runId)).finished;
  assert.equal(run().steps[0].status, 'failed');
  assert.equal(stops(calls), 1);
  assert.ok(run().services[0].stopped && run().services[0].problem);
  await open().removeRun(runId);
  assert.equal(stops(calls), 1);
});

test('the output of a failing stop is masked on the run and in the chat', async t => {
  const { chat, runId, run, entries } = await serviceRun(t, {
    setting: database, steps: 1, results: command => /rm -sf/.test(command) ? 3 : 0,
    output: command => /rm -sf/.test(command) ? `cannot remove postgres://db/app_${runId.slice(0, 8)}` : 'ok'
  });
  await (await chat.runStep(runId)).finished;
  assert.match(run().services[0].problem, /cannot remove <DATABASE_URL>/);
  assert.ok(entries().some(text => /Could not stop.*cannot remove <DATABASE_URL>/.test(text)));
  assert.doesNotMatch(JSON.stringify([run().services, entries()]), new RegExp(`app_${runId.slice(0, 8)}`));
});

test('the output of the checks does not hold the values of the service\'s variables', async t => {
  const { chat, runId, run } = await serviceRun(t, {
    setting: database, steps: 1,
    output: command => command === 'npm test' ? `12 tests passed against postgres://db/app_${runId.slice(0, 8)}` : 'ok'
  });
  await (await chat.runStep(runId)).finished;
  const checks = await chat.verifyRun(runId);
  assert.equal(checks[0].output, '12 tests passed against <DATABASE_URL>');
  assert.doesNotMatch(JSON.stringify(run().verify), new RegExp(`app_${runId.slice(0, 8)}`));
});

test('one ready try is limited by readySeconds, and so is the check of a service that may have died', { timeout: 30_000 }, async t => {
  const slow = { '.': { ...database['.'], readySeconds: 1 } };
  const first = await serviceRun(t, { setting: slow, steps: 1, hang: command => /pg_isready/.test(command) });
  await (await first.chat.runStep(first.runId)).finished;
  assert.equal(first.run().steps[0].status, 'failed');
  assert.match(first.run().steps[0].summary, /not ready after 1 seconds/);

  // The first ready check of the second step, the one that asks whether the service still answers, does not return until it is ended.
  let hangs = 1;
  const hanging = await serviceRun(t, { setting: slow, steps: 2, hang: command => /pg_isready/.test(command) && hangs-- === 0 });
  await (await hanging.chat.runStep(hanging.runId)).finished;
  await (await hanging.chat.runStep(hanging.runId)).finished;
  assert.equal(hanging.run().steps[1].status, 'done', 'the step went on after the check that did not return was ended and the service started again');
  assert.equal(ups(hanging.calls), 2);
});

test('an error of the commands is not replaced by an error of releasing the service', async t => {
  t.mock.method(console, 'error', () => undefined);
  let broken = false;
  const { chat, runId } = await serviceRun(t, {
    setting: database, steps: 1,
    results: command => { if (command === 'npm test') { broken = true; throw new Error('first'); } return 0; },
    hostExtra: { services: () => { if (broken) throw new Error('second'); return { trusted: true, setting: database }; } }
  });
  await (await chat.runStep(runId)).finished;
  await assert.rejects(chat.verifyRun(runId), /first/);
});

test('an error while the checks look at a service the run has running does not stop that service', async t => {
  let breaking = false;
  const { chat, calls, runId, run } = await serviceRun(t, {
    setting: database, steps: 2, results: command => { if (breaking && /pg_isready/.test(command)) throw new Error('ready broke'); return 0; }
  });
  await (await chat.runStep(runId)).finished;
  breaking = true;
  await assert.rejects(chat.verifyRun(runId), /ready broke/);
  assert.equal(stops(calls), 0, 'the service of the run is left running');
  assert.equal(run().services[0].stopped, undefined);
});

test('Clean up and the automatic clean-up leave a run alone while its checks run', async t => {
  let ref;
  let during;
  let baseline = 0;
  const { chat, calls, runId, run } = await serviceRun(t, {
    setting: database, steps: 1,
    results: async command => {
      if (command === 'npm test') {
        const cleaned = await ref.cleanRun(runId).then(() => 'cleaned', error => error.message);
        await ref.pruneRuns(1, Date.now() + 10 * 86_400_000);
        during = { cleaned, there: Boolean(ref.run(runId)), stops: stops(calls) - baseline };
      }
      return 0;
    }
  });
  ref = chat;
  await (await chat.runStep(runId)).finished;
  // Merged: a run whose work is safe elsewhere is one that clean-up may remove.
  await chat.write(state => { state.runs[0].trees[0].merged = Date.now(); });
  baseline = stops(calls);
  await chat.verifyRun(runId);
  assert.match(during.cleaned, /The checks of this run are running/);
  assert.equal(during.there, true);
  assert.equal(during.stops, 0, 'nothing was stopped under the checks');
  assert.ok(run());
});

// The agreement to service commands that come from a workspace file (command-agreement.ts): the host gives each
// entry's state with the setting, from one read. `now.state` is that state, `now.setting` the setting when it changed.
const agreedTo = now => async () => {
  now.reads = (now.reads ?? 0) + 1;
  return { trusted: true, setting: now.setting ?? database, agreement: () => now.state === 'changed' ? { state: 'changed', changed: ['start'] } : { state: now.state } };
};
const notAgreed = 'The service commands of workspace are not agreed to on this computer. Read them with “xDev AI: Review Workspace Commands”, then run the step again.';

test('an entry that is not agreed to runs no command: the step fails before its worker with the sentence, and no variable reaches a worker', async t => {
  const now = { state: 'needed' };
  const { chat, runs, calls, runId, run } = await serviceRun(t, { setting: database, hostExtra: { services: agreedTo(now) } });
  const short = runId.slice(0, 8).toLowerCase();
  const before = runs.length;
  await (await chat.runStep(runId)).finished;
  assert.deepEqual(calls, [], 'no start, ready or stop');
  assert.equal(runs.length, before, 'no worker started');
  assert.equal(run().steps[0].status, 'failed');
  assert.ok(run().steps[0].summary.includes(notAgreed), run().steps[0].summary);
  assert.equal(run().services[0].problem, notAgreed);
  assert.equal(run().services[0].started, undefined);
  // Agreed: the same step starts the service, and its worker gets the variable.
  now.state = 'agreed';
  await (await chat.runStep(runId)).finished;
  assert.equal(ups(calls), 1);
  assert.equal(runs.length, before + 1);
  assert.equal(runs.at(-1).settings.env.DATABASE_URL, `postgres://db/app_${short}`);
  assert.equal(run().services[0].stop, `docker compose rm -sf db-${short}`, 'the stop it was started with is kept, with the run id in it');
});

test('an own entry runs as before, and a host with the agreement that has no state for an entry runs none of it', async t => {
  const own = await serviceRun(t, { setting: database, steps: 1, hostExtra: { services: agreedTo({ state: 'own' }) } });
  await (await own.chat.runStep(own.runId)).finished;
  assert.deepEqual([ups(own.calls), stops(own.calls)], [1, 1]);
  const none = await serviceRun(t, { setting: database, steps: 1, hostExtra: { services: async () => ({ trusted: true, setting: database, agreement: () => undefined }) } });
  await (await none.chat.runStep(none.runId)).finished;
  assert.deepEqual(none.calls, []);
  assert.equal(none.run().steps[0].status, 'failed');
});

test('a service recorded as running whose entry changed gets no ready check at the next step, which fails; Finish runs the kept stop without the variables', async t => {
  const now = { state: 'agreed' };
  const { chat, runs, calls, runId, run, entries } = await serviceRun(t, { setting: database, hostExtra: { services: agreedTo(now) } });
  await (await chat.runStep(runId)).finished;
  const before = calls.length;
  const workers = runs.length;
  now.state = 'changed';
  await (await chat.runStep(runId)).finished;
  assert.deepEqual(calls.slice(before), [], 'not even its ready check');
  assert.equal(runs.length, workers, 'no worker started');
  assert.equal(run().steps[1].status, 'failed');
  assert.ok(run().steps[1].summary.includes(notAgreed));
  assert.ok(run().services[0].started && !run().services[0].stopped, 'still recorded as running');
  await chat.finish(runId);
  assert.equal(stops(calls), 1);
  assert.equal(calls.at(-1).env, undefined, 'its variables only while the entry is as agreed');
  assert.ok(entries().some(text => text.startsWith('Stopped the service of workspace. It ran without the service\'s variables')), entries().join('\n'));
});

// The worktree set-up and check commands (command-agreement-lists.ts): the host gives each repository's list with its
// state, from one read. `now.state` is that state; `now.reads` counts the reads.
const listed = (now, commands, from) => async () => {
  now.reads = (now.reads ?? 0) + 1;
  return { commands, from, agreement: now.state === 'changed' ? { state: 'changed', changed: ['commands'] } : { state: now.state } };
};
const setupNotAgreed = 'The worktree set-up commands of workspace are not agreed to on this computer. Read them with “xDev AI: Review Workspace Commands”, then run the step again.';
const checksNotAgreed = 'The check commands of workspace are not agreed to on this computer, so none of them ran. Read them with “xDev AI: Review Workspace Commands”, then run the checks again.';

test('worktree set-up commands that are not agreed to run nothing: the step fails before the service and the worker; agreed, they run once', async t => {
  const now = { state: 'needed' };
  const { chat, runs, calls, runId, run } = await serviceRun(t, { setting: database, hostExtra: { setupList: listed(now, ['cd api && uv sync'], 'xdevAi.squad.worktreeSetupCommands') } });
  const short = runId.slice(0, 8).toLowerCase();
  const before = runs.length;
  await (await chat.runStep(runId)).finished;
  assert.deepEqual(calls, [], 'no set-up command, and no command of the service');
  assert.equal(runs.length, before, 'no worker started');
  assert.equal(run().steps[0].status, 'failed');
  assert.ok(run().steps[0].summary.includes(setupNotAgreed), run().steps[0].summary);
  assert.equal(now.reads, 1, 'the list is read once for the step');
  now.state = 'changed';
  await (await chat.runStep(runId)).finished;
  assert.deepEqual(calls, []);
  assert.equal(run().steps[0].status, 'failed');
  // Agreed, or the person's own: the set-up runs before the service, once for the worktree.
  now.state = 'agreed';
  await (await chat.runStep(runId)).finished;
  assert.deepEqual(calls.map(call => call.command).slice(0, 2), ['cd api && uv sync', `docker compose up -d db-${short}`]);
  assert.equal(runs.length, before + 1);
  now.state = 'needed';
  const reads = now.reads;
  await (await chat.runStep(runId)).finished;
  assert.equal(calls.filter(call => call.command === 'cd api && uv sync').length, 1, 'a worktree set up is not set up again');
  assert.equal(now.reads, reads, 'and its list is not read');
  assert.equal(run().steps[1].status, 'done');
});

test('check commands that are not agreed to run nothing, not even the service, and give one failed check named after the setting; agreed, the list of that read runs', async t => {
  const now = { state: 'needed' };
  const { chat, calls, runId, run, entries } = await serviceRun(t, {
    setting: database, steps: 1, hostExtra: { verifyList: listed(now, ['npm test', 'npm run lint'], 'xdevAi.sdlc.repositoryVerifyCommands["."]') }
  });
  const short = runId.slice(0, 8).toLowerCase();
  await (await chat.runStep(runId)).finished;
  const before = calls.length;
  const reads = now.reads ?? 0;
  const checks = await chat.verifyRun(runId);
  assert.deepEqual(calls.slice(before), [], 'neither the service nor a check');
  assert.deepEqual(checks.map(check => ({ ...check })), [{ repo: '.', command: 'xdevAi.sdlc.repositoryVerifyCommands["."]', ok: false, code: null, ms: 0, output: checksNotAgreed }]);
  assert.equal(now.reads, reads + 1, 'one read for the checks of the repository');
  const { runCheckState } = require('../dist/run-check.js');
  assert.notEqual(runCheckState(run()).state, 'passed');
  assert.ok(entries().includes(checksNotAgreed), entries().join('\n'));
  // Agreed: the service starts for the checks, and the commands of that read run, not the planned `npm test` alone.
  now.state = 'agreed';
  const passed = await chat.verifyRun(runId);
  assert.deepEqual(calls.slice(before).map(call => call.command), [`docker compose up -d db-${short}`, `pg_isready -h db-${short}`, 'npm test', 'npm run lint', `docker compose rm -sf db-${short}`]);
  assert.deepEqual(passed.map(check => [check.command, check.ok]), [['npm test', true], ['npm run lint', true]]);
});

test('the checks of a repository whose entry is not agreed to run no command and give one failed check named after the entry', async t => {
  const now = { state: 'agreed' };
  const { chat, calls, runId, run, entries } = await serviceRun(t, { setting: database, steps: 1, hostExtra: { services: agreedTo(now) } });
  await (await chat.runStep(runId)).finished;
  now.state = 'needed';
  const before = calls.length;
  const checks = await chat.verifyRun(runId);
  assert.deepEqual(calls.slice(before), [], 'neither the service nor npm test');
  assert.deepEqual(checks.map(check => ({ ...check })), [{ repo: '.', command: 'xdevAi.squad.services["."]', ok: false, code: null, ms: 0, output: notAgreed }]);
  assert.equal(run().verify.checks[0].ok, false);
  const { runCheckState } = require('../dist/run-check.js');
  assert.notEqual(runCheckState(run()).state, 'passed');
  assert.ok(entries().some(text => text === `${notAgreed} The checks of workspace did not run.`));
});

test('Finish runs the stop the service was started with, once, and never the stop the setting has now', async t => {
  for (const state of ['changed', 'own']) {
    const now = { state: 'agreed' };
    const { chat, calls, runId, run } = await serviceRun(t, { setting: database, hostExtra: { services: agreedTo(now) } });
    const short = runId.slice(0, 8).toLowerCase();
    await (await chat.runStep(runId)).finished;
    now.setting = { '.': { ...database['.'], stop: 'docker compose down -v' } };
    now.state = state;
    await chat.finish(runId);
    assert.deepEqual(calls.filter(call => /rm -sf|down -v/.test(call.command)).map(call => call.command), [`docker compose rm -sf db-${short}`], state);
    assert.ok(run().services[0].stopped);
    // The person's own entry is as they want it: the variables go with the kept stop.
    assert.equal(calls.at(-1).env?.DATABASE_URL, state === 'own' ? `postgres://db/app_${short}` : undefined, state);
  }
});

test('a kept stop gets the variables of the entry agreed to now only while they are the ones its service was started with', async t => {
  for (const [later, expected] of [['v1', true], ['v2', false]]) {
    const now = { state: 'agreed', variables: 'v1' };
    // The host gives a fingerprint of each entry's variables, as command-agreement-command.ts does.
    const services = async () => ({ ...(await agreedTo(now)()), variables: () => now.variables });
    const { chat, calls, runId, run, entries } = await serviceRun(t, { setting: database, hostExtra: { services } });
    const short = runId.slice(0, 8).toLowerCase();
    await (await chat.runStep(runId)).finished;
    assert.equal(run().services[0].variables, 'v1', 'kept with the stop');
    // Another text of the entry, agreed to as well: a new stop, and the variables as before (v1) or changed (v2).
    now.setting = { '.': { ...database['.'], stop: 'docker compose down -v', ...(later === 'v2' ? { env: { DATABASE_URL: 'postgres://other/app_${runId}' } } : {}) } };
    now.variables = later;
    await chat.finish(runId);
    assert.equal(calls.at(-1).command, `docker compose rm -sf db-${short}`, 'the kept stop');
    assert.equal(calls.at(-1).env?.DATABASE_URL, expected ? `postgres://db/app_${short}` : undefined, later);
    assert.equal(entries().includes('Stopped the service of workspace. It ran without the service\'s variables: they changed since the service was started.'), !expected, entries().join('\n'));
  }
});

test('a service started before stops were kept, whose entry is not agreed to: Finish leaves it running, Remove and Clean up are refused, and after the agreement Remove stops it once', async t => {
  const now = { state: 'agreed' };
  const { chat, calls, runId, run, entries } = await serviceRun(t, { setting: database, hostExtra: { services: agreedTo(now) } });
  await (await chat.runStep(runId)).finished;
  // As an older xDev AI left it: no stop on the record.
  await chat.write(state => { delete state.runs[0].services[0].stop; });
  now.state = 'needed';
  await chat.finish(runId);
  assert.equal(stops(calls), 0);
  assert.notEqual(run().status, 'active', 'the run is finished');
  assert.ok(run().services[0].started && !run().services[0].stopped, 'and its service stays recorded as running');
  assert.match(run().services[0].problem, /^The service of workspace was left running: it was started before xDev AI kept the stop command/);
  assert.ok(entries().some(text => text === run().services[0].problem));
  assert.deepEqual(await chat.servicesThatCannotStop(runId), ['.']);
  const refused = /: The service of workspace is still running and its commands are not agreed to on this computer, so xDev AI cannot stop it\. Agree with “xDev AI: Review Workspace Commands” and remove the run again, or choose “Remove and leave the service running”\.$/;
  await assert.rejects(chat.removeRun(runId), refused);
  assert.ok(run(), 'the run stays');
  // Clean up at the person's request is refused too; the automatic clean-up leaves the run in place.
  await chat.write(state => { state.runs[0].trees[0].merged = Date.now(); });
  await assert.rejects(chat.cleanRun(runId), refused);
  await chat.pruneRuns(1, Date.now() + 10 * 86_400_000);
  assert.ok(run(), 'pruneRuns did not choose for the person');
  assert.equal(stops(calls), 0);

  now.state = 'agreed';
  assert.deepEqual(await chat.servicesThatCannotStop(runId), []);
  await chat.removeRun(runId);
  assert.equal(stops(calls), 1, 'the entry\'s stop, once');
  assert.equal(chat.snapshot().runs.length, 0);
});

test('Remove and leave the service running removes the run, runs no stop, and is said in the chat and the audit log; only the services the question named are left', async t => {
  const now = { state: 'agreed' };
  const audited = [];
  const { chat, calls, runId, entries } = await serviceRun(t, { setting: database, hostExtra: { services: agreedTo(now), audit: (...entry) => audited.push(entry) } });
  await (await chat.runStep(runId)).finished;
  await chat.write(state => { delete state.runs[0].services[0].stop; });
  now.state = 'changed';
  await assert.rejects(chat.removeRun(runId), /cannot stop it/);
  await assert.rejects(chat.removeRun(runId, { leaveServices: [] }), /cannot stop it/);
  // The question named another repository: by the yes this one cannot be stopped either, so the removal is refused.
  await assert.rejects(chat.removeRun(runId, { leaveServices: ['api'] }), /: The service of workspace is still running and its commands are not agreed to on this computer/);
  assert.equal(chat.snapshot().runs.length, 1);
  await chat.removeRun(runId, { leaveServices: ['.'] });
  assert.equal(chat.snapshot().runs.length, 0);
  assert.equal(stops(calls), 0);
  assert.ok(entries().some(text => /^As you chose, the service of workspace was left running/.test(text)), entries().join('\n'));
  assert.equal(entries().filter(text => /was left running/.test(text)).length, 1, 'said once');
  assert.deepEqual(audited.filter(([action]) => action === 'services_left_running'), [['services_left_running', true, { runId, repos: ['.'] }]]);
});

test('one read of the setting for each action: what runs is the entry whose state was worked out', async t => {
  let reads = 0;
  const other = { '.': { ...database['.'], start: 'docker compose up -d other-${runId}', ready: 'pg_isready -h other' } };
  // Every second answer is another text, which nobody agreed to: a second read would run it, or fail the step.
  const services = async () => reads++ % 2 === 0
    ? { trusted: true, setting: database, agreement: () => ({ state: 'agreed' }) }
    : { trusted: true, setting: other, agreement: () => ({ state: 'needed' }) };
  const { chat, runs, calls, runId, run } = await serviceRun(t, { setting: database, hostExtra: { services } });
  const short = runId.slice(0, 8).toLowerCase();
  reads = 0;
  await (await chat.runStep(runId)).finished;
  assert.equal(reads, 1, 'one read for the step');
  assert.deepEqual(calls.map(call => call.command), [`docker compose up -d db-${short}`, `pg_isready -h db-${short}`]);
  assert.equal(run().steps[0].status, 'done');
  assert.equal(runs.at(-1).settings.env.DATABASE_URL, `postgres://db/app_${short}`);
  reads = 0;
  const before = calls.length;
  await chat.verifyRun(runId);
  assert.equal(reads, 1, 'one read for the checks of the repository');
  assert.deepEqual(calls.slice(before).map(call => call.command), [`pg_isready -h db-${short}`, 'npm test']);
  reads = 0;
  await chat.removeRun(runId);
  assert.equal(reads, 1, 'one read for Remove');
  assert.equal(calls.at(-1).command, `docker compose rm -sf db-${short}`);
});

/** The real gateSettings of src/squad-settings.ts, read with a stand-in VS Code whose settings are `config`. */
let gateConfig = {};
function realGate(config) {
  const Module = require('node:module');
  const load = Module._load;
  const noop = () => ({ dispose() {} });
  const emitter = class { constructor() { this.event = noop; } fire() {} dispose() {} };
  const base = {
    EventEmitter: emitter,
    workspace: {
      isTrusted: true, workspaceFolders: [], getConfiguration: () => ({ get: key => gateConfig[key] }),
      onDidChangeConfiguration: noop, onDidGrantWorkspaceTrust: noop, onDidChangeWorkspaceFolders: noop
    }
  };
  const vscode = new Proxy(base, { get: (target, key) => key in target ? target[key] : new Proxy(function () {}, { get: () => noop, apply: noop }) });
  Module._load = function (name, ...args) { return name === 'vscode' ? vscode : load.call(this, name, ...args); };
  try {
    const { gateSettings } = require('../dist/squad-settings.js');
    return (base, codex) => { gateConfig = config; return gateSettings(base, codex); };
  } finally { Module._load = load; }
}

function gateHost(config) {
  const gateSettings = realGate(config);
  return {
    settings: role => ({ budgetUsd: 1, allowedCommands: ['npm test'], timeoutMs: 60_000, ...(role === 'Lead' ? { model: 'opus', effort: 'high' } : { model: 'sonnet', effort: 'medium' }) }),
    gateSettings: (base, codex) => gateSettings(base, codex)
  };
}

async function gateRun(t, config, verdict = {}) {
  const { open, runs } = await setup(t, request => {
    if (request.mode === 'plan') return report({ reply: 'Go', tasks: [{ role: 'Implement', brief: 'Build it' }] });
    if (request.mode === 'gate') return report({ verdict: 'pass', reason: 'ok' }, { total_cost_usd: 0.25, ...verdict });
    return report({ status: 'done', summary: 'done', files_changed: [], tests: '', memory: [] });
  }, gateHost(config));
  const chat = open();
  const runId = await approvedRun(chat, 'ai+human');
  await (await chat.runStep(runId)).finished;
  return { run: open().snapshot().runs[0], gate: runs.find(request => request.mode === 'gate'), work: runs.find(request => request.mode === 'work') };
}

test('A3 check 1: with both gate settings empty the gate runs with the Lead settings', async t => {
  const { gate } = await gateRun(t, { gateModel: '', gateEffort: '' });
  assert.equal(gate.settings.model, 'opus');
  assert.equal(gate.settings.effort, 'high');
});

test('A3 check 2: gateModel and gateEffort reach the gate and not an Implement step', async t => {
  const { gate, work } = await gateRun(t, { gateModel: 'haiku', gateEffort: 'low' });
  assert.equal(gate.settings.model, 'haiku');
  assert.equal(gate.settings.effort, 'low');
  assert.equal(work.settings.model, 'sonnet');
  assert.equal(work.settings.effort, 'medium');
});

test('A3 check 3: a Codex reviewer never gets a Claude alias as codexModel', () => {
  const base = { model: 'opus', effort: 'high', codexModel: 'gpt-lead', budgetUsd: 1, allowedCommands: [], timeoutMs: 1 };
  const codex = realGate({ gateModel: 'haiku', gateEffort: 'low' })(base, true);
  assert.equal(codex.codexModel, 'gpt-lead');
  assert.equal(codex.effort, 'low');
  assert.equal(realGate({ gateModel: 'gpt-5-mini' })(base, true).codexModel, 'gpt-5-mini');
});

test('A3 check 4: workerArguments for the gate holds --model haiku --effort low', async t => {
  const { gate } = await gateRun(t, { gateModel: 'haiku', gateEffort: 'low' });
  const { workerArguments } = require('../dist/squad-worker.js');
  const args = workerArguments(gate, { system: 'system.txt' });
  assert.deepEqual(args.slice(args.indexOf('--model'), args.indexOf('--model') + 2), ['--model', 'haiku']);
  assert.deepEqual(args.slice(args.indexOf('--effort'), args.indexOf('--effort') + 2), ['--effort', 'low']);
});

test('A3 check 5: step.gate.costUsd is the verdict cost and the run total adds it once', async t => {
  const { run } = await gateRun(t, { gateModel: 'haiku' });
  assert.equal(run.steps[0].gate.costUsd, 0.25);
  assert.ok(Math.abs(run.costUsd - 0.35) < 1e-9, `the work step 0.1 and the gate 0.25 once, got ${run.costUsd}`);
});

test('A3 check 6: an invalid gateModel is ignored and the Lead model is used', async t => {
  const { gate } = await gateRun(t, { gateModel: 'not valid', gateEffort: 'bogus' });
  assert.equal(gate.settings.model, 'opus');
  assert.equal(gate.settings.effort, 'high');
});

test('A3: step.gate.usage carries the four token counts the verdict reports', async t => {
  const { run } = await gateRun(t, {}, { usage: { input_tokens: 10, cache_creation_input_tokens: 20, cache_read_input_tokens: 30, output_tokens: 40 } });
  assert.deepEqual(run.steps[0].gate.usage, { input: 10, cacheCreation: 20, cacheRead: 30, output: 40 });
});

// B2: a step that stopped keeps its session, and continues it when it runs again.
const { WorkerError } = require('../dist/squad-worker.js');
const continuePrompt = cause => `Your previous run stopped (${cause}). Continue your earlier session in this worktree and finish the task.`;
const timedOut = (sessionId, facts = {}) => new WorkerError('timeout', 'The worker did not finish within 20 minutes.', { ...(sessionId ? { sessionId } : {}), ...facts });
const finished = sessionId => report({ status: 'done', summary: 'done', files_changed: [], tests: '', memory: [] }, { session_id: sessionId });

/** A run of one Implement task whose worker runs answer with `respond`; `options` are the Squad options. */
async function stoppedRun(t, respond, options = { maxContinues: 2 }) {
  const setupResult = await setup(t, request => {
    if (request.mode === 'plan') return report({ reply: 'Go', tasks: [{ role: 'Implement', brief: 'Build it' }] });
    return respond(request, setupResult.runs.filter(item => item.mode === 'work').length);
  }, { options: () => options });
  const { open, runs, accounts } = setupResult;
  const chat = open();
  const runId = await approvedRun(chat, 'human');
  return {
    ...setupResult, chat, runId, accounts,
    work: () => runs.filter(item => item.mode === 'work'),
    step: () => chat.run(runId).steps[0],
    runOnce: async fresh => (await chat.runStep(runId, undefined, undefined, undefined, fresh)).finished
  };
}

test('B2 check 3: a failed step keeps its session, why it stopped, and what the failed run cost', async t => {
  const usage = { input: 40, cacheCreation: 0, cacheRead: 50, output: 10 };
  const { chat, runId, step, runOnce } = await stoppedRun(t, () => { throw timedOut('s1', { costUsd: 0.3, usedTokens: 100, usage }); });
  const before = chat.run(runId);
  const entries = await runOnce();
  const saved = chat.run(runId);
  assert.deepEqual([step().status, step().resume, step().stoppedBy.cause], ['failed', 's1', 'timeout']);
  assert.equal(typeof step().stoppedBy.time, 'number');
  assert.equal(step().summary, 'The worker did not finish within 20 minutes.', 'the summary is the message, as before');
  assert.deepEqual(saved.sessions.map(session => [session.role, session.sessionId, session.step]), [['Implement', 's1', 0]]);
  assert.ok(Math.abs(saved.costUsd - before.costUsd - 0.3) < 1e-9, 'the run adds the failed run\'s cost');
  assert.equal((saved.tokens ?? 0) - (before.tokens ?? 0), 100);
  assert.deepEqual([step().costUsd, step().tokens, step().usage], [0.3, 100, usage]);
  assert.equal(chat.canContinue(step()), true);
  assert.ok(entries.some(entry => entry.author === 'Squad' && /^Implement stopped at its time limit\. Continue resumes its session in this worktree \(2 continues left/.test(entry.text)));
});

test('B2 check 3: a budget stop says what a continue may spend, and a merge step keeps no session to continue', async t => {
  const budget = new WorkerError('budget', 'The worker reached its budget limit. Raise xdevAi.squad.workerBudgetUsd or narrow the task.', { sessionId: 's1' });
  const { step, runOnce } = await stoppedRun(t, () => { throw budget; });
  const entries = await runOnce();
  assert.equal(step().stoppedBy.cause, 'budget');
  const line = entries.find(entry => entry.author === 'Squad' && /stopped at its budget limit/.test(entry.text)).text;
  assert.match(line, /Continue with the same budget, or raise xdevAi\.squad\.workerBudgetUsd first\./);
  assert.match(line, /may spend up to 3 × \$1\.00/, '(1 + maxContinues) × the budget');

  const merge = await stoppedRun(t, () => { throw timedOut('s1'); });
  const aborted = [];
  Object.assign(merge.worktrees, {
    startMerge: async () => ({ conflicts: ['src/a.ts'] }), finishMerge: async () => [], abortMerge: async () => { aborted.push(true); }
  });
  await merge.chat.write(state => {
    const record = state.runs.find(candidate => candidate.id === merge.runId);
    record.steps[0].resolves = 'other';
    record.combined = [{ run: 'other', title: 'Other change', branch: 'xdev/squad/other', merged: false }];
    state.runs.push({ id: 'other', request: 'Other', prompt: 'Other', time: 1, status: 'done', steps: [], costUsd: 0, sessions: [],
      trees: [{ target: record.trees[0].target, repo: '/repo', path: '/repo/.wt/other', branch: 'xdev/squad/other', base: 'base0', commit: 'c1' }] });
  });
  await merge.runOnce();
  assert.equal(merge.work().length, 1, 'the merge worker ran');
  assert.equal(aborted.length, 1, 'the merge was undone');
  assert.deepEqual([merge.step().status, merge.step().resume ?? null, merge.step().stoppedBy ?? null], ['failed', null, null]);
});

test('B2 check 4: running a stopped step again continues its session with the continue prompt and the same budget', async t => {
  let failing = true;
  const { step, work, runOnce } = await stoppedRun(t, () => { if (failing) throw timedOut('s1'); return finished('s1'); });
  await runOnce();
  failing = false;
  await runOnce();
  const [first, again] = work();
  assert.equal(again.resume, 's1');
  assert.deepEqual([JSON.parse(again.prompt).task, JSON.parse(again.prompt).note], ['Build it', continuePrompt('timeout')]);
  assert.equal(JSON.parse(again.prompt).request, undefined, 'the session already holds the request');
  assert.equal(again.settings.budgetUsd, first.settings.budgetUsd, 'a continue never raises --max-budget-usd');
  assert.deepEqual([step().status, step().stoppedBy ?? null, step().continued, step().attempts], ['done', null, 1, 2]);
});

test('B2 check 4: fresh true starts a stopped step over, through the view and through xdev_squad_run_step', async t => {
  let failing = true;
  const { chat, step, work, runOnce, accounts, runId } = await stoppedRun(t, () => { if (failing) throw timedOut('s1'); return finished('s2'); });
  await runOnce();
  failing = false;
  await runOnce(true);
  assert.equal(work()[1].resume, undefined);
  assert.equal(JSON.parse(work()[1].prompt).request, 'Build a feature', 'the full prompt');
  assert.deepEqual([step().status, step().stoppedBy ?? null, step().continued ?? 0], ['done', null, 0]);

  // The MCP tool: the failed step says it can continue and why; fresh true starts it over.
  failing = true;
  const other = await stoppedRun(t, () => { if (failing) throw timedOut('s1'); return finished('s2'); });
  await other.runOnce();
  const Module = require('node:module');
  const originalLoad = Module._load;
  t.mock.method(Module, '_load', function (name, ...args) {
    return name === 'vscode' ? { window: { showWarningMessage: async () => undefined } } : originalLoad.call(this, name, ...args);
  });
  const { xdevMcpTools } = require('../dist/mcp.js');
  const profiles = await other.chat.host.profiles();
  const tools = xdevMcpTools(other.chat, other.accounts, { list: async () => profiles }, { level: () => 'off', squadLevel: () => 'run', confirm: async () => true });
  const call = (name, args) => tools.find(tool => tool.name === name).run(args, new AbortController().signal).then(value => JSON.parse(JSON.stringify(value)));
  const shown = await call('xdev_squad_run', { runId: other.runId });
  assert.deepEqual([shown.steps[0].canContinue, shown.steps[0].cause], [true, 'timeout']);
  failing = false;
  const ran = await call('xdev_squad_run_step', { runId: other.runId, fresh: true, waitSeconds: 5 });
  assert.equal(other.work()[1].resume, undefined);
  assert.equal(ran.finished, true);
  assert.equal(other.step().status, 'done');
  void chat; void runId; void accounts;
});

test('B2 check 5: after two continues the next run starts over and says why; maxContinues 0 keeps no session', async t => {
  const { chat, step, work, runOnce } = await stoppedRun(t, () => { throw timedOut('s1'); });
  await runOnce();
  await runOnce();
  await runOnce();
  assert.deepEqual(work().map(request => request.resume ?? null), [null, 's1', 's1']);
  assert.equal(step().continued, 2);
  assert.equal(chat.canContinue(step()), false, 'no continue is left');
  const entries = await runOnce();
  assert.equal(work()[3].resume, undefined, 'the third run after the first starts over');
  assert.equal(JSON.parse(work()[3].prompt).request, 'Build a feature');
  assert.ok(entries.some(entry => entry.author === 'Squad' && /continued its stopped session 2 times, the most xdevAi\.squad\.maxContinues \(2\) allows, so this run starts over with the full task\./.test(entry.text)));

  const off = await stoppedRun(t, () => { throw timedOut('s1'); }, { maxContinues: 0 });
  await off.runOnce();
  assert.deepEqual([off.step().status, off.step().resume ?? null, off.step().stoppedBy ?? null], ['failed', null, null]);
  assert.deepEqual(off.chat.run(off.runId).sessions, []);
  assert.equal(off.chat.canContinue(off.step()), false);
  await off.runOnce();
  assert.equal(off.work()[1].resume, undefined);
});

test('B2 check 6: a resumed run that times out fails the step without a fresh run; one whose session is gone starts fresh', async t => {
  const { step, work, runOnce } = await stoppedRun(t, () => { throw timedOut('s1'); });
  await runOnce();
  await runOnce();
  assert.equal(work().length, 2, 'two requests, not three');
  assert.deepEqual([step().status, step().stoppedBy.cause, step().resume], ['failed', 'timeout', 's1']);

  // An answer resumes the session where the worker asked; that session is gone, so the run starts fresh, as before.
  const gone = await stoppedRun(t, (request, count) => {
    if (count === 1) return report({ status: 'blocked', summary: 'Which table?', question: 'Which table?', files_changed: [], tests: '', memory: [] }, { session_id: 'b1' });
    if (request.resume) throw new WorkerError('exit', 'Claude Code exited with code 1: No conversation found. Sign in to the terminal account again if its session expired.');
    return finished('b2');
  });
  await gone.runOnce();
  await (await gone.chat.runStep(gone.runId, undefined, undefined, 'users')).finished;
  assert.deepEqual(gone.work().map(request => request.resume ?? null), [null, 'b1', null]);
  assert.equal(gone.step().status, 'done');
});

test('B2 check 8: a step stopped with Stop offers Continue and is not continued by itself', async t => {
  const { chat, runId, step, work, open } = await stoppedRun(t, request => new Promise((resolve, reject) => {
    request.signal.addEventListener('abort', () => reject(new WorkerError('stopped', 'The worker was stopped.', { sessionId: 's-stop' })), { once: true });
  }));
  const started = await chat.runStep(runId);
  while (!work().length) await tick();
  chat.cancel(runId);
  await started.finished;
  await settle(chat);
  assert.deepEqual([step().status, step().resume, step().stoppedBy.cause], ['failed', 's-stop', 'stopped']);
  assert.equal(chat.canContinue(step()), true);
  for (let wait = 0; wait < 20; wait++) await tick();
  assert.equal(work().length, 1, 'nothing continued by itself');
  assert.equal(open().snapshot().maxContinues, 2, 'the view gets the bound to offer Continue');
});

/** The Squad view, as mcp-control.test.cjs mounts it, showing `teamChat`. Returns the buttons of the current step and what clicks send. */
function squadView(teamChat) {
  const { readFileSync } = require('node:fs');
  const { JSDOM } = require('jsdom');
  const { squadPage } = require('../dist/squad-html.js');
  const html = squadPage({ cspSource: 'test:', nonce: 'n', script: 'squad.js', chatScript: 'squad-chat.js', workspaceScript: 'squad-workspace.js', style: 'squad.css' })
    .replace(/<script[^>]*><\/script>/g, '').replace(/<link[^>]*>/g, '');
  const { window } = new JSDOM(html, { runScripts: 'outside-only', pretendToBeVisual: true });
  const sent = [];
  window.acquireVsCodeApi = () => ({ postMessage: message => sent.push(JSON.parse(JSON.stringify(message))), getState: () => undefined, setState: () => undefined });
  for (const file of ['squad-chat.js', 'squad-workspace.js', 'squad.js']) window.eval(readFileSync(join(__dirname, '..', 'media', file), 'utf8'));
  const seats = Object.fromEntries(roleNames.map(role => [role, { account: '', brief: '', status: 'Ready', blocker: '' }]));
  window.dispatchEvent(new window.MessageEvent('message', { data: {
    type: 'state', seats, activity: [], accounts: [], running: [], errors: {}, nativeChatTools: [], customizations: { skills: [], disabledTools: [] }, memory: [],
    sync: { folder: '', profiles: true, approver: 'human', workers: { budgetUsd: 1, allowedCommands: [], models: {}, repositoryCommands: {} } },
    teamChat: JSON.parse(JSON.stringify(teamChat))
  } }));
  const controls = window.document.querySelector('.step-controls');
  return {
    window, sent, controls,
    buttons: () => [...(controls?.querySelectorAll('button') ?? [])].map(button => button.textContent),
    click: text => [...controls.querySelectorAll('button')].find(button => button.textContent === text).dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  };
}

test('B2 check 5 (view): a stopped step shows Continue and Start over, sends fresh only for Start over, and escapes its text', async t => {
  const { chat, runId, runOnce } = await stoppedRun(t, () => { throw timedOut('s1'); });
  await runOnce();
  const continueView = squadView(chat.snapshot());
  t.after(() => continueView.window.close());
  assert.deepEqual(continueView.buttons().slice(0, 2), ['Continue', 'Start over']);
  assert.ok(!continueView.buttons().includes('Run again'));
  assert.match(continueView.controls.textContent, /Stopped \(timeout\)\. Continue resumes the session in this worktree with the same budget per run \(2 continues left\)/);
  continueView.click('Continue');
  assert.deepEqual(continueView.sent.at(-1), { type: 'squadChat', action: 'stepRun', id: runId, brief: 'Build it' });
  const overView = squadView(chat.snapshot());
  t.after(() => overView.window.close());
  overView.click('Start over');
  assert.deepEqual(overView.sent.at(-1), { type: 'squadChat', action: 'stepRun', id: runId, brief: 'Build it', fresh: true });

  // Text from the saved state is shown as text, never as markup.
  const hostile = chat.snapshot();
  hostile.runs[0].steps[0].stoppedBy.cause = '<img src=x onerror="window.hit=1">';
  const escaped = squadView(hostile);
  t.after(() => escaped.window.close());
  assert.equal(escaped.controls.querySelector('img'), null);
  assert.match(escaped.controls.textContent, /Stopped \(<img src=x onerror="window\.hit=1">\)/);

  // Without a continue left, or with the feature off, the step offers Run again.
  const spent = chat.snapshot();
  spent.runs[0].steps[0].continued = 2;
  const again = squadView(spent);
  t.after(() => again.window.close());
  assert.ok(again.buttons().includes('Run again') && !again.buttons().includes('Continue'));
  const off = squadView({ ...chat.snapshot(), maxContinues: 0 });
  t.after(() => off.window.close());
  assert.ok(off.buttons().includes('Run again') && !off.buttons().includes('Continue'));
});

test('B2 setting: xdevAi.squad.maxContinues is an application setting from 0 to 5, 2 by default, and is read within those bounds', () => {
  const setting = require('../package.json').contributes.configuration.properties['xdevAi.squad.maxContinues'];
  assert.deepEqual([setting.type, setting.default, setting.minimum, setting.maximum, setting.scope], ['integer', 2, 0, 5, 'application']);
  realGate({});
  const { maxContinues } = require('../dist/squad-settings.js');
  const read = value => { gateConfig = value === undefined ? {} : { maxContinues: value }; return maxContinues(); };
  assert.deepEqual([read(undefined), read(0), read(3), read(9), read(-1), read(2.7), read('x')], [2, 0, 3, 5, 0, 2, 2]);
});

test('B2 check 9: a state file from before this change (a failed step without stoppedBy) loads, renders, and runs from the start', async t => {
  const { open, chat, runId, work, accounts } = await stoppedRun(t, (request, count) => { if (count === 1) throw new Error('Claude Code exited with code 1.'); return finished('s2'); });
  await (await chat.runStep(runId)).finished;
  // As an older version saved it: no stoppedBy, no continued.
  await chat.write(state => {
    const saved = state.runs.find(candidate => candidate.id === runId).steps[0];
    delete saved.stoppedBy;
    delete saved.continued;
  });
  const reopened = open();
  const [step] = reopened.snapshot().runs[0].steps;
  assert.deepEqual([step.status, 'stoppedBy' in step, 'continued' in step], ['failed', false, false]);
  assert.equal(reopened.canContinue(step), false);
  const Module = require('node:module');
  const originalLoad = Module._load;
  t.mock.method(Module, '_load', function (name, ...args) {
    return name === 'vscode' ? { window: { showWarningMessage: async () => undefined } } : originalLoad.call(this, name, ...args);
  });
  const { xdevMcpTools } = require('../dist/mcp.js');
  const profiles = await reopened.host.profiles();
  const tools = xdevMcpTools(reopened, accounts, { list: async () => profiles }, { level: () => 'off', squadLevel: () => 'run', confirm: async () => true });
  const shown = JSON.parse(JSON.stringify(await tools.find(tool => tool.name === 'xdev_squad_run').run({ runId }, new AbortController().signal)));
  assert.deepEqual([shown.steps[0].status, shown.steps[0].canContinue, 'cause' in shown.steps[0]], ['failed', false, false]);
  await (await reopened.runStep(runId)).finished;
  assert.equal(work()[1].resume, undefined);
  assert.equal(reopened.run(runId).steps[0].status, 'done');
});

test('B2 review 3: a continue that fails keeps its reported cost apart, and a fresh failed run counts', async t => {
  const { chat, runId, step, runOnce } = await stoppedRun(t, (request, count) => { throw timedOut('s1', { costUsd: count === 1 ? 0.3 : 0.5 }); });
  const before = chat.run(runId).costUsd;
  await runOnce();
  assert.equal(step().costUsd, 0.3, 'a fresh failed run counts');
  await runOnce();
  // A resumed run may report the session's cost so far (Step 0 item 3), so it is kept apart and not added.
  assert.equal(step().costUsd, 0.3);
  assert.ok(Math.abs(chat.run(runId).costUsd - before - 0.3) < 1e-9);
  assert.equal(step().resumedCostUsd, 0.5);
});

test('B2 review 3: a failed run\'s session keeps its tokens, so the run that continues it adds only what it used', async t => {
  let failing = true;
  const { chat, runId, step, runOnce } = await stoppedRun(t, () => {
    if (failing) throw timedOut('s1', { tokens: 1_000 });
    return report({ status: 'done', summary: 'done', files_changed: [], tests: '', memory: [] }, { session_id: 's1', total_cost_usd: 0, tokens: 1_500 });
  });
  const before = chat.run(runId).tokens ?? 0;
  await runOnce();
  assert.equal(step().tokens, 1_000);
  assert.deepEqual(chat.run(runId).sessions.map(session => [session.sessionId, session.tokens]), [['s1', 1_000]]);
  failing = false;
  await runOnce();
  assert.equal((chat.run(runId).tokens ?? 0) - before, 1_500, 'the session used 1,500 in all');
  assert.equal(step().tokens, 1_500);
});

test('B2 review 4: a continue that fails in a way that cannot be continued leaves no Continue to the older session', async t => {
  const { chat, step, work, runOnce } = await stoppedRun(t, (request, count) => {
    if (count === 1) throw timedOut('s1');
    throw new WorkerError('error', 'Claude Code stopped: boom.', { sessionId: 's1' });
  });
  await runOnce();
  await runOnce();
  assert.deepEqual([step().status, step().stoppedBy ?? null, step().resume ?? null], ['failed', null, null]);
  assert.equal(chat.canContinue(step()), false);
  await runOnce();
  assert.equal(work()[2].resume, undefined);
});

test('B2 review 7: Start over also sets continued back to 0', async t => {
  const { step, work, runOnce } = await stoppedRun(t, () => { throw timedOut('s1'); });
  await runOnce();
  await runOnce();
  assert.equal(step().continued, 1);
  await runOnce(true);
  assert.equal(work()[2].resume, undefined);
  assert.equal(step().continued ?? 0, 0);
  await runOnce();
  assert.equal(work()[3].resume, 's1', 'after Start over the step may continue again');
  assert.equal(step().continued, 1);
});

test('B2 review 8: a gate that fails keeps the cost it reported, on the step\'s gate and once in the run', async t => {
  const { open } = await setup(t, request => {
    if (request.mode === 'plan') return report({ reply: 'Go', tasks: [{ role: 'Implement', brief: 'Build it' }] });
    if (request.mode === 'gate') throw new WorkerError('budget', 'The worker reached its budget limit. Raise xdevAi.squad.workerBudgetUsd or narrow the task.', { costUsd: 0.2 });
    return report({ status: 'done', summary: 'done', files_changed: [], tests: '', memory: [] });
  });
  const chat = open();
  const runId = await approvedRun(chat, 'ai+human');
  const before = chat.run(runId).costUsd;
  await (await chat.runStep(runId)).finished;
  const run = chat.run(runId);
  assert.equal(run.steps[0].gate.verdict, 'changes');
  assert.equal(run.steps[0].gate.costUsd, 0.2);
  assert.ok(Math.abs(run.costUsd - before - 0.3) < 1e-9, `the step 0.1 and the failed gate 0.2 once, got ${run.costUsd - before}`);
});

test('A3 check 2: a Review step keeps its own model and effort; only the gate gets the gate settings', async t => {
  const { open, runs } = await setup(t, request => {
    if (request.mode === 'plan') return report({ reply: 'Go', tasks: [{ role: 'Implement', brief: 'Build it' }, { role: 'Review', brief: 'Review it' }] });
    if (request.mode === 'gate') return report({ verdict: 'pass', reason: 'ok' });
    return report({ status: 'done', summary: 'done', files_changed: [], tests: '', memory: [] });
  }, {
    ...gateHost({ gateModel: 'haiku', gateEffort: 'low' }),
    settings: role => ({ budgetUsd: 1, allowedCommands: ['npm test'], timeoutMs: 60_000, ...{ Lead: { model: 'opus', effort: 'high' }, Review: { model: 'fable', effort: 'max' } }[role] ?? { model: 'sonnet', effort: 'medium' } })
  });
  const chat = open();
  const runId = await approvedRun(chat, 'ai');
  await (await chat.runStep(runId)).finished;
  const review = runs.find(request => request.mode === 'work' && request.role === 'Review');
  assert.deepEqual([review.settings.model, review.settings.effort], ['fable', 'max']);
  const gates = runs.filter(request => request.mode === 'gate');
  assert.equal(gates.length, 2, 'both steps were reviewed');
  assert.ok(gates.every(gate => gate.settings.model === 'haiku' && gate.settings.effort === 'low'));
});

test('A3 check 3: through gateStep, a Codex reviewer keeps its codexModel and gets gateEffort', async t => {
  const codexLead = { provider: 'codex', name: 'Codex lead', configDir: '/profiles/codex/00000009-0000-0000-0000-000000000000' };
  const { open, runs, squad } = await setup(t, request => {
    if (request.mode === 'plan') return report({ reply: 'Go', tasks: [{ role: 'Implement', brief: 'Build it' }] });
    if (request.mode === 'gate') return report({ verdict: 'pass', reason: 'ok' });
    return report({ status: 'done', summary: 'done', files_changed: [], tests: '', memory: [] });
  }, {
    ...gateHost({ gateModel: 'haiku', gateEffort: 'low' }),
    settings: role => ({ budgetUsd: 1, allowedCommands: ['npm test'], timeoutMs: 60_000, codexModel: 'gpt-lead', ...(role === 'Lead' ? { model: 'opus', effort: 'high' } : { model: 'sonnet', effort: 'medium' }) }),
    profiles: async () => [...roleNames.map((role, index) => ({ provider: 'claude', name: `${role} account`, configDir: `/profiles/claude/0000000${index}-0000-0000-0000-000000000000` })), codexLead]
  });
  const chat = open();
  const runId = await approvedRun(chat, 'ai+human');
  // Lead reviews under a Codex account from here on.
  await squad.save('Lead', { account: 'codex:00000009-0000-0000-0000-000000000000', brief: '', status: 'Ready', blocker: '' });
  await (await chat.runStep(runId)).finished;
  const gate = runs.find(request => request.mode === 'gate');
  assert.equal(gate.profile.provider, 'codex');
  assert.deepEqual([gate.settings.codexModel, gate.settings.effort], ['gpt-lead', 'low']);
});

// --- Spec digest (docs/specs/2026-12-12-squad-token-savings-design.md, Feature 3) ---

const specText = (mark = 'v1', length = 70) => [
  '# Digest design', '', '## Goal', `Goal text ${mark}.`, '', '## Background', 'Background first paragraph.', '',
  ...Array.from({ length }, (_, index) => `Background detail ${index} ${mark}: ${'filler '.repeat(8)}`),
  '', '## Acceptance checks', '1. It works.', '', '## Open questions', '1. None.'
].join('\n');
const specPath = 'docs/specs/x.md';

/** A workspace folder with one long spec, real worktrees that hold a copy of it, and a plan whose tasks come from Lead. */
async function digestRun(t, { briefs, parallel = false, options = { minLines: 20, maxChars: 1_000 }, shared = true, existing = 0, spec = specText(), hostExtra = {} }) {
  const root = await mkdtemp(join(tmpdir(), 'xdev-spec-digest-'));
  const store = new SquadArtifacts(join(await mkdtemp(join(tmpdir(), 'xdev-spec-artifacts-')), 'shared'));
  t.after(async () => { await rm(root, { recursive: true, force: true }); await rm(join(store.dir, '..'), { recursive: true, force: true }); });
  await mkdir(join(root, 'docs', 'specs'), { recursive: true });
  await writeFile(join(root, specPath), spec);
  for (let index = 0; index < existing; index++) await store.save({ name: `Doc ${index}`, content: 'x' }, 'someone');
  const trees = [];
  const worktrees = {
    async create(folder, id) {
      const path = join(root, '.wt', id.slice(0, 8));
      await mkdir(join(path, 'docs', 'specs'), { recursive: true });
      await writeFile(join(path, specPath), await readFile(join(folder, specPath), 'utf8'));
      const tree = { repo: folder, path, branch: `xdev/squad/${id.slice(0, 8)}`, base: 'base0' };
      trees.push(tree);
      return tree;
    },
    async commit() { return { commit: 'c0ffee', stat: '', files: 1 }; },
    async remove() {}, async changedFiles() { return []; }, async changes() { return []; }, async discard() {}
  };
  const flag = { options };
  const made = await setup(t, request => request.mode === 'plan'
    ? report({ reply: 'Go', tasks: briefs.map((brief, index) => ({ role: ['Implement', 'Review', 'Tests'][index], brief })), ...(parallel ? { parallel: true } : {}) })
    : report({ status: 'done', summary: 'Done', files_changed: [], tests: '', memory: [] }, { session_id: 'session' }),
  { folder: () => root, worktrees, specDigest: () => flag.options, ...hostExtra }, shared ? store : undefined);
  const chat = made.open();
  await chat.send('Build it');
  await settle(chat);
  const approve = async () => { await (await chat.approve(chat.snapshot().plan.id)).finished; return chat.snapshot().runs; };
  const work = () => made.runs.filter(request => request.mode === 'work');
  return { ...made, chat, root, store, trees, flag, approve, work, prompt: index => JSON.parse(work().at(-1 - (index ?? 0)).prompt) };
}

const named = `Implement from ${specPath}, section "Feature 3".`;
const sameSpec = [named, `Review the change against \`${specPath}\`.`];

test('spec digest check 3: two tasks naming one long spec give each step spec_digest with the path and the 12-character hash, and one artifact', async t => {
  const { chat, approve, work, store, root } = await digestRun(t, { briefs: sameSpec });
  const [run] = await approve();
  assert.equal(run.steps.length, 2);
  const text = await readFile(join(root, specPath), 'utf8');
  const [artifact, ...others] = await store.list();
  assert.deepEqual(others, [], 'one artifact for the one spec');
  assert.equal(artifact.name, `Digest: ${specPath} (${chat.snapshot().runs[0].planId.slice(0, 8)})`);
  assert.deepEqual([artifact.author, artifact.kind, artifact.version, artifact.run], ['Squad digest', 'markdown', 1, run.id], 'one run: the artifact names it');
  assert.equal(artifact.description, `source: ${specPath} @ ${digestHash(text)}`);
  assert.ok(artifact.name.length <= 80);

  await (await chat.runStep(run.id)).finished;
  await (await chat.runStep(run.id)).finished;
  const prompts = work().map(request => JSON.parse(request.prompt));
  assert.equal(prompts.length, 2);
  for (const prompt of prompts) {
    assert.equal(prompt.spec_digest.length, 1);
    const [entry] = prompt.spec_digest;
    assert.deepEqual([entry.spec, entry.full_spec, entry.sha], [specPath, specPath, digestHash(text)]);
    assert.equal(entry.sha.length, 12);
    assert.ok(entry.digest.length <= 1_000 && entry.digest.includes('Goal text v1.') && /^Cut: /m.test(entry.digest), entry.digest);
    assert.equal(prompt.artifacts, undefined, 'the digest artifact is not in the list of shared documents');
    assert.ok(Object.keys(prompt).indexOf('spec_digest') > Object.keys(prompt).indexOf('memory'), 'next to the artifacts');
  }
  for (const request of work()) {
    assert.match(request.system, /"spec_digest" is a digest of each spec/);
    assert.match(request.system, /full file[^.]*is the authority/);
  }
});

test('C1 review 5: under off the test runner note comes before the data note and the digest note after the artifact note, as today; under prompt both are in the context', async t => {
  const { dataNote, artifactNote, specDigestNote, testRunnerNote } = require('../dist/squad-prompts.js');
  const settings = { settings: () => ({ budgetUsd: 1, allowedCommands: ['npm test'], timeoutMs: 60_000, filterOutput: true }) };
  const off = await digestRun(t, { briefs: sameSpec, hostExtra: { ...settings, options: () => ({ stablePrompt: 'off' }) } });
  const [offRun] = await off.approve();
  await (await off.chat.runStep(offRun.id)).finished;
  const { system } = off.work()[0];
  const at = text => system.indexOf(text);
  assert.ok(at(testRunnerNote) > 0 && at(testRunnerNote) < at(dataNote), 'test runner first');
  assert.ok(at(dataNote) < at(artifactNote) && at(artifactNote) < at(specDigestNote), 'then data, artifacts, digest');
  assert.ok(at(specDigestNote) < at(' You are Implement.'));
  const on = await digestRun(t, { briefs: sameSpec, hostExtra: { ...settings, options: () => ({ stablePrompt: 'prompt' }) } });
  const [onRun] = await on.approve();
  await (await on.chat.runStep(onRun.id)).finished;
  const request = on.work()[0];
  assert.ok(!request.system.includes(testRunnerNote) && !request.system.includes(specDigestNote));
  const { context } = JSON.parse(request.prompt);
  assert.equal(occurrences(context, testRunnerNote.trim()), 1);
  assert.equal(occurrences(context, specDigestNote.trim()), 1);
  assert.equal(occurrences(request.system, dataNote), 1);
  assert.equal(occurrences(request.system, artifactNote), 1);
});

test('A2 review: a fix round with a new model starts a fresh session and still gets the spec digest, also for a feedback step that had a session', async t => {
  const settings = { stepChecks: 'off', resumeFeedback: true, maxFixRounds: 2, escalateOnRetry: 'effort+model', escalationMaxEffort: 'high', escalationModels: ['haiku', 'sonnet'] };
  let failures = 0;
  const { chat, approve, work } = await digestRun(t, {
    briefs: sameSpec,
    hostExtra: {
      options: () => settings,
      settings: () => ({ budgetUsd: 1, allowedCommands: ['npm test'], timeoutMs: 60_000, effort: 'high', model: 'haiku' }),
      verifyCommands: () => ['npm test'],
      check: async () => ({ code: 1, output: `failure ${++failures}`, ms: 5 })
    }
  });
  const [run] = await approve();
  await (await chat.runStep(run.id)).finished;
  await chat.write(state => { state.runs.find(candidate => candidate.id === run.id).approver = 'ai'; });
  settings.stepChecks = 'fix';
  await chat.requestChanges(run.id, `Rename it as in ${specPath}.`);
  await (await chat.runStep(run.id)).finished;
  const [, feedback, fix1, fix2] = work();
  assert.ok(feedback.resume, 'the feedback step resumes its earlier session');
  assert.equal(fix1.resume, 'session');
  assert.equal(JSON.parse(fix1.prompt).spec_digest, undefined, 'a resumed round has the digest already');
  assert.equal(fix2.resume, undefined, 'a new model starts a new session');
  assert.equal(JSON.parse(fix2.prompt).spec_digest?.length, 1, 'so it gets the digest again');
});

test('spec digest check 3: with the setting off, one task, a short spec, or a spec that no brief names twice, the prompt has no spec_digest and no artifact is made', async t => {
  const cases = [
    { why: 'setting off', briefs: sameSpec, options: undefined },
    { why: 'one task', briefs: [named] },
    { why: 'two tasks, two specs', briefs: [named, 'Review docs/specs/y.md.'] },
    { why: 'fewer lines than the minimum', briefs: sameSpec, options: { minLines: 500, maxChars: 1_000 } },
    { why: 'smaller than the cap', briefs: sameSpec, options: { minLines: 20, maxChars: 20_000 } },
    { why: 'a path in a code fence', briefs: [named, `Run this:\n\`\`\`\ncat ${specPath}\n\`\`\``] }
  ];
  for (const { why, briefs, ...rest } of cases) {
    const { chat, approve, work, store, flag } = await digestRun(t, { briefs, ...rest });
    // An undefined option would take the default of digestRun: set it here, as the setting being off.
    if ('options' in rest) flag.options = rest.options;
    const [run] = await approve();
    await (await chat.runStep(run.id)).finished;
    assert.equal(JSON.parse(work()[0].prompt).spec_digest, undefined, why);
    assert.doesNotMatch(work()[0].system, /spec_digest/, why);
    assert.deepEqual(await store.list(), [], why);
  }
});

test('spec digest check 3: a plan in parallel gives each run\'s step the digest, and the artifact names no run', async t => {
  const { chat, approve, work, store } = await digestRun(t, { briefs: sameSpec, parallel: true });
  const runs = await approve();
  assert.equal(runs.length, 2, 'two parallel runs');
  const [artifact, ...others] = await store.list();
  assert.deepEqual([others.length, artifact.run, artifact.version], [0, undefined, 1], 'one artifact cannot name two runs');
  await (await chat.runStep(runs[0].id)).finished;
  assert.equal(JSON.parse(work()[0].prompt).spec_digest.length, 1);
  assert.equal((await store.list()).length, 1, 'the other run is still open');
  await (await chat.runStep(runs[1].id)).finished;
  assert.equal(JSON.parse(work()[1].prompt).spec_digest.length, 1);
  assert.equal((await store.list())[0]?.version, undefined, 'the last run is finished: the digest is gone');
});

test('spec digest check 4: a changed spec makes a new digest and version 2, a missing one gives no digest, a resumed step is not read again', async t => {
  const { chat, approve, work, store, trees, root } = await digestRun(t, { briefs: [...sameSpec, `Test it as in ${specPath}.`] });
  const [run] = await approve();
  const [first] = await store.list();
  const oldSha = digestHash(await readFile(join(root, specPath), 'utf8'));
  assert.equal(first.description, `source: ${specPath} @ ${oldSha}`);

  // Step 1 sees the spec as it was made.
  await (await chat.runStep(run.id)).finished;
  assert.equal(JSON.parse(work()[0].prompt).spec_digest[0].sha, oldSha);
  assert.equal((await store.list())[0].version, 1, 'an unchanged spec saves nothing');

  // An earlier step (or the base branch) changed the spec in the worktree: step 2 has the new hash and the artifact is version 2.
  const changed = specText('v2');
  await writeFile(join(trees[0].path, specPath), changed);
  await (await chat.runStep(run.id)).finished;
  const second = JSON.parse(work()[1].prompt).spec_digest[0];
  assert.deepEqual([second.sha, second.digest.includes('Goal text v2.')], [digestHash(changed), true]);
  const [updated] = await store.list();
  assert.deepEqual([updated.version, updated.id, updated.description], [2, first.id, `source: ${specPath} @ ${digestHash(changed)}`]);
  assert.equal((await store.read(updated.name)).content, second.digest);

  // The file is gone: no digest, and the step still runs. It was the last step, so the plan's digest is removed with the run.
  await rm(join(trees[0].path, specPath));
  await (await chat.runStep(run.id)).finished;
  assert.equal(work().length, 3);
  assert.equal(JSON.parse(work()[2].prompt).spec_digest, undefined);
  assert.equal(chat.snapshot().runs[0].status, 'done');
  assert.deepEqual(await store.list(), []);
});

test('spec digest check 4: a step that continues its session is given no digest, and the spec is not read for it', async t => {
  const { chat, approve, work, store, trees } = await digestRun(t, { briefs: [...sameSpec, `Test it as in ${specPath}.`] });
  const [run] = await approve();
  await (await chat.runStep(run.id)).finished;
  // The spec changes; the next step continues the session of an earlier one, as Implement does when it applies review feedback.
  await writeFile(join(trees[0].path, specPath), specText('v3'));
  assert.equal(chat.snapshot().runs[0].steps[1].status, 'pending');
  await chat.updateRun(run.id, record => { record.steps[1].resume = 'session'; });
  await (await chat.runStep(run.id)).finished;
  const request = work().at(-1);
  assert.equal(request.resume, 'session');
  assert.equal(JSON.parse(request.prompt).spec_digest, undefined);
  assert.equal((await store.list())[0].version, 1, 'the hash was not recomputed: the artifact is not saved again');
});

test('spec digest check 5: with 100 artifacts present approve still succeeds, and the prompts carry spec_digest', async t => {
  const { chat, approve, work, store } = await digestRun(t, { briefs: sameSpec, existing: 100 });
  const [run] = await approve();
  assert.ok(run, 'the plan is approved');
  assert.equal((await store.list()).length, 100, 'no digest artifact fits, and no other artifact is removed');
  await (await chat.runStep(run.id)).finished;
  const [entry] = JSON.parse(work()[0].prompt).spec_digest;
  assert.equal(entry.sha.length, 12);
  assert.equal((await store.list()).length, 100);
});

test('spec digest check 5: a plan\'s digests are removed when its last run is finished, or when it is removed, and only its own', async t => {
  const { chat, approve, store } = await digestRun(t, { briefs: sameSpec, parallel: true });
  await store.saveDigest({ name: 'Digest: docs/specs/x.md (ffffffff)', content: 'another plan' });
  await store.save({ name: 'My notes', content: 'n' }, 'me');
  const [second, first] = await approve();
  const names = async () => (await store.list()).map(item => item.name).sort();
  assert.equal((await names()).length, 3);

  // The first run is finished: the plan has another run, so its digest stays.
  await (await chat.runStep(first.id)).finished;
  assert.equal((await names()).length, 3, 'a run is still open');
  // Removing the second run leaves none: the digest goes, the other plan\'s and the note stay.
  await (await chat.runStep(second.id)).finished;
  assert.deepEqual(await names(), ['Digest: docs/specs/x.md (ffffffff)', 'My notes']);

  // Removing a run that is not finished removes them as well.
  const again = await digestRun(t, { briefs: sameSpec });
  const [run] = await again.approve();
  assert.equal((await again.store.list()).length, 1);
  await again.chat.removeRun(run.id);
  assert.deepEqual(await again.store.list(), []);
});

// C1 of docs/specs/2026-12-13-squad-ai-efficiency-design.md: a system text that is the same for every worker of a role.
const stableServices = {
  api: { start: 'up api', ready: 'ready api', stop: 'down api', env: { API_DB_URL: 'postgres://api' } },
  web: { start: 'up web', ready: 'ready web', stop: 'down web', env: { WEB_DB_URL: 'postgres://web' } }
};

/**
 * Three steps over two repositories, each with its own service variable and CodeGraph path, in a project with shared
 * artifacts, memory, and a commit convention: Implement in api, Implement in web, and Review or Tests in web.
 */
async function stableRun(t, stablePrompt, { third = 'Review', tasks, hostExtra = {} } = {}) {
  const store = new SquadArtifacts(join(await mkdtemp(join(tmpdir(), 'xdev-stable-artifacts-')), 'shared'));
  t.after(() => rm(join(store.dir, '..'), { recursive: true, force: true }));
  await store.save({ name: 'Design', content: 'The design' }, 'someone');
  const { open, runs } = await setup(t, request => request.mode === 'plan'
    ? report({ reply: 'Go', tasks: tasks ?? [
      { role: 'Implement', brief: 'Add GET /bills', repo: 'api' }, { role: 'Implement', brief: 'Show bills', repo: 'web' }, { role: third, brief: 'Check bills', repo: 'web' }] })
    : report({ status: 'done', summary: `${request.role} done`, files_changed: ['x.ts'], tests: '', memory: [] }, { session_id: `session-${runs.length}` }), {
    repositories: async () => ['api', 'web'],
    ...(stablePrompt ? { options: () => ({ stablePrompt }) } : {}),
    codegraphRoot: async repo => `/graph/${repo}`,
    services: () => ({ trusted: true, setting: stableServices }),
    check: async () => ({ code: 0, output: '', ms: 1 }),
    verifyCommands: () => [],
    commitOptions: () => ({ trailers: [], convention: 'Conventional Commits' }),
    settings: () => ({ budgetUsd: 1, allowedCommands: ['npm test'], timeoutMs: 60_000, env: { PROJECT_TOKEN: 'value' } }),
    ...hostExtra
  }, store);
  const chat = open();
  await chat.memory.add(['Use Fastify, not Express'], 'You');
  await chat.send('Bills end to end');
  await settle(chat);
  await (await chat.approve(chat.snapshot().plan.id)).finished;
  const runId = chat.snapshot().runs[0].id;
  const count = (tasks ?? [0, 1, 2]).length;
  for (let step = 0; step < count; step++) await (await chat.runStep(runId)).finished;
  return { chat, runId, work: runs.filter(request => request.mode === 'work'), prompts: runs.filter(request => request.mode === 'work').map(request => JSON.parse(request.prompt)) };
}

const stableSentences = {
  api: [
    'Your working directory is the root of the repository "api"; read a leading "api/" in a path as this directory.',
    'Other steps of this run work in the other repositories; change only this one, and read "previous" for what they did.',
    'A service for this repository\'s tests runs for this run; the environment variables API_DB_URL are already set for your commands and point to it. Do not start or stop it yourself.',
    'A CodeGraph index of the workspace is at /graph/api: run `codegraph explore -p /graph/api "<symbols or question>"` to locate code before searching files. Its paths point to the main checkout; edit the matching files in this worktree.'
  ],
  web: [
    'Your working directory is the root of the repository "web"; read a leading "web/" in a path as this directory.',
    'Other steps of this run work in the other repositories; change only this one, and read "previous" for what they did.',
    'A service for this repository\'s tests runs for this run; the environment variables WEB_DB_URL are already set for your commands and point to it. Do not start or stop it yourself.',
    'A CodeGraph index of the workspace is at /graph/web: run `codegraph explore -p /graph/web "<symbols or question>"` to locate code before searching files. Its paths point to the main checkout; edit the matching files in this worktree.'
  ]
};
const occurrences = (text, part) => text.split(part).length - 1;

test('C1 (a): with stablePrompt off the system text and the prompt are as they were', async t => {
  const { headlessFor, dataNote, artifactNote, workerInstructions } = require('../dist/squad-prompts.js');
  for (const setting of [undefined, 'off', 'bogus']) {
    const { work, prompts } = await stableRun(t, setting);
    const [api, web] = work;
    const expected = (repo, sentences) => `${headlessFor(api.profile)}${dataNote}${artifactNote} You are Implement. ${workerInstructions.Implement} ${sentences.join(' ')} Reply in the user's language.`;
    assert.equal(api.system, expected('api', stableSentences.api), String(setting));
    assert.equal(web.system, expected('web', stableSentences.web), String(setting));
    assert.notEqual(api.system, web.system);
    assert.deepEqual(Object.keys(prompts[0]), ['request', 'task', 'repository', 'other_repositories', 'allowed_commands', 'commit_convention', 'environment_variables', 'memory', 'artifacts']);
    assert.deepEqual(Object.keys(prompts[1]), ['request', 'task', 'repository', 'other_repositories', 'allowed_commands', 'commit_convention', 'environment_variables', 'previous', 'memory', 'artifacts']);
    assert.deepEqual(Object.keys(prompts[2]), ['request', 'task', 'repository', 'other_repositories', 'environment_variables', 'previous', 'changed_files', 'memory', 'artifacts']);
    assert.equal(prompts[0].context, undefined);
  }
});

test('C1 check 1: with stablePrompt prompt the system text is the same for two steps of one role in different repositories, and not with off', async t => {
  const stable = await stableRun(t, 'prompt');
  assert.equal(stable.work[0].system, stable.work[1].system, 'repositories, services and CodeGraph paths are not in it');
  for (const sentence of [...stableSentences.api, ...stableSentences.web]) assert.ok(!stable.work[0].system.includes(sentence), sentence);
  assert.doesNotMatch(stable.work[0].system, /API_DB_URL|WEB_DB_URL|\/graph\/|"api"|"web"/);
  assert.match(stable.work[0].system, /Reply in the user's language\.$/);
  const off = await stableRun(t, 'off');
  assert.notEqual(off.work[0].system, off.work[1].system);
  const flagged = await stableRun(t, 'prompt+flag');
  assert.equal(flagged.work[0].system, stable.work[0].system, 'prompt+flag has the same text as prompt');
  assert.equal(flagged.work[0].stablePrompt, 'prompt+flag');
});

test('C1 check 2: the repository and context come before task, and the context holds what the system text said, once', async t => {
  const { prompts, work } = await stableRun(t, 'prompt');
  for (const [index, repo] of ['api', 'web', 'web'].entries()) {
    const keys = Object.keys(prompts[index]);
    assert.ok(keys.indexOf('repository') < keys.indexOf('context') && keys.indexOf('context') < keys.indexOf('task'), `${repo}: ${keys.join(',')}`);
    assert.equal(prompts[index].repository, repo);
    assert.equal(typeof prompts[index].context, 'string');
    for (const sentence of stableSentences[repo]) {
      assert.equal(occurrences(prompts[index].context, sentence), 1, `${repo}: ${sentence}`);
      assert.equal(occurrences(work[index].system, sentence), 0);
    }
    assert.doesNotMatch(prompts[index].context, /^\s|\s$/);
  }
  // Nothing of the system text is lost: the old text is the stable text with the context sentences put back.
  const old = await stableRun(t, 'off');
  const { stableSystem } = require('../dist/squad-prompts.js');
  assert.equal(work[0].system, stableSystem(work[0].profile, 'Implement', { artifacts: true }));
  assert.equal(old.work[0].system.includes(prompts[0].context), true, 'the same sentences, in the same order, as the old system text');
});

test('C1 check 3: the prompt keys follow the design, for a step with its optional fields, and the step-specific ones come last', async t => {
  const implement = await stableRun(t, 'prompt');
  assert.deepEqual(Object.keys(implement.prompts[0]), ['request', 'repository', 'other_repositories', 'context', 'allowed_commands', 'commit_convention', 'environment_variables', 'memory', 'artifacts', 'task']);
  assert.deepEqual(Object.keys(implement.prompts[1]), ['request', 'repository', 'other_repositories', 'context', 'allowed_commands', 'commit_convention', 'environment_variables', 'memory', 'artifacts', 'previous', 'task']);
  assert.deepEqual(Object.keys(implement.prompts[2]), ['request', 'repository', 'other_repositories', 'context', 'environment_variables', 'memory', 'artifacts', 'previous', 'changed_files', 'task']);
  // `previous` stays before `task`, as the design puts it (open question 3).
  assert.ok(Object.keys(implement.prompts[1]).indexOf('previous') < Object.keys(implement.prompts[1]).indexOf('task'));
  assert.equal(implement.prompts[0].task, 'Add GET /bills');
  assert.deepEqual(implement.prompts[0].memory, ['Use Fastify, not Express']);
  assert.equal(implement.prompts[0].artifacts[0].name, 'Design');
});

test('C1 check 4: Implement, Review and Tests of one repository have a system text that differs only in the role part', async t => {
  const { workerInstructions } = require('../dist/squad-prompts.js');
  const tasks = ['Implement', 'Review', 'Tests'].map(role => ({ role, brief: `${role} it`, repo: 'api' }));
  const { work } = await stableRun(t, 'prompt', { tasks });
  assert.deepEqual(work.map(request => request.role), ['Implement', 'Review', 'Tests']);
  const without = request => request.system.replace(` You are ${request.role}. ${workerInstructions[request.role]}`, '');
  assert.equal(without(work[0]), without(work[1]));
  assert.equal(without(work[0]), without(work[2]));
  assert.equal(new Set(work.map(request => request.system)).size, 3);
});

test('C1: the filtered test runner and the spec digest sentences move to the context under prompt, and stay in the system text under off', async t => {
  const { specDigestNote, testRunnerNote } = require('../dist/squad-prompts.js');
  const hostExtra = { settings: () => ({ budgetUsd: 1, allowedCommands: ['npm test'], timeoutMs: 60_000, filterOutput: true }) };
  const stable = await stableRun(t, 'prompt', { tasks: [{ role: 'Implement', brief: 'Add it', repo: 'api' }, { role: 'Implement', brief: 'Show it', repo: 'web' }], hostExtra });
  const off = await stableRun(t, 'off', { tasks: [{ role: 'Implement', brief: 'Add it', repo: 'api' }, { role: 'Implement', brief: 'Show it', repo: 'web' }], hostExtra });
  assert.ok(stable.prompts[0].test_runner, 'the table is in the prompt');
  assert.ok(Object.keys(stable.prompts[0]).indexOf('test_runner') === Object.keys(stable.prompts[0]).indexOf('allowed_commands') + 1);
  assert.equal(occurrences(stable.prompts[0].context, testRunnerNote.trim()), 1);
  assert.ok(!stable.work[0].system.includes(testRunnerNote.trim()));
  assert.equal(stable.work[0].system, stable.work[1].system);
  assert.ok(off.work[0].system.includes(testRunnerNote));
  assert.equal(occurrences(off.work[0].system, testRunnerNote), 1);
  assert.equal(occurrences(off.work[0].system, specDigestNote), 0, 'no spec is named, so no digest');
});

