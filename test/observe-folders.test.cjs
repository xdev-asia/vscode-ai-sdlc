const assert = require('node:assert/strict');
const { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { hideFolders, mapTexts } = require('../dist/observe-folders.js');
const { redactSecrets } = require('../dist/observe.js');

const posix = { skip: process.platform === 'win32' && 'the paths here are those of a Unix computer' };

test('a folder of this computer is replaced by what it is, the innermost one first, and only as a whole name', posix, () => {
  const hide = hideFolders([{ path: '/home/linh', as: '~' }, { path: '/home/linh/.xdev', as: '<data>' }, { path: '/home/linh/code/shop', as: 'shop' }]);
  for (const [text, shown] of [
    ['Read /home/linh/code/shop/src/a.ts', 'Read shop/src/a.ts'],
    ['EACCES: /home/linh/.xdev/claude/1f2e/settings.json, open', 'EACCES: <data>/claude/1f2e/settings.json, open'],
    ['cat "/home/linh/notes.txt" && cd /home/linh', 'cat "~/notes.txt" && cd ~'],
    ['HOME=/home/linh; it is in /home/linh.', 'HOME=~; it is in ~.'],
    ['/home/linh2/x, /home/linh-old, /home/linh.bak and src/home/linh/x stay', '/home/linh2/x, /home/linh-old, /home/linh.bak and src/home/linh/x stay'],
    ['https://git.example.com/home/linh/x stays', 'https://git.example.com/home/linh/x stays'],
    ['//home//linh/x', '~/x'],
    // A text that was cut inside a folder keeps none of it.
    ['The step failed in /home/lin…', 'The step failed in …'],
    ['The step failed in /home/linh/code/sh…', 'The step failed in ~/code/sh…'],
    ['Nothing to hide…', 'Nothing to hide…'], ['either/or…', 'either/or…']
  ]) assert.equal(hide(text), shown);
  assert.equal(hideFolders([{ path: '/', as: 'root' }])('/etc/hosts'), '/etc/hosts', 'the root is in every path');
});

test('a folder that is a link is hidden under both names', posix, t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'xdev-hide-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'real'));
  symlinkSync(join(root, 'real'), join(root, 'link'));
  assert.equal(hideFolders([{ path: join(root, 'link'), as: 'shop' }])(`${root}/link/a and ${root}/real/a`), 'shop/a and shop/a');
});

test('a folder is found as Windows writes it: either separator, doubled, and in any case', { skip: process.platform !== 'win32' && 'only Windows has these paths' }, () => {
  const hide = hideFolders([{ path: 'C:\\Users\\Linh', as: '~' }]);
  for (const text of ['C:\\Users\\Linh\\a', 'c:/users/linh/a', 'C:\\\\Users\\\\Linh\\\\a']) assert.match(hide(text), /^~[\\/]+a$/);
  assert.equal(hide('C:\\Users\\Linhh'), 'C:\\Users\\Linhh');
});

test('every text of a value is changed, and nothing else', () => {
  assert.deepEqual(mapTexts({ a: 'x', b: [1, 'y', { c: 'z', d: null, e: undefined, f: true }] }, text => `${text}!`), { a: 'x!', b: [1, 'y!', { c: 'z!', d: null, e: undefined, f: true }] });
});

test('the start of a secret where a text was cut is hidden too', () => {
  assert.equal(redactSecrets('Deploy with ghp_ABCDEFGHIJ…'), 'Deploy with ***…');
  assert.equal(redactSecrets('Deploy with xdo_a…'), 'Deploy with ***…');
  assert.equal(redactSecrets('Use sk-learn for this'), 'Use sk-learn for this');
});
