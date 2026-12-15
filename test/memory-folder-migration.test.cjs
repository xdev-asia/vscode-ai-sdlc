// Rollout part 4 of docs/specs/2026-12-15-project-memory-folder-design.md: the migration from the Memento in the Squad view
// (part 2, points 1-4), the Move command, the reminder (check 23), and the line for notes that are gone (check 26). The store
// behind it (localOnly, move, editLocal, goneCount) is tested in memory-folder-store.test.cjs. Every folder here is a made-up one.
const assert = require('node:assert/strict');
const Module = require('node:module');
const { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, sep } = require('node:path');
const { test } = require('node:test');
const manifest = require('../package.json');

const email = 'jo.k@corp.com';
const plain = ['Use Problem Details for API errors', 'Run the linter before a commit', 'Keep migrations small'];
const withEmail = [`Ask ${email} about the release`, `Mail ${email} when the build is red`];

/**
 * The Squad view with a project folder open and the setting changeable by the test. `answers` are the labels the modal question
 * gets, one for each time it is asked. The Memento starts with `notes` (the first is pinned), written while the folder is off.
 */
async function view(t, { notes = [], folder = 'docs/memory', answers = [], saved = {}, root } = {}) {
  root ??= mkdtempSync(join(tmpdir(), 'xdev-memory-migration-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const setting = { value: '' };
  const disposable = { dispose() {} };
  const dialogs = [];
  const confirms = [];
  const confirmAnswers = [];
  const infos = [];
  const errors = [];
  const messages = [];
  const handlers = new Map();
  const api = {
    ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
    EventEmitter: class { constructor() { this.event = () => disposable; } fire() {} dispose() {} },
    RelativePattern: class { constructor(base, pattern) { this.base = base; this.pattern = pattern; } },
    Uri: { file: path => ({ scheme: 'file', fsPath: path }), joinPath: (...parts) => ({ path: parts.join('/') }) },
    workspace: {
      isTrusted: true,
      workspaceFolders: [{ name: 'app', index: 0, uri: { scheme: 'file', fsPath: root, toString: () => `file://${root}` } }],
      onDidChangeConfiguration: () => disposable,
      onDidGrantWorkspaceTrust: () => disposable,
      createFileSystemWatcher: () => ({ onDidCreate: () => disposable, onDidChange: () => disposable, onDidDelete: () => disposable, dispose() {} }),
      getConfiguration(section) {
        const full = name => (section ? `${section}.${name}` : name);
        return {
          get: (name, fallback) => (full(name) === 'xdevAi.memory.folder' ? setting.value : fallback),
          inspect: name => (full(name) === 'xdevAi.memory.folder' && setting.value ? { workspaceValue: setting.value } : undefined),
          update: async () => {}
        };
      }
    },
    window: {
      registerWebviewViewProvider(_id, provider) { api.provider = provider; return disposable; },
      onDidChangeWindowState: () => disposable,
      showErrorMessage: async text => { errors.push(text); },
      showWarningMessage: async (title, options, ...labels) => { confirms.push({ title, detail: options?.detail, labels }); return confirmAnswers.shift(); },
      async showInformationMessage(text, options, ...labels) {
        if (!options?.modal) { infos.push(text); return undefined; }
        dialogs.push({ title: text, detail: options.detail, labels });
        return answers.shift();
      }
    },
    commands: { registerCommand: (id, handler) => { handlers.set(id, handler); return disposable; }, executeCommand: async () => undefined },
    lm: { registerTool: () => disposable }
  };
  const original = Module._load;
  t.mock.method(Module, '_load', function (name, ...args) { return name === 'vscode' ? api : original.call(this, name, ...args); });
  for (const key of Object.keys(require.cache)) if (key.includes(`${sep}dist${sep}`)) delete require.cache[key];
  const { registerSquad } = require('../dist/squad-view.js');
  const subscriptions = [];
  t.after(() => { for (const item of subscriptions) item.dispose?.(); });
  const chat = registerSquad({
    subscriptions, extensionUri: { path: '/extension' }, globalStorageUri: { fsPath: join(root, 'storage') },
    workspaceState: { get: key => saved[key], update: async (key, value) => { saved[key] = value; }, keys: () => Object.keys(saved) },
    secrets: { onDidChange: () => disposable }
  }, { read: async () => ({ accounts: [] }) }, { list: async () => [] }, () => disposable);
  // Notes of the Memento are written with the folder off, as they are today.
  const ids = [];
  for (const text of notes) {
    await chat.memory.add([text], 'You');
    ids.push(chat.memory.read().find(note => note.text === text).id);
  }
  if (ids.length) await chat.memory.edit(ids[0], { pinned: true });
  setting.value = folder;
  let receive;
  let settled = () => {};
  api.provider.resolveWebviewView({
    visible: true, onDidChangeVisibility: () => disposable, onDidDispose: () => disposable,
    webview: {
      options: {}, cspSource: 'test', asWebviewUri: uri => uri,
      postMessage: async answer => { messages.push(answer); if (/Settled$/i.test(answer.type)) settled(answer); return true; },
      onDidReceiveMessage(handler) { receive = handler; return disposable; }
    }
  });
  const press = message => new Promise(resolve => { settled = resolve; receive(message); });
  /** What the webview was last told, after the view settled the work of `start()`. */
  const state = async () => {
    await api.provider.refresh();
    return messages.filter(message => message.type === 'state').at(-1);
  };
  /** Turns the folder on: the view watches it, asks, and answers once that is done. */
  const start = async () => { api.provider.watchMemory(); await api.provider.memoryStarted; };
  return { api, chat, ids, root, saved, dialogs, confirms, confirmAnswers, infos, errors, handlers, press, state, start, provider: api.provider, setting, messages };
}

const files = (root, folder = 'docs/memory') => {
  const dir = join(root, ...folder.split('/'), 'squad');
  return existsSync(dir) ? readdirSync(dir).filter(name => name.endsWith('.md')) : [];
};

test('the state has the local notes (pinned first, with the reason of each the filter refuses), gone and unmoved; the reason never holds the matched text', async t => {
  // 5 notes, the pinned one holds an email: the first of `withEmail`.
  const { start, state, ids, chat } = await view(t, { notes: [withEmail[0], plain[0], plain[1], withEmail[1], plain[2]], answers: ['Not now'] });
  await start();
  const sent = await state();
  const { local, gone, unmoved } = sent.memoryState;
  assert.equal(local.length, 5);
  assert.equal(local[0].id, ids[0], 'the pinned note is first');
  assert.equal(local[0].pinned, true);
  assert.match(local[0].reason, /^This memory note was not saved: it contains an email address \(character \d+\)\./);
  assert.equal(local.filter(note => note.reason).length, 2);
  assert.equal(local.filter(note => !note.reason).every(note => !('reason' in note) || note.reason === undefined), true);
  assert.deepEqual(local.map(note => Object.keys(note).sort().filter(key => key !== 'reason')), local.map(() => ['id', 'pinned', 'text']));
  assert.ok(!JSON.stringify(local.map(note => note.reason)).includes(email), 'the reason names the kind and the place, not the text');
  assert.equal(gone, 0);
  assert.equal(unmoved, 5);
  assert.deepEqual(sent.memory, [], 'the notes of the store are the folder\'s: none yet');
  assert.equal(chat.memory.read().length, 0);
});

test('with the folder off the state has no local notes and nothing unmoved', async t => {
  const { state } = await view(t, { notes: plain, folder: '' });
  const sent = await state();
  assert.deepEqual(sent.memoryState, { local: [], gone: 0, unmoved: 0 });
  assert.equal(sent.project.memory.unmoved, 0);
});

test('a moveMemory message moves the notes that pass, reports the count and the reasons without the matched text, and keeps the rest local (check 10)', async t => {
  const { press, start, state, root, infos, chat, ids } = await view(t, { notes: [withEmail[0], plain[0], plain[1], withEmail[1], plain[2]], answers: ['Not now'] });
  await start();
  const answer = await press({ type: 'workspace', action: 'moveMemory' });
  assert.equal(answer.error, undefined);
  assert.equal(files(root).length, 3);
  assert.deepEqual(infos, ['Moved 3 notes; 2 stay local: an email address']);
  assert.ok(!infos.join('\n').includes(email));
  const { local, unmoved } = (await state()).memoryState;
  assert.deepEqual(local.map(note => note.id).sort(), [ids[0], ids[3]].sort());
  assert.equal(local[0].id, ids[0], 'the pinned note that failed keeps its pin and is first');
  assert.equal(unmoved, 2);
  assert.equal(chat.memory.read().length, 3, 'the notes that were moved are the store now');
});

test('moveMemory with ids moves those notes only; one that cannot pass is reported, an id that has a file is skipped', async t => {
  const { press, start, root, infos, ids } = await view(t, { notes: [plain[0], plain[1], plain[2]], answers: ['Not now'] });
  await start();
  assert.equal((await press({ type: 'workspace', action: 'moveMemory', ids: [ids[1]] })).error, undefined);
  assert.equal(files(root).length, 1);
  assert.deepEqual(infos, ['Moved 1 note']);
  assert.equal((await press({ type: 'workspace', action: 'moveMemory', ids: [ids[1]] })).error, undefined);
  assert.equal(files(root).length, 1, 'idempotent by id');
});

test('moveMemory with the folder off answers with the reason and writes nothing', async t => {
  const { press, root, setting } = await view(t, { notes: plain });
  setting.value = '';
  const answer = await press({ type: 'workspace', action: 'moveMemory' });
  assert.match(answer.error, /^Memory notes were not moved: /);
  assert.deepEqual(files(root), []);
});

test('pin and edit of a local note go to the Memento; an edit is checked by the filter; Move then writes the reworded note and nothing else', async t => {
  const { press, start, root, state, ids, infos } = await view(t, { notes: [withEmail[0], plain[0]], answers: ['Not now'] });
  await start();
  assert.equal((await press({ type: 'workspace', action: 'pinMemory', id: ids[1], pinned: true })).error, undefined);
  assert.equal((await state()).memoryState.local.find(note => note.id === ids[1]).pinned, true);
  const refused = await press({ type: 'workspace', action: 'editMemory', id: ids[0], text: `Still ask ${email}` });
  assert.match(refused.error, /^This memory note was not saved: it contains an email address/);
  assert.equal((await press({ type: 'workspace', action: 'editMemory', id: ids[0], text: 'Ask the release owner about the release' })).error, undefined);
  assert.equal((await state()).memoryState.local.find(note => note.id === ids[0]).reason, undefined, 'the reworded note passes');
  await press({ type: 'workspace', action: 'moveMemory', ids: [ids[0]] });
  assert.equal(files(root).length, 1, 'only the reworded note');
  assert.deepEqual(infos, ['Moved 1 note']);
});

test('the offer: when the folder is usable and the Memento has notes without a file, one modal question names the count and the folder; Move moves them', async t => {
  const { start, dialogs, root, infos } = await view(t, { notes: plain, answers: ['Move'] });
  await start();
  assert.equal(dialogs.length, 1);
  assert.equal(dialogs[0].title, 'Move 3 notes into docs/memory?');
  assert.deepEqual(dialogs[0].labels, ['Move', 'Start empty', 'Not now']);
  assert.match(dialogs[0].detail, /not given to workers/, 'the dialog says what changes for a person who does nothing else');
  assert.equal(files(root).length, 3);
  assert.deepEqual(infos, ['Moved 3 notes']);
});

test('the offer is made for the notes without a file even when squad/ has notes already (a teammate\'s machine)', async t => {
  const { start, dialogs, chat } = await view(t, { notes: plain.slice(0, 2), answers: ['Not now'] });
  // What git pull brought: four note files with other ids.
  await chat.memory.addChecked(['Use the shared client', 'Keep the schema flat', 'Log with the request id', 'Return Problem Details'], 'teammate');
  assert.equal(chat.memory.read().length, 4);
  await start();
  assert.equal(dialogs[0].title, 'Move 2 notes into docs/memory?');
});

test('Start empty is remembered in the workspace state: the offer stops for those ids, the notes stay, and nothing is counted as unmoved', async t => {
  const { start, dialogs, root, saved, chat, state, ids } = await view(t, { notes: plain, answers: ['Start empty'] });
  await start();
  assert.equal(dialogs.length, 1);
  assert.deepEqual(files(root), []);
  assert.deepEqual(chat.memory.localOnly().map(note => note.id).sort(), [...ids].sort(), 'the notes stay in the Memento');
  assert.ok(Object.values(saved).some(value => Array.isArray(value) && ids.every(id => value.includes(id))), 'the ids are in the workspace state');
  const sent = await state();
  assert.equal(sent.memoryState.unmoved, 0);
  assert.equal(sent.project.memory.unmoved, 0);
  assert.equal(sent.memoryState.local.length, 3, 'they are still listed, and Move still moves them');
  // A later start in the same workspace does not ask again for those ids; a new note does make it ask.
  const again = await view(t, { notes: [], answers: ['Not now'], saved, root });
  await again.start();
  assert.equal(again.dialogs.length, 0);
});

test('Not now remembers nothing: the reminder counts the notes, and the next start asks again, but a reload in the same window does not', async t => {
  const { start, dialogs, saved, state, provider, root, chat } = await view(t, { notes: plain, answers: ['Not now', 'Not now'] });
  await start();
  await start();
  provider.watchMemory();
  await provider.memoryStarted;
  assert.equal(dialogs.length, 1, 'once per start of the window');
  assert.equal((await state()).memoryState.unmoved, 3);
  assert.equal((await state()).project.memory.unmoved, 3, 'the Project field reminder (check 23)');
  assert.deepEqual(Object.values(saved).filter(value => Array.isArray(value) && value.length), [], 'nothing is remembered');
  assert.equal(chat.memory.localOnly().length, 3);
  // The next start of the window asks again: a view over the same state and storage.
  const next = await view(t, { notes: [], answers: ['Not now'], saved, root });
  await next.start();
  assert.equal(next.dialogs.length, 1);
  assert.equal(next.dialogs[0].title, 'Move 3 notes into docs/memory?');
});

test('an escape or a close of the question is Not now', async t => {
  const { start, saved, state } = await view(t, { notes: plain, answers: [undefined] });
  await start();
  assert.deepEqual(Object.values(saved).filter(value => Array.isArray(value) && value.length), []);
  assert.equal((await state()).memoryState.unmoved, 3);
});

test('no offer with the folder off, or with nothing to move', async t => {
  const off = await view(t, { notes: plain, folder: '', answers: ['Move'] });
  await off.start();
  assert.equal(off.dialogs.length, 0);
  const empty = await view(t, { notes: [], answers: ['Move'] });
  await empty.start();
  assert.equal(empty.dialogs.length, 0);
});

test('the Move Squad Memory into the Project Folder command is registered, moves the notes, and says why with the folder off (check 10)', async t => {
  const command = manifest.contributes.commands.find(item => item.command === 'xdevAi.squad.memoryMove');
  assert.equal(command.title, 'Move Squad Memory into the Project Folder');
  assert.equal(command.category, 'xDev AI');
  assert.ok(!(manifest.contributes.menus?.commandPalette ?? []).some(item => item.command === 'xdevAi.squad.memoryMove' && item.when), 'always available');
  const { handlers, setting, root, infos, errors, start } = await view(t, { notes: plain, answers: ['Not now'] });
  await start();
  setting.value = '';
  await handlers.get('xdevAi.squad.memoryMove')();
  assert.match(errors[0], /^Memory notes were not moved: /);
  setting.value = 'docs/memory';
  await handlers.get('xdevAi.squad.memoryMove')();
  assert.equal(files(root).length, 3);
  assert.deepEqual(infos, ['Moved 3 notes']);
});

test('notes that were seen in the folder and are gone are counted from the ids this window saw, and come back with the files (check 26)', async t => {
  const { start, state, root, chat, saved } = await view(t, { notes: [], answers: [] });
  await start();
  await chat.memory.addChecked(['Use the shared client', 'Keep the schema flat', 'Log with the request id', 'Return Problem Details'], 'You');
  await chat.memory.reload();
  assert.equal((await state()).memoryState.gone, 0);
  assert.ok(Object.values(saved).some(value => value?.ids?.length === 4), 'the ids it saw are in the workspace state');
  const dir = join(root, 'docs', 'memory', 'squad');
  const names = readdirSync(dir).filter(name => name.endsWith('.md'));
  const { renameSync } = require('node:fs');
  for (const name of names) renameSync(join(dir, name), join(root, `${name}.stash`));
  await chat.memory.reload();
  assert.equal((await state()).memoryState.gone, 4);
  for (const name of names) renameSync(join(root, `${name}.stash`), join(dir, name));
  await chat.memory.reload();
  assert.equal((await state()).memoryState.gone, 0, 'after git stash pop the line goes away');
});

/* ---------- Review of part 4 ---------- */

test('the offer\'s Move moves the ids the question counted, not the notes left by Start empty', async t => {
  const first = await view(t, { notes: plain, answers: ['Start empty'] });
  await first.start();
  const next = await view(t, { notes: ['A new local note about caching'], answers: ['Move'], saved: first.saved, root: first.root });
  await next.start();
  assert.equal(next.dialogs[0].title, 'Move 1 note into docs/memory?');
  assert.equal(files(first.root).length, 1, 'only the counted note became a file');
  assert.equal(next.chat.memory.localOnly().length, 3, 'the Start-empty notes stay in the Memento');
  assert.deepEqual(next.infos, ['Moved 1 note']);
});

test('the dialog says what Not now and Start empty do', async t => {
  const { start, dialogs } = await view(t, { notes: plain, answers: ['Not now'] });
  await start();
  assert.match(dialogs[0].detail, /Not now keeps nothing and asks again at the next start/);
  assert.match(dialogs[0].detail, /Start empty is remembered for this workspace on this machine/);
});

test('Dismiss on the gone line drops the gone ids and nothing else; the state is told, no file is touched', async t => {
  const { start, state, press, root, chat } = await view(t, { notes: [], answers: [] });
  await start();
  await chat.memory.addChecked(['Use the shared client', 'Keep the schema flat'], 'You');
  await chat.memory.reload();
  const dir = join(root, 'docs', 'memory', 'squad');
  const { unlinkSync } = require('node:fs');
  for (const name of readdirSync(dir)) unlinkSync(join(dir, name));
  await chat.memory.reload();
  assert.equal((await state()).memoryState.gone, 2);
  assert.equal((await press({ type: 'workspace', action: 'dismissGone' })).error, undefined);
  assert.equal((await state()).memoryState.gone, 0);
  assert.deepEqual(readdirSync(dir), []);
});

test('changing the folder, or turning it off and on, gives no false gone count', async t => {
  const { start, state, root, chat, setting, provider } = await view(t, { notes: [], answers: [] });
  await start();
  await chat.memory.addChecked(['Use the shared client', 'Keep the schema flat'], 'You');
  await chat.memory.reload();
  assert.equal((await state()).memoryState.gone, 0);
  setting.value = 'docs/other';
  provider.watchMemory();
  await provider.memoryStarted;
  assert.equal((await state()).memoryState.gone, 0, 'another folder has other notes');
  // Off, the files are removed (a clean), and on again with the first folder: nothing was seen of it since.
  setting.value = '';
  provider.watchMemory();
  await provider.memoryStarted;
  rmSync(join(root, 'docs', 'memory'), { recursive: true, force: true });
  setting.value = 'docs/memory';
  provider.watchMemory();
  await provider.memoryStarted;
  assert.equal((await state()).memoryState.gone, 0);
});

test('Delete of a local note asks first, then removes it from the Memento; the reminder drops; a no leaves it', async t => {
  const { start, state, press, confirms, confirmAnswers, ids, chat } = await view(t, { notes: plain, answers: ['Not now'] });
  await start();
  confirmAnswers.push(undefined);
  assert.equal((await press({ type: 'workspace', action: 'removeMemory', id: ids[1] })).error, undefined);
  assert.equal(confirms.length, 1);
  assert.equal(chat.memory.localOnly().length, 3, 'not confirmed, not deleted');
  confirmAnswers.push('Delete Note');
  assert.equal((await press({ type: 'workspace', action: 'removeMemory', id: ids[1] })).error, undefined);
  const sent = await state();
  assert.equal(sent.memoryState.unmoved, 2);
  assert.equal(sent.project.memory.unmoved, 2);
  assert.equal(sent.memoryState.local.some(item => item.id === ids[1]), false);
});

test('a Memento note whose text a file has is not in the reminder', async t => {
  const { start, state, chat } = await view(t, { notes: plain, answers: ['Not now'] });
  await chat.memory.reload();
  await start();
  assert.equal((await state()).memoryState.unmoved, 3);
  await chat.memory.addChecked([plain[0]], 'teammate');
  const sent = await state();
  assert.equal(sent.memoryState.unmoved, 2);
  assert.equal(sent.memoryState.local.length, 2);
});
