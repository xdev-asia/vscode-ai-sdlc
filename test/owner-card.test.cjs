// The card of product owner mode at the top of the Workflow tab: what it says in each state (check 11), and what its buttons send.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { documentOf, open: openFlow, report } = require('./auto-flow.cjs');

const limit = { timeout: 30_000 };
const question = 'Q-1: Which port?\nRecommended: 8080';
const requirements = { ...documentOf('Requirements'), artifacts: [{ name: 'Requirements', kind: 'markdown', content: `- REQ-1: GET /health returns 200\n- REQ-2: It is logged\n\n${question}` }] };
const open = ({ also, ...options } = {}) => openFlow({
  settings: { autoApprove: 'afterRequirements' }, oneAccount: true, ...options,
  answer: (request, api) => also?.(request, api) ?? (request.stage === 'Requirements' ? report(requirements) : undefined)
});
const card = api => api.chat.snapshot().owner;
/** The card after the yes to the requirements. */
async function after(options) {
  const api = await open(options);
  await api.draft();
  await api.chat.approveStage(api.workflow().id, 0, api.workflow().draft);
  await api.quiet();
  return { ...api, card: card(api) };
}

test('11: the other modes have no card', limit, async () => {
  for (const autoApprove of ['off', 'all']) assert.equal(card(await open({ settings: { autoApprove } })), undefined);
});

test('11: idea, then requirements with the questions and the answer the person gave before', limit, async () => {
  const api = await open();
  await api.chat.resetWorkflow(api.workflow().id);
  assert.deepEqual(card(api), { state: 'idea' });
  await api.chat.startWorkflow('Health');
  assert.deepEqual([card(api).state, card(api).action], ['needs', { kind: 'draft', label: 'Write the requirements' }]);
  await api.draft();
  assert.deepEqual(card(api), { state: 'requirements', stage: 'Requirements', costUsd: 0.1, questions: [{ id: 'Q-1', text: 'Which port?', recommended: '8080' }] });
  await (await api.chat.sendBack(api.workflow().id, 0, { answers: { 'Q-1': '9090' } })).finished;
  await api.quiet();
  assert.equal(card(api).questions[0].answer, '9090');
  assert.equal(card(api).costUsd, 0.2, 'both drafts');
});

test('11: working, with the stage, who works and the cost so far, also between two stages and for a step', limit, async () => {
  const seen = [];
  await after({ also: (request, api) => { seen.push([request.mode, request.role, card(api)]); return undefined; } });
  const of = (mode, role) => seen.find(([its, who]) => its === mode && who === role)[2];
  const design = seen.filter(([mode]) => mode === 'ask')[1][2];
  assert.deepEqual([design.state, design.stage, design.who, design.costUsd], ['working', 'Design', 'Lead', 0.1]);
  assert.deepEqual([of('plan', 'Lead').state, of('plan', 'Lead').stage], ['working', 'Plan']);
  const step = of('work', 'Implement');
  assert.deepEqual([step.state, step.stage, step.who], ['working', 'Build', 'Implement (Lead account)']);
  assert.match(step.text, /Implement is working/);
  assert.match(of('gate', 'Lead').text, /Lead is reviewing Implement/);
  assert.ok(of('work', 'Tests').costUsd > step.costUsd);
});

test('11: the Release draft, with each requirement, the checks, the reviews and the cost', limit, async () => {
  const { card: last, chat, workflow } = await after();
  const [run] = chat.snapshot().runs;
  assert.deepEqual({ ...last, costUsd: undefined }, {
    state: 'release', stage: 'Release', costUsd: undefined, requirements: [{ id: 'REQ-1', text: 'GET /health returns 200', state: 'done' }, { id: 'REQ-2', text: 'It is logged', state: 'not covered' }],
    checks: { passed: 1, total: 1 }, reviews: { count: 2, sameAccount: 2 }, runs: [{ id: run.id, title: last.runs[0].title, changed: true }]
  });
  assert.equal(last.costUsd.toFixed(2), (run.costUsd + workflow().draftUsd).toFixed(2));
  await chat.approveStage(workflow().id, 5, workflow().draft);
  assert.deepEqual([card({ chat }).state, card({ chat }).released], ['release', true]);
});

test('11: a Release draft that Lead did not finish is not called ready: the card says what Lead asked, with what the release holds', limit, async () => {
  const doubt = { status: 'blocked', summary: 'I need to know the version', question: 'Which version number?', files_changed: [], tests: '', memory: [] };
  const { card: shown, chat, workflow } = await after({ also: request => request.stage === 'Release' ? report(doubt) : undefined });
  assert.deepEqual([shown.state, shown.stage, shown.action], ['needs', 'Release', { kind: 'approve', label: 'Approve and commit changelog' }]);
  assert.match(shown.text, /^Lead did not finish the Release draft and asks: Which version number\? Write the changelog entry/);
  assert.deepEqual([shown.checks, shown.reviews, shown.requirements.length, shown.runs.length], [{ passed: 1, total: 1 }, { count: 2, sameAccount: 2 }, 2, 1]);
  await chat.approveStage(workflow().id, 5, '## 1.2.0', undefined, { goOn: true });
  assert.equal(card({ chat }).released, true);
});

test('11: a release whose changelog was not committed says so', limit, async () => {
  const { chat, workflow } = await after({ host: { writeChangelog: async () => { throw new Error('CHANGELOG.md is read-only'); } } });
  await chat.approveStage(workflow().id, 5, workflow().draft);
  const shown = card({ chat });
  assert.deepEqual([shown.state, shown.released, shown.unfinished], ['release', true, true]);
  assert.match(shown.text, /approved, but the changelog was not committed: CHANGELOG\.md is read-only\./);
  const fine = await after();
  await fine.chat.approveStage(fine.workflow().id, 5, fine.workflow().draft);
  assert.deepEqual([card(fine).unfinished, card(fine).text], [undefined, undefined]);
});

test('11: why the work could not begin after the yes is on the card at once', limit, async () => {
  const api = await open();
  await api.draft();
  api.chat.host.profiles = async () => [];
  await api.chat.approveStage(api.workflow().id, 0, api.workflow().draft);
  await api.quiet();
  assert.deepEqual([card(api).state, card(api).stage, card(api).action.label], ['needs', 'Design', 'Go on']);
  assert.match(card(api).text, /^Assign an API profile or Claude Code account to Lead under Roles/);
});

test('11: something needs the person: one sentence and the one button that goes on', limit, async () => {
  const doubt = { status: 'blocked', summary: 'x', question: 'Which database?', files_changed: [], tests: '', memory: [] };
  const once = (match, answer) => { let left = 1; return { also: request => match(request) && left-- > 0 ? answer(request) : undefined }; };
  const fail = () => { throw new Error('No quota'); };
  const cases = {
    'a design that asks': [{ also: request => request.stage === 'Design' ? report(doubt) : undefined }, /did not finish the Design draft and asks: Which database\?/, 'approve', 'Approve and go on'],
    'a design that failed': [once(request => request.stage === 'Design', fail), /No quota/, 'draft', 'Go on'],
    'a question of Lead': [{ also: request => request.mode === 'plan' ? report({ reply: 'Which port?', tasks: [] }) : undefined }, /^Lead asks: Which port\?$/, 'answer', 'Answer and go on'],
    'a plan that cannot be used': [{ also: request => request.mode === 'plan' ? report({ reply: 'x', tasks: [{ role: 'Boss', brief: 'x' }] }) : undefined }, /plan could not be used: “Boss” is no worker role/, 'plan', 'Ask Lead again'],
    'a blocked step': [{ also: request => request.mode === 'work' ? report(doubt) : undefined }, /^Implement asks: Which database\?$/, 'run', 'Open the run'],
    'a step that failed': [{ also: request => { if (request.mode === 'work') fail(); return undefined; } }, /^Implement failed: No quota$/, 'run', 'Open the run'],
    'a review with a long reason': [{ also: request => request.mode === 'gate' ? report({ verdict: 'changes', reason: `${'It was read. '.repeat(60)}The 404 is missing.` }) : undefined }, /The 404 is missing\.$/, 'run', 'Open the run'],
    'a review that asks again': [{ also: request => request.mode === 'gate' ? report({ verdict: 'changes', reason: 'No 404' }) : undefined }, /^The review of Implement asks for changes: No 404$/, 'run', 'Open the run'],
    'a check that failed': [{ host: { check: async () => ({ code: 1, output: 'no', ms: 1 }) } }, /^1 of 1 checks failed: npm test\.$/, 'verify', 'Run the checks again'],
    'no check': [{ host: { verifyCommands: () => [] } }, /^No check command is set.*xdevAi\.sdlc\.verifyCommands/, 'verify', 'Run the checks']
  };
  for (const [name, [options, text, kind, label]] of Object.entries(cases)) {
    const { card: shown, texts } = await after(options);
    assert.equal(shown.state, 'needs', `${name}\n${texts().join('\n')}`);
    assert.match(shown.text, text, name);
    assert.deepEqual([shown.action.kind, shown.action.label], [kind, label], name);
  }
});

test('11: Stop leaves a card with the button that goes on from there, for a stage and for a step', limit, async () => {
  let left = 1;
  const { chat, card: stopped, quiet, stage, run = () => chat.snapshot().runs[0] } = await after({ also: (request, api) => {
    if (request.mode !== 'work' || request.role !== 'Tests' || left-- <= 0) return undefined;
    api.chat.cancel();
    throw new Error('stopped');
  } });
  assert.deepEqual([stopped.state, stopped.action], ['needs', { kind: 'step', label: 'Go on', run: run().id }], JSON.stringify([stopped, run().steps]));
  await (await chat.runStep(run().id)).finished;
  await quiet();
  assert.equal(stage(), 'Release');
});

test('the yes of the card to a later stage goes on; a yes from elsewhere does not', limit, async () => {
  const doubt = { status: 'blocked', summary: 'x', question: 'Which database?', files_changed: [], tests: '', memory: [] };
  const { chat, workflow, quiet, stage } = await after({ also: request => request.stage === 'Design' ? report(doubt) : undefined });
  await chat.approveStage(workflow().id, 1, 'We take SQLite.', undefined, { goOn: true });
  await quiet();
  assert.equal(stage(), 'Release');
});

test('an answer to Lead at the Plan stage is kept as a decision, and Lead plans with it', limit, async () => {
  const asked = [];
  const { chat, workflow, quiet, stage } = await after({ also: request => {
    if (request.mode !== 'plan') return undefined;
    asked.push(JSON.parse(request.prompt).request);
    return asked.length === 1 ? report({ reply: 'Which port?', tasks: [] }) : undefined;
  } });
  const { id } = workflow();
  await assert.rejects(chat.answerLead(id, 2, ' '), /an answer/);
  await (await chat.answerLead(id, 2, '9090')).finished;
  await quiet();
  assert.match(asked[1], /Which port\? → 9090/);
  assert.deepEqual(workflow().decisions.at(-1), { question: 'Which port?', answer: '9090', by: 'person' });
  assert.equal(stage(), 'Release');
  await assert.rejects(chat.answerLead(id, 5, 'x'), /asks nothing/);
});

test('a workflow that a client drives says so, and the person can take over', limit, async () => {
  const api = await open();
  await api.draft({ client: true });
  await api.chat.approveStage(api.workflow().id, 0, api.workflow().draft);
  assert.equal(card(api).state, 'needs');
  assert.match(card(api).text, /An AI client drives this workflow/);
  await (await api.chat.draftStage(api.workflow().id, 1)).finished;
  await api.quiet();
  assert.equal(api.stage(), 'Release');
});

/** What a page would show from now on: the card after each write and each change of the chat, a repeated one once. Returns the list. */
function watch(chat) {
  const shown = [], write = chat.write.bind(chat);
  const look = () => {
    const { state, stage, text } = chat.snapshot().owner, line = state === 'needs' ? `needs ${stage}: ${text}` : state;
    if (shown.at(-1) !== line) shown.push(line);
  };
  chat.changed = look;
  chat.write = async change => { const kept = await write(change); look(); return kept; };
  return shown;
}

test('the card never says that it is your turn in the moment before the team works', limit, async () => {
  const { chat, workflow, quiet } = await open();
  await chat.resetWorkflow(workflow().id);
  const shown = watch(chat);
  await (await chat.startIdea('Health')).finished;
  await quiet();
  await chat.approveStage(workflow().id, 0, workflow().draft);
  await quiet();
  assert.deepEqual(shown.filter(state => state !== 'idea'), ['working', 'requirements', 'working', 'release']);
});

test('nor after the button that goes on, whatever the work waited for', limit, async () => {
  const doubt = { status: 'blocked', summary: 'x', question: 'Which database?', files_changed: [], tests: '', memory: [] };
  const fail = () => { throw new Error('No quota'); };
  const cases = {
    draft: [request => request.stage === 'Design', fail],
    approve: [request => request.stage === 'Design', () => report(doubt)],
    answer: [request => request.mode === 'plan', () => report({ reply: 'Which port?', tasks: [] })],
    step: [request => request.mode === 'work' && request.role === 'Tests', fail]
  };
  for (const [name, [fits, stop]] of Object.entries(cases)) {
    let left = 1;
    const { chat, workflow, quiet, card: before } = await after({ also: request => fits(request) && left-- > 0 ? stop() : undefined });
    assert.equal(before.state, 'needs', name);
    const shown = watch(chat), { id, approved } = workflow(), at = approved.length;
    if (name === 'draft') await (await chat.draftStage(id, at)).finished;
    if (name === 'approve') await chat.approveStage(id, at, 'We take SQLite.', undefined, { goOn: true });
    if (name === 'answer') await (await chat.answerLead(id, at, '9090')).finished;
    if (name === 'step') await (await chat.runStep(chat.snapshot().runs[0].id)).finished;
    await quiet();
    // What the card said before the press may stay for a moment; nothing else asks for the person on the way.
    assert.deepEqual(shown.filter(state => state !== `needs ${before.stage}: ${before.text}`), ['working', 'release'], name);
  }
});
