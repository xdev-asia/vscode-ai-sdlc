// How the server of the operations web puts a file in its place (server/files.cjs).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { moveFile, replaceFile } = require('../server/files.cjs');

/** A folder with a file and the one that is to take its place. `refusals` are the errors of the first tries to rename. */
function open(t, refusals = []) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'xdev-ops-files-')), from = join(dir, 'a.json.tmp'), to = join(dir, 'a.json');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  fs.writeFileSync(from, 'new');
  fs.writeFileSync(to, 'old');
  const { renameSync } = fs;
  let tries = 0;
  t.mock.method(fs, 'renameSync', (...args) => {
    const code = typeof refusals === 'string' ? refusals : refusals[tries];
    tries++;
    if (code) throw Object.assign(new Error(`${code}: operation not permitted, rename`), { code });
    return renameSync(...args);
  });
  return { dir, from, to, tries: () => tries, text: () => fs.readFileSync(to, 'utf8') };
}

test('on Windows a file that another program reads for a moment is replaced once it is free', t => {
  const { from, to, tries, text } = open(t, ['EPERM', 'EACCES', 'EBUSY']);
  moveFile(from, to, true);
  assert.deepEqual([text(), tries()], ['new', 4]);
});

test('one that stays in use keeps its text, and the error is told', t => {
  const { from, to, tries, text } = open(t, 'EPERM');
  assert.throws(() => moveFile(from, to, true), { code: 'EPERM' });
  assert.equal(text(), 'old');
  assert.ok(tries() > 10);
});

test('elsewhere, and for an error that does not pass, it is tried once', t => {
  for (const [code, windows] of [['EPERM', false], ['ENOSPC', true]]) {
    const { from, to, tries, text } = open(t, code);
    assert.throws(() => moveFile(from, to, windows), { code });
    assert.deepEqual([text(), tries()], ['old', 1]);
    t.mock.restoreAll();
  }
});

test('a text is written beside the file and is private; its folder is made', t => {
  const { dir } = open(t), file = join(dir, 'docs', 'x', 'b.md');
  replaceFile(file, 'one');
  replaceFile(file, 'two');
  assert.equal(fs.readFileSync(file, 'utf8'), 'two');
  assert.deepEqual(fs.readdirSync(join(dir, 'docs', 'x')), ['b.md']);
  if (process.platform !== 'win32') assert.deepEqual([fs.statSync(file).mode & 0o777, fs.statSync(join(dir, 'docs')).mode & 0o777], [0o600, 0o700]);
});

test('no other file of the server renames by itself', () => {
  const server = join(__dirname, '..', 'server');
  const others = fs.readdirSync(server).filter(name => name.endsWith('.cjs') && name !== 'files.cjs' && /\brename(Sync)?\(/.test(fs.readFileSync(join(server, name), 'utf8')));
  assert.deepEqual(others, []);
});
