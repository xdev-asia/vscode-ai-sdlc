// The file layer of Squad memory (spec 2026-12-15, part 2 "(A) Squad memory as files", acceptance checks 6, 7, 8, 9, 20 and 25):
// the note file name and format, what may reach a file, and the FolderBackend that reads and writes <memory folder>/squad.
// The last section (g) is SquadMemory over that folder, with the filter on every write (checks 1, 3, 4, 5, 11 and 12).
// Every folder is a made-up temporary one, removed after.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { execFile } = require('node:child_process');
const { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } = fs;
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { FolderBackend, formatNoteFile, noteFileName, noteForFile, parseNoteFile } = require('../dist/memory-folder.js');
const { SquadMemory } = require('../dist/squad-memory.js');
const { checkMemoryText, memoryRefusal } = require('../dist/memory-filter.js');

const uuidShaped = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const nameShape = /^[a-z0-9-]+-[0-9a-f]{8}\.md$/;
const idA = '3f2a9c1e-7b44-4d0e-9a51-0c6d1e8f2b77';
const changedByOther = 'This memory note was changed by someone else, try again.';

function temp(t) {
  const root = mkdtempSync(join(tmpdir(), 'xdev-memory-store-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  return root;
}
/** A backend over <temp>/squad; `squad` is the folder. */
function store(t, options) {
  const squad = join(temp(t), 'squad');
  return { squad, backend: new FolderBackend(squad, options) };
}
let counter = 0;
const uuid = () => `${(++counter).toString(16).padStart(8, '0')}-0000-4000-8000-000000000001`;
const note = (text, extra = {}) => ({ id: uuid(), text, source: 'Implement', pinned: false, time: 1700000000000 + counter, ...extra });
const files = squad => readdirSync(squad).sort();
const errorWith = code => Object.assign(new Error(code), { code });

// ---- a. the file name

test('a file name is the slug of the first words, then the first 8 characters of the id', () => {
  assert.equal(noteFileName({ id: idA, text: 'Tax rounding is done in cents; never round a total.' }), 'tax-rounding-is-done-in-cents-never-roun-3f2a9c1e.md');
  assert.equal(noteFileName({ id: idA, text: '!!! ???' }), 'note-3f2a9c1e.md');
  const long = noteFileName({ id: idA, text: 'word '.repeat(60) });
  assert.equal(long.length - '-3f2a9c1e.md'.length <= 40, true);
  assert.match(long, nameShape);
  // Accents and capitals fold into [a-z0-9-].
  assert.match(noteFileName({ id: idA, text: 'Ünïcode  Ñote — ÄÖ' }), nameShape);
});

test('a text that starts with a Windows reserved name gives note-<name>-<id8>.md (check 20)', () => {
  for (const text of ['con', 'NUL', 'aux. something', 'COM1', 'lpt9', 'con is first', 'prn']) {
    const name = noteFileName({ id: idA, text });
    assert.match(name, /^note-(con|nul|aux|com1|lpt9|prn)(-[a-z0-9-]*)?-3f2a9c1e\.md$/, `${text}: ${name}`);
    assert.match(name, nameShape);
  }
  assert.equal(noteFileName({ id: idA, text: 'con' }), 'note-con-3f2a9c1e.md');
  assert.equal(noteFileName({ id: idA, text: 'console log' }), 'console-log-3f2a9c1e.md');
});

test('whatever the id and the text, a file name has the shape [a-z0-9-]+-<8 hex>.md', () => {
  for (const id of ['../../x', 'a/b', 'con', 'x'.repeat(300), 'x"\nsource: "evil', '', idA]) {
    for (const text of ['../../etc/passwd', 'a\u0000b', 'x"\nsource: "evil', 'con', '']) {
      assert.match(noteFileName({ id, text }), nameShape, `${JSON.stringify(id)} ${JSON.stringify(text)}`);
    }
  }
});

// ---- b. the format

const full = {
  id: idA, from: 'old-id-7', text: 'Tax rounding is done in cents; never round a total, round each line.', source: 'Implement', pinned: true, time: 1700000000123,
  repo: 'api', paths: ['src/billing/**', 'a "quoted" \\ path'], roles: ['Implement', 'Tests'], tags: ['tax', '---'], extra: { owner: 'billing', weight: 3, list: ['a', 'b'] }
};

test('a note with every field and an unknown key round-trips unchanged (check 6)', () => {
  const content = formatNoteFile(full);
  assert.match(content, /^---\nid: "3f2a9c1e-7b44-4d0e-9a51-0c6d1e8f2b77"\n/);
  assert.match(content, /\npinned: true\n/);
  assert.match(content, /\ntime: "2023-11-14T22:13:20\.123Z"\n/);
  assert.match(content, /\npaths: \["src\/billing\/\*\*","a \\"quoted\\" \\\\ path"\]\n/);
  assert.match(content, /\nowner: "billing"\n/);
  assert.match(content, /\n---\nTax rounding is done in cents; never round a total, round each line\.\n$/);
  assert.deepEqual(parseNoteFile(content), { note: full });
  // And once more: writing what was read changes nothing.
  assert.equal(formatNoteFile(parseNoteFile(content).note), content);
});

test('time is written as an ISO string and read back as the same millisecond count', () => {
  assert.match(formatNoteFile({ ...full, time: 1700000000123 }), /time: "2023-11-14T22:13:20\.123Z"/);
  for (const time of [0, 1, 1700000000123, 1700000000999, 4102444800000]) {
    const back = parseNoteFile(formatNoteFile({ ...full, time }));
    assert.equal(back.note.time, time);
  }
});

test('the reader accepts CRLF files, and a note without optional fields', () => {
  const crlf = formatNoteFile(full).replace(/\n/g, '\r\n');
  assert.deepEqual(parseNoteFile(crlf), { note: full });
  const minimal = '---\nid: "abc"\n---\nHello there\n';
  assert.deepEqual(parseNoteFile(minimal, 42), { note: { id: 'abc', text: 'Hello there', source: '', pinned: false, time: 42 } });
});

test('parseNoteFile gives a reason, and never throws, for a file that is not a note', () => {
  const ok = formatNoteFile(note('A valid note')).split('\n');
  const mutate = change => change(ok.slice()).join('\n');
  const cases = {
    'no front matter': ['Just text, no front matter\n', /front matter/],
    'empty file': ['', /front matter/],
    'unclosed front matter': ['---\nid: "a"\nBody\n', /closing/],
    'no id': ['---\nsource: "x"\n---\nBody\n', /id/],
    'a bare value': ['---\nid: abc\n---\nBody\n', /JSON|quote/i],
    'a bare source': ['---\nid: "a"\nsource: Implement\n---\nBody\n', /source/],
    'a time that does not parse': ['---\nid: "a"\ntime: "tomorrow"\n---\nBody\n', /time/],
    'a time that is not text': ['---\nid: "a"\ntime: 12\n---\nBody\n', /time/],
    'a body over 300': [`---\nid: "a"\n---\n${'x'.repeat(301)}\n`, /300/],
    'no body': ['---\nid: "a"\n---\n\n', /text/],
    'conflict markers': [`<<<<<<< HEAD\n${ok.join('\n')}\n=======\nother\n>>>>>>> branch\n`, /conflict/],
    'a pinned that is not a boolean': ['---\nid: "a"\npinned: "yes"\n---\nBody\n', /pinned/],
    'paths that are not a list': ['---\nid: "a"\npaths: "src"\n---\nBody\n', /paths/],
    'a repeated key': ['---\nid: "a"\nid: "b"\n---\nBody\n', /repeated|twice/],
    'a control character in a value': ['---\nid: "a"\nsource: "x\\u0000y"\n---\nBody\n', /control/]
  };
  for (const [name, [content, reason]] of Object.entries(cases)) {
    const result = parseNoteFile(content);
    assert.equal(result.note, undefined, name);
    assert.match(result.reason, reason, name);
  }
  assert.equal(typeof parseNoteFile(mutate(lines => lines.filter(line => !line.startsWith('id:')))).reason, 'string');
  for (const odd of [undefined, null, 5, {}]) assert.equal(typeof parseNoteFile(odd).reason, 'string');
});

// ---- c. what may reach a file

test('noteForFile keeps a UUID-shaped id and regenerates any other, keeping the old one only as `from`', () => {
  assert.equal(noteForFile(note('A', { id: idA })).note.id, idA);
  assert.equal(noteForFile(note('A', { id: idA })).note.from, undefined);
  const hostile = ['../../x', 'a/b', 'con', 'x'.repeat(300), 'x"\nsource: "evil', '', 'ABCDEF12-0000-4000-8000-000000000000'];
  for (const id of hostile) {
    const { note: prepared } = noteForFile(note('A note', { id }));
    assert.match(prepared.id, uuidShaped, id);
    assert.notEqual(prepared.id, id);
    assert.match(noteFileName(prepared), nameShape);
    assert.equal(noteFileName(prepared).includes(id.slice(0, 3)) && /[/"\n]/.test(id), false);
    assert.equal(prepared.from === undefined, !/^[A-Za-z0-9-]{1,64}$/.test(id), id);
  }
  assert.equal(noteForFile(note('A', { id: 'con' })).note.from, 'con');
  assert.equal(noteForFile(note('A', { id: 'a/b' })).note.from, undefined);
  assert.equal(noteForFile(note('A', { id: 'x'.repeat(65) })).note.from, undefined);
  assert.equal(noteForFile(note('A', { id: 'x'.repeat(64) })).note.from, 'x'.repeat(64));
  // Each regeneration gives a new id.
  assert.notEqual(noteForFile(note('A', { id: 'con' })).note.id, noteForFile(note('A', { id: 'con' })).note.id);
});

test('source is cut to 40; text goes through the same rule as memoryText', () => {
  assert.equal(noteForFile(note('A', { source: 'y'.repeat(100) })).note.source, 'y'.repeat(40));
  assert.equal(noteForFile(note('  two\n\nlines   here ')).note.text, 'two lines here');
  assert.throws(() => noteForFile(note('')), /1 to 300/);
  assert.throws(() => noteForFile(note('x'.repeat(301))), /1 to 300/);
  assert.throws(() => noteForFile(note('a\u0000b')), /control/);
});

test('a control character drops that field, and a quote, a backslash or --- round-trips (check 6)', () => {
  const controls = ['\u0000', '\n', '\r', '\t', '\u001f', '\u007f', '\u2028', '\u2029'];
  for (const control of controls) {
    const { note: prepared, dropped } = noteForFile(note('A note', {
      source: `a${control}b`, repo: `r${control}`, paths: ['ok', `p${control}`], roles: ['Implement'], tags: [`t${control}`]
    }));
    assert.deepEqual(dropped.slice().sort(), ['paths', 'repo', 'source', 'tags'], JSON.stringify(control));
    assert.equal(prepared.source, '');
    assert.equal(prepared.repo, undefined);
    assert.equal(prepared.paths, undefined);
    assert.equal(prepared.tags, undefined);
    assert.deepEqual(prepared.roles, ['Implement']);
    const back = parseNoteFile(formatNoteFile(prepared));
    assert.deepEqual(back.note, prepared);
  }
  const awkward = ['x"\nsource: "evil'.replace('\n', ' '), 'back\\slash', '---', '"', '\\', 'a: b', '{"k": 1}', '# heading', 'é ü'];
  for (const value of awkward) {
    const { note: prepared, dropped } = noteForFile(note('A note', { source: value, repo: value, paths: [value], tags: [value] }));
    assert.deepEqual(dropped, [], value);
    const content = formatNoteFile(prepared);
    const back = parseNoteFile(content);
    assert.deepEqual(back.note, prepared, value);
    assert.equal(back.note.source, value.slice(0, 40));
    assert.equal(back.note.repo, value);
    assert.deepEqual(back.note.paths, [value]);
    // Exactly one note: the front matter keeps its keys and no line was added.
    const front = content.split('\n---\n')[0].split('\n').slice(1).map(line => line.split(':')[0]);
    assert.deepEqual(front, ['id', 'source', 'pinned', 'time', 'repo', 'paths', 'tags']);
  }
});

// ---- d. FolderBackend: reading

const writeNote = (squad, value, name) => {
  mkdirSync(squad, { recursive: true });
  const file = name ?? noteFileName(value);
  writeFileSync(join(squad, file), formatNoteFile(value));
  return file;
};

test('read() loads the folder synchronously on the first call; an absent folder is empty', t => {
  const { squad, backend } = store(t);
  assert.deepEqual(backend.read(), []);
  const second = new FolderBackend(squad);
  const one = noteForFile(note('First note', { id: idA })).note;
  writeNote(squad, one);
  assert.deepEqual(second.read(), [one]);
  // The cache does not look at the disk again by itself.
  writeNote(squad, noteForFile(note('Second note')).note);
  assert.equal(second.read().length, 1);
  second.reload();
  assert.equal(second.read().length, 2);
});

test('reload() sees what a stand-in pull adds, changes and deletes, and writes nothing (check 9)', t => {
  const { squad, backend } = store(t);
  const a = noteForFile(note('Alpha note')).note, b = noteForFile(note('Beta note')).note;
  const fa = writeNote(squad, a), fb = writeNote(squad, b);
  backend.reload();
  assert.deepEqual(backend.read().map(item => item.text).sort(), ['Alpha note', 'Beta note']);
  const before = files(squad);
  const stamps = before.map(name => fs.statSync(join(squad, name)).mtimeMs);

  // The pull: one file added, one changed (pinned, new text, a later modified time), one deleted.
  const c = noteForFile(note('Gamma note')).note;
  writeNote(squad, c);
  writeNote(squad, { ...b, text: 'Beta note, reworded', pinned: true }, fb);
  utimesSync(join(squad, fb), new Date(Date.now() + 5000), new Date(Date.now() + 5000));
  unlinkSync(join(squad, fa));
  const report = backend.reload();
  const seen = backend.read();
  assert.deepEqual(seen.map(item => item.text).sort(), ['Beta note, reworded', 'Gamma note']);
  assert.equal(seen.find(item => item.id === b.id).pinned, true);
  assert.deepEqual([report.added, report.changed, report.removed], [1, 1, 1]);

  // reload() alone changed no file.
  const after = files(squad);
  assert.deepEqual(after, [fb, noteFileName(c)].sort());
  assert.equal(stamps.length, 2);
  void before;
});

test('reload() ignores *.tmp, symbolic links, folders, non-.md files; reserved names are reported and never opened (checks 8, 20)', t => {
  const { squad, backend } = store(t);
  const good = noteForFile(note('A good note')).note;
  writeNote(squad, good);
  writeFileSync(join(squad, 'x-12345678.md.abcd1234.tmp'), formatNoteFile(noteForFile(note('A temp note')).note));
  writeFileSync(join(squad, 'readme.txt'), 'not a note');
  mkdirSync(join(squad, 'folder.md'));
  writeFileSync(join(squad, 'con.md'), formatNoteFile(noteForFile(note('Reserved')).note));
  writeFileSync(join(squad, 'aux.txt.md'), 'x');
  writeFileSync(join(squad, 'target.txt'), formatNoteFile(noteForFile(note('Behind a link')).note));
  let linked = true;
  try { symlinkSync(join(squad, 'target.txt'), join(squad, 'link-12345678.md')); } catch { linked = false; }

  const opened = [];
  const watching = new FolderBackend(squad, { fs: { ...fs, readFileSync: (path, ...rest) => { opened.push(path); return fs.readFileSync(path, ...rest); } } });
  watching.reload();
  assert.deepEqual(watching.read().map(item => item.text), ['A good note']);
  assert.deepEqual(watching.notRead.map(item => item.file).sort(), ['aux.txt.md', 'con.md']);
  assert.match(watching.notRead.find(item => item.file === 'con.md').reason, /reserved/);
  assert.equal(opened.some(path => /con\.md|aux\.txt\.md|link-|\.tmp|readme/.test(path)), false, opened.join());
  if (!linked) t.diagnostic('symbolic links cannot be created here: that part was not checked');
});

test('a file without xDev front matter, with conflict markers or a long body is reported as not read, and kept (checks 6, 25)', t => {
  const { squad, backend } = store(t);
  writeNote(squad, noteForFile(note('Fine')).note);
  const bad = {
    'plain-12345678.md': 'Just a Markdown file\n',
    'conflict-12345678.md': `<<<<<<< HEAD\n${formatNoteFile(noteForFile(note('Mine')).note)}=======\nTheirs\n>>>>>>> b\n`,
    'long-12345678.md': `---\nid: "z"\n---\n${'x'.repeat(400)}\n`,
    'noid-12345678.md': '---\nsource: "x"\n---\nBody\n'
  };
  for (const [name, content] of Object.entries(bad)) writeFileSync(join(squad, name), content);
  backend.reload();
  assert.deepEqual(backend.read().map(item => item.text), ['Fine']);
  assert.deepEqual(backend.notRead.map(item => item.file).sort(), Object.keys(bad).sort());
  for (const item of backend.notRead) assert.equal(typeof item.reason, 'string');
  for (const [name, content] of Object.entries(bad)) assert.equal(readFileSync(join(squad, name), 'utf8'), content, 'nothing rewrites it');
});

test('two files with one text: reload keeps the smaller (time, id) and reports the other (check 8)', t => {
  const { squad, backend } = store(t);
  const early = noteForFile(note('Same   text', { time: 1000 })).note;
  const late = noteForFile(note('same text', { time: 2000 })).note;
  const fl = writeNote(squad, late), fe = writeNote(squad, early);
  const report = backend.reload();
  assert.deepEqual(backend.read().map(item => item.id), [early.id]);
  assert.deepEqual(backend.duplicates.map(item => item.file), [fl]);
  assert.equal(backend.duplicates[0].of, early.id);
  assert.equal(report.duplicates.length, 1);
  assert.ok(fe);
});

test('250 note files are all read and none is deleted by reload (check 7)', t => {
  const { squad, backend } = store(t);
  for (let index = 0; index < 250; index++) writeNote(squad, noteForFile(note(`Note number ${index}`)).note);
  backend.reload();
  assert.equal(backend.read().length, 250);
  assert.equal(files(squad).length, 250);
  assert.deepEqual(backend.notRead, []);
});

// ---- e. FolderBackend: writing

test('add writes one file with open "wx": mkdir recursive, write, close; the file reads back (check 3 at file level)', async t => {
  const calls = [];
  const spy = Object.fromEntries(Object.entries(fs).map(([key, value]) => [key, typeof value === 'function' ? (...args) => { calls.push([key, args[1]]); return value(...args); } : value]));
  const { squad, backend } = store(t, { fs: spy });
  const result = await backend.add(note('Tax rounding is done in cents.', { source: 'MCP client' }));
  assert.deepEqual(files(squad), [noteFileName(result.note)]);
  assert.match(files(squad)[0], nameShape);
  assert.equal(calls.some(([name, arg]) => name === 'openSync' && arg === 'wx'), true);
  assert.equal(calls.some(([name]) => name === 'linkSync'), false);
  assert.equal(calls.some(([name]) => name === 'renameSync'), false, 'add uses no temp file');
  assert.deepEqual(backend.read().map(item => item.text), ['Tax rounding is done in cents.']);
  const text = readFileSync(join(squad, files(squad)[0]), 'utf8');
  assert.match(text, /^---\nid: "[0-9a-f-]{36}"\nsource: "MCP client"\npinned: false\ntime: "/);
  assert.match(text, /\n---\nTax rounding is done in cents\.\n$/);
});

test('add never writes a hostile id into a file name; the old id is kept as `from` only when allowed', async t => {
  const { squad, backend } = store(t);
  let position = 0;
  for (const id of ['../../x', 'a/b', 'con', 'x'.repeat(300), 'x"\nsource: "evil']) await backend.add(note(`Hostile id ${position++}`, { id }));
  for (const name of files(squad)) {
    assert.match(name, nameShape);
    assert.equal(parseNoteFile(readFileSync(join(squad, name), 'utf8')).note !== undefined, true);
  }
  assert.equal(files(squad).length, 5);
  assert.deepEqual(backend.read().map(item => item.from).filter(Boolean), ['con']);
  assert.equal(backend.read().every(item => uuidShaped.test(item.id)), true);
});

test('add onto a name that exists (EEXIST, forced by a stand-in) retries with a new id, at most 3 tries', async t => {
  let refuse = 1;
  const opened = [];
  const standIn = { ...fs, openSync: (path, flags, ...rest) => {
    opened.push(path);
    if (flags === 'wx' && refuse > 0) { refuse--; throw errorWith('EEXIST'); }
    return fs.openSync(path, flags, ...rest);
  } };
  const { squad, backend } = store(t, { fs: standIn });
  const first = await backend.add(note('One', { id: idA }));
  assert.equal(opened.length, 1 + 1);
  assert.notEqual(opened[0], opened[1]);
  assert.notEqual(first.note.id, idA);
  assert.equal(first.note.from, idA);
  assert.deepEqual(files(squad), [noteFileName(first.note)]);

  refuse = 3;
  await assert.rejects(backend.add(note('Two')), /name was taken|try again/i);
  assert.equal(files(squad).length, 1);
});

test('an existing file in the way, with or without front matter, is never overwritten', async t => {
  const { squad, backend } = store(t);
  const incoming = note('Collide', { id: idA });
  const name = noteFileName(noteForFile(incoming).note);
  mkdirSync(squad, { recursive: true });
  writeFileSync(join(squad, name), 'Someone\'s own Markdown file\n');
  const result = await backend.add(incoming);
  assert.equal(readFileSync(join(squad, name), 'utf8'), 'Someone\'s own Markdown file\n');
  assert.notEqual(noteFileName(result.note), name);
  assert.equal(backend.notRead.some(item => item.file === name), true);
  assert.equal(files(squad).length, 2);
});

test('edit changes the fields in place and keeps the file name; clearing a field removes its line', async t => {
  const { squad, backend } = store(t);
  const { note: added } = await backend.add(note('Original text', { repo: 'api', tags: ['a'] }));
  const name = files(squad)[0];
  const edited = await backend.edit(added.id, { text: 'Changed text', pinned: true, repo: undefined, paths: ['src/**'] });
  assert.deepEqual([edited.text, edited.pinned, edited.repo, edited.paths, edited.tags], ['Changed text', true, undefined, ['src/**'], ['a']]);
  assert.deepEqual(files(squad), [name], 'the name never changes, and no *.tmp is left');
  const back = parseNoteFile(readFileSync(join(squad, name), 'utf8')).note;
  assert.deepEqual(back, edited);
  assert.deepEqual(backend.read(), [edited]);
  await assert.rejects(backend.edit(added.id, { source: 'a\u0000b' }), /control/);
  await assert.rejects(backend.edit(added.id, { text: '' }), /1 to 300/);
  await assert.rejects(backend.edit(uuid(), { pinned: true }), /no longer|not found|does not exist/i);
  assert.deepEqual(backend.read(), [edited], 'a refused edit keeps the old note');
});

test('edit keeps unknown keys and `from`, and sees a change a pull made since the last reload', async t => {
  const { squad, backend } = store(t);
  const file = writeNote(squad, { ...noteForFile(note('Pulled note', { id: idA })).note, extra: { owner: 'team' } });
  backend.reload();
  // A pull changes the file after the cache was filled; the edit works on the new content.
  const current = parseNoteFile(readFileSync(join(squad, file), 'utf8')).note;
  writeFileSync(join(squad, file), formatNoteFile({ ...current, tags: ['from-pull'], extra: { owner: 'team', added: true } }));
  utimesSync(join(squad, file), new Date(Date.now() + 5000), new Date(Date.now() + 5000));
  await backend.edit(idA, { pinned: true });
  const back = parseNoteFile(readFileSync(join(squad, file), 'utf8')).note;
  assert.deepEqual([back.pinned, back.tags, back.extra], [true, ['from-pull'], { owner: 'team', added: true }]);
});

test('two edits of different fields of one note both land', async t => {
  const { backend } = store(t);
  const { note: added } = await backend.add(note('Two edits'));
  await Promise.all([backend.edit(added.id, { pinned: true }), backend.edit(added.id, { tags: ['x'] })]);
  backend.reload();
  const [now] = backend.read();
  assert.deepEqual([now.pinned, now.tags], [true, ['x']]);
});

test('edit on a rename that fails with EPERM twice then succeeds lands, after waits of 50 then 100 ms (check 8)', async t => {
  let failures = 2;
  const waits = [];
  const standIn = { ...fs, renameSync: (from, to) => { if (failures > 0) { failures--; throw errorWith(failures % 2 ? 'EPERM' : 'EBUSY'); } return fs.renameSync(from, to); } };
  const { squad, backend } = store(t, { fs: standIn, wait: async ms => { waits.push(ms); } });
  const { note: added } = await backend.add(note('Busy file'));
  const edited = await backend.edit(added.id, { pinned: true });
  assert.equal(edited.pinned, true);
  assert.deepEqual(waits, [50, 100]);
  assert.equal(parseNoteFile(readFileSync(join(squad, files(squad)[0]), 'utf8')).note.pinned, true);
  assert.equal(files(squad).length, 1, 'no *.tmp is left');
});

test('edit that fails 3 times throws the "changed by someone else" message and leaves the old file intact', async t => {
  const standIn = { ...fs, renameSync: () => { throw errorWith('EPERM'); } };
  const { squad, backend } = store(t, { fs: standIn, wait: async () => {} });
  const { note: added } = await backend.add(note('Stuck file'));
  const name = files(squad)[0];
  const before = readFileSync(join(squad, name), 'utf8');
  await assert.rejects(backend.edit(added.id, { pinned: true }), { message: changedByOther });
  assert.equal(readFileSync(join(squad, name), 'utf8'), before);
  assert.deepEqual(files(squad), [name]);
});

test('edit that loses the race to a changed file reads again and reapplies; after 3 losses it gives up', async t => {
  let changes = 1;
  let target;
  // Each time the temp file was written, someone else changes the original, once or always.
  const standIn = { ...fs, openSync: (path, flags, ...rest) => {
    const fd = fs.openSync(path, flags, ...rest);
    if (path.endsWith('.tmp') && changes > 0 && target) {
      changes--;
      const current = fs.readFileSync(target, 'utf8');
      fs.writeFileSync(target, current.replace('pinned: false', 'pinned: false') + '');
      const later = new Date(Date.now() + 10_000 + changes * 1000);
      fs.utimesSync(target, later, later);
    }
    return fd;
  } };
  const { squad, backend } = store(t, { fs: standIn, wait: async () => {} });
  const { note: added } = await backend.add(note('Racing note'));
  target = join(squad, files(squad)[0]);
  const edited = await backend.edit(added.id, { pinned: true });
  assert.equal(edited.pinned, true);
  assert.deepEqual(files(squad).length, 1);

  changes = 3;
  const before = readFileSync(target, 'utf8');
  await assert.rejects(backend.edit(added.id, { tags: ['late'] }), { message: changedByOther });
  assert.equal(readFileSync(target, 'utf8'), before);
  assert.equal(files(squad).length, 1, 'the temp files of the lost tries are removed');
});

test('edit never overwrites a file without xDev front matter', async t => {
  const { squad, backend } = store(t);
  const { note: added } = await backend.add(note('Soon replaced'));
  const target = join(squad, files(squad)[0]);
  writeFileSync(target, 'Someone replaced this with plain Markdown\n');
  await assert.rejects(backend.edit(added.id, { pinned: true }), /not a memory note/);
  assert.equal(readFileSync(target, 'utf8'), 'Someone replaced this with plain Markdown\n');
});

test('remove deletes the file; a file already gone is success', async t => {
  const { squad, backend } = store(t);
  const { note: a } = await backend.add(note('To remove'));
  const { note: b } = await backend.add(note('To lose first'));
  assert.equal(await backend.remove(a.id), true);
  assert.deepEqual(backend.read().map(item => item.id), [b.id]);
  unlinkSync(join(squad, noteFileName(b)));
  assert.equal(await backend.remove(b.id), true, 'gone already is success');
  assert.deepEqual(backend.read(), []);
  assert.equal(await backend.remove(uuid()), false, 'an id that is not there');
  assert.deepEqual(files(squad), []);
});

test('a stale *.tmp is ignored by reload and deleted by the next write; a fresh one is left alone', async t => {
  const { squad, backend } = store(t);
  await backend.add(note('First'));
  const stale = join(squad, 'old-12345678.md.deadbeef.tmp'), fresh = join(squad, 'new-12345678.md.cafebabe.tmp');
  writeFileSync(stale, 'half');
  writeFileSync(fresh, 'half');
  const old = new Date(Date.now() - 10 * 60_000);
  utimesSync(stale, old, old);
  backend.reload();
  assert.equal(backend.read().length, 1);
  assert.equal(backend.notRead.length, 0);
  await backend.add(note('Second'));
  assert.equal(fs.existsSync(stale), false);
  assert.equal(fs.existsSync(fresh), true, 'a temp file of a writer that is working now is not touched');
});

test('the next write removes the duplicate that reload reported (check 8)', async t => {
  const { squad, backend } = store(t);
  const early = noteForFile(note('Doubled', { time: 1000 })).note, late = noteForFile(note('doubled', { time: 2000 })).note;
  writeNote(squad, early);
  const lateFile = writeNote(squad, late);
  backend.reload();
  assert.equal(backend.duplicates.length, 1);
  await backend.add(note('Something else'));
  assert.equal(fs.existsSync(join(squad, lateFile)), false);
  assert.deepEqual(backend.read().map(item => item.text).sort(), ['Doubled', 'Something else']);
  assert.deepEqual(backend.duplicates, []);
});

test('two adds in parallel with different texts give two files (check 8)', async t => {
  const { squad, backend } = store(t);
  await Promise.all([backend.add(note('Parallel one')), backend.add(note('Parallel two'))]);
  assert.equal(files(squad).length, 2);
  assert.equal(new FolderBackend(squad).read().length, 2);
});

test('prune(200): with 200 notes (3 pinned) and one more, the oldest unpinned file goes; reload never prunes (check 7)', async t => {
  const { squad, backend } = store(t);
  for (let index = 0; index < 200; index++) writeNote(squad, noteForFile(note(`Note ${index}`, { time: 10_000 + index, pinned: index < 3 })).note);
  backend.reload();
  assert.equal(backend.prune(200), 0, 'at the limit nothing goes');
  const added = await backend.add(note('The 201st', { time: 50_000 }));
  assert.equal(files(squad).length, 201);
  assert.equal(backend.prune(200), 1);
  const left = backend.read();
  assert.equal(left.length, 200);
  assert.equal(files(squad).length, 200);
  assert.equal(left.some(item => item.text === 'Note 3'), false, 'the oldest unpinned note is the one that went');
  assert.equal(left.filter(item => item.pinned).length, 3, 'pinned notes all stay, the oldest of them included');
  assert.equal(left.some(item => item.id === added.note.id), true);
  assert.equal(new FolderBackend(squad).read().length, 200);

  // A pull of more than 200 files is read whole; only prune deletes.
  for (let index = 0; index < 30; index++) writeNote(squad, noteForFile(note(`Pulled ${index}`, { time: 1 + index })).note);
  backend.reload();
  assert.equal(backend.read().length, 230);
  assert.equal(files(squad).length, 230);
  assert.equal(backend.prune(200), 30);
  assert.equal(files(squad).length, 200);
});

// ---- f. two processes

const child = `
const { FolderBackend } = require(process.argv[1]);
const [ , , folder, who, other ] = process.argv;
(async () => {
  const backend = new FolderBackend(folder);
  for (let index = 0; index < 25; index++) {
    await backend.add({ id: require('node:crypto').randomUUID(), text: who + ' note ' + index, source: 'writer ' + who, pinned: false, time: 1700000000000 + index });
  }
  const deadline = Date.now() + 40000;
  let theirs = [];
  while (Date.now() < deadline) {
    backend.reload();
    theirs = backend.read().filter(note => note.text.startsWith(other + ' note '));
    if (theirs.length === 25) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  if (theirs.length !== 25) { console.error('did not see 25 notes of ' + other + ', saw ' + theirs.length); process.exit(2); }
  for (const item of theirs.slice(0, 5)) await backend.edit(item.id, { source: 'edited by ' + who, pinned: true, tags: ['by-' + who] });
})().catch(error => { console.error(error && error.stack || String(error)); process.exit(1); });
`;

test('two processes, each adding 25 notes and editing 5 of the other\'s, leave 50 valid files and no *.tmp (check 8)', async t => {
  const root = temp(t), squad = join(root, 'squad');
  const dist = join(__dirname, '..', 'dist', 'memory-folder.js');
  const run = who => new Promise(resolve => {
    execFile(process.execPath, ['-e', child, dist, squad, who, who === 'A' ? 'B' : 'A'], { timeout: 60_000 }, (error, stdout, stderr) => resolve({ who, code: error ? error.code ?? 1 : 0, stderr }));
  });
  const results = await Promise.all([run('A'), run('B')]);
  for (const result of results) assert.equal(result.code, 0, `${result.who}: ${result.stderr}`);

  const names = files(squad);
  assert.equal(names.length, 50, names.join());
  assert.equal(names.filter(name => name.endsWith('.tmp')).length, 0);
  const parsed = names.map(name => parseNoteFile(readFileSync(join(squad, name), 'utf8')));
  for (const item of parsed) assert.equal(item.reason, undefined, item.reason);
  const notes = parsed.map(item => item.note);
  assert.equal(new Set(notes.map(item => item.id)).size, 50);
  for (const who of ['A', 'B']) {
    const edited = notes.filter(item => item.text.startsWith(`${who} note `) && item.pinned);
    assert.equal(edited.length, 5, `${who}'s notes edited by the other writer`);
    for (const item of edited) {
      const editor = who === 'A' ? 'B' : 'A';
      assert.equal(item.source, `edited by ${editor}`);
      assert.deepEqual(item.tags, [`by-${editor}`]);
    }
    const untouched = notes.filter(item => item.text.startsWith(`${who} note `) && !item.pinned);
    assert.equal(untouched.length, 20);
    for (const item of untouched) assert.equal(item.source, `writer ${who}`);
  }
  const reader = new FolderBackend(squad);
  assert.equal(reader.read().length, 50);
  assert.deepEqual(reader.notRead, []);
  assert.deepEqual(reader.duplicates, []);
});

// ---- g. SquadMemory over the folder: the folder is the store, and the filter runs on every write

const storageKey = 'squadMemory.v1';
const accountId = 'claude:3f2a9c1e-7b44-4d0e-9a51-0c6d1e8f2b77';

/** A stand-in Memento, as in test/squad-memory-run.test.cjs. */
function memento() {
  const values = new Map();
  return { values, get: key => values.get(key), update: async (key, value) => { values.set(key, value); } };
}

/** A SquadMemory whose folder is <temp>/docs/memory; `asked` counts the calls of the account list. */
function folderMemory(t, { names = [], resolution } = {}) {
  const root = temp(t);
  const folder = join(root, 'docs', 'memory');
  const storage = memento();
  const asked = { count: 0 };
  const memory = new SquadMemory(storage, {
    folder: () => resolution ?? { status: 'ok', folder, relative: 'docs/memory' },
    accountNames: async () => { asked.count++; return names; }
  });
  return { root, folder, squad: join(folder, 'squad'), storage, memory, asked };
}

test('with no folder (no options, or off) the filter and the account list are never used (check 1)', async t => {
  for (const withOptions of [false, true]) {
    const root = temp(t);
    const asked = { count: 0 };
    const storage = memento();
    const memory = withOptions
      ? new SquadMemory(storage, { folder: () => ({ status: 'off' }), accountNames: async () => { asked.count++; return ['jo']; } })
      : new SquadMemory(storage);
    const first = memory.add(['see jo@corp.com'], 'MCP client');
    assert.ok(first instanceof Promise);
    assert.equal(await first, 1);
    assert.equal(await memory.add(['C:/Users/someone/x'], 'MCP client'), 1);
    assert.equal(storage.values.get(storageKey).length, 2);
    assert.deepEqual(memory.read().map(item => item.text).sort(), ['C:/Users/someone/x', 'see jo@corp.com']);

    const [{ id }] = memory.read();
    await memory.edit(id, { text: 'now jo@corp.com and /home/jo/x', repo: 'C:/Users/someone/app', tags: ['jo@corp.com'] });
    const refused = [];
    assert.equal(await memory.merge([{ id: 'm1', text: 'mail jo@corp.com' }, { id: 'm2', text: 'read /etc/hosts' }], reason => refused.push(reason)), 2);
    assert.deepEqual(refused, []);
    assert.deepEqual(await memory.addChecked(['and jo@corp.com again'], 'MCP client'), { added: 1, refused: [], pruned: 0 });
    await memory.reload();
    assert.deepEqual(memory.listing(), { notes: memory.read(), refused: [], notRead: [], duplicates: [] });
    assert.equal(memory.read().length, 5);
    assert.equal(storage.values.get(storageKey).length, 5);
    assert.equal(asked.count, 0, 'the account list is not asked');
    assert.deepEqual(readdirSync(root), [], 'no file is created');
  }
});

test('a refused resolution is no folder: the Memento is used and nothing is filtered (check 1)', async t => {
  const { root, storage, memory, asked } = folderMemory(t, { resolution: { status: 'refused', reason: 'it is a symbolic link' } });
  assert.equal(await memory.add(['see jo@corp.com'], 'Implement'), 1);
  assert.equal(storage.values.get(storageKey).length, 1);
  assert.equal(memory.read().length, 1);
  assert.deepEqual(readdirSync(root), []);
  assert.equal(asked.count, 0);
});

test('with a folder, add writes one file under squad, read() returns it and the Memento is unchanged (check 3)', async t => {
  const { squad, storage, memory } = folderMemory(t);
  assert.equal(await memory.add(['Tax rounding is done in cents.'], 'MCP client'), 1);
  assert.deepEqual(readdirSync(squad).length, 1);
  assert.match(readdirSync(squad)[0], /^tax-rounding-is-done-in-cents-[0-9a-f]{8}\.md$/);
  const content = readFileSync(join(squad, readdirSync(squad)[0]), 'utf8');
  assert.match(content, /^---\nid: "[0-9a-f-]{36}"\nsource: "MCP client"\npinned: false\ntime: "/);
  assert.match(content, /\n---\nTax rounding is done in cents\.\n$/);
  const [item] = memory.read();
  assert.deepEqual(Object.keys(item).sort(), ['id', 'pinned', 'source', 'text', 'time']);
  assert.equal(item.text, 'Tax rounding is done in cents.');
  assert.match(item.id, uuidShaped);
  assert.equal(storage.values.has(storageKey), false, 'the Memento is unchanged');
  assert.deepEqual(memory.context(), ['Tax rounding is done in cents.']);

  // The same text again, in other words of whitespace and case, is not added twice; scope goes into the file.
  assert.equal(await memory.add(['  tax rounding   is done in CENTS. '], 'MCP client'), 0);
  assert.equal(await memory.add(['Billing lives in the api.'], 'Implement', { repo: 'api', files: ['src/billing/tax.ts'] }), 1);
  const scoped = memory.read().find(note => note.text === 'Billing lives in the api.');
  assert.deepEqual([scoped.repo, scoped.paths], ['api', ['src/billing/**']]);
  assert.equal(readdirSync(squad).length, 2);
  // A fresh SquadMemory over the same folder (another window) reads the same notes.
  const other = new SquadMemory(memento(), { folder: () => ({ status: 'ok', folder: join(squad, '..'), relative: 'docs/memory' }) });
  assert.equal(other.read().length, 2);
});

test('addChecked refuses a text with an email address, a path or an account name, says why, and writes nothing (check 4)', async t => {
  const { squad, memory, asked } = folderMemory(t, { names: ['Duy Work', accountId] });
  const cases = [
    ['see C:/Users/someone/app/x.ts', /an absolute Windows path/, ['someone', 'C:/Users', 'x.ts']],
    ['see jo@corp.com', /an email address/, ['jo@corp', 'corp.com']],
    ['see /home/jo/app', /a home folder path/, ['/home/jo', 'jo/app']],
    ['config is in ~/.claude', /a home folder path/, ['.claude']],
    ['read /etc/hosts', /a path to a system folder/, ['hosts', '/etc']],
    ['share is \\\\srv\\share\\x', /an absolute Windows path/, ['srv', 'share']],
    ['ask Duy Work about it', /the name of an account on this machine/, ['Duy Work']],
    [`use ${accountId} for it`, /the name of an account on this machine/, ['3f2a9c1e', 'claude:']]
  ];
  for (const [text, kind, secrets] of cases) {
    const result = await memory.addChecked([text], 'MCP client');
    assert.equal(result.added, 0, text);
    assert.equal(result.pruned, 0);
    assert.equal(result.refused.length, 1, text);
    const [{ reason }] = result.refused;
    assert.match(reason, kind, text);
    assert.match(reason, /character \d+/, text);
    for (const secret of secrets) assert.equal(reason.includes(secret), false, `${text}: ${secret} is in the reason`);
    assert.equal(await memory.add([text], 'MCP client'), 0, 'add resolves to the number added');
  }
  assert.equal(fs.existsSync(squad), false, 'no file, no folder');
  assert.deepEqual(memory.read(), []);
  assert.ok(asked.count > 0);

  // Five at once: the good one is written, the others are each refused.
  const mixed = await memory.addChecked(['Fine note one.', 'mail jo@corp.com', 'Fine note two.', 'see /home/jo/app'], 'Implement');
  assert.equal(mixed.added, 2);
  assert.equal(mixed.refused.length, 2);
  assert.equal(readdirSync(squad).length, 2);

  // Not refused.
  for (const text of ['user@example.com', 'git@github.com:owner/repo', '@types/node', 'src/billing/**', '<home>/x', '2>/dev/null']) {
    const result = await memory.addChecked([`Use ${text} here`], 'MCP client');
    assert.deepEqual([result.added, result.refused.length], [1, 0], text);
  }
  assert.equal(readdirSync(squad).length, 8);
});

test('the source, the repository and the paths of a note are filtered too (check 4)', async t => {
  const { squad, memory } = folderMemory(t, { names: ['Duy Work'] });
  const bad = [
    await memory.addChecked(['A clean text.'], 'jo@corp.com'),
    await memory.addChecked(['A clean text.'], 'Implement', { repo: 'jo@corp.com' }),
    await memory.addChecked(['A clean text.'], 'Implement', { repo: 'Duy Work' }),
    await memory.addChecked(['A clean text.'], 'Implement', { files: ['src/Duy Work/x.ts'] })
  ];
  for (const result of bad) assert.deepEqual([result.added, result.refused.length], [0, 1]);
  assert.equal(fs.existsSync(squad), false);
});

test('edit with a bad text throws the refusal and keeps the old text; repo, paths and tags are filtered too (check 5)', async t => {
  const { squad, memory } = folderMemory(t, { names: ['Duy Work'] });
  await memory.add(['Original text of the note.'], 'Implement');
  const [{ id }] = memory.read();
  const file = join(squad, readdirSync(squad)[0]);
  const before = readFileSync(file, 'utf8');
  const refusal = text => memoryRefusal(checkMemoryText(text, { accountNames: ['Duy Work'] }));

  await assert.rejects(memory.edit(id, { text: 'see jo@corp.com' }), { message: refusal('see jo@corp.com') });
  for (const input of [{ text: 'Duy Work knows' }, { repo: 'jo@corp.com' }, { paths: ['src/Duy Work/**'] }, { tags: ['jo@corp.com'] }, { text: 'see C:\\Users\\jo\\x' }]) {
    await assert.rejects(memory.edit(id, input), /^Error: This memory note was not saved: it contains .* \(character \d+\)/, JSON.stringify(input));
  }
  assert.equal(readFileSync(file, 'utf8'), before, 'the file keeps the old text');
  assert.equal(memory.read()[0].text, 'Original text of the note.');
  // The limits of today still apply.
  await assert.rejects(memory.edit(id, { text: '' }), /1 to 300/);
  await assert.rejects(memory.edit(id, { paths: ['/abs/path'] }), /inside the repository/);

  await memory.edit(id, { text: 'Reworded without names.', pinned: true, tags: ['tax'], repo: 'api' });
  assert.deepEqual(readdirSync(squad), [file.split(/[\\/]/).pop()], 'the file keeps its name');
  const [now] = memory.read();
  assert.deepEqual([now.text, now.pinned, now.tags, now.repo], ['Reworded without names.', true, ['tax'], 'api']);
  await memory.edit(id, { repo: '', tags: [] });
  assert.deepEqual([memory.read()[0].repo, memory.read()[0].tags], [undefined, undefined]);
  await assert.rejects(memory.edit(idA, { pinned: true }), /no longer/);
});

test('merge writes the good note, calls onRefused once for the bad one, and matches an old id by `from` (checks 5, 11)', async t => {
  const { squad, memory } = folderMemory(t, { names: ['Duy Work'] });
  const reasons = [];
  const added = await memory.merge([
    { id: 'lib-1', text: 'Good note about cents.', source: 'Library', time: 1700000000000, pinned: true, repo: 'api', tags: ['tax'] },
    { id: 'lib-2', text: 'Mail jo@corp.com about it.' },
    { text: 'no id, skipped' },
    'junk'
  ], reason => reasons.push(reason));
  assert.equal(added, 1);
  assert.equal(reasons.length, 1);
  assert.match(reasons[0], /an email address/);
  assert.equal(reasons[0].includes('jo@corp'), false);
  assert.equal(readdirSync(squad).length, 1);
  const [item] = memory.read();
  assert.match(item.id, uuidShaped, 'a non-UUID id is replaced');
  assert.deepEqual([item.text, item.source, item.pinned, item.time, item.repo, item.tags], ['Good note about cents.', 'Library', true, 1700000000000, 'api', ['tax']]);
  assert.equal('from' in item, false, 'read() has the old shape');
  assert.match(readFileSync(join(squad, readdirSync(squad)[0]), 'utf8'), /\nfrom: "lib-1"\n/);

  // The sync sends the same id again, with another text: matched by `from`, nothing added.
  assert.equal(await memory.merge([{ id: 'lib-1', text: 'Another text entirely.' }]), 0);
  assert.equal(readdirSync(squad).length, 1);
  // By the new id, by the text, and with no callback given.
  assert.equal(await memory.merge([{ id: item.id, text: 'Other words.' }, { id: 'lib-9', text: '  good NOTE about   cents.' }, { id: 'lib-3', text: 'Duy Work again' }]), 0);
  assert.equal(readdirSync(squad).length, 1);
  // A UUID-shaped id is kept; sent again it is not added twice; a pin from the incoming copy is kept.
  assert.equal(await memory.merge([{ id: idA, text: 'A note with a UUID.', pinned: false }]), 1);
  assert.equal(memory.read().find(note => note.id === idA).pinned, false);
  assert.equal(await memory.merge([{ id: idA, text: 'A note with a UUID.', pinned: true }]), 0);
  assert.equal(memory.read().find(note => note.id === idA).pinned, true);
});

test('a hand-written file whose text holds an account name is left out of read() and context(), listed as refused, and can be removed (check 12)', async t => {
  const { squad, memory } = folderMemory(t, { names: ['Duy Work'] });
  const named = noteForFile(note('Ask Duy Work about the rounding.', { time: 1700000000500 })).note;
  const mail = noteForFile(note('Mail jo@corp.com for the key.', { time: 1700000000400 })).note;
  const clean = noteForFile(note('Tax rounding is done in cents.', { time: 1700000000300 })).note;
  for (const item of [named, mail, clean]) writeNote(squad, item);
  await memory.reload();
  assert.deepEqual(memory.read().map(item => item.text), ['Tax rounding is done in cents.']);
  assert.deepEqual(memory.context(), ['Tax rounding is done in cents.']);
  assert.deepEqual(memory.context({ role: 'Implement' }), ['Tax rounding is done in cents.']);
  const listing = memory.listing();
  assert.deepEqual(listing.notes.map(item => item.id), [clean.id]);
  assert.deepEqual(listing.refused.map(item => item.note.id).sort(), [named.id, mail.id].sort());
  assert.match(listing.refused.find(item => item.note.id === named.id).reason, /the name of an account on this machine/);
  assert.match(listing.refused.find(item => item.note.id === mail.id).reason, /an email address/);
  assert.equal(listing.refused.some(item => item.reason.includes('Duy Work') || item.reason.includes('jo@corp')), false);
  assert.deepEqual([listing.notRead, listing.duplicates], [[], []]);
  // xDev does not rewrite it.
  assert.equal(readdirSync(squad).length, 3);
  assert.equal(readFileSync(join(squad, noteFileName(named)), 'utf8'), formatNoteFile(named));

  await memory.remove(named.id);
  assert.equal(fs.existsSync(join(squad, noteFileName(named))), false);
  assert.deepEqual(memory.listing().refused.map(item => item.note.id), [mail.id]);
  // A person who edits the file to a clean text gets the note back at the next reload.
  writeNote(squad, { ...mail, text: 'Mail the owner for the key.' }, noteFileName(mail));
  utimesSync(join(squad, noteFileName(mail)), new Date(Date.now() + 5000), new Date(Date.now() + 5000));
  await memory.reload();
  assert.equal(memory.read().length, 2);
  assert.deepEqual(memory.listing().refused, []);
});

test('listing reports the files that are not notes and the duplicates; reload() picks up a pull', async t => {
  const { squad, memory } = folderMemory(t);
  const first = noteForFile(note('First note', { time: 1000 })).note;
  writeNote(squad, first);
  writeFileSync(join(squad, 'plain-12345678.md'), 'Just Markdown\n');
  writeNote(squad, noteForFile(note('first   NOTE', { time: 2000 })).note);
  await memory.reload();
  const listing = memory.listing();
  assert.deepEqual(listing.notes.map(item => item.id), [first.id]);
  assert.deepEqual(listing.notRead.map(item => item.file), ['plain-12345678.md']);
  assert.equal(listing.duplicates.length, 1);
  writeNote(squad, noteForFile(note('Second note', { time: 3000 })).note);
  assert.equal(memory.read().length, 1, 'read() is the cache of the last reload');
  await memory.reload();
  assert.deepEqual(memory.read().map(item => item.text), ['Second note', 'First note']);
});

test('remove deletes the file, and a removal of an unknown id is no error', async t => {
  const { squad, memory } = folderMemory(t);
  await memory.add(['To be removed.'], 'Implement');
  const [{ id }] = memory.read();
  assert.equal(await memory.remove(id), 0);
  assert.equal(await memory.remove(idA), 0);
  assert.equal(await memory.remove(42), 0);
  assert.deepEqual(readdirSync(squad), []);
  assert.deepEqual(memory.read(), []);
});

test('an add over 200 prunes the oldest unpinned files and says how many (rollout part 3)', async t => {
  const { squad, memory } = folderMemory(t);
  for (let index = 0; index < 200; index++) writeNote(squad, noteForFile(note(`Note ${index}`, { time: 10_000 + index, pinned: index < 3 })).note);
  await memory.reload();
  assert.equal(memory.read().length, 200);
  const result = await memory.addChecked(['The 201st note.'], 'Implement');
  assert.deepEqual([result.added, result.refused, result.pruned], [1, [], 1]);
  assert.equal(readdirSync(squad).length, 200);
  const texts = memory.read().map(item => item.text);
  assert.equal(texts.includes('The 201st note.'), true);
  assert.equal(texts.includes('Note 3'), false, 'the oldest unpinned note went');
  assert.equal(texts.includes('Note 0'), true, 'a pinned note stays');
  // Still at the limit, so the next add prunes the next oldest.
  const again = await memory.addChecked(['One more note.'], 'Implement');
  assert.equal(again.pruned, 1);
});

// ---- h. the callers: a step, the Lead turn, the MCP tools (rollout part 3, checks 4, 5 and 12)

const Module = require('node:module');
const { setImmediate: tick } = require('node:timers/promises');
const { Accounts } = require('../dist/accounts.js');
const { SquadChat } = require('../dist/squad-chat.js');
const { SquadStore } = require('../dist/squad.js');

const roleNames = ['Lead', 'Implement', 'Review', 'Tests'];
const report = output => JSON.stringify({ type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.1, num_turns: 2, structured_output: output });

async function settle(chat) {
  const end = Date.now() + 2_000;
  while (chat.snapshot().busy) {
    assert.ok(Date.now() < end, 'Chat did not settle');
    await tick();
  }
}

/** A SquadChat whose memory is the folder <temp>/docs/memory; `respond(request)` is a worker's or Lead's JSON output. */
function chatOver(t, respond, { names = [] } = {}) {
  const root = temp(t);
  const folder = join(root, 'docs', 'memory');
  const storage = memento();
  const secrets = new Map();
  const accounts = new Accounts({ get: async key => secrets.get(key), store: async (key, value) => secrets.set(key, value) });
  const squad = new SquadStore(storage);
  const profiles = roleNames.map((role, index) => ({ provider: 'claude', name: `${role} account`, configDir: `/profiles/claude/0000000${index}-0000-0000-0000-000000000000` }));
  const requests = [];
  const host = {
    profiles: async () => profiles, executable: async () => '/bin/claude', folder: () => '/repo',
    settings: () => ({ budgetUsd: 1, allowedCommands: ['npm test'], timeoutMs: 60_000 }),
    run: async request => { requests.push(request); return report(respond(request)); },
    worktrees: {
      async create(repo, id) { return { repo, path: `${repo}/.wt/${id.slice(0, 8)}`, branch: `xdev/squad/${id.slice(0, 8)}`, base: 'base0' }; },
      async commit() { return { commit: 'c0ffee', stat: ' a.ts | 2 +-', files: 1 }; },
      async remove() {}, async changedFiles() { return ['src/a.ts']; }, async changes() { return []; }, async discard() {}
    },
    prepare: async () => {}
  };
  const chat = new SquadChat(storage, accounts, squad, () => {}, host, undefined, {
    folder: () => ({ status: 'ok', folder, relative: 'docs/memory' }), accountNames: async () => names
  });
  const seats = async () => {
    for (const [index, role] of roleNames.entries()) await squad.save(role, { account: `claude:0000000${index}-0000-0000-0000-000000000000`, brief: '', status: 'Ready', blocker: '' });
  };
  return { chat, requests, squadFolder: join(folder, 'squad'), storage, seats, accounts, profiles };
}

/** Writes a note file as a pull would, with no call to the memory. */
function pulledNote(squadFolder, text, time) {
  mkdirSync(squadFolder, { recursive: true });
  const item = noteForFile(note(text, { time })).note;
  writeFileSync(join(squadFolder, noteFileName(item)), formatNoteFile(item));
  return item;
}

test('a step\'s note with an absolute Windows path is dropped with one chat line, the others are saved, and the step is not failed (check 5)', async t => {
  const { chat, requests, squadFolder, storage, seats } = chatOver(t, request => request.mode === 'plan'
    ? { reply: 'Plan', tasks: [{ role: 'Implement', brief: 'Do the work' }] }
    : { status: 'done', summary: 'Implement done', files_changed: [], tests: '', memory: ['ok note', 'see C:/Users/someone/x'] });
  await seats();
  // A note a teammate's pull brought, with no xDev call since the chat was made: the step must get it.
  pulledNote(squadFolder, 'Pulled before the step', 1700000000999);

  await chat.send('Work');
  await settle(chat);
  await (await chat.approve(chat.snapshot().plan.id)).finished;
  const [run] = chat.snapshot().runs;
  await (await chat.runStep(run.id)).finished;

  const work = requests.find(request => request.mode !== 'plan');
  assert.deepEqual(JSON.parse(work.prompt).memory, ['Pulled before the step'], 'the folder is read again before the step');
  assert.equal(chat.snapshot().runs[0].steps[0].status, 'done');
  assert.deepEqual(chat.memory.read().map(item => item.text).sort(), ['Pulled before the step', 'ok note']);
  assert.equal(readdirSync(squadFolder).length, 2, 'one file for the pulled note and one for the saved one');
  assert.equal(storage.values.has(storageKey), false, 'the Memento is not written');
  const lines = chat.snapshot().entries.filter(entry => /memory note/.test(entry.text) && entry.author === 'Squad');
  assert.deepEqual(lines.map(entry => entry.text), ['1 memory note was not saved: it contains an absolute Windows path']);
  assert.equal(lines[0].text.includes('Users'), false);
  assert.equal(lines[0].text.includes('someone'), false);
});

test('a Lead turn reads the folder again before it picks the notes', async t => {
  const { chat, requests, squadFolder, seats } = chatOver(t, () => ({ reply: 'Hello', tasks: [] }));
  await seats();
  pulledNote(squadFolder, 'Pulled before Lead', 1700000000999);
  await chat.send('Hi');
  await settle(chat);
  assert.deepEqual(JSON.parse(requests[0].prompt).memory, ['Pulled before Lead']);
});

function mcpCaller(t, setup) {
  const originalLoad = Module._load;
  const vscode = { window: { showWarningMessage: async () => undefined } };
  t.mock.method(Module, '_load', function (name, ...args) {
    return name === 'vscode' ? vscode : originalLoad.call(this, name, ...args);
  });
  const { xdevMcpTools } = require('../dist/mcp.js');
  const signal = new AbortController().signal;
  const host = { level: () => 'read', squadLevel: () => 'run', confirm: async () => true };
  const tools = xdevMcpTools(setup.chat, setup.accounts, { list: async () => setup.profiles }, host);
  return async (name, args = {}) => {
    const tool = tools.find(candidate => candidate.name === `xdev_${name}`);
    assert.ok(tool, `xdev_${name} is not offered`);
    return JSON.parse(JSON.stringify(await tool.run(args, signal)));
  };
}

test('xdev_memory_add refuses an email address with the reason; xdev_memory_edit does too; a clean note is a file (checks 3 and 4)', async t => {
  const setup = chatOver(t, () => ({}));
  const call = mcpCaller(t, setup);
  await assert.rejects(call('memory_add', { text: 'Ask jo@corp.com for the key.' }), error => {
    assert.match(error.message, /This memory note was not saved: it contains an email address \(character 5\)/);
    assert.equal(error.message.includes('jo@corp'), false);
    return true;
  });
  assert.equal(fs.existsSync(setup.squadFolder), false, 'a refused note creates nothing');
  await call('memory_add', { text: 'Tax rounding is done in cents.' });
  assert.equal(readdirSync(setup.squadFolder).length, 1);
  const [added] = (await call('memory_list')).notes;
  assert.equal(added.by, 'MCP client');
  await assert.rejects(call('memory_edit', { id: added.id, text: 'Now see C:/Users/someone/app' }), /an absolute Windows path/);
  assert.deepEqual((await call('memory_list')).notes.map(item => item.text), ['Tax rounding is done in cents.']);
  // A duplicate is still the old error.
  await assert.rejects(call('memory_add', { text: 'Tax rounding is done in cents.' }), /Enter a new memory note/);
});

test('xdev_memory_list shows a refused file with refused: true and the reason, and reads a file a pull brought (check 12)', async t => {
  const setup = chatOver(t, () => ({}), { names: ['Duy Work'] });
  const call = mcpCaller(t, setup);
  const named = pulledNote(setup.squadFolder, 'Ask Duy Work about the rounding.', 1700000000500);
  const clean = pulledNote(setup.squadFolder, 'Tax rounding is done in cents.', 1700000000300);
  const listed = await call('memory_list');
  assert.deepEqual(listed.notes.map(item => item.id).sort(), [named.id, clean.id].sort());
  const refused = listed.notes.find(item => item.id === named.id);
  assert.equal(refused.refused, true);
  assert.match(refused.reason, /the name of an account on this machine/);
  assert.equal(refused.reason.includes('Duy Work'), false);
  assert.equal('refused' in listed.notes.find(item => item.id === clean.id), false);
  // A refused file is not given to a step.
  assert.deepEqual(setup.chat.memoryFor({ role: 'Implement' }), ['Tax rounding is done in cents.']);
});

test('with no folder the MCP tools still accept an email address, as of old (check 1)', async t => {
  const storage = memento();
  const secrets = new Map();
  const accounts = new Accounts({ get: async key => secrets.get(key), store: async (key, value) => secrets.set(key, value) });
  const chat = new SquadChat(storage, accounts, new SquadStore(storage), () => {}, undefined);
  const call = mcpCaller(t, { chat, accounts, profiles: [] });
  await call('memory_add', { text: 'Ask jo@corp.com for the key.' });
  const [item] = (await call('memory_list')).notes;
  assert.equal('refused' in item, false);
  assert.equal(storage.values.get(storageKey).length, 1);
});

// ---- i. review fixes

const { prunedLine, debounced } = require('../dist/squad-memory.js');

/** 200 note files, the oldest unpinned first to go, so the next add prunes one. */
function fullFolder(squadFolder) {
  for (let index = 0; index < 200; index++) pulledNote(squadFolder, `Old note ${index}`, 1000 + index);
}

test('prunedLine says how many old notes were removed to stay within 200', () => {
  assert.equal(prunedLine(0), undefined);
  assert.equal(prunedLine(1), '1 old note was removed to stay within 200');
  assert.equal(prunedLine(3), '3 old notes were removed to stay within 200');
});

test('a step that goes over 200 notes gets one chat line about the removed old note (review 1)', async t => {
  const { chat, squadFolder, seats } = chatOver(t, request => request.mode === 'plan'
    ? { reply: 'Plan', tasks: [{ role: 'Implement', brief: 'Do the work' }] }
    : { status: 'done', summary: 'Implement done', files_changed: [], tests: '', memory: ['A new fact'] });
  await seats();
  fullFolder(squadFolder);
  await chat.send('Work');
  await settle(chat);
  await (await chat.approve(chat.snapshot().plan.id)).finished;
  await (await chat.runStep(chat.snapshot().runs[0].id)).finished;
  const lines = chat.snapshot().entries.filter(entry => entry.author === 'Squad' && /old note/.test(entry.text));
  assert.deepEqual(lines.map(entry => entry.text), ['1 old note was removed to stay within 200']);
  assert.equal(readdirSync(squadFolder).length, 200);
});

test('xdev_memory_add says how many old notes were removed (review 1)', async t => {
  const setup = chatOver(t, () => ({}));
  const call = mcpCaller(t, setup);
  fullFolder(setup.squadFolder);
  const result = await call('memory_add', { text: 'One more fact.' });
  assert.equal(result.removed, 1);
  assert.match(result.note, /1 old note was removed to stay within 200/);
});

test('a squad folder that is a link is no folder: the Memento is used and the problem is named (review 2)', async t => {
  const root = temp(t);
  const real = join(root, 'elsewhere');
  mkdirSync(real);
  const folder = join(root, 'docs', 'memory');
  mkdirSync(folder, { recursive: true });
  try {
    fs.symlinkSync(real, join(folder, 'squad'), 'junction');
  } catch (error) {
    t.skip(`this machine cannot make a link: ${error.code}`);
    return;
  }
  const storage = memento();
  const memory = new SquadMemory(storage, { folder: () => ({ status: 'ok', folder, relative: 'docs/memory' }), accountNames: async () => [] });
  assert.match(memory.folderProblem(), /symbolic link or a junction/);
  await memory.reload();
  assert.equal((await memory.addChecked(['Goes to the editor storage.'], 'You')).added, 1);
  assert.deepEqual(readdirSync(real), [], 'nothing is written through the link');
  assert.equal(storage.values.get(storageKey).length, 1);
  assert.equal(memory.listing().notes.length, 1);
});

test('a squad folder that is a file is no folder either (review 2)', async t => {
  const root = temp(t);
  const folder = join(root, 'docs', 'memory');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'squad'), 'not a folder');
  const storage = memento();
  const memory = new SquadMemory(storage, { folder: () => ({ status: 'ok', folder, relative: 'docs/memory' }) });
  assert.match(memory.folderProblem(), /not a folder/);
  assert.equal(await memory.add(['In the Memento.'], 'You'), 1);
  assert.equal(storage.values.get(storageKey).length, 1);
  // A usable folder has no problem.
  const good = new SquadMemory(memento(), { folder: () => ({ status: 'ok', folder: join(root, 'other'), relative: 'other' }) });
  assert.equal(good.folderProblem(), undefined);
  assert.equal(new SquadMemory(memento()).folderProblem(), undefined);
});

test('a pinned duplicate is never reported or deleted, and notes with another repo, paths or tags are not duplicates (review 3)', async t => {
  const { squad, backend } = store(t);
  const first = noteForFile(note('Same words', { time: 1000 })).note;
  const pinned = noteForFile(note('same  WORDS', { time: 2000, pinned: true })).note;
  const other = noteForFile(note('Same words', { time: 3000, repo: 'web' })).note;
  const tagged = noteForFile(note('Same words', { time: 4000, tags: ['x'] })).note;
  const plain = noteForFile(note('Same words', { time: 5000 })).note;
  mkdirSync(squad, { recursive: true });
  for (const item of [first, pinned, other, tagged, plain]) writeFileSync(join(squad, noteFileName(item)), formatNoteFile(item));
  backend.reload();
  assert.deepEqual(backend.duplicates.map(item => item.id), [plain.id]);
  assert.equal(backend.read().length, 4);
  await backend.add({ text: 'Another note' });
  assert.equal(readdirSync(squad).includes(noteFileName(pinned)), true);
  assert.equal(readdirSync(squad).includes(noteFileName(plain)), false, 'the plain duplicate went');
  assert.equal(readdirSync(squad).includes(noteFileName(other)), true);
  assert.equal(readdirSync(squad).includes(noteFileName(tagged)), true);
});

test('edit refuses a text that another note already has (review 3)', async t => {
  const { memory } = folderMemory(t);
  await memory.add(['First fact.', 'Second fact.'], 'You');
  const second = memory.read().find(item => item.text === 'Second fact.');
  await assert.rejects(memory.edit(second.id, { text: '  first   FACT. ' }), /already has this text/);
  await memory.edit(second.id, { text: 'Second fact, reworded.' });
  await memory.edit(second.id, { text: 'Second fact, reworded.', pinned: true });
  assert.equal(memory.read().find(item => item.id === second.id).pinned, true);
});

test('a folder that cannot be read does not throw from read() or reload(); the old cache stays and notRead says why (review 4)', async t => {
  let failing = false;
  const flaky = { ...fs, readdirSync: (...args) => { if (failing) throw errorWith('EACCES'); return fs.readdirSync(...args); } };
  const { squad, backend } = store(t, { fs: flaky });
  mkdirSync(squad, { recursive: true });
  writeFileSync(join(squad, noteFileName(noteForFile(note('A kept note')).note)), formatNoteFile(noteForFile(note('A kept note')).note));
  assert.equal(backend.read().length, 1);
  failing = true;
  assert.doesNotThrow(() => backend.reload());
  assert.deepEqual(backend.read().map(item => item.text), ['A kept note']);
  assert.equal(backend.notRead.length, 1);
  assert.match(backend.notRead[0].reason, /EACCES/);
  failing = false;
  backend.reload();
  assert.deepEqual(backend.notRead, []);
  // A first load that fails is an empty cache, not a throw.
  failing = true;
  const fresh = new FolderBackend(squad, { fs: flaky });
  assert.deepEqual(fresh.read(), []);
  assert.match(fresh.notRead[0].reason, /EACCES/);
});

test('a file that cannot be opened is reported by its error code and does not break reload (review 4)', t => {
  const { squad, backend } = store(t, { fs: { ...fs, lstatSync: path => { if (/locked/.test(path)) throw errorWith('EBUSY'); return fs.lstatSync(path); } } });
  mkdirSync(squad, { recursive: true });
  writeFileSync(join(squad, 'locked-12345678.md'), 'x');
  const good = noteForFile(note('Fine')).note;
  writeFileSync(join(squad, noteFileName(good)), formatNoteFile(good));
  assert.doesNotThrow(() => backend.reload());
  assert.deepEqual(backend.read().map(item => item.text), ['Fine']);
  assert.deepEqual(backend.notRead.map(item => item.file), ['locked-12345678.md']);
  assert.match(backend.notRead[0].reason, /EBUSY/);
});

test('only a temporary file this code wrote is deleted; a hand-placed *.tmp stays (review 5)', async t => {
  const { squad, backend } = store(t);
  mkdirSync(squad, { recursive: true });
  const old = new Date(Date.now() - 3_600_000);
  const draft = join(squad, 'draft.tmp'), ours = join(squad, 'x-12345678.md.deadbeef.tmp'), odd = join(squad, 'x-12345678.md.nothex!!.tmp');
  for (const path of [draft, ours, odd]) { writeFileSync(path, 'x'); utimesSync(path, old, old); }
  await backend.add({ text: 'Trigger a write' });
  assert.equal(fs.existsSync(ours), false);
  assert.equal(fs.existsSync(draft), true);
  assert.equal(fs.existsSync(odd), true);
});

test('a reason in notRead never holds text of the file (review 6)', t => {
  const { squad, backend } = store(t);
  mkdirSync(squad, { recursive: true });
  writeFileSync(join(squad, 'a-12345678.md'), '---\nid: "x"\nSECRET words here\n---\nbody\n');
  writeFileSync(join(squad, 'b-12345678.md'), '---\nid: "y"\ntime: "SECRETTIME not a date"\n---\nbody\n');
  backend.reload();
  const reasons = backend.notRead.map(item => item.reason);
  assert.equal(reasons.length, 2);
  assert.equal(reasons.some(reason => /SECRET/.test(reason)), false, reasons.join('|'));
  assert.match(reasons[0], /line 3/);
  assert.match(reasons[1], /"time"/);
  assert.match(parseNoteFile('---\nid: "x"\nSECRET words here\n---\nbody\n').reason, /line 3/);
});

test('xdev_memory_remove reaches a refused note that xdev_memory_list shows (review 7)', async t => {
  const setup = chatOver(t, () => ({}), { names: ['Duy Work'] });
  const call = mcpCaller(t, setup);
  const named = pulledNote(setup.squadFolder, 'Ask Duy Work about the rounding.', 1700000000500);
  const listed = (await call('memory_list')).notes;
  assert.equal(listed[0].refused, true);
  await call('memory_remove', { id: named.id });
  assert.deepEqual((await call('memory_list')).notes, []);
  assert.deepEqual(readdirSync(setup.squadFolder), []);
  await assert.rejects(call('memory_remove', { id: named.id }), /Unknown memory note/);
});

test('debounced runs once for a burst of calls, after the wait, and not after dispose (review 8)', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let runs = 0;
  const watch = debounced(() => { runs++; }, 200);
  for (let index = 0; index < 10; index++) watch.call();
  t.mock.timers.tick(199);
  assert.equal(runs, 0);
  t.mock.timers.tick(1);
  assert.equal(runs, 1);
  watch.call();
  watch.dispose();
  t.mock.timers.tick(1000);
  assert.equal(runs, 1);
});

test('edit and remove reach a note whose id was regenerated, by the id it came with (review 9)', async t => {
  const { squad, backend } = store(t);
  const added = await backend.add({ id: 'lib-1', text: 'From the library' });
  assert.notEqual(added.note.id, 'lib-1');
  assert.equal(added.note.from, 'lib-1');
  assert.equal((await backend.edit('lib-1', { pinned: true })).pinned, true);
  assert.equal(backend.read()[0].pinned, true);
  assert.equal(await backend.remove('lib-1'), true);
  assert.deepEqual(readdirSync(squad), []);
});

// ---- h. Migration from the Memento (part 4, store part): localOnly, move, editLocal and the "gone" count (checks 10 and 26)

/** A SquadMemory over <temp>/docs/memory with notes in the stand-in Memento, and a `seen` store as workspace state would be. */
function migration(t, { local = [], names = [], resolution, seen = [] } = {}) {
  const root = temp(t);
  const folder = join(root, 'docs', 'memory');
  const storage = memento();
  storage.values.set(storageKey, local);
  const seenState = { ids: [...seen], sets: 0 };
  const memory = new SquadMemory(storage, {
    folder: () => resolution ?? { status: 'ok', folder, relative: 'docs/memory' },
    accountNames: async () => names,
    seen: { get: () => seenState.ids, set: ids => { seenState.ids = [...ids]; seenState.sets++; } }
  });
  return { root, folder, squad: join(folder, 'squad'), storage, memory, seen: seenState };
}
const withEmail = text => `${text} jo@corp.com`;
const localIds = memory => memory.localOnly().map(item => item.id);

test('localOnly lists the Memento notes that have no file, by id or by `from`; none with the folder off (check 10)', async t => {
  const local = [note('One local note'), note('Two local note'), note('Three local note')];
  const { squad, memory, storage } = migration(t, { local });
  assert.equal(memory.localOnly().length, 3);
  // A file with the id of one note, and one that carries another note's id as `from`, take those two out of the list.
  await new FolderBackend(squad).add({ id: local[0].id, text: 'One local note' });
  await new FolderBackend(squad).add({ id: 'old-id', text: 'Came from sync' });
  storage.values.set(storageKey, [...local, note('Came from sync', { id: 'old-id' })]);
  await memory.reload();
  assert.deepEqual(localIds(memory), [local[2].id, local[1].id]);
  assert.deepEqual(Object.keys(memory.localOnly()[0]).sort(), ['id', 'pinned', 'source', 'text', 'time']);

  const off = migration(t, { local, resolution: { status: 'off' } });
  assert.deepEqual(off.memory.localOnly(), []);
  const none = new SquadMemory(memento());
  assert.deepEqual(none.localOnly(), []);
});

test('localOnly lists pinned notes first, then the newest first', t => {
  const a = note('Old', { time: 1000 }), b = note('Newer', { time: 3000 }), c = note('Pinned old', { time: 500, pinned: true });
  const { memory } = migration(t, { local: [a, b, c] });
  assert.deepEqual(localIds(memory), [c.id, b.id, a.id]);
});

test('a teammate: squad/ holds 4 files, the Memento 2 notes with other ids: both are listed (spec point 1)', async t => {
  const { squad, memory, storage } = migration(t, { local: [note('My own first'), note('My own second')] });
  for (const text of ['Team one', 'Team two', 'Team three', 'Team four']) await new FolderBackend(squad).add({ text });
  assert.equal(readdirSync(squad).length, 4);
  assert.equal(memory.localOnly().length, 2);
  assert.deepEqual(memory.read().map(item => item.text).sort(), ['Team four', 'Team one', 'Team three', 'Team two']);
  assert.equal(storage.values.get(storageKey).length, 2);
});

test('move: the notes that pass become files with their id, pin, time and scope; the Memento is unchanged (check 10)', async t => {
  const local = [
    note('Tax is rounded in cents', { time: 1700000001000, pinned: true, repo: 'api', paths: ['src/billing/**'], roles: ['Implement'], tags: ['tax'] }),
    note('The mail is on the wiki'),
    note('Use the retry helper', { time: 1700000002000 })
  ];
  const { squad, memory, storage } = migration(t, { local });
  const before = JSON.stringify(storage.values.get(storageKey));
  assert.deepEqual(await memory.move(), { moved: 3, refused: [], skipped: 0 });
  assert.equal(readdirSync(squad).length, 3);
  assert.equal(JSON.stringify(storage.values.get(storageKey)), before);
  const written = memory.read().find(item => item.id === local[0].id);
  assert.deepEqual(written, local[0]);
  assert.deepEqual(memory.read().map(item => item.id).sort(), local.map(item => item.id).sort());
  assert.deepEqual(memory.localOnly(), []);
  // The same call again moves nothing.
  assert.deepEqual(await memory.move(), { moved: 0, refused: [], skipped: 0 });
  assert.equal(readdirSync(squad).length, 3);
});

test('check 10: 5 notes, one pinned, 2 with an email (one is the pinned one): 3 files, 2 refused, the pinned one first', async t => {
  const pinnedBad = note(withEmail('Pinned: ask'), { pinned: true, time: 1700000000100 });
  const bad = note(withEmail('Second: ask'), { time: 1700000009000 });
  const good = [note('Good one', { time: 1700000003000 }), note('Good two', { time: 1700000004000 }), note('Good three', { time: 1700000005000 })];
  const { squad, memory, storage } = migration(t, { local: [bad, ...good, pinnedBad] });
  const before = JSON.stringify(storage.values.get(storageKey));
  const result = await memory.move();
  assert.equal(result.moved, 3);
  assert.equal(result.skipped, 0);
  assert.deepEqual(result.refused.map(item => item.id), [pinnedBad.id, bad.id]);
  for (const item of result.refused) {
    assert.deepEqual(Object.keys(item).sort(), ['id', 'reason']);
    assert.match(item.reason, /^This memory note was not saved: it contains an email address \(character \d+\)/);
    assert.equal(item.reason.includes('jo@corp.com'), false, 'the matched text is never in the reason');
  }
  assert.equal(readdirSync(squad).length, 3);
  for (const name of readdirSync(squad)) assert.equal(readFileSync(join(squad, name), 'utf8').includes('jo@corp.com'), false);
  assert.equal(JSON.stringify(storage.values.get(storageKey)), before, 'the Memento keeps all 5');
  assert.deepEqual(localIds(memory), [pinnedBad.id, bad.id], 'the refused two stay local');
});

test('move runs the filter with the account names, on the source, repo, paths and tags too', async t => {
  const local = [
    note('Ask Duy Work about it'),
    note('Clean note, bad source', { source: 'C:/Users/duy/x' }),
    note('Clean note, bad repo', { repo: 'ssh://corp.com/jo@corp.com' }),
    note('Clean note, bad tag', { tags: ['jo@corp.com'] }),
    note('Clean note')
  ];
  const { squad, memory } = migration(t, { local, names: ['Duy Work'] });
  const result = await memory.move();
  assert.equal(result.moved, 1);
  assert.equal(result.refused.length, 4);
  assert.deepEqual(readdirSync(squad).length, 1);
  const byId = new Map(result.refused.map(item => [item.id, item.reason]));
  assert.match(byId.get(local[0].id), /the name of an account on this machine \(character 5\)/);
  assert.match(byId.get(local[3].id), /an email address/);
  for (const reason of byId.values()) assert.equal(/Duy Work|jo@corp|C:\/Users/.test(reason), false);
});

test('move(ids) takes only those notes; an id that is not local-only is not an error, and one with a file is skipped', async t => {
  const local = [note('First local'), note('Second local'), note('Third local')];
  const { squad, memory } = migration(t, { local });
  await new FolderBackend(squad).add({ id: local[2].id, text: 'Third local words, in a file' });
  const result = await memory.move([local[0].id, local[2].id, 'no-such-id']);
  assert.deepEqual(result, { moved: 1, refused: [], skipped: 1 });
  assert.deepEqual(readdirSync(squad).length, 2);
  assert.deepEqual(localIds(memory), [local[1].id]);
  // A note with the same text as a file, under another id, is skipped too: the next write would delete its file as a duplicate.
  const twin = migration(t, { local: [note('Same words here')] });
  await new FolderBackend(twin.squad).add({ text: 'same   words HERE' });
  assert.deepEqual(twin.memory.localOnly(), [], 'it counts as in the folder: not local');
  assert.deepEqual(await twin.memory.move(), { moved: 0, refused: [], skipped: 0 });
  assert.deepEqual(await twin.memory.move([twin.storage.values.get(storageKey)[0].id]), { moved: 0, refused: [], skipped: 1 });
  assert.equal(readdirSync(twin.squad).length, 1);
});

test('a move keeps the old id of a note whose id is not UUID-shaped as `from`, and the note is no longer local-only', async t => {
  const { memory } = migration(t, { local: [note('From sync', { id: 'lib-9' })] });
  assert.deepEqual(await memory.move(), { moved: 1, refused: [], skipped: 0 });
  const [written] = memory.read();
  assert.match(written.id, uuidShaped);
  assert.deepEqual(memory.localOnly(), []);
  assert.deepEqual(await memory.move(), { moved: 0, refused: [], skipped: 0 });
});

test('editLocal changes the Memento note: pinned and text; a new text goes through the filter; then move writes that note only (check 10)', async t => {
  const local = [note('Keep as it is'), note('Will be changed')];
  const { squad, memory, storage } = migration(t, { local });
  await memory.editLocal(local[1].id, { pinned: true });
  assert.equal(storage.values.get(storageKey)[1].pinned, true);
  await assert.rejects(memory.editLocal(local[1].id, { text: withEmail('Now with') }), error => {
    assert.match(error.message, /^This memory note was not saved: it contains an email address/);
    assert.equal(error.message.includes('jo@corp.com'), false);
    return true;
  });
  assert.equal(storage.values.get(storageKey)[1].text, 'Will be changed');
  await assert.rejects(memory.editLocal(local[1].id, { text: '   ' }), /1 to 300 characters/);
  await assert.rejects(memory.editLocal('no-such-id', { pinned: true }), /no longer available/);
  await memory.editLocal(local[1].id, { text: '  Now   reworded ' });
  assert.equal(storage.values.get(storageKey)[1].text, 'Now reworded');
  assert.equal(fs.existsSync(squad), false, 'nothing was written');

  assert.deepEqual(await memory.move([local[1].id]), { moved: 1, refused: [], skipped: 0 });
  assert.deepEqual(memory.read().map(item => [item.id, item.text, item.pinned]), [[local[1].id, 'Now reworded', true]]);
  assert.equal(readdirSync(squad).length, 1);
  assert.deepEqual(localIds(memory), [local[0].id]);
  // A note that has a file is no longer a local one: it is edited through edit().
  await assert.rejects(memory.editLocal(local[1].id, { pinned: false }), /no longer available/);
});

test('with the folder off or refused, move throws a clear error that names the problem and writes nothing', async t => {
  const local = [note('Stays put')];
  for (const resolution of [{ status: 'off' }, { status: 'refused', reason: 'it is a symbolic link' }]) {
    const { root, memory, storage } = migration(t, { local, resolution });
    await assert.rejects(memory.move(), error => {
      assert.match(error.message, /^Memory notes were not moved: /);
      if (resolution.status === 'refused') assert.match(error.message, /symbolic link/);
      return true;
    });
    assert.deepEqual(readdirSync(root), []);
    assert.equal(storage.values.get(storageKey).length, 1);
  }
  // `squad` is a link: folderProblem() says so and move names it.
  const linked = migration(t, { local });
  const target = temp(t);
  mkdirSync(linked.folder, { recursive: true });
  symlinkSync(target, linked.squad, 'junction');
  assert.match(linked.memory.folderProblem(), /symbolic link or a junction/);
  await assert.rejects(linked.memory.move(), new RegExp(`Memory notes were not moved: ${linked.memory.folderProblem()}`));
  assert.deepEqual(readdirSync(target), []);
});

test('gone (check 26): a seen id with no file counts, a file that comes back drops it, a branch switch that adds files does not', async t => {
  const { squad, memory, seen } = migration(t);
  assert.equal(memory.goneCount(), 0);
  const backend = new FolderBackend(squad);
  const first = (await backend.add({ text: 'First shared note' })).note;
  const second = (await backend.add({ text: 'Second shared note' })).note;
  await memory.reload();
  assert.deepEqual(seen.ids.sort(), [first.id, second.id].sort());
  assert.equal(memory.goneCount(), 0);

  // A branch switch brings a third file: not gone, and it is seen from now on.
  const third = (await backend.add({ text: 'Third shared note' })).note;
  await memory.reload();
  assert.equal(memory.goneCount(), 0);
  assert.equal(seen.ids.includes(third.id), true);

  // A file that disappears (a branch switch, a stash, a bad merge) without remove(): gone.
  const path = join(squad, noteFileName(second));
  const content = readFileSync(path, 'utf8');
  unlinkSync(path);
  await memory.reload();
  assert.equal(memory.goneCount(), 1);
  await memory.reload();
  assert.equal(memory.goneCount(), 1, 'it stays gone over a second reload');
  assert.equal(memory.read().length, 2);

  // The file is found again: no longer gone.
  writeFileSync(path, content);
  await memory.reload();
  assert.equal(memory.goneCount(), 0);
});

test('gone: remove() of a note, also of one no reload has seen, never counts it; the count survives a new SquadMemory over the same state', async t => {
  const { squad, memory, seen, folder } = migration(t);
  const backend = new FolderBackend(squad);
  const kept = (await backend.add({ text: 'Kept note' })).note;
  const removed = (await backend.add({ text: 'Removed note' })).note;
  const unseen = (await backend.add({ text: 'Never reloaded' })).note;
  await memory.reload();
  await memory.remove(removed.id);
  await memory.remove(unseen.id);
  await memory.reload();
  assert.equal(memory.goneCount(), 0);
  assert.equal(seen.ids.includes(removed.id), false);
  assert.deepEqual(memory.read().map(item => item.id), [kept.id]);

  // The file of the kept note is lost; another window's SquadMemory with the same workspace state counts it.
  unlinkSync(join(squad, noteFileName(kept)));
  const other = new SquadMemory(memento(), {
    folder: () => ({ status: 'ok', folder, relative: 'docs/memory' }),
    seen: { get: () => seen.ids, set: ids => { seen.ids = [...ids]; } }
  });
  await other.reload();
  assert.equal(other.goneCount(), 1);
  // With the folder off it is 0, and nothing is asked of the seen store.
  assert.equal(new SquadMemory(memento(), { seen: { get: () => ['x'], set: () => { throw new Error('no'); } } }).goneCount(), 0);
});

/* ---------- Review of part 4: one rule for "has a file", gone and Dismiss, Delete of a local note, one check for the reason ---------- */

test('a Memento note whose text and scope a file already has is in the folder: not local, and its pin is kept on the folder copy', async t => {
  const same = note('Shared fact about the API', { pinned: true });
  const scoped = note('Scoped fact about the API', { repo: 'web' });
  const other = note('Another fact for later');
  const { squad, memory, storage } = migration(t, { local: [same, scoped, other] });
  const backend = new FolderBackend(squad);
  const copy = (await backend.add({ text: '  shared FACT about the api ' })).note;
  await backend.add({ text: 'Scoped fact about the API', repo: 'api' });
  await memory.reload();
  assert.deepEqual(localIds(memory).sort(), [scoped.id, other.id].sort(), 'the same text in another scope is another note');
  assert.equal(memory.isLocal(same.id), false);
  assert.equal(memory.localState().some(item => item.id === same.id), false);
  const result = await memory.move();
  assert.deepEqual([result.moved, result.refused.length], [2, 0]);
  assert.equal(memory.read().find(item => item.id === copy.id).pinned, true, 'the pin of the local note is not lost');
  assert.equal(storage.values.get(storageKey).length, 3, 'the Memento is not changed');
  assert.deepEqual(memory.localOnly(), []);
});

test('move(ids) of a note that has a copy by text skips it and still pins the folder copy', async t => {
  const same = note('Pinned locally and filed', { pinned: true });
  const { squad, memory } = migration(t, { local: [same] });
  const copy = (await new FolderBackend(squad).add({ text: 'Pinned locally and filed' })).note;
  await memory.reload();
  const result = await memory.move([same.id]);
  assert.deepEqual([result.moved, result.skipped], [0, 1]);
  assert.equal(memory.read().find(item => item.id === copy.id).pinned, true);
});

test('gone: a file that housekeeping removes as a duplicate is forgotten, not counted', async t => {
  const { squad, memory, seen } = migration(t);
  const later = (await new FolderBackend(squad).add({ text: 'Same words', time: 1700000002000 })).note;
  await memory.reload();
  assert.equal(seen.ids.includes(later.id), true);
  // A file with the same words and an earlier time arrives; the next write removes the later one as a duplicate.
  const earlier = (await new FolderBackend(squad).add({ text: 'Same words', time: 1700000001000 })).note;
  await memory.reload();
  await memory.addChecked(['A different note'], 'You');
  await memory.reload();
  assert.equal(memory.read().some(item => item.id === later.id), false);
  assert.equal(memory.read().some(item => item.id === earlier.id), true);
  assert.equal(memory.goneCount(), 0);
  assert.equal(seen.ids.includes(later.id), false);
});

test('dismissGone drops the gone ids from the seen list and deletes and restores nothing', async t => {
  const { squad, memory, seen } = migration(t);
  const backend = new FolderBackend(squad);
  const kept = (await backend.add({ text: 'Kept note' })).note;
  const lost = (await backend.add({ text: 'Lost note' })).note;
  await memory.reload();
  unlinkSync(join(squad, noteFileName(lost)));
  await memory.reload();
  assert.equal(memory.goneCount(), 1);
  memory.dismissGone();
  assert.equal(memory.goneCount(), 0);
  assert.deepEqual(seen.ids, [kept.id]);
  assert.deepEqual(readdirSync(squad), [noteFileName(kept)]);
});

test('removeLocal deletes a Memento-only note after nothing else: the file notes and other local notes stay; a note with a file is refused', async t => {
  const gone = note('Delete me');
  const stay = note('Keep me');
  const { squad, memory, storage } = migration(t, { local: [gone, stay] });
  const filed = (await new FolderBackend(squad).add({ text: 'Filed note' })).note;
  await memory.reload();
  await memory.removeLocal(gone.id);
  assert.deepEqual(storage.values.get(storageKey).map(item => item.id), [stay.id]);
  assert.deepEqual(localIds(memory), [stay.id]);
  await assert.rejects(memory.removeLocal(filed.id), /no longer available/);
  await assert.rejects(memory.removeLocal('nothing'), /no longer available/);
  assert.equal(memory.read().length, 1);
});

test('localState gives a reason for every note move() would refuse: a control character and an over-long text included', async t => {
  const control = note('Has a control \u0001 character');
  const long = note('x'.repeat(301));
  const fine = note('Fine note here');
  const { memory } = migration(t, { local: [control, long, fine] });
  await memory.reload();
  const state = memory.localState();
  const result = await memory.move();
  assert.deepEqual(state.filter(item => item.reason).map(item => item.id).sort(), result.refused.map(item => item.id).sort());
  assert.equal(result.refused.length, 2);
  assert.equal(state.find(item => item.id === fine.id).reason, undefined);
});

test('the not-moved message does not end in two periods', async t => {
  const { memory } = migration(t, { resolution: { status: 'refused', reason: 'it ends with a dot.' } });
  await assert.rejects(memory.move(), error => error.message === 'Memory notes were not moved: it ends with a dot.');
  const off = migration(t, { resolution: { status: 'off' } });
  await assert.rejects(off.memory.move(), error => error.message === 'Memory notes were not moved: no memory folder is set.');
});

test('gone: the notes pruned to stay within 200 are not counted as gone', async t => {
  const { squad, memory } = migration(t);
  const backend = new FolderBackend(squad);
  for (let index = 0; index < 200; index++) await backend.add({ text: `Shared note number ${index}`, time: 1700000000000 + index });
  await memory.reload();
  assert.equal(await memory.addChecked(['One more note'], 'Implement').then(result => result.pruned), 1);
  await memory.reload();
  assert.equal(memory.goneCount(), 0);
});
