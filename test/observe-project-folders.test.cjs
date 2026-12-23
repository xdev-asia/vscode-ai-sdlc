// Every workspace folder is a project of the operations web: the acceptance checks of docs/specs/2026-12-23-folder-projects-design.md, against a real site.
const assert = require('node:assert/strict');
const { mkdirSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { lastOf, pictures, recordFile, run, step, traffic, waiting, world } = require('./project-folders.cjs');

test('1, 2, 11: a first connect sends every folder that is picked as its own project, with its older runs; a run in two of them shows once', { timeout: 60_000 }, async t => {
  const w = await world(t), api = w.clone('shop-api'), web = w.clone('shop-web'), docs = w.clone('shop-docs', null);
  mkdirSync(join(w.root, 'pictures'));
  const a = w.open([api, web, docs, { name: 'pictures', path: join(w.root, 'pictures') }], { runs: [run('one', api, { time: 1 }), run('two', web, { time: 1 }), run('both', [web, api]), run('none', [])] });
  await a.connect();
  const question = a.asked.find(item => /Which other folders/.test(item.title));
  assert.equal(question.title, 'shop-api is sent. Which other folders are sent too?');
  assert.deepEqual(question.items.map(item => [item.label, item.picked, /no git remote/.test(item.detail)]), [['shop-web', true, false], ['shop-docs', true, true]], 'a folder without a repository has no runs');
  const { detail } = a.asked.find(item => item.modal);
  assert.match(detail, /each as its own project: shop-api, shop-web, shop-docs\. The workflow with its documents, the library and the audit log go to shop-api\./);
  assert.deepEqual(await w.shown(), { both: 'shop-web', none: 'shop-api', one: 'shop-api', two: 'shop-web' });
  assert.equal(await w.cost(), 4);
  assert.deepEqual((await w.state()).projects.map(item => item.name).sort(), ['shop-api', 'shop-docs', 'shop-web'], 'a project without a run is there too');
  assert.equal(new Set(pictures().map(body => body.source)).size, 1);
  for (const body of pictures()) assert.equal(body.accounts.length, 1, 'each picture has the accounts');
  const status = await a.status();
  assert.deepEqual([status.project.name, status.projects.map(item => [item.name, Boolean(item.lastSentAt), item.lastError])], ['shop-api', [['shop-api', true, undefined], ['shop-web', true, undefined], ['shop-docs', true, undefined]]]);
  const line = await a.link.line();
  assert.match(line.text, /^Connected to http:\S+, workspace “Workspace”: shop-api, shop-web, shop-docs\.$/);
  assert.equal(line.folders, true);
});

test('3, 4: a workspace connected before goes on as it was until a person chooses; then new runs go to their folder, and older ones stay where they are', { timeout: 60_000 }, async t => {
  const w = await world(t), api = w.clone('shop-api'), web = w.clone('shop-web');
  const a = w.open([api, web], { runs: [run('one', api), run('two', web)] });
  await a.connectedBefore();
  await a.push();
  const { source, ...body } = lastOf();
  assert.match(source, /^[0-9a-f]{16}$/);
  assert.deepEqual([pictures().length, body.project.name, body.runs.map(item => [item.id, 'spans' in item])], [1, 'shop-api', [['one', false], ['two', false]]]);
  assert.match((await a.link.line()).text, /\. Runs in shop-web are sent under the project of the first folder: Folders… makes each its own project\.$/);
  await a.until(() => a.notices.length, 'the notice');
  assert.match(a.notices[0].text, /^Runs in shop-web go to the operations web under the project shop-api\./);
  assert.deepEqual(a.notices[0].buttons, ['Folders…']);

  await a.folders();
  a.squad.runs.push(run('three', web, { time: Date.now() + 1000 }), run('four', api, { time: Date.now() + 1000 }));
  await a.push();
  const placed = { four: 'shop-api', one: 'shop-api', three: 'shop-web', two: 'shop-api' };
  assert.deepEqual([await w.shown(), await w.cost()], [placed, 4]);
  assert.equal(a.notices.filter(item => /Folders…/.test(item.buttons)).length, 1, 'said once');

  // Disconnected and connected again, by a host that starts anew.
  await a.link.disconnect();
  a.close();
  const b = w.open([api, web], { like: a });
  await b.connect();
  assert.deepEqual([await w.shown(), await w.cost()], [placed, 4]);
  b.close();
  // The folders in another order, then without the second one, then without the one that is home.
  let last = b;
  for (const folders of [[web, api], [api], [web]]) {
    last = w.open(folders, { like: last, again: true });
    await last.push();
    assert.deepEqual([await w.shown(), await w.cost()], [placed, 4], folders.map(item => item.name).join());
    assert.equal((await last.status()).project.name, 'shop-api');
    last.close();
  }
  assert.ok((await w.state()).runs.every(item => item.status === 'active'), 'none was taken for gone');
});

test('5: a folder that is not picked, or was added later, is not sent: no request has its name, its path, or a run or a plan in it', { timeout: 60_000 }, async t => {
  const w = await world(t), api = w.clone('shop-api'), web = w.clone('shop-web'), secret = w.clone('quarry'), late = w.clone('latecomer');
  const a = w.open([api, web, secret], { runs: [
    run('one', api, { steps: [step({ status: 'blocked', question: `See ${secret.path}/a.ts and ${web.path}/b.ts` })] }), run('hidden', secret), run('mixed', [api, secret]), run('later', late)
  ] });
  a.squad.workflow = { id: 'w1', version: 2, brief: 'A shop', approved: ['# Requirements', '# Design', '# Plan for quarry'], draft: 'quarry is next', time: 1, runs: ['one', 'hidden'] };
  a.squad.plan = { id: 'p1', jobs: [{ role: 'Implement', brief: 'b', profile: 'Max', kind: 'claude', accountId: 'a', repo: 'quarry' }, { role: 'Implement', brief: 'b', profile: 'Max', kind: 'claude', accountId: 'a', repo: 'shop-web' }], preflight: [] };
  a.audit = [{ at: new Date().toISOString(), source: 'user', action: 'squad_send', ok: false, error: 'No branch in quarry.' }];
  await a.connect({ pick: ['shop-web'], share: ['documents', 'approvals'] });
  assert.match(a.asked.find(item => item.modal).detail, /Not sent: quarry\. A run or a plan that works in one of them is not sent either\./);
  const again = w.open([api, web, secret, late], { like: a, again: true });
  again.audit = a.audit;
  a.close();
  await again.push();
  for (const { text } of traffic.sent) assert.doesNotMatch(text, /quarry|latecomer|hidden|mixed|"later"/i);
  assert.deepEqual(await w.shown(), { one: 'shop-api' });
  const home = lastOf('shop-api');
  assert.match(home.runs[0].note, /^See <folder>\/a\.ts and shop-web\/b\.ts$/);
  assert.deepEqual([home.runs[0].spans, home.workflow.runs, home.audit[0].error], [true, ['one'], 'It names a folder that is not sent.']);
  assert.deepEqual([...new Set(pictures('shop-api').flatMap(body => body.documents ?? []).map(item => item.name))], ['Requirements', 'Design'], 'from the plan on, the texts name repositories');
  assert.equal(home.offers, undefined, 'no plan and no stage that works there');
  await again.until(() => again.notices.some(item => /^latecomer is not sent/.test(item.text)), 'the notice about the folder that was added');
  assert.match((await again.link.line()).text, /: shop-api, shop-web\. Not sent: quarry, latecomer\.$/);
  // The plan in the folders that are sent is offered.
  again.squad.plan = { ...a.squad.plan, id: 'p2', jobs: a.squad.plan.jobs.slice(1) };
  await again.push();
  assert.deepEqual(lastOf('shop-api').offers.map(item => item.kind), ['all', 'plan']);
});

test('6: a daemon with an agreement from before sends only what goes to home, and says so; no run is in two projects', { timeout: 60_000 }, async t => {
  const w = await world(t), api = w.clone('shop-api'), web = w.clone('shop-web');
  const pc = await w.addMachine('linh', 'linh-pc (xDev AI web)');
  const code = w.open([api, web], { runs: [run('one', api), run('old', web)] });
  const daemon = w.open([api, web], { like: code, here: 'page', token: pc.token });
  // Both were connected before the folders were chosen.
  for (const host of [code, daemon]) await host.connectedBefore();
  await code.push();
  await code.folders();
  code.squad.runs.push(run('new', web, { time: Date.now() + 1000 }));
  await code.push();
  const placed = { new: 'shop-web', old: 'shop-api', one: 'shop-api' };
  assert.deepEqual(await w.shown(), placed);
  code.close();
  await daemon.push();
  assert.deepEqual([await w.shown(), await w.cost()], [placed, 3]);
  assert.deepEqual(lastOf().runs.map(item => item.id), ['one', 'old']);
  assert.equal((await w.state()).runs.find(item => item.id === 'new').status, 'active');
  assert.match((await daemon.link.line()).text, /shop-web: chosen in the other host of this computer, and not sent from here until you say yes in Folders… here too\.$/);
  assert.deepEqual((await daemon.status()).folders.needYesHere, ['shop-web']);
  await daemon.folders();
  assert.deepEqual([lastOf('shop-web').runs.map(item => item.id), await w.shown(), await w.cost()], [['new'], placed, 3]);
});

test('7: a yes to a run of the second folder is carried out once; who sees one project is offered nothing of the other, also in Approve all', { timeout: 60_000 }, async t => {
  const w = await world(t), api = w.clone('shop-api'), web = w.clone('shop-web');
  const a = w.open([api, web], { runs: [waiting('one', api), waiting('two', web)] });
  await a.connect({ share: ['approvals'] });
  const ids = Object.fromEntries((await w.state()).projects.map(item => [item.name, item.id]));
  const lead = await w.addUser('khoa', 'Lead', [ids['shop-web']]);
  const { offers, runs } = await w.state(lead);
  assert.deepEqual([runs.map(item => item.id), offers.map(item => [item.kind, item.run])], [['two'], [['all', undefined], ['step', 'two']]]);
  assert.ok(!JSON.stringify(offers).includes('Do one'));
  assert.deepEqual(offers[0].shown.items.map(item => item.kind), ['step']);
  const yes = async (who, offer, extra = {}) => { const { status, data } = await who('/api/decide', { offer: offer.id, seal: offer.seal, ...extra }); assert.equal(status, 200, JSON.stringify(data)); return data.decision.id; };
  const id = await yes(lead, offers[1]);
  await a.until(async () => (await w.state()).decisions.find(item => item.id === id)?.state === 'done', 'the answer');
  assert.deepEqual(a.calls, [['runStep', 'two']]);
  // A yes to all of home starts nothing of the other project.
  const all = (await w.state(w.linh)).offers.find(item => item.kind === 'all' && item.p === ids['shop-api']);
  await yes(w.linh, all, { refs: all.shown.items.map(item => item.ref) });
  await a.until(() => a.calls.length > 1, 'the batch');
  assert.deepEqual(a.calls, [['runStep', 'two'], ['runStep', 'one']]);
});

test('8: a workflow with runs in two folders is a change in each with its own cost and no saving; its documents and draft are in home', { timeout: 60_000 }, async t => {
  const w = await world(t), api = w.clone('shop-api'), web = w.clone('shop-web'), now = Date.now(), hour = 3_600_000;
  const done = (id, folder, costUsd, extra) => {
    const item = run(id, folder, { time: now - 3 * hour, status: 'done', finished: now - 2 * hour, costUsd, steps: [step({ status: 'done', costUsd, tests: '1 passed', ended: now - 2 * hour })], verify: { started: now - hour, time: now - hour, checks: [{ repo: '.', command: 'npm test', ok: true, code: 0, ms: 1, output: '' }] }, ...extra });
    item.trees[0] = { ...item.trees[0], commit: 'c1', files: 1, pushed: { time: now - hour, url: 'https://git.example.com/mr/1' } };
    return item;
  };
  const a = w.open([api, web], { runs: [done('one', api, 1), done('two', web, 2), done('part', web, 4, { combinedInto: 'one' })] });
  delete a.squad.runs[2].trees[0].pushed;
  a.squad.workflow = { id: 'w1', version: 2, brief: 'A shop', approved: ['# Requirements'], draft: '# Design', time: now - 4 * hour, runs: ['one', 'two', 'part'] };
  await a.connect();
  const [home, other] = [lastOf('shop-api'), lastOf('shop-web')];
  assert.deepEqual([home, other].map(body => [body.workflow.id, body.workflow.draft, body.workflow.runs, (body.documents ?? []).length]), [['w1', true, ['one', 'two', 'part'], 3], ['w1', false, ['two', 'part'], 0]]);
  const ids = Object.fromEntries((await w.state()).projects.map(item => [item.name, item.id]));
  for (const id of Object.values(ids)) assert.equal((await w.admin('/api/value/baseline', { project: id, hours: 6, leadHours: 24, rate: 10, currency: 'USD', usdRate: 1 }, 'PUT')).status, 200);
  for (const [name, cost] of [['shop-api', 1], ['shop-web', 6]]) {
    const { rows, totals } = (await w.admin(`/api/value?project=${ids[name]}`)).data;
    assert.deepEqual(rows.map(row => [row.id, row.counted, row.costUsd, row.saving, row.savedHours]), [['w1', true, cost, 'spans', null]], name);
    assert.deepEqual([totals.counted, totals.savedHours, totals.spans], [1, 0, 1]);
  }
});

test('9: two windows with one repository and other folders beside it: nothing of one is taken for gone, and a yes goes to the window that offered it', { timeout: 60_000 }, async t => {
  const w = await world(t), api = w.clone('shop-api'), web = w.clone('shop-web'), infra = w.clone('infra');
  const a = w.open([api, web], { runs: [waiting('one', api)], file: 'first' }), b = w.open([api, infra], { runs: [waiting('two', api)], file: 'second' });
  a.squad.workflow = { id: 'w1', version: 2, brief: 'A', approved: [], time: 1, runs: ['one'] };
  b.squad.workflow = { id: 'w2', version: 2, brief: 'B', approved: [], time: 1, runs: ['two'] };
  for (const window of [a, b]) await window.connect({ share: ['approvals'] });
  for (const window of [a, b, a]) await window.push();
  const { runs, workflows, offers } = await w.state();
  assert.deepEqual([runs.map(item => [item.id, item.status]).sort(), workflows.map(item => [item.id, Boolean(item.closed)]).sort()], [[['one', 'active'], ['two', 'active']], [['w1', false], ['w2', false]]]);
  const offer = offers.find(item => item.run === 'one');
  const { data } = await w.linh('/api/decide', { offer: offer.id, seal: offer.seal });
  await b.until(async () => (await w.state()).decisions.find(item => item.id === data.decision.id)?.state === 'done', 'the answer');
  assert.deepEqual([a.calls, b.calls], [[['runStep', 'one']], []]);
  b.squad.runs = [];
  await b.push();
  assert.deepEqual((await w.state()).runs.map(item => [item.id, item.status]).sort(), [['one', 'active'], ['two', 'stopped']]);
});

test('11: a second project that the site refuses does not hold up the first, and Team says why; a refused token stops all', { timeout: 60_000 }, async t => {
  const w = await world(t), api = w.clone('shop-api'), web = w.clone('shop-web');
  traffic.answer = (path, body) => path === '/api/ingest' && body?.includes('"name":"shop-web"') && new Response(JSON.stringify({ error: 'This project is already sent to another workspace of this operations web.' }), { status: 409 });
  const a = w.open([api, web], { runs: [run('one', api), run('two', web)] });
  await a.connect();
  assert.deepEqual(await w.shown(), { one: 'shop-api' });
  const line = await a.link.line();
  assert.equal(line.state, 'on');
  assert.match(line.text, /shop-web is not sent: The operations web answered 409: This project is already sent to another workspace/);
  assert.match((await a.status()).projects[1].lastError, /409/);
  traffic.answer = () => new Response('{}', { status: 401 });
  await assert.rejects(a.push(), /did not accept the token/);
  const count = traffic.sent.length;
  await assert.rejects(a.push(), /did not accept the token/);
  assert.equal(traffic.sent.length, count);
});

test('one folder is asked about nothing, and the record keeps a folder that is added later out', { timeout: 60_000 }, async t => {
  const w = await world(t), api = w.clone('shop-api'), web = w.clone('shop-web');
  const a = w.open([api], { runs: [run('one', api)] });
  await a.connect();
  assert.ok(!a.asked.some(item => /folders/.test(item.title ?? '')));
  assert.doesNotMatch(a.asked.find(item => item.modal).detail, /older are sent|Not sent:/);
  assert.equal((await a.link.line()).folders, undefined);
  a.close();
  const b = w.open([api, web], { like: a, again: true, runs: [run('one', api), run('two', web)] });
  await b.push();
  assert.deepEqual(await w.shown(), { one: 'shop-api' });
  await b.folders();
  assert.deepEqual(b.audited.filter(entry => entry[1] === 'observe_folders').map(entry => entry[3]), [{ url: w.base, sent: 2, notSent: 0 }]);
  b.squad.runs.push(run('three', web, { time: Date.now() + 1000 }));
  await b.push();
  assert.equal((await w.shown()).three, 'shop-web');
  const [record] = Object.values(JSON.parse(readFileSync(recordFile(a), 'utf8')));
  assert.deepEqual([record.folders.map(item => [item.name, item.sent]), /^[0-9a-f]{16}$/.test(record.source)], [[['shop-api', true], ['shop-web', true]], true]);
});
