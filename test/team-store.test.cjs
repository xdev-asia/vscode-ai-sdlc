// Check 9 of docs/specs/2026-12-22-standalone-server-design.md, with programs of their own: two daemons and `node server/ops-server.cjs`.
// Everything is done as people do it: on the page of each daemon and on the operations web.
const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { attach, until } = require('./daemon-page.cjs');
const { connect, failed, person } = require('./team-page.cjs');
const { runCli } = require('../dist/daemon/cli.js');

const program = (...path) => join(__dirname, '..', ...path);
const password = 'correct horse 1';

/** A folder for the test; what is given to `later` is ended last first, and the folder goes when nothing uses it any more. */
function place(t) {
  const root = mkdtempSync(join(tmpdir(), 'xdev-team-')), ends = [];
  t.after(async () => {
    for (const end of ends.reverse()) await end();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });
  return { root, later: end => ends.push(end) };
}

/** Starts a program with a home folder of its own, and ends it with the test. */
function start(later, root, args) {
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, HOME: home, USERPROFILE: home } });
  const it = { child, out: '' };
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { it.out += chunk; });
  const ended = new Promise(resolve => child.once('exit', resolve));
  later(async () => { child.kill(); await ended; });
  return it;
}

/** `node server/ops-server.cjs` with an Admin and a Member with a machine for each person. */
async function operationsWeb({ later, root }) {
  const server = start(later, root, [program('server', 'ops-server.cjs'), '--port', '0', '--data', join(root, 'ops-data')]);
  const [, base] = await until(() => /(http:\/\/\S+:\d+)[\s\S]*setup code: \S+/.exec(server.out), 'the operations web', 15_000);
  const browser = () => {
    let cookie = '';
    return async (path, body) => {
      const response = await fetch(base + path, { method: body ? 'POST' : 'GET', headers: { 'X-Requested-With': 'xdev-ops', 'Content-Type': 'application/json', Cookie: cookie }, body: body && JSON.stringify(body) });
      cookie = response.headers.get('set-cookie')?.split(';')[0] ?? cookie;
      const data = await response.json();
      assert.equal(response.status, 200, `${path}: ${JSON.stringify(data)}`);
      return data;
    };
  };
  const admin = browser();
  await admin('/api/setup', { code: /setup code: (\S+)/.exec(server.out)[1], username: 'admin', name: 'Admin', password });
  const member = async (username, name) => {
    await admin('/api/admin/users', { username, name, role: 'Member', password });
    const { token } = await admin('/api/admin/machines', { label: `${username}-pc`, owner: username });
    const page = browser();
    await page('/api/login', { username, password });
    return { base, machine: { token }, page };
  };
  return { base, admin, member, pid: server.child.pid };
}

/** `node dist/daemon/main.js` on a data folder of its own, with a clone of the team's repository and a person at its page. */
async function computer({ later, root }, name, folder) {
  const own = join(root, name), data = join(own, 'data'), path = join(own, folder);
  mkdirSync(path, { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: path, stdio: 'ignore' });
  git('init', '--quiet', '--initial-branch=main');
  git('remote', 'add', 'origin', 'https://git.example.com/team/shop.git');
  // The terminals of a daemon outlive it: they are ended after it.
  later(() => runCli(['stop', '--terminals', '--data', data], { out() {}, err() {}, openUrl() {}, environment: { platform: process.platform, env: {}, home: own, exists: () => false }, timeoutMs: 15_000 }));
  const daemon = start(later, own, [program('dist', 'daemon', 'main.js'), '--data', data, '--port', '0']);
  const { port, pid } = await until(() => { try { return JSON.parse(readFileSync(join(data, 'daemon.json'), 'utf8')); } catch { return undefined; } }, `the daemon of ${name}: ${daemon.out}`, 20_000);
  assert.equal(pid, daemon.child.pid, 'a process of its own');
  const client = await attach(port, readFileSync(join(data, 'daemon.key')), own);
  later(() => client.closePages());
  await client.project(folder);
  const user = await person(client.page, path);
  const { tab, state } = user;
  /** The skills xDev AI brings are on every computer. */
  const brought = new Set(state().customizations.skills.map(({ name: title }) => title));
  const send = message => tab.send({ channel: 'view:squad', type: 'message', project: path, message: { type: 'workspace', ...message } });
  const settled = action => tab.got.filter(({ message }) => message?.type === 'workspaceSettled' && message.action === action).map(({ message }) => message);
  /** One action of the Customize tab, with the answers of the person, until the page says it is done. */
  const act = async (message, give = ({ payload }) => payload.buttons[0]) => {
    const before = settled(message.action).length;
    send(message);
    await user.answers(give, () => settled(message.action).length > before, `the answer to ${message.action}`);
    assert.equal(settled(message.action).at(-1).error, undefined);
  };
  let synced = 0;
  const read = async id => {
    const shown = () => tab.got.filter(({ channel, type, kind }) => channel === 'ui' && type === 'show' && kind === 'text');
    const before = shown().length;
    send({ action: 'openArtifact', id });
    return (await until(() => shown()[before], 'the text of the artifact')).content;
  };
  return {
    ...user, name, data, port, pid, path,
    skill: (title, instructions) => act({ action: 'saveSkill', name: title, description: `How to ${title}`, instructions, enabled: true }),
    note: text => act({ action: 'addMemory', text }),
    edit: async (from, to) => act({ action: 'editMemory', id: (await until(() => state().memory.find(({ text }) => text === from), from)).id, text: to }),
    async artifact(file, text) {
      const picked = join(own, file);
      writeFileSync(picked, text);
      await act({ action: 'addArtifact' }, () => picked);
    },
    /** Presses Sync now and gives what the page says of it. */
    async sync() {
      user.say('syncWeb');
      const notice = await until(() => user.notices(/^Operations web: sent · library:/)[synced] ?? failed(user), 'the end of the sync', 20_000)
        .catch(error => { throw new Error(`${error.message}: ${JSON.stringify(user.notices(/./).map(({ payload }) => payload.text))}`); });
      synced++;
      return notice.payload.text;
    },
    /** Whether a sync said this: in the answer to Sync now, or on the tab after one the daemon did by itself. */
    told: pattern => user.notices(pattern).length > 0 || tab.got.some(({ message }) => pattern.test(message?.project?.team?.observe?.library?.summary ?? '')),
    /** What this computer holds: the names and whole texts of its library. */
    async library() {
      const { customizations, memory, artifacts } = state();
      const documents = [];
      for (const { id, name: title } of artifacts) documents.push([title, await read(id)]);
      return { skills: customizations.skills.filter(({ name: title }) => !brought.has(title)).map(({ name: title, instructions }) => [title, instructions]).sort(), notes: memory.map(({ text }) => text).sort(), artifacts: documents.sort() };
    }
  };
}

test('check 9: two daemons and one real operations web end with the same skills, notes and artifacts, and a note changed on both sides is kept twice', { timeout: 120_000 }, async t => {
  const at = place(t), web = await operationsWeb(at);
  const linh = await web.member('linh', 'Linh'), minh = await web.member('minh', 'Minh');
  const [first, second] = await Promise.all([computer(at, 'linh-pc', 'shop'), computer(at, 'minh-pc', 'shop-work')]);
  assert.equal(new Set([process.pid, web.pid, first.pid, second.pid]).size, 4);
  t.diagnostic(`ops-server.cjs pid ${web.pid} at ${web.base}; daemon of Linh pid ${first.pid}, port ${first.port}; daemon of Minh pid ${second.pid}, port ${second.port}`);

  // Linh has a library, Minh another one with a note of the same text.
  await first.skill('Release', 'Tag the commit.\nThen push the tag.');
  await first.note('The API is in services/api.');
  await first.note('Use pnpm.');
  await first.note('Deploys go out on Monday.');
  await first.artifact('Design.md', '# Design\nOne page.\n');
  await second.skill('Review', 'Read the tests first.');
  await second.note('Use pnpm.');
  await connect({ base: web.base, machine: linh.machine }, first, { share: ['library'] });
  await connect({ base: web.base, machine: minh.machine }, second, { share: ['library'] });
  for (const each of [first, second, first]) t.diagnostic(`${each.name}: ${await each.sync()}`);

  const all = {
    skills: [['Release', 'Tag the commit.\nThen push the tag.'], ['Review', 'Read the tests first.']], notes: ['Deploys go out on Monday.', 'The API is in services/api.', 'Use pnpm.'], artifacts: [['Design.md', '# Design\nOne page.\n']]
  };
  assert.deepEqual(await first.library(), all);
  assert.deepEqual(await second.library(), all);
  const shelf = async () => {
    const { projects } = await web.admin('/api/library');
    assert.deepEqual(projects.map(({ name }) => name), ['shop'], 'two clones of one repository are one project, whatever their folders are named');
    return projects[0];
  };
  const onWeb = await shelf();
  const skills = ({ customizations }) => customizations.skills.map(({ name, instructions }) => [name, instructions]).sort();
  assert.deepEqual(onWeb.skills.map(({ name, instructions }) => [name, instructions]).sort(), skills(first.state()), 'with the skills xDev AI brings');
  assert.deepEqual(skills(first.state()), skills(second.state()));
  assert.deepEqual([onWeb.memory.map(({ text }) => text).sort(), onWeb.artifacts.map(({ name }) => name)], [all.notes, ['Design.md']]);
  t.diagnostic(`the same on both: ${JSON.stringify(all)}`);

  // The same note and the same artifact are changed on both computers before either one syncs.
  await Promise.all([first.edit('The API is in services/api.', 'The API is in services/api, port 8080.'), second.edit('The API is in services/api.', 'The API moved to services/gateway.')]);
  await Promise.all([first.artifact('Design.md', '# Design\nLinh: two pages.\n'), second.artifact('Design.md', '# Design\nMinh: a diagram.\n')]);
  // A daemon also syncs on its own soon after an artifact was saved: which one is later, and in which sync it is told, is not fixed.
  for (const each of [first, second, first, second]) t.diagnostic(`${each.name}: ${await each.sync()}`);
  assert.ok([first, second].some(each => each.told(/changed on both sides: the teammate’s text is kept as a copy/)), 'the one who syncs later is told');
  const [one, two] = [await first.library(), await second.library()];
  assert.deepEqual(one, two, 'both computers hold the same');
  assert.deepEqual(one.notes, ['Deploys go out on Monday.', 'The API is in services/api, port 8080.', 'The API moved to services/gateway.', 'Use pnpm.'], 'the note is there twice');
  const designs = Object.fromEntries(one.artifacts);
  assert.deepEqual([Object.keys(designs).sort(), Object.values(designs).sort()], [['Design.md', 'Design.md (kept copy)'], ['# Design\nLinh: two pages.\n', '# Design\nMinh: a diagram.\n']]);
  assert.deepEqual(one.skills, all.skills);
  t.diagnostic(`after a change on both sides: ${JSON.stringify(one)}`);

  // Minh reads the earlier versions on the operations web.
  const after = await shelf();
  const versions = async (kind, key) => (await minh.page(`/api/library/versions?shelf=${after.id}&kind=${kind}&key=${encodeURIComponent(key)}`)).versions;
  // The note that was changed has the id it had; its copy has another one.
  const note = after.memory.find(({ id }) => id === onWeb.memory.find(({ text }) => text === 'The API is in services/api.').id);
  const notes = (await versions('note', note.id)).map(({ text }) => text);
  assert.deepEqual(notes, [one.notes.slice(1, 3).find(text => text !== note.text), 'The API is in services/api.'], 'the newest first');
  const documents = (await versions('artifact', 'Design.md')).map(({ content }) => content);
  assert.deepEqual(documents, [designs['Design.md (kept copy)'], '# Design\nOne page.\n']);
  t.diagnostic(`earlier versions on the web: the note “${note.text}” was ${JSON.stringify(notes)}; Design.md was ${JSON.stringify(documents)}`);

  // Syncing again changes nothing, and a removal reaches the other computer.
  for (const each of [first, second]) await each.sync();
  assert.deepEqual([await first.library(), await second.library()], [one, two]);
  const gone = first.state().memory.find(({ text }) => text === 'Deploys go out on Monday.');
  first.tab.send({ channel: 'view:squad', type: 'message', project: first.path, message: { type: 'workspace', action: 'removeMemory', id: gone.id } });
  await until(() => !first.state().memory.some(({ id }) => id === gone.id), 'the removal here');
  await first.sync();
  await second.sync();
  assert.deepEqual((await second.library()).notes, one.notes.slice(1));
  assert.deepEqual((await versions('note', gone.id)).map(({ text }) => text), [gone.text], 'the removed note can still be read');
});
