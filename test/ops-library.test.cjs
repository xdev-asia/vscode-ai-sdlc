// What the library of the operations web keeps of a text that was replaced, removed, or changed on two machines at once
// (docs/specs/2026-12-23-team-store-plan.md, part "The server keeps versions").
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { Library, libraryLimits, artifactHash } = require('../server/library.cjs');
const { projectA, projectB, withAdmin } = require('./ops-site.cjs');

const day = 86_400_000;
const noteHash = (text, pinned = false) => createHash('sha256').update(JSON.stringify([text, pinned])).digest('hex').slice(0, 16);
const document = (name, content, extra = {}) => ({ name, kind: 'markdown', description: '', content, ...extra });

function shelf(t) {
  const dir = mkdtempSync(join(tmpdir(), 'xdev-library-')), clock = { now: Date.parse('2026-12-23T08:00:00Z') };
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const open = () => new Library(dir, () => clock.now);
  const library = open();
  const put = (by, changes) => { clock.now += 1000; return library.apply(projectA, by, changes); };
  return {
    dir, clock, library, open, put,
    note: (by, id, text, extra = {}) => put(by, { memory: { upsert: [{ id, text, ...extra }] } }),
    artifact: (by, name, content, extra = {}) => put(by, { artifacts: { upsert: [document(name, content, extra)] } }),
    texts: () => library.index(projectA).memory.map(({ text }) => text).sort(),
    names: () => library.index(projectA).artifacts.map(({ name }) => name).sort()
  };
}

test('the earlier texts of a note, a skill and an artifact can be read, newest first, also after the item is removed', t => {
  const { library, put, note, artifact, clock } = shelf(t);
  note('LINH', 'n-1', 'Use npm', { pinned: true });
  note('KHOA', 'n-1', 'Use pnpm');
  put('LINH', { skills: { upsert: [{ name: 'API rules', description: 'Always', instructions: 'One.' }] } });
  put('KHOA', { skills: { upsert: [{ name: 'api RULES', description: 'Always', instructions: 'Two.' }] } });
  artifact('LINH', 'Design', '# v1', { description: 'First' });
  artifact('KHOA', 'Design', '# v2');
  artifact('LINH', 'Design', '# v3');

  assert.equal(library.index(projectA).memory[0].version, 2);
  assert.equal(library.index(projectA).skills[0].version, 2);
  assert.equal(library.index(projectA).artifacts[0].version, 3);
  const found = library.versions(projectA, 'note', 'n-1');
  assert.deepEqual(found.versions.map(({ version, by, text, pinned }) => [version, by, text, pinned]), [[1, 'LINH', 'Use npm', true]]);
  assert.deepEqual(library.versions(projectA, 'skill', 'API Rules').versions.map(({ version, by, instructions, description }) => [version, by, instructions, description]), [[1, 'LINH', 'One.', 'Always']]);
  assert.deepEqual(library.versions(projectA, 'artifact', 'DESIGN').versions.map(({ version, by, content, description, kind }) => [version, by, content, description, kind]),
    [[2, 'KHOA', '# v2', '', 'markdown'], [1, 'LINH', '# v1', 'First', 'markdown']]);

  assert.deepEqual(library.removedOf(projectA), []);
  put('KHOA', { memory: { remove: ['n-1'] }, skills: { remove: ['API rules'] }, artifacts: { remove: ['design'] } });
  assert.deepEqual(library.versions(projectA, 'note', 'n-1').versions.map(({ text }) => text), ['Use pnpm', 'Use npm']);
  assert.deepEqual(library.versions(projectA, 'skill', 'api rules').versions.map(({ instructions }) => instructions), ['Two.', 'One.']);
  assert.deepEqual(library.versions(projectA, 'artifact', 'Design').versions.map(({ content }) => content), ['# v3', '# v2', '# v1']);
  assert.deepEqual(library.removedOf(projectA).map(({ kind, key, name, by, at }) => [kind, key, name, by, at]).sort(),
    [['artifact', 'design', 'Design', 'KHOA', clock.now], ['note', 'n-1', 'Use pnpm', 'KHOA', clock.now], ['skill', 'api rules', 'api RULES', 'KHOA', clock.now]]);

  // An item that comes back goes on counting, and is not listed as removed any more.
  artifact('LINH', 'Design', '# v4');
  assert.equal(library.index(projectA).artifacts[0].version, 4);
  assert.deepEqual(library.versions(projectA, 'artifact', 'Design').versions.map(({ version }) => version), [3, 2, 1]);
  assert.deepEqual(library.removedOf(projectA).map(({ kind }) => kind).sort(), ['note', 'skill']);
  assert.equal(library.versions(projectB, 'artifact', 'Design'), undefined, 'another project has none');
  for (const [kind, key] of [['note', 'n-9'], ['nope', 'n-1'], ['note', undefined], ['artifact', '../../users']]) assert.equal(library.versions(projectA, kind, key), undefined);
});

test('the same text again is no new version among the earlier ones, and the versions are there after a restart', t => {
  const { library, open, note, artifact } = shelf(t);
  note('LINH', 'n-1', 'Use npm');
  note('KHOA', 'n-1', 'Use npm');
  artifact('LINH', 'Design', '# v1');
  artifact('KHOA', 'Design', '# v1');
  assert.deepEqual(library.versions(projectA, 'note', 'n-1').versions, []);
  assert.deepEqual(library.versions(projectA, 'artifact', 'Design').versions, []);
  note('KHOA', 'n-1', 'Use npm', { pinned: true });
  assert.deepEqual(library.versions(projectA, 'note', 'n-1').versions.map(({ pinned }) => pinned), [false]);
  artifact('KHOA', 'Design', '# v2');
  const again = open();
  assert.deepEqual(again.versions(projectA, 'artifact', 'Design').versions.map(({ content }) => content), ['# v1']);
  again.apply(projectA, 'KHOA', { artifacts: { remove: ['Design'] } });
  assert.equal(open().removedOf(projectA).length, 1);
});

test('an item keeps its newest 20 versions within its number of characters, and those of a removed item go after 90 days', t => {
  const { library, note, artifact, put, clock, dir, open } = shelf(t);
  for (let index = 1; index <= 25; index++) note('LINH', 'n-1', `Note ${index}`);
  assert.deepEqual(library.versions(projectA, 'note', 'n-1').versions.map(({ version }) => version), Array.from({ length: 20 }, (_, index) => 24 - index));
  for (let index = 1; index <= 14; index++) artifact('LINH', 'Big', `${index} ${'x'.repeat(190_000)}`);
  const kept = library.versions(projectA, 'artifact', 'Big').versions;
  assert.equal(kept[0].version, 13);
  assert.equal(kept.length, 10, 'within 2,000,000 characters');
  assert.equal(libraryLimits.versions, 20);

  const files = () => readdirSync(join(dir, 'library', projectA, 'history')).length;
  assert.equal(files(), 2);
  put('LINH', { memory: { remove: ['n-1'] } });
  clock.now += 89 * day;
  library.prune();
  assert.equal(library.versions(projectA, 'note', 'n-1').versions.length, 20);
  clock.now += 2 * day;
  library.prune();
  assert.equal(library.versions(projectA, 'note', 'n-1'), undefined);
  assert.deepEqual(library.removedOf(projectA), []);
  assert.equal(files(), 1, 'the versions of an item that is there stay');
  assert.equal(open().versions(projectA, 'artifact', 'Big').versions.length, 10);
  library.forget(projectA);
  assert.equal(existsSync(join(dir, 'library', projectA)), false);
});

test('a note and an artifact changed on both sides are kept twice, once however often they are sent', t => {
  const { library, note, artifact, texts, names } = shelf(t);
  note('LINH', 'n-1', 'Use npm');
  const base = noteHash('Use npm');
  assert.deepEqual(note('KHOA', 'n-1', 'Use pnpm', { base }).kept, [], 'only one side changed');
  const clash = note('LINH', 'n-1', 'Use yarn', { base });
  assert.equal(clash.kept.length, 1);
  assert.deepEqual([clash.kept[0].kind, clash.kept[0].key], ['note', 'n-1']);
  assert.deepEqual(texts(), ['Use pnpm', 'Use yarn']);
  const copy = library.index(projectA).memory.find(({ text }) => text === 'Use pnpm');
  assert.equal(copy.id, clash.kept[0].copy);
  assert.match(copy.id, /^[A-Za-z0-9-]{1,64}$/);
  assert.match(copy.source, /KHOA/);
  assert.equal(copy.by, 'KHOA');
  assert.equal(library.index(projectA).memory.find(({ id }) => id === 'n-1').text, 'Use yarn', 'the one that comes later keeps the place');
  assert.deepEqual(library.versions(projectA, 'note', 'n-1').versions.map(({ text }) => text), ['Use pnpm', 'Use npm']);
  // The answer was lost on the way: the machine sends the same again.
  assert.deepEqual(note('LINH', 'n-1', 'Use yarn', { base }).kept, []);
  assert.equal(texts().length, 2);

  artifact('LINH', 'Design', '# v1');
  const agreed = artifactHash('markdown', '', '# v1');
  artifact('KHOA', 'Design', '# Khoa', { base: agreed });
  const both = artifact('LINH', 'Design', '# Linh', { base: agreed });
  assert.deepEqual(both.kept, [{ kind: 'artifact', key: 'design', name: 'Design', copy: 'Design (kept copy)' }]);
  assert.deepEqual(names(), ['Design', 'Design (kept copy)']);
  assert.equal(library.artifact(projectA, 'Design').content, '# Linh');
  assert.deepEqual([library.artifact(projectA, 'Design (kept copy)').content, library.artifact(projectA, 'Design (kept copy)').by], ['# Khoa', 'KHOA']);
  // A second clash on the same document: another copy, and none for a text that is a copy already.
  const linh = artifactHash('markdown', '', '# Linh');
  artifact('KHOA', 'Design', '# Khoa', { base: linh });
  assert.equal(artifact('LINH', 'Design', '# Linh 2', { base: linh }).kept[0].copy, 'Design (kept copy)');
  artifact('KHOA', 'Design', '# Khoa 3', { base: artifactHash('markdown', '', '# Linh 2') });
  assert.equal(artifact('LINH', 'Design', '# Linh 3', { base: artifactHash('markdown', '', '# Linh 2') }).kept[0].copy, 'Design (kept copy 2)');
  assert.deepEqual(names(), ['Design', 'Design (kept copy 2)', 'Design (kept copy)']);

  // A long name is cut so that the copy has a name that fits.
  const long = 'L'.repeat(80);
  artifact('LINH', long, 'one');
  assert.equal(artifact('KHOA', long, 'two', { base: '' }).kept[0].copy.length, 80);
});

test('a machine that never had the item sends an empty base, and one that sends no base makes no copy', t => {
  const { note, artifact, texts, names, library } = shelf(t);
  artifact('LINH', 'Design', '# Linh');
  assert.equal(artifact('KHOA', 'design', '# Khoa', { base: '' }).kept.length, 1);
  assert.deepEqual(names(), ['Design (kept copy)', 'design']);
  note('LINH', 'n-1', 'One');
  assert.deepEqual(note('KHOA', 'n-1', 'Two').kept, []);
  assert.deepEqual(texts(), ['Two']);
  assert.deepEqual(library.versions(projectA, 'note', 'n-1').versions.map(({ text }) => text), ['One']);
  // A base that is no string is no base, and one that no text ever had is a change on both sides.
  for (const base of [7, null, ['x'], { a: 1 }]) assert.deepEqual(note('LINH', 'n-1', `Text ${JSON.stringify(base)}`, { base }).kept, []);
  assert.equal(note('LINH', 'n-1', 'Three', { base: 'ffff' }).kept.length, 1);
});

test('only a text that differs is copied: not a pin, a description or a kind', t => {
  const { note, artifact, texts, names, library } = shelf(t);
  note('LINH', 'n-1', 'Use npm');
  note('KHOA', 'n-1', 'Use npm', { pinned: true, base: noteHash('Use npm') });
  assert.deepEqual(note('LINH', 'n-1', 'Use npm', { base: 'f'.repeat(16) }).kept, []);
  assert.equal(texts().length, 1);
  artifact('LINH', 'Design', '# v1');
  assert.deepEqual(artifact('KHOA', 'Design', '# v1', { description: 'Now with one', kind: 'text', base: '' }).kept, []);
  assert.equal(names().length, 1);
  assert.equal(library.versions(projectA, 'artifact', 'Design').versions.length, 1, 'the earlier description can be read');
});

test('a full library makes no copy, says so, and the text is among the versions', t => {
  const { put, note, library } = shelf(t);
  put('LINH', { memory: { upsert: Array.from({ length: libraryLimits.notes }, (_, index) => ({ id: `n-${index}`, text: `Note ${index}` })) } });
  const { kept, skipped } = note('KHOA', 'n-1', 'Mine', { base: '' });
  assert.deepEqual([kept, skipped], [[{ kind: 'note', key: 'n-1', name: 'Note 1' }], []]);
  assert.equal(library.index(projectA).memory.length, libraryLimits.notes);
  assert.deepEqual(library.versions(projectA, 'note', 'n-1').versions.map(({ text }) => text), ['Note 1']);
});

test('a library of before the versions opens, and its texts get an earlier version with the next change', t => {
  const { dir, open } = shelf(t);
  const old = { by: 'LINH', updated: 5 };
  writeFileSync(join(dir, 'library.json'), JSON.stringify({ v: 1, projects: [[projectA, {
    rev: 3, skills: [{ name: 'S', description: '', instructions: 'One.', ...old }], memory: [{ id: 'n-1', text: 'One', source: '', pinned: false, time: 1, ...old }], artifacts: []
  }]], knowledge: [] }));
  const library = open();
  assert.deepEqual(library.versions(projectA, 'note', 'n-1'), { kind: 'note', key: 'n-1', name: 'One', current: 1, versions: [] });
  library.apply(projectA, 'KHOA', { memory: { upsert: [{ id: 'n-1', text: 'Two' }] }, skills: { remove: ['S'] } });
  assert.deepEqual(library.versions(projectA, 'note', 'n-1').versions.map(({ version, by, updated, text }) => [version, by, updated, text]), [[1, 'LINH', 5, 'One']]);
  assert.equal(library.index(projectA).memory[0].version, 2);
  assert.equal(library.index(projectA).rev, 4);
});

test('on the site a member reads the earlier versions of the projects they see, a viewer and another workspace do not, and it is recorded', async t => {
  const { admin, addUser, addMachine, dataDir } = await withAdmin(t);
  const linh = await addUser('linh', 'Member'), khoa = await addUser('khoa', 'Member'), guest = await addUser('guest', 'Viewer', 'all');
  const pc = await addMachine('linh');
  const project = { id: projectA, name: 'shop-api' };
  const send = changes => pc.send('/api/machine/library', { v: 1, project, ...changes });
  await send({ artifacts: { upsert: [document('Design', 'secret=hunter2')] }, memory: { upsert: [{ id: 'n-1', text: 'One' }] } });
  const answer = await send({ artifacts: { upsert: [document('Design', '# v2', { base: 'ffff' })] }, memory: { remove: ['n-1'] } });
  assert.deepEqual(answer.data.kept, [{ kind: 'artifact', key: 'design', name: 'Design', copy: 'Design (kept copy)' }]);

  const at = (kind, key, shelf = projectA) => `/api/library/versions?shelf=${shelf}&kind=${kind}&key=${encodeURIComponent(key)}`;
  const read = await linh(at('artifact', 'Design'));
  assert.equal(read.status, 200);
  assert.deepEqual(read.data.versions.map(({ version, by, content }) => [version, by, content]), [[1, 'LINH', 'secret=hunter2']]);
  assert.deepEqual((await linh('/api/library')).data.projects[0].removed.map(({ kind, name }) => [kind, name]), [['note', 'One']]);
  assert.equal((await linh(at('note', 'n-1'))).data.versions[0].text, 'One');
  for (const [who, what] of [[guest, 'a viewer'], [khoa, 'a member of no project']]) assert.equal((await who(at('artifact', 'Design'))).status, 404, what);
  assert.equal((await guest('/api/library')).data.projects[0].removed, undefined);
  for (const path of [at('artifact', 'Nope'), at('nope', 'Design'), at('artifact', 'Design', projectB), at('artifact', 'Design', 'w-ffffffff'), '/api/library/versions']) assert.equal((await linh(path)).status, 404, path);
  assert.equal((await pc.send(at('artifact', 'Design'))).status, 401, 'a machine reads the library, not its history');
  const reads = readFileSync(join(dataDir, 'access', readdirSync(join(dataDir, 'access'))[0]), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
  assert.ok(reads.some(({ kind, what, user, object }) => kind === 'read' && what === 'artifact' && user === 'linh' && object?.name === 'Design' && object.versions === true));

  // A secret saved by mistake: an admin or a lead takes the earlier versions away, a member does not.
  const forget = who => who('/api/library/versions/forget', { shelf: projectA, kind: 'artifact', key: 'Design' });
  assert.equal((await forget(linh)).status, 403);
  assert.equal((await forget(admin)).status, 200);
  assert.deepEqual((await linh(at('artifact', 'Design'))).data.versions, []);
  assert.equal((await linh('/api/artifact?project=' + projectA + '&name=Design')).data.artifact.content, '# v2', 'what is there now stays');
  assert.equal((await forget(admin)).status, 404);
  assert.equal((await admin('/api/library/versions/forget', { shelf: projectB, kind: 'artifact', key: 'Design' })).status, 404);
});
