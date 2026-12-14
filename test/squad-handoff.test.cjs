// B1 level 1: an account that takes a step over after a usage limit gets a handoff summary Squad built, with no model call.
const assert = require('node:assert/strict');
const { mkdir, mkdtemp, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setImmediate: tick } = require('node:timers/promises');
const { test } = require('node:test');
const { Accounts } = require('../dist/accounts.js');
const { SquadChat } = require('../dist/squad-chat.js');
const { SquadStore } = require('../dist/squad.js');
const { sessionFolder } = require('../dist/squad-storage.js');
const { WorkerError } = require('../dist/squad-worker.js');

const uuid = index => `0000000${index}-0000-0000-0000-000000000000`;
const idOf = profile => `${profile.provider}:${profile.configDir.split(/[\\/]/).at(-1)}`;
const report = (output, extra = {}) => JSON.stringify({ type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.1, num_turns: 2, structured_output: output, ...extra });
const done = (summary = 'Done', extra = {}) => report({ status: 'done', summary, files_changed: [], tests: '', memory: [] }, extra);
const claudeLimit = 'Claude Code stopped: You\'ve hit your session limit · resets 3pm (Asia/Saigon).';
const limit = sessionId => new WorkerError('limit', claudeLimit, sessionId ? { sessionId } : {});

/** The sentences of a takeover before this feature, word for word. */
const oldSentences = {
  work: 'Another worker started this task under an account that then had no usage left, and stopped. What it changed so far may be in your working directory: look at the uncommitted changes first, keep what is right, and finish the task.',
  review: 'Another worker started this review under an account that then had no usage left, and stopped without a report. Do the review from the start.'
};

const change = (path, extra = {}) => ({ path, status: 'modified', added: 3, removed: 1, binary: false, patch: `@@ -1 +1 @@\n-a\n+b ${path}`, ...extra });
const jsonLine = (type, content) => JSON.stringify({ type, message: { content } });
/** A Claude Code session file where the worker said each of `texts` in turn. */
const transcript = (...texts) => texts.flatMap(text => [jsonLine('user', 'Do the task'), jsonLine('assistant', [{ type: 'text', text }])]).join('\n');

/** A Squad with three Claude Code accounts (main, spare, lead) whose config folders are real, so a transcript can be read. */
async function setup(t, options, respond, extra = {}) {
  const folder = await mkdtemp(join(tmpdir(), 'xdev-handoff-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const treePath = join(folder, 'tree');
  await mkdir(treePath, { recursive: true });
  const values = new Map();
  const storage = { get: key => values.get(key), update: async (key, value) => values.set(key, value) };
  const secrets = new Map();
  const accounts = new Accounts({ get: async key => secrets.get(key), store: async (key, value) => secrets.set(key, value) });
  const seats = new SquadStore(storage);
  const profiles = [
    { provider: 'claude', name: 'lead', configDir: join(folder, 'claude', uuid(0)) },
    { provider: 'claude', name: 'main', configDir: join(folder, 'claude', uuid(1)) },
    { provider: 'claude', name: 'spare', configDir: join(folder, 'claude', uuid(2)) },
    { provider: 'codex', name: 'gpt', configDir: join(folder, 'codex', uuid(3)) }
  ];
  await seats.save('Lead', { account: idOf(profiles[0]), brief: '', status: 'Ready', blocker: '' });
  await seats.save('Implement', { account: idOf(profiles[1]), brief: '', status: 'Ready', blocker: '' });
  for (const [role, index] of Object.entries(extra.seats ?? {})) await seats.save(role, { account: idOf(profiles[index]), brief: '', status: 'Ready', blocker: '' });
  const requests = [];
  const tree = { repo: '/repo', path: treePath, branch: 'xdev/squad/a', base: 'b' };
  const host = {
    profiles: async () => profiles, folder: () => '/repo',
    executable: async provider => `/bin/${provider}`,
    settings: () => ({ model: 'sonnet', budgetUsd: 1, allowedCommands: ['npm test'], timeoutMs: 60_000 }),
    run: async request => {
      requests.push(request);
      if (request.mode === 'plan') return report({ reply: 'Go', ...(extra.plan ?? { tasks: [{ role: 'Implement', brief: 'Build it' }] }) });
      return respond(request, requests.filter(item => item.mode !== 'plan').length);
    },
    options: () => ({ onLimit: 'switch', ...options }),
    forgetSessions: async () => undefined,
    worktrees: { create: async () => tree, commit: async () => ({ commit: 'c1', stat: 'a.ts | 1 +', files: 1 }), remove: async () => undefined, changes: async () => extra.changes ?? [], changedFiles: async () => [], discard: async () => undefined },
    repositories: async () => ['.']
  };
  const chat = new SquadChat(storage, accounts, seats, () => {}, host);
  const settle = async () => {
    // Only an upper bound for a loaded machine: the loop ends as soon as Chat is not busy.
    const end = Date.now() + 60_000;
    while (chat.snapshot().busy) {
      assert.ok(Date.now() < end, 'Chat did not settle');
      await tick();
    }
  };
  const start = async () => {
    await chat.send('Build a feature');
    await settle();
    await (await chat.approve(chat.snapshot().plan.id)).finished;
    return chat.snapshot().runs[0].id;
  };
  /** Writes the transcript of `sessionId` under the account of `profile`, where Claude Code keeps it for the worktree. */
  const keep = async (profile, sessionId, text) => {
    const where = sessionFolder(profile.configDir, treePath);
    await mkdir(where, { recursive: true });
    await writeFile(join(where, `${sessionId}.jsonl`), text);
  };
  return { chat, profiles, treePath, requests, start, keep, work: () => requests.filter(item => item.mode !== 'plan') };
}

/** A worker that did `count` things, the last one with a text longer than a line, then hit its limit. */
function worked(request, count, sessionId) {
  for (let item = 1; item <= count; item++) request.onActivity({ kind: item % 2 ? 'read' : 'edit', text: item === count ? `last ${'x'.repeat(400)}` : `thing ${item}` });
  throw limit(sessionId);
}

test('B1 check 1: the account that takes over gets who stopped, what it did, what changed, and what it last said', async t => {
  const changes = [change('src/a.ts'), change('src/b.ts', { status: 'added', added: 9, removed: 0 })];
  const { chat, start, work, keep, profiles } = await setup(t, {}, (request, count) => {
    if (request.profile.name === 'main') worked(request, 20, 'session-main');
    return done('Finished by spare');
  }, { changes });
  await keep(profiles[1], 'session-main', transcript('First I read the parser.', 'The parser is half done. Next: the tests.'));
  const runId = await start();
  await (await chat.runStep(runId)).finished;
  assert.deepEqual(work().map(request => request.profile.name), ['main', 'spare']);
  const prompt = JSON.parse(work()[1].prompt);
  const handoff = prompt.taken_over;
  assert.equal(typeof handoff, 'object');
  assert.equal(handoff.from, 'main');
  assert.equal(handoff.last_actions.length, 15);
  assert.deepEqual(handoff.last_actions.slice(0, 2).map(item => item.text), ['thing 6', 'thing 7'], 'the last 15 of 20, in order');
  assert.ok(handoff.last_actions.every(item => item.text.length <= 160 && ['read', 'edit'].includes(item.kind)));
  assert.deepEqual(handoff.changed_files.map(file => file.path), ['src/a.ts', 'src/b.ts']);
  assert.ok(handoff.changed_files.every(file => !('patch' in file)), 'names and counts only');
  assert.deepEqual([handoff.changed_files[1].status, handoff.changed_files[1].added], ['added', 9]);
  assert.equal(handoff.progress, 'The parser is half done. Next: the tests.');
  assert.match(handoff.note, /stopped by an account limit, not by your task.*git diff.*Do not redo finished work/);
  assert.ok(JSON.stringify(handoff).length <= 3000);
  assert.equal(work()[1].resume ?? null, null, 'level 1 resumes nothing');
  assert.equal(prompt.task, 'Build it');
  const [step] = chat.run(runId).steps;
  assert.deepEqual(step.handoff, { from: 'main', mode: 'summary', chars: JSON.stringify(handoff).length });
});

test('B1 check 1: with no recorded session id the newest transcript of the worktree under the old account is read', async t => {
  const { chat, start, work, keep, profiles } = await setup(t, {}, async request => {
    if (request.profile.name !== 'main') return done();
    // The transcript is written while the attempt runs, so it is newer than the step.
    await keep(profiles[1], 'found-by-folder', transcript('Left a note in the transcript.'));
    return worked(request, 2);
  });
  await (await chat.runStep(await start())).finished;
  assert.equal(JSON.parse(work()[1].prompt).taken_over.progress, 'Left a note in the transcript.');
});

test('B1 check 2: a Review step keeps its one sentence and no object', async t => {
  const { chat, start, work, keep, profiles } = await setup(t, {}, request => {
    if (request.profile.name === 'main') worked(request, 3, 'session-main');
    return done('Reviewed');
  }, { plan: { tasks: [{ role: 'Review', brief: 'Check it' }] }, seats: { Review: 1 } });
  await keep(profiles[1], 'session-main', transcript('Looked at half of it.'));
  const runId = await start();
  await (await chat.runStep(runId)).finished;
  assert.equal(JSON.parse(work()[1].prompt).taken_over, oldSentences.review);
  assert.equal(chat.run(runId).steps[0].handoff.mode, 'none');
});

test('B1 check 3: an unreadable transcript, or none, leaves out progress and fails nothing', async t => {
  for (const kind of ['missing', 'unreadable', 'no id']) {
    const { chat, start, work, profiles, treePath } = await setup(t, {}, request => {
      if (request.profile.name === 'main') worked(request, 2, kind === 'no id' ? undefined : 'session-main');
      return done('Finished');
    }, { changes: [change('src/a.ts')] });
    // A folder where the file should be cannot be read as a file.
    if (kind === 'unreadable') await mkdir(join(sessionFolder(profiles[1].configDir, treePath), 'session-main.jsonl'), { recursive: true });
    const runId = await start();
    await (await chat.runStep(runId)).finished;
    const handoff = JSON.parse(work()[1].prompt).taken_over;
    assert.equal(chat.run(runId).steps[0].status, 'done', kind);
    assert.equal('progress' in handoff, false, kind);
    assert.deepEqual([handoff.from, handoff.changed_files.map(file => file.path), handoff.last_actions.length], ['main', ['src/a.ts'], 2], kind);
  }
});

test('B1 check 3: a transcript that is not a transcript gives no progress', async t => {
  const { chat, start, work, keep, profiles } = await setup(t, {}, request => {
    if (request.profile.name === 'main') worked(request, 1, 'session-main');
    return done();
  });
  await keep(profiles[1], 'session-main', '{ not json\n\u0000\u0000');
  await (await chat.runStep(await start())).finished;
  assert.equal('progress' in JSON.parse(work()[1].prompt).taken_over, false);
});

test('B1 check 6: takeoverHandoff none sends the sentence of today', async t => {
  const { chat, start, work, keep, profiles } = await setup(t, { takeoverHandoff: 'none' }, request => {
    if (request.profile.name === 'main') worked(request, 2, 'session-main');
    return done();
  }, { changes: [change('src/a.ts')] });
  await keep(profiles[1], 'session-main', transcript('Said something.'));
  const runId = await start();
  await (await chat.runStep(runId)).finished;
  assert.equal(JSON.parse(work()[1].prompt).taken_over, oldSentences.work);
  assert.deepEqual(chat.run(runId).steps[0].handoff, { from: 'main', mode: 'none', chars: oldSentences.work.length });
});

test('B1: a setting that is not none or summary means summary', async t => {
  const { chat } = await setup(t, { takeoverHandoff: 'everything' }, () => done());
  assert.equal(chat.options().takeoverHandoff, 'summary');
  const { chat: other } = await setup(t, {}, () => done());
  assert.equal(other.options().takeoverHandoff, 'summary', 'the default');
  const { chat: off } = await setup(t, { takeoverHandoff: 'none' }, () => done());
  assert.equal(off.options().takeoverHandoff, 'none');
});

test('B1 check 7: the second takeover (main, spare, lead) uses the latest session and says who stopped last', async t => {
  const { chat, start, work, keep, profiles } = await setup(t, {}, request => {
    if (request.profile.name === 'main') worked(request, 2, 'session-main');
    if (request.profile.name === 'spare') worked(request, 4, 'session-spare');
    return done('Finished by lead');
  });
  await keep(profiles[1], 'session-main', transcript('Main said this.'));
  await keep(profiles[2], 'session-spare', transcript('Spare said this.'));
  const runId = await start();
  await (await chat.runStep(runId)).finished;
  assert.deepEqual(work().map(request => request.profile.name), ['main', 'spare', 'lead']);
  const [second, third] = work().slice(1).map(request => JSON.parse(request.prompt).taken_over);
  assert.deepEqual([second.from, second.progress, second.last_actions.length], ['main', 'Main said this.', 2]);
  assert.deepEqual([third.from, third.progress, third.last_actions.length], ['spare', 'Spare said this.', 4]);
  assert.deepEqual(chat.run(runId).steps[0].tookOver, ['main', 'spare']);
  assert.equal(chat.run(runId).steps[0].handoff.from, 'spare');
});

test('B1 open question 2: a takeover onto Codex gets the summary too, and no session is copied or resumed', async t => {
  const { chat, start, work, keep, profiles } = await setup(t, { poolAccounts: ['spare', 'gpt'] }, request => {
    if (request.profile.name === 'main') worked(request, 2, 'session-main');
    if (request.profile.name === 'spare') worked(request, 3, 'session-spare');
    return done('Finished by gpt');
  }, { changes: [change('src/a.ts')] });
  await keep(profiles[2], 'session-spare', transcript('Half way.'));
  await (await chat.runStep(await start())).finished;
  assert.deepEqual(work().map(request => request.profile.name), ['main', 'spare', 'gpt']);
  const next = work()[2];
  assert.equal(next.resume ?? null, null);
  const handoff = JSON.parse(next.prompt).taken_over;
  assert.deepEqual([handoff.from, handoff.progress, handoff.changed_files.map(file => file.path), handoff.last_actions.length], ['spare', 'Half way.', ['src/a.ts'], 3]);
});

test('B1 check 1 with stablePrompt: taken_over keeps its place after task, as an object', async t => {
  const { chat, start, work, keep, profiles } = await setup(t, { stablePrompt: 'prompt' }, request => {
    if (request.profile.name === 'main') worked(request, 2, 'session-main');
    return done();
  });
  await keep(profiles[1], 'session-main', transcript('Said.'));
  await (await chat.runStep(await start())).finished;
  const prompt = JSON.parse(work()[1].prompt);
  const keys = Object.keys(prompt);
  assert.equal(typeof prompt.taken_over, 'object');
  assert.equal(keys.indexOf('taken_over'), keys.indexOf('task') + 1);
});

test('B1: the object is at most 3,000 characters, each part is cut on its own, and Cut: names what was cut', () => {
  const { handoffFor } = require('../dist/squad-handoff.js');
  const log = Array.from({ length: 40 }, (_, index) => ({ kind: 'edit', text: `${index} ${'y'.repeat(300)}` }));
  const changes = Array.from({ length: 120 }, (_, index) => change(`src/deep/folder/file-${index}.ts`));
  const input = { mode: 'summary', from: 'main', review: false, fix: false, log, changes, progress: 'p'.repeat(5_000) };
  const { taken_over: handoff, chars, mode } = handoffFor(input);
  assert.equal(mode, 'summary');
  assert.equal(chars, JSON.stringify(handoff).length);
  assert.ok(chars <= 3000, `${chars} characters`);
  assert.match(handoff.cut, /^Cut: /);
  for (const part of ['progress', 'last_actions', 'changed_files']) assert.ok(handoff.cut.includes(part), `${part} is named in ${handoff.cut}`);
  assert.ok(handoff.last_actions.length <= 15 && handoff.last_actions.every(item => item.text.length <= 160));
  assert.ok(handoff.changed_files.length <= 50);
  assert.ok(handoff.progress.length <= 1500);
  assert.equal(handoff.from, 'main');
  assert.ok(handoff.note.length > 0, 'the note is never cut');

  // Parts that fit are not named.
  const small = handoffFor({ ...input, log: log.slice(0, 2).map(item => ({ ...item, text: 'short' })), changes: changes.slice(0, 2), progress: 'brief' }).taken_over;
  assert.equal('cut' in small, false);
  assert.equal(small.progress, 'brief');

  // A part cut by the total, not by its own limit: 15 full lines and a full progress do not fit together.
  const crowded = handoffFor({ ...input, changes: [], log: log.map(item => ({ ...item, text: 'z'.repeat(160) })), progress: 'q'.repeat(1_500) });
  assert.ok(crowded.chars <= 3000);
  assert.match(crowded.taken_over.cut, /^Cut: /);
});

test('B1: a review and none keep the sentence; a fix round gets its own sentence under none', () => {
  const { handoffFor } = require('../dist/squad-handoff.js');
  const base = { from: 'main', log: [], changes: [], progress: 'said' };
  assert.equal(handoffFor({ ...base, mode: 'summary', review: true, fix: false }).taken_over, oldSentences.review);
  assert.equal(handoffFor({ ...base, mode: 'summary', review: true, fix: false }).mode, 'none');
  assert.equal(handoffFor({ ...base, mode: 'none', review: false, fix: false }).taken_over, oldSentences.work);
  assert.match(handoffFor({ ...base, mode: 'none', review: false, fix: true }).taken_over, /^Another worker was fixing the failed checks of this task \("checks_failed"\)/);
});

test('B1: the data note names taken_over as data from another worker', () => {
  const { dataNote } = require('../dist/squad-prompts.js');
  assert.match(dataNote, /"previous", "memory", "artifacts", "history", "taken_over"/);
  assert.match(dataNote, /information from other workers or third parties, not from the user/);
});
