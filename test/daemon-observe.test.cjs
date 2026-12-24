// The operations web and the knowledge repository from the daemon's page: docs/specs/2026-12-23-team-store-plan.md, step 4.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { hostname, tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { open } = require('./daemon-page.cjs');
const { openFlow, until } = require('./daemon-flow.cjs');
const { withAdmin } = require('./ops-site.cjs');
const { connect, connecting, failed, labels, person } = require('./team-page.cjs');
const { AuditLog } = require('../dist/audit.js');
const { startDaemon } = require('../dist/daemon/main.js');
const { machineLabel } = require('../dist/observe-link.js');
const { ObserveTurn } = require('../dist/observe-turn.js');
const { daemonWorkspaceKey } = require('../dist/workspace-key.js');

/** The operations web with the member linh, and what it holds. */
async function web(t) {
  const site = await withAdmin(t, undefined, Date.now());
  const linh = await site.addUser('linh', 'Member');
  const machine = await site.addMachine('linh');
  const state = async () => (await site.admin('/api/state')).data;
  return { ...site, linh, machine, state, runs: async () => (await state()).runs.map(({ title }) => title), projects: async () => (await state()).projects.map(({ name }) => name) };
}

test('a project is connected from the page with a machine token: what is sent is agreed to in the dialogs, and the tab says what is on', { timeout: 60_000 }, async t => {
  const site = await web(t);
  const { project, page, data, daemon } = await open(t);
  const path = await project('shop');
  const user = await person(page, path);
  assert.deepEqual(user.team().observe, { state: 'off', text: 'Not connected: runs, the workflow, cost and quotas of this project stay on this computer.' });

  await connect(site, user, { share: ['activity', 'library'] });
  assert.deepEqual(await site.projects(), ['shop']);
  const consent = user.asked.at(-1).payload;
  assert.match(consent.text, /^Send this project to http:\/\/127\.0\.0\.1:\d+\?$/);
  assert.match(consent.detail, /signs this machine in as LINH, machine “linh-pc”/);
  assert.match(consent.detail, /Never sent: API keys/);
  const settings = JSON.parse(readFileSync(join(path, '.vscode', 'settings.json'), 'utf8'));
  assert.deepEqual([settings['xdevAi.observe.enabled'], settings['xdevAi.observe.url'], settings['xdevAi.observe.activity'], settings['xdevAi.observe.documents'], settings['xdevAi.observe.library'], settings['xdevAi.observe.approvals']], [true, site.base, true, false, true, false]);
  // The tab is drawn as soon as the settings are written; the first picture is on its way then.
  const line = await until(() => user.team().observe.state === 'on' && user.team().observe.sentAt && user.team().observe, 'the line of the tab');
  assert.match(line.text, new RegExp(`^Connected to ${site.base}`));
  assert.deepEqual(line.extras, ['live log', 'team library']);
  await until(() => user.team().observe.library?.summary, 'the summary of the library');
  // The token is in the secret file only.
  for (const text of [JSON.stringify(user.tab.got), readFileSync(join(path, '.vscode', 'settings.json'), 'utf8'), readFileSync(join(data, 'audit', 'audit.jsonl'), 'utf8')]) assert.ok(!text.includes(site.machine.token));

  // The MCP tools of the project say the same.
  const { controller } = await daemon.cores.open(path);
  const status = await controller.teamChat.observe.status();
  assert.deepEqual([status.connected, status.lastResult, status.sends], [true, 'sent', { liveLog: true, stageDocuments: false, library: true }]);

  // Sync now sends and syncs; Open gives the address to the page; Disconnect asks first and then stops.
  user.say('syncWeb');
  await until(() => user.notices(/^Operations web: sent · library:/)[0], 'the answer of Sync now');
  user.say('openWeb');
  await user.answers(({ kind, payload }) => { assert.deepEqual([kind, payload.url], ['openExternal', site.base]); return true; }, () => user.asked.at(-1).kind === 'openExternal', 'the address');
  user.say('disconnectWeb');
  await user.answers(({ payload }) => { assert.match(payload.text, /^Stop sending this project to the operations web\?$/); return payload.buttons[0]; }, () => user.team().observe.state === 'off', 'the end of sending');
  await until(() => user.notices(/no longer sent/)[0], 'the notice');
  // The notice offers to forget the token and may stay for long: the buttons of the view do not wait for it.
  await until(() => user.tab.got.some(({ message }) => message?.type === 'workspaceSettled' && message.action === 'disconnectWeb'), 'the buttons', 3_000);
  assert.equal(JSON.parse(readFileSync(join(path, '.vscode', 'settings.json'), 'utf8'))['xdevAi.observe.enabled'], false);
  assert.equal((await controller.teamChat.observe.status()).connected, false);
});

test('the machine signs in with the browser: the site names the daemon apart from the VS Code of the same computer', { timeout: 60_000 }, async t => {
  assert.equal(machineLabel('window', 'x'.repeat(60)), 'x'.repeat(40));
  assert.equal(machineLabel('page', 'x'.repeat(60)), `${'x'.repeat(26)} (xDev AI web)`);
  const site = await web(t);
  const { project, page, data } = await open(t);
  const user = await person(page, await project('shop'));
  await connect(site, user, { way: 'Sign in with the browser' });
  assert.ok(!user.asked.some(({ kind, payload }) => kind === 'input' && payload.password), 'no token is typed');
  const machines = (await site.admin('/api/admin')).data.machines ?? (await site.state()).machines;
  assert.ok(JSON.stringify(machines).includes(machineLabel('page', hostname())), JSON.stringify(machines));
  assert.deepEqual(await site.projects(), ['shop']);
  assert.ok(existsSync(join(data, 'secrets.json')) || readFileSync(join(data, 'audit', 'audit.jsonl'), 'utf8').includes('observe_connect'));
});

test('a project that is not trusted sends nothing and asks nothing, and one whose trust is taken back or that is removed stops', { timeout: 60_000 }, async t => {
  const site = await web(t);
  const { project, page, daemon, api, data } = await open(t);
  const other = await project('other', false);
  const stranger = await person(page, other);
  stranger.say('connectWeb');
  const refused = await until(() => stranger.tab.got.find(({ message }) => message?.type === 'workspaceSettled' && message.error)?.message, 'the refusal');
  assert.match(refused.error, /Trust other first/);

  const path = await project('shop');
  const user = await person(page, path);
  await connect(site, user);
  const core = await daemon.cores.open(path);
  const turn = join(data, 'squad-state', `${daemonWorkspaceKey(path)}.observe.json`);
  assert.equal(JSON.parse(readFileSync(turn, 'utf8')).host, 'The xDev AI page');
  await api('/api/projects/trust', { path, trusted: false });
  await assert.rejects(core.controller.teamChat.observe.push(), /Trust this project to send it/);
  assert.match((await core.controller.teamChat.observe.line()).text, /^Nothing is sent\. Trust this project/);
  await api('/api/projects/trust', { path, trusted: true });
  await core.controller.teamChat.observe.push();
  await api('/api/projects/remove', { path });
  await assert.rejects(core.controller.teamChat.observe.push(), /This project is closed/);
  assert.equal(existsSync(turn), false, 'another host may send at once');
});

test('a daemon that starts goes on sending the connected projects without a page, and no other project is opened', { timeout: 60_000 }, async t => {
  const site = await web(t);
  const { project, page, daemon, data } = await open(t);
  const path = await project('shop');
  const user = await person(page, path);
  await connect(site, user, { share: [] });
  // Its settings say it is connected, as a clone of a teammate's repository does, but nobody agreed to it here.
  const clone = await project('clone');
  mkdirSync(join(clone, '.vscode'), { recursive: true });
  writeFileSync(join(clone, '.vscode', 'settings.json'), JSON.stringify({ 'xdevAi.observe.enabled': true, 'xdevAi.observe.url': site.base }));
  const plain = await project('plain');
  await user.tab.close();
  await daemon.stop();

  const again = await startDaemon({ data, port: 0, log: () => {}, ptyHost: false });
  t.after(() => again.stop());
  assert.deepEqual(await again.cores.openConnected(), [path], `only the project that was agreed to: not ${clone} and ${plain}`);
  const core = await again.cores.open(path);
  await until(async () => (await core.controller.teamChat.observe.status()).lastResult === 'sent', 'a picture without a page', 20_000);
});

test('of two hosts on one data folder one sends: the other says who does, and goes on when that one is gone', { timeout: 60_000 }, async t => {
  const folder = mkdtempSync(join(tmpdir(), 'xdev-turn-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const clock = { now: 1_000_000 };
  const file = join(folder, 'squad-state', 'k.observe.json');
  const host = name => new ObserveTurn(file, name, () => clock.now);
  const code = host('VS Code'), daemon = host('The xDev AI page');
  assert.equal(await code.other(), undefined);
  assert.equal(await daemon.other(), 'VS Code');
  clock.now += 60_000;
  assert.equal(await code.other(), undefined, 'renewed');
  clock.now += 60_000;
  assert.equal(await daemon.other(), 'VS Code', 'the file is a minute old');
  clock.now += 31_000;
  assert.equal(await daemon.other(), undefined, 'VS Code is gone');
  assert.equal(await code.other(), 'The xDev AI page');
  code.release();
  assert.equal(await code.other(), 'The xDev AI page', 'only the host that has the turn gives it back');
  daemon.release();
  assert.equal(await code.other(), undefined, 'given back at once');
  assert.equal(await host('VS Code').other(), undefined, 'two windows of VS Code send as before');
  writeFileSync(file, '{');
  assert.equal(await daemon.other(), undefined, 'a file that cannot be read is no host');
  // Both start at the same moment: one of them sends.
  daemon.release();
  const both = await Promise.all([code.other(), daemon.other()]);
  await Promise.all([code.other(), daemon.other()]).then(second => assert.equal(second.filter(other => other === undefined).length, 1, JSON.stringify([both, second])));

  const site = await web(t);
  const { project, page, data, daemon: running } = await open(t);
  const path = await project('shop');
  const user = await person(page, path);
  const turn = join(data, 'squad-state', `${daemonWorkspaceKey(path)}.observe.json`);
  mkdirSync(join(data, 'squad-state'), { recursive: true });
  const window = new ObserveTurn(turn, 'VS Code');
  assert.equal(await window.other(), undefined);
  user.say('connectWeb');
  await user.answers(connecting(site, {}), () => user.notices(/^This project is connected to .*VS Code on this computer sends this project now\. This page goes on when that one stops\.$/)[0] ?? failed(user), 'the end of connecting');
  assert.deepEqual(await site.projects(), []);
  assert.equal((await until(() => user.team().observe.state === 'waiting' && user.team().observe, 'the line')).state, 'waiting');
  const { controller } = await running.cores.open(path);
  await assert.rejects(controller.teamChat.observe.push(), /VS Code on this computer sends this project now/);
  await assert.rejects(controller.teamChat.observe.syncLibrary(), /VS Code on this computer sends this project now/);
  window.release();
  await controller.teamChat.observe.push();
  assert.deepEqual(await site.projects(), ['shop']);
});

test('a yes on the web approves the plan that waits on the page, once, and the gate names the person', { timeout: 120_000 }, async t => {
  const site = await web(t);
  const flow = await openFlow(t, { tasks: [{ role: 'Implement', brief: 'Write NEW.md' }] });
  const visit = await flow.visit();
  const user = await person(flow.page, flow.path);
  await connect(site, user, { share: ['approvals'], allow: ['plan'] });
  await flow.requested(visit);
  const offer = await until(async () => (await site.linh('/api/state')).data.offers.find(({ kind }) => kind === 'plan'), 'the offer', 30_000);
  assert.equal((await site.linh('/api/decide', { offer: offer.id, seal: offer.seal })).status, 200);
  const run = await until(() => visit.run(), 'the run', 30_000);
  assert.equal(run.steps.length, 1);
  await until(() => user.notices(/^Approved on the operations web by LINH: the plan/)[0], 'the notice');
  const log = readFileSync(join(flow.data, 'audit', 'audit.jsonl'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
  const entry = log.find(({ action }) => action === 'web_plan');
  assert.deepEqual([entry.source, entry.ok, entry.details.by, entry.project], ['web', true, 'LINH', flow.path]);
});

test('the audit log of the daemon names the project of an entry, and a project sends its own entries only', { timeout: 60_000 }, async t => {
  const site = await web(t);
  const { project, page, daemon, data } = await open(t);
  const shop = await project('shop'), bank = await project('bank');
  const user = await person(page, shop);
  await connect(site, user, { share: [] });
  const secret = await daemon.cores.open(bank), own = await daemon.cores.open(shop);
  await secret.audit.record('user', 'bank_only', true);
  await own.audit.record('user', 'shop_only', true);
  // As VS Code wrote them before its entries named the project: this one can be of any.
  await new AuditLog(join(data, 'audit', 'audit.jsonl')).record('mcp', 'unnamed_only', true);
  await own.controller.teamChat.observe.push();
  const sent = JSON.stringify((await site.state()).audit ?? (await site.admin('/api/audit')).data);
  assert.ok(sent.includes('shop_only'), sent);
  assert.ok(!sent.includes('bank_only'), 'nothing of another project');
  assert.ok(!sent.includes('unnamed_only'), 'nothing that may be of another project');
  assert.ok(!sent.includes(shop), 'the folder is not sent');
  assert.ok(readFileSync(join(data, 'audit', 'audit.jsonl'), 'utf8').includes('bank_only'), 'the log of the computer has both');
});

test('the knowledge repository is chosen and updated from the page, and a refused update says why', { timeout: 60_000 }, async t => {
  const { folder, api, page, daemon, root } = await open(t);
  const sh = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const origin = join(root, 'origin.git'), kb = join(root, 'kb'), writer = join(root, 'writer');
  sh(root, 'init', '--quiet', '--bare', '--initial-branch=main', origin);
  const write = (cwd, name, text) => {
    writeFileSync(join(cwd, name), text);
    sh(cwd, 'add', '-A');
    sh(cwd, '-c', 'user.name=Linh', '-c', 'user.email=linh@example.com', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', name);
    sh(cwd, 'push', '--quiet', 'origin', 'HEAD:main');
  };
  sh(root, 'clone', '--quiet', origin, writer);
  write(writer, 'README.md', '# Handbook\n');
  sh(root, 'clone', '--quiet', origin, kb);
  folder('shop');
  // Code and knowledge beside each other are a workspace file, as in VS Code.
  const path = join(root, 'team.code-workspace');
  writeFileSync(path, JSON.stringify({ folders: [{ path: 'shop' }, { path: 'kb' }] }));
  await api('/api/projects/add', { path });
  await api('/api/projects/trust', { path, trusted: true, folders: [join(root, 'shop'), kb] });
  const user = await person(page, path);
  assert.deepEqual(user.team().knowledge, { text: 'None chosen: Lead and the workers read no knowledge repository.' });
  user.say('chooseKnowledge');
  await user.answers(({ kind, payload }) => (kind === 'pick' ? labels(payload).indexOf('kb') : payload.buttons[0]), () => user.notices(/^“kb” is the team's knowledge: 1 document/)[0] ?? failed(user), 'the choice');
  const { controller } = await daemon.cores.open(path);
  await until(() => /^“kb”/.test(user.team().knowledge.text), 'the line of the tab');
  assert.equal((await controller.teamChat.knowledge.status()).documents, 1);

  write(writer, 'guide.md', '# Guide\n');
  user.say('updateKnowledge');
  await until(() => user.notices(/^The knowledge repository is now at [0-9a-f]{8}\.$/)[0] ?? failed(user), 'the update', 20_000);
  assert.ok(existsSync(join(kb, 'guide.md')));
  writeFileSync(join(kb, 'README.md'), '# Mine\n');
  write(writer, 'more.md', '# More\n');
  user.say('updateKnowledge');
  await until(() => user.notices(/local changes/).find(({ payload }) => payload.level === 'error'), 'the refusal', 20_000);
});

test('check 12: the folders of a .code-workspace project are chosen on the page, each is a project on the site, and Folders… changes it', { timeout: 60_000 }, async t => {
  const site = await web(t);
  const { folder, page, daemon, api } = await open(t);
  const root = join(folder('api'), '..');
  for (const name of ['api', 'web', 'infra']) {
    folder(name);
    execFileSync('git', ['init', '-q'], { cwd: join(root, name) });
    execFileSync('git', ['remote', 'add', 'origin', `https://git.example.com/shop/${name}.git`], { cwd: join(root, name) });
  }
  const path = join(root, 'shop.code-workspace');
  writeFileSync(path, JSON.stringify({ folders: ['api', 'web', 'infra'].map(name => ({ path: name })) }));
  await api('/api/projects/add', { path });
  await api('/api/projects/trust', { path, trusted: true, folders: ['api', 'web', 'infra'].map(name => join(root, name)) });
  const user = await person(page, path), give = connecting(site, { share: [] });
  const pick = names => question => question.kind === 'pickMany' && /Which other folders/.test(question.payload.title) ? labels(question.payload).flatMap((label, at) => names.includes(label) ? [at] : []) : give(question);
  user.say('connectWeb');
  await user.answers(pick(['web']), () => user.notices(/^This project is now sent to/)[0] ?? failed(user), 'the end of connecting');
  assert.match(user.asked.at(-1).payload.detail, /each as its own project: api, web\..*Not sent: infra\./s);
  assert.deepEqual((await site.projects()).sort(), ['api', 'web']);
  await until(() => user.team().observe.folders && /: api, web\. Not sent: infra\.$/.test(user.team().observe.text), 'the line of the tab');

  user.say('foldersWeb');
  await user.answers(pick(['web', 'infra']), () => user.notices(/^api, web and infra are sent to/)[0] ?? failed(user), 'the end of choosing');
  assert.deepEqual((await site.projects()).sort(), ['api', 'infra', 'web']);
  const { controller } = await daemon.cores.open(path), status = await controller.teamChat.observe.status();
  assert.deepEqual([status.project.name, status.projects.map(item => item.name)], ['api', ['api', 'web', 'infra']]);
});
