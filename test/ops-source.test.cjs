// Pictures of several windows of one computer: docs/specs/2026-12-23-folder-projects-design.md, part 6 and its checks 9 and 10, and choices 22, 23 and 31 of its plan.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { Store, readPayload } = require('../server/store.cjs');
const { Push } = require('../server/push.cjs');
const { valueCsv, valueRows } = require('../server/value.cjs');

const p = 'a'.repeat(16), code = { id: 'code', owner: 'linh', w: 'w1' }, daemon = { id: 'daemon', owner: 'linh', w: 'w1' };
const one = '1'.repeat(16), two = '2'.repeat(16), user = { username: 'linh', role: 'Member', w: 'w1' };
const directory = { machines: [code, daemon].map(machine => ({ ...machine, label: machine.id })), users: [] };
const offerOf = (run, seal = 'f') => ({ id: Buffer.from(run.padEnd(8, '0').slice(0, 8)).toString('hex'), kind: 'step', run, title: run, seal: seal.repeat(64), shown: { step: { role: 'Implement', title: 't', index: 0, count: 1 } } });
const run = (id, extra = {}) => ({ id, title: id, status: 'active', state: 'waiting', step: 0, startedAt: '2026-12-23T00:00:00Z', steps: [{ role: 'Implement', status: 'pending' }], ...extra });
const flow = (id, extra = {}) => ({ id, title: id, stages: ['Requirements', 'Design'], stage: 0, draft: true, runs: [], ...extra });
const picture = (source, runs, workflow, extra = {}) => ({
  v: 1, ...(source ? { source } : {}), extension: '0.45.0', project: { id: p, name: 'shop' }, planTasks: 0, runs: runs.map(item => typeof item === 'string' ? run(item) : item), workflow: workflow ? flow(workflow) : null,
  accounts: [], audit: [], ...extra
});

function site(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'xdev-source-')), clock = { now: Date.parse('2026-12-23T08:00:00Z') };
  const open = () => ({ store: new Store(dir, { now: () => clock.now }), push: new Push(dir, { now: () => clock.now }) });
  const kept = { clock, ...open() };
  t.after(() => { kept.store.close(); kept.push.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return Object.assign(kept, {
    send(machine, body) {
      const payload = readPayload(body, clock.now);
      kept.store.ingest(machine, payload);
      const others = [code, daemon].filter(other => other !== machine).map(other => other.id);
      return kept.push.picture({ machine: machine.id, others, w: 'w1', p, m: 'linh', project: 'shop', payload }, () => ['linh']).map(event => `${event.kind}:${event.run ?? event.workflow}`);
    },
    reopen() { kept.store.close(); kept.push.close(); Object.assign(kept, open()); },
    runs: () => Object.fromEntries([...kept.store.runs.values()].map(item => [item.id, item.gone ? 'gone' : item.status])),
    flows: () => Object.fromEntries([...kept.store.workflows.values()].map(item => [item.id, item.closed ? 'closed' : 'open'])),
    offers: () => kept.store.state(user, directory).offers.map(offer => offer.run).sort(),
    decide(id, runId) { return kept.store.decide(id.repeat(16), { username: 'linh', name: 'LINH' }, kept.store.findOffer(user, offerOf(runId).id), { from: 'x' }); }
  });
}

test('9: two windows with the same project keep their runs and workflows apart, and a run that one of them removed is gone', t => {
  const s = site(t);
  for (let round = 0; round < 2; round++) {
    s.send(code, picture(one, ['run-1', 'run-1b'], 'wf-1'));
    s.send(code, picture(two, ['run-2'], 'wf-2'));
    assert.deepEqual(s.runs(), { 'run-1': 'active', 'run-1b': 'active', 'run-2': 'active' });
    assert.deepEqual(s.flows(), { 'wf-1': 'open', 'wf-2': 'open' });
  }
  s.send(code, picture(one, ['run-1'], 'wf-3'));
  assert.deepEqual(s.runs(), { 'run-1': 'active', 'run-1b': 'gone', 'run-2': 'active' });
  assert.deepEqual(s.flows(), { 'wf-1': 'closed', 'wf-2': 'open', 'wf-3': 'open' });
  // The same id from another person says nothing about the runs of this one.
  s.store.ingest({ id: 'x', owner: 'minh', w: 'w1' }, readPayload(picture(one, [])));
  assert.equal(s.runs()['run-1'], 'active');
  assert.ok(!JSON.stringify(s.store.state(user, directory)).includes(one), 'the page is not told the id of a window');
});

test('9: each window has its own offers, and is given only the yes to them, whichever asks first', t => {
  const s = site(t);
  s.send(code, picture(one, ['run-1'], undefined, { offers: [offerOf('run-1')] }));
  s.send(code, picture(two, ['run-2'], undefined, { offers: [offerOf('run-2')] }));
  assert.deepEqual(s.offers(), ['run-1', 'run-2']);
  s.decide('d', 'run-1');
  assert.deepEqual(s.store.decisionsFor('code', p, two), []);
  assert.deepEqual(s.store.decisionsFor('code', p, undefined), [], 'nor does an older window beside them get it');
  assert.deepEqual(s.store.decisionsFor('code', p, one).map(item => item.id), ['d'.repeat(16)]);
  // The answer of the other window counts for nothing.
  s.send(code, picture(two, ['run-2'], undefined, { decided: [{ id: 'd'.repeat(16), ok: false, message: 'This computer did not offer this.' }] }));
  assert.equal(s.store.decisions[0].state, 'taken');
  s.send(code, picture(one, ['run-1'], undefined, { decided: [{ id: 'd'.repeat(16), ok: true }] }));
  assert.equal(s.store.decisions[0].state, 'done');
});

test('9: a window that closes: its offers end after fifteen minutes, and its runs are silent, while the other goes on', t => {
  const s = site(t);
  s.send(code, picture(one, ['run-1'], undefined, { offers: [offerOf('run-1')] }));
  for (let minutes = 0; minutes < 20; minutes += 5) {
    s.send(code, picture(two, ['run-2'], undefined, { offers: [offerOf('run-2')] }));
    s.clock.now += 5 * 60_000;
  }
  s.send(code, picture(two, ['run-2'], undefined, { offers: [offerOf('run-2')] }));
  assert.deepEqual(s.offers(), ['run-2']);
  assert.ok(s.clock.now - s.store.findOffer(user, offerOf('run-1').id).last > 15 * 60_000, 'a yes that comes late is told that the machine is silent');
  assert.deepEqual(s.store.state(user, directory).runs.map(item => [item.id, item.stale]).sort(), [['run-1', true], ['run-2', false]]);
});

test('9: no phone is told twice by two windows, nor by VS Code and the daemon that take turns', t => {
  const s = site(t);
  assert.deepEqual(s.send(code, picture(one, [], undefined)), []);
  assert.deepEqual(s.send(code, picture(two, [], undefined)), []);
  assert.deepEqual(s.send(code, picture(one, ['run-1'], 'wf-1')), ['stage:wf-1', 'step:run-1']);
  for (const [machine, source, runs, workflow] of [[code, two, [], undefined], [code, one, ['run-1'], 'wf-1'], [daemon, one, ['run-1'], 'wf-1'], [code, two, [], undefined], [code, one, ['run-1'], 'wf-1']]) {
    assert.deepEqual(s.send(machine, picture(source, runs, workflow)), []);
  }
  // Answered, and it waits again: told again.
  assert.deepEqual(s.send(daemon, picture(one, [run('run-1', { state: 'working' })], 'wf-1')), []);
  s.reopen();
  assert.deepEqual(s.send(code, picture(one, ['run-1'], 'wf-1')), ['step:run-1']);
});

test('9: VS Code and the daemon of one workspace take turns: an offer and its waiting yes go along, and one that was fetched does not', t => {
  const s = site(t), offers = [offerOf('run-1'), offerOf('run-1b')];
  s.send(code, picture(one, ['run-1', 'run-1b'], undefined, { offers }));
  s.decide('d', 'run-1');
  assert.equal(s.store.decisionsFor('code', p, one).length, 1);
  s.decide('e', 'run-1b');
  s.send(daemon, picture(one, ['run-1', 'run-1b'], undefined, { offers }));
  assert.deepEqual(s.offers(), ['run-1', 'run-1b'], 'each is there once');
  assert.deepEqual(s.store.decisionsFor('daemon', p, one).map(item => item.id), ['e'.repeat(16)]);
  assert.deepEqual(s.runs(), { 'run-1': 'active', 'run-1b': 'active' });
  s.send(daemon, picture(one, ['run-1'], undefined));
  assert.deepEqual([s.runs()['run-1b'], s.offers()], ['gone', []]);
});

test('10: without a source everything is compared as before; the first picture with one takes over what it reports, and what was removed is gone', t => {
  const s = site(t);
  s.send(code, picture(undefined, ['run-1', 'run-2'], 'wf-1', { offers: [offerOf('run-1')] }));
  s.decide('d', 'run-1');
  s.send(code, picture(undefined, ['run-1'], 'wf-1', { offers: [offerOf('run-1')] }));
  assert.deepEqual(s.runs(), { 'run-1': 'active', 'run-2': 'gone' });
  s.send(code, picture(undefined, ['run-1', 'run-3'], 'wf-1', { offers: [offerOf('run-1')] }));
  s.reopen();
  // xDev AI was updated: run-3 was removed meanwhile, and the yes that waits is still for this window.
  assert.deepEqual(s.send(code, picture(one, ['run-1'], 'wf-2', { offers: [offerOf('run-1')] })), ['stage:wf-2'], 'only what is new is told');
  assert.deepEqual([s.runs(), s.flows(), s.offers()], [{ 'run-1': 'active', 'run-2': 'gone', 'run-3': 'gone' }, { 'wf-1': 'closed', 'wf-2': 'open' }, ['run-1']]);
  assert.equal(s.store.decisionsFor('code', p, one).length, 1);
  // From now on another window leaves it alone.
  s.send(code, picture(two, [], undefined));
  assert.equal(s.runs()['run-1'], 'active');
  assert.equal(readPayload(picture('not an id', [])).source, undefined);
});

test('8: a change in two projects has the time and cost of each part and no saving, in the page, the sums and the file', t => {
  const s = site(t), other = 'b'.repeat(16), hour = 3_600_000, ago = hours => new Date(s.clock.now - hours * hour).toISOString();
  const done = (id, cost, extra) => run(id, {
    status: 'done', state: 'done', startedAt: ago(5), finishedAt: ago(4), deliveredAt: ago(3), branch: 'x', costUsd: cost, check: { state: 'passed', reasons: [] },
    steps: [{ role: 'Implement', status: 'done', attempts: 1, costUsd: cost, tokens: 10, ms: 60_000 }], ...extra
  });
  const batch = 'plan-1', started = { ...flow('wf-1', { draft: false }), startedAt: ago(6), runs: ['api', 'web'] };
  const send = (project, runs, workflow) => s.send(code, { ...picture(one, runs), project: { id: project, name: project }, workflow });
  send(p, [done('api', 2, { batch, spans: true }), done('alone', 1)], started);
  send(other, [done('web', 3, { batch, spans: true })], started);
  // A plan without a workflow in both, and a value that is no yes.
  assert.equal(readPayload(picture(one, [run('x', { spans: 'yes' })])).runs[0].spans, undefined);
  const baseline = { hours: 6, leadHours: 8, rate: 10, currency: 'USD', usdRate: 1 }, baselines = new Map([[p, baseline], [other, baseline]]);
  const value = project => valueRows([...s.store.runs.values()], [...s.store.workflows.values()], baselines, { days: 30, project }, s.clock.now);
  const [here, there] = [value(p), value(other)];
  assert.deepEqual(there.rows.map(row => [row.id, row.counted, row.leadMs, row.costUsd, row.savedHours, row.savedMoney, row.fasterHours, row.saving]), [['wf-1', true, 3 * hour, 3, null, null, null, 'spans']]);
  const total = ({ totals }) => [totals.counted, totals.costUsd, totals.spans, totals.moneyLeftOut];
  assert.deepEqual([total(here), total(there)], [[2, 3, 1, 0], [1, 3, 1, 0]]);
  assert.equal(here.totals.savedHours, here.rows.find(row => row.id === 'alone').savedHours);
  assert.equal(there.totals.savedMoney, 0);
  const [line] = valueCsv(there.rows.map(row => ({ ...row, project: 'web', member: 'linh' })), baseline).split('\r\n').slice(1);
  assert.match(line, /,yes,spans,8,,6,10,USD,1,,$/);
});

test('what a picture names in `elsewhere` is still there: it is not gone, not closed, and no phone is told of it again', t => {
  const s = site(t), others = extra => picture(one, ['mine'], undefined, extra);
  s.send(code, picture(one, []));
  assert.deepEqual(s.send(code, picture(one, ['mine', 'theirs', 'removed'], 'wf-1')), ['stage:wf-1', 'step:mine', 'step:theirs', 'step:removed']);
  assert.deepEqual(s.send(daemon, others({ elsewhere: ['theirs', 'wf-1', 'unknown', 5, null] })), []);
  assert.deepEqual([s.runs(), s.flows()], [{ mine: 'active', theirs: 'active', removed: 'gone' }, { 'wf-1': 'open' }]);
  assert.deepEqual(s.send(code, picture(one, ['mine', 'theirs'], 'wf-1')), [], 'told before');
  s.send(daemon, others({}));
  assert.deepEqual([s.runs(), s.flows()], [{ mine: 'active', theirs: 'gone', removed: 'gone' }, { 'wf-1': 'closed' }]);
  assert.deepEqual(readPayload(picture(one, [])).elsewhere, []);
});

test('a run is in one project: sent under another one, it moves there with its log, and what it used counts once', t => {
  const s = site(t), other = 'b'.repeat(16), used = (cost, extra) => run('run-1', { state: 'working', steps: [{ role: 'Implement', status: 'running', attempts: 1, costUsd: cost, tokens: 10, ms: 60_000, account: 'Max' }], ...extra });
  const send = (machine, project, runs, extra) => { const payload = readPayload({ ...picture(one, runs, undefined, extra), project: { id: project, name: project } }, s.clock.now); return s.store.ingest(machine, payload); };
  const live = { live: [{ run: 'run-1', step: 0, role: 'Implement', since: s.clock.now, counts: {}, items: [{ n: 1, kind: 'read', text: 'src/a.ts', time: s.clock.now }] }] };
  send(code, p, [used(2)], live);
  // The same id of another person, and one in another workspace of the site, say nothing of this run.
  send({ id: 'x', owner: 'minh', w: 'w1' }, other, [used(1)]);
  send({ id: 'y', owner: 'linh', w: 'w2' }, 'c'.repeat(16), [used(1)]);
  assert.equal([...s.store.runs.keys()].filter(key => key.startsWith(`${p}/linh/`)).length, 1);
  send(daemon, other, [used(3)]);
  const key = `${other}/linh/run-1`, mine = [...s.store.runs.values()].filter(item => item.m === 'linh' && item.p !== 'c'.repeat(16));
  assert.deepEqual([mine.map(item => [item.p, item.cost]), s.store.logLines(key).map(item => item.x)], [[[other, 3]], ['Implement · bước 1', 'src/a.ts']]);
  const spent = () => [...s.store.daily.values()].filter(row => row.m === 'linh' && row.p !== 'c'.repeat(16)).flatMap(row => [...row.groups.values(), ...row.acct.values()]).map(sum => sum.cost);
  assert.equal(spent().reduce((sum, cost) => sum + cost, 0), 6, 'three by role and three by account');
  s.reopen();
  assert.deepEqual(s.store.logLines(key).map(item => item.x), ['Implement · bước 1', 'src/a.ts']);
  // An older xDev AI sends no source, and takes no run out of a project.
  s.store.ingest(code, readPayload({ ...picture(undefined, [used(3)]), project: { id: 'd'.repeat(16), name: 'old' } }, s.clock.now));
  assert.equal(s.store.runs.has(key), true);
  s.store.runs.delete(`${'d'.repeat(16)}/linh/run-1`);
  for (const [day, row] of s.store.daily) if (row.p === 'd'.repeat(16)) s.store.daily.delete(day);
  // It goes on there, and ends once.
  send(daemon, other, [used(3, { status: 'done', state: 'done', finishedAt: new Date(s.clock.now).toISOString() })]);
  send(code, p, [used(3, { status: 'done', state: 'done', finishedAt: new Date(s.clock.now).toISOString() })]);
  assert.equal([...s.store.daily.values()].filter(row => row.m === 'linh' && row.p !== 'c'.repeat(16)).reduce((sum, row) => sum + row.runs, 0), 1);
});

test('a run whose log cannot be moved stays in its project, and the next picture moves both', t => {
  const s = site(t), other = 'b'.repeat(16), working = run('run-1', { state: 'working', steps: [{ role: 'Implement', status: 'running', attempts: 1, costUsd: 2, tokens: 10, ms: 60_000, account: 'Max' }] });
  const send = (project, extra) => s.store.ingest(code, readPayload({ ...picture(one, [working], undefined, extra), project: { id: project, name: project } }, s.clock.now));
  send(p, { live: [{ run: 'run-1', step: 0, role: 'Implement', since: s.clock.now, counts: {}, items: [{ n: 1, kind: 'read', text: 'src/a.ts', time: s.clock.now }] }] });
  const full = t.mock.method(fs, 'renameSync', () => { throw Object.assign(new Error('ENOSPC: no space left on device, rename'), { code: 'ENOSPC' }); });
  assert.throws(() => send(other), { code: 'ENOSPC' });
  full.mock.restore();
  assert.deepEqual([...s.store.runs.keys()], [`${p}/linh/run-1`]);
  send(other);
  assert.deepEqual([[...s.store.runs.keys()], s.store.logLines(`${other}/linh/run-1`).map(item => item.x)], [[`${other}/linh/run-1`], ['Implement · bước 1', 'src/a.ts']]);
  const costs = [...s.store.daily.values()].flatMap(row => [...row.groups.values()]).map(sum => sum.cost);
  assert.equal(costs.reduce((sum, cost) => sum + cost, 0), 2, 'what it used counts once');
});

test('what no window reports for thirty days is over: a workspace that is gone never says so', t => {
  const s = site(t), days = count => { s.clock.now += count * 86_400_000; };
  s.send(code, picture(one, ['lost'], 'wf-lost'));
  for (let day = 0; day < 29; day += 7) {
    s.send(code, picture(two, ['here'], 'wf-here'));
    days(7);
    s.store.prune();
  }
  assert.deepEqual([s.runs(), s.flows()], [{ lost: 'gone', here: 'active' }, { 'wf-lost': 'closed', 'wf-here': 'open' }]);
  // A computer that comes back goes on.
  s.send(code, picture(one, ['lost'], 'wf-lost'));
  assert.deepEqual([s.runs(), s.flows()], [{ lost: 'active', here: 'active' }, { 'wf-lost': 'open', 'wf-here': 'open' }]);
  // Without the time of a picture, as an older server kept it, the last move of a workflow counts.
  delete s.store.workflows.get(`${p}/linh/wf-lost`).seen;
  days(29);
  s.store.prune();
  assert.equal(s.flows()['wf-lost'], 'closed');
});
