// Check 2.9 of the phase 2 plan (docs/specs/2026-12-18-standalone-phase-2-plan.md, part 8): every message a view can send, and which of them ask the
// person before anything happens. In the daemon's page the dialog is outside the frame, so a script that got into a frame cannot answer it.
const assert = require('node:assert/strict');
const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { stubHost } = require('./stub-host.cjs');
const { createCommandAgreement } = require('../dist/command-agreement-ask.js');
const { createXdevMcp } = require('../dist/mcp.js');
const { SquadController } = require('../dist/squad-controller.js');
const { receiveBoardMessage, receiveViewMessage } = require('../dist/squad-messages.js');

/**
 * asks:   it changes the person's repositories, settings, accounts or the team, and a dialog comes first.
 * inside: it starts or ends work in the worktree of a run or in the workflow, or changes the notes and tools of the project. Nothing of it
 *         reaches the checkout or the remote without a message that asks. Approving Release commits the changelog in the worktrees of the
 *         runs and, with the issue comments turned on, writes the comment the person turned on.
 * free:   it reads, opens a view, a link or a page, stops work, or changes the chat.
 */
const table = {
  squadChat: {
    asks: ['approve', 'deleteChat', 'runDiscard', 'runPush', 'runDeploy', 'runMerge', 'runCombine', 'runFinish', 'runRemove', 'runSaveTemplate'],
    inside: ['runRequestChanges', 'runVerify', 'runResolve', 'stepRun', 'stepAnswer', 'stepTerminal', 'runResume', 'stepDone', 'stepSkip'],
    free: ['send', 'discard', 'stop', 'autoApproveOff', 'newChat', 'openChat', 'runDiff', 'runChanges', 'runOpenFile', 'runHealth', 'runDeployLink', 'runLink', 'runOpen', 'runTranscript', 'settings', 'terminal',
      // These open the page or the command that asks by itself.
      'addProfile', 'knowledge', 'assignAll']
  },
  workspace: {
    asks: ['override', 'reset', 'saveSkill', 'removeSkill', 'syncFolder', 'syncProfiles', 'removeMemory', 'removeArtifact', 'addArtifact', 'autoApprove'],
    inside: ['start', 'approve', 'sendBack', 'answerLead', 'draft', 'plan', 'verify', 'addMemory', 'pinMemory', 'editMemory', 'moveMemory', 'setTool'],
    free: ['report', 'evidence', 'stop', 'copy', 'dismissGone', 'openArtifact', 'openArtifactLink', 'manageMcp', 'nativeTools', 'nativeSkills']
  },
  mcp: { asks: ['setup', 'set', 'rotate'], inside: [], free: ['start', 'stop', 'restart', 'copy', 'audit'] },
  project: { asks: ['saveSetting', 'applyPreset', 'addMcp', 'removeMcp', 'cleanStorage', 'reviewCommands', 'withdrawCommands', 'disconnectWeb'], inside: [], free: ['editSettings', 'openMcpFile', 'checkStorage',
    // Connecting and choosing ask in dialogs of their own (observe-link.ts, knowledge-manage.ts); sending now and updating do what the person agreed to.
    'connectWeb', 'syncWeb', 'openWeb', 'foldersWeb', 'chooseKnowledge', 'updateKnowledge'] },
  role: { asks: [], inside: [], free: ['save', 'handoff', 'copy', 'terminal', 'usage', 'run', 'stop'] },
  board: { asks: ['move', 'teamRequest', 'teamStage', 'teamSync', 'approveAll'], inside: [], free: ['ready', 'open', 'watch', 'unwatch', 'teamSettings'] }
};

/** A run that was merged with its checks passed: the only kind that becomes a template. */
const delivered = {
  id: 'r2', request: 'Add a page', status: 'done', time: 1, steps: [{ role: 'Implement', brief: 'Build it', kind: 'claude', accountId: 'a', status: 'done', ended: 10, tests: '' }],
  trees: [{ target: '.', branch: 'xdev/squad/r2', base: 'b', commit: 'c0ffee', merged: 100 }], verify: { started: 50, time: 60, checks: [{ repo: '.', command: 'npm test', ok: true, code: 0, ms: 5, output: '' }] }
};
const run = { id: 'r1', request: 'Add a page', status: 'active', trees: [{ target: 'api', branch: 'xdev/squad/r1' }], steps: [] };
/** Lead's plan that waits for the person, as the project keeps it. */
const plan = { id: 'p1', request: 'Add a page', time: 1, jobs: ['Implement', 'Review'].map(role => ({ role, brief: `${role} it`, profile: 'one', kind: 'claude', accountId: 'claude:one', revision: 'r' })) };

/**
 * A controller whose parts record what they are asked to change: `did` holds the changes, `host.calls` the questions. `answers` are the
 * person's; without one every question is dismissed.
 */
function open(t, { answers = {}, chat = {}, members = {}, files, settings } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'xdev-ask-'));
  const folder = join(root, 'app');
  mkdirSync(folder);
  for (const [name, text] of Object.entries(files ?? {})) writeFileSync(join(folder, name), text);
  const host = stubHost({ dataFolder: join(root, 'data'), projectFolder: join(root, 'data', 'project'), folders: [{ name: 'app', path: folder }], answers, state: { 'squadChat.v1': { entries: [], runs: [], plan } }, settings });
  const did = [];
  const surface = { squadVisible: () => false, postSquad() {}, boardOpen: () => false, boardVisible: () => false, postBoard() {}, openBoard() {}, reveal: async () => {}, manageMcp: async () => {}, extraState: () => ({}) };
  const profiles = { list: async provider => (provider && provider !== 'claude' ? [] : [{ provider: 'claude', id: 'one', configDir: join(root, 'account') }]) };
  let mcp;
  const controller = new SquadController(host, { read: async () => ({ accounts: [] }) }, profiles, surface, { mcp: () => mcp?.control });
  mcp = createXdevMcp(host, controller.teamChat, { read: async () => ({ accounts: [] }) }, profiles, { version: '0', settingSchemas: {}, tokenKey: 'token', showWaiting() {} });
  t.after(() => { mcp.dispose(); controller.dispose(); rmSync(root, { recursive: true, force: true, maxRetries: 5 }); });
  /** Stands for what makes a change: it is noted, and answers like the real one where the caller reads the answer. */
  const change = name => async (...args) => { did.push([name, ...args]); return { name: 'saved', finished: Promise.resolve() }; };
  const { update } = host.settings, { store } = host.secrets;
  host.settings.update = async (...args) => { did.push(['settings.update', ...args]); return update(...args); };
  host.secrets.store = async (...args) => { did.push(['secrets.store', args[0]]); return store(...args); };
  for (const name of ['approve', 'deleteChat', 'discardFile', 'combine', 'finish', 'removeRun', 'saveTemplate', 'approveStage', 'resetWorkflow', 'cleanRun']) controller.teamChat[name] = change(name);
  Object.assign(controller.teamChat, {
    servicesThatCannotStop: async () => [], changes: async () => [], runTree: () => ({ record: run, tree: run.trees[0] }), combinable: () => [run, run], ...chat
  });
  controller.requireRun = () => run;
  controller.syncProfiles = async () => { did.push(['syncProfiles']); return 1; };
  const own = { host, did, change, controller, folder, answers };
  Object.assign(controller, typeof members === 'function' ? members(own) : members);
  return { ...own, questions: () => host.calls.filter(([port, member, , , options]) => port === 'ui' && (['pick', 'pickMany', 'input', 'pickFile'].includes(member) || (member === 'notify' && options?.modal))) };
}

const delivery = name => ({ did }) => ({ [name]: async () => ({ title: 'Deliver?', detail: '', label: 'Yes', apply: async () => { did.push(['delivered']); return { summary: 'Done', links: [] }; } }) });
const pushMembers = own => ({ ...delivery('pushPlan')(own), pushTargets: async () => ({ plans: [{ target: 'main', tree: run.trees[0] }], differ: false, mergeRequests: true }) });
const team = ({ change }) => ({
  team: {
    sync: change('team.sync'), request: change('team.request'), publishSoon() {}, dispose() {},
    view: () => ({ columns: [{ cards: [{ id: 't1', request: 'approvePlan', owner: 'Sam', member: 'sam' }] }] }),
    docOf: () => ({ member: { id: 'sam', name: 'Sam' }, plan: { tasks: [] }, workflow: { stage: 'Design', draft: 'x' } })
  }
});
/** A check command in the settings of the project, with the agreement to it that a daemon or a window keeps; `agreed` agrees to it first. */
const projectCommands = agreed => async ({ host, did, controller: { teamChat } }) => {
  await host.settings.update('xdevAi.sdlc.verifyCommands', ['npm test'], 'workspace');
  createCommandAgreement(host, teamChat, { record: (_by, action) => { did.push([action]); } });
  if (!agreed) return;
  const [item] = await teamChat.commandAgreement.pending();
  await teamChat.commandAgreement.agree(item.commands, item.repo, item.terms, 'user');
};
/** What each message that asks changes after a yes. `yes` are the answers that agree; a function gets the options of the question. */
const agree = (_level, _text, options) => options?.buttons?.[0];
const cases = {
  squadChat: {
    approve: { message: { id: 'p1' }, does: 'approve' },
    deleteChat: { message: { id: 'c1' }, does: 'deleteChat' },
    runDiscard: { message: { id: 'r1', file: 'a.ts' }, does: 'discardFile' },
    runPush: { message: { id: 'r1' }, yes: { notify: agree, input: options => options.value }, members: pushMembers, does: 'delivered' },
    runDeploy: { message: { id: 'r1' }, members: delivery('deployPlan'), does: 'delivered' },
    runMerge: { message: { id: 'r1' }, members: delivery('mergePlan'), does: 'delivered' },
    runCombine: { message: { id: 'r1' }, does: 'combine' },
    runFinish: { message: { id: 'r1' }, does: 'finish' },
    runRemove: { message: { id: 'r1' }, does: 'removeRun' },
    runSaveTemplate: { message: { id: 'r1' }, yes: { input: () => 'A name' }, members: { requireRun: () => delivered }, does: 'saveTemplate' }
  },
  workspace: {
    override: { message: { id: 'w1', step: 0 }, does: 'approveStage' },
    // Turning it off asks nothing: squad-auto-switch.test.cjs.
    autoApprove: { message: { on: true }, yes: { pick: items => items[0], notify: agree }, does: 'settings.update' },
    reset: { message: { id: 'w1' }, does: 'resetWorkflow' },
    saveSkill: { message: { name: 'Review', description: 'How to review', instructions: 'Look.', enabled: true }, does: 'syncProfiles', refusal: /The skill was not saved/ },
    removeSkill: { message: {}, before: async ({ controller }) => { await controller.teamChat.customizations.saveSkill({ name: 'Old', description: 'Old skill', instructions: 'x', enabled: true }); return { id: controller.teamChat.customizations.read().skills[0].id }; }, does: 'syncProfiles' },
    syncFolder: { message: {}, yes: ({ folder }) => ({ pickFile: () => folder }), does: 'settings.update' },
    syncProfiles: { message: {}, does: 'syncProfiles' },
    // A note that is only in the editor's storage; one in the project folder is a file of the repository.
    removeMemory: { message: { id: 'n1' }, before: async ({ controller, change }) => { Object.assign(controller.teamChat.memory, { localState: () => [{ id: 'n1', text: 'A note' }], removeLocal: change('removeLocal') }); }, does: 'removeLocal' },
    removeArtifact: { message: { id: 'a1' }, members: ({ change }) => ({ requireArtifacts: () => ({ read: async () => ({ id: 'a1', name: 'A', author: 'You' }), remove: change('artifact.remove') }) }), does: 'artifact.remove' },
    addArtifact: { message: {}, files: { 'note.md': '# Note' }, yes: ({ folder }) => ({ pickFile: () => join(folder, 'note.md') }), members: ({ change }) => ({ requireArtifacts: () => ({ save: change('artifact.save') }) }), does: 'artifact.save' }
  },
  mcp: {
    setup: { message: {}, yes: { pick: items => items.find(({ label }) => label === 'Read only') }, does: 'settings.update' },
    set: { message: { key: 'squadControl', value: 'run' }, does: 'settings.update', refusal: /Not changed/ },
    rotate: { message: {}, does: 'secrets.store' }
  },
  project: {
    saveSetting: { message: { key: 'xdevAi.squad.baseBranch', value: 'main' }, does: 'settings.update', refusal: /Not saved/ },
    applyPreset: { message: {}, members: { setupPresetChanges: async () => ({ intro: 'x', changes: [{ key: 'xdevAi.squad.baseBranch', label: 'Base', from: '', to: 'main' }] }) }, does: 'settings.update' },
    addMcp: { message: {}, files: { '.mcp.json': JSON.stringify({ mcpServers: { db: { command: 'db' } } }) }, yes: { pick: items => items[0], input: () => 'query', pickMany: items => items.slice(0, 1) }, does: 'settings.update' },
    reviewCommands: { message: {}, before: projectCommands(false), does: 'commands_agree' },
    withdrawCommands: { message: {}, before: projectCommands(true), does: 'commands_withdraw' },
    disconnectWeb: { message: {}, before: async ({ host, change }) => { host.commands.observe = change('observe'); }, does: 'observe' },
    removeMcp: { message: { name: 'db' }, members: ({ change }) => ({ projectMcpGrants: () => ({}), removeMcpGrant: change('settings.mcp') }), does: 'settings.mcp' },
    cleanStorage: {
      message: {}, yes: { pickMany: items => items, notify: agree }, does: 'cleanRun',
      members: {
        async checkStorage() { this.storage = { time: 1, runs: [{ id: 'r9', title: 'Old', bytes: 1, disposable: true, settled: 1 }], leftovers: [], transcripts: { bytes: 0, keptBytes: 0, paths: [] }, stateBytes: 0 }; }
      }
    }
  },
  board: {
    move: { message: { id: 'plan:p1:0', to: 'running' }, does: 'approve' },
    teamRequest: { message: { id: 't1' }, members: team, does: 'team.request' },
    teamStage: { message: { member: 'sam' }, members: team, does: 'team.request' },
    teamSync: { message: {}, members: team, does: 'team.sync' },
    approveAll: { message: {}, settings: { 'xdevAi.squad.approveAllKinds': ['plan'] }, does: 'approve' }
  }
};

/** The labels of the switches of src/squad-messages.ts: what the core answers, by the type of the message. */
function answered() {
  const source = readFileSync(join(__dirname, '..', 'src', 'squad-messages.ts'), 'utf8').replace(/\r\n/g, '\n');
  const between = (from, to) => { const start = source.indexOf(from); assert.ok(start >= 0, from); return source.slice(start, source.indexOf(to, start + from.length)); };
  const labels = (text, depth) => [...text.matchAll(new RegExp(`^ {${depth}}case '(\\w+)'`, 'gm'))].map(match => match[1]);
  const view = between('export async function receiveViewMessage(', '\n}\n');
  const part = (from, to) => { const start = view.indexOf(from); assert.ok(start >= 0, from); return view.slice(start, to ? view.indexOf(to, start) : undefined); };
  return {
    mcp: labels(part("message.type === 'mcp'", "message.type === 'project'"), 6),
    project: labels(part("message.type === 'project'", "message.type === 'squadChat'"), 6),
    squadChat: labels(part("message.type === 'squadChat'", "message.type === 'assignAll'"), 6),
    role: labels(part('switch (message.type)'), 4),
    workspace: labels(between('async function updateWorkflowOrCustomizations(', '\n}\n'), 4)
  };
}

test('every message of the views is in the table, once', () => {
  const known = Object.fromEntries(Object.entries(table).map(([type, kinds]) => [type, Object.values(kinds).flat()]));
  for (const [type, actions] of Object.entries(answered())) assert.deepEqual([...actions].sort(), [...known[type]].sort(), type);
  const { viewMessageTypes } = require('../dist/daemon/web/view-messages.js');
  assert.deepEqual([...known.board].sort(), [...viewMessageTypes.board].sort());
  // `ready` and `assignAll` of the Squad view change nothing but what is shown and the seats of the roles.
  assert.deepEqual([...viewMessageTypes.squad].sort(), ['ready', 'assignAll', 'workspace', 'mcp', 'project', 'squadChat', ...known.role].sort());
});

test('every message that asks has a case here', () => {
  for (const [type, { asks }] of Object.entries(table)) assert.deepEqual(Object.keys(cases[type] ?? {}).sort(), [...asks].sort(), type);
});

for (const [type, actions] of Object.entries(cases)) {
  for (const [action, { message, yes = { notify: agree }, before, does, refusal, ...parts }] of Object.entries(actions)) {
    const send = async own => {
      const extra = await before?.(own);
      own.did.length = 0;
      const whole = { ...message, ...extra, ...(type === 'board' ? { type: action } : { type, action }) };
      const replies = [];
      const settled = type === 'board' ? receiveBoardMessage(own.controller, reply => replies.push(reply), whole) : receiveViewMessage(own.controller, whole);
      return { error: await settled.then(() => undefined, error => error), replies };
    };
    test(`${type} ${action}: nothing happens without a yes, and it happens after one`, { timeout: 30_000 }, async t => {
      const no = open(t, parts);
      const { error, replies } = await send(no);
      assert.ok(no.questions().length, 'a question was shown');
      assert.deepEqual(no.did, [], 'a question that is dismissed changes nothing');
      if (refusal) assert.match(String(error?.message), refusal); else assert.equal(error, undefined);
      assert.equal(replies.find(reply => reply.error), undefined);

      const agreed = open(t, parts);
      Object.assign(agreed.answers, typeof yes === 'function' ? yes(agreed) : yes);
      const result = await send(agreed);
      assert.equal(result.error, undefined);
      assert.equal(result.replies.find(reply => reply.error), undefined);
      assert.ok(agreed.did.some(([name]) => name === does), `${does} in ${JSON.stringify(agreed.did.map(([name]) => name))}`);
    });
  }
}

test('the question about a plan says who approves its steps, as the message that asks for it does', async t => {
  for (const [approver, text] of [['human', /You start each step yourself\.$/], ['ai+human', /An AI reviews each step/], ['ai', /An AI approves each step, and the next one then starts without you\.$/]]) {
    const own = open(t, {});
    await receiveViewMessage(own.controller, { type: 'squadChat', action: 'approve', id: 'p1', approver });
    assert.match(own.host.asked('notify')[0][2].detail, text);
  }
});

test('the run keeps whether the person named the approver of its plan', async t => {
  for (const approver of ['ai', undefined]) {
    const own = open(t, {});
    own.host.ui.notify = async (level, title, options) => options?.buttons?.[0];
    await receiveViewMessage(own.controller, { type: 'squadChat', action: 'approve', id: 'p1', approver });
    const [, , , by, , origin] = own.did.find(([name]) => name === 'approve');
    assert.deepEqual([by, origin?.chosen], approver ? ['ai', true] : ['human', undefined]);
  }
});
