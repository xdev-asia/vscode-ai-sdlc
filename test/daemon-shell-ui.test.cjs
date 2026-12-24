// The dialogs of a core on the `ui` channel of a real /ws (src/daemon/shell-ui.ts; check 2.2 of the phase 2 plan).
const assert = require('node:assert/strict');
const { mkdirSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { open, until } = require('./daemon-page.cjs');
const { noticeLimit, UiUnavailable } = require('../dist/daemon/shell-ui.js');

/** The dialogs of a project of a running daemon. */
async function dialogs(t) {
  const it = await open(t);
  const path = await it.project('app');
  const { host } = await it.daemon.cores.open(path);
  return { ...it, path, ui: host.ui };
}
const asked = kind => message => message.channel === 'ui' && message.type === 'request' && message.kind === kind;
const answer = (page, { id }, value) => page.send({ channel: 'ui', type: 'answer', id, value });

test('a question with no page open is refused at once with the reason, and a page answers it', { timeout: 60_000 }, async t => {
  const { ui, page, path } = await dialogs(t);
  for (const ask of [() => ui.notify('warning', 'Merge it?', { modal: true, buttons: ['Merge'] }), () => ui.pick([{ label: 'a' }], { title: 'Pick' }), () => ui.pickMany([{ label: 'a' }], { title: 'Pick' }), () => ui.input({ title: 'Name' }), () => ui.pickFile({ title: 'File' }), () => ui.copy('x')]) {
    await assert.rejects(Promise.resolve().then(ask), error => error instanceof UiUnavailable && /No xDev AI page is open to answer: .+\. Open it with xdev-ai open\./.test(error.message));
  }
  assert.equal(await ui.openExternal('https://example.com'), false);
  const tab = await page();
  const merged = ui.notify('warning', 'Merge it?', { modal: true, detail: 'Into main', buttons: ['Merge'] });
  const request = await tab.next(asked('notify'));
  assert.deepEqual([request.project, request.payload], [{ path, name: 'app' }, { level: 'warning', text: 'Merge it?', buttons: ['Merge'], modal: true, detail: 'Into main' }]);
  answer(tab, request, 'Merge');
  assert.equal(await merged, 'Merge');
  await tab.next(message => message.type === 'settled' && message.id === request.id);
});

test('an answer that is no button, no item or no text of the question is no yes', { timeout: 60_000 }, async t => {
  const { ui, page } = await dialogs(t);
  const tab = await page();
  const notice = ui.notify('warning', 'Merge it?', { modal: true, buttons: ['Merge'] });
  answer(tab, await tab.next(asked('notify')), 'Push');
  assert.equal(await notice, undefined);
  const items = [{ label: 'a' }, { label: 'b' }];
  const picked = ui.pick(items);
  const pick = await tab.next(asked('pick'));
  answer(tab, pick, 7);
  await tab.next(message => message.type === 'invalid' && message.id === pick.id);
  answer(tab, pick, 1);
  assert.equal(await picked, items[1]);
  const several = ui.pickMany([{ label: 'a' }, { label: 'b', picked: true }, { label: 'c' }]);
  const many = await tab.next(asked('pickMany'));
  assert.deepEqual(many.payload.picked, [1]);
  answer(tab, many, [2, 0, 0]);
  assert.deepEqual((await several).map(item => item.label), ['a', 'c']);
});

test('a text that does not fit keeps the dialog open with the reason, and Cancel gives nothing', { timeout: 60_000 }, async t => {
  const { ui, page } = await dialogs(t);
  const tab = await page();
  const typed = ui.input({ title: 'Branch', validate: value => (value === 'main' ? undefined : 'Enter main.') });
  const request = await tab.next(asked('input'));
  answer(tab, request, 'other');
  assert.equal((await tab.next(message => message.type === 'invalid')).message, 'Enter main.');
  answer(tab, request, 'main');
  assert.equal(await typed, 'main');
  const cancelled = ui.input({ title: 'Second' });
  tab.send({ channel: 'ui', type: 'cancel', id: (await tab.next(message => asked('input')(message) && message.payload.title === 'Second')).id });
  assert.equal(await cancelled, undefined);
});

test('the first answer of two pages wins, and a page that opens later gets what still waits', { timeout: 60_000 }, async t => {
  const { ui, page } = await dialogs(t);
  const [one, two] = [await page(), await page()];
  const choice = ui.notify('info', 'Which?', { modal: true, buttons: ['One', 'Two'] });
  const request = await one.next(asked('notify'));
  await two.next(asked('notify'));
  const late = await page();
  assert.deepEqual(late.got.find(message => message.type === 'pending').requests.map(({ id }) => id), [request.id]);
  answer(two, request, 'Two');
  assert.equal(await choice, 'Two');
  await one.next(message => message.type === 'settled' && message.id === request.id);
  answer(one, request, 'One');
  const after = await page();
  assert.deepEqual(after.got.find(message => message.type === 'pending').requests, []);
});

test('notices wait for a page, and only the newest ones', { timeout: 60_000 }, async t => {
  const { ui, page } = await dialogs(t);
  const first = ui.notify('info', 'notice 0');
  for (let n = 1; n <= noticeLimit; n++) void ui.notify('info', `notice ${n}`);
  assert.equal(await first, undefined);
  const tab = await page();
  const texts = tab.got.find(message => message.type === 'pending').requests.map(({ payload }) => payload.text);
  assert.deepEqual([texts.length, texts[0], texts.at(-1)], [noticeLimit, 'notice 1', `notice ${noticeLimit}`]);
});

test('work with a progress notice runs without a page; Cancel reaches it, and its end closes the notice', { timeout: 60_000 }, async t => {
  const { ui, page } = await dialogs(t);
  assert.equal(await ui.progress({ title: 'Quiet' }, async () => 5), 5);
  const tab = await page();
  const work = ui.progress({ title: 'Index…', cancellable: true }, async (signal, report) => { report('api'); await until(() => signal.aborted, 'the cancel'); return 'stopped'; });
  const request = await tab.next(asked('progress'));
  assert.equal((await tab.next(message => message.type === 'report')).message, 'api');
  tab.send({ channel: 'ui', type: 'cancel', id: request.id });
  assert.equal(await work, 'stopped');
  await tab.next(message => message.type === 'settled' && message.id === request.id);
});

test('files, texts and diffs go to the page that was used last, and a file that is no text is refused', { timeout: 60_000 }, async t => {
  const { ui, page, path } = await dialogs(t);
  const [one, two] = [await page(), await page()];
  two.send({ channel: 'ui', type: 'cancel', id: 'nothing' });
  await new Promise(resolve => setTimeout(resolve, 50));
  writeFileSync(join(path, 'a.md'), '# A\n');
  writeFileSync(join(path, 'b.bin'), Buffer.from([1, 0, 2]));
  await ui.openFile(join(path, 'a.md'), { line: 3 });
  await ui.showDiff({ content: 'old' }, { path: join(path, 'a.md') }, 'a.md (branch)');
  const shown = await until(() => { const found = two.got.filter(message => message.type === 'show'); return found.length === 2 && found; }, 'two views');
  assert.deepEqual(shown.map(({ kind, title, content, left, right, line, language }) => ({ kind, title, content, left, right, line, language })), [
    { kind: 'text', title: join(path, 'a.md'), content: '# A\n', left: undefined, right: undefined, line: 3, language: 'markdown' },
    { kind: 'diff', title: 'a.md (branch)', content: undefined, left: 'old', right: '# A\n', line: undefined, language: undefined }
  ]);
  assert.equal(one.got.some(message => message.type === 'show'), false);
  await assert.rejects(Promise.resolve(ui.openFile(join(path, 'b.bin'))), /is not a text file/);
});

test('a file is picked by its path, checked by the daemon; only a web address opens in the browser', { timeout: 60_000 }, async t => {
  const { ui, page, path } = await dialogs(t);
  const tab = await page();
  mkdirSync(join(path, 'docs'));
  writeFileSync(join(path, 'a.txt'), 'x');
  const picked = ui.pickFile({ title: 'Folder', folders: true });
  const request = await tab.next(asked('pickFile'));
  for (const wrong of ['docs', join(path, 'a.txt'), join(path, 'none'), 5]) answer(tab, request, wrong);
  await until(() => tab.got.filter(message => message.type === 'invalid').length === 4, 'four refusals');
  answer(tab, request, join(path, 'docs'));
  assert.equal(await picked, join(path, 'docs'));
  for (const url of ['file:///etc/passwd', 'javascript:alert(1)']) assert.equal(await ui.openExternal(url), false);
  const opened = ui.openExternal('https://example.com/mr/1');
  answer(tab, await tab.next(asked('openExternal')), true);
  assert.equal(await opened, true);
});
