// A folder that is not sent stays on this computer, whatever becomes of its record, its runs and its place on the disk: choices 13 to 21 and 30 of
// docs/specs/2026-12-23-folder-projects-plan.md, against a real site.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdirSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');
const { test } = require('node:test');
const { lastOf, phone, pictures, recordFile, run, step, traffic, waiting, world } = require('./project-folders.cjs');

const posix = { skip: process.platform === 'win32' && 'links and moved folders are tried on Linux and macOS' };
/** No request has a word that fits. */
const none = (pattern, what) => assert.deepEqual(traffic.sent.filter(({ text }) => pattern.test(text)).map(({ path, text }) => `${path} …${text.slice(Math.max(0, text.search(pattern) - 60), text.search(pattern) + 60)}…`), [], what);
const read = window => Object.values(JSON.parse(readFileSync(recordFile(window), 'utf8')))[0];
const folderQuestion = window => window.asked.findLast(item => /Which other folders/.test(item.title ?? ''));
const consentOf = window => window.asked.findLast(item => item.modal).detail;

/** Connected with shop-api, the home folder, and shop-web; quarry was not picked. */
async function connected(t, options = {}) {
  const w = await world(t), api = w.clone('shop-api'), web = w.clone('shop-web'), quarry = w.clone('quarry');
  const a = w.open([api, web, quarry], { runs: [run('one', api), run('two', web), waiting('hidden', quarry)], ...options });
  a.squad.workflow = { id: 'w1', version: 2, brief: 'A shop', approved: ['# Requirements', '# Design', '# Plan: change quarry'], time: 1, runs: ['one', 'hidden'] };
  await a.connect({ pick: ['shop-web'], share: ['documents', 'approvals'] });
  return { w, a, api, web, quarry };
}

const spoiled = {
  'cut in half': file => writeFileSync(file, readFileSync(file, 'utf8').slice(0, 40)),
  deleted: file => unlinkSync(file),
  'of another shape': file => writeFileSync(file, readFileSync(file, 'utf8').replace(/"folders":\[.*?\]/, '"folders":[{}]'))
};
for (const [name, spoil] of Object.entries(spoiled)) {
  test(`the record of the folders is ${name}: nothing is sent until a person chooses again, and then no run moves`, { timeout: 60_000 }, async t => {
    const { w, a, api, web, quarry } = await connected(t), before = read(a), shown = await w.shown();
    a.close();
    spoil(recordFile(a));
    traffic.sent.length = 0;
    const b = w.open([web, api, quarry], { like: a, again: true });
    await assert.rejects(b.push(), /Which folders are sent is not known any more/);
    await b.until(() => b.notices.length, 'the notice');
    for (let look = 0; look < 70; look++) t.mock.timers.tick(1_000);
    await wait(50);
    assert.deepEqual([traffic.sent, b.notices.map(item => item.buttons)], [[], [['Folders…']]], 'it is said once');
    const line = await b.link.line();
    assert.deepEqual([line.state, line.folders], ['problem', true]);
    assert.match(line.text, /^Nothing is sent\. Which folders are sent is not known any more/);
    // The question goes on from what this host knew.
    await b.folders();
    assert.deepEqual([folderQuestion(b).title, folderQuestion(b).items.map(item => [item.label, item.picked])], ['shop-api is sent. Which other folders are sent too?', [['shop-web', true], ['quarry', false]]]);
    assert.deepEqual([read(b).source, read(b).folders.map(({ name: folder, sent, since }) => [folder, sent, since])], [before.source, before.folders.map(({ name: folder, sent, since }) => [folder, sent, since])]);
    assert.deepEqual([await w.shown(), (await b.link.line()).state], [shown, 'on']);
    none(/quarry|hidden/i);
  });
}

test('an untitled workspace is known by its first folder: with another one first, nothing is sent until a person chooses again', { timeout: 60_000 }, async t => {
  const { w, a, web, quarry } = await connected(t, { untitled: true }), shown = await w.shown();
  a.close();
  traffic.sent.length = 0;
  const b = w.open([web, quarry], { like: a, again: true, untitled: true });
  b.squad.runs.push(run('hidden-too', quarry));
  await assert.rejects(b.push(), /Which folders are sent is not known any more/);
  assert.deepEqual(traffic.sent, []);
  await b.folders();
  assert.equal(folderQuestion(b).title, 'shop-api is sent. Which other folders are sent too?');
  assert.deepEqual(await w.shown(), shown);
  none(/quarry|hidden/i);
});

test('a host that never chose the folders itself stops too when their record is lost', { timeout: 60_000 }, async t => {
  const w = await world(t), api = w.clone('shop-api'), quarry = w.clone('quarry'), pc = await w.addMachine('linh', 'linh-pc (xDev AI web)');
  const code = w.open([api, quarry], { runs: [run('one', api), run('hidden', quarry)] });
  await code.connect({ pick: [] });
  code.close();
  // The daemon was connected with 0.44.0, which knew no folders.
  const daemon = w.open([api, quarry], { like: code, here: 'page', token: pc.token });
  await daemon.connectedBefore(pc.token);
  await daemon.push();
  daemon.close();
  unlinkSync(recordFile(code));
  traffic.sent.length = 0;
  const again = w.open([api, quarry], { like: daemon, again: true, here: 'page', token: pc.token });
  await assert.rejects(again.push(), /Which folders are sent is not known any more/);
  assert.deepEqual(traffic.sent, []);
});

test('with one folder there is nothing to ask again: a lost record comes back with its id, and a run that was removed meanwhile is gone', { timeout: 60_000 }, async t => {
  const w = await world(t), api = w.clone('shop-api'), a = w.open([api], { runs: [run('one', api), run('two', api)] });
  await a.connect();
  const before = read(a);
  a.close();
  unlinkSync(recordFile(a));
  const b = w.open([api], { like: a, again: true, runs: [run('one', api)] });
  await b.push();
  assert.deepEqual((await w.state()).runs.map(item => [item.id, item.status]).sort(), [['one', 'active'], ['two', 'stopped']]);
  assert.deepEqual(read(b), before);
  assert.deepEqual(b.asked, []);
});

test('a run in a folder that is not sent is removed: what the workflow says from the plan on still stays here', { timeout: 60_000 }, async t => {
  const { w, a, web, quarry } = await connected(t), names = () => [...new Set(pictures().flatMap(body => body.documents ?? []).map(item => item.name))];
  a.squad.workflowReport = () => '# Report of quarry';
  a.squad.runs = a.squad.runs.filter(item => item.id !== 'hidden');
  a.squad.workflow.left = { hidden: { time: 1, trees: [{ repo: quarry.path }] } };
  await a.push();
  assert.deepEqual([names(), lastOf('shop-api').workflow.runs], [['Requirements', 'Design'], ['one']]);
  // An older version did not say where a run that is gone had worked.
  delete a.squad.workflow.left;
  a.squad.workflow.approved.push('# Build of quarry');
  await a.push();
  assert.deepEqual(names(), ['Requirements', 'Design']);
  none(/quarry/i);
  // One that worked in the folders that are sent holds up nothing.
  a.squad.workflow = { ...a.squad.workflow, runs: ['one', 'gone'], left: { gone: { time: Date.now(), trees: [{ repo: web.path }] } }, approved: ['# Requirements', '# Design', '# Plan'] };
  a.squad.workflowReport = () => '# Report';
  await a.push();
  assert.deepEqual([names(), lastOf('shop-api').workflow.runs], [['Requirements', 'Design', 'Plan', 'Report', 'Evidence'], ['one', 'gone']]);
  // Its own project goes on with the workflow, which the site would take for replaced there.
  assert.deepEqual([lastOf('shop-web').workflow.runs, (await w.state()).workflows.map(item => Boolean(item.closed))], [['gone'], [false, false]]);
  assert.deepEqual(await w.shown(), { one: 'shop-api', two: 'shop-web' });
});

test('the evidence file that Squad keeps of a release goes with the library only when each of its repositories is sent', { timeout: 60_000 }, async t => {
  const w = await world(t), api = w.clone('shop-api'), quarry = w.clone('quarry'), a = w.open([api, quarry], { runs: [run('one', api)] }), { artifacts } = a.squad;
  const save = (name, repos) => artifacts.save({ name: `Evidence · ${name} · 2026-12-23`, kind: 'markdown', content: `# ${name}` }, 'xDev AI', undefined, false, undefined, repos);
  const kept = async () => (await w.admin('/api/library')).data.projects.find(item => item.name === 'shop-api').artifacts.map(item => item.name.split(' · ')[1] ?? item.name).sort();
  await save('Before', [api.path]);
  await a.connect({ pick: ['quarry'], share: ['library'] });
  await save('Both', [api.path, quarry.path]);
  await a.push();
  assert.deepEqual(await kept(), ['Before', 'Both']);
  // quarry is taken off: what was sent stays there, and nothing of it follows.
  await a.folders([]);
  traffic.sent.length = 0;
  await save('Ledger of quarry', [quarry.path]);
  await save('An older version kept no repositories of quarry');
  await save('Shop', [api.path]);
  await artifacts.save({ name: 'Notes', kind: 'text', content: 'A note' }, 'You');
  await a.push();
  assert.deepEqual(await kept(), ['Before', 'Both', 'Notes', 'Shop']);
  none(/quarry/i);
  await a.folders(['quarry']);
  await a.push();
  assert.equal((await kept()).length, 6);
});

test('a folder inside the home folder is added to the workspace: it is not sent, as Team says, until a person picks it', { timeout: 60_000 }, async t => {
  const w = await world(t), work = w.clone('work'), ledger = { ...w.clone('work/ledger'), name: 'ledger' }, a = w.open([work], { runs: [run('one', work)] });
  await a.connect();
  a.close();
  const b = w.open([work, ledger], { like: a, again: true, runs: [run('one', work), run('inside', ledger)] });
  await b.push();
  assert.deepEqual(await w.shown(), { one: 'work' });
  await b.until(() => b.notices.some(item => /^ledger is not sent/.test(item.text)), 'the notice');
  assert.match((await b.link.line()).text, /Not sent: ledger\.$/);
  await b.folders(['ledger']);
  b.squad.runs.push(run('new', ledger, { time: Date.now() + 1000 }));
  await b.push();
  assert.deepEqual(await w.shown(), { inside: 'work', new: 'ledger', one: 'work' });
});

test('two folders of one git repository are one choice, since a run keeps only its repository', { timeout: 60_000 }, async t => {
  const w = await world(t), mono = w.clone('mono'), other = w.clone('other'), part = (repo, name) => { const path = join(repo.path, 'packages', name); mkdirSync(path, { recursive: true }); return { name, path }; };
  const shop = part(mono, 'shop'), ledger = part(mono, 'ledger'), left = part(other, 'left'), right = part(other, 'right');
  const a = w.open([shop, ledger, left, right], { runs: [run('one', mono), run('two', other)] });
  a.squad.plan = { id: 'p1', jobs: [{ role: 'Implement', brief: 'b', profile: 'Max', kind: 'claude', accountId: 'a', repo: 'ledger' }], preflight: [] };
  await a.connect({ pick: [], share: ['approvals'] });
  assert.deepEqual(folderQuestion(a).items.map(item => [item.label, /in the same git repository: right\./.test(item.detail)]), [['left', true]]);
  assert.match(consentOf(a), /Not sent: left, right\..* ledger is in the git repository of shop, so it is sent with it\./);
  assert.deepEqual([await w.shown(), lastOf('mono').offers.map(item => item.kind)], [{ one: 'mono' }, ['all', 'plan']]);
  assert.match((await a.link.line()).text, /Not sent: left, right\.$/);
  await a.folders(['left']);
  assert.match(consentOf(a), /each as its own project: shop \(project mono\), left \(project other\)\..* right is in the git repository of left, so it is sent with it\./s);
  assert.deepEqual(a.notices.filter(item => /not sent/.test(item.text)), []);
});

test('a folder that was moved is the same one: behind its link, or under another name', { ...posix, timeout: 60_000 }, async t => {
  const w = await world(t), api = w.clone('shop-api'), disk = w.clone('disk1', 'https://git.example.com/shop/shop-web.git'), link = { name: 'shop-web', path: join(w.root, 'shop-web') };
  symlinkSync(disk.path, link.path);
  const a = w.open([api, link], { runs: [run('one', api), run('two', disk)] });
  await a.connect();
  a.close();
  const moved = { name: 'disk2', path: join(w.root, 'disk2') }, renamed = { name: 'api', path: join(w.root, 'api') };
  renameSync(disk.path, moved.path);
  unlinkSync(link.path);
  symlinkSync(moved.path, link.path);
  renameSync(api.path, renamed.path);
  const b = w.open([renamed, link], { like: a, again: true });
  b.squad.runs.push(run('three', moved), run('four', renamed, { steps: [step({ status: 'blocked', question: `See ${renamed.path}/a.ts` })] }));
  await b.push();
  assert.deepEqual(await w.shown(), { four: 'shop-api', one: 'shop-api', three: 'shop-web', two: 'shop-web' });
  assert.equal(lastOf('shop-api').runs.find(item => item.id === 'four').note, 'See api/a.ts');
  assert.deepEqual([b.notices, (await b.link.line()).text.match(/Not sent.*/)], [[], null]);
});

test('the only folder is replaced by another one: a notice says that it is not sent', { timeout: 60_000 }, async t => {
  const w = await world(t), old = w.clone('shop', null), next = w.clone('notes', null), a = w.open([old], { runs: [run('one', old)] });
  await a.connect();
  a.close();
  const b = w.open([next], { like: a, again: true, runs: [run('two', next)] });
  await b.push();
  await b.until(() => b.notices.some(item => /^notes is not sent to the operations web/.test(item.text)), 'the notice');
  await b.folders(['notes']);
  assert.deepEqual(folderQuestion(b).items.map(item => item.label), ['notes']);
});

test('an audit entry that names a run that is not sent goes without its text, by the title, the branch or the id of the run', { timeout: 60_000 }, async t => {
  const w = await world(t), api = w.clone('shop-api'), quarry = w.clone('quarry'), at = second => new Date(Date.now() - second * 1000).toISOString();
  const a = w.open([api, quarry], { runs: [run('one', api, { title: 'Add the price' }), run('hidden', quarry, { title: 'Sell the ledger to Contoso' })] });
  a.audit = [
    { at: at(5), source: 'mcp', action: 'xdev_squad_combine', ok: false, details: { runIds: ['one', 'hidden'] }, error: 'Finish the run “Add the price” before combining it.' },
    { at: at(4), source: 'user', action: 'squad_merge', ok: false, error: 'Finish the run “Sell the ledger to Contoso” first.' },
    { at: at(3), source: 'user', action: 'squad_push', ok: false, error: 'xdev/squad/hidden was not pushed.' },
    { at: at(2), source: 'mcp', action: 'xdev_squad_merge', ok: false, details: { runId: 'removed' }, error: 'The run “Move the gold” has no committed changes.' },
    { at: at(1), source: 'user', action: 'squad_merge', ok: false, details: { runId: 'one' }, error: 'Finish the run “Add the price” first.' }
  ];
  await a.connect({ pick: [] });
  const errors = () => lastOf('shop-api').audit.map(item => item.error), unsent = 'It is about work that is not sent.';
  assert.deepEqual(errors(), [unsent, unsent, unsent, unsent, 'Finish the run “Add the price” first.']);
  none(/Contoso|gold|quarry|hidden/);
  await a.folders(['quarry']);
  assert.equal(errors()[3], 'The run “Move the gold” has no committed changes.', 'every folder is sent');
});

test('a plan with a task in a folder that is not sent is not counted either, and no phone is told of it', { timeout: 60_000 }, async t => {
  const w = await world(t), api = w.clone('shop-api'), quarry = w.clone('quarry'), a = w.open([api, quarry], { runs: [run('one', api)] }), told = phone(w);
  const plan = repo => ({ id: `plan-${repo}`, jobs: [{ role: 'Implement', brief: 'b', profile: 'Max', kind: 'claude', accountId: 'a', repo }], preflight: [] });
  a.squad.workflow = { id: 'w1', version: 2, brief: 'A shop', approved: ['# Requirements', '# Design'], time: 1, runs: [] };
  await a.connect({ pick: [], share: ['approvals'] });
  for (const [repo, tasks, events] of [['quarry', 0, []], ['.', 1, ['plan:w1']]]) {
    a.squad.plan = plan(repo);
    a.squad.workflow.planId = a.squad.plan.id;
    await a.push();
    const { planTasks, workflow } = lastOf('shop-api');
    assert.deepEqual([planTasks, workflow.planWaiting, told.splice(0)], [tasks, tasks > 0, events], repo);
  }
});

test('a picture that is being made when a folder is taken off is not sent', { timeout: 60_000 }, async t => {
  const w = await world(t), api = w.clone('shop-api'), quarry = w.clone('quarry'), a = w.open([api, quarry], { runs: [run('one', api), run('late', quarry)] });
  await a.connect({ pick: ['quarry'] });
  // Reading the quotas, git and GitLab takes a while.
  let go, held = false;
  const gate = new Promise(resolve => { go = resolve; });
  a.slow = async () => { held = true; await gate; };
  a.squad.runs.push(run('later', quarry));
  const slow = a.push();
  while (!held) await wait(5);
  a.slow = undefined;
  await a.folders([]);
  traffic.sent.length = 0;
  go();
  await slow;
  none(/quarry|late/);
});

test('a sync of the library that is under way when a folder is taken off stops, and nothing of the folder follows', { timeout: 60_000 }, async t => {
  const w = await world(t), api = w.clone('shop-api'), quarry = w.clone('quarry'), a = w.open([api, quarry], { runs: [run('one', api)] }), { memory, artifacts } = a.squad;
  await a.connect({ pick: ['quarry'], share: ['library'] });
  await artifacts.save({ name: 'Evidence · Ledger of quarry · 2026-12-23', kind: 'markdown', content: '# quarry' }, 'xDev AI', undefined, false, undefined, [quarry.path]);
  let go, held = false;
  const gate = new Promise(resolve => { go = resolve; }), reload = memory.reload.bind(memory);
  memory.reload = async () => { held = true; await gate; return reload(); };
  const slow = a.push().then(() => 'done', error => error.message);
  while (!held) await wait(5);
  memory.reload = reload;
  traffic.sent.length = 0;
  const chosen = a.folders([]);
  while (a.host.store.workspaceState.get('xdevAi.observe.agreed').folders.length) await wait(5);
  go();
  await chosen;
  assert.equal(await slow, 'The sync stopped. Other folders were chosen meanwhile.');
  assert.match(a.notices.at(-1).text, /^shop-api is sent to /);
  assert.ok(traffic.sent.some(({ path }) => path.startsWith('/api/machine/library')), 'the library is synced with the folders of now');
  none(/quarry/i);
});

test('the knowledge repository is not picked beforehand: the question, the agreement and Team say what the library sends of it', { timeout: 60_000 }, async t => {
  const w = await world(t), api = w.clone('shop-api'), handbook = w.clone('handbook'), a = w.open([api, handbook], { runs: [run('one', api)] });
  await a.host.settings.update('xdevAi.knowledge.repository', { folder: 'handbook' }, 'workspace');
  await a.host.store.workspaceState.update('xdevAi.knowledge.chosen', handbook.path);
  a.knowledge = { index: { remote: 'https://git.example.com/shop/handbook.git', branch: 'main', head: 'a'.repeat(40), headDate: new Date().toISOString(), recent: ['a'.repeat(40)], entry: 'README.md', total: 1, entries: [{ path: 'handbook/how.md', title: 'How' }] } };
  const sentOf = /The team library sends the address of handbook, the knowledge repository, and the paths and titles of its documents\./;
  await a.connect({ share: ['library'] });
  assert.deepEqual(folderQuestion(a).items.map(item => [item.label, item.picked, /knowledge repository/.test(item.detail)]), [['handbook', false, true]]);
  for (const text of [consentOf(a), (await a.link.line()).text]) assert.match(text, sentOf);
  const list = traffic.sent.findLast(({ path }) => path === '/api/machine/knowledge');
  assert.deepEqual([list.body.project.name, list.body.knowledge.entries[0].path], ['shop-api', 'handbook/how.md'], 'the paths of the list stay whole');
  await a.connect({ share: [] });
  for (const text of [consentOf(a), (await a.link.line()).text]) assert.doesNotMatch(text, sentOf);
});

test('at most twenty folders are asked about: the others are not sent, and are named with the reason', { timeout: 60_000 }, async t => {
  const w = await world(t), folders = Array.from({ length: 23 }, (_, at) => w.clone(`repo-${String(at + 1).padStart(2, '0')}`)), over = ['repo-21', 'repo-22', 'repo-23'];
  const a = w.open(folders, { runs: [run('one', folders[0]), run('last', folders[22])] });
  await a.connect();
  assert.deepEqual([folderQuestion(a).items.length, folderQuestion(a).items.filter(item => over.includes(item.label))], [19, []]);
  assert.match(consentOf(a), /Not sent, as at most 20 folders of a workspace are: repo-21, repo-22, repo-23\./);
  assert.match((await a.link.line()).text, /Not sent, as at most 20 folders of a workspace are: repo-21, repo-22, repo-23\.$/);
  await a.until(() => a.notices.some(item => /^repo-21, repo-22 and repo-23 are not sent to the operations web: at most 20 folders of a workspace are\.$/.test(item.text)), 'the notice');
  assert.deepEqual(a.notices.filter(item => /not sent/.test(item.text)).map(item => item.buttons), [undefined], 'no button that cannot help');
  assert.deepEqual(await w.shown(), { one: 'repo-01' });
});

test('a path into a folder that is not sent reads <folder>, also as people and agents write it', { timeout: 60_000 }, async t => {
  const w = await world(t), api = w.clone('shop-api'), quarry = w.clone('quarry'), tools = w.clone('tools');
  mkdirSync(join(api.path, 'tools'));
  execFileSync('git', ['init', '-q'], { cwd: api.path });
  const ways = { absolute: `${quarry.path}/src/a.ts`, relative: '../quarry/src/a.ts', label: 'quarry/src/a.ts', own: 'tools/a.ts', inside: 'src/quarry/a.ts', beside: '../tools/a.ts' };
  const a = w.open([api, quarry, tools], { runs: Object.entries(ways).map(([id, path]) => run(id, api, { steps: [step({ status: 'blocked', question: `May I change ${path}?` })] })) });
  await a.connect({ pick: [] });
  assert.deepEqual(Object.fromEntries(lastOf('shop-api').runs.map(item => [item.id, item.note.slice('May I change '.length, -1)])),
    { absolute: '<folder>/src/a.ts', relative: '<folder>/src/a.ts', label: '<folder>/src/a.ts', own: 'tools/a.ts', inside: 'src/quarry/a.ts', beside: '<folder>/a.ts' });
});
