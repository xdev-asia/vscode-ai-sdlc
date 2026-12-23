// Every run is in one project with its cost and its check, whichever host sends it, and the sentences say what happened: choices 22 to 29 of
// docs/specs/2026-12-23-folder-projects-plan.md, against a real site.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { setTimeout: wait } = require('node:timers/promises');
const { test } = require('node:test');
const { withAdmin } = require('./ops-site.cjs');
const { lastOf, phone, pictures, recordFile, run, step, traffic, waiting, world } = require('./project-folders.cjs');

const refuse = name => { traffic.answer = (path, body) => path === '/api/ingest' && body?.includes(`"name":"${name}"`) && new Response(JSON.stringify({ error: 'It belongs to another workspace.' }), { status: 409 }); };
const folderQuestion = window => window.asked.findLast(item => /Which other folders/.test(item.title ?? ''));
const consentOf = window => window.asked.findLast(item => item.modal).detail;
const said = window => window.notices.at(-1).text;
/** The daemon of linh's computer, which has a token of its own. */
const daemonOf = async (w, like, folders) => { const pc = await w.addMachine('linh', 'linh-pc (xDev AI web)'); return w.open(folders, { like, here: 'page', token: pc.token }); };

test('a run that the other host may send and this one may not is left as it is: not gone, in one project, and no phone is told twice', { timeout: 60_000 }, async t => {
  const w = await world(t), api = w.clone('shop-api'), web = w.clone('shop-web'), late = w.clone('late'), told = phone(w);
  const asks = { steps: [step({ status: 'blocked', question: 'Which currency?' })] };
  const code = w.open([api, web], { runs: [run('one', api)] }), daemon = await daemonOf(w, code, [api, web]);
  await code.connect({ pick: ['shop-web'] });
  code.close();
  await daemon.connect({ pick: ['shop-web'] });
  daemon.close();
  // `late` is added to the workspace, and picked in VS Code only. `early` is from before that yes, so it belongs to home.
  const runs = [run('one', api), run('both', [api, late], asks), run('web', [web, late]), run('early', late, asks)], workflow = { id: 'w1', version: 2, brief: 'A shop', approved: [], time: 1, runs: ['one', 'both', 'web'] };
  let last = w.open([api, web, late], { like: code, again: true, runs });
  last.squad.workflow = workflow;
  await last.push();
  await last.folders(['shop-web', 'late']);
  const look = async () => { const { runs: all, workflows } = await w.state(); return [all.map(item => [item.id, item.status, Boolean(item.spans)]).sort(), workflows.map(item => [item.runs, Boolean(item.closed)]), await w.shown()]; };
  const before = await look();
  assert.deepEqual(told.splice(0).sort(), ['question:both', 'question:early']);
  assert.deepEqual(before[2], { both: 'shop-api', early: 'shop-api', one: 'shop-api', web: 'shop-web' });
  for (let turn = 0; turn < 2; turn++) {
    last.close();
    last = w.open([api, web, late], { like: daemon, again: true, here: 'page', token: daemon.token, runs });
    last.squad.workflow = workflow;
    traffic.sent.length = 0;
    await last.push();
    assert.deepEqual([lastOf('shop-api').elsewhere, lastOf('shop-web').elsewhere, lastOf('shop-web').workflow.runs], [['both', 'early'], ['web'], ['web']]);
    assert.ok(traffic.sent.every(({ text }) => !/Which currency|"late"/.test(text)), 'only the id of such a run is sent');
    assert.deepEqual(await look(), before, 'the daemon has the turn');
    last.close();
    last = w.open([api, web, late], { like: code, again: true, runs });
    last.squad.workflow = workflow;
    await last.push();
    assert.deepEqual([await look(), 'elsewhere' in lastOf('shop-api')], [before, false], 'VS Code has it');
  }
  assert.deepEqual(told, []);
  // One that was removed is gone, also for the host that may not send it.
  last.close();
  last = w.open([api, web, late], { like: daemon, again: true, here: 'page', token: daemon.token, runs: runs.filter(item => item.id !== 'both') });
  await last.push();
  assert.equal((await w.state()).runs.find(item => item.id === 'both').status, 'stopped');
});

test('a run that the site has in another project moves with its cost: another host connects first, the address changes, a git remote is added', { timeout: 60_000 }, async t => {
  const w = await world(t), api = w.clone('shop-api'), web = w.clone('shop-web', null), code = w.open([api, web], { runs: [run('one', api), run('two', web)] });
  // Connected since 0.44.0: everything is in the project of the first folder.
  await code.connectedBefore();
  await code.push();
  assert.deepEqual([await w.shown(), await w.cost()], [{ one: 'shop-api', two: 'shop-api' }, 2]);
  code.close();
  const page = await daemonOf(w, code, [api, web]);
  await page.host.store.workspaceState.update('xdevAi.observe.agreed', undefined);
  // The page was never connected, and the other name of the site has a record of its own.
  const site = w.base, input = page.host.ui.input;
  page.host.ui.input = async options => /address/.test(options.title) ? site.replace('127.0.0.1', 'localhost') : input(options);
  await page.connect();
  assert.deepEqual([await w.shown(), await w.cost()], [{ one: 'shop-api', two: 'shop-web' }, 2]);
  page.close();
  execFileSync('git', ['remote', 'add', 'origin', 'https://git.example.com/shop/web-of-the-shop.git'], { cwd: web.path });
  const again = w.open([api, web], { like: page, again: true, here: 'page', token: page.token });
  await again.push();
  assert.deepEqual([await w.shown(), await w.cost()], [{ one: 'shop-api', two: 'web-of-the-shop' }, 2]);
  again.close();
  // VS Code is connected under the first name of the site, where nobody chose folders, and goes on as before: the run is in one project still.
  const before = w.open([api, web], { like: code, again: true });
  await before.push();
  assert.deepEqual([await w.shown(), await w.cost()], [{ one: 'shop-api', two: 'shop-api' }, 2]);
});

test('a run that was combined into one of another project counts with the check of that one', { timeout: 60_000 }, async t => {
  const w = await world(t), api = w.clone('shop-api'), web = w.clone('shop-web'), now = Date.now(), hour = 3_600_000;
  const done = (id, folder, costUsd, extra) => {
    const item = run(id, folder, { time: now - 3 * hour, status: 'done', finished: now - 2 * hour, costUsd, steps: [step({ status: 'done', costUsd, ended: now - 2 * hour })], ...extra });
    item.trees = item.trees.map(tree => ({ ...tree, commit: 'c1', files: 1 }));
    return item;
  };
  const checks = ok => ({ started: now - hour, time: now - hour, checks: ['.', 'shop-web'].map(repo => ({ repo, command: 'npm test of the shop', ok, code: ok ? 0 : 1, ms: 1, output: '' })) });
  const both = done('both', [api, web], 1, { combined: [], verify: checks(true) });
  both.trees = both.trees.map(tree => ({ ...tree, pushed: { time: now - hour, url: 'https://git.example.com/mr/1' } }));
  const a = w.open([api, web], { runs: [done('in-api', api, 2, { combinedInto: 'both' }), done('in-web', web, 4, { combinedInto: 'both' }), both] });
  await a.connect();
  const value = async name => { const { id } = (await w.state()).projects.find(item => item.name === name), { rows } = (await w.admin(`/api/value?project=${id}`)).data; return rows.map(row => [row.check, row.counted, row.reason, row.costUsd]); };
  assert.deepEqual([await value('shop-api'), await value('shop-web')], [[['passed', true, null, 3]], [['passed', true, null, 4]]]);
  assert.deepEqual(lastOf('shop-web').runs[0].check, { state: 'passed', reasons: [] });
  both.verify = checks(false);
  await a.push();
  assert.deepEqual([await value('shop-web'), lastOf('shop-web').runs[0].check], [[['failed', false, 'failed', 4]], { state: 'failed', reasons: [] }], 'the reasons are said of the other run');
});

test('Folders… is open in both hosts: the second answer keeps the time of the first yes and what the other host added', { timeout: 60_000 }, async t => {
  const w = await world(t), api = w.clone('shop-api'), web = w.clone('shop-web'), infra = w.clone('infra'), code = w.open([api, web], { runs: [run('one', api)] });
  await code.connect({ pick: [] });
  const page = await daemonOf(w, code, [web, api]);
  await page.connect({ pick: [] });
  assert.equal((await page.status()).project.name, 'shop-api', 'home is one for both hosts');
  page.close();
  // The page waits for its answer, while the person answers in VS Code and works on.
  const daemon = w.open([api, web], { like: page, again: true, here: 'page', token: page.token }), window = w.open([api, web, infra], { like: code, again: true });
  let answer;
  daemon.host.ui.pickMany = items => new Promise(resolve => { answer = () => resolve(items); });
  const asking = daemon.link.folders();
  while (!answer) await wait(5);
  await window.push();
  await window.folders(['shop-web', 'infra']);
  await wait(5);
  window.squad.runs.push(run('new', web, { time: Date.now() }));
  await wait(5);
  await window.push();
  const folders = () => Object.values(JSON.parse(readFileSync(recordFile(window), 'utf8')))[0].folders.map(({ name, sent, since }) => [name, sent, since]), before = folders();
  answer();
  await asking;
  assert.deepEqual(folders(), before);
  await window.push();
  assert.deepEqual([await w.shown(), await w.cost()], [{ new: 'shop-web', one: 'shop-api' }, 2]);
});

test('a folder is taken off: a yes to one of its offers that the site still shows is answered, and its runs stay as they are', { timeout: 60_000 }, async t => {
  const w = await world(t), api = w.clone('shop-api'), web = w.clone('shop-web'), a = w.open([api, web], { runs: [run('one', api), waiting('two', web)] });
  a.squad.workflow = { id: 'w1', version: 2, brief: 'A shop', approved: [], time: 1, runs: ['one', 'two'] };
  await a.connect({ share: ['approvals'] });
  await a.folders([]);
  const count = pictures('shop-web').length, offer = (await w.state(w.linh)).offers.find(item => item.run === 'two');
  a.squad.runs.push(run('never', web));
  const { data } = await w.linh('/api/decide', { offer: offer.id, seal: offer.seal });
  await a.until(async () => (await w.state()).decisions.find(item => item.id === data.decision.id)?.state === 'refused', 'the answer');
  const [last, ...more] = pictures('shop-web').slice(count);
  assert.deepEqual([a.calls, last.runs, last.elsewhere, last.offers, last.accounts.length, more], [[], [], ['two', 'w1'], undefined, 1, []], 'one picture, with the answer only');
  const { runs, workflows, offers } = await w.state(w.linh);
  assert.deepEqual([runs.find(item => item.id === 'two').status, workflows.map(item => Boolean(item.closed)), offers.map(item => item.run)], ['active', [false, false], []]);
  await a.push();
  assert.equal(pictures('shop-web').length, count + 1);
});

test('an answer that did not arrive is not taken along to another site', { timeout: 60_000 }, async t => {
  const w = await world(t), api = w.clone('shop-api'), web = w.clone('shop-web'), a = w.open([api, web], { runs: [run('one', api), waiting('two', web)] });
  await a.connect({ share: ['approvals'] });
  await a.folders([]);
  const offer = (await w.state(w.linh)).offers.find(item => item.run === 'two');
  await w.linh('/api/decide', { offer: offer.id, seal: offer.seal });
  traffic.answer = (path, body) => path === '/api/ingest' && body ? new Response('{}', { status: 503 }) : undefined;
  await a.until(() => a.notices.some(item => /was not carried out/.test(item.text)), 'the refusal');
  const other = await withAdmin(t, undefined, Date.now());
  await other.addUser('linh', 'Member');
  Object.assign(traffic, { sent: [], answer: undefined });
  await a.connect({ at: { base: other.base, token: (await other.addMachine('linh')).token }, pick: [] });
  assert.deepEqual([pictures('shop-web'), lastOf('shop-api').decided], [[], undefined]);
});

test('a deploy is named after the repository it is of, also when the order of the folders changed', { timeout: 60_000 }, async t => {
  const w = await world(t), api = w.clone('shop-api'), web = w.clone('shop-web'), a = w.open([api, web], { runs: [run('one', api)] }), now = Date.now();
  await a.connect();
  a.close();
  // The first folder of the workspace has the target '.', whichever folder is home.
  const made = (id, folders) => { const item = run(id, folders, { status: 'done', finished: now - 3000, steps: [step({ status: 'done' })] }); item.trees = item.trees.map(tree => ({ ...tree, commit: 'c1', files: 1, pushed: { time: now - 2000 }, deploy: { from: 'dev', to: 'build', time: now - 1000 } })); return item; };
  const b = w.open([web, api], { like: a, again: true, runs: [run('one', api), made('two', web), made('both', [web, api])] });
  await b.push();
  assert.deepEqual(lastOf('shop-web').runs.map(item => [item.id, item.deploys.map(deploy => deploy.repo)]), [['two', ['shop-web']], ['both', ['shop-web', 'shop-api']]]);
});

test('a folder that is picked after the workspace was connected: the question and the agreement say where its earlier runs go', { timeout: 60_000 }, async t => {
  const w = await world(t), api = w.clone('shop-api'), web = w.clone('shop-web'), a = w.open([api, web], { runs: [run('one', api), run('two', web)] });
  await a.connect({ pick: [] });
  assert.equal(folderQuestion(a).items[0].detail, 'Its runs go to a project of their own.', 'on a first connect that holds for all of them');
  await a.folders(['shop-web']);
  assert.equal(folderQuestion(a).items[0].detail, 'Runs from now on go to a project of their own, earlier ones to shop-api.');
  assert.match(consentOf(a), /Runs in shop-web that started before now go to shop-api\./);
  assert.deepEqual(await w.shown(), { one: 'shop-api', two: 'shop-api' });
  await a.folders(['shop-web']);
  assert.equal(folderQuestion(a).items[0].detail, 'Its runs go to a project of their own.', 'the time of the first yes stays');
  assert.doesNotMatch(consentOf(a), /before now/);
});

test('the notice after Folders… and Connect says of each project whether it was sent, and what the other host still needs', { timeout: 60_000 }, async t => {
  const w = await world(t), api = w.clone('shop-api'), web = w.clone('shop-web'), code = w.open([api, web], { runs: [run('one', api)] });
  await code.connect({ pick: [] });
  refuse('shop-web');
  await code.folders(['shop-web']);
  assert.equal(said(code), `shop-api is sent to ${w.base}. shop-web is not sent: The operations web answered 409: It belongs to another workspace.`);
  await code.connect();
  assert.equal(said(code), `This project is now sent to ${w.base}. shop-web is not sent: The operations web answered 409: It belongs to another workspace.`);
  traffic.answer = undefined;
  await code.folders(['shop-web']);
  assert.equal(said(code), `shop-api and shop-web are sent to ${w.base}.`);
  await code.folders([]);
  assert.equal(said(code), `shop-api is sent to ${w.base}.`);
  code.close();
  const daemon = await daemonOf(w, code, [api, web]);
  await daemon.connect({ pick: [] });
  const again = w.open([api, web], { like: code, again: true });
  await again.folders(['shop-web']);
  assert.equal(said(again), 'Your choice is saved. The xDev AI page on this computer sends this project now. This window goes on when that one stops. That one sends shop-web only after a yes in Folders… there too.');
  await daemon.push();
  assert.equal(lastOf().project.name, 'shop-api');
});
