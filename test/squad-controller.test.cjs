// Squad of a project with no VS Code: SquadController over a stub host and a surface that records what it is sent. The daemon shows it so.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { dirname, join } = require('node:path');
const { test } = require('node:test');
const { stubHost } = require('./stub-host.cjs');
const { readSyncFolder, writeSyncFolder } = require('../dist/skill-sync.js');
const { SquadController } = require('../dist/squad-controller.js');

const settle = async (done, what = 'it') => { for (let tries = 0; tries < 500 && !done(); tries++) await new Promise(resolve => setTimeout(resolve, 10)); assert.ok(done(), `${what} did not happen`); };

/** A controller; `run: true` gives it a finished run whose branch is committed in a real repository, and `surface` changes what is shown. */
function open(t, { run = false, visible = true, surface = {}, options = {}, ...given } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'xdev-squad-controller-'));
  const repo = join(root, 'repo');
  const sh = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  mkdirSync(repo);
  const state = {};
  if (run) {
    sh('init', '--quiet', '--initial-branch=main');
    for (const [key, value] of [['user.name', 'Test'], ['user.email', 'test@example.com'], ['commit.gpgsign', 'false']]) sh('config', key, value);
    writeFileSync(join(repo, 'README.md'), 'one\n');
    sh('add', '.'); sh('commit', '--quiet', '-m', 'first');
    const base = sh('rev-parse', 'HEAD');
    sh('checkout', '--quiet', '-b', 'xdev/squad/1');
    writeFileSync(join(repo, 'NEW.md'), 'new\n');
    sh('add', '.'); sh('commit', '--quiet', '-m', 'work of the run');
    const commit = sh('rev-parse', 'HEAD');
    sh('checkout', '--quiet', 'main');
    state['squadChat.v1'] = { entries: [], runs: [{
      id: 'r1', request: 'Add a file', prompt: 'Add a file', time: 1, finished: 2, status: 'done', costUsd: 0, sessions: [],
      steps: [{ role: 'Implement', brief: 'Add NEW.md', profile: 'alex', kind: 'claude', accountId: 'claude:1', revision: 'r', status: 'done', tests: '', ended: 2 }],
      trees: [{ target: '.', repo, path: repo, branch: 'xdev/squad/1', base, source: 'main', commit, files: 1, stat: ' NEW.md | 1 +' }]
    }] };
  }
  const host = stubHost({ dataFolder: join(root, 'data'), projectFolder: join(root, 'data', 'project'), state, ...given });
  const posted = [], board = [], shown = [];
  const view = {
    squadVisible: () => visible, postSquad: message => posted.push(message), boardOpen: () => true, boardVisible: () => true, postBoard: message => board.push(message),
    openBoard: () => shown.push('board'), reveal: async tab => { shown.push(tab); }, manageMcp: async () => { shown.push('mcp menu'); }, extraState: () => ({ only: 'here' }), ...surface
  };
  const controller = new SquadController(host, { read: async () => ({ accounts: [] }) }, { list: async () => [] }, view, options);
  t.after(() => { controller.dispose(); rmSync(root, { recursive: true, force: true, maxRetries: 5 }); });
  const send = async message => {
    const before = posted.length, isReply = item => /Settled$/i.test(item.type);
    controller.receive(message);
    await settle(() => posted.slice(before).some(isReply), 'the answer');
    return posted.slice(before).find(isReply);
  };
  return { controller, host, posted, board, shown, send, repo, root, sh };
}

test('ready posts the whole state, with what only this host has; a view that is not shown gets none', async t => {
  const { controller, posted } = open(t);
  controller.receive({ type: 'ready' });
  await settle(() => posted.length, 'the state');
  assert.equal(posted[0].type, 'state');
  assert.equal(posted[0].only, 'here');
  assert.ok(posted[0].teamChat && posted[0].project && posted[0].sync);
  const hidden = open(t, { visible: false });
  await hidden.controller.refresh();
  assert.deepEqual(hidden.posted, []);
  assert.equal(hidden.board.at(-1).type, 'board', 'the board has its own state');
});

test('each part of the page gets its own kind of answer, and an error is the answer too', async t => {
  const { send } = open(t);
  assert.equal((await send({ type: 'squadChat', action: 'newChat' })).type, 'chatSettled');
  assert.equal((await send({ type: 'project', action: 'noop' })).type, 'workspaceSettled');
  const failed = await send({ type: 'project', action: 'saveSetting', key: 'editor.fontSize', value: '1' });
  assert.equal(failed.type, 'workspaceSettled');
  assert.ok(failed.error);
});

test('what a closed page still had waiting is dropped', async t => {
  const { controller, posted, host } = open(t, { visible: false });
  controller.receive({ type: 'project', action: 'saveSetting', key: 'xdevAi.squad.baseBranch', value: 'main' }, { alive: () => false, reply: message => posted.push(message) });
  await controller.actions;
  assert.deepEqual([posted, host.asked('update')], [[], []]);
});

test('Merge asks in a dialog that waits, and merges only on its button', async t => {
  for (const [answer, merged] of [[undefined, false], ['Merge', true]]) {
    const { controller, host, repo } = open(t, { run: true, visible: false, answers: { notify: (_level, _text, options) => (options?.modal && answer ? options.buttons[0] : undefined) } });
    await controller.mergeRun('r1');
    const [level, text, options] = host.asked('notify')[0];
    assert.deepEqual([level, text, options.modal], ['warning', 'This run is not checked. Merge xdev/squad/1 into main?', true]);
    assert.equal(existsSync(join(repo, 'NEW.md')), merged);
  }
});

test('the changes of a run are shown by the host: a file as a diff, a deleted one against nothing, the whole run as text', async t => {
  const { controller, host, repo, sh } = open(t, { run: true, visible: false });
  sh('checkout', '--quiet', 'xdev/squad/1');
  await controller.openRunFile('r1', 'NEW.md', '.');
  rmSync(join(repo, 'README.md'));
  await controller.openRunFile('r1', 'README.md', '.');
  await controller.showRunDiff('r1');
  assert.deepEqual(host.asked('showDiff'), [
    [{ content: '' }, { path: join(repo, 'NEW.md') }, 'NEW.md (xdev/squad/1)'], [{ content: 'one\n' }, { content: '' }, 'README.md (xdev/squad/1)']
  ]);
  const [text, options] = host.asked('showText')[0];
  assert.match(text, /\+new/);
  assert.deepEqual(options, { language: 'diff', title: 'Diff of Add a file', preview: true });
});

test('a step in a terminal reads its task from a private file, which goes when that terminal closes and not another', async t => {
  const { controller, host, root } = open(t, { visible: false, settings: { 'xdevAi.claudeExecutable': process.execPath } });
  const profile = { provider: 'claude', name: 'alex', configDir: join(root, 'alex') };
  controller.teamChat.startTerminalStep = async () => ({ role: 'Implement', name: 'alex', profile, cwd: root, brief: 'Do it', system: 'The rules', knowledge: { given: false } });
  assert.deepEqual(await controller.terminalStep('r1', 'Do it'), { knowledge: { given: false } });
  const [opened] = host.asked('open')[0];
  assert.deepEqual([opened.name, opened.cwd, opened.env.CLAUDE_CONFIG_DIR], ['Implement · alex', root, profile.configDir]);
  const file = opened.shellArgs[opened.shellArgs.indexOf('--append-system-prompt-file') + 1];
  assert.ok(readFileSync(file, 'utf8').length > 0);
  const { id } = host.terminals.list()[0];
  assert.deepEqual(host.asked('show'), [[id]]);
  host.changes.closed.fire({ handle: { id: 'another', name: '' }, exit: { reason: 'user' } });
  assert.ok(existsSync(file));
  host.changes.closed.fire({ handle: { id, name: '' }, exit: { reason: 'user' } });
  assert.equal(existsSync(dirname(file)), false);
});

test('giving workers an MCP server asks for the server, its tools and the roles, and saves the grant to the project', async t => {
  const answers = { pick: items => items[0], input: 'query, list_tables', pickMany: items => items.filter(item => item.picked) };
  const { controller, host, repo } = open(t, { visible: false, answers });
  writeFileSync(join(repo, '.mcp.json'), JSON.stringify({ mcpServers: { db: { command: 'db-mcp' } } }));
  host.workspace.folders = () => [{ name: 'repo', path: repo, uri: `file://${repo}`, local: true }];
  await controller.addMcp();
  const [[key, value, level]] = host.asked('update');
  assert.deepEqual([key, level, Object.keys(value), value.db.tools], ['xdevAi.squad.mcpServers', 'workspace', ['db'], ['query', 'list_tables']]);
  assert.ok(value.db.roles.length > 1 && !value.db.roles.includes('Review'));
  const { validate } = host.asked('input')[0][0];
  assert.deepEqual([validate('a, b'), validate('*'), validate('no spaces!'), validate(' ')].map(Boolean), [false, false, true, true]);
  // The last entry leads to the settings file instead.
  answers.pick = items => items.at(-1);
  await controller.addMcp();
  assert.deepEqual(host.asked('openSettings'), [[{ file: 'workspace' }]]);
});

test('turning off the shared accounts clears the settings at each level that has them', async t => {
  const levels = { 'xdevAi.squad.accountPool': { userValue: 'quota' }, 'xdevAi.squad.onUsageLimit': { workspaceValue: 'switch' } };
  const { controller, host } = open(t, { visible: false, levels, answers: { notify: 'Turn off' } });
  controller.profiles.list = async () => [1, 2].map(n => ({ provider: 'claude', name: `a${n}`, configDir: `/profiles/${n}` }));
  await controller.checkPoolTerms();
  const asked = host.asked('notify').filter(([, , options]) => options?.modal);
  assert.equal(asked.length, 1);
  assert.deepEqual(host.asked('update'), [['xdevAi.squad.accountPool', undefined, 'user'], ['xdevAi.squad.onUsageLimit', undefined, 'workspace']]);
});

// VS Code gives the settings of a window with one folder at the workspace level, and at the folder's too when it is asked for that folder; it
// refuses to write these two at the folder level, since they are settings of the window.
test('turning off the shared accounts reads no folder level, which VS Code would refuse to write', async t => {
  const uri = 'file:///shop', both = value => ({ workspaceValue: value, folders: { [uri]: value } });
  const { controller, host } = open(t, { visible: false, levels: { 'xdevAi.squad.accountPool': both('quota'), 'xdevAi.squad.onUsageLimit': both('switch') }, answers: { notify: 'Turn off' } });
  host.workspace.folders = () => [{ name: 'shop', path: '/shop', uri, local: true }];
  controller.profiles.list = async () => [1, 2].map(n => ({ provider: 'claude', name: `a${n}`, configDir: `/profiles/${n}` }));
  await controller.checkPoolTerms();
  assert.deepEqual(host.asked('update'), [['xdevAi.squad.accountPool', undefined, 'workspace'], ['xdevAi.squad.onUsageLimit', undefined, 'workspace']]);
});

test('the folder of the skill sync is a setting of the workspace also when a workspace file has no folder yet', async t => {
  for (const [file, level] of [['file:///shop.code-workspace', 'workspace'], [undefined, 'user']]) {
    const { controller, host } = open(t, { visible: false, answers: { pickFile: '/docs' } });
    Object.assign(host.workspace, { folders: () => [], workspaceFile: () => file });
    controller.syncWithFolder = async () => ({ summary: 'Synced.' });
    await controller.syncFolder();
    assert.deepEqual(host.asked('update'), [['xdevAi.squad.syncFolder', '/docs', level]]);
  }
});

test('the tabs, the board and the MCP menu are the host\'s, and the MCP server is the one it gives', async t => {
  const control = { state: () => ({ running: true }) };
  const { controller, shown, posted } = open(t, { options: { mcp: () => control } });
  await controller.open('project');
  controller.openBoard();
  await controller.manageMcp();
  assert.deepEqual(shown, ['project', 'board', 'mcp menu']);
  await controller.refresh();
  assert.deepEqual(posted.at(-1).mcp, { running: true });
});

/** The sync of the skills folder with a clone of a repository that has a remote. */
async function docs(t, given = {}) {
  const made = open(t, { visible: false, ...given }), folder = join(made.root, 'docs'), bare = join(made.root, 'docs.git');
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  mkdirSync(bare);
  git(bare, 'init', '--quiet', '--bare', '--initial-branch=main');
  git(made.root, 'clone', '--quiet', bare, folder);
  for (const [key, value] of [['user.name', 'Test'], ['user.email', 'test@example.com'], ['commit.gpgsign', 'false']]) git(folder, 'config', key, value);
  git(folder, 'commit', '--quiet', '--allow-empty', '-m', 'first');
  git(folder, 'push', '--quiet', '-u', 'origin', 'HEAD:main');
  await made.host.settings.update('xdevAi.squad.syncFolder', folder, 'workspace');
  const { customizations, memory } = made.controller.teamChat;
  const skills = () => Object.fromEntries(customizations.read().skills.map(({ name, instructions }) => [name, instructions]));
  return { ...made, folder, customizations, memory, skills, summary: () => customizations.read().lastSync.summary };
}

test('what comes in while the question to push is open stays, and only the line of the sync is written after it', async t => {
  let during = async () => {};
  const { controller, customizations, skills, summary } = await docs(t, { answers: { notify: async (_level, text, options) => {
    if (!/Push them/.test(text)) return undefined;
    await during();
    return options.buttons[0];
  } } });
  await customizations.saveSkill({ name: 'Release', instructions: 'v1', enabled: true });
  during = async () => {
    const { id } = customizations.read().skills.find(({ name }) => name === 'Release');
    await customizations.saveSkill({ id, name: 'Release', instructions: 'v2 of a teammate', enabled: true });
    await customizations.saveSkill({ name: 'Billing', instructions: 'New', enabled: true });
  };
  await controller.syncFolder();
  assert.match(summary(), /pushed$/);
  assert.equal(skills().Release, 'v2 of a teammate');
  assert.equal(skills().Billing, 'New');
  // The next sync takes both to the folder: neither is read as deleted or as unchanged.
  during = async () => {};
  await controller.syncFolder();
  assert.deepEqual([skills().Release, skills().Billing], ['v2 of a teammate', 'New']);
});

test('what has no room here stays in the skills folder: a note, a skill, and the other text of a conflict', async t => {
  const { controller, customizations, memory, folder, skills, summary } = await docs(t);
  const own = customizations.read().skills.length, file = join(folder, 'memory', 'squad-memory.json');
  await customizations.saveSkill({ name: 'Release', instructions: 'Mine', enabled: true });
  for (let index = own + 1; index < 40; index++) await customizations.saveSkill({ name: `Own ${index}`, instructions: 'x', enabled: true });
  await memory.add(Array.from({ length: 199 }, (_, index) => `Mine ${index}`), 'You');
  const lan = Array.from({ length: 3 }, (_, index) => ({ id: `lan-${index}`, text: `Lan ${index}`, source: 'Lan', pinned: false, time: 1_000 + index }));
  await writeSyncFolder(folder, [{ name: 'Release', description: '', instructions: 'Of the teammate' }, { name: 'Theirs', description: '', instructions: 'Theirs' }], lan);
  const theirs = async name => (await readSyncFolder(folder)).skills.find(skill => skill.name === name)?.instructions;
  for (let round = 0; round < 2; round++) {
    await controller.syncFolder();
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).filter(({ id }) => id.startsWith('lan')).map(({ id }) => id).sort(), ['lan-0', 'lan-1', 'lan-2']);
    assert.equal(memory.read().filter(({ text }) => text.startsWith('Mine')).length, 199);
    assert.deepEqual([await theirs('Release'), await theirs('Theirs')], ['Of the teammate', 'Theirs']);
    assert.equal(skills().Release, 'Mine');
    assert.match(summary(), /2 skills not taken/);
    assert.match(summary(), /2 memory notes not taken/);
  }
  // Once there is room, the conflict is kept as any other.
  await customizations.removeSkill(customizations.read().skills.find(({ name }) => name === 'Own 39').id);
  await controller.syncFolder();
  assert.deepEqual([skills().Release, skills()['Release (sync copy)']], ['Mine', 'Of the teammate']);
});
