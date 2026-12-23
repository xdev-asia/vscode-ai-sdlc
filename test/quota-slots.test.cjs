const assert = require('node:assert/strict');
const { test } = require('node:test');
const { QuotaSlots, captureDecision, captureEnvironment, holdSlot, launchSettingsName, liveSlots, quotaHint, quotaHintText, quotaSlotVariable, reserveCapture, slotOf, terminalClosed, terminalOpened } = require('../dist/quota-slots.js');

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

test('quotaHint: only when more terminals are open than the limit, the limit is a positive number, and the snapshot is older than 10 minutes', () => {
  const now = 10_000_000;
  const minutes = count => count * 60_000;
  const hint = (openClaudeTerminals, limit, ageMinutes) => quotaHint({ openClaudeTerminals, limit, observedAt: now - minutes(ageMinutes), now });
  assert.equal(hint(3, 2, 11), true);
  assert.equal(hint(3, 2, 9), false);
  assert.equal(hint(2, 2, 11), false, 'as many terminals as the limit: all of them report, nothing to say');
  assert.equal(hint(1, 2, 11), false);
  assert.equal(hint(5, 0, 11), false, 'none is the person\'s choice');
  assert.equal(hint(5, -1, 11), false, 'every terminal reports');
  assert.equal(hint(3, 1, 11), true);
  assert.equal(quotaHint({ openClaudeTerminals: 3, limit: 2, observedAt: undefined, now }), false, 'no snapshot is the "Waiting for a quota sample" text, not this hint');
});

test('quotaHintText names the limit', () => {
  assert.match(quotaHintText(2), /first 2 terminals/);
  assert.match(quotaHintText(1), /first terminal /);
});

test('reserveCapture takes the slot after the await, in the same synchronous turn as the decision', async () => {
  const { slots, state } = registry();
  const order = [];
  const decide = () => reserveCapture({
    provider: 'claude', trusted: true, signIn: false, platform: 'linux', limit: 2,
    canCapture: async () => { order.push('canCapture'); await Promise.resolve(); order.push('awaited'); return true; },
    reserve: () => { order.push('reserve'); return slots.reserve(account, 2); }
  });
  const decisions = await Promise.all([decide(), decide(), decide()]);
  assert.deepEqual(order.filter(step => step !== 'canCapture' && step !== 'awaited').length, 3);
  assert.deepEqual(decisions.map(decision => decision.capture), [true, true, false]);
  assert.equal(slots.size(account), 2);
  assert.equal(state.counter, 2);
});

test('reserveCapture does not look at the project settings, or reserve, for what cannot capture', async () => {
  let looked = 0;
  let reserved = 0;
  const base = { provider: 'claude', trusted: true, signIn: false, platform: 'linux', limit: 2, canCapture: async () => { looked++; return true; }, reserve: () => { reserved++; return 's'; } };
  assert.equal((await reserveCapture({ ...base, provider: 'codex' })).capture, false);
  assert.equal((await reserveCapture({ ...base, trusted: false })).capture, false);
  assert.equal(looked, 0);
  assert.equal((await reserveCapture({ ...base, canCapture: async () => false })).capture, false);
  assert.equal(reserved, 0);
});

test('holdSlot releases the slot when the rest of the work throws, and returns what it made otherwise', async () => {
  const { slots } = registry();
  const slot = slots.reserve(account, 2);
  await assert.rejects(holdSlot(slot, id => slots.release(id), () => false, async () => { throw new Error('disk full'); }), /disk full/);
  assert.equal(slots.size(account), 0);
  const kept = slots.reserve(account, 2);
  assert.equal(await holdSlot(kept, id => slots.release(id), () => false, async () => 'terminal'), 'terminal');
  assert.equal(slots.size(account), 1, 'a good run keeps its slot for the terminal to adopt');
  assert.equal(await holdSlot(undefined, () => assert.fail('no slot'), () => false, async () => 'plain'), 'plain');
});

test('holdSlot releases the slot at once when the request was cancelled after the reservation, and does the work not', async () => {
  const { slots } = registry();
  const slot = slots.reserve(account, 2);
  let ran = false;
  const result = await holdSlot(slot, id => slots.release(id), () => true, async () => { ran = true; return 'terminal'; });
  assert.equal(result, undefined);
  assert.equal(ran, false);
  assert.equal(slots.size(account), 0);
});

test('captureEnvironment: the hook, its Node and the slot, and the sign-in settings variable only off Windows', () => {
  const base = { slot: 's1', hook: '/ext/media/claude-quota.cjs', node: '/usr/share/code/code', settingsFile: '/ext/media/q.json' };
  assert.deepEqual(captureEnvironment({ ...base, signIn: false, platform: 'win32' }), { XDEV_AI_QUOTA_HOOK: base.hook, XDEV_AI_QUOTA_NODE: base.node, [quotaSlotVariable]: 's1' });
  assert.deepEqual(captureEnvironment({ ...base, signIn: true, platform: 'linux' }),
    { XDEV_AI_QUOTA_HOOK: base.hook, XDEV_AI_QUOTA_NODE: base.node, [quotaSlotVariable]: 's1', XDEV_AI_CLAUDE_QUOTA_SETTINGS: base.settingsFile });
  assert.equal('XDEV_AI_CLAUDE_QUOTA_SETTINGS' in captureEnvironment({ ...base, signIn: true, platform: 'win32' }), false);
  assert.equal('XDEV_AI_CLAUDE_QUOTA_SETTINGS' in captureEnvironment({ ...base, signIn: false, platform: 'linux' }), false);
});

test('terminal events: a terminal that opens is adopted, one that closes is released, a restart rebuilds from the open ones', () => {
  const terminals = [];
  const state = { time: 1_000_000, counter: 0 };
  const slots = new QuotaSlots({ now: () => state.time, live: () => liveSlots(terminals), id: () => `slot-${++state.counter}` });
  const optionsOf = (slot, dir = account) => ({ creationOptions: { env: { [quotaSlotVariable]: slot, CLAUDE_CONFIG_DIR: dir } } });

  const first = slots.reserve(account, 2);
  state.time += 60_000;
  const opened = optionsOf(first);
  terminals.push(opened);
  terminalOpened(slots, opened.creationOptions);
  assert.equal(slots.reserve(account, 1), undefined, 'the opened terminal holds its slot past the 30 s lease');
  terminalOpened(slots, { env: {} });
  terminalOpened(slots, undefined);
  assert.equal(slots.size(account), 1, 'a terminal with no slot changes nothing');

  terminalClosed(slots, opened.creationOptions);
  terminals.length = 0;
  assert.equal(slots.size(account), 0);
  terminalClosed(slots, { env: {} });

  const restarted = new QuotaSlots({ now: () => state.time, live: () => liveSlots([optionsOf('a'), optionsOf('b'), { creationOptions: {} }]), id: () => 'new' });
  restarted.rebuild();
  assert.equal(restarted.size(account), 2);
  assert.equal(restarted.reserve(account, 2), undefined);
});

test('the setting is declared with application scope and a default of 2, and a bad value reads as 2', () => {
  const { quotaCaptureLimit } = require('../dist/quota-slots.js');
  const properties = Object.assign({}, ...[].concat(require('../package.json').contributes.configuration).map(block => block.properties));
  const setting = properties['xdevAi.quotaCapture.terminalsPerAccount'];
  assert.equal(setting.type, 'integer');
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
