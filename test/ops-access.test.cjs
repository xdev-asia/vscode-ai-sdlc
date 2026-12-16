const assert = require('node:assert/strict');
const { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { Access, limits } = require('../server/access.cjs');
const { usernamePattern } = require('../server/store.cjs');

/* The record of reads and the security log (docs/specs/2026-12-11-oidc-sign-in-design.md, part 8), as a module on its
 * own: files in a temp folder, a clock that the test moves. */

const T = Date.UTC(2026, 11, 16, 12, 0, 0);
const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const owner = { owner: true };

/** A record in a temp folder that goes away with the test, over a clock of its own. */
function setup(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'xdev-access-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'access');
  const clock = { t: T };
  const make = extra => new Access(dir, { now: () => clock.t, ...options, ...extra });
  return { dir, clock, access: make(), again: make, lines: name => readFileSync(join(dir, name), 'utf8').split('\n').filter(Boolean) };
}

const read = (extra = {}) => ({
  t: T, kind: 'read', what: 'document', user: 'linh', via: 'web', w: 'w1', p: 'p1',
  object: { workflow: 'p1/linh/wf-1', name: 'Design', title: 'Readiness' }, from: '10.42.0.7', ...extra
});
const failed = (extra = {}) => ({ t: T, kind: 'security', what: 'signin', method: 'password', ok: false, reason: 'password', typed: 'linh', from: '10.0.0.1', ...extra });
const account = (extra = {}) => ({ t: T, kind: 'security', what: 'account', by: 'admin', user: 'linh', w: 'w1', ws: ['w1'], detail: { role: ['Member', 'Lead'] }, from: '10.42.0.9', ...extra });

test('add appends one JSON line to the file of the entry\'s month, and the entries outlive an Access', async t => {
  const { access, again, dir, lines } = setup(t);
  access.add(read());
  access.add(read({ what: 'log', object: { run: 'r1' } }));
  access.add(read({ t: Date.UTC(2026, 10, 20, 8), what: 'artifact' }));
  assert.deepEqual(readdirSync(dir).sort(), ['2026-11.jsonl', '2026-12.jsonl']);
  assert.equal(lines('2026-12.jsonl').length, 2);
  assert.equal(lines('2026-11.jsonl').length, 1);
  assert.deepEqual(JSON.parse(lines('2026-12.jsonl')[0]), read());

  const { entries, more } = await again().list({ days: 90 }, owner);
  assert.equal(more, false);
  assert.deepEqual(entries.map(e => e.what), ['log', 'document', 'artifact'], 'the same time: the one written later first');
});

test('add stamps the time, cuts a title to 80 characters and returns the entry', t => {
  const { access, clock } = setup(t);
  clock.t = T + 5 * MIN;
  const { t: stamped, object } = access.add({ ...read(), t: undefined, object: { workflow: 'x', title: 'é'.repeat(200) } });
  assert.equal(stamped, T + 5 * MIN);
  assert.equal(object.title, 'é'.repeat(80));
  assert.equal(object.workflow, 'x');
});

test('typed is kept only when it fits usernamePattern, in lower case', async t => {
  const { access } = setup(t);
  for (const typed of ['Linh', 'linh.tran', 'a', 'p@ss word!', 'Correct Horse Battery', 'x'.repeat(33), '', 42, null]) access.add(failed({ typed }));
  const { entries } = await access.list({}, owner);
  const kept = entries.map(e => e.typed).reverse();
  const typed = ['Linh', 'linh.tran', 'a', 'p@ss word!', 'Correct Horse Battery', 'x'.repeat(33), '', 42, null];
  assert.equal(kept.length, typed.length);
  typed.forEach((value, i) => {
    const lower = typeof value === 'string' ? value.toLowerCase() : '';
    assert.equal(kept[i], usernamePattern.test(lower) ? lower : undefined, `typed ${JSON.stringify(value)}`);
  });
  assert.equal(kept[0], 'linh');
  assert.equal(kept[3], undefined);
});

test('merge: three reads of one object within the hour are one entry with count 3, in one line', async t => {
  const { access, again, clock, dir, lines } = setup(t);
  for (let i = 0; i < 3; i++) {
    clock.t = T + i * 20 * MIN;
    const e = access.merge('s1|document|p1/linh/wf-1|Design', read({ t: clock.t }));
    assert.equal(e.count, i + 1);
  }
  assert.equal(lines('2026-12.jsonl').length, 1);
  const { entries } = await access.list({}, owner);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].count, 3);
  assert.equal(entries[0].t, T, 'the entry keeps the time of the first read');
  assert.equal(entries[0].object.title, 'Readiness');

  // The count is in the file, not only in memory.
  const { entries: after } = await again().list({}, owner);
  assert.equal(after.length, 1);
  assert.equal(after[0].count, 3);
  assert.equal(readdirSync(dir).length, 1);

  // An hour after the first read is another entry; another session, or another object, is another entry.
  clock.t = T + HOUR;
  access.merge('s1|document|p1/linh/wf-1|Design', read({ t: clock.t }));
  access.merge('s2|document|p1/linh/wf-1|Design', read({ t: clock.t }));
  access.merge('s1|document|p1/linh/wf-1|Plan', read({ t: clock.t }));
  const all = (await access.list({}, owner)).entries;
  assert.equal(all.length, 4);
  assert.deepEqual(all.map(e => e.count).sort(), [1, 1, 1, 3]);
});

test('merge: a bump rewrites its own line only, whatever was appended after it, and the file does not grow', async t => {
  const { access, clock, lines } = setup(t);
  access.merge('a', read({ what: 'log', object: { run: 'r1', title: 'Thiết kế đây' } }));
  access.add(account());
  const size = lines('2026-12.jsonl').join('\n').length;
  clock.t = T + MIN;
  access.merge('a', read({ t: clock.t, what: 'log' }));
  access.add(account({ user: 'minh' }));
  for (let i = 0; i < 1500; i++) access.merge('a', read({ t: T + 2 * MIN, what: 'log' }));
  const file = lines('2026-12.jsonl');
  assert.equal(file.length, 3, 'one line for the merged entry, one for each add');
  assert.equal(JSON.parse(file[0]).count, 1502);
  assert.equal(JSON.parse(file[0]).object.title, 'Thiết kế đây');
  assert.equal(JSON.parse(file[1]).user, 'linh');
  assert.equal(JSON.parse(file[2]).user, 'minh');
  assert.equal(file[0].length + 1 + file[1].length, size, 'the merged line keeps its length');
  const { entries } = await access.list({}, owner);
  assert.equal(entries.length, 3);
  assert.equal(entries.find(e => e.what === 'log').count, 1502);
});

test('merge: a line that is not where it was left is not touched, a new one is written', async t => {
  const { access, clock, dir } = setup(t);
  access.merge('a', read());
  rmSync(dir, { recursive: true });
  clock.t = T + MIN;
  const e = access.merge('a', read({ t: clock.t }));
  assert.equal(e.count, 1);
  const { entries } = await access.list({}, owner);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].t, T + MIN);
});

test('merge: failed sign-ins from one address within a minute are one entry with the reasons seen', async t => {
  const { access, again, clock, lines } = setup(t);
  const key = 'signin|10.0.0.1';
  const reasons = ['password', 'locked', 'password', 'blocked'];
  reasons.forEach((reason, i) => access.merge(key, failed({ t: T + i * 10 * 1000, reason })));
  access.merge('signin|10.0.0.2', failed({ from: '10.0.0.2', reason: 'password' }));
  assert.equal(lines('2026-12.jsonl').length, 2);
  const { entries } = await again().list({}, owner);
  assert.equal(entries.length, 2);
  const one = entries.find(e => e.from === '10.0.0.1');
  assert.equal(one.count, 4);
  assert.deepEqual(one.reasons, ['password', 'locked', 'blocked']);
  assert.equal(one.ok, false);
  assert.equal(one.typed, 'linh');
  assert.equal(entries.find(e => e.from === '10.0.0.2').count, 1);

  // A minute after the first one is another entry.
  clock.t = T + MIN;
  access.merge(key, failed({ t: T + MIN, reason: 'password' }));
  const later = (await access.list({}, owner)).entries.filter(e => e.from === '10.0.0.1');
  assert.deepEqual(later.map(e => e.count), [1, 4]);
});

test('caps: entries without a session stop at the cap, one dropped entry follows the next day, a signed-in person\'s are never dropped', async t => {
  const { access, clock } = setup(t, { caps: { nosession: 700, read: 100_000 } });
  let written = 0;
  while (access.add(failed({ typed: `user${written}` }))) written++;
  assert.ok(written >= 2 && written < 10, `${written} written`);
  assert.equal(access.add(failed()), false);
  assert.equal(access.add(failed()), false);
  assert.equal(access.merge('k', failed()), false);
  const dropped = 4; // the first refusal in the loop, then the three above

  // The person's own entries above the cap: a change of an account, a refused re-check, an owner's password sign-in.
  assert.ok(access.add(account()));
  assert.ok(access.add({ t: T, kind: 'security', what: 'recheck', user: 'linh', ok: false, reason: 'password', from: '10.0.0.1' }));
  assert.ok(access.add({ t: T, kind: 'security', what: 'signin', method: 'password', ok: true, user: 'root', from: '10.0.0.1' }));
  // A read is under its own cap.
  assert.ok(access.add(read()));
  let { entries } = await access.list({}, owner);
  assert.equal(entries.length, written + 4);
  assert.equal(entries.some(e => e.what === 'dropped'), false);

  // The next day: one dropped entry with the count, and writing goes on.
  clock.t = T + DAY;
  assert.ok(access.add(failed({ t: clock.t, typed: 'again' })));
  ({ entries } = await access.list({ days: 7 }, owner));
  const notes = entries.filter(e => e.what === 'dropped');
  assert.equal(notes.length, 1);
  assert.equal(notes[0].kind, 'security');
  assert.deepEqual(notes[0].detail, { cap: 'nosession', count: dropped, day: '2026-12-16' });
  assert.equal(notes[0].t, T + DAY);
  assert.equal(entries.length, written + 4 + 1 + 1);

  // And no second note on the day after.
  clock.t = T + 2 * DAY;
  access.add(failed({ t: clock.t }));
  assert.equal((await access.list({ days: 7 }, owner)).entries.filter(e => e.what === 'dropped').length, 1);
});

test('caps: reads have their own cap, a bump of an entry already written is not a new line', async t => {
  const { access, clock } = setup(t, { caps: { nosession: 100_000, read: 1500 } });
  let written = 0;
  while (access.merge(`s|doc${written}`, read({ object: { name: `doc${written}` } }))) written++;
  assert.ok(written >= 2 && written < 10, `${written} written`);
  assert.equal(access.merge('s|other', read()), false);
  assert.equal(access.add(read()), false);
  // A sign-in without a session is not held up by the reads.
  assert.ok(access.add(failed()));
  // The entries that exist still count their reads: the bump uses no bytes.
  assert.equal(access.merge('s|doc0', read({ object: { name: 'doc0' } })).count, 2);

  clock.t = T + DAY;
  assert.ok(access.add(read({ t: clock.t })));
  const { entries } = await access.list({ days: 7 }, owner);
  const note = entries.find(e => e.what === 'dropped');
  assert.deepEqual(note.detail, { cap: 'read', count: 3, day: '2026-12-16' });
  assert.equal(entries.length, written + 1 + 1 + 1);
});

test('list: newest first, 500 at most with more, and before gives the next page', async t => {
  const { access } = setup(t);
  for (let i = 0; i < 520; i++) access.add(read({ t: T - (520 - i) * 1000, object: { name: `d${i}` } }));
  const first = await access.list({}, owner);
  assert.equal(first.entries.length, 500);
  assert.equal(first.more, true);
  assert.equal(first.entries[0].object.name, 'd519');
  assert.equal(first.entries[499].object.name, 'd20');
  assert.ok(first.entries.every((e, i) => i === 0 || e.t < first.entries[i - 1].t));

  const next = await access.list({ before: first.entries[499].t }, owner);
  assert.equal(next.entries.length, 20);
  assert.equal(next.more, false);
  assert.equal(next.entries[0].object.name, 'd19');
  assert.equal(next.entries[19].object.name, 'd0');
});

test('list: the cursor `next` returns every entry once across pages, though many share a millisecond', async t => {
  const { access } = setup(t);
  // 1,200 entries over 40 distinct times: 30 to a millisecond, so a page of 500 ends inside a group.
  for (let i = 0; i < 1200; i++) access.add(read({ t: T - 100_000 + Math.floor(i / 30) * 1000, object: { name: `d${i}` } }));
  const seen = [];
  let before;
  let pages = 0;
  for (;;) {
    const page = await access.list(before === undefined ? {} : { before }, owner);
    pages++;
    seen.push(...page.entries.map(e => e.object.name));
    if (!page.more) { assert.equal(page.next, undefined); break; }
    assert.equal(page.entries.length, 500);
    assert.equal(typeof page.next, 'string');
    before = page.next;
  }
  assert.equal(pages, 3);
  assert.equal(seen.length, 1200);
  assert.equal(new Set(seen).size, 1200, 'no entry twice');
  // Newest time first; inside one millisecond the one written later first.
  assert.deepEqual(seen, Array.from({ length: 1200 }, (_, i) => `d${1199 - i}`));
  // A plain time is still a cursor: entries strictly before it.
  assert.equal((await access.list({ before: T - 100_000 + 1000 }, owner)).entries.length, 30);
});

test('bucketOf: a user or by that is null or empty is not a signed-in person', async t => {
  const { access } = setup(t, { caps: { nosession: 1, read: 100_000 } });
  assert.equal(access.add(failed({ user: null })), false);
  assert.equal(access.add(failed({ user: '' })), false);
  assert.equal(access.add(failed({ user: undefined, by: '' })), false);
  assert.equal(access.add(failed({ user: 7 })), false);
  assert.ok(access.add(failed({ user: 'linh' })), 'a signed-in person is never dropped');
  assert.ok(access.add(failed({ user: undefined, by: 'admin' })));
});

test('list: entries are in order of their time whatever the order they were written in', async t => {
  const { access } = setup(t);
  for (const minutes of [5, 1, 9, 3]) access.add(read({ t: T - minutes * MIN, object: { name: `m${minutes}` } }));
  assert.deepEqual((await access.list({}, owner)).entries.map(e => e.object.name), ['m1', 'm3', 'm5', 'm9']);
});

test('list: reads the month files from the newest and stops when the page is full', async t => {
  const { access } = setup(t);
  for (let i = 0; i < 3; i++) access.add(read({ t: Date.UTC(2026, 10, 20) + i * 1000, object: { name: `nov${i}` } }));
  for (let i = 0; i < 501; i++) access.add(read({ t: T - (501 - i) * 1000, object: { name: `dec${i}` } }));
  const first = await access.list({ days: 90 }, owner);
  assert.equal(first.months, 1, 'November was not read');
  assert.equal(first.entries.length, 500);
  assert.equal(first.more, true);
  const next = await access.list({ days: 90, before: first.entries[499].t }, owner);
  assert.equal(next.months, 2);
  assert.deepEqual(next.entries.map(e => e.object.name), ['dec0', 'nov2', 'nov1', 'nov0']);
  assert.equal(next.more, false);
});

test('list: days, kind, user, project, what', async t => {
  const { access } = setup(t);
  access.add(read({ t: T - 1 * DAY, tag: 'a' }));
  access.add(read({ t: T - 10 * DAY, tag: 'b', user: 'minh', p: 'p2', what: 'log' }));
  access.add(read({ t: T - 40 * DAY, tag: 'c', what: 'artifact' }));
  access.add(read({ t: T - 100 * DAY, tag: 'd' }));
  access.add(account({ t: T - 2 * DAY, tag: 'e' }));
  access.add(failed({ t: T - 2 * DAY, tag: 'f', typed: 'root' }));
  const tags = async filter => (await access.list(filter, owner)).entries.map(e => e.tag).sort().join('');
  assert.equal(await tags({}), 'aef', 'seven days by default');
  assert.equal(await tags({ days: 7 }), 'aef');
  assert.equal(await tags({ days: '30' }), 'abef');
  assert.equal(await tags({ days: 90 }), 'abcef');
  assert.equal(await tags({ days: 365 }), 'abcdef');
  assert.equal(await tags({ days: 5 }), 'aef', 'a period that is not offered is the shortest');
  assert.equal(await tags({ days: 365, kind: 'read' }), 'abcd');
  assert.equal(await tags({ days: 365, kind: 'security' }), 'ef');
  assert.equal(await tags({ days: 365, user: 'minh' }), 'b');
  assert.equal(await tags({ days: 365, user: 'root' }), 'f', 'the name typed counts as the person for a failed sign-in');
  assert.equal(await tags({ days: 365, project: 'p2' }), 'b');
  assert.equal(await tags({ days: 365, what: 'artifact' }), 'c');
  assert.equal(await tags({ days: 365, what: 'account' }), 'e');
});

test('list: what each role sees', async t => {
  const { access } = setup(t);
  const seed = [
    { tag: 'r1', ...read({ w: 'w1', p: 'p1', user: 'linh' }) },
    { tag: 'r2', ...read({ w: 'w1', p: 'p2', user: 'minh' }) },
    { tag: 'r3', ...read({ w: 'w2', p: 'q1', user: 'linh' }) },
    { tag: 'r4', ...read({ w: 'w1', p: 'p1', user: 'linh', via: 'machine', machine: 'm-1' }) },
    { tag: 'r5', ...read({ w: 'w1', p: undefined, user: 'minh', what: 'library' }) },
    { tag: 's1', ...account({ w: 'w1', ws: ['w1'] }) },
    { tag: 's2', kind: 'security', what: 'signin', method: 'oidc', ok: true, user: 'linh', ws: ['w1', 'w2'], t: T },
    { tag: 's3', ...failed() },
    { tag: 's4', kind: 'security', what: 'waiting', user: 'newcomer', t: T },
    { tag: 's5', ...account({ w: 'w2', ws: ['w2'] }) },
    { tag: 's6', kind: 'security', what: 'signin', method: 'oidc', ok: true, user: 'old', ws: ['w3'], t: T },
    { tag: 's7', kind: 'security', what: 'signin', method: 'password', ok: true, user: 'root', t: T }
  ];
  seed.forEach((entry, i) => access.add({ ...entry, t: T - (seed.length - i) * 1000 }));
  const sees = async may => (await access.list({}, may)).entries.map(e => e.tag).sort().join(' ');
  assert.equal(await sees(owner), 'r1 r2 r3 r4 r5 s1 s2 s3 s4 s5 s6 s7', 'an owner sees all, also the entries without a workspace');
  assert.equal(await sees({ role: 'Admin', w: 'w1', user: 'admin' }), 'r1 r2 r4 r5 s1 s2', 'reads of W, security entries with w = W or ws holding W');
  assert.equal(await sees({ role: 'Admin', w: 'w2', user: 'admin' }), 'r3 s2 s5');
  assert.equal(await sees({ role: 'Admin', w: 'w3', user: 'admin' }), 's6', 'an Admin of another workspace sees none of W\'s');
  assert.equal(await sees({ role: 'Admin', w: 'w9', user: 'admin' }), '');
  assert.equal(await sees({ role: 'Lead', w: 'w1', user: 'lead', projects: ['p1'] }), 'r1 r4 s1 s2', 'the reads of the projects given, the security entries of W');
  assert.equal(await sees({ role: 'Lead', w: 'w1', user: 'lead', projects: [] }), 's1 s2');
  assert.equal(await sees({ role: 'Member', w: 'w1', user: 'linh' }), 'r1 r4', 'their own reads in W, by the web and by their machines');
  assert.equal(await sees({ role: 'Member', w: 'w2', user: 'linh' }), 'r3');
  assert.equal(await sees({ role: 'Member', w: 'w1', user: 'minh' }), 'r2 r5');
  // A Viewer sees nothing: the module answers an empty page (the route answers 403 before it asks).
  const viewer = await access.list({}, { role: 'Viewer', w: 'w1', user: 'linh' });
  assert.deepEqual([viewer.entries, viewer.more], [[], false]);
  // No view, no workspace, a role that does not exist, an owner that is not `true`: nothing.
  assert.equal(await sees(undefined), '');
  assert.equal(await sees({}), '');
  assert.equal(await sees({ role: 'Admin', user: 'admin' }), '');
  assert.equal(await sees({ role: 'Root', w: 'w1' }), '');
  assert.equal(await sees({ owner: 'yes', role: 'Viewer', w: 'w1' }), '');
  // The filter works inside the view: a Member cannot ask for another person's reads.
  assert.equal((await access.list({ user: 'minh' }, { role: 'Member', w: 'w1', user: 'linh' })).entries.length, 0);
});

test('prune deletes a month whose last day is over 365 days ago, and older lines are skipped when read', async t => {
  const { access, again, dir } = setup(t);
  access.add(read({ t: Date.UTC(2025, 9, 31, 23, 59, 59), tag: 'oct' }));
  access.add(read({ t: Date.UTC(2025, 10, 30, 23, 59, 59), tag: 'nov' }));
  access.add(read({ t: Date.UTC(2025, 11, 10), tag: 'old' }));
  access.add(read({ t: Date.UTC(2025, 11, 20), tag: 'dec' }));
  access.add(read({ t: T, tag: 'now' }));
  const before = access.size();
  assert.equal(before, readdirSync(dir).reduce((sum, name) => sum + statSync(join(dir, name)).size, 0));
  assert.equal(readdirSync(dir).length, 4);

  // The 365 days end on 2025-12-16 12:00; December 2025 is not over until the 31st.
  assert.deepEqual(access.prune(), ['2025-10.jsonl', '2025-11.jsonl']);
  assert.deepEqual(readdirSync(dir).sort(), ['2025-12.jsonl', '2026-12.jsonl']);
  assert.ok(access.size() < before && access.size() > 0);
  assert.equal(access.size(), readdirSync(dir).reduce((sum, name) => sum + statSync(join(dir, name)).size, 0));
  assert.deepEqual(access.prune(), []);

  const { entries } = await again().list({ days: 365 }, owner);
  assert.deepEqual(entries.map(e => e.tag), ['now', 'dec'], 'the line of 2025-12-10 is older than 365 days');
  // A month file is not named by anything else but its month: other files are not the record's.
  writeFileSync(join(dir, 'notes.txt'), 'x');
  assert.equal(access.size(), readdirSync(dir).filter(name => name !== 'notes.txt').reduce((sum, name) => sum + statSync(join(dir, name)).size, 0));
  assert.deepEqual(access.prune(), []);
  assert.ok(existsSync(join(dir, 'notes.txt')));
});

test('size is 0 and list is empty before anything is written', async t => {
  const { access, dir } = setup(t);
  assert.equal(access.size(), 0);
  assert.deepEqual(await access.list({}, owner), { entries: [], more: false, months: 0 });
  assert.deepEqual(access.prune(), []);
  assert.equal(existsSync(dir), false, 'reading does not make the folder');
  mkdirSync(dir);
  writeFileSync(join(dir, '2026-12.jsonl'), 'not json\n\n{"t":1}\n');
  assert.deepEqual((await access.list({}, owner)).entries, [], 'lines that are not entries are skipped');
});

test('the limits are the spec\'s', () => {
  assert.equal(limits.page, 500);
  assert.equal(limits.keepDays, 365);
  assert.deepEqual(limits.periods, [7, 30, 90, 365]);
  assert.equal(limits.capNoSession, 2 * 1024 * 1024);
  assert.equal(limits.capReads, 50 * 1024 * 1024);
  assert.equal(limits.readWindowMs, HOUR);
  assert.equal(limits.securityWindowMs, MIN);
});
