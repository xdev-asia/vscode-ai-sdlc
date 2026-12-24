// Product owner mode (docs/specs/2026-12-24-product-owner-mode-design.md): the numbers are those of its acceptance checks.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { documentOf, open: openFlow, report, tools } = require('./auto-flow.cjs');
const { parseQuestions } = require('../dist/workflow.js');

const limit = { timeout: 30_000 };
const questions = `# Requirements
You see at once whether the service is up.

- REQ-1: GET /health returns 200

Out of scope: a page for people.

Q-1: Should it say the version?
Recommended: yes, the number alone.
Q-2: Who may call it?`;
const written = content => report({ ...documentOf('Requirements'), artifacts: [{ name: 'Requirements', kind: 'markdown', content }] });
/** Answers the Requirements stage with a draft that has two questions, and keeps every request as the worker gets it. */
const asking = (seen = [], draft = questions) => request => {
  seen.push({ stage: request.stage, mode: request.mode, system: request.system, prompt: request.prompt });
  return request.stage === 'Requirements' ? written(draft) : undefined;
};
const open = (options = {}) => openFlow({ settings: { autoApprove: 'afterRequirements' }, ...options });

test('2: the Requirements draft waits for the person, and the chat says so without calling it a pause', limit, async () => {
  const { chat, draft, workflow, stage, auto, texts, requests } = await open();
  await draft();
  assert.equal(stage(), 'Requirements');
  assert.match(workflow().draft, /REQ-1/);
  assert.deepEqual(requests.map(request => request.stage), ['Requirements']);
  assert.deepEqual(auto(), []);
  assert.equal(texts().filter(text => /^The requirements are ready/.test(text)).length, 1);
  assert.ok(!texts().some(text => /paused/.test(text)), texts().join('\n'));
  await assert.rejects(chat.approveStage(workflow().id, 0, workflow().draft, undefined, { auto: true }), /You approve the requirements\./);
});

test('2: a first draft from an issue waits too', limit, async () => {
  const { chat, workflow, stage, quiet } = await open({ host: { issue: async () => ({ provider: 'github', host: 'github.com', repo: 'acme/api', number: 42, url: 'https://github.com/acme/api/issues/42', title: 'Health', state: 'open', labels: [], body: '- [ ] GET /health returns 200' }) } });
  await chat.resetWorkflow(workflow().id);
  await chat.startWorkflow('', 'acme/api#42');
  await quiet();
  assert.equal(stage(), 'Requirements');
  assert.match(workflow().draft, /GET \/health/);
});

test('2: an MCP client that writes the requirements does not get them approved: the person is asked, for one stage and for a batch', limit, async () => {
  const api = await open(), { id } = api.workflow(), no = tools(api);
  await no.call('workflow_submit_draft', { workflowId: id, step: 0, draft: 'REQ-1: GET /health returns 200' });
  assert.equal(api.stage(), 'Requirements');
  assert.equal((await no.call('workflow_request_approval', { workflowId: id, step: 0 })).approved, false);
  const list = await no.call('squad_pending_approvals');
  await no.call('squad_approve_all', { snapshot: list.snapshot, refs: list.items.map(item => item.ref), count: list.count, kinds: list.kinds });
  assert.equal(no.asked.length, 2, no.asked.join(' | '));
  assert.equal(api.stage(), 'Requirements');
  const yes = tools(api, { answer: true });
  assert.equal((await yes.call('workflow_request_approval', { workflowId: id, step: 0 })).automatic, undefined);
  assert.equal(yes.asked.length, 1);
  assert.equal(api.stage(), 'Design');
  assert.equal(api.workflow().log[0].person, 'Sam Tran');
  // The stages after it are the switch's, as before.
  await yes.call('workflow_submit_draft', { workflowId: id, step: 1, draft: 'One file' });
  assert.equal(api.stage(), 'Plan');
  assert.equal(yes.asked.length, 1);
});

test('questions are read as Lead writes them: with marks, on one line, in Vietnamese; five at most', () => {
  assert.deepEqual(parseQuestions(questions), [{ id: 'Q-1', text: 'Should it say the version?', recommended: 'yes, the number alone.' }, { id: 'Q-2', text: 'Who may call it?' }]);
  assert.deepEqual(parseQuestions('## Questions\n- **Q-1:** Which *page*\n  opens first?\n  - **Recommended:** the sign-in page,\n    with a line\n\nMore text\n3. q-2: One? Recommended: this'), [
    { id: 'Q-1', text: 'Which *page* opens first?', recommended: 'the sign-in page, with a line' }, { id: 'Q-2', text: 'One?', recommended: 'this' }]);
  assert.deepEqual(parseQuestions('Q-1: Trang nào?\nĐề xuất: trang đăng nhập\nQ-1: again\nQ-2:\nQ-3: X?\nRecommended:'), [{ id: 'Q-1', text: 'Trang nào?', recommended: 'trang đăng nhập' }, { id: 'Q-3', text: 'X?' }]);
  assert.equal(parseQuestions(Array.from({ length: 9 }, (_, index) => `Q-${index + 1}: why?`).join('\n')).length, 5);
  assert.deepEqual(parseQuestions('See Q-1 for more.\nREQ-1: no question'), []);
});

test('2: in this mode Lead is told to write for the person, with the questions; the other modes keep their text', limit, async () => {
  const seen = [];
  const api = await open({ answer: asking(seen) });
  await api.draft();
  for (const part of [/no file names/, /out of scope/i, /At most five questions/, /"Recommended: /]) assert.match(seen[0].system, part);
  assert.match(api.chat.stageRequest(api.workflow().id, 0).instruction, /At most five questions/, 'a client that writes it gets the same words');
  const all = await open({ settings: { autoApprove: 'all' } });
  assert.doesNotMatch(all.chat.stageRequest(all.workflow().id, 0).instruction, /questions/);
});

test('3: Send back gives a new draft whose request held the earlier draft, the answers and the comment', limit, async () => {
  const seen = [];
  const { chat, draft, workflow, stage, quiet } = await open({ answer: asking(seen) });
  await draft();
  const { id } = workflow();
  await assert.rejects(chat.sendBack(id, 0, { answers: { 'Q-1': ' ' } }), /Answer a question or say what to change/);
  await assert.rejects(chat.sendBack(id, 0, { comment: 'x'.repeat(2_001) }), /2,000 characters/);
  assert.equal(seen.length, 1);
  const first = workflow().draft;
  await (await chat.sendBack(id, 0, { answers: { 'Q-2': 'Only our own servers' }, comment: 'Shorter, please' })).finished;
  await quiet();
  const request = JSON.parse(seen[1].prompt);
  assert.deepEqual(request.earlier, { draft: first, comment: 'Shorter, please' });
  assert.deepEqual(request.decisions, [{ question: 'Who may call it?', answer: 'Only our own servers' }]);
  assert.match(seen[1].system, /"earlier"/);
  assert.equal(stage(), 'Requirements', 'the new draft waits too');
  assert.ok(workflow().draft);
  // The answer counts for the same question in the new draft, unless the person gives another one.
  await chat.approveStage(id, 0, workflow().draft);
  assert.deepEqual(workflow().decisions, [{ question: 'Should it say the version?', answer: 'yes, the number alone.', by: 'lead' }, { question: 'Who may call it?', answer: 'Only our own servers', by: 'person' }]);
});

test('3: what the person changed in the draft is what goes back, and a new draft that fails loses nothing', limit, async () => {
  let broken = false;
  const { chat, draft, workflow, quiet, texts } = await open({ answer: request => { if (broken) throw new Error('No quota'); return asking()(request); } });
  await draft();
  broken = true;
  await (await chat.sendBack(workflow().id, 0, { draft: `${questions}\n\nMy own line`, answers: { 'Q-2': 'All' }, comment: 'Again' })).finished;
  await quiet();
  assert.ok(texts().some(text => /No quota/.test(text)), texts().join(' | '));
  assert.match(workflow().draft, /My own line$/);
  assert.deepEqual(workflow().decisions, [{ question: 'Who may call it?', answer: 'All', by: 'person' }]);
});

test('3: only the requirements that wait in this mode can be sent back', limit, async () => {
  const { chat, workflow, draft, settings } = await open({ answer: asking() });
  await assert.rejects(chat.sendBack(workflow().id, 0, { comment: 'x' }), /no draft to send back/);
  await draft();
  settings.autoApprove = 'off';
  await assert.rejects(chat.sendBack(workflow().id, 0, { comment: 'x' }), /product owner mode/);
});

test('4: a yes with no answer takes the recommended one; a question without a recommendation refuses it, wherever the yes is given', limit, async () => {
  const { chat, draft, workflow, stage } = await open({ answer: asking() });
  await draft();
  const { id, draft: text } = workflow();
  for (const options of [{}, { from: 'web', by: 'web: Linh' }, { from: 'mcp' }, { by: 'team: Linh' }, { from: 'page', answers: { 'Q-2': '  ' } }]) {
    await assert.rejects(chat.approveStage(id, 0, text, undefined, options), /Answer Q-2 first/);
  }
  await assert.rejects(chat.approveStage(id, 0, text, undefined, { answers: { 'Q-2': 'x'.repeat(1_001) } }), /1,000 characters/);
  assert.equal(stage(), 'Requirements');
  await chat.approveStage(id, 0, text, undefined, { answers: { 'Q-2': 'Our own servers' } });
  assert.deepEqual(workflow().decisions, [{ question: 'Should it say the version?', answer: 'yes, the number alone.', by: 'lead' }, { question: 'Who may call it?', answer: 'Our own servers', by: 'person' }]);
});

test('4: the other modes do not read questions: a yes is a yes', limit, async () => {
  const { chat, workflow, stage } = await open({ settings: {} });
  await chat.approveStage(workflow().id, 0, questions);
  assert.equal(stage(), 'Design');
  assert.equal(workflow().decisions, undefined);
});

test('5: the requests of Design and Plan hold the decisions, also with a long design', limit, async () => {
  const seen = [];
  const { chat, draft, workflow } = await open({ answer: asking(seen) });
  await draft({ client: true });
  await chat.approveStage(workflow().id, 0, workflow().draft, undefined, { answers: { 'Q-2': 'Our own servers' } });
  const request = chat.stageRequest(workflow().id, 1);
  assert.deepEqual(request.decisions, [{ question: 'Should it say the version?', answer: 'yes, the number alone.' }, { question: 'Who may call it?', answer: 'Our own servers' }]);
  assert.match(request.instruction, /"decisions"/);
  await chat.approveStage(workflow().id, 1, 'Design '.repeat(1_100));
  await (await chat.planStage(workflow().id, 2)).finished;
  const { prompt } = seen.find(({ mode }) => mode === 'plan');
  assert.match(prompt, /yes, the number alone\./);
  assert.match(prompt, /Our own servers/);
});
