const assert = require('node:assert/strict');
const { test } = require('node:test');
const { SquadChat } = require('../dist/squad-chat.js');
const { SquadMemory, selectNotes, matchGlob, pathPrefixes, memoryCharsOf } = require('../dist/squad-memory.js');

const day = 86_400_000;
const now = Date.UTC(2026, 11, 1);
let counter = 0;
const note = (text, extra = {}) => ({ id: `n${++counter}`, text, source: 'Test', pinned: false, time: now - counter * 1_000, ...extra });
const memento = (initial) => {
  const map = new Map(initial ? [['squadMemory.v1', initial]] : []);
  return { keys: () => [...map.keys()], get: (key, fallback) => map.has(key) ? map.get(key) : fallback, update: async (key, value) => { map.set(key, value); } };
};
/** What `context()` returned before metadata: pinned first, newest first, skip what does not fit. */
function today(notes, limit = 3_000) {
  const sorted = [...notes].sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.time - a.time);
  const lines = [];
  let size = 0;
  for (const item of sorted) {
    if (size + item.text.length > limit) continue;
    lines.push(item.text);
    size += item.text.length;
  }
  return lines;
}

test('check 1 and (e): with no metadata anywhere the output is the one of today, whatever the query says', () => {
  const notes = Array.from({ length: 30 }, (_, index) => note(`Note ${index} about tax rounding and billing words ${'x'.repeat(index * 3)}`, { pinned: index % 7 === 0 }));
  const query = { repo: 'api', role: 'Implement', task: 'Fix the tax rounding of billing in src/billing/tax.ts', files: ['src/billing/tax.ts'] };
  for (const limit of [3_000, 400, 120]) {
    assert.deepEqual(selectNotes(notes, query, limit, now), today(notes, limit));
    assert.deepEqual(selectNotes(notes, undefined, limit, now), today(notes, limit));
  }
  const memory = new SquadMemory(memento(notes));
  assert.deepEqual(memory.context(), today(notes));
  assert.deepEqual(memory.context(query), today(notes));
  assert.deepEqual(memory.context(query, 400), today(notes, 400));
});

test('(e): the setting recent never passes a query; relevant does, with memoryChars as the limit', () => {
  const notes = [note('Old billing rule about rounding of tax', { paths: ['src/billing/**'], time: now - 100 * day }), ...Array.from({ length: 10 }, (_, index) => note(`General note ${index} `.padEnd(50, '.')))];
  const open = options => new SquadChat(memento(notes), {}, {}, () => {}, { options: () => options });
  const query = { role: 'Implement', task: 'tax rounding', files: ['src/billing/tax.ts'] };
  const recent = open({ memorySelection: 'recent', memoryChars: 500 });
  assert.deepEqual(recent.memoryFor(query), today(notes, 500));
  assert.ok(!recent.memoryFor(query).includes(notes[0].text), 'the old note does not fit under recent');
  assert.deepEqual(open({}).memoryFor(query), today(notes, 3_000), 'no setting means recent and 3,000');
  const relevant = open({ memorySelection: 'relevant', memoryChars: 500 }).memoryFor(query);
  assert.equal(relevant[0], notes[0].text);
  assert.ok(relevant.join('').length <= 500);
  assert.equal(open({ memoryChars: 99_999 }).options().memoryChars, 12_000);
  assert.equal(open({ memoryChars: 5 }).options().memoryChars, 500);
  assert.equal(open({ memoryChars: 'x' }).options().memoryChars, 3_000);
  assert.equal(open({ memorySelection: 'all' }).options().memorySelection, 'recent');
  assert.equal(memoryCharsOf(2_000.7), 2_000);
});

test('check 2: a note of one repository is left out for another; a pinned one follows the same rule', () => {
  const api = note('Run the api tests with uv', { repo: 'api' });
  const pinnedApi = note('Never touch the api migrations', { repo: 'api', pinned: true });
  const general = note('Reply in the language of the user');
  const notes = [api, pinnedApi, general];
  assert.deepEqual(selectNotes(notes, { repo: 'web', role: 'Implement', task: 'x' }, 3_000, now), [general.text]);
  assert.deepEqual(selectNotes(notes, { repo: 'api', role: 'Implement', task: 'x' }, 3_000, now), [pinnedApi.text, api.text, general.text]);
  // A note of no repository stays; a pinned general note is still always.
  const pinnedGeneral = note('Always say what you ran', { pinned: true });
  assert.equal(selectNotes([...notes, pinnedGeneral], { repo: 'web', task: 'x' }, 3_000, now)[0], pinnedGeneral.text);
  // roles: a note for Review is not given to Implement.
  const review = note('Check the changelog line', { roles: ['Review'] });
  assert.deepEqual(selectNotes([review, general], { role: 'Implement', task: 'x' }, 3_000, now), [general.text]);
  assert.deepEqual(selectNotes([review, general], { role: 'Review', task: 'x' }, 3_000, now), [review.text, general.text]);
});

test('check 3: a path glob puts a note first for a task on those files, and not ahead of general notes otherwise', () => {
  const billing = note('Prices are in cents', { paths: ['src/billing/**'], time: now - 50 * day });
  const newer = note('A newer general note about nothing');
  const notes = [newer, billing];
  const forBilling = { role: 'Implement', task: 'Fix the total', files: ['src/billing/tax.ts'] };
  const forAuth = { role: 'Implement', task: 'Fix the login', files: ['src/auth/login.ts'] };
  assert.deepEqual(selectNotes(notes, forBilling, 3_000, now), [billing.text, newer.text]);
  assert.deepEqual(selectNotes(notes, forBilling, billing.text.length, now), [billing.text]);
  assert.deepEqual(selectNotes(notes, forAuth, 3_000, now), [newer.text, billing.text]);
  assert.deepEqual(selectNotes(notes, forAuth, newer.text.length, now), [newer.text]);
  // A path named in the task counts as well as a changed file.
  assert.equal(selectNotes(notes, { task: 'Look at src/billing/tax.ts first' }, 3_000, now)[0], billing.text);
  assert.equal(matchGlob('src/billing/**', 'src/billing/tax.ts'), true);
  assert.equal(matchGlob('src/billing/**', 'src/billing/deep/er/tax.ts'), true);
  assert.equal(matchGlob('src/billing/**', 'src/billing2/tax.ts'), false);
  assert.equal(matchGlob('src/*.ts', 'src/a.ts'), true);
  assert.equal(matchGlob('src/*.ts', 'src/a/b.ts'), false);
  assert.equal(matchGlob('**/tax.ts', 'src/billing/tax.ts'), true);
  assert.equal(matchGlob('**/tax.ts', 'tax.ts'), true);
  assert.equal(matchGlob('src/billing', 'src/billing/tax.ts'), true, 'a folder without a wildcard holds its files');
  assert.equal(matchGlob('src\\billing\\**', 'src/billing/tax.ts'), true);
  assert.equal(matchGlob('src/a?.ts', 'src/ab.ts'), true);
});

test('check 4: shared words rank a note; stop words and words under 4 letters do not count', () => {
  const tagged = note('Unrelated, but it has a tag', { tags: ['ops'] });
  const older = note('Tax rounding is done per line, not per invoice', { time: now - 10 * day });
  const newer = note('Invoices are sent monthly');
  const notes = [newer, older, tagged];
  assert.equal(selectNotes(notes, { task: 'Change the tax rounding' }, 3_000, now)[0], older.text);
  // "tax" is three letters: alone it gives no advantage, and recency decides.
  assert.deepEqual(selectNotes(notes, { task: 'tax' }, 3_000, now), [newer.text, older.text, tagged.text]);
  // Stop words: "with", "this", "that" are in both texts and in the task, and decide nothing: the general notes by recency, then the one of metadata.
  const filler = note('Use this with that when you can');
  const plain = note('A plain note');
  assert.deepEqual(selectNotes([plain, filler, tagged], { task: 'Do this with that' }, 3_000, now), [filler.text, plain.text, tagged.text]);
  // Tags count as words.
  const tag = note('Short', { tags: ['rounding'] });
  assert.equal(selectNotes([newer, tag, tagged], { task: 'rounding of totals' }, 3_000, now)[0], 'Short');
  // The words add at most 6 points: a path match (4) plus a repo (3) beats any number of shared words.
  const wordy = note('rounding invoices monthly totals currency billing ledger statements', { tags: ['x'] });
  const scoped = note('Scoped note', { paths: ['src/**'], repo: 'api' });
  assert.equal(selectNotes([wordy, scoped], { repo: 'api', task: 'rounding invoices monthly totals currency billing ledger statements', files: ['src/a.ts'] }, 3_000, now)[0], 'Scoped note');
});

test('a note older than 90 days loses a point, and an unmatched note of metadata comes after the general ones', () => {
  const young = note('Billing rule one', { tags: ['billing'], time: now - 10 * day });
  const old = note('Billing rule two', { tags: ['billing'], time: now - 200 * day });
  assert.deepEqual(selectNotes([old, young], { task: 'billing changes' }, 3_000, now), [young.text, old.text]);
  const elsewhere = note('About something else', { tags: ['payroll'] });
  const general = note('A general note', { time: now - 300 * day });
  assert.deepEqual(selectNotes([elsewhere, general], { task: 'billing changes' }, 3_000, now), [general.text, elsewhere.text]);
});

test('check 5: the output never exceeds the budget and never splits a note', () => {
  const notes = Array.from({ length: 80 }, (_, index) => note(`Rule ${index} ${'word '.repeat(index % 13)}rounding`, { paths: index % 3 ? undefined : ['src/**'], pinned: index % 11 === 0 }));
  const texts = new Set(notes.map(item => item.text));
  for (const limit of [500, 777, 1_234, 3_000, 12_000]) {
    for (const query of [{ task: 'rounding', files: ['src/a.ts'] }, { repo: 'x', task: 'word word' }, { task: '' }]) {
      const lines = selectNotes(notes, query, limit, now);
      assert.ok(lines.join('').length <= limit, `limit ${limit}`);
      assert.ok(lines.every(line => texts.has(line)), 'a line is a whole note');
      assert.equal(new Set(lines).size, lines.length, 'no note twice');
    }
  }
  // A note that does not fit is skipped and the next one that fits is taken, as it is today.
  const big = note('b'.repeat(250), { paths: ['src/**'] });
  const small = note('small', {});
  assert.deepEqual(selectNotes([big, small], { task: 'x', files: ['src/a.ts'] }, 100, now), ['small']);
});

test('check 6: 200 notes, 10 tasks with one known relevant note each', () => {
  const modules = ['billing', 'auth', 'search', 'export', 'mailer', 'reports', 'sync', 'upload', 'audit', 'cache'];
  const facts = ['cents', 'tokens', 'stemming', 'encoding', 'retries', 'quarters', 'conflicts', 'chunks', 'retention', 'eviction'];
  // 190 general or other-module notes, newer than the ten relevant ones, which is the worst case for recency.
  const filler = Array.from({ length: 190 }, (_, index) => {
    const other = modules[index % 10];
    return note(`Filler ${index}: keep the ${other} helpers small and covered by a test`.padEnd(70, '.'), {
      time: now - index * 1_000,
      ...(index % 3 === 0 ? { paths: [`src/${other}/**`] } : {}),
      ...(index % 5 === 0 ? { tags: [`${other}-style`] } : {})
    });
  });
  const known = modules.map((name, index) => {
    const withPaths = index % 2 === 0;
    return note(`The ${name} module stores ${facts[index]} as whole numbers`, {
      time: now - 120 * day - index * 1_000,
      ...(withPaths ? { paths: [`src/${name}/**`] } : { tags: [name] })
    });
  });
  const notes = [...filler, ...known];
  assert.equal(notes.length, 200);
  let recent = 0;
  let relevant = 0;
  modules.forEach((name, index) => {
    const query = {
      repo: 'api', role: 'Implement', task: `Change how the ${name} module handles ${facts[index]} in the next release`,
      files: index % 2 === 0 ? [`src/${name}/main.ts`] : []
    };
    if (today(notes).includes(known[index].text)) recent++;
    if (selectNotes(notes, query, 3_000, now).includes(known[index].text)) relevant++;
  });
  // The numbers the reviewer reads: recent is the baseline on this fixture; relevant must bring at least 8 of the 10.
  // One known note is the short one that still fits in the room the newest notes leave, as `context()` skips what does not fit.
  assert.equal(recent, 1, 'baseline: recent');
  assert.ok(relevant >= 8, `relevant brought ${relevant} of 10`);
  assert.equal(relevant, 10, 'measured: relevant');
});

test('check 7: add stores the repository and at most three path prefixes; merge keeps the metadata of an incoming note', async () => {
  const store = memento();
  const memory = new SquadMemory(store);
  const files = ['src/billing/tax.ts', 'src/billing/round.ts', 'src/auth/login.ts', 'web/src/a.ts', 'api/b/c/d.py', 'docs/readme.md', 'top.txt'];
  assert.equal(await memory.add(['Prices are in cents'], 'Implement', { repo: 'api', files }), 1);
  const [added] = memory.read();
  assert.equal(added.repo, 'api');
  assert.ok(added.paths.length >= 1 && added.paths.length <= 3, `paths ${added.paths}`);
  assert.ok(added.paths.every(glob => glob.endsWith('/**') && !glob.includes('..')));
  assert.deepEqual(pathPrefixes(['src/billing/tax.ts', 'src/billing/round.ts']), ['src/billing/**']);
  assert.deepEqual(pathPrefixes(['top.txt']), []);
  assert.deepEqual(pathPrefixes([]), []);
  // A step with no repository ('.') and no files adds a general note.
  await memory.add(['A general fact'], 'Lead');
  assert.equal(memory.read()[0].repo, undefined);
  assert.equal(memory.read()[0].paths, undefined);

  const incoming = [
    { id: 'in-1', text: 'A scoped note', source: 'Sync', pinned: false, time: now, repo: 'web', paths: ['web/src/**'], roles: ['Review'], tags: ['ui'] },
    { id: 'in-2', text: 'prices are IN cents', source: 'Sync', pinned: false, time: now, repo: 'other' },
    { id: added.id, text: 'Prices are in cents', source: 'Sync', pinned: false, time: now, repo: 'other' },
    { id: 'in-3', text: 'A note with bad metadata', source: 'Sync', pinned: false, time: now, repo: 5, paths: ['../x'], roles: ['Boss'], tags: 'no' }
  ];
  assert.equal(await memory.merge(incoming), 2, 'deduped by text and by id');
  const kept = memory.read().find(item => item.id === 'in-1');
  assert.deepEqual([kept.repo, kept.paths, kept.roles, kept.tags], ['web', ['web/src/**'], ['Review'], ['ui']]);
  assert.equal(memory.read().find(item => item.id === added.id).repo, 'api', 'an existing note keeps its own');
  const bad = memory.read().find(item => item.id === 'in-3');
  assert.deepEqual([bad.repo, bad.paths, bad.roles, bad.tags], [undefined, undefined, undefined, undefined]);
});

test('with 200 notes a new one makes room by the oldest, and a merge pushes nothing out: it names what it left', async () => {
  const memory = new SquadMemory(memento(Array.from({ length: 200 }, (_, index) => ({ id: `n-${index}`, text: `Old ${index}`, source: 'You', pinned: index === 199, time: 1_000 - index }))));
  assert.deepEqual(await memory.addChecked(['The new fact'], 'Lead'), { added: 1, refused: [], pruned: 0 });
  const ids = memory.read().map(({ id }) => id);
  assert.equal(ids.length, 200);
  assert.equal(memory.read()[0].text, 'The new fact');
  assert.ok(ids.includes('n-199') && !ids.includes('n-198'), 'the oldest one that is not pinned made room');
  const left = [], incoming = [{ id: 'x-1', text: 'From the folder', source: 'Lan', time: Date.now() + 5_000 }, { id: 'n-3', text: 'Old 3' }, { id: 'x-2', text: 'Old 4' }];
  assert.equal(await memory.merge(incoming, undefined, note => left.push(note)), 0);
  assert.deepEqual(memory.read().map(({ id }) => id), ids);
  assert.deepEqual(left, [incoming[0]], 'a note that is here already is not left out');
  await memory.remove('n-3');
  assert.equal(await memory.merge(incoming), 1);
});

test('check 8: edit accepts the new fields with limits and refuses a glob that leaves the repository', async () => {
  const memory = new SquadMemory(memento([note('Plain note')]));
  const [{ id }] = memory.read();
  await memory.edit(id, { repo: ' api ', paths: ['src/billing/**', 'docs/*.md'], roles: ['Implement', 'Review'], tags: ['billing', 'tax'] });
  let saved = memory.read()[0];
  assert.deepEqual([saved.repo, saved.paths, saved.roles, saved.tags], ['api', ['src/billing/**', 'docs/*.md'], ['Implement', 'Review'], ['billing', 'tax']]);
  await memory.edit(id, { pinned: true });
  assert.equal(memory.read()[0].repo, 'api', 'a field left out stays');
  await memory.edit(id, { repo: '', paths: [], roles: [], tags: [] });
  saved = memory.read()[0];
  assert.deepEqual([saved.repo, saved.paths, saved.roles, saved.tags], [undefined, undefined, undefined, undefined]);

  for (const input of [
    { paths: ['../secrets/**'] }, { paths: ['src/../../x'] }, { paths: ['/etc/passwd'] }, { paths: ['C:/x/**'] }, { paths: ['src\\..\\x'] },
    { paths: ['a', 'b', 'c', 'd', 'e', 'f'] }, { paths: ['x'.repeat(201)] }, { paths: [''] }, { paths: 'src/**' },
    { tags: ['a', 'b', 'c', 'd', 'e', 'f'] }, { tags: ['x'.repeat(25)] }, { tags: [3] },
    { roles: ['Boss'] }, { roles: 'Review' }, { repo: 'x'.repeat(201) }, { repo: 4 }
  ]) {
    await assert.rejects(memory.edit(id, input), Error, JSON.stringify(input));
  }
  await memory.edit(id, { tags: ['x'.repeat(24)], paths: ['a', 'b', 'c', 'd', 'e'] });
  assert.equal(memory.read()[0].tags[0].length, 24);
  assert.equal(memory.read()[0].paths.length, 5);
  // The text is still edited the way it was.
  await memory.edit(id, { text: '  New   text ' });
  assert.equal(memory.read()[0].text, 'New text');
});

test('check 9: a stored state from before has none of the new fields and loads', async () => {
  const before = [{ id: 'old-1', text: 'Written long ago', source: 'Implement', pinned: false, time: 1 }, { id: 'old-2', text: 'Pinned long ago', source: 'You', pinned: true, time: 2 }];
  const memory = new SquadMemory(memento(structuredClone(before)));
  assert.deepEqual(memory.read(), before);
  assert.deepEqual(memory.context({ repo: 'api', role: 'Implement', task: 'long ago' }), ['Pinned long ago', 'Written long ago']);
  await memory.edit('old-1', { text: 'Edited' });
  assert.equal(memory.read()[0].repo, undefined);
  assert.equal('repo' in memory.read()[0], false, 'no empty field is written');
});

test('review 1: a pinned note of other roles is not given to a role it is not for', () => {
  const pinnedReview = note('Check the changelog first', { pinned: true, roles: ['Review'] });
  const general = note('A general note');
  assert.deepEqual(selectNotes([pinnedReview, general], { role: 'Implement', task: 'x' }, 3_000, now), [general.text]);
  assert.deepEqual(selectNotes([pinnedReview, general], { role: 'Review', task: 'x' }, 3_000, now), [pinnedReview.text, general.text]);
});

test('review 2: a glob of many ** segments matches in linear time, and a glob with more than 8 wildcards is refused', async () => {
  const glob = '**/'.repeat(66) + 'x.ts';
  const path = 'a/'.repeat(2_500) + 'b.ts';
  const started = Date.now();
  assert.equal(matchGlob(glob, path), false);
  assert.equal(matchGlob('**/**/**/x.ts', 'a/b/c/x.ts'), true);
  assert.equal(matchGlob('a/**/**/b', 'a/b'), true);
  assert.equal(matchGlob('*a*a*a*a*b', 'a'.repeat(2_000)), false);
  assert.ok(Date.now() - started < 50, `took ${Date.now() - started} ms`);
  const memory = new SquadMemory(memento([note('Plain note')]));
  const [{ id }] = memory.read();
  await memory.edit(id, { paths: ['a/*/*/*/*/b/*/*/*.ts'] });
  await memory.edit(id, { paths: ['a/*/*/*/*/b/*/*/*/*.ts'] });
  await assert.rejects(memory.edit(id, { paths: ['a/*/*/*/*/b/*/*/*/*/*.ts'] }), Error);
  await assert.rejects(memory.edit(id, { paths: [glob] }), Error);
  await memory.merge([{ id: 'w-1', text: 'Wild note', source: 'Sync', pinned: false, time: now, paths: [glob, 'ok/**'] }]);
  assert.deepEqual(memory.read().find(item => item.id === 'w-1').paths, ['ok/**']);
});

test('review 3: a note of a repository is left out of a query with no repository', async () => {
  const api = note('Api only', { repo: 'api' });
  const pinnedApi = note('Pinned api only', { repo: 'api', pinned: true });
  const general = note('A general note');
  const notes = [pinnedApi, api, general];
  // A target of '.', a workflow stage: no repo, no repositories.
  assert.deepEqual(selectNotes(notes, { role: 'Implement', task: 'x' }, 3_000, now), [general.text]);
  assert.deepEqual(selectNotes(notes, { role: 'Lead', task: 'x', repositories: [] }, 3_000, now), [general.text]);
  // Lead in a project of one repository: that repository is the query's.
  assert.deepEqual(selectNotes(notes, { role: 'Lead', task: 'x', repositories: ['api'] }, 3_000, now), [pinnedApi.text, api.text, general.text]);
  assert.deepEqual(selectNotes(notes, { role: 'Lead', task: 'x', repositories: ['web'] }, 3_000, now), [general.text]);
  // Several repositories: the notes of those it plans for stay, others do not.
  assert.deepEqual(selectNotes(notes, { role: 'Lead', task: 'x', repositories: ['api', 'web'] }, 3_000, now), [pinnedApi.text, api.text, general.text]);
  assert.deepEqual(selectNotes(notes, { role: 'Lead', task: 'x', repositories: ['web', 'docs'] }, 3_000, now), [general.text]);
  // A repository name over 200 characters keeps the note and scopes it to nothing that can match, so it is never general.
  const memory = new SquadMemory(memento());
  const long = 'r'.repeat(250);
  assert.equal(await memory.add(['Fact of a long repo'], 'Implement', { repo: long, files: ['src/a/b.ts'] }), 1);
  assert.equal(memory.read()[0].repo.length, 200);
  await memory.add(['Plain fact'], 'You');
  assert.deepEqual(memory.context({ repo: 'web', task: 'x' }), ['Plain fact']);
  assert.deepEqual(memory.context({ task: 'x' }), ['Plain fact']);
});

test('review 6 and 7: memoryChars takes only a number; merge drops only the invalid items of a field', async () => {
  for (const value of [Infinity, -Infinity, NaN, [5_000], ['5000'], '   ', '', null, undefined, true, {}]) assert.equal(memoryCharsOf(value), 3_000, String(value));
  assert.equal(memoryCharsOf('4000'), 4_000);
  assert.equal(memoryCharsOf(' 4000 '), 4_000);
  assert.equal(memoryCharsOf(1e9), 12_000);
  const memory = new SquadMemory(memento());
  await memory.merge([{
    id: 'm-1', text: 'Partly valid', source: 'Sync', pinned: false, time: now,
    paths: ['ok/**', '../bad', '/abs', 'a/**'], roles: ['Review', 'Boss'], tags: ['good', 'x'.repeat(30), 'fine']
  }, {
    id: 'm-2', text: 'Too many', source: 'Sync', pinned: false, time: now - 1, tags: ['a', 'b', 'c', 'd', 'e', 'f', 'g'], paths: ['1', '2', '3', '4', '5', '6']
  }]);
  const [one, two] = memory.read();
  assert.deepEqual([one.paths, one.roles, one.tags], [['ok/**', 'a/**'], ['Review'], ['good', 'fine']]);
  assert.deepEqual([two.tags, two.paths], [['a', 'b', 'c', 'd', 'e'], ['1', '2', '3', '4', '5']]);
});
