const assert = require('node:assert/strict');
const { test } = require('node:test');
const { QuotaSlots, captureDecision, launchSettingsName, quotaHint, quotaSlotVariable, slotOf } = require('../dist/quota-slots.js');

const account = '/profiles/claude/work';
const other = '/profiles/claude/personal';

/** A registry with a clock and a live-terminal set the test controls. */
function registry() {
  const state = { time: 1_000_000, live: [], counter: 0 };
  const slots = new QuotaSlots({ now: () => state.time, live: () => state.live, id: () => `slot-${++state.counter}` });
  return { slots, state };
}

test('limit 2: of five reservations in a row two get a slot, and accounts do not share slots', () => {
  const { slots } = registry();
  const given = Array.from({ length: 5 }, () => slots.reserve(account, 2));
  assert.deepEqual(given.map(Boolean), [true, true, false, false, false]);
  assert.equal(slots.size(account), 2);
  assert.ok(slots.reserve(other, 2), 'another account has its own slots');
  assert.equal(slots.size(other), 1);
});

test('limit 0 gives no slot and -1 gives every one', () => {
  const { slots } = registry();
  assert.equal(slots.reserve(account, 0), undefined);
  assert.equal(slots.size(account), 0);
  assert.equal(Array.from({ length: 7 }, () => slots.reserve(account, -1)).filter(Boolean).length, 7);
});

test('reservations made in the same turn never exceed the limit', () => {
  const { slots } = registry();
  const results = [];
  for (let index = 0; index < 10; index++) results.push(slots.reserve(account, 2));
  assert.equal(results.filter(Boolean).length, 2);
  assert.equal(slots.size(account), 2);
});

test('captureDecision reserves in the same synchronous turn: two calls with no await give one slot each, never three', () => {
  const { slots } = registry();
  const decide = () => captureDecision({
    provider: 'claude', trusted: true, canCapture: true, signIn: false, platform: 'win32', limit: 2, reserve: () => slots.reserve(account, 2)
  });
  const first = decide();
  const second = decide();
  const third = decide();
  assert.equal(first.capture, true);
  assert.equal(second.capture, true);
  assert.notEqual(first.slot, second.slot);
  assert.equal(third.capture, false);
  assert.equal(slots.size(account), 2);
});

test('a close releases the slot by its slot id, for a terminal that has no terminal id', () => {
  const { slots } = registry();
  const first = slots.reserve(account, 2);
  const second = slots.reserve(account, 2);
  assert.equal(slots.reserve(account, 2), undefined);
  slots.adopt(first, account);
  slots.release(first);
  assert.equal(slots.size(account), 1);
  assert.ok(slots.reserve(account, 2), 'the freed slot is taken again');
  slots.release('unknown');
  assert.equal(slots.size(account), 2);
  assert.ok(second);
});

test('a reservation with no terminal after 30 s is dropped at the next reservation; a younger one is not', () => {
  const { slots, state } = registry();
  slots.reserve(account, 2);
  slots.reserve(account, 2);
  state.time += 29_000;
  assert.equal(slots.reserve(account, 2), undefined, 'still held at 29 s');
  state.time += 2_000;
  assert.ok(slots.reserve(account, 2), 'dropped after 30 s');
});

test('an adopted slot whose terminal is gone from live() is released at the next reservation', () => {
  const { slots, state } = registry();
  const first = slots.reserve(account, 2);
  const second = slots.reserve(account, 2);
  slots.adopt(first, account);
  slots.adopt(second, account);
  state.live = [{ slot: first, configDir: account }, { slot: second, configDir: account }];
  assert.equal(slots.reserve(account, 2), undefined);
  state.live = [{ slot: second, configDir: account }];
  assert.ok(slots.reserve(account, 2), 'the first terminal is gone');
  assert.equal(slots.size(account), 2);
});

test('a terminal adopted after its reservation was dropped is added again', () => {
  const { slots, state } = registry();
  const late = slots.reserve(account, 1);
  state.time += 31_000;
  assert.ok(slots.reserve(account, 1), 'the lapsed reservation is gone, so this one gets the slot');
  slots.adopt(late, account);
  state.live = [{ slot: late, configDir: account }];
  assert.equal(slots.size(account), 2, 'the late terminal exists and is counted, above the limit');
  assert.equal(slots.reserve(account, 1), undefined);
});

test('rebuild() takes the slots of the terminals that are still open: two with a slot and one without give two', () => {
  const { slots, state } = registry();
  state.live = [{ slot: 'a', configDir: account }, { slot: 'b', configDir: account }, { configDir: account }];
  slots.rebuild();
  assert.equal(slots.size(account), 2);
  assert.equal(slots.reserve(account, 2), undefined);
  // A terminal of another account, or one without its directory, is not counted for this one.
  state.live = [{ slot: 'c', configDir: other }, { slot: 'd' }];
  slots.rebuild();
  assert.equal(slots.size(other), 1);
  assert.equal(slots.size(account), 2, 'rebuild adds; the lapse of closed terminals is the job of reserve()');
});

test('slotOf reads the slot and the directory from creation options, exactly as set', () => {
  assert.deepEqual(slotOf({ env: { [quotaSlotVariable]: 's1', CLAUDE_CONFIG_DIR: account } }), { slot: 's1', configDir: account });
  assert.deepEqual(slotOf({ env: { CLAUDE_CONFIG_DIR: account } }), { configDir: account });
  assert.deepEqual(slotOf({}), {});
  assert.deepEqual(slotOf(undefined), {});
  assert.deepEqual(slotOf({ env: { [quotaSlotVariable]: 7 } }), {});
});

test('captureDecision: no quota status line for an untrusted workspace, another provider, a project statusLine, or limit 0', () => {
  const base = { provider: 'claude', trusted: true, canCapture: true, signIn: false, platform: 'linux', limit: 2 };
  let reserved = 0;
  const reserve = () => { reserved++; return 'slot'; };
  assert.equal(captureDecision({ ...base, reserve }).capture, true);
  assert.equal(reserved, 1);
  for (const change of [{ trusted: false }, { provider: 'codex' }, { provider: 'gemini' }, { canCapture: false }, { limit: 0 }]) {
    reserved = 0;
    assert.equal(captureDecision({ ...base, ...change, reserve }).capture, false, JSON.stringify(change));
    assert.equal(reserved, 0, `no slot is taken for ${JSON.stringify(change)}`);
  }
});

test('captureDecision: a sign-in terminal takes no slot on Windows and takes one elsewhere; -1 always gives one', () => {
  const base = { provider: 'claude', trusted: true, canCapture: true, signIn: true, limit: 2 };
  let reserved = 0;
  const reserve = () => { reserved++; return 'slot'; };
  assert.equal(captureDecision({ ...base, platform: 'win32', reserve }).capture, false);
  assert.equal(reserved, 0);
  const elsewhere = captureDecision({ ...base, platform: 'darwin', reserve });
  assert.deepEqual([elsewhere.capture, elsewhere.slot, reserved], [true, 'slot', 1]);
  // Without a free slot a sign-in terminal gets no settings, so it execs plain claude.
  assert.equal(captureDecision({ ...base, platform: 'linux', reserve: () => undefined }).capture, false);
  const { slots } = registry();
  for (let index = 0; index < 5; index++) {
    assert.equal(captureDecision({ ...base, signIn: false, platform: 'linux', limit: -1, reserve: () => slots.reserve(account, -1) }).capture, true);
  }
});

test('launchSettingsName differs for capturing and plain, and is stable for one account and state', () => {
  const capture = launchSettingsName(account, true);
  const plain = launchSettingsName(account, false);
  assert.notEqual(capture, plain);
  assert.equal(capture, launchSettingsName(account, true));
  assert.notEqual(capture, launchSettingsName(other, true));
  assert.match(capture, /^[0-9a-f]{16}-capture\.json$/);
  assert.match(plain, /^[0-9a-f]{16}-plain\.json$/);
});

test('quotaHint: open terminals and a snapshot older than 10 minutes; nothing otherwise, whoever holds the slots', () => {
  const now = 10_000_000;
  const minutes = count => count * 60_000;
  assert.equal(quotaHint({ openClaudeTerminals: 1, observedAt: now - minutes(11), now }), true);
  assert.equal(quotaHint({ openClaudeTerminals: 1, observedAt: now - minutes(9), now }), false);
  assert.equal(quotaHint({ openClaudeTerminals: 0, observedAt: now - minutes(11), now }), false);
  assert.equal(quotaHint({ openClaudeTerminals: 3, observedAt: undefined, now }), false, 'no snapshot is the "Waiting for a quota sample" text, not this hint');
});

test('the setting is declared with application scope and a default of 2, and a bad value reads as 2', () => {
  const { quotaCaptureLimit } = require('../dist/quota-slots.js');
  const properties = Object.assign({}, ...[].concat(require('../package.json').contributes.configuration).map(block => block.properties));
  const setting = properties['xdevAi.quotaCapture.terminalsPerAccount'];
  assert.equal(setting.type, 'number');
  assert.equal(setting.default, 2);
  assert.equal(setting.scope, 'application');
  assert.equal(setting.minimum, -1);
  assert.deepEqual([2, 0, -1, 5, 1.5, -3, 'x', undefined, null, NaN].map(quotaCaptureLimit), [2, 0, -1, 5, 2, 2, 2, 2, 2, 2]);
});

test('the settings file is the PowerShell form only on Windows without Git Bash', () => {
  const { quotaSettingsFile } = require('../dist/quota-slots.js');
  assert.equal(quotaSettingsFile('win32', 'C:\\Git\\bin\\bash.exe'), 'media/claude-quota-settings.json');
  assert.equal(quotaSettingsFile('win32', undefined), 'media/claude-quota-settings-powershell.json');
  assert.equal(quotaSettingsFile('linux', undefined), 'media/claude-quota-settings.json');
  assert.equal(quotaSettingsFile('darwin', undefined), 'media/claude-quota-settings.json');
});
