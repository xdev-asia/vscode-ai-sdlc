// Check 2.5 of the phase 2 plan: two hosts on the state of one project. What one runs shows as running elsewhere in the other, which starts nothing.
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { SquadChat } = require('../dist/squad-chat.js');
const { SquadStore } = require('../dist/squad.js');
const { FileMemento } = require('../dist/squad-state.js');

test('a run of one host is remote in the other until it ends', { timeout: 30_000 }, async t => {
  const folder = mkdtempSync(join(tmpdir(), 'xdev-two-hosts-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const accounts = { read: async () => ({ accounts: [] }) };
  const host = () => { const state = new FileMemento(join(folder, 'project.json')); return new SquadChat(state, accounts, new SquadStore(state), () => {}); };
  const [one, two] = [host(), host()];
  let end;
  const { finished } = await one.launch('Lead is planning', undefined, () => {}, () => new Promise(resolve => { end = resolve; }));
  assert.equal(one.snapshot().remote, false);
  assert.equal(two.snapshot().remote, true, 'the other host sees it');
  await assert.rejects(two.send('Do something'), /is running a Squad step for this workspace/);
  end();
  await finished;
  assert.equal(two.snapshot().remote, false);
});
