// Every workspace folder is a project of the operations web: the acceptance checks of docs/specs/2026-12-23-folder-projects-design.md, against a real site.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');
const { test } = require('node:test');
const { withAdmin } = require('./ops-site.cjs');
const { stubHost } = require('./stub-host.cjs');
const { createObserve } = require('../dist/observe-link.js');
const { ObserveTurn } = require('../dist/observe-turn.js');
const { ApproveSnapshots, offerSourceOf } = require('../dist/squad-approve-all.js');
const { SquadArtifacts } = require('../dist/squad-artifacts.js');
const { SquadCustomizations } = require('../dist/squad-customizations.js');
const { SquadMemory } = require('../dist/squad-memory.js');
const { workspaceKey } = require('../dist/squad-state.js');

/** What went to the site, as { path, body }; `answerFor` may answer a request in its place. */
let sent = [], answerFor;
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, options = {}) => {
  const path = String(url).replace(/^http:\/\/[^/]+/, ''), machine = Boolean(options.headers?.Authorization ?? options.headers?.authorization);
  if (machine) sent.push({ path, body: options.body ? JSON.parse(options.body) : undefined, text: `${path} ${options.body ?? ''}` });
  return (machine && answerFor?.(path, options.body)) || realFetch(url, options);
};
const pictures = name => sent.filter(({ path, body }) => path === '/api/ingest' && body && (!name || body.project.name === name)).map(({ body }) => body);
const lastOf = name => pictures(name).at(-1);

/** The site with linh, and a folder for the clones of linh's computer. */
async function world(t) {
  t.mock.timers.enable({ apis: ['setInterval'] });
  sent = [];
  answerFor = undefined;
  const site = await withAdmin(t, undefined, Date.now()), root = realpathSync(mkdtempSync(join(tmpdir(), 'xdev-folders-')));
  const linh = await site.addUser('linh', 'Member'), machine = await site.addMachine('linh'), links = [];
  t.after(() => { for (const link of links) link.dispose(); rmSync(root, { recursive: true, force: true, maxRetries: 5 }); });
  const clone = (name, remote = `https://git.example.com/shop/${name}.git`) => {
    const path = join(root, name);
    mkdirSync(path, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: path });
    if (remote) execFileSync('git', ['remote', 'add', 'origin', remote], { cwd: path });
    return { name, path };
  };
  /**
   * A host with this workspace open. `like` is an earlier one with the same data folder; with `again` it is that host after a restart, with its agreement and
   * token. `pick`: the names of the folders a person picks (default: what is picked beforehand).
   */
  const open = (folders, { like, again, here = 'window', token = machine.token, name = here === 'page' ? 'The xDev AI page' : 'VS Code', runs = like?.squad.runs ?? [], file = 'shop' } = {}) => {
    const data = like?.data ?? mkdtempSync(join(root, 'data-'));
    const self = { data, pick: undefined, asked: [], notices: [], calls: [], audited: [], errors: [] };
    const host = stubHost({
      folders, dataFolder: data, workspaceFile: `file://${join(root, `${file}.code-workspace`)}`,
      answers: {
        input: ({ title }) => /address/.test(title) ? site.base : token,
        pick: items => items.find(item => item.way === (again ? 'keep' : 'token')) ?? items.find(item => item.way === 'token'),
        pickMany(items, { title }) {
          self.asked.push({ title, items });
          if (/what else/.test(title)) return items.filter(item => self.share.includes(item.key));
          if (/say yes/.test(title)) return items;
          return items.filter(item => self.pick ? self.pick.includes(item.label) : item.picked);
        },
        notify(level, text, options = {}) {
          (options.modal ? self.asked : self.notices).push({ level, text, ...options });
          return options.modal ? options.buttons[0] : undefined;
        }
      }
    });
    if (again) {
      host.store = like.host.store;
      host.secrets = like.host.secrets;
      host.settings = like.host.settings;
    }
    const squad = {
      runs, busyRuns: [], approver: 'human', snapshot() { return { runs: this.runs, busyRuns: this.busyRuns, workflow: this.workflow, plan: this.plan, approver: this.approver }; },
      currentStep: item => item.steps.findIndex(step => step.status !== 'done'), stepActivity: async () => undefined, workflowReport: () => '# Report', evidenceFile: () => ({ markdown: '# Evidence' }), defaultBudget: () => undefined,
      runStep: async id => { self.calls.push(['runStep', id]); return { finished: new Promise(() => {}) }; },
      approveSnapshots: new ApproveSnapshots(), pendingSource: () => ({ ...offerSourceOf(squad), maxParallel: 3, working: squad.busyRuns.length }), batchApplied() {},
      customizations: new SquadCustomizations(host.store.workspaceState), memory: new SquadMemory(host.store.workspaceState), artifacts: new SquadArtifacts(join(root, 'artifacts', file))
    };
    if (like) Object.assign(squad, { workflow: like.squad.workflow, plan: like.squad.plan });
    const link = createObserve(host, squad, { record: async (...entry) => { self.audited.push(entry); }, read: async () => self.audit ?? [] }, {
      version: '1.0.0', here, turn: new ObserveTurn(join(data, 'squad-state', `${workspaceKey(host.workspace.identity())}.observe.json`), name),
      overview: async () => ({ accounts: [{ name: 'Max', provider: 'Claude Code', plan: 'max', state: 'ok', windows: [{ label: '5h', usedPercent: 10 }] }], runs: squad.runs.map(item => ({ id: item.id, title: item.prompt, state: item.steps[0].question ? 'blocked' : 'working', question: item.steps[0].question })) })
    });
    links.push(link);
    return Object.assign(self, {
      host, squad, link, share: ['documents'],
      connect: options => { Object.assign(self, options); return link.connect(); },
      folders: pick => { self.pick = pick; return link.folders(); },
      push: () => squad.observe.push(),
      status: () => squad.observe.status(),
      close: () => link.dispose(),
      /** Looks again, as the host does every second, until `check` holds. */
      async until(check, what) {
        for (const end = Date.now() + 20_000; Date.now() < end;) {
          t.mock.timers.tick(1_000);
          await wait(10);
          const value = await check();
          if (value) return value;
        }
        return assert.fail(`Waited in vain for ${what}.`);
      }
    });
  };
  /** The runs on the site, as their project's name, by id; and what they cost. */
  const state = async (who = site.admin) => (await who('/api/state')).data;
  const shown = async () => {
    const { runs, projects } = await state(), names = new Map(projects.map(item => [item.id, item.name]));
    return Object.fromEntries(runs.map(item => [item.id, names.get(item.p)]).sort());
  };
  return { ...site, root, linh, machine, clone, open, state, shown, cost: async () => (await state()).runs.reduce((sum, item) => sum + item.cost, 0) };
}

const step = (extra = {}) => ({ role: 'Implement', profile: 'Max', brief: 'private', status: 'running', costUsd: 1, tokens: 10, ms: 60_000, attempts: 1, ...extra });
const run = (id, folders, extra = {}) => ({
  id, request: 'r', prompt: `Do ${id}`, time: Date.now() - 60_000, status: 'active', sessions: [], costUsd: 1, steps: [step()],
  trees: [folders].flat().map(({ name, path }, at) => ({ target: at ? name : '.', repo: path, path: `${path}-wt-${id}`, base: 'b0', branch: `xdev/squad/${id}` })), ...extra
});
const waiting = (id, folders, extra = {}) => run(id, folders, { steps: [step({ status: 'pending', costUsd: undefined })], costUsd: 0, ...extra });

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
  // An agreement of 0.44.0: no word of folders, and no record.
  const extras = { activity: false, documents: true, library: false, approvals: false };
  await a.host.store.workspaceState.update('xdevAi.observe.agreed', { base: w.base, ...extras });
  await a.host.secrets.store('xdevAi.observe.connection', JSON.stringify({ base: w.base, token: w.machine.token }));
  for (const [key, value] of Object.entries({ url: w.base, enabled: true, ...extras })) await a.host.settings.update(`xdevAi.observe.${key}`, value, 'workspace');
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
  for (const { text } of sent) assert.doesNotMatch(text, /quarry|latecomer|hidden|mixed|"later"/i);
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
  for (const [host, token] of [[code, w.machine.token], [daemon, pc.token]]) {
    await host.host.store.workspaceState.update('xdevAi.observe.agreed', { base: w.base, activity: false, documents: false, library: false });
    await host.host.secrets.store('xdevAi.observe.connection', JSON.stringify({ base: w.base, token }));
    for (const [key, value] of Object.entries({ url: w.base, enabled: true })) await host.host.settings.update(`xdevAi.observe.${key}`, value, 'workspace');
  }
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
  answerFor = (path, body) => path === '/api/ingest' && body?.includes('"name":"shop-web"') && new Response(JSON.stringify({ error: 'This project is already sent to another workspace of this operations web.' }), { status: 409 });
  const a = w.open([api, web], { runs: [run('one', api), run('two', web)] });
  await a.connect();
  assert.deepEqual(await w.shown(), { one: 'shop-api' });
  const line = await a.link.line();
  assert.equal(line.state, 'on');
  assert.match(line.text, /shop-web is not sent: The operations web answered 409: This project is already sent to another workspace/);
  assert.match((await a.status()).projects[1].lastError, /409/);
  answerFor = () => new Response('{}', { status: 401 });
  await assert.rejects(a.push(), /did not accept the token/);
  const count = sent.length;
  await assert.rejects(a.push(), /did not accept the token/);
  assert.equal(sent.length, count);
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
  const file = join(a.data, 'squad-state', `${workspaceKey(a.host.workspace.identity())}.folders.json`);
  const [record] = Object.values(JSON.parse(readFileSync(file, 'utf8')));
  assert.deepEqual([record.folders.map(item => [item.name, item.sent]), /^[0-9a-f]{16}$/.test(record.source)], [[['shop-api', true], ['shop-web', true]], true]);
});
