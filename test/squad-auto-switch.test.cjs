// The switch of auto approve: src/squad-auto-switch.ts.
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { autoApproveKey, setAutoApprove } = require('../dist/squad-auto-switch.js');
const { checkSettingValue, lockedSetting } = require('../dist/mcp-settings.js');
const { DaemonSettings } = require('../dist/daemon/settings.js');
const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');

const packageJson = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8'));
const schema = packageJson.contributes.configuration.properties?.[autoApproveKey] ?? [packageJson.contributes.configuration].flat().map(section => section.properties?.[autoApproveKey]).find(Boolean);

function open({ on = false, yes = true, pool = [], seats = { Lead: 'a', Implement: 'b', Review: 'b', Tests: 'c' } } = {}) {
  const asked = [], written = [], audited = [];
  let value = on;
  const host = {
    ui: { notify: async (level, text, options) => { asked.push({ text, ...options }); return yes ? options.buttons[0] : undefined; } },
    settings: { update: async (key, next, level) => { written.push([key, next, level]); value = next === true; } }
  };
  const chat = {
    options: () => ({ autoApprove: value }), changed() {}, directory: async () => ({}), poolProfiles: () => pool,
    agentFor: role => (seats[role] ? { id: seats[role] } : undefined), host: { audit: (...entry) => audited.push(entry) }
  };
  return { asked, written, audited, set: next => setAutoApprove(host, chat, next) };
}

test('turning it on asks once, with what no longer asks and what still does, and writes the person\'s own settings', async () => {
  const { set, asked, written, audited } = open();
  await set();
  assert.equal(asked.length, 1);
  assert.equal(asked[0].modal, true);
  for (const text of [/Requirements and Design stages/, /xdev_squad_approve_all/, /an agent of the VS Code chat that sends a message to Squad or runs Lead's plan/, /still ask: merge, push, deploy, the Release stage, every deletion/, /without a question/]) assert.match(asked[0].detail, text);
  assert.doesNotMatch(asked[0].detail, /needs another account/);
  assert.deepEqual(written, [[autoApproveKey, true, 'user']]);
  assert.deepEqual(audited, [['auto_approve_switch', true, { on: true }]]);
  await set(true);
  assert.equal(asked.length, 1, 'it is on already');
});

test('a no changes nothing; turning it off asks nothing', async () => {
  const no = open({ yes: false });
  await no.set(true);
  assert.deepEqual([no.asked.length, no.written, no.audited], [1, [], []]);
  const off = open({ on: true });
  await off.set();
  assert.deepEqual([off.asked, off.written], [[], [[autoApproveKey, undefined, 'user']]]);
});

test('the question names the roles whose steps would wait, because Lead has their account or none', async () => {
  const one = open({ seats: { Lead: 'a', Implement: 'a', Review: 'a', Tests: 'b' } });
  await one.set(true);
  assert.match(one.asked[0].detail, /Implement, Review use the account of Lead.*needs another account, so their steps wait for you/);
  const none = open({ seats: { Implement: 'a' } });
  await none.set(true);
  assert.match(none.asked[0].detail, /Implement uses the account of Lead, or Lead has none.*its steps wait/);
});

test('with an account pool the question goes by the accounts of the pool, not by those of the roles', async () => {
  const profile = id => ({ provider: 'claude', name: id, configDir: `/profiles/claude/${id}` }), { claudeAgent } = require('../dist/squad-types.js');
  const [lead, ...others] = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'].map(profile), { id } = claudeAgent(lead);
  for (const [pool, seats, why] of [
    [others, { Lead: id, Implement: id }, undefined], [[lead, ...others], { Lead: id, Implement: 'b' }, /The account pool has the account of Lead\. A step that gets it waits/],
    [[lead], { Lead: id }, /only the account of Lead.*every step waits/], [others, {}, /Lead has no account.*every step waits/]
  ]) {
    const { set, asked } = open({ pool, seats });
    await set(true);
    if (why) assert.match(asked[0].detail, why);
    else assert.doesNotMatch(asked[0].detail, /another account/);
  }
});

test('6: it is off by default and a machine setting: a project cannot turn it on, and no MCP client can', t => {
  assert.deepEqual([schema.type, schema.default, schema.scope], ['boolean', false, 'machine']);
  assert.equal(lockedSetting(autoApproveKey), true);
  assert.throws(() => checkSettingValue({ [autoApproveKey]: schema }, autoApproveKey, true), /Only the user changes it/);
  const root = mkdtempSync(join(tmpdir(), 'xdev-auto-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'app'), file = join(root, 'both.code-workspace'), settings = new DaemonSettings({ dataFolder: join(root, 'data') });
  mkdirSync(join(project, '.vscode'), { recursive: true });
  writeFileSync(join(project, '.vscode', 'settings.json'), JSON.stringify({ [autoApproveKey]: true }));
  writeFileSync(file, JSON.stringify({ folders: [{ path: 'app' }], settings: { [autoApproveKey]: true } }));
  for (const path of [project, file]) assert.equal(settings.get(autoApproveKey, path), false, path);
});
