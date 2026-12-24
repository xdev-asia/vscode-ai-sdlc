// Check 2.7 of the phase 2 plan: a text from a model, a repository, an issue or a teammate is shown as text in the views, never as markup. Each view gets a
// full state whose texts are all replaced by markup that would run or load something.
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { JSDOM } = require('jsdom');
const { kanbanPage } = require('../dist/kanban.js');
const { overviewData, overviewPage } = require('../dist/overview.js');
const { memberId, teamDoc, teamSummary } = require('../dist/team-board.js');
const { squadPage } = require('../dist/squad-html.js');

const payloads = ['<img src=x onerror="window.ran=1">', '</script><script>window.ran=1</script>', '"\'><svg onload=window.ran=1>', 'javascript:window.ran=1', '<a href="javascript:window.ran=1">x</a>', '<iframe srcdoc="<script>parent.ran=1</script>"></iframe>'];

/** The names whose value the views compare or use as a class, an id or a kind; every other text can come from outside. */
const structural = new Set(['type', 'id', 'runId', 'planId', 'role', 'kind', 'column', 'status', 'runStatus', 'state', 'stage', 'verdict', 'approver', 'scope', 'action', 'to', 'moves', 'level', 'account', 'author', 'host', 'key', 'group', 'options',
  'repo', 'target', 'repos', 'url', 'accountControl', 'squadControl', 'confirmIn', 'request', 'member', 'command', 'tone', 'provider']);
const poison = (value, payload, name) => {
  if (typeof value === 'string') return structural.has(name) ? value : payload;
  if (Array.isArray(value)) return value.map(item => poison(item, payload, name));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, poison(item, payload, key)]));
  return value;
};

const step = (role, status, extra = {}) => ({ role, brief: 'Build it', profile: 'One', kind: 'claude', repo: 'api', status, tests: '12 passed', summary: 'Did it', model: 'opus', effort: 'high', ms: 5, attempts: 2, costUsd: 0.1, ...extra });
const run = (id, status, steps, extra = {}) => ({
  id, prompt: 'Add a page', request: 'Add a page', title: 'Add a page', time: 1, finished: status === 'done' ? 2 : undefined, status, approver: 'human', costUsd: 0.4, sessions: [{ id: 's1', role: 'Implement', profile: 'One', time: 1 }], steps,
  trees: [{ target: 'api', repo: '/w/api', path: '/t/api', branch: 'xdev/squad/1', base: 'b', commit: 'c', files: 2, stat: 'a | 2 +-', source: 'main', pushed: { remote: 'origin', target: 'dev', mergeRequest: true, url: 'https://git.example/mr/1', time: 1 } }],
  verify: { started: 1, time: 2, checks: [{ repo: 'api', command: 'npm test', ok: false, code: 1, ms: 5, output: 'failed here' }] }, ...extra
});
const runs = [
  run('r1', 'active', [step('Implement', 'done', { gate: { verdict: 'changes', reason: 'Not yet', by: 'Two' } }), step('Review', 'blocked', { question: 'Which file?' })]),
  run('r2', 'done', [step('Implement', 'done'), step('Tests', 'failed', { summary: 'It broke' })])
];
const plan = { id: 'p1', request: 'x', repos: ['api', 'web'], jobs: [step('Implement', 'planned'), step('Review', 'planned')], setup: [{ level: 'warn', text: 'A setting is missing' }] };
const workflow = { id: 'w1', brief: 'Ship it', version: 2, approved: ['REQ-1: a page'], requirements: [{ id: 'REQ-1', text: 'A page' }], draft: 'The design', runs: ['r1'], log: [{ stage: 'Requirements', time: 1, by: 'human', person: 'Kim' }], issue: { provider: 'github', repo: 'acme/shop', number: 4, title: 'A page', url: 'https://git.example/4' } };

const squadState = {
  type: 'state', seats: Object.fromEntries(['Lead', 'Implement', 'Review', 'Tests'].map(role => [role, { account: 'claude:1', brief: 'Do it', status: 'Ready', blocker: 'Waits' }])), activity: [{ time: 1, text: 'Lead planned' }],
  accounts: [{ id: 'claude:1', kind: 'terminal', name: 'One', detail: 'Claude Code' }, { id: 'api:2', kind: 'api', name: 'Two', detail: 'Compatible' }], running: [], errors: { Lead: 'It failed' }, nativeChatTools: [], hostName: 'this page',
  customizations: { skills: [{ id: 's1', name: 'Review', description: 'How to', instructions: 'Look', enabled: true }], disabledTools: [] }, memory: [{ id: 'm1', text: 'A note', author: 'Review', time: 1, pinned: true }],
  memoryState: { local: [{ id: 'm2', text: 'A local note', pinned: false }], gone: 1, unmoved: 1 }, artifacts: [{ id: 'a1', name: 'Design', kind: 'markdown', description: 'The design', author: 'Lead', time: 1, link: 'https://claude.ai/x', bytes: 5 }],
  sync: { folder: '/docs', profiles: true, approver: 'human', workers: { budgetUsd: 1, allowedCommands: ['npm test'], models: { Implement: 'opus' }, repositoryCommands: { api: ['npm test'] }, baseBranch: 'main' }, deploy: [{ name: 'staging', repo: 'api', branch: 'deploy' }] },
  knowledge: { text: 'It is behind', action: 'update' },
  mcp: { ready: true, running: true, url: 'http://127.0.0.1:7788/mcp', port: 7788, autoStart: true, folder: 'shop', folderSetUp: true, folders: [{ name: 'shop', setUp: true }, { name: 'docs', setUp: false }], accountControl: 'read', squadControl: 'run', confirmIn: 'vscode', tools: [{ name: 'xdev_squad_status', summary: 'The state', kind: 'read' }] },
  project: {
    name: 'shop', folder: '/w/shop', trusted: true, repositories: ['api', 'web'],
    commands: [{ commands: 'checks', repo: 'api', from: 'xdevAi.sdlc.verifyCommands', state: 'changed', changed: ['commands'] }], folders: [{ name: 'shop', repo: '.', verify: ['npm test'], verifySource: 'own', verifyShared: false, verifyIgnored: [{ entry: 'x | y', reason: 'A pipe' }], allowed: ['npm test'], ownAllowed: ['npm run lint'] }], settings: { baseBranch: 'main', repositoryBases: { api: 'dev' }, mergeRequests: 'auto', mergeRequestTarget: '', budgetUsd: 1, timeoutMinutes: 5, allowedCommands: ['npm test'], repositoryCommands: { api: ['npm test'] }, droppedCommands: [{ setting: 'x', command: 'rm', reason: 'No' }], setupCommands: { api: ['npm ci'] }, commit: { trailers: ['A: b'], convention: 'x' }, worktreeLinks: ['node_modules'], codegraph: true, codegraphIndex: 'auto', codegraphRefreshMinutes: 5, cleanupAfterDays: 1, minFreeDiskGb: 1 },
    scopes: {}, codegraphIndexes: [{ name: 'api', present: true, running: false, buildMs: 5, bytes: 5 }], mcp: [{ name: 'db', source: '.mcp.json', tools: ['query'], roles: ['Implement'], server: 'npx db', problem: 'Not found' }], envFiles: [{ repo: 'api', file: '.env', names: ['TOKEN'], skipped: ['X'], problem: 'Not read' }], deploy: [], deployOpenIgnored: [], mcpFile: true, mcpAvailable: ['docs'], disk: { free: 5e9, minimum: 1e9 }, runs: { count: 2, limit: 10 }, memory: { notes: 1, limit: 200, unmoved: 1 }, storageBusy: false,
    storage: { time: 1, runs: [{ id: 'r1', title: 'Add a page', bytes: 5, disposable: true, settled: 1 }], leftovers: [{ path: '/t/x', bytes: 5 }], transcripts: { bytes: 1, keptBytes: 1, paths: ['/x'] }, stateBytes: 5 },
    setup: { host: 'github', remote: 'https://git.example/shop', defaultBranch: 'main', writable: true, detected: { source: 'package.json', build: ['npm run build'], test: ['npm test'], lint: [] }, fields: [{ key: 'xdevAi.squad.baseBranch', group: 'Git', label: 'Base branch', type: 'text', value: 'main', scope: 'project', help: 'The branch' }] }
  },
  teamChat: { entries: [{ author: 'You', text: 'Add a page', time: 1 }, { author: 'Lead', profile: 'One', text: 'Two tasks', to: 'Implement', time: 2, run: 'r1' }], runs, plan, workflow, workers: true, busy: false, status: 'Ready', busyRuns: [], chats: [{ id: 'c1', title: 'A chat', active: true, time: 1 }], live: [{ id: 'l1', role: 'Implement', text: 'Reads a file', run: 'r1' }], metrics: { runs: 1, medianMs: 1, costUsd: 1, firstPass: 1, files: 1 } }
};
const { kanbanBoard } = require('../dist/kanban.js');
const board = { ...kanbanBoard({ runs, plan, busyRuns: [], workflow }), approveAll: { count: 2 } };
const boardState = { type: 'board', board, team: { ...board, me: 'Kim', synced: 1, error: 'No remote', members: [{ id: 'm1', name: 'Sam', workflow: { stage: 'Design', draft: true }, time: 1 }], requests: [{ from: 'Sam', summary: 'Approve' }], columns: board.columns.map(column => ({ ...column, cards: column.cards.map(card => ({ ...card, owner: 'Sam', member: 'm1', request: 'answer' })) })) } };

const now = Date.now();
const overviewState = overviewData({
  now, quotaAlertPercent: 90, accounts: [
    { profile: { provider: 'claude', name: 'One', configDir: '/p/claude/1' }, usage: { plan: 'max', windows: [{ label: '5h', used: 95, resetsAt: now + 1_000 }] } },
    { profile: { provider: 'claude', name: 'Two', configDir: '/p/claude/2' }, usage: { windows: [], signedOut: true } }
  ],
  apiProfiles: [{ name: 'Key', provider: 'openai', model: 'gpt', active: true }], terminals: [{ id: 't1', account: 'claude:1', bypass: true, open: true, folder: '/work' }],
  runs, busyRuns: [], currentStep: record => record.steps.findIndex(item => item.status !== 'done'), plan, workflow, roles: [{ role: 'Lead', account: 'One' }], library: { memory: 2, skills: 1, artifacts: 3 },
  mcp: { ready: true, running: true, url: 'http://127.0.0.1:7788/mcp', port: 7788, autoStart: true, accountControl: 'read', squadControl: 'run', confirmIn: 'client', tools: [{}] },
  audit: [{ at: '2026-12-08T09:30:00Z', source: 'user', action: 'merge', ok: false, error: 'No' }],
  team: { members: teamSummary([teamDoc({ runs, busyRuns: [], plan, workflow }, { id: memberId('sam@example.com'), name: 'Sam' }, [], now)], 'me', now), synced: now, requests: [{ from: 'Sam', summary: 'Approve' }] }
});

const views = {
  squad: { page: squadPage, files: ['squad-chat.js', 'squad-workspace.js', 'squad.js'], messages: [squadState, { type: 'chatSettled', action: 'runChanges', data: { id: 'r1', files: [{ repo: 'api', path: 'a.ts', status: 'added', added: 1, removed: 0, binary: false, patch: '@@ -0,0 +1 @@\n+x' }] } }, { type: 'workspaceSettled', error: 'It failed' }, { type: 'loadError', error: 'It did not load' }] },
  board: { page: kanbanPage, files: ['kanban.js'], messages: [boardState, { type: 'watch', id: 'step:r1:1', role: 'Review', title: 'Add a page', brief: 'Look', status: 'blocked', state: 'Waits', items: [{ kind: 'tool', text: 'Read a.ts', time: 1 }], lines: ['x'], note: 'A note' }, { type: 'moved', error: 'It failed' }] },
  overview: {
    page: overviewPage, files: ['overview.js'],
    messages: [{ type: 'overview', overview: overviewState }]
  }
};

function mount({ page, files }) {
  const html = page({ cspSource: 'test:', nonce: 'n', script: 'a.js', chatScript: 'b.js', workspaceScript: 'c.js', style: 'a.css' }).replace(/<script[^>]*><\/script>/g, '').replace(/<link[^>]*>/g, '');
  // `dangerously`: a script or a handler that got into the page would run, and set `ran`.
  const { window } = new JSDOM(html, { runScripts: 'dangerously', pretendToBeVisual: true });
  let kept;
  window.acquireVsCodeApi = () => ({ postMessage() {}, getState: () => kept, setState: value => { kept = value; } });
  for (const file of files) window.eval(readFileSync(join(__dirname, '..', 'media', file), 'utf8'));
  return window;
}
const forbidden = 'script, img, svg, iframe, object, embed, link, base, form[action], a[href]';

for (const [name, view] of Object.entries(views)) {
  test(`the ${name} view shows every text as text`, async t => {
    let shown = 0;
    for (const payload of payloads) {
      const window = mount(view);
      t.after(() => window.close());
      const failures = [];
      window.addEventListener('error', event => failures.push(event.message));
      const before = window.document.querySelectorAll(forbidden).length;
      for (const message of view.messages) {
        window.dispatchEvent(new window.MessageEvent('message', { data: poison(message, payload) }));
        // Open what is closed, so the texts inside are drawn too.
        for (const details of window.document.querySelectorAll('details:not([open])')) { details.open = true; details.dispatchEvent(new window.Event('toggle')); }
        assert.equal(window.document.querySelectorAll(forbidden).length, before, `${payload} after ${message.type}`);
      }
      for (const element of window.document.querySelectorAll('*')) {
        for (const { name: attribute, value } of element.attributes) {
          assert.doesNotMatch(attribute, /^on/, `${element.tagName} ${attribute}`);
          if (['href', 'src', 'action', 'formaction', 'srcdoc'].includes(attribute)) assert.doesNotMatch(value, /javascript:|window\.ran/, `${element.tagName} ${attribute}`);
        }
      }
      await new Promise(resolve => setTimeout(resolve, 0));
      assert.equal(window.ran, undefined, `${payload} ran`);
      assert.deepEqual(failures, [], 'the state fits the view, so all of it was drawn');
      shown += window.document.body.textContent.split(payload).length - 1;
    }
    assert.ok(shown >= payloads.length * 3, `the texts are in the page: ${shown}`);
  });
}
