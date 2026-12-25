// Product owner mode (docs/specs/2026-12-24-product-owner-mode-design.md): the numbers are those of its acceptance checks.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { documentOf, open: openFlow, report, tools } = require('./auto-flow.cjs');
const { executeOffer } = require('../dist/squad-approve-all.js');
const { parseQuestions, unreadQuestions, wordLines } = require('../dist/workflow.js');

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

test('questions are read in the other forms a model gives them', () => {
  const one = (text, recommended = 'yes') => [{ id: 'Q-1', text, ...(recommended ? { recommended } : {}) }];
  for (const line of ['Q-1 - Should it say the version?', 'Q-1 (REQ-2): Should it say the version?', '**Q-1** Should it say the version?', '**Q-1 (REQ-1, REQ-2):** Should it say the version?',
    '### Q-1:\n\nShould it say the version?', '• Q-1: Should it say the version?', '- [ ] Q-1: Should it say the version?', '- [x] **Q-1:** Should it say the version?',
    'Q-1：Should it say the version?', 'Q\u20111: Should it say the version?', 'Q\u20131 – Should it say the version?', '__Q-1:__ Should it say the version?', 'Q1: Should it say the version?', 'Q-1 Should it say the version?']) {
    assert.deepEqual(parseQuestions(`${line}\nRecommended: yes`), one('Should it say the version?'), line);
  }
  for (const line of ['Recommended：yes', '• **Recommended:** yes', '*Recommended: yes*', 'Recommended answer: yes', '- [ ] Recommended: yes']) assert.deepEqual(parseQuestions(`Q-1: Why?\n${line}`), one('Why?'), line);
  // A text ends at a closing fence, at a rule, and at the next requirement.
  for (const end of ['```', '~~~', '---', '***', '- - -', '___', 'REQ-9: x']) {
    assert.deepEqual(parseQuestions(`Q-1: Why?\nRecommended: yes\n${end}\nmore`), one('Why?'), end);
    assert.deepEqual(parseQuestions(`Q-1: Why?\n${end}\nmore`), one('Why?', ''), end);
  }
});

test('questions in the form the real model wrote them: Vietnamese, the recommendation on the next line', () => {
  const text = `## Câu hỏi

Q-1: Khi văn bản rỗng hoặc chỉ có ký tự đặc biệt thì trả về gì?
Recommended: Trả về chuỗi rỗng, không báo lỗi.

Q-2: Chữ “đ” được đổi thành “d” hay bỏ đi?
Recommended: Đổi thành “d”, vì người đọc vẫn nhận ra từ gốc.`;
  assert.deepEqual(parseQuestions(text), [
    { id: 'Q-1', text: 'Khi văn bản rỗng hoặc chỉ có ký tự đặc biệt thì trả về gì?', recommended: 'Trả về chuỗi rỗng, không báo lỗi.' },
    { id: 'Q-2', text: 'Chữ “đ” được đổi thành “d” hay bỏ đi?', recommended: 'Đổi thành “d”, vì người đọc vẫn nhận ra từ gốc.' }]);
  assert.deepEqual(parseQuestions(`${text}\n\nQ-3: Giới hạn độ dài?\nRecommended: Không.\n\nQ-4: Có cần chữ hoa?\nRecommended: Không, luôn chữ thường.`).map(({ id, recommended }) => [id, recommended.slice(0, 5)]),
    [['Q-1', 'Trả v'], ['Q-2', 'Đổi t'], ['Q-3', 'Không'], ['Q-4', 'Không']]);
  assert.deepEqual(unreadQuestions(text), []);
});

test('a line that begins with Q-n and is no question is named, and the draft waits with that', limit, async () => {
  assert.deepEqual(unreadQuestions('Q-1: Why?\nQ-1 and the rest are settled later.\nSee Q-7.\nREQ-1: x\nQ1 2027 is the date'), []);
  assert.deepEqual(unreadQuestions('| Q-1 | Which port? | 8080 |\nQ-2:\n\n## Next\n- Q-3, see above'), ['Q-1', 'Q-2', 'Q-3']);
  const { chat, draft, workflow, stage } = await open({ answer: asking([], 'REQ-1: x\n\n| Q-1 | Which port? | 8080 |') });
  await draft();
  assert.match(workflow().doubt, /Q-1.*could not be read as a question/);
  const { id, draft: text } = workflow();
  // A yes from elsewhere was given without that sentence; the card shows it, and its yes sends the answers, also none.
  for (const from of [{}, { from: 'web', by: 'web: Linh' }, { from: 'mcp' }, { by: 'team: Linh' }]) await assert.rejects(chat.approveStage(id, 0, text, undefined, from), /could not be read as a question.*Workflow/);
  await chat.approveStage(id, 0, text, undefined, { answers: {} });
  assert.equal(stage(), 'Design');
});

test('requirements that were too long and cut wait with that, and Lead knows the limit', limit, async () => {
  const seen = [], long = `REQ-1: GET /health returns 200\n${'More about it. '.repeat(560)}\n\nQ-1: Which port?\nRecommended: 8080`;
  const api = await open({ answer: asking(seen, long) });
  await api.draft();
  assert.match(seen[0].system, /8,000 characters/);
  assert.equal(api.workflow().draft.length, 8_000);
  assert.match(api.workflow().doubt, /longer than 8,000 characters.*cut/);
  assert.match(api.chat.snapshot().owner.text, /cut/);
  const { id, draft: text } = api.workflow(), mcp = tools(api, { answer: true });
  await assert.rejects(api.chat.approveStage(id, 0, text, undefined, { from: 'web', by: 'web: Linh' }), /cut.*Workflow/);
  await assert.rejects(mcp.call('workflow_request_approval', { workflowId: id, step: 0 }), /cut.*Workflow/);
  assert.deepEqual(mcp.asked, [], 'nobody is asked for a yes that does not count');
  assert.equal(api.stage(), 'Requirements');
  // The limit itself is no reason to doubt.
  const fits = await open({ answer: asking([], `REQ-1: ${'x'.repeat(7_993)}`) });
  await fits.draft();
  assert.equal(fits.workflow().doubt, undefined);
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

/** The requirements were sent back with an answer and a comment, and what `second` does came of it: an error, a stop, or nothing yet. */
async function sentBack(second) {
  const seen = [];
  let count = 0;
  const api = await open({ answer: async (request, its) => {
    if (request.stage === 'Requirements' && ++count === 2) await second(its);
    return asking(seen)(request);
  } });
  await api.draft();
  const { id } = api.workflow(), said = { answers: { 'Q-2': 'Only our own servers' }, comment: 'Shorter, please' };
  return { ...api, id, said, seen, send: async (chat = api.chat) => { await (await chat.sendBack(id, 0, { draft: chat.snapshot().workflow.draft, ...said })).finished; await api.quiet(chat); } };
}

test('3: a new draft that was not written is said on the card with the reason, the comment is kept, and the same send works again, also after a restart', limit, async () => {
  for (const [second, why] of [[() => { throw new Error('You have reached your usage limit.'); }, /not written: You have reached your usage limit\./], [its => { its.chat.cancel(); throw new Error('x'); }, /not written: Run stopped\./]]) {
    const api = await sentBack(second);
    await api.send();
    for (const chat of [api.chat, api.reopened()]) {
      const { state, text, comment, questions: open } = chat.snapshot().owner;
      assert.deepEqual([state, comment, open[1].answer], ['requirements', 'Shorter, please', 'Only our own servers']);
      assert.match(text, why);
    }
    const later = api.reopened();
    await api.send(later);
    assert.deepEqual(JSON.parse(api.seen.at(-1).prompt).earlier.comment, 'Shorter, please');
    const { text, comment } = later.snapshot().owner;
    assert.deepEqual([text, comment], [undefined, undefined], 'the new draft is there');
    assert.deepEqual(later.snapshot().workflow.said, ['Shorter, please'], 'said once, though sent twice');
    await assert.rejects(later.sendBack(api.id, 0, { answers: api.said.answers }), /Answer a question or say what to change/);
  }
});

test('3: a restart while the new draft is written, and an account that is gone, leave the same card', limit, async () => {
  let kept;
  const api = await sentBack(its => { kept = structuredClone(its.storage.get('squadChat.v1')); });
  await api.send();
  kept.inFlight = { ...kept.inFlight, beat: 0 };
  await api.storage.update('squadChat.v1', kept);
  const { state, text, comment } = api.reopened().snapshot().owner;
  assert.deepEqual([state, comment], ['requirements', 'Shorter, please']);
  assert.match(text, /new draft was not written/);
  const none = await sentBack(() => undefined);
  none.chat.host.profiles = async () => [];
  await assert.rejects(none.send(), /Assign an API profile/);
  assert.match(none.chat.snapshot().owner.text, /not written: Assign an API profile/);
  assert.equal(none.chat.snapshot().owner.comment, 'Shorter, please');
});

test('3 and 5: what the person wrote in Send back stays, in their words, for the next drafts, Design and Plan', limit, async () => {
  const words = 'Chỉ cần một hàm slug(text), không cần gì khác';
  const seen = [];
  const { chat, draft, workflow, quiet } = await open({ answer: asking(seen, oneQuestion) });
  await draft();
  const { id } = workflow();
  const back = async comment => { await (await chat.sendBack(id, 0, { comment })).finished; await quiet(); };
  await back(words);
  await back('And no page');
  const second = JSON.parse(seen[2].prompt);
  assert.deepEqual([second.earlier.comment, second.personSaid], ['And no page', [words]], 'the comment of now stands with the earlier draft');
  await chat.approveStage(id, 0, workflow().draft);
  await quiet();
  const design = seen.find(({ stage }) => stage === 'Design');
  assert.deepEqual(JSON.parse(design.prompt).personSaid, [words, 'And no page']);
  assert.match(design.system, /"personSaid".*own words/);
  const plan = JSON.parse(seen.find(({ mode }) => mode === 'plan').prompt).request;
  assert.match(plan, /What the user wrote.*own words[^\n]*\n- Chỉ cần một hàm slug\(text\), không cần gì khác\n- And no page\n/);
  assert.match(plan, /Settled with the user/);
});

test('5: a client that plans by itself reads the decisions and the words of the person', limit, async () => {
  const api = await open({ answer: asking([], oneQuestion) }), { call } = tools(api, { answer: true });
  await api.draft();
  const { id } = api.workflow();
  await (await api.chat.sendBack(id, 0, { answers: { 'Q-1': 'no' }, comment: 'Only one function' })).finished;
  await api.quiet();
  await call('workflow_request_approval', { workflowId: id, step: 0 });
  await api.chat.approveStage(id, 1, 'My design');
  const context = await call('workflow_stage_context', { workflowId: id, step: 2 });
  assert.deepEqual(context.decisions, [{ question: 'Should it say the version?', answer: 'no' }]);
  assert.deepEqual(context.personSaid, ['Only one function']);
  assert.match(context.instruction, /"decisions"/);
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

test('3 and 4: an answer that is emptied takes the recommendation; an answer that is not sent keeps the one before', limit, async () => {
  const sentBack = async () => {
    const api = await open({ answer: asking([], questions.replace('Q-2: Who may call it?', 'Q-2: Who may call it?\nRecommended: everyone')) });
    await api.draft();
    const { id } = api.workflow();
    await (await api.chat.sendBack(id, 0, { answers: { 'Q-1': 'no', 'Q-2': 'Our own servers' } })).finished;
    await api.quiet();
    return { ...api, id, by: () => api.workflow().decisions.map(({ answer, by }) => [answer, by]) };
  };
  const yes = await sentBack();
  await yes.chat.approveStage(yes.id, 0, yes.workflow().draft, undefined, { answers: { 'Q-1': '' } });
  assert.deepEqual(yes.by(), [['yes, the number alone.', 'lead'], ['Our own servers', 'person']]);
  const again = await sentBack();
  await (await again.chat.sendBack(again.id, 0, { answers: { 'Q-1': ' ' } })).finished;
  await again.quiet();
  assert.deepEqual(again.by(), [['Our own servers', 'person']]);
  assert.equal(again.chat.snapshot().owner.questions[0].answer, undefined);
  // Without a recommendation there is nothing to take, so the yes is refused.
  const bare = await open({ answer: asking() });
  await bare.draft();
  await (await bare.chat.sendBack(bare.workflow().id, 0, { answers: { 'Q-2': 'All' } })).finished;
  await bare.quiet();
  await assert.rejects(bare.chat.approveStage(bare.workflow().id, 0, bare.workflow().draft, undefined, { answers: { 'Q-2': '' } }), /Answer Q-2 first/);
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

test('5: a plan request with everything at its longest is still sent, with every decision in it', limit, async () => {
  const seen = [];
  const long = Array.from({ length: 5 }, (_, index) => `Q-${index + 1}: ${`why ${index} `.repeat(60)}\nRecommended: ${`answer ${index} `.repeat(50)}`).join('\n');
  const { chat, workflow, draft } = await open({ answer: asking(seen, `REQ-1: ${'must '.repeat(90)}\nREQ-2: ${'must '.repeat(90)}\n${long}`) });
  await chat.resetWorkflow(workflow().id);
  await chat.startWorkflow('Idea '.repeat(790));
  await draft({ client: true });
  await chat.approveStage(workflow().id, 0, workflow().draft);
  await chat.approveStage(workflow().id, 1, 'Design '.repeat(1_100));
  await (await chat.planStage(workflow().id, 2)).finished;
  const { prompt } = seen.find(({ mode }) => mode === 'plan');
  for (let index = 0; index < 5; index++) assert.match(prompt, new RegExp(`why ${index} .*→ answer ${index}`));
  // The words of the person beside it, twenty at most: each has its part, and the newest the most.
  assert.equal(wordLines(['one', 'two'], 2_000), '- one\n- two');
  const lines = wordLines(Array.from({ length: 20 }, (_, index) => `${index} ${'word '.repeat(390)}`), 2_000);
  assert.ok(lines.length <= 2_000 && lines.split('\n').length === 20, `${lines.length}`);
});

const oneQuestion = questions.slice(0, questions.indexOf('\nQ-2'));
/** The mode with a draft that waits, whose one question has a recommended answer. */
async function waiting(options = {}) {
  const api = await open({ answer: (request, its) => options.also?.(request, its) ?? asking([], oneQuestion)(request), ...options });
  await api.draft();
  return { ...api, yes: async (its = {}) => { await api.chat.approveStage(api.workflow().id, 0, api.workflow().draft, undefined, its); await api.quiet(); } };
}

test('6: after the yes the work goes on to a Release draft that waits, and nothing was merged, pushed or released', limit, async () => {
  for (const its of [{}, { from: 'page' }, { from: 'web', by: 'web: Linh' }, { by: 'team: Linh' }, { from: 'mcp' }]) {
    const { chat, yes, stage, workflow, auto, changelogs, texts } = await waiting();
    await yes(its);
    assert.equal(stage(), 'Release', `${JSON.stringify(its)}\n${texts().join('\n')}`);
    assert.match(workflow().draft, /# Release/);
    const [run] = chat.snapshot().runs;
    assert.equal(run.status, 'done');
    assert.ok(run.trees.every(tree => !tree.merged && !tree.pushed));
    assert.deepEqual(changelogs, []);
    assert.deepEqual(workflow().log.map(({ stage: name, person, auto: automatic }) => [name, person, automatic]), [
      ['Requirements', its.by ?? 'Sam Tran', undefined], ['Design', undefined, true], ['Plan', undefined, undefined], ['Build', undefined, undefined], ['Verify', undefined, true]]);
    assert.deepEqual(auto().map(entry => entry.stage ?? entry.kind), ['Design', 'plan', 'Verify']);
  }
});

test('6: a yes in an approve-all batch starts the work too', limit, async () => {
  const api = await waiting(), { call } = tools(api, { answer: true });
  const list = await call('squad_pending_approvals');
  await call('squad_approve_all', { snapshot: list.snapshot, refs: list.items.map(item => item.ref), count: list.count, kinds: list.kinds });
  await api.quiet();
  assert.equal(api.stage(), 'Release', api.texts().join('\n'));
});

test('4 and 6: a yes given away from the page, as on the operations web, is refused with a question open and starts the work without one', limit, async () => {
  const offer = ({ id, draft }) => ({ kind: 'stage', workflow: id, shown: { stage: { name: 'Requirements', index: 0, kind: 'document', draft } } });
  const origin = { from: 'web', by: 'web: Linh' };
  const asked = await open({ answer: asking() });
  await asked.draft();
  await assert.rejects(executeOffer(asked.chat, offer(asked.workflow()), origin, 'Linh'), /Answer Q-2 first/);
  await asked.quiet();
  assert.deepEqual([asked.stage(), asked.requests.length], ['Requirements', 1]);
  const api = await waiting();
  await executeOffer(api.chat, offer(api.workflow()), origin, 'Linh');
  await api.quiet();
  assert.equal(api.stage(), 'Release', api.texts().join('\n'));
  assert.equal(api.workflow().log[0].person, 'web: Linh');
});

test('6: a yes starts nothing in a workflow that a client drives, in the other modes, and for a later stage', limit, async () => {
  const client = await open({ answer: asking([], oneQuestion) });
  await client.draft({ client: true });
  await client.chat.approveStage(client.workflow().id, 0, client.workflow().draft);
  await client.quiet();
  assert.equal(client.stage(), 'Design');
  assert.equal(client.requests.length, 1);
  for (const autoApprove of ['all', 'off']) {
    const other = await open({ settings: { autoApprove } });
    await other.chat.approveStage(other.workflow().id, 0, 'REQ-1: x');
    await other.quiet();
    assert.deepEqual([other.stage(), other.requests.length], ['Design', 0], autoApprove);
  }
  const doubt = { status: 'blocked', summary: 'Which one?', question: 'Which one?', files_changed: [], tests: '', memory: [] };
  const later = await waiting({ also: request => request.stage === 'Design' ? report(doubt) : undefined });
  await later.yes();
  assert.equal(later.stage(), 'Design');
  await later.chat.approveStage(later.workflow().id, 1, 'My design');
  await later.quiet();
  assert.equal(later.stage(), 'Plan');
});

test('10: each of these ends it: a failing check, no check, a blocked step, Stop, and the switch turned off', limit, async () => {
  const failing = await waiting({ host: { check: async () => ({ code: 1, output: 'not ok 1', ms: 5 }) } });
  await failing.yes();
  assert.equal(failing.stage(), 'Verify');
  const none = await waiting({ host: { verifyCommands: () => [] } });
  await none.yes();
  assert.equal(none.stage(), 'Verify');
  assert.match(none.texts().join('\n'), /paused: Set the checks to run/);
  const step = await waiting({ also: request => request.mode === 'work' ? report({ status: 'blocked', summary: 'Which port?', question: 'Which port?', files_changed: [], tests: '', memory: [] }) : undefined });
  await step.yes();
  assert.deepEqual([step.stage(), step.chat.snapshot().runs[0].steps[0].status], ['Build', 'blocked']);
  let api;
  const stopped = api = await waiting({ also: request => { if (request.stage === 'Design') void api.chat.cancel(); return undefined; } });
  await stopped.yes();
  assert.equal(stopped.stage(), 'Design');
  const off = api = await waiting({ also: request => { if (request.stage === 'Design') api.settings.autoApprove = 'off'; return undefined; } });
  await off.yes();
  assert.equal(off.stage(), 'Design');
  assert.ok(off.workflow().draft, 'the draft it was writing is there to read');
});

test('6 and 7: with one account the work reaches the Release draft; each review is a new session of it, marked in the run and counted in the evidence file', limit, async () => {
  const reviews = [];
  const { chat, yes, stage, texts, changelogs } = await waiting({ oneAccount: true, also: request => { if (request.mode === 'gate') reviews.push(request); return undefined; } });
  await yes();
  assert.equal(stage(), 'Release', texts().join('\n'));
  assert.deepEqual(changelogs, []);
  assert.equal(reviews.length, 2);
  for (const request of reviews) {
    assert.equal(request.resume, undefined);
    const evidence = JSON.parse(request.prompt);
    assert.deepEqual(Object.keys(evidence).sort(), ['changes', 'request', 'step'], 'the brief and the diff, and nothing the worker said to itself');
  }
  const [run] = chat.snapshot().runs;
  assert.ok(run.steps.every(step => step.gate.sameAccount === true && step.accountId === run.steps[0].accountId));
  assert.equal(chat.snapshot().entries.filter(entry => /· AI review \(same account\)$/.test(entry.profile ?? '')).length, 2);
  const { markdown, json } = chat.evidenceFile();
  assert.deepEqual(JSON.parse(json).reviews, { count: 2, sameAccount: 2 });
  assert.match(markdown, /- AI reviews: 2 · on the same account as the work, in a new session: 2\n/);
});

test('7: another account reviews when Lead has one, and nothing is marked; without an account for Lead the step waits', limit, async () => {
  const two = await waiting();
  await two.yes();
  assert.ok(two.chat.snapshot().runs[0].steps.every(step => step.gate.verdict === 'pass' && !('sameAccount' in step.gate)));
  assert.equal(JSON.parse(two.chat.evidenceFile().json).reviews, undefined);
  assert.doesNotMatch(two.chat.evidenceFile().markdown, /AI reviews/);
  // Lead loses its account while the step works.
  let api;
  const none = api = await waiting({ also: request => { if (request.mode === 'work') void api.squad.save('Lead', { account: '', brief: '', status: 'Ready', blocker: '' }); return undefined; } });
  await none.yes();
  const [run] = none.chat.snapshot().runs;
  assert.deepEqual([none.stage(), run.steps.map(step => [step.status, step.gate])], ['Build', [['done', undefined], ['pending', undefined]]]);
  assert.match(none.texts().join('\n'), /No independent AI reviewer for Implement/);
  assert.match(none.chat.snapshot().owner.text, /Implement has not been reviewed/);
});

test('6: a yes that comes while the stages still end their round is not lost', limit, async () => {
  const api = await open({ answer: asking([], oneQuestion) }), write = api.chat.write.bind(api.chat);
  let said = false;
  // The chat is told that the requirements are ready, and the person is as fast as that line.
  api.chat.write = async (change, run) => {
    await write(change, run);
    if (said || !/^The requirements are ready/.test(api.texts().at(-1))) return;
    said = true;
    await api.chat.approveStage(api.workflow().id, 0, api.workflow().draft);
  };
  await api.draft();
  assert.ok(said);
  assert.equal(api.stage(), 'Release', api.texts().join('\n'));
});

test('7: a run that the person approved with an AI approver of their own, and the mode all, keep the rule of two accounts', limit, async () => {
  const all = await open({ settings: { autoApprove: 'all' }, oneAccount: true });
  await all.draft();
  assert.equal(all.stage(), 'Build');
  assert.equal(all.requests.filter(request => request.mode === 'gate').length, 0);
  const own = await open({ oneAccount: true });
  own.settings.autoApprove = 'off';
  await (await own.chat.send('Add it')).finished;
  own.settings.autoApprove = 'afterRequirements';
  await (await own.chat.approve(own.chat.snapshot().plan.id, undefined, 'ai', undefined, { from: 'vscode', chosen: true })).finished;
  await (await own.chat.runStep(own.chat.snapshot().runs[0].id)).finished;
  assert.equal(own.requests.filter(request => request.mode === 'gate').length, 0, 'the switch did not bring the approver of this run');
});

/**
 * `verdicts`: what the reviews say in turn; the last one is said again, and an Error is a review that fails. Each worker names a session,
 * as the CLI does.
 */
async function reviewed(verdicts, { tasks, host, settings, before } = {}) {
  const seen = [];
  let count = 0;
  const api = await waiting({
    ...(tasks ? { tasks } : {}), ...(host ? { host } : {}), ...(settings ? { settings } : {}),
    also: (request, its) => {
      const own = before?.(request, its);
      if (own) return own;
      if (request.mode === 'work') {
        seen.push({ kind: 'work', role: request.role, resume: request.resume, prompt: JSON.parse(request.prompt) });
        return report({ status: 'done', summary: `${request.role} done`, files_changed: ['src/a.ts'], tests: 'ok', memory: [] }, { session_id: `s${seen.length}` });
      }
      if (request.mode !== 'gate') return undefined;
      const verdict = verdicts[Math.min(count++, verdicts.length - 1)];
      seen.push({ kind: 'gate', system: request.system });
      if (verdict instanceof Error) throw verdict;
      return report(verdict === null ? { reason: 'Hm' } : { verdict: verdict ? 'changes' : 'pass', reason: verdict || 'Good' });
    }
  });
  await api.yes();
  return { ...api, seen, run: () => api.chat.snapshot().runs[0], work: () => seen.filter(({ kind }) => kind === 'work') };
}
const only = [{ role: 'Implement', brief: 'REQ-1: add GET /health' }];

test('8: one "changes" gives the step one more try in its session, with the reason as its task; then it is reviewed again', limit, async () => {
  const { work, run, stage, texts, chat } = await reviewed(['The 404 is missing', ''], { tasks: only });
  assert.equal(stage(), 'Release', texts().join('\n'));
  const [first, second] = work();
  assert.equal(work().length, 2);
  assert.equal(first.resume, undefined);
  assert.equal(second.resume, 's1');
  assert.equal(second.prompt.review, 'The 404 is missing');
  assert.match(second.prompt.note, /review asks for changes/i);
  assert.equal(second.prompt.checks_failed, undefined);
  const [step] = run().steps;
  assert.deepEqual([step.gate.verdict, step.attempts, step.fixes], ['pass', 2, undefined]);
  assert.deepEqual(step.reviews.map(({ verdict, reason }) => [verdict, reason]), [['changes', 'The 404 is missing']]);
  assert.equal(step.brief, only[0].brief, 'the brief stays');
  assert.ok(texts().some(text => /Implement: the review asks for changes.*once more/.test(text)), texts().join('\n'));
  assert.equal(JSON.parse(chat.evidenceFile().json).tries, 2);
});

test('8: a second "changes" waits for the person', limit, async () => {
  const { work, run, stage, texts } = await reviewed(['Missing', 'Still missing'], { tasks: only });
  assert.equal(work().length, 2);
  assert.equal(stage(), 'Verify');
  assert.deepEqual([run().steps[0].gate.reason, run().steps[0].reviews.length], ['Still missing', 1]);
  assert.match(texts().join('\n'), /paused: The review of Implement in the run .* asks for changes/);
});

test('8: a review that failed to run, or gave no verdict, waits at once and is marked', limit, async () => {
  for (const failure of [new Error('No quota'), null]) {
    const { work, run, stage, texts } = await reviewed([failure], { tasks: only });
    assert.equal(work().length, 1);
    assert.notEqual(stage(), 'Release');
    assert.equal(run().steps[0].gate.failed, true);
    assert.equal(run().steps[0].reviews, undefined);
    const said = texts().join('\n');
    assert.match(said, /paused: The AI review failed for Implement in the run /);
    assert.doesNotMatch(said, /asks for changes/);
  }
});

test('8: the try stays under stepMaxUsd, needs the session of the step, and ends with the switch; the chat says why', limit, async () => {
  const host = extra => ({ options: () => ({ ...require('../dist/squad-types.js').approvalSettings(() => 'afterRequirements'), maxParallel: 2, ...extra }) });
  const capped = await reviewed(['Missing'], { tasks: only, host: host({ stepMaxUsd: 0.5 }) });
  assert.equal(capped.work().length, 1);
  assert.match(capped.texts().join('\n'), /stepMaxUsd/);
  const lost = await reviewed(['Missing'], { tasks: only, before: request => request.mode === 'work' ? report({ status: 'done', summary: 'x', files_changed: [], tests: '', memory: [] }) : undefined });
  assert.equal(lost.run().steps[0].attempts, 1);
  assert.match(lost.texts().join('\n'), /no session/);
  let api;
  const off = await reviewed(['Missing'], { tasks: only, before: request => { if (request.mode === 'gate') api.autoApprove = 'off'; return undefined; }, settings: api = { autoApprove: 'afterRequirements' } });
  assert.equal(off.work().length, 1);
  // What a Review step found becomes a step with a budget of its own, under the same cap.
  const handed = await reviewed(['', 'The 404 has no test'], { tasks: [...only, { role: 'Review', brief: 'REQ-1: review it' }], host: host({ stepMaxUsd: 0.5 }) });
  assert.deepEqual(handed.run().steps.map(step => step.role), ['Implement', 'Review']);
  assert.match(handed.texts().join('\n'), /Review: the review asks for changes\. .*stepMaxUsd/);
  assert.notEqual(handed.stage(), 'Release');
});

test('8: the other modes have no such try', limit, async () => {
  const api = await open({ settings: { autoApprove: 'all' }, tasks: only, answer: request => request.mode === 'gate' ? report({ verdict: 'changes', reason: 'Missing' }) : undefined });
  await api.draft();
  const [run] = api.chat.snapshot().runs;
  assert.equal(run.steps[0].attempts, 1);
  assert.ok(!('reviews' in run.steps[0]));
});

test('8: a Review step that found something hands it to Implement once; what follows goes on', limit, async () => {
  const tasks = [...only, { role: 'Review', brief: 'REQ-1: review it' }, { role: 'Tests', brief: 'REQ-1: test it' }];
  const { run, stage, texts, seen, work } = await reviewed(['', 'The 404 has no test', ''], { tasks });
  assert.equal(stage(), 'Release', texts().join('\n'));
  assert.deepEqual(run().steps.map(step => [step.role, step.feedback, step.gate.verdict]), [['Implement', undefined, 'pass'], ['Review', undefined, 'changes'], ['Implement', true, 'pass'], ['Tests', undefined, 'pass']]);
  assert.match(run().steps[2].brief, /The 404 has no test/);
  assert.match(run().steps[2].brief, /Review done/, 'and what the reviewer wrote');
  assert.equal(work().filter(({ role }) => role === 'Review').length, 1);
  const gates = seen.filter(({ kind }) => kind === 'gate');
  assert.match(gates[1].system, /itself a review/);
  assert.doesNotMatch(gates[0].system, /itself a review/);
  // A review only reads. A real model asked for changes twice because it could not run the tests itself.
  for (const gate of gates) assert.match(gate.system, /no test or other command of the project can be run in this review, and that is no reason for changes/);
});

test('8: a step made from a review gets no other try, so a run cannot grow without end', limit, async () => {
  const tasks = [...only, { role: 'Review', brief: 'REQ-1: review it' }];
  const { run, stage, work } = await reviewed(['', 'Wrong', 'Still wrong'], { tasks });
  assert.deepEqual(run().steps.map(step => step.role), ['Implement', 'Review', 'Implement']);
  assert.equal(work().length, 3);
  assert.notEqual(stage(), 'Release');
});

test('8: a try that stopped is continued with what the review said', limit, async () => {
  let stop = true;
  const api = await reviewed(['Missing', ''], { tasks: only, host: { options: () => ({ ...require('../dist/squad-types.js').approvalSettings(() => 'afterRequirements'), maxParallel: 2, maxContinues: 2 }) }, before: request => {
    if (request.mode !== 'work' || !request.resume || !stop) return undefined;
    stop = false;
    throw new (require('../dist/squad-worker.js').WorkerError)('timeout', 'Over time', { sessionId: 's1' });
  } });
  const { chat, run, quiet, seen } = api;
  assert.deepEqual([run().steps[0].status, run().steps[0].fixPending?.review], ['failed', 'Missing'], api.texts().join('\n'));
  await (await chat.runStep(run().id)).finished;
  await quiet();
  const last = seen.findLast(({ kind }) => kind === 'work');
  assert.equal(last.prompt.review, 'Missing');
  assert.equal(last.prompt.checks_failed, undefined);
  assert.deepEqual([run().steps[0].status, run().steps[0].fixPending], ['done', undefined]);
});

test('8: a window that opens again in the middle of the try tells the worker what the review said, with the whole task', limit, async () => {
  let kept;
  const api = await reviewed(['Missing', ''], { tasks: only, before: (request, its) => { if (request.mode === 'work' && request.resume) kept = structuredClone(its.storage.get('squadChat.v1')); return undefined; } });
  kept.inFlight = { ...kept.inFlight, beat: 0 };
  await api.storage.update('squadChat.v1', kept);
  const chat = api.reopened(), { id } = chat.snapshot().runs[0], count = api.work().length;
  await (await chat.runStep(id)).finished;
  await api.quiet(chat);
  const { prompt, resume } = api.work()[count];
  assert.equal(resume, undefined);
  assert.equal(prompt.task, only[0].brief);
  assert.equal(prompt.review, 'Missing');
  assert.match(prompt.review_note, /review asks for changes/i);
  const [step] = chat.snapshot().runs[0].steps;
  assert.deepEqual([step.status, step.fixPending, step.reviews.length], ['done', undefined, 1]);
  // Start over is the task alone.
  await api.storage.update('squadChat.v1', structuredClone(kept));
  const fresh = api.reopened(), before = api.work().length;
  await (await fresh.runStep(id, undefined, undefined, undefined, true)).finished;
  await api.quiet(fresh);
  assert.equal(api.work()[before].prompt.review, undefined);
});

/** Lead's answers to the Plan stage in turn; the last one is given again. */
async function planned(answers, options = {}) {
  const asked = [];
  const api = await waiting({ ...options, also: request => {
    if (request.mode !== 'plan') return undefined;
    asked.push(JSON.parse(request.prompt).request);
    const answer = answers[Math.min(asked.length, answers.length) - 1];
    return typeof answer === 'string' ? answer : report(answer);
  } });
  await api.yes();
  return { ...api, asked };
}
const good = { reply: 'One step', tasks: only };
const twice = { reply: 'Two steps', tasks: [...only, ...only] };

test('9: a plan that cannot be used is asked for once more, with what was wrong', limit, async () => {
  const { asked, stage, texts } = await planned([twice, good]);
  assert.equal(asked.length, 2);
  assert.match(asked[1], /could not be used: .*Implement.*more than once/);
  assert.ok(asked[1].includes(asked[0].slice(0, 200)), 'and the whole request again');
  assert.equal(stage(), 'Release', texts().join('\n'));
});

test('9: after the second one the reason is shown, and the work waits', limit, async () => {
  for (const [bad, why] of [
    [twice, /Implement.*more than once/], [{ reply: 'x', tasks: [{ role: 'Boss', brief: 'x' }] }, /“Boss” is no worker role/],
    [{ reply: 'x', tasks: [{ role: 'Implement', brief: 'x'.repeat(4_001) }] }, /4,000 characters/], [{ reply: 'x', tasks: [{ role: 'Implement', brief: ' ' }] }, /no brief/]
  ]) {
    const { asked, stage, texts, workflow } = await planned([bad]);
    assert.equal(asked.length, 2, String(why));
    assert.equal(stage(), 'Plan');
    assert.match(texts().join('\n'), why);
    assert.match(workflow().planReply.fault, why);
  }
});

test('9: the second request stays under stepMaxUsd, with the cost of an answer that was no plan at all, and ends with the switch and with Stop', limit, async () => {
  const host = cap => ({ options: () => ({ ...require('../dist/squad-types.js').approvalSettings(() => 'afterRequirements'), maxParallel: 2, stepMaxUsd: cap }), settings: () => ({ budgetUsd: 1, allowedCommands: ['npm test'], timeoutMs: 60_000 }) });
  const broken = report({ reply: 'No tasks here' }, { total_cost_usd: 1 });
  for (const [answer, cost] of [[report(twice, { total_cost_usd: 1 }), 1], [broken, 1]]) {
    const capped = await planned([answer], { host: host(1.5) });
    assert.equal(capped.asked.length, 1, capped.texts().join('\n'));
    assert.match(capped.texts().join('\n'), /Lead is not asked again: one more answer could pass xdevAi\.squad\.stepMaxUsd \(\$1\.50\)/);
    assert.equal(Number(capped.workflow().draftUsd.toFixed(2)), 0.1 + 0.1 + cost, 'the requirements, the design and the answer');
    const roomy = await planned([answer, good], { host: host(2) });
    assert.deepEqual([roomy.asked.length, roomy.stage()], [2, 'Release']);
  }
  // The answer has come, and the switch or Stop is quicker than the second request; the person had asked for the plan with Go on.
  for (const [name, end] of Object.entries({ off: api => { api.settings.autoApprove = 'off'; }, all: api => { api.settings.autoApprove = 'all'; }, stop: api => api.chat.cancel() })) {
    let count = 0, done = false;
    const api = await waiting({ also: request => { if (request.mode !== 'plan') return undefined; if (!count++) throw new Error('No quota'); return report(twice); } });
    await api.yes();
    assert.deepEqual([api.stage(), count], ['Plan', 1]);
    const write = api.chat.write.bind(api.chat);
    api.chat.write = async (change, run) => { await write(change, run); if (!done && api.workflow().planReply?.fault) { done = true; end(api); } };
    await api.draft();
    assert.deepEqual([done, count, api.stage()], [true, 2, 'Plan'], name);
  }
});

test('9: the plan that comes after a fault takes the fault with it', limit, async () => {
  const api = await planned([twice, good], { host: { options: () => ({ ...require('../dist/squad-types.js').approvalSettings(() => 'afterRequirements'), planApproval: 'manual', maxParallel: 2 }) } });
  assert.deepEqual([api.stage(), api.asked.length, api.workflow().planReply], ['Plan', 2, undefined]);
  await api.chat.discard(api.chat.snapshot().plan.id);
  assert.match(api.chat.snapshot().owner.text, /^Lead has not made the plan yet/);
});

test('9: an answer of Lead without tasks is a question and waits; the other modes ask once and say what they said', limit, async () => {
  const question = await planned([{ reply: 'Which port should it use?', tasks: [] }]);
  assert.equal(question.asked.length, 1);
  assert.deepEqual(question.workflow().planReply, { asks: 'Which port should it use?' });
  const all = await open({ settings: { autoApprove: 'all' }, plan: twice });
  await all.draft();
  assert.equal(all.requests.filter(request => request.mode === 'plan').length, 1);
  assert.ok(all.texts().includes('Lead did not return a valid plan. Ask again to generate tasks.'));
});
