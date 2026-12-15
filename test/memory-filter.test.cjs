// The memory filter (spec 2026-12-15, part 4, acceptance check 4): what is refused and what is not, the message that
// says why without repeating the text, and scripts/check-memory.cjs over a folder. Every fixture is made up.
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { checkMemoryText, memoryRefusal } = require('../dist/memory-filter.js');

/** A stand-in account list: a display name, an id, a profile folder UUID and the OS user name. */
const accountNames = ['Duy Work', 'claude:3f2a9c1e-7b44-4d0e-9a51-0c6d1e8f2b77', '3f2a9c1e-7b44-4d0e-9a51-0c6d1e8f2b77', 'someuser', 'Al', 'x'];
const kinds = text => checkMemoryText(text, { accountNames }).map(finding => finding.kind);

test('an empty or ordinary note has no finding', () => {
  assert.deepEqual(checkMemoryText('', { accountNames }), []);
  assert.deepEqual(checkMemoryText('Tax rounding is done in cents; round each line.', { accountNames }), []);
  assert.deepEqual(checkMemoryText('Tax rounding is done in cents.'), [], 'the account list is optional');
});

test('each refusal gives the kind and a position, and never the matched text', () => {
  const cases = [
    ['see C:/Users/someone/app/x.ts', 'path-windows', 4],
    ['see C:\\Users\\jo\\x', 'path-windows', 4],
    ['share is \\\\srv\\share\\x', 'path-windows', 9],
    ['set %USERPROFILE%\\x', 'path-windows', 4],
    ['open file:///tmp/x', 'path-windows', 5],
    ['mail jo@corp.com about it', 'email', 5],
    ['mail jo.k@corp.com about it', 'email', 5],
    ['run /home/jo/app', 'path-home', 4],
    ['see ~/.claude', 'path-home', 4],
    ['cd $HOME/x', 'path-home', 3],
    ['see /Users/jo/x', 'path-home', 4],
    ['in /root alone', 'path-home', 3],
    ['bash /c/Users/jo/x', 'path-home', 5],
    ['read /etc/hosts', 'path-posix', 5],
    ['see /var/log/x', 'path-posix', 4],
    ['mounted /Volumes/Data', 'path-posix', 8],
    ['build in /tmp/build/x', 'path-posix', 9],
    ['(see /var/log/x)', 'path-posix', 5],
    ['x=/etc/hosts', 'path-posix', 2],
    ['a disk /dev/sda1', 'path-posix', 7]
  ];
  for (const [text, kind, offset] of cases) {
    const found = checkMemoryText(text, { accountNames });
    assert.equal(found.length, 1, text);
    assert.deepEqual(found[0], { kind, offset, line: 1 }, text);
    assert.deepEqual(Object.keys(found[0]).sort(), ['kind', 'line', 'offset'], 'only the kind and the position');
    const message = memoryRefusal(found);
    assert.match(message, new RegExp(`\\(character ${offset + 1}\\)`), text);
    const secret = text.slice(offset).split(/[\s)]/)[0].replace(/^[=(]/, '');
    assert.ok(secret.length >= 3 && !message.includes(secret), `${text}: the message repeats ${secret}`);
  }
});

test('account names, ids and the user name match as whole words, in any case, from 3 characters', () => {
  assert.deepEqual(kinds('Ask Duy Work for it'), ['account']);
  assert.deepEqual(kinds('ask duy   WORK for it'), ['account']);
  assert.deepEqual(kinds('profile claude:3f2a9c1e-7b44-4d0e-9a51-0c6d1e8f2b77 is full'), ['account']);
  assert.deepEqual(kinds('folder 3F2A9C1E-7B44-4D0E-9A51-0C6D1E8F2B77'), ['account']);
  assert.deepEqual(kinds('owned by SomeUser.'), ['account']);
  const found = checkMemoryText('Ask Duy Work', { accountNames });
  assert.deepEqual(found, [{ kind: 'account', offset: 4, line: 1 }]);
  assert.match(memoryRefusal(found), /the name of an account on this machine \(character 5\)/);
  assert.ok(!memoryRefusal(found).includes('Duy'), 'the name is not repeated');
  // Not a whole word, or too short.
  assert.deepEqual(kinds('someusers and unsomeuser'), []);
  assert.deepEqual(kinds('Al said x is 3'), [], 'a name of 1 or 2 characters is not checked');
  assert.deepEqual(checkMemoryText('Ask Duy Work', { accountNames: ['  ', 'Du'] }), []);
  // A name with regular expression characters is a literal.
  assert.deepEqual(checkMemoryText('team (a+b) here', { accountNames: ['(a+b)'] }).map(item => item.kind), ['account']);
  assert.deepEqual(checkMemoryText('team aab here', { accountNames: ['a+b'] }), []);
});

test('what is not refused', () => {
  const allowed = [
    'user@example.com', 'user@example.org', 'user@mail.example.net', 'who@host.invalid', 'who@host.test', 'who@db.localhost',
    'git@github.com:owner/repo', 'git@host/path', '@types/node', '@scope/pkg', 'lodash@4.17.21', 'react@18.2.0-rc.1',
    'http://x/y', 'https://host/var/x', 'Note:/', 'a:b', 'GET /api/users', 'POST /v1/orders', 'src/billing/**', 'src/etc/x', 'src/home/page.ts',
    '<home>/x', '<drive>/x', '<home>/app', '<account> and <repo>', '2>/dev/null', 'cmd > /dev/null', '(see /dev/stderr)', 'use /dev/urandom.',
    'a bare /tmp', 'a bare /dev', 'a bare /bin', 'a bare /lib', 'and/or', 'a/b/c', 'ratio 3/4'
  ];
  for (const text of allowed) assert.deepEqual(checkMemoryText(text, { accountNames }), [], text);
});

test('the boundary decides whether a slash starts a path', () => {
  assert.deepEqual(kinds('(see /var/log/x)'), ['path-posix']);
  assert.deepEqual(kinds('=/etc/hosts'), ['path-posix']);
  assert.deepEqual(kinds('"/home/jo"'), ['path-home']);
  assert.deepEqual(kinds('a,/etc/hosts'), ['path-posix']);
  assert.deepEqual(kinds('src/etc/x'), []);
  assert.deepEqual(kinds('https://host/var/x'), []);
  assert.deepEqual(kinds('x:/etc/hosts'), ['path-windows'], 'a letter, a colon and a slash is a drive');
  assert.deepEqual(kinds('/dev/null'), []);
  assert.deepEqual(kinds('/dev/nullx'), ['path-posix'], 'only the listed device names are allowed');
});

test('one finding for one match, in order, with the line of each', () => {
  const found = checkMemoryText('first line\nmail jo@corp.com\r\nthird C:/Users/jo and /etc/hosts', { accountNames });
  assert.deepEqual(found, [
    { kind: 'email', offset: 16, line: 2 },
    { kind: 'path-windows', offset: 35, line: 3 },
    { kind: 'path-posix', offset: 51, line: 3 }
  ]);
  // A Windows path in Git Bash form holds one finding, not two.
  assert.equal(checkMemoryText('C:/Users/jo/x', { accountNames }).length, 1);
  assert.equal(checkMemoryText('/c/Users/jo/x', { accountNames }).length, 1);
});

test('the refusal message says what and where, with a way out, and nothing when there is no finding', () => {
  assert.equal(memoryRefusal([]), '');
  const one = memoryRefusal([{ kind: 'email', offset: 40, line: 1 }]);
  assert.match(one, /^This memory note was not saved: it contains an email address \(character 41\)\./);
  assert.match(one, /<home>/);
  assert.match(one, /add it again\.$/);
  const words = {
    'path-windows': 'an absolute Windows path', 'path-home': 'a home folder path', 'path-posix': 'a path to a system folder', account: 'the name of an account on this machine'
  };
  for (const [kind, words_] of Object.entries(words)) assert.match(memoryRefusal([{ kind, offset: 0, line: 1 }]), new RegExp(`contains ${words_} \\(character 1\\)`));
  assert.match(memoryRefusal([{ kind: 'email', offset: 1, line: 1 }, { kind: 'path-home', offset: 9, line: 1 }, { kind: 'account', offset: 20, line: 1 }]),
    /contains an email address \(character 2\), and 2 more problems/);
});

/** scripts/check-memory.cjs over a folder, as CI runs it. */
function check(...args) {
  return spawnSync(process.execPath, [join(__dirname, '..', 'scripts', 'check-memory.cjs'), ...args], { encoding: 'utf8' });
}

test('check-memory exits 0 for a clean folder and 1, naming file:line: kind, for each failing file', t => {
  const folder = mkdtempSync(join(tmpdir(), 'xdev-check-memory-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  mkdirSync(join(folder, 'squad'));
  writeFileSync(join(folder, 'README.md'), 'What this folder is.\n');
  writeFileSync(join(folder, 'squad', 'good-12345678.md'), '---\nid: "x"\n---\nTax is rounded per line. user@example.com\n');
  writeFileSync(join(folder, 'notes.txt'), 'C:\\Users\\jo\\x is not a Markdown file\n');
  const clean = check(folder);
  assert.equal(clean.status, 0, clean.stderr + clean.stdout);
  assert.match(clean.stdout, /account names not checked here/i);

  writeFileSync(join(folder, 'squad', 'bad-87654321.md'), '---\nid: "y"\n---\nsee C:/Users/someone/x\nmail jo@corp.com\r\nand /etc/hosts\n');
  writeFileSync(join(folder, 'claude.md'), 'Fine.\n');
  const failed = check(folder);
  assert.equal(failed.status, 1);
  const lines = failed.stdout.split('\n').filter(line => /\.md:\d+: /.test(line));
  assert.deepEqual(lines.map(line => line.replace(/^.*[\\/]/, '')), ['bad-87654321.md:4: path-windows', 'bad-87654321.md:5: email', 'bad-87654321.md:6: path-posix']);
  assert.ok(!/someone|corp\.com|hosts/.test(failed.stdout + failed.stderr), 'the matched text is not printed');
  assert.ok(!/good-12345678|README|notes\.txt|claude\.md/.test(failed.stdout + failed.stderr), 'a clean file is not named');
});

test('check-memory says so when the folder does not exist', () => {
  const missing = check(join(tmpdir(), 'xdev-check-memory-missing-folder'));
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /not a folder/);
});

test('an account name that is not text is skipped, never matched as the word "undefined" or "null"', () => {
  const names = [undefined, null, 12345, { name: 'object' }, 'Duy Work'];
  assert.deepEqual(checkMemoryText('the value is undefined or null, and 12345 [object Object]', { accountNames: names }), []);
  assert.deepEqual(checkMemoryText('Ask Duy Work', { accountNames: names }).map(item => item.kind), ['account']);
});

test('the email scan stays linear on a long run of local-part characters, and still finds an address after it', () => {
  const run = 'a.'.repeat(100_000);
  const started = process.hrtime.bigint();
  assert.deepEqual(checkMemoryText(run), []);
  assert.deepEqual(checkMemoryText(`${run}@`), []);
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
  assert.ok(elapsedMs < 2_000, `took ${elapsedMs} ms`);
  // A local part over 64 characters is still an address: its last 64 characters match.
  assert.deepEqual(checkMemoryText(`${'x'.repeat(100)}@corp.com`).map(item => item.kind), ['email']);
});

test('check-memory prints a notice for a symbolic link it skips and for a file over 1 MB', t => {
  const folder = mkdtempSync(join(tmpdir(), 'xdev-check-memory-'));
  const outside = mkdtempSync(join(tmpdir(), 'xdev-check-memory-outside-'));
  t.after(() => { rmSync(folder, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); });
  writeFileSync(join(outside, 'leak.md'), 'mail jo@corp.com\n');
  writeFileSync(join(folder, 'big.md'), `${'x'.repeat(1024 * 1024)}\nmail jo@corp.com\n`);
  writeFileSync(join(folder, 'fine.md'), 'Fine.\n');
  const big = check(folder);
  assert.equal(big.status, 0, big.stdout + big.stderr);
  assert.match(big.stdout, /big\.md: skipped, larger than 1 MB/);
  assert.match(big.stdout, /1 file in .* are clean/);
  let linked = true;
  try {
    symlinkSync(outside, join(folder, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    linked = false;
    t.diagnostic(`this machine cannot create a symbolic link or junction here (${error.code}); the link notice was not checked`);
  }
  if (!linked) return;
  const link = check(folder);
  assert.equal(link.status, 0, 'a file behind the link is not read');
  assert.match(link.stdout, /linked: skipped, a symbolic link or junction is not read/);
});

test('check-memory exits 2 with a message when dist is not built', t => {
  const copy = mkdtempSync(join(tmpdir(), 'xdev-check-memory-nodist-'));
  t.after(() => rmSync(copy, { recursive: true, force: true }));
  mkdirSync(join(copy, 'scripts'));
  copyFileSync(join(__dirname, '..', 'scripts', 'check-memory.cjs'), join(copy, 'scripts', 'check-memory.cjs'));
  const result = spawnSync(process.execPath, [join(copy, 'scripts', 'check-memory.cjs'), copy], { encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /dist\/memory-filter\.js is missing\. Run `npm run build` first\./);
});
