// What the messages of the Squad view and the board do, over a Host (src/squad-messages.ts): the daemon's page sends the same ones.
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { stubHost } = require('./stub-host.cjs');
const { moveMemoryNotes, receiveBoardMessage, receiveViewMessage } = require('../dist/squad-messages.js');
const { squadSettings } = require('../dist/squad-settings.js');
const { leaveRunningLabel } = require('../dist/command-agreement.js');

/** A view over a stub host; `chat` and `view` are the members a test looks at, and every call to them is kept in `did`. */
function open({ answers, chat = {}, view = {}, mcp, ...options } = {}) {
  const host = stubHost({ answers, ...options });
  const did = [];
  const kept = (target, name) => (...args) => { did.push([name, ...args]); return target[name]?.(...args); };
  const recording = target => new Proxy(target, { get: (own, name) => (typeof own[name] === 'function' || own[name] === undefined ? kept(own, name) : own[name]) });
  const it = { host, settings: squadSettings(host), mcp: () => mcp, teamChat: recording(chat), store: { seat: () => ({ account: 'claude:one', brief: 'Build it' }) },
    profiles: { list: async () => [{ provider: 'claude', configDir: '/profiles/one' }] }, running: new Map(), errors: new Map(), ...view };
  return { host, did, send: message => receiveViewMessage(it, message), board: (message, post) => receiveBoardMessage(it, post, message) };
}
const run = { id: 'r1', request: 'Add a page', status: 'active', trees: [{ target: 'api', branch: 'xdev/squad/r1', pushed: true }, { target: 'web', branch: 'xdev/squad/r1' }] };

test('Stop says so when the work is in another window, where it has to be pressed', async () => {
  for (const type of ['workspace', 'squadChat']) {
    const other = open({ chat: { snapshot: () => ({ remote: true, workflow: undefined }) } });
    await assert.rejects(async () => other.send({ type, action: 'stop' }), /in another window.*Press Stop there/, type);
    const here = open({ chat: { snapshot: () => ({ remote: false, workflow: undefined }) } });
    await here.send({ type, action: 'stop' });
    assert.ok(here.did.some(([name]) => name === 'cancel'), type);
  }
});

test('deleting a chat happens only on Delete', async () => {
  for (const [answer, calls] of [[undefined, []], ['Delete', [['deleteChat', 'c1']]]]) {
    const { host, did, send } = open({ answers: { notify: answer } });
    await send({ type: 'squadChat', action: 'deleteChat', id: 'c1' });
    assert.deepEqual(did, calls);
    assert.deepEqual(host.asked('notify'), [['warning', 'Delete this chat? Its worker runs are kept.', { modal: true, buttons: ['Delete'] }]]);
  }
});

test('Remove names the worktrees, and leaves a service running only on the button that says so', async () => {
  const chat = { servicesThatCannotStop: async () => ['api'] };
  const ask = async answer => {
    const opened = open({ answers: { notify: answer }, chat, view: { requireRun: () => run } });
    await opened.send({ type: 'squadChat', action: 'runRemove', id: 'r1' });
    return opened;
  };
  const no = await ask(undefined);
  const [[level, text, options]] = no.host.asked('notify');
  assert.deepEqual([level, text, options.modal, options.buttons], ['warning', 'Remove the 2 worktrees and local branch xdev/squad/r1?', true, ['Remove worktrees', leaveRunningLabel]]);
  assert.match(options.detail, /Unmerged local changes on this branch are deleted\. Branches already pushed stay on the remote\.\n\n/);
  const removed = ({ did }) => did.filter(([name]) => name === 'removeRun');
  assert.deepEqual(removed(no), []);
  assert.deepEqual(removed(await ask('Remove worktrees')), [['removeRun', 'r1']]);
  assert.deepEqual(removed(await ask(leaveRunningLabel)), [['removeRun', 'r1', { leaveServices: ['api'] }]]);
});

test('Discard changes says what happens to the file, and that a finished run gets a commit', async () => {
  const chat = status => ({ runTree: () => ({ record: { id: 'r1', status }, tree: run.trees[0] }), changes: async () => [] });
  const send = async (status, answer) => {
    const opened = open({ answers: { notify: answer }, chat: chat(status) });
    const result = await opened.send({ type: 'squadChat', action: 'runDiscard', id: 'r1', file: 'a.ts', repo: 'api' });
    return { ...opened, result, detail: opened.host.asked('notify')[0][2].detail };
  };
  assert.equal((await send('active')).detail, 'The file goes back to how it was before the run on xdev/squad/r1.');
  const done = await send('done', 'Discard changes');
  assert.equal(done.detail, 'The file goes back to how it was before the run on xdev/squad/r1. A new local commit records this.');
  assert.deepEqual(done.result, { id: 'r1', files: [] });
  assert.ok(done.did.some(([name, ...args]) => name === 'discardFile' && args.join() === 'r1,a.ts,api'));
});

test('what another part of the host does is asked of its commands, never by an id', async () => {
  const { host, send } = open({ chat: { runTree: () => ({ tree: { pushed: { url: 'https://git.example/mr/1' } } }) }, view: { pickTree: async () => ({ path: '/work/tree' }) } });
  await send({ type: 'project', action: 'editSettings' });
  await send({ type: 'squadChat', action: 'settings' });
  await send({ type: 'squadChat', action: 'addProfile' });
  await send({ type: 'squadChat', action: 'runOpen', id: 'r1' });
  await send({ type: 'squadChat', action: 'knowledge', command: 'update' });
  await send({ type: 'squadChat', action: 'knowledge', command: 'rm' });
  await send({ type: 'terminal', role: 'Lead' });
  await send({ type: 'usage', role: 'Lead' });
  assert.deepEqual(host.calls.filter(([port]) => port === 'commands').map(call => call.slice(1)), [
    ['openSettings', { file: 'workspace' }], ['openSettings', { query: 'xdevAi.squad' }], ['addAccount'], ['openFolder', '/work/tree'], ['knowledge', 'update'],
    ['openTerminal', 'claude:one'], ['checkUsage', 'claude:one']
  ]);
  await send({ type: 'squadChat', action: 'runLink', id: 'r1' });
  assert.deepEqual(host.asked('openExternal'), [['https://git.example/mr/1']]);
  await send({ type: 'copy', role: 'Lead' });
  assert.deepEqual(host.asked('copy'), [['Build it']]);
});

test('the MCP tab acts on the control of this project, and says when there is none', async () => {
  const called = [];
  const mcp = { rotateToken: async () => { called.push('rotate'); }, restart: async () => { called.push('restart'); } };
  const { host, send } = open({ mcp });
  await send({ type: 'mcp', action: 'rotate' });
  await send({ type: 'mcp', action: 'restart' });
  await send({ type: 'mcp', action: 'audit' });
  assert.deepEqual(called, ['rotate', 'restart']);
  assert.deepEqual(host.asked('showAuditLog'), [[]]);
  await assert.rejects(open().send({ type: 'mcp', action: 'start' }), /xDev AI MCP is not available/);
});

test('Manage MCP belongs to the view, and the customizations page to a host that has one', async () => {
  let managed = 0;
  const { host, send } = open({ view: { manageMcp: async () => { managed++; } } });
  await send({ type: 'workspace', action: 'manageMcp' });
  assert.equal(managed, 1);
  await assert.rejects(send({ type: 'workspace', action: 'nativeTools' }), /Open Chat: Open Customizations in a supported VS Code session\./);
  const pages = [];
  host.commands.nativeCustomizations = async page => { pages.push(page); return page === 'skills'; };
  await send({ type: 'workspace', action: 'nativeSkills' });
  await assert.rejects(send({ type: 'workspace', action: 'nativeTools' }), /supported VS Code session/);
  assert.deepEqual(pages, ['skills', 'tools']);
});

test('a template is saved under the two answers, and nothing is saved when one is missing', async () => {
  const delivered = { ...run, status: 'done' };
  const { templateRefusal } = require('../dist/squad-templates.js');
  const refusal = templateRefusal(delivered);
  assert.ok(refusal, 'a run that is not delivered is refused before anything is asked');
  const { host, send } = open({ view: { requireRun: () => delivered } });
  await assert.rejects(send({ type: 'squadChat', action: 'runSaveTemplate', id: 'r1' }), error => error.message === refusal);
  assert.deepEqual(host.asked('input'), []);
});

test('a file that is added as an artifact is the one the person picked', async t => {
  const folder = mkdtempSync(join(tmpdir(), 'xdev-messages-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const file = join(folder, 'notes.md'), binary = join(folder, 'x.bin');
  writeFileSync(file, '# Ghi chú\n');
  writeFileSync(binary, Buffer.from([0xff, 0xfe, 0x00]));
  const saved = [];
  const add = async pickFile => {
    const opened = open({ answers: { pickFile }, view: { requireArtifacts: () => ({ save: async (...args) => { saved.push(args); } }) } });
    await opened.send({ type: 'workspace', action: 'addArtifact' });
    return opened;
  };
  const { host } = await add(file);
  assert.deepEqual(saved, [[{ name: 'notes.md', kind: 'markdown', content: '# Ghi chú\n' }, 'You']]);
  assert.equal(host.asked('pickFile')[0][0].openLabel, 'Add as Artifact');
  await add(undefined);
  assert.equal(saved.length, 1, 'cancelled');
  await assert.rejects(add(binary), 'a file that is not text');
});

test('moving the memory notes tells what happened through the host', async () => {
  const host = stubHost();
  const result = await moveMemoryNotes({ memory: { move: async ids => ({ moved: ids.length, refused: [], skipped: 0 }) } }, host.ui, ['a', 'b']);
  assert.equal(result.moved, 2);
  assert.deepEqual(host.asked('notify'), [['info', 'Moved 2 notes']]);
});

test('the board answers through the function it is given, and opens its settings by the host', async () => {
  const posted = [];
  const { host, board } = open({ view: { postBoard() {}, moveCard: async (id, to) => `${id} to ${to}`, approveAll: async () => { throw new Error('Not now.'); } } });
  await board({ type: 'move', id: 't1', to: 'done' }, message => posted.push(message));
  await board({ type: 'approveAll' }, message => posted.push(message));
  await board({ type: 'teamSettings' }, message => posted.push(message));
  assert.deepEqual(posted, [{ type: 'moved', text: 't1 to done' }, { type: 'moved', error: 'Not now.' }]);
  assert.deepEqual(host.asked('openSettings'), [[{ query: 'xdevAi.squad.team' }]]);
});
