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

test('a removed item can be read for 90 days, also when a whole shelf is cleared after it, again and again', t => {
  const { library, put, note, artifact } = shelf(t);
  artifact('LINH', 'Design', '# A week of work');
  put('LINH', { artifacts: { remove: ['Design'] } });
  for (let round = 0; round < 3; round++) {
    const ids = Array.from({ length: libraryLimits.notes }, (_, index) => `n-${round}-${index}`);
    put('KHOA', { memory: { upsert: ids.map(id => ({ id, text: `Note ${id}` })) } });
    put('KHOA', { memory: { remove: ids } });
  }
  assert.deepEqual(library.versions(projectA, 'artifact', 'Design').versions.map(({ content }) => content), ['# A week of work']);
  assert.equal(library.removedOf(projectA).length, 3 * libraryLimits.notes + 1);
  note('LINH', 'n-1', 'Goes on');
});

test('a skill names the version the machine saw: one that a teammate changed since is not replaced, and the machine is told', t => {
  const { library, put } = shelf(t);
  const send = (by, instructions, seen) => put(by, { skills: { upsert: [{ name: 'API rules', description: '', instructions, ...(seen === undefined ? {} : { seen }) }] } });
  const held = () => { const { instructions, version, by } = library.index(projectA).skills[0]; return [instructions, version, by]; };
  assert.deepEqual([send('LINH', 'One', 0).overtaken, held()], [[], ['One', 1, 'LINH']]);
  const late = send('KHOA', 'Two', 0);
  assert.deepEqual([late.applied, late.skipped, late.overtaken, held()], [0, [], [{ kind: 'skill', key: 'api rules' }], ['One', 1, 'LINH']]);
  assert.deepEqual([send('KHOA', 'Two', 1).overtaken, held()], [[], ['Two', 2, 'KHOA']]);
  // The same text from both is no conflict, a skill that was deleted meanwhile comes back, and a machine of before replaces it as it did.
  assert.deepEqual(send('LINH', 'Two', 1).overtaken, []);
  assert.deepEqual([send('LINH', 'Three').overtaken, held()[0]], [[], 'Three']);
  put('KHOA', { skills: { remove: ['API rules'] } });
  assert.deepEqual([send('LINH', 'Four', 2).overtaken, held()[0]], [[], 'Four']);
});

test('a note from a file that has an earlier text of it is not taken, and the machine is told', t => {
  const { library, put } = shelf(t);
  const send = (text, more = {}) => put('KHOA', { memory: { upsert: [{ id: 'n-1', text, ...more }] } });
  const held = () => library.index(projectA).memory.map(({ text }) => text);
  for (const text of ['One', 'Two', 'Three']) send(text);
  for (const text of ['One', 'Two']) {
    const late = send(text, { fromFile: true, base: '' });
    assert.deepEqual([late.applied, late.earlier, late.kept, held()], [0, [{ kind: 'note', key: 'n-1' }], [], ['Three']], text);
  }
  // The text that is here, a new one, one that a person means, and one from a machine of before.
  assert.deepEqual([send('Three', { fromFile: true }).earlier, send('Four', { fromFile: true }).earlier, held()], [[], [], ['Four']]);
  assert.deepEqual([send('One').earlier, held()], [[], ['One']]);
  // Also when it was removed; once its versions are erased, nobody knows the text.
  put('LINH', { memory: { remove: ['n-1'] } });
  assert.deepEqual([send('Two', { fromFile: true }).earlier.length, held()], [1, []]);
  library.forgetVersions(projectA, 'note', 'n-1');
  assert.deepEqual([send('Two', { fromFile: true }).earlier, held()], [[], ['Two']]);
});

test('a removal names the version the machine saw: a text that came in between stays, of every kind', t => {
  const { library, put } = shelf(t);
  const all = text => ({ skills: { upsert: [{ name: 'API rules', description: '', instructions: text }] }, memory: { upsert: [{ id: 'n-1', text }] }, artifacts: { upsert: [document('Design', text)] } });
  const gone = version => ({ skills: { remove: ['API rules'], removeVersions: [version] }, memory: { remove: ['n-1'], removeVersions: [version] }, artifacts: { remove: ['Design'], removeVersions: [version] } });
  put('LINH', all('One'));
  put('KHOA', all('Two'));
  const late = put('LINH', gone(1));
  assert.deepEqual([late.applied, late.stayed], [0, [{ kind: 'skill', key: 'api rules' }, { kind: 'note', key: 'n-1' }, { kind: 'artifact', key: 'design' }]]);
  assert.deepEqual([library.index(projectA).skills.length, library.index(projectA).memory.length, library.artifact(projectA, 'Design').content], [1, 1, 'Two']);
  const seen = put('LINH', gone(2));
  assert.deepEqual([seen.applied, seen.stayed], [3, []]);
  // A machine of before names no version, and one that names something else is read the same.
  put('LINH', all('Three'));
  assert.equal(put('KHOA', { skills: { remove: ['API rules'] }, memory: { remove: ['n-1'], removeVersions: 'x' }, artifacts: { remove: ['Design'], removeVersions: [null] } }).applied, 3);
});

test('a name is cut between two characters, and one that holds half a character is not taken', t => {
  const { artifact, put, names } = shelf(t);
  const mark = ' (kept copy)', name = `${'x'.repeat(libraryLimits.artifactName - mark.length - 1)}😀${'y'.repeat(mark.length - 1)}`;
  assert.equal(name.length, libraryLimits.artifactName);
  artifact('LINH', name, '# Linh');
  const { kept } = artifact('KHOA', name, '# Khoa', { base: '' });
  assert.equal(kept[0].copy, 'x'.repeat(libraryLimits.artifactName - mark.length - 1) + mark);
  for (const item of names()) assert.doesNotThrow(() => encodeURIComponent(item));
  const half = put('KHOA', { artifacts: { upsert: [document('Half \ud83d', '# x')] }, skills: { upsert: [{ name: 'Half \ude00', description: '', instructions: 'x' }] } });
  assert.deepEqual([half.applied, half.skipped.length], [0, 2]);
});

test('a kept note that someone changed is not taken for the copy of the next clash', t => {
  const { library, note, put, texts, clock, open } = shelf(t);
  note('LINH', 'n-1', 'Port 8080');
  const clash = () => { note('LINH', 'n-1', 'Port 8080'); return note('KHOA', 'n-1', 'Port 9090', { base: noteHash('Port 1') }).kept[0].copy; };
  const first = clash();
  assert.equal(clash(), first, 'the same text is kept once');
  assert.match(first, /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/, 'an id that a memory folder keeps as it is');
  note('LINH', first, 'Something else');
  const second = clash();
  assert.notEqual(second, first);
  assert.deepEqual(texts(), ['Port 8080', 'Port 9090', 'Something else']);

  // A copy that was removed and comes back is on the shelf again: it is off the list of removed ones, and its versions go on.
  put('LINH', { memory: { remove: [second] } });
  assert.equal(clash(), second);
  assert.deepEqual(library.removedOf(projectA), []);
  assert.equal(library.versions(projectA, 'note', second).current, 2);
  clock.now += 91 * day;
  assert.equal(open().versions(projectA, 'note', second).versions.length, 1, 'the versions of a note that is there stay');
});

test('a server that stopped between a document and its record keeps both texts, each under the name of who wrote it', t => {
  const { library, artifact, open, put } = shelf(t);
  const hash = content => artifactHash('markdown', '', content);
  artifact('LINH', 'Design', '# One');
  artifact('KHOA', 'Design', '# Two of Khoa', { base: hash('# One') });
  put('LINH', { memory: { upsert: [{ id: 'n-1', text: 'One' }] } });
  library.save = () => { throw new Error('killed'); };
  assert.throws(() => artifact('LINH', 'Design', '# Three of Linh', { base: hash('# One') }), /killed/);
  assert.throws(() => put('LINH', { memory: { upsert: [{ id: 'n-1', text: 'Two' }] } }), /killed/);

  const again = open();
  assert.equal(again.artifact(projectA, 'Design').content, '# Two of Khoa', 'a machine that asks meanwhile gets the text of the record');
  const { kept } = again.apply(projectA, 'LINH', { memory: { upsert: [{ id: 'n-1', text: 'Two' }] }, artifacts: { upsert: [document('Design', '# Three of Linh', { base: hash('# One') })] } });
  assert.deepEqual(kept, [{ kind: 'artifact', key: 'design', name: 'Design', copy: 'Design (kept copy)' }]);
  assert.equal(again.artifact(projectA, 'Design (kept copy)').content, '# Two of Khoa');
  assert.deepEqual(again.versions(projectA, 'artifact', 'Design').versions.map(({ version, by, content }) => [version, by, content]), [[2, 'KHOA', '# Two of Khoa'], [1, 'LINH', '# One']]);
  assert.deepEqual(again.versions(projectA, 'note', 'n-1').versions.map(({ version, text }) => [version, text]), [[1, 'One']]);
});

test('erasing the versions of a removed item that a stop cut in two is done after the restart', t => {
  const { dir, library, note, put, open } = shelf(t);
  note('LINH', 'n-1', 'secret=hunter2');
  put('LINH', { memory: { remove: ['n-1'] } });
  library.save = () => { throw new Error('killed'); };
  assert.throws(() => library.forgetVersions(projectA, 'note', 'n-1'), /killed/);
  const again = open();
  assert.equal(again.versions(projectA, 'note', 'n-1'), undefined);
  assert.deepEqual(again.removedOf(projectA), []);
  assert.doesNotMatch(readFileSync(join(dir, 'library.json'), 'utf8'), /hunter2/);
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
  await send({ artifacts: { upsert: [document('Design', 'secret=hunter2')] }, memory: { upsert: [{ id: 'n-1', text: 'One of hunter2' }] } });
  const answer = await send({ artifacts: { upsert: [document('Design', '# v2', { base: 'ffff' })] }, memory: { remove: ['n-1'] } });
  assert.deepEqual(answer.data.kept, [{ kind: 'artifact', key: 'design', name: 'Design', copy: 'Design (kept copy)' }]);

  const at = (kind, key, shelf = projectA) => `/api/library/versions?shelf=${shelf}&kind=${kind}&key=${encodeURIComponent(key)}`;
  const read = await linh(at('artifact', 'Design'));
  assert.equal(read.status, 200);
  assert.deepEqual(read.data.versions.map(({ version, by, content }) => [version, by, content]), [[1, 'LINH', 'secret=hunter2']]);
  assert.deepEqual((await linh('/api/library')).data.projects[0].removed.map(({ kind, name }) => [kind, name]), [['note', 'One of hunter2']]);
  assert.equal((await linh(at('note', 'n-1'))).data.versions[0].text, 'One of hunter2');
  for (const [who, what] of [[guest, 'a viewer'], [khoa, 'a member of no project']]) assert.equal((await who(at('artifact', 'Design'))).status, 404, what);
  assert.equal((await guest('/api/library')).data.projects[0].removed, undefined);
  for (const path of [at('artifact', 'Nope'), at('nope', 'Design'), at('artifact', 'Design', projectB), at('artifact', 'Design', 'w-ffffffff'), '/api/library/versions']) assert.equal((await linh(path)).status, 404, path);
  assert.equal((await pc.send(at('artifact', 'Design'))).status, 401, 'a machine reads the library, not its history');
  const reads = readFileSync(join(dataDir, 'access', readdirSync(join(dataDir, 'access'))[0]), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
  assert.ok(reads.some(({ kind, what, user, object }) => kind === 'read' && what === 'artifact' && user === 'linh' && object?.name === 'Design' && object.versions === true));

  assert.ok(reads.some(({ object }) => object?.kind === 'note' && object.name === 'n-1'), 'a note is named by its id');
  // A secret saved by mistake: an admin or a lead takes the earlier versions away, a member does not.
  const forget = who => who('/api/library/versions/forget', { shelf: projectA, kind: 'artifact', key: 'Design' });
  assert.equal((await forget(linh)).status, 403);
  assert.equal((await forget(admin)).status, 200);
  assert.deepEqual((await linh(at('artifact', 'Design'))).data.versions, []);
  assert.equal((await linh('/api/artifact?project=' + projectA + '&name=Design')).data.artifact.content, '# v2', 'what is there now stays');
  assert.equal((await forget(admin)).status, 404);
  // The record says who erased what, and holds no text of a note: it is kept for a year.
  assert.equal((await admin('/api/library/versions/forget', { shelf: projectA, kind: 'note', key: 'n-1' })).status, 200);
  const record = readdirSync(join(dataDir, 'access')).map(name => readFileSync(join(dataDir, 'access', name), 'utf8')).join('');
  assert.deepEqual(record.split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(({ what }) => what === 'versions').map(({ kind, user, p, detail }) => [kind, user, p, detail]),
    [['security', 'admin', projectA, { action: 'erased', kind: 'artifact', name: 'Design' }], ['security', 'admin', projectA, { action: 'erased', kind: 'note', name: 'n-1' }]]);
  assert.doesNotMatch(record, /hunter2/);
  // A lead of another project learns nothing of it.
  const [lan, mai] = [await addUser('lan', 'Lead', [projectA]), await addUser('mai', 'Lead', [projectB])];
  const erased = async who => (await who('/api/access?days=7&kind=security&what=versions')).data.entries.length;
  assert.deepEqual([await erased(admin), await erased(lan), await erased(mai)], [2, 2, 0]);
  assert.equal((await admin('/api/library/versions/forget', { shelf: projectB, kind: 'artifact', key: 'Design' })).status, 404);
});
