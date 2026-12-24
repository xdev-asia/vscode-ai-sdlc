// Which project a run belongs to: docs/specs/2026-12-23-folder-projects-design.md, part 2, and choices 3, 4, 8, 9, 12, 13, 16, 22, 24 and 25 of its plan.
const assert = require('node:assert/strict');
const { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, sep } = require('node:path');
const { test } = require('node:test');
const { folderOf, mergeFolders, placeOfRun, placesOf, projectOfRun, readRecord, sentProjects } = require('../dist/observe-projects.js');
const { pathKey } = require('../dist/squad-worktree.js');

const at = path => pathKey(join(sep, 'xdev-none', ...path.split('/')));
const folder = (path, extra = {}) => ({ path: at(path), name: path, project: { id: `id-${path}`, name: path }, sent: true, since: 0, ...extra });
const run = (id, repos, extra = {}) => ({ id, prompt: id, time: 100, status: 'done', steps: [], costUsd: 0, trees: repos.map(repo => ({ target: repo, repo: at(repo), branch: 'x' })), ...extra });
const api = folder('api'), web = folder('web'), infra = folder('infra', { sent: false, since: undefined });
const all = [api, web, infra], mine = [web.path];
const place = (item, folders = all, ...own) => projectOfRun(item, folders, own.length ? own[0] : mine)?.name;

test('a run goes to the folder of its first repository, to home without one, and nowhere when one of its folders is not sent', () => {
  assert.deepEqual([[], ['api'], ['web'], ['web', 'api'], ['api', 'web'], ['web/packages/a']].map(repos => place(run('r', repos))), ['api', 'api', 'web', 'web', 'api', 'web']);
  assert.equal(place(run('r', [], { trees: undefined })), 'api');
  for (const repos of [['infra'], ['api', 'infra'], ['infra', 'api'], ['unknown'], ['api', 'unknown'], ['web-old']]) assert.equal(place(run('r', repos)), undefined, repos.join());
});

test('a run from before the yes to its folder stays in home', () => {
  const later = [api, folder('web', { since: 100 }), infra];
  assert.deepEqual([99, 100, 101].map(time => place(run('r', ['web'], { time }), later)), ['api', 'web', 'web']);
  assert.equal(place(run('r', ['web', 'infra'], { time: 1 }), later), undefined, 'the folder that is not sent comes first');
});

test('a host sends what it agreed to: with an older agreement only what goes to home, else no folder that was not picked on it', () => {
  const later = [api, folder('web', { since: 100 })];
  assert.deepEqual([place(run('r', ['web']), later, undefined), place(run('r', ['web'], { time: 1 }), later, undefined), place(run('r', ['api', 'web']), later, undefined)], [undefined, 'api', 'api']);
  assert.deepEqual([place(run('r', ['web']), later, []), place(run('r', ['web'], { time: 1 }), later, []), place(run('r', ['api', 'web']), later, []), place(run('r', ['api']), later, [])], [undefined, undefined, undefined, 'api']);
  assert.deepEqual([sentProjects(all, mine), sentProjects(all, []), sentProjects(all, undefined), sentProjects(all, [web.path, infra.path])].map(list => list.map(item => item.name)), [['api', 'web'], ['api'], ['api'], ['api', 'web']]);
  // Two worktrees of one repository are one project.
  const twin = folder('api-2', { project: api.project });
  assert.deepEqual(sentProjects([api, web, twin], [web.path, twin.path]).map(item => item.name), ['api', 'web']);
});

test('the folder of a repository: the deepest around it, also through a link; else one inside it that is sent', t => {
  const work = folder('work'), deep = folder('work/web', { sent: false }), part = folder('mono/packages/a', { sent: false }), other = folder('mono/packages/long-name');
  assert.equal(folderOf(at('work/web'), [work, deep]), deep);
  assert.equal(folderOf(at('work/api'), [work, deep]), work);
  assert.equal(folderOf(at('work'), [deep, work]), work, 'the home repository is not stopped by a folder deep in it');
  assert.equal(folderOf(at('mono'), [api, part, other]), other);
  assert.equal(folderOf(at('mono'), [api, part]), part);
  assert.equal(folderOf(at('works'), [work]), undefined);
  if (process.platform === 'win32') return;
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'xdev-link-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'real'));
  symlinkSync(join(root, 'real'), join(root, 'link'));
  const linked = { ...api, path: pathKey(join(root, 'link')) };
  assert.equal(folderOf(join(root, 'real'), [linked]), linked);
  rmSync(join(root, 'real'), { recursive: true });
  assert.equal(folderOf(join(root, 'real'), [linked]), linked, 'also when the folder is gone');
});

test('where a run belongs is the same for both hosts of a computer, also when only one of them may send it', () => {
  const later = [api, folder('web', { since: 100 }), infra], where = (item, own) => [placeOfRun(item, later)?.name, projectOfRun(item, later, own)?.name];
  for (const [item, place_, code, daemon] of [
    [run('r', ['web']), 'web', 'web', undefined], [run('r', ['api', 'web']), 'api', 'api', undefined], [run('r', ['web'], { time: 1 }), 'api', 'api', undefined], [run('r', ['api']), 'api', 'api', 'api'], [run('r', ['web', 'infra']), undefined, undefined, undefined]
  ]) assert.deepEqual([where(item, mine), where(item, [])], [[place_, code], [place_, daemon]]);
});

test('a folder is known by the other places it has too: a folder of its repository, or where it was moved to', () => {
  const shop = folder('mono/packages/shop', { also: [at('mono/packages/ledger'), at('moved/shop')] }), inner = folder('mono/packages/ledger/own', { sent: false });
  assert.deepEqual(['mono', 'mono/packages/ledger', 'moved/shop/api', 'mono/packages/ledger/own', 'elsewhere'].map(path => folderOf(at(path), [api, shop, inner])?.name), [shop.name, shop.name, shop.name, inner.name, undefined]);
  assert.equal(folderOf(at('moved'), [api, { ...shop, sent: false }, web])?.name, shop.name);
});

test('a record of another shape is none: a file that was damaged by hand or by a fault says nothing of what may be sent', () => {
  const source = '5'.repeat(16), kept = { path: '/a', name: 'a', project: { id: 'a'.repeat(16), name: 'a' }, sent: true, since: 0 };
  assert.deepEqual(readRecord({ source, folders: [kept, { ...kept, since: undefined, sent: false, also: ['/b'] }], more: 1 }), { source, folders: [kept, { path: '/a', name: 'a', project: kept.project, sent: false }] });
  assert.deepEqual(readRecord({ source }), { source });
  for (const value of [undefined, null, 'x', [], {}, { source: 'x' }, { source: 5, folders: [kept] }]) assert.equal(readRecord(value), undefined, JSON.stringify(value));
  for (const folders of [[], 'no', [{}], [null], [kept, { ...kept, path: '' }], [{ ...kept, project: { id: 'x', name: 'a' } }], [{ ...kept, sent: 'yes' }], [{ ...kept, since: 'now' }], [{ ...kept, sent: false }]]) {
    assert.deepEqual(readRecord({ source, folders }), { source }, JSON.stringify(folders));
  }
});

test('an answer is put into the record as it is by then: its home, its times and the folders it has beside stay', () => {
  const now = [api, folder('web', { sent: true, since: 50 }), folder('infra', { sent: false, since: undefined }), folder('late', { since: 70 })];
  const answer = [folder('web'), folder('api', { since: undefined }), folder('infra', { since: undefined }), folder('new', { since: undefined }), folder('no', { sent: false, since: undefined })];
  assert.deepEqual(mergeFolders(now, answer, 90).map(({ name, sent, since }) => [name, sent, since]), [['api', true, 0], ['web', true, 50], ['infra', true, 90], ['late', true, 70], ['new', true, 90], ['no', false, undefined]]);
  assert.deepEqual(mergeFolders(now, [api, folder('web', { sent: false })], 90).slice(0, 2).map(({ sent, since }) => [sent, since]), [[true, 0], [false, 50]]);
  assert.deepEqual(mergeFolders(undefined, [folder('api', { since: undefined }), folder('web', { since: undefined })], 0).map(({ name, since }) => [name, since]), [['api', 0], ['web', 0]]);
});

test('a change in several projects is marked on each of its runs, and a run that went into one of another project is delivered and checked with that one', () => {
  const pushed = time => [{ target: '.', repo: at('api'), branch: 'x', pushed: { time } }];
  const runs = [
    run('flow-api', ['api']), run('flow-web', ['web']), run('plan-web', ['web'], { batch: 'b' }), run('plan-infra', ['infra'], { batch: 'b' }), run('same-1', ['web'], { batch: 'c' }), run('same-2', ['web'], { batch: 'c' }),
    run('part', ['web'], { combinedInto: 'middle' }), run('middle', ['api'], { combinedInto: 'whole' }), run('whole', [], { trees: pushed(200) }), run('mate', ['web'], { combinedInto: 'open' }), run('open', ['api', 'web']),
    run('gone', ['web'], { combinedInto: 'removed' })
  ];
  const places = placesOf(runs, { id: 'w', brief: 'w', approved: [], runs: ['flow-api', 'flow-web'] }, item => projectOfRun(item, all, mine));
  assert.deepEqual([...places.spans].sort(), ['flow-api', 'flow-web', 'mate', 'middle', 'open', 'part', 'plan-infra', 'plan-web', 'whole']);
  assert.equal(places.of.has('plan-infra'), false);
  assert.deepEqual([...places.wentInto].map(([id, into]) => [id, into.id]), [['part', 'whole'], ['mate', 'open']], 'one that stays in its project is not in it');
  // Two that name each other end too.
  placesOf([run('a', ['api'], { combinedInto: 'b' }), run('b', ['web'], { combinedInto: 'a' })], undefined, item => projectOfRun(item, all, mine));
});
