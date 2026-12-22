// The read parts of the agreement to workspace commands and of the knowledge repository (src/command-agreement-read.ts and
// src/knowledge-read.ts) over a Host: the daemon serves several projects in one process, so nothing of one may answer for another.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { stubHost } = require('./stub-host.cjs');
const { commandList, commandStates, reading, serviceCommands } = require('../dist/command-agreement-read.js');
const { knowledgeBehind, knowledgeKept, knowledgeLine, workspaceKnowledge } = require('../dist/knowledge-read.js');

const agreedKey = 'xdevAi.commands.agreed', secretKey = 'xdevAi.commands.hashKey';
const db = { start: 'docker compose up -d db', env: { DATABASE_URL: 'postgres://u:hunter2@localhost/app' } };
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });

function folder(t, files = { 'README.md': '# Knowledge\n' }) {
  const path = mkdtempSync(join(tmpdir(), 'xdev-read-'));
  t.after(() => rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  git(path, 'init', '--quiet');
  for (const [name, text] of Object.entries(files)) { mkdirSync(join(path, name, '..'), { recursive: true }); writeFileSync(join(path, name), text); }
  git(path, 'add', '-A');
  git(path, 'commit', '--quiet', '-m', 'first');
  return path;
}

test('two hosts keep two agreements and two hash keys', async t => {
  const path = folder(t);
  const make = () => stubHost({ levels: { 'xdevAi.squad.services': { workspaceValue: { '.': db } } }, folders: [{ name: 'app', path }] });
  const one = make(), two = make();
  assert.deepEqual((await serviceCommands(one)).agreement('.'), { state: 'needed' });
  // The person agrees in the first: what is kept is what the reading worked out.
  const { terms } = (await reading(one)).of('.');
  assert.doesNotMatch(JSON.stringify(terms), /hunter2/);
  await one.store.workspaceState.update(agreedKey, { 'xdevAi.squad.services': { '.': terms } });
  assert.deepEqual((await serviceCommands(one)).agreement('.'), { state: 'agreed' });
  assert.deepEqual((await serviceCommands(two)).agreement('.'), { state: 'needed' }, 'the other project did not agree');
  assert.notEqual(await one.secrets.get(secretKey), await two.secrets.get(secretKey));
  assert.notEqual((await serviceCommands(one)).variables('.'), (await serviceCommands(two)).variables('.'));
});

test('a host object made anew for the same workspace has the same agreement', async t => {
  const path = folder(t);
  const one = stubHost({ levels: { 'xdevAi.squad.services': { workspaceValue: { '.': db } } }, folders: [{ name: 'app', path }] });
  await one.store.workspaceState.update(agreedKey, { 'xdevAi.squad.services': { '.': (await reading(one)).of('.').terms } });
  assert.deepEqual((await serviceCommands({ ...one })).agreement('.'), { state: 'agreed' });
});

test('no command of a list in an untrusted project, and a folder that is not on this computer has no repository', async t => {
  const path = folder(t);
  const levels = { 'xdevAi.sdlc.verifyCommands': { workspaceValue: ['npm test'] } };
  const trusted = stubHost({ levels, folders: [{ name: 'app', path }] });
  assert.deepEqual(await commandList(trusted, 'checks', '.'), { commands: ['npm test'], agreement: { state: 'needed' }, from: 'xdevAi.sdlc.verifyCommands' });
  assert.deepEqual((await commandStates(trusted)).state('checks', '.'), { state: 'needed' });
  const untrusted = stubHost({ levels, folders: [{ name: 'app', path }], trusted: false });
  assert.deepEqual(await commandList(untrusted, 'checks', '.'), { commands: [] });
  assert.equal((await commandStates(untrusted)).trusted, false);
  assert.deepEqual((await reading(stubHost({ levels, folders: [{ name: 'far', path, uri: 'vscode-vfs://github/a/b' }] }))).places, []);
});

test('two hosts keep two knowledge repositories, and what one knows of its remote is not said of the other', async t => {
  const open = async (text, chosen = true) => {
    const path = folder(t, { 'README.md': `# ${text}\n`, 'guide.md': `# ${text} guide\n` });
    const setting = { folder: 'kb', include: ['*.md'] };
    return { path, host: stubHost({
      settings: { 'xdevAi.knowledge.repository': setting }, folders: [{ name: 'app', path: tmpdir() }, { name: 'kb', path }],
      state: chosen ? { 'xdevAi.knowledge.chosen': path, 'xdevAi.knowledge.agreed': { root: path, include: ['*.md'] } } : {}
    }) };
  };
  const one = await open('One'), two = await open('Two'), none = await open('None', false);
  const [first, second] = [await workspaceKnowledge(one.host), await workspaceKnowledge(two.host)];
  assert.deepEqual([first.root, second.root], [one.path, two.path]);
  assert.equal(first.index.total, 2);
  assert.equal(await workspaceKnowledge(one.host), first, 'read once for a commit');
  assert.equal(await workspaceKnowledge(none.host), undefined, 'a setting alone opens nothing');
  knowledgeKept(one.host).behind = { behind: 2, ahead: 0, dirty: 0, fetched: true, head: first.index.head, branch: 'main', remote: 'origin' };
  assert.equal(knowledgeBehind(one.host).behind, 2);
  assert.equal(knowledgeBehind(two.host), undefined);
  assert.equal(knowledgeBehind({ ...one.host }).behind, 2, 'another host object of the same workspace, as the view and the commands of a window have');
  assert.match(knowledgeLine(one.host).text, /2 commits/);
  assert.equal(knowledgeLine(two.host), undefined);
  one.host.trust(false);
  assert.equal(await workspaceKnowledge(one.host), undefined, 'not in an untrusted project');
});
