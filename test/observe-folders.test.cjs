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
    ['Nothing to hide…', 'Nothing to hide…'], ['either/or…', 'either/or…'],
    // Also where the text goes on after the cut, and where a later folder starts as the first one does.
    ['“Fix /home/li…”: a worker starts now', '“Fix …”: a worker starts now'], ['Fix /home/linh/code/shop/h…', 'Fix shop/h…'], ['Fix /home/h…', 'Fix /home/h…'], ['Fix /home/…', 'Fix /home/…'],
    // As an option of a compiler, in an address, and as Claude Code names the folder of a project.
    ['cc -I/home/linh/inc -L/home/linh/lib x.c', 'cc -I~/inc -L~/lib x.c'], ['file:///home/linh/a and file%3A%2F%2F%2Fhome%2Flinh%2Fa', 'file:~/a and file%3A~%2Fa'],
    ['ls ~/.claude/projects/-home-linh-code-shop/memory', 'ls ~/.claude/projects/shop/memory'], ['cat projects/-home-linh-other/x', 'cat projects/~-other/x'], ['a-home-linh-b stays', 'a-home-linh-b stays']
  ]) assert.equal(hide(text), shown);
  assert.equal(hideFolders([{ path: '/', as: 'root' }])('/etc/hosts'), '/etc/hosts', 'the root is in every path');
  assert.equal(hideFolders([{ path: '/srv/shared/shop', as: 'shop' }])('Fix /srv/shared/s… | done'), 'Fix … | done');
  // A folder at the root of the disk, as in a container, reads as an address of the app: only a path into it is hidden.
  const container = hideFolders([{ path: '/app', as: 'app' }, { path: '/data', as: '<data>' }]);
  for (const [text, shown] of [['Serve the UI at /app', 'Serve the UI at /app'], ['GET /data returns 200', 'GET /data returns 200'], ['read /data/claude/1f2e/settings.json', 'read <data>/claude/1f2e/settings.json'], ['src/data/x', 'src/data/x']]) {
    assert.equal(container(text), shown);
  }
});

test('a folder is hidden after an escape, in an address with a space or an accent, and however the text was cut', posix, () => {
  const hide = hideFolders([{ path: '/home/linh', as: '~' }, { path: '/home/linh/code/shop', as: 'shop' }]);
  for (const [text, shown] of [
    ['{"error":"ENOENT\\n/home/linh/code/shop/a.ts"}', '{"error":"ENOENT\\nshop/a.ts"}'], ['a\\t/home/linh/x', 'a\\t~/x'], ['\u001b[32m/home/linh/x\u001b[0m', '\u001b[32m~/x\u001b[0m'], ['\u001b[1;31m/home/linh', '\u001b[1;31m~'],
    ['ls projects/-home-lin…', 'ls projects/…'], ['ls projects/-home-linh-code-sh…', 'ls projects/~-code-sh…'], ['cat /home/li... next', 'cat ... next'], ['Read /home/lin\n[Truncated]', 'Read \n[Truncated]'],
    ['Wait ... then', 'Wait ... then'], ['either/or...', 'either/or...'], ['a -h… stays', 'a -h… stays'], ['src/n/home/linh stays', 'src/n/home/linh stays'],
    ['route /home/... renders', 'route /home/... renders'], ['cat /home/li [truncated]', 'cat  [truncated]'], ['cat /home/lin(truncated)', 'cat (truncated)']
  ]) assert.equal(hide(text), shown);
  const accent = hideFolders([{ path: '/home/trần', as: '~' }, { path: '/srv/Dự án/My Shop', as: 'shop' }]);
  for (const [text, shown] of [
    ['file:///home/tr%E1%BA%A7n/x', 'file:~/x'], ['file:///home/tr%e1%ba%a7n/x', 'file:~/x'], ['/home/trần/x'.normalize('NFD'), '~/x'], ['open /srv/Dự\\ án/My\\ Shop/a', 'open shop/a'],
    ['file:///srv/D%E1%BB%B1%20%C3%A1n/My%20Shop/a', 'file:shop/a'], ['/home/trần2/x', '/home/trần2/x'], ['/home/trầnă/x', '/home/trầnă/x'], ['“/home/trần”', '“~”'], ['/home/trần…', '~…'], ['file:///home/tr%E1%BA…', 'file:…'], ['file:///home/tr%E1%BA%A7…', 'file:…'], ['{"p":"/home/tr\\u1ea7n/x"}', '{"p":"~/x"}']
  ]) assert.equal(accent(text), shown);
  const windows = hideFolders([{ path: 'C:\\Users\\Linh Nguyen', as: '~' }], true);
  for (const [text, shown] of [['file:///c%3A/Users/Linh%20Nguyen/x', 'file:~/x'], ['error\\nC:\\Users\\Linh Nguyen\\x', 'error\\n~\\x'], ['C:\\Users\\Linh N...', '...']]) assert.equal(windows(text), shown);
});

test('a long row of separators takes no time', () => {
  const hide = hideFolders([{ path: '/home/linh/code/shop', as: 'shop' }, { path: '/home/linh', as: '~' }]), started = performance.now();
  for (const text of ['/'.repeat(200_000), '/home'.repeat(40_000), '-home'.repeat(40_000), `${'/'.repeat(100_000)}…`]) hide(text);
  assert.ok(performance.now() - started < 2_000, `${Math.round(performance.now() - started)} ms`);
});

test('a folder that is a link is hidden under both names', posix, t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'xdev-hide-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'real'));
  symlinkSync(join(root, 'real'), join(root, 'link'));
  assert.equal(hideFolders([{ path: join(root, 'link'), as: 'shop' }])(`${root}/link/a and ${root}/real/a`), 'shop/a and shop/a');
});

test('a folder is found as Windows writes it: either separator, doubled, and in any case', () => {
  const hide = hideFolders([{ path: 'C:\\Users\\Linh', as: '~' }], true);
  // As Git Bash, WSL and an address write the disk, with the short name of a long folder, and cut.
  for (const [text, shown] of [
    ['cat /c/Users/linh/.ssh/config', 'cat ~/.ssh/config'], ['/mnt/c/Users/linh/a', '~/a'], ['file:///c%3A/Users/linh/a', 'file:~/a'], ['file:///C:/Users/linh/a', 'file:~/a'], ['\\\\?\\C:\\Users\\linh\\a', '~\\a'],
    ['C:/Users/li… next', '… next'], ['c:\\users\\li…', '…'], ['/c/Users/li…', '…'], ['projects\\C--Users-Linh-code', 'projects\\~-code'], ['abc:/x', 'abc:/x'], ['C:/Users/other', 'C:/Users/other']
  ]) assert.equal(hide(text), shown);
  assert.equal(hideFolders([{ path: 'C:\\Users\\LinhNguyen', as: '~' }], true)('C:\\Users\\LINHNG~1\\AppData'), '~\\AppData');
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

test('a folder that is not sent is hidden under its name too, where a path starts with it', posix, () => {
  const hide = hideFolders([{ path: '/work/quarry', as: '<folder>', names: { any: ['quarry', 'The Quarry'], start: ['quarry', 'The Quarry'] } }, { path: '/work/tools', as: '<folder>', names: { any: ['tools'], start: [] } }, { path: '/work/shop', as: 'shop' }]);
  for (const [text, hidden] of Object.entries({
    '../quarry/a.ts': '<folder>/a.ts', '../../work/quarry/a.ts': '<folder>/a.ts', 'src/../../quarry': 'src/<folder>', 'see (../quarry), then': 'see (<folder>), then', '"..\\\\quarry\\\\a.ts"': '"<folder>\\\\a.ts"',
    'quarry/src/a.ts': '<folder>/src/a.ts', './quarry/a.ts': '<folder>/a.ts', 'in `quarry/a.ts`': 'in `<folder>/a.ts`', 'a\nquarry/a.ts': 'a\n<folder>/a.ts', 'one\\nquarry/a.ts': 'one\\n<folder>/a.ts', 'The Quarry/a.ts': '<folder>/a.ts',
    '../tools/a.ts': '<folder>/a.ts', '/work/quarry/a.ts': '<folder>/a.ts'
  })) assert.equal(hide(text), hidden, text);
  for (const text of ['tools/a.ts', 'src/quarry/a.ts', 'https://git.example.com/quarry/a', 'quarry', 'my-quarry/a.ts', '../quarry-2/a.ts', 'quarry.md/x', '../shop/a.ts', 'wait... quarry is next', '~quarry/a']) assert.equal(hide(text), text);
  const long = '../'.repeat(20_000), started = Date.now();
  for (const text of [long, `${long}a`, 'a/'.repeat(20_000), 'quarry'.repeat(20_000)]) hide(text);
  assert.ok(Date.now() - started < 2_000);
});
