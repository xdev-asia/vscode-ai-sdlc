// A chat whose workers answer at once, and the MCP tools on it: for the tests of auto approve (docs/specs/2026-12-22-auto-approve-design.md).
const assert = require('node:assert/strict');
const { tmpdir } = require('node:os');
const { setTimeout: sleep } = require('node:timers/promises');
const { Accounts } = require('../dist/accounts.js');
const mcp = require('../dist/mcp.js');
const { settled } = require('../dist/squad-auto.js');
const { SquadChat } = require('../dist/squad-chat.js');
const { approvalSettings } = require('../dist/squad-types.js');
const { SquadStore } = require('../dist/squad.js');
const { stubHost } = require('./stub-host.cjs');

const roles = ['Lead', 'Implement', 'Review', 'Tests'];
const account = index => `0000000${index}-0000-0000-0000-000000000000`;
const report = (output, extra = {}) => JSON.stringify({ type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.1, num_turns: 2, structured_output: output, ...extra });
const documentOf = name => ({ status: 'done', summary: `${name} ready`, files_changed: [], tests: '', memory: [], artifacts: [{ name, kind: 'markdown', content: `# ${name}\n- REQ-1: GET /health returns 200` }] });
const twoTasks = [{ role: 'Implement', brief: 'REQ-1: add GET /health' }, { role: 'Tests', brief: 'REQ-1: test it' }];

/**
 * A chat whose workers answer at once. `settings` are the three approval settings, read at every call as the host does. `answer` may take
 * over the reply of one request; the stage of a draft is in `request.stage`.
 */
async function open({ settings = { autoApprove: true }, answer = () => undefined, tasks = twoTasks, plan = {}, host: more = {}, oneAccount = false } = {}) {
  const values = new Map(), secrets = new Map();
  const storage = { get: key => values.get(key), update: async (key, value) => { values.set(key, structuredClone(value)); } };
  const accounts = new Accounts({ get: async key => secrets.get(key), store: async (key, value) => secrets.set(key, value) });
  const squad = new SquadStore(storage);
  for (const [index, role] of roles.entries()) await squad.save(role, { account: `claude:${account(oneAccount ? 0 : index)}`, brief: '', status: 'Ready', blocker: '' });
  const requests = [], checks = [], changelogs = [], commits = [], audited = [];
  const host = {
    profiles: async () => roles.map((role, index) => ({ provider: 'claude', name: `${role} account`, configDir: `/profiles/claude/${account(index)}` })),
    executable: async () => '/bin/claude', folder: () => '/repo', gitUser: async () => 'Sam Tran',
    settings: () => ({ budgetUsd: 1, allowedCommands: ['npm test'], timeoutMs: 60_000 }),
    options: () => ({ ...approvalSettings(key => settings[key]), maxParallel: 2 }),
    async run(request) {
      const stage = /drafting the (\w+) stage/.exec(request.system)?.[1];
      requests.push({ mode: request.mode, role: request.role, stage });
      const own = await answer({ ...request, stage }, api);
      if (own) return own;
      if (request.mode === 'plan') return report({ reply: 'Two steps', tasks, ...plan });
      if (request.mode === 'gate') return report({ verdict: 'pass', reason: 'It does what the brief asked.' });
      if (request.mode === 'ask') return report(documentOf(stage));
      return report({ status: 'done', summary: `${request.role} done`, files_changed: ['src/health.ts'], tests: 'npm test passed', memory: [] });
    },
    worktrees: {
      // Verify runs its commands only in a worktree whose folder is there.
      create: async (folder, id) => ({ repo: folder, path: tmpdir(), branch: `xdev/squad/${id.slice(0, 8)}`, base: 'base0' }),
      commit: async (tree, message) => { commits.push(message); return { commit: `c0ffee${commits.length}`, stat: ' a.ts | 2 +-', files: 1 }; },
      remove: async () => {}, changedFiles: async () => ['src/a.ts'], changes: async () => [], discard: async () => {}
    },
    verifyCommands: () => ['npm test'],
    check: async (cwd, command) => { checks.push(command); return { code: 0, output: 'ok', ms: 5 }; },
    writeChangelog: async (folder, entry) => { changelogs.push(entry); },
    audit: (action, ok, details) => { audited.push({ action, ok, details }); },
    ...more
  };
  const chat = new SquadChat(storage, accounts, squad, () => {}, host);
  const workflow = () => chat.snapshot().workflow;
  const stage = () => chat.snapshot().workflowStages[workflow().approved.length]?.name;
  const texts = () => chat.snapshot().entries.map(entry => entry.text);
  /** Everything has ended: no work, and no stage goes on. */
  const quiet = async (its = chat) => {
    const end = Date.now() + 10_000;
    for (let calm = 0; calm < 3;) {
      assert.ok(Date.now() < end, `Still working: ${texts().slice(-4).join(' | ')}`);
      await settled(its);
      calm = its.snapshot().busy ? 0 : calm + 1;
      await sleep(5);
    }
  };
  const draft = async (options) => { const run = await chat.draftStage(workflow().id, workflow().approved.length, undefined, options); await run.finished; await quiet(); };
  const auto = () => audited.filter(entry => entry.action === 'auto_approve').map(entry => entry.details);
  /** The same project in a window that opens now. */
  const reopened = () => new SquadChat(storage, accounts, squad, () => {}, host);
  const api = { chat, squad, reopened, storage, settings, requests, checks, changelogs, commits, audited, auto, workflow, stage, texts, quiet, draft };
  await chat.startWorkflow('Add a health endpoint');
  return api;
}

/** The MCP tools on a chat. `asked` holds each question of a dialog; `answer` is what the person says to all of them. */
function tools(api, { answer = false, kinds = ['plan', 'step', 'stage'], chat = api.chat } = {}) {
  const asked = [], ports = stubHost();
  const host = {
    level: () => 'off', squadLevel: () => 'run', confirmIn: () => 'vscode', confirmations: new Map(), notify: () => new Promise(() => {}),
    confirm: async title => { asked.push(title); return answer; }, audit: (action, ok, details) => { api.audited.push({ action, ok, details }); }
  };
  ports.settings.get = (key, fallback) => key === 'xdevAi.squad.approveAllKinds' ? kinds : fallback;
  ports.ui.notify = async (level, text, options) => { asked.push(text); return answer ? options.buttons[0] : undefined; };
  const list = mcp.xdevMcpTools(chat, {}, {}, host, ports);
  const call = async (name, args = {}) => JSON.parse(JSON.stringify(await list.find(tool => tool.name === `xdev_${name}`).run(args, new AbortController().signal)));
  return { call, asked };
}
const blocked = report({ status: 'blocked', summary: 'Which port?', question: 'Which port?', files_changed: [], tests: '', memory: [] });
/** `count` tasks that work side by side. */
const parallel = count => ({ tasks: Array.from({ length: count }, (_, index) => ({ role: 'Implement', brief: `REQ-1: part ${index + 1}` })), plan: { parallel: true } });

module.exports = { account, blocked, documentOf, open, parallel, report, tools };
