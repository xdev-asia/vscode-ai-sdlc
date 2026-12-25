// Renders the real Squad page in jsdom and walks the SDLC Workflow tab through each stage kind.
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { after, test } = require('node:test');
const { JSDOM } = require('jsdom');
const { squadPage } = require('../dist/squad-html.js');
const { workflowStages, legacyWorkflowStages } = require('../dist/workflow.js');

const media = join(__dirname, '..', 'media');
const windows = [];
after(() => { for (const window of windows) window.close(); });

function mount() {
  const html = squadPage({ cspSource: 'test:', nonce: 'n', script: 'squad.js', chatScript: 'squad-chat.js', workspaceScript: 'squad-workspace.js', style: 'squad.css' })
    .replace(/<script[^>]*><\/script>/g, '').replace(/<link[^>]*>/g, '');
  const { window } = new JSDOM(html, { runScripts: 'outside-only', pretendToBeVisual: true });
  windows.push(window);
  const sent = [];
  window.acquireVsCodeApi = () => ({ postMessage: message => sent.push(JSON.parse(JSON.stringify(message))), getState: () => undefined, setState() {} });
  for (const file of ['squad-chat.js', 'squad-workspace.js', 'squad.js']) window.eval(readFileSync(join(media, file), 'utf8'));
  const post = data => window.dispatchEvent(new window.MessageEvent('message', { data }));
  const $ = selector => window.document.querySelector(selector);
  const $$ = selector => [...window.document.querySelectorAll(selector)];
  const click = node => node.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  const text = selector => $(selector).textContent;
  return { window, sent, post, $, $$, click, text };
}

const accounts = [
  { id: 'claude:1', kind: 'terminal', name: 'alex', detail: 'Claude Code' },
  { id: 'api:2', kind: 'api', name: 'router', detail: 'OpenAI compatible' }
];
const seats = account => Object.fromEntries(['Lead', 'Implement', 'Review', 'Tests'].map(role => [role, { account, brief: '', status: 'Ready', blocker: '' }]));

function state(teamChat, account = 'claude:1') {
  return {
    type: 'state', seats: seats(account), activity: [], accounts, running: [], errors: {}, nativeChatTools: [],
    customizations: { skills: [], disabledTools: [] }, memory: [],
    sync: { folder: '', profiles: true, approver: 'human', workers: { budgetUsd: 1, allowedCommands: ['npm test'], models: {}, repositoryCommands: {} } },
    teamChat: { entries: [], runs: [], workers: true, busy: false, status: '', workflowStages, ...teamChat }
  };
}

const base = { id: 'w1', brief: 'Add a health endpoint', version: 2, time: 1 };
const requirements = [{ id: 'REQ-1', text: 'GET /health returns 200' }, { id: 'REQ-2', text: 'It is tested' }];
const run = {
  id: 'r1', prompt: 'Health', title: 'Health endpoint', status: 'done', costUsd: 0.2, sessions: [], time: 1,
  steps: [{ role: 'Implement', brief: 'REQ-1: add', status: 'done' }, { role: 'Tests', brief: 'REQ-2: test', status: 'done' }],
  trees: [{ target: '.', branch: 'xdev/squad/abc', path: '/wt', repo: '/repo', base: 'b' }]
};
const visible = (ui, id) => !ui.$(id).hidden;

test('the stage bar shows six stages, and the start form posts the brief', () => {
  const ui = mount();
  ui.post(state({}));
  assert.deepEqual(ui.$$('#workflow-stages li').map(item => item.dataset.stage), ['Requirements', 'Design', 'Plan', 'Build', 'Verify', 'Release']);
  assert.ok(visible(ui, '#workflow-start'));
  ui.$('#workflow-brief').value = 'Add a health endpoint';
  ui.$('#workflow-start').dispatchEvent(new ui.window.Event('submit', { cancelable: true }));
  assert.deepEqual(ui.sent.at(-1), { type: 'workspace', action: 'start', brief: 'Add a health endpoint' });
});

test('the Workflow tab turns auto approve on and off, the chat shows it while it is on, and an approved stage says how', () => {
  const ui = mount();
  ui.post(state({ autoApprove: false }));
  assert.ok(!visible(ui, '#chat-auto'));
  assert.equal(ui.text('#workflow-auto'), 'Turn on auto approve…');
  ui.click(ui.$('#workflow-auto'));
  assert.deepEqual(ui.sent.at(-1), { type: 'workspace', action: 'autoApprove', on: true });

  const on = mount();
  const log = [{ stage: 'Requirements', time: 1, by: 'auto', auto: true }, { stage: 'Design', time: 2, by: 'human' }, { stage: 'Plan', time: 3, by: 'auto' }];
  on.post(state({ autoApprove: true, planApproval: 'auto', workflow: { ...base, approved: ['a', 'b', 'c'], log } }));
  assert.ok(visible(on, '#chat-auto'));
  assert.match(on.text('#chat-auto'), /Auto approve is on/);
  assert.equal(on.text('#chat-mode'), '');
  assert.deepEqual(on.$$('#workflow-artifacts summary').map(node => node.textContent), ['Requirements · approved automatically', 'Design', 'Plan · completed by Squad']);
  on.click(on.$('#chat-auto-off'));
  assert.deepEqual(on.sent.at(-1), { type: 'squadChat', action: 'autoApproveOff' });
  const tab = mount();
  tab.post(state({ autoApprove: true }));
  assert.match(tab.text('#workflow-auto-text'), /up to a Release draft that waits/);
  tab.click(tab.$('#workflow-auto'));
  assert.deepEqual(tab.sent.at(-1), { type: 'workspace', action: 'autoApprove', on: false });
});

test('Requirements drafts with a Claude Code Lead, and approved requirements are listed', () => {
  const ui = mount();
  ui.post(state({ workflow: { ...base, approved: [] } }));
  assert.equal(ui.text('#workflow-title'), 'Requirements · Lead');
  assert.equal(ui.$('#workflow-draft').textContent, 'Draft with AI');
  assert.equal(ui.$('#workflow-draft').disabled, false, 'a Claude Code account can draft');
  assert.ok(!visible(ui, '#workflow-chat'));
  ui.click(ui.$('#workflow-draft'));
  assert.deepEqual(ui.sent.at(-1), { type: 'workspace', action: 'draft', id: 'w1', step: 0 });
  ui.post({ type: 'workspaceSettled' });

  ui.post(state({ workflow: { ...base, approved: ['REQ-1: …'], requirements, log: [{ stage: 'Requirements', time: 1, by: 'human' }] } }));
  assert.equal(ui.text('#workflow-title'), 'Design · Lead');
  assert.ok(ui.$$('#workflow-stages li')[0].classList.contains('approved'));
  assert.equal(ui.$$('#workflow-stages li')[1].getAttribute('aria-current'), 'step');
  assert.ok(visible(ui, '#workflow-requirements'));
  assert.deepEqual(ui.$$('#workflow-requirement-list li').map(item => item.textContent), ['REQ-1: GET /health returns 200', 'REQ-2: It is tested']);
  assert.ok(visible(ui, '#workflow-results'));
});

test('Plan asks Lead, then waits for the plan in Chat; Open Chat switches tabs', () => {
  const ui = mount();
  const workflow = { ...base, approved: ['r', 'd'], requirements };
  ui.post(state({ workflow }));
  assert.equal(ui.$('#workflow-draft').textContent, 'Plan with Lead');
  assert.ok(visible(ui, '#workflow-chat'));
  assert.equal(ui.$('#workflow-approve-button').textContent, 'Approve result made outside Squad');
  ui.click(ui.$('#workflow-draft'));
  assert.deepEqual(ui.sent.at(-1), { type: 'workspace', action: 'plan', id: 'w1', step: 2 });
  ui.post({ type: 'workspaceSettled' });

  ui.post(state({ workflow: { ...workflow, planId: 'p1' }, plan: { id: 'p1', jobs: [] } }));
  assert.equal(ui.$('#workflow-draft').disabled, true);
  assert.ok(!visible(ui, '#workflow-approve'), 'the plan is approved in Chat, not here');
  assert.match(ui.text('#workflow-status'), /waiting in Chat/);
  ui.click(ui.$('#workflow-chat'));
  assert.equal(ui.$('#show-chat').getAttribute('aria-pressed'), 'true');
});

test('Build lists the linked run and has no draft button', () => {
  const ui = mount();
  ui.post(state({ workflow: { ...base, approved: ['r', 'd', 'p'], runs: ['r1'] }, runs: [{ ...run, status: 'active', steps: [{ ...run.steps[0], status: 'done' }, { ...run.steps[1], status: 'pending' }] }] }));
  assert.equal(ui.text('#workflow-title'), 'Build · Implement');
  assert.ok(!visible(ui, '#workflow-draft'));
  assert.ok(!visible(ui, '#workflow-copy'));
  assert.ok(visible(ui, '#workflow-runs'));
  assert.equal(ui.text('#workflow-runs li'), 'Health endpoint · active · 1/2 steps · xdev/squad/abc');
  assert.match(ui.text('#workflow-status'), /Worker runs/);
});

test('Verify runs checks, shows failures with output, and only allows an override until they pass', () => {
  const ui = mount();
  const workflow = { ...base, approved: ['r', 'd', 'p', 'b'], runs: ['r1'] };
  ui.post(state({ workflow, runs: [run] }));
  assert.equal(ui.$('#workflow-draft').textContent, 'Run checks');
  ui.click(ui.$('#workflow-draft'));
  assert.deepEqual(ui.sent.at(-1), { type: 'workspace', action: 'verify', id: 'w1', step: 4 });
  ui.post({ type: 'workspaceSettled' });

  const checks = [
    { repo: '.', command: 'npm test', ok: true, code: 0, ms: 1200, output: 'ok' },
    { repo: '.', command: 'npm run lint', ok: false, code: 1, ms: 300, output: 'lint: 2 problems' }
  ];
  ui.post(state({ workflow: { ...workflow, checks, draft: '1 of 2 checks failed.' }, runs: [run] }));
  assert.equal(ui.$('#workflow-draft').textContent, 'Run checks again');
  assert.deepEqual(ui.$$('#workflow-checks li > span').map(item => [item.className, item.textContent]), [
    ['pass', '✓ npm test · exit 0 · 1.2s'], ['fail', '✗ npm run lint · exit 1 · 0.3s']
  ]);
  assert.equal(ui.$('#workflow-checks pre').textContent, 'lint: 2 problems');
  assert.equal(ui.$('#workflow-approve-button').disabled, true);
  assert.ok(visible(ui, '#workflow-override'));
  ui.click(ui.$('#workflow-override'));
  assert.deepEqual(ui.sent.at(-1), { type: 'workspace', action: 'override', id: 'w1', step: 4, output: '1 of 2 checks failed.' });
  ui.post({ type: 'workspaceSettled' });

  ui.post(state({ workflow: { ...workflow, checks: checks.map(check => ({ ...check, ok: true, code: 0 })), draft: 'All 2 checks passed.' }, runs: [run] }));
  assert.equal(ui.$('#workflow-approve-button').disabled, false);
  assert.ok(!visible(ui, '#workflow-override'));
});

test('Release commits the changelog, drafts from results without an account, and the report opens when complete', () => {
  const ui = mount();
  const workflow = { ...base, approved: ['r', 'd', 'p', 'b', 'v'], runs: ['r1'], log: [{}, {}, {}, {}, { stage: 'Verify', time: 1, override: true }] };
  ui.post(state({ workflow, runs: [run] }, ''));
  assert.equal(ui.$('#workflow-draft').textContent, 'Draft from results');
  assert.equal(ui.$('#workflow-draft').disabled, false);
  assert.equal(ui.$('#workflow-approve-button').textContent, 'Approve and commit changelog');
  assert.ok(ui.$$('#workflow-stages li')[4].classList.contains('override'));
  assert.match(ui.$$('#workflow-artifacts summary')[4].textContent, /failing checks/);
  ui.$('#workflow-output').value = '## 1.0.0';
  ui.$('#workflow-output').dispatchEvent(new ui.window.Event('input'));
  ui.$('#workflow-approve').dispatchEvent(new ui.window.Event('submit', { cancelable: true }));
  assert.deepEqual(ui.sent.at(-1), { type: 'workspace', action: 'approve', id: 'w1', step: 5, output: '## 1.0.0' });
  ui.post({ type: 'workspaceSettled' });

  ui.post(state({ workflow: { ...workflow, approved: [...workflow.approved, '## 1.0.0'] }, runs: [run] }));
  assert.equal(ui.text('#workflow-title'), 'Workflow complete');
  assert.ok(!visible(ui, '#workflow-actions'));
  ui.click(ui.$('#workflow-report'));
  assert.equal(ui.sent.at(-1).action, 'report');
});

test('an older workflow shows its five text stages', () => {
  const ui = mount();
  ui.post(state({ workflow: { id: 'old', brief: 'Legacy', approved: ['p'] }, workflowStages: legacyWorkflowStages }));
  assert.deepEqual(ui.$$('#workflow-stages li').map(item => item.dataset.stage), ['Plan', 'Implement', 'Review', 'Test', 'Release']);
  assert.equal(ui.text('#workflow-title'), 'Implement · Implement');
  assert.equal(ui.$('#workflow-draft').textContent, 'Draft with AI');
});

test('a workflow starts from an issue alone, and its issue is shown with the comment state', () => {
  const ui = mount();
  ui.post(state({}));
  ui.$('#workflow-start').dispatchEvent(new ui.window.Event('submit', { cancelable: true }));
  assert.equal(ui.text('#workflow-notice'), 'Enter a project brief or an issue.');
  assert.equal(ui.sent.filter(message => message.action === 'start').length, 0);
  ui.$('#workflow-issue').value = ' #42 ';
  ui.$('#workflow-start').dispatchEvent(new ui.window.Event('submit', { cancelable: true }));
  assert.deepEqual(ui.sent.at(-1), { type: 'workspace', action: 'start', brief: '', issue: '#42' });
  ui.post({ type: 'workspaceSettled' });
  assert.equal(ui.$('#workflow-issue').value, '');

  const issue = { provider: 'github', host: 'github.com', repo: 'acme/api', number: 42, url: 'u', title: 'Add health' };
  ui.post(state({ workflow: { ...base, approved: [], issue, draft: 'REQ-1: x' } }));
  assert.ok(visible(ui, '#workflow-issue-link'));
  assert.equal(ui.text('#workflow-issue-link'), 'Issue acme/api#42 · Add health');
  assert.equal(ui.$('#workflow-output').value, 'REQ-1: x');
  ui.post(state({ workflow: { ...base, approved: [], issue, issueComments: [{ time: 1, kind: 'release', error: 'HTTP 403' }] } }));
  assert.equal(ui.text('#workflow-issue-link'), 'Issue acme/api#42 · Add health · last comment failed: HTTP 403');
});

// Product owner mode: the card at the top of the tab (docs/specs/2026-12-24-product-owner-mode-design.md, part 6 and check 11).
const owned = (owner, teamChat = {}) => state({ autoApprove: true, requirementsWait: true, planApproval: 'auto', owner, ...teamChat });

test('product owner mode shows the card and hides the stages behind one button; the other modes have no card', () => {
  const ui = mount();
  ui.post(state({ autoApprove: true }));
  assert.ok(!visible(ui, '#owner-card') && !visible(ui, '#owner-more'));
  assert.ok(!ui.$('#workflow-panel').classList.contains('owner'));
  ui.post(owned({ state: 'idea' }));
  assert.ok(visible(ui, '#owner-card') && visible(ui, '#owner-more'));
  assert.ok(ui.$('#workflow-panel').classList.contains('owner'));
  assert.match(ui.text('#workflow-auto-text'), /You approve the requirements and the release/);
  ui.click(ui.$('#owner-more'));
  assert.ok(!ui.$('#workflow-panel').classList.contains('owner'));
  assert.equal(ui.text('#owner-more'), 'Hide the stages');
  ui.post(owned({ state: 'idea' }));
  assert.ok(!ui.$('#workflow-panel').classList.contains('owner'), 'it stays open');
});

test('the card of an idea sends it, and keeps the text while other things change', () => {
  const ui = mount();
  ui.post(owned({ state: 'idea' }));
  assert.equal(ui.text('#owner-title'), 'What is your idea?');
  ui.$('#owner-idea').value = 'A page about new things';
  ui.post(owned({ state: 'idea' }));
  assert.equal(ui.$('#owner-idea').value, 'A page about new things');
  ui.click(ui.$('#owner-start'));
  assert.deepEqual(ui.sent.at(-1), { type: 'workspace', action: 'start', brief: 'A page about new things' });
  ui.post({ type: 'workspaceSettled' });
  assert.equal(ui.$('#owner-idea').value, '');
});

test('the card of the requirements shows the document and each question, and sends the answers back or approves', () => {
  const ui = mount();
  const workflow = { ...base, approved: [], draft: 'REQ-1: x\nQ-1: Which port?' };
  const questions = [{ id: 'Q-1', text: 'Which port?', recommended: '8080' }, { id: 'Q-2', text: 'Who?', answer: 'Us' }, { id: 'Q-3', text: 'When?' }];
  ui.post(owned({ state: 'requirements', stage: 'Requirements', costUsd: 0.12, questions }, { workflow }));
  assert.equal(ui.text('#owner-title'), 'The requirements are ready');
  assert.equal(ui.$('#owner-draft').value, workflow.draft);
  assert.deepEqual(ui.$$('#owner-questions label').map(node => node.firstChild.textContent), ['Q-1: Which port?', 'Q-2: Who?', 'Q-3: When?']);
  assert.deepEqual(ui.$$('#owner-questions small').map(node => node.textContent), ['Recommended: 8080', '', 'No recommendation: this one needs your answer.'].filter(Boolean));
  const [one, two, three] = ui.$$('#owner-questions textarea');
  assert.equal(two.value, 'Us');
  one.value = '9090';
  ui.$('#owner-comment').value = 'Shorter';
  // Another state of the same draft leaves what is typed alone.
  ui.post(owned({ state: 'requirements', stage: 'Requirements', costUsd: 0.12, questions }, { workflow }));
  assert.equal(ui.$$('#owner-questions textarea')[0].value, '9090');
  ui.click(ui.$('#owner-send-back'));
  assert.deepEqual(ui.sent.at(-1), { type: 'workspace', action: 'sendBack', id: 'w1', step: 0, output: workflow.draft, answers: { 'Q-1': '9090', 'Q-2': 'Us', 'Q-3': '' }, comment: 'Shorter' });
  ui.post({ type: 'workspaceSettled', error: 'Lead has no quota.' });
  assert.equal(ui.text('#workflow-notice'), 'Lead has no quota.');
  assert.equal(ui.$('#owner-comment').value, 'Shorter', 'a refusal loses nothing');
  three.value = 'Now';
  ui.click(ui.$('#owner-approve'));
  assert.deepEqual(ui.sent.at(-1), { type: 'workspace', action: 'approve', id: 'w1', step: 0, output: workflow.draft, answers: { 'Q-1': '9090', 'Q-2': 'Us', 'Q-3': 'Now' } });
  ui.post({ type: 'workspaceSettled' });
  // A new draft starts clean.
  ui.post(owned({ state: 'requirements', stage: 'Requirements', costUsd: 0.2, questions: [] }, { workflow: { ...workflow, draft: 'REQ-1: y' } }));
  assert.deepEqual([ui.$('#owner-draft').value, ui.$('#owner-comment').value, ui.$$('#owner-questions label').length], ['REQ-1: y', '', 0]);
});

test('the card of the work says the stage, who works and the cost, and stops it', () => {
  const ui = mount();
  ui.post(owned({ state: 'working', stage: 'Build', who: 'Implement (alex)', text: 'Implement is working…', costUsd: 0.314 }, { busy: true, workflow: { ...base, approved: ['a', 'b', 'c'] } }));
  assert.equal(ui.text('#owner-title'), 'Working · Build');
  assert.equal(ui.text('#owner-text'), 'Implement is working…');
  assert.equal(ui.text('#owner-facts'), 'Implement (alex) · $0.31 so far');
  ui.click(ui.$('#owner-stop'));
  assert.deepEqual(ui.sent.at(-1), { type: 'workspace', action: 'stop', id: 'w1', step: 3 });
});

test('the card that needs the person says why, and its one button goes on', () => {
  const workflow = step => ({ ...base, approved: Array.from({ length: step }, () => 'x') });
  const needs = (action, step, more = {}) => {
    const ui = mount();
    ui.post(owned({ state: 'needs', stage: 'Design', text: 'Lead asks: Which port?', costUsd: 0, action }, { workflow: { ...workflow(step), ...more } }));
    assert.equal(ui.text('#owner-title'), 'Your turn · Design');
    assert.equal(ui.text('#owner-text'), 'Lead asks: Which port?');
    assert.equal(ui.text('#owner-go'), action.label);
    return ui;
  };
  for (const [kind, step] of [['draft', 1], ['plan', 2], ['verify', 4]]) {
    const ui = needs({ kind, label: 'Go on' }, step);
    ui.click(ui.$('#owner-go'));
    assert.deepEqual(ui.sent.at(-1), { type: 'workspace', action: kind, id: 'w1', step });
  }
  const approve = needs({ kind: 'approve', label: 'Approve and go on' }, 1, { draft: 'Design' });
  approve.$('#owner-draft').value = 'My design';
  approve.click(approve.$('#owner-go'));
  assert.deepEqual(approve.sent.at(-1), { type: 'workspace', action: 'approve', id: 'w1', step: 1, output: 'My design', goOn: true });
  const answer = needs({ kind: 'answer', label: 'Answer and go on' }, 2);
  answer.$('#owner-answer').value = '9090';
  answer.click(answer.$('#owner-go'));
  assert.deepEqual(answer.sent.at(-1), { type: 'workspace', action: 'answerLead', id: 'w1', step: 2, answer: '9090' });
  const step = needs({ kind: 'step', label: 'Go on', run: 'r1' }, 3);
  step.click(step.$('#owner-go'));
  assert.deepEqual(step.sent.at(-1), { type: 'squadChat', action: 'stepRun', id: 'r1' });
  for (const kind of ['run', 'chat']) {
    const ui = needs({ kind, label: 'Open', run: 'r1' }, 3);
    ui.click(ui.$('#owner-go'));
    assert.ok(visible(ui, '#chat-panel') && !visible(ui, '#workflow-panel'));
  }
});

test('the card of the Release draft lists what came of each requirement, and links the changes and the evidence', () => {
  const ui = mount();
  const owner = { state: 'release', stage: 'Release', costUsd: 1.5, requirements: [{ id: 'REQ-1', text: 'Health', state: 'done' }, { id: 'REQ-2', text: 'Log', state: 'not covered' }],
    checks: { passed: 2, total: 2 }, reviews: { count: 3, sameAccount: 2 }, runs: [{ id: 'r1', title: 'Health', changed: true }, { id: 'r2', title: 'Nothing', changed: false }] };
  ui.post(owned(owner, { workflow: { ...base, approved: ['1', '2', '3', '4', '5'], draft: '### Added' } }));
  assert.equal(ui.text('#owner-title'), 'The release is ready');
  assert.deepEqual(ui.$$('#owner-results li').map(node => node.textContent), ['✓ REQ-1: Health · done', '✗ REQ-2: Log · not covered']);
  assert.equal(ui.text('#owner-facts'), '2 of 2 checks passed · 3 AI reviews, 2 on the same account · $1.50');
  assert.deepEqual(ui.$$('#owner-links button').map(node => node.textContent), ['Changes: Health', 'Evidence file']);
  ui.click(ui.$$('#owner-links button')[0]);
  assert.deepEqual(ui.sent.at(-1), { type: 'squadChat', action: 'runDiff', id: 'r1' });
  ui.post({ type: 'chatSettled', action: 'runDiff', error: 'The worktree is gone.' });
  assert.equal(ui.text('#workflow-notice'), 'The worktree is gone.');
  ui.click(ui.$$('#owner-links button')[1]);
  assert.deepEqual(ui.sent.at(-1), { type: 'workspace', action: 'evidence', id: 'w1', step: 5 });
  ui.post({ type: 'workspaceSettled' });
  ui.click(ui.$('#owner-go'));
  assert.deepEqual(ui.sent.at(-1), { type: 'workspace', action: 'approve', id: 'w1', step: 5, output: '### Added' });
  ui.post({ type: 'workspaceSettled' });
  ui.post(owned({ ...owner, released: true }, { workflow: { ...base, approved: ['1', '2', '3', '4', '5', '6'] } }));
  assert.equal(ui.text('#owner-title'), 'Released');
  assert.ok(!visible(ui, '#owner-draft-field'));
  assert.equal(ui.text('#owner-go'), 'New idea');
  ui.click(ui.$('#owner-go'));
  assert.deepEqual(ui.sent.at(-1), { type: 'workspace', action: 'reset', id: 'w1', step: 6 });
});

test('a review on the same account says so on the step', () => {
  const ui = mount();
  const step = { role: 'Implement', brief: 'x', profile: 'alex', kind: 'claude', status: 'done', gate: { verdict: 'pass', reason: 'Good', by: 'alex', sameAccount: true }, reviews: [{ verdict: 'changes', reason: 'No 404', by: 'alex', sameAccount: true }] };
  ui.post(state({ runs: [{ ...run, status: 'active', steps: [step, { ...step, status: 'pending', gate: undefined, reviews: undefined }] }] }));
  assert.deepEqual(ui.$$('#chat-panel .gate').map(node => node.textContent), ['AI review (same account) by alex: pass. Good', 'Before that, AI review (same account) by alex: changes requested. No 404']);
});
