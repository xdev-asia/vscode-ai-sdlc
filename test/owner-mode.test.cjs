// Product owner mode (docs/specs/2026-12-24-product-owner-mode-design.md): the numbers are those of its acceptance checks.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { open: openFlow, tools } = require('./auto-flow.cjs');

const limit = { timeout: 30_000 };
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
